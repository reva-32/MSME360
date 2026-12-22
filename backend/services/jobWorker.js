'use strict';

/**
 * MongoDB-backed background job worker.
 *
 * Durable by design: jobs are documents in the `jobs` collection. Claiming is
 * an atomic findOneAndUpdate, completing/failing is conditional on still
 * owning the processing lock, and expired locks are recovered after a crash or
 * application restart.
 */

const os = require('os');
const crypto = require('crypto');
const Job = require('../models/Job');
const User = require('../models/User');
const gmailService = require('./gmailService');
const gmailSyncService = require('./gmailSyncService');

const customGlobalHandlers = new Map();

async function markReconnectRequired(UserModel, tenantId, error) {
  if (!UserModel || typeof UserModel.findByIdAndUpdate !== 'function') return;
  try {
    await UserModel.findByIdAndUpdate(tenantId, {
      $set: {
        gmailReconnectRequired: true,
        gmailAuthError: String(error.message || error).slice(0, 500),
      },
    });
  } catch (updateErr) {
    // Best effort: the job itself will still fail with a reconnect error.
  }
}

function buildDefaultHandlers(deps) {
  const map = new Map();

  async function withReconnectHandling(tenantId, operation) {
    try {
      return await operation();
    } catch (error) {
      if (gmailService.isGmailReconnectError(error)) {
        await markReconnectRequired(deps.UserModel, tenantId, error);
        const reconnectErr = new Error(
          `Gmail reconnect required for tenant ${tenantId}: ${error.message}`
        );
        reconnectErr.code = 'GMAIL_RECONNECT_REQUIRED';
        reconnectErr.nonRetryable = true;
        reconnectErr.cause = error;
        throw reconnectErr;
      }
      throw error;
    }
  }

  map.set('gmail_sync', async (payload) => {
    if (!payload || !payload.tenantId) {
      throw new Error('gmail_sync job payload is missing tenantId.');
    }

    return withReconnectHandling(payload.tenantId, () => {
      if (payload.historyId != null) {
        return deps.gmailSyncService.syncGmailHistory(payload.tenantId, payload.historyId, {
          trigger: payload.trigger || 'push',
        });
      }
      return deps.gmailSyncService.syncManual(payload.tenantId);
    });
  });

  map.set('gmail_watch_renew', async (payload) => {
    if (!payload || !payload.tenantId) {
      throw new Error('gmail_watch_renew job payload is missing tenantId.');
    }

    return withReconnectHandling(payload.tenantId, async () => {
      const watch = await deps.gmailService.setupPubSubWatch(payload.tenantId);
      // After (re)establishing the watch, catch up through the centralized
      // Gmail sync service so no gaps are left in the inbox.
      const sync = await deps.gmailSyncService.syncManual(payload.tenantId);
      return { watch, sync };
    });
  });

  return map;
}

function makeWorkerId() {
  return `${os.hostname()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

function modifiedCount(result) {
  if (!result) return 0;
  if (typeof result.modifiedCount === 'number') return result.modifiedCount;
  if (typeof result.nModified === 'number') return result.nModified;
  if (typeof result.matchedCount === 'number') return result.matchedCount;
  return 0;
}

function normalizeError(error) {
  if (!error) return 'Unknown job error';
  return String(error.message || error).slice(0, 1000);
}

function createJobWorker(overrides = {}) {
  const JobModel = overrides.JobModel || Job;
  const workerId = overrides.workerId || makeWorkerId();
  const pollIntervalMs = overrides.pollIntervalMs ?? 5000;
  const lockDurationMs = overrides.lockDurationMs ?? 60_000;
  const defaultMaxAttempts = overrides.maxAttempts ?? 5;
  const backoffMs = overrides.backoffMs ?? 1000;
  const logger = overrides.logger || console;

  const deps = {
    UserModel: overrides.UserModel || User,
    gmailService: overrides.gmailService || gmailService,
    gmailSyncService: overrides.gmailSyncService || gmailSyncService,
  };

  const handlers = buildDefaultHandlers(deps);
  for (const [type, handler] of customGlobalHandlers.entries()) {
    handlers.set(type, handler);
  }
  if (overrides.handlers) {
    const source =
      overrides.handlers instanceof Map
        ? overrides.handlers
        : new Map(Object.entries(overrides.handlers));
    for (const [type, handler] of source.entries()) {
      handlers.set(type, handler);
    }
  }

  let timer = null;
  let running = false;

  function registerHandler(type, handler) {
    if (!type || typeof handler !== 'function') {
      throw new Error('registerHandler requires a job type and handler function.');
    }
    handlers.set(type, handler);
  }

  async function enqueueJob(input) {
    if (!input || !input.type) {
      throw new Error('Job type is required.');
    }

    const now = input.now ? new Date(input.now) : new Date();
    const base = {
      type: input.type,
      payload: input.payload || {},
      runAt: input.runAt ? new Date(input.runAt) : now,
      attempts: 0,
      maxAttempts: input.maxAttempts || defaultMaxAttempts,
      status: 'pending',
      lockedUntil: null,
      lockedBy: null,
    };

    const dedupeKey = input.dedupeKey != null ? String(input.dedupeKey) : null;
    if (!dedupeKey) {
      const job = await JobModel.create(base);
      return { job, created: true };
    }

    const existing = await JobModel.findOne({ dedupeKey });
    if (existing) {
      return { job: existing, created: false };
    }

    try {
      const job = await JobModel.create({ ...base, dedupeKey });
      return { job, created: true };
    } catch (err) {
      // Two producers raced with the same dedupeKey; unique index wins.
      if (err && err.code === 11000) {
        const job = await JobModel.findOne({ dedupeKey });
        if (job) return { job, created: false };
      }
      throw err;
    }
  }

  /**
   * Recover jobs whose processing lock expired (worker crash/restart).
   */
  async function recoverExpiredLocks(now = new Date()) {
    const at = now instanceof Date ? now : new Date(now);
    const result = await JobModel.updateMany(
      { status: 'processing', lockedUntil: { $lte: at } },
      {
        $set: {
          status: 'pending',
          lockedUntil: null,
          lockedBy: null,
        },
      }
    );
    return modifiedCount(result);
  }

  async function claimNextJob(options = {}) {
    const now = options.now ? new Date(options.now) : new Date();
    const lockMs = options.lockDurationMs ?? lockDurationMs;
    const claimedBy = options.workerId || workerId;
    const lockedUntil = new Date(now.getTime() + lockMs);
    const filter = {
      $or: [
        { status: 'pending', runAt: { $lte: now } },
        { status: 'processing', lockedUntil: { $lte: now } },
      ],
    };

    if (Array.isArray(options.types) && options.types.length > 0) {
      filter.type = { $in: options.types };
    }

    return JobModel.findOneAndUpdate(
      filter,
      {
        $set: {
          status: 'processing',
          lockedUntil,
          lockedBy: claimedBy,
          startedAt: now,
        },
        $inc: { attempts: 1 },
      },
      {
        sort: { runAt: 1, createdAt: 1 },
        new: true,
      }
    );
  }

  async function completeJob(job, result, options = {}) {
    const now = options.now ? new Date(options.now) : new Date();
    const update = await JobModel.updateOne(
      { _id: job._id, status: 'processing', lockedBy: job.lockedBy },
      {
        $set: {
          status: 'completed',
          lockedUntil: null,
          lockedBy: null,
          completedAt: now,
          result: result === undefined ? null : result,
          lastError: null,
        },
        // Release the dedupe slot once the job is no longer active so future
        // triggers (e.g. the next polling tick) can enqueue a fresh job.
        $unset: { dedupeKey: '' },
      }
    );
    return modifiedCount(update) > 0;
  }

  async function failJob(job, error, options = {}) {
    const now = options.now ? new Date(options.now) : new Date();
    const attempts = job.attempts || 0;
    const maxAttempts = job.maxAttempts || defaultMaxAttempts;
    const errorMessage = normalizeError(error);
    const isFinal = error.nonRetryable === true || attempts >= maxAttempts;

    const updateDoc = {
      $set: {
        lastError: errorMessage,
        lockedUntil: null,
        lockedBy: null,
      },
    };

    if (isFinal) {
      updateDoc.$set.status = 'failed';
      updateDoc.$set.completedAt = now;
      // Terminal failure releases the active dedupe slot.
      updateDoc.$unset = { dedupeKey: '' };
    } else {
      const delay = backoffMs * Math.pow(2, Math.max(0, attempts - 1));
      updateDoc.$set.status = 'pending';
      updateDoc.$set.runAt = new Date(now.getTime() + delay);
    }

    const update = await JobModel.updateOne(
      { _id: job._id, status: 'processing', lockedBy: job.lockedBy },
      updateDoc
    );
    const updated = modifiedCount(update) > 0;

    return {
      job,
      status: updated ? (isFinal ? 'failed' : 'retrying') : 'lock_lost',
      error: errorMessage,
      updated,
    };
  }

  async function processNextJob(options = {}) {
    const now = options.now ? new Date(options.now) : new Date();

    if (options.recover !== false) {
      await recoverExpiredLocks(now);
    }

    const job = await claimNextJob({
      now,
      lockDurationMs: options.lockDurationMs,
      workerId: options.workerId,
      types: options.types,
    });

    if (!job) return null;

    const maxAttempts = job.maxAttempts || defaultMaxAttempts;
    if ((job.attempts || 0) > maxAttempts) {
      await JobModel.updateOne(
        { _id: job._id, status: 'processing', lockedBy: job.lockedBy },
        {
          $set: {
            status: 'failed',
            lockedUntil: null,
            lockedBy: null,
            lastError: 'Maximum attempts exceeded after expired lock recovery.',
            completedAt: now,
          },
          $unset: { dedupeKey: '' },
        }
      );
      return { job, status: 'failed' };
    }

    const handler = handlers.get(job.type);
    if (!handler) {
      return failJob(job, new Error(`No handler registered for job type "${job.type}".`), {
        now,
      });
    }

    try {
      const result = await handler(job.payload || {}, job);
      const completed = await completeJob(job, result, { now });
      return {
        job,
        status: completed ? 'completed' : 'lock_lost',
        result,
      };
    } catch (error) {
      logger.warn(`[Job Worker] Job ${job._id} (${job.type}) failed: ${error.message}`);
      return failJob(job, error, { now });
    }
  }

  async function start() {
    if (running) return;
    running = true;
    await recoverExpiredLocks(new Date());

    const tick = async () => {
      if (!running) return;
      try {
        // Drain all currently due jobs before sleeping.
        let processed = await processNextJob();
        while (processed && running) {
          processed = await processNextJob();
        }
      } catch (err) {
        logger.error(`[Job Worker] Poll loop error: ${err.message}`);
      }
      if (running) {
        timer = setTimeout(tick, pollIntervalMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
    };

    timer = setTimeout(tick, 0);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    running = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return {
    workerId,
    registerHandler,
    enqueueJob,
    recoverExpiredLocks,
    claimNextJob,
    completeJob,
    failJob,
    processNextJob,
    runOnce: processNextJob,
    start,
    stop,
  };
}

const defaultWorker = createJobWorker();

function registerJobHandler(type, handler) {
  customGlobalHandlers.set(type, handler);
  defaultWorker.registerHandler(type, handler);
}

module.exports = {
  ...defaultWorker,
  createJobWorker,
  registerJobHandler,
  startJobWorker: defaultWorker.start,
  stopJobWorker: defaultWorker.stop,
};

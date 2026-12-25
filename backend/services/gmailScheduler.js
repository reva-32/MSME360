'use strict';

/**
 * Gmail scheduling service.
 *
 * Two periodic mechanisms are coordinated here:
 *   - Daily watch renewal (watch registrations expire after ~7 days).
 *   - Frequent polling fallback (catches messages if a Pub/Sub push is lost).
 *
 * Both enqueue durable MongoDB jobs and the job worker executes them through
 * the centralized gmailSyncService. Dedupe keys guarantee that a tenant never
 * has more than one active gmail_sync / watch-renewal job at a time.
 */

const User = require('../models/user');
const gmailService = require('./gmailService');
const gmailSyncService = require('./gmailSyncService');
const defaultJobWorker = require('./jobWorker');
const env = require('../config/env');

const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_RENEW_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Renew watches starting when they have <= 6 days left. Gmail watches last
// about 7 days, so a daily check renews them roughly once per day once due.
const DEFAULT_RENEW_BEFORE_MS = 6 * 24 * 60 * 60 * 1000;

function createGmailScheduler(overrides = {}) {
  const deps = {
    UserModel: overrides.UserModel || User,
    jobWorker: overrides.jobWorker || defaultJobWorker,
    logger: overrides.logger || console,
  };

  const pollIntervalMs = overrides.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const renewIntervalMs = overrides.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS;
  const renewBeforeMs = overrides.renewBeforeMs ?? DEFAULT_RENEW_BEFORE_MS;

  let pollTimer = null;
  let renewTimer = null;
  let started = false;

  async function listConnectedUsers(tenantId) {
    const filter = {
      googleEmail: { $exists: true, $ne: null },
      googleRefreshToken: { $exists: true, $ne: null },
      gmailReconnectRequired: { $ne: true },
    };
    if (tenantId) filter._id = tenantId;

    let query = deps.UserModel.find(filter);
    if (query && typeof query.select === 'function') {
      query = query.select('_id googleEmail gmailWatchExpiration gmailReconnectRequired');
    }
    const users = await query;
    return Array.isArray(users) ? users : [];
  }

  function isWatchRenewalDue(user, now) {
    if (!user || user.gmailReconnectRequired) return false;
    if (!user.gmailWatchExpiration) return true;
    const expiresAt = new Date(user.gmailWatchExpiration).getTime();
    if (!Number.isFinite(expiresAt)) return true;
    return expiresAt <= now.getTime() + renewBeforeMs;
  }

  async function enqueueWatchRenewals(options = {}) {
    const now = options.now ? new Date(options.now) : new Date();
    const stats = {
      scanned: 0,
      enqueued: 0,
      deduplicated: 0,
      skipped: 0,
      errors: [],
    };

    if (!env.googlePubsubTopic) {
      stats.skipped = 1;
      return stats;
    }

    let users;
    try {
      users = await listConnectedUsers(options.tenantId);
    } catch (err) {
      stats.errors.push({ tenantId: null, error: err.message });
      return stats;
    }

    for (const user of users) {
      stats.scanned += 1;
      const tenantId = String(user._id);

      if (!options.force && !isWatchRenewalDue(user, now)) {
        stats.skipped += 1;
        continue;
      }

      try {
        const { created } = await deps.jobWorker.enqueueJob({
          type: 'gmail_watch_renew',
          payload: { tenantId, trigger: 'schedule' },
          dedupeKey: `gmail_watch_renew:${tenantId}:${Math.floor(now.getTime() / renewIntervalMs)}`,
          runAt: now,
          now,
        });
        if (created) stats.enqueued += 1;
        else stats.deduplicated += 1;
      } catch (err) {
        // One tenant's enqueue failure must not block all other accounts.
        stats.errors.push({ tenantId, error: err.message });
        deps.logger.error(
          `[Gmail Scheduler] Failed to enqueue watch renewal for ${tenantId}: ${err.message}`
        );
      }
    }

    return stats;
  }

  async function enqueuePollingSyncs(options = {}) {
    const now = options.now ? new Date(options.now) : new Date();
    const stats = {
      scanned: 0,
      enqueued: 0,
      deduplicated: 0,
      skipped: 0,
      errors: [],
    };

    let users;
    try {
      users = await listConnectedUsers(options.tenantId);
    } catch (err) {
      stats.errors.push({ tenantId: null, error: err.message });
      return stats;
    }

    for (const user of users) {
      stats.scanned += 1;
      const tenantId = String(user._id);

      if (user.gmailReconnectRequired) {
        stats.skipped += 1;
        continue;
      }

      try {
        // One active gmail_sync job per tenant prevents push/poll/manual
        // triggers from overlapping for the same mailbox.
        const { created } = await deps.jobWorker.enqueueJob({
          type: 'gmail_sync',
          payload: { tenantId, trigger: 'poll' },
          dedupeKey: `gmail_sync:${tenantId}`,
          runAt: now,
          now,
        });
        if (created) stats.enqueued += 1;
        else stats.deduplicated += 1;
      } catch (err) {
        stats.errors.push({ tenantId, error: err.message });
        deps.logger.error(
          `[Gmail Scheduler] Failed to enqueue polling sync for ${tenantId}: ${err.message}`
        );
      }
    }

    return stats;
  }

  const runDailyWatchRenewal = enqueueWatchRenewals;
  const runPollingFallback = enqueuePollingSyncs;

  async function safePoll() {
    try {
      return await enqueuePollingSyncs();
    } catch (err) {
      deps.logger.error(`[Gmail Scheduler] Polling tick failed: ${err.message}`);
      return null;
    }
  }

  async function safeRenew() {
    try {
      return await enqueueWatchRenewals();
    } catch (err) {
      deps.logger.error(`[Gmail Scheduler] Renewal tick failed: ${err.message}`);
      return null;
    }
  }

  async function start(options = {}) {
    if (started) return stop;
    started = true;

    const runImmediately = options.runImmediately !== false;
    if (runImmediately) {
      await Promise.all([safePoll(), safeRenew()]);
    }

    pollTimer = setInterval(safePoll, pollIntervalMs);
    renewTimer = setInterval(safeRenew, renewIntervalMs);

    return stop;
  }

  function stop() {
    started = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
  }

  return {
    listConnectedUsers,
    enqueueWatchRenewals,
    runDailyWatchRenewal,
    enqueuePollingSyncs,
    runPollingFallback,
    start,
    stop,
  };
}

const defaultScheduler = createGmailScheduler();

module.exports = {
  ...defaultScheduler,
  createGmailScheduler,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_RENEW_INTERVAL_MS,
  DEFAULT_RENEW_BEFORE_MS,
};

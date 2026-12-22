'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Job = require('../models/Job');
const { createJobWorker } = require('../services/jobWorker');

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createFakeJobModel() {
  let seq = 0;
  const jobs = new Map();

  function matchesCondition(value, condition) {
    if (condition instanceof Date) {
      return new Date(value).getTime() === condition.getTime();
    }
    if (condition && typeof condition === 'object' && !Array.isArray(condition)) {
      if ('$lte' in condition) {
        return value != null && new Date(value).getTime() <= new Date(condition.$lte).getTime();
      }
      if ('$in' in condition) {
        return condition.$in.includes(value);
      }
    }
    return value === condition;
  }

  function matches(job, filter = {}) {
    if (filter.$or) {
      return filter.$or.some((part) => matches(job, part));
    }
    for (const [key, condition] of Object.entries(filter)) {
      if (key === '$or') continue;
      if (!matchesCondition(job[key], condition)) return false;
    }
    return true;
  }

  function applyUpdate(job, update) {
    if (update.$set) Object.assign(job, update.$set);
    if (update.$inc) {
      for (const [key, amount] of Object.entries(update.$inc)) {
        job[key] = (job[key] || 0) + amount;
      }
    }
    if (update.$unset) {
      for (const key of Object.keys(update.$unset)) {
        delete job[key];
      }
    }
  }

  const JobModel = {
    jobs,

    async create(doc) {
      if (doc.dedupeKey) {
        for (const existing of jobs.values()) {
          if (existing.dedupeKey === doc.dedupeKey) {
            const err = new Error('E11000 duplicate key error');
            err.code = 11000;
            throw err;
          }
        }
      }
      const now = doc.now ? new Date(doc.now) : new Date();
      const job = {
        _id: `job-${++seq}`,
        payload: {},
        runAt: now,
        attempts: 0,
        maxAttempts: 5,
        lockedUntil: null,
        lockedBy: null,
        status: 'pending',
        lastError: null,
        result: null,
        startedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
        ...clone(doc),
      };
      jobs.set(job._id, job);
      return clone(job);
    },

    async findOne(filter) {
      const found = Array.from(jobs.values()).find((job) => matches(job, filter));
      return found ? clone(found) : null;
    },

    async findOneAndUpdate(filter, update, options = {}) {
      const candidates = Array.from(jobs.values()).filter((job) => matches(job, filter));
      candidates.sort((a, b) => {
        const runDiff = new Date(a.runAt).getTime() - new Date(b.runAt).getTime();
        if (runDiff !== 0) return runDiff;
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      });
      const job = candidates[0];
      if (!job) return null;
      applyUpdate(job, update);
      job.updatedAt = new Date();
      return options.new === false ? clone(job) : clone(job);
    },

    async updateOne(filter, update) {
      const job = Array.from(jobs.values()).find((item) => matches(item, filter));
      if (!job) return { modifiedCount: 0 };
      applyUpdate(job, update);
      job.updatedAt = new Date();
      return { modifiedCount: 1 };
    },

    async updateMany(filter, update) {
      let count = 0;
      for (const job of jobs.values()) {
        if (!matches(job, filter)) continue;
        applyUpdate(job, update);
        job.updatedAt = new Date();
        count += 1;
      }
      return { modifiedCount: count };
    },
  };

  return JobModel;
}

test('Job schema supports required queue fields and unique dedupeKey', () => {
  const fields = ['type', 'dedupeKey', 'payload', 'runAt', 'attempts', 'lockedUntil', 'status'];
  for (const field of fields) {
    assert.ok(Job.schema.path(field), `expected Job.${field}`);
  }

  const dedupeIndex = Job.schema
    .indexes()
    .find(([fieldsObj]) => fieldsObj.dedupeKey === 1);
  assert.ok(dedupeIndex, 'expected an index on dedupeKey');
  assert.equal(dedupeIndex[1].unique, true);
});

test('duplicate jobs: same dedupeKey creates one durable job even under concurrency', async () => {
  const JobModel = createFakeJobModel();
  const worker = createJobWorker({
    JobModel,
    workerId: 'w-enqueue',
    handlers: { test: async () => ({ ok: true }) },
  });

  const input = {
    type: 'test',
    payload: { value: 1 },
    dedupeKey: 'same-key',
  };

  const results = await Promise.all([worker.enqueueJob(input), worker.enqueueJob(input)]);
  assert.equal(results.filter((r) => r.created).length, 1);
  assert.equal(results[0].job._id, results[1].job._id);
  assert.equal(JobModel.jobs.size, 1);

  const third = await worker.enqueueJob(input);
  assert.equal(third.created, false);
  assert.equal(third.job._id, results[0].job._id);
});

test('worker processes a claimed job and marks it completed', async () => {
  const JobModel = createFakeJobModel();
  const seen = [];
  const worker = createJobWorker({
    JobModel,
    workerId: 'w-1',
    handlers: {
      sample: async (payload) => {
        seen.push(payload);
        return { processed: payload.id };
      },
    },
  });

  await worker.enqueueJob({ type: 'sample', payload: { id: 7 } });
  const outcome = await worker.processNextJob();

  assert.equal(outcome.status, 'completed');
  assert.deepEqual(seen, [{ id: 7 }]);
  const job = Array.from(JobModel.jobs.values())[0];
  assert.equal(job.status, 'completed');
  assert.equal(job.attempts, 1);
  assert.equal(job.lockedUntil, null);
  assert.deepEqual(outcome.result, { processed: 7 });
});

test('failed jobs retry with backoff and become failed after max attempts', async () => {
  const JobModel = createFakeJobModel();
  let calls = 0;
  const worker = createJobWorker({
    JobModel,
    workerId: 'w-fail',
    backoffMs: 1000,
    handlers: {
      flaky: async () => {
        calls += 1;
        throw new Error(`boom ${calls}`);
      },
    },
  });

  const t1 = new Date('2026-01-01T00:00:00Z');
  await worker.enqueueJob({ type: 'flaky', maxAttempts: 2, now: t1 });

  const first = await worker.processNextJob({ now: t1 });
  assert.equal(first.status, 'retrying');
  let job = Array.from(JobModel.jobs.values())[0];
  assert.equal(job.status, 'pending');
  assert.equal(job.attempts, 1);
  assert.equal(job.lastError, 'boom 1');
  assert.equal(new Date(job.runAt).getTime(), t1.getTime() + 1000);

  // Not due yet — worker should not claim it.
  const tooEarly = await worker.processNextJob({ now: new Date(t1.getTime() + 500) });
  assert.equal(tooEarly, null);

  const second = await worker.processNextJob({ now: new Date(t1.getTime() + 1000) });
  assert.equal(second.status, 'failed');
  job = Array.from(JobModel.jobs.values())[0];
  assert.equal(job.status, 'failed');
  assert.equal(job.attempts, 2);
  assert.equal(job.lastError, 'boom 2');
  assert.equal(calls, 2);
});

test('worker restarts: pending jobs survive and new worker picks them up', async () => {
  const JobModel = createFakeJobModel();
  const firstWorker = createJobWorker({
    JobModel,
    workerId: 'w-before-restart',
    handlers: { sample: async () => ({ ok: true }) },
  });

  await firstWorker.enqueueJob({ type: 'sample', payload: { survived: true } });

  // Simulate process death: create a brand new worker against the same DB.
  const processed = [];
  const restartedWorker = createJobWorker({
    JobModel,
    workerId: 'w-after-restart',
    handlers: {
      sample: async (payload) => {
        processed.push(payload);
        return { ok: true };
      },
    },
  });

  const outcome = await restartedWorker.processNextJob();
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(processed, [{ survived: true }]);
});

test('lock recovery: expired processing lock is recovered after a worker crash', async () => {
  const JobModel = createFakeJobModel();
  const crashedWorker = createJobWorker({
    JobModel,
    workerId: 'w-crashed',
    lockDurationMs: 1000,
    handlers: { sample: async () => ({ ok: true }) },
  });

  const t0 = new Date('2026-01-01T00:00:00Z');
  await crashedWorker.enqueueJob({ type: 'sample', payload: { crash: true }, now: t0 });
  const claimed = await crashedWorker.claimNextJob({ now: t0 });
  assert.equal(claimed.status, 'processing');
  assert.equal(claimed.lockedBy, 'w-crashed');

  // While the lock is still fresh, another worker cannot claim it.
  const restartedWorker = createJobWorker({
    JobModel,
    workerId: 'w-restarted',
    handlers: { sample: async () => ({ recovered: true }) },
  });
  const blocked = await restartedWorker.processNextJob({
    now: new Date('2026-01-01T00:00:00.500Z'),
  });
  assert.equal(blocked, null);

  // After lock expiry, the restarted worker recovers and completes it.
  const recovered = await restartedWorker.processNextJob({
    now: new Date('2026-01-01T00:00:02Z'),
  });
  assert.equal(recovered.status, 'completed');
  const job = Array.from(JobModel.jobs.values())[0];
  assert.equal(job.status, 'completed');
  assert.equal(job.attempts, 2);
  assert.deepEqual(job.result, { recovered: true });
});

test('lock recovery: recoverExpiredLocks requeues expired processing jobs only', async () => {
  const JobModel = createFakeJobModel();
  const worker = createJobWorker({
    JobModel,
    workerId: 'w-recover',
    handlers: { sample: async () => ({ ok: true }) },
  });

  await JobModel.create({
    type: 'sample',
    status: 'processing',
    lockedUntil: new Date('2026-01-01T00:00:00Z'),
    lockedBy: 'dead-worker',
    attempts: 1,
  });
  await JobModel.create({
    type: 'sample',
    status: 'processing',
    lockedUntil: new Date('2026-01-01T00:10:00Z'),
    lockedBy: 'live-worker',
    attempts: 1,
  });

  const count = await worker.recoverExpiredLocks(new Date('2026-01-01T00:01:00Z'));
  assert.equal(count, 1);

  const [expired, active] = Array.from(JobModel.jobs.values());
  assert.equal(expired.status, 'pending');
  assert.equal(expired.lockedBy, null);
  assert.equal(expired.lockedUntil, null);
  assert.equal(active.status, 'processing');
  assert.equal(active.lockedBy, 'live-worker');
});

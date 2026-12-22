'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createJobWorker } = require('../services/jobWorker');
const { createGmailScheduler } = require('../services/gmailScheduler');
const gmailService = require('../services/gmailService');

function createFakeJobModel() {
  let seq = 0;
  const jobs = new Map();

  function matchesCondition(value, condition) {
    if (condition instanceof Date) {
      return value != null && new Date(value).getTime() === condition.getTime();
    }
    if (condition && typeof condition === 'object' && !Array.isArray(condition)) {
      if ('$lte' in condition) {
        return value != null && new Date(value).getTime() <= new Date(condition.$lte).getTime();
      }
      if ('$exists' in condition) {
        const exists = value !== undefined && value !== null;
        if (exists !== condition.$exists) return false;
        if ('$ne' in condition && value === condition.$ne) return false;
        return true;
      }
      if ('$ne' in condition) return value !== condition.$ne;
    }
    return value === condition;
  }

  function matches(job, filter = {}) {
    if (filter.$or) return filter.$or.some((part) => matches(job, part));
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
      for (const key of Object.keys(update.$unset)) delete job[key];
    }
  }

  return {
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
      const job = {
        _id: `job-${++seq}`,
        payload: {},
        attempts: 0,
        maxAttempts: 5,
        lockedUntil: null,
        lockedBy: null,
        status: 'pending',
        lastError: null,
        createdAt: new Date(),
        ...JSON.parse(JSON.stringify(doc)),
      };
      jobs.set(job._id, job);
      return JSON.parse(JSON.stringify(job));
    },
    async findOne(filter) {
      const found = Array.from(jobs.values()).find((job) => matches(job, filter));
      return found ? JSON.parse(JSON.stringify(found)) : null;
    },
    async findOneAndUpdate(filter, update) {
      const candidates = Array.from(jobs.values()).filter((job) => matches(job, filter));
      candidates.sort(
        (a, b) =>
          new Date(a.runAt).getTime() - new Date(b.runAt).getTime() ||
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      );
      if (!candidates[0]) return null;
      applyUpdate(candidates[0], update);
      return JSON.parse(JSON.stringify(candidates[0]));
    },
    async updateOne(filter, update) {
      const job = Array.from(jobs.values()).find((item) => matches(item, filter));
      if (!job) return { modifiedCount: 0 };
      applyUpdate(job, update);
      return { modifiedCount: 1 };
    },
    async updateMany(filter, update) {
      let count = 0;
      for (const job of jobs.values()) {
        if (!matches(job, filter)) continue;
        applyUpdate(job, update);
        count += 1;
      }
      return { modifiedCount: count };
    },
  };
}

function createFakeUsers(initialUsers) {
  const users = new Map(initialUsers.map((u) => [u._id, { ...u }]));

  function matches(user, filter) {
    for (const [key, condition] of Object.entries(filter || {})) {
      if (condition && typeof condition === 'object') {
        if ('$exists' in condition) {
          const exists = user[key] !== undefined && user[key] !== null;
          if (exists !== condition.$exists) return false;
          if ('$ne' in condition && user[key] === condition.$ne) return false;
          continue;
        }
        if ('$ne' in condition) {
          if (user[key] === condition.$ne) return false;
          continue;
        }
      }
      if (user[key] !== condition) return false;
    }
    return true;
  }

  return {
    users,
    async find(filter) {
      return Array.from(users.values())
        .filter((user) => matches(user, filter))
        .map((user) => ({ ...user }));
    },
    async findById(id) {
      return users.get(String(id)) || null;
    },
    async findByIdAndUpdate(id, update) {
      const user = users.get(String(id));
      if (!user) return null;
      if (update.$set) Object.assign(user, update.$set);
      return { ...user };
    },
  };
}

function reconnectError() {
  const err = new Error('invalid_grant: Token has been expired or revoked.');
  err.code = 400;
  return err;
}

test('daily renewal: renews each connected account independently and dedupes repeated triggers', async () => {
  const now = new Date('2026-02-01T00:00:00Z');
  const JobModel = createFakeJobModel();
  const users = createFakeUsers([
    {
      _id: 'u1',
      googleEmail: 'u1@example.com',
      googleRefreshToken: 'r1',
      gmailWatchExpiration: new Date('2026-01-31T00:00:00Z'),
      gmailReconnectRequired: false,
    },
    {
      _id: 'u2',
      googleEmail: 'u2@example.com',
      googleRefreshToken: 'r2',
      gmailWatchExpiration: null,
      gmailReconnectRequired: false,
    },
    {
      _id: 'u3',
      googleEmail: 'u3@example.com',
      googleRefreshToken: 'r3',
      gmailWatchExpiration: null,
      gmailReconnectRequired: true,
    },
    {
      _id: 'u4',
      googleEmail: 'u4@example.com',
      googleRefreshToken: 'r4',
      gmailWatchExpiration: new Date('2026-02-08T00:00:00Z'),
      gmailReconnectRequired: false,
    },
  ]);

  const renewed = [];
  const synced = [];
  const fakeGmailService = {
    async setupPubSubWatch(tenantId) {
      renewed.push(tenantId);
      // Simulate a freshly renewed ~7 day watch.
      await users.findByIdAndUpdate(tenantId, {
        $set: { gmailWatchExpiration: new Date('2026-02-08T00:00:00Z') },
      });
      return { expiration: '2026-02-08T00:00:00Z' };
    },
  };
  const fakeSyncService = {
    async syncManual(tenantId) {
      synced.push(tenantId);
      return { success: true, cursor: '200' };
    },
  };

  const worker = createJobWorker({
    JobModel,
    UserModel: users,
    gmailService: fakeGmailService,
    gmailSyncService: fakeSyncService,
    workerId: 'w-scheduler',
    handlers: {},
  });
  const scheduler = createGmailScheduler({
    UserModel: users,
    jobWorker: worker,
    logger: { error() {}, warn() {} },
  });

  const first = await scheduler.runDailyWatchRenewal({ now });
  assert.equal(first.scanned, 3); // u3 reconnect-required is excluded by query
  assert.equal(first.enqueued, 2);
  assert.equal(first.skipped, 1); // u4 not due yet

  // Repeated trigger while the renewal jobs are still active is deduplicated.
  const duplicate = await scheduler.runDailyWatchRenewal({ now });
  assert.equal(duplicate.enqueued, 0);
  assert.equal(duplicate.deduplicated, 2);
  assert.equal(JobModel.jobs.size, 2);

  // Drain the queue: each renewal runs through setup + centralized sync.
  while (await worker.processNextJob({ now })) {
    // keep draining
  }
  assert.deepEqual(renewed.sort(), ['u1', 'u2']);
  assert.deepEqual(synced.sort(), ['u1', 'u2']);

  // A later trigger after renewal sees the new expiry and skips them.
  const later = await scheduler.runDailyWatchRenewal({
    now: new Date('2026-02-01T01:00:00Z'),
  });
  assert.equal(later.enqueued, 0);
});

test('polling fallback: catches mail without Pub/Sub and prevents overlapping tenant jobs', async () => {
  const now = new Date('2026-02-01T00:00:00Z');
  const JobModel = createFakeJobModel();
  const users = createFakeUsers([
    {
      _id: 'u1',
      googleEmail: 'u1@example.com',
      googleRefreshToken: 'r1',
      gmailReconnectRequired: false,
    },
    {
      _id: 'u2',
      googleEmail: 'u2@example.com',
      googleRefreshToken: 'r2',
      gmailReconnectRequired: false,
    },
  ]);

  let releaseSync;
  const gate = new Promise((resolve) => {
    releaseSync = resolve;
  });
  const synced = [];
  const fakeSyncService = {
    async syncManual(tenantId) {
      synced.push(tenantId);
      await gate;
      return { success: true, cursor: '300' };
    },
  };

  const worker = createJobWorker({
    JobModel,
    UserModel: users,
    gmailService: { async setupPubSubWatch() { return {}; } },
    gmailSyncService: fakeSyncService,
    workerId: 'w-poll',
    handlers: {},
  });
  const scheduler = createGmailScheduler({
    UserModel: users,
    jobWorker: worker,
    logger: { error() {}, warn() {} },
  });

  const poll = await scheduler.runPollingFallback({ now });
  assert.equal(poll.scanned, 2);
  assert.equal(poll.enqueued, 2);

  // Push/poll trigger arrives while jobs are pending — no duplicate job is created.
  const duplicateTrigger = await worker.enqueueJob({
    type: 'gmail_sync',
    payload: { tenantId: 'u1', trigger: 'push' },
    dedupeKey: 'gmail_sync:u1',
    now,
  });
  assert.equal(duplicateTrigger.created, false);
  assert.equal(JobModel.jobs.size, 2);

  // Claim and process both without any Pub/Sub notification.
  const firstRun = worker.processNextJob({ now });
  const secondRun = worker.processNextJob({ now });
  releaseSync();
  const outcomes = await Promise.all([firstRun, secondRun]);
  assert.equal(outcomes.every((o) => o && o.status === 'completed'), true);
  assert.deepEqual(synced.sort(), ['u1', 'u2']);

  // Completed jobs release the dedupe slot for the next polling cycle.
  const nextPoll = await scheduler.runPollingFallback({
    now: new Date('2026-02-01T00:05:00Z'),
  });
  assert.equal(nextPoll.enqueued, 2);
});

test('expired/revoked tokens mark tenant for reconnect without blocking other users', async () => {
  const now = new Date('2026-02-01T00:00:00Z');
  const JobModel = createFakeJobModel();
  const users = createFakeUsers([
    {
      _id: 'u1',
      googleEmail: 'u1@example.com',
      googleRefreshToken: 'r1',
      gmailReconnectRequired: false,
    },
    {
      _id: 'u2',
      googleEmail: 'u2@example.com',
      googleRefreshToken: 'r2',
      gmailReconnectRequired: false,
    },
  ]);

  const synced = [];
  const fakeSyncService = {
    async syncManual(tenantId) {
      if (tenantId === 'u1') throw reconnectError();
      synced.push(tenantId);
      return { success: true };
    },
  };

  const worker = createJobWorker({
    JobModel,
    UserModel: users,
    gmailService: { async setupPubSubWatch() { return {}; } },
    gmailSyncService: fakeSyncService,
    workerId: 'w-token',
    handlers: {},
  });
  const scheduler = createGmailScheduler({
    UserModel: users,
    jobWorker: worker,
    logger: { error() {}, warn() {} },
  });

  assert.equal(gmailService.isGmailReconnectError(reconnectError()), true);

  await scheduler.runPollingFallback({ now });
  while (await worker.processNextJob({ now })) {
    // drain both tenants independently
  }

  const u1 = users.users.get('u1');
  const u2 = users.users.get('u2');
  assert.equal(u1.gmailReconnectRequired, true);
  assert.match(u1.gmailAuthError, /invalid_grant/);
  assert.equal(u2.gmailReconnectRequired, false);
  assert.deepEqual(synced, ['u2']);

  const u1Job = Array.from(JobModel.jobs.values()).find(
    (job) => job.payload && job.payload.tenantId === 'u1'
  );
  assert.equal(u1Job.status, 'failed');
  assert.equal(u1Job.attempts, 1); // non-retryable reconnect failure

  // Scheduler excludes reconnect-required users on future polling ticks.
  const next = await scheduler.runPollingFallback({
    now: new Date('2026-02-01T00:05:00Z'),
  });
  assert.equal(next.scanned, 1);
  assert.equal(next.enqueued, 1);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const Draft = require('../models/Draft');
const {
  createDraftService,
  DRAFT_STATUSES,
  OPEN_STATUSES,
  ALLOWED_TRANSITIONS,
  isValidTransition,
} = require('../services/draftService');
const { createDraftsRouter } = require('../routes/drafts');

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createFakeDraftModel() {
  let seq = 0;
  const docs = new Map();
  const queries = [];

  function matchesCondition(value, condition) {
    if (condition && typeof condition === 'object' && !Array.isArray(condition)) {
      if (Array.isArray(condition.$in)) return condition.$in.includes(value);
      if (Object.prototype.hasOwnProperty.call(condition, '$ne')) return value !== condition.$ne;
    }
    return value === condition;
  }

  function matches(doc, filter = {}) {
    for (const [key, condition] of Object.entries(filter)) {
      if (!matchesCondition(doc[key], condition)) return false;
    }
    return true;
  }

  function applyUpdate(doc, update) {
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$inc) {
      for (const [key, amount] of Object.entries(update.$inc)) {
        doc[key] = (doc[key] || 0) + amount;
      }
    }
    if (update.$push) {
      for (const [key, value] of Object.entries(update.$push)) {
        if (!Array.isArray(doc[key])) doc[key] = [];
        doc[key].push(...(Array.isArray(value) ? value : [value]));
      }
    }
  }

  function recordQuery(filter) {
    queries.push(clone(filter));
  }

  const Model = {
    docs,
    queries,
    async create(doc) {
      const now = new Date().toISOString();
      const record = {
        _id: `draft-${++seq}`,
        eventId: null,
        aiText: '',
        finalText: null,
        status: 'generating',
        version: 1,
        approvedAt: null,
        providerMessageId: null,
        lastError: null,
        history: [],
        createdAt: now,
        updatedAt: now,
        ...clone(doc),
      };
      docs.set(record._id, record);
      return clone(record);
    },
    async find(filter = {}) {
      recordQuery(filter);
      const result = Array.from(docs.values()).filter((doc) => matches(doc, filter));
      return clone(result);
    },
    async findOne(filter = {}) {
      recordQuery(filter);
      const found = Array.from(docs.values()).find((doc) => matches(doc, filter));
      return found ? clone(found) : null;
    },
    async findOneAndUpdate(filter, update) {
      recordQuery(filter);
      const found = Array.from(docs.values()).find((doc) => matches(doc, filter));
      if (!found) return null;
      applyUpdate(found, update);
      found.updatedAt = new Date().toISOString();
      return clone(found);
    },
    async updateOne(filter, update) {
      recordQuery(filter);
      const found = Array.from(docs.values()).find((doc) => matches(doc, filter));
      if (!found) return { modifiedCount: 0 };
      applyUpdate(found, update);
      return { modifiedCount: 1 };
    },
  };

  return Model;
}

function makeService() {
  const DraftModel = createFakeDraftModel();
  const service = createDraftService({ DraftModel });
  return { service, DraftModel };
}

test('Draft schema defines required fields, statuses and one-open-draft index', () => {
  for (const field of [
    'userId',
    'eventId',
    'conversationId',
    'aiText',
    'finalText',
    'status',
    'version',
    'approvedAt',
    'providerMessageId',
    'lastError',
    'history',
  ]) {
    assert.ok(Draft.schema.path(field), `expected Draft.${field}`);
  }
  assert.deepEqual(Draft.DRAFT_STATUSES, DRAFT_STATUSES);
  assert.deepEqual([...DRAFT_STATUSES].sort(), [
    'approved',
    'failed',
    'generating',
    'ready',
    'rejected',
    'sending',
    'sent',
    'superseded',
    'unconfirmed',
  ]);
  const openIndex = Draft.schema
    .indexes()
    .find(([fieldsObj]) => fieldsObj.userId === 1 && fieldsObj.conversationId === 1);
  assert.ok(openIndex);
  assert.equal(openIndex[1].unique, true);
  assert.ok(openIndex[1].partialFilterExpression);
});

test('full successful lifecycle: generating -> ready -> approved -> sending -> sent', async () => {
  const { service, DraftModel } = makeService();
  let draft = await service.createDraft({
    userId: 'tenant-a',
    eventId: 'event-1',
    conversationId: 'thread-1',
    aiText: 'Draft body',
  });
  assert.equal(draft.status, 'generating');
  assert.equal(draft.version, 1);
  assert.equal(draft.history.length, 1);

  draft = await service.transitionDraft({ userId: 'tenant-a', id: draft._id, toStatus: 'ready', version: 1 });
  assert.equal(draft.status, 'ready');
  assert.equal(draft.version, 2);

  draft = await service.approveDraft({ userId: 'tenant-a', id: draft._id, version: 2 });
  assert.equal(draft.status, 'approved');
  assert.equal(draft.version, 3);
  assert.ok(draft.approvedAt);

  draft = await service.transitionDraft({ userId: 'tenant-a', id: draft._id, toStatus: 'sending', version: 3 });
  assert.equal(draft.status, 'sending');
  draft = await service.transitionDraft({
    userId: 'tenant-a',
    id: draft._id,
    toStatus: 'sent',
    version: 4,
    providerMessageId: 'gmail-msg-1',
  });
  assert.equal(draft.status, 'sent');
  assert.equal(draft.version, 5);
  assert.equal(draft.providerMessageId, 'gmail-msg-1');
  assert.equal(draft.history.length, 5);
  assert.equal(draft.history[draft.history.length - 1].fromStatus, 'sending');
  assert.equal(draft.history[draft.history.length - 1].toStatus, 'sent');
  assert.equal(DraftModel.docs.size, 1);
});

test('failure, unconfirmed, retry and rejection paths follow the state machine', async () => {
  const { service } = makeService();

  // Generation failure -> retry goes back to generating.
  let draft = await service.createDraft({
    userId: 'tenant-a',
    eventId: 'evt-1',
    conversationId: 'thread-fail-gen',
  });
  draft = await service.transitionDraft({
    userId: 'tenant-a',
    id: draft._id,
    toStatus: 'failed',
    version: draft.version,
    error: 'model timeout',
  });
  assert.equal(draft.status, 'failed');
  assert.equal(draft.lastError, 'model timeout');
  draft = await service.retryDraft({ userId: 'tenant-a', id: draft._id, version: draft.version });
  assert.equal(draft.status, 'generating');
  assert.equal(draft.lastError, null);

  // Approved send failure -> retry goes to sending.
  let sendDraft = await service.createDraft({
    userId: 'tenant-a',
    eventId: 'evt-2',
    conversationId: 'thread-fail-send',
    aiText: 'Reply',
  });
  sendDraft = await service.transitionDraft({ userId: 'tenant-a', id: sendDraft._id, toStatus: 'ready', version: sendDraft.version });
  sendDraft = await service.approveDraft({ userId: 'tenant-a', id: sendDraft._id, version: sendDraft.version });
  sendDraft = await service.transitionDraft({ userId: 'tenant-a', id: sendDraft._id, toStatus: 'sending', version: sendDraft.version });
  sendDraft = await service.transitionDraft({
    userId: 'tenant-a',
    id: sendDraft._id,
    toStatus: 'unconfirmed',
    version: sendDraft.version,
  });
  assert.equal(sendDraft.status, 'unconfirmed');
  sendDraft = await service.retryDraft({ userId: 'tenant-a', id: sendDraft._id, version: sendDraft.version });
  assert.equal(sendDraft.status, 'sending');
  sendDraft = await service.transitionDraft({
    userId: 'tenant-a',
    id: sendDraft._id,
    toStatus: 'failed',
    version: sendDraft.version,
    error: 'SMTP 503',
  });
  assert.equal(sendDraft.lastError, 'SMTP 503');
  sendDraft = await service.retryDraft({ userId: 'tenant-a', id: sendDraft._id, version: sendDraft.version });
  assert.equal(sendDraft.status, 'sending');
  sendDraft = await service.transitionDraft({ userId: 'tenant-a', id: sendDraft._id, toStatus: 'sent', version: sendDraft.version });
  assert.equal(sendDraft.status, 'sent');

  // Ready -> rejected, and rejected is terminal.
  let rejected = await service.createDraft({
    userId: 'tenant-a',
    eventId: 'evt-3',
    conversationId: 'thread-reject',
    status: 'ready',
  });
  rejected = await service.rejectDraft({ userId: 'tenant-a', id: rejected._id, version: rejected.version, reason: 'Not appropriate' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.history[rejected.history.length - 1].note, 'Not appropriate');
  await assert.rejects(
    () => service.approveDraft({ userId: 'tenant-a', id: rejected._id, version: rejected.version }),
    (err) => err.code === 'INVALID_TRANSITION'
  );
});

test('every valid transition matrix entry is allowed and invalid transitions are rejected', async () => {
  // Verify declarations cover all statuses with no duplicate entries.
  for (const status of DRAFT_STATUSES) {
    assert.ok(Array.isArray(ALLOWED_TRANSITIONS[status]), `missing transition list for ${status}`);
    for (const target of ALLOWED_TRANSITIONS[status]) {
      assert.equal(isValidTransition(status, target), true);
      assert.equal(DRAFT_STATUSES.includes(target), true);
    }
  }
  for (const terminal of ['sent', 'rejected', 'superseded']) {
    assert.deepEqual(ALLOWED_TRANSITIONS[terminal], []);
  }

  const { service } = makeService();
  const invalidPairs = [
    ['generating', 'approved'],
    ['generating', 'sent'],
    ['ready', 'sending'],
    ['ready', 'sent'],
    ['approved', 'sent'],
    ['approved', 'ready'],
    ['sending', 'approved'],
    ['sending', 'ready'],
    ['sent', 'ready'],
    ['rejected', 'approved'],
    ['superseded', 'ready'],
  ];
  for (const [from, to] of invalidPairs) {
    const draft = await service.createDraft({
      userId: 'tenant-a',
      conversationId: `thread-${from}-${to}-${Math.random()}`,
      status: from,
    });
    await assert.rejects(
      () => service.transitionDraft({ userId: 'tenant-a', id: draft._id, toStatus: to, version: draft.version }),
      (err) => err.code === 'INVALID_TRANSITION' && err.statusCode === 409,
      `expected ${from} -> ${to} to be rejected`
    );
  }
  await assert.rejects(
    () =>
      service.transitionDraft({
        userId: 'tenant-a',
        id: 'missing',
        toStatus: 'sent',
      }),
    (err) => err.code === 'DRAFT_NOT_FOUND'
  );
});

test('one open draft per conversation: creating a new draft supersedes prior open drafts', async () => {
  const { service, DraftModel } = makeService();
  const first = await service.createDraft({
    userId: 'tenant-a',
    eventId: 'evt-1',
    conversationId: 'thread-1',
    aiText: 'first',
  });
  const second = await service.createDraft({
    userId: 'tenant-a',
    eventId: 'evt-2',
    conversationId: 'thread-1',
    aiText: 'second',
  });

  const firstNow = await service.getDraft({ userId: 'tenant-a', id: first._id });
  assert.equal(firstNow.status, 'superseded');
  assert.equal(firstNow.version, 2);
  assert.equal(firstNow.history[firstNow.history.length - 1].toStatus, 'superseded');
  assert.equal(second.status, 'generating');

  const open = (await service.listDrafts({ userId: 'tenant-a', conversationId: 'thread-1' })).filter(
    (d) => OPEN_STATUSES.includes(d.status)
  );
  assert.equal(open.length, 1);
  assert.equal(open[0]._id, second._id);

  // Terminal drafts do not supersede an open draft in another conversation.
  const otherConversation = await service.createDraft({
    userId: 'tenant-a',
    conversationId: 'thread-2',
  });
  assert.equal(otherConversation.status, 'generating');
  assert.equal((await service.getDraft({ userId: 'tenant-a', id: second._id })).status, 'generating');

  // A different tenant has its own open-draft namespace.
  const tenantB = await service.createDraft({
    userId: 'tenant-b',
    conversationId: 'thread-1',
    aiText: 'tenant b',
  });
  assert.equal(tenantB.status, 'generating');
  assert.equal((await service.getDraft({ userId: 'tenant-a', id: second._id })).status, 'generating');
  assert.equal(DraftModel.docs.size, 4);
});

test('version-based optimistic concurrency rejects stale versions without mutating', async () => {
  const { service } = makeService();
  let draft = await service.createDraft({
    userId: 'tenant-a',
    conversationId: 'thread-v',
    aiText: 'original',
  });
  draft = await service.transitionDraft({ userId: 'tenant-a', id: draft._id, toStatus: 'ready', version: 1 });
  assert.equal(draft.version, 2);

  await assert.rejects(
    () => service.updateDraft({ userId: 'tenant-a', id: draft._id, version: 1, finalText: 'stale edit' }),
    (err) => err.code === 'VERSION_CONFLICT' && err.statusCode === 409 && err.currentVersion === 2
  );
  const afterStale = await service.getDraft({ userId: 'tenant-a', id: draft._id });
  assert.equal(afterStale.version, 2);
  assert.equal(afterStale.finalText, null);

  await assert.rejects(
    () => service.approveDraft({ userId: 'tenant-a', id: draft._id, version: 1 }),
    (err) => err.code === 'VERSION_CONFLICT'
  );
  await assert.rejects(
    () => service.updateDraft({ userId: 'tenant-a', id: draft._id, finalText: 'no version' }),
    (err) => err.code === 'VERSION_REQUIRED'
  );

  const updated = await service.updateDraft({
    userId: 'tenant-a',
    id: draft._id,
    version: 2,
    finalText: 'updated text',
  });
  assert.equal(updated.version, 3);
  assert.equal(updated.finalText, 'updated text');

  // Concurrent updates using the same version: only one wins.
  const results = await Promise.allSettled([
    service.updateDraft({ userId: 'tenant-a', id: draft._id, version: 3, finalText: 'A' }),
    service.updateDraft({ userId: 'tenant-a', id: draft._id, version: 3, finalText: 'B' }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
  const rejected = results.find((r) => r.status === 'rejected').reason;
  assert.equal(rejected.code, 'VERSION_CONFLICT');
});

test('cross-tenant access is denied and every query filter includes userId', async () => {
  const { service, DraftModel } = makeService();
  let tenantADraft = await service.createDraft({
    userId: 'tenant-a',
    conversationId: 'thread-a',
    aiText: 'TENANT_A_SECRET',
  });
  tenantADraft = await service.transitionDraft({ userId: 'tenant-a', id: tenantADraft._id, toStatus: 'ready', version: 1 });
  await service.createDraft({
    userId: 'tenant-b',
    conversationId: 'thread-b',
    aiText: 'TENANT_B_SECRET',
  });

  const listA = await service.listDrafts({ userId: 'tenant-a' });
  assert.equal(listA.length, 1);
  assert.equal(listA[0].aiText, 'TENANT_A_SECRET');
  const listB = await service.listDrafts({ userId: 'tenant-b' });
  assert.equal(listB.length, 1);
  assert.equal(listB[0].aiText, 'TENANT_B_SECRET');

  // Tenant B cannot read or mutate tenant A's draft.
  for (const action of [
    () => service.getDraft({ userId: 'tenant-b', id: tenantADraft._id }),
    () => service.updateDraft({ userId: 'tenant-b', id: tenantADraft._id, version: tenantADraft.version, finalText: 'hacked' }),
    () => service.approveDraft({ userId: 'tenant-b', id: tenantADraft._id, version: tenantADraft.version }),
    () => service.rejectDraft({ userId: 'tenant-b', id: tenantADraft._id, version: tenantADraft.version }),
    () => service.retryDraft({ userId: 'tenant-b', id: tenantADraft._id, version: tenantADraft.version }),
    () => service.transitionDraft({ userId: 'tenant-b', id: tenantADraft._id, toStatus: 'approved', version: tenantADraft.version }),
  ]) {
    await assert.rejects(action, (err) => err.code === 'DRAFT_NOT_FOUND' && err.statusCode === 404);
  }
  const unchanged = await service.getDraft({ userId: 'tenant-a', id: tenantADraft._id });
  assert.equal(unchanged.status, 'ready');
  assert.equal(unchanged.finalText, null);
  assert.equal(unchanged.version, 2);

  // Every query issued by the service must be tenant scoped.
  assert.equal(DraftModel.queries.length > 0, true);
  assert.equal(
    DraftModel.queries.every((q) => q && q.userId === 'tenant-a' || q.userId === 'tenant-b'),
    true
  );
  assert.equal(
    DraftModel.queries.some((q) => !Object.prototype.hasOwnProperty.call(q, 'userId')),
    false
  );

  await assert.rejects(
    () => service.listDrafts({}),
    (err) => err.code === 'USER_ID_REQUIRED'
  );
});

test('draft HTTP endpoints authenticate, list, edit, approve, reject and retry', async () => {
  const { service } = makeService();
  const app = express();
  app.use(express.json());
  const fakeAuth = (req, res, next) => {
    const userId = req.headers['x-user-id'];
    if (!userId) return res.status(401).json({ success: false, message: 'Not authenticated.' });
    req.userId = userId;
    req.userEmail = `${userId}@example.com`;
    req.user = { id: userId, email: `${userId}@example.com` };
    next();
  };
  app.use('/api/drafts', createDraftsRouter(service, fakeAuth));

  let d = await service.createDraft({
    userId: 'tenant-a',
    eventId: 'evt-http',
    conversationId: 'thread-http',
    aiText: 'http draft',
  });
  d = await service.transitionDraft({ userId: 'tenant-a', id: d._id, toStatus: 'ready', version: 1 });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/api/drafts`;
  try {
    const unauth = await fetch(base);
    assert.equal(unauth.status, 401);

    const listRes = await fetch(`${base}?status=ready`, {
      headers: { 'x-user-id': 'tenant-a' },
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.success, true);
    assert.equal(listBody.count, 1);
    assert.equal(listBody.data[0]._id, d._id);

    const crossList = await fetch(`${base}?status=ready`, {
      headers: { 'x-user-id': 'tenant-b' },
    });
    assert.equal((await crossList.json()).count, 0);

    const patchRes = await fetch(`${base}/${d._id}`, {
      method: 'PATCH',
      headers: { 'x-user-id': 'tenant-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 2, finalText: 'Edited final text' }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.data.finalText, 'Edited final text');
    assert.equal(patched.data.version, 3);

    const staleRes = await fetch(`${base}/${d._id}`, {
      method: 'PATCH',
      headers: { 'x-user-id': 'tenant-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 2, finalText: 'stale' }),
    });
    assert.equal(staleRes.status, 409);
    assert.equal((await staleRes.json()).code, 'VERSION_CONFLICT');

    const approveRes = await fetch(`${base}/${d._id}/approve`, {
      method: 'POST',
      headers: { 'x-user-id': 'tenant-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 3 }),
    });
    assert.equal(approveRes.status, 200);
    assert.equal((await approveRes.json()).data.status, 'approved');

    const rejectAfterApprove = await fetch(`${base}/${d._id}/reject`, {
      method: 'POST',
      headers: { 'x-user-id': 'tenant-b', 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 4 }),
    });
    assert.equal(rejectAfterApprove.status, 404);

    const retryInvalid = await fetch(`${base}/${d._id}/retry`, {
      method: 'POST',
      headers: { 'x-user-id': 'tenant-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 4 }),
    });
    assert.equal(retryInvalid.status, 409);
    assert.equal((await retryInvalid.json()).code, 'INVALID_TRANSITION');

    // Build a failed approved draft and retry it through HTTP.
    let failed = await service.createDraft({
      userId: 'tenant-a',
      conversationId: 'thread-retry-http',
      aiText: 'retry me',
    });
    failed = await service.transitionDraft({ userId: 'tenant-a', id: failed._id, toStatus: 'ready', version: 1 });
    failed = await service.approveDraft({ userId: 'tenant-a', id: failed._id, version: 2 });
    failed = await service.transitionDraft({ userId: 'tenant-a', id: failed._id, toStatus: 'sending', version: 3 });
    failed = await service.transitionDraft({
      userId: 'tenant-a',
      id: failed._id,
      toStatus: 'failed',
      version: 4,
      error: 'network',
    });
    const retryRes = await fetch(`${base}/${failed._id}/retry`, {
      method: 'POST',
      headers: { 'x-user-id': 'tenant-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 5 }),
    });
    assert.equal(retryRes.status, 200);
    const retried = await retryRes.json();
    assert.equal(retried.data.status, 'sending');
    assert.equal(retried.data.lastError, null);

    let readyToReject = await service.createDraft({
      userId: 'tenant-a',
      conversationId: 'thread-reject-http',
      aiText: 'reject me',
    });
    readyToReject = await service.transitionDraft({
      userId: 'tenant-a',
      id: readyToReject._id,
      toStatus: 'ready',
      version: 1,
    });
    const rejectRes = await fetch(`${base}/${readyToReject._id}/reject`, {
      method: 'POST',
      headers: { 'x-user-id': 'tenant-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 2, reason: 'stop' }),
    });
    assert.equal(rejectRes.status, 200);
    assert.equal((await rejectRes.json()).data.status, 'rejected');
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

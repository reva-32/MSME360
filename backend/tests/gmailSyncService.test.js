'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createGmailSyncService } = require('../services/gmailSyncService');

function createHarness(options = {}) {
  const tenant = {
    _id: 'tenant-1',
    lastGmailHistoryId: options.initialCursor !== undefined ? options.initialCursor : '100',
    ...(options.tenant || {}),
  };
  const fetchedMessages = options.fetchedMessages || {};

  const messages = new Map();
  const events = new Map();
  const state = {
    tenant,
    messages,
    events,
    historyStarts: [],
    fetchCalls: [],
    saveAttempts: [],
    eventAttempts: [],
    currentHistoryId: options.currentHistoryId || '999',
    fetchFailures: new Map(),
    saveFailures: new Map(),
    eventFailures: new Map(),
    raceDuplicateMessageIds: new Set(),
  };

  // records: [{ historyId: '101', messages: [{ messageId: 'm1' }] }]
  const allRecords = options.records || [];

  const gmailService = {
    async listHistory(tenantId, startHistoryId) {
      state.historyStarts.push(String(startHistoryId));
      if (options.listHistoryError) throw options.listHistoryError;
      return allRecords.filter(
        (record) => BigInt(String(record.historyId)) > BigInt(String(startHistoryId))
      );
    },

    async getCurrentHistoryId() {
      return state.currentHistoryId;
    },

    async fetchMessageById(tenantId, messageId) {
      state.fetchCalls.push(messageId);
      if (state.fetchFailures.get(messageId) > 0) {
        state.fetchFailures.set(messageId, state.fetchFailures.get(messageId) - 1);
        const err = new Error(`fetch failed for ${messageId}`);
        err.code = 'FETCH_FAILED';
        throw err;
      }
      return {
        messageId,
        from: `${messageId}@example.com`,
        subject: `Subject ${messageId}`,
        snippet: `Snippet ${messageId}`,
        rawPayload: { id: messageId },
        ...(fetchedMessages[messageId] || {}),
      };
    },
  };

  const User = {
    async findById() {
      return tenant;
    },
    async findByIdAndUpdate(id, update) {
      assert.equal(id, tenant._id);
      if (update.lastGmailHistoryId !== undefined) {
        tenant.lastGmailHistoryId = update.lastGmailHistoryId;
      }
      return tenant;
    },
  };

  const Message = {
    async findOne(filter) {
      const key = `${filter.tenantId}:${filter.externalId}`;
      return messages.get(key) || null;
    },
    async findOneAndUpdate(filter, update) {
      const key = `${filter.tenantId}:${filter.externalId}`;
      const messageId = filter.externalId;
      state.saveAttempts.push(messageId);

      if (state.saveFailures.get(messageId) > 0) {
        state.saveFailures.set(messageId, state.saveFailures.get(messageId) - 1);
        const err = new Error(`save failed for ${messageId}`);
        err.code = 'SAVE_FAILED';
        throw err;
      }

      if (messages.has(key)) return messages.get(key);
      const doc = { ...update.$setOnInsert, _id: `msg-${messageId}` };
      messages.set(key, doc);
      return doc;
    },
  };

  const DecisionEvent = {
    async findOne(filter) {
      if (state.raceDuplicateMessageIds.has(filter['content.gmailMessageId'])) {
        return null;
      }
      const key = `${filter.userId}:${filter['content.gmailMessageId']}`;
      return events.get(key) || null;
    },
    async create(doc) {
      const messageId = doc.content.gmailMessageId;
      state.eventAttempts.push(messageId);

      if (state.eventFailures.get(messageId) > 0) {
        state.eventFailures.set(messageId, state.eventFailures.get(messageId) - 1);
        throw new Error(`event save failed for ${messageId}`);
      }

      const key = `${doc.userId}:${messageId}`;
      if (events.has(key) || state.raceDuplicateMessageIds.has(messageId)) {
        const err = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      }
      events.set(key, doc);
      return doc;
    },
  };

  const sync = createGmailSyncService({
    User,
    Message,
    DecisionEvent,
    gmailService,
  });

  return { state, sync, tenant, User, Message, DecisionEvent, gmailService };
}

test('pagination: consumes every history page and saves every message before advancing cursor', async () => {
  const harness = createHarness({
    initialCursor: '100',
    records: [
      { historyId: '101', messages: [{ messageId: 'm1' }, { messageId: 'm2' }] },
      { historyId: '102', messages: [{ messageId: 'm3' }] },
      { historyId: '103', messages: [] },
    ],
  });

  const result = await harness.sync.syncFromPush(harness.tenant, '103');

  assert.equal(result.success, true);
  assert.equal(result.saved, 3);
  assert.equal(result.duplicates, 0);
  assert.equal(result.cursor, '103');
  assert.equal(harness.tenant.lastGmailHistoryId, '103');
  assert.deepEqual(
    Array.from(harness.state.messages.keys()).sort(),
    ['tenant-1:m1', 'tenant-1:m2', 'tenant-1:m3']
  );
  assert.equal(harness.state.events.size, 3);
});

test('pagination: cursor advances per history record, so a later failure never skips earlier saved records', async () => {
  const harness = createHarness({
    initialCursor: '100',
    records: [
      { historyId: '101', messages: [{ messageId: 'm1' }] },
      { historyId: '102', messages: [{ messageId: 'm2' }] },
      { historyId: '103', messages: [{ messageId: 'm3' }] },
    ],
  });
  // Fail m2 only on first attempt.
  harness.state.fetchFailures.set('m2', 1);

  await assert.rejects(
    () => harness.sync.syncFromPush(harness.tenant, '103'),
    (err) => {
      assert.equal(err.code, 'GMAIL_SYNC_PARTIAL_FAILURE');
      assert.equal(err.failedMessageId, 'm2');
      assert.equal(err.cursor, '101');
      return true;
    }
  );

  // m1 is saved; cursor stopped at 101, not at 103 and not at 102.
  assert.equal(harness.tenant.lastGmailHistoryId, '101');
  assert.ok(harness.state.messages.has('tenant-1:m1'));
  assert.equal(harness.state.messages.has('tenant-1:m2'), false);
  assert.equal(harness.state.messages.has('tenant-1:m3'), false);

  // Retry resumes from 101 and completes.
  const retry = await harness.sync.syncFromPush(harness.tenant, '103');
  assert.equal(retry.success, true);
  assert.equal(retry.cursor, '103');
  assert.deepEqual(harness.state.historyStarts, ['100', '101']);
  assert.equal(harness.tenant.lastGmailHistoryId, '103');
  assert.equal(harness.state.messages.size, 3);
  assert.equal(harness.state.events.size, 3);
  // m1 must not be fetched again.
  assert.equal(harness.state.fetchCalls.filter((id) => id === 'm1').length, 1);
});

test('partial failure: a save error does not advance past the unsaved message and retry succeeds', async () => {
  const harness = createHarness({
    initialCursor: '100',
    records: [
      { historyId: '101', messages: [{ messageId: 'm1' }] },
      { historyId: '102', messages: [{ messageId: 'm2' }] },
    ],
  });
  harness.state.saveFailures.set('m2', 1);

  await assert.rejects(
    () => harness.sync.syncManual(harness.tenant),
    (err) => {
      assert.equal(err.failedMessageId, 'm2');
      assert.equal(err.failedHistoryId, '102');
      return true;
    }
  );

  assert.equal(harness.tenant.lastGmailHistoryId, '101');
  assert.equal(harness.state.messages.has('tenant-1:m2'), false);

  const retry = await harness.sync.syncManual(harness.tenant);
  assert.equal(retry.success, true);
  assert.equal(retry.cursor, '999');
  assert.equal(harness.tenant.lastGmailHistoryId, '999');
  assert.equal(harness.state.messages.has('tenant-1:m2'), true);
});

test('retry: crash after Message save but before DecisionEvent is repaired without refetching', async () => {
  const harness = createHarness({
    initialCursor: '100',
    records: [
      { historyId: '101', messages: [{ messageId: 'm1' }] },
      { historyId: '102', messages: [{ messageId: 'm2' }] },
    ],
  });
  harness.state.eventFailures.set('m2', 1);

  await assert.rejects(
    () => harness.sync.syncFromPush(harness.tenant, '102'),
    (err) => err.failedMessageId === 'm2'
  );

  // Message m2 was saved, but event failed, so cursor stayed at 101.
  assert.equal(harness.tenant.lastGmailHistoryId, '101');
  assert.equal(harness.state.messages.has('tenant-1:m2'), true);
  assert.equal(harness.state.events.has('tenant-1:m2'), false);

  const retry = await harness.sync.syncFromPush(harness.tenant, '102');
  assert.equal(retry.success, true);
  assert.equal(retry.cursor, '102');
  assert.equal(harness.state.events.has('tenant-1:m2'), true);
  assert.equal(harness.state.fetchCalls.filter((id) => id === 'm2').length, 1);
  assert.equal(harness.state.messages.size, 2);
});

test('duplicates: repeated sync and duplicate history entries save each message once', async () => {
  const harness = createHarness({
    initialCursor: '100',
    records: [
      { historyId: '101', messages: [{ messageId: 'm1' }, { messageId: 'm1' }] },
      { historyId: '102', messages: [{ messageId: 'm2' }] },
    ],
  });

  const first = await harness.sync.syncFromPush(harness.tenant, '102');
  assert.equal(first.success, true);
  assert.equal(first.cursor, '102');
  assert.equal(harness.state.messages.size, 2);
  assert.equal(harness.state.events.size, 2);
  assert.equal(harness.state.fetchCalls.filter((id) => id === 'm1').length, 1);

  // Simulate the same history being replayed because a stale push/cursor
  // pointed backwards.
  harness.tenant.lastGmailHistoryId = '100';
  const second = await harness.sync.syncFromPush(harness.tenant, '102');
  assert.equal(second.success, true);
  assert.equal(second.saved, 0);
  assert.equal(second.duplicates, 3);
  assert.equal(harness.state.messages.size, 2);
  assert.equal(harness.state.events.size, 2);
  assert.equal(harness.state.fetchCalls.length, 2);
});

test('duplicates: unique-index E11000 race is treated as already processed, not failure', async () => {
  const harness = createHarness({
    initialCursor: '100',
    records: [{ historyId: '101', messages: [{ messageId: 'm1' }] }],
  });
  // findOne misses the existing event (concurrent writer) and create trips 11000.
  harness.state.raceDuplicateMessageIds.add('m1');

  const result = await harness.sync.syncFromPush(harness.tenant, '101');
  assert.equal(result.success, true);
  assert.equal(result.cursor, '101');
  assert.equal(harness.tenant.lastGmailHistoryId, '101');
  assert.equal(harness.state.messages.has('tenant-1:m1'), true);
});

test('baseline: first sync with no cursor records historyId without fetching messages', async () => {
  const harness = createHarness({
    initialCursor: null,
    records: [{ historyId: '101', messages: [{ messageId: 'm1' }] }],
  });

  const result = await harness.sync.syncFromPush(harness.tenant, '200');
  assert.equal(result.baseline, true);
  assert.equal(result.cursor, '200');
  assert.equal(harness.tenant.lastGmailHistoryId, '200');
  assert.equal(harness.state.fetchCalls.length, 0);
  assert.equal(harness.state.historyStarts.length, 0);
});

test('manual sync uses the same engine and targets the mailbox current historyId', async () => {
  const harness = createHarness({
    initialCursor: '100',
    currentHistoryId: '105',
    records: [
      { historyId: '101', messages: [{ messageId: 'm1' }] },
      { historyId: '102', messages: [{ messageId: 'm2' }] },
    ],
  });

  const result = await harness.sync.syncManual(harness.tenant._id);
  assert.equal(result.trigger, 'manual');
  assert.equal(result.saved, 2);
  assert.equal(result.cursor, '105');
  assert.equal(harness.tenant.lastGmailHistoryId, '105');
});

test('listHistory failure leaves cursor untouched and sync is retryable', async () => {
  const harness = createHarness({
    initialCursor: '100',
    records: [{ historyId: '101', messages: [{ messageId: 'm1' }] }],
    listHistoryError: new Error('history list page 2 failed'),
  });

  await assert.rejects(() => harness.sync.syncFromPush(harness.tenant, '101'));
  assert.equal(harness.tenant.lastGmailHistoryId, '100');

  delete harness.gmailService.listHistory;
  harness.gmailService.listHistory = async (tenantId, start) => {
    if (BigInt(start) >= 100n) {
      return [{ historyId: '101', messages: [{ messageId: 'm1' }] }];
    }
    return [];
  };
  const retry = await harness.sync.syncFromPush(harness.tenant, '101');
  assert.equal(retry.success, true);
  assert.equal(harness.tenant.lastGmailHistoryId, '101');
});

test('expired history cursor (404) performs recent-inbox resync instead of jumping the cursor', async () => {
  const harness = createHarness({
    initialCursor: '100',
    records: [{ historyId: '101', messages: [{ messageId: 'unused' }] }],
  });
  const expiredError = new Error('Requested entity was not found.');
  expiredError.code = 404;
  harness.gmailService.listHistory = async () => {
    throw expiredError;
  };
  harness.gmailService.listRecentInboxMessageIds = async () => ['recent-1', 'recent-2'];

  const result = await harness.sync.syncFromPush(harness.tenant, '150');

  assert.equal(result.success, true);
  assert.equal(result.resynced, true);
  assert.equal(result.expiredCursor, '100');
  assert.equal(result.cursor, '150');
  assert.equal(result.saved, 2);
  assert.equal(harness.tenant.lastGmailHistoryId, '150');
  assert.ok(harness.state.messages.has('tenant-1:recent-1'));
  assert.ok(harness.state.messages.has('tenant-1:recent-2'));
  assert.equal(harness.state.fetchCalls.length, 2);
});

test('expired history resync failure leaves old cursor so retry recovers all recent messages', async () => {
  const harness = createHarness({
    initialCursor: '100',
    records: [],
  });
  const expiredError = new Error('history cursor expired');
  expiredError.response = { status: 404 };
  harness.gmailService.listHistory = async () => {
    throw expiredError;
  };
  harness.gmailService.listRecentInboxMessageIds = async () => ['recent-1', 'recent-2'];
  harness.state.fetchFailures.set('recent-2', 1);

  await assert.rejects(
    () => harness.sync.syncFromPush(harness.tenant, '150'),
    (err) => {
      assert.equal(err.code, 'GMAIL_SYNC_RESYNC_FAILURE');
      assert.equal(err.failedMessageId, 'recent-2');
      assert.equal(err.cursor, '100');
      return true;
    }
  );

  // Cursor was NOT silently jumped to the newest historyId.
  assert.equal(harness.tenant.lastGmailHistoryId, '100');
  assert.equal(harness.state.messages.has('tenant-1:recent-1'), true);
  assert.equal(harness.state.messages.has('tenant-1:recent-2'), false);

  const retry = await harness.sync.syncFromPush(harness.tenant, '150');
  assert.equal(retry.resynced, true);
  assert.equal(retry.cursor, '150');
  assert.equal(harness.tenant.lastGmailHistoryId, '150');
  assert.equal(harness.state.messages.size, 2);
  assert.equal(harness.state.fetchCalls.filter((id) => id === 'recent-1').length, 1);
});

test('message filtering: filtered emails stay in the inbox with status filtered and skip downstream audit/AI work', async () => {
  const harness = createHarness({
    initialCursor: '100',
    tenant: { googleEmail: 'owner@msme.example' },
    records: [
      {
        historyId: '101',
        messages: [
          { messageId: 'promo-1' },
          { messageId: 'self-1' },
          { messageId: 'lead-1' },
        ],
      },
    ],
    fetchedMessages: {
      'promo-1': {
        from: 'Deals <deals@shop.example>',
        subject: 'Mega Sale - Flat 50% Off This Weekend!',
        text: 'Shop now and save up to 50%. Offer ends Sunday. Unsubscribe from this list.',
        headers: {},
        labelIds: ['INBOX'],
      },
      'self-1': {
        from: 'Owner <owner@msme.example>',
        subject: 'Following up with a vendor',
        text: 'Please share your catalogue.',
        headers: {},
        labelIds: ['INBOX'],
      },
      'lead-1': {
        from: 'Priya <priya@customer.example>',
        subject: 'Need quote for 100 units',
        text: 'Please share your best price and delivery timeline.',
        headers: {},
        labelIds: ['INBOX'],
      },
    },
  });

  const first = await harness.sync.syncFromPush(harness.tenant, '101');
  assert.equal(first.success, true);
  assert.equal(first.saved, 3);
  assert.equal(first.filtered, 2);

  const promo = harness.state.messages.get('tenant-1:promo-1');
  const selfSent = harness.state.messages.get('tenant-1:self-1');
  const lead = harness.state.messages.get('tenant-1:lead-1');

  assert.equal(promo.status, 'filtered');
  assert.equal(promo.filterCategory, 'promotion');
  assert.equal(promo.filterReasonCode, 'PROMOTIONAL_CONTENT');
  assert.match(promo.filterReason, /promotional\/marketing/i);
  assert.equal(promo.filterDecision.filtered, true);
  assert.equal(promo.filterDecision.shouldRunAI, false);
  assert.equal(promo.filterDecision.shouldCreateCustomer, false);
  assert.equal(promo.filterDecision.shouldIngestHindsight, false);

  assert.equal(selfSent.status, 'filtered');
  assert.equal(selfSent.filterCategory, 'self_sent');

  // Genuine customer enquiry still follows the normal path.
  assert.equal(lead.status, 'pending');
  assert.equal(lead.category, 'Inquiry');
  assert.equal(lead.filterDecision, undefined);

  // Only the genuine lead creates an audit/classifier event.
  assert.equal(harness.state.events.size, 1);
  assert.equal(harness.state.events.has('tenant-1:lead-1'), true);
  assert.equal(harness.state.events.has('tenant-1:promo-1'), false);
  assert.equal(harness.state.events.has('tenant-1:self-1'), false);

  // Replaying the same history must not refetch or create audit events for
  // the filtered messages.
  harness.tenant.lastGmailHistoryId = '100';
  const replay = await harness.sync.syncFromPush(harness.tenant, '101');
  assert.equal(replay.saved, 0);
  assert.equal(replay.duplicates, 3);
  assert.equal(replay.filtered, 2);
  assert.equal(harness.state.events.size, 1);
  assert.equal(harness.state.fetchCalls.filter((id) => id === 'promo-1').length, 1);
  assert.equal(harness.state.fetchCalls.filter((id) => id === 'self-1').length, 1);
});

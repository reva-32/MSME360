'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { createReplyDraftService } = require('../services/replyDraftService');
const { createDraftService } = require('../services/draftService');
const { createGenerateDraftHandler } = require('../controllers/replyDraftController');

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createFakeDraftModel() {
  let seq = 0;
  const docs = new Map();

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

  return {
    docs,
    async create(doc) {
      const now = new Date().toISOString();
      const record = {
        _id: `draft-${++seq}`,
        eventId: null,
        analysis: null,
        contextMeta: null,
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
      return clone(Array.from(docs.values()).filter((doc) => matches(doc, filter)));
    },
    async findOne(filter = {}) {
      const found = Array.from(docs.values()).find((doc) => matches(doc, filter));
      return found ? clone(found) : null;
    },
    async findOneAndUpdate(filter, update) {
      const found = Array.from(docs.values()).find((doc) => matches(doc, filter));
      if (!found) return null;
      applyUpdate(found, update);
      found.updatedAt = new Date().toISOString();
      return clone(found);
    },
    async updateOne(filter, update) {
      const found = Array.from(docs.values()).find((doc) => matches(doc, filter));
      if (!found) return { modifiedCount: 0 };
      applyUpdate(found, update);
      return { modifiedCount: 1 };
    },
  };
}

function createFakeEventModel(events) {
  return {
    async findOne(filter = {}) {
      return (
        events.find((event) => {
          if (filter.userId && event.userId !== filter.userId) return false;
          if (filter._id && event._id !== filter._id) return false;
          if (filter['content.gmailMessageId'] && event.content?.gmailMessageId !== filter['content.gmailMessageId']) {
            return false;
          }
          return Boolean(filter._id || filter['content.gmailMessageId']);
        }) || null
      );
    },
  };
}

function createFakeMessageModel(messages) {
  return {
    async findOne(filter = {}) {
      return (
        messages.find((message) => {
          if (filter.tenantId && message.tenantId !== filter.tenantId) return false;
          if (filter.externalId && message.externalId !== filter.externalId) return false;
          if (filter._id && message._id !== filter._id) return false;
          return Boolean(filter.externalId || filter._id);
        }) || null
      );
    },
  };
}

const BASE_EVENT = {
  _id: 'event-1',
  userId: 'tenant-a',
  content: { gmailMessageId: 'gmail-1', sender: 'Asha <asha@example.com>' },
};

const BASE_MESSAGE = {
  _id: 'msg-1',
  tenantId: 'tenant-a',
  externalId: 'gmail-1',
  threadId: 'thread-1',
  sender: 'Asha <asha@example.com>',
  subject: 'Order for steel bottles',
  text: 'Need 10 steel bottles',
};

const BASE_CONTEXT = {
  customer: { name: 'Asha Rao', email: 'asha@example.com' },
  customers: [{ name: 'Asha Rao', email: 'asha@example.com' }],
  products: [
    {
      sku: 'SB-1',
      name: 'Steel Bottle',
      unitPrice: 250,
      currency: 'INR',
      unit: 'piece',
      availableStock: 12,
      stockKnown: true,
      description: '1 litre insulated steel bottle',
    },
  ],
  inventory: [],
  conversation: { messages: [] },
  history: { invoices: [], decisionEvents: [] },
  meta: { missing: [], counts: { products: 1 } },
};

function createFakeOrderModel() {
  const orders = [];
  return {
    orders,
    async findOne(filter = {}) {
      return orders.find((order) => order.userId === filter.userId
        && order.sourceMessageId === filter.sourceMessageId) || null;
    },
    async createFromEmail(userId, lineItems, metadata = {}) {
      const order = {
        _id: `order-${orders.length + 1}`,
        userId,
        sourceMessageId: metadata.sourceMessageId,
        requestedDeliveryDate: metadata.requestedDeliveryDate,
        items: lineItems,
        status: 'proposed',
      };
      orders.push(order);
      return order;
    },
  };
}

function makeHarness({
  events = [clone(BASE_EVENT)],
  messages = [clone(BASE_MESSAGE)],
  analysis,
  context = clone(BASE_CONTEXT),
  orderModel,
} = {}) {
  const DraftModel = createFakeDraftModel();
  const draftService = createDraftService({ DraftModel });
  let analyzeCalls = 0;
  let contextCalls = 0;

  const service = createReplyDraftService({
    DecisionEvent: createFakeEventModel(events),
    Message: createFakeMessageModel(messages),
    Order: orderModel,
    analyzeMessage: async () => {
      analyzeCalls += 1;
      return typeof analysis === 'function' ? analysis() : analysis;
    },
    buildContext: async () => {
      contextCalls += 1;
      return context;
    },
    draftService,
  });

  return {
    service,
    DraftModel,
    draftService,
    orderModel,
    get analyzeCalls() {
      return analyzeCalls;
    },
    get contextCalls() {
      return contextCalls;
    },
  };
}

test('creates one owner-reviewable order proposal from a complete order message', async () => {
  const orderModel = createFakeOrderModel();
  const analysis = {
    intent: 'order',
    confidence: 0.94,
    needs_attention: false,
    summary: 'Order for 10 steel bottles',
    products: [{ name: 'Steel Bottle', quantity: 10, unit: 'piece', sku: 'SB-1' }],
    requested_delivery_date: '2026-01-15',
    customer_details: { name: 'Asha Rao', email: 'asha@example.com' },
  };
  const { service } = makeHarness({ analysis, orderModel });

  const firstDraft = await service.generateReplyDraft({ userId: 'tenant-a', eventId: 'event-1' });
  const secondDraft = await service.generateReplyDraft({ userId: 'tenant-a', eventId: 'event-1' });

  assert.equal(orderModel.orders.length, 1);
  assert.equal(orderModel.orders[0].status, 'proposed');
  assert.equal(orderModel.orders[0].sourceMessageId, 'msg-1');
  assert.equal(orderModel.orders[0].items[0].quantityRequested, 10);
  assert.equal(orderModel.orders[0].requestedDeliveryDate, '2026-01-15');
  assert.equal(firstDraft.contextMeta.proposedOrderId, 'order-1');
  assert.equal(secondDraft.contextMeta.proposedOrderId, 'order-1');
});

test('does not create an order proposal when any product quantity is missing', async () => {
  const orderModel = createFakeOrderModel();
  const analysis = {
    intent: 'order',
    confidence: 0.8,
    products: [{ name: 'Steel Bottle', quantity: null }],
  };
  await makeHarness({ analysis, orderModel }).service.generateReplyDraft({ userId: 'tenant-a', eventId: 'event-1' });
  assert.equal(orderModel.orders.length, 0);
});

test('generates grounded ready drafts for order, enquiry, complaint and payment intents', async () => {
  const cases = [
    {
      intent: 'order',
      analysis: {
        intent: 'order',
        confidence: 0.93,
        needs_attention: false,
        summary: 'Order for 10 steel bottles',
        products: [{ name: 'Steel Bottle', quantity: 10, unit: 'piece' }],
        requested_delivery_date: '2026-01-15',
        customer_details: { name: 'Asha Rao' },
      },
      context: clone(BASE_CONTEXT),
      expected: [/Asha Rao/, /INR 250/, /12 piece available/, /2026-01-15/, /cannot confirm delivery/i],
    },
    {
      intent: 'enquiry',
      analysis: {
        intent: 'enquiry',
        confidence: 0.88,
        needs_attention: false,
        summary: 'Pricing enquiry',
        products: [{ name: 'Steel Bottle', quantity: 2, unit: 'piece' }],
        requested_delivery_date: null,
        customer_details: { name: 'Asha Rao' },
      },
      context: clone(BASE_CONTEXT),
      expected: [/Thank you for your enquiry/, /INR 250/, /12 piece available/],
    },
    {
      intent: 'complaint',
      analysis: {
        intent: 'complaint',
        confidence: 0.8,
        needs_attention: true,
        attention_reason: 'Complaint requires manual review',
        summary: 'Damaged bottle complaint',
        products: [{ name: 'Steel Bottle', quantity: 1, unit: 'piece' }],
        requested_delivery_date: null,
        customer_details: { name: 'Asha Rao' },
      },
      context: { ...clone(BASE_CONTEXT), product: null, products: [], inventory: [] },
      expected: [/sorry/i, /review your complaint/i, /cannot confirm a resolution timeline/i],
    },
    {
      intent: 'payment',
      analysis: {
        intent: 'payment',
        confidence: 0.9,
        needs_attention: false,
        summary: 'Payment status query',
        products: [],
        requested_delivery_date: null,
        customer_details: { name: 'Asha Rao' },
      },
      context: {
        ...clone(BASE_CONTEXT),
        history: {
          invoices: [
            { invoiceNumber: 'INV-2026-0042', amountDue: 1250, currency: 'INR' },
          ],
          decisionEvents: [],
        },
      },
      expected: [/INV-2026-0042/, /INR 1250/, /verify the payment status/i],
    },
  ];

  for (const item of cases) {
    const { service } = makeHarness({ analysis: item.analysis, context: item.context });
    const draft = await service.generateReplyDraft({ userId: 'tenant-a', eventId: 'event-1' });

    assert.equal(draft.status, 'ready', `${item.intent} draft should be ready`);
    assert.equal(draft.analysis.intent, item.intent);
    assert.equal(draft.analysis.confidence, item.analysis.confidence);
    assert.equal(typeof draft.analysis.needs_attention, 'boolean');
    assert.ok(draft.aiText.length > 40);
    assert.equal(draft.finalText, draft.aiText);
    assert.equal(draft.approvedAt, null);
    assert.equal(draft.providerMessageId, null);
    assert.notEqual(draft.status, 'sent');
    for (const pattern of item.expected) {
      assert.match(draft.aiText, pattern, `${item.intent} reply should match ${pattern}`);
    }
    if (item.intent === 'payment') {
      // Sensitive payment instructions are never invented or echoed.
      assert.doesNotMatch(draft.aiText, /UPI|bank account|IFSC|account number/i);
    }
  }
});

test('never invents prices, stock or delivery promises when records are missing', async () => {
  const missingAnalysis = {
    intent: 'order',
    confidence: 0.9,
    needs_attention: false,
    summary: 'Order for unknown product',
    products: [{ name: 'Copper Wire', quantity: 100, unit: 'metre' }],
    requested_delivery_date: '2026-02-01',
    customer_details: { name: 'Asha Rao' },
  };
  const { service } = makeHarness({ analysis: missingAnalysis });

  const draft = await service.generateReplyDraft({ userId: 'tenant-a', eventId: 'event-1' });

  assert.match(draft.aiText, /verify the available options, pricing and stock/i);
  assert.doesNotMatch(draft.aiText, /INR\s*\d/);
  assert.equal(draft.analysis.needs_attention, true);
  assert.ok(draft.analysis.attention_reasons.some((r) => /Copper Wire/.test(r)));
  assert.ok(draft.analysis.attention_reasons.some((r) => /delivery date/i.test(r)));
  assert.match(draft.aiText, /cannot confirm delivery/i);
});

test('requested quantity above recorded stock flags attention without promising inventory', async () => {
  const analysis = {
    intent: 'order',
    confidence: 0.92,
    needs_attention: false,
    summary: 'Order 20 bottles',
    products: [{ name: 'Steel Bottle', quantity: 20, unit: 'piece' }],
    requested_delivery_date: null,
    customer_details: { name: 'Asha Rao' },
  };
  const { service } = makeHarness({ analysis });

  const draft = await service.generateReplyDraft({ userId: 'tenant-a', eventId: 'event-1' });

  assert.match(draft.aiText, /INR 250/);
  assert.match(draft.aiText, /12 piece available/);
  assert.match(draft.aiText, /less than the requested quantity of 20/);
  assert.equal(draft.analysis.needs_attention, true);
  assert.ok(draft.analysis.attention_reasons.some((r) => /exceeds recorded available stock/i.test(r)));
});

test('missing product details asks the customer and flags owner attention', async () => {
  const analysis = {
    intent: 'enquiry',
    confidence: 0.85,
    needs_attention: false,
    summary: 'General enquiry',
    products: [],
    requested_delivery_date: null,
    customer_details: {},
  };
  const { service } = makeHarness({ analysis, context: { ...clone(BASE_CONTEXT), customer: null } });

  const draft = await service.generateReplyDraft({ userId: 'tenant-a', eventId: 'event-1' });

  assert.match(draft.aiText, /Could you please share the product name, quantity/i);
  assert.equal(draft.analysis.needs_attention, true);
  assert.ok(draft.analysis.attention_reasons.some((r) => /customer record/i.test(r)));
});

test('context retrieval failure falls back safely and flags owner attention', async () => {
  const DraftModel = createFakeDraftModel();
  const draftService = createDraftService({ DraftModel });
  const service = createReplyDraftService({
    DecisionEvent: createFakeEventModel([clone(BASE_EVENT)]),
    Message: createFakeMessageModel([clone(BASE_MESSAGE)]),
    analyzeMessage: async () => ({
      intent: 'order',
      confidence: 0.9,
      needs_attention: false,
      summary: 'Order',
      products: [{ name: 'Steel Bottle', quantity: 2, unit: 'piece' }],
      requested_delivery_date: null,
      customer_details: {},
    }),
    buildContext: async () => {
      throw new Error('database unavailable');
    },
    draftService,
  });

  const draft = await service.generateReplyDraft({ userId: 'tenant-a', eventId: 'event-1' });
  assert.equal(draft.status, 'ready');
  assert.match(draft.aiText, /verify the available options, pricing and stock/i);
  assert.doesNotMatch(draft.aiText, /INR\s*\d/);
  assert.equal(draft.analysis.needs_attention, true);
  assert.ok(draft.analysis.attention_reasons.some((r) => /Business context could not be loaded/i.test(r)));
});

test('a newer email in the same conversation supersedes the previous open draft', async () => {
  const events = [
    clone(BASE_EVENT),
    {
      _id: 'event-2',
      userId: 'tenant-a',
      content: { gmailMessageId: 'gmail-2', sender: 'Asha <asha@example.com>' },
    },
  ];
  const messages = [
    clone(BASE_MESSAGE),
    {
      ...clone(BASE_MESSAGE),
      _id: 'msg-2',
      externalId: 'gmail-2',
      threadId: 'thread-1',
      text: 'Actually need 5 steel bottles instead',
    },
  ];
  const analysis = {
    intent: 'order',
    confidence: 0.9,
    needs_attention: false,
    summary: 'Updated order',
    products: [{ name: 'Steel Bottle', quantity: 5, unit: 'piece' }],
    requested_delivery_date: null,
    customer_details: { name: 'Asha Rao' },
  };
  const { service, draftService, DraftModel } = makeHarness({ events, messages, analysis });

  const first = await service.generateReplyDraft({ userId: 'tenant-a', eventId: 'event-1' });
  const second = await service.generateReplyDraft({ userId: 'tenant-a', eventId: 'event-2' });

  assert.equal(second.status, 'ready');
  const firstAfter = Array.from(DraftModel.docs.values()).find((d) => d._id === first._id);
  assert.equal(firstAfter.status, 'superseded');
  assert.equal(firstAfter.version, first.version + 1);
  assert.notEqual(second._id, first._id);

  const openDrafts = await draftService.listDrafts({ userId: 'tenant-a', status: 'ready' });
  assert.equal(openDrafts.length, 1);
  assert.equal(openDrafts[0]._id, second._id);
});

test('tenant isolation and missing events return 404 without invoking analyzer or drafts', async () => {
  const harness = makeHarness();
  const { service, DraftModel } = harness;
  assert.equal(DraftModel.docs.size, 0);

  await assert.rejects(
    () => service.generateReplyDraft({ userId: 'tenant-b', eventId: 'event-1' }),
    (err) => err.code === 'EVENT_NOT_FOUND' && err.statusCode === 404
  );
  await assert.rejects(
    () => service.generateReplyDraft({ userId: 'tenant-a', eventId: 'missing-event' }),
    (err) => err.code === 'EVENT_NOT_FOUND' && err.statusCode === 404
  );
  assert.equal(DraftModel.docs.size, 0);
  assert.equal(harness.analyzeCalls, 0);
  assert.equal(harness.contextCalls, 0);
});

test('POST /api/messages/:eventId/draft controller returns 201 draft/analysis and maps errors', async () => {
  const { service } = makeHarness({
    analysis: {
      intent: 'enquiry',
      confidence: 0.87,
      needs_attention: false,
      summary: 'Bottle enquiry',
      products: [{ name: 'Steel Bottle', quantity: 2, unit: 'piece' }],
      requested_delivery_date: null,
      customer_details: { name: 'Asha Rao' },
    },
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 'tenant-a', email: 'owner@example.com' };
    next();
  });
  app.post('/api/messages/:eventId/draft', createGenerateDraftHandler(service));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/messages/event-1/draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const body = await res.json();
    assert.equal(res.status, 201);
    assert.equal(body.success, true);
    assert.ok(body.data._id);
    assert.equal(body.draft._id, body.data._id);
    assert.equal(body.draft.status, 'ready');
    assert.equal(body.analysis.intent, 'enquiry');
    assert.equal(body.data.analysis.confidence, 0.87);
    assert.equal(body.data.approvedAt, null);

    const missing = await fetch(`http://127.0.0.1:${port}/api/messages/does-not-exist/draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const missingBody = await missing.json();
    assert.equal(missing.status, 404);
    assert.equal(missingBody.success, false);
    assert.equal(missingBody.code, 'EVENT_NOT_FOUND');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

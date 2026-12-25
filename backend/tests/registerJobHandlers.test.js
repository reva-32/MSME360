'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const registerJobHandlers = require('../services/registerJobHandlers');

test('registers every durable workflow job type used by Gmail, Sheets and inbox pipelines', () => {
  const handlers = new Map();
  registerJobHandlers({
    registerHandler(type, handler) {
      handlers.set(type, handler);
    },
  });

  for (const type of [
    'gmail_sync',
    'gmail_watch_renew',
    'ai_reply_draft',
    'sheets_inventory_pull',
    'gmail_attachment_ocr',
  ]) {
    assert.equal(typeof handlers.get(type), 'function', `missing handler: ${type}`);
  }
});

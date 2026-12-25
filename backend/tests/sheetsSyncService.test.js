'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  hashMongoInventory,
  hashSheetRows,
  checkSyncDirection,
} = require('../services/sheetsSyncService');

test('MongoDB and Sheets representations hash to the same canonical inventory snapshot', () => {
  const mongo = [{
    sku: 'SKU-1', name: 'Widget', aliases: ['W', 'Widget Pro'], brand: 'Acme',
    unit: 'pcs', availableStock: 8, reservedStock: 1, reorderLevel: 2, price: 12.5,
  }];
  const sheet = [{
    sku: 'SKU-1', 'product name': 'Widget', aliases: 'W|Widget Pro', brand: 'Acme',
    unit: 'pcs', 'stock on hand': '8', 'reserved stock': '1', 'reorder point': '2', 'unit price': '12.5',
  }];
  assert.equal(hashMongoInventory(mongo), hashSheetRows(sheet));
});

test('Sheets sync refuses two-sided changes instead of silently overwriting either copy', () => {
  const baseline = { mongoHash: 'mongo-before', sheetHash: 'sheet-before' };
  assert.throws(
    () => checkSyncDirection(baseline, 'mongo-after', 'sheet-after', 'pull'),
    (error) => error.code === 'SHEETS_SYNC_CONFLICT' && error.status === 409
  );
});

test('Sheets sync directs one-sided changes toward the safe sync direction', () => {
  const baseline = { mongoHash: 'mongo-before', sheetHash: 'sheet-before' };
  assert.throws(
    () => checkSyncDirection(baseline, 'mongo-before', 'sheet-after', 'push'),
    (error) => error.code === 'SHEETS_PULL_REQUIRED' && error.status === 409
  );
  assert.throws(
    () => checkSyncDirection(baseline, 'mongo-after', 'sheet-before', 'pull'),
    (error) => error.code === 'MONGO_PUSH_REQUIRED' && error.status === 409
  );
  assert.doesNotThrow(() => checkSyncDirection(baseline, 'mongo-after', 'sheet-before', 'push'));
  assert.doesNotThrow(() => checkSyncDirection(baseline, 'mongo-before', 'sheet-after', 'pull'));
});

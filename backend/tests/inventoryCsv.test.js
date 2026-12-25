'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseInventoryCsv } = require('../services/inventoryCsv');
test('parses quoted names, aliases and inventory quantities', () => {
  const rows = parseInventoryCsv('SKU,Product Name,Aliases,Brand,Variant,Stock On Hand,Reorder Point,Unit Price\nTV-60,"Sony TV, 60 inch","Bravia|Sony 60 TV",Sony,60 inch,12,3,45000');
  assert.equal(rows.length, 1); assert.equal(rows[0].name, 'Sony TV, 60 inch');
  assert.deepEqual(rows[0].aliases, ['Bravia', 'Sony 60 TV']); assert.equal(rows[0].availableStock, 12);
  assert.equal(rows[0].reorderLevel, 3); assert.equal(rows[0].price, 45000);
});
test('rejects duplicate SKUs and invalid stock', () => {
  assert.throws(() => parseInventoryCsv('SKU,Name,Stock\nA,TV,2\nA,Radio,3'), /duplicate SKU/i);
  assert.throws(() => parseInventoryCsv('Name,Stock\nTV,-1'), /stock on hand/i);
});

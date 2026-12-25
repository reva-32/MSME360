'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateOrderRequirements,
  calculateProcurementQuantity,
} = require('../services/orderWorkflow');

test('aggregates duplicate order lines against one inventory record', () => {
  const result = calculateOrderRequirements([
    { productName: 'TV', inventoryId: 'abc', quantityRequested: 2 },
    { productName: 'TV', inventoryId: 'abc', quantityRequested: 3 },
  ]);
  assert.equal(result.requirements.length, 1);
  assert.equal(result.requirements[0].quantityRequested, 5);
  assert.deepEqual(result.unresolved, []);
});

test('reports unmatched products instead of silently skipping them', () => {
  const result = calculateOrderRequirements([
    { productName: 'Unknown item', quantityRequested: 1 },
  ]);
  assert.equal(result.unresolved.length, 1);
});

test('rejects invalid order quantities', () => {
  assert.throws(() => calculateOrderRequirements([
    { productName: 'TV', inventoryId: 'abc', quantityRequested: 0 },
  ]), /Invalid quantity/);
});

test('procurement covers immediate shortage even above reorder threshold', () => {
  assert.equal(calculateProcurementQuantity({
    availableStock: 10, quantityRequested: 15, reorderLevel: 2,
  }), 8);
});

test('procurement replenishes to reorder level after the order', () => {
  assert.equal(calculateProcurementQuantity({
    availableStock: 20, quantityRequested: 15, reorderLevel: 10,
  }), 6);
});

test('quantity override must be a positive integer', () => {
  assert.throws(() => calculateProcurementQuantity({
    availableStock: 1, quantityRequested: 2, reorderLevel: 1, quantityOverride: 0,
  }), /positive integer/);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeTrackingInput } = require('../services/shipmentTracking');

test('shipment tracking accepts HTTPS URLs and valid status/date fields', () => {
  const result = normalizeTrackingInput({
    carrier: 'Delhivery',
    trackingNumber: 'AWB-123',
    trackingUrl: 'https://track.example.com/AWB-123',
    status: 'in_transit',
    estimatedDelivery: '2026-12-30',
  });
  assert.equal(result.carrier, 'Delhivery');
  assert.equal(result.trackingNumber, 'AWB-123');
  assert.equal(result.status, 'in_transit');
  assert.equal(result.trackingUrl, 'https://track.example.com/AWB-123');
  assert.equal(result.estimatedDelivery.toISOString().slice(0, 10), '2026-12-30');
});

test('shipment tracking rejects unsafe URLs and unsupported states', () => {
  assert.throws(() => normalizeTrackingInput({ trackingUrl: 'javascript:alert(1)' }), /HTTPS/);
  assert.throws(() => normalizeTrackingInput({ trackingUrl: 'http://track.example.com' }), /HTTPS/);
  assert.throws(() => normalizeTrackingInput({ status: 'teleported' }), /status/);
  assert.throws(() => normalizeTrackingInput({ estimatedDelivery: 'not-a-date' }), /valid date/);
  assert.throws(() => normalizeTrackingInput({ carrier: 'x'.repeat(121) }), /120 characters/);
});

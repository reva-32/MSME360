'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePrivateKey } = require('../services/googleKey');

test('normalizes JSON escaped newlines in a service-account key', () => {
  const key = '-----BEGIN PRIVATE KEY-----\\nabc123\\n-----END PRIVATE KEY-----';
  assert.equal(normalizePrivateKey(key), '-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----');
});

test('preserves already-normalized private key newlines', () => {
  const key = '-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----';
  assert.equal(normalizePrivateKey(key), key);
});

test('returns an empty string for a missing key', () => {
  assert.equal(normalizePrivateKey(undefined), '');
});

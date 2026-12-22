'use strict';

/**
 * Phase 7 & 8: Finance API Contract Tests
 *
 * These tests verify the API contract shape, authentication, error formats,
 * and idempotency behaviour.  All teammate-owned business logic endpoints
 * return 501 – the tests assert the correct 501 response and error payload.
 *
 * Run with:  node --test backend/tests/financeContract.test.js
 */

const http = require('node:http');

function makeRequest(opts) {
  return new Promise((resolve, reject) => {
    const req = http.request(opts, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: JSON.parse(body),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// Helper to build test options WITH auth header
function buildOptionsWithAuth(method, path, body = null) {
  const token = globalThis.__testToken || 'test-jwt-token';
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const opts = {
    hostname: 'localhost',
    port: 5001,
    path,
    method,
    headers,
  };

  if (body !== null) {
    opts.body = JSON.stringify(body);
    opts.headers['Content-Length'] = Buffer.byteLength(JSON.stringify(body));
  }

  return opts;
}

// Helper to build test options WITHOUT auth header (for unauth tests)
function buildOptionsNoAuth(method, path, body = null) {
  const headers = { 'Content-Type': 'application/json' };

  const opts = {
    hostname: 'localhost',
    port: 5001,
    path,
    method,
    headers,
  };

  if (body !== null) {
    opts.body = JSON.stringify(body);
    opts.headers['Content-Length'] = Buffer.byteLength(JSON.stringify(body));
  }

  return opts;
}

async function runTests() {
  let passed = 0;
  let failed = 0;

  function assert(condition, msg) {
    if (condition) {
      passed += 1;
    } else {
      failed += 1;
      console.error('FAIL:', msg);
    }
  }

  // ---- 1. Authentication test: unauthenticated requests get 401 ----
  console.log('\n--- Authentication tests ---');

  const unauthRes = await makeRequest(buildOptionsNoAuth('GET', '/api/finance/summary'));
  assert(unauthRes.statusCode === 401, 'Unauthenticated summary should return 401');
  assert(unauthRes.body.error && unauthRes.body.code, 'Error response should have error/code');

  // ---- 2. 501 Not Implemented for teammate-owned endpoints ----
  console.log('\n--- 501 Not Implemented tests ---');

  const endpoints = [
    { path: '/api/finance/billable-orders', method: 'GET' },
    { path: '/api/finance/payables', method: 'GET' },
    { path: '/api/finance/invoices', method: 'GET' },
    { path: '/api/finance/invoices/:id', method: 'GET' },
    { path: '/api/finance/invoices/:id/pdf', method: 'GET' },
    { path: '/api/finance/invoices/:id/status', method: 'PATCH' },
    { path: '/api/finance/invoices/:id/send', method: 'POST' },
    { path: '/api/finance/payments', method: 'GET' },
    { path: '/api/finance/payments', method: 'POST' },
    { path: '/api/finance/summary', method: 'GET' },
  ];

  for (const ep of endpoints) {
    const opts = buildOptionsWithAuth(ep.method, ep.path);
    const res = await makeRequest(opts);
    const is501 = res.statusCode === 501;
    assert(is501, `${ep.method} ${ep.path} should return 501, got ${res.statusCode}`);
    if (is501) {
      assert(res.body.error === 'Not implemented', 'Body error should be "Not implemented"');
      assert(res.body.code === 'NOT_IMPLEMENTED', 'Body code should be "NOT_IMPLEMENTED"');
    }
  }

  // ---- 3. Idempotency key test (POST /invoices with duplicate key) ----
  console.log('\n--- Idempotency tests ---');

  const idemOpts = buildOptionsWithAuth('POST', '/api/finance/invoices', {
    idempotencyKey: 'test-key-1',
    orderId: 'order_001',
    lineItems: [{ description: 'Test', quantity: 1, unitPrice: 100 }],
  });
  const idemRes1 = await makeRequest(idemOpts);
  const idemOpts2 = buildOptionsWithAuth('POST', '/api/finance/invoices', {
    idempotencyKey: 'test-key-1', // duplicate
    orderId: 'order_001',
    lineItems: [{ description: 'Test', quantity: 1, unitPrice: 100 }],
  });
  const idemRes2 = await makeRequest(idemOpts2);
  assert(idemRes1.statusCode === 201 || idemRes1.statusCode === 409,
    'First invoice create should be 201 or 409');
  assert(idemRes2.statusCode === 409, 'Duplicate idempotency key should return 409');
  assert(idemRes2.body.error && idemRes2.body.code,
    'Error response should have error/code');

  // ---- 4. Error format standardisation test ----
  console.log('\n--- Error format tests ---');

  const errOpts = buildOptionsWithAuth('GET', '/api/finance/nonexistent');
  const errRes = await makeRequest(errOpts);
  assert(errRes.statusCode === 404 || errRes.statusCode === 500,
    'Non-existent route should return 404 or 500');
  assert(errRes.body.error !== undefined, 'Error body should have "error" field');
  assert(errRes.body.code !== undefined, 'Error body should have "code" field');

  // ---- Summary ----
  console.log(`\n${'='.repeat(40)}`);
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log(`${'='.repeat(40)}`);

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Test runner error:', err);
  process.exit(1);
});
'use strict';

/**
 * Finance API contract tests.
 *
 * The finance endpoints are intentionally contract stubs until their owning
 * feature work is implemented. These tests mount the router in-process so CI
 * does not depend on a separately running API or MongoDB.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'finance-contract-test-secret';

const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const financeRoutes = require('../routes/finance');

function makeRequest(port, method, path, token = null, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers,
    }, (res) => {
      let responseBody = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { responseBody += chunk; });
      res.on('end', () => {
        let parsed = {};
        try {
          parsed = responseBody ? JSON.parse(responseBody) : {};
        } catch (_) {
          return reject(new Error(`Expected JSON response for ${method} ${path}; got: ${responseBody.slice(0, 200)}`));
        }
        resolve({ statusCode: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function runTests() {
  const app = express();
  app.use(express.json());
  app.use('/api/finance', financeRoutes);
  app.use('/api/finance', (_req, res) => res.status(404).json({
    error: 'Not found',
    code: 'NOT_FOUND',
  }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  let passed = 0;
  let failed = 0;
  function assert(condition, message) {
    if (condition) passed += 1;
    else {
      failed += 1;
      process.stderr.write(`FAIL: ${message}\\n`);
    }
  }

  try {
    const port = server.address().port;
    const token = jwt.sign({ id: 'finance-test-tenant' }, process.env.JWT_SECRET, {
      expiresIn: '5m',
    });

    const unauthenticated = await makeRequest(port, 'GET', '/api/finance/summary');
    assert(unauthenticated.statusCode === 401, 'Unauthenticated requests must return 401');

    const endpoints = [
      { path: '/api/finance/billable-orders', method: 'GET' },
      { path: '/api/finance/payables', method: 'GET' },
      { path: '/api/finance/invoices', method: 'GET' },
      { path: '/api/finance/invoices/test-id', method: 'GET' },
      { path: '/api/finance/invoices/test-id/pdf', method: 'GET' },
      { path: '/api/finance/invoices/test-id/status', method: 'PATCH' },
      { path: '/api/finance/invoices/test-id/send', method: 'POST' },
      { path: '/api/finance/payments', method: 'GET' },
      { path: '/api/finance/payments', method: 'POST' },
      { path: '/api/finance/summary', method: 'GET' },
      { path: '/api/finance/invoices', method: 'POST' },
    ];

    for (const endpoint of endpoints) {
      const result = await makeRequest(port, endpoint.method, endpoint.path, token, {});
      assert(
        result.statusCode === 501,
        `${endpoint.method} ${endpoint.path} should return 501, got ${result.statusCode}`
      );
      assert(
        result.body.error === 'Not implemented' && result.body.code === 'NOT_IMPLEMENTED',
        `${endpoint.method} ${endpoint.path} should use the standard NOT_IMPLEMENTED error payload`
      );
    }

    const missing = await makeRequest(port, 'GET', '/api/finance/nonexistent', token);
    assert(missing.statusCode === 404, 'Unknown finance routes must return 404');
    assert(missing.body.error && missing.body.code, 'Unknown-route errors must use the standard error shape');

    process.stdout.write(`Finance contract tests: ${passed} passed, ${failed} failed\\n`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

runTests().catch((error) => {
  console.error('Finance contract test runner failed:', error);
  process.exitCode = 1;
});

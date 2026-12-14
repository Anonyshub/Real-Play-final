'use strict';
// Verifies that manual deposits are OFF by default and every legacy deposit
// route returns a readable 503. Withdrawals must stay reachable.
const http = require('http');
const assert = require('assert');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.JWT_SECRET = 'deposit-flag-test-secret';
delete process.env.MANUAL_DEPOSITS;

const { app } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));

let passed = 0;
let failed = 0;
let port;

function request(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function check(name, fn) {
  try { await fn(); passed++; console.log('PASS: ' + name); }
  catch (e) { failed++; console.log('FAIL: ' + name + ' -> ' + e.message); }
}

const server = app.listen(0, '127.0.0.1', async () => {
  port = server.address().port;
  await check('health reports manualDeposits=false', async () => {
    const r = await request('GET', '/api/health');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.manualDeposits, false);
  });
  await check('public settings exposes the deposit feature flag', async () => {
    const r = await request('GET', '/api/settings');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.features.manualDeposits, false);
  });
  const off = [
    ['POST', '/api/wallet/create-order', { amount: 100 }],
    ['POST', '/api/wallet/upload-screenshot', {}],
    ['POST', '/api/wallet/verify-order', { order_id: 'x', utr: '123456789012' }],
    ['POST', '/api/upi-sms-webhook', { amount: 100, utr: '123456789012' }],
    ['POST', '/api/admin/simulate-bank-sms', { amount: 100, utr: '123456789012' }],
    ['POST', '/api/admin/verify-order-manual/x', {}],
  ];
  for (const [method, route, body] of off) {
    await check(route + ' returns readable 503', async () => {
      const r = await request(method, route, body);
      assert.strictEqual(r.status, 503, JSON.stringify(r.body));
      assert.ok(/not available yet/i.test(r.body.error), JSON.stringify(r.body));
      assert.strictEqual(r.body.code, 'DEPOSITS_OFF');
    });
  }
  await check('withdraw route is still reachable and requires auth', async () => {
    const r = await request('POST', '/api/wallet/withdraw', { amount: 50, upi_id: 'x@y' });
    assert.strictEqual(r.status, 401, JSON.stringify(r.body));
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  server.close(() => process.exit(failed ? 1 : 0));
});

'use strict';
// Feature B: no-store caches, server-side sweep, lazy reconcile and the durable
// client resume path. Provider HTTP is mocked; no real payment call is made.

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'payment-resilience-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PAYMENTS_ENABLED = 'true';
process.env.PAYMENTS_LIVE = 'false';
delete process.env.TRANZUPI_API_KEY;
process.env.TRANZUPI_SANDBOX_BASE_URL = 'https://provider.invalid';
process.env.TRANZUPI_SANDBOX_API_KEY = 'sandbox-test-only';
process.env.TRANZUPI_STATUS_PATH = '/api/order-status';

const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));

let server, port, ownerToken, userToken, uid;
let passed = 0, failed = 0;
const failures = [];
const providerState = new Map();
const statusCalls = [];

function t(name, fn) {
  return async () => {
    try { await fn(); passed++; console.log('PASS: ' + name); }
    catch (e) { failed++; failures.push(name + ': ' + e.message); console.log('FAIL: ' + name + ' -> ' + e.message); }
  };
}
function request(method, urlPath, body, token) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = {};
    if (data) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(data); }
    if (token) h.Authorization = 'Bearer ' + token;
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const get = (p, a) => request('GET', p, undefined, a);
const post = (p, b, a) => request('POST', p, b, a);

function mockFetch() {
  global.fetch = async (url, opts) => {
    const form = new URLSearchParams(String(opts && opts.body || ''));
    const urlStr = String(url);
    if (urlStr.includes('create-order')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({
        status: true,
        result: { orderId: form.get('order_id'), payment_url: 'https://provider.invalid/pay/' + form.get('order_id') },
      }) };
    }
    const order = form.get('order_id');
    statusCalls.push(order);
    const state = providerState.get(order) || { status: 'pending', amount: Number(form.get('amount')) || 100 };
    return { ok: true, status: 200, text: async () => JSON.stringify({ status: true, result: state }) };
  };
}
const appSrc = () => fs.readFileSync(path.resolve(__dirname, '..', 'user-app', 'app.js'), 'utf8');
const adminSrc = () => fs.readFileSync(path.resolve(__dirname, '..', 'admin', 'index.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const originalFetch = global.fetch;
  mockFetch();
  await repo.db.create('admins', 'owner', {
    username: 'owner', displayName: 'Owner', passwordHash: bcrypt.hashSync('OwnerPass!2026', 8),
    role: 'owner', isOwner: true, disabled: false, tokenVersion: 0, createdAt: new Date(),
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  ownerToken = (await post('/api/admin/login', { username: 'owner', password: 'OwnerPass!2026' })).body.token;
  uid = repo.db.genId();
  await repo.db.create('users', uid, {
    username: 'Resilience', phone: '9888800001', email: 'r@example.com',
    walletBalance: 1000, createdAt: new Date(),
  });
  const jwt = require('jsonwebtoken');
  userToken = jwt.sign({ id: uid, phone: '9888800001', role: 'user', tv: 0 }, process.env.JWT_SECRET);

  const tests = [
    t('balance and payment endpoints send no-store', async () => {
      for (const p of ['/api/my/wallet', '/api/payments/config', '/api/my/contests']) {
        const r = await get(p, userToken);
        assert.ok(/no-store/.test(r.headers['cache-control'] || ''), p + ' -> ' + (r.headers['cache-control'] || 'none'));
      }
      const adm = await get('/api/admin/payments', ownerToken);
      assert.ok(/no-store/.test(adm.headers['cache-control'] || ''));
    }),

    t('status check asks provider server-to-server on every check', async () => {
      const r = await post('/api/payments/create-order', { amount: 100 }, userToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      statusCalls.length = 0;
      const c = await post('/api/payments/' + r.body.order_id + '/check', {}, userToken);
      assert.strictEqual(c.status, 200, JSON.stringify(c.body));
      assert.ok(statusCalls.includes(r.body.order_id), 'provider was queried');
      // Clear the order so later sweep tests start from a clean pending set.
      await post('/api/payments/' + r.body.order_id + '/cancel', {}, userToken);
    }),

    t('admin recheck-pending reconciles through the idempotent path once', async () => {
      const r = await post('/api/payments/create-order', { amount: 100 }, userToken);
      providerState.set(r.body.order_id, { status: 'paid', amount: 100, reference: 'UTR-SWEEP-2' });
      // Read the balance straight from storage: a wallet API read would itself
      // trigger the lazy per-user sweep and settle the order before recheck.
      const before = Number((await repo.db.get('users', uid)).walletBalance);
      const rc = await post('/api/admin/payments/recheck-pending', {}, ownerToken);
      assert.strictEqual(rc.status, 200, JSON.stringify(rc.body));
      assert.ok(rc.body.credited >= 1, JSON.stringify(rc.body));
      const after = Number((await repo.db.get('users', uid)).walletBalance);
      assert.strictEqual(after, before + 100);
      const again = await post('/api/admin/payments/recheck-pending', {}, ownerToken);
      assert.strictEqual(again.body.credited, 0, 'no double credit on second sweep');
      assert.strictEqual(Number((await repo.db.get('users', uid)).walletBalance), after);
    }),

    t('lazy reconcile on wallet open settles a missed webhook order', async () => {
      const balBefore = (await get('/api/my/wallet', userToken)).body.balance;
      const r = await post('/api/payments/create-order', { amount: 100 }, userToken);
      providerState.set(r.body.order_id, { status: 'paid', amount: 100, reference: 'UTR-LAZY' });
      // Wallet read awaits reconciliation so a missed webhook is credited before balance is returned.
      const balAfter = (await get('/api/my/wallet', userToken)).body.balance;
      assert.strictEqual(balAfter, balBefore + 100, 'pending order credited on app open');
      const again = (await get('/api/my/wallet', userToken)).body.balance;
      assert.strictEqual(again, balAfter, 'no double credit on second open');
    }),

    t('client persists the order and resumes with backoff, no full reload', async () => {
      const u = appSrc();
      assert.ok(u.includes("localStorage.setItem('rp_pay_order'"), 'order persisted');
      assert.ok(u.includes("localStorage.getItem('rp_pay_order')"), 'order restored');
      assert.ok(u.includes('Complete your payment') || u.includes('Waiting for payment'), 'persistent processing message');
      assert.ok(u.includes('Coins may take some time to appear') && u.includes('do not press back'), 'top-up screen warning');
      assert.ok(fs.readFileSync(path.resolve(__dirname, '..', 'user-app', 'styles.css'), 'utf8').includes('.pay-notice'), 'bold notice style');
      assert.ok(u.includes('visibilitychange') && u.includes('pageshow') && u.includes('focus'), 'all resume events');
      assert.ok(u.includes('RPPaymentResume'), 'native resume hook');
      assert.ok(u.includes('payPollDelay') && u.includes('payPollUntil'), 'backoff state');
      assert.ok(u.includes('Math.min(5000') && u.includes('payPollDelay * 1.5'), 'backoff grows to 5s');
      assert.ok(u.includes('PAY_POLL_WINDOW_MS'), '3-minute window');
      const reloads = (u.match(/location\.reload\(/g) || []).length;
    const inBuildCheck = /checkBuild[\s\S]*?location\.reload\(/.test(u);
    assert.ok(reloads === 0 || (reloads === 1 && inBuildCheck), 'no full page reload on resume (except build-id self-update)');
      assert.ok(adminSrc().includes('Recheck pending'), 'admin recheck button exists');
    }),
  ];

  for (const test of tests) await test();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failures.length) console.log(failures.join('\n'));
  global.fetch = originalFetch;
  server.close(() => process.exit(failed ? 1 : 0));
})().catch((e) => { console.error('SUITE ERROR:', e.message); process.exit(1); });

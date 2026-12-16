'use strict';
// Tranz UPI integration tests. Provider HTTP is mocked; no real payment call
// is ever made. PAYMENTS_ENABLED is exercised on/off in-process.

const http = require('http');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'tranzupi-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PAYMENTS_ENABLED = 'true';
process.env.PAYMENTS_LIVE = 'false';
delete process.env.TRANZUPI_API_KEY;
process.env.TRANZUPI_SANDBOX_BASE_URL = 'https://provider.invalid';
process.env.TRANZUPI_SANDBOX_API_KEY = 'sandbox-test-only';
process.env.TRANZUPI_STATUS_PATH = '/api/order-status';
process.env.TRANZUPI_WEBHOOK_SECRET = 'webhook-test-secret';

const bcrypt = require('bcryptjs');
const payments = require(path.resolve(__dirname, '..', 'backend', 'payments.js'));
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
const email = require(path.resolve(__dirname, '..', 'backend', 'email.js'));

let server;
let port;
let ownerToken;
let passed = 0;
let failed = 0;
const failures = [];
const providerCalls = [];
const providerState = new Map();

function t(name, fn) {
  return async () => {
    try { await fn(); passed++; console.log('PASS: ' + name); }
    catch (e) { failed++; failures.push(name + ': ' + e.message); console.log('FAIL: ' + name + ' -> ' + e.message); }
  };
}
function request(method, urlPath, body, token, rawBody, headers) {
  return new Promise((resolve, reject) => {
    const data = rawBody !== undefined ? rawBody : (body === undefined ? null : JSON.stringify(body));
    const h = Object.assign({}, headers || {});
    if (data && !Buffer.isBuffer(data)) h['Content-Type'] = 'application/json';
    if (data && !Buffer.isBuffer(data)) h['Content-Length'] = Buffer.byteLength(data);
    if (token) h.Authorization = 'Bearer ' + token;
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers: h }, (res) => {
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
const get = (p, a) => request('GET', p, undefined, a);
const post = (p, b, a) => request('POST', p, b, a);
function code(address) {
  const m = /(\d{6})/.exec([...email.getEmailOutbox()].reverse().find((x) => x.to === address).text);
  return m[1];
}
async function newUser(phone) {
  const address = 'pay' + phone + '@example.com';
  await post('/api/send-otp', { email: address, phone, username: 'p' + phone.slice(-4), purpose: 'register' });
  const r = await post('/api/register', {
    phone, username: 'p' + phone.slice(-4), email: address, password: 'secret123', otp: code(address),
  });
  assert.ok(r.body.token, JSON.stringify(r.body));
  await repo.db.update('users', r.body.user.id, { walletBalance: 0 });
  return r.body;
}
function clearRateLimits() {
  if (repo.db.cols && repo.db.cols.has('rateLimits')) repo.db.cols.get('rateLimits').clear();
}
function mockFetch() {
  global.fetch = async (url, opts) => {
    const body = new URLSearchParams(opts.body || '');
    providerCalls.push({ url: String(url), orderId: body.get('order_id'), amount: body.get('amount') });
    if (String(url).includes('create-order')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ status: true, result: { orderId: body.get('order_id'), payment_url: 'https://provider.invalid/pay/' + body.get('order_id') } }),
      };
    }
    const order = body.get('order_id');
    const state = providerState.get(order) || { status: 'pending', amount: body.get('amount'), reference: null };
    return { ok: true, status: 200, text: async () => JSON.stringify({ status: true, result: state }) };
  };
}
function sign(rawForm) {
  const fields = Object.fromEntries(new URLSearchParams(rawForm));
  const message = Object.keys(fields).sort().map((k) => k + '=' + fields[k]).join('&');
  const secret = process.env.TRANZUPI_WEBHOOK_SECRET || process.env.TRANZUPI_API_KEY;
  return crypto.createHmac('sha256', secret).update(message).digest('hex');
}
async function webhook(payload, signature) {
  const raw = new URLSearchParams(payload).toString();
  return request('POST', '/api/payments/webhook', undefined, null, raw, {
    'Content-Type': 'application/x-www-form-urlencoded',
    'x-tranzupi-signature': signature === undefined ? sign(raw) : signature,
  });
}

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

  const tests = [
    t('pending payment survives Android WebView recreation', () => {
      const src = fs.readFileSync(path.resolve(__dirname, '..', 'user-app', 'app.js'), 'utf8');
      assert.ok(src.includes("localStorage.getItem('rp_pay_order')"), 'durable pending order');
      assert.ok(!src.includes('sessionStorage'), 'sessionStorage is not durable enough');
      assert.ok(src.includes('visibilitychange') && src.includes('restorePendingPayment()'), 'resume restores and rechecks');
      assert.ok(src.includes('force: true'), 'resume bypasses the short throttle');
    }),

    t('payments disabled returns 503 with no credit path', async () => {
      process.env.PAYMENTS_ENABLED = 'false';
      const u = await newUser('9500000001');
      clearRateLimits();
      const callsBefore = providerCalls.length;
      const r = await post('/api/payments/create-order', { amount: 100 }, u.token);
      assert.strictEqual(r.status, 503, JSON.stringify(r.body));
      assert.strictEqual(r.body.code, 'PAYMENTS_UNAVAILABLE');
      assert.strictEqual(providerCalls.length, callsBefore);
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 0);
      process.env.PAYMENTS_ENABLED = 'true';
    }),

    t('client-supplied amount is ignored; only allowed amounts accepted', async () => {
      const u = await newUser('9500000002');
      clearRateLimits();
      const bad = await post('/api/payments/create-order', { amount: 999999 }, u.token);
      assert.strictEqual(bad.status, 400, JSON.stringify(bad.body));
      const min = await post('/api/payments/create-order', { amount: 10, request_id: 'min_ten' }, u.token);
      assert.strictEqual(min.status, 200, JSON.stringify(min.body));
      assert.strictEqual(min.body.amount, 10);
      const custom = await post('/api/payments/create-order', { amount: 777, request_id: 'custom_amount' }, u.token);
      assert.strictEqual(custom.status, 200, JSON.stringify(custom.body));
      assert.strictEqual(custom.body.amount, 777, 'server accepts validated custom coin amount');
      const ok = await post('/api/payments/create-order', { amount: 50, request_id: 'amt_test' }, u.token);
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
      assert.strictEqual(ok.body.amount, 50);
      assert.strictEqual(String(providerCalls[providerCalls.length - 1].amount), '50');
      const p = await repo.getPayment(ok.body.order_id);
      assert.strictEqual(p.status, 'pending');
      assert.strictEqual(p.amount, 50);
      assert.ok(p.provider_order_id && p.payment_url && p.expires_at);
    }),

    t('valid status verification credits once with ledger reference', async () => {
      const u = await newUser('9500000003');
      clearRateLimits();
      const created = await post('/api/payments/create-order', { amount: 100, request_id: 'credit_once' }, u.token);
      providerState.set(created.body.order_id, { status: 'paid', amount: 100, reference: 'UTR123' });
      const r = await post('/api/payments/' + created.body.order_id + '/check', {}, u.token);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.status, 'credited');
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 100);
      const ledger = await repo.db.get('walletTx', 'deposit_' + created.body.order_id);
      assert.ok(ledger);
      assert.strictEqual(ledger.amount, 100);
      assert.strictEqual(ledger.reference, created.body.order_id);
      assert.strictEqual(ledger.method, 'deposit');
    }),

    t('repeated webhooks credit nothing extra; invalid signature rejected', async () => {
      const u = await newUser('9500000004');
      clearRateLimits();
      const created = await post('/api/payments/create-order', { amount: 200, request_id: 'webhook_once' }, u.token);
      providerState.set(created.body.order_id, { status: 'paid', amount: 200, reference: 'UTR456' });
      const payload = { order_id: created.body.order_id, status: 'paid', amount: 200 };
      const bad = await webhook(payload, 'deadbeef');
      assert.strictEqual(bad.status, 403);
      const first = await webhook(payload);
      assert.strictEqual(first.status, 200);
      const second = await webhook(payload);
      assert.strictEqual(second.status, 200);
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 200);
      assert.strictEqual((await repo.db.get('payments', created.body.order_id)).status, 'credited');
    }),

    t('amount mismatch is flagged, not credited', async () => {
      const u = await newUser('9500000005');
      clearRateLimits();
      const created = await post('/api/payments/create-order', { amount: 100, request_id: 'mismatch' }, u.token);
      providerState.set(created.body.order_id, { status: 'paid', amount: 101, reference: 'UTR789' });
      const r = await post('/api/payments/' + created.body.order_id + '/check', {}, u.token);
      assert.strictEqual(r.body.status, 'flagged', JSON.stringify(r.body));
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 0);
      assert.strictEqual((await repo.db.get('payments', created.body.order_id)).reviewReason, 'amount_mismatch');
      providerState.set(created.body.order_id, { status: 'paid', amount: 100, reference: 'UTR789B' });
      const recon = await post('/api/admin/payments/' + created.body.order_id + '/reconcile', {}, ownerToken);
      assert.strictEqual(recon.body.status, 'credited', JSON.stringify(recon.body));
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 100);
    }),

    t('failed/expired order never credits', async () => {
      const u = await newUser('9500000006');
      clearRateLimits();
      const created = await post('/api/payments/create-order', { amount: 100, request_id: 'failed_order' }, u.token);
      providerState.set(created.body.order_id, { status: 'expired', amount: 100 });
      const r = await post('/api/payments/' + created.body.order_id + '/check', {}, u.token);
      assert.strictEqual(r.body.status, 'failed');
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 0);
    }),

    t('parallel verification credits exactly once', async () => {
      const u = await newUser('9500000007');
      clearRateLimits();
      const created = await post('/api/payments/create-order', { amount: 500, request_id: 'parallel' }, u.token);
      providerState.set(created.body.order_id, { status: 'paid', amount: 500, reference: 'UTRPAR' });
      const [a, b] = await Promise.all([
        post('/api/payments/' + created.body.order_id + '/check', {}, u.token),
        post('/api/payments/' + created.body.order_id + '/check', {}, u.token),
      ]);
      assert.strictEqual(a.status, 200);
      assert.strictEqual(b.status, 200);
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 500);
      const ledgers = await repo.db.query('walletTx', { where: [{ field: 'reference', op: '==', value: created.body.order_id }] });
      assert.strictEqual(ledgers.length, 1);
    }),

    t('live credentials are refused while gate is closed; PAYMENTS_LIVE alone opens it', async () => {
      process.env.TRANZUPI_API_KEY = 'live-credential-placeholder';
      try {
        assert.throws(() => payments.assertBootConfig(), /PAYMENTS GATE CLOSED/);
        process.env.PAYMENTS_LIVE = 'true';
        assert.doesNotThrow(() => payments.assertBootConfig());
        assert.ok(payments.publicConfig().liveGateOpen);
      } finally {
        process.env.PAYMENTS_LIVE = 'false';
        delete process.env.TRANZUPI_API_KEY;
      }
      assert.ok(!payments.publicConfig().liveGateOpen);
    }),

    t('cancelled order cannot be credited later', async () => {
      const u = await newUser('9500000009');
      clearRateLimits();
      const created = await post('/api/payments/create-order', { amount: 100, request_id: 'cancel_flow' }, u.token);
      const cancelled = await post('/api/payments/' + created.body.order_id + '/cancel', {}, u.token);
      assert.strictEqual(cancelled.body.status, 'cancelled', JSON.stringify(cancelled.body));
      providerState.set(created.body.order_id, { status: 'paid', amount: 100, reference: 'UTRCANCEL' });
      const checked = await post('/api/payments/' + created.body.order_id + '/check', {}, u.token);
      assert.strictEqual(checked.body.status, 'cancelled', JSON.stringify(checked.body));
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 0);
      const other = await newUser('9500000010');
      const denied = await post('/api/payments/' + created.body.order_id + '/cancel', {}, other.token);
      assert.strictEqual(denied.status, 404);
    }),

    t('admin list and reconcile use same idempotent path', async () => {
      const u = await newUser('9500000008');
      clearRateLimits();
      const created = await post('/api/payments/create-order', { amount: 100, request_id: 'admin_recon' }, u.token);
      providerState.set(created.body.order_id, { status: 'paid', amount: 100, reference: 'UTRADM' });
      const list = await get('/api/admin/payments?status=pending', ownerToken);
      assert.strictEqual(list.status, 200);
      const items = Array.isArray(list.body) ? list.body : (list.body.items || []);
      assert.ok(items.some((p) => p.order_id === created.body.order_id));
      assert.ok(!JSON.stringify(list.body).includes('sandbox-test-only'));
      const recon = await post('/api/admin/payments/' + created.body.order_id + '/reconcile', {}, ownerToken);
      assert.strictEqual(recon.body.status, 'credited');
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 100);
    }),
  ];

  for (const test of tests) await test();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failures.length) console.log(failures.join('\n'));
  global.fetch = originalFetch;
  server.close(() => process.exit(failed ? 1 : 0));
})().catch((e) => {
  console.error('SUITE ERROR:', e);
  global.fetch = originalFetch;
  if (server) server.close();
  process.exit(1);
});

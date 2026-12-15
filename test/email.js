'use strict';
// Email identity tests: mandatory verified email, hardened OTPs, neutral
// password reset, add/change email, admin visibility and the Brevo adapter.
// The mail transport is the in-process test outbox; no real message is sent.

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.OTP_RESEND_SECONDS = '1';
process.env.OTP_HOURLY_LIMIT = '30';
process.env.JWT_SECRET = 'email-test-secret';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PUSH_ENABLED = 'false';
process.env.ALLOW_EMAIL_SKIP = 'false';

const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
const email = require(path.resolve(__dirname, '..', 'backend', 'email.js'));

let server;
let port;
let passed = 0;
let failed = 0;
const failures = [];

function t(name, fn) {
  return async () => {
    try {
      await fn();
      passed++;
      console.log('PASS: ' + name);
    } catch (e) {
      failed++;
      failures.push(name + ': ' + e.message);
      console.log('FAIL: ' + name + ' -> ' + e.message);
    }
  };
}

function request(method, urlPath, body, token) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let parsed;
        const raw = Buffer.concat(chunks).toString('utf8');
        try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed, raw });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const get = (p, token) => request('GET', p, undefined, token);
const post = (p, b, token) => request('POST', p, b, token);
const put = (p, b, token) => request('PUT', p, b, token);

function latestMessage(address) {
  return [...email.getEmailOutbox()].reverse().find((m) => m.to === address);
}
function latestCode(address) {
  const msg = latestMessage(address);
  assert.ok(msg, 'email expected for ' + address);
  const m = /(\d{6})/.exec(msg.text || '');
  assert.ok(m, '6-digit code expected in email');
  return m[1];
}
function messageCount(address) {
  return email.getEmailOutbox().filter((m) => !address || m.to === address).length;
}
function hasOtpKey(value) {
  if (!value || typeof value !== 'object') return false;
  return Object.keys(value).some((k) => {
    if (/^(otp|otp_code|code|debug)$/i.test(k)) return true;
    return hasOtpKey(value[k]);
  });
}

let seq = 0;
function nextPhone() {
  seq++;
  return '97' + String(10000000 + seq).slice(-8);
}

async function registerViaApi({ phone, username, address, password }) {
  const p = phone || nextPhone();
  const mail = address || 'player' + seq + '@example.com';
  const name = username || 'p' + p.slice(-6);
  const sent = await post('/api/send-otp', { email: mail, phone: p, username: name, purpose: 'register' });
  assert.ok(sent.body.success, 'send-otp: ' + JSON.stringify(sent.body));
  const reg = await post('/api/register', {
    phone: p, username: name, email: mail, password: password || 'secret123', otp: latestCode(mail),
  });
  assert.ok(reg.body.token, 'register: ' + JSON.stringify(reg.body));
  return { phone: p, username: name, address: mail, ...reg.body };
}

async function createLegacyUser({ phone, username, emailAddress, verified, password }) {
  const uid = 'legacy' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const now = new Date();
  await repo.db.create('users', uid, {
    phone,
    username,
    email: emailAddress || null,
    emailVerifiedAt: verified ? now : null,
    passwordHash: bcrypt.hashSync(password || 'secret123', 8),
    walletBalance: 0,
    referralCode: 'R' + uid.slice(-8).toUpperCase(),
    banned: false,
    status: 'active',
    tokenVersion: 0,
    mustChangePassword: false,
    fcmTokens: [],
    createdAt: now,
    lastPasswordChange: now,
  });
  await repo.db.create('phoneIndex', phone, { uid });
  await repo.db.create('usernameIndex', String(username).toLowerCase(), { uid });
  if (emailAddress) await repo.db.create('emailIndex', emailAddress.toLowerCase(), { uid });
  return { uid, phone, username, emailAddress };
}

async function login(phone, password) {
  return post('/api/login', { phone, password: password || 'secret123' });
}

async function ownerToken() {
  const exists = await repo.db.get('admins', 'owner');
  if (!exists) {
    await repo.db.create('admins', 'owner', {
      username: 'owner',
      displayName: 'Owner',
      passwordHash: bcrypt.hashSync('OwnerPass!2026', 8),
      role: 'owner',
      isOwner: true,
      disabled: false,
      tokenVersion: 0,
      createdAt: new Date(),
    });
  }
  const r = await post('/api/admin/login', { username: 'owner', password: 'OwnerPass!2026' });
  assert.ok(r.body.token, 'owner login: ' + JSON.stringify(r.body));
  return r.body.token;
}

(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;

  const tests = [
    t('email validation normalizes case and rejects disposables and bad TLDs', async () => {
      assert.strictEqual(email.normalizeEmail('  Player@Example.COM '), 'player@example.com');
      assert.ok(email.isValidEmail('first.last+tag@example.co.in'));
      assert.ok(!email.isValidEmail('player@mailinator.com'));
      assert.ok(!email.isValidEmail('player@example.c'));
      assert.ok(!email.isValidEmail('player@example.12'));
      assert.ok(!email.isValidEmail('.dot@example.com'));
      assert.ok(!email.isValidEmail('two..dots@example.com'));
    }),

    t('Brevo adapter posts the expected request and never sends real email in tests', async () => {
      const calls = [];
      const transport = email.createBrevoTransport({
        apiKey: 'test-key-not-real',
        senderEmail: 'no-reply@example.com',
        senderName: 'Real-Play',
        fetchImpl: async (url, opts) => { calls.push({ url, opts }); return { status: 201 }; },
      });
      const before = messageCount();
      await transport.send({ to: 'player@example.com', subject: 'Verify', text: 'body', html: '<p>body</p>' });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].url, 'https://api.brevo.com/v3/smtp/email');
      assert.strictEqual(calls[0].opts.headers['api-key'], 'test-key-not-real');
      const sent = JSON.parse(calls[0].opts.body);
      assert.strictEqual(sent.sender.email, 'no-reply@example.com');
      assert.strictEqual(sent.to[0].email, 'player@example.com');
      assert.strictEqual(sent.subject, 'Verify');
      assert.strictEqual(messageCount(), before, 'direct adapter must not touch the test outbox');

      const failing = email.createBrevoTransport({
        apiKey: 'test-key-not-real',
        senderEmail: 'no-reply@example.com',
        fetchImpl: async () => ({ status: 500, text: async () => 'provider secret echo' }),
      });
      await assert.rejects(
        () => failing.send({ to: 'player@example.com', subject: 'x', text: 'x', html: 'x' }),
        (e) => e instanceof email.EmailError && e.code === 'EMAIL_SEND_FAILED' && !/provider secret echo/.test(e.message)
      );
      assert.throws(() => email.createBrevoTransport({ apiKey: '' }), (e) => e.code === 'EMAIL_NOT_CONFIGURED');
    }),

    t('valid email + OTP registration creates user, email index and verified timestamp', async () => {
      const phone = nextPhone();
      const address = 'First.Last+tag@Example.com';
      const username = 'mail' + phone.slice(-6);
      const sent = await post('/api/send-otp', { email: address, phone, username, purpose: 'register' });
      assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
      const code = latestCode(address.toLowerCase());
      const reg = await post('/api/register', {
        phone, username, email: address, password: 'secret123', otp: code,
      });
      assert.strictEqual(reg.status, 200, JSON.stringify(reg.body));
      assert.strictEqual(reg.body.user.email, address.toLowerCase());
      assert.strictEqual(reg.body.user.email_verified, true);
      assert.strictEqual(reg.body.user.must_add_email, false);
      assert.ok(!reg.raw.includes(code), 'registration response must not contain the OTP');
      assert.ok(!hasOtpKey(reg.body), 'registration response must not expose OTP fields');

      const idx = await repo.db.get('emailIndex', address.toLowerCase());
      assert.ok(idx && idx.uid, 'email index expected');
      const user = await repo.db.get('users', reg.body.user.id);
      assert.ok(user.emailVerifiedAt, 'emailVerifiedAt expected');
      assert.strictEqual(user.email, address.toLowerCase());

      const profile = await get('/api/my/profile', reg.body.token);
      assert.strictEqual(profile.status, 200);
      assert.strictEqual(profile.body.email, address.toLowerCase());
      assert.strictEqual(profile.body.email_verified, true);
    }),

    t('duplicate email is rejected with the exact message', async () => {
      const first = await registerViaApi({});
      const secondPhone = nextPhone();
      const r = await post('/api/send-otp', {
        email: first.address.toUpperCase(), phone: secondPhone, username: 'dup' + secondPhone.slice(-5), purpose: 'register',
      });
      assert.strictEqual(r.status, 409);
      assert.strictEqual(r.body.error, 'This email is already registered');
      assert.strictEqual(r.body.code, 'EMAIL_EXISTS');
    }),

    t('concurrent same-email registrations cannot both succeed', async () => {
      const address = 'race' + Date.now() + '@example.com';
      const results = await Promise.allSettled([
        repo.register({ phone: nextPhone(), username: 'racea' + Date.now().toString(36), email: address, passwordHash: 'x' }),
        repo.register({ phone: nextPhone(), username: 'raceb' + Date.now().toString(36), email: address, passwordHash: 'x' }),
      ]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      const bad = results.filter((r) => r.status === 'rejected');
      assert.strictEqual(ok.length, 1, 'exactly one registration may win');
      assert.strictEqual(bad.length, 1);
      assert.strictEqual(bad[0].reason.code, 'EMAIL_EXISTS');
      const idx = await repo.db.get('emailIndex', address);
      assert.ok(idx && idx.uid);
      const rows = await repo.db.query('users', { where: [{ field: 'email', op: '==', value: address }] });
      assert.strictEqual(rows.length, 1);
    }),

    t('OTP is single-use, expires and stops after five wrong attempts', async () => {
      const address = 'otp' + Date.now() + '@example.com';
      await post('/api/send-otp', { email: address, purpose: 'register' });
      const code = latestCode(address);
      const first = await post('/api/verify-otp', { email: address, otp: code, purpose: 'register' });
      assert.strictEqual(first.status, 200);
      const second = await post('/api/verify-otp', { email: address, otp: code, purpose: 'register' });
      assert.strictEqual(second.status, 400);

      const brute = 'brute' + Date.now() + '@example.com';
      await post('/api/send-otp', { email: brute, purpose: 'register' });
      const good = latestCode(brute);
      for (let i = 0; i < 5; i++) {
        const r = await post('/api/verify-otp', { email: brute, otp: '000000', purpose: 'register' });
        assert.strictEqual(r.status, 400);
      }
      const blocked = await post('/api/verify-otp', { email: brute, otp: good, purpose: 'register' });
      assert.strictEqual(blocked.status, 400);
      assert.ok(/Too many wrong attempts/.test(blocked.body.error), blocked.body.error);

      const expired = 'expired' + Date.now() + '@example.com';
      await post('/api/send-otp', { email: expired, purpose: 'register' });
      const rows = await repo.db.query('otpCodes', {
        where: [{ field: 'identifier', op: '==', value: expired }], limit: 5,
      });
      assert.ok(rows.length);
      await repo.db.update('otpCodes', rows[0].id, { expiresAt: new Date(Date.now() - 1000) });
      const r = await post('/api/verify-otp', { email: expired, otp: latestCode(expired), purpose: 'register' });
      assert.strictEqual(r.status, 400);
      assert.ok(/expired/.test(r.body.error), r.body.error);
    }),

    t('resend cooldown blocks an immediate second code and then allows it', async () => {
      const address = 'cooldown' + Date.now() + '@example.com';
      const first = await post('/api/send-otp', { email: address, purpose: 'register' });
      assert.strictEqual(first.status, 200);
      const second = await post('/api/send-otp', { email: address, purpose: 'register' });
      assert.strictEqual(second.status, 429);
      assert.strictEqual(second.body.code, 'OTP_COOLDOWN');
      assert.ok(second.body.retry_after_seconds >= 1);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const third = await post('/api/send-otp', { email: address, purpose: 'register' });
      assert.strictEqual(third.status, 200, JSON.stringify(third.body));
    }),

    t('forgot password sends exactly one code on a match and stays neutral otherwise', async () => {
      const u = await registerViaApi({});
      email.clearEmailOutbox();
      const started = Date.now();
      const match = await post('/api/forgot-password', { phone: u.phone, email: u.address });
      const matchMs = Date.now() - started;
      assert.strictEqual(match.status, 200, JSON.stringify(match.body));
      assert.strictEqual(messageCount(u.address), 1, 'exactly one reset email');
      const sentCode = latestCode(u.address);
      assert.ok(!match.raw.includes(sentCode), 'forgot response must not contain the code');

      email.clearEmailOutbox();
      const missingStarted = Date.now();
      const wrongEmail = await post('/api/forgot-password', { phone: u.phone, email: 'wrong-' + u.address });
      const unknownPhone = await post('/api/forgot-password', { phone: nextPhone(), email: u.address });
      const missingId = await post('/api/forgot-password', { email: u.address });
      const missingMs = Date.now() - missingStarted;
      assert.strictEqual(wrongEmail.status, 200);
      assert.strictEqual(unknownPhone.status, 200);
      assert.strictEqual(missingId.status, 200);
      assert.strictEqual(wrongEmail.body.message, match.body.message);
      assert.strictEqual(unknownPhone.body.message, match.body.message);
      assert.strictEqual(missingId.body.message, match.body.message);
      assert.strictEqual(messageCount(u.address), 0, 'no email for mismatches');
      assert.ok(/contact support/i.test(match.body.message));
      assert.ok(matchMs >= 600, 'matched response waits for the neutral floor');
      assert.ok(missingMs >= 600, 'mismatched response waits for the neutral floor');
    }),

    t('an account with no email still gets the same neutral response and no message', async () => {
      const legacy = await createLegacyUser({ phone: nextPhone(), username: 'noemail' + Date.now().toString(36), emailAddress: null });
      email.clearEmailOutbox();
      const r = await post('/api/forgot-password', { phone: legacy.phone, email: 'someone@example.com' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(messageCount(), 0);
      assert.ok(/contact support/i.test(r.body.message));
    }),

    t('reset token is single-use, bumps tokenVersion, signs out old sessions and emails a notice', async () => {
      const u = await registerViaApi({});
      const oldLogin = await login(u.phone);
      assert.ok(oldLogin.body.token);
      email.clearEmailOutbox();
      await post('/api/forgot-password', { phone: u.phone, email: u.address });
      const code = latestCode(u.address);
      const verified = await post('/api/verify-reset-otp', { phone: u.phone, email: u.address, otp: code });
      assert.strictEqual(verified.status, 200, JSON.stringify(verified.body));
      assert.ok(verified.body.reset_token);
      assert.ok(!verified.raw.includes(code), 'reset verify response must not contain the OTP');

      email.clearEmailOutbox();
      const reset = await post('/api/reset-password', { reset_token: verified.body.reset_token, new_password: 'NewPass!2026' });
      assert.strictEqual(reset.status, 200, JSON.stringify(reset.body));
      assert.strictEqual(messageCount(u.address), 1, 'password-changed notice expected');
      const reused = await post('/api/reset-password', { reset_token: verified.body.reset_token, new_password: 'OtherPass!2026' });
      assert.strictEqual(reused.status, 400);
      assert.strictEqual(reused.body.code, 'RESET_TOKEN_INVALID');

      const oldSession = await get('/api/my/profile', oldLogin.body.token);
      assert.strictEqual(oldSession.status, 401);
      const fresh = await login(u.phone, 'NewPass!2026');
      assert.ok(fresh.body.token, JSON.stringify(fresh.body));
    }),

    t('locked accounts cannot request or complete a reset', async () => {
      const u = await registerViaApi({});
      const user = await repo.db.get('users', u.user.id);
      await repo.db.update('users', user.id, { status: 'locked', lockedReason: 'Compromised', lockedAt: new Date() });
      email.clearEmailOutbox();
      const start = await post('/api/forgot-password', { phone: u.phone, email: u.address });
      assert.strictEqual(start.status, 403);
      assert.strictEqual(start.body.code, 'ACCOUNT_LOCKED');
      assert.strictEqual(messageCount(), 0);

      const token = await repo.createResetToken(user.id);
      const direct = await post('/api/reset-password', { reset_token: token.token, new_password: 'LockedPass!2026' });
      assert.strictEqual(direct.status, 403);
      assert.strictEqual(direct.body.code, 'ACCOUNT_LOCKED');
    }),

    t('existing user without email is forced to add and verify one', async () => {
      const legacy = await createLegacyUser({ phone: nextPhone(), username: 'addmail' + Date.now().toString(36), emailAddress: null });
      const session = await login(legacy.phone);
      assert.strictEqual(session.status, 200, JSON.stringify(session.body));
      assert.strictEqual(session.body.user.email_verified, false);
      assert.strictEqual(session.body.user.must_add_email, true);
      const profile = await get('/api/my/profile', session.body.token);
      assert.strictEqual(profile.body.must_add_email, true);

      const address = 'added' + Date.now() + '@example.com';
      email.clearEmailOutbox();
      const sent = await post('/api/my/email/request-otp', { email: address }, session.body.token);
      assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
      const verified = await post('/api/my/email/verify', { email: address, code: latestCode(address) }, session.body.token);
      assert.strictEqual(verified.status, 200, JSON.stringify(verified.body));
      assert.strictEqual(verified.body.user.email, address);
      assert.strictEqual(verified.body.user.email_verified, true);
      assert.strictEqual(verified.body.user.must_add_email, false);
      const idx = await repo.db.get('emailIndex', address);
      assert.ok(idx && idx.uid === legacy.uid);

      const after = await get('/api/my/profile', session.body.token);
      assert.strictEqual(after.body.email, address);
      assert.strictEqual(after.body.must_add_email, false);
    }),

    t('adding a new email frees an unverified old index', async () => {
      const oldAddress = 'old' + Date.now() + '@example.com';
      const legacy = await createLegacyUser({
        phone: nextPhone(), username: 'oldmail' + Date.now().toString(36), emailAddress: oldAddress, verified: false,
      });
      const session = await login(legacy.phone);
      const newAddress = 'new' + Date.now() + '@example.com';
      await post('/api/my/email/request-otp', { email: newAddress }, session.body.token);
      const verified = await post('/api/my/email/verify', { email: newAddress, code: latestCode(newAddress) }, session.body.token);
      assert.strictEqual(verified.status, 200, JSON.stringify(verified.body));
      assert.strictEqual(await repo.db.get('emailIndex', oldAddress), null, 'old index must be released');
      const idx = await repo.db.get('emailIndex', newAddress);
      assert.ok(idx && idx.uid === legacy.uid);
    }),

    t('change email needs the current password, swaps indexes, bumps tokens and notifies the old inbox', async () => {
      const u = await registerViaApi({});
      const oldAddress = u.address;
      const newAddress = 'changed' + Date.now() + '@example.com';
      email.clearEmailOutbox();

      const wrong = await post('/api/my/email/change/request-otp', {
        current_password: 'wrong-password', new_email: newAddress,
      }, u.token);
      assert.strictEqual(wrong.status, 400);
      assert.strictEqual(wrong.body.code, 'WRONG_PASSWORD');
      assert.strictEqual(messageCount(), 0);

      const sent = await post('/api/my/email/change/request-otp', {
        current_password: 'secret123', new_email: newAddress,
      }, u.token);
      assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
      assert.strictEqual(messageCount(newAddress), 1);
      const changeCode = latestCode(newAddress);
      email.clearEmailOutbox();
      const verified = await post('/api/my/email/change/verify', {
        new_email: newAddress, code: changeCode,
      }, u.token);
      assert.strictEqual(verified.status, 200, JSON.stringify(verified.body));
      assert.strictEqual(verified.body.user.email, newAddress);
      assert.strictEqual(verified.body.user.email_verified, true);
      assert.ok(verified.body.token, 'fresh token expected');
      assert.strictEqual(messageCount(oldAddress), 1, 'old inbox notice expected');
      assert.strictEqual(await repo.db.get('emailIndex', oldAddress), null);
      const idx = await repo.db.get('emailIndex', newAddress);
      assert.ok(idx && idx.uid === u.user.id);

      const oldToken = await get('/api/my/profile', u.token);
      assert.strictEqual(oldToken.status, 401);
      const freshToken = await get('/api/my/profile', verified.body.token);
      assert.strictEqual(freshToken.status, 200);
      assert.strictEqual(freshToken.body.email, newAddress);
    }),

    t('admin list masks email, detail shows verification and OTP telemetry, search works', async () => {
      const token = await ownerToken();
      const u = await registerViaApi({});
      const list = await get('/api/admin/users?search=' + encodeURIComponent(u.address), token);
      assert.strictEqual(list.status, 200, JSON.stringify(list.body));
      const found = (list.body.items || []).find((x) => x.id === u.user.id);
      assert.ok(found, 'email search must find the player');
      assert.ok(found.email.includes('***@'), 'list email must be masked: ' + found.email);
      assert.notStrictEqual(found.email, u.address);

      const detail = await get('/api/admin/users/' + u.user.id + '/details', token);
      assert.strictEqual(detail.status, 200);
      assert.strictEqual(detail.body.user.email, u.address);
      assert.strictEqual(detail.body.user.email_verified, true);
      assert.ok(detail.body.user.otp_request_count >= 1);
      assert.ok(detail.body.user.otp_last_request_at, 'last OTP request time expected');

      const replacement = 'admin-set' + Date.now() + '@example.com';
      const edit = await put('/api/admin/users/' + u.user.id + '/identity', {
        field: 'email', value: replacement, reason: 'player supplied a new inbox',
      }, token);
      assert.strictEqual(edit.status, 200, JSON.stringify(edit.body));
      const after = await get('/api/admin/users/' + u.user.id + '/details', token);
      assert.strictEqual(after.body.user.email, replacement);
      assert.strictEqual(after.body.user.email_verified, false, 'support edit is not proof of ownership');
      assert.strictEqual(await repo.db.get('emailIndex', u.address), null);
      const idx = await repo.db.get('emailIndex', replacement);
      assert.ok(idx && idx.uid === u.user.id);
    }),

    t('no verification code or OTP field leaks into responses or request logs', async () => {
      const address = 'leak' + Date.now() + '@example.com';
      const logs = [];
      const origLog = console.log;
      const origErr = console.error;
      console.log = (...args) => logs.push(args.join(' '));
      console.error = (...args) => logs.push(args.join(' '));
      try {
        const sent = await post('/api/send-otp', { email: address, purpose: 'register' });
        const code = latestMessage(address) && latestCode(address);
        assert.ok(code);
        assert.ok(!/\b\d{6}\b/.test(sent.raw), 'response leaked a 6-digit code');
        assert.ok(!hasOtpKey(sent.body), 'response exposed an OTP field');
        assert.ok(!logs.some((line) => line.includes(code)), 'logs leaked the code');
      } finally {
        console.log = origLog;
        console.error = origErr;
      }
      const source = fs.readFileSync(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'), 'utf8');
      assert.ok(!/otp_debug/.test(source), 'otp_debug must not exist');
      assert.ok(!/OTP DEBUG/.test(source), 'OTP debug logging must not exist');
    }),
  ];

  for (const test of tests) await test();

  server.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) {
    console.log(failures.join('\n'));
    process.exit(1);
  }
})().catch((e) => {
  console.error('FATAL:', e);
  if (server) server.close();
  process.exit(1);
});

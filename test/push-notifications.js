'use strict';
// Admin notification recipient tests: UI source, player search API, specific
// player delivery isolation, broadcast delivery, validation and authorization.

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'push-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';

const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
const push = require(path.resolve(__dirname, '..', 'backend', 'push.js'));
const email = require(path.resolve(__dirname, '..', 'backend', 'email.js'));

let server;
let port;
let ownerToken;
let userToken;
let passed = 0;
let failed = 0;
const failures = [];
const pushCalls = [];

function t(name, fn) {
  return async () => {
    try { await fn(); passed++; console.log('PASS: ' + name); }
    catch (e) { failed++; failures.push(name + ': ' + e.message); console.log('FAIL: ' + name + ' -> ' + e.message); }
  };
}
function request(method, urlPath, body, token, headers) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = Object.assign({ 'Content-Type': 'application/json' }, headers || {});
    if (data) h['Content-Length'] = Buffer.byteLength(data);
    if (token) h.Authorization = 'Bearer ' + token;
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed, raw });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const get = (p, token, headers) => request('GET', p, undefined, token, headers);
const post = (p, b, token) => request('POST', p, b, token);
function latestCode(address) {
  const msg = [...email.getEmailOutbox()].reverse().find((m) => m.to === address);
  const m = /(\d{6})/.exec((msg && msg.text) || '');
  assert.ok(m, 'verification code expected');
  return m[1];
}
async function newUser(phone, username) {
  const address = 'push' + phone + '@example.com';
  const sent = await post('/api/send-otp', { email: address, phone, username, purpose: 'register' });
  assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
  const reg = await post('/api/register', {
    phone, username, email: address, password: 'secret123', otp: latestCode(address),
  });
  assert.ok(reg.body.token, JSON.stringify(reg.body));
  return reg.body;
}
const adminHtml = () => fs.readFileSync(path.resolve(__dirname, '..', 'admin', 'index.html'), 'utf8');
const adminJs = () => fs.readFileSync(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'), 'utf8');

(async () => {
  await repo.db.create('admins', 'owner', {
    username: 'owner', displayName: 'Owner', passwordHash: bcrypt.hashSync('OwnerPass!2026', 8),
    role: 'owner', isOwner: true, disabled: false, tokenVersion: 0, createdAt: new Date(),
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  const login = await post('/api/admin/login', { username: 'owner', password: 'OwnerPass!2026' });
  ownerToken = login.body.token;

  const u1 = await newUser('9300000001', 'AlphaPlayer');
  const u2 = await newUser('9300000002', 'AlphaPlayerTwo');
  const u3 = await newUser('9300000003', 'NoTokenPlayer');
  userToken = u1.token;
  await repo.db.update('users', u1.user.id, { fcmTokens: ['token-alpha'] });
  await repo.db.update('users', u2.user.id, { fcmTokens: ['token-beta'] });
  // u3 deliberately has no token.

  push.sendToTokens = async (tokens, payload) => {
    pushCalls.push({ kind: 'tokens', tokens: [...tokens], payload });
    return { sent: tokens.length, failed: 0, invalid: [] };
  };
  push.sendToTopic = async (topic, payload) => {
    pushCalls.push({ kind: 'topic', topic, payload });
    return { sent: 1, failed: 0 };
  };

  const tests = [
    t('1/2. notifications screen exposes a real searchable specific-player picker', async () => {
      const shell = await get('/admin/', null, { 'user-agent': 'Mozilla/5.0 RealPlayAndroid/1.5 AdminApp/8' });
      assert.strictEqual(shell.status, 200);
      assert.ok(shell.raw.includes('pushPlayerSearch'), 'search input exists');
      assert.ok(shell.raw.includes('pushPlayerResults'), 'results container exists');
      assert.ok(shell.raw.includes('pushSelectedPlayer'), 'selected player display exists');
      assert.ok(shell.raw.includes('Specific Player'), 'recipient option label');
      assert.ok(!shell.raw.includes('pushUserSelect'), 'old broken select removed');
      const src = adminHtml();
      assert.ok(src.includes('searchPushPlayers()'), 'debounced search wired');
      assert.ok(src.includes('clearPushPlayer()'), 'selection can be cleared');
    }),

    t('3. specific recipient shows picker; all players hides it', async () => {
      const src = adminHtml();
      assert.ok(/mode === 'specific' \? 'block' : 'none'/.test(src), 'picker shown for specific');
      assert.ok(/if \(mode === 'specific' && !targetUserId\) return toast\('Please select a player\.'/.test(src),
        'exact validation message');
      assert.ok(!/mode === 'all' && !targetUserId/.test(src), 'all players needs no selection');
    }),

    t('4. player search finds an existing username, id and phone prefix', async () => {
      const byName = await get('/api/admin/players/search?q=Alpha', ownerToken);
      assert.strictEqual(byName.status, 200, JSON.stringify(byName.body));
      const ids = byName.body.items.map((x) => x.id);
      assert.ok(ids.includes(u1.user.id) && ids.includes(u2.user.id), JSON.stringify(byName.body));
      const byPhone = await get('/api/admin/players/search?q=9300000001', ownerToken);
      assert.ok(byPhone.body.items.some((x) => x.id === u1.user.id));
      const byId = await get('/api/admin/players/search?q=' + u2.user.id, ownerToken);
      assert.ok(byId.body.items.some((x) => x.id === u2.user.id));
      const row = byName.body.items.find((x) => x.id === u1.user.id);
      assert.ok(row.short_id && row.phone_hint && !row.email, 'minimal identity fields only');
    }),

    t('5/6. selecting a player stores the database id and displays identity', async () => {
      const src = adminHtml();
      assert.ok(src.includes("document.getElementById('pushUserId').value = String(id)"), 'stores db id');
      assert.ok(src.includes('renderPushSelected('), 'renders selected identity');
      assert.ok(src.includes('Clear</button>'), 'clear control');
      assert.ok(adminJs().includes("targetUserId: player.id"), 'backend stores resolved db id');
    }),

    t('7. specific notification reaches only the selected player', async () => {
      pushCalls.length = 0;
      const r = await post('/api/admin/notifications', {
        title: 'Solo alert', message: 'Only for Alpha', target: 'specific', target_user_id: u1.user.id,
      }, ownerToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.recipient.id, u1.user.id);
      assert.strictEqual(r.body.recipient.username, 'AlphaPlayer');
      assert.strictEqual(r.body.push.sent, 1);
      assert.strictEqual(pushCalls.length, 1);
      assert.strictEqual(pushCalls[0].kind, 'tokens');
      assert.deepStrictEqual(pushCalls[0].tokens, ['token-alpha']);
      assert.ok(!pushCalls[0].tokens.includes('token-beta'), 'other player token excluded');
      const notes = await repo.adminNotifications(10);
      assert.strictEqual(notes[0].target_user_id, u1.user.id);
      assert.strictEqual(notes[0].target, 'specific');
      assert.strictEqual((await repo.db.get('users', u2.user.id)).fcmTokens[0], 'token-beta', 'other player untouched');
    }),

    t('8/12. All Players broadcast still works and needs no player selection', async () => {
      pushCalls.length = 0;
      const r = await post('/api/admin/notifications', {
        title: 'Broadcast', message: 'Everyone', target: 'all',
      }, ownerToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(pushCalls.length, 1);
      assert.strictEqual(pushCalls[0].kind, 'topic');
      assert.strictEqual(pushCalls[0].topic, 'all');
      assert.ok(!pushCalls[0].tokens, 'broadcast is not token-specific');
    }),

    t('9. invalid or nonexistent player id is rejected server-side', async () => {
      pushCalls.length = 0;
      const bad = await post('/api/admin/notifications', {
        title: 'Bad', message: 'No such player', target: 'specific', target_user_id: 'does-not-exist',
      }, ownerToken);
      assert.strictEqual(bad.status, 404, JSON.stringify(bad.body));
      assert.strictEqual(pushCalls.length, 0, 'no push attempted');
      const usernameAsId = await post('/api/admin/notifications', {
        title: 'Bad', message: 'Username is not an id', target: 'specific', target_user_id: 'AlphaPlayer',
      }, ownerToken);
      assert.strictEqual(usernameAsId.status, 404);
      assert.strictEqual(pushCalls.length, 0);
    }),

    t('10. player without an FCM token is handled gracefully', async () => {
      pushCalls.length = 0;
      const r = await post('/api/admin/notifications', {
        title: 'No device', message: 'In-app only', target: 'specific', target_user_id: u3.user.id,
      }, ownerToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.push.sent, 0, JSON.stringify(r.body));
      assert.strictEqual(r.body.push.noTokens, true, JSON.stringify(r.body.push));
      assert.strictEqual(pushCalls.length, 0, 'no token send attempted');
      const notes = await repo.adminNotifications(10);
      assert.strictEqual(notes[0].push_status, 'no_tokens', JSON.stringify(notes[0]));
    }),

    t('11. unauthorized requests are rejected', async () => {
      const anon = await get('/api/admin/players/search?q=Alpha');
      assert.strictEqual(anon.status, 401);
      const asUser = await get('/api/admin/players/search?q=Alpha', userToken);
      assert.strictEqual(asUser.status, 401);
      const anonSend = await post('/api/admin/notifications', {
        title: 'Hack', message: 'No auth', target: 'specific', target_user_id: u1.user.id,
      });
      assert.strictEqual(anonSend.status, 401);
      const userSend = await post('/api/admin/notifications', {
        title: 'Hack', message: 'User token', target: 'specific', target_user_id: u1.user.id,
      }, userToken);
      assert.strictEqual(userSend.status, 401);
    }),

    t('match recipient still targets only joined players', async () => {
      const tid = await repo.createTournament({
        title: 'Push Match', entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      await repo.joinTournament(tid, u1.user.id, 'A1');
      pushCalls.length = 0;
      const r = await post('/api/admin/notifications', {
        title: 'Match alert', message: 'Joined only', target: 'match', target_match_id: tid,
      }, ownerToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(pushCalls.length, 1);
      assert.deepStrictEqual(pushCalls[0].tokens, ['token-alpha']);
    }),
  ];

  for (const test of tests) await test();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failures.length) console.log(failures.join('\n'));
  server.close(() => process.exit(failed ? 1 : 0));
})().catch((e) => {
  console.error('SUITE ERROR:', e);
  if (server) server.close();
  process.exit(1);
});

'use strict';
// Stable user id, ban purge, notification deep links and match-player targeting.
process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'identity-notif-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PAYMENTS_ENABLED = 'false';

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));

let server, port, ownerToken;
let passed = 0, failed = 0;
const failures = [];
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
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  await repo.db.create('admins', 'owner', {
    username: 'owner', displayName: 'Owner', passwordHash: bcrypt.hashSync('OwnerPass!2026', 8),
    role: 'owner', isOwner: true, disabled: false, tokenVersion: 0, createdAt: new Date(),
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  ownerToken = (await request('POST', '/api/admin/login', { username: 'owner', password: 'OwnerPass!2026' })).body.token;

  const tests = [
    t('public id never changes when username or email changes', async () => {
      const uid = repo.db.genId();
      await repo.db.create('users', uid, {
        username: 'OldName', phone: '9777700001', email: 'old@example.com',
        walletBalance: 0, createdAt: new Date(),
      });
      const before = repo.userDto(await repo.findUserById(uid));
      assert.ok(before.public_id && before.public_id.startsWith('RP'));
      await repo.updateUserIdentity(uid, 'username', 'NewName', { actor: 'owner', reason: 'qa change' });
      await repo.updateUserIdentity(uid, 'email', 'new@example.com', { actor: 'owner', reason: 'qa change' });
      const after = repo.userDto(await repo.findUserById(uid));
      assert.strictEqual(after.id, before.id);
      assert.strictEqual(after.public_id, before.public_id);
      assert.strictEqual(after.username, 'NewName');
      assert.strictEqual(after.email, 'new@example.com');
    }),

    t('ban purges gameplay records but keeps payments as Banned', async () => {
      const uid = repo.db.genId();
      await repo.db.create('users', uid, {
        username: 'BadUser', phone: '9777700002', email: 'bad@example.com',
        walletBalance: 100, createdAt: new Date(),
      });
      const tid = await repo.createTournament({
        title: 'Ban Match', entry_fee: 10, prize_pool: 100, per_kill: 5,
        slots_total: 8, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      await repo.joinTournament(tid, uid, 'BADIGN');
      await repo.db.create('walletTx', `extra_${uid}`, {
        userId: uid, amount: 5, type: 'credit', status: 'success', createdAt: new Date(),
      });
      await repo.db.create('payments', 'BAN_ORDER', {
        userId: uid, amount: 100, status: 'credited', createdAt: new Date(), inGameName: 'BADIGN',
      });
      const publicId = repo.userDto(await repo.findUserById(uid)).public_id;
      await repo.setBan(uid, true, 'QA ban');
      assert.strictEqual(await repo.db.get('joins', `${tid}_${uid}`), null);
      assert.strictEqual((await repo.db.query('walletTx', {
        where: [{ field: 'userId', op: '==', value: uid }],
      })).length, 0);
      const payment = await repo.getPaymentDetails('BAN_ORDER');
      assert.strictEqual(payment.username, 'Banned');
      assert.strictEqual(payment.phone_full, '');
      const stub = repo.userDto(await repo.findUserById(uid));
      assert.strictEqual(stub.banned, 1);
      assert.strictEqual(stub.public_id, publicId);
    }),

    t('notifications carry a screen target for deep linking', async () => {
      const uid = repo.db.genId();
      await repo.db.create('users', uid, {
        username: 'NotifUser', phone: '9777700003', email: 'n@example.com',
        walletBalance: 0, createdAt: new Date(),
      });
      const matchId = 'MATCH_FOR_NOTIF';
      const id = await repo.createNotification({
        title: 'Room ready', body: 'Join now', target: 'specific', targetUserId: uid,
        targetMatchId: matchId, sentBy: 'owner',
      });
      const list = await repo.listNotifications(uid);
      const n = list.find((x) => x.id === id);
      assert.strictEqual(n.screen, `match:${matchId}`);
      const walletId = await repo.createNotification({
        title: 'Coins added', body: 'Done', target: 'specific', targetUserId: uid, screen: 'wallet',
      });
      const w = (await repo.listNotifications(uid)).find((x) => x.id === walletId);
      assert.strictEqual(w.screen, 'wallet');
    }),

    t('admin can target selected joined players of a match', async () => {
      const game = await repo.createGame({ title: 'Notif Game' });
      const tid = await repo.createTournament({
        title: 'Target Match', game_id: game, entry_fee: 10, prize_pool: 100, per_kill: 5,
        slots_total: 8, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const ids = [];
      for (const phone of ['9777700004', '9777700005']) {
        const uid = repo.db.genId();
        await repo.db.create('users', uid, {
          username: 'P' + phone.slice(-4), phone, email: phone + '@example.com',
          walletBalance: 100, createdAt: new Date(),
        });
        await repo.joinTournament(tid, uid, 'IGN' + phone.slice(-4));
        ids.push(uid);
      }
      const r = await request('POST', '/api/admin/notifications', {
        title: 'Only one', message: 'Hand-picked player', target: 'match',
        target_match_id: tid, target_user_ids: [ids[0]], screen: `match:${tid}`,
      }, ownerToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.sent, 1);
      const a = await repo.listNotifications(ids[0]);
      const b = await repo.listNotifications(ids[1]);
      assert.ok(a.some((n) => n.title === 'Only one' && n.screen === `match:${tid}`));
      assert.ok(!b.some((n) => n.title === 'Only one'));
    }),

    t('user and admin clients wire deep links and player picker', async () => {
      const u = fs.readFileSync(path.resolve(__dirname, '..', 'user-app', 'app.js'), 'utf8');
      const a = fs.readFileSync(path.resolve(__dirname, '..', 'admin', 'index.html'), 'utf8');
      assert.ok(u.includes('function notificationRoute('), 'deep-link mapper');
      assert.ok(u.includes('match/${encodeURIComponent(matchId)}'), 'match id route');
      assert.ok(u.includes('results/${encodeURIComponent(matchId)}'), 'result id route');
      assert.ok(u.includes("action === 'open-notif'"), 'in-app notification tap');
      assert.ok(u.includes('async function refreshUserProfile('), 'stale username fix');
      assert.ok(a.includes('pushGameSelect') && a.includes('pushMatchPlayers'), 'game + player picker');
      assert.ok(a.includes('selectAllPushMatchPlayers') && a.includes('selectedPushMatchPlayers'), 'select all + manual');
      assert.ok(a.includes('target_user_ids: targetUserIds'), 'selected ids sent');
    }),
  ];

  for (const test of tests) await test();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failures.length) console.log(failures.join('\n'));
  server.close(() => process.exit(failed ? 1 : 0));
})().catch((e) => { console.error('SUITE ERROR:', e.message); process.exit(1); });

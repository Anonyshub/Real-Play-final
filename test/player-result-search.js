'use strict';
// Prefix player search, result Done/Pending/Removed states and payout exclusion.

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'player-result-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PAYMENTS_ENABLED = 'false';

const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));

let server;
let port;
let passed = 0;
let failed = 0;
const failures = [];

function t(name, fn) {
  return async () => {
    try { await fn(); passed++; console.log('PASS: ' + name); }
    catch (e) { failed++; failures.push(name + ': ' + e.message); console.log('FAIL: ' + name + ' -> ' + e.message); }
  };
}
function request(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const req = http.request({ hostname: '127.0.0.1', port, path: p, method, headers }, (res) => {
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
const adminSrc = () => fs.readFileSync(path.resolve(__dirname, '..', 'admin', 'index.html'), 'utf8');

(async () => {
  await repo.db.create('admins', 'owner', {
    username: 'owner', passwordHash: bcrypt.hashSync('OwnerPass!2026', 8),
    role: 'owner', isOwner: true, disabled: false, tokenVersion: 0, createdAt: new Date(),
  });
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  port = server.address().port;

  const tests = [
    t('prefix search matches username, mobile and email starts-with', async () => {
      const users = [
        ['9400000001', 'Ryan', 'ryan@example.com'],
        ['9400000002', 'Ryder', 'ryder@example.com'],
        ['9400000003', 'Amy', 'amyliu@example.com'],
        ['9800000001', 'Karan', 'karan@example.com'],
      ];
      for (const [phone, username, email] of users) {
        await repo.register({
          phone, username, passwordHash: bcrypt.hashSync('secret123', 8), email,
          emailVerifiedAt: new Date(), otpRequestedAt: null, otpRequestCount: 0,
        });
      }
      const byName = await repo.adminUserSuggest('ry');
      assert.deepStrictEqual(byName.items.map((u) => u.username).sort(), ['Ryan', 'Ryder']);
      assert.ok(byName.items.every((u) => u.phone && u.email), 'suggestions include mobile and email');
      assert.ok(byName.items.length <= 10);
      const byPhone = await repo.adminUserSuggest('98');
      assert.strictEqual(byPhone.items.length, 1);
      assert.strictEqual(byPhone.items[0].username, 'Karan');
      const byEmail = await repo.adminUserSuggest('ry');
      assert.ok(byEmail.items.some((u) => u.email === 'ryan@example.com'));
      assert.ok(byEmail.items.some((u) => u.email === 'ryder@example.com'));
    }),

    t('one-time backfill fills lowercase search fields for existing users', async () => {
      const id = repo.db.genId();
      await repo.db.create('users', id, {
        username: 'OldRyan', phone: '9700000001', email: 'oldry@example.com', walletBalance: 0,
      });
      const before = await repo.db.get('users', id);
      assert.strictEqual(before.usernameLower, undefined);
      const result = await repo.backfillUserSearchFields();
      assert.ok(result.updated >= 1);
      const after = await repo.db.get('users', id);
      assert.strictEqual(after.usernameLower, 'oldryan');
      assert.strictEqual(after.emailLower, 'oldry@example.com');
      const found = await repo.adminUserSuggest('oldry');
      assert.ok(found.items.some((u) => u.id === id));
    }),

    t('result states and removed players are excluded from payout', async () => {
      const tid = await repo.createTournament({
        title: 'Result States', entry_fee: 0, prize_pool: 1000, per_kill: 10,
        position_prizes: [{ position: 1, amount: 200 }, { position: 2, amount: 100 }],
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const u1 = await repo.register({
        phone: '9500000001', username: 'PlayOne', passwordHash: bcrypt.hashSync('secret123', 8),
        email: 'play1@example.com', emailVerifiedAt: new Date(), otpRequestedAt: null, otpRequestCount: 0,
      });
      const u2 = await repo.register({
        phone: '9500000002', username: 'PlayTwo', passwordHash: bcrypt.hashSync('secret123', 8),
        email: 'play2@example.com', emailVerifiedAt: new Date(), otpRequestedAt: null, otpRequestCount: 0,
      });
      const uid1 = u1.uid || u1.user.id;
      const uid2 = u2.uid || u2.user.id;
      await repo.joinTournament(tid, uid1, 'ONE-IGN');
      await repo.joinTournament(tid, uid2, 'TWO-IGN');
      await repo.db.update('tournaments', tid, { status: 'ongoing' });
      await repo.endTournament(tid);
      await repo.saveResultDraft(tid, [
        { userId: uid1, kills: 3, position: 1, removed: false },
        { userId: uid2, kills: 2, position: 2, removed: true, removedReason: 'Not played' },
      ], 'owner');
      const t = await repo.db.get('tournaments', tid);
      assert.strictEqual(t.resultDraft.length, 2);
      assert.strictEqual(t.resultDraft[1].removed, true);
      const published = await repo.publishResult(tid, [
        { userId: uid1, kills: 3, position: 1 },
      ], 'owner');
      assert.strictEqual(published.results.length, 1);
      await repo.processPayout(tid, 'owner');
      assert.strictEqual((await repo.db.get('users', uid1)).walletBalance, 230);
      assert.strictEqual((await repo.db.get('users', uid2)).walletBalance, 0, 'removed player got no payout');
    }),

    t('admin UI wires live search and result states', () => {
      const src = adminSrc();
      assert.ok(src.includes('userSuggest'), 'players suggestion box exists');
      assert.ok(src.includes('setTimeout(async function ()'), 'debounced suggestions');
      assert.ok(src.includes("renderUserSuggestions(items, items.length ? '' : 'No players found')"), 'empty state');
      assert.ok(src.includes("apiFetchAdmin(API + '/api/admin/users/suggest"), 'prefix search endpoint');
      assert.ok(src.includes('result-tag--done') && src.includes('result-tag--pending') && src.includes('Not played'), 'result status tags');
      assert.ok(src.includes('resultCounter'), 'counter exists');
      assert.ok(src.includes('undoRemoveResultRow'), 'Undo exists');
      assert.ok(src.includes('saveResultsDraft()'), 'Save results button');
      assert.ok(src.includes('publishBtn.disabled = resultPublished || resultCounts().pending > 0'), 'publish waits for no pending');
      assert.ok(src.includes("showResultFindSuggestions(matches, matches.length ? '' : 'No players found in this match')"), 'match-only search');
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

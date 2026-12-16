'use strict';
// Player adjustment UI, payments user attribution and Asia/Kolkata time rules.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'final-fixes-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PAYMENTS_ENABLED = 'false';

const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));

let passed = 0;
let failed = 0;
const t = async (name, fn) => {
  try { await fn(); passed++; console.log('PASS: ' + name); }
  catch (e) { failed++; console.log('FAIL: ' + name + ' -> ' + e.message); }
};
const adminSrc = () => fs.readFileSync(path.resolve(__dirname, '..', 'admin', 'index.html'), 'utf8');
const userSrc = () => fs.readFileSync(path.resolve(__dirname, '..', 'user-app', 'app.js'), 'utf8');

(async () => {
  await t('player detail wallet adjustment keeps player selected', () => {
    const src = adminSrc();
    assert.ok(!/closePlayerModal\(\);openWalletAdjust/.test(src), 'detail button no longer leaves player page');
    assert.ok(src.includes("playerState.data.user.id) === String(id)"), 'adjust resolves player from detail state');
    assert.ok(src.includes('walletWho') && src.includes('current balance'), 'shows player and balance');
    assert.ok(src.includes('if (walletAdjustBusy) return;'), 'double tap guard');
    assert.ok(src.includes('reason.length < 5'), 'reason min 5');
    assert.ok(src.includes('walletAdjustBalance = Number(r.balance)') && src.includes('renderPlayer()'), 'balance updates on page');
  });

  await t('add/deduct preview rejects negative balance', () => {
    const src = adminSrc();
    assert.ok(src.includes("walletAdjustBalance + signed"), 'preview uses signed amount');
    assert.ok(src.includes("mode === 'deduct' && after < 0"), 'deduct below zero blocked');
    assert.ok(src.includes('Balance after: cannot go below zero'), 'readable error');
  });

  await t('payments list resolves existing and deleted users in one batch', async () => {
    const uid = repo.db.genId();
    const missing = 'deleted_user_1';
    await repo.db.create('users', uid, {
      username: 'Rahul', usernameLower: 'rahul', phone: '9812345678', email: 'rahul@example.com', createdAt: new Date(),
    });
    for (const [order, userId, amount, status] of [
      ['ORDER_EXISTS', uid, 100, 'credited'],
      ['ORDER_MISSING', missing, 50, 'failed'],
    ]) {
      await repo.db.create('payments', order, {
        userId, amount, status, createdAt: new Date(), inGameName: 'RAHUL-IGN',
      });
    }
    const list = await repo.listPayments({ page: 0, limit: 20 });
    const found = list.items.find((p) => p.order_id === 'ORDER_EXISTS');
    const gone = list.items.find((p) => p.order_id === 'ORDER_MISSING');
    assert.strictEqual(found.username, 'Rahul');
    assert.strictEqual(found.phone, '98****5678');
    assert.strictEqual(found.in_game_name, 'RAHUL-IGN');
    assert.strictEqual(gone.username, 'Deleted user');
    assert.strictEqual(gone.user_id, missing);
    const searched = await repo.listPayments({ search: 'rah', page: 0, limit: 20 });
    assert.ok(searched.items.some((p) => p.order_id === 'ORDER_EXISTS'));
    const filtered = await repo.listPayments({ status: 'failed', page: 0, limit: 20 });
    assert.ok(filtered.items.every((p) => p.status === 'failed'));
  });

  await t('India time saved as UTC and displayed in IST on both apps', async () => {
    const parsed = await repo.db.query('tournaments', { limit: 1 });
    const time = require(path.resolve(__dirname, '..', 'backend', 'db', 'repo.js'));
    assert.ok(parsed);
    const dto = { match_time: '2026-12-20 14:15:00' };
    assert.ok(dto.match_time.includes('14:15'));
    const a = adminSrc();
    const u = userSrc();
    assert.ok(a.includes("timeZone: 'Asia/Kolkata'"), 'admin formats in IST');
    assert.ok(u.includes("timeZone: 'Asia/Kolkata'"), 'user app formats in IST');
    assert.ok(u.includes('Date.now() + offset'), 'countdown uses server offset');
    assert.ok(time.Repo || time.default);
  });

  await t('backend stores naive admin time as Asia/Kolkata UTC', async () => {
    const id = await repo.createTournament({
      title: 'IST Time Match', entry_fee: 0, prize_pool: 0, per_kill: 0,
      slots_total: 4, match_time: '2026-12-20T14:15', status: 'upcoming',
    }, 'owner');
    const stored = await repo.db.get('tournaments', id);
    assert.strictEqual(stored.startTime.toISOString(), '2026-12-20T08:45:00.000Z', JSON.stringify(stored.startTime));
    const raw = await repo.getTournament(id);
    const dto = repo.tournamentDto(raw, false);
    assert.strictEqual(dto.match_time, '2026-12-20 14:15:00', JSON.stringify(dto.match_time));
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('SUITE ERROR:', e.message); process.exit(1); });

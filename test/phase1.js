// Phase 1 tests: Firestore-shaped data layer exercised through the real Express
// routes, using the in-memory driver that implements the same primitive
// interface as the Firestore driver.
//
// Coverage: login positive/negative, admin storage failure -> 500, authenticated
// admin endpoint, expired token, join match (success / duplicate / full /
// insufficient), result declaration idempotency, cancel refund idempotency,
// withdraw reject idempotency, and the privacy amendments (no phone numbers in
// members or leaderboard payloads).
//
// NOTE: this is NOT a Firestore emulator run. The driver under test is the
// in-memory one; the Firestore driver is exercised only by type-compatible
// code paths, not against a real database.

const http = require('http');
const assert = require('assert');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'phase1-test-secret';
// Legacy deposit tests exercise the manual flow, so enable the flag here.
process.env.MANUAL_DEPOSITS = 'true';

const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
const mail = require(path.resolve(__dirname, '..', 'backend', 'email.js'));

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
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const get = (p, token) => request('GET', p, undefined, token);
const post = (p, b, token) => request('POST', p, b, token);

function testEmail(phone) {
  return 'u' + phone + '@example.com';
}
function latestCode(address) {
  const msg = [...mail.getEmailOutbox()].reverse().find((m) => m.to === address);
  assert.ok(msg, 'verification email expected for ' + address);
  const m = /(\d{6})/.exec(msg.text || '');
  assert.ok(m, '6-digit code expected in email');
  return m[1];
}

async function newUser(phone, referralCode) {
  const address = testEmail(phone);
  const username = 'u' + phone.slice(-4);
  const sent = await post('/api/send-otp', { email: address, phone, username, purpose: 'register' });
  assert.ok(sent.body.success, 'send-otp expected: ' + JSON.stringify(sent.body));
  const reg = await post('/api/register', {
    phone,
    username,
    email: address,
    password: 'secret123',
    otp: latestCode(address),
    referral_code: referralCode,
  });
  assert.ok(reg.body.token, 'register token expected: ' + JSON.stringify(reg.body));
  return reg.body;
}

async function setBalance(uid, balance) {
  await repo.db.update('users', uid, { walletBalance: balance });
}
async function uidOf(phone) {
  const idx = await repo.db.get('phoneIndex', phone);
  return idx.uid;
}

(async () => {
  // seed admin
  await repo.db.create('admins', 'admin', {
    username: 'admin',
    passwordHash: bcrypt.hashSync('Phase1TestPass!', 8),
    role: 'owner',
    isOwner: true,
    disabled: false,
    tokenVersion: 0,
    createdAt: new Date(),
  });

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  port = server.address().port;

  let adminToken = null;
  let userA = null;
  let userB = null;

  const tests = [
    t('health returns ok:true', async () => {
      const r = await get('/api/health');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.ok, true);
    }),

    t('admin login accepts correct credentials', async () => {
      const r = await post('/api/admin/login', { username: 'admin', password: 'Phase1TestPass!' });
      assert.strictEqual(r.status, 200);
      assert.ok(r.body.token, 'token expected');
      adminToken = r.body.token;
    }),

    t('admin login rejects wrong password without a token', async () => {
      const r = await post('/api/admin/login', { username: 'admin', password: 'nope' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.error, 'Invalid admin');
      assert.strictEqual(r.body.token, undefined);
    }),

    t('admin login returns 500 (not 200) when storage fails', async () => {
      const original = repo.findAdmin;
      repo.findAdmin = async () => { throw new Error('simulated storage outage'); };
      try {
        const r = await post('/api/admin/login', { username: 'admin', password: 'Phase1TestPass!' });
        assert.strictEqual(r.status, 500);
        assert.strictEqual(r.body.error, 'Database error');
      } finally {
        repo.findAdmin = original;
      }
    }),

    t('authenticated admin endpoint returns stats', async () => {
      const r = await get('/api/admin/stats', adminToken);
      assert.strictEqual(r.status, 200);
      for (const k of ['users', 'tournaments', 'joins', 'revenue']) {
        assert.strictEqual(typeof r.body[k], 'number', k + ' should be a number');
      }
    }),

    t('admin endpoint rejects a missing token', async () => {
      const r = await get('/api/admin/stats');
      assert.strictEqual(r.status, 401);
    }),

    t('registration + login work', async () => {
      userA = await newUser('9111100001');
      userB = await newUser('9111100002');
      const r = await post('/api/login', { phone: '9111100001', password: 'secret123' });
      assert.ok(r.body.token);
      assert.strictEqual(r.body.user.phone, '9111100001');
    }),

    t('duplicate phone registration is rejected by the index document', async () => {
      await assert.rejects(
        () => repo.register({ phone: '9111100001', username: 'dup', email: 'dup-user@example.com', passwordHash: 'x' }),
        (e) => e.code === 'PHONE_EXISTS' && e.status === 409
      );
      const idx = await repo.db.get('phoneIndex', '9111100001');
      assert.ok(idx && idx.uid, 'original phone index must remain');
    }),

    t('login rejects a wrong password', async () => {
      const r = await post('/api/login', { phone: '9111100001', password: 'wrong' });
      assert.strictEqual(r.body.error, 'Invalid credentials');
      assert.strictEqual(r.body.token, undefined);
    }),

    t('expired JWT is rejected with 401', async () => {
      const expired = jwt.sign({ id: userA.user.id, role: 'user' }, 'phase1-test-secret', { expiresIn: '-5s' });
      const r = await get('/api/my/wallet', expired);
      assert.strictEqual(r.status, 401);
      assert.strictEqual(r.body.error, 'Token expired');
    }),

    t('join match success debits the wallet exactly once', async () => {
      const uid = userA.user.id;
      await setBalance(uid, 500);
      const tid = await repo.createTournament({
        title: 'Join Success', entry_fee: 30, prize_pool: 1000, per_kill: 10,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'admin');

      const r = await post('/api/tournaments/' + tid + '/join', { game_id: 'AAA111' }, userA.token);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.success, true);

      const user = await repo.db.get('users', uid);
      assert.strictEqual(user.walletBalance, 470);
      const tour = await repo.getTournament(tid);
      assert.strictEqual(tour.joinedCount, 1);
      const txs = await repo.db.query('walletTx', { where: [{ field: 'userId', op: '==', value: uid }, { field: 'method', op: '==', value: 'entry_fee' }] });
      assert.strictEqual(txs.length, 1, 'one entry-fee transaction expected');
      assert.strictEqual(txs[0].amount, -30);
    }),

    t('duplicate join is rejected with no second debit', async () => {
      const uid = userA.user.id;
      const tours = await repo.db.query('tournaments', { where: [{ field: 'title', op: '==', value: 'Join Success' }] });
      const tid = tours[0].id;
      const before = (await repo.db.get('users', uid)).walletBalance;
      const r = await post('/api/tournaments/' + tid + '/join', { game_id: 'AAA111' }, userA.token);
      assert.strictEqual(r.status, 409, JSON.stringify(r.body));
      assert.strictEqual(r.body.error, 'Already joined');
      assert.strictEqual((await repo.db.get('users', uid)).walletBalance, before);
    }),

    t('join is rejected when the match is full', async () => {
      const tid = await repo.createTournament({
        title: 'Full Match', entry_fee: 10, prize_pool: 100, per_kill: 1,
        slots_total: 1, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'admin');
      await setBalance(userA.user.id, 500);
      const first = await post('/api/tournaments/' + tid + '/join', { game_id: 'A' }, userA.token);
      assert.strictEqual(first.body.success, true, JSON.stringify(first.body));
      await setBalance(userB.user.id, 500);
      const second = await post('/api/tournaments/' + tid + '/join', { game_id: 'B' }, userB.token);
      assert.strictEqual(second.status, 409, JSON.stringify(second.body));
      assert.strictEqual(second.body.error, 'Full');
    }),

    t('join is rejected with insufficient balance', async () => {
      const tid = await repo.createTournament({
        title: 'Pricey', entry_fee: 999, prize_pool: 100, per_kill: 1,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'admin');
      await setBalance(userB.user.id, 50);
      const r = await post('/api/tournaments/' + tid + '/join', { game_id: 'B' }, userB.token);
      assert.strictEqual(r.status, 402, JSON.stringify(r.body));
      assert.strictEqual(r.body.error, 'Insufficient wallet. Add Money via UPI.');
      assert.strictEqual((await repo.db.get('users', userB.user.id)).walletBalance, 50);
    }),

    t('members list contains no phone numbers', async () => {
      const tours = await repo.db.query('tournaments', { where: [{ field: 'title', op: '==', value: 'Join Success' }] });
      const r = await get('/api/tournaments/' + tours[0].id + '/members');
      assert.strictEqual(r.status, 200);
      assert.ok(Array.isArray(r.body) && r.body.length > 0);
      for (const row of r.body) {
        assert.strictEqual(row.phone, undefined, 'phone must not be exposed');
        assert.ok(row.username);
      }
    }),

    t('leaderboard contains no phone numbers', async () => {
      const r = await get('/api/leaderboard');
      assert.strictEqual(r.status, 200);
      assert.ok(Array.isArray(r.body));
      for (const row of r.body) {
        assert.strictEqual(row.phone, undefined, 'phone must not be exposed');
      }
    }),

    t('publishing results does not credit; explicit payout is idempotent', async () => {
      const tid = await repo.createTournament({
        title: 'Result Match', entry_fee: 10, prize_pool: 1000, per_kill: 20,
        position_prizes: [{ position: 1, amount: 400 }],
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'admin');
      const uid = userA.user.id;
      await setBalance(uid, 500);
      const jr = await post('/api/tournaments/' + tid + '/join', { game_id: 'R1' }, userA.token);
      assert.strictEqual(jr.status, 200, JSON.stringify(jr.body));
      assert.strictEqual((await repo.db.get('users', uid)).walletBalance, 490);
      await repo.db.update('tournaments', tid, { status: 'ongoing' });
      await repo.endTournament(tid);

      const payload = { results: [{ userId: uid, kills: 3, position: 1 }], confirm: true };
      const first = await post('/api/admin/tournaments/' + tid + '/result', payload, adminToken);
      assert.strictEqual(first.status, 200, JSON.stringify(first.body));
      assert.strictEqual(first.body.published, true);
      assert.strictEqual(first.body.payout_status, 'PUBLISHED');
      assert.strictEqual(first.body.results[0].winnings, 460, '3*20 + configured 400');

      const afterPublish = await repo.db.get('users', uid);
      assert.strictEqual(afterPublish.walletBalance, 490, 'publish must not credit coins');
      assert.strictEqual(afterPublish.totalEarning, 0, 'publish must not update earnings');
      const beforeLedger = await repo.db.query('walletTx', {
        where: [{ field: 'userId', op: '==', value: uid }, { field: 'method', op: '==', value: 'match_winnings' }],
      });
      assert.strictEqual(beforeLedger.length, 0, 'no payout ledger before payout');

      const pay = await post('/api/admin/tournaments/' + tid + '/payout', {}, adminToken);
      assert.strictEqual(pay.status, 200, JSON.stringify(pay.body));
      assert.strictEqual(pay.body.paid, 1);
      assert.strictEqual(pay.body.total_payout, 460, JSON.stringify(pay.body));
      assert.strictEqual(pay.body.summary.status, 'PAID', JSON.stringify(pay.body.summary));

      const afterPaid = await repo.db.get('users', uid);
      assert.strictEqual(afterPaid.walletBalance, 490 + 460);
      assert.strictEqual(afterPaid.totalKills, 3);
      assert.strictEqual(afterPaid.totalEarning, 460);
      assert.strictEqual(afterPaid.matchesPlayed, 1);
      const ledger = await repo.db.query('walletTx', {
        where: [{ field: 'userId', op: '==', value: uid }, { field: 'method', op: '==', value: 'match_winnings' }],
      });
      assert.strictEqual(ledger.length, 1);
      const ledgerDto = repo.walletTxDto(ledger[0]);
      assert.strictEqual(ledgerDto.transaction_id, `payout_${tid}_${uid}`);
      assert.strictEqual(ledgerDto.previous_balance, 490);
      assert.strictEqual(ledgerDto.new_balance, 950);
      assert.strictEqual(ledgerDto.initiator, 'admin:admin');

      const replay = await post('/api/admin/tournaments/' + tid + '/payout', {}, adminToken);
      assert.strictEqual(replay.body.already, true);
      assert.strictEqual((await repo.db.get('users', uid)).walletBalance, 950, 'no double credit');
      assert.strictEqual((await repo.getTournament(tid)).payoutStatus, 'PAID');
      const republish = await post('/api/admin/tournaments/' + tid + '/result', payload, adminToken);
      assert.strictEqual(republish.status, 409, 'duplicate publish is blocked');
    }),

    t('result preview uses configured position prizes without crediting', async () => {
      const tid = await repo.createTournament({
        title: 'Preview Match', entry_fee: 0, prize_pool: 1000, per_kill: 5,
        position_prizes: [{ position: 2, amount: 200 }],
        slots_total: 4, match_time: new Date(Date.now() + 3600000), status: 'ongoing',
      }, 'admin');
      const uid = userA.user.id;
      const before = (await repo.db.get('users', uid)).walletBalance;
      const r = await post('/api/admin/tournaments/' + tid + '/result', {
        results: [{ userId: uid, kills: 2, position: 2 }],
      }, adminToken);
      assert.strictEqual(r.body.preview, true);
      assert.strictEqual(r.body.results[0].winnings, 2 * 5 + 200);
      assert.strictEqual((await repo.db.get('users', uid)).walletBalance, before);
    }),

    t('cancel refunds every player exactly once', async () => {
      const tid = await repo.createTournament({
        title: 'Cancel Match', entry_fee: 50, prize_pool: 500, per_kill: 5,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'admin');
      const uid = userA.user.id;
      await setBalance(uid, 500);
      await post('/api/tournaments/' + tid + '/join', { game_id: 'C1' }, userA.token);
      assert.strictEqual((await repo.db.get('users', uid)).walletBalance, 450);

      const first = await post('/api/admin/tournaments/' + tid + '/cancel', {}, adminToken);
      assert.strictEqual(first.status, 200, JSON.stringify(first.body));
      assert.strictEqual(first.body.refunded, 1);
      assert.strictEqual((await repo.db.get('users', uid)).walletBalance, 500);
      assert.strictEqual((await repo.getTournament(tid)).status, 'cancelled');

      const second = await post('/api/admin/tournaments/' + tid + '/cancel', {}, adminToken);
      assert.strictEqual(second.body.refunded, 0);
      assert.strictEqual((await repo.db.get('users', uid)).walletBalance, 500, 'no double refund');
    }),

    t('withdraw reject refunds exactly once', async () => {
      const uid = userA.user.id;
      await setBalance(uid, 500);
      const w = await post('/api/wallet/withdraw', { amount: 100, upi_id: 'test@upi' }, userA.token);
      assert.strictEqual(w.body.success, true, JSON.stringify(w.body));
      assert.strictEqual((await repo.db.get('users', uid)).walletBalance, 400);
      const holdTxs = await repo.db.query('walletTx', {
        where: [
          { field: 'userId', op: '==', value: uid },
          { field: 'method', op: '==', value: 'withdraw_request' },
        ],
      });
      assert.strictEqual(holdTxs.length, 1, 'withdraw hold must write one wallet_tx');
      assert.strictEqual(holdTxs[0].amount, -100);

      const first = await post('/api/admin/withdraws/' + w.body.id + '/action', { status: 'rejected' }, adminToken);
      assert.strictEqual(first.status, 200, JSON.stringify(first.body));
      assert.strictEqual((await repo.db.get('users', uid)).walletBalance, 500);

      const second = await post('/api/admin/withdraws/' + w.body.id + '/action', { status: 'rejected' }, adminToken);
      assert.strictEqual(second.body.already, true);
      assert.strictEqual((await repo.db.get('users', uid)).walletBalance, 500, 'no double refund');
    }),

    t('deposit credit is idempotent', async () => {
      const uid = userB.user.id;
      await setBalance(uid, 0);
      const order = await post('/api/wallet/create-order', { amount: 100 }, userB.token);
      assert.ok(order.body.order_id);
      const first = await repo.creditOrder(order.body.order_id, { source: 'test' });
      assert.strictEqual(first.credited, true);
      const second = await repo.creditOrder(order.body.order_id, { source: 'test' });
      assert.strictEqual(second.already, true);
      assert.strictEqual((await repo.db.get('users', uid)).walletBalance, 100, 'credited once');
    }),

    t('room credentials are hidden until released and only for joined users', async () => {
      const tid = await repo.createTournament({
        title: 'Room Match', entry_fee: 0, prize_pool: 100, per_kill: 1,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'admin');
      await repo.updateTournament(tid, {
        title: 'Room Match', game: 'Free Fire', match_type: 'Solo', map: 'Bermuda',
        entry_fee: 0, prize_pool: 100, per_kill: 1, slots_total: 10,
        match_time: new Date(Date.now() + 3600000), status: 'upcoming',
        room_id: 'RM-1', room_password: 'PW-1', room_visible: 0,
      });

      const anon = await get('/api/tournaments/' + tid);
      assert.strictEqual(anon.body.room_id, undefined);

      await post('/api/tournaments/' + tid + '/join', { game_id: 'R' }, userA.token);
      const joinedUnreleased = await get('/api/tournaments/' + tid, userA.token);
      assert.strictEqual(joinedUnreleased.body.room_id, undefined);

      await post('/api/admin/tournaments/' + tid + '/release-room', {}, adminToken);
      const joinedReleased = await get('/api/tournaments/' + tid, userA.token);
      assert.strictEqual(joinedReleased.body.room_id, 'RM-1');

      const stranger = await get('/api/tournaments/' + tid);
      assert.strictEqual(stranger.body.room_id, undefined);
    }),

    t('webhook requires WEBHOOK_SECRET', async () => {
      const r = await post('/api/upi-sms-webhook', { utr: '123456789012', amount: 10 });
      assert.strictEqual(r.status, 503);
      assert.ok(/WEBHOOK_SECRET/.test(r.body.error));
    }),

    t('admin seed creates only one admin and never resets it', async () => {
      const first = await repo.ensureOwner('second-admin', bcrypt.hashSync('another-pass', 8));
      assert.strictEqual(first.created, false, 'an owner already exists');
      const rows = await repo.db.query('admins', {});
      assert.strictEqual(rows.length, 1);
      assert.ok(bcrypt.compareSync('Phase1TestPass!', rows[0].passwordHash), 'existing hash unchanged');
    }),

    t('deleting a tournament removes its join rows', async () => {
      const tid = await repo.createTournament({
        title: 'Orphan Check', entry_fee: 0, prize_pool: 10, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'admin');
      await post('/api/tournaments/' + tid + '/join', { game_id: 'O1' }, userB.token);
      const before = await repo.db.query('joins', { where: [{ field: 'tournamentId', op: '==', value: String(tid) }] });
      assert.strictEqual(before.length, 1);

      const del = await request('DELETE', '/api/admin/tournaments/' + tid, undefined, adminToken);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
      assert.strictEqual(await repo.getTournament(tid), null);
      const after = await repo.db.query('joins', { where: [{ field: 'tournamentId', op: '==', value: String(tid) }] });
      assert.strictEqual(after.length, 0, 'no orphan joins');
    }),

    t('duplicate result rows for one user are rejected', async () => {
      assert.throws(() => repo.computeResult({ perKill: 5, prizePool: 0 }, [
        { userId: 'u1', kills: 1, position: 1 },
        { userId: 'u1', kills: 2, position: 2 },
        { userId: 'u2', kills: 3, position: 3 },
      ]), /only once/);
      const rows = repo.computeResult({ perKill: 5, prizePool: 0 }, [
        { userId: 'u1', kills: 1, position: 1 },
        { userId: 'u2', kills: 3, position: 2 },
      ]);
      assert.strictEqual(rows.length, 2);
      assert.strictEqual(rows.find((r) => r.userId === 'u1').winnings, 5);
      assert.strictEqual(rows.find((r) => r.userId === 'u2').winnings, 15);
    }),

    t('referral signup credits both wallets exactly once', async () => {
      const code = (await repo.db.get('users', userA.user.id)).referralCode;
      assert.ok(code, 'referrer code expected');
      const c = await newUser('9111100003', code);
      const referrer = await repo.db.get('users', userA.user.id);
      const invited = await repo.db.get('users', c.user.id);
      assert.strictEqual(invited.walletBalance, 10);
      assert.strictEqual(invited.referredBy, userA.user.id);
      const bonuses = await repo.db.query('walletTx', {
        where: [
          { field: 'userId', op: '==', value: userA.user.id },
          { field: 'method', op: '==', value: 'referral_bonus' },
        ],
      });
      assert.strictEqual(bonuses.length, 1);
      assert.strictEqual(bonuses[0].amount, 10);
      assert.ok(Number(referrer.walletBalance) >= 10);
    }),

    t('manual wallet adjustment is audited and idempotent per request', async () => {
      const before = Number((await repo.db.get('users', userA.user.id)).walletBalance || 0);
      const reqId = 'test-adjust-0001';
      const first = await request('POST', '/api/admin/users/' + userA.user.id + '/wallet-adjust',
        { amount: 125, reason: 'Phase 1 test credit', request_id: reqId }, adminToken);
      assert.strictEqual(first.status, 200, JSON.stringify(first.body));
      assert.strictEqual(first.body.balance, before + 125);
      const second = await request('POST', '/api/admin/users/' + userA.user.id + '/wallet-adjust',
        { amount: 125, reason: 'Phase 1 test credit', request_id: reqId }, adminToken);
      assert.strictEqual(second.status, 200, JSON.stringify(second.body));
      assert.strictEqual(second.body.already, true);
      assert.strictEqual(second.body.balance, before + 125, 'replay must not double-credit');

      const rows = await repo.db.query('walletTx', {
        where: [{ field: 'userId', op: '==', value: userA.user.id }],
        orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 50,
      });
      const adj = rows.filter((r) => r.method === 'manual_adjustment');
      assert.strictEqual(adj.length, 1);
      assert.strictEqual(adj[0].reason, 'Phase 1 test credit');
      assert.ok(adj[0].adminUsername, 'admin username recorded');

      const noReason = await request('POST', '/api/admin/users/' + userA.user.id + '/wallet-adjust',
        { amount: 5, reason: '', request_id: 'test-adjust-0002' }, adminToken);
      assert.strictEqual(noReason.status, 400);
      assert.ok(/reason/i.test(noReason.body.error));
    }),
  ];

  for (const run of tests) await run();

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failures.length) {
    console.log('\nFailures:');
    failures.forEach((f) => console.log('  - ' + f));
  }

  server.close(() => process.exit(failed ? 1 : 0));
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});


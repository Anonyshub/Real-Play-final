// Phase 2 tests: admin roles/permissions, time-derived match status, game
// validation, password reset/change, account edits, locking and audit.
// Runs the real Express routes over the in-memory driver.

const http = require('http');
const assert = require('assert');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'phase2-test-secret';
process.env.MANUAL_DEPOSITS = 'true';
process.env.PUSH_ENABLED = 'false';

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
const mail = require(path.resolve(__dirname, '..', 'backend', 'email.js'));
const { Repo, effectiveStatus } = require(path.resolve(__dirname, '..', 'backend', 'db', 'repo.js'));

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
const put = (p, b, token) => request('PUT', p, b, token);
const del = (p, token) => request('DELETE', p, undefined, token);

async function newUser(phone) {
  const address = 'u' + phone + '@example.com';
  const sent = await post('/api/send-otp', { email: address, phone, username: 'u' + phone.slice(-4), purpose: 'register' });
  assert.ok(sent.body.success, 'send-otp expected: ' + JSON.stringify(sent.body));
  const msg = [...mail.getEmailOutbox()].reverse().find((m) => m.to === address);
  assert.ok(msg, 'verification email expected');
  const match = /(\d{6})/.exec(msg.text || '');
  assert.ok(match, '6-digit code expected in email');
  const code = match[1];
  const reg = await post('/api/register', {
    phone, username: 'u' + phone.slice(-4), email: address, password: 'secret123', otp: code,
  });
  assert.ok(reg.body.token, 'register token expected: ' + JSON.stringify(reg.body));
  return reg.body;
}

async function loginAdmin(username, password) {
  return post('/api/admin/login', { username, password });
}

(async () => {
  // Owner + a normal admin.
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
  await repo.createAdmin({
    username: 'ops', displayName: 'Ops', passwordHash: bcrypt.hashSync('OpsPass!2026', 8), createdBy: 'owner',
  });

  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;

  const ownerLogin = await loginAdmin('owner', 'OwnerPass!2026');
  assert.ok(ownerLogin.body.token, 'owner token: ' + JSON.stringify(ownerLogin.body));
  const ownerToken = ownerLogin.body.token;
  const opsLogin = await loginAdmin('ops', 'OpsPass!2026');
  assert.ok(opsLogin.body.token, 'ops token: ' + JSON.stringify(opsLogin.body));
  const opsToken = opsLogin.body.token;

  const tests = [
    // ------------------------------------------------------------ item 3
    t('status change with empty game_id is accepted (was 400)', async () => {
      const tid = await repo.createTournament({
        title: 'Legacy Match', entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 8, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const r = await put('/api/admin/tournaments/' + tid, { status: 'ongoing', game_id: '' }, ownerToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      const t2 = await repo.getTournament(tid);
      assert.strictEqual(t2.status, 'ongoing');
    }),

    t('create still requires a game and rejects an invalid one', async () => {
      const r1 = await post('/api/admin/tournaments', { title: 'No game' }, ownerToken);
      assert.strictEqual(r1.status, 400);
      const r2 = await post('/api/admin/tournaments', { title: 'Bad game', game_id: 'nope' }, ownerToken);
      assert.strictEqual(r2.status, 400);
    }),

    t('changing to an invalid game is rejected', async () => {
      const tid = await repo.createTournament({
        title: 'Game Change', entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 8, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const r = await put('/api/admin/tournaments/' + tid, { game_id: 'missing-game' }, ownerToken);
      assert.strictEqual(r.status, 400);
    }),

    t('cancel and delete work for a match with no gameId', async () => {
      const tid = await repo.createTournament({
        title: 'Old Match', entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      await repo.db.update('tournaments', tid, { gameId: null, game: null });
      const c = await post('/api/admin/tournaments/' + tid + '/cancel', {}, ownerToken);
      assert.strictEqual(c.status, 200, JSON.stringify(c.body));
      const tid2 = await repo.createTournament({
        title: 'Old Match 2', entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      await repo.db.update('tournaments', tid2, { gameId: 'gone' });
      const d = await del('/api/admin/tournaments/' + tid2, ownerToken);
      assert.strictEqual(d.status, 200, JSON.stringify(d.body));
    }),

    t('default games seed idempotently when the collection is empty', async () => {
      const before = await repo.db.query('games', {});
      for (const g of before) await repo.db.delete('games', g.id);
      const first = await repo.ensureDefaultGames();
      assert.strictEqual(first.created, 10);
      const second = await repo.ensureDefaultGames();
      assert.strictEqual(second.created, 0);
      const rows = await repo.db.query('games', {});
      assert.strictEqual(rows.length, 10);
      const names = rows.map((g) => g.title);
      for (const want of ['BR Full Map', 'CS 1v1 / 2v2', 'BR Survival', 'LW 1v1 / 2v2', 'BR Survival 2',
        'CS Onetap', 'LW Lose', 'LW 15 Entry', 'Only UMP Challenge', 'Free Giveaway']) {
        assert.ok(names.includes(want), 'missing seed: ' + want);
      }
    }),

    // ------------------------------------------------------------ item 4
    t('effective status flips exactly at start time', async () => {
      const row = { status: 'upcoming', startTime: new Date('2026-01-01T10:00:00.000Z') };
      assert.strictEqual(effectiveStatus(row, Date.parse('2026-01-01T09:59:59.000Z')), 'upcoming');
      assert.strictEqual(effectiveStatus(row, Date.parse('2026-01-01T10:00:00.000Z')), 'ongoing');
      assert.strictEqual(effectiveStatus(row, Date.parse('2026-01-01T10:00:01.000Z')), 'ongoing');
    }),

    t('a past-start match reads as ongoing and is written back once', async () => {
      const game = await repo.createGame({ title: 'Auto Game' });
      const tid = await repo.createTournament({
        title: 'Auto Ongoing', game_id: game, entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 8, match_time: new Date(Date.now() - 1000), status: 'upcoming',
      }, 'owner');
      const gBefore = await repo.db.get('games', game);
      assert.strictEqual(Number(gBefore.upcomingCount || 0), 1);

      const r = await get('/api/tournaments?status=ongoing');
      assert.strictEqual(r.status, 200);
      assert.ok(r.body.some((x) => x.id === tid), 'ongoing list should include the match');
      const stored = await repo.db.get('tournaments', tid);
      assert.strictEqual(stored.status, 'ongoing', 'status written back');
      const gAfter = await repo.db.get('games', game);
      assert.strictEqual(Number(gAfter.upcomingCount || 0), 0, 'game upcomingCount decremented');
    }),

    t('cancelled stays cancelled and resulted stays result past start', async () => {
      const t1 = await repo.createTournament({
        title: 'Cancelled Past', entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() - 60000), status: 'upcoming',
      }, 'owner');
      await repo.cancelTournament(t1);
      await get('/api/tournaments?status=ongoing');
      assert.strictEqual((await repo.db.get('tournaments', t1)).status, 'cancelled');

      const t2 = await repo.createTournament({
        title: 'Resulted Past', entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() - 60000), status: 'result',
      }, 'owner');
      await get('/api/tournaments?status=ongoing');
      assert.strictEqual((await repo.db.get('tournaments', t2)).status, 'result');
    }),

    t('a fresh repo instance (server restart) still derives ongoing', async () => {
      const tid = await repo.createTournament({
        title: 'Restart Check', entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() - 5000), status: 'upcoming',
      }, 'owner');
      const fresh = new Repo(repo.db);
      const rows = await fresh.listTournaments('ongoing');
      assert.ok(rows.some((x) => x.id === tid));
    }),

    t('joining closes at startTime', async () => {
      const u = await newUser('9333300001');
      await repo.db.update('users', u.user.id, { walletBalance: 100 });
      const tid = await repo.createTournament({
        title: 'Closed', entry_fee: 10, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() - 1000), status: 'upcoming',
      }, 'owner');
      const r = await post('/api/tournaments/' + tid + '/join', { game_id: 'IGN' }, u.token);
      assert.strictEqual(r.status, 400, JSON.stringify(r.body));
      assert.strictEqual(r.body.code, 'MATCH_STARTED');
    }),

    t('join returns the charged fee, new balance and join id, and the ledger carries the match title', async () => {
      const u = await newUser('9333300017');
      await repo.db.update('users', u.user.id, { walletBalance: 100 });
      const tid = await repo.createTournament({
        title: 'Receipt Cup', entry_fee: 15, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const r = await post('/api/tournaments/' + tid + '/join', { game_id: 'IGN' }, u.token);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.entry_fee, 15, 'entry fee echoed');
      assert.strictEqual(r.body.wallet_balance, 85, 'new balance echoed');
      assert.ok(r.body.join_id, 'join id echoed');

      const wallet = await get('/api/my/wallet', u.token);
      assert.strictEqual(wallet.body.balance, 85);
      const entry = wallet.body.tx.find((x) => x.method === 'entry_fee' && x.tournament_id === tid);
      assert.ok(entry, 'entry fee debit exists in the ledger');
      assert.strictEqual(entry.amount, -15, 'debit matches the fee');
      assert.strictEqual(entry.match_title, 'Receipt Cup', 'debit carries the match title');
    }),

    t('joining with exactly the entry fee leaves a zero balance', async () => {
      const u = await newUser('9333300019');
      await repo.db.update('users', u.user.id, { walletBalance: 15 });
      const tid = await repo.createTournament({
        title: 'Exact Balance Cup', entry_fee: 15, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const r = await post('/api/tournaments/' + tid + '/join', { game_id: 'IGN' }, u.token);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.wallet_balance, 0);
      const me = await get('/api/my/wallet', u.token);
      assert.strictEqual(me.body.balance, 0);
    }),

    t('a short balance is rejected with INSUFFICIENT and leaves the wallet untouched', async () => {
      const u = await newUser('9333300021');
      await repo.db.update('users', u.user.id, { walletBalance: 5 });
      const tid = await repo.createTournament({
        title: 'Short Balance Cup', entry_fee: 15, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const r = await post('/api/tournaments/' + tid + '/join', { game_id: 'IGN' }, u.token);
      assert.strictEqual(r.status, 402, JSON.stringify(r.body));
      assert.strictEqual(r.body.code, 'INSUFFICIENT');
      const me = await get('/api/my/wallet', u.token);
      assert.strictEqual(me.body.balance, 5, 'no money moved');
    }),

    t('a free match joins without charging and reports a zero fee', async () => {
      const u = await newUser('9333300023');
      const tid = await repo.createTournament({
        title: 'Free Entry Cup', entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const r = await post('/api/tournaments/' + tid + '/join', { game_id: 'IGN' }, u.token);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.entry_fee, 0);
      assert.strictEqual(r.body.wallet_balance, 0);
    }),


    t('admin, detail and my-matches reads all expose the derived status', async () => {
      const u = await newUser('9333300015');
      await repo.db.update('users', u.user.id, { walletBalance: 100 });
      const tid = await repo.createTournament({
        title: 'Derived Everywhere', entry_fee: 10, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const join = await post('/api/tournaments/' + tid + '/join', { game_id: 'IGN' }, u.token);
      assert.strictEqual(join.status, 200, JSON.stringify(join.body));
      await repo.db.update('tournaments', tid, { startTime: new Date(Date.now() - 1000) });

      const adminList = await get('/api/admin/tournaments', ownerToken);
      const inAdmin = adminList.body.find((x) => x.id === tid);
      assert.strictEqual(inAdmin.status, 'ongoing', 'admin list derived');

      const mine = await get('/api/my/contests', u.token);
      assert.strictEqual(mine.body.find((x) => x.id === tid).status, 'ongoing', 'my contests derived');

      const detail = await get('/api/tournaments/' + tid);
      assert.strictEqual(detail.body.status, 'ongoing', 'detail derived');
    }),

    t('public leaderboard and members never expose phone numbers', async () => {
      const board = await get('/api/leaderboard?by=earnings');
      assert.strictEqual(board.status, 200);
      assert.ok(!/phone/i.test(JSON.stringify(board.body)), 'leaderboard has no phone field');
      const members = await get('/api/tournaments/' + encodeURIComponent('none') + '/members');
      assert.strictEqual(members.status, 200);
      assert.ok(!/phone/i.test(JSON.stringify(members.body)), 'members has no phone field');
    }),

    // ------------------------------------------------------------ item 5
    t('admin reset returns a one-time password and revokes the old session', async () => {
      const u = await newUser('9333300002');
      const before = await post('/api/login', { phone: '9333300002', password: 'secret123' });
      const oldToken = before.body.token;
      const r = await post('/api/admin/users/' + u.user.id + '/reset-password', { generate: true }, ownerToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.ok(r.body.password && r.body.password.length >= 8, 'temporary password returned');
      const oldLogin = await post('/api/login', { phone: '9333300002', password: 'secret123' });
      assert.ok(oldLogin.body.error, 'old password must fail');
      const newLogin = await post('/api/login', { phone: '9333300002', password: r.body.password });
      assert.ok(newLogin.body.token, 'new password works');
      assert.strictEqual(newLogin.body.user.must_change_password, true);
      const stale = await get('/api/my/profile', oldToken);
      assert.strictEqual(stale.status, 401, 'old token rejected');
    }),

    t('user change-password requires the current password', async () => {
      const u = await newUser('9333300003');
      const bad = await post('/api/my/change-password', { current_password: 'wrong', new_password: 'NewPass!2026' }, u.token);
      assert.strictEqual(bad.status, 400);
      const ok = await post('/api/my/change-password', { current_password: 'secret123', new_password: 'NewPass!2026' }, u.token);
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
      assert.ok(ok.body.token, 'fresh token returned');
      const stale = await get('/api/my/profile', u.token);
      assert.strictEqual(stale.status, 401);
      const login = await post('/api/login', { phone: '9333300003', password: 'NewPass!2026' });
      assert.ok(login.body.token);
    }),

    // ------------------------------------------------------------ item 7
    t('owner creates an admin; usernames are unique case-insensitively', async () => {
      const r = await post('/api/admin/admins', { username: 'Desk', password: 'DeskPass!2026' }, ownerToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      const dup = await post('/api/admin/admins', { username: 'desk', password: 'DeskPass!2026' }, ownerToken);
      assert.strictEqual(dup.status, 409);
      const login = await loginAdmin('desk', 'DeskPass!2026');
      assert.ok(login.body.token);
      assert.strictEqual(login.body.admin.role, 'admin');
    }),

    t('normal admin gets 403 on owner-only routes', async () => {
      const checks = [
        await get('/api/admin/admins', opsToken),
        await get('/api/admin/audit', opsToken),
        await post('/api/admin/users/anything/wallet-adjust', { amount: 10, reason: 'x', request_id: 'r1' }, opsToken),
        await post('/api/admin/withdraws/x/action', { status: 'approved' }, opsToken),
      ];
      for (const r of checks) assert.strictEqual(r.status, 403, JSON.stringify(r.body));
    }),

    t('owner account cannot be deleted, disabled or demoted', async () => {
      const d = await del('/api/admin/admins/owner', ownerToken);
      assert.strictEqual(d.status, 403);
      const p = await put('/api/admin/admins/owner', { disabled: true }, ownerToken);
      assert.strictEqual(p.status, 403);
      const pw = await post('/api/admin/admins/owner/password', { password: 'Hacked!2026' }, ownerToken);
      assert.strictEqual(pw.status, 403);
      const row = await repo.findAdmin('owner');
      assert.strictEqual(row.role, 'owner');
      assert.strictEqual(row.disabled, false);
    }),

    t('disabled admin token is rejected immediately; deleted admin cannot log in', async () => {
      const created = await post('/api/admin/admins', { username: 'temp', password: 'TempPass!2026' }, ownerToken);
      assert.strictEqual(created.status, 200);
      const login = await loginAdmin('temp', 'TempPass!2026');
      const tempToken = login.body.token;
      const ok = await get('/api/admin/me', tempToken);
      assert.strictEqual(ok.status, 200);
      const dis = await put('/api/admin/admins/temp', { disabled: true }, ownerToken);
      assert.strictEqual(dis.status, 200);
      const rejected = await get('/api/admin/me', tempToken);
      assert.strictEqual(rejected.status, 401);
      const loginDisabled = await loginAdmin('temp', 'TempPass!2026');
      assert.strictEqual(loginDisabled.status, 403);
      const removed = await del('/api/admin/admins/temp', ownerToken);
      assert.strictEqual(removed.status, 200);
      const loginGone = await loginAdmin('temp', 'TempPass!2026');
      assert.ok(loginGone.body.error);
    }),

    t('admin login locks out after 5 failures', async () => {
      const first = await loginAdmin('ops', 'wrong');
      assert.strictEqual(first.status, 200);
      for (let i = 0; i < 4; i++) await loginAdmin('ops', 'wrong');
      const locked = await loginAdmin('ops', 'OpsPass!2026');
      assert.strictEqual(locked.status, 429, JSON.stringify(locked.body));
    }),

    t('owner can disable all other admins in one call', async () => {
      const r = await post('/api/admin/admins/disable-all', {}, ownerToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      const ops = await repo.findAdmin('ops');
      assert.strictEqual(ops.disabled, true);
      const owner = await repo.findAdmin('owner');
      assert.strictEqual(owner.disabled, false);
      // restore for later tests
      await repo.db.update('admins', 'ops', { disabled: false, tokenVersion: 0 });
    }),

    // ------------------------------------------------------------ item 9
    t('identity edit requires a reason of at least 5 chars', async () => {
      const u = await newUser('9333300004');
      const r = await put('/api/admin/users/' + u.user.id + '/identity', { field: 'username', value: 'newname', reason: 'no' }, ownerToken);
      assert.strictEqual(r.status, 400);
    }),

    t('username/phone/email edits move the unique indexes atomically', async () => {
      const u = await newUser('9333300005');
      const uid = u.user.id;
      const r1 = await put('/api/admin/users/' + uid + '/identity', { field: 'username', value: 'Renamed', reason: 'support request' }, ownerToken);
      assert.strictEqual(r1.status, 200, JSON.stringify(r1.body));
      assert.ok(await repo.db.get('usernameIndex', 'renamed'));
      const r2 = await put('/api/admin/users/' + uid + '/identity', { field: 'phone', value: '9333300006', reason: 'number changed' }, ownerToken);
      assert.strictEqual(r2.status, 200, JSON.stringify(r2.body));
      assert.strictEqual(await repo.db.get('phoneIndex', '9333300005'), null, 'old phone index freed');
      assert.ok(await repo.db.get('phoneIndex', '9333300006'));
      const r3 = await put('/api/admin/users/' + uid + '/identity', { field: 'email', value: 'Player@Example.com', reason: 'add email' }, ownerToken);
      assert.strictEqual(r3.status, 200, JSON.stringify(r3.body));
      assert.ok(await repo.db.get('emailIndex', 'player@example.com'));
      const user = await repo.db.get('users', uid);
      assert.strictEqual(user.email, 'player@example.com', 'stored lowercase');
      assert.strictEqual(user.username, 'Renamed');
    }),

    t('duplicate phone/username/email are rejected', async () => {
      const a = await newUser('9333300007');
      const b = await newUser('9333300008');
      const p = await put('/api/admin/users/' + b.user.id + '/identity', { field: 'phone', value: '9333300007', reason: 'duplicate test' }, ownerToken);
      assert.strictEqual(p.status, 409, JSON.stringify(p.body));
      assert.ok(/already in use/.test(p.body.error));
      const n = await put('/api/admin/users/' + b.user.id + '/identity', { field: 'username', value: 'u0007', reason: 'duplicate test' }, ownerToken);
      assert.strictEqual(n.status, 409);
      await put('/api/admin/users/' + a.user.id + '/identity', { field: 'email', value: 'dup@example.com', reason: 'set email' }, ownerToken);
      const e = await put('/api/admin/users/' + b.user.id + '/identity', { field: 'email', value: 'dup@example.com', reason: 'duplicate test' }, ownerToken);
      assert.strictEqual(e.status, 409);
    }),

    t('normal admin can rename but not change phone or email', async () => {
      const u = await newUser('9333300009');
      const name = await put('/api/admin/users/' + u.user.id + '/identity', { field: 'username', value: 'OpsRename', reason: 'player asked' }, opsToken);
      assert.strictEqual(name.status, 200, JSON.stringify(name.body));
      const phone = await put('/api/admin/users/' + u.user.id + '/identity', { field: 'phone', value: '9333300010', reason: 'player asked' }, opsToken);
      assert.strictEqual(phone.status, 403);
      const email = await put('/api/admin/users/' + u.user.id + '/identity', { field: 'email', value: 'ops@example.com', reason: 'player asked' }, opsToken);
      assert.strictEqual(email.status, 403);
    }),

    t('phone edit invalidates the user session; password reset does too', async () => {
      const u = await newUser('9333300011');
      const r = await put('/api/admin/users/' + u.user.id + '/identity', { field: 'phone', value: '9333300012', reason: 'new number' }, ownerToken);
      assert.strictEqual(r.status, 200);
      const stale = await get('/api/my/profile', u.token);
      assert.strictEqual(stale.status, 401);
      const login = await post('/api/login', { phone: '9333300012', password: 'secret123' });
      assert.ok(login.body.token);
      const reset = await post('/api/admin/users/' + u.user.id + '/reset-password', { password: 'ResetPass!2026' }, ownerToken);
      assert.strictEqual(reset.status, 200);
      const stale2 = await get('/api/my/profile', login.body.token);
      assert.strictEqual(stale2.status, 401);
    }),

    t('locked user cannot log in, join or withdraw; unlock needs a reset', async () => {
      const u = await newUser('9333300013');
      await repo.db.update('users', u.user.id, { walletBalance: 500 });
      const tid = await repo.createTournament({
        title: 'Lock Join', entry_fee: 10, prize_pool: 0, per_kill: 0,
        slots_total: 4, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const lock = await post('/api/admin/users/' + u.user.id + '/lock', { reason: 'account compromised' }, ownerToken);
      assert.strictEqual(lock.status, 200, JSON.stringify(lock.body));
      const login = await post('/api/login', { phone: '9333300013', password: 'secret123' });
      assert.ok(/locked/i.test(login.body.error));
      const join = await post('/api/tournaments/' + tid + '/join', { game_id: 'IGN' }, u.token);
      assert.strictEqual(join.status, 401, 'token revoked by lock');
      const fresh = await post('/api/login', { phone: '9333300013', password: 'secret123' });
      assert.ok(!fresh.body.token, 'cannot log in while locked');
      const withdraw = await post('/api/wallet/withdraw', { amount: 100, upi_id: 'x@y' }, u.token);
      assert.strictEqual(withdraw.status, 401);
      const unlockEarly = await post('/api/admin/users/' + u.user.id + '/unlock', {}, ownerToken);
      assert.strictEqual(unlockEarly.status, 409, JSON.stringify(unlockEarly.body));
      await post('/api/admin/users/' + u.user.id + '/reset-password', { password: 'FreshPass!2026' }, ownerToken);
      const unlock = await post('/api/admin/users/' + u.user.id + '/unlock', {}, ownerToken);
      assert.strictEqual(unlock.status, 200, JSON.stringify(unlock.body));
      const after = await post('/api/login', { phone: '9333300013', password: 'FreshPass!2026' });
      assert.ok(after.body.token, 'can log in after reset + unlock');
    }),

    t('audit entries carry old/new values and reasons but never passwords', async () => {
      const u = await newUser('9333300014');
      const r = await put('/api/admin/users/' + u.user.id + '/identity', { field: 'username', value: 'Audited', reason: 'documented reason' }, ownerToken);
      assert.strictEqual(r.status, 200);
      const audit = await get('/api/admin/audit?action=edit_user_username', ownerToken);
      assert.strictEqual(audit.status, 200);
      const row = audit.body.items[0];
      assert.ok(row, 'audit row exists');
      assert.strictEqual(row.meta.old_value, 'u0014');
      assert.strictEqual(row.meta.new_value, 'Audited');
      assert.strictEqual(row.meta.reason, 'documented reason');
      const text = JSON.stringify(audit.body);
      assert.ok(!/secret123|ResetPass|FreshPass|OwnerPass/.test(text), 'no passwords in audit');
      const details = await get('/api/admin/users/' + u.user.id + '/details', ownerToken);
      assert.ok(!/passwordHash|secret123/.test(JSON.stringify(details.body)), 'no hashes in details');
      assert.ok(details.body.user.last_password_change, 'last password change present');
    }),

    t('admin list never returns password hashes', async () => {
      const r = await get('/api/admin/admins', ownerToken);
      assert.strictEqual(r.status, 200);
      const text = JSON.stringify(r.body);
      assert.ok(!/passwordHash|bcrypt|\$2[aby]\$/.test(text), 'no hash material');
    }),

    t('permissions map exposes owner-only capabilities', async () => {
      const me = await get('/api/admin/me', opsToken);
      assert.strictEqual(me.status, 200);
      assert.strictEqual(me.body.permissions.manageAdmins, false);
      assert.strictEqual(me.body.permissions.walletAdjust, false);
      assert.strictEqual(me.body.permissions.editUserPhone, false);
      const owner = await get('/api/admin/me', ownerToken);
      assert.strictEqual(owner.body.permissions.manageAdmins, true);
      assert.strictEqual(owner.body.role, 'owner');
    }),
  ];

  for (const test of tests) await test();

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failures.length) {
    console.log('Failures:');
    for (const f of failures) console.log(' - ' + f);
  }
  server.close();
  process.exitCode = failed ? 1 : 0;
})().catch((e) => {
  console.error(e);
  server && server.close();
  process.exit(1);
});

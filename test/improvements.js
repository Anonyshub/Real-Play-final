'use strict';
// Improvement-program verification: publish/payout separation, refunds,
// scheduler, live lobby, update metadata, APK-only website and permissions.
// Runs the real Express routes over the in-memory Firestore-compatible driver.

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'improvements-test-secret';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PUSH_ENABLED = 'false';

const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
const { runRefundSweep } = require(path.resolve(__dirname, '..', 'backend', 'refund-scheduler.js'));
const releases = require(path.resolve(__dirname, '..', 'backend', 'app-release.js'));
const email = require(path.resolve(__dirname, '..', 'backend', 'email.js'));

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

function request(method, urlPath, body, token, extraHeaders) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {});
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const get = (p, token, headers) => request('GET', p, undefined, token, headers);
const post = (p, b, token, headers) => request('POST', p, b, token, headers);
const del = (p, token) => request('DELETE', p, undefined, token);

function newestCode(address) {
  const msg = [...email.getEmailOutbox()].reverse().find((m) => m.to === address);
  assert.ok(msg, 'email expected for ' + address);
  const m = /(\d{6})/.exec(msg.text || '');
  assert.ok(m, '6-digit code expected');
  return m[1];
}
async function newUser(phone, username) {
  const address = 'imp' + phone + '@example.com';
  const name = username || ('p' + phone.slice(-4));
  const sent = await post('/api/send-otp', { email: address, phone, username: name, purpose: 'register' });
  assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
  const reg = await post('/api/register', {
    phone, username: name, email: address, password: 'secret123', otp: newestCode(address),
  });
  assert.ok(reg.body.token, JSON.stringify(reg.body));
  return reg.body;
}
async function setBalance(uid, balance) {
  await repo.db.update('users', uid, { walletBalance: balance });
}
async function join(tid, user, ign = 'IGN') {
  // Tests create already-ended matches directly; joining is only legal while
  // upcoming, so temporarily restore that state without changing the fixture.
  const before = await repo.db.get('tournaments', tid);
  if (before && before.status !== 'upcoming') {
    await repo.db.update('tournaments', tid, { status: 'upcoming' });
  }
  const r = await post('/api/tournaments/' + encodeURIComponent(tid) + '/join', { game_id: ign }, user.token);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  if (before && before.status !== 'upcoming') {
    await repo.db.update('tournaments', tid, { status: before.status });
  }
  return r.body;
}
async function makeMatch(overrides = {}) {
  return repo.createTournament(Object.assign({
    title: 'Improvement Cup', entry_fee: 0, prize_pool: 0, per_kill: 0,
    position_prizes: [], slots_total: 10, status: 'upcoming',
    match_time: new Date(Date.now() + 3600000),
  }, overrides), 'owner');
}
async function publish(tid, rows) {
  return post('/api/admin/tournaments/' + encodeURIComponent(tid) + '/result', {
    results: rows, confirm: true,
  }, ownerToken);
}
async function payout(tid) {
  return post('/api/admin/tournaments/' + encodeURIComponent(tid) + '/payout', {}, ownerToken);
}
let ownerToken;
let opsToken;

(async () => {
  await repo.db.create('admins', 'owner', {
    username: 'owner', displayName: 'Owner', passwordHash: bcrypt.hashSync('OwnerPass!2026', 8),
    role: 'owner', isOwner: true, disabled: false, tokenVersion: 0, createdAt: new Date(),
  });
  await repo.createAdmin({
    username: 'ops', displayName: 'Ops', passwordHash: bcrypt.hashSync('OpsPass!2026', 8),
    createdBy: 'owner',
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  const login = await post('/api/admin/login', { username: 'owner', password: 'OwnerPass!2026' });
  ownerToken = login.body.token;
  assert.ok(ownerToken, JSON.stringify(login.body));
  const opsLogin = await post('/api/admin/login', { username: 'ops', password: 'OpsPass!2026' });
  opsToken = opsLogin.body.token;

  const tests = [
    // ------------------------------------------------------------- website
    t('public site is APK-download only with required hero and palette', async () => {
      const r = await get('/');
      assert.strictEqual(r.status, 200);
      assert.ok(/REAL PLAY/.test(r.raw), 'brand present');
      assert.ok(/Download APK|DOWNLOAD REAL PLAY/i.test(r.raw), 'download CTA present');
      assert.ok(!/\/user\//.test(r.raw) && !/\/admin\//.test(r.raw), 'no app links');
      assert.ok(!/href="[^"]*(login|register|signin|admin)/i.test(r.raw), 'no auth links');
      assert.ok(!/<form/i.test(r.raw), 'no forms');
      assert.ok(!r.raw.includes('RealPlay-Admin.apk'), 'no admin APK exposure');
      assert.ok(!/50,000|\d+ tournaments hosted/i.test(r.raw), 'no fake stats');
      const js = fs.readFileSync(path.resolve(__dirname, '..', 'site', 'site.js'), 'utf8');
      assert.ok(r.raw.includes('/api/app-download') || js.includes('/api/app-download'), 'metadata comes from backend');
      assert.ok(!/SHA-256|sha256|checksum/i.test(r.raw), 'no SHA/checksum on site');
      assert.ok(!/\b[a-f0-9]{64}\b/i.test(r.raw), 'no 64-char hex hash on site');
    }),

    t('privacy page is branded and has no web app links', async () => {
      const r = await get('/privacy.html');
      assert.strictEqual(r.status, 200);
      assert.ok(r.raw.includes('REAL PLAY'));
      assert.ok(!/\/user\//.test(r.raw) && !/\/admin\//.test(r.raw));
    }),

    t('app shell paths are hidden from browsers but served to Android WebViews', async () => {
      const browser = await get('/admin/');
      assert.strictEqual(browser.status, 404, 'public browser cannot see admin shell');
      const userBrowser = await get('/user/');
      assert.strictEqual(userBrowser.status, 404);
      const adminApp = await get('/admin/', null, { 'user-agent': 'Mozilla/5.0 RealPlayAndroid/1.5 AdminApp/7' });
      assert.strictEqual(adminApp.status, 200, 'admin WebView allowed');
      assert.ok(adminApp.raw.includes('REAL PLAY Admin'));
      const legacy = await get('/user/', null, { 'user-agent': 'Mozilla/5.0 (Linux; Android 13) Version/4.0 Chrome/100 Mobile Safari/537.36 ; wv)' });
      assert.strictEqual(legacy.status, 200, 'older installed WebViews still work');
      const staticDl = await request('HEAD', '/downloads/RealPlay-Admin.apk');
      assert.strictEqual(staticDl.status, 404, 'no static download directory');
    }),

    t('website download endpoint exposes only the user APK metadata', async () => {
      const r = await get('/api/app-download');
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.app, 'user');
      assert.ok(r.body.apk_url.includes('RealPlay-User.apk'));
      assert.ok(!JSON.stringify(r.body).includes('Admin'), 'admin app not listed');
      assert.strictEqual(r.body.version_code, releases.RELEASES.user.versionCode);
    }),

    t('admin APK download requires an authorized session or signed link', async () => {
      const anon = await request('HEAD', '/api/downloads/RealPlay-Admin.apk');
      assert.strictEqual(anon.status, 403);
      const bearer = await request('HEAD', '/api/downloads/RealPlay-Admin.apk', undefined, ownerToken);
      assert.strictEqual(bearer.status, 200);
      const check = await get('/api/update-check?app=admin&versionCode=6', ownerToken);
      assert.strictEqual(check.status, 200, JSON.stringify(check.body));
      assert.ok(check.body.apkUrl.includes('token='));
      const signed = await request('HEAD', check.body.apkUrl);
      assert.strictEqual(signed.status, 200);
      const userDl = await request('HEAD', '/api/downloads/RealPlay-User.apk');
      assert.strictEqual(userDl.status, 200);
    }),

    // ---------------------------------------------------------- update flow
    t('update-check compares versionCode only and has exact latest/update states', async () => {
      const vc = releases.RELEASES.user.versionCode;
      const equal = await get('/api/update-check?app=user&versionCode=' + vc + '&versionName=0.0');
      assert.strictEqual(equal.status, 200);
      assert.strictEqual(equal.body.updateAvailable, false);
      assert.strictEqual(equal.body.message, "You're using the latest version.");
      assert.strictEqual(equal.body.apkUrl, null);
      const ahead = await get('/api/update-check?app=user&versionCode=' + (vc + 50) + '&versionName=0.0');
      assert.strictEqual(ahead.body.updateAvailable, false, 'no downgrade');
      assert.strictEqual(ahead.body.status, 'ahead');
      const lower = await get('/api/update-check?app=user&versionCode=' + (vc - 1));
      assert.strictEqual(lower.status, 200, JSON.stringify(lower.body));
      assert.strictEqual(lower.body.updateAvailable, true);
      assert.ok(lower.body.apkUrl && lower.body.apkSha256);
      assert.ok(Array.isArray(lower.body.notes) || typeof lower.body.notes === 'string');
      assert.strictEqual(typeof lower.body.mandatory, 'boolean');
    }),

    t('invalid update input and invalid metadata fail safely', async () => {
      const missing = await get('/api/update-check?app=user');
      assert.strictEqual(missing.status, 400);
      assert.strictEqual(missing.body.updateAvailable, false);
      const text = await get('/api/update-check?app=user&versionCode=abc');
      assert.strictEqual(text.status, 400);
      const noToken = await get('/api/update-check?app=admin&versionCode=6');
      assert.strictEqual(noToken.status, 401);
      const original = releases.RELEASES.user.versionCode;
      releases.RELEASES.user.versionCode = -1;
      try {
        const bad = await get('/api/update-check?app=user&versionCode=6');
        assert.strictEqual(bad.status, 503);
        assert.strictEqual(bad.body.updateAvailable, false);
        assert.strictEqual(bad.body.apkUrl, null);
      } finally { releases.RELEASES.user.versionCode = original; }
    }),

    t('user app source has exact update dialog copy and lobby polling', async () => {
      const src = fs.readFileSync(path.resolve(__dirname, '..', 'user-app', 'app.js'), 'utf8');
      assert.ok(src.includes('Update Available'));
      assert.ok(src.includes('A new version of REAL PLAY is available. Please update the application to continue enjoying the latest improvements.'));
      assert.ok(src.includes('UPDATE NOW') && src.includes('LATER'));
      assert.ok(src.includes("You're using the latest version."));
      assert.ok(src.includes('checkUpdates()'), 'checks after login');
      assert.ok(src.includes('lobby/'), 'joined match opens lobby');
      assert.ok(src.includes('setInterval(load, 60000)'), 'live polling');
      assert.ok(src.includes('updateMandatory'), 'mandatory dialog cannot be dismissed');
    }),

    // ---------------------------------------------------- results and payout
    t('publish computes from configured prizes and credits nothing', async () => {
      const tid = await makeMatch({
        title: 'Publish Only', entry_fee: 10, per_kill: 5, prize_pool: 1000,
        position_prizes: [{ position: 1, amount: 120 }, { position: 2, amount: 60 }],
        status: 'result',
      });
      const u1 = await newUser('9200000001');
      const u2 = await newUser('9200000002');
      await setBalance(u1.user.id, 500);
      await setBalance(u2.user.id, 500);
      await join(tid, u1, 'A1');
      await join(tid, u2, 'A2');
      const rows = [
        { userId: u1.user.id, kills: 3, position: 1 },
        { userId: u2.user.id, kills: 0, position: 2 },
      ];
      const r = await publish(tid, rows);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.payout_status, 'PUBLISHED');
      assert.strictEqual(r.body.results[0].totalReward, 135, '3*5 + 120');
      assert.strictEqual(r.body.results[1].totalReward, 60);
      const b1 = (await repo.db.get('users', u1.user.id)).walletBalance;
      const b2 = (await repo.db.get('users', u2.user.id)).walletBalance;
      assert.strictEqual(b1, 490, 'no credit on publish');
      assert.strictEqual(b2, 490);
      const mine = await get('/api/my/contests', u1.token);
      const card = mine.body.find((x) => x.id === tid);
      assert.strictEqual(card.my_prize, 135, 'published result visible before payout');
      const t = await repo.getTournament(tid);
      assert.strictEqual(t.payoutStatus, 'PUBLISHED');
    }),

    t('payout credits once, writes ledger metadata and shows a summary', async () => {
      const tid = await makeMatch({ title: 'Payout Summary', entry_fee: 10, per_kill: 5, position_prizes: [{ position: 1, amount: 100 }], status: 'result' });
      const u = await newUser('9200000003');
      await setBalance(u.user.id, 500);
      await join(tid, u, 'B1');
      await publish(tid, [{ userId: u.user.id, kills: 2, position: 1 }]);
      const r = await payout(tid);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.paid, 1);
      assert.strictEqual(r.body.total_payout, 110);
      assert.strictEqual(r.body.summary.status, 'PAID');
      assert.ok(r.body.payout_completed_at && r.body.payout_initiated_by === 'owner');
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 600);
      const ledger = await repo.db.get('walletTx', `payout_${tid}_${u.user.id}`);
      assert.ok(ledger);
      assert.strictEqual(ledger.amount, 110);
      assert.strictEqual(ledger.previousBalance, 490);
      assert.strictEqual(ledger.newBalance, 600);
      assert.strictEqual(ledger.initiator, 'admin:owner');
      assert.ok(ledger.idempotencyKey && ledger.transactionId);
    }),

    t('duplicate publish is blocked', async () => {
      const tid = await makeMatch({ title: 'Duplicate Publish', status: 'result' });
      const u = await newUser('9200000004');
      await join(tid, u, 'C1');
      const rows = [{ userId: u.user.id, kills: 1, position: 1 }];
      assert.strictEqual((await publish(tid, rows)).status, 200);
      const again = await publish(tid, rows);
      assert.strictEqual(again.status, 409);
      assert.strictEqual(again.body.code, 'ALREADY_PUBLISHED');
    }),

    t('duplicate player and duplicate position are rejected unless ties allowed', async () => {
      const tid = await makeMatch({ title: 'Duplicates', status: 'result' });
      const u = await newUser('9200000005');
      await join(tid, u, 'D1');
      const dupUser = await publish(tid, [
        { userId: u.user.id, kills: 1, position: 1 },
        { userId: u.user.id, kills: 2, position: 2 },
      ]);
      assert.strictEqual(dupUser.status, 409);
      assert.strictEqual(dupUser.body.code, 'DUPLICATE_PLAYER');
      const u2 = await newUser('9200000006');
      await join(tid, u2, 'D2');
      const dupPos = await publish(tid, [
        { userId: u.user.id, kills: 1, position: 1 },
        { userId: u2.user.id, kills: 2, position: 1 },
      ]);
      assert.strictEqual(dupPos.status, 409);
      assert.strictEqual(dupPos.body.code, 'DUPLICATE_POSITION');
      await repo.db.update('tournaments', tid, { allowTies: true });
      const tied = await publish(tid, [
        { userId: u.user.id, kills: 1, position: 1 },
        { userId: u2.user.id, kills: 2, position: 1 },
      ]);
      assert.strictEqual(tied.status, 200, JSON.stringify(tied.body));
    }),

    t('kills, positions and client reward amounts are validated on the server', async () => {
      const tid = await makeMatch({ title: 'Validation', status: 'result', per_kill: 2, position_prizes: [{ position: 1, amount: 50 }] });
      const u = await newUser('9200000007');
      await join(tid, u, 'E1');
      const neg = await publish(tid, [{ userId: u.user.id, kills: -1, position: 1 }]);
      assert.strictEqual(neg.status, 400, JSON.stringify(neg.body));
      const zeroPos = await publish(tid, [{ userId: u.user.id, kills: 1, position: 0 }]);
      assert.strictEqual(zeroPos.status, 400, JSON.stringify(zeroPos.body));
      const badReward = await publish(tid, [{ userId: u.user.id, kills: 1, position: 1, totalReward: 9999 }]);
      assert.strictEqual(badReward.status, 400, JSON.stringify(badReward.body));
      assert.strictEqual(badReward.body.code, 'REWARD_MISMATCH', JSON.stringify(badReward.body));
      const stranger = await newUser('9200000008');
      const notJoined = await publish(tid, [{ userId: stranger.user.id, kills: 1, position: 1 }]);
      assert.strictEqual(notJoined.status, 400, JSON.stringify(notJoined.body));
      assert.strictEqual(notJoined.body.code, 'NOT_JOINED', JSON.stringify(notJoined.body));
    }),

    t('cancelled matches cannot be published and unconfigured positions pay zero', async () => {
      const cancelled = await makeMatch({ title: 'Cancelled Result', status: 'upcoming', entry_fee: 0 });
      const u = await newUser('9200000009');
      await join(cancelled, u, 'F1');
      await repo.cancelTournament(cancelled);
      const r = await publish(cancelled, [{ userId: u.user.id, kills: 1, position: 1 }]);
      assert.strictEqual(r.status, 409);

      const tid = await makeMatch({ title: 'No Rank Prize', status: 'result', per_kill: 4, position_prizes: [] });
      await join(tid, u, 'F2');
      const p = await publish(tid, [{ userId: u.user.id, kills: 2, position: 3 }]);
      assert.strictEqual(p.body.results[0].positionReward, 0);
      assert.strictEqual(p.body.results[0].totalReward, 8);
    }),

    t('payout replay and simultaneous calls never credit twice', async () => {
      const tid = await makeMatch({ title: 'Concurrent Payout', status: 'result', per_kill: 10, position_prizes: [{ position: 1, amount: 100 }] });
      const u = await newUser('9200000010');
      await setBalance(u.user.id, 200);
      await join(tid, u, 'G1');
      await publish(tid, [{ userId: u.user.id, kills: 2, position: 1 }]);
      const [a, b] = await Promise.all([payout(tid), payout(tid)]);
      assert.strictEqual(a.status, 200, JSON.stringify(a.body));
      assert.strictEqual(b.status, 200, JSON.stringify(b.body));
      assert.ok(a.body.already || b.body.already || a.body.paid + b.body.paid === 1);
      const replay = await payout(tid);
      assert.strictEqual(replay.body.already, true);
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 320);
      const ledgers = await repo.db.query('walletTx', {
        where: [{ field: 'userId', op: '==', value: u.user.id }, { field: 'method', op: '==', value: 'match_winnings' }],
      });
      assert.strictEqual(ledgers.length, 1, 'one credit total');
    }),

    t('a partial payout failure is resumable and does not double-credit', async () => {
      const tid = await makeMatch({ title: 'Resume Payout', status: 'result', per_kill: 5, position_prizes: [{ position: 1, amount: 50 }, { position: 2, amount: 20 }] });
      const u1 = await newUser('9200000011');
      const u2 = await newUser('9200000012');
      await setBalance(u1.user.id, 200);
      await setBalance(u2.user.id, 200);
      await join(tid, u1, 'H1');
      await join(tid, u2, 'H2');
      await publish(tid, [
        { userId: u1.user.id, kills: 1, position: 1 },
        { userId: u2.user.id, kills: 0, position: 2 },
      ]);
      const saved = await repo.db.get('users', u2.user.id);
      await repo.db.delete('users', u2.user.id);
      const failed = await payout(tid);
      assert.strictEqual(failed.status, 500, JSON.stringify(failed.body));
      assert.strictEqual((await repo.db.get('tournaments', tid)).payoutStatus, 'FAILED');
      assert.strictEqual((await repo.db.get('users', u1.user.id)).walletBalance, 255);
      await repo.db.set('users', u2.user.id, saved);
      const retried = await payout(tid);
      assert.strictEqual(retried.status, 200, JSON.stringify(retried.body));
      assert.strictEqual((await repo.db.get('users', u1.user.id)).walletBalance, 255, 'no double credit');
      assert.strictEqual((await repo.db.get('users', u2.user.id)).walletBalance, 220);
      assert.strictEqual((await repo.db.get('tournaments', tid)).payoutStatus, 'PAID');
    }),

    t('published results can be corrected with a reason before payout', async () => {
      const tid = await makeMatch({ title: 'Correction', status: 'result', per_kill: 5, position_prizes: [{ position: 1, amount: 100 }] });
      const u = await newUser('9200000013');
      await setBalance(u.user.id, 300);
      await join(tid, u, 'I1');
      await publish(tid, [{ userId: u.user.id, kills: 1, position: 1 }]);
      await repo.db.update('tournaments', tid, { positionPrizes: [{ position: 1, amount: 250 }] });
      const r = await post('/api/admin/tournaments/' + tid + '/result/correct', {
        results: [{ userId: u.user.id, kills: 1, position: 1, totalReward: 255 }],
        reason: 'Verified kill count correction', request_id: 'corr_test_1',
      }, ownerToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 300, 'free match: correction does not credit');
      const corrected = await repo.getTournament(tid);
      assert.strictEqual(corrected.publishedResults[0].totalReward, 255);
      const records = await repo.db.query('resultCorrections', { where: [{ field: 'requestId', op: '==', value: 'corr_test_1' }] });
      assert.strictEqual(records.length, 1);
      const audit = await repo.listAudit({ action: 'correct_result' });
      assert.ok(audit.total >= 1);
      const replay = await post('/api/admin/tournaments/' + tid + '/result/correct', {
        results: [{ userId: u.user.id, kills: 1, position: 1 }], reason: 'Duplicate correction', request_id: 'corr_test_1',
      }, ownerToken);
      assert.strictEqual(replay.body.already, true);
      await payout(tid);
      const locked = await post('/api/admin/tournaments/' + tid + '/result/correct', {
        results: [{ userId: u.user.id, kills: 1, position: 1 }], reason: 'Too late to correct',
      }, ownerToken);
      assert.strictEqual(locked.status, 409);
      assert.strictEqual(locked.body.code, 'PAYOUT_LOCKED');
    }),

    // -------------------------------------------------------------- refunds
    t('automatic refund uses the configured minimum and original entry amount', async () => {
      await repo.updateSettings({ minPlayersByType: { Solo: 2 } });
      const tid = await makeMatch({
        title: 'Auto Refund', entry_fee: 50, type: 'Solo',
        registration_deadline: new Date(Date.now() + 3600000),
        match_time: new Date(Date.now() + 7200000),
      });
      const u = await newUser('9200000020');
      await setBalance(u.user.id, 500);
      await join(tid, u, 'J1');
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 450);
      await repo.db.update('tournaments', tid, { registrationDeadline: new Date(Date.now() - 1000), entryFee: 999 });
      const sweep = await runRefundSweep(repo);
      assert.ok(sweep.cancelled.includes(tid), JSON.stringify(sweep));
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 500, 'refunds original 50, not edited 999');
      const joinRow = await repo.db.get('joins', `${tid}_${u.user.id}`);
      assert.strictEqual(joinRow.refunded, true);
      const refund = await repo.db.get('refunds', `refund_${tid}_${u.user.id}`);
      assert.strictEqual(refund.type, 'automatic');
      assert.strictEqual(refund.status, 'completed');
      assert.strictEqual(refund.amount, 50);
      assert.strictEqual((await repo.db.get('tournaments', tid)).status, 'cancelled');
      const again = await runRefundSweep(repo);
      assert.ok(!again.cancelled.includes(tid));
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 500, 'no double refund');
    }),

    t('insufficient players at start time uses the per-match minimum', async () => {
      const tid = await makeMatch({
        title: 'Start Time Sweep', min_players: 3, type: 'Solo',
        entry_fee: 20, match_time: new Date(Date.now() + 3600000),
      });
      const u = await newUser('9200000021');
      await setBalance(u.user.id, 100);
      await join(tid, u, 'K1');
      await repo.db.update('tournaments', tid, { startTime: new Date(Date.now() - 1000) });
      const sweep = await runRefundSweep(repo);
      assert.ok(sweep.cancelled.includes(tid), JSON.stringify(sweep));
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 100);
      const refund = await repo.db.get('refunds', `refund_${tid}_${u.user.id}`);
      assert.ok(refund && refund.type === 'automatic');
    }),

    t('manual refund is authorized, audited and duplicate-proof', async () => {
      const tid = await makeMatch({ title: 'Manual Refund', entry_fee: 30 });
      const u = await newUser('9200000022');
      await setBalance(u.user.id, 200);
      await join(tid, u, 'L1');
      const denied = await post('/api/admin/refunds/manual', {
        tournament_id: tid, user_id: u.user.id, reason: 'Support approved', request_id: 'manual_ref_1',
      }, opsToken);
      assert.strictEqual(denied.status, 403);
      const r = await post('/api/admin/refunds/manual', {
        tournament_id: tid, user_id: u.user.id, reason: 'Support approved', request_id: 'manual_ref_1',
      }, ownerToken);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.refund.amount, 30);
      assert.strictEqual(r.body.refund.type, 'manual');
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 200);
      const replay = await post('/api/admin/refunds/manual', {
        tournament_id: tid, user_id: u.user.id, reason: 'Support approved', request_id: 'manual_ref_1',
      }, ownerToken);
      assert.strictEqual(replay.body.already, true);
      const duplicate = await post('/api/admin/refunds/manual', {
        tournament_id: tid, user_id: u.user.id, reason: 'Second attempt', request_id: 'manual_ref_2',
      }, ownerToken);
      assert.strictEqual(duplicate.status, 409);
      assert.strictEqual((await repo.db.get('users', u.user.id)).walletBalance, 200, 'no double credit');
    }),

    t('refunds tab lists, filters, searches and shows detail without deletion', async () => {
      const all = await get('/api/admin/refunds', opsToken);
      assert.strictEqual(all.status, 200, JSON.stringify(all.body));
      assert.ok(Array.isArray(all.body.items) && all.body.items.length >= 2, JSON.stringify(all.body));
      assert.ok(all.body.counts && typeof all.body.counts.automatic === 'number');
      const automatic = await get('/api/admin/refunds?type=automatic&status=completed', ownerToken);
      assert.ok(automatic.body.items.length > 0, JSON.stringify(automatic.body));
      assert.ok(automatic.body.items.every((x) => x.type === 'automatic' && x.status === 'completed'));
      const matchId = String(automatic.body.items[0].match_id);
      const search = await get('/api/admin/refunds?search=' + encodeURIComponent(matchId), ownerToken);
      assert.ok(search.body.items.some((x) => x.match_id === matchId), JSON.stringify(search.body));
      const id = search.body.items[0].refund_id;
      const detail = await get('/api/admin/refunds/' + encodeURIComponent(id), ownerToken);
      assert.strictEqual(detail.status, 200);
      assert.ok(detail.body.original_transaction_id);
      assert.ok(detail.body.refund_transaction_id);
      assert.ok(detail.body.original_transaction || detail.body.original_amount != null);
      const removed = await del('/api/admin/refunds/' + encodeURIComponent(id), ownerToken);
      assert.strictEqual(removed.status, 404, 'completed refunds cannot be deleted through the API');
    }),

    t('admin cancel writes a permanent manual refund record', async () => {
      const tid = await makeMatch({ title: 'Admin Cancel', entry_fee: 25 });
      const u = await newUser('9200000023');
      await setBalance(u.user.id, 100);
      await join(tid, u, 'M1');
      const r = await post('/api/admin/tournaments/' + tid + '/cancel', { reason: 'Owner cancelled the match' }, ownerToken);
      assert.strictEqual(r.status, 200);
      const refund = await repo.db.get('refunds', `refund_${tid}_${u.user.id}`);
      assert.ok(refund);
      assert.strictEqual(refund.type, 'manual');
      assert.strictEqual(refund.amount, 25);
      assert.strictEqual(refund.reason, 'Owner cancelled the match');
    }),

    // ---------------------------------------------------------------- lobby
    t('live lobby reports dynamic slots and excludes private fields', async () => {
      const tid = await makeMatch({
        title: 'Lobby Match', match_type: 'Squad', slots_total: 6, entry_fee: 10,
        prize_pool: 600, per_kill: 5, room_id: 'SECRET', room_password: 'SECRET',
      });
      const u = await newUser('9200000030');
      await setBalance(u.user.id, 100);
      await join(tid, u, 'N1');
      const r = await get('/api/tournaments/' + tid + '/lobby');
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.slots.total, 6);
      assert.strictEqual(r.body.slots.joined, 1);
      assert.strictEqual(r.body.slots.remaining, 5);
      assert.strictEqual(r.body.game_mode, 'Squad');
      assert.strictEqual(r.body.joined_players.length, 1);
      assert.ok(!JSON.stringify(r.body).includes('SECRET'));
      assert.ok(!JSON.stringify(r.body).includes('9200000030'));
      assert.ok(!JSON.stringify(r.body).includes('"phone"'));
      const missing = await get('/api/tournaments/nope/lobby');
      assert.strictEqual(missing.status, 404);
    }),

    t('ledger entries carry id, balances, initiator and idempotency key', async () => {
      const tid = await makeMatch({ title: 'Ledger Check', entry_fee: 15 });
      const u = await newUser('9200000031');
      await setBalance(u.user.id, 100);
      await join(tid, u, 'O1');
      const entry = await repo.db.get('walletTx', `entry_${tid}_${u.user.id}`);
      assert.ok(entry);
      assert.strictEqual(entry.previousBalance, 100);
      assert.strictEqual(entry.newBalance, 85);
      assert.strictEqual(entry.initiator, `user:${u.user.id}`);
      assert.ok(entry.idempotencyKey && entry.transactionId);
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

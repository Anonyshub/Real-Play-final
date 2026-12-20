'use strict';
// Critical production fixes: IDP notification, 5-min IDP auto-cancel, withdrawal paid notification.
process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'critical-fixes-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PAYMENTS_ENABLED = 'false';
process.env.REFUND_SWEEP_MS = '60000';

const http = require('http');
const assert = require('assert');
const path = require('path');
const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
const { runRefundSweep } = require(path.resolve(__dirname, '..', 'backend', 'refund-scheduler.js'));

let server, port, ownerToken;
let passed = 0, failed = 0;
function t(name, fn) {
  return async () => {
    try { await fn(); passed++; console.log('PASS: ' + name); }
    catch (e) { failed++; console.log('FAIL: ' + name + ' -> ' + (e && e.stack ? e.stack.split('\n')[0] : e.message)); }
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

async function makeUser(name, phone, balance = 0) {
  const uid = repo.db.genId();
  await repo.db.create('users', uid, {
    username: name, usernameLower: String(name).toLowerCase(),
    phone, email: `${name.toLowerCase()}@example.com`, emailLower: `${name.toLowerCase()}@example.com`,
    walletBalance: balance, createdAt: new Date(), status: 'active', tokenVersion: 0,
  });
  return uid;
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
    t('IDP release notifies only joined players with exact match name and credentials', async () => {
      const u1 = await makeUser('P1', '9000000001', 100);
      const u2 = await makeUser('P2', '9000000002', 100);
      const outsider = await makeUser('P3', '9000000003', 100);
      const tid = await repo.createTournament({
        title: 'BR SOLO', game: 'Free Fire', entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
        room_id: '264839299192', room_password: '12',
      }, 'owner');
      await repo.joinTournament(tid, u1, 'IGN1');
      await repo.joinTournament(tid, u2, 'IGN2');

      const r = await repo.releaseRoom(tid);
      assert.strictEqual(r.released, true);
      assert.strictEqual(r.duplicate, false);
      assert.deepStrictEqual([...r.joinedUserIds].sort(), [u1, u2].sort());
      assert.match(String(r.title), /Room ready - Match #/);
      assert.match(String(r.body), /Tap to view room details|Match starts/);

      const n1 = await repo.listNotifications(u1);
      const n2 = await repo.listNotifications(u2);
      const n3 = await repo.listNotifications(outsider);
      const m1 = n1.find((n) => n.target_match_id === String(tid) && (String(n.title).includes('IDP is released') || String(n.title).includes('Room ready')));
      const m2 = n2.find((n) => n.target_match_id === String(tid) && (String(n.title).includes('IDP is released') || String(n.title).includes('Room ready')));
      const m3 = n3.find((n) => n.target_match_id === String(tid) && (String(n.title).includes('IDP is released') || String(n.title).includes('Room ready')));
      assert.ok(m1, 'joined player 1 should get IDP notification');
      assert.ok(m2, 'joined player 2 should get IDP notification');
      assert.ok(!m3, 'non-joined player must not get IDP notification');
      assert.match(String(m1.title), /Room ready - Match #/);
      assert.match(String(m1.message || m1.body || ''), /Tap to view room details|Match starts/);
      assert.strictEqual(m1.screen, `match:${tid}`);
    }),

    t('IDP release duplicate is ignored but corrected credentials create a new release event', async () => {
      const uid = await makeUser('P4', '9000000004', 100);
      const tid = await repo.createTournament({
        title: 'CS 2V2 ONETAP', game: 'Free Fire', entry_fee: 0, prize_pool: 0, per_kill: 0,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
        room_id: '111', room_password: 'aaa',
      }, 'owner');
      await repo.joinTournament(tid, uid, 'IGN4');

      const first = await repo.releaseRoom(tid);
      assert.strictEqual(first.released, true);
      const second = await repo.releaseRoom(tid);
      assert.strictEqual(second.duplicate, true);
      assert.strictEqual(second.released, false);

      // Correct credentials, then release again (update hides room on credential change).
      await repo.updateTournament(tid, { room_id: '222', room_password: 'bbb' });
      const afterUpdate = await repo.getTournament(tid);
      assert.strictEqual(!!(afterUpdate.roomVisible ?? afterUpdate.room_visible), false);
      const third = await repo.releaseRoom(tid);
      assert.strictEqual(third.released, true);
      assert.strictEqual(third.duplicate, false);
      assert.match(String(third.body), /Tap to view room details|Match starts/);

      const notifs = (await repo.listNotifications(uid)).filter((n) => n.target_match_id === String(tid) && (String(n.title).includes('IDP is released') || String(n.title).includes('Room ready')));
      // one for first release, one for corrected release, none for duplicate
      assert.strictEqual(notifs.length, 2);
      assert.ok(notifs.length >= 2, 'should have release notifications');
    }),

    t('ongoing match without IDP after 5 minutes is auto-cancelled and refunded', async () => {
      const u1 = await makeUser('P5', '9000000005', 100);
      const u2 = await makeUser('P6', '9000000006', 100);
      const tid = await repo.createTournament({
        title: 'SURVIVAL BERMUDA', game: 'Free Fire', entry_fee: 30, prize_pool: 0, per_kill: 0,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      await repo.joinTournament(tid, u1, 'IGN5');
      await repo.joinTournament(tid, u2, 'IGN6');
      // Make it ongoing with an old ongoingAt (past 5-min grace).
      await repo.db.update('tournaments', String(tid), { status: 'ongoing', startTime: new Date(Date.now() - 10 * 60 * 1000), ongoingAt: new Date(Date.now() - 6 * 60 * 1000) });

      const summary = await runRefundSweep(repo, new Date(), { deliverPush: async () => ({ sent: 0, failed: 0 }) });
      assert.ok(summary.idpCancelled.includes(String(tid)));

      const tdoc = await repo.getTournament(tid);
      assert.strictEqual(tdoc.status, 'cancelled');
      assert.match(String(tdoc.cancelReason || tdoc.cancel_reason || ''), /IDP not released within 5 minutes/i);

      const u1After = await repo.findUserById(u1);
      const u2After = await repo.findUserById(u2);
      assert.strictEqual(Number(u1After.walletBalance), 100);
      assert.strictEqual(Number(u2After.walletBalance), 100);

      const n1 = (await repo.listNotifications(u1)).find((n) => n.title === 'Match Cancelled' && String(n.message || n.body || '').includes('SURVIVAL BERMUDA'));
      const n2 = (await repo.listNotifications(u2)).find((n) => n.title === 'Match Cancelled' && String(n.message || n.body || '').includes('SURVIVAL BERMUDA'));
      assert.ok(n1, 'player 1 gets cancellation notification');
      assert.ok(n2, 'player 2 gets cancellation notification');
      assert.strictEqual(n1.title, 'Match Cancelled');
      assert.match(n1.message, /SURVIVAL BERMUDA was cancelled because the host did not release IDP within 5 minutes/);
      assert.match(n1.message, /refund has been initiated|refunded/i);
      assert.match(n1.message, /check your wallet/i);
    }),

    t('ongoing match with IDP released is not auto-cancelled', async () => {
      const uid = await makeUser('P7', '9000000007', 50);
      const tid = await repo.createTournament({
        title: 'LW MATCH', game: 'Free Fire', entry_fee: 10, prize_pool: 0, per_kill: 0,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
        room_id: '999', room_password: 'pwd',
      }, 'owner');
      await repo.joinTournament(tid, uid, 'IGN7');
      await repo.releaseRoom(tid);
      await repo.db.update('tournaments', String(tid), { status: 'ongoing', startTime: new Date(Date.now() - 10 * 60 * 1000), ongoingAt: new Date(Date.now() - 6 * 60 * 1000) });

      const summary = await runRefundSweep(repo, new Date(), { deliverPush: async () => ({ sent: 0, failed: 0 }) });
      assert.ok(!summary.idpCancelled.includes(String(tid)));
      const tdoc = await repo.getTournament(tid);
      assert.strictEqual(tdoc.status, 'ongoing');
      const uAfter = await repo.findUserById(uid);
      assert.strictEqual(Number(uAfter.walletBalance), 40);
    }),

    t('ongoing match before 5-minute grace is not auto-cancelled', async () => {
      const uid = await makeUser('P8', '9000000008', 50);
      const tid = await repo.createTournament({
        title: 'EARLY MATCH', game: 'Free Fire', entry_fee: 10, prize_pool: 0, per_kill: 0,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      await repo.joinTournament(tid, uid, 'IGN8');
      await repo.db.update('tournaments', String(tid), { status: 'ongoing', startTime: new Date(Date.now() - 2 * 60 * 1000), ongoingAt: new Date(Date.now() - 2 * 60 * 1000) });

      const summary = await runRefundSweep(repo, new Date(), { deliverPush: async () => ({ sent: 0, failed: 0 }) });
      assert.ok(!summary.idpCancelled.includes(String(tid)));
      const tdoc = await repo.getTournament(tid);
      assert.strictEqual(tdoc.status, 'ongoing');
    }),

    t('IDP-missing ongoing match is NOT cancelled at 1s/2m/4m59s and IS cancelled at 5m (controllable clock)', async () => {
      const uid = await makeUser('ClockUser', '9000000101', 50);
      const tid = await repo.createTournament({
        title: 'CLOCK MATCH', game: 'Free Fire', entry_fee: 10, prize_pool: 0, per_kill: 0,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      await repo.joinTournament(tid, uid, 'IGNC');
      const ongoingAt = new Date('2026-12-18T14:00:00.000Z');
      await repo.db.update('tournaments', String(tid), { status: 'ongoing', startTime: ongoingAt, ongoingAt });

      const sweep = (iso) => runRefundSweep(repo, new Date(iso), { deliverPush: async () => ({ sent: 0, failed: 0 }) });

      let r = await sweep('2026-12-18T14:00:01.000Z'); // +1s
      assert.ok(!r.idpCancelled.includes(String(tid)), 'must not cancel at +1 second');
      assert.strictEqual((await repo.getTournament(tid)).status, 'ongoing');

      r = await sweep('2026-12-18T14:02:00.000Z'); // +2m
      assert.ok(!r.idpCancelled.includes(String(tid)), 'must not cancel at +2 minutes');
      assert.strictEqual((await repo.getTournament(tid)).status, 'ongoing');

      r = await sweep('2026-12-18T14:04:59.000Z'); // +4m59s
      assert.ok(!r.idpCancelled.includes(String(tid)), 'must not cancel at +4m59s');
      assert.strictEqual((await repo.getTournament(tid)).status, 'ongoing');

      r = await sweep('2026-12-18T14:05:00.000Z'); // +5m
      assert.ok(r.idpCancelled.includes(String(tid)), 'must cancel at +5 minutes');
      const tdoc = await repo.getTournament(tid);
      assert.strictEqual(tdoc.status, 'cancelled');
      const user = await repo.findUserById(uid);
      assert.strictEqual(Number(user.walletBalance), 50, 'entry fee refunded');
    }),

    t('past-start match with no ongoingAt is NOT cancelled immediately (sleep/restart regression); gets full 5-min grace', async () => {
      const uid = await makeUser('SleepUser', '9000000102', 50);
      const tid = await repo.createTournament({
        title: 'SLEEP MATCH', game: 'Free Fire', entry_fee: 10, prize_pool: 0, per_kill: 0,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      await repo.joinTournament(tid, uid, 'IGNS');
      // Simulate: start time was 10 minutes ago, server slept, no ongoingAt persisted, status still upcoming.
      const startTime = new Date('2026-12-18T14:00:00.000Z');
      await repo.db.update('tournaments', String(tid), { status: 'upcoming', startTime });

      // Server wakes at 14:10:05 - first sweep observes it.
      const wakeNow = new Date('2026-12-18T14:10:05.000Z');
      const r1 = await runRefundSweep(repo, wakeNow, { deliverPush: async () => ({ sent: 0, failed: 0 }) });
      assert.ok(!r1.idpCancelled.includes(String(tid)), 'must NOT cancel immediately on first observation');
      const afterFirst = await repo.getTournament(tid);
      assert.strictEqual(afterFirst.status, 'ongoing', 'should be marked ongoing');
      assert.ok(afterFirst.ongoingAt, 'ongoingAt must be persisted');
      const ongoingAtMs = new Date(afterFirst.ongoingAt).getTime();
      assert.ok(Math.abs(ongoingAtMs - wakeNow.getTime()) < 2000, 'ongoingAt should be the server observation time');

      // 1 second later - still not cancelled.
      const r2 = await runRefundSweep(repo, new Date('2026-12-18T14:10:06.000Z'), { deliverPush: async () => ({ sent: 0, failed: 0 }) });
      assert.ok(!r2.idpCancelled.includes(String(tid)), 'must NOT cancel 1 second after first observation');
      assert.strictEqual((await repo.getTournament(tid)).status, 'ongoing');

      // 4m59s after observation - still not cancelled.
      const r3 = await runRefundSweep(repo, new Date('2026-12-18T14:15:04.000Z'), { deliverPush: async () => ({ sent: 0, failed: 0 }) });
      assert.ok(!r3.idpCancelled.includes(String(tid)), 'must NOT cancel at 4m59s after observation');

      // 5 minutes after observation - cancel.
      const r4 = await runRefundSweep(repo, new Date('2026-12-18T14:15:05.000Z'), { deliverPush: async () => ({ sent: 0, failed: 0 }) });
      assert.ok(r4.idpCancelled.includes(String(tid)), 'must cancel at 5 minutes after observation');
      assert.strictEqual((await repo.getTournament(tid)).status, 'cancelled');
      const user = await repo.findUserById(uid);
      assert.strictEqual(Number(user.walletBalance), 50);
    }),

    t('IDP-missing scheduler is idempotent (no duplicate cancel/refund/notification on second run)', async () => {
      const uid = await makeUser('DupUser', '9000000103', 50);
      const tid = await repo.createTournament({
        title: 'DUP MATCH', game: 'Free Fire', entry_fee: 10, prize_pool: 0, per_kill: 0,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      await repo.joinTournament(tid, uid, 'IGND');
      await repo.db.update('tournaments', String(tid), { status: 'ongoing', startTime: new Date('2026-12-18T13:00:00Z'), ongoingAt: new Date('2026-12-18T13:00:00Z') });
      const now = new Date('2026-12-18T13:06:00Z');
      const deliver = async () => ({ sent: 0, failed: 0 });
      const r1 = await runRefundSweep(repo, now, { deliverPush: deliver });
      const r2 = await runRefundSweep(repo, now, { deliverPush: deliver });
      assert.ok(r1.idpCancelled.includes(String(tid)));
      assert.ok(!r2.idpCancelled.includes(String(tid)), 'second run should not cancel again');
      const user = await repo.findUserById(uid);
      assert.strictEqual(Number(user.walletBalance), 50, 'no duplicate refund');
      const notifs = (await repo.listNotifications(uid)).filter((n) => n.title === 'Match Cancelled' && String(n.body || n.message || '').includes('DUP MATCH'));
      assert.strictEqual(notifs.length, 1, 'no duplicate notification');
    }),

    t('result-declared match is not auto-cancelled by IDP-missing sweep', async () => {
      const uid = await makeUser('ResUser', '9000000104', 50);
      const tid = await repo.createTournament({
        title: 'RESULT DONE', game: 'Free Fire', entry_fee: 10, prize_pool: 0, per_kill: 0,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      await repo.joinTournament(tid, uid, 'IGNR');
      await repo.db.update('tournaments', String(tid), { status: 'ongoing', startTime: new Date('2026-12-18T13:00:00Z'), ongoingAt: new Date('2026-12-18T13:00:00Z'), resultDeclared: true });
      const r = await runRefundSweep(repo, new Date('2026-12-18T13:10:00Z'), { deliverPush: async () => ({ sent: 0, failed: 0 }) });
      assert.ok(!r.idpCancelled.includes(String(tid)));
      const tdoc = await repo.getTournament(tid);
      assert.notStrictEqual(tdoc.status, 'cancelled');
    }),

    t('withdrawal approved sends one notification only to the owner', async () => {
      const uid = await makeUser('WUser', '9000000010', 0);
      const outsider = await makeUser('WOther', '9000000011', 0);
      // Seed a pending withdrawal directly.
      const wid = repo.db.genId();
      await repo.db.create('withdrawRequests', wid, {
        userId: uid, amount: 80, upiId: 'wuser@upi', status: 'pending',
        createdAt: new Date(),
      });

      const res = await request('POST', `/api/admin/withdraws/${wid}/action`, { status: 'approved', admin_txn_id: 'UTR123', admin_note: 'Paid via owner UPI' }, ownerToken);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.already, false);

      const notifs = (await repo.listNotifications(uid)).filter((n) => n.title === 'Withdrawal Successful');
      assert.strictEqual(notifs.length, 1);
      assert.strictEqual(notifs[0].message, 'Your withdrawal has been processed.');
      assert.strictEqual(notifs[0].screen, 'wallet');

      const other = (await repo.listNotifications(outsider)).filter((n) => n.title === 'Withdrawal Successful');
      assert.strictEqual(other.length, 0);

      // Duplicate action must not send a second notification.
      const res2 = await request('POST', `/api/admin/withdraws/${wid}/action`, { status: 'approved', admin_txn_id: 'UTR123', admin_note: 'Paid via owner UPI' }, ownerToken);
      assert.strictEqual(res2.status, 200);
      assert.strictEqual(res2.body.already, true);
      const notifs2 = (await repo.listNotifications(uid)).filter((n) => n.title === 'Withdrawal Successful');
      assert.strictEqual(notifs2.length, 1);
    }),

    t('withdrawal rejection does not send paid notification', async () => {
      const uid = await makeUser('WUser2', '9000000012', 0);
      const wid = repo.db.genId();
      await repo.db.create('withdrawRequests', wid, {
        userId: uid, amount: 80, upiId: 'wuser2@upi', status: 'pending',
        createdAt: new Date(),
      });
      // need balance for refund path? rejected refund adds to balance; user exists.
      const res = await request('POST', `/api/admin/withdraws/${wid}/action`, { status: 'rejected', admin_note: 'Rejected' }, ownerToken);
      assert.strictEqual(res.status, 200);
      const notifs = (await repo.listNotifications(uid)).filter((n) => n.title === 'Withdrawal Successful');
      assert.strictEqual(notifs.length, 0);
    }),
  ];

  for (const fn of tests) await fn();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

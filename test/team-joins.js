'use strict';
// Feature A: slot-based solo/duo/squad joining, one transaction, unique IGN.
process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'team-joins-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PAYMENTS_ENABLED = 'false';

const assert = require('assert');
const path = require('path');
const { repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));

let passed = 0;
let failed = 0;
const t = async (name, fn) => {
  try { await fn(); passed++; console.log('PASS: ' + name); }
  catch (e) { failed++; console.log('FAIL: ' + name + ' -> ' + e.message); }
};

async function user(phone, balance) {
  const id = repo.db.genId();
  await repo.db.create('users', id, {
    username: 'User' + phone.slice(-4), phone, email: phone + '@example.com',
    walletBalance: balance, createdAt: new Date(),
  });
  return id;
}
async function match(opts) {
  return repo.createTournament(Object.assign({
    title: 'Team Match', entry_fee: 10, prize_pool: 500, per_kill: 5,
    slots_total: 8, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
  }, opts), 'owner');
}

(async () => {
  await t('team size validates 1/2/4 and slot multiples', async () => {
    await assert.rejects(() => match({ slots_total: 8, team_size: 3 }), /multiple|Team size/i);
    await assert.rejects(() => match({ slots_total: 7, team_size: 2 }), /multiple/i);
    const duo = await match({ slots_total: 8, team_size: 2, title: 'Duo V' });
    const d = await repo.db.get('tournaments', duo);
    assert.strictEqual(d.teamSize, 2);
    assert.strictEqual(d.type, 'Duo');
    const dto = await repo.getTournament(duo);
    assert.strictEqual((await repo.tournamentDto(await repo.db.get('tournaments', duo), false)).team_size, 2);
    assert.ok(dto);
  });

  await t('duo join reserves 2 slots, debits 2x fee, increments 2 slots', async () => {
    const tid = await match({ slots_total: 8, team_size: 2, entry_fee: 25 });
    const uid = await user('9111100001', 100);
    const r = await repo.joinTournamentSlots(tid, uid, [
      { slot: 1, inGameName: 'Alpha' }, { slot: 2, inGameName: 'Beta' },
    ], 2);
    assert.strictEqual(r.entry_fee, 50);
    assert.strictEqual(r.balance, 50);
    assert.strictEqual(r.slots.length, 2);
    const tdoc = await repo.db.get('tournaments', tid);
    assert.strictEqual(tdoc.joinedCount, 2);
    const join = await repo.db.get('joins', tid + '_' + uid);
    assert.strictEqual(join.teamSize, 2);
    assert.strictEqual(join.isPayer, true);
    assert.deepStrictEqual(join.slotNumbers, [1, 2]);
    assert.deepStrictEqual(join.inGameNames, ['Alpha', 'Beta']);
    for (const n of [1, 2]) assert.ok(await repo.db.get('slots', `${tid}_slot_${n}`));
    const tx = await repo.db.get('walletTx', `entry_${tid}_${uid}`);
    assert.strictEqual(tx.amount, -50);
    assert.strictEqual(tx.newBalance, 50);
  });

  await t('squad join reserves 4 slots and 4 unique names', async () => {
    const tid = await match({ slots_total: 8, team_size: 4, entry_fee: 10 });
    const uid = await user('9111100002', 200);
    const r = await repo.joinTournamentSlots(tid, uid, [1, 2, 3, 4].map((n, i) => ({
      slot: n, inGameName: 'SQ' + i,
    })), 4);
    assert.strictEqual(r.entry_fee, 40);
    const tdoc = await repo.db.get('tournaments', tid);
    assert.strictEqual(tdoc.joinedCount, 4);
  });

  await t('insufficient balance and duplicate in-game names rejected', async () => {
    const tid = await match({ slots_total: 8, team_size: 2, entry_fee: 100 });
    const uid = await user('9111100003', 50);
    await assert.rejects(
      () => repo.joinTournamentSlots(tid, uid, [
        { slot: 1, inGameName: 'A1' }, { slot: 2, inGameName: 'A2' },
      ], 2),
      (e) => e.code === 'INSUFFICIENT' && e.extra.shortfall === 150
    );
    const rich = await user('9111100004', 500);
    await assert.rejects(
      () => repo.joinTournamentSlots(tid, rich, [
        { slot: 1, inGameName: 'Same' }, { slot: 2, inGameName: 'same' },
      ], 2),
      (e) => e.code === 'DUPLICATE_IGN'
    );
  });

  await t('taken slot conflict refreshes the grid and charges nothing', async () => {
    const tid = await match({ slots_total: 8, team_size: 2, entry_fee: 10 });
    const a = await user('9111100005', 100);
    const b = await user('9111100006', 100);
    await repo.joinTournamentSlots(tid, a, [
      { slot: 1, inGameName: 'First' }, { slot: 2, inGameName: 'Second' },
    ], 2);
    await assert.rejects(
      () => repo.joinTournamentSlots(tid, b, [
        { slot: 2, inGameName: 'Other' }, { slot: 3, inGameName: 'Third' },
      ], 2),
      (e) => e.code === 'SLOT_TAKEN' && e.extra.slots.includes(2) && e.extra.slot_map.slots[1].taken
    );
    const bu = await repo.db.get('users', b);
    assert.strictEqual(bu.walletBalance, 100);
    assert.ok(!(await repo.db.get('joins', tid + '_' + b)));
  });

  await t('one team per user and match-scoped in-game name uniqueness', async () => {
    const tid = await match({ slots_total: 8, team_size: 2, entry_fee: 10 });
    const a = await user('9111100007', 100);
    const b = await user('9111100008', 100);
    await repo.joinTournamentSlots(tid, a, [
      { slot: 1, inGameName: 'Alpha' }, { slot: 2, inGameName: 'Beta' },
    ], 2);
    await assert.rejects(
      () => repo.joinTournamentSlots(tid, a, [
        { slot: 3, inGameName: 'Gamma' }, { slot: 4, inGameName: 'Delta' },
      ], 2),
      (e) => e.code === 'ALREADY_JOINED'
    );
    await assert.rejects(
      () => repo.joinTournamentSlots(tid, b, [
        { slot: 3, inGameName: 'alpha' }, { slot: 4, inGameName: 'Delta' },
      ], 2),
      (e) => e.code === 'IGN_TAKEN'
    );
  });

  await t('slot map shows taken slots and in-game names', async () => {
    const tid = await match({ slots_total: 8, team_size: 2, entry_fee: 10 });
    const a = await user('9111100009', 100);
    await repo.joinTournamentSlots(tid, a, [
      { slot: 3, inGameName: 'SoloIGN' }, { slot: 4, inGameName: 'MateIGN' },
    ], 2);
    const map = await repo.slotMap(tid);
    assert.strictEqual(map.slots.length, 8);
    assert.strictEqual(map.slots[2].taken, true);
    assert.strictEqual(map.slots[2].in_game_name, 'SoloIGN');
    assert.strictEqual(map.slots[3].in_game_name, 'MateIGN');
    assert.strictEqual(map.slots[0].taken, false);
  });

  await t('legacy solo join still works and appears as one slot', async () => {
    const tid = await match({ slots_total: 48, match_type: 'Solo', entry_fee: 10 });
    const a = await user('9111100010', 100);
    await repo.joinTournament(tid, a, 'LegacyIGN');
    const map = await repo.slotMap(tid);
    assert.strictEqual(map.slots[0].taken, true);
    assert.strictEqual(map.slots[0].in_game_name, 'LegacyIGN');
    const lobby = await repo.getLobby(tid);
    assert.strictEqual(lobby.slots.joined, 1);
  });

  await t('cancelling a duo match refunds the payer and frees both slots', async () => {
    const tid = await match({ slots_total: 8, team_size: 2, entry_fee: 25 });
    const uid = await user('9111100011', 100);
    await repo.joinTournamentSlots(tid, uid, [
      { slot: 1, inGameName: 'R1' }, { slot: 2, inGameName: 'R2' },
    ], 2);
    const r = await repo.cancelTournament(tid, { reason: 'QA cancel', initiatedBy: 'admin:qa' });
    assert.strictEqual(r.refunded, 1);
    assert.strictEqual(r.credited, 1); // one payer credited, for the full 50
    assert.strictEqual(Number((await repo.db.get('users', uid)).walletBalance), 100);
    const refund = await repo.db.get('refunds', `refund_${tid}_${uid}`);
    assert.strictEqual(refund.amount, 50);
    const map = await repo.slotMap(tid);
    assert.strictEqual(map.slots[0].taken, false);
    assert.strictEqual(map.slots[1].taken, false);
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('SUITE ERROR:', e.message); process.exit(1); });

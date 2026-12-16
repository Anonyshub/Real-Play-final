'use strict';
// Read-only player top-up aggregation and reporting tests.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'player-topups-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PAYMENTS_ENABLED = 'false';

const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));

(async () => {
  const uid = repo.db.genId();
  await repo.db.create('users', uid, {
    username: 'TopupUser', phone: '9800000009', email: 'topup@example.com',
    walletBalance: 0, createdAt: new Date(),
  });
  const samples = [
    { amount: 500, method: 'deposit', type: 'credit', status: 'success', reference: 'RPPAY_A' },
    { amount: 100, method: 'upi', type: 'credit', status: 'success', reference: 'UPI_B' },
    { amount: 50, method: 'ocr_screenshot', type: 'credit', status: 'success', reference: 'OCR_C' },
    { amount: 20, method: 'bank_sms', type: 'credit', status: 'success', reference: 'SMS_D' },
    { amount: 999, method: 'match_winnings', type: 'credit', status: 'success' },
    { amount: 888, method: 'referral_bonus', type: 'credit', status: 'success' },
    { amount: 777, method: 'manual_refund', type: 'credit', status: 'success' },
    { amount: -50, method: 'entry_fee', type: 'debit', status: 'success' },
    { amount: 300, method: 'manual_adjustment', type: 'credit', status: 'success', reference: 'ADJUST_1' },
    { amount: 100, method: 'deposit', type: 'credit', status: 'pending', reference: 'PENDING' },
  ];
  await Promise.all(samples.map((s, i) => repo.db.create('walletTx', `topup_sample_${i}`, Object.assign({
    userId: uid, createdAt: new Date(Date.now() - i * 60000),
  }, s))));

  let passed = 0;
  let failed = 0;
  const t = async (name, fn) => {
    try { await fn(); passed++; console.log('PASS: ' + name); }
    catch (e) { failed++; console.log('FAIL: ' + name + ' -> ' + e.message); }
  };

  await t('totals count only successful deposits and exclude other credits', async () => {
    const d = await repo.adminUserDetails(uid);
    assert.strictEqual(d.topups.total, 670);
    assert.strictEqual(d.topups.count, 4);
    assert.ok(d.topups.last && d.topups.last.amount === 500, 'newest top-up is ₹500');
    assert.strictEqual(d.topups.adminCredited.total, 300);
    assert.strictEqual(d.topups.adminCredited.count, 1);
    assert.strictEqual(d.topups.error, null);
  });

  await t('top-up history lists only successful deposits newest first', async () => {
    const r = await repo.adminUserPage(uid, 'topups', { page: 0, limit: 10 });
    assert.strictEqual(r.total, 4);
    assert.strictEqual(r.items.length, 4);
    assert.strictEqual(Number(r.items[0].amount), 500);
    assert.ok(r.items.every((x) => ['deposit', 'upi', 'ocr_screenshot', 'bank_sms'].includes(x.method)));
  });

  await t('empty user shows zero totals', async () => {
    const other = repo.db.genId();
    await repo.db.create('users', other, { username: 'NoTopup', phone: '9800000010', email: 'none@example.com', createdAt: new Date() });
    const d = await repo.adminUserDetails(other);
    assert.strictEqual(d.topups.total, 0);
    assert.strictEqual(d.topups.count, 0);
    assert.strictEqual(d.topups.last, null);
  });

  await t('admin UI and indexes include top-up reporting', () => {
    const html = fs.readFileSync(path.resolve(__dirname, '..', 'admin', 'index.html'), 'utf8');
    const css = fs.readFileSync(path.resolve(__dirname, '..', 'admin', 'admin.css'), 'utf8');
    const indexes = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'firestore.indexes.json'), 'utf8'));
    assert.ok(html.includes('Total coins topped up'));
    assert.ok(html.includes('Credited by admin'));
    assert.ok(html.includes('Top-up history'));
    assert.ok(html.includes("loadPlayerHistory('topups'"));
    assert.ok(css.includes('.topups-card'));
    const walletIndexes = indexes.indexes.filter((i) => i.collectionGroup === 'walletTx');
    assert.ok(walletIndexes.some((i) => i.fields.length === 4 && i.fields[0].fieldPath === 'userId'));
    assert.ok(walletIndexes.some((i) => i.fields.length === 5 && i.fields.some((f) => f.fieldPath === 'createdAt' && f.order === 'DESCENDING')));
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('SUITE ERROR:', e.message); process.exit(1); });

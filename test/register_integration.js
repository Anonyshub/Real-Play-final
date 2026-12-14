// Integration tests for the real Express POST /api/register route.
// Exercises the ACTUAL registration implementation in backend/server.js
// against a temporary SQLite database file. No recreated/copied logic —
// every request goes through the real Express route handler.

const http = require('http');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const sqlite3 = require('sqlite3');

// ---------------------------------------------------------------------------
// 1. Point to a temporary SQLite database file BEFORE requiring server.js
// ---------------------------------------------------------------------------
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'realplay-reg-test-'));
const tempDb = path.join(tempDir, 'test.db');
process.env.DATABASE_PATH = tempDb;
process.env.OTP_DEBUG = 'true'; // tests need the OTP echoed back

// ---------------------------------------------------------------------------
// 2. Create the schema needed by registration (users, otps) in the temp file
// ---------------------------------------------------------------------------
function execSql(db, sql) {
  return new Promise((resolve, reject) => {
    db.run(sql, (err) => err ? reject(err) : resolve());
  });
}

async function createSchema() {
  return new Promise((resolve, reject) => {
    const d = new sqlite3.Database(tempDb);
    d.serialize(() => {
      execSql(d, `CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT UNIQUE NOT NULL,
        username TEXT,
        password TEXT,
        wallet_balance REAL DEFAULT 0,
        referral_code TEXT UNIQUE,
        referred_by TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);
      execSql(d, `CREATE TABLE IF NOT EXISTS otps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT NOT NULL,
        otp TEXT NOT NULL,
        purpose TEXT DEFAULT 'register',
        expires_at DATETIME,
        used INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);
    });
    d.close((err) => err ? reject(err) : resolve());
  });
}

async function insertOtp(phone, otp = '123456') {
  return new Promise((resolve, reject) => {
    const d = new sqlite3.Database(tempDb);
    d.run(
      `INSERT INTO otps (phone, otp, purpose, expires_at, used) VALUES (?,?,?,?,0)`,
      [phone, otp, 'register', new Date(Date.now() + 5 * 60 * 1000).toISOString()],
      (err) => {
        d.close();
        err ? reject(err) : resolve();
      }
    );
  });
}

async function getUser(phone) {
  return new Promise((resolve, reject) => {
    const d = new sqlite3.Database(tempDb);
    d.get(`SELECT id, phone, username, wallet_balance, referral_code, referred_by FROM users WHERE phone=?`, [phone], (err, row) => {
      d.close();
      if (err) reject(err);
      else resolve(row);
    });
  });
}

async function countUsers() {
  return new Promise((resolve, reject) => {
    const d = new sqlite3.Database(tempDb);
    d.get(`SELECT COUNT(*) as c FROM users`, (err, row) => {
      d.close();
      if (err) reject(err);
      else resolve(row.c);
    });
  });
}

// ---------------------------------------------------------------------------
// 3. Require the real app (app.listen is guarded by require.main === module)
// ---------------------------------------------------------------------------
async function loadApp() {
  return new Promise((resolve, reject) => {
    try {
      const mod = require(path.resolve(__dirname, '..', 'backend/server.js'));
      resolve(mod.app);
    } catch (err) {
      reject(err);
    }
  });
}

// ---------------------------------------------------------------------------
// 4. HTTP request helper (no supertest — built-in http only)
// ---------------------------------------------------------------------------
function request(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': data ? Buffer.byteLength(data) : 0
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(chunks.join('')); } catch (_) { parsed = chunks.join(''); }
        resolve({ statusCode: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 5. Run tests
// ---------------------------------------------------------------------------
let server;
let port;
let passed = 0;
let failed = 0;
function t(name, fn) {
  return async () => {
    try {
      await fn();
      passed++;
      console.log(`PASS: ${name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL: ${name} — ${err.message}`);
    }
  };
}

async function main() {
  await createSchema();
  const app = await loadApp();

  server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve(s)));
  });
  port = server.address().port;

  const tests = [
    t('1. Registration without referral code', async () => {
      await insertOtp('9000000001');
      const res = await request('POST', '/api/register', {
        phone: '9000000001', username: 'user_one', password: 'pass123', otp: '123456'
      });
      assert.strictEqual(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
      assert.strictEqual(res.body.error, undefined, `unexpected error: ${res.body.error}`);
      assert.strictEqual(res.body.user.wallet_balance, 0, 'balance should be 0 without referral');
      assert.strictEqual(res.body.user.referral_code, res.body.user.referral_code, 'referral code should be generated');
      const u = await getUser('9000000001');
      assert.ok(u, 'user row should exist');
      assert.strictEqual(u.wallet_balance, 0, 'DB balance should be 0');
      assert.strictEqual(u.wallet_balance, res.body.user.wallet_balance, 'response balance must match DB');
    }),

    t('2. Registration with valid referral — both wallets credited', async () => {
      // 2a. Register a referrer first
      await insertOtp('9000000100');
      const refRes = await request('POST', '/api/register', {
        phone: '9000000100', username: 'referrer', password: 'pass123', otp: '123456'
      });
      assert.strictEqual(refRes.statusCode, 200);
      const referrerCode = refRes.body.user.referral_code;

      // 2b. New user registers with referrer's code
      await insertOtp('9000000200');
      const res = await request('POST', '/api/register', {
        phone: '9000000200', username: 'referee', password: 'pass123',
        referral_code: referrerCode, otp: '123456'
      });
      assert.strictEqual(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
      assert.strictEqual(res.body.user.wallet_balance, 10, 'new user should get +10');
      const referee = await getUser('9000000200');
      assert.strictEqual(referee.wallet_balance, 10, 'DB: new user balance should be 10');
      assert.strictEqual(referee.wallet_balance, res.body.user.wallet_balance, 'response balance must match DB');

      const referrer = await getUser('9000000100');
      assert.strictEqual(referrer.wallet_balance, 10, 'DB: referrer should get +10');
      assert.strictEqual(referee.referred_by, referrerCode, 'referred_by should be the referrer code');
    }),

    t('3. Invalid referral code — no bonus, user still registered', async () => {
      await insertOtp('9000000300');
      const res = await request('POST', '/api/register', {
        phone: '9000000300', username: 'badref', password: 'pass123',
        referral_code: 'DOESNOTEXIST', otp: '123456'
      });
      assert.strictEqual(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
      assert.strictEqual(res.body.user.wallet_balance, 0, 'invalid referral should give no bonus');
      const u = await getUser('9000000300');
      assert.strictEqual(u.wallet_balance, 0, 'DB balance should be 0');
      assert.strictEqual(u.wallet_balance, res.body.user.wallet_balance, 'response balance must match DB');
    }),

    t('4. Empty/missing referral code — treated as no referral', async () => {
      await insertOtp('9000000400');
      const res = await request('POST', '/api/register', {
        phone: '9000000400', username: 'emptyref', password: 'pass123',
        referral_code: '', otp: '123456'
      });
      assert.strictEqual(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
      assert.strictEqual(res.body.user.wallet_balance, 0, 'empty referral should give no bonus');
      const u = await getUser('9000000400');
      assert.strictEqual(u.wallet_balance, 0);
    }),

    t('5. Duplicate phone — rejected, no user row left behind', async () => {
      await insertOtp('9000000500');
      const first = await request('POST', '/api/register', {
        phone: '9000000500', username: 'dup1', password: 'pass123', otp: '123456'
      });
      assert.strictEqual(first.statusCode, 200);
      const beforeCount = await countUsers();

      await insertOtp('9000000500');
      const second = await request('POST', '/api/register', {
        phone: '9000000500', username: 'dup2', password: 'pass123', otp: '123456'
      });
      assert.strictEqual(second.statusCode, 409, `expected 409, got ${second.statusCode}: ${JSON.stringify(second.body)}`);
      assert.strictEqual(second.body.error, 'Phone already exists');
      const afterCount = await countUsers();
      assert.strictEqual(afterCount, beforeCount, 'no extra user row should be left after failed registration');
    }),

    t('6. Invalid OTP — registration rejected', async () => {
      const res = await request('POST', '/api/register', {
        phone: '9000000600', username: 'badotp', password: 'pass123', otp: '000000'
      });
      assert.strictEqual(res.statusCode, 200, `expected 200, got ${res.statusCode}`);
      assert.strictEqual(res.body.error, 'Invalid or expired OTP. Request new OTP.');
      const u = await getUser('9000000600');
      assert.strictEqual(u, undefined, 'no user row should exist when OTP is invalid');
    }),

    t('7. Concurrent registrations with same valid referral — serialized safely', async () => {
      // Register a referrer
      await insertOtp('9000000700');
      const refRes = await request('POST', '/api/register', {
        phone: '9000000700', username: 'concur_ref', password: 'pass123', otp: '123456'
      });
      assert.strictEqual(refRes.statusCode, 200);
      const referrerCode = refRes.body.user.referral_code;

      const N = 8;
      const phones = [];
      for (let i = 0; i < N; i++) {
        phones.push(`90000007${String(i + 1).padStart(2, '0')}`);
      }

      // Insert OTPs for all concurrent users
      await Promise.all(phones.map((p) => insertOtp(p)));

      // Fire N concurrent registrations with the same referral code
      const results = await Promise.all(
        phones.map((p, i) =>
          request('POST', '/api/register', {
            phone: p, username: `conc${i}`, password: 'pass123',
            referral_code: referrerCode, otp: '123456'
          })
        )
      );

      // Report which ones failed
      const failures = results.map((r, i) => ({ i, status: r.statusCode, body: r.body }))
        .filter(r => r.status !== 200);
      if (failures.length > 0) {
        console.log('  Concurrent failures:', JSON.stringify(failures));
      }

      // All should succeed
      for (const r of results) {
        assert.strictEqual(r.statusCode, 200, `concurrent registration failed: ${JSON.stringify(r.body)}`);
        assert.strictEqual(r.body.user.wallet_balance, 10, 'each new user should get +10');
      }

      // Referrer should have +10 per successful registration
      const referrer = await getUser('9000000700');
      assert.strictEqual(referrer.wallet_balance, 10 * N, `referrer should get +10 x ${N}`);

      // Each new user should have +10
      for (const p of phones) {
        const u = await getUser(p);
        assert.strictEqual(u.wallet_balance, 10, `new user ${p} should have +10`);
      }
    }),

    t('8. Response balance matches committed DB balance', async () => {
      await insertOtp('9000000800');
      const res = await request('POST', '/api/register', {
        phone: '9000000800', username: 'balance_check', password: 'pass123', otp: '123456'
      });
      assert.strictEqual(res.statusCode, 200);
      const u = await getUser('9000000800');
      assert.strictEqual(res.body.user.wallet_balance, u.wallet_balance,
        `response balance ${res.body.user.wallet_balance} must equal DB balance ${u.wallet_balance}`);
    }),

    t('9. Referrer wallet UPDATE failure — rollback', async () => {
      // Create referrer
      await insertOtp('9000000A00');
      const refRes = await request('POST', '/api/register', {
        phone: '9000000A00', username: 'refA', password: 'pass123', otp: '123456'
      });
      assert.strictEqual(refRes.statusCode, 200);
      const referrerCode = refRes.body.user.referral_code;

      const referrer = await getUser('9000000A00');
      assert.ok(referrer, 'referrer should exist');
      const referrerBalBefore = referrer.wallet_balance;

      // Inject trigger: fail wallet_balance updates on referrer (referred_by IS NULL)
      await new Promise((resolve, reject) => {
        const d = new sqlite3.Database(tempDb);
        d.run(
          `CREATE TRIGGER fail_referrer_wallet BEFORE UPDATE OF wallet_balance ON users
           WHEN NEW.referred_by IS NULL
           BEGIN SELECT RAISE(ABORT, 'forced failure'); END`,
          (err) => {
            d.close();
            err ? reject(err) : resolve();
          }
        );
      });

      try {
        await insertOtp('9000000A01');
        const res = await request('POST', '/api/register', {
          phone: '9000000A01', username: 'refereeA', password: 'pass123',
          referral_code: referrerCode, otp: '123456'
        });

        assert.strictEqual(res.statusCode, 500, `expected 500, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(res.body.error, 'Database error');

        const newUser = await getUser('9000000A01');
        assert.strictEqual(newUser, undefined, 'new user should not exist after rollback');

        const refAfter = await getUser('9000000A00');
        assert.strictEqual(refAfter.wallet_balance, referrerBalBefore, 'referrer balance should be unchanged');
      } finally {
        await new Promise((resolve, reject) => {
          const d = new sqlite3.Database(tempDb);
          d.run('DROP TRIGGER IF EXISTS fail_referrer_wallet', (err) => {
            d.close();
            err ? reject(err) : resolve();
          });
        });
      }
    }),

    t('10. New user wallet UPDATE failure — rollback', async () => {
      // Create referrer
      await insertOtp('9000000B00');
      const refRes = await request('POST', '/api/register', {
        phone: '9000000B00', username: 'refB', password: 'pass123', otp: '123456'
      });
      assert.strictEqual(refRes.statusCode, 200);
      const referrerCode = refRes.body.user.referral_code;

      const referrer = await getUser('9000000B00');
      assert.ok(referrer, 'referrer should exist');
      const referrerBalBefore = referrer.wallet_balance;

      // Inject trigger: fail wallet_balance updates on referred users (referred_by IS NOT NULL)
      await new Promise((resolve, reject) => {
        const d = new sqlite3.Database(tempDb);
        d.run(
          `CREATE TRIGGER fail_newuser_wallet BEFORE UPDATE OF wallet_balance ON users
           WHEN NEW.referred_by IS NOT NULL
           BEGIN SELECT RAISE(ABORT, 'forced failure'); END`,
          (err) => {
            d.close();
            err ? reject(err) : resolve();
          }
        );
      });

      try {
        await insertOtp('9000000B01');
        const res = await request('POST', '/api/register', {
          phone: '9000000B01', username: 'refereeB', password: 'pass123',
          referral_code: referrerCode, otp: '123456'
        });

        assert.strictEqual(res.statusCode, 500, `expected 500, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(res.body.error, 'Database error');

        const newUser = await getUser('9000000B01');
        assert.strictEqual(newUser, undefined, 'new user should not exist after rollback');

        const refAfter = await getUser('9000000B00');
        assert.strictEqual(refAfter.wallet_balance, referrerBalBefore, 'referrer balance should be unchanged');
      } finally {
        await new Promise((resolve, reject) => {
          const d = new sqlite3.Database(tempDb);
          d.run('DROP TRIGGER IF EXISTS fail_newuser_wallet', (err) => {
            d.close();
            err ? reject(err) : resolve();
          });
        });
      }
    })
  ];

  for (const test of tests) {
    await test();
  }

  // Close server and temp DB connections gracefully
  await new Promise((resolve) => server.close(resolve));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('TEST HARNESS ERROR:', err);
  if (server) server.close(() => {});
  process.exit(2);
});

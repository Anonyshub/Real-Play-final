// Regression tests for Real-Play bug fixes
// Covers: L1 OTP cleanup, Bug 1 OTP delivery, Bug 2 admin login, H3/M1/admin/user fetch error handling

const http = require('http');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const sqlite3 = require('sqlite3');
const bcrypt = require('bcryptjs');

// ---------------------------------------------------------------------------
// 1. Temporary database
// ---------------------------------------------------------------------------
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'realplay-reg-test-'));
const tempDb = path.join(tempDir, 'test.db');
process.env.DATABASE_PATH = tempDb;
process.env.OTP_DEBUG = 'true'; // tests need the OTP echoed back

function execSql(db, sql) {
  return new Promise((resolve, reject) => {
    db.run(sql, (err) => err ? reject(err) : resolve());
  });
}

async function createFullSchema() {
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
      execSql(d, `CREATE TABLE IF NOT EXISTS admins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL
      )`);
      execSql(d, `CREATE TABLE IF NOT EXISTS tournaments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        game TEXT DEFAULT 'Free Fire',
        entry_fee REAL DEFAULT 0,
        prize_pool REAL DEFAULT 0,
        per_kill REAL DEFAULT 0,
        match_type TEXT DEFAULT 'Solo',
        map TEXT DEFAULT 'Bermuda',
        slots_total INTEGER DEFAULT 100,
        slots_joined INTEGER DEFAULT 0,
        match_time DATETIME,
        status TEXT DEFAULT 'upcoming',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);
      execSql(d, `CREATE TABLE IF NOT EXISTS tournament_joins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tournament_id INTEGER,
        user_id INTEGER,
        game_id TEXT,
        kills INTEGER DEFAULT 0,
        prize_won REAL DEFAULT 0,
        status TEXT DEFAULT 'joined',
        joined_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);
    });
    d.close((err) => err ? reject(err) : resolve());
  });
}

async function seedAdmin(username = 'admin', password = 'TestAdminPass123!') {
  return new Promise((resolve, reject) => {
    const d = new sqlite3.Database(tempDb);
    const hash = bcrypt.hashSync(password, 8);
    d.run(`INSERT OR IGNORE INTO admins (username, password) VALUES (?, ?)`, [username, hash], (err) => {
      d.close();
      err ? reject(err) : resolve();
    });
  });
}

async function insertOtp(phone, otp, purpose, used, expired) {
  return new Promise((resolve, reject) => {
    const d = new sqlite3.Database(tempDb);
    const exp = expired
      ? new Date(Date.now() - 10000).toISOString()
      : new Date(Date.now() + 5 * 60 * 1000).toISOString();
    d.run(
      `INSERT INTO otps (phone, otp, purpose, expires_at, used) VALUES (?,?,?,?,?)`,
      [phone, otp, purpose, exp, used ? 1 : 0],
      (err) => { d.close(); err ? reject(err) : resolve(); }
    );
  });
}

async function countOtpsForPhone(phone) {
  return new Promise((resolve, reject) => {
    const d = new sqlite3.Database(tempDb);
    d.get(`SELECT COUNT(*) as c FROM otps WHERE phone=?`, [phone], (err, row) => {
      d.close();
      if (err) reject(err); else resolve(row.c);
    });
  });
}

async function insertTournament(title, status) {
  return new Promise((resolve, reject) => {
    const d = new sqlite3.Database(tempDb);
    const now = new Date();
    const mt = new Date(now.getTime() + 3600000).toISOString().slice(0,19).replace('T',' ');
    d.run(`INSERT INTO tournaments (title, game, entry_fee, prize_pool, per_kill, match_type, map, slots_total, match_time, status) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [title, 'Free Fire', 30, 2500, 20, 'Solo', 'Bermuda', 48, mt, status],
      function(err) { d.close(); err ? reject(err) : resolve(this.lastID); });
  });
}

async function insertTournamentJoin(tid, uid, game_id) {
  return new Promise((resolve, reject) => {
    const d = new sqlite3.Database(tempDb);
    d.run(`INSERT INTO tournament_joins (tournament_id, user_id, game_id) VALUES (?,?,?)`,[tid,uid,game_id], function(err) {
      d.close(); err ? reject(err) : resolve(this.lastID);
    });
  });
}

async function countRows(table) {
  return new Promise((resolve, reject) => {
    const d = new sqlite3.Database(tempDb);
    d.get(`SELECT COUNT(*) as c FROM ${table}`, (err, row) => {
      d.close();
      if (err) reject(err); else resolve(row.c);
    });
  });
}

// ---------------------------------------------------------------------------
// 2. Load app
// ---------------------------------------------------------------------------
async function loadApp() {
  return new Promise((resolve, reject) => {
    try {
      const mod = require(path.resolve(__dirname, '..', 'backend/server.js'));
      resolve(mod.app);
    } catch (err) { reject(err); }
  });
}

function request(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1', port, path: urlPath, method,
      headers: { 'Content-Type': 'application/json', 'Content-Length': data ? Buffer.byteLength(data) : 0 }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(chunks.join('')); } catch (_) { parsed = chunks.join(''); }
        resolve({ statusCode: res.statusCode, body: parsed, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 3. Run tests
// ---------------------------------------------------------------------------
let server, port, passed = 0, failed = 0;
function t(name, fn) {
  return async () => {
    try { await fn(); passed++; console.log(`PASS: ${name}`); }
    catch (err) { failed++; console.error(`FAIL: ${name} — ${err.message}`); }
  };
}

async function main() {
  await createFullSchema();
  await seedAdmin();
  const app = await loadApp();

  server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', (err) => err ? reject(err) : resolve(s));
  });
  port = server.address().port;

  const tests = [
    // ---- L1: OTP cleanup ----
    t('L1. Expired OTPs are cleaned up by cleanupOtps', async () => {
      const phone = '9100000001';
      await insertOtp(phone, '111111', 'register', 0, true);  // expired, unused
      await insertOtp(phone, '222222', 'register', 1, false);  // used, valid
      await insertOtp(phone, '333333', 'register', 0, false);  // valid, unused (should stay)
      const before = await countOtpsForPhone(phone);
      assert.strictEqual(before, 3);

      const res = await request('POST', '/api/send-otp', { phone, purpose: 'register' });
      assert.strictEqual(res.statusCode, 200);

      // Wait a tick for the async delete to complete
      await new Promise(r => setTimeout(r, 50));

      const after = await countOtpsForPhone(phone);
      // Expired unused (1) + used valid (1) deleted. Valid unused (1) stays + new one inserted = 2
      assert.strictEqual(after, 2, `Expected 2 OTPs after cleanup for ${phone}, got ${after}`);
    }),

    t('L1. send-otp deletes old expired unused OTPs for same phone before insert', async () => {
      const phone = '9100000010';
      await insertOtp(phone, 'old1', 'register', 0, true);
      await insertOtp(phone, 'old2', 'register', 0, true);
      await insertOtp(phone, 'old3', 'register', 1, true);  // used + expired
      const before = await countOtpsForPhone(phone);
      assert.strictEqual(before, 3);

      await request('POST', '/api/send-otp', { phone, purpose: 'register' });
      await new Promise(r => setTimeout(r, 50));

      const after = await countOtpsForPhone(phone);
      // 3 old deleted + 1 new inserted = 1
      assert.strictEqual(after, 1, `Expected 1 OTP after cleanup for ${phone}, got ${after}`);
    }),

    // ---- Backend API error handling ----
    t('Backend. /api/tournaments/:id/members returns empty array for non-existent tournament', async () => {
      const res = await request('GET', '/api/tournaments/999999/members');
      assert.strictEqual(res.statusCode, 200);
      assert.ok(Array.isArray(res.body), 'members should be an array');
      assert.strictEqual(res.body.length, 0, 'non-existent tournament should have no members');
    }),

    t('Backend. /api/tournaments/:id returns empty object for non-existent tournament', async () => {
      const res = await request('GET', '/api/tournaments/999998');
      assert.strictEqual(res.statusCode, 200);
      assert.ok(res.body, 'should return a body');
    }),

    t('Backend. /api/send-otp rejects short phone', async () => {
      const res = await request('POST', '/api/send-otp', { phone: '123', purpose: 'register' });
      assert.strictEqual(res.body.error, 'Valid phone required');
    }),

    t('Backend. /api/register rejects missing OTP', async () => {
      const res = await request('POST', '/api/register', { phone: '9100000050', password: 'pass123' });
      assert.strictEqual(res.body.error, 'OTP required. Call /api/send-otp first.');
    }),

    // ---- Bug 1: OTP delivery ----
    t('Bug 1. /api/send-otp generates OTP and returns otp_debug (free mode, no SMS provider)', async () => {
      const phone = '9100000070';
      const res = await request('POST', '/api/send-otp', { phone, purpose: 'register' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.success, true);
      assert.ok(res.body.otp_debug, 'otp_debug should be present');
      assert.strictEqual(res.body.otp_debug.length, 6, 'OTP should be 6 digits');
      assert.ok(res.body.expires_at, 'expires_at should be present');
    }),

    t('Bug 1. /api/send-otp validates phone length', async () => {
      const res = await request('POST', '/api/send-otp', { phone: '123', purpose: 'register' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.error, 'Valid phone required');
    }),

    t('Bug 1. /api/verify-otp accepts valid OTP', async () => {
      const phone = '9100000071';
      const otp = '123456';
      await insertOtp(phone, otp, 'register', 0, false);
      const res = await request('POST', '/api/verify-otp', { phone, otp, purpose: 'register' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.verified, true);
    }),

    t('Bug 1. /api/verify-otp rejects invalid OTP', async () => {
      const phone = '9100000072';
      await insertOtp(phone, '123456', 'register', 0, false);
      const res = await request('POST', '/api/verify-otp', { phone, otp: '000000', purpose: 'register' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.error, 'Invalid or expired OTP');
    }),

    t('Bug 1. /api/verify-otp rejects expired OTP', async () => {
      const phone = '9100000073';
      await insertOtp(phone, '123456', 'register', 0, true);
      const res = await request('POST', '/api/verify-otp', { phone, otp: '123456', purpose: 'register' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.error, 'Invalid or expired OTP');
    }),

    t('Bug 1. /api/verify-otp rejects already-used OTP', async () => {
      const phone = '9100000074';
      await insertOtp(phone, '123456', 'register', 1, false);
      const res = await request('POST', '/api/verify-otp', { phone, otp: '123456', purpose: 'register' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.error, 'Invalid or expired OTP');
    }),

    t('Bug 1. SMS provider not configured - otp_debug returned instead of SMS', async () => {
      // In free mode, the backend returns otp_debug in the response body.
      // No SMS provider credentials (Fast2SMS/Twilio) are configured.
      const phone = '9100000075';
      const res = await request('POST', '/api/send-otp', { phone, purpose: 'reset' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.success, true);
      assert.ok(res.body.otp_debug, 'OTP should be returned for demo verification');
    }),

    // ---- Bug 2: Admin login ----
    t('Bug 2. /api/admin/login accepts correct credentials', async () => {
      const res = await request('POST', '/api/admin/login', { username: 'admin', password: 'TestAdminPass123!' });
      assert.strictEqual(res.statusCode, 200);
      assert.ok(res.body.token, 'token should be present');
      assert.strictEqual(res.body.error, undefined, 'no error expected');
    }),

    t('Bug 2. /api/admin/login rejects wrong password', async () => {
      const res = await request('POST', '/api/admin/login', { username: 'admin', password: 'wrongpassword' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.error, 'Invalid admin');
      assert.strictEqual(res.body.token, undefined, 'no token on failure');
    }),

    t('Bug 2. /api/admin/login rejects non-existent username', async () => {
      const res = await request('POST', '/api/admin/login', { username: 'nonexistent', password: 'anything' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.error, 'Invalid admin');
    }),

    t('Bug 2. /api/admin/login rejects missing credentials', async () => {
      const res = await request('POST', '/api/admin/login', { username: '', password: '' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.error, 'Invalid admin');
    }),

    // ---- Update check endpoint ----
    t('Update. /api/update-check user app with outdated versionCode', async () => {
      const res = await request('GET', '/api/update-check?app=user&versionCode=1');
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.app, 'user');
      assert.strictEqual(res.body.packageId, 'com.realplay.user');
      assert.strictEqual(res.body.installedVersionCode, 1);
      assert.strictEqual(res.body.availableVersionCode, 2);
      assert.strictEqual(res.body.versionName, '1.1');
      assert.strictEqual(res.body.updateAvailable, true);
      assert.ok(res.body.apkUrl, 'apkUrl should be present');
      assert.ok(res.body.apkSha256, 'apkSha256 should be present');
      assert.strictEqual(res.body.message, 'Update available');
    }),

    t('Update. /api/update-check user app with current versionCode', async () => {
      const res = await request('GET', '/api/update-check?app=user&versionCode=2');
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.app, 'user');
      assert.strictEqual(res.body.installedVersionCode, 2);
      assert.strictEqual(res.body.availableVersionCode, 2);
      assert.strictEqual(res.body.updateAvailable, false);
      assert.strictEqual(res.body.apkUrl, null);
      assert.strictEqual(res.body.message, 'App is up to date');
    }),

    t('Update. /api/update-check admin app with outdated versionCode', async () => {
      const res = await request('GET', '/api/update-check?app=admin&versionCode=1');
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.app, 'admin');
      assert.strictEqual(res.body.packageId, 'com.realplay.admin');
      assert.strictEqual(res.body.installedVersionCode, 1);
      assert.strictEqual(res.body.availableVersionCode, 2);
      assert.strictEqual(res.body.updateAvailable, true);
      assert.ok(res.body.apkUrl, 'apkUrl should be present');
      assert.ok(res.body.apkSha256, 'apkSha256 should be present');
    }),

    t('Update. /api/update-check rejects unknown app', async () => {
      const res = await request('GET', '/api/update-check?app=unknown&versionCode=1');
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.body.error, 'Unknown app');
    }),

    t('Update. /api/downloads serves user APK', async () => {
      const res = await request('GET', '/api/downloads/RealPlay-User.apk');
      assert.strictEqual(res.statusCode, 200);
      assert.ok(res.body.length > 0, 'APK body should not be empty');
    }),

    t('Update. /api/downloads rejects unknown file', async () => {
      const res = await request('GET', '/api/downloads/evil.apk');
      assert.strictEqual(res.statusCode, 403);
      assert.strictEqual(res.body.error, 'Forbidden');
    }),

    // ---- Verify H2 still intact ----
    t('H2 Regression. Registration with referral is transactional', async () => {
      await insertOtp('9100000060', 'ref6', 'register', 0, false);
      const refRes = await request('POST', '/api/register', { phone: '9100000060', username: 'ref6', password: 'pass123', otp: 'ref6' });
      assert.strictEqual(refRes.statusCode, 200);
      const refCode = refRes.body.user.referral_code;

      await insertOtp('9100000061', 'referee6', 'register', 0, false);
      const res = await request('POST', '/api/register', { phone: '9100000061', username: 'referee6', password: 'pass123', referral_code: refCode, otp: 'referee6' });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.user.wallet_balance, 10, 'referee should get +10');
    }),
  ];

  for (const test of tests) { await test(); }

  await new Promise((resolve) => server.close(resolve));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('TEST HARNESS ERROR:', err);
  if (server) server.close(() => {});
  process.exit(2);
});
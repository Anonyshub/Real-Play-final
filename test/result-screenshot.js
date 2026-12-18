'use strict';
process.env.DATA_BACKEND = 'memory';
process.env.JWT_SECRET = 'result-screenshot-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PAYMENTS_ENABLED = 'false';
delete process.env.OCR_API_URL;

const http = require('http');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
const ocr = require(path.resolve(__dirname, '..', 'backend', 'ocr.js'));

let server, port, ownerToken;
let passed = 0, failed = 0;
function t(name, fn) { return async () => { try { await fn(); passed++; console.log('PASS: ' + name); } catch (e) { failed++; console.log('FAIL: ' + name + ' -> ' + (e && e.stack ? e.stack.split('\n')[0] : e.message)); } }; }
function request(method, urlPath, body, token) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = {}; if (data) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(data); }
    if (token) h.Authorization = 'Bearer ' + token;
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers: h }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8'); let parsed = null; try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}
function multipartUpload(urlPath, fieldName, filename, content, token) {
  return new Promise((resolve, reject) => {
    const boundary = '----rp' + Date.now();
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const body = Buffer.concat([head, Buffer.from(content), tail]);
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'POST', headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': body.length,
      'Authorization': 'Bearer ' + token,
    } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8'); let parsed = null; try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject); req.write(body); req.end();
  });
}
async function makeUser(name, phone) {
  const uid = repo.db.genId();
  await repo.db.create('users', uid, { username: name, usernameLower: name.toLowerCase(), phone, walletBalance: 0, createdAt: new Date(), status: 'active', tokenVersion: 0 });
  return uid;
}

(async () => {
  await repo.db.create('admins', 'owner', { username: 'owner', displayName: 'Owner', passwordHash: bcrypt.hashSync('OwnerPass!2026', 8), role: 'owner', isOwner: true, disabled: false, tokenVersion: 0, createdAt: new Date() });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  ownerToken = (await request('POST', '/api/admin/login', { username: 'owner', password: 'OwnerPass!2026' })).body.token;

  const tests = [
    t('analyze-screenshot returns honest not_configured result and joined roster without publishing', async () => {
      const u1 = await makeUser('Alpha', '9000010001');
      const u2 = await makeUser('Bravo', '9000010002');
      const tid = await repo.createTournament({
        title: 'OCR TEST', game: 'Free Fire', entry_fee: 0, prize_pool: 0, per_kill: 10,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
        position_prizes: [{ position: 1, amount: 100 }],
      }, 'owner');
      await repo.joinTournament(tid, u1, 'AlphaIGN');
      await repo.joinTournament(tid, u2, 'BravoIGN');
      await repo.db.update('tournaments', String(tid), { status: 'ongoing', startTime: new Date(Date.now() - 3600000), ongoingAt: new Date(Date.now() - 3600000) });

      const fakePng = Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]); // not a real image; endpoint should still handle gracefully
      const res = await multipartUpload(`/api/admin/tournaments/${tid}/result/analyze-screenshot`, 'screenshot', 'result.png', fakePng, ownerToken);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.ocr.notConfigured, true);
      assert.strictEqual(res.body.ocr.ok, false);
      assert.match(String(res.body.ocr.error), /OCR engine not configured/);
      assert.ok(Array.isArray(res.body.roster));
      assert.strictEqual(res.body.roster.length, 2);
      assert.ok(res.body.roster.some((p) => p.inGameName === 'AlphaIGN'));
      assert.ok(Array.isArray(res.body.preview.matched));
      assert.ok(Array.isArray(res.body.preview.uncertain));
      assert.ok(Array.isArray(res.body.preview.unmatched));
      assert.ok(Array.isArray(res.body.preview.missingFromScreenshot));
      assert.strictEqual(res.body.preview.missingFromScreenshot.length, 2, 'no extraction means all joined players are missing from screenshot');

      // Ensure nothing was published/credited.
      const tdoc = await repo.getTournament(tid);
      assert.notStrictEqual(tdoc.status, 'result');
      assert.strictEqual(!!tdoc.resultDeclared, false);
    }),

    t('matching logic: exact, fuzzy, ambiguous, unregistered, missing players', async () => {
      const roster = [
        { userId: 'u1', username: 'Alpha', inGameName: 'ALPHA_FF' },
        { userId: 'u2', username: 'Bravo', inGameName: 'BRAVO99' },
        { userId: 'u3', username: 'Charlie', inGameName: 'CHARLIE' },
      ];
      const prizeMap = new Map([[1, 100]]);
      const rows = [
        { position: 1, name: 'ALPHA_FF', kills: 4, confidence: 0.9 }, // exact
        { position: 2, name: 'BRAV099', kills: 2, confidence: 0.7 }, // fuzzy/ocr typo
        { position: 3, name: 'StrangerX', kills: 1, confidence: 0.8 }, // unregistered
      ];
      const out = ocr.matchRowsToRoster(rows, roster, { perKill: 6, prizeMap });
      assert.strictEqual(out.matched.length, 2);
      const m1 = out.matched.find((m) => m.userId === 'u1');
      assert.ok(m1);
      assert.strictEqual(m1.suggested.kills, 4);
      assert.strictEqual(m1.suggested.position, 1);
      assert.strictEqual(m1.suggested.totalReward, 124); // 100 + 4*6
      const m2 = out.matched.find((m) => m.userId === 'u2');
      assert.ok(m2, 'BRAV099 should fuzzy-match BRAVO99');
      assert.strictEqual(out.unmatched.length, 1);
      assert.strictEqual(out.unmatched[0].screenshotName, 'StrangerX');
      assert.strictEqual(out.missingFromScreenshot.length, 1);
      assert.strictEqual(out.missingFromScreenshot[0].userId, 'u3');
    }),
  ];

  for (const fn of tests) await fn();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

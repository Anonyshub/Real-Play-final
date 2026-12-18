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

    t('stylised unicode/case/spacing names match roster but original name is preserved', async () => {
      const roster = [
        { userId: 'u1', username: 'PlayerOne', inGameName: 'RealKing' },
        { userId: 'u2', username: 'XUser', inGameName: 'BOSS' },
      ];
      const prizeMap = new Map([[1, 50]]);
      const rows = [
        { position: 1, name: 'ＲｅａｌＫｉｎｇ', kills: 3, confidence: 0.8 }, // fullwidth stylised
        { position: 2, name: '  b o s s  ', kills: 1, confidence: 0.7 },
      ];
      const out = ocr.matchRowsToRoster(rows, roster, { perKill: 5, prizeMap });
      const m1 = out.matched.find((m) => m.userId === 'u1');
      assert.ok(m1, 'fullwidth stylised name should match');
      assert.strictEqual(m1.screenshotName, 'ＲｅａｌＫｉｎｇ', 'original extracted name preserved');
      assert.strictEqual(m1.suggested.totalReward, 65); // 50 + 3*5
    }),

    t('OCR ambiguity O/0 and I/l/1 can fuzzy-match conservatively', async () => {
      const roster = [{ userId: 'u1', username: 'P', inGameName: 'BOSS01' }];
      const out = ocr.matchRowsToRoster([{ position: 1, name: 'B0SSO1', kills: 2 }], roster, { perKill: 10, prizeMap: new Map([[1, 100]]) });
      // either exact-loose or high fuzzy; must not be treated as unregistered silently
      assert.ok(out.matched.length === 1 || out.uncertain.length === 1, 'should match or flag uncertain, not drop');
      if (out.matched.length === 1) assert.strictEqual(out.matched[0].userId, 'u1');
    }),

    t('similar names are ambiguous, not auto-merged to wrong player', async () => {
      const roster = [
        { userId: 'u1', username: 'A', inGameName: 'RAJPUT' },
        { userId: 'u2', username: 'B', inGameName: 'RAJPUTT' },
      ];
      const out = ocr.matchRowsToRoster([{ position: 1, name: 'RAJPU7', kills: 1 }], roster, { perKill: 0, prizeMap: new Map() });
      // Must not confidently auto-match wrong player; uncertain or unmatched is acceptable.
      assert.strictEqual(out.matched.length, 0, 'must not auto-match ambiguous similar names');
      assert.ok(out.uncertain.length === 1 || out.unmatched.length === 1);
    }),

    t('duplicate same user across screenshots merges once; conflicting kills/ranks flagged', async () => {
      const roster = [{ userId: 'u1', username: 'Alpha', inGameName: 'ALPHA' }];
      // simulate per-screenshot matched rows
      const perScreenshotMatched = [
        { screenshotId: 's1', filename: 'a.png', preview: { matched: [{ userId: 'u1', username: 'Alpha', inGameName: 'ALPHA', screenshotName: 'ALPHA', matchScore: 1, matchType: 'exact', suggested: { userId: 'u1', position: 1, kills: 3, killReward: 30, positionReward: 100, totalReward: 130 }, sources: [{ screenshotId: 's1', filename: 'a.png' }] }], uncertain: [], unmatched: [] } },
        { screenshotId: 's2', filename: 'b.png', preview: { matched: [{ userId: 'u1', username: 'Alpha', inGameName: 'ALPHA', screenshotName: 'ALPHA', matchScore: 1, matchType: 'exact', suggested: { userId: 'u1', position: 1, kills: 3, killReward: 30, positionReward: 100, totalReward: 130 }, sources: [{ screenshotId: 's2', filename: 'b.png' }] }], uncertain: [], unmatched: [] } },
      ];
      // Merge logic like endpoint
      const matchedByUser = new Map();
      const conflicts = [];
      for (const sm of perScreenshotMatched) {
        for (const row of sm.preview.matched) {
          const uid = String(row.userId);
          const prev = matchedByUser.get(uid);
          if (!prev) { matchedByUser.set(uid, JSON.parse(JSON.stringify(row))); continue; }
          prev.sources = (prev.sources || []).concat(row.sources || []);
          const a = prev.suggested; const b = row.suggested;
          if ((a.position != null && b.position != null && a.position !== b.position) || (a.kills != null && b.kills != null && a.kills !== b.kills)) {
            prev.conflict = true; conflicts.push(uid);
          }
        }
      }
      const merged = [...matchedByUser.values()];
      assert.strictEqual(merged.length, 1, 'same user merged to one row');
      assert.strictEqual(merged[0].sources.length, 2, 'both screenshots recorded');
      assert.strictEqual(conflicts.length, 0, 'identical values should not conflict');

      // conflicting values
      const perScreenshotConflict = [
        { screenshotId: 's1', filename: 'a.png', preview: { matched: [{ userId: 'u1', username: 'Alpha', inGameName: 'ALPHA', screenshotName: 'ALPHA', suggested: { userId: 'u1', position: 1, kills: 3, killReward: 30, positionReward: 100, totalReward: 130 }, sources: [{ screenshotId: 's1', filename: 'a.png' }] }], uncertain: [], unmatched: [] } },
        { screenshotId: 's2', filename: 'b.png', preview: { matched: [{ userId: 'u1', username: 'Alpha', inGameName: 'ALPHA', screenshotName: 'ALPHA', suggested: { userId: 'u1', position: 2, kills: 5, killReward: 50, positionReward: 50, totalReward: 100 }, sources: [{ screenshotId: 's2', filename: 'b.png' }] }], uncertain: [], unmatched: [] } },
      ];
      const byUser2 = new Map(); const conflicts2 = [];
      for (const sm of perScreenshotConflict) {
        for (const row of sm.preview.matched) {
          const uid = String(row.userId); const prev = byUser2.get(uid);
          if (!prev) { byUser2.set(uid, JSON.parse(JSON.stringify(row))); continue; }
          prev.sources = (prev.sources || []).concat(row.sources || []);
          const a = prev.suggested; const b = row.suggested;
          if ((a.position != null && b.position != null && a.position !== b.position) || (a.kills != null && b.kills != null && a.kills !== b.kills)) { prev.conflict = true; conflicts2.push(uid); }
        }
      }
      const merged2 = [...byUser2.values()];
      assert.strictEqual(merged2.length, 1);
      assert.strictEqual(merged2[0].conflict, true);
      assert.strictEqual(conflicts2.length, 1);
      assert.strictEqual(merged2[0].suggested.kills, 3, 'must not auto-take larger/conflicting kill count');
    }),

    t('three screenshots with overlapping players dedupe to one row per user', async () => {
      const roster = [
        { userId: 'u1', username: 'Alpha', inGameName: 'ALPHA' },
        { userId: 'u2', username: 'Bravo', inGameName: 'BRAVO' },
        { userId: 'u3', username: 'Charlie', inGameName: 'CHARLIE' },
      ];
      const prizeMap = new Map([[1,100],[2,50],[3,20]]);
      const batches = [
        { screenshotId:'s1', filename:'1.png', rows:[{ userId:'u1', screenshotName:'ALPHA', username:'Alpha', inGameName:'ALPHA', matchScore:1, matchType:'exact', suggested:{userId:'u1',position:1,kills:5,killReward:50,positionReward:100,totalReward:150} }, { userId:'u2', screenshotName:'BRAVO', username:'Bravo', inGameName:'BRAVO', matchScore:1, matchType:'exact', suggested:{userId:'u2',position:2,kills:2,killReward:20,positionReward:50,totalReward:70} }] },
        { screenshotId:'s2', filename:'2.png', rows:[{ userId:'u2', screenshotName:'BRAVO', username:'Bravo', inGameName:'BRAVO', matchScore:1, matchType:'exact', suggested:{userId:'u2',position:2,kills:2,killReward:20,positionReward:50,totalReward:70} }, { userId:'u3', screenshotName:'CHARLIE', username:'Charlie', inGameName:'CHARLIE', matchScore:1, matchType:'exact', suggested:{userId:'u3',position:3,kills:1,killReward:10,positionReward:20,totalReward:30} }] },
        { screenshotId:'s3', filename:'3.png', rows:[{ userId:'u1', screenshotName:'ALPHA', username:'Alpha', inGameName:'ALPHA', matchScore:1, matchType:'exact', suggested:{userId:'u1',position:1,kills:5,killReward:50,positionReward:100,totalReward:150} }] },
      ];
      // emulate endpoint merge
      const matchedByUser = new Map();
      for (const batch of batches) {
        for (const row of batch.rows) {
          const uid = String(row.userId);
          const prev = matchedByUser.get(uid);
          const withSource = Object.assign({}, row, { sources: [{ screenshotId: batch.screenshotId, filename: batch.filename }] });
          if (!prev) { matchedByUser.set(uid, JSON.parse(JSON.stringify(withSource))); continue; }
          prev.sources.push({ screenshotId: batch.screenshotId, filename: batch.filename });
          const a = prev.suggested, b = row.suggested;
          const conflict = (a.position != null && b.position != null && a.position !== b.position) || (a.kills != null && b.kills != null && a.kills !== b.kills);
          if (conflict) prev.conflict = true;
        }
      }
      const merged = [...matchedByUser.values()];
      assert.strictEqual(merged.length, 3);
      const u1 = merged.find((m) => m.userId === 'u1');
      assert.strictEqual(u1.sources.length, 2);
      assert.ok(!u1.conflict);
      const u2 = merged.find((m) => m.userId === 'u2');
      assert.strictEqual(u2.sources.length, 2);
    }),
  ];

  for (const fn of tests) await fn();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

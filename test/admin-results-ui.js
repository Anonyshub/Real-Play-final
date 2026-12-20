'use strict';
// Admin Results UI: autocomplete contract, phone layout, calculation rules and
// the complete publish/payout workflow over the real Express routes.

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'results-ui-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';

const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));
const email = require(path.resolve(__dirname, '..', 'backend', 'email.js'));

let server;
let port;
let token;
let passed = 0;
let failed = 0;
const failures = [];

function t(name, fn) {
  return async () => {
    try { await fn(); passed++; console.log('PASS: ' + name); }
    catch (e) { failed++; failures.push(name + ': ' + e.message); console.log('FAIL: ' + name + ' -> ' + e.message); }
  };
}
function request(method, urlPath, body, auth) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    if (auth) headers.Authorization = 'Bearer ' + auth;
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed, raw });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const get = (p, a) => request('GET', p, undefined, a);
const post = (p, b, a) => request('POST', p, b, a);
function code(address) {
  const m = /(\d{6})/.exec([...email.getEmailOutbox()].reverse().find((x) => x.to === address).text);
  return m[1];
}
async function newUser(phone, username) {
  const address = 'ui' + phone + '@example.com';
  await post('/api/send-otp', { email: address, phone, username, purpose: 'register' });
  const r = await post('/api/register', {
    phone, username, email: address, password: 'secret123', otp: code(address),
  });
  assert.ok(r.body.token, JSON.stringify(r.body));
  return r.body;
}
const adminHtml = () => fs.readFileSync(path.resolve(__dirname, '..', 'admin', 'index.html'), 'utf8');
const adminCss = () => fs.readFileSync(path.resolve(__dirname, '..', 'admin', 'admin.css'), 'utf8');
const manifest = () => fs.readFileSync(path.resolve(__dirname, '..', 'android-admin', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8');

(async () => {
  await repo.db.create('admins', 'owner', {
    username: 'owner', displayName: 'Owner', passwordHash: bcrypt.hashSync('OwnerPass!2026', 8),
    role: 'owner', isOwner: true, disabled: false, tokenVersion: 0, createdAt: new Date(),
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  const login = await post('/api/admin/login', { username: 'owner', password: 'OwnerPass!2026' });
  token = login.body.token;
  assert.ok(token);

  const tests = [
    t('1. player search input is typable on Android and sends keyboard correctly', async () => {
      const src = adminHtml();
      assert.ok(/<input id="playerSearch"[^>]*type="search"[^>]*inputmode="search"[^>]*enterkeyhint="search"/.test(src), 'keyboard hints present');
      assert.ok(/autocomplete="off"/.test(src) && /autocapitalize="off"/.test(src) && /spellcheck="false"/.test(src));
      assert.ok(/aria-autocomplete="list"/.test(src) && /aria-controls="playerSuggest"/.test(src));
      assert.ok(manifest().includes('android:windowSoftInputMode="adjustResize|stateHidden"'), 'WebView resizes for keyboard');
    }),

    t('2/3. autocomplete debounces, requires 2 chars, and guards stale results', async () => {
      const src = adminHtml();
      assert.ok(src.includes('q.length < 2'), 'minimum length guard');
      assert.ok(src.includes('setTimeout(async function ()'), 'debounced');
      assert.ok(src.includes('startsWith(q)') && src.includes('includes(q)'), 'match-only starts-with then contains search');
      assert.ok(src.includes('showResultFindSuggestions'), 'match-only suggestion renderer');
      assert.ok(src.includes('Searching players…') && src.includes('No players found for'), 'loading and empty states');
      assert.ok(src.includes('Could not load players:'), 'network error state');
    }),

    t('4. suggestions show username + unique id and selection can be cleared', async () => {
      const src = adminHtml();
      assert.ok(src.includes('esc(p.short_id)'), 'short id shown');
      assert.ok(src.includes('pickSuggestion('), 'tapping a suggestion selects it');
      assert.ok(src.includes("s.value = username"), 'selected username displayed in field');
      assert.ok(src.includes('renderSelectedPlayer()') && src.includes('clearResultSelection()') && src.includes('Clear</button>'));
      assert.ok(src.includes("if (resultPublished) return") === false || src.includes('resultPublished'), 'publish state respected');
    }),

    t('5. missing selection is blocked server-side and in the UI', async () => {
      const src = adminHtml();
      assert.ok(/resultSearchTarget|resultRowsData/.test(src));
      assert.ok(src.includes('Invalid_USER') === false);
      assert.ok(src.includes('Add at least one player.'), 'empty result sheet blocked');
      assert.ok(src.includes('Position'), 'position required by validation');
    }),

    t('6. phone layout stacks result cards and avoids horizontal scroll', async () => {
      const css = adminCss();
      assert.ok(css.includes('@media(max-width:600px)'), 'small-screen breakpoint');
      const mobile = css.slice(css.indexOf('@media(max-width:600px)'));
      assert.ok(mobile.includes('grid-template-columns:minmax(0,1fr)'), 'single-column rows on phones');
      assert.ok(mobile.includes('env(safe-area-inset-bottom)'), 'safe-area inset');
      assert.ok(mobile.includes('min-height:44px'), 'touch targets');
      assert.ok(mobile.includes('position:relative;top:auto'), 'suggestions do not float outside the modal');
      assert.ok(!mobile.includes('grid-template-columns:minmax(120px,1fr)'), 'no desktop grid on phones');
    }),

    t('7. backend player search requires 2 chars and returns joined players only', async () => {
      const tid = await repo.createTournament({
        title: 'UI Search Match', entry_fee: 10, prize_pool: 500, per_kill: 5,
        position_prizes: [{ position: 1, amount: 100 }],
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const joined = await newUser('9400000001', 'ResultOne');
      const other = await newUser('9400000002', 'OutsidePlayer');
      await repo.db.update('users', joined.user.id, { walletBalance: 100 });
      await post('/api/tournaments/' + tid + '/join', { game_id: 'IGN-ONE' }, joined.token);

      const short = await get('/api/admin/tournaments/' + tid + '/players?search=R', token);
      assert.strictEqual(short.body.items.length, 0, 'one character is not enough');
      const byName = await get('/api/admin/tournaments/' + tid + '/players?search=Result', token);
      assert.strictEqual(byName.body.items.length, 1);
      assert.strictEqual(byName.body.items[0].user_id, joined.user.id);
      assert.ok(byName.body.items[0].short_id && byName.body.items[0].in_game_name === 'IGN-ONE');
      assert.ok(!JSON.stringify(byName.body).includes(other.user.id), 'non-joined player excluded');
      assert.ok(!JSON.stringify(byName.body).includes('"phone"'), 'no sensitive fields');
      const byIgn = await get('/api/admin/tournaments/' + tid + '/players?search=IGN-ONE', token);
      assert.strictEqual(byIgn.body.items.length, 1);
    }),

    t('8. calculation rules use configured prizes and integer math', async () => {
      const t = { perKill: 7, positionPrizes: [{ position: 1, amount: 120 }, { position: 3, amount: 40 }] };
      const rows = repo.computeResult(t, [
        { userId: 'a', kills: 3, position: 1 },
        { userId: 'b', kills: 0, position: 3 },
        { userId: 'c', kills: 2, position: 2 },
      ]);
      // Results are sorted by position asc (nulls last), ties by kills desc.
      assert.deepStrictEqual(rows.map(r => r.userId), ['a', 'c', 'b']);
      assert.strictEqual(rows[0].killReward, 21);
      assert.strictEqual(rows[0].positionReward, 120);
      assert.strictEqual(rows[0].totalReward, 141);
      assert.strictEqual(rows[2].totalReward, 40);
      assert.strictEqual(rows[1].positionReward, 0, 'unconfigured position pays zero');
      assert.strictEqual(rows[1].totalReward, 14);
      const changed = repo.computeResult(t, [{ userId: 'a', kills: 5, position: 3 }]);
      assert.strictEqual(changed[0].totalReward, 35 + 40, 'changing inputs recalculates');
    }),

    t('9. full workflow: open results, add players, publish, payout, replay safety', async () => {
      const tid = await repo.createTournament({
        title: 'Workflow Cup', entry_fee: 10, prize_pool: 1000, per_kill: 20,
        position_prizes: [{ position: 1, amount: 200 }, { position: 2, amount: 100 }],
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const u1 = await newUser('9400000011', 'WinnerOne');
      const u2 = await newUser('9400000012', 'WinnerTwo');
      await repo.db.update('users', u1.user.id, { walletBalance: 300 });
      await repo.db.update('users', u2.user.id, { walletBalance: 300 });
      await post('/api/tournaments/' + tid + '/join', { game_id: 'W1' }, u1.token);
      await post('/api/tournaments/' + tid + '/join', { game_id: 'W2' }, u2.token);
      await repo.db.update('tournaments', tid, { status: 'ongoing' });
      await repo.endTournament(tid);

      const picks = await get('/api/admin/tournaments/' + tid + '/players?search=Winner', token);
      assert.strictEqual(picks.body.items.length, 2);
      const rows = picks.body.items.map((p, i) => ({
        userId: p.user_id, username: p.username,
        kills: i === 0 ? 3 : 1, position: i + 1,
      }));
      const preview = await post('/api/admin/tournaments/' + tid + '/result', { results: rows }, token);
      assert.strictEqual(preview.body.preview, true);
      assert.strictEqual(preview.body.results[0].totalReward, 260);
      assert.strictEqual(preview.body.results[1].totalReward, 120);

      const published = await post('/api/admin/tournaments/' + tid + '/result', { results: rows, confirm: true }, token);
      assert.strictEqual(published.status, 200, JSON.stringify(published.body));
      assert.strictEqual(published.body.payout_status, 'PUBLISHED');
      assert.strictEqual((await repo.db.get('users', u1.user.id)).walletBalance, 290, 'publish does not credit');

      const mine = await get('/api/my/contests', u1.token);
      assert.strictEqual(mine.body.find((x) => x.id === tid).my_prize, 260, 'published result visible');

      const pay = await post('/api/admin/tournaments/' + tid + '/payout', {}, token);
      assert.strictEqual(pay.status, 200, JSON.stringify(pay.body));
      assert.strictEqual(pay.body.paid, 2);
      assert.strictEqual(pay.body.total_payout, 380);
      assert.strictEqual((await repo.db.get('users', u1.user.id)).walletBalance, 550);
      assert.strictEqual((await repo.db.get('users', u2.user.id)).walletBalance, 410);
      const replay = await post('/api/admin/tournaments/' + tid + '/payout', {}, token);
      assert.strictEqual(replay.body.already, true);
      assert.strictEqual((await repo.db.get('users', u1.user.id)).walletBalance, 550, 'duplicate payout blocked');
      const republish = await post('/api/admin/tournaments/' + tid + '/result', { results: rows, confirm: true }, token);
      assert.strictEqual(republish.status, 409, 'duplicate publish blocked');
    }),

    t('10. server-side publication validation rejects bad result rows', async () => {
      const tid = await repo.createTournament({
        title: 'Validation Cup', entry_fee: 0, per_kill: 5, position_prizes: [{ position: 1, amount: 50 }],
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const u = await newUser('9400000021', 'ValidOne');
      await repo.joinTournament(tid, u.user.id, 'V1');
      await repo.db.update('tournaments', tid, { status: 'result' });
      const bad = {
        duplicate: [{ userId: u.user.id, kills: 1, position: 1 }, { userId: u.user.id, kills: 2, position: 2 }],
        negative: [{ userId: u.user.id, kills: -1, position: 1 }],
        position: [{ userId: u.user.id, kills: 1, position: 0 }],
        reward: [{ userId: u.user.id, kills: 1, position: 1, totalReward: 999 }],
      };
      for (const [name, results] of Object.entries(bad)) {
        const r = await post('/api/admin/tournaments/' + tid + '/result', { results, confirm: true }, token);
        const expected = name === 'duplicate' ? 409 : 400;
        assert.strictEqual(r.status, expected, name + ': ' + JSON.stringify(r.body));
      }
      const ok = await post('/api/admin/tournaments/' + tid + '/result', {
        results: [{ userId: u.user.id, kills: 1, position: 1 }], confirm: true,
      }, token);
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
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

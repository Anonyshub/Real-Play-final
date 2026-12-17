'use strict';
// Contest Details screen contract, server clock offset, rules templates and
// phone-width layout assertions. No screenshots are produced.

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DATA_BACKEND = 'memory';
process.env.EMAIL_TRANSPORT = 'test';
process.env.JWT_SECRET = 'match-detail-test-secret';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';

const bcrypt = require('bcryptjs');
const { app, repo } = require(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'));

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
function get(p) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: p }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch (_) { body = raw; }
        resolve({ status: res.statusCode, body });
      });
    }).on('error', reject);
  });
}
const appSrc = () => fs.readFileSync(path.resolve(__dirname, '..', 'user-app', 'app.js'), 'utf8');
const cssSrc = () => fs.readFileSync(path.resolve(__dirname, '..', 'user-app', 'styles.css'), 'utf8');
const adminSrc = () => fs.readFileSync(path.resolve(__dirname, '..', 'admin', 'index.html'), 'utf8');

(async () => {
  await repo.db.create('admins', 'owner', {
    username: 'owner', displayName: 'Owner', passwordHash: bcrypt.hashSync('OwnerPass!2026', 8),
    role: 'owner', isOwner: true, disabled: false, tokenVersion: 0, createdAt: new Date(),
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;

  const tests = [
    t('server clock endpoint provides an offset source', async () => {
      const r = await get('/api/server-time');
      assert.strictEqual(r.status, 200);
      assert.ok(Number.isFinite(Number(r.body.now)));
      assert.ok(appSrc().includes("request('/api/server-time'"), 'detail screen fetches server clock');
      assert.ok(appSrc().includes('matchDetailOffset'), 'countdown uses server offset');
      assert.ok(!/Date\.now\(\)\s*\+\s*\d/.test(appSrc().slice(appSrc().indexOf('startDetailCountdown'))), 'no hardcoded offset');
    }),

    t('rank prizes are exposed and fall back to Winner', async () => {
      const gid = await repo.createGame({ title: 'Rules Game' });
      await repo.db.update('games', gid, { defaultRules: 'No teaming\nRespect opponents' });
      const tid = await repo.createTournament({
        title: 'Prize Match', game_id: gid, entry_fee: 20, prize_pool: 900, per_kill: 5,
        position_prizes: [{ position: 1, amount: 500 }, { position: 2, amount: 200 }],
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const r = await get('/api/tournaments/' + tid);
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(r.body.rank_prizes, [{ rank: 1, prize: 500 }, { rank: 2, prize: 200 }]);
      const t2 = await repo.createTournament({
        title: 'No Rank Match', game_id: gid, entry_fee: 0, prize_pool: 300, per_kill: 0,
        position_prizes: [], slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
      }, 'owner');
      const r2 = await get('/api/tournaments/' + t2);
      assert.ok(Array.isArray(r2.body.rank_prizes) && r2.body.rank_prizes.length === 0);
      const src = appSrc();
      assert.ok(src.includes('Winner'), 'Winner fallback present');
      assert.ok(src.includes('Per kill'), 'per-kill row present');
    }),

    t('global default rules template is stored and used by matches', async () => {
      const settings = await repo.getSettings();
      assert.ok(String(settings.defaultMatchRules || '').includes('Level 40+ IDs'), 'global default rules exist');
      const tid = await repo.createTournament({
        title: 'Default Rules Match', game: 'Free Fire', match_type: 'Solo', map: 'Bermuda',
        entry_fee: 0, prize_pool: 100, per_kill: 1,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
        use_default_rules: true,
      }, 'owner');
      const stored = await repo.db.get('tournaments', tid);
      assert.strictEqual(stored.useDefaultRules, true);
      assert.strictEqual(stored.rules, '', 'default-rules match stores template dynamically');
      const dto = repo.tournamentDto(stored, false);
      assert.ok(dto.rules.includes('Level 40+ IDs'), 'DTO resolves global default rules');
      const tid2 = await repo.createTournament({
        title: 'Custom Rules Match', game: 'Free Fire', match_type: 'Solo', map: 'Bermuda',
        entry_fee: 0, prize_pool: 100, per_kill: 1,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'upcoming',
        use_default_rules: false, rules: 'My custom rule',
      }, 'owner');
      const dto2 = repo.tournamentDto(await repo.db.get('tournaments', tid2), false);
      assert.strictEqual(dto2.rules, 'My custom rule');
      assert.strictEqual(dto2.use_default_rules, false);
      const src = adminSrc();
      assert.ok(src.includes('globalRulesText'), 'admin global rules editor');
      assert.ok(src.includes('saveGlobalRules'), 'admin global rules save');
      assert.ok(src.includes('fUseDefaultRules'), 'match default-rules toggle');
    }),

    t('rules render as escaped bullets, not HTML', () => {
      const src = appSrc();
      assert.ok(src.includes('rulesToBullets'), 'rules renderer exists');
      assert.ok(src.includes('rulesInline'), 'inline escaper exists');
      assert.ok(src.includes("esc(String(text || ''))"), 'each line is escaped');
      assert.ok(src.includes('rules-list'), 'bullet list rendered');
      assert.ok(!src.includes('innerHTML = text'), 'raw rules never injected');
    }),

    t('room details are gated and action states are complete', () => {
      const src = appSrc();
      assert.ok(src.includes('matchDetailJoined && fresh.room_visible && fresh.room_id'), 'joined + released gate');
      assert.ok(src.includes('Room details will be shared before the match'));
      for (const label of ['Join Now', 'Joined', 'Joining Full', 'Match Started', 'Match Cancelled', 'Result Published']) {
        assert.ok(src.includes(label), 'missing action state: ' + label);
      }
    }),

    t('results open outside the live lobby without a broken game route', async () => {
      const src = appSrc();
      assert.ok(src.includes("path === 'results'"), 'results route exists');
      assert.ok(src.includes('renderResultsDetail'), 'results renderer exists');
      assert.ok(src.includes('data-action="view-results"'), 'separate results action');
      assert.ok(!/data-to="game\/\$\{d\.match_id/.test(src), 'broken lobby-to-game result link removed');
      const tid = await repo.createTournament({
        title: 'Result Link Match', entry_fee: 0, prize_pool: 100, per_kill: 1,
        slots_total: 10, match_time: new Date(Date.now() + 3600000), status: 'result',
      }, 'owner');
      const r = await get('/api/tournaments/' + tid);
      assert.strictEqual(r.status, 200);
    }),

    t('admin socials are validated and exposed to the user app', async () => {
      const saved = await repo.updateSettings({
        socials: { youtube: 'https://youtube.com/@realplay', telegram: '@realplay', bad: 'not a url' },
      });
      assert.strictEqual(saved.socials.youtube, 'https://youtube.com/@realplay');
      assert.strictEqual(saved.socials.telegram, 'https://t.me/realplay');
      assert.ok(!saved.socials.bad, 'invalid link rejected');
      const src = appSrc();
      const admin = adminSrc();
      assert.ok(src.includes('socialRows()'), 'user app reads social links');
      assert.ok(src.includes('socialStripHtml()'), 'lobby shows social links');
      for (const name of ['YouTube', 'Instagram', 'Facebook', 'X', 'Telegram', 'WhatsApp', 'Discord', 'Website']) {
        assert.ok(src.includes(`label: '${name}'`), 'missing social: ' + name);
      }
      assert.ok(src.includes('Not available'), 'unconfigured socials shown as unavailable');
      assert.ok(src.includes('open-social') && src.includes('window.RPAndroid.openExternal'), 'social links open in dedicated external app');
      assert.ok(admin.includes('id="i-share"'), 'socials nav icon exists');
      assert.ok(admin.includes('tab-socials') && admin.includes('saveSocials()'), 'admin socials tab and save');
      assert.ok(!admin.includes('socials: !can('), 'socials tab is visible to admins');
    }),

    t('dashboard exposes total entry, payouts, profit and refunds', async () => {
      repo._statsCache = null;
      const s = await repo.adminStats();
      for (const key of ['totalEntry', 'totalPayouts', 'totalRefunds', 'profit']) {
        assert.ok(Number.isFinite(Number(s[key])), 'missing finance stat: ' + key);
      }
      assert.strictEqual(s.profit, s.totalEntry - s.totalPayouts - s.totalRefunds);
      const admin = adminSrc();
      for (const id of ['sEntryTotal', 'sPayoutsTotal', 'sProfit', 'sRefundsTotal']) {
        assert.ok(admin.includes('id="' + id + '"'), 'missing dashboard field: ' + id);
      }
      assert.ok(admin.includes('Payouts in total'), 'dashboard box heading');
      assert.ok(admin.includes('onclick="refreshCurrentTab()"'), 'top refresh button uses current-tab refresh');
      assert.ok(admin.includes('async function refreshCurrentTab()'), 'refresh helper exists');
      assert.ok(admin.includes('await switchTab(tab, { fromPop: true })'), 'refresh reloads active tab');
      assert.ok(admin.includes('await loadData()'), 'refresh reloads dashboard data');
      for (const key of ['entry', 'payouts', 'refunds', 'profit']) {
        assert.ok(admin.includes(`openFinance('${key}')`), 'finance box not clickable: ' + key);
        assert.ok(admin.includes(`openFinanceOverride('${key}')`), 'finance edit button missing: ' + key);
      }
      assert.ok(admin.includes('async function openFinance('), 'finance detail loader exists');
      assert.ok(admin.includes('saveFinanceOverride()'), 'manual amount saver exists');
    }),

    t('finance detail and manual override endpoints work', async () => {
      repo._statsCache = null;
      const detail = await repo.financeDetail('entry');
      assert.ok(Array.isArray(detail.items));
      assert.ok(Number.isFinite(Number(detail.total)));
      const override = await repo.setFinanceOverride('entry', 1234, 'Manual reconciliation test', 'owner');
      assert.strictEqual(Number(override.amount), 1234);
      repo._statsCache = null;
      const stats = await repo.adminStats();
      assert.strictEqual(stats.totalEntry, 1234, 'dashboard uses manual amount');
      const after = await repo.financeDetail('entry');
      assert.ok(after.override && Number(after.override.amount) === 1234);
      await repo.db.delete('financeOverrides', 'entry');
      repo._statsCache = null;
    }),

    t('image uploads allow files up to 15 MB', () => {
      const server = fs.readFileSync(path.resolve(__dirname, '..', 'backend', 'app-firestore.js'), 'utf8');
      const admin = adminSrc();
      assert.ok(server.includes('MAX_IMAGE_UPLOAD_MB = 15'), 'backend upload limit is 15 MB');
      assert.ok(server.includes('MAX_IMAGE_UPLOAD_BYTES'), 'backend uses shared limit constant');
      assert.ok(!/Image must be 3 MB/.test(server), 'old backend message removed');
      assert.ok(admin.includes('file.size > 15 * 1024 * 1024'), 'admin client limit is 15 MB');
      assert.ok(admin.includes('Image must be 15 MB or smaller.'), 'admin client message updated');
      assert.ok(admin.includes('clearCurrentImage'), 'clear current image helper exists');
      for (const id of ['fBanner', 'gImage', 'bImage']) {
        assert.ok(admin.includes(`data-url="${id}"`), 'missing delete current banner button for ' + id);
      }
    }),

    t('phone layout avoids horizontal overflow at 360 and 390', () => {
      const css = cssSrc();
      const src = appSrc();
      assert.ok(src.includes('view--match-detail'));
      assert.ok(css.includes('grid-template-columns:repeat(auto-fit,minmax(140px,1fr))'), 'info boxes wrap');
      assert.ok(css.includes('overflow-wrap:anywhere'), 'long text wraps');
      assert.ok(css.includes('aspect-ratio:3/2'), 'banner ratio');
      assert.ok(css.includes('position:sticky') && css.includes('env(safe-area-inset-bottom)'), 'sticky safe-area action');
      assert.ok(css.includes('progress__fill--hot'), 'red progress state');
      assert.ok(css.includes('@media(max-width:600px)') || css.includes('@media(max-width:640px)'), 'small-screen breakpoint');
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

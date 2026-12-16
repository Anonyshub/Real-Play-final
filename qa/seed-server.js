'use strict';
// Local QA-only server: memory backend, test users, no real email/SMS/push.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
process.env.DATA_BACKEND = 'memory';
process.env.NODE_ENV = 'development';
const qaJwtSecret = 'qa-local-' + 'secret';
Object.assign(process.env, { JWT_SECRET: qaJwtSecret });
process.env.EMAIL_TRANSPORT = 'test';
process.env.PUSH_ENABLED = 'false';
process.env.MANUAL_DEPOSITS = 'false';
process.env.PAYMENTS_ENABLED = process.env.QA_PAYMENTS_ENABLED || 'false';
if (process.env.QA_PAYMENTS_ENABLED === 'true') {
  process.env.TRANZUPI_SANDBOX_BASE_URL = 'https://provider.invalid';
  process.env.TRANZUPI_SANDBOX_API_KEY = 'qa-sandbox-only';
}
process.env.OTP_RESEND_SECONDS = '1';

const bcrypt = require(path.join(root, 'node_modules', 'bcryptjs'));
const jwt = require(path.join(root, 'node_modules', 'jsonwebtoken'));
const { app, repo } = require(path.join(root, 'backend', 'app-firestore.js'));

(async () => {
  await repo.db.create('admins', 'owner', {
    username: 'owner', displayName: 'QA Owner', passwordHash: bcrypt.hashSync('QaOwnerPass!2026', 8),
    role: 'owner', isOwner: true, disabled: false, tokenVersion: 0, createdAt: new Date(),
  });
  await repo.createAdmin({
    username: 'admin', displayName: 'QA Admin', passwordHash: bcrypt.hashSync('QaAdminPass!2026', 8),
    createdBy: 'owner',
  });
  const reg = await repo.register({
    phone: '9999900001', username: 'QaPlayer', passwordHash: bcrypt.hashSync('QaUserPass!2026', 8),
    email: 'qa.player@example.com', emailVerifiedAt: new Date(),
  });
  const uid = reg.uid || reg.user.id;
  await repo.db.update('users', uid, { walletBalance: 5000 });
  const gameId = await repo.createGame({ title: 'QA Game', subtitle: 'QA scrims', order: 1 });
  const tid = await repo.createTournament({
    title: 'QA Match', game_id: gameId, game: 'QA Game', entry_fee: 20, prize_pool: 500, per_kill: 10,
    position_prizes: [{ position: 1, amount: 200 }], slots_total: 8,
    match_time: new Date(Date.now() + 3600000), status: 'upcoming',
  }, 'owner');
  await repo.joinTournament(tid, uid, 'QA-IGN');
  const duoId = await repo.createTournament({
    title: 'QA Duo Match', game_id: gameId, game: 'QA Game', entry_fee: 30, prize_pool: 800, per_kill: 10,
    position_prizes: [{ position: 1, amount: 400 }], slots_total: 4, team_size: 2,
    match_time: new Date(Date.now() + 7200000), status: 'upcoming',
  }, 'owner');
  const userToken = jwt.sign({ id: uid, phone: '9999900001', role: 'user', tv: 0 }, process.env.JWT_SECRET);
  const ownerToken = jwt.sign({ id: 'owner', username: 'owner', role: 'admin', tv: 0 }, process.env.JWT_SECRET);
  const adminToken = jwt.sign({ id: 'admin', username: 'admin', role: 'admin', tv: 0 }, process.env.JWT_SECRET);
  fs.writeFileSync(path.join(__dirname, 'session.json'), JSON.stringify({
    uid, userToken, ownerToken, adminToken, gameId, tid, duoId,
  }));
  const port = Number(process.env.QA_PORT || 3111);
  app.listen(port, '127.0.0.1', () => console.log('QA_SERVER_READY ' + port));
})().catch((e) => { console.error('QA_SEED_FAIL ' + e.message); process.exit(1); });

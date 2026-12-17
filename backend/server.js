'use strict';
// Entry point. The legacy SQLite app is kept intact as the default/fallback
// while the Firestore backend is rolled out; select it with DATA_BACKEND.
//
//   DATA_BACKEND=sqlite     -> backend/legacy/sqlite-app.js  (default)
//   DATA_BACKEND=firestore  -> backend/app-firestore.js

const BACKEND = (process.env.DATA_BACKEND || 'sqlite').toLowerCase();

if (!['sqlite', 'firestore', 'memory'].includes(BACKEND)) {
  console.error(`[BOOT] Unknown DATA_BACKEND "${BACKEND}". Use sqlite, firestore or memory.`);
  process.exit(1);
}

const loaded = (BACKEND === 'firestore' || BACKEND === 'memory')
  ? require('./app-firestore')
  : require('./legacy/sqlite-app');

module.exports = Object.assign({}, loaded, { start });

function assertProductionConfig() {
  if ((process.env.NODE_ENV || '').toLowerCase() !== 'production') return;

  const secret = process.env.JWT_SECRET || '';
  if (!secret || secret.length < 16) {
    throw new Error('JWT_SECRET must be set to a unique value of at least 16 characters in production.');
  }
  if ((process.env.ADMIN_PASSWORD || '') === 'admin123') {
    throw new Error('Refusing to start: ADMIN_PASSWORD is the default "admin123". Set a strong password.');
  }
  if (String(process.env.OTP_DEBUG || '').toLowerCase() === 'true') {
    console.warn('[SECURITY WARNING] OTP_DEBUG=true in production: OTPs will be logged and returned by the API.');
  }
  if (BACKEND === 'firestore' && !process.env.FIREBASE_SERVICE_ACCOUNT && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    throw new Error('Firestore backend selected but no credentials: set FIREBASE_SERVICE_ACCOUNT (or GOOGLE_APPLICATION_CREDENTIALS).');
  }
}

async function start() {
  const PORT = process.env.PORT || 3000;

  assertProductionConfig();
  require('./payments').assertBootConfig();

  // Fail at boot with a clear message instead of serving 500s on every API
  // call when the service-account key was pasted incorrectly.
  if (BACKEND === 'firestore') {
    try {
      await loaded.repo.getSettings();
      console.log('[BOOT] Firestore connection OK.');
    } catch (e) {
      throw new Error(`Firestore connection failed: ${e.message || e}`);
    }
  }

  // Firestore has no init-db step, so the single admin is seeded on first boot
  // from ADMIN_USERNAME / ADMIN_PASSWORD, bcrypt-hashed, and only when the
  // admins collection is empty.
  if (BACKEND === 'firestore' || BACKEND === 'memory') {
    const { seedAdminIfConfigured } = require('./seed-admin');
    const result = await seedAdminIfConfigured(loaded.repo);
    if (result.created) {
      console.log(`[BOOT] Admin "${result.username}" seeded (bcrypt hash, first boot only).`);
    } else if (result.skipped) {
      console.log('[BOOT] Admin seed skipped: ADMIN_USERNAME/ADMIN_PASSWORD not both set.');
      if ((process.env.NODE_ENV || '').toLowerCase() === 'production') {
        console.warn('[SECURITY WARNING] No admin seed configured. If Firestore has no admin yet, nobody can log in.');
      }
    }
    if (typeof loaded.repo.seedContent === 'function') {
      try {
        await loaded.repo.seedContent();
        console.log('[BOOT] Games, banners and app settings ready (seeded only when empty).');
      } catch (e) {
        console.error('[BOOT] Content seed failed:', e.message);
      }
    }
  }

  // Automatic insufficient-player refunds and IDP-missing cancellations run on
  // the server so they work while players are offline and the admin app is closed.
  if (BACKEND !== 'sqlite' && loaded.repo) {
    const { startRefundScheduler } = require('./refund-scheduler');
    startRefundScheduler(loaded.repo, { deliverPush: loaded.deliverPush });
    console.log('[BOOT] Refund scheduler started.');
  }

  if (loaded.repo && typeof loaded.repo.backfillUserSearchFields === 'function') {
    const result = await loaded.repo.backfillUserSearchFields();
    console.log(`[BOOT] User search fields backfilled (${result.updated} of ${result.scanned}).`);
  }

  const app = loaded.app;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Real Play backend listening on http://localhost:${PORT} | data backend: ${BACKEND}`);
  });
}

if (require.main === module) {
  start().catch((e) => {
    console.error('[BOOT FAILED]', e.message);
    process.exit(1);
  });
}

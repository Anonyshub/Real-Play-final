'use strict';
// Convenience launcher: starts the Express app against Firestore.
// Credentials come from FIREBASE_SERVICE_ACCOUNT, GOOGLE_APPLICATION_CREDENTIALS,
// or the local, gitignored secrets/firebase-service-account.json.

const fs = require('fs');
const path = require('path');

process.env.DATA_BACKEND = 'firestore';

if (!process.env.FIREBASE_SERVICE_ACCOUNT && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  const local = path.join(__dirname, '..', 'secrets', 'firebase-service-account.json');
  if (fs.existsSync(local)) {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = local;
    console.log('[BOOT] Using local service account: secrets/firebase-service-account.json');
  }
}

require('./server').start().catch((e) => {
  console.error('[BOOT FAILED]', e.message);
  process.exit(1);
});

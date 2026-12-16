'use strict';
// ONE-TIME, MANUAL APPROVAL REQUIRED.
// Only run if you confirm old matches were saved by treating India time as UTC.
// Default is a dry run. Apply only with: node scripts/correct-match-times.js --apply
// Set GOOGLE_APPLICATION_CREDENTIALS before running. No secrets are stored here.

const { initializeApp, applicationDefault } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const SHIFT_MS = -(5 * 60 + 30) * 60 * 1000; // subtract 05:30 from local-as-UTC values
const apply = process.argv.includes('--apply');

initializeApp({ credential: applicationDefault() });
const db = getFirestore();

(async () => {
  const snap = await db.collection('tournaments').get();
  console.log(apply ? 'APPLY MODE' : 'DRY RUN');
  console.log('matches=' + snap.size + ' shiftMinutes=' + (SHIFT_MS / 60000));
  let changed = 0;
  for (const doc of snap.docs) {
    const data = doc.data();
    const start = data.startTime && typeof data.startTime.toDate === 'function' ? data.startTime.toDate() : null;
    if (!start) continue;
    const next = new Date(start.getTime() + SHIFT_MS);
    console.log(`${doc.id} | ${data.title || ''} | ${start.toISOString()} -> ${next.toISOString()}`);
    if (apply) {
      await doc.ref.update({ startTime: next });
      changed++;
    }
  }
  console.log(apply ? `applied=${changed}` : 'no data changed');
})().catch((e) => { console.error(e.message); process.exit(1); });

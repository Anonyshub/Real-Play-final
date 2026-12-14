'use strict';
// First-boot admin seeding for the Firestore backend. The password is hashed
// with bcrypt and never stored or logged in plaintext. Seeding only happens
// when the admins collection is empty, so an existing admin is never reset.

const bcrypt = require('bcryptjs');

function readSeed() {
  const username = String(process.env.ADMIN_USERNAME || '').trim();
  const password = String(process.env.ADMIN_PASSWORD || '');
  if (!username || !password) return null;
  if (password === 'admin123' && (process.env.NODE_ENV || '').toLowerCase() === 'production') {
    throw new Error('ADMIN_PASSWORD is the default "admin123"; refusing to seed it in production.');
  }
  if (password.length < 8) {
    throw new Error('ADMIN_PASSWORD must be at least 8 characters.');
  }
  return { username, password };
}

async function seedAdminIfConfigured(repo) {
  const seed = readSeed();
  if (!seed) return { skipped: true };
  const hash = bcrypt.hashSync(seed.password, 10);
  const r = await repo.ensureAdmin(seed.username, hash);
  return { created: !!r.created, username: r.username };
}

module.exports = { seedAdminIfConfigured, readSeed };

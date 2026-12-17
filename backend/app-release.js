'use strict';
// Single source of truth for release metadata. The website and both apps read
// this through backend endpoints; no HTML or APK URL is hardcoded in a client.
// Update versionCode/versionName here when a signed APK is published.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DOWNLOAD_DIR = path.join(__dirname, '..', 'downloads');

const RELEASES = {
  user: {
    app: 'user',
    name: 'REAL PLAY',
    versionCode: 9,
    versionName: '1.6.1',
    apkFile: 'RealPlay-User.apk',
    packageId: 'com.realplay.user',
    mandatory: false,
    notes: 'Reliable fresh app-shell loading (no stale cached match detail), global default match rules, and match-detail readability fixes.',
    releaseDate: '2026-12-17',
  },
  admin: {
    app: 'admin',
    name: 'REAL PLAY Admin',
    versionCode: 9,
    versionName: '1.7',
    apkFile: 'RealPlay-Admin.apk',
    packageId: 'com.realplay.admin',
    mandatory: false,
    notes: 'Fixed result player autocomplete, phone-friendly prize layout, and searchable specific-player notifications.',
    releaseDate: '2026-12-15',
  },
};

const _fileCache = new Map();

function assertValid(release) {
  if (!release || !Number.isInteger(release.versionCode) || release.versionCode <= 0) {
    throw new Error('Invalid release versionCode');
  }
  if (!release.versionName || typeof release.versionName !== 'string') {
    throw new Error('Invalid release versionName');
  }
  if (!release.packageId || !/^[A-Za-z0-9_.]+$/.test(release.packageId)) {
    throw new Error('Invalid release packageId');
  }
  if (!release.apkFile || release.apkFile !== path.basename(release.apkFile) || !/\.apk$/i.test(release.apkFile)) {
    throw new Error('Invalid release APK filename');
  }
  return true;
}

function apkMeta(release) {
  const file = path.join(DOWNLOAD_DIR, release.apkFile);
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return { apkAvailable: false, fileSize: null, sha256: null, releasedAt: null }; }
  if (!stat.isFile()) return { apkAvailable: false, fileSize: null, sha256: null, releasedAt: null };
  const key = file + '|' + stat.size + '|' + stat.mtimeMs;
  const hit = _fileCache.get(key);
  if (hit) return hit;
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const value = {
    apkAvailable: true,
    fileSize: stat.size,
    sha256,
    releasedAt: stat.mtime.toISOString(),
  };
  _fileCache.clear();
  _fileCache.set(key, value);
  return value;
}

function adminDownloadToken(secret, expiresInSeconds = 15 * 60) {
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const payload = `admin|${RELEASES.admin.apkFile}|${exp}`;
  const sig = crypto.createHmac('sha256', String(secret || '')).update(payload).digest('hex');
  return `${exp}.${sig}`;
}

function verifyAdminDownloadToken(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return false;
  const [exp, sig] = parts;
  if (!/^\d+$/.test(exp) || !/^[a-f0-9]{64}$/i.test(sig)) return false;
  if (Number(exp) < Math.floor(Date.now() / 1000)) return false;
  const payload = `admin|${RELEASES.admin.apkFile}|${exp}`;
  const expected = crypto.createHmac('sha256', String(secret || '')).update(payload).digest('hex');
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function meta(appName, { baseUrl = '', adminToken = null } = {}) {
  const release = RELEASES[appName];
  if (!release) return null;
  assertValid(release);
  const file = apkMeta(release);
  const suffix = appName === 'admin' && adminToken ? `?token=${encodeURIComponent(adminToken)}` : '';
  const apkUrl = file.apkAvailable && baseUrl
    ? `${baseUrl}/api/downloads/${release.apkFile}${suffix}`
    : (file.apkAvailable && appName === 'user' ? `/api/downloads/${release.apkFile}` : null);
  return {
    app: release.app,
    name: release.name,
    packageId: release.packageId,
    package_id: release.packageId,
    versionCode: release.versionCode,
    version_code: release.versionCode,
    versionName: release.versionName,
    version_name: release.versionName,
    notes: release.notes,
    mandatory: !!release.mandatory,
    releaseDate: release.releaseDate,
    release_date: release.releaseDate,
    apkFile: release.apkFile,
    apkUrl,
    apk_url: apkUrl,
    apkAvailable: file.apkAvailable,
    apkSize: file.fileSize,
    file_size: file.fileSize,
    sha256: file.sha256,
    releasedAt: file.releasedAt,
    valid: true,
  };
}

module.exports = {
  RELEASES,
  DOWNLOAD_DIR,
  meta,
  apkMeta,
  assertValid,
  adminDownloadToken,
  verifyAdminDownloadToken,
};

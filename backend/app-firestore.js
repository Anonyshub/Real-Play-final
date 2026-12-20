'use strict';
// Firestore-backed Express application. Route handlers only call repo methods;
// they never touch Firestore directly.

const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');

const { createRepo, RepoError } = require('./db');
const { can, isOwner, ADMIN_EDITABLE_SETTINGS } = require('./permissions');
const releases = require('./app-release');
const payments = require('./payments');
const push = require('./push');
const ocr = require('./ocr');
const email = require('./email');

const app = express();
const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';
// No hardcoded fallback: an unset JWT_SECRET gets a random per-process value
// (tokens then reset on restart). Production refuses to boot without a real one.
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const USER_TOKEN_TTL = process.env.USER_TOKEN_TTL || '7d';
const ADMIN_TOKEN_TTL = process.env.ADMIN_TOKEN_TTL || '12h';
// Manual UPI/screenshot/UTR deposits are off unless explicitly enabled.
// Razorpay (or another verification provider) will replace this flow later.
const MANUAL_DEPOSITS = /^(1|true|yes|on)$/i.test(String(process.env.MANUAL_DEPOSITS || ''));
const ALLOW_EMAIL_SKIP = /^(1|true|yes|on)$/i.test(String(process.env.ALLOW_EMAIL_SKIP || ''));
const OTP_RESEND_SECONDS = Math.max(0, Number(process.env.OTP_RESEND_SECONDS == null ? 60 : process.env.OTP_RESEND_SECONDS));
const MAX_IMAGE_UPLOAD_MB = 15;
const MAX_IMAGE_UPLOAD_BYTES = MAX_IMAGE_UPLOAD_MB * 1024 * 1024;

const rootDir = path.join(__dirname, '..');
const downloadDir = releases.DOWNLOAD_DIR;
const uploadDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const repo = createRepo();

// ---------------------------------------------------------------- middleware
app.set('trust proxy', 1);
app.use(cors());
// Raw body is required for HMAC verification. This path is parsed before the
// global JSON parser so the exact bytes remain available.
app.use('/api/payments/webhook', express.raw({ type: '*/*', limit: '1mb' }));
app.use(express.json({ limit: '1mb' }));

// Lightweight compression for text/json/css/js/svg (no extra dependency).
app.use((req, res, next) => {
  const accept = String(req.headers['accept-encoding'] || '');
  const enc = accept.includes('br') ? 'br' : (accept.includes('gzip') ? 'gzip' : null);
  if (!enc) return next();
  const _json = res.json.bind(res);
  const _send = res.send.bind(res);
  let done = false;
  const compress = (body, contentType) => {
    if (done) return;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    if (buf.length < 1024) {
      if (contentType) res.set('Content-Type', contentType);
      return _send(buf);
    }
    const zipped = enc === 'br' ? zlib.brotliCompressSync(buf) : zlib.gzipSync(buf);
    res.set('Content-Encoding', enc);
    res.set('Vary', 'Accept-Encoding');
    if (contentType) res.set('Content-Type', contentType);
    done = true;
    return _send(zipped);
  };
  res.json = (obj) => {
    const ct = 'application/json; charset=utf-8';
    return compress(JSON.stringify(obj), ct);
  };
  res.send = (body) => {
    if (done) return _send(body);
    const ct = String(res.get('Content-Type') || '');
    const isText = /json|text|javascript|css|svg|xml|html/.test(ct) || (typeof body === 'string' && /<|^\{|\[/.test(body.trim().slice(0,1)));
    if (!isText) return _send(body);
    return compress(body, ct || (typeof body === 'string' ? 'text/html; charset=utf-8' : undefined));
  };
  next();
});

// Balances, payments and live match state must never be served from a stale
// browser/WebView cache — a resumed payment reads the authoritative status.
app.use((req, res, next) => {
  if (/^\/api\/(my\/|payments|admin\/payments|admin\/pending-orders|tournaments\/[^/]+\/(joined|slots)|server-time)/.test(req.path)) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
  }
  next();
});

// Request log: method, path, status, duration and a short UA only.
app.use((req, res, next) => {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const ua = String(req.headers['user-agent'] || '-').slice(0, 40);
    console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${ms.toFixed(0)}ms ${ua}`);
  });
  next();
});

// The public website is APK-download only. The app shells stay available to
// installed Android WebViews (including older builds with the standard `wv`
// marker) but are not reachable from an ordinary browser.
function isAppWebView(req) {
  const ua = String(req.headers['user-agent'] || '');
  return /RealPlayAndroid/i.test(ua) ||
    /RealPlayDesktop/i.test(ua) ||
    /;\s*wv\)/i.test(ua) ||
    String(req.headers['x-realplay-app'] || '') === '1';
}
function appOnly(req, res, next) {
  if (!isAppWebView(req)) return res.status(404).type('text/plain').send('Not found');
  next();
}
function requestOrigin(req) {
  return `${req.protocol}://${req.get('host')}`;
}

app.get('/', (req, res) => res.sendFile(path.join(rootDir, 'index.html')));
app.get('/index.html', (req, res) => res.sendFile(path.join(rootDir, 'index.html')));
app.get(['/privacy', '/privacy.html'], (req, res) => res.sendFile(path.join(rootDir, 'privacy.html')));
const staticHeaders = (res, filePath) => {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html') {
    // Shell must be fresh so new versioned asset URLs are picked up.
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    return;
  }
  // JS/CSS/images/fonts: long cache; HTML references them with ?v=... so URLs change on release.
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
};
app.use('/site', express.static(path.join(rootDir, 'site'), { setHeaders: staticHeaders, etag: true, lastModified: true, maxAge: '7d' }));
app.use('/assets', express.static(path.join(rootDir, 'assets'), { setHeaders: staticHeaders, etag: true, lastModified: true, maxAge: '365d', immutable: true }));
app.use('/uploads', express.static(uploadDir, { etag: true, lastModified: true, maxAge: '7d' }));
app.use('/admin', appOnly, express.static(path.join(rootDir, 'admin'), { setHeaders: staticHeaders, etag: true, lastModified: true }));
app.use('/user', appOnly, express.static(path.join(rootDir, 'user-app'), { setHeaders: staticHeaders, etag: true, lastModified: true }));

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_UPLOAD_BYTES },
  fileFilter: (req, file, cb) => {
    if (!/^image\/(jpeg|png|webp)$/.test(file.mimetype)) {
      return cb(new Error('Use a JPEG, PNG or WebP image.'));
    }
    cb(null, true);
  },
});

function imageKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

// Cloudinary when configured; local disk fallback keeps admin uploads working
// in development. The API response always states which storage was used.
async function storeImage(file) {
  const kind = imageKind(file.buffer);
  if (!kind) throw new Error('That file is not a valid image.');

  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  const key = process.env.CLOUDINARY_API_KEY;
  const secret = process.env.CLOUDINARY_API_SECRET;
  if (cloud && key && secret) {
    const timestamp = Math.floor(Date.now() / 1000);
    const folder = 'realplay';
    const signature = crypto.createHash('sha1')
      .update(`folder=${folder}&timestamp=${timestamp}${secret}`)
      .digest('hex');
    const form = new FormData();
    form.append('file', new Blob([file.buffer], { type: file.mimetype }), `upload.${kind}`);
    form.append('api_key', key);
    form.append('timestamp', String(timestamp));
    form.append('folder', folder);
    form.append('signature', signature);
    const r = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/image/upload`, { method: 'POST', body: form });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.secure_url) {
      throw new Error(j.error && j.error.message ? j.error.message : 'Cloudinary upload failed.');
    }
    return { url: j.secure_url, storage: 'cloudinary' };
  }

  if (NODE_ENV === 'production') {
    throw new Error('Image hosting is not configured. Add Cloudinary credentials to the server environment.');
  }

  const name = `img_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${kind}`;
  fs.writeFileSync(path.join(uploadDir, name), file.buffer);
  return { url: `/uploads/${name}`, storage: 'local' };
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.jpg';
    cb(null, `pay_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only images allowed'));
  },
});

async function auth(req, res, next) {
  const h = req.headers.authorization;
  if (!h) return res.status(401).json({ error: 'No token' });
  let decoded;
  try {
    decoded = jwt.verify(h.replace('Bearer ', ''), JWT_SECRET);
  } catch (e) {
    return res.status(401).json({ error: e.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token' });
  }
  if (decoded.role !== 'user') return res.status(401).json({ error: 'Invalid token' });
  let user;
  try {
    user = await repo.findUserById(decoded.id);
  } catch (e) {
    console.error('[AUTH] storage error:', e.message);
    return res.status(500).json({ error: 'Database error' });
  }
  if (!user) return res.status(401).json({ error: 'Account not found. Please log in again.' });
  if (Number(decoded.tv || 0) !== Number(user.tokenVersion || 0)) {
    return res.status(401).json({ error: 'Session expired. Please log in again.', code: 'SESSION_REVOKED' });
  }
  if (user.status === 'locked') {
    return res.status(403).json({ error: 'This account is locked. Contact support.', code: 'ACCOUNT_LOCKED' });
  }
  req.user = decoded;
  req.userDoc = user;
  next();
}

async function adminAuth(req, res, next) {
  const h = req.headers.authorization;
  if (!h) return res.status(401).json({ error: 'No token' });
  let decoded;
  try {
    decoded = jwt.verify(h.replace('Bearer ', ''), JWT_SECRET);
  } catch (e) {
    return res.status(401).json({ error: e.name === 'TokenExpiredError' ? 'Admin token expired' : 'Admin token required' });
  }
  if (decoded.role !== 'admin') return res.status(401).json({ error: 'Admin token required' });
  let admin;
  try {
    admin = await repo.findAdmin(decoded.username);
  } catch (e) {
    console.error('[ADMIN AUTH] storage error:', e.message);
    return res.status(500).json({ error: 'Database error' });
  }
  if (!admin) return res.status(401).json({ error: 'Admin account not found', code: 'ADMIN_REMOVED' });
  if (admin.disabled) return res.status(401).json({ error: 'This admin account is disabled', code: 'ADMIN_DISABLED' });
  if (Number(decoded.tv || 0) !== Number(admin.tokenVersion || 0)) {
    return res.status(401).json({ error: 'Admin session expired. Please sign in again.', code: 'SESSION_REVOKED' });
  }
  const owner = isOwner(admin);
  req.admin = {
    id: admin.id,
    username: admin.username || admin.id,
    role: owner ? 'owner' : 'admin',
    isOwner: owner,
    doc: admin,
  };
  next();
}

// Server-side permission gate. Hiding a button is never the only defence.
function requirePerm(name) {
  return (req, res, next) => {
    if (!can(req.admin && (req.admin.doc || req.admin), name)) {
      return res.status(403).json({
        error: 'You do not have permission for this action.',
        code: 'FORBIDDEN',
        permission: name,
      });
    }
    next();
  };
}

// Admin login lockout: 5 failures in a row locks that username+IP for 10 min.
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 10 * 60 * 1000;
const loginFails = new Map();

function loginKey(req, username) {
  return String(username || '').toLowerCase() + '|' + String(req.ip || '');
}
function loginLockedFor(key) {
  const row = loginFails.get(key);
  if (!row) return 0;
  if (row.lockedUntil && row.lockedUntil > Date.now()) return row.lockedUntil - Date.now();
  return 0;
}
function noteLoginFailure(key) {
  const now = Date.now();
  const row = loginFails.get(key) || { count: 0, lockedUntil: 0 };
  row.count += 1;
  if (row.count >= LOGIN_MAX_FAILS) {
    row.lockedUntil = now + LOGIN_LOCK_MS;
    row.count = 0;
  }
  loginFails.set(key, row);
  return row;
}
function clearLoginFailures(key) {
  loginFails.delete(key);
}
function optionalUserId(req) {
  const h = req.headers.authorization;
  if (!h) return null;
  try { return jwt.verify(h.replace('Bearer ', ''), JWT_SECRET).id; } catch (e) { return null; }
}

function fail(res, e) {
  if (e instanceof RepoError) {
    const payload = { error: e.message, code: e.code };
    if (e.extra) Object.assign(payload, e.extra);
    return res.status(e.status).json(payload);
  }
  if (e instanceof email.EmailError) {
    return res.status(e.status || 502).json({ error: e.message, code: e.code });
  }
  console.error('[ERROR]', e && e.message);
  return res.status(500).json({ error: 'Database error' });
}
const h = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => fail(res, e));

const genOTP = () => String(crypto.randomInt(100000, 1000000));
const INDIAN_MOBILE = /^[6-9]\d{9}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function signUserToken(user) {
  return jwt.sign({
    id: user.id, phone: user.phone, role: 'user', tv: Number(user.tokenVersion || 0),
  }, JWT_SECRET, { expiresIn: USER_TOKEN_TTL });
}

function publicUser(user) {
  return {
    id: user.id,
    phone: user.phone,
    username: user.username,
    email: user.email || null,
    email_verified: !!user.emailVerifiedAt,
    must_add_email: !user.email || !user.emailVerifiedAt,
    email_verified_at: user.emailVerifiedAt ? new Date(user.emailVerifiedAt).toISOString() : null,
    wallet_balance: Number(user.walletBalance || 0),
    referral_code: user.referralCode || null,
    must_change_password: !!user.mustChangePassword,
    status: user.status === 'locked' ? 'locked' : 'active',
    allow_email_skip: ALLOW_EMAIL_SKIP,
  };
}

async function enforceRateLimit(key, limit, windowMs) {
  const r = await repo.consumeRateLimit(key, limit, windowMs);
  if (!r.allowed) {
    throw new RepoError('RATE_LIMITED', 'Too many attempts. Try again later.', 429, {
      retry_after_seconds: r.retryAfter,
    });
  }
}

// Creates the code, stores only its hash, then emails the plain code. A failed
// hand-off to the provider revokes the code so the player can retry at once
// instead of staring at a dead countdown. Nothing here returns or logs the code.
async function sendEmailOtp({ address, purpose, uid = null }) {
  const key = email.normalizeEmail(address);
  const code = genOTP();
  await repo.issueOtp({ channel: 'email', identifier: key, purpose, code, uid });
  try {
    const minutes = Math.max(1, Number(process.env.OTP_TTL_MINUTES || 5));
    await email.sendEmail(Object.assign({ to: key }, email.otpEmail({ code, minutes })));
  } catch (e) {
    await repo.revokeOtp(key, purpose).catch(() => {});
    throw e;
  }
  if (uid) await repo.noteOtpRequest(uid);
  return { email: key };
}


function generatePassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(10);
  let out = '';
  for (let i = 0; i < 10; i++) out += alphabet[bytes[i] % alphabet.length];
  return out + '@' + crypto.randomInt(10, 99);
}

// Sends a push for a set of user ids. Never throws: the notification doc is
// updated with sent/failed counts, and invalid tokens are pruned.
async function deliverPush(uids, payload, notificationId) {
  const result = { sent: 0, failed: 0 };
  try {
    const tokens = await repo.tokensForUsers(uids, false);
    if (!tokens.length) {
      if (notificationId) await repo.touchNotification(notificationId, { pushStatus: 'no_tokens', sentCount: 0, failCount: 0 });
      return Object.assign(result, { noTokens: true });
    }
    const res = await push.sendToTokens(tokens.map((t) => t.token), payload);
    result.sent = res.sent;
    result.failed = res.failed;
    if (res.invalid && res.invalid.length) {
      const byUid = new Map();
      for (const t of tokens) {
        if (!res.invalid.includes(t.token)) continue;
        if (!byUid.has(t.uid)) byUid.set(t.uid, []);
        byUid.get(t.uid).push(t.token);
      }
      for (const [uid, toks] of byUid) await repo.removeFcmTokens(uid, toks, false);
    }
    if (notificationId) {
      await repo.touchNotification(notificationId, {
        sentCount: res.sent,
        failCount: res.failed,
        pushStatus: res.skipped ? 'skipped' : 'sent',
      });
    }
  } catch (e) {
    console.error('[PUSH] deliver failed:', e.message);
    if (notificationId) {
      try { await repo.touchNotification(notificationId, { pushStatus: 'failed' }); } catch (_) { /* best effort */ }
    }
  }
  return result;
}

async function deliverTopic(topic, payload, notificationId) {
  try {
    const res = await push.sendToTopic(topic, payload);
    if (notificationId) {
      await repo.touchNotification(notificationId, {
        sentCount: res.sent,
        failCount: res.failed,
        pushStatus: res.skipped ? 'skipped' : 'sent',
      });
    }
    return res;
  } catch (e) {
    console.error('[PUSH] topic failed:', e.message);
    return { sent: 0, failed: 0, error: true };
  }
}

function webhookAllowed(req) {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) return { ok: false, status: 503, message: 'Webhook not configured (WEBHOOK_SECRET unset)' };
  const given = String(req.headers['x-webhook-secret'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return { ok: false, status: 401, message: 'Unauthorized' };
  return crypto.timingSafeEqual(a, b) ? { ok: true } : { ok: false, status: 401, message: 'Unauthorized' };
}

function requireManualDeposits(req, res, next) {
  if (MANUAL_DEPOSITS) return next();
  return res.status(503).json({
    error: 'Deposits are not available yet. Add money is coming soon.',
    code: 'DEPOSITS_OFF',
  });
}

async function settingsPayload() {
  const settings = await repo.getSettings();
  const pay = payments.publicConfig();
  return Object.assign({}, settings, {
    features: {
      manualDeposits: MANUAL_DEPOSITS,
      paymentsEnabled: pay.enabled,
      paymentsAvailable: pay.available,
      paymentsTestMode: pay.testMode,
      paymentAmounts: pay.amounts,
      paymentMinAmount: pay.minAmount,
      paymentMaxAmount: pay.maxAmount,
      paymentFee: pay.fee,
    },
  });
}

// -------------------------------------------------------------------- health
app.get('/api/ping', (req, res) => {
  sweepPendingPayments().catch(() => {}); // throttled, never blocks readiness
  res.json({ ok: true, ping: true, time: new Date().toISOString() });
});
const APP_BUILD = String(process.env.APP_BUILD || '20261220b').slice(0, 20);
const COMMIT_ID = String(process.env.RENDER_GIT_COMMIT || process.env.BUILD_ID || 'dev').slice(0, 12);
app.get('/api/health', (req, res) => res.json({ ok: true, build: APP_BUILD, commit: COMMIT_ID, backend: repo.backendName, manualDeposits: MANUAL_DEPOSITS, time: new Date().toISOString() }));

// Public server clock used only to offset countdown timers; no user data.
app.get('/api/server-time', (req, res) => res.json({ now: Date.now(), iso: new Date().toISOString() }));

// ---------------------------------------------------------- games / banners
app.get('/api/games', h(async (req, res) => {
  res.json(await repo.listGames({ includeInactive: false }));
}));

app.get('/api/banners', h(async (req, res) => {
  res.json(await repo.listBanners({ includeInactive: false }));
}));

app.get('/api/games/:id/tournaments', h(async (req, res) => {
  const status = req.query.status;
  if (!['upcoming', 'ongoing', 'resulted', 'result'].includes(String(status || 'upcoming'))) {
    return res.status(400).json({ error: 'Unknown match status' });
  }
  const uid = optionalUserId(req);
  res.json(await repo.listGameTournaments(req.params.id, status || 'upcoming', {
    limit: Math.min(Number(req.query.limit) || 10, 20),
    cursor: req.query.cursor || null,
    uid,
  }));
}));

// ---------------------------------------------------------------------- auth
// Registration is email-first: a code goes to the address, and the account is
// only written after that code verifies. Errors are explicit here on purpose —
// a player needs to know whether the phone, username or email is taken.
app.post('/api/send-otp', h(async (req, res) => {
  const body = req.body || {};
  const purpose = String(body.purpose || 'register');
  if (purpose !== 'register') {
    return res.status(400).json({ error: 'Unsupported verification purpose', code: 'INVALID_PURPOSE' });
  }
  const addr = email.normalizeEmail(body.email);
  if (!email.isValidEmail(addr)) {
    return res.status(400).json({ error: 'Enter a valid email address', code: 'INVALID_EMAIL' });
  }
  const phone = String(body.phone || '').trim();
  const username = String(body.username || '').trim();
  if (phone && !INDIAN_MOBILE.test(phone)) {
    return res.status(400).json({ error: 'Enter a valid 10-digit mobile number', code: 'INVALID_PHONE' });
  }
  if (username && (username.length < 3 || username.length > 24)) {
    return res.status(400).json({ error: 'Username must be 3-24 characters', code: 'INVALID_USERNAME' });
  }
  if (await repo.findUserByEmail(addr)) {
    return res.status(409).json({ error: 'This email is already registered', code: 'EMAIL_EXISTS' });
  }
  if (phone && await repo.db.get('phoneIndex', phone)) {
    return res.status(409).json({ error: 'Phone already registered', code: 'PHONE_EXISTS' });
  }
  if (username && await repo.db.get('usernameIndex', username.toLowerCase())) {
    return res.status(409).json({ error: 'Username already taken', code: 'USERNAME_EXISTS' });
  }
  await enforceRateLimit('otp:ip:' + String(req.ip || ''), 60, 60 * 60 * 1000);
  await sendEmailOtp({ address: addr, purpose: 'register' });
  res.json({
    success: true,
    message: 'We sent a 6-digit code to your email. Check your spam folder too.',
    resend_after_seconds: OTP_RESEND_SECONDS,
  });
}));

app.post('/api/verify-otp', h(async (req, res) => {
  const body = req.body || {};
  const addr = email.normalizeEmail(body.email);
  if (!email.isValidEmail(addr)) {
    return res.status(400).json({ error: 'Enter a valid email address', code: 'INVALID_EMAIL' });
  }
  const purpose = String(body.purpose || 'register');
  if (purpose !== 'register') {
    return res.status(400).json({ error: 'Unsupported verification purpose', code: 'INVALID_PURPOSE' });
  }
  const v = await repo.verifyOtpCode({
    identifier: addr, purpose, code: String(body.otp || '').trim(),
  });
  if (!v.ok) {
    const message = v.reason === 'expired'
      ? 'That code has expired. Request a new one.'
      : v.reason === 'too_many'
        ? 'Too many wrong attempts. Request a new code.'
        : 'Invalid code. Check the 6 digits and try again.';
    return res.status(400).json({ error: message, code: 'OTP_INVALID', attempts_left: v.attemptsLeft });
  }
  res.json({ success: true, verified: true });
}));

app.post('/api/register', h(async (req, res) => {
  const body = req.body || {};
  const phone = String(body.phone || '').trim();
  const username = String(body.username || '').trim();
  const addr = email.normalizeEmail(body.email);
  const password = String(body.password || '');
  const otp = String(body.otp || '').trim();

  if (!INDIAN_MOBILE.test(phone)) {
    return res.status(400).json({ error: 'Enter a valid 10-digit mobile number', code: 'INVALID_PHONE' });
  }
  if (username.length < 3 || username.length > 24) {
    return res.status(400).json({ error: 'Username must be 3-24 characters', code: 'INVALID_USERNAME' });
  }
  if (!email.isValidEmail(addr)) {
    return res.status(400).json({ error: 'Enter a valid email address', code: 'INVALID_EMAIL' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters', code: 'WEAK_PASSWORD' });
  }
  if (!otp) return res.status(400).json({ error: 'Enter the 6-digit code sent to your email.', code: 'OTP_REQUIRED' });
  if (await repo.findUserByEmail(addr)) {
    return res.status(409).json({ error: 'This email is already registered', code: 'EMAIL_EXISTS' });
  }

  const v = await repo.verifyOtpCode({ identifier: addr, purpose: 'register', code: otp });
  if (!v.ok) {
    const message = v.reason === 'expired'
      ? 'That code has expired. Request a new one.'
      : v.reason === 'too_many'
        ? 'Too many wrong attempts. Request a new code.'
        : 'Invalid code. Check the 6 digits and try again.';
    return res.status(400).json({ error: message, code: 'OTP_INVALID', attempts_left: v.attemptsLeft });
  }

  try {
    const created = await repo.register({
      phone,
      username,
      email: addr,
      emailVerifiedAt: new Date(),
      passwordHash: bcrypt.hashSync(password, 8),
      referralCode: body.referral_code || null,
      otpRequestedAt: v.sentAt,
      otpRequestCount: v.requestCount,
    });
    const user = await repo.findUserById(created.uid);
    res.json({ token: signUserToken(user), user: publicUser(user) });
  } catch (e) {
    if (e instanceof RepoError && e.code === 'PHONE_EXISTS') {
      return res.status(409).json({ error: 'Phone already registered', code: 'PHONE_EXISTS' });
    }
    if (e instanceof RepoError && e.code === 'EMAIL_EXISTS') {
      return res.status(409).json({ error: 'This email is already registered', code: 'EMAIL_EXISTS' });
    }
    if (e instanceof RepoError && e.code === 'USERNAME_EXISTS') {
      return res.status(409).json({ error: 'Username already taken', code: 'USERNAME_EXISTS' });
    }
    throw e;
  }
}));

// Neutral by design: the response never says whether the phone exists, whether
// it has an email, or whether the supplied email matches. The real work only
// happens when every detail lines up, and even then the wording is identical.
app.post('/api/forgot-password', h(async (req, res) => {
  const started = Date.now();
  const body = req.body || {};
  const addr = email.normalizeEmail(body.email);
  const phone = String(body.phone || '').trim();
  const username = String(body.username || '').trim();
  const neutral = {
    success: true,
    message: 'If those details match an account, we sent a code to its email. Check your spam folder. If you no longer have access to that email, contact support to reset your password.',
  };
  const finish = async () => {
    await sleep(Math.max(0, 650 - (Date.now() - started)));
    return res.json(neutral);
  };
  if (!email.isValidEmail(addr) || (!phone && !username)) return finish();
  if (phone && !INDIAN_MOBILE.test(phone)) return finish();

  await enforceRateLimit('forgot:ip:' + String(req.ip || ''), 10, 60 * 60 * 1000);
  await enforceRateLimit(phone ? 'forgot:phone:' + phone : 'forgot:user:' + username.toLowerCase(), 5, 60 * 60 * 1000);
  await enforceRateLimit('forgot:email:' + addr, 5, 60 * 60 * 1000);

  const user = phone ? await repo.findUserByPhone(phone) : await repo.findUserByUsername(username);
  const matches = !!user && email.normalizeEmail(user.email) === addr;
  if (matches && user.status === 'locked') {
    return res.status(403).json({ error: 'This account is locked. Contact support.', code: 'ACCOUNT_LOCKED' });
  }
  if (matches && user.emailVerifiedAt) {
    await sendEmailOtp({ address: addr, purpose: 'reset', uid: user.id });
  }
  return finish();
}));

// Proves ownership of the inbox and hands back a single-use reset token. The
// token is stored only as a hash; the response is the one and only time it is
// visible.
app.post('/api/verify-reset-otp', h(async (req, res) => {
  const body = req.body || {};
  const addr = email.normalizeEmail(body.email);
  const phone = String(body.phone || '').trim();
  const username = String(body.username || '').trim();
  const generic = { error: 'Invalid or expired code. Request a new one.', code: 'OTP_INVALID' };
  if (!email.isValidEmail(addr) || (!phone && !username)) return res.status(400).json(generic);
  const user = phone ? await repo.findUserByPhone(phone) : await repo.findUserByUsername(username);
  if (!user || !user.emailVerifiedAt || email.normalizeEmail(user.email) !== addr) {
    return res.status(400).json(generic);
  }
  if (user.status === 'locked') {
    return res.status(403).json({ error: 'This account is locked. Contact support.', code: 'ACCOUNT_LOCKED' });
  }
  const v = await repo.verifyOtpCode({
    identifier: addr, purpose: 'reset', code: String(body.otp || '').trim(), uid: user.id,
  });
  if (!v.ok) {
    return res.status(400).json(v.reason === 'too_many'
      ? { error: 'Too many wrong attempts. Request a new code.', code: 'OTP_INVALID' }
      : generic);
  }
  const reset = await repo.createResetToken(user.id);
  res.json({ success: true, reset_token: reset.token, expires_at: reset.expiresAt.toISOString() });
}));

app.post('/api/reset-password', h(async (req, res) => {
  const body = req.body || {};
  const resetToken = String(body.reset_token || body.token || '');
  const newPassword = String(body.new_password || '');
  if (!resetToken) return res.status(400).json({ error: 'Reset token required', code: 'RESET_TOKEN_REQUIRED' });
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters', code: 'WEAK_PASSWORD' });
  }
  const r = await repo.resetPasswordWithToken(resetToken, bcrypt.hashSync(newPassword, 8));
  if (r.email) {
    email.sendEmail(Object.assign({ to: r.email }, email.passwordChangedEmail()))
      .catch((e) => console.error('[EMAIL] password notice failed:', e.message));
  }
  res.json({ success: true, message: 'Password reset. Log in with your new password.' });
}));


app.post('/api/login', h(async (req, res) => {
  const { phone, password } = req.body || {};
  const user = await repo.findUserByPhone(String(phone));
  if (!user || !user.passwordHash || !bcrypt.compareSync(String(password || ''), user.passwordHash)) {
    return res.json({ error: 'Invalid credentials' });
  }
  if (user.status === 'locked') {
    return res.json({ error: 'This account is locked. Contact support.', code: 'ACCOUNT_LOCKED' });
  }
  if (user.banned) {
    return res.json({ error: 'Your account is banned. Reason: ' + (user.banReason || 'Violation of fair play') + ' Contact support.' });
  }
  const tv = Number(user.tokenVersion || 0);
  const token = jwt.sign({ id: user.id, phone: user.phone, role: 'user', tv }, JWT_SECRET, { expiresIn: USER_TOKEN_TTL });
  try { await repo.recordUserLogin(user.id); } catch (e) { console.error('[LOGIN] lastLogin update failed:', e.message); }
  res.json({
    token,
    user: publicUser(user),
  });
}));

app.post('/api/admin/login', h(async (req, res) => {
  const { username, password } = req.body || {};
  const key = loginKey(req, username);
  const wait = loginLockedFor(key);
  if (wait > 0) {
    return res.status(429).json({
      error: `Too many failed attempts. Try again in ${Math.ceil(wait / 60000)} minute(s).`,
      code: 'LOCKED_OUT',
      retry_after_seconds: Math.ceil(wait / 1000),
    });
  }
  let admin;
  try {
    admin = await repo.findAdmin(String(username || ''));
  } catch (e) {
    console.error('[ADMIN LOGIN] storage error:', e.message);
    return res.status(500).json({ error: 'Database error' });
  }
  const ok = !!admin && !!admin.passwordHash && bcrypt.compareSync(String(password || ''), admin.passwordHash);
  if (!ok) {
    noteLoginFailure(key);
    try {
      await repo.audit('unknown', 'admin_login_failed', 'admin', String(username || '').toLowerCase(), {
        username: String(username || '').slice(0, 40), ip: String(req.ip || ''),
      });
    } catch (e) { console.error('[ADMIN LOGIN] audit failed:', e.message); }
    return res.status(200).json({ error: 'Invalid admin' });
  }
  if (admin.disabled) {
    try {
      await repo.audit('unknown', 'admin_login_disabled', 'admin', admin.id, { username: admin.id });
    } catch (e) { console.error('[ADMIN LOGIN] audit failed:', e.message); }
    return res.status(403).json({ error: 'This admin account is disabled.', code: 'ADMIN_DISABLED' });
  }
  clearLoginFailures(key);
  try { await repo.touchAdminLogin(admin.id); } catch (e) { console.error('[ADMIN LOGIN] lastLogin update failed:', e.message); }
  const owner = isOwner(admin);
  const token = jwt.sign({
    id: admin.id,
    username: admin.username || admin.id,
    role: 'admin',
    tv: Number(admin.tokenVersion || 0),
  }, JWT_SECRET, { expiresIn: ADMIN_TOKEN_TTL });
  res.json({
    token,
    admin: {
      username: admin.username || admin.id,
      display_name: admin.displayName || admin.username || admin.id,
      role: owner ? 'owner' : 'admin',
      is_owner: owner,
    },
    permissions: require('./permissions').permissionsFor(owner ? 'owner' : 'admin'),
  });
}));

// ------------------------------------------------------------------- push
app.post('/api/push/register', auth, h(async (req, res) => {
  const token = String((req.body || {}).token || '').trim();
  if (!token) return res.status(400).json({ error: 'Push token required' });
  await repo.addFcmToken(req.user.id, token, false);
  res.json({ success: true });
}));

app.post('/api/push/unregister', auth, h(async (req, res) => {
  const token = String((req.body || {}).token || '').trim();
  if (token) await repo.removeFcmToken(req.user.id, token, false);
  res.json({ success: true });
}));

app.post('/api/admin/push/register', adminAuth, h(async (req, res) => {
  const token = String((req.body || {}).token || '').trim();
  if (!token) return res.status(400).json({ error: 'Push token required' });
  await repo.addFcmToken(req.admin.id, token, true);
  res.json({ success: true });
}));

app.post('/api/admin/push/unregister', adminAuth, h(async (req, res) => {
  const token = String((req.body || {}).token || '').trim();
  if (token) await repo.removeFcmToken(req.admin.id, token, true);
  res.json({ success: true });
}));

// ------------------------------------------------------------- user account
app.post('/api/my/change-password', auth, h(async (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!new_password || String(new_password).length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }
  const user = req.userDoc;
  if (!user.passwordHash || !bcrypt.compareSync(String(current_password || ''), user.passwordHash)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }
  if (String(current_password) === String(new_password)) {
    return res.status(400).json({ error: 'Choose a different password' });
  }
  await repo.setPassword(user.id, bcrypt.hashSync(String(new_password), 8), { mustChange: false, changedBy: 'self' });
  const fresh = await repo.findUserById(user.id);
  if (fresh.email && fresh.emailVerifiedAt) {
    email.sendEmail(Object.assign({ to: fresh.email }, email.passwordChangedEmail()))
      .catch((e) => console.error('[EMAIL] password notice failed:', e.message));
  }
  const token = jwt.sign({
    id: user.id, phone: fresh.phone, role: 'user', tv: Number(fresh.tokenVersion || 0),
  }, JWT_SECRET, { expiresIn: USER_TOKEN_TTL });
  res.json({ success: true, token, message: 'Password changed' });
}));

// ------------------------------------------------------- email for signed-in users
// Existing players without an email are walked through this after login. The
// OTP is bound to the signed-in uid, so a code issued for one player cannot be
// replayed by another.
app.post('/api/my/email/request-otp', auth, h(async (req, res) => {
  const user = req.userDoc;
  const addr = email.normalizeEmail((req.body || {}).email);
  if (!email.isValidEmail(addr)) {
    return res.status(400).json({ error: 'Enter a valid email address', code: 'INVALID_EMAIL' });
  }
  if (user.emailVerifiedAt) {
    return res.status(409).json({ error: 'Your email is already verified. Use Change email instead.', code: 'EMAIL_ALREADY_VERIFIED' });
  }
  const existing = await repo.db.get('emailIndex', addr);
  if (existing && String(existing.uid) !== String(user.id)) {
    return res.status(409).json({ error: 'This email is already registered', code: 'EMAIL_EXISTS' });
  }
  await enforceRateLimit('add-email:uid:' + String(user.id), 10, 60 * 60 * 1000);
  await enforceRateLimit('add-email:ip:' + String(req.ip || ''), 20, 60 * 60 * 1000);
  await sendEmailOtp({ address: addr, purpose: 'add_email', uid: user.id });
  res.json({
    success: true,
    message: 'We sent a 6-digit code to your email. Check your spam folder too.',
    resend_after_seconds: OTP_RESEND_SECONDS,
  });
}));

app.post('/api/my/email/verify', auth, h(async (req, res) => {
  const user = req.userDoc;
  const addr = email.normalizeEmail((req.body || {}).email);
  if (!email.isValidEmail(addr)) {
    return res.status(400).json({ error: 'Enter a valid email address', code: 'INVALID_EMAIL' });
  }
  const v = await repo.verifyOtpCode({
    identifier: addr, purpose: 'add_email', code: String((req.body || {}).code || '').trim(), uid: user.id,
  });
  if (!v.ok) {
    const message = v.reason === 'expired'
      ? 'That code has expired. Request a new one.'
      : v.reason === 'too_many'
        ? 'Too many wrong attempts. Request a new code.'
        : 'Invalid code. Check the 6 digits and try again.';
    return res.status(400).json({ error: message, code: 'OTP_INVALID', attempts_left: v.attemptsLeft });
  }
  await repo.addVerifiedEmail(user.id, addr);
  const fresh = await repo.findUserById(user.id);
  res.json({ success: true, user: publicUser(fresh) });
}));

// Changing an email needs the current password as well as the new inbox.
app.post('/api/my/email/change/request-otp', auth, h(async (req, res) => {
  const user = req.userDoc;
  const body = req.body || {};
  const addr = email.normalizeEmail(body.new_email || body.email);
  if (!user.passwordHash || !bcrypt.compareSync(String(body.current_password || ''), user.passwordHash)) {
    return res.status(400).json({ error: 'Current password is incorrect', code: 'WRONG_PASSWORD' });
  }
  if (!email.isValidEmail(addr)) {
    return res.status(400).json({ error: 'Enter a valid email address', code: 'INVALID_EMAIL' });
  }
  const current = email.normalizeEmail(user.email);
  if (current && current === addr) {
    return res.status(400).json({
      error: user.emailVerifiedAt ? 'That is already your email address.' : 'Verify this email with Add email instead.',
      code: user.emailVerifiedAt ? 'EMAIL_UNCHANGED' : 'USE_ADD_EMAIL',
    });
  }
  const existing = await repo.db.get('emailIndex', addr);
  if (existing && String(existing.uid) !== String(user.id)) {
    return res.status(409).json({ error: 'This email is already registered', code: 'EMAIL_EXISTS' });
  }
  await enforceRateLimit('change-email:uid:' + String(user.id), 10, 60 * 60 * 1000);
  await enforceRateLimit('change-email:ip:' + String(req.ip || ''), 20, 60 * 60 * 1000);
  await sendEmailOtp({ address: addr, purpose: 'change_email', uid: user.id });
  res.json({
    success: true,
    message: 'We sent a 6-digit code to your new email. Check your spam folder too.',
    resend_after_seconds: OTP_RESEND_SECONDS,
  });
}));

app.post('/api/my/email/change/verify', auth, h(async (req, res) => {
  const user = req.userDoc;
  const body = req.body || {};
  const addr = email.normalizeEmail(body.new_email || body.email);
  if (!email.isValidEmail(addr)) {
    return res.status(400).json({ error: 'Enter a valid email address', code: 'INVALID_EMAIL' });
  }
  const v = await repo.verifyOtpCode({
    identifier: addr, purpose: 'change_email', code: String(body.code || '').trim(), uid: user.id,
  });
  if (!v.ok) {
    const message = v.reason === 'expired'
      ? 'That code has expired. Request a new one.'
      : v.reason === 'too_many'
        ? 'Too many wrong attempts. Request a new code.'
        : 'Invalid code. Check the 6 digits and try again.';
    return res.status(400).json({ error: message, code: 'OTP_INVALID', attempts_left: v.attemptsLeft });
  }
  const r = await repo.changeVerifiedEmail(user.id, addr);
  if (r.oldEmail) {
    await email.sendEmail(Object.assign({ to: r.oldEmail }, email.emailChangedEmail({ newEmail: r.newEmail })))
      .catch((e) => console.error('[EMAIL] email-change notice failed:', e.message));
  }
  const fresh = await repo.findUserById(user.id);
  res.json({ success: true, token: signUserToken(fresh), user: publicUser(fresh) });
}));

app.get('/api/my/profile', auth, h(async (req, res) => {
  const dto = repo.userDto(req.userDoc);
  dto.allow_email_skip = ALLOW_EMAIL_SKIP;
  res.json(dto);
}));

// ------------------------------------------------------------------ admins
app.get('/api/admin/me', adminAuth, h(async (req, res) => {
  const { permissionsFor } = require('./permissions');
  res.json({
    username: req.admin.username,
    display_name: req.admin.doc.displayName || req.admin.username,
    role: req.admin.role,
    is_owner: req.admin.isOwner,
    permissions: permissionsFor(req.admin.role),
  });
}));

app.get('/api/admin/admins', adminAuth, requirePerm('manageAdmins'), h(async (req, res) => {
  res.json(await repo.listAdmins());
}));

app.post('/api/admin/admins', adminAuth, requirePerm('manageAdmins'), h(async (req, res) => {
  const body = req.body || {};
  const username = String(body.username || '').trim().toLowerCase();
  let password = String(body.password || '');
  if (body.generate || !password) password = generatePassword();
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3-32 letters, numbers, dots, dashes or underscores' });
  }
  const id = await repo.createAdmin({
    username,
    displayName: body.display_name || username,
    passwordHash: bcrypt.hashSync(password, 8),
    createdBy: req.admin.username,
  });
  await repo.audit(req.admin.username, 'create_admin', 'admin', id, { username, display_name: body.display_name || username });
  res.json({ success: true, username: id, password, message: 'Share this with the admin; it is shown once' });
}));

app.put('/api/admin/admins/:username', adminAuth, requirePerm('manageAdmins'), h(async (req, res) => {
  const body = req.body || {};
  const patch = {};
  if (body.display_name !== undefined) patch.displayName = body.display_name;
  if (body.disabled !== undefined) patch.disabled = !!body.disabled;
  await repo.updateAdmin(req.params.username, patch);
  await repo.audit(req.admin.username, patch.disabled === true ? 'disable_admin' : patch.disabled === false ? 'enable_admin' : 'rename_admin', 'admin', String(req.params.username).toLowerCase(), {
    display_name: body.display_name,
  });
  res.json({ success: true });
}));

app.post('/api/admin/admins/:username/password', adminAuth, requirePerm('manageAdmins'), h(async (req, res) => {
  const body = req.body || {};
  let password = String(body.password || '');
  if (body.generate || !password) password = generatePassword();
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  await repo.setAdminPassword(req.params.username, bcrypt.hashSync(password, 8));
  await repo.audit(req.admin.username, 'reset_admin_password', 'admin', String(req.params.username).toLowerCase(), null);
  res.json({ success: true, password, message: 'Share this with the admin; it is shown once' });
}));

app.delete('/api/admin/admins/:username', adminAuth, requirePerm('manageAdmins'), h(async (req, res) => {
  await repo.deleteAdmin(req.params.username);
  await repo.audit(req.admin.username, 'delete_admin', 'admin', String(req.params.username).toLowerCase(), null);
  res.json({ success: true });
}));

app.post('/api/admin/admins/disable-all', adminAuth, requirePerm('manageAdmins'), h(async (req, res) => {
  const r = await repo.disableOtherAdmins(req.admin.username);
  await repo.audit(req.admin.username, 'disable_all_admins', 'admin', null, r);
  res.json({ success: true, ...r });
}));

app.get('/api/admin/audit', adminAuth, requirePerm('viewAudit'), h(async (req, res) => {
  res.json(await repo.listAudit({
    actor: req.query.actor || null,
    action: req.query.action || null,
    page: Number(req.query.page) || 0,
    limit: Number(req.query.limit) || 50,
  }));
}));


app.get('/api/tournaments', h(async (req, res) => {
  res.json(await repo.listTournaments(req.query.status));
}));

app.get('/api/tournaments/:id', h(async (req, res) => {
  const t = await repo.getTournament(req.params.id);
  if (!t) return res.json({});
  const uid = optionalUserId(req);
  if (!uid || !t.roomVisible) return res.json(repo.tournamentDto(t, false));
  const join = await repo.hasJoined(t.id, uid);
  res.json(repo.tournamentDto(t, !!join));
}));

// Live pre-match lobby (no room credentials and no post-match results).
app.get('/api/tournaments/:id/lobby', h(async (req, res) => {
  res.json(await repo.getLobby(req.params.id));
}));

app.get('/api/tournaments/:id/members', h(async (req, res) => {
  res.json(await repo.tournamentMembers(req.params.id));
}));

app.get('/api/tournaments/:id/slots', h(async (req, res) => {
  res.json(await repo.slotMap(req.params.id));
}));

app.get('/api/tournaments/:id/joined', auth, h(async (req, res) => {
  const join = await repo.hasJoined(req.params.id, req.user.id);
  res.json({ joined: !!join, data: join ? repo.joinDto(join) : null });
}));

app.post('/api/tournaments/:id/join', auth, h(async (req, res) => {
  const body = req.body || {};
  const slots = Array.isArray(body.slots) ? body.slots : null;
  let r;
  if (slots) {
    r = await repo.joinTournamentSlots(req.params.id, req.user.id, slots, body.team_size || body.teamSize);
  } else {
    const { game_id, game_name } = body;
    const inGameName = game_name ? `${game_id} (${game_name})` : (game_id || '');
    r = await repo.joinTournament(req.params.id, req.user.id, inGameName);
  }
  res.json({
    success: true,
    message: 'Joined! Coins deducted from wallet',
    // A join charges the wallet, so hand the authoritative numbers back. The
    // sheet uses them to update the coin chip and wallet without another poll.
    balance: r.balance,
    wallet_balance: r.balance,
    entry_fee: r.entry_fee,
    join_id: r.join_id,
    team_id: r.team_id || null,
    slots: r.slots || null,
  });
}));

app.get('/api/my/contests', auth, h(async (req, res) => {
  res.json(await repo.myContests(req.user.id));
}));

// ------------------------------------------------------------------ payments
function paymentsOffline(res) {
  return res.status(503).json({ error: 'Payments are not available yet', code: 'PAYMENTS_UNAVAILABLE' });
}

async function statusFromProvider(orderId, cfg) {
  const statusPath = process.env.TRANZUPI_STATUS_PATH;
  if (!statusPath) return null;
  const response = await payments.providerRequest(cfg, statusPath, { order_id: orderId });
  const top = response.body ? String(response.body.status || '') : 'no_body';
  const inner = response.body && response.body.result ? String(response.body.result.status || '') : '';
  const msg = response.body && response.body.message ? String(response.body.message).replace(/[^\w.\- ]/g, '').slice(0, 80) : '';
  console.log('[PAYMENTS] status', orderId, 'http', response.status, 'top', top, 'payment', inner, msg);
  if (!response.ok || !response.body) return null;
  return payments.parseStatusResponse(response.body);
}

async function settlePayment(orderId, providerStatus, source) {
  const payment = await repo.getPaymentDoc(orderId);
  if (!payment) throw new RepoError('ORDER_NOT_FOUND', 'Payment order not found.', 404);
  if (payment.status === 'credited') return { status: 'credited', already: true, amount: Number(payment.amount || 0) };
  if (payment.status === 'cancelled') return { status: 'cancelled' };
  const meaning = payments.statusMeaning(providerStatus && providerStatus.status);
  console.log('[PAYMENTS]', orderId, meaning, source);
  if (meaning === 'failed') {
    await repo.updatePaymentProvider(orderId, { status: 'failed', failureReason: 'provider_failed' });
    return { status: 'failed' };
  }
  if (meaning !== 'paid') return { status: 'pending' };
  const paidAmount = Number(providerStatus && providerStatus.amount);
  if (!Number.isFinite(paidAmount) || paidAmount !== Number(payment.amount || 0)) {
    await repo.updatePaymentProvider(orderId, {
      status: 'flagged',
      reviewReason: 'amount_mismatch',
      providerReference: providerStatus.reference || null,
    });
    return { status: 'flagged', reason: 'amount_mismatch' };
  }
  const r = await repo.creditPayment(orderId, {
    providerReference: providerStatus.reference || null,
    source: source || 'status_check',
    allowFlagged: source === 'admin_reconcile',
  });
  return { status: 'credited', already: r.already, amount: r.amount, balance: r.balance };
}

// The webhook is not the only settlement path. Pending orders are also checked
// server-to-server on app open and by a throttled sweep, always through the same
// idempotent settlePayment() transaction. Nothing here throws to the caller.
let lastPaymentSweep = 0;
const PAYMENT_SWEEP_MS = 30 * 1000;
async function sweepPendingPayments(userId = null, force = false) {
  const now = Date.now();
  // Only the global ping sweep is throttled. A per-user check on app open is
  // cheap and must always run so a missed webhook settles promptly.
  if (!userId && !force && now - lastPaymentSweep < PAYMENT_SWEEP_MS) return { skipped: true, checked: 0 };
  if (!userId) lastPaymentSweep = now;
  const cfg = payments.providerConfig();
  if (!cfg.available || !process.env.TRANZUPI_STATUS_PATH) return { checked: 0, reason: 'unavailable' };
  let orders = [];
  try { orders = await repo.pendingPaymentOrders(userId); } catch (_) { return { checked: 0 }; }
  const out = { checked: 0, credited: 0, failed: 0 };
  for (const o of orders) {
    try {
      const confirmed = await statusFromProvider(o.order_id, cfg);
      if (!confirmed) continue;
      out.checked++;
      const r = await settlePayment(o.order_id, confirmed, 'sweep');
      if (r.status === 'credited') out.credited++;
      else if (r.status === 'failed') out.failed++;
    } catch (_) { /* one bad order must not stop the sweep */ }
  }
  return out;
}

app.get('/api/payments/config', h(async (req, res) => {
  res.json(payments.publicConfig());
}));

app.post('/api/payments/create-order', auth, h(async (req, res) => {
  const cfg = payments.providerConfig();
  if (!cfg.available) return paymentsOffline(res);
  const amount = payments.cleanAmount((req.body || {}).amount);
  if (!amount) return res.status(400).json({ error: 'Choose one of the available top-up amounts.' });
  await enforceRateLimit('pay_order:' + req.user.id, 5, 60 * 1000);
  const requestId = String((req.body || {}).request_id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60) ||
    crypto.randomBytes(8).toString('hex');
  const existing = await repo.findPaymentByRequest(req.user.id, requestId);
  if (existing) {
    return res.json({
      order_id: existing.id,
      payment_url: existing.paymentUrl,
      amount: Number(existing.amount || 0),
      fee: 0,
      status: existing.status,
      test_mode: cfg.mode === 'sandbox',
      expires_at: existing.expiresAt,
    });
  }
  const orderId = 'RPPAY' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(4).toString('hex').toUpperCase();
  await repo.createPaymentOrder({
    id: orderId,
    userId: req.user.id,
    amount,
    requestId,
    mode: cfg.mode,
    expiresAt: new Date(Date.now() + 15 * 60 * 1000),
  });
  const origin = requestOrigin(req);
  const body = {
    amount,
    order_id: orderId,
    customer_mobile: String((req.userDoc && req.userDoc.phone) || req.user.phone || ''),
    redirect_url: origin + '/user/#page/wallet',
  };
  // Send a webhook URL so the provider can push status updates; verification
  // uses TRANZUPI_WEBHOOK_SECRET or falls back to the configured API key.
  if (process.env.TRANZUPI_WEBHOOK_SECRET || process.env.TRANZUPI_API_KEY) {
    body.server_url = origin + '/api/payments/webhook';
  }
  let providerMessage = '';
  try {
    const response = await payments.providerRequest(cfg, process.env.TRANZUPI_CREATE_PATH || payments.DEFAULT_CREATE_PATH, body);
    const providerStatus = response.body ? String(response.body.status) : 'no_body';
    providerMessage = response.body && response.body.message ? String(response.body.message).replace(/[^\w.\- ]/g, '').slice(0, 80) : '';
    // Log only order id and HTTP/provider status — never keys, signatures or personal fields.
    console.log('[PAYMENTS] create', orderId, 'http', response.status, 'provider', providerStatus, providerMessage);
    const providerOk = response.ok && response.body && (response.body.status === true || providerStatus.toLowerCase() === 'true');
    if (!providerOk) throw new Error('provider_rejected');
    const parsed = payments.parseCreateResponse(response.body);
    if (!parsed.paymentUrl) throw new Error('missing_payment_url');
    const record = await repo.updatePaymentProvider(orderId, {
      providerOrderId: parsed.providerOrderId,
      paymentUrl: parsed.paymentUrl,
      status: 'pending',
    });
    return res.json({
      order_id: orderId,
      payment_url: record.payment_url,
      amount,
      fee: 0,
      status: 'pending',
      test_mode: cfg.mode === 'sandbox',
      expires_at: record.expires_at,
    });
  } catch (_) {
    await repo.updatePaymentProvider(orderId, { status: 'failed', failureReason: 'provider_unavailable' });
    const pairingIssue = /connected payment accounts|re-pair|unavailable/i.test(providerMessage);
    return res.status(pairingIssue ? 503 : 502).json({
      error: pairingIssue
        ? 'The payment provider is unavailable right now. Please try again later.'
        : 'Could not start the payment. Please try again.',
      code: 'PAYMENT_PROVIDER_UNAVAILABLE',
    });
  }
}));

// No auth: authenticity is proved by the HMAC over the exact raw bytes.
app.post('/api/payments/webhook', h(async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  if (!payments.verifyWebhookSignature(raw, req.headers['x-tranzupi-signature'])) {
    return res.status(403).json({ error: 'Invalid signature' });
  }
  let payload;
  try { payload = Object.fromEntries(new URLSearchParams(raw.toString('utf8'))); }
  catch (_) { return res.status(400).json({ error: 'Invalid payload' }); }
  if (!payments.webhookTimestampValid(payload)) return res.status(400).json({ error: 'Stale event' });
  const orderId = payments.webhookOrderId(payload);
  if (!orderId) return res.status(400).json({ error: 'Order id missing' });
  const payment = await repo.getPaymentDoc(orderId);
  if (!payment) return res.status(404).json({ error: 'Order not found' });
  const cfg = payments.providerConfig();
  if (!cfg.available) return paymentsOffline(res);
  const signed = {
    status: 'paid',
    amount: payload.amount,
    reference: payload.utr || payload.txn_remark || null,
  };
  const meaning = payments.statusMeaning(signed.status);
  if (meaning === 'failed') {
    await repo.updatePaymentProvider(orderId, { status: 'failed', failureReason: 'provider_failed' });
    return res.json({ received: true, status: 'failed' });
  }
  if (meaning !== 'paid') return res.json({ received: true, status: 'pending' });
  const confirmed = await statusFromProvider(orderId, cfg);
  if (!confirmed) {
    await repo.updatePaymentProvider(orderId, { status: 'flagged', reviewReason: 'status_unconfirmed' });
    return res.json({ received: true, status: 'flagged' });
  }
  const result = await settlePayment(orderId, confirmed, 'webhook');
  return res.json({ received: true, status: result.status });
}));

app.post('/api/payments/:id/check', auth, h(async (req, res) => {
  const orderId = String(req.params.id || '');
  const payment = await repo.getPaymentDoc(orderId);
  if (!payment || String(payment.userId) !== String(req.user.id)) {
    return res.status(404).json({ error: 'Payment not found.' });
  }
  if (payment.status === 'credited') return res.json({ status: 'credited', amount: Number(payment.amount || 0) });
  const cfg = payments.providerConfig();
  if (!cfg.available) return paymentsOffline(res);
  const confirmed = await statusFromProvider(orderId, cfg);
  if (!confirmed) return res.status(502).json({ error: 'Could not check this payment right now.' });
  const result = await settlePayment(orderId, confirmed, 'user_check');
  return res.json({ status: result.status, amount: result.amount || Number(payment.amount || 0), balance: result.balance });
}));

app.post('/api/payments/:id/cancel', auth, h(async (req, res) => {
  const payment = await repo.cancelPayment(String(req.params.id || ''), req.user.id);
  res.json({ success: true, status: payment.status, order_id: payment.order_id });
}));

app.get('/api/admin/payments', adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  res.json(await repo.listPayments({
    status: req.query.status || null,
    search: req.query.q || req.query.search || '',
    from: req.query.from || null,
    to: req.query.to || null,
    page: Number(req.query.page) || 0,
    limit: Number(req.query.limit) || 20,
  }));
}));

app.get('/api/admin/payments/:id', adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  res.json(await repo.getPaymentDetails(req.params.id));
}));

app.post('/api/admin/payments/:id/reconcile', adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  const orderId = String(req.params.id || '');
  const cfg = payments.providerConfig();
  if (!cfg.available) return paymentsOffline(res);
  const confirmed = await statusFromProvider(orderId, cfg);
  if (!confirmed) return res.status(502).json({ error: 'Provider status unavailable.' });
  const result = await settlePayment(orderId, confirmed, 'admin_reconcile');
  await repo.audit(req.admin.username, 'reconcile_payment', 'payment', orderId, { status: result.status });
  res.json({ success: true, status: result.status, amount: result.amount || 0 });
}));

// -------------------------------------------------------------------- wallet
app.get('/api/my/wallet', auth, h(async (req, res) => {
  // Reconcile this user's pending orders before reading balance so a missed
  // webhook settles before the client sees a stale balance.
  try { await sweepPendingPayments(req.user.id); } catch (_) {}
  res.json(await repo.getWallet(req.user.id));
}));

const ADMIN_UPI = process.env.ADMIN_UPI || 'shubhamsehrawatoffical@oksbi';

app.post('/api/wallet/create-order', requireManualDeposits, auth, h(async (req, res) => {
  const amount = Number((req.body || {}).amount);
  if (!amount || amount < 10) return res.json({ error: 'Min amount Rs.10' });
  const orderId = await repo.createOrder(req.user.id, amount);
  res.json({
    order_id: orderId,
    upi_id: ADMIN_UPI,
    upi_intent: `upi://pay?pa=${ADMIN_UPI}&pn=RealPlay&am=${amount}&tr=${orderId}&cu=INR`,
    qr_string: `upi://pay?pa=${ADMIN_UPI}&pn=RealPlay&am=${amount}&tr=${orderId}&cu=INR`,
    message: 'Pay via PhonePe / Google Pay / Paytm / BHIM. Money goes directly to owner UPI (0% fee). Tap Verify after payment.',
  });
}));

app.post('/api/wallet/upload-screenshot', requireManualDeposits, auth, upload.single('screenshot'), h(async (req, res) => {
  const { order_id } = req.body || {};
  if (!order_id) return res.json({ error: 'order_id required' });
  if (!req.file) return res.json({ error: 'Screenshot image required' });

  const screenshotPath = `/uploads/${req.file.filename}`;
  const fullPath = path.join(uploadDir, req.file.filename);

  const order = await repo.getOrder(order_id);
  if (!order || String(order.userId) !== String(req.user.id)) {
    fs.unlinkSync(fullPath);
    return res.json({ error: 'Order not found' });
  }
  if (order.status === 'success') {
    fs.unlinkSync(fullPath);
    return res.json({ success: true, message: 'Already credited' });
  }

  await repo.attachScreenshot(order_id, screenshotPath, 'SCREENSHOT_' + Date.now());

  let ocrText = '';
  let verified = false;
  let reason = '';
  try {
    const ocrForm = new FormData();
    const blob = new Blob([fs.readFileSync(fullPath)], { type: req.file.mimetype });
    ocrForm.append('file', blob, req.file.filename);
    ocrForm.append('language', 'eng');
    ocrForm.append('isOverlayRequired', 'false');
    const ocrRes = await fetch('https://api.ocr.space/parse/image', {
      method: 'POST',
      headers: { apikey: 'helloworld' },
      body: ocrForm,
    }).then((r) => r.json()).catch(() => null);
    if (ocrRes && ocrRes.ParsedResults && ocrRes.ParsedResults[0]) {
      ocrText = ocrRes.ParsedResults[0].ParsedText || '';
    }
  } catch (err) {
    console.log('[OCR] failed, using fallback', err.message);
  }

  if (!ocrText) {
    ocrText = `Fallback amount ${order.amount} date ${new Date().toLocaleDateString()}`;
    verified = false;
    reason = 'OCR unavailable - screenshot saved for manual review';
  } else {
    const amtMatch = ocrText.match(new RegExp(`\\b${order.amount}\\b`)) || ocrText.match(/Rs\.?\s*([0-9,]+\.?[0-9]*)/i) || ocrText.match(/₹\s*([0-9,]+\.?[0-9]*)/);
    const hasAmount = amtMatch ? (parseFloat(amtMatch[1]?.replace(/,/g, '') || amtMatch[0].replace(/[^0-9.]/g, '')) == order.amount) || ocrText.includes(String(order.amount)) : false;
    const today = new Date();
    const hasDate = ocrText.includes(today.toLocaleDateString('en-GB')) || ocrText.includes(today.toISOString().slice(0, 10)) || ocrText.includes(String(today.getDate()));
    const hasUpi = ocrText.toLowerCase().includes('shubhamsehrawatoffical') || ocrText.toLowerCase().includes('realplay') || ocrText.toLowerCase().includes('oksbi');
    if (hasAmount && (hasDate || hasUpi)) {
      verified = true;
      reason = `AI verified: amount ${order.amount} found, date/UPI confirmed`;
    } else if (hasAmount) {
      verified = true;
      reason = `AI verified: amount ${order.amount} found in screenshot`;
    } else {
      verified = false;
      reason = `AI could not find amount Rs.${order.amount} in screenshot. Saved for manual review.`;
    }
  }

  if (verified) {
    await repo.creditOrder(order_id, { source: 'ocr_screenshot' });
    console.log(`[SCREENSHOT AI VERIFIED] Order ${order_id} Amount ${order.amount}`);
    return res.json({ success: true, auto_verified: true, message: `Rs.${order.amount} credited! AI verified screenshot (${reason})`, ocr: ocrText.slice(0, 500) });
  }

  console.log(`[SCREENSHOT PENDING] Order ${order_id} Reason: ${reason}`);
  res.json({
    success: false,
    pending: true,
    message: `Screenshot received - ${reason}. Admin will verify within 10 mins. You can also try again with clearer screenshot.`,
    ocr: ocrText.slice(0, 500),
    screenshot: screenshotPath,
  });
}));

app.post('/api/wallet/verify-order', requireManualDeposits, auth, h(async (req, res) => {
  const { order_id, utr } = req.body || {};
  if (!utr || !/^[0-9]{12}$/.test(String(utr))) {
    return res.json({ error: 'Valid 12-digit UTR required. Find it in your UPI app after payment (Transaction ID / UTR / Ref No).' });
  }
  const r = await repo.verifyOrderByUtr(req.user.id, order_id, String(utr));
  if (r.already) return res.json({ success: true, message: 'Already credited' });
  if (r.credited) return res.json({ success: true, message: `Rs.${r.amount} credited! Verified via bank (UTR ${utr})` });
  res.json({
    success: false,
    pending: true,
    message: `UTR ${utr} received - awaiting bank confirmation (up to 2 mins). If you really paid, it will auto-credit when the bank SMS arrives. A fake UTR will NOT be credited.`,
  });
}));

app.post('/api/wallet/withdraw', auth, h(async (req, res) => {
  const { amount, upi_id } = req.body || {};
  if (!(Number(amount) >= 50)) return res.json({ error: 'Min withdraw Rs.50' });
  if (!upi_id) return res.json({ error: 'UPI ID required' });
  const r = await repo.requestWithdraw(req.user.id, Number(amount), upi_id);
  res.json({ success: true, id: r.id, message: 'Request sent. Admin will transfer via UPI manually within 24h.' });
}));

app.get('/api/my/withdraws', auth, h(async (req, res) => {
  res.json(await repo.myWithdraws(req.user.id));
}));

// ---------------------------------------------------------------- bank / UTR
app.post('/api/upi-sms-webhook', requireManualDeposits, h(async (req, res) => {
  const gate = webhookAllowed(req);
  if (!gate.ok) return res.status(gate.status).json({ error: gate.message });

  const { raw_sms, amount, utr } = req.body || {};
  let a = amount;
  let u = utr;
  if (raw_sms && (!a || !u)) {
    const amtMatch = String(raw_sms).match(/Rs\.?\s*([0-9,]+\.?[0-9]*)/i);
    const utrMatch = String(raw_sms).match(/\b[0-9]{12}\b/);
    if (amtMatch) a = parseFloat(amtMatch[1].replace(/,/g, ''));
    if (utrMatch) u = utrMatch[0];
  }
  if (!u || !/^[0-9]{12}$/.test(String(u))) return res.json({ error: 'UTR 12 digits required in SMS' });
  if (!a) return res.json({ error: 'Amount not found in SMS' });

  const r = await repo.logBankSms(String(u), Number(a), raw_sms || `Amount ${a} UTR ${u}`);
  if (r.duplicate) return res.json({ error: 'UTR already logged' });
  if (r.verifiedOrder) {
    return res.json({ success: true, message: `Bank SMS logged UTR ${u} for Rs.${a} - auto-verified pending order ${r.verifiedOrder}` });
  }
  res.json({ success: true, message: `Bank SMS logged UTR ${u} for Rs.${a} (no pending order for this amount)` });
}));

app.post('/api/admin/simulate-bank-sms', requireManualDeposits, adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  const { utr, amount, raw_sms } = req.body || {};
  if (!utr || !/^[0-9]{12}$/.test(String(utr))) return res.json({ error: '12-digit UTR required' });
  const r = await repo.logBankSms(String(utr), Number(amount), raw_sms || 'Simulated');
  if (r.duplicate) return res.json({ error: 'UTR already exists' });
  if (r.verifiedOrder) return res.json({ success: true, message: `Simulated bank SMS - auto-verified order ${r.verifiedOrder}` });
  res.json({ success: true, message: `Bank SMS logged but no pending order for Rs.${amount}` });
}));

app.get('/api/admin/bank-sms', adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  res.json(await repo.bankSmsLog());
}));

app.get('/api/admin/pending-orders', adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  res.json(await repo.pendingOrders());
}));

app.post('/api/admin/payments/recheck-pending', adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  const cfg = payments.providerConfig();
  if (!cfg.available) return paymentsOffline(res);
  const result = await sweepPendingPayments(null, true);
  await repo.audit(req.admin.username, 'recheck_pending_payments', 'payments', null, result);
  res.json({ success: true, ...result });
}));

app.post('/api/admin/verify-order-manual/:id', requireManualDeposits, adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  const r = await repo.creditOrder(req.params.id, { source: 'manual_admin' });
  if (r.already) return res.json({ error: 'Already done' });
  await repo.audit(req.admin.username, 'verify_order', 'walletTx', req.params.id, { amount: r.amount });
  res.json({ success: true });
}));

// -------------------------------------------------------------------- admin
app.get('/api/admin/tournaments', adminAuth, h(async (req, res) => {
  res.json(await repo.adminTournaments());
}));

app.post('/api/admin/tournaments', adminAuth, requirePerm('manageMatches'), h(async (req, res) => {
  const body = req.body || {};
  if (!String(body.title || '').trim()) return res.status(400).json({ error: 'Match title is required' });
  if (!body.game_id) return res.status(400).json({ error: 'Select a game for this match' });
  const game = await repo.getGame(body.game_id);
  if (!game) return res.status(400).json({ error: 'Select a valid game' });
  body.game = game.title;
  const id = await repo.createTournament(body, req.admin.username);
  await repo.audit(req.admin.username, 'create_tournament', 'tournament', id, { title: body.title, gameId: body.game_id });
  res.json({ success: true, id });
}));

app.put('/api/admin/tournaments/:id', adminAuth, requirePerm('manageMatches'), h(async (req, res) => {
  const body = req.body || {};
  // Only validate when the game is actually being changed. Status changes,
  // cancels and legacy matches without a game must never be blocked here.
  const changingGame = body.game_id !== undefined && body.game_id !== null && String(body.game_id).trim() !== '';
  if (changingGame) {
    const game = await repo.getGame(body.game_id);
    if (!game) return res.status(400).json({ error: 'Select a valid game' });
    body.game = game.title;
  } else {
    delete body.game_id;
  }
  await repo.updateTournament(req.params.id, body);
  await repo.audit(req.admin.username, 'update_tournament', 'tournament', req.params.id, body.status ? { status: body.status } : null);
  // If admin saved with room visible + credentials, trigger the same IDP release/notification flow.
  let idp = null;
  try {
    const after = await repo.getTournament(req.params.id);
    if (after && after.roomVisible && after.roomId && after.roomPassword) {
      // Only release/notify when the request intended to make room visible or changed credentials.
      const intendedRelease = body.room_visible !== undefined || body.room_id !== undefined || body.room_password !== undefined;
      if (intendedRelease) {
        idp = await repo.releaseRoom(req.params.id);
        if (idp.joinedUserIds && idp.joinedUserIds.length && !idp.pushAlreadySent) {
          await deliverPush(idp.joinedUserIds, { title: idp.title, body: idp.body, data: { screen: idp.screen || `match:${req.params.id}` } }, idp.eventNotificationId);
        }
      }
    }
  } catch (_) { /* do not fail the save */ }
  res.json({ success: true, idp: idp ? { released: !!idp.released, duplicate: !!idp.duplicate, recipients: (idp.joinedUserIds||[]).length } : null });
}));

app.post('/api/admin/tournaments/:id/duplicate', adminAuth, requirePerm('manageMatches'), h(async (req, res) => {
  const id = await repo.duplicateTournament(req.params.id, req.admin.username);
  await repo.audit(req.admin.username, 'duplicate_tournament', 'tournament', id, { from: req.params.id });
  res.json({ success: true, id });
}));

app.delete('/api/admin/tournaments/:id', adminAuth, requirePerm('manageMatches'), h(async (req, res) => {
  await repo.deleteTournament(req.params.id);
  await repo.audit(req.admin.username, 'delete_tournament', 'tournament', req.params.id, null);
  res.json({ success: true });
}));

app.post('/api/admin/tournaments/:id/end', adminAuth, requirePerm('manageMatches'), h(async (req, res) => {
  await repo.endTournament(req.params.id);
  await repo.audit(req.admin.username, 'end_tournament', 'tournament', req.params.id, null);
  res.json({ success: true, message: 'Tournament ended, moved to Result' });
}));

app.post('/api/admin/tournaments/:id/release-room', adminAuth, requirePerm('manageMatches'), h(async (req, res) => {
  const r = await repo.releaseRoom(req.params.id);
  await repo.audit(req.admin.username, 'release_room', 'tournament', req.params.id, {
    released: !!r.released,
    duplicate: !!r.duplicate,
    recipients: (r.joinedUserIds || []).length,
  });
  let pushResult = { sent: 0, failed: 0, skipped: false };
  if (r.joinedUserIds && r.joinedUserIds.length && !r.pushAlreadySent) {
    pushResult = await deliverPush(r.joinedUserIds, {
      title: r.title,
      body: r.body,
      data: { screen: r.screen || `match:${req.params.id}` },
    }, r.eventNotificationId);
  } else if (r.pushAlreadySent) {
    pushResult.skipped = true;
  }
  const total = (r.joinedUserIds || []).length;
  const msg = r.duplicate
    ? `Room details already released. Push: ${pushResult.sent||0}/${total} sent, ${pushResult.failed||0} failed.`
    : `IDP sent to ${pushResult.sent||0} of ${total} players, ${pushResult.failed||0} failed.`;
  res.json({ success: true, message: msg, recipients: total, sent: pushResult.sent||0, failed: pushResult.failed||0, duplicate: !!r.duplicate });
}));

app.post('/api/admin/tournaments/:id/cancel', adminAuth, requirePerm('manageMatches'), h(async (req, res) => {
  const joins = await repo.tournamentJoins(req.params.id);
  const body = req.body || {};
  const r = await repo.cancelTournament(req.params.id, {
    type: 'manual',
    reason: body.reason || 'Match cancelled by admin',
    initiatedBy: `admin:${req.admin.username}`,
    requestId: body.request_id || null,
  });
  await repo.audit(req.admin.username, 'cancel_tournament', 'tournament', req.params.id, {
    refunded: r.refunded, reason: r.reason,
  });
  const tdoc = await repo.getTournament(req.params.id);
  const matchTitle = (tdoc && tdoc.title) ? tdoc.title : 'Match';
  const uids = [...new Set(joins.map((j) => j.user_id))];
  if (uids.length) {
    const outcomes = Array.isArray(r.refundOutcomes) ? r.refundOutcomes : [];
    const byUser = new Map();
    for (const o of outcomes) { const uid = String(o.userId || ''); if (uid) byUser.set(uid, o); }
    for (const uid of uids) {
      const o = byUser.get(String(uid));
      const amt = o ? Number(o.amount || 0) : 0;
      const completed = o ? (o.status === 'completed') : true;
      const amtText = amt > 0 ? `${amt} coins` : 'entry fee';
      const bodyText = completed
        ? `${matchTitle} was cancelled by admin. Your entry fee refund has been initiated. Please check your wallet.`
        : `${matchTitle} was cancelled by admin. Your entry fee refund (${amtText}) is being processed. Please check your wallet.`;
      const nid = `cancel_${String(req.params.id)}_${String(uid)}`;
      try {
        const existing = await repo.db.get('notifications', nid);
        let shouldPush = !existing || !['sent','no_tokens','partial'].includes(String(existing.pushStatus || 'pending'));
        if (!existing) {
          await repo.db.create('notifications', nid, {
            title: 'Match Cancelled', body: bodyText, imageUrl: null, target: 'specific',
            targetUserId: String(uid), targetMatchId: String(req.params.id), screen: `match:${req.params.id}`,
            sentBy: `admin:${req.admin.username}`, sentCount: 0, failCount: 0, pushStatus: 'pending', createdAt: new Date(),
          });
        }
        if (shouldPush) {
          await deliverPush([String(uid)], { title: 'Match Cancelled', body: bodyText, data: { screen: `match:${req.params.id}` } }, nid);
        }
      } catch (_) { /* best effort */ }
    }
  }
  res.json({
    success: true,
    message: `Cancelled and refunded ${r.refunded} player(s)`,
    refunded: r.refunded || 0,
    type: r.type,
  });
}));

app.get('/api/admin/tournaments/:id/joins', adminAuth, h(async (req, res) => {
  res.json(await repo.tournamentJoins(req.params.id));
}));

// Debounced result-entry autocomplete: only joined players of this match.
app.get('/api/admin/tournaments/:id/players', adminAuth, requirePerm('declareResults'), h(async (req, res) => {
  res.json(await repo.searchTournamentPlayers(req.params.id, req.query.search || req.query.q || ''));
}));

// Preview (no confirm) returns calculated rewards for the admin to review.
// Confirm publishes results only: no wallet is credited here.
app.post('/api/admin/tournaments/:id/result', adminAuth, requirePerm('declareResults'), h(async (req, res) => {
  const t = await repo.getTournament(req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const body = req.body || {};
  if (!body.confirm) {
    return res.json({
      preview: true,
      results: repo.computeResult(t, body.results || []),
      match: {
        id: t.id,
        title: t.title,
        game: t.game,
        match_type: t.type || t.matchType,
        match_no: t.matchNo,
        start_time: t.startTime,
        entry_fee: Number(t.entryFee || 0),
        prize_pool: Number(t.prizePool || 0),
        per_kill: Number(t.perKill || 0),
        position_prizes: repo.tournamentDto(t, false).position_prizes,
        status: t.status,
        joined_count: Number(t.joinedCount || 0),
        payout_status: repo.tournamentDto(t, false).payout_status,
      },
    });
  }
  const r = await repo.publishResult(req.params.id, body.results || [], req.admin.username);
  await repo.audit(req.admin.username, 'publish_result', 'tournament', req.params.id, {
    players: r.results.length, version: r.version,
  });
  const joins = await repo.tournamentJoins(req.params.id);
  const uids = [...new Set(joins.map((j) => j.user_id))];
  if (uids.length) {
    await deliverPush(uids, {
      title: 'Result published',
      body: 'Kills, position and prize breakdown are now in your match history. Payout is processed separately.',
      data: { screen: `results:${req.params.id}` },
    });
  }
  res.json({
    success: true,
    published: true,
    results: r.results,
    version: r.version,
    payout_status: repo.tournamentDto(await repo.getTournament(req.params.id), false).payout_status,
  });
}));

// Explicit audited correction of published-but-unpaid results.
app.post('/api/admin/tournaments/:id/result/save', adminAuth, requirePerm('declareResults'), h(async (req, res) => {
  const r = await repo.saveResultDraft(req.params.id, (req.body || {}).results || [], req.admin.username);
  res.json({ success: true, draft: r.draft });
}));

// Screenshot-assisted result extraction (OCR/vision). Returns a reviewable preview only;
// it never publishes results and never credits wallets.
app.post('/api/admin/tournaments/:id/result/analyze-screenshot', adminAuth, requirePerm('declareResults'), upload.any(), h(async (req, res) => {
  const files = Array.isArray(req.files) && req.files.length ? req.files : (req.file ? [req.file] : []);
  const shots = files.filter((f) => f && String(f.fieldname || '').match(/^screenshots?$|^screenshot$|^file$|^images?$/)).slice(0, 10);
  if (!shots.length) return res.status(400).json({ error: 'Screenshot image is required (JPG/PNG). Up to 10 screenshots are supported.' });
  const t = await repo.getTournament(req.params.id);
  if (!t) return res.status(404).json({ error: 'Match not found.' });
  const joins = await repo.tournamentJoins(req.params.id);
  const users = await Promise.all(joins.map((j) => repo.findUserById(j.user_id)));
  const roster = joins.map((j, i) => {
    const u = users[i] || {};
    return { userId: String(j.user_id), username: u.username || j.username || 'Player', inGameName: j.in_game_name || j.inGameName || '', joined: true };
  });
  const perKill = Number(t.perKill || t.per_kill || 0);
  const prizeMap = new Map();
  const positionPrizes = Array.isArray(t.positionPrizes) ? t.positionPrizes : (Array.isArray(t.position_prizes) ? t.position_prizes : []);
  for (const p of positionPrizes) {
    const pos = Number(p.position); const amt = Number(p.amount);
    if (Number.isFinite(pos) && pos > 0 && Number.isFinite(amt) && amt >= 0) prizeMap.set(pos, amt);
  }

  const batchId = 'rb_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const screenshotResults = [];
  const extractedBatches = [];
  let anyOk = false; let anyConfigured = false; let engine = null; let model = null;
  for (let i = 0; i < shots.length; i++) {
    const file = shots[i];
    const screenshotId = `shot_${i + 1}`;
    const extraction = await ocr.extractResultScreenshot(file.path, { roster });
    if (extraction && extraction.engine) engine = extraction.engine;
    if (extraction && extraction.model) model = extraction.model;
    if (extraction && extraction.ok) { anyOk = true; anyConfigured = true; }
    if (extraction && !extraction.notConfigured) anyConfigured = true;
    const safeName = String(file.originalname || `screenshot_${i + 1}`).replace(/[^\w.\-]+/g, '_').slice(0, 80);
    const rows = (extraction.rows || []).map((r) => Object.assign({}, r, { source: { screenshotId, filename: safeName } }));
    screenshotResults.push({
      screenshotId,
      filename: safeName,
      storedAs: file.filename,
      path: `/uploads/${file.filename}`,
      mime: file.mimetype,
      size: file.size,
      ocr: { ok: !!extraction.ok, engine: extraction.engine || null, model: extraction.model || null, notConfigured: !!extraction.notConfigured, error: extraction.error || null, rawText: String(extraction.rawText || '').slice(0, 10000), rowsDetected: rows.length },
      rows,
    });
    extractedBatches.push({ screenshotId, filename: safeName, rows });
  }

  // Match per screenshot, then merge by stable userId.
  const perScreenshotMatched = screenshotResults.map((sr) => {
    const preview = ocr.matchRowsToRoster(sr.rows, roster, { perKill, prizeMap });
    // attach source to each row
    for (const list of [preview.matched, preview.uncertain, preview.unmatched]) {
      for (const row of list) row.sources = [{ screenshotId: sr.screenshotId, filename: sr.filename }];
    }
    return { screenshotId: sr.screenshotId, filename: sr.filename, preview };
  });

  // Consolidate matched rows by userId (dedupe). Keep conflicts.
  const matchedByUser = new Map();
  const uncertain = [];
  const unmatched = [];
  const conflicts = [];
  for (const sm of perScreenshotMatched) {
    for (const row of sm.preview.matched) {
      const uid = String(row.userId || '');
      const prev = matchedByUser.get(uid);
      if (!prev) { matchedByUser.set(uid, JSON.parse(JSON.stringify(row))); continue; }
      prev.sources = (prev.sources || []).concat(row.sources || []);
      const a = prev.suggested || {}; const b = row.suggested || {};
      const posConflict = a.position != null && b.position != null && a.position !== b.position;
      const killsConflict = a.kills != null && b.kills != null && a.kills !== b.kills;
      if (posConflict || killsConflict) {
        prev.conflict = true;
        prev.conflicts = (prev.conflicts || []).concat([{ source: (row.sources || [])[0] || null, position: b.position, kills: b.kills, screenshotName: row.screenshotName || '' }]);
      } else {
        if (a.position == null && b.position != null) a.position = b.position;
        if (a.kills == null && b.kills != null) a.kills = b.kills;
        // recompute rewards if now complete
        if (a.kills != null) a.killReward = a.kills * perKill;
        if (a.position != null) a.positionReward = prizeMap.get(a.position) || 0;
        if (a.killReward != null && a.positionReward != null) a.totalReward = a.killReward + a.positionReward;
      }
    }
    uncertain.push(...sm.preview.uncertain);
    unmatched.push(...sm.preview.unmatched);
  }

  const matched = [...matchedByUser.values()];
  const usedIds = new Set(matched.map((m) => String(m.userId)));
  // remove uncertain that became matched
  const filteredUncertain = uncertain.filter((u) => !((u.candidates || []).some((c) => usedIds.has(String(c.userId))) && u.reason === 'ambiguous_match'));
  const missingFromScreenshot = roster.filter((p) => !usedIds.has(String(p.userId))).map((p) => ({ userId: String(p.userId), username: p.username || '', inGameName: p.inGameName || '' }));

  // flatten conflicts list for UI
  for (const m of matched) { if (m.conflict) conflicts.push({ userId: m.userId, username: m.username, inGameName: m.inGameName, conflicts: m.conflicts || [], sources: m.sources || [] }); }

  return res.json({
    success: true,
    batchId,
    screenshots: screenshotResults.map(({ rows, ocr: o, ...meta }) => Object.assign({}, meta, { ocr: o, rowsDetected: rows.length })),
    ocr: {
      ok: anyOk,
      engine,
      model,
      notConfigured: !anyConfigured && screenshotResults.every((s) => s.ocr && s.ocr.notConfigured),
      anyConfigured,
      rowsDetected: screenshotResults.reduce((n, s) => n + (s.rows ? s.rows.length : 0), 0),
      error: (screenshotResults.map((x) => x.ocr && x.ocr.error).find(Boolean) || null),
    },
    screenshot: screenshotResults[0] ? { filename: screenshotResults[0].filename, storedAs: screenshotResults[0].storedAs, path: screenshotResults[0].path, mime: screenshotResults[0].mime, size: screenshotResults[0].size } : null,
    match: { id: String(t.id), title: t.title || '', perKill, positionPrizes },
    roster,
    extractedRows: screenshotResults.flatMap((s) => s.rows.map((r) => Object.assign({ screenshotId: s.screenshotId, screenshotFilename: s.filename }, r))),
    preview: { matched, uncertain: filteredUncertain, unmatched, missingFromScreenshot, conflicts },
    warnings: [
      ...(!anyConfigured ? ['No vision provider configured. Set GEMINI_API_KEY (and optional GEMINI_MODEL) on backend. Manual result entry is available.'] : []),
      ...(anyConfigured && !anyOk ? ['Screenshot extraction failed for all images. Use manual result entry or retry.'] : []),
      ...(conflicts.length ? [`${conflicts.length} duplicate/conflicting player row(s) need admin review.`] : []),
      ...(anyOk ? ['Review all suggested rows before publishing. AI/OCR can misread stylised IGNs.'] : []),
    ],
  });
}));

app.post('/api/admin/tournaments/:id/result/correct', adminAuth, requirePerm('declareResults'), h(async (req, res) => {
  const body = req.body || {};
  const r = await repo.correctResult(req.params.id, body.results || [], req.admin.username, {
    reason: body.reason,
    requestId: body.request_id,
  });
  if (!r.already) {
    await repo.audit(req.admin.username, 'correct_result', 'tournament', req.params.id, {
      reason: String(body.reason || '').trim(), version: r.version, correction_id: r.correctionId,
    });
  }
  res.json({ success: true, already: !!r.already, results: r.results, version: r.version, correction_id: r.correctionId });
}));

// Payout is a separate, transactionally idempotent backend-only action.
app.post('/api/admin/tournaments/:id/payout', adminAuth, requirePerm('managePayouts'), h(async (req, res) => {
  const r = await repo.processPayout(req.params.id, req.admin.username);
  if (!r.already) {
    await repo.audit(req.admin.username, 'process_payout', 'tournament', req.params.id, {
      paid: r.paid, skipped: r.skipped, total_payout: r.totalPaid,
    });
  }
  if (!r.already && r.paid > 0) {
    const rows = await repo.tournamentJoins(req.params.id);
    const uids = [...new Set(rows.filter((x) => x.paid).map((x) => x.user_id))];
    if (uids.length) {
      await deliverPush(uids, {
        title: 'Winnings credited',
        body: 'Your match winnings are now in your REAL PLAY wallet.',
        data: { screen: 'wallet' },
      });
    }
  }
  res.json({
    success: true,
    already: !!r.already,
    paid: r.paid,
    skipped: r.skipped,
    total_payout: r.totalPaid,
    payout_status: r.payoutStatus,
    summary: r.summary,
    payout_completed_at: r.payoutCompletedAt,
    payout_initiated_by: r.payoutInitiatedBy,
  });
}));

// Searchable player picker for admin notification recipients. Returns only
// the fields needed to identify one player; nothing is trusted from the client.
app.get('/api/admin/players/search', adminAuth, requirePerm('viewPlayers'), h(async (req, res) => {
  res.json(await repo.searchPlayers(req.query.q || req.query.search || '', {
    limit: Number(req.query.limit) || 20,
  }));
}));

app.get('/api/admin/users/suggest', adminAuth, requirePerm('viewPlayers'), h(async (req, res) => {
  res.json(await repo.adminUserSuggest(req.query.q || req.query.search || '', {
    limit: Number(req.query.limit) || 10,
  }));
}));

app.get('/api/admin/users', adminAuth, requirePerm('viewPlayers'), h(async (req, res) => {
  res.json(await repo.adminUsers(req.query.search, {
    page: Number(req.query.page) || 0,
    limit: Number(req.query.limit) || 50,
  }));
}));

app.get('/api/admin/users/:id/details', adminAuth, requirePerm('viewPlayers'), h(async (req, res) => {
  res.json(await repo.adminUserDetails(req.params.id));
}));

app.get('/api/admin/users/:id/history/:kind', adminAuth, requirePerm('viewPlayers'), h(async (req, res) => {
  res.json(await repo.adminUserPage(req.params.id, req.params.kind, {
    page: Number(req.query.page) || 0,
    limit: Number(req.query.limit) || 20,
  }));
}));

app.post('/api/admin/users/:id/ban', adminAuth, requirePerm('blockPlayers'), h(async (req, res) => {
  const reason = (req.body || {}).reason;
  await repo.setBan(req.params.id, true, reason);
  await repo.audit(req.admin.username, 'ban_user', 'user', req.params.id, { reason });
  res.json({ success: true, message: 'User banned' });
}));

app.post('/api/admin/users/:id/unban', adminAuth, requirePerm('blockPlayers'), h(async (req, res) => {
  await repo.setBan(req.params.id, false, '');
  await repo.audit(req.admin.username, 'unban_user', 'user', req.params.id, null);
  res.json({ success: true, message: 'User unbanned' });
}));

// Admin-typed or generated temporary password. Hashed immediately; the plain
// value is returned once in this response and never stored or logged.
app.post('/api/admin/users/:id/reset-password', adminAuth, requirePerm('resetUserPassword'), h(async (req, res) => {
  const body = req.body || {};
  let password = String(body.password || '');
  if (body.generate || !password) password = generatePassword();
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  const user = await repo.findUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  await repo.setPassword(user.id, bcrypt.hashSync(password, 8), { mustChange: true, changedBy: req.admin.username });
  if (user.email && user.emailVerifiedAt) {
    email.sendEmail(Object.assign({ to: user.email }, email.passwordChangedEmail()))
      .catch((e) => console.error('[EMAIL] password notice failed:', e.message));
  }
  await repo.audit(req.admin.username, 'reset_user_password', 'user', user.id, { username: user.username });
  res.json({ success: true, password, message: 'Share this with the player; tell them to change it' });
}));

app.put('/api/admin/users/:id/identity', adminAuth, h(async (req, res) => {
  const { field, value, reason } = req.body || {};
  const perm = field === 'phone' ? 'editUserPhone' : field === 'email' ? 'editUserEmail' : field === 'username' ? 'editUserUsername' : null;
  if (!perm) return res.status(400).json({ error: 'Unknown field' });
  if (!can(req.admin.doc, perm)) {
    return res.status(403).json({ error: 'You do not have permission to change this field.', code: 'FORBIDDEN', permission: perm });
  }
  const why = String(reason || '').trim();
  if (why.length < 5) return res.status(400).json({ error: 'A reason of at least 5 characters is required' });
  const r = await repo.updateUserIdentity(req.params.id, field, value, { actor: req.admin.username, reason: why });
  if (!r.unchanged) {
    await repo.audit(req.admin.username, 'edit_user_' + field, 'user', req.params.id, {
      field, old_value: r.oldValue, new_value: r.newValue, reason: why,
    });
    // Notify the player in-app (and by push when a device is registered).
    const masked = field === 'phone' ? 'phone number' : field === 'email' ? 'email address' : 'username';
    const nid = await repo.createNotification({
      title: 'Account details updated',
      body: `Support changed your ${masked}. If this was not you, contact support immediately.`,
      target: 'specific',
      targetUserId: req.params.id,
      sentBy: req.admin.username,
      screen: 'profile',
    });
    await deliverPush([req.params.id], { title: 'Account details updated', body: `Support changed your ${masked}.`, data: { screen: 'profile' } }, nid);
  }
  res.json({ success: true, unchanged: !!r.unchanged, field, old_value: r.oldValue, new_value: r.newValue });
}));

app.post('/api/admin/users/:id/lock', adminAuth, requirePerm('lockAccount'), h(async (req, res) => {
  const reason = String((req.body || {}).reason || '').trim();
  if (reason.length < 5) return res.status(400).json({ error: 'A reason of at least 5 characters is required' });
  const user = await repo.findUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const r = await repo.lockUser(user.id, reason, req.admin.username);
  await repo.audit(req.admin.username, 'lock_user', 'user', user.id, { reason, flagged_withdrawals: r.flaggedWithdrawals });
  res.json({ success: true, flagged_withdrawals: r.flaggedWithdrawals });
}));

app.post('/api/admin/users/:id/unlock', adminAuth, requirePerm('lockAccount'), h(async (req, res) => {
  const r = await repo.unlockUser(req.params.id, req.admin.username);
  await repo.audit(req.admin.username, 'unlock_user', 'user', req.params.id, null);
  res.json({ success: true, ...r });
}));

app.post('/api/admin/users/:id/wallet-adjust', adminAuth, requirePerm('walletAdjust'), h(async (req, res) => {
  const { amount, reason, request_id } = req.body || {};
  const r = await repo.adjustWallet(req.params.id, amount, reason, request_id, req.admin.username);
  if (!r.already) {
    await repo.audit(req.admin.username, 'wallet_adjustment', 'user', req.params.id, {
      amount: Number(amount), reason: String(reason || '').trim(), request_id: String(request_id),
    });
  }
  res.json({
    success: true,
    already: !!r.already,
    balance: r.balance,
    message: r.already ? 'This adjustment was already applied.' : 'Wallet adjusted.',
  });
}));

// ------------------------------------------------------------------ refunds
app.get('/api/admin/refunds', adminAuth, requirePerm('viewRefunds'), h(async (req, res) => {
  res.json(await repo.listRefunds({
    type: req.query.type || null,
    status: req.query.status || null,
    search: req.query.search || req.query.q || '',
    page: Number(req.query.page) || 0,
    limit: Number(req.query.limit) || 50,
  }));
}));

app.get('/api/admin/refunds/:id', adminAuth, requirePerm('viewRefunds'), h(async (req, res) => {
  res.json(await repo.getRefundDetails(req.params.id));
}));

app.post('/api/admin/refunds/manual', adminAuth, requirePerm('manageRefunds'), h(async (req, res) => {
  const body = req.body || {};
  const tid = body.tournament_id || body.match_id || body.tournamentId || body.matchId;
  const uid = body.user_id || body.player_id || body.userId;
  if (!tid || !uid) return res.status(400).json({ error: 'Player and match are required.' });
  const r = await repo.manualRefund(tid, uid, {
    reason: body.reason,
    requestId: body.request_id || body.requestId || null,
    adminUsername: req.admin.username,
  });
  if (!r.already) {
    await repo.audit(req.admin.username, 'manual_refund', 'refund', r.refund.refund_id, {
      reason: String(body.reason || '').trim(),
      amount: r.refund.amount,
      tournament_id: String(tid),
      user_id: String(uid),
    });
  }
  const join = await repo.hasJoined(tid, uid);
  if (join) {
    await deliverPush([String(uid)], {
      title: 'Entry fee refunded',
      body: 'Your entry fee was refunded to your wallet by support.',
      data: { screen: 'wallet' },
    });
  }
  res.json({ success: true, already: !!r.already, refund: r.refund });
}));

app.get('/api/admin/finance/:key', adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  res.json(await repo.financeDetail(req.params.key));
}));

app.post('/api/admin/finance/:key/override', adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  const body = req.body || {};
  const record = await repo.setFinanceOverride(
    req.params.key, body.amount, body.reason, req.admin.username
  );
  res.json({ success: true, override: record });
}));

app.get('/api/admin/withdraws', adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  res.json(await repo.adminWithdraws(req.query.status));
}));

app.post('/api/admin/withdraws/:id/action', adminAuth, requirePerm('manageWithdrawals'), h(async (req, res) => {
  const { status, admin_txn_id, admin_note } = req.body || {};
  const r = await repo.withdrawAction(req.params.id, status, admin_txn_id, admin_note, req.admin.username);
  await repo.audit(req.admin.username, 'withdraw_' + status, 'withdraw', req.params.id, { amount: admin_txn_id || null });

  // "Approved" in this workflow means the admin confirmed the UPI transfer was
  // completed (the UI requires a transaction ID). Notify only the owner, once.
  if (!r.already && r.status === 'approved' && r.userId) {
    const nid = `wd_paid_${String(req.params.id)}`;
    const existing = await repo.db.get('notifications', nid);
    const payload = {
      title: 'Withdrawal Successful',
      body: 'Your withdrawal has been processed.',
      data: { screen: 'wallet' },
    };
    if (!existing) {
      await repo.db.create('notifications', nid, {
        title: payload.title,
        body: payload.body,
        imageUrl: null,
        target: 'specific',
        targetUserId: String(r.userId),
        targetMatchId: null,
        screen: 'wallet',
        sentBy: 'system',
        sentCount: 0,
        failCount: 0,
        pushStatus: 'pending',
        createdAt: new Date(),
      });
    }
    const ps = existing ? String(existing.pushStatus || 'pending') : 'pending';
    if (!(ps === 'sent' || ps === 'no_tokens' || ps === 'partial')) {
      await deliverPush([String(r.userId)], payload, nid);
    }
  }

  res.json({ success: true, already: !!r.already });
}));

app.get('/api/admin/stats', adminAuth, requirePerm('viewDashboard'), h(async (req, res) => {
  res.json(await repo.adminStats());
}));

// ------------------------------------------------------------ content admin
app.get('/api/admin/games', adminAuth, requirePerm('manageGames'), h(async (req, res) => {
  res.json(await repo.listGames({ includeInactive: true }));
}));

app.post('/api/admin/games', adminAuth, requirePerm('manageGames'), h(async (req, res) => {
  const id = await repo.createGame(req.body || {});
  await repo.audit(req.admin.username, 'create_game', 'game', id, { title: (req.body || {}).title });
  res.json({ success: true, id });
}));

app.put('/api/admin/games/:id', adminAuth, requirePerm('manageGames'), h(async (req, res) => {
  await repo.updateGame(req.params.id, req.body || {});
  await repo.audit(req.admin.username, 'update_game', 'game', req.params.id, null);
  res.json({ success: true });
}));

app.delete('/api/admin/games/:id', adminAuth, requirePerm('manageGames'), h(async (req, res) => {
  await repo.deleteGame(req.params.id);
  await repo.audit(req.admin.username, 'delete_game', 'game', req.params.id, null);
  res.json({ success: true });
}));

app.get('/api/admin/banners', adminAuth, requirePerm('manageBanners'), h(async (req, res) => {
  res.json(await repo.listBanners({ includeInactive: true }));
}));

app.post('/api/admin/banners', adminAuth, requirePerm('manageBanners'), h(async (req, res) => {
  const id = await repo.createBanner(req.body || {});
  await repo.audit(req.admin.username, 'create_banner', 'banner', id, null);
  res.json({ success: true, id });
}));

app.put('/api/admin/banners/:id', adminAuth, requirePerm('manageBanners'), h(async (req, res) => {
  await repo.updateBanner(req.params.id, req.body || {});
  await repo.audit(req.admin.username, 'update_banner', 'banner', req.params.id, null);
  res.json({ success: true });
}));

app.delete('/api/admin/banners/:id', adminAuth, requirePerm('manageBanners'), h(async (req, res) => {
  await repo.deleteBanner(req.params.id);
  await repo.audit(req.admin.username, 'delete_banner', 'banner', req.params.id, null);
  res.json({ success: true });
}));

app.post('/api/admin/upload', adminAuth, requirePerm('manageGames'), imageUpload.single('image'), h(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose an image to upload' });
  try {
    const stored = await storeImage(req.file);
    await repo.audit(req.admin.username, 'upload_image', 'image', null, { storage: stored.storage });
    res.json({ success: true, url: stored.url, storage: stored.storage });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Upload failed' });
  }
}));

app.get('/api/admin/notifications', adminAuth, h(async (req, res) => {
  res.json(await repo.adminNotifications(Number(req.query.limit) || 50));
}));

app.get('/api/admin/settings', adminAuth, h(async (req, res) => {
  res.json(await settingsPayload());
}));

app.put('/api/admin/settings', adminAuth, h(async (req, res) => {
  const body = req.body || {};
  const sensitive = Object.keys(body).filter((k) => !ADMIN_EDITABLE_SETTINGS.includes(k));
  if (sensitive.length && !can(req.admin.doc, 'updateSensitiveSettings')) {
    return res.status(403).json({
      error: 'Only the owner can change these settings.',
      code: 'FORBIDDEN',
      permission: 'updateSensitiveSettings',
    });
  }
  const settings = await repo.updateSettings(body);
  await repo.audit(req.admin.username, 'update_settings', 'settings', 'app', { keys: Object.keys(body) });
  res.json({ success: true, settings });
}));

app.post('/api/admin/notifications', adminAuth, requirePerm('sendNotifications'), h(async (req, res) => {
  const { title, message, target, target_user_id, target_match_id, image_url } = req.body || {};
  if (!title || !message) return res.status(400).json({ error: 'Title and message are required' });
  const mode = target || 'all';
  let sent = 0;
  let recipient = null;
  let pushResult = { sent: 0, failed: 0 };

  if (mode === 'match') {
    if (!target_match_id) return res.status(400).json({ error: 'Choose a match' });
    let rows = await repo.tournamentJoins(target_match_id);
    // Admin may send to all joined players or hand-pick a subset.
    const picked = Array.isArray(req.body.target_user_ids) ? req.body.target_user_ids.map(String) : null;
    if (picked) {
      if (!picked.length) return res.status(400).json({ error: 'Select at least one player' });
      const allowed = new Set(rows.map((r) => String(r.user_id)));
      rows = rows.filter((r) => allowed.has(String(r.user_id)) && picked.includes(String(r.user_id)));
      if (!rows.length) return res.status(400).json({ error: 'Selected players are not in this match' });
    }
    if (!rows.length) return res.status(400).json({ error: 'No players joined this match yet' });
    const screen = String((req.body || {}).screen || `match:${target_match_id}`).slice(0, 120);
    const ids = [];
    for (const row of rows) {
      const id = await repo.createNotification({
        title, body: message, target: 'specific',
        targetUserId: row.user_id, targetMatchId: target_match_id,
        sentBy: req.admin.username, imageUrl: image_url, screen,
      });
      ids.push(id);
      sent++;
    }
    const uids = [...new Set(rows.map((r) => r.user_id))];
    pushResult = await deliverPush(uids, {
      title, body: message, imageUrl: image_url,
      data: { screen },
    });
    for (const id of ids) {
      await repo.touchNotification(id, {
        sentCount: pushResult.sent, failCount: pushResult.failed,
        pushStatus: pushResult.skipped ? 'skipped' : 'sent',
      });
    }
  } else if (mode === 'specific') {
    const uid = String(target_user_id || '').trim();
    if (!uid) return res.status(400).json({ error: 'Please select a player.' });
    // Never trust a client-supplied id or username: resolve against the user
    // collection and send only to that database id.
    const player = await repo.findUserById(uid);
    if (!player) return res.status(404).json({ error: 'Player not found. Select a player from the list.' });
    recipient = { id: player.id, username: player.username || 'Player' };
    const id = await repo.createNotification({
      title, body: message, target: 'specific',
      targetUserId: player.id, targetMatchId: null,
      sentBy: req.admin.username, imageUrl: image_url,
    });
    pushResult = await deliverPush([String(player.id)], {
      title, body: message, imageUrl: image_url, data: { screen: 'notifications' },
    }, id);
    sent = 1;
  } else {
    const id = await repo.createNotification({
      title, body: message, target: 'all',
      targetUserId: null, targetMatchId: null,
      sentBy: req.admin.username, imageUrl: image_url,
    });
    pushResult = await deliverTopic('all', {
      title, body: message, imageUrl: image_url, data: { screen: 'notifications' },
    }, id);
    sent = 1;
  }

  await repo.audit(req.admin.username, 'send_notification', 'notification', null, {
    target: mode, sent, push_sent: pushResult.sent, push_failed: pushResult.failed,
  });
  res.json({
    success: true,
    sent,
    recipient,
    push: {
      sent: pushResult.sent,
      failed: pushResult.failed,
      skipped: !!pushResult.skipped,
      noTokens: !!(pushResult.noTokens || pushResult.skipped),
    },
  });
}));

// ----------------------------------------------------------- notifications
app.get('/api/notifications', h(async (req, res) => {
  const uid = optionalUserId(req);
  res.json(await repo.listNotifications(uid));
}));

// ------------------------------------------------------------- leaderboard
app.get('/api/leaderboard', h(async (req, res) => {
  res.json(await repo.leaderboard(req.query.by, Number(req.query.limit) || 50));
}));

app.get('/api/settings', h(async (req, res) => {
  res.json(await settingsPayload());
}));

// --------------------------------------------------------------- app update
// App release metadata comes from backend/app-release.js. No page hardcodes an
// APK URL or a stale installed version, and versionName is never used as the
// primary comparison.
app.get('/api/app-download', (req, res) => {
  try {
    const info = releases.meta('user', { baseUrl: requestOrigin(req) });
    if (!info || !info.apkAvailable) {
      return res.status(503).json({
        success: false, available: false, app: 'user', name: 'REAL PLAY',
        error: 'Download is temporarily unavailable. Please try again.',
      });
    }
    res.json({
      success: true,
      available: true,
      app: 'user',
      name: 'REAL PLAY',
      version: info.versionName,
      version_code: info.versionCode,
      version_name: info.versionName,
      apk_url: info.apkUrl,
      file_size: info.fileSize,
      sha256: info.sha256,
      release_date: info.releaseDate,
      notes: info.notes,
      mandatory: info.mandatory,
      package_id: info.packageId,
    });
  } catch (e) {
    res.status(503).json({ success: false, available: false, error: 'Download metadata is unavailable.' });
  }
});

function adminUpdateGate(req, res, next) {
  if (String(req.query.app || '') === 'admin') return adminAuth(req, res, next);
  next();
}

app.get('/api/update-check', adminUpdateGate, (req, res) => {
  const appName = String(req.query.app || '');
  if (!['user', 'admin'].includes(appName)) {
    return res.status(400).json({ error: 'Unknown app', updateAvailable: false, status: 'invalid_app' });
  }
  const rawVc = req.query.versionCode;
  const installedVersionCode = Number(rawVc);
  if (!Number.isInteger(installedVersionCode) || installedVersionCode <= 0) {
    return res.status(400).json({
      error: 'A valid installed versionCode is required.',
      updateAvailable: false,
      status: 'invalid_version_code',
    });
  }
  let info;
  try {
    info = releases.meta(appName, {
      baseUrl: requestOrigin(req),
      adminToken: appName === 'admin' ? releases.adminDownloadToken(JWT_SECRET) : null,
    });
    if (!info || !info.valid) throw new Error('Invalid release metadata');
  } catch (e) {
    return res.status(503).json({
      error: 'Update metadata is unavailable.', updateAvailable: false, status: 'metadata_invalid', apkUrl: null,
    });
  }

  const base = {
    app: appName,
    packageId: info.packageId,
    installedVersionCode,
    availableVersionCode: info.versionCode,
    versionCode: info.versionCode,
    versionName: info.versionName,
    availableVersionName: info.versionName,
    version_name: info.versionName,
    notes: info.notes,
    mandatory: !!info.mandatory,
    releaseDate: info.releaseDate,
    apkSha256: null,
    apkSize: null,
    apkUrl: null,
  };

  if (!info.apkAvailable) {
    return res.status(503).json(Object.assign(base, {
      updateAvailable: false,
      status: 'metadata_unavailable',
      apkAvailable: false,
      error: 'Update information is temporarily unavailable. Please try again later.',
    }));
  }

  if (installedVersionCode === info.versionCode) {
    return res.json(Object.assign(base, {
      updateAvailable: false, status: 'current', message: "You're using the latest version.",
    }));
  }
  if (installedVersionCode > info.versionCode) {
    return res.json(Object.assign(base, {
      updateAvailable: false, status: 'ahead',
      message: 'Installed version is newer than the published release. No downgrade required.',
    }));
  }
  return res.json(Object.assign(base, {
    updateAvailable: true,
    status: 'update_available',
    message: 'Update available',
    apkUrl: info.apkUrl,
    apkSha256: info.sha256,
    apkSize: info.apkSize,
    apkAvailable: true,
  }));
});

function adminDownloadAllowed(req) {
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ')) {
    try {
      const decoded = jwt.verify(header.replace('Bearer ', ''), JWT_SECRET);
      if (decoded.role === 'admin') return true;
    } catch (_) { /* fall through to signed-link check */ }
  }
  return releases.verifyAdminDownloadToken(req.query.token, JWT_SECRET);
}

app.get('/api/downloads/:filename', h(async (req, res) => {
  const filename = String(req.params.filename || '');
  const userFile = releases.RELEASES.user.apkFile;
  const adminFile = releases.RELEASES.admin.apkFile;
  if (filename !== userFile && filename !== adminFile) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (filename === adminFile && !adminDownloadAllowed(req)) {
    return res.status(403).json({ error: 'Admin download requires an authorized admin session.' });
  }
  const filePath = path.join(downloadDir, filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'APK not found' });
  res.download(filePath, filename);
}));

// Readable JSON for upload-size/type failures instead of Express' HTML page.
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `Image must be ${MAX_IMAGE_UPLOAD_MB} MB or smaller.` });
  }
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: `Upload failed. Choose one image up to ${MAX_IMAGE_UPLOAD_MB} MB.` });
  }
  if (err && /JPEG, PNG or WebP/.test(String(err.message || ''))) {
    return res.status(400).json({ error: err.message });
  }
  console.error('[UNHANDLED]', err && err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

module.exports = { app, repo, createRepo, deliverPush };


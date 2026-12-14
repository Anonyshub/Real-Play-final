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

const { createRepo, RepoError } = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';
// No hardcoded fallback: an unset JWT_SECRET gets a random per-process value
// (tokens then reset on restart). Production refuses to boot without a real one.
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const OTP_DEBUG = String(process.env.OTP_DEBUG || '').toLowerCase() === 'true';
const USER_TOKEN_TTL = process.env.USER_TOKEN_TTL || '7d';
const ADMIN_TOKEN_TTL = process.env.ADMIN_TOKEN_TTL || '12h';

const APP_VERSIONS = {
  user: { versionCode: 4, versionName: '1.3', apkFile: 'RealPlay-User.apk', packageId: 'com.realplay.user' },
  admin: { versionCode: 4, versionName: '1.3', apkFile: 'RealPlay-Admin.apk', packageId: 'com.realplay.admin' },
};

const downloadDir = path.join(__dirname, '..', 'downloads');
const uploadDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const repo = createRepo();

// ---------------------------------------------------------------- middleware
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '1mb' }));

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

app.use('/admin', express.static(path.join(__dirname, '..', 'admin')));
app.use('/user', express.static(path.join(__dirname, '..', 'user-app')));
app.use('/downloads', express.static(downloadDir));
app.use('/uploads', express.static(uploadDir));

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

function auth(req, res, next) {
  const h = req.headers.authorization;
  if (!h) return res.status(401).json({ error: 'No token' });
  try {
    req.user = jwt.verify(h.replace('Bearer ', ''), JWT_SECRET);
    next();
  } catch (e) {
    return res.status(401).json({ error: e.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token' });
  }
}
function adminAuth(req, res, next) {
  const h = req.headers.authorization;
  if (!h) return res.status(401).json({ error: 'No token' });
  try {
    const d = jwt.verify(h.replace('Bearer ', ''), JWT_SECRET);
    if (d.role !== 'admin') throw new Error('role');
    req.admin = d;
    next();
  } catch (e) {
    return res.status(401).json({ error: e.name === 'TokenExpiredError' ? 'Admin token expired' : 'Admin token required' });
  }
}
function optionalUserId(req) {
  const h = req.headers.authorization;
  if (!h) return null;
  try { return jwt.verify(h.replace('Bearer ', ''), JWT_SECRET).id; } catch (e) { return null; }
}

function fail(res, e) {
  if (e instanceof RepoError) return res.status(e.status).json({ error: e.message, code: e.code });
  console.error('[ERROR]', e && e.message);
  return res.status(500).json({ error: 'Database error' });
}
const h = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => fail(res, e));

const genOTP = () => Math.floor(100000 + Math.random() * 900000).toString();

function webhookAllowed(req) {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) return { ok: false, status: 503, message: 'Webhook not configured (WEBHOOK_SECRET unset)' };
  const given = String(req.headers['x-webhook-secret'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return { ok: false, status: 401, message: 'Unauthorized' };
  return crypto.timingSafeEqual(a, b) ? { ok: true } : { ok: false, status: 401, message: 'Unauthorized' };
}

// -------------------------------------------------------------------- health
app.get('/api/health', (req, res) => res.json({ ok: true, backend: repo.backendName, time: new Date().toISOString() }));

// ---------------------------------------------------------------------- auth
app.post('/api/send-otp', h(async (req, res) => {
  const { phone, purpose } = req.body || {};
  if (!phone || String(phone).length < 10) return res.json({ error: 'Valid phone required' });
  const otp = genOTP();
  const expires = new Date(Date.now() + 5 * 60 * 1000);
  await repo.sendOtp(String(phone), purpose || 'register', otp, expires);
  if (OTP_DEBUG) console.log(`[OTP DEBUG] ${purpose || 'register'} for ${phone}: ${otp}`);
  const payload = { success: true, message: `OTP sent to ${phone}`, expires_at: expires.toISOString() };
  if (OTP_DEBUG) payload.otp_debug = otp;
  res.json(payload);
}));

app.post('/api/verify-otp', h(async (req, res) => {
  const { phone, otp, purpose } = req.body || {};
  const ok = await repo.verifyOtp(String(phone), String(otp), purpose || 'register');
  if (!ok) return res.json({ error: 'Invalid or expired OTP' });
  res.json({ success: true, verified: true });
}));

app.post('/api/register', h(async (req, res) => {
  const { phone, username, password, referral_code, otp } = req.body || {};
  if (!phone || !password) return res.json({ error: 'phone/password required' });
  if (!otp) return res.json({ error: 'OTP required. Call /api/send-otp first.' });

  const valid = await repo.verifyOtp(String(phone), String(otp), 'register');
  if (!valid) return res.json({ error: 'Invalid or expired OTP. Request new OTP.' });

  try {
    const created = await repo.register({
      phone: String(phone),
      username,
      passwordHash: bcrypt.hashSync(password, 8),
      referralCode: referral_code || null,
    });
    const token = jwt.sign({ id: created.uid, phone, role: 'user' }, JWT_SECRET, { expiresIn: USER_TOKEN_TTL });
    res.json({
      token,
      user: {
        id: created.uid,
        phone,
        referral_code: created.referralCode,
        wallet_balance: created.walletBalance,
      },
    });
  } catch (e) {
    if (e instanceof RepoError && e.code === 'PHONE_EXISTS') return res.status(409).json({ error: 'Phone already exists' });
    throw e;
  }
}));

app.post('/api/forgot-password', h(async (req, res) => {
  const { phone } = req.body || {};
  const user = await repo.findUserByPhone(String(phone));
  if (!user) return res.json({ error: 'Phone not registered' });
  const otp = genOTP();
  await repo.sendOtp(String(phone), 'reset', otp, new Date(Date.now() + 5 * 60 * 1000));
  if (OTP_DEBUG) console.log(`[OTP DEBUG] reset for ${phone}: ${otp}`);
  const payload = { success: true, message: 'OTP sent for password reset' };
  if (OTP_DEBUG) payload.otp_debug = otp;
  res.json(payload);
}));

app.post('/api/reset-password', h(async (req, res) => {
  const { phone, otp, new_password } = req.body || {};
  if (!phone || !otp || !new_password) return res.json({ error: 'phone, otp, new_password required' });
  const ok = await repo.verifyOtp(String(phone), String(otp), 'reset');
  if (!ok) return res.json({ error: 'Invalid or expired OTP' });
  const user = await repo.findUserByPhone(String(phone));
  if (!user) return res.json({ error: 'Phone not registered' });
  await repo.setPassword(user.id, bcrypt.hashSync(new_password, 8));
  res.json({ success: true, message: 'Password reset successful. Login now.' });
}));

app.post('/api/login', h(async (req, res) => {
  const { phone, password } = req.body || {};
  const user = await repo.findUserByPhone(String(phone));
  if (!user || !user.passwordHash || !bcrypt.compareSync(String(password || ''), user.passwordHash)) {
    return res.json({ error: 'Invalid credentials' });
  }
  if (user.banned) {
    return res.json({ error: 'Your account is banned. Reason: ' + (user.banReason || 'Violation of fair play') + ' Contact support.' });
  }
  const token = jwt.sign({ id: user.id, phone: user.phone, role: 'user' }, JWT_SECRET, { expiresIn: USER_TOKEN_TTL });
  res.json({
    token,
    user: {
      id: user.id,
      phone: user.phone,
      username: user.username,
      wallet_balance: Number(user.walletBalance || 0),
      referral_code: user.referralCode,
    },
  });
}));

app.post('/api/admin/login', h(async (req, res) => {
  const { username, password } = req.body || {};
  let admin;
  try {
    admin = await repo.findAdmin(String(username || ''));
  } catch (e) {
    // Never mask a storage failure as "invalid credentials".
    console.error('[ADMIN LOGIN] storage error:', e.message);
    return res.status(500).json({ error: 'Database error' });
  }
  if (!admin || !admin.passwordHash || !bcrypt.compareSync(String(password || ''), admin.passwordHash)) {
    return res.status(200).json({ error: 'Invalid admin' });
  }
  const token = jwt.sign({ id: admin.id || username, username: admin.username || username, role: 'admin' }, JWT_SECRET, { expiresIn: ADMIN_TOKEN_TTL });
  res.json({ token });
}));

// --------------------------------------------------------------- tournaments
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

app.get('/api/tournaments/:id/members', h(async (req, res) => {
  res.json(await repo.tournamentMembers(req.params.id));
}));

app.get('/api/tournaments/:id/joined', auth, h(async (req, res) => {
  const join = await repo.hasJoined(req.params.id, req.user.id);
  res.json({ joined: !!join, data: join ? repo.joinDto(join) : null });
}));

app.post('/api/tournaments/:id/join', auth, h(async (req, res) => {
  const { game_id, game_name } = req.body || {};
  const inGameName = game_name ? `${game_id} (${game_name})` : (game_id || '');
  const r = await repo.joinTournament(req.params.id, req.user.id, inGameName);
  res.json({ success: true, message: 'Joined! Coins deducted from wallet', balance: r.balance });
}));

app.get('/api/my/contests', auth, h(async (req, res) => {
  res.json(await repo.myContests(req.user.id));
}));

// -------------------------------------------------------------------- wallet
app.get('/api/my/wallet', auth, h(async (req, res) => {
  res.json(await repo.getWallet(req.user.id));
}));

const ADMIN_UPI = process.env.ADMIN_UPI || 'shubhamsehrawatoffical@oksbi';

app.post('/api/wallet/create-order', auth, h(async (req, res) => {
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

app.post('/api/wallet/upload-screenshot', auth, upload.single('screenshot'), h(async (req, res) => {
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

app.post('/api/wallet/verify-order', auth, h(async (req, res) => {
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
app.post('/api/upi-sms-webhook', h(async (req, res) => {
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

app.post('/api/admin/simulate-bank-sms', adminAuth, h(async (req, res) => {
  const { utr, amount, raw_sms } = req.body || {};
  if (!utr || !/^[0-9]{12}$/.test(String(utr))) return res.json({ error: '12-digit UTR required' });
  const r = await repo.logBankSms(String(utr), Number(amount), raw_sms || 'Simulated');
  if (r.duplicate) return res.json({ error: 'UTR already exists' });
  if (r.verifiedOrder) return res.json({ success: true, message: `Simulated bank SMS - auto-verified order ${r.verifiedOrder}` });
  res.json({ success: true, message: `Bank SMS logged but no pending order for Rs.${amount}` });
}));

app.get('/api/admin/bank-sms', adminAuth, h(async (req, res) => {
  res.json(await repo.bankSmsLog());
}));

app.get('/api/admin/pending-orders', adminAuth, h(async (req, res) => {
  res.json(await repo.pendingOrders());
}));

app.post('/api/admin/verify-order-manual/:id', adminAuth, h(async (req, res) => {
  const r = await repo.creditOrder(req.params.id, { source: 'manual_admin' });
  if (r.already) return res.json({ error: 'Already done' });
  await repo.audit(req.admin.username, 'verify_order', 'walletTx', req.params.id, { amount: r.amount });
  res.json({ success: true });
}));

// -------------------------------------------------------------------- admin
app.get('/api/admin/tournaments', adminAuth, h(async (req, res) => {
  res.json(await repo.adminTournaments());
}));

app.post('/api/admin/tournaments', adminAuth, h(async (req, res) => {
  const id = await repo.createTournament(req.body || {}, req.admin.username);
  await repo.audit(req.admin.username, 'create_tournament', 'tournament', id, { title: req.body.title });
  res.json({ success: true, id });
}));

app.put('/api/admin/tournaments/:id', adminAuth, h(async (req, res) => {
  await repo.updateTournament(req.params.id, req.body || {});
  await repo.audit(req.admin.username, 'update_tournament', 'tournament', req.params.id, null);
  res.json({ success: true });
}));

app.delete('/api/admin/tournaments/:id', adminAuth, h(async (req, res) => {
  await repo.deleteTournament(req.params.id);
  await repo.audit(req.admin.username, 'delete_tournament', 'tournament', req.params.id, null);
  res.json({ success: true });
}));

app.post('/api/admin/tournaments/:id/end', adminAuth, h(async (req, res) => {
  await repo.endTournament(req.params.id);
  await repo.audit(req.admin.username, 'end_tournament', 'tournament', req.params.id, null);
  res.json({ success: true, message: 'Tournament ended, moved to Result' });
}));

app.post('/api/admin/tournaments/:id/release-room', adminAuth, h(async (req, res) => {
  await repo.releaseRoom(req.params.id);
  await repo.audit(req.admin.username, 'release_room', 'tournament', req.params.id, null);
  res.json({ success: true, message: 'Room details released to joined players' });
}));

app.post('/api/admin/tournaments/:id/cancel', adminAuth, h(async (req, res) => {
  const r = await repo.cancelTournament(req.params.id);
  await repo.audit(req.admin.username, 'cancel_tournament', 'tournament', req.params.id, r);
  res.json({ success: true, message: r.already ? 'Already cancelled' : `Cancelled and refunded ${r.refunded} player(s)`, refunded: r.refunded || 0 });
}));

app.get('/api/admin/tournaments/:id/joins', adminAuth, h(async (req, res) => {
  res.json(await repo.tournamentJoins(req.params.id));
}));

// Preview (no confirm) returns computed winnings for the admin to review.
app.post('/api/admin/tournaments/:id/result', adminAuth, h(async (req, res) => {
  const t = await repo.getTournament(req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const body = req.body || {};
  if (!body.confirm) {
    return res.json({ preview: true, results: repo.computeResult(t, body.results || []) });
  }
  const r = await repo.declareResult(req.params.id, body.results || []);
  await repo.audit(req.admin.username, 'declare_result', 'tournament', req.params.id, { paid: r.paid });
  res.json({ success: true, already: !!r.already, paid: r.paid || 0, results: r.results || [] });
}));

app.get('/api/admin/users', adminAuth, h(async (req, res) => {
  res.json(await repo.adminUsers(req.query.search));
}));

app.get('/api/admin/users/:id/details', adminAuth, h(async (req, res) => {
  res.json(await repo.adminUserDetails(req.params.id));
}));

app.post('/api/admin/users/:id/ban', adminAuth, h(async (req, res) => {
  const reason = (req.body || {}).reason;
  await repo.setBan(req.params.id, true, reason);
  await repo.audit(req.admin.username, 'ban_user', 'user', req.params.id, { reason });
  res.json({ success: true, message: 'User banned' });
}));

app.post('/api/admin/users/:id/unban', adminAuth, h(async (req, res) => {
  await repo.setBan(req.params.id, false, '');
  await repo.audit(req.admin.username, 'unban_user', 'user', req.params.id, null);
  res.json({ success: true, message: 'User unbanned' });
}));

app.get('/api/admin/withdraws', adminAuth, h(async (req, res) => {
  res.json(await repo.adminWithdraws(req.query.status));
}));

app.post('/api/admin/withdraws/:id/action', adminAuth, h(async (req, res) => {
  const { status, admin_txn_id, admin_note } = req.body || {};
  const r = await repo.withdrawAction(req.params.id, status, admin_txn_id, admin_note);
  await repo.audit(req.admin.username, 'withdraw_' + status, 'withdraw', req.params.id, { amount: admin_txn_id || null });
  res.json({ success: true, already: !!r.already });
}));

app.get('/api/admin/stats', adminAuth, h(async (req, res) => {
  res.json(await repo.adminStats());
}));

app.post('/api/admin/notifications', adminAuth, h(async (req, res) => {
  const { title, message, target, target_user_id, target_match_id, image_url } = req.body || {};
  if (!title || !message) return res.json({ error: 'title and message required' });
  const id = await repo.createNotification({
    title, body: message,
    target: target || 'all',
    targetUserId: target === 'specific' ? target_user_id : null,
    targetMatchId: target === 'match' ? target_match_id : null,
    sentBy: req.admin.username,
    imageUrl: image_url,
  });
  await repo.audit(req.admin.username, 'send_notification', 'notification', id, { target: target || 'all' });
  res.json({ success: true, id });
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
  res.json(await repo.getSettings());
}));

// --------------------------------------------------------------- app update
app.get('/api/update-check', (req, res) => {
  const { app: appName, versionCode } = req.query;
  const info = APP_VERSIONS[appName];
  if (!info) return res.status(400).json({ error: 'Unknown app' });
  const instVc = parseInt(versionCode, 10) || 0;
  const updateAvailable = info.versionCode > instVc;
  const apkUrl = updateAvailable ? `${req.protocol}://${req.get('host')}/api/downloads/${info.apkFile}` : null;

  const base = {
    app: appName, packageId: info.packageId,
    installedVersionCode: instVc,
    availableVersionCode: info.versionCode,
    versionName: info.versionName,
    updateAvailable, mandatory: false,
    apkUrl: null, apkSha256: null,
  };

  if (!updateAvailable) return res.json(Object.assign(base, { message: 'App is up to date' }));

  const apkPath = path.join(downloadDir, info.apkFile);
  if (!fs.existsSync(apkPath)) {
    return res.json(Object.assign(base, { updateAvailable: true, apkUrl, message: 'APK not found on server' }));
  }
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(apkPath);
  stream.on('data', (d) => hash.update(d));
  stream.on('end', () => {
    res.json(Object.assign(base, {
      apkUrl,
      apkSha256: hash.digest('hex'),
      apkSize: fs.statSync(apkPath).size,
      message: 'Update available',
    }));
  });
  stream.on('error', () => res.status(500).json({ error: 'Cannot read APK' }));
});

app.get('/api/downloads/:filename', (req, res) => {
  const filename = req.params.filename;
  const allowed = Object.values(APP_VERSIONS).map((v) => v.apkFile);
  if (!allowed.includes(filename)) return res.status(403).json({ error: 'Forbidden' });
  const filePath = path.join(downloadDir, filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'APK not found' });
  res.download(filePath, filename);
});

module.exports = { app, repo, createRepo };

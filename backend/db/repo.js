'use strict';
// Domain/data-access layer. Route handlers only ever talk to this module.
// Every balance change goes through runTransaction() and writes a walletTx doc,
// so it is atomic and idempotent.

const crypto = require('crypto');
const { normalizeEmail, isValidEmail, maskEmail } = require('../email');

const COLL = {
  users: 'users',
  admins: 'admins',
  phoneIndex: 'phoneIndex',
  usernameIndex: 'usernameIndex',
  emailIndex: 'emailIndex',
  referralIndex: 'referralIndex',
  utrIndex: 'utrIndex',
  games: 'games',
  tournaments: 'tournaments',
  joins: 'joins',
  walletTx: 'walletTx',
  withdraws: 'withdrawRequests',
  otps: 'otps',
  otpCodes: 'otpCodes',
  resetTokens: 'resetTokens',
  rateLimits: 'rateLimits',
  bankSms: 'bankSms',
  notifications: 'notifications',
  banners: 'banners',
  settings: 'settings',
  auditLog: 'auditLog',
};

const RANK_PRIZE_SHARE = [0.40, 0.20, 0.12, 0.08, 0.05];

// Original placeholder art. No third-party game art is bundled.
const GAME_SEED = [
  { title: 'BR Full Map', subtitle: 'Full-map battle royale', image: 'br-full-map' },
  { title: 'CS 1v1 / 2v2', subtitle: 'Close-range duels', image: 'cs-1v1-2v2' },
  { title: 'BR Survival', subtitle: 'Last squad standing', image: 'br-survival' },
  { title: 'LW 1v1 / 2v2', subtitle: 'Lone wolf duels', image: 'lw-1v1-2v2' },
  { title: 'BR Survival 2', subtitle: 'Survival, second cut', image: 'br-survival-2' },
  { title: 'CS Onetap', subtitle: 'One shot, one kill', image: 'cs-onetap' },
  { title: 'LW Lose', subtitle: 'Lose and you are out', image: 'lw-lose' },
  { title: 'LW 15 Entry', subtitle: 'Low-entry lone wolf', image: 'lw-15-entry' },
  { title: 'Only UMP Challenge', subtitle: 'UMP only, no exceptions', image: 'only-ump' },
  { title: 'Free Giveaway', subtitle: 'Free entry, real prizes', image: 'free-giveaway' },
];

const BANNER_SEED = [
  { image: 'weekend-clash', order: 1 },
  { image: 'squad-scrims', order: 2 },
];

const DEFAULT_SETTINGS = {
  announcementText: 'Room IDs drop 15 minutes before every match. Join early to lock your slot.',
  importanceNotice: 'Fair play first. Teaming, hacks or account sharing means an immediate ban and forfeited entry fee.',
  contact: { whatsapp: '', email: 'support@realplay.example', telegram: '' },
  faq: [
    { q: 'How do I join a match?', a: 'Open a game, choose Upcoming, select a match and confirm your in-game name.' },
    { q: 'When is the room ID released?', a: 'The admin releases room ID and password to joined players shortly before the match starts.' },
    { q: 'How do winnings reach my wallet?', a: 'Results are verified by the admin, then prize money is credited to your Real-Play wallet.' },
  ],
  aboutUs: 'Real-Play runs daily Free Fire and BGMI scrims with clear entry fees, published prize pools and manual room release. Built for players who want scheduled competition, not random lobbies.',
  privacyPolicy: 'We store your phone number, username, wallet ledger and match entries so we can run tournaments, pay winnings and resolve disputes. We never sell personal data. Phone numbers are hidden from public leaderboards and member lists.',
  terms: 'One account per player. Entry fees are deducted when you join and are refunded if a match is cancelled. Cheating, teaming or sharing accounts results in a ban and forfeiture of entry fees. Prize decisions are final after admin verification.',
};

class RepoError extends Error {
  constructor(code, message, status, extra) {
    super(message || code);
    this.code = code;
    this.status = status || 400;
    this.extra = extra || null;
  }
}

const pad = (n) => String(n).padStart(2, '0');
function fmtDate(d) {
  if (!d) return null;
  const x = new Date(d);
  if (isNaN(x.getTime())) return null;
  return x.getFullYear() + '-' + pad(x.getMonth() + 1) + '-' + pad(x.getDate()) +
    ' ' + pad(x.getHours()) + ':' + pad(x.getMinutes()) + ':' + pad(x.getSeconds());
}
function isoDate(d) {
  if (!d) return null;
  const x = new Date(d);
  return isNaN(x.getTime()) ? null : x.toISOString();
}
// Timestamp.fromDate() throws an opaque "seconds is not a valid integer" on an
// Invalid Date, which surfaced to the admin UI as a generic 500 "Database error".
// Reject unparseable match times with a clear 400 instead.
function parseMatchTime(value) {
  const d = new Date(value);
  if (isNaN(d.getTime())) {
    throw new RepoError('INVALID_MATCH_TIME', 'Invalid match time. Use YYYY-MM-DD HH:MM:SS.', 400);
  }
  return d;
}

function randCode() {
  return 'PC' + Math.random().toString(36).substring(2, 6).toUpperCase();
}

// A match is "ongoing" from its start time, without any server timer. Render's
// free tier sleeps, so the status is derived on every read and written back
// lazily the first time it is observed. Cancelled and resulted matches never
// auto-change; only declare-result moves an ongoing match to result.
function effectiveStatus(t, now = Date.now()) {
  if (!t) return null;
  const status = t.status || 'upcoming';
  if (status !== 'upcoming') return status;
  const start = t.startTime ? new Date(t.startTime).getTime() : NaN;
  if (!isNaN(start) && start <= now) return 'ongoing';
  return 'upcoming';
}

const INDIAN_MOBILE = /^[6-9]\d{9}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;

// Verification-code policy. Defaults are the production rules; tests shorten
// only the resend window so they do not have to sleep for a minute.
const OTP_TTL_MS = Math.max(1, Number(process.env.OTP_TTL_MINUTES || 5)) * 60 * 1000;
const OTP_RESEND_MS = Math.max(0, Number(process.env.OTP_RESEND_SECONDS == null ? 60 : process.env.OTP_RESEND_SECONDS)) * 1000;
const OTP_MAX_ATTEMPTS = Math.max(1, Number(process.env.OTP_MAX_ATTEMPTS || 5));
const OTP_HOURLY_LIMIT = Math.max(1, Number(process.env.OTP_HOURLY_LIMIT || 5));

function otpDocId(identifier, purpose) {
  return crypto.createHash('sha256').update(String(identifier) + '|' + String(purpose)).digest('hex');
}
function otpCodeHash(code, salt) {
  const pepper = process.env.OTP_PEPPER || process.env.JWT_SECRET || 'realplay-otp';
  return crypto.createHmac('sha256', pepper).update(String(salt) + ':' + String(code)).digest('hex');
}
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}
function sameHash(a, b) {
  const left = Buffer.from(String(a || ''), 'hex');
  const right = Buffer.from(String(b || ''), 'hex');
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}
function rateLimitDocId(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

class Repo {
  constructor(driver) {
    this.db = driver;
    this._statsCache = null;
    this._settingsCache = null;
    this._gamesCache = null;
    this._bannersCache = null;
  }

  get backendName() {
    return this.db.name;
  }

  // ---------------------------------------------------------------- mappers
  userDto(u) {
    if (!u) return null;
    return {
      id: u.id,
      phone: u.phone,
      username: u.username,
      email: u.email || null,
      email_verified: !!u.emailVerifiedAt,
      email_verified_at: fmtDate(u.emailVerifiedAt),
      must_add_email: !u.email || !u.emailVerifiedAt,
      otp_last_request_at: fmtDate(u.lastOtpRequestAt),
      otp_request_count: Number(u.otpRequestCount || 0),
      wallet_balance: Number(u.walletBalance || 0),
      referral_code: u.referralCode || null,
      referred_by: u.referredBy || null,
      banned: u.banned ? 1 : 0,
      ban_reason: u.banReason || '',
      status: u.status === 'locked' ? 'locked' : 'active',
      locked_reason: u.lockedReason || '',
      must_change_password: !!u.mustChangePassword,
      last_login: fmtDate(u.lastLoginAt),
      last_password_change: fmtDate(u.lastPasswordChange),
      total_kills: Number(u.totalKills || 0),
      total_winnings: Number(u.totalEarning || 0),
      matches_played: Number(u.matchesPlayed || 0),
      created_at: fmtDate(u.createdAt),
    };
  }

  tournamentDto(t, includeRoom) {
    if (!t) return null;
    const out = {
      id: t.id,
      title: t.title,
      game: t.game || t.gameId || 'Free Fire',
      game_id: t.gameId || null,
      entry_fee: Number(t.entryFee || 0),
      prize_pool: Number(t.prizePool || 0),
      per_kill: Number(t.perKill || 0),
      match_type: t.type || t.matchType || 'Solo',
      map: t.map || 'Bermuda',
      slots_total: Number(t.maxPlayers || 0),
      slots_joined: Number(t.joinedCount || 0),
      match_time: fmtDate(t.startTime),
      status: t.status || 'upcoming',
      image_url: t.bannerUrl || null,
      match_no: t.matchNo || String(t.id).slice(-6).toUpperCase(),
      room_visible: !!t.roomVisible,
      rules: t.rules || '',
      result_declared: !!t.resultDeclared,
      created_at: fmtDate(t.createdAt),
    };
    if (includeRoom) {
      out.room_id = t.roomId || '';
      out.room_password = t.roomPassword || '';
    }
    return out;
  }

  joinDto(j) {
    if (!j) return null;
    return {
      id: j.id,
      tournament_id: j.tournamentId,
      user_id: j.userId,
      game_id: j.inGameName || '',
      kills: Number(j.kills || 0),
      prize_won: Number(j.winnings || 0),
      position: j.rank == null ? null : String(j.rank),
      status: j.status || 'joined',
      joined_at: fmtDate(j.joinedAt),
    };
  }

  walletTxDto(t) {
    if (!t) return null;
    return {
      id: t.id,
      user_id: t.userId,
      amount: Number(t.amount || 0),
      type: t.type,
      status: t.status,
      method: t.method || null,
      order_id: t.orderId || null,
      utr: t.utr || null,
      screenshot_url: t.screenshotUrl || null,
      tournament_id: t.tournamentId || null,
      reason: t.reason || null,
      admin: t.adminUsername || null,
      created_at: fmtDate(t.createdAt),
    };
  }

  withdrawDto(w) {
    if (!w) return null;
    return {
      id: w.id,
      user_id: w.userId,
      amount: Number(w.amount || 0),
      upi_id: w.upiId,
      status: w.status,
      admin_txn_id: w.adminTxnId || '',
      admin_note: w.adminNote || '',
      flagged: !!w.flagged,
      flag_reason: w.flagReason || '',
      created_at: fmtDate(w.createdAt),
    };
  }

  notificationDto(n) {
    if (!n) return null;
    return {
      id: n.id,
      title: n.title,
      message: n.body || n.message || '',
      image_url: n.imageUrl || null,
      target: n.target || 'all',
      target_user_id: n.targetUserId || null,
      target_match_id: n.targetMatchId || null,
      sent_count: Number(n.sentCount || 0),
      fail_count: Number(n.failCount || 0),
      push_status: n.pushStatus || 'pending',
      created_at: fmtDate(n.createdAt),
    };
  }

  // ------------------------------------------------------------------- auth
  // ------------------------------------------------------- email verification
  // One document per identifier + purpose holds the current code. The code is
  // only stored as an HMAC with a per-code salt, so neither a database dump nor
  // an API response can reveal it. The same transaction enforces the resend
  // cooldown and the hourly ceiling.
  async issueOtp({ channel, identifier, purpose, code, uid = null }) {
    const key = otpDocId(identifier, purpose);
    const now = Date.now();
    return this.db.runTransaction(async (tx) => {
      const current = await tx.get(COLL.otpCodes, key);
      if (current && current.createdAt) {
        const sentAt = new Date(current.createdAt).getTime();
        if (!isNaN(sentAt) && now - sentAt < OTP_RESEND_MS) {
          const wait = Math.ceil((OTP_RESEND_MS - (now - sentAt)) / 1000);
          throw new RepoError('OTP_COOLDOWN', `Wait ${wait} seconds before requesting another code.`, 429, { retry_after_seconds: wait });
        }
      }
      let windowStart = current && current.windowStart ? new Date(current.windowStart).getTime() : now;
      let windowCount = current ? Number(current.windowCount || 0) : 0;
      if (isNaN(windowStart) || now - windowStart >= 60 * 60 * 1000) {
        windowStart = now;
        windowCount = 0;
      }
      if (windowCount >= OTP_HOURLY_LIMIT) {
        const retry = Math.ceil((windowStart + 60 * 60 * 1000 - now) / 1000);
        throw new RepoError('OTP_LIMIT', 'Too many codes requested for this email. Try again in an hour.', 429, { retry_after_seconds: Math.max(retry, 1) });
      }
      const salt = crypto.randomBytes(16).toString('hex');
      tx.set(COLL.otpCodes, key, {
        channel,
        identifier: String(identifier),
        purpose: String(purpose),
        uid: uid ? String(uid) : null,
        codeHash: otpCodeHash(code, salt),
        salt,
        attempts: 0,
        used: false,
        expiresAt: new Date(now + OTP_TTL_MS),
        createdAt: new Date(now),
        lastSentAt: new Date(now),
        windowStart: new Date(windowStart),
        windowCount: windowCount + 1,
      }, { merge: true });
      return { expiresAt: new Date(now + OTP_TTL_MS), resendAfter: Math.ceil(OTP_RESEND_MS / 1000) };
    });
  }

  async verifyOtpCode({ identifier, purpose, code, uid = null }) {
    const key = otpDocId(identifier, purpose);
    return this.db.runTransaction(async (tx) => {
      const row = await tx.get(COLL.otpCodes, key);
      if (!row || row.used) return { ok: false, reason: 'invalid', attemptsLeft: 0 };
      if (uid && row.uid && String(row.uid) !== String(uid)) return { ok: false, reason: 'invalid', attemptsLeft: 0 };
      if (!row.expiresAt || new Date(row.expiresAt).getTime() <= Date.now()) {
        return { ok: false, reason: 'expired', attemptsLeft: 0 };
      }
      const attempts = Number(row.attempts || 0);
      if (attempts >= OTP_MAX_ATTEMPTS) return { ok: false, reason: 'too_many', attemptsLeft: 0 };
      const match = sameHash(otpCodeHash(String(code || ''), row.salt), row.codeHash);
      if (!match) {
        const next = attempts + 1;
        tx.update(COLL.otpCodes, key, { attempts: next, lastAttemptAt: new Date() });
        return { ok: false, reason: 'invalid', attemptsLeft: Math.max(0, OTP_MAX_ATTEMPTS - next) };
      }
      tx.update(COLL.otpCodes, key, { used: true, usedAt: new Date() });
      return {
        ok: true,
        attemptsLeft: 0,
        sentAt: row.lastSentAt || row.createdAt || new Date(),
        requestCount: Number(row.windowCount || 1),
      };
    });
  }

  async revokeOtp(identifier, purpose) {
    await this.db.delete(COLL.otpCodes, otpDocId(identifier, purpose));
  }

  async noteOtpRequest(uid) {
    if (!uid) return;
    await this.db.runTransaction(async (tx) => {
      const user = await tx.get(COLL.users, String(uid));
      if (!user) return;
      tx.update(COLL.users, String(uid), {
        lastOtpRequestAt: new Date(),
        otpRequestCount: Number(user.otpRequestCount || 0) + 1,
      });
    });
  }

  // Generic fixed-window limiter used for per-IP forgot-password and
  // registration send limits. Stores only a hash of the key.
  async consumeRateLimit(key, limit, windowMs) {
    const id = rateLimitDocId(key);
    const now = Date.now();
    return this.db.runTransaction(async (tx) => {
      const row = await tx.get(COLL.rateLimits, id);
      let start = row && row.windowStart ? new Date(row.windowStart).getTime() : now;
      let count = row ? Number(row.count || 0) : 0;
      if (isNaN(start) || now - start >= windowMs) {
        start = now;
        count = 0;
      }
      if (count >= limit) {
        return { allowed: false, retryAfter: Math.max(1, Math.ceil((start + windowMs - now) / 1000)) };
      }
      tx.set(COLL.rateLimits, id, {
        count: count + 1,
        windowStart: new Date(start),
        updatedAt: new Date(now),
      }, { merge: true });
      return { allowed: true, retryAfter: 0 };
    });
  }

  async createResetToken(uid, ttlMs = 10 * 60 * 1000) {
    const raw = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + ttlMs);
    await this.db.set(COLL.resetTokens, hashToken(raw), {
      uid: String(uid),
      used: false,
      expiresAt,
      createdAt: new Date(),
    });
    return { token: raw, expiresAt };
  }

  async resetPasswordWithToken(token, passwordHash) {
    const id = hashToken(String(token || ''));
    return this.db.runTransaction(async (tx) => {
      const row = await tx.get(COLL.resetTokens, id);
      if (!row || row.used) throw new RepoError('RESET_TOKEN_INVALID', 'This reset link is invalid or has already been used.', 400);
      if (!row.expiresAt || new Date(row.expiresAt).getTime() <= Date.now()) {
        throw new RepoError('RESET_TOKEN_EXPIRED', 'This reset link has expired. Request a new code.', 400);
      }
      const user = await tx.get(COLL.users, String(row.uid));
      if (!user) throw new RepoError('NOT_FOUND', 'Account not found.', 404);
      if (user.status === 'locked') throw new RepoError('ACCOUNT_LOCKED', 'This account is locked. Contact support.', 403);
      tx.update(COLL.users, String(row.uid), {
        passwordHash,
        tokenVersion: Number(user.tokenVersion || 0) + 1,
        mustChangePassword: false,
        lastPasswordChange: new Date(),
        passwordChangedBy: 'password_reset',
      });
      tx.update(COLL.resetTokens, id, { used: true, usedAt: new Date() });
      return { uid: String(row.uid), email: user.email || null, oldTokenVersion: Number(user.tokenVersion || 0) };
    });
  }

  async findUserByEmail(email) {
    const key = normalizeEmail(email);
    if (!key) return null;
    const idx = await this.db.get(COLL.emailIndex, key);
    if (!idx) return null;
    return this.db.get(COLL.users, idx.uid);
  }

  async findUserByUsername(username) {
    const key = String(username || '').trim().toLowerCase();
    if (!key) return null;
    const idx = await this.db.get(COLL.usernameIndex, key);
    if (!idx) return null;
    return this.db.get(COLL.users, idx.uid);
  }

  // Adds a verified email to a user who does not have one yet. The index doc
  // and the user doc move together, so a duplicate can never win.
  async addVerifiedEmail(uid, rawEmail) {
    const email = normalizeEmail(rawEmail);
    if (!isValidEmail(email)) throw new RepoError('INVALID_EMAIL', 'Enter a valid email address.', 400);
    return this.db.runTransaction(async (tx) => {
      const user = await tx.get(COLL.users, String(uid));
      if (!user) throw new RepoError('NOT_FOUND', 'Account not found', 404);
      const existing = await tx.get(COLL.emailIndex, email);
      if (existing && String(existing.uid) !== String(uid)) {
        throw new RepoError('EMAIL_EXISTS', 'This email is already registered', 409);
      }
      const oldEmail = normalizeEmail(user.email || '');
      if (oldEmail && oldEmail !== email) {
        const oldIdx = await tx.get(COLL.emailIndex, oldEmail);
        if (oldIdx && String(oldIdx.uid) === String(uid)) tx.delete(COLL.emailIndex, oldEmail);
      }
      if (existing) tx.set(COLL.emailIndex, email, { uid: String(uid) }, { merge: true });
      else tx.create(COLL.emailIndex, email, { uid: String(uid) });
      tx.update(COLL.users, String(uid), { email, emailVerifiedAt: new Date() });
      return { uid: String(uid), email };
    });
  }

  // Moves the unique index and bumps tokenVersion in one transaction. The old
  // index is freed only when it still points at this user.
  async changeVerifiedEmail(uid, rawEmail) {
    const email = normalizeEmail(rawEmail);
    if (!isValidEmail(email)) throw new RepoError('INVALID_EMAIL', 'Enter a valid email address.', 400);
    return this.db.runTransaction(async (tx) => {
      const user = await tx.get(COLL.users, String(uid));
      if (!user) throw new RepoError('NOT_FOUND', 'Account not found', 404);
      const oldEmail = normalizeEmail(user.email || '');
      if (oldEmail === email) throw new RepoError('EMAIL_UNCHANGED', 'That is already your email address.', 400);
      const existing = await tx.get(COLL.emailIndex, email);
      if (existing && String(existing.uid) !== String(uid)) {
        throw new RepoError('EMAIL_EXISTS', 'This email is already registered', 409);
      }
      if (oldEmail && oldEmail !== email) {
        const oldIdx = await tx.get(COLL.emailIndex, oldEmail);
        if (oldIdx && String(oldIdx.uid) === String(uid)) tx.delete(COLL.emailIndex, oldEmail);
      }
      if (existing) tx.set(COLL.emailIndex, email, { uid: String(uid) }, { merge: true });
      else tx.create(COLL.emailIndex, email, { uid: String(uid) });
      tx.update(COLL.users, String(uid), {
        email,
        emailVerifiedAt: new Date(),
        tokenVersion: Number(user.tokenVersion || 0) + 1,
      });
      return { oldEmail: oldEmail || null, newEmail: email, tokenVersion: Number(user.tokenVersion || 0) + 1 };
    });
  }

  async register({ phone, username, passwordHash, referralCode, email, emailVerifiedAt, otpRequestedAt, otpRequestCount }) {
    const emailKey = normalizeEmail(email || '');
    if (!emailKey || !isValidEmail(emailKey)) {
      throw new RepoError('INVALID_EMAIL', 'Enter a valid email address.', 400);
    }
    const cleanUsername = String(username || '').trim();
    if (cleanUsername.length < 3 || cleanUsername.length > 24) {
      throw new RepoError('INVALID_USERNAME', 'Username must be 3-24 characters', 400);
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randCode();
      try {
        return await this.db.runTransaction(async (tx) => {
          const existing = await tx.get(COLL.phoneIndex, phone);
          if (existing) throw new RepoError('PHONE_EXISTS', 'Phone already exists', 409);
          const emailExisting = await tx.get(COLL.emailIndex, emailKey);
          if (emailExisting) throw new RepoError('EMAIL_EXISTS', 'This email is already registered', 409);
          const usernameExisting = await tx.get(COLL.usernameIndex, cleanUsername.toLowerCase());
          if (usernameExisting) throw new RepoError('USERNAME_EXISTS', 'Username already taken', 409);

          let referrer = null;
          if (referralCode) {
            const ref = await tx.get(COLL.referralIndex, referralCode);
            if (ref && ref.uid) referrer = await tx.get(COLL.users, ref.uid);
          }

          const now = new Date();
          const created = await tx.create(COLL.users, this.db.genId(), {
            phone,
            username: cleanUsername,
            email: emailKey,
            emailVerifiedAt: emailVerifiedAt || now,
            passwordHash,
            walletBalance: 0,
            referralCode: code,
            referredBy: referrer ? referrer.id : null,
            banned: false,
            banReason: '',
            status: 'active',
            tokenVersion: 0,
            mustChangePassword: false,
            totalKills: 0,
            totalEarning: 0,
            matchesPlayed: 0,
            fcmTokens: [],
            createdAt: now,
            lastPasswordChange: now,
            lastOtpRequestAt: otpRequestedAt ? new Date(otpRequestedAt) : null,
            otpRequestCount: Number(otpRequestCount || 0),
          });
          const uid = created && created.id ? created.id : created;

          tx.create(COLL.phoneIndex, phone, { uid });
          tx.create(COLL.usernameIndex, cleanUsername.toLowerCase(), { uid });
          tx.create(COLL.emailIndex, emailKey, { uid });
          tx.create(COLL.referralIndex, code, { uid });

          let balance = 0;
          if (referrer) {
            tx.update(COLL.users, referrer.id, {
              walletBalance: Number(referrer.walletBalance || 0) + 10,
            });
            tx.create(COLL.walletTx, this.db.genId(), {
              userId: referrer.id, amount: 10, type: 'credit', status: 'success',
              method: 'referral_bonus', createdAt: now,
            });
            tx.update(COLL.users, uid, { walletBalance: 10 });
            tx.create(COLL.walletTx, this.db.genId(), {
              userId: uid, amount: 10, type: 'credit', status: 'success',
              method: 'referral_bonus', createdAt: now,
            });
            balance = 10;
          }

          return { uid, referralCode: code, walletBalance: balance };
        });
      } catch (e) {
        // referral-code collision: regenerate and retry
        if (e && e.code === 6 && /referralIndex/.test(e.message || '')) continue;
        if (e && e.code === 6 && attempt < 4) continue;
        throw e;
      }
    }
    throw new RepoError('REFERRAL_CODE_COLLISION', 'Could not allocate a referral code', 500);
  }

  async findUserByPhone(phone) {
    const idx = await this.db.get(COLL.phoneIndex, phone);
    if (!idx) return null;
    return this.db.get(COLL.users, idx.uid);
  }

  async findUserById(id) {
    return this.db.get(COLL.users, id);
  }

  async findAdmin(username) {
    if (!username) return null;
    return this.db.get(COLL.admins, String(username).toLowerCase());
  }

  // Seeds the owner from ADMIN_USERNAME / ADMIN_PASSWORD. Existing installs
  // upgrade the boot account in place; it is the only owner and can never be
  // demoted. If an owner already exists, the boot account is left untouched.
  async ensureOwner(username, passwordHash) {
    const key = String(username || '').toLowerCase();
    if (!key) throw new RepoError('ADMIN_USERNAME_REQUIRED', 'ADMIN_USERNAME is required', 500);
    return this.db.runTransaction(async (tx) => {
      const existingOwner = await tx.query(COLL.admins, {
        where: [{ field: 'role', op: '==', value: 'owner' }], limit: 1,
      });
      const current = await tx.get(COLL.admins, key);
      if (existingOwner.length) {
        if (!current) return { created: false, owner: existingOwner[0].id };
        if (current.role === 'owner') {
          tx.update(COLL.admins, key, { isOwner: true, role: 'owner', disabled: false });
          return { created: false, owner: key };
        }
        return { created: false, owner: existingOwner[0].id };
      }
      if (current) {
        tx.update(COLL.admins, key, {
          role: 'owner', isOwner: true, disabled: false,
          displayName: current.displayName || current.username || key,
        });
        return { created: false, owner: key };
      }
      tx.create(COLL.admins, key, {
        username: key,
        displayName: key,
        passwordHash,
        role: 'owner',
        isOwner: true,
        disabled: false,
        tokenVersion: 0,
        fcmTokens: [],
        createdBy: 'system',
        createdAt: new Date(),
      });
      return { created: true, owner: key };
    });
  }

  async listAdmins() {
    const rows = await this.db.query(COLL.admins, {
      orderBy: [{ field: 'createdAt', dir: 'asc' }], limit: 200,
    });
    return rows.map((a) => ({
      username: a.username || a.id,
      display_name: a.displayName || a.username || a.id,
      role: a.role === 'owner' || a.isOwner ? 'owner' : 'admin',
      disabled: !!a.disabled,
      created_by: a.createdBy || null,
      created_at: fmtDate(a.createdAt),
      last_login: fmtDate(a.lastLoginAt),
    }));
  }

  async createAdmin({ username, displayName, passwordHash, createdBy }) {
    const key = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(key)) {
      throw new RepoError('INVALID_USERNAME', 'Username must be 3-32 letters, numbers, dots, dashes or underscores', 400);
    }
    return this.db.runTransaction(async (tx) => {
      const exists = await tx.get(COLL.admins, key);
      if (exists) throw new RepoError('ADMIN_EXISTS', 'That username is already taken', 409);
      tx.create(COLL.admins, key, {
        username: key,
        displayName: String(displayName || username).trim() || key,
        passwordHash,
        role: 'admin',
        isOwner: false,
        disabled: false,
        tokenVersion: 0,
        fcmTokens: [],
        createdBy: createdBy || 'system',
        createdAt: new Date(),
      });
      return key;
    });
  }

  async updateAdmin(username, patch) {
    const key = String(username || '').toLowerCase();
    const cur = await this.db.get(COLL.admins, key);
    if (!cur) throw new RepoError('NOT_FOUND', 'Admin not found', 404);
    if (cur.role === 'owner' || cur.isOwner) {
      throw new RepoError('OWNER_IMMUTABLE', 'The owner account cannot be changed here', 403);
    }
    const clean = {};
    if (patch.displayName !== undefined) {
      const name = String(patch.displayName || '').trim();
      if (!name) throw new RepoError('INVALID_NAME', 'Display name required', 400);
      clean.displayName = name;
    }
    if (patch.disabled !== undefined) {
      clean.disabled = !!patch.disabled;
      clean.tokenVersion = Number(cur.tokenVersion || 0) + 1;
      if (patch.disabled) clean.fcmTokens = [];
    }
    if (Object.keys(clean).length) await this.db.update(COLL.admins, key, clean);
    return { success: true };
  }

  async setAdminPassword(username, passwordHash) {
    const key = String(username || '').toLowerCase();
    const cur = await this.db.get(COLL.admins, key);
    if (!cur) throw new RepoError('NOT_FOUND', 'Admin not found', 404);
    if (cur.role === 'owner' || cur.isOwner) {
      throw new RepoError('OWNER_IMMUTABLE', 'The owner password cannot be reset here', 403);
    }
    await this.db.update(COLL.admins, key, {
      passwordHash,
      tokenVersion: Number(cur.tokenVersion || 0) + 1,
      passwordChangedAt: new Date(),
    });
    return { success: true };
  }

  async deleteAdmin(username) {
    const key = String(username || '').toLowerCase();
    const cur = await this.db.get(COLL.admins, key);
    if (!cur) throw new RepoError('NOT_FOUND', 'Admin not found', 404);
    if (cur.role === 'owner' || cur.isOwner) {
      throw new RepoError('OWNER_IMMUTABLE', 'The owner account cannot be deleted', 403);
    }
    await this.db.delete(COLL.admins, key);
    return { success: true };
  }

  async disableOtherAdmins(keepUsername) {
    const rows = await this.db.query(COLL.admins, { limit: 200 });
    let disabled = 0;
    for (const a of rows) {
      const key = a.id;
      if (key === String(keepUsername || '').toLowerCase()) continue;
      if (a.role === 'owner' || a.isOwner) continue;
      if (a.disabled) continue;
      await this.db.update(COLL.admins, key, {
        disabled: true,
        tokenVersion: Number(a.tokenVersion || 0) + 1,
        fcmTokens: [],
      });
      disabled++;
    }
    return { disabled };
  }

  async touchAdminLogin(username) {
    const key = String(username || '').toLowerCase();
    const cur = await this.db.get(COLL.admins, key);
    if (!cur) return;
    await this.db.update(COLL.admins, key, { lastLoginAt: new Date() });
  }

  async setPassword(uid, passwordHash, { mustChange = false, changedBy = null } = {}) {
    const cur = await this.db.get(COLL.users, uid);
    if (!cur) throw new RepoError('NOT_FOUND', 'User not found', 404);
    await this.db.update(COLL.users, uid, {
      passwordHash,
      tokenVersion: Number(cur.tokenVersion || 0) + 1,
      mustChangePassword: !!mustChange,
      lastPasswordChange: new Date(),
      passwordChangedBy: changedBy || null,
    });
  }

  async recordUserLogin(uid) {
    await this.db.update(COLL.users, uid, { lastLoginAt: new Date() });
  }

  // ------------------------------------------------------------ tournaments
  // Lazily flips an upcoming match to ongoing once its start time has passed.
  // Runs only when the derived status differs, so reads stay cheap after the
  // first observation. Firestore transactions require reads before writes.
  async _reconcileTournament(t) {
    if (!t) return t;
    const current = t.status || 'upcoming';
    const eff = effectiveStatus(t);
    if (eff === current) return t;
    const now = new Date();
    const updated = await this.db.runTransaction(async (tx) => {
      const cur = await tx.get(COLL.tournaments, t.id);
      if (!cur) return null;
      if (effectiveStatus(cur) === (cur.status || 'upcoming')) return cur;
      const game = cur.gameId ? await tx.get(COLL.games, cur.gameId) : null;
      tx.update(COLL.tournaments, t.id, { status: 'ongoing', ongoingAt: now });
      if (game) {
        tx.update(COLL.games, game.id, {
          upcomingCount: Math.max(0, Number(game.upcomingCount || 0) - 1),
        });
      }
      return Object.assign({}, cur, { status: 'ongoing', ongoingAt: now });
    });
    this._clearContentCache();
    return updated || Object.assign({}, t, { status: 'ongoing', ongoingAt: now });
  }

  async listTournaments(status) {
    const want = status === 'resulted' ? 'result' : status;
    const where = [];
    if (want === 'upcoming' || want === 'ongoing') {
      // Auto-ongoing rows are still stored as upcoming until first observed.
      where.push({ field: 'status', op: 'in', value: ['upcoming', 'ongoing'] });
    } else if (want) {
      where.push({ field: 'status', op: '==', value: want });
    }
    const rows = await this.db.query(COLL.tournaments, {
      where, orderBy: [{ field: 'startTime', dir: 'asc' }], limit: 100,
    });
    const out = [];
    for (const r of rows) {
      const t = await this._reconcileTournament(r);
      if (!want || effectiveStatus(t) === want) out.push(this.tournamentDto(t, false));
    }
    return out;
  }

  // One page of a game's contests. Room credentials are attached only for a
  // joined user and only after the admin has released them.
  async listGameTournaments(gameId, status, { limit = 10, cursor = null, uid = null } = {}) {
    if (!gameId) throw new RepoError('GAME_REQUIRED', 'Game required', 400);
    const normalized = status === 'resulted' ? 'result' : status;
    const where = [{ field: 'gameId', op: '==', value: String(gameId) }];
    if (normalized === 'upcoming' || normalized === 'ongoing') {
      where.push({ field: 'status', op: 'in', value: ['upcoming', 'ongoing'] });
    } else if (normalized) {
      where.push({ field: 'status', op: '==', value: normalized });
    }
    const opts = {
      where,
      orderBy: [{ field: 'startTime', dir: 'asc' }],
      limit: limit + 1,
    };
    if (cursor) {
      const d = new Date(cursor);
      if (!isNaN(d.getTime())) opts.startAfter = d;
    }
    const rows = await this.db.query(COLL.tournaments, opts);
    const reconciled = [];
    for (const row of rows) {
      const t = await this._reconcileTournament(row);
      if (!normalized || effectiveStatus(t) === normalized) reconciled.push(t);
    }
    const hasMore = reconciled.length > limit;
    const page = reconciled.slice(0, limit);

    let joins = new Map();
    if (uid && page.length) {
      const docs = await this.db.getMany(COLL.joins, page.map((t) => `${t.id}_${uid}`));
      joins = new Map(docs.map((j) => [String(j.tournamentId), j]));
    }

    return {
      items: page.map((t) => {
        const join = joins.get(String(t.id));
        const dto = this.tournamentDto(t, !!(join && t.roomVisible));
        dto.match_no = t.matchNo || String(t.id).slice(-6).toUpperCase();
        dto.joined = !!join;
        if (join) dto.my_result = this.joinDto(join);
        if (t.resultSummary) dto.result_summary = t.resultSummary;
        return dto;
      }),
      nextCursor: hasMore ? new Date(page[page.length - 1].startTime).toISOString() : null,
    };
  }

  async getTournament(id) {
    const t = await this.db.get(COLL.tournaments, id);
    return this._reconcileTournament(t);
  }

  async tournamentMembers(tid) {
    const joins = await this.db.query(COLL.joins, {
      where: [{ field: 'tournamentId', op: '==', value: String(tid) }],
      orderBy: [{ field: 'joinedAt', dir: 'asc' }],
      limit: 100,
    });
    const users = await this.db.getMany(COLL.users, joins.map((j) => j.userId));
    const byId = new Map(users.map((u) => [u.id, u]));
    // Deliberately no phone numbers (amendment: members lists must not expose them).
    return joins.map((j) => {
      const u = byId.get(j.userId);
      return {
        username: u ? (u.username || 'Player') : 'Player',
        game_id: j.inGameName || '',
        kills: Number(j.kills || 0),
        prize_won: Number(j.winnings || 0),
        joined_at: fmtDate(j.joinedAt),
      };
    });
  }

  async hasJoined(tid, uid) {
    return this.db.get(COLL.joins, String(tid) + '_' + String(uid));
  }

  async joinTournament(tid, uid, inGameName) {
    const joinId = String(tid) + '_' + String(uid);
    return this.db.runTransaction(async (tx) => {
      const [user, tournament, existing] = [
        await tx.get(COLL.users, uid),
        await tx.get(COLL.tournaments, tid),
        await tx.get(COLL.joins, joinId),
      ];

      if (!user) throw new RepoError('USER_NOT_FOUND', 'User not found', 404);
      if (user.status === 'locked') throw new RepoError('ACCOUNT_LOCKED', 'This account is locked. Contact support.', 403);
      if (user.banned) throw new RepoError('BANNED', 'You are banned and cannot join tournaments.', 403);
      if (!tournament) throw new RepoError('TOURNAMENT_NOT_FOUND', 'Not found', 404);
      if (tournament.status !== 'upcoming') throw new RepoError('NOT_UPCOMING', 'Not upcoming', 400);
      if (effectiveStatus(tournament) !== 'upcoming') {
        throw new RepoError('MATCH_STARTED', 'Joining closed at the match start time.', 400);
      }
      if (existing) throw new RepoError('ALREADY_JOINED', 'Already joined', 409);

      const joined = Number(tournament.joinedCount || 0);
      const max = Number(tournament.maxPlayers || 0);
      if (max > 0 && joined >= max) throw new RepoError('FULL', 'Full', 409);

      const fee = Number(tournament.entryFee || 0);
      const balance = Number(user.walletBalance || 0);
      if (balance < fee) throw new RepoError('INSUFFICIENT', 'Insufficient wallet. Add Money via UPI.', 402);

      const now = new Date();
      tx.create(COLL.joins, joinId, {
        tournamentId: String(tid),
        userId: String(uid),
        inGameName: inGameName || '',
        joinedAt: now,
        kills: 0,
        rank: null,
        winnings: 0,
        paid: false,
        refunded: false,
        status: 'joined',
      });
      tx.update(COLL.tournaments, tid, { joinedCount: joined + 1 });
      tx.update(COLL.users, uid, { walletBalance: balance - fee });
      tx.create(COLL.walletTx, this.db.genId(), {
        userId: String(uid), amount: -fee, type: 'debit', status: 'success',
        method: 'entry_fee', tournamentId: String(tid), createdAt: now,
      });

      return { balance: balance - fee, entry_fee: fee, join_id: joinId };
    });
  }

  async myContests(uid) {
    const joins = await this.db.query(COLL.joins, {
      where: [{ field: 'userId', op: '==', value: String(uid) }],
      orderBy: [{ field: 'joinedAt', dir: 'desc' }],
      limit: 100,
    });
    const tours = await this.db.getMany(COLL.tournaments, joins.map((j) => j.tournamentId));
    const byId = new Map();
    for (const t of tours) byId.set(t.id, await this._reconcileTournament(t));
    return joins
      .map((j) => {
        const t = byId.get(j.tournamentId);
        if (!t) return null;
        const dto = this.tournamentDto(t, !!t.roomVisible);
        dto.in_game_name = j.inGameName || '';
        dto.join_status = j.status || 'joined';
        dto.match_no = t.matchNo || String(t.id).slice(-6).toUpperCase();
        dto.my_kills = Number(j.kills || 0);
        dto.my_rank = j.rank == null ? null : Number(j.rank);
        dto.my_prize = Number(j.winnings || 0);
        if (t.resultSummary) dto.result_summary = t.resultSummary;
        return dto;
      })
      .filter(Boolean);
  }

  // ----------------------------------------------------------------- wallet
  async getWallet(uid) {
    const user = await this.db.get(COLL.users, uid);
    const tx = await this.db.query(COLL.walletTx, {
      where: [{ field: 'userId', op: '==', value: String(uid) }],
      orderBy: [{ field: 'createdAt', dir: 'desc' }],
      limit: 50,
    });
    const rows = tx.map((t) => this.walletTxDto(t));
    // Entry-fee debits carry the match title so the ledger reconciles with the
    // amount shown on the join sheet. Display only; the ledger itself is untouchable.
    const matchIds = [...new Set(tx.filter((t) => t.tournamentId).map((t) => t.tournamentId))];
    if (matchIds.length) {
      const tours = await this.db.getMany(COLL.tournaments, matchIds);
      const byId = new Map(tours.map((t) => [t.id, t]));
      for (const row of rows) {
        const t = row.tournament_id ? byId.get(row.tournament_id) : null;
        if (t) row.match_title = t.title || '';
      }
    }
    return {
      balance: user ? Number(user.walletBalance || 0) : 0,
      tx: rows,
    };
  }

  async createOrder(uid, amount) {
    const orderId = 'RP' + Date.now() + Math.floor(Math.random() * 1000);
    await this.db.create(COLL.walletTx, orderId, {
      userId: String(uid),
      amount: Number(amount),
      type: 'credit',
      status: 'pending',
      method: 'upi',
      orderId,
      utr: null,
      screenshotUrl: null,
      createdAt: new Date(),
    });
    return orderId;
  }

  async getOrder(orderId) {
    return this.db.get(COLL.walletTx, orderId);
  }

  async attachScreenshot(orderId, screenshotUrl, placeholderUtr) {
    await this.db.update(COLL.walletTx, orderId, {
      screenshotUrl,
      utr: placeholderUtr || null,
    });
  }

  // Idempotent credit: second call returns already:true and does not double-credit.
  async creditOrder(orderId, { utr, source } = {}) {    return this.db.runTransaction(async (tx) => {
      const order = await tx.get(COLL.walletTx, orderId);
      if (!order) throw new RepoError('ORDER_NOT_FOUND', 'Order not found', 404);
      if (order.status === 'success') return { already: true, amount: Number(order.amount || 0) };

      const user = await tx.get(COLL.users, order.userId);
      if (!user) throw new RepoError('USER_NOT_FOUND', 'User not found', 404);

      if (utr) {
        const used = await tx.get(COLL.utrIndex, utr);
        if (used && used.txId !== orderId) throw new RepoError('UTR_USED', 'This UTR already used. Each payment has unique UTR.', 409);
      }

      const amount = Number(order.amount || 0);
      const patch = { status: 'success' };
      if (utr) patch.utr = utr;
      if (source) patch.verifiedBy = source;

      tx.update(COLL.walletTx, orderId, patch);
      tx.update(COLL.users, order.userId, {
        walletBalance: Number(user.walletBalance || 0) + amount,
      });
      if (utr) tx.create(COLL.utrIndex, utr, { txId: orderId });

      return { credited: true, amount };
    });
  }

  // Admin-only wallet adjustment. requestId makes retries idempotent: the
  // ledger doc id is fixed, so a duplicate submission returns already:true.
  async adjustWallet(uid, amount, reason, requestId, adminUsername) {
    const amt = Math.round(Number(amount) * 100) / 100;
    if (!Number.isFinite(amt) || amt === 0) {
      throw new RepoError('INVALID_AMOUNT', 'Enter a non-zero adjustment amount.', 400);
    }
    if (Math.abs(amt) > 100000) {
      throw new RepoError('INVALID_AMOUNT', 'Adjustment must be between -100000 and 100000.', 400);
    }
    const text = String(reason || '').trim();
    if (text.length < 3) {
      throw new RepoError('REASON_REQUIRED', 'A reason is required for every wallet adjustment.', 400);
    }
    const reqId = String(requestId || '').trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(reqId)) {
      throw new RepoError('REQUEST_ID_REQUIRED', 'A valid request id is required for this adjustment.', 400);
    }
    const txId = 'adj_' + reqId;
    return this.db.runTransaction(async (tx) => {
      const existing = await tx.get(COLL.walletTx, txId);
      if (existing) {
        const u = await tx.get(COLL.users, String(uid));
        return { already: true, balance: u ? Number(u.walletBalance || 0) : 0 };
      }
      const user = await tx.get(COLL.users, String(uid));
      if (!user) throw new RepoError('USER_NOT_FOUND', 'Player not found', 404);
      const balance = Number(user.walletBalance || 0);
      const next = Math.round((balance + amt) * 100) / 100;
      if (next < 0) {
        throw new RepoError('INSUFFICIENT_BALANCE', 'That debit is larger than the player balance.', 400);
      }
      tx.update(COLL.users, String(uid), { walletBalance: next });
      tx.create(COLL.walletTx, txId, {
        userId: String(uid), amount: amt, type: amt > 0 ? 'credit' : 'debit',
        status: 'success', method: 'manual_adjustment', reason: text,
        adminUsername: adminUsername || 'admin', createdAt: new Date(),
      });
      return { adjusted: true, balance: next };
    });
  }

  async verifyOrderByUtr(uid, orderId, utr) {
    const used = await this.db.get(COLL.utrIndex, utr);
    if (used) throw new RepoError('UTR_USED', 'This UTR already used. Each payment has unique UTR.', 409);

    const order = await this.db.get(COLL.walletTx, orderId);
    if (!order || String(order.userId) !== String(uid)) {
      throw new RepoError('ORDER_NOT_FOUND', 'Order not found', 404);
    }
    if (order.status === 'success') return { already: true };

    const bank = await this.db.get(COLL.bankSms, utr);
    if (bank && Number(bank.amount) === Number(order.amount)) {
      const r = await this.creditOrder(orderId, { utr, source: 'bank_sms' });
      return { credited: true, amount: r.amount };
    }

    await this.db.update(COLL.walletTx, orderId, { utr });
    return { pending: true };
  }

  async logBankSms(utr, amount, rawSms) {
    const existing = await this.db.get(COLL.bankSms, utr);
    if (existing) return { duplicate: true };

    await this.db.create(COLL.bankSms, utr, {
      amount: Number(amount),
      rawSms: rawSms || '',
      receivedAt: new Date(),
    });

    // exact UTR match first, then oldest pending order for the same amount
    const exact = await this.db.query(COLL.walletTx, {
      where: [
        { field: 'status', op: '==', value: 'pending' },
        { field: 'utr', op: '==', value: utr },
      ],
      orderBy: [{ field: 'createdAt', dir: 'asc' }],
      limit: 1,
    });
    if (exact.length) {
      const r = await this.creditOrder(exact[0].id, { utr, source: 'bank_sms' });
      return { verifiedOrder: exact[0].orderId, amount: r.amount, match: 'utr' };
    }

    const pendings = await this.db.query(COLL.walletTx, {
      where: [
        { field: 'status', op: '==', value: 'pending' },
        { field: 'amount', op: '==', value: Number(amount) },
      ],
      orderBy: [{ field: 'createdAt', dir: 'asc' }],
      limit: 10,
    });
    const pick = pendings.find((p) => !p.utr);
    if (pick) {
      const r = await this.creditOrder(pick.id, { utr, source: 'bank_sms' });
      return { verifiedOrder: pick.orderId, amount: r.amount, match: 'amount' };
    }
    return { loggedOnly: true, amount: Number(amount) };
  }

  async pendingOrders() {
    const rows = await this.db.query(COLL.walletTx, {
      where: [{ field: 'status', op: '==', value: 'pending' }],
      orderBy: [{ field: 'createdAt', dir: 'desc' }],
      limit: 100,
    });
    const users = await this.db.getMany(COLL.users, [...new Set(rows.map((r) => r.userId))]);
    const byId = new Map(users.map((u) => [u.id, u]));
    return rows.map((r) => {
      const dto = this.walletTxDto(r);
      dto.phone = byId.get(r.userId) ? byId.get(r.userId).phone : '';
      return dto;
    });
  }

  async bankSmsLog() {
    const rows = await this.db.query(COLL.bankSms, {
      orderBy: [{ field: 'receivedAt', dir: 'desc' }], limit: 50,
    });
    return rows.map((r) => ({
      id: r.id, utr: r.id, amount: Number(r.amount || 0),
      raw_sms: r.rawSms || '', received_at: fmtDate(r.receivedAt),
    }));
  }

  // ------------------------------------------------------------- withdrawals
  async requestWithdraw(uid, amount, upiId) {
    return this.db.runTransaction(async (tx) => {
      const user = await tx.get(COLL.users, uid);
      if (!user) throw new RepoError('USER_NOT_FOUND', 'User not found', 404);
      if (user.status === 'locked') throw new RepoError('ACCOUNT_LOCKED', 'This account is locked. Withdrawals are blocked.', 403);
      const balance = Number(user.walletBalance || 0);
      if (balance < amount) throw new RepoError('INSUFFICIENT', 'Insufficient balance', 400);

      const createdAt = new Date();
      const created = await tx.create(COLL.withdraws, this.db.genId(), {
        userId: String(uid),
        amount: Number(amount),
        upiId: upiId || '',
        status: 'pending',
        adminTxnId: '',
        adminNote: '',
        createdAt,
      });
      const withdrawId = created && created.id ? created.id : created;
      tx.update(COLL.users, uid, { walletBalance: balance - amount });
      tx.create(COLL.walletTx, this.db.genId(), {
        userId: String(uid), amount: -Number(amount), type: 'debit', status: 'success',
        method: 'withdraw_request', withdrawId, createdAt,
      });
      return { id: withdrawId };
    });
  }

  async myWithdraws(uid) {
    const rows = await this.db.query(COLL.withdraws, {
      where: [{ field: 'userId', op: '==', value: String(uid) }],
      orderBy: [{ field: 'createdAt', dir: 'desc' }],
      limit: 50,
    });
    return rows.map((r) => this.withdrawDto(r));
  }

  async adminWithdraws(status) {
    const where = status ? [{ field: 'status', op: '==', value: status }] : [];
    const rows = await this.db.query(COLL.withdraws, {
      where, orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 100,
    });
    const users = await this.db.getMany(COLL.users, [...new Set(rows.map((r) => r.userId))]);
    const byId = new Map(users.map((u) => [u.id, u]));
    return rows.map((r) => {
      const dto = this.withdrawDto(r);
      dto.phone = byId.get(r.userId) ? byId.get(r.userId).phone : '';
      return dto;
    });
  }

  // Idempotent: only a pending request can be actioned, so a repeated reject
  // can never refund twice.
  async withdrawAction(id, status, adminTxnId, adminNote) {
    return this.db.runTransaction(async (tx) => {
      const w = await tx.get(COLL.withdraws, id);
      if (!w) throw new RepoError('NOT_FOUND', 'Not found', 404);
      if (w.status !== 'pending') return { already: true, status: w.status };

      if (status === 'rejected') {
        const user = await tx.get(COLL.users, w.userId);
        if (user) {
          tx.update(COLL.users, w.userId, {
            walletBalance: Number(user.walletBalance || 0) + Number(w.amount || 0),
          });
          tx.create(COLL.walletTx, this.db.genId(), {
            userId: w.userId, amount: Number(w.amount || 0), type: 'credit',
            status: 'success', method: 'withdraw_refund', createdAt: new Date(),
          });
        }
      }

      tx.update(COLL.withdraws, id, {
        status,
        adminTxnId: adminTxnId || '',
        adminNote: adminNote || (status === 'rejected' ? 'Rejected' : 'Paid'),
        processedAt: new Date(),
      });
      return { success: true };
    });
  }

  // ------------------------------------------------------------------ admin
  async adminUsers(search, { page = 0, limit = 50 } = {}) {
    const per = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const p = Math.max(Number(page) || 0, 0);
    if (search) {
      const q = String(search).trim();
      const found = [];
      const add = async (idxCol, key) => {
        const idx = await this.db.get(idxCol, key);
        if (!idx) return false;
        const u = await this.db.get(COLL.users, idx.uid);
        if (u) found.push(u);
        return !!u;
      };
      if (!(await add(COLL.phoneIndex, q))) {
        if (!(await add(COLL.usernameIndex, q.toLowerCase()))) {
          if (!(await add(COLL.emailIndex, q.toLowerCase()))) {
            const rows = await this.db.query(COLL.users, {
              where: [{ field: 'username', op: '==', value: q }], limit: 20,
            });
            found.push(...rows);
          }
        }
      }
      const uniq = [...new Map(found.map((u) => [u.id, u])).values()];
      return { items: uniq.map((u) => { const dto = this.userDto(u); dto.email = maskEmail(u.email); return dto; }), page: 0, limit: per, total: uniq.length };
    }
    const [rows, total] = await Promise.all([
      this.db.query(COLL.users, {
        orderBy: [{ field: 'createdAt', dir: 'desc' }], offset: p * per, limit: per,
      }),
      this.db.count(COLL.users),
    ]);
    return {
      items: rows.map((u) => { const dto = this.userDto(u); dto.email = maskEmail(u.email); return dto; }),
      page: p, limit: per, total,
    };
  }

  async adminUserDetails(uid) {
    const user = await this.db.get(COLL.users, uid);
    if (!user) throw new RepoError('NOT_FOUND', 'Not found', 404);
    const [joins, tx, withdraws, txTotal, joinTotal, withdrawTotal] = await Promise.all([
      this.db.query(COLL.joins, {
        where: [{ field: 'userId', op: '==', value: String(uid) }],
        orderBy: [{ field: 'joinedAt', dir: 'desc' }], limit: 10,
      }),
      this.db.query(COLL.walletTx, {
        where: [{ field: 'userId', op: '==', value: String(uid) }],
        orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 10,
      }),
      this.db.query(COLL.withdraws, {
        where: [{ field: 'userId', op: '==', value: String(uid) }],
        orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 10,
      }),
      this.db.count(COLL.walletTx, [{ field: 'userId', op: '==', value: String(uid) }]),
      this.db.count(COLL.joins, [{ field: 'userId', op: '==', value: String(uid) }]),
      this.db.count(COLL.withdraws, [{ field: 'userId', op: '==', value: String(uid) }]),
    ]);
    let referrer = null;
    if (user.referredBy) {
      const r = await this.db.get(COLL.users, user.referredBy);
      if (r) referrer = { id: r.id, username: r.username || 'Player' };
    }
    return {
      user: Object.assign(this.userDto(user), { referrer_username: referrer ? referrer.username : null }),
      joins: joins.map((j) => this.joinDto(j)),
      tx: tx.map((t) => this.walletTxDto(t)),
      withdraws: withdraws.map((w) => this.withdrawDto(w)),
      totals: { transactions: txTotal, matches: joinTotal, withdrawals: withdrawTotal },
    };
  }

  async adminUserPage(uid, kind, { page = 0, limit = 20 } = {}) {
    const per = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const p = Math.max(Number(page) || 0, 0);
    const where = [{ field: 'userId', op: '==', value: String(uid) }];
    const spec = {
      tx: { col: COLL.walletTx, order: 'createdAt', map: (r) => this.walletTxDto(r) },
      matches: { col: COLL.joins, order: 'joinedAt', map: (r) => this.joinDto(r) },
      withdraws: { col: COLL.withdraws, order: 'createdAt', map: (r) => this.withdrawDto(r) },
    }[kind];
    if (!spec) throw new RepoError('INVALID_KIND', 'Unknown history type', 400);
    const [rows, total] = await Promise.all([
      this.db.query(spec.col, {
        where, orderBy: [{ field: spec.order, dir: 'desc' }], offset: p * per, limit: per,
      }),
      this.db.count(spec.col, where),
    ]);
    return { items: rows.map(spec.map), page: p, limit: per, total };
  }

  async setBan(uid, banned, reason) {
    const user = await this.db.get(COLL.users, uid);
    if (!user) throw new RepoError('NOT_FOUND', 'Not found', 404);
    await this.db.update(COLL.users, uid, {
      banned: !!banned,
      banReason: banned ? (reason || 'Violation of fair play') : '',
    });
  }

  // Aggregates, cached 60s. No counter document is used.
  async adminStats() {
    if (this._statsCache && Date.now() - this._statsCache.at < 60000) {
      return this._statsCache.value;
    }
    const liveRows = await this.db.query(COLL.tournaments, {
      where: [{ field: 'status', op: 'in', value: ['upcoming', 'ongoing'] }], limit: 1000,
    });
    const [users, tournaments, joins, revenue, pendingWithdrawals] = await Promise.all([
      this.db.count(COLL.users),
      this.db.count(COLL.tournaments),
      this.db.count(COLL.joins),
      this.db.sum(COLL.walletTx, 'amount', [{ field: 'type', op: '==', value: 'debit' }]),
      this.db.count(COLL.withdraws, [{ field: 'status', op: '==', value: 'pending' }]),
    ]);
    const liveMatches = liveRows.filter((t) => effectiveStatus(t) === 'ongoing').length;
    const value = { users, tournaments, joins, revenue: Math.abs(Number(revenue || 0)), liveMatches, pendingWithdrawals };
    this._statsCache = { at: Date.now(), value };
    return value;
  }

  async adminTournaments() {
    const rows = await this.db.query(COLL.tournaments, {
      orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 200,
    });
    const out = [];
    for (const row of rows) out.push(this.tournamentDto(await this._reconcileTournament(row), true));
    return out;
  }

  async tournamentJoins(id) {
    const joins = await this.db.query(COLL.joins, {
      where: [{ field: 'tournamentId', op: '==', value: String(id) }],
      orderBy: [{ field: 'joinedAt', dir: 'asc' }],
      limit: 500,
    });
    const users = await this.db.getMany(COLL.users, joins.map((j) => j.userId));
    const byId = new Map(users.map((u) => [u.id, u]));
    return joins.map((j) => {
      const u = byId.get(j.userId);
      return {
        user_id: j.userId,
        username: u ? (u.username || 'Player') : 'Player',
        game_id: j.inGameName || '',
        kills: Number(j.kills || 0),
        rank: j.rank,
        winnings: Number(j.winnings || 0),
        paid: !!j.paid,
      };
    });
  }

  async createTournament(data, createdBy) {
    const id = this.db.genId();
    let gameTitle = data.game || 'Free Fire';
    let gameId = data.game_id || null;
    if (gameId) {
      const game = await this.db.get(COLL.games, gameId);
      if (!game) throw new RepoError('GAME_NOT_FOUND', 'Select a valid game', 400);
      if (game.title) gameTitle = game.title;
    }
    const status = data.status || 'upcoming';
    await this.db.create(COLL.tournaments, id, {
      title: data.title,
      game: gameTitle,
      gameId,
      matchNo: Math.floor(100000 + Math.random() * 900000),
      type: data.match_type || 'Solo',
      map: data.map || 'Bermuda',
      entryFee: Number(data.entry_fee || 0),
      prizePool: Number(data.prize_pool || 0),
      perKill: Number(data.per_kill || 0),
      maxPlayers: Number(data.slots_total || 48),
      joinedCount: 0,
      startTime: data.match_time ? parseMatchTime(data.match_time) : new Date(),
      status,
      bannerUrl: data.image_url || null,
      rules: data.rules || '',
      roomId: data.room_id || '',
      roomPassword: data.room_password || '',
      roomVisible: !!(data.room_id && Number(data.room_visible) === 1),
      resultDeclared: false,
      createdBy: createdBy || null,
      createdAt: new Date(),
    });
    if (gameId && status === 'upcoming') await this._bumpGameUpcoming(gameId, 1);
    return id;
  }

  async _bumpGameUpcoming(gameId, delta) {
    if (!gameId) return;
    await this.db.runTransaction(async (tx) => {
      const g = await tx.get(COLL.games, String(gameId));
      if (!g) return;
      const next = Math.max(0, Number(g.upcomingCount || 0) + Number(delta || 0));
      tx.update(COLL.games, String(gameId), { upcomingCount: next });
    });
    this._clearContentCache();
  }

  async duplicateTournament(id, createdBy) {
    const t = await this.db.get(COLL.tournaments, id);
    if (!t) throw new RepoError('NOT_FOUND', 'Not found', 404);
    return this.createTournament({
      title: `${t.title || 'Match'} (Copy)`,
      game_id: t.gameId || null,
      game: t.game || null,
      match_type: t.type,
      map: t.map,
      entry_fee: t.entryFee,
      prize_pool: t.prizePool,
      per_kill: t.perKill,
      slots_total: t.maxPlayers,
      match_time: new Date(Date.now() + 2 * 60 * 60 * 1000),
      status: 'upcoming',
      image_url: t.bannerUrl || null,
      rules: t.rules || '',
    }, createdBy);
  }

  async updateTournament(id, data) {
    const cur = await this.db.get(COLL.tournaments, id);
    if (!cur) throw new RepoError('NOT_FOUND', 'Not found', 404);
    let roomVisible = !!cur.roomVisible;
    if (data.room_visible !== undefined) roomVisible = Number(data.room_visible) === 1;
    if (data.room_id !== undefined && !data.room_id) roomVisible = false;

    let gameId = cur.gameId || null;
    let gameTitle = cur.game || 'Free Fire';
    // Validate the game only when the caller is actually changing it. A status
    // change or a legacy match with a missing gameId must never be blocked.
    const wantsGameChange = data.game_id !== undefined && data.game_id !== null && String(data.game_id).trim() !== '';
    if (wantsGameChange && String(data.game_id) !== String(cur.gameId || '')) {
      const game = await this.db.get(COLL.games, data.game_id);
      if (!game) throw new RepoError('GAME_NOT_FOUND', 'Select a valid game', 400);
      gameId = data.game_id;
      gameTitle = game.title || gameTitle;
    } else if (data.game !== undefined) {
      gameTitle = data.game;
    }

    const nextStatus = data.status || cur.status || 'upcoming';
    const oldStatus = cur.status || 'upcoming';

    await this.db.update(COLL.tournaments, id, {
      title: data.title !== undefined ? data.title : cur.title,
      game: gameTitle,
      gameId,
      type: data.match_type !== undefined ? data.match_type : cur.type,
      map: data.map !== undefined ? data.map : cur.map,
      entryFee: data.entry_fee !== undefined ? Number(data.entry_fee || 0) : Number(cur.entryFee || 0),
      prizePool: data.prize_pool !== undefined ? Number(data.prize_pool || 0) : Number(cur.prizePool || 0),
      perKill: data.per_kill !== undefined ? Number(data.per_kill || 0) : Number(cur.perKill || 0),
      maxPlayers: data.slots_total !== undefined ? Number(data.slots_total || 0) : Number(cur.maxPlayers || 0),
      startTime: data.match_time ? parseMatchTime(data.match_time) : cur.startTime,
      status: nextStatus,
      bannerUrl: data.image_url !== undefined ? (data.image_url || null) : (cur.bannerUrl || null),
      rules: data.rules !== undefined ? (data.rules || '') : (cur.rules || ''),
      roomId: data.room_id !== undefined ? (data.room_id || '') : (cur.roomId || ''),
      roomPassword: data.room_password !== undefined ? (data.room_password || '') : (cur.roomPassword || ''),
      roomVisible,
    });

    if (oldStatus !== nextStatus) {
      const delta = (nextStatus === 'upcoming' ? 1 : 0) - (oldStatus === 'upcoming' ? 1 : 0);
      if (delta) await this._bumpGameUpcoming(gameId, delta);
    }
  }

  // Deleting a tournament removes its join rows too, so no orphan docs are left
  // behind (chunked batched deletes, no transaction-limit risk).
  async deleteTournament(id) {
    const t = await this.db.get(COLL.tournaments, id);
    let removed = 0;
    for (;;) {
      const page = await this.db.query(COLL.joins, {
        where: [{ field: 'tournamentId', op: '==', value: String(id) }],
        limit: 400,
      });
      if (!page.length) break;
      removed += await this.db.deleteMany(COLL.joins, page.map((j) => j.id));
    }
    await this.db.delete(COLL.tournaments, id);
    if (t && (t.status || 'upcoming') === 'upcoming') await this._bumpGameUpcoming(t.gameId, -1);
    return { joinsRemoved: removed };
  }

  async endTournament(id) {
    const t = await this.db.get(COLL.tournaments, id);
    if (!t) throw new RepoError('NOT_FOUND', 'Not found', 404);
    if (t.status !== 'ongoing') throw new RepoError('NOT_ONGOING', 'Only ongoing can be ended', 400);
    await this.db.update(COLL.tournaments, id, { status: 'result' });
  }

  async releaseRoom(id) {
    const t = await this.db.get(COLL.tournaments, id);
    if (!t) throw new RepoError('NOT_FOUND', 'Not found', 404);
    if (!t.roomId || !t.roomPassword) throw new RepoError('NO_ROOM', 'Set room ID and password first', 400);
    const firstRelease = !t.roomVisible;
    await this.db.update(COLL.tournaments, id, {
      roomVisible: true,
      roomReleasedAt: t.roomReleasedAt || new Date(),
    });

    let joinedUserIds = [];
    // In-app notification for joined players only. Repeated releases must not
    // spam the inbox.
    if (firstRelease) {
      const joins = await this.db.query(COLL.joins, {
        where: [{ field: 'tournamentId', op: '==', value: String(id) }],
        limit: 500,
      });
      joinedUserIds = joins.map((j) => j.userId);
      for (const j of joins) {
        await this.createNotification({
          title: 'Room details released',
          body: `${t.title}: Room ID ${t.roomId} • Password ${t.roomPassword}`,
          target: 'specific',
          targetUserId: j.userId,
          targetMatchId: String(id),
          sentBy: 'system',
        });
      }
    }
    return { firstRelease, joinedUserIds, title: t.title };
  }

  // ------------------------------------------------------ cancel / results
  // Refunds are chunked well under Firestore's 500-write transaction limit and
  // guarded by a per-join `refunded` marker, so a retry is safe.
  async cancelTournament(id) {
    const t = await this.db.get(COLL.tournaments, id);
    if (!t) throw new RepoError('NOT_FOUND', 'Not found', 404);

    // Always re-mark, so a retry after a partial refund can resume safely.
    if (t.status !== 'cancelled') {
      await this.db.update(COLL.tournaments, id, { status: 'cancelled' });
      if ((t.status || 'upcoming') === 'upcoming') await this._bumpGameUpcoming(t.gameId, -1);
    }

    const fee = Number(t.entryFee || 0);
    let refunded = 0;

    // Query only unrefunded joins; each successful transaction flips the
    // per-join marker, so this resumes cleanly and never refunds twice.
    for (;;) {
      const page = await this.db.query(COLL.joins, {
        where: [
          { field: 'tournamentId', op: '==', value: String(id) },
          { field: 'refunded', op: '==', value: false },
        ],
        limit: 100,
      });
      if (!page.length) break;

      const ids = page.map((j) => j.id);
      if (ids.length) {
        refunded += await this.db.runTransaction(async (tx) => {
          // Firestore requires every read before every write.
          const pending = [];
          for (const joinId of ids) {
            const join = await tx.get(COLL.joins, joinId);
            if (!join || join.refunded) continue;
            pending.push(join);
          }
          const users = new Map();
          for (const join of pending) {
            if (!users.has(join.userId)) users.set(join.userId, await tx.get(COLL.users, join.userId));
          }

          const now = new Date();
          for (const join of pending) {
            const user = users.get(join.userId);
            if (user) {
              tx.update(COLL.users, join.userId, {
                walletBalance: Number(user.walletBalance || 0) + fee,
              });
              tx.create(COLL.walletTx, this.db.genId(), {
                userId: join.userId, amount: fee, type: 'credit', status: 'success',
                method: 'match_cancelled_refund', tournamentId: String(id), createdAt: now,
              });
            }
            tx.update(COLL.joins, join.id, { refunded: true, status: 'refunded' });
          }
          return pending.length;
        });
      }
    }

    return { success: true, refunded };
  }

  rankPrize(prizePool, rank) {
    const share = RANK_PRIZE_SHARE[rank - 1];
    return share ? Math.round(Number(prizePool || 0) * share) : 0;
  }

  // Returns computed winnings so the admin UI can confirm before committing.
  // Duplicate rows for one user are collapsed, so a user can never be paid twice.
  computeResult(t, results) {
    const byUser = new Map();
    for (const r of results || []) {
      const kills = Number(r.kills || 0);
      const rank = Number(r.rank || 0);
      const userId = String(r.userId);
      byUser.set(userId, {
        userId,
        kills,
        rank: rank || null,
        winnings: kills * Number(t.perKill || 0) + this.rankPrize(t.prizePool, rank),
      });
    }
    return [...byUser.values()];
  }

  // Idempotent through `resultDeclared` + per-join `paid` markers.
  async declareResult(id, results) {
    const t = await this.db.get(COLL.tournaments, id);
    if (!t) throw new RepoError('NOT_FOUND', 'Not found', 404);
    if (t.resultDeclared) return { already: true, paid: 0 };

    const computed = this.computeResult(t, results);
    let paid = 0;

    for (let i = 0; i < computed.length; i += 100) {
      const chunk = computed.slice(i, i + 100);
      paid += await this.db.runTransaction(async (tx) => {
        // Firestore requires every read before every write.
        const pending = [];
        for (const row of chunk) {
          const joinId = String(id) + '_' + row.userId;
          const join = await tx.get(COLL.joins, joinId);
          if (!join || join.paid) continue;
          pending.push({ row, join });
        }
        const users = new Map();
        for (const { row } of pending) {
          if (!users.has(row.userId)) users.set(row.userId, await tx.get(COLL.users, row.userId));
        }

        const now = new Date();
        for (const { row, join } of pending) {
          const user = users.get(row.userId);
          if (user) {
            tx.update(COLL.users, row.userId, {
              walletBalance: Number(user.walletBalance || 0) + row.winnings,
              totalKills: Number(user.totalKills || 0) + row.kills,
              totalEarning: Number(user.totalEarning || 0) + row.winnings,
              matchesPlayed: Number(user.matchesPlayed || 0) + 1,
            });
            if (row.winnings > 0) {
              tx.create(COLL.walletTx, this.db.genId(), {
                userId: row.userId, amount: row.winnings, type: 'credit', status: 'success',
                method: 'match_winnings', tournamentId: String(id), createdAt: now,
              });
            }
          }

          tx.update(COLL.joins, join.id, {
            kills: row.kills, rank: row.rank, winnings: row.winnings,
            paid: true, status: 'resulted',
          });
        }
        return pending.length;
      });
    }

    const resultUsers = await this.db.getMany(COLL.users, computed.map((r) => r.userId));
    const nameById = new Map(resultUsers.map((u) => [String(u.id), u.username || 'Player']));
    const resultSummary = computed
      .slice()
      .sort((a, b) => (a.rank || 999) - (b.rank || 999) || b.kills - a.kills)
      .slice(0, 3)
      .map((r) => ({
        username: nameById.get(String(r.userId)) || 'Player',
        kills: r.kills,
        rank: r.rank,
        winnings: r.winnings,
      }));

    await this.db.update(COLL.tournaments, id, {
      resultDeclared: true, status: 'result', resultedAt: new Date(), resultSummary,
    });
    if ((t.status || 'upcoming') === 'upcoming') await this._bumpGameUpcoming(t.gameId, -1);
    return { success: true, paid, results: computed };
  }

  // -------------------------------------------------------- games / banners
  gameDto(g, upcomingCount = 0) {
    if (!g) return null;
    return {
      id: g.id,
      title: g.title || '',
      subtitle: g.subtitle || '',
      imageUrl: g.imageUrl || '',
      order: Number(g.order || 0),
      active: g.active !== false,
      upcomingCount: Number(upcomingCount || 0),
    };
  }

  bannerDto(b) {
    if (!b) return null;
    return {
      id: b.id,
      imageUrl: b.imageUrl || '',
      linkUrl: b.linkUrl || '',
      order: Number(b.order || 0),
      active: b.active !== false,
    };
  }

  _clearContentCache() {
    this._gamesCache = null;
    this._bannersCache = null;
  }

  async listGames({ includeInactive = false } = {}) {
    if (!includeInactive && this._gamesCache && Date.now() - this._gamesCache.at < 60000) {
      return this._gamesCache.value;
    }

    const [rows, upcoming] = await Promise.all([
      this.db.query(COLL.games, { orderBy: [{ field: 'order', dir: 'asc' }], limit: 100 }),
      this.db.query(COLL.tournaments, {
        where: [{ field: 'status', op: '==', value: 'upcoming' }], limit: 500,
      }),
    ]);
    let gameRows = rows;
    if (!gameRows.length) {
      await this.ensureDefaultGames();
      gameRows = await this.db.query(COLL.games, { orderBy: [{ field: 'order', dir: 'asc' }], limit: 100 });
    }

    const counts = new Map();
    const titleToId = new Map(gameRows.map((g) => [String(g.title || ''), String(g.id)]));
    for (const t of upcoming) {
      if (effectiveStatus(t) !== 'upcoming') continue;
      let key = t.gameId ? String(t.gameId) : '';
      if (!key && t.game) key = titleToId.get(String(t.game)) || '';
      if (key) counts.set(key, (counts.get(key) || 0) + 1);
    }

    const games = gameRows
      .map((g) => this.gameDto(g, counts.get(String(g.id)) || 0))
      .filter((g) => includeInactive || g.active)
      .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));

    if (!includeInactive) this._gamesCache = { at: Date.now(), value: games };
    return games;
  }

  async getGame(id) {
    return this.db.get(COLL.games, id);
  }

  async createGame(data) {
    const title = String((data || {}).title || '').trim();
    if (!title) throw new RepoError('TITLE_REQUIRED', 'Game title required', 400);
    const id = this.db.genId();
    await this.db.create(COLL.games, id, {
      title,
      subtitle: String((data || {}).subtitle || '').trim(),
      imageUrl: String((data || {}).imageUrl || (data || {}).image_url || '').trim(),
      order: Number((data || {}).order || 0),
      active: (data || {}).active !== false,
      upcomingCount: 0,
      createdAt: new Date(),
    });
    this._clearContentCache();
    return id;
  }

  async updateGame(id, data) {
    const cur = await this.db.get(COLL.games, id);
    if (!cur) throw new RepoError('NOT_FOUND', 'Game not found', 404);
    const patch = {};
    if (data.title !== undefined) {
      const title = String(data.title || '').trim();
      if (!title) throw new RepoError('TITLE_REQUIRED', 'Game title required', 400);
      patch.title = title;
    }
    if (data.subtitle !== undefined) patch.subtitle = String(data.subtitle || '').trim();
    if (data.imageUrl !== undefined || data.image_url !== undefined) {
      patch.imageUrl = String(data.imageUrl !== undefined ? data.imageUrl : data.image_url).trim();
    }
    if (data.order !== undefined) patch.order = Number(data.order || 0);
    if (data.active !== undefined) patch.active = !!data.active;
    if (Object.keys(patch).length) await this.db.update(COLL.games, id, patch);
    this._clearContentCache();
    return { success: true };
  }

  async deleteGame(id) {
    const cur = await this.db.get(COLL.games, id);
    if (!cur) throw new RepoError('NOT_FOUND', 'Game not found', 404);
    await this.db.delete(COLL.games, id);
    this._clearContentCache();
    return { success: true };
  }

  async listBanners({ includeInactive = false } = {}) {
    if (!includeInactive && this._bannersCache && Date.now() - this._bannersCache.at < 60000) {
      return this._bannersCache.value;
    }
    const rows = await this.db.query(COLL.banners, {
      orderBy: [{ field: 'order', dir: 'asc' }], limit: 50,
    });
    const banners = rows
      .map((b) => this.bannerDto(b))
      .filter((b) => includeInactive || b.active)
      .sort((a, b) => a.order - b.order);
    if (!includeInactive) this._bannersCache = { at: Date.now(), value: banners };
    return banners;
  }

  async createBanner(data) {
    const imageUrl = String((data || {}).imageUrl || (data || {}).image_url || '').trim();
    if (!imageUrl) throw new RepoError('IMAGE_REQUIRED', 'Banner image required', 400);
    const id = this.db.genId();
    await this.db.create(COLL.banners, id, {
      imageUrl,
      linkUrl: String((data || {}).linkUrl || (data || {}).link_url || '').trim(),
      order: Number((data || {}).order || 0),
      active: (data || {}).active !== false,
      createdAt: new Date(),
    });
    this._clearContentCache();
    return id;
  }

  async updateBanner(id, data) {
    const cur = await this.db.get(COLL.banners, id);
    if (!cur) throw new RepoError('NOT_FOUND', 'Banner not found', 404);
    const patch = {};
    if (data.imageUrl !== undefined || data.image_url !== undefined) {
      patch.imageUrl = String(data.imageUrl !== undefined ? data.imageUrl : data.image_url).trim();
    }
    if (data.linkUrl !== undefined || data.link_url !== undefined) {
      patch.linkUrl = String(data.linkUrl !== undefined ? data.linkUrl : data.link_url).trim();
    }
    if (data.order !== undefined) patch.order = Number(data.order || 0);
    if (data.active !== undefined) patch.active = !!data.active;
    if (Object.keys(patch).length) await this.db.update(COLL.banners, id, patch);
    this._clearContentCache();
    return { success: true };
  }

  async deleteBanner(id) {
    const cur = await this.db.get(COLL.banners, id);
    if (!cur) throw new RepoError('NOT_FOUND', 'Banner not found', 404);
    await this.db.delete(COLL.banners, id);
    this._clearContentCache();
    return { success: true };
  }

  async updateSettings(patch) {
    const allowed = ['announcementText', 'importanceNotice', 'contact', 'faq', 'aboutUs', 'privacyPolicy', 'terms'];
    const clean = {};
    for (const key of allowed) {
      if (patch && patch[key] !== undefined) clean[key] = patch[key];
    }
    if (clean.faq !== undefined && !Array.isArray(clean.faq)) {
      throw new RepoError('INVALID_FAQ', 'FAQ must be a list', 400);
    }
    if (clean.contact !== undefined && (typeof clean.contact !== 'object' || Array.isArray(clean.contact))) {
      throw new RepoError('INVALID_CONTACT', 'Contact must be an object', 400);
    }
    await this.db.set(COLL.settings, 'app', clean, { merge: true });
    this._settingsCache = null;
    return this.getSettings();
  }

  // Idempotent first-boot content. Existing rows are never overwritten.
  async ensureDefaultGames() {
    if (await this.db.count(COLL.games) > 0) return { created: 0 };
    for (let i = 0; i < GAME_SEED.length; i++) {
      const g = GAME_SEED[i];
      await this.db.create(COLL.games, this.db.genId(), {
        title: g.title,
        subtitle: g.subtitle,
        imageUrl: `/assets/placeholders/games/${g.image}.svg`,
        order: i + 1,
        active: true,
        upcomingCount: 0,
        createdAt: new Date(),
      });
    }
    this._clearContentCache();
    return { created: GAME_SEED.length };
  }

  async seedContent() {
    await this.ensureDefaultGames();
    if (await this.db.count(COLL.banners) === 0) {
      for (const b of BANNER_SEED) {
        await this.db.create(COLL.banners, this.db.genId(), {
          imageUrl: `/assets/placeholders/banners/${b.image}.svg`,
          linkUrl: '',
          order: b.order,
          active: true,
          createdAt: new Date(),
        });
      }
      this._clearContentCache();
    }
    if (!(await this.db.get(COLL.settings, 'app'))) {
      await this.db.set(COLL.settings, 'app', DEFAULT_SETTINGS, { merge: true });
      this._settingsCache = null;
    }
  }

  async adminNotifications(limit = 50) {
    const rows = await this.db.query(COLL.notifications, {
      orderBy: [{ field: 'createdAt', dir: 'desc' }],
      limit: Math.min(Number(limit) || 50, 100),
    });
    return rows.map((n) => this.notificationDto(n));
  }

  // ---------------------------------------------------------- notifications
  async createNotification({ title, body, target, targetUserId, targetMatchId, sentBy, imageUrl }) {
    const id = this.db.genId();
    await this.db.create(COLL.notifications, id, {
      title, body, imageUrl: imageUrl || null,
      target: target || 'all',
      targetUserId: targetUserId || null,
      targetMatchId: targetMatchId || null,
      sentBy: sentBy || null,
      sentCount: 0,
      failCount: 0,
      pushStatus: 'pending',
      createdAt: new Date(),
    });
    return id;
  }

  async listNotifications(uid) {
    const broadcast = await this.db.query(COLL.notifications, {
      where: [{ field: 'target', op: '==', value: 'all' }],
      orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 20,
    });
    let direct = [];
    if (uid) {
      direct = await this.db.query(COLL.notifications, {
        where: [{ field: 'targetUserId', op: '==', value: String(uid) }],
        orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 20,
      });
    }
    const all = [...broadcast, ...direct]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 20);
    return all.map((n) => this.notificationDto(n));
  }

  async touchNotification(id, patch) {
    await this.db.update(COLL.notifications, id, patch);
  }

  // ------------------------------------------------------------- leaderboard
  // Phone numbers are deliberately excluded.
  async leaderboard(by, limit) {
    const field = by === 'kills' ? 'totalKills' : 'totalEarning';
    const rows = await this.db.query(COLL.users, {
      where: [{ field: 'banned', op: '==', value: false }],
      orderBy: [{ field, dir: 'desc' }],
      limit: limit || 50,
    });
    return rows.map((u, i) => ({
      id: u.id,
      username: u.username || 'Player',
      total_winnings: Number(u.totalEarning || 0),
      total_kills: Number(u.totalKills || 0),
      tournaments_played: Number(u.matchesPlayed || 0),
      rank: i + 1,
    }));
  }

  // ------------------------------------------------------- settings / misc
  async getSettings() {
    if (this._settingsCache && Date.now() - this._settingsCache.at < 60000) {
      return this._settingsCache.value;
    }
    const doc = await this.db.get(COLL.settings, 'app');
    const defaults = {
      announcementText: '',
      importanceNotice: false,
      contact: { whatsapp: '', email: '', telegram: '' },
      faq: [],
      aboutUs: '',
      privacyPolicy: '',
      terms: '',
      appVersion: '1.1',
      apkUrl: '',
    };
    const value = Object.assign({}, defaults, doc || {});
    delete value.id;
    this._settingsCache = { at: Date.now(), value };
    return value;
  }

  async audit(adminUsername, action, entity, entityId, meta) {
    await this.db.create(COLL.auditLog, this.db.genId(), {
      adminUsername: adminUsername || 'unknown',
      action, entity, entityId: entityId || null,
      meta: meta || null,
      createdAt: new Date(),
    });
  }

  async listAudit({ actor, action, page = 0, limit = 50 } = {}) {
    const per = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const p = Math.max(Number(page) || 0, 0);
    const where = [];
    if (actor) where.push({ field: 'adminUsername', op: '==', value: String(actor) });
    if (action) where.push({ field: 'action', op: '==', value: String(action) });
    const [rows, total] = await Promise.all([
      this.db.query(COLL.auditLog, {
        where, orderBy: [{ field: 'createdAt', dir: 'desc' }], offset: p * per, limit: per,
      }),
      this.db.count(COLL.auditLog, where),
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id,
        actor: r.adminUsername,
        action: r.action,
        entity: r.entity || null,
        entity_id: r.entityId || null,
        meta: r.meta || null,
        created_at: fmtDate(r.createdAt),
      })),
      page: p, limit: per, total,
    };
  }

  // ------------------------------------------------------ identity / security
  // One transaction moves the unique index doc and the user doc together, so a
  // concurrent edit can never leave an orphan index or a duplicate.
  async updateUserIdentity(uid, field, rawValue, { actor, reason } = {}) {
    const value = field === 'email'
      ? String(rawValue || '').trim().toLowerCase()
      : String(rawValue || '').trim();
    if (!['username', 'phone', 'email'].includes(field)) {
      throw new RepoError('INVALID_FIELD', 'Unknown field', 400);
    }
    if (field === 'phone' && !INDIAN_MOBILE.test(value)) {
      throw new RepoError('INVALID_PHONE', 'Enter a valid 10-digit Indian mobile number', 400);
    }
    if (field === 'email' && !isValidEmail(value)) {
      throw new RepoError('INVALID_EMAIL', 'Enter a valid email address', 400);
    }
    if (field === 'username' && (value.length < 3 || value.length > 24)) {
      throw new RepoError('INVALID_USERNAME', 'Username must be 3-24 characters', 400);
    }
    const indexCol = field === 'phone' ? COLL.phoneIndex : field === 'email' ? COLL.emailIndex : COLL.usernameIndex;
    const keyOf = (v) => (field === 'phone' ? String(v) : String(v).toLowerCase());
    const label = field === 'phone' ? 'Phone' : field === 'email' ? 'Email' : 'Username';
    const newKey = keyOf(value);

    return this.db.runTransaction(async (tx) => {
      const user = await tx.get(COLL.users, uid);
      if (!user) throw new RepoError('NOT_FOUND', 'User not found', 404);
      const oldValue = field === 'username' ? (user.username || '') : field === 'phone' ? (user.phone || '') : (user.email || '');
      if (String(oldValue).toLowerCase() === String(value).toLowerCase()) {
        return { unchanged: true, field, oldValue, newValue: value };
      }

      const existing = await tx.get(indexCol, newKey);
      if (existing && String(existing.uid) !== String(uid)) {
        throw new RepoError('VALUE_TAKEN', label + ' already in use', 409);
      }

      const oldKey = oldValue ? keyOf(oldValue) : '';
      if (oldKey && oldKey !== newKey) {
        const oldIdx = await tx.get(indexCol, oldKey);
        if (oldIdx && String(oldIdx.uid) === String(uid)) tx.delete(indexCol, oldKey);
      }
      if (existing) tx.set(indexCol, newKey, { uid }, { merge: true });
      else tx.create(indexCol, newKey, { uid });

      const patch = { [field]: value };
      if (field === 'phone') patch.tokenVersion = Number(user.tokenVersion || 0) + 1;
      // A support-side email edit is not proof that the player owns the inbox.
      if (field === 'email') patch.emailVerifiedAt = null;
      tx.update(COLL.users, uid, patch);
      return { unchanged: false, field, oldValue, newValue: value, actor: actor || null, reason: reason || null };
    });
  }

  async lockUser(uid, reason, by) {
    const user = await this.db.get(COLL.users, uid);
    if (!user) throw new RepoError('NOT_FOUND', 'User not found', 404);
    const now = new Date();
    await this.db.update(COLL.users, uid, {
      status: 'locked',
      lockedReason: reason || 'Account compromised',
      lockedAt: now,
      lockedBy: by || null,
      tokenVersion: Number(user.tokenVersion || 0) + 1,
      fcmTokens: [],
    });
    const pending = await this.db.query(COLL.withdraws, {
      where: [
        { field: 'userId', op: '==', value: String(uid) },
        { field: 'status', op: '==', value: 'pending' },
      ],
      limit: 100,
    });
    for (const w of pending) {
      await this.db.update(COLL.withdraws, w.id, { flagged: true, flagReason: 'locked_account' });
    }
    const otps = await this.db.query(COLL.otpCodes, {
      where: [{ field: 'uid', op: '==', value: String(uid) }], limit: 100,
    });
    if (otps.length) await this.db.deleteMany(COLL.otpCodes, otps.map((o) => o.id));
    return { locked: true, flaggedWithdrawals: pending.length };
  }

  async unlockUser(uid, by) {
    const user = await this.db.get(COLL.users, uid);
    if (!user) throw new RepoError('NOT_FOUND', 'User not found', 404);
    const lockedAt = user.lockedAt ? new Date(user.lockedAt).getTime() : 0;
    const changedAt = user.lastPasswordChange ? new Date(user.lastPasswordChange).getTime() : 0;
    if (lockedAt && changedAt <= lockedAt) {
      throw new RepoError('RESET_REQUIRED', 'Reset the password before unlocking this account', 409);
    }
    await this.db.update(COLL.users, uid, {
      status: 'active',
      lockedReason: '',
      lockedAt: null,
      unlockedBy: by || null,
      unlockedAt: new Date(),
    });
    return { unlocked: true };
  }

  // ------------------------------------------------------------------- push
  async addFcmToken(uid, token, isAdmin) {
    const col = isAdmin ? COLL.admins : COLL.users;
    const id = isAdmin ? String(uid).toLowerCase() : String(uid);
    const clean = String(token || '').trim();
    if (!clean) throw new RepoError('TOKEN_REQUIRED', 'Push token required', 400);
    await this.db.runTransaction(async (tx) => {
      const doc = await tx.get(col, id);
      if (!doc) throw new RepoError('NOT_FOUND', 'Not found', 404);
      const tokens = Array.isArray(doc.fcmTokens) ? doc.fcmTokens.slice() : [];
      if (!tokens.includes(clean)) tokens.push(clean);
      tx.update(col, id, { fcmTokens: tokens.slice(-20) });
    });
  }

  async removeFcmToken(uid, token, isAdmin) {
    const col = isAdmin ? COLL.admins : COLL.users;
    const id = isAdmin ? String(uid).toLowerCase() : String(uid);
    const doc = await this.db.get(col, id);
    if (!doc) return;
    const tokens = (Array.isArray(doc.fcmTokens) ? doc.fcmTokens : []).filter((t) => t !== token);
    await this.db.update(col, id, { fcmTokens: tokens });
  }

  async removeFcmTokens(uid, tokens, isAdmin) {
    if (!tokens || !tokens.length) return;
    const col = isAdmin ? COLL.admins : COLL.users;
    const id = isAdmin ? String(uid).toLowerCase() : String(uid);
    const doc = await this.db.get(col, id);
    if (!doc) return;
    const drop = new Set(tokens);
    const kept = (Array.isArray(doc.fcmTokens) ? doc.fcmTokens : []).filter((t) => !drop.has(t));
    await this.db.update(col, id, { fcmTokens: kept });
  }

  async tokensForUsers(ids, isAdmin = false) {
    const col = isAdmin ? COLL.admins : COLL.users;
    const docs = await this.db.getMany(col, ids);
    const out = [];
    for (const d of docs) {
      for (const t of (Array.isArray(d.fcmTokens) ? d.fcmTokens : [])) out.push({ uid: d.id, token: t });
    }
    return out;
  }

  async allUserTokens() {
    const rows = await this.db.query(COLL.users, { limit: 1000 });
    const out = [];
    for (const u of rows) {
      for (const t of (Array.isArray(u.fcmTokens) ? u.fcmTokens : [])) out.push({ uid: u.id, token: t });
    }
    return out;
  }
}

module.exports = { Repo, RepoError, COLL, RANK_PRIZE_SHARE, effectiveStatus, INDIAN_MOBILE, EMAIL_RE };

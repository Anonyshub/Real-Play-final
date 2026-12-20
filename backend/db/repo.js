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
  slots: 'slots',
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
  refunds: 'refunds',
  resultCorrections: 'resultCorrections',
  payments: 'payments',
  financeOverrides: 'financeOverrides',
};

// Kept as an exported legacy constant for old imports only. Result rewards are
// never derived from this list; prizes come from each match's configured
// positionPrizes (zero when no position prize is configured).
const RANK_PRIZE_SHARE = [0.40, 0.20, 0.12, 0.08, 0.05];

const PAYOUT_STATUS = {
  NOT_PUBLISHED: 'NOT_PUBLISHED',
  PUBLISHED: 'PUBLISHED',
  PAYOUT_PENDING: 'PAYOUT_PENDING',
  PROCESSING: 'PROCESSING',
  PAID: 'PAID',
  FAILED: 'FAILED',
};

const REFUND_STATUS = {
  PENDING: 'pending',
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  FAILED: 'failed',
};

// Read-only reporting groups for player top-ups. Winnings, refunds, referral
// bonuses and debits are deliberately excluded.
const TOPUP_METHODS = Object.freeze(['deposit', 'upi', 'ocr_screenshot', 'bank_sms']);
const ADMIN_CREDIT_METHODS = Object.freeze(['manual_adjustment', 'manual_admin']);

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

const DEFAULT_MATCH_RULES = [
  '# Rules and Regulations',
  '',
  '### Level Requirement',
  'Only players with Level 40+ IDs are eligible to participate.',
  '',
  '### Headshot Rate',
  'CS career headshot rate must not exceed 70%.',
  '',
  '### Device Requirements',
  'The match must be played exclusively on a smartphone or tablet.',
  '',
  'Emulators are strictly prohibited.',
  '',
  '### Registration',
  "Use simple text when registering (example: RONITH RoN!th). Don't use any kind of symbol.",
  '',
  '### Match Room ID & Password',
  'The room details will be shared 5–10 minutes before the scheduled match time.',
  '',
  '### Prohibited Behavior',
  '',
  'To ensure fair gameplay, the following actions are strictly prohibited:',
  '',
  '**Using Unauthorized Tools**',
  '',
  'Employing tools such as aimbots, no-recoil applications, or any game-modifying software.',
  '',
  '**Using Prohibited Guns**',
  '',
  'Employing Double Vector guns during gameplay is prohibited.',
  '',
  '**Height and Positioning Restrictions**',
  '',
  '- Using height for healing purposes or spotting purposes is not allowed.',
  '- Avoiding fights and buying time to get the match to the end zone is not allowed. Anyone found guilty will face penalties.',
  '- Container height and wall height are allowed.',
  '- Building height is not allowed. Using building height to deal damage to opponents is not tolerable. A refund will be given to opponents in such cases.',
  '',
  '### Match Cancellation and Refunds',
  '',
  'Matches cancelled due to rule violations will be handled according to the applicable cancellation and refund policy. Refunds are provided only to attendees.',
  '',
  'However, if REAL PLAY-related issues (e.g. server errors) occur, refunds may be considered on a case-by-case basis.',
  '',
  '### Rights',
  '',
  'REAL PLAY reserves the right to modify match prizes, rules and regulations at its discretion.',
  '',
  '### Ammunition and Throwables',
  '',
  'In all modes, throwables and ammunition are unlimited, except BRKS.',
].join('\n');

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
  defaultMatchRules: DEFAULT_MATCH_RULES,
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
const IST_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function fmtDate(d) {
  if (!d) return null;
  const x = new Date(d);
  if (isNaN(x.getTime())) return null;
  const parts = Object.fromEntries(IST_PARTS.formatToParts(x).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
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
  if (value instanceof Date) {
    if (isNaN(value.getTime())) throw new RepoError('INVALID_MATCH_TIME', 'Invalid match time.', 400);
    return value;
  }
  const raw = String(value == null ? '' : value).trim();
  // The admin picker is always India time, even when the server runs in UTC.
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (local) {
    const y = Number(local[1]), mo = Number(local[2]), d = Number(local[3]);
    const h = Number(local[4]), mi = Number(local[5]), se = Number(local[6] || 0);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) {
      throw new RepoError('INVALID_MATCH_TIME', 'Invalid match time. Use YYYY-MM-DD HH:MM:SS.', 400);
    }
    return new Date(Date.UTC(y, mo - 1, d, h, mi, se) - (5 * 60 + 30) * 60 * 1000);
  }
  const d = new Date(raw);
  if (isNaN(d.getTime())) {
    throw new RepoError('INVALID_MATCH_TIME', 'Invalid match time. Use YYYY-MM-DD HH:MM:SS.', 400);
  }
  return d;
}

function randCode() {
  return 'PC' + Math.random().toString(36).substring(2, 6).toUpperCase();
}

// ------------------------------------------------------------- coin/money math
// Coins are whole integers. Every new financial path validates with these
// helpers instead of trusting client-provided floats or strings.
function asCoin(value, label, { min = 0, required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new RepoError('INVALID_AMOUNT', `${label} is required.`, 400);
    return 0;
  }
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new RepoError('INVALID_AMOUNT', `${label} must be a whole number of coins.`, 400);
  }
  if (n < min) {
    throw new RepoError('INVALID_AMOUNT', `${label} must be at least ${min}.`, 400);
  }
  return n;
}

function optionalPositiveInt(value, label, { max = 1000000 } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const n = asCoin(value, label, { min: 1, required: true });
  if (n > max) throw new RepoError('INVALID_VALUE', `${label} is too large.`, 400);
  return n;
}

// Team size is 1 (solo), 2 (duo) or 4 (squad). Old matches have no field and
// are treated as solo so historical joins keep working unchanged.
function parseTeamSize(value, maxPlayers) {
  if (value === undefined || value === null || value === '') return 1;
  const raw = String(value).trim().toLowerCase();
  const alias = { solo: 1, duo: 2, squad: 4 };
  const n = alias[raw] !== undefined ? alias[raw] : Number(value);
  if (![1, 2, 4].includes(n)) {
    throw new RepoError('INVALID_TEAM_SIZE', 'Team size must be 1 (solo), 2 (duo) or 4 (squad).', 400);
  }
  if (maxPlayers && Number(maxPlayers) % n !== 0) {
    throw new RepoError('INVALID_TEAM_SIZE', 'Total slots must be a multiple of team size.', 400);
  }
  return n;
}

function parsePositionPrizes(input) {
  if (input === undefined || input === null || input === '') return [];
  let entries = [];
  if (Array.isArray(input)) {
    entries = input.map((item, index) => {
      if (item && typeof item === 'object') {
        return {
          position: item.position !== undefined ? item.position : (item.rank !== undefined ? item.rank : (item.pos !== undefined ? item.pos : index + 1)),
          amount: item.amount !== undefined ? item.amount : (item.prize !== undefined ? item.prize : (item.reward !== undefined ? item.reward : item.value)),
        };
      }
      return { position: index + 1, amount: item };
    });
  } else if (typeof input === 'object') {
    entries = Object.keys(input).map((key) => ({ position: key, amount: input[key] }));
  } else {
    throw new RepoError('INVALID_POSITION_PRIZES', 'Position prizes must be a list or map.', 400);
  }
  const out = [];
  const seen = new Set();
  for (const entry of entries) {
    if (entry === null || entry === undefined) continue;
    const position = asCoin(entry.position, 'Prize position', { min: 1, required: true });
    const amount = asCoin(entry.amount, `Prize for position ${position}`, { min: 0, required: true });
    if (seen.has(position)) {
      throw new RepoError('DUPLICATE_POSITION_PRIZE', `Position ${position} has more than one prize.`, 400);
    }
    seen.add(position);
    if (amount > 0) out.push({ position, amount });
  }
  out.sort((a, b) => a.position - b.position);
  return out;
}

function positionPrizeMap(t) {
  const map = new Map();
  try {
    for (const item of parsePositionPrizes(t && t.positionPrizes)) map.set(item.position, item.amount);
  } catch (_) {
    // Legacy/corrupt configuration must never invent a prize.
  }
  return map;
}

function derivePayoutStatus(t) {
  if (!t) return PAYOUT_STATUS.NOT_PUBLISHED;
  if (t.payoutStatus && Object.prototype.hasOwnProperty.call(PAYOUT_STATUS, t.payoutStatus)) return t.payoutStatus;
  if (t.resultDeclared) {
    // Pre-migration matches credited winners inside declareResult. Treat them
    // as paid without touching balances; new publishes always store a status.
    return PAYOUT_STATUS.PAID;
  }
  return PAYOUT_STATUS.NOT_PUBLISHED;
}

function sanitizePositionPrizesForDto(t) {
  try { return parsePositionPrizes(t && t.positionPrizes); } catch (_) { return []; }
}

function shortId(id) {
  const s = String(id || '');
  return s.length > 8 ? s.slice(-8) : s;
}
function maskPhone(phone) {
  const s = String(phone || '');
  return s.length >= 6 ? `${s.slice(0, 2)}****${s.slice(-4)}` : (s || '');
}

function walletTxFields({ id, userId, amount, type, status, method, tournamentId, reason, adminUsername, now, previousBalance, newBalance, initiator, idempotencyKey, extra }) {
  const tx = Object.assign({
    userId: String(userId),
    amount,
    type,
    status: status || 'success',
    method: method || null,
    tournamentId: tournamentId ? String(tournamentId) : undefined,
    reason: reason || undefined,
    adminUsername: adminUsername || undefined,
    createdAt: now || new Date(),
    transactionId: String(id),
    idempotencyKey: String(idempotencyKey || id),
    initiator: initiator || 'system',
    previousBalance: previousBalance == null ? null : Number(previousBalance),
    newBalance: newBalance == null ? null : Number(newBalance),
  }, extra || {});
  // Undefined optional keys are dropped by the Firestore driver; clean anyway.
  for (const k of Object.keys(tx)) if (tx[k] === undefined) delete tx[k];
  return tx;
}

// Result rows are validated and recalculated here; the browser never decides
// coin amounts. Supplied reward fields are accepted only when they agree with
// the server calculation.
function normalizeResultRows(t, results, { allowTies = false } = {}) {
  if (!Array.isArray(results) || !results.length) {
    throw new RepoError('EMPTY_RESULTS', 'Enter at least one result row.', 400);
  }
  const prizeMap = positionPrizeMap(t);
  let perKill = 0;
  try { perKill = asCoin(t && t.perKill, 'Per-kill reward', { min: 0 }); } catch (_) { perKill = 0; }

  const seenUsers = new Set();
  const seenPositions = new Map();
  return results.map((r, index) => {
    const row = r || {};
    const userId = String(row.userId !== undefined ? row.userId : (row.user_id !== undefined ? row.user_id : '')).trim();
    if (!userId) throw new RepoError('INVALID_USER', `Row ${index + 1} has no player.`, 400);
    if (seenUsers.has(userId)) throw new RepoError('DUPLICATE_PLAYER', 'A player can appear only once in the results.', 409);
    seenUsers.add(userId);

    const kills = asCoin(row.kills, 'Kills', { min: 0, required: true });
    const rawPosition = row.position !== undefined ? row.position : row.rank;
    if (rawPosition === undefined || rawPosition === null || rawPosition === '' || Number(rawPosition) === 0) {
      throw new RepoError('INVALID_POSITION', `Row ${index + 1} needs a positive integer position.`, 400);
    }
    const position = asCoin(rawPosition, 'Position', { min: 1, required: true });
    if (!allowTies && seenPositions.has(position)) {
      throw new RepoError('DUPLICATE_POSITION', `Position ${position} is used more than once.`, 409);
    }
    seenPositions.set(position, (seenPositions.get(position) || 0) + 1);

    const killReward = kills * perKill;
    const positionReward = position === null ? 0 : (prizeMap.get(position) || 0);
    const totalReward = killReward + positionReward;
    const checks = [
      [['killReward', 'kill_reward'], killReward],
      [['positionReward', 'position_reward'], positionReward],
      [['totalReward', 'total_reward', 'winnings'], totalReward],
    ];
    for (const [keys, expected] of checks) {
      for (const key of keys) {
        if (row[key] === undefined || row[key] === null || row[key] === '') continue;
        const given = Number(row[key]);
        if (Number.isFinite(given) && given !== expected) {
          throw new RepoError('REWARD_MISMATCH', `The ${key} for ${userId} does not match the configured prizes.`, 400);
        }
      }
    }
    return {
      userId,
      kills,
      position,
      rank: position,
      killReward,
      positionReward,
      totalReward,
      winnings: totalReward,
      username: row.username || '',
      inGameName: row.inGameName || row.in_game_name || row.game_id || '',
    };
  }).sort((a, b) => {
    const ap = (a.position == null || Number.isNaN(Number(a.position))) ? null : Number(a.position);
    const bp = (b.position == null || Number.isNaN(Number(b.position))) ? null : Number(b.position);
    if (ap == null && bp == null) return (Number(b.kills || 0) - Number(a.kills || 0));
    if (ap == null) return 1;
    if (bp == null) return -1;
    if (ap !== bp) return ap - bp;
    return (Number(b.kills || 0) - Number(a.kills || 0));
  });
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
      // Immutable across username/phone/email edits and bans.
      public_id: u.publicId || ('RP' + String(u.id || '').toUpperCase()),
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

  _getCachedDefaultMatchRules() {
    const cached = this._settingsCache && this._settingsCache.value;
    const v = cached && String(cached.defaultMatchRules || '').trim();
    return v || DEFAULT_MATCH_RULES;
  }

  tournamentDto(t, includeRoom, defaultMatchRules) {
    if (!t) return null;
    const globalRules = String(defaultMatchRules || this._getCachedDefaultMatchRules() || DEFAULT_MATCH_RULES || '').trim();
    const customRules = String(t.rules || '').trim();
    const useDefault = t.useDefaultRules === true || (t.useDefaultRules == null && !customRules);
    const effectiveRules = (useDefault || !customRules) ? globalRules : customRules;
    const out = {
      id: t.id,
      title: t.title,
      game: t.game || t.gameId || 'Free Fire',
      game_id: t.gameId || null,
      entry_fee: Number(t.entryFee || 0),
      prize_pool: Number(t.prizePool || 0),
      per_kill: Number(t.perKill || 0),
      match_type: t.type || t.matchType || 'Solo',
      team_size: Number(t.teamSize || 1),
      map: t.map || 'Bermuda',
      slots_total: Number(t.maxPlayers || 0),
      slots_joined: Number(t.joinedCount || 0),
      match_time: fmtDate(t.startTime),
      status: t.status || 'upcoming',
      image_url: t.bannerUrl || null,
      match_no: t.matchNo || String(t.id).slice(-6).toUpperCase(),
      room_visible: !!t.roomVisible,
      rules: effectiveRules,
      result_draft: Array.isArray(t.resultDraft) ? t.resultDraft : [],
      use_default_rules: !!useDefault,
      result_declared: !!t.resultDeclared,
      min_players: Number(t.minPlayers || 0),
      position_prizes: sanitizePositionPrizesForDto(t),
      rank_prizes: sanitizePositionPrizesForDto(t).map((p) => ({ rank: p.position, prize: p.amount })),
      registration_deadline: fmtDate(t.registrationDeadline),
      allow_ties: !!t.allowTies,
      payout_status: derivePayoutStatus(t),
      result_published_at: fmtDate(t.resultPublishedAt),
      result_published_by: t.resultPublishedBy || null,
      result_version: Number(t.resultVersion || 0),
      payout_completed_at: fmtDate(t.payoutCompletedAt),
      payout_started_at: fmtDate(t.payoutStartedAt),
      payout_initiated_by: t.payoutInitiatedBy || null,
      payout_failure_reason: t.payoutFailureReason || null,
      cancel_reason: t.cancelReason || null,
      refunded_at: fmtDate(t.refundedAt || t.cancelledAt),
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
      entry_fee: j.paidAmount != null ? Number(j.paidAmount) : (j.entryFee != null ? Number(j.entryFee) : null),
      entry_transaction_id: j.entryTransactionId || null,
      refunded: !!j.refunded,
      refund_id: j.refundId || null,
      kill_reward: Number(j.killReward || 0),
      position_reward: Number(j.positionReward || 0),
      total_reward: Number(j.winnings || 0),
      team_id: j.teamId || null,
      slot_numbers: Array.isArray(j.slotNumbers) ? j.slotNumbers : [],
      in_game_names: Array.isArray(j.inGameNames) ? j.inGameNames : [],
      is_payer: j.isPayer !== false,
      team_size: Number(j.teamSize || 1),
    };
  }

  refundDto(r) {
    if (!r) return null;
    return {
      id: r.id,
      refund_id: r.id,
      user_id: r.userId,
      username: r.username || 'Player',
      tournament_id: r.tournamentId || null,
      match_id: r.tournamentId || null,
      match_name: r.matchName || r.title || '',
      amount: Number(r.amount || 0),
      type: r.type || 'manual',
      reason: r.reason || '',
      status: r.status || 'completed',
      date: fmtDate(r.createdAt),
      created_at: fmtDate(r.createdAt),
      completed_at: fmtDate(r.completedAt),
      initiated_by: r.initiatedBy || 'system',
      original_transaction_id: r.originalTransactionId || null,
      original_amount: r.originalAmount == null ? Number(r.amount || 0) : Number(r.originalAmount),
      refund_transaction_id: r.refundTransactionId || null,
      failure_reason: r.failureReason || null,
      request_id: r.requestId || null,
      player_short_id: shortId(r.userId),
      audit_log: Array.isArray(r.auditLog) ? r.auditLog : [],
    };
  }

  walletTxDto(t) {
    if (!t) return null;
    return {
      id: t.id,
      transaction_id: t.transactionId || t.id,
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
      previous_balance: t.previousBalance == null ? null : Number(t.previousBalance),
      new_balance: t.newBalance == null ? null : Number(t.newBalance),
      initiator: t.initiator || null,
      idempotency_key: t.idempotencyKey || null,
      reference: t.reference || null,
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
      screen: n.screen || (n.targetMatchId ? `match:${n.targetMatchId}` : 'notifications'),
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
          const stableId = this.db.genId();
          const created = await tx.create(COLL.users, stableId, {
            publicId: 'RP' + stableId.toUpperCase(),
            phone,
            username: cleanUsername,
            usernameLower: cleanUsername.toLowerCase(),
            email: emailKey,
            emailLower: emailKey.toLowerCase(),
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
            const referrerBefore = Number(referrer.walletBalance || 0);
            const referrerAfter = referrerBefore + 10;
            tx.update(COLL.users, referrer.id, { walletBalance: referrerAfter });
            const refTxId = `referral_${uid}_referrer`;
            tx.create(COLL.walletTx, refTxId, walletTxFields({
              id: refTxId, userId: referrer.id, amount: 10, type: 'credit', status: 'success',
              method: 'referral_bonus', now, previousBalance: referrerBefore, newBalance: referrerAfter,
              initiator: `user:${uid}`, idempotencyKey: refTxId,
            }));
            tx.update(COLL.users, uid, { walletBalance: 10 });
            const inviteTxId = `referral_${uid}_invitee`;
            tx.create(COLL.walletTx, inviteTxId, walletTxFields({
              id: inviteTxId, userId: uid, amount: 10, type: 'credit', status: 'success',
              method: 'referral_bonus', now, previousBalance: 0, newBalance: 10,
              initiator: `system:referral:${referrer.id}`, idempotencyKey: inviteTxId,
            }));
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
  async resolveMinPlayers(t) {
    if (!t) return 0;
    const direct = Number(t.minPlayers || 0);
    if (Number.isInteger(direct) && direct > 0) return direct;
    let settings = null;
    try { settings = await this.getSettings(); } catch (_) { settings = null; }
    const keys = [t.type, t.matchType, t.gameId, t.game].filter((x) => x !== undefined && x !== null && x !== '');
    for (const name of ['minPlayersByType', 'minPlayersByGame']) {
      const map = settings && settings[name];
      if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
      for (const key of keys) {
        const n = Number(map[key]);
        if (Number.isInteger(n) && n > 0) return n;
      }
    }
    return 0;
  }

  _autoRefundDue(t, now = Date.now()) {
    if (!t) return false;
    if (!['upcoming', 'ongoing'].includes(t.status || 'upcoming')) return false;
    if (t.resultDeclared || t.resultPublishedAt) return false;
    const start = t.startTime ? new Date(t.startTime).getTime() : NaN;
    const deadline = t.registrationDeadline ? new Date(t.registrationDeadline).getTime() : NaN;
    const startDue = !isNaN(start) && start <= now;
    const deadlineDue = !isNaN(deadline) && deadline <= now;
    return startDue || deadlineDue;
  }

  async _autoCancelIfInsufficient(t, now = Date.now()) {
    if (!t || !this._autoRefundDue(t, now)) return t;
    const minPlayers = await this.resolveMinPlayers(t);
    if (!(minPlayers > 0)) return t;
    const joined = Number(t.joinedCount || 0);
    if (joined >= minPlayers) return t;
    try {
      await this.cancelTournament(t.id, {
        type: 'automatic',
        reason: `Insufficient players: ${joined} joined, minimum ${minPlayers} required.`,
        initiatedBy: 'system:refund-scheduler',
        auto: true,
        minPlayers,
        now: new Date(now),
      });
    } catch (e) {
      // Another reader/scheduler may already be cancelling it. Re-read below.
      console.error('[AUTO REFUND] cancel attempt failed:', e && e.message);
    }
    return (await this.db.get(COLL.tournaments, t.id)) || t;
  }

  // Lazily flips an upcoming match to ongoing once its start time has passed.
  // Under-filled matches with a configured minimum are automatically cancelled
  // and refunded before they can transition to ongoing.
  async _reconcileTournament(t) {
    if (!t) return t;
    const auto = await this._autoCancelIfInsufficient(t, Date.now());
    if (auto && (auto.status || 'upcoming') !== (t.status || 'upcoming')) return auto;
    t = auto || t;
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
      const deadline = tournament.registrationDeadline ? new Date(tournament.registrationDeadline).getTime() : NaN;
      if (!isNaN(deadline) && deadline <= Date.now()) {
        throw new RepoError('REGISTRATION_CLOSED', 'Registration closed for this match.', 400);
      }
      if (effectiveStatus(tournament) !== 'upcoming') {
        throw new RepoError('MATCH_STARTED', 'Joining closed at the match start time.', 400);
      }
      if (existing) throw new RepoError('ALREADY_JOINED', 'Already joined', 409);

      const joined = Number(tournament.joinedCount || 0);
      const max = Number(tournament.maxPlayers || 0);
      if (max > 0 && joined >= max) throw new RepoError('FULL', 'Full', 409);

      const fee = asCoin(tournament.entryFee, 'Entry fee', { min: 0 });
      const balance = Number(user.walletBalance || 0);
      if (!Number.isInteger(balance)) throw new RepoError('INVALID_BALANCE', 'Wallet balance is invalid. Contact support.', 500);
      if (balance < fee) throw new RepoError('INSUFFICIENT', 'Insufficient wallet. Add Money via UPI.', 402);
      const newBalance = balance - fee;
      const entryTxId = `entry_${String(tid)}_${String(uid)}`;
      const now = new Date();

      tx.create(COLL.joins, joinId, {
        tournamentId: String(tid),
        userId: String(uid),
        inGameName: inGameName || '',
        joinedAt: now,
        kills: 0,
        rank: null,
        killsReward: 0,
        killReward: 0,
        positionReward: 0,
        winnings: 0,
        paid: false,
        entryPaid: true,
        paidAmount: fee,
        entryFee: fee,
        entryTransactionId: entryTxId,
        refunded: false,
        refundId: null,
        status: 'joined',
      });
      tx.update(COLL.tournaments, tid, { joinedCount: joined + 1 });
      tx.update(COLL.users, uid, { walletBalance: newBalance });
      tx.create(COLL.walletTx, entryTxId, walletTxFields({
        id: entryTxId, userId: uid, amount: -fee, type: 'debit', status: 'success',
        method: 'entry_fee', tournamentId: tid, now, previousBalance: balance, newBalance,
        initiator: `user:${uid}`, idempotencyKey: entryTxId,
      }));

      return { balance: newBalance, entry_fee: fee, join_id: joinId };
    });
  }

  // Current state of every slot in a match. New joins write one slot doc each;
  // legacy solo joins (no slot docs) are mapped onto the first free slots so old
  // matches keep rendering correctly without any data migration.
  async slotMap(tid) {
    const t = await this.db.get(COLL.tournaments, tid);
    if (!t) throw new RepoError('NOT_FOUND', 'Match not found', 404);
    const max = Number(t.maxPlayers || 0);
    const teamSize = Number(t.teamSize || 1);
    const docs = await this.db.query(COLL.slots, {
      where: [{ field: 'tournamentId', op: '==', value: String(tid) }], limit: 1000,
    });
    const bySlot = new Map(docs.map((s) => [Number(s.slot), s]));
    const joins = await this.db.query(COLL.joins, {
      where: [{ field: 'tournamentId', op: '==', value: String(tid) }], limit: 500,
    });
    const users = await this.db.getMany(COLL.users, joins.map((j) => j.userId));
    const userById = new Map(users.map((u) => [String(u.id), u]));
    // Legacy joins occupy the earliest slots that have no slot doc.
    let next = 1;
    for (const j of joins.filter((x) => !x.teamId && !x.slotNumbers).sort((a, b) => new Date(a.joinedAt) - new Date(b.joinedAt))) {
      while (next <= max && bySlot.has(next)) next++;
      if (next > max) break;
      bySlot.set(next, {
        slot: next, userId: j.userId, teamId: null,
        inGameName: j.inGameName || '', _legacy: true,
      });
      next++;
    }
    const slots = [];
    for (let n = 1; n <= max; n++) {
      const s = bySlot.get(n);
      const u = s ? userById.get(String(s.userId)) : null;
      slots.push({
        slot: n,
        taken: !!s,
        in_game_name: s ? (s.inGameName || (u && u.username) || 'Taken') : null,
        team_id: s ? (s.teamId || null) : null,
      });
    }
    return { slots, team_size: teamSize, max_players: max };
  }

  // One transaction reserves every chosen slot, debits the total (entry fee x
  // team size), records one walletTx and increments joinedCount by team size.
  // If any slot was taken meanwhile, nothing is charged and SLOT_TAKEN is thrown
  // with the freshest slot map so the client can refresh the grid.
  async joinTournamentSlots(tid, uid, slots, teamSize) {
    const input = Array.isArray(slots) ? slots : [];
    if (!input.length) throw new RepoError('NO_SLOTS', 'Select at least one slot.', 400);
    const team = Number(teamSize || 1);
    if (![1, 2, 4].includes(team)) throw new RepoError('INVALID_TEAM_SIZE', 'Invalid team size.', 400);
    if (input.length !== team) throw new RepoError('SLOT_COUNT', `Select exactly ${team} slot${team > 1 ? 's' : ''}.`, 400);
    const picked = input.map((s) => ({
      slot: Number(s && (s.slot !== undefined ? s.slot : s.number)),
      inGameName: String((s && (s.inGameName || s.in_game_name)) || '').trim(),
    }));
    const nums = picked.map((p) => p.slot);
    if (nums.some((n) => !Number.isInteger(n) || n < 1)) {
      throw new RepoError('INVALID_SLOT', 'Choose valid slot numbers.', 400);
    }
    if (new Set(nums).size !== nums.length) throw new RepoError('DUPLICATE_SLOT', 'A slot can be chosen only once.', 400);
    if (picked.some((p) => !p.inGameName)) throw new RepoError('MISSING_IGN', 'Enter an in-game name for every slot.', 400);
    const names = picked.map((p) => p.inGameName.toLowerCase());
    if (new Set(names).size !== names.length) throw new RepoError('DUPLICATE_IGN', 'In-game names must be unique within a match.', 409);

    const result = await this.db.runTransaction(async (tx) => {
      const [user, tournament, existing, slotDocs, joins] = [
        await tx.get(COLL.users, uid),
        await tx.get(COLL.tournaments, tid),
        await tx.get(COLL.joins, String(tid) + '_' + String(uid)),
        await tx.query(COLL.slots, {
          where: [{ field: 'tournamentId', op: '==', value: String(tid) }], limit: 1000,
        }),
        await tx.query(COLL.joins, {
          where: [{ field: 'tournamentId', op: '==', value: String(tid) }], limit: 500,
        }),
      ];
      if (!user) throw new RepoError('USER_NOT_FOUND', 'User not found', 404);
      if (user.status === 'locked') throw new RepoError('ACCOUNT_LOCKED', 'This account is locked.', 403);
      if (user.banned) throw new RepoError('BANNED', 'You are banned and cannot join.', 403);
      if (!tournament) throw new RepoError('NOT_FOUND', 'Match not found', 404);
      if (tournament.status !== 'upcoming') throw new RepoError('NOT_UPCOMING', 'Not upcoming', 400);
      if (effectiveStatus(tournament) !== 'upcoming') throw new RepoError('MATCH_STARTED', 'Joining closed at match start.', 400);
      const deadline = tournament.registrationDeadline ? new Date(tournament.registrationDeadline).getTime() : NaN;
      if (!isNaN(deadline) && deadline <= Date.now()) throw new RepoError('REGISTRATION_CLOSED', 'Registration closed.', 400);
      if (existing) throw new RepoError('ALREADY_JOINED', 'Your team already joined this match.', 409);
      if (Number(tournament.teamSize || 1) !== team) throw new RepoError('TEAM_MISMATCH', 'Team size does not match this match.', 400);
      const max = Number(tournament.maxPlayers || 0);
      if (nums.some((n) => n > max)) throw new RepoError('INVALID_SLOT', 'Slot number is outside this match.', 400);

      const taken = new Map(slotDocs.map((s) => [Number(s.slot), s]));
      // Legacy joins are not persisted as slot docs, so account for them.
      let free = 1;
      for (const j of joins.filter((x) => !x.teamId && !x.slotNumbers).sort((a, b) => new Date(a.joinedAt) - new Date(b.joinedAt))) {
        while (free <= max && taken.has(free)) free++;
        if (free <= max) taken.set(free, { slot: free, _legacy: true });
        free++;
      }
      const conflicts = nums.filter((n) => taken.has(n));
      if (conflicts.length) {
        const err = new RepoError('SLOT_TAKEN', 'Some slots were just taken. Review the grid and pick again.', 409);
        err.extra = { slots: conflicts, slot_map: await this.slotMap(tid) };
        throw err;
      }
      // In-game names must be unique across the whole match.
      const used = new Set();
      for (const j of joins) {
        for (const n of (Array.isArray(j.inGameNames) ? j.inGameNames : [j.inGameName])) {
          if (n) used.add(String(n).toLowerCase());
        }
      }
      for (const s of slotDocs) if (s.inGameName) used.add(String(s.inGameName).toLowerCase());
      if (names.some((n) => used.has(n))) {
        throw new RepoError('IGN_TAKEN', 'An in-game name is already used in this match.', 409);
      }

      const fee = asCoin(tournament.entryFee, 'Entry fee', { min: 0 }) * team;
      const balance = Number(user.walletBalance || 0);
      if (!Number.isInteger(balance)) throw new RepoError('INVALID_BALANCE', 'Wallet balance is invalid.', 500);
      if (balance < fee) {
        const err = new RepoError('INSUFFICIENT', 'Insufficient wallet. Add Money via UPI.', 402);
        err.extra = { required: fee, balance, shortfall: fee - balance };
        throw err;
      }
      const newBalance = balance - fee;
      const joinId = String(tid) + '_' + String(uid);
      const teamId = String(tid) + '_team_' + String(uid);
      const entryTxId = `entry_${tid}_${uid}`;
      const now = new Date();

      picked.forEach((p) => {
        tx.create(COLL.slots, `${tid}_slot_${p.slot}`, {
          tournamentId: String(tid), slot: p.slot, userId: String(uid), teamId,
          inGameName: p.inGameName, takenAt: now,
        });
      });
      tx.create(COLL.joins, joinId, {
        tournamentId: String(tid), userId: String(uid), teamId, teamSize: team,
        isPayer: true, slotNumbers: nums, inGameNames: picked.map((p) => p.inGameName),
        inGameName: picked[0].inGameName, joinedAt: now,
        kills: 0, rank: null, killsReward: 0, killReward: 0, positionReward: 0,
        winnings: 0, paid: false, entryPaid: true, paidAmount: fee, entryFee: fee,
        entryTransactionId: entryTxId, refunded: false, refundId: null, status: 'joined',
      });
      tx.update(COLL.tournaments, tid, { joinedCount: Number(tournament.joinedCount || 0) + team });
      tx.update(COLL.users, uid, { walletBalance: newBalance });
      tx.create(COLL.walletTx, entryTxId, walletTxFields({
        id: entryTxId, userId: uid, amount: -fee, type: 'debit', status: 'success',
        method: 'entry_fee', tournamentId: tid, now, previousBalance: balance, newBalance,
        initiator: `user:${uid}`, idempotencyKey: entryTxId,
      }));
      return { balance: newBalance, entry_fee: fee, join_id: joinId, team_id: teamId, slots: nums };
    });
    return result;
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
    const coins = asCoin(amount, 'Add money amount', { min: 1, required: true });
    const orderId = 'RP' + Date.now() + Math.floor(Math.random() * 1000);
    await this.db.create(COLL.walletTx, orderId, {
      userId: String(uid),
      amount: coins,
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
  async creditOrder(orderId, { utr, source } = {}) {
    return this.db.runTransaction(async (tx) => {
      const order = await tx.get(COLL.walletTx, orderId);
      if (!order) throw new RepoError('ORDER_NOT_FOUND', 'Order not found', 404);
      if (order.status === 'success') return { already: true, amount: Number(order.amount || 0) };

      const user = await tx.get(COLL.users, order.userId);
      if (!user) throw new RepoError('USER_NOT_FOUND', 'User not found', 404);

      if (utr) {
        const used = await tx.get(COLL.utrIndex, utr);
        if (used && used.txId !== orderId) throw new RepoError('UTR_USED', 'This UTR already used. Each payment has unique UTR.', 409);
      }

      const amount = asCoin(order.amount, 'Order amount', { min: 1, required: true });
      const before = Number(user.walletBalance || 0);
      if (!Number.isInteger(before)) throw new RepoError('INVALID_BALANCE', 'Wallet balance is invalid. Contact support.', 500);
      const after = before + amount;
      const now = new Date();
      const patch = {
        status: 'success',
        transactionId: orderId,
        previousBalance: before,
        newBalance: after,
        initiator: `system:${source || 'payment_verification'}`,
        idempotencyKey: `order_${orderId}`,
        completedAt: now,
      };
      if (utr) patch.utr = utr;
      if (source) patch.verifiedBy = source;

      tx.update(COLL.walletTx, orderId, patch);
      tx.update(COLL.users, order.userId, { walletBalance: after });
      if (utr) tx.create(COLL.utrIndex, utr, { txId: orderId });

      return { credited: true, amount };
    });
  }

  // Admin-only wallet adjustment. requestId makes retries idempotent: the
  // ledger doc id is fixed, so a duplicate submission returns already:true.
  async adjustWallet(uid, amount, reason, requestId, adminUsername) {
    const raw = typeof amount === 'number' ? amount : Number(String(amount == null ? '' : amount).trim());
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw === 0) {
      throw new RepoError('INVALID_AMOUNT', 'Enter a non-zero whole-coin adjustment amount.', 400);
    }
    const amt = raw;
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
      if (!Number.isInteger(balance)) throw new RepoError('INVALID_BALANCE', 'Wallet balance is invalid. Contact support.', 500);
      const next = balance + amt;
      if (next < 0) {
        throw new RepoError('INSUFFICIENT_BALANCE', 'That debit is larger than the player balance.', 400);
      }
      const now = new Date();
      tx.update(COLL.users, String(uid), { walletBalance: next });
      tx.create(COLL.walletTx, txId, walletTxFields({
        id: txId, userId: uid, amount: amt, type: amt > 0 ? 'credit' : 'debit',
        status: 'success', method: 'manual_adjustment', reason: text,
        adminUsername: adminUsername || 'admin', now, previousBalance: balance, newBalance: next,
        initiator: `admin:${adminUsername || 'admin'}`, idempotencyKey: txId, extra: { requestId: reqId },
      }));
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

  async pendingPaymentOrders(userId = null) {
    const where = [{ field: 'status', op: '==', value: 'pending' }];
    if (userId) where.push({ field: 'userId', op: '==', value: String(userId) });
    const rows = await this.db.query(COLL.payments, {
      where, orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 50,
    });
    return rows.map((p) => ({
      order_id: p.id,
      user_id: p.userId,
      amount: Number(p.amount || 0),
      status: p.status,
      created_at: fmtDate(p.createdAt),
    }));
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

  // ---------------------------------------------------------------- payments
  paymentDto(p, user = null) {
    if (!p) return null;
    return {
      id: p.id,
      order_id: p.id,
      user_id: p.userId,
      username: !user ? 'Deleted user' : (user.banned ? 'Banned' : (user.username || 'Player')),
      phone: user && !user.banned ? maskPhone(user.phone) : '',
      in_game_name: p.inGameName || '',
      amount: Number(p.amount || 0),
      status: p.status || 'created',
      provider_order_id: p.providerOrderId || null,
      provider_reference: p.providerReference || null,
      payment_url: p.paymentUrl || null,
      mode: p.mode || null,
      created_at: fmtDate(p.createdAt),
      updated_at: fmtDate(p.updatedAt || p.createdAt),
      expires_at: fmtDate(p.expiresAt),
      credited_at: fmtDate(p.creditedAt),
      failure_reason: p.failureReason || null,
      review_reason: p.reviewReason || null,
    };
  }

  async createPaymentOrder(order) {
    const id = String(order.id || '').trim();
    if (!id || !order.userId) throw new RepoError('INVALID_ORDER', 'Invalid payment order.', 400);
    if (await this.db.get(COLL.payments, id)) throw new RepoError('ORDER_EXISTS', 'Order already exists.', 409);
    const now = new Date();
    const doc = {
      userId: String(order.userId),
      amount: asCoin(order.amount, 'Top-up amount', { min: 1, required: true }),
      status: 'created',
      providerOrderId: order.providerOrderId || null,
      providerReference: null,
      paymentUrl: order.paymentUrl || null,
      mode: order.mode || null,
      requestId: order.requestId || null,
      createdAt: now,
      updatedAt: now,
      expiresAt: order.expiresAt ? new Date(order.expiresAt) : null,
    };
    await this.db.create(COLL.payments, id, doc);
    return this.paymentDto(Object.assign({ id }, doc));
  }

  async getPayment(id) {
    const p = await this.db.get(COLL.payments, id);
    return p ? this.paymentDto(p) : null;
  }

  async getPaymentDoc(id) {
    return this.db.get(COLL.payments, id);
  }

  async findPaymentByRequest(userId, requestId) {
    if (!requestId) return null;
    const rows = await this.db.query(COLL.payments, {
      where: [
        { field: 'userId', op: '==', value: String(userId) },
        { field: 'requestId', op: '==', value: String(requestId) },
      ],
      limit: 1,
    });
    return rows[0] || null;
  }

  async updatePaymentProvider(id, patch) {
    const clean = {};
    for (const key of ['providerOrderId', 'providerReference', 'paymentUrl', 'mode', 'status', 'failureReason', 'reviewReason']) {
      if (patch && patch[key] !== undefined) clean[key] = patch[key];
    }
    clean.updatedAt = new Date();
    await this.db.update(COLL.payments, id, clean);
    return this.getPayment(id);
  }

  async cancelPayment(id, userId) {
    const p = await this.db.get(COLL.payments, id);
    if (!p) throw new RepoError('ORDER_NOT_FOUND', 'Payment order not found.', 404);
    if (userId && String(p.userId) !== String(userId)) throw new RepoError('ORDER_NOT_FOUND', 'Payment order not found.', 404);
    if (p.status === 'credited') throw new RepoError('ORDER_CREDITED', 'This payment is already credited and cannot be cancelled.', 409);
    if (p.status === 'cancelled') return this.paymentDto(p);
    await this.db.update(COLL.payments, id, {
      status: 'cancelled',
      failureReason: 'cancelled_by_user',
      updatedAt: new Date(),
    });
    return this.getPayment(id);
  }

  async listPayments({ status, userId, search, from, to, page = 0, limit = 20 } = {}) {
    const per = Math.min(Math.max(Number(limit) || 20, 1), 20);
    const p = Math.max(Number(page) || 0, 0);
    let allowedUsers = null;
    const q = String(search || '').trim();
    if (q) {
      const matches = await this.adminUserSuggest(q, { limit: 100 });
      allowedUsers = new Set(matches.items.map((u) => String(u.id)));
    }
    const rows = await this.db.query(COLL.payments, {
      orderBy: [{ field: 'createdAt', dir: 'desc' }],
      limit: 500,
    });
    const fromMs = from ? new Date(from).getTime() : NaN;
    const toMs = to ? new Date(to).getTime() + 86400000 : NaN;
    const filtered = rows
      .filter((r) => !status || String(r.status || '') === String(status))
      .filter((r) => !userId || String(r.userId || '') === String(userId))
      .filter((r) => !allowedUsers || allowedUsers.has(String(r.userId)))
      .filter((r) => {
        if (!isNaN(fromMs) && new Date(r.createdAt).getTime() < fromMs) return false;
        if (!isNaN(toMs) && new Date(r.createdAt).getTime() > toMs) return false;
        return true;
      });
    const pageRows = filtered.slice(p * per, p * per + per);
    const users = await this.db.getMany(COLL.users, pageRows.map((r) => r.userId));
    const byId = new Map(users.map((u) => [String(u.id), u]));
    return {
      items: pageRows.map((r) => this.paymentDto(r, byId.get(String(r.userId)) || null)),
      page: p,
      limit: per,
      total: filtered.length,
    };
  }

  async getPaymentDetails(id) {
    const p = await this.db.get(COLL.payments, id);
    if (!p) throw new RepoError('ORDER_NOT_FOUND', 'Payment not found', 404);
    const user = await this.db.get(COLL.users, p.userId);
    const dto = this.paymentDto(p, user || null);
    dto.phone_full = user && !user.banned ? (user.phone || '') : '';
    dto.player_short_id = shortId(p.userId);
    return dto;
  }

  // Single transaction: repeated webhooks, status checks and parallel calls
  // can never credit the same order twice.
  async creditPayment(id, { providerReference, source, allowFlagged = false } = {}) {
    return this.db.runTransaction(async (tx) => {
      const payment = await tx.get(COLL.payments, id);
      if (!payment) throw new RepoError('ORDER_NOT_FOUND', 'Payment order not found.', 404);
      if (payment.status === 'credited') {
        return { already: true, amount: Number(payment.amount || 0), balance: (await tx.get(COLL.users, payment.userId)) ? Number((await tx.get(COLL.users, payment.userId)).walletBalance || 0) : 0 };
      }
      const creditable = ['created', 'pending', 'verified'].includes(payment.status) ||
        (allowFlagged && payment.status === 'flagged');
      if (!creditable) {
        throw new RepoError('ORDER_NOT_CREDITABLE', 'This order cannot be credited.', 409);
      }
      const user = await tx.get(COLL.users, payment.userId);
      if (!user) throw new RepoError('USER_NOT_FOUND', 'Player not found.', 404);
      const amount = asCoin(payment.amount, 'Top-up amount', { min: 1, required: true });
      const before = Number(user.walletBalance || 0);
      if (!Number.isInteger(before)) throw new RepoError('INVALID_BALANCE', 'Wallet balance is invalid.', 500);
      const after = before + amount;
      const now = new Date();
      tx.update(COLL.users, payment.userId, { walletBalance: after });
      tx.create(COLL.walletTx, `deposit_${id}`, walletTxFields({
        id: `deposit_${id}`, userId: payment.userId, amount, type: 'credit', status: 'success',
        method: 'deposit', tournamentId: undefined, now,
        previousBalance: before, newBalance: after,
        initiator: `system:${source || 'payment_verification'}`,
        idempotencyKey: `deposit_${id}`,
        extra: { reference: id, paymentId: id },
      }));
      tx.update(COLL.payments, id, {
        status: 'credited',
        creditedAt: now,
        updatedAt: now,
        providerReference: providerReference || payment.providerReference || null,
      });
      return { already: false, amount, balance: after };
    });
  }

  // ------------------------------------------------------------- withdrawals
  async requestWithdraw(uid, amount, upiId) {
    const amt = asCoin(amount, 'Withdrawal amount', { min: 1, required: true });
    return this.db.runTransaction(async (tx) => {
      const user = await tx.get(COLL.users, uid);
      if (!user) throw new RepoError('USER_NOT_FOUND', 'User not found', 404);
      if (user.status === 'locked') throw new RepoError('ACCOUNT_LOCKED', 'This account is locked. Withdrawals are blocked.', 403);
      const balance = Number(user.walletBalance || 0);
      if (!Number.isInteger(balance)) throw new RepoError('INVALID_BALANCE', 'Wallet balance is invalid. Contact support.', 500);
      if (balance < amt) throw new RepoError('INSUFFICIENT', 'Insufficient balance', 400);

      const createdAt = new Date();
      const withdrawId = this.db.genId();
      const txId = `withdraw_hold_${withdrawId}`;
      tx.create(COLL.withdraws, withdrawId, {
        userId: String(uid),
        amount: amt,
        upiId: upiId || '',
        status: 'pending',
        adminTxnId: '',
        adminNote: '',
        transactionId: txId,
        createdAt,
      });
      const after = balance - amt;
      tx.update(COLL.users, uid, { walletBalance: after });
      tx.create(COLL.walletTx, txId, walletTxFields({
        id: txId, userId: uid, amount: -amt, type: 'debit', status: 'success',
        method: 'withdraw_request', now: createdAt, previousBalance: balance, newBalance: after,
        initiator: `user:${uid}`, idempotencyKey: txId, extra: { withdrawId },
      }));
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
  async withdrawAction(id, status, adminTxnId, adminNote, adminUsername) {
    if (!['approved', 'rejected'].includes(status)) {
      throw new RepoError('INVALID_STATUS', 'Unknown withdrawal action.', 400);
    }
    return this.db.runTransaction(async (tx) => {
      const w = await tx.get(COLL.withdraws, id);
      if (!w) throw new RepoError('NOT_FOUND', 'Not found', 404);
      if (w.status !== 'pending') {
        return { already: true, status: w.status, userId: String(w.userId || ''), amount: Number(w.amount || 0), withdrawId: String(id) };
      }

      const now = new Date();
      let user = null;
      if (status === 'rejected') {
        user = await tx.get(COLL.users, w.userId);
      }
      if (status === 'rejected' && user) {
        const amount = asCoin(w.amount, 'Withdrawal amount', { min: 1, required: true });
        const before = Number(user.walletBalance || 0);
        const after = before + amount;
        const refundTxId = `withdraw_refund_${id}`;
        const existingRefund = await tx.get(COLL.walletTx, refundTxId);
        tx.update(COLL.users, w.userId, { walletBalance: after });
        if (!existingRefund) {
          tx.create(COLL.walletTx, refundTxId, walletTxFields({
            id: refundTxId, userId: w.userId, amount, type: 'credit', status: 'success',
            method: 'withdraw_refund', now, previousBalance: before, newBalance: after,
            initiator: `admin:${adminUsername || 'admin'}`, idempotencyKey: refundTxId,
            adminUsername: adminUsername || undefined, extra: { withdrawId: id },
          }));
        }
      }

      tx.update(COLL.withdraws, id, {
        status,
        adminTxnId: adminTxnId || '',
        adminNote: adminNote || (status === 'rejected' ? 'Rejected' : 'Paid'),
        processedAt: now,
        processedBy: adminUsername || null,
      });
      return { success: true, already: false, status, userId: String(w.userId || ''), amount: Number(w.amount || 0), withdrawId: String(id) };
    });
  }

  // ------------------------------------------------------------------ admin
  async backfillUserSearchFields() {
    const rows = await this.db.query(COLL.users, { limit: 1000 });
    let updated = 0;
    for (const u of rows) {
      const patch = {};
      if (u.username && u.usernameLower !== String(u.username).toLowerCase()) {
        patch.usernameLower = String(u.username).toLowerCase();
      }
      if (u.email && u.emailLower !== String(u.email).toLowerCase()) {
        patch.emailLower = String(u.email).toLowerCase();
      }
      if (Object.keys(patch).length) {
        await this.db.set(COLL.users, u.id, patch, { merge: true });
        updated++;
      }
    }
    return { scanned: rows.length, updated };
  }

  async adminUserSuggest(query, { limit = 10 } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const per = Math.min(Math.max(Number(limit) || 10, 1), 10);
    if (!q) return { items: [], total: 0, query: q };
    const ceiling = q + '\uffff';
    const queries = [
      this.db.query(COLL.users, {
        where: [{ field: 'usernameLower', op: '>=', value: q }, { field: 'usernameLower', op: '<=', value: ceiling }],
        limit: per,
      }),
      this.db.query(COLL.users, {
        where: [{ field: 'phone', op: '>=', value: q }, { field: 'phone', op: '<=', value: ceiling }],
        limit: per,
      }),
      this.db.query(COLL.users, {
        where: [{ field: 'emailLower', op: '>=', value: q }, { field: 'emailLower', op: '<=', value: ceiling }],
        limit: per,
      }),
    ];
    const groups = await Promise.all(queries);
    const found = new Map();
    groups.forEach((rows) => rows.forEach((u) => found.set(String(u.id), u)));
    const items = [...found.values()].slice(0, per).map((u) => ({
      id: u.id,
      username: u.username || 'Player',
      phone: u.phone || '',
      email: u.email || '',
    }));
    return { items, total: items.length, query: q };
  }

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

  // Minimal, privacy-safe player lookup for the notification picker. Uses
  // indexed exact lookups and Firestore-compatible prefix ranges so the whole
  // user collection is never read into the browser.
  async searchPlayers(query, { limit = 20 } = {}) {
    const q = String(query || '').trim();
    const per = Math.min(Math.max(Number(limit) || 20, 1), 50);
    if (q.length < 2) return { items: [], total: 0, query: q };

    const found = new Map();
    const add = (u) => {
      if (!u) return;
      found.set(String(u.id), u);
    };
    add(await this.db.get(COLL.users, q));
    const phoneIdx = await this.db.get(COLL.phoneIndex, q);
    if (phoneIdx) add(await this.db.get(COLL.users, phoneIdx.uid));
    const byNameIndex = await this.db.get(COLL.usernameIndex, q.toLowerCase());
    if (byNameIndex) add(await this.db.get(COLL.users, byNameIndex.uid));

    const variants = [...new Set([
      q,
      q.toLowerCase(),
      q.toUpperCase(),
      q.charAt(0).toUpperCase() + q.slice(1).toLowerCase(),
    ])].filter(Boolean);
    const nameQueries = variants.map((variant) => this.db.query(COLL.users, {
      where: [
        { field: 'username', op: '>=', value: variant },
        { field: 'username', op: '<=', value: variant + '\uffff' },
      ],
      orderBy: [{ field: 'username', dir: 'asc' }],
      limit: per,
    }));
    const [nameRows, byPhone] = await Promise.all([
      Promise.all(nameQueries),
      this.db.query(COLL.users, {
        where: [
          { field: 'phone', op: '>=', value: q },
          { field: 'phone', op: '<=', value: q + '\uffff' },
        ],
        orderBy: [{ field: 'phone', dir: 'asc' }],
        limit: per,
      }),
    ]);
    nameRows.forEach((rows) => rows.forEach(add));
    byPhone.forEach(add);

    const items = [...found.values()].slice(0, per).map((u) => ({
      id: String(u.id),
      short_id: shortId(u.id),
      username: u.username || 'Player',
      phone_hint: u.phone ? '••••' + String(u.phone).slice(-4) : '',
    }));
    return { items, total: items.length, query: q };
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
    let topups = {
      total: 0,
      count: 0,
      last: null,
      adminCredited: { total: 0, count: 0 },
      error: null,
    };
    try {
      const base = [
        { field: 'userId', op: '==', value: String(uid) },
        { field: 'type', op: '==', value: 'credit' },
        { field: 'status', op: '==', value: 'success' },
      ];
      const topupWhere = base.concat([{ field: 'method', op: 'in', value: [...TOPUP_METHODS] }]);
      const adminWhere = base.concat([{ field: 'method', op: 'in', value: [...ADMIN_CREDIT_METHODS] }]);
      const [total, count, lastRows, adminTotal, adminCount] = await Promise.all([
        this.db.sum(COLL.walletTx, 'amount', topupWhere),
        this.db.count(COLL.walletTx, topupWhere),
        this.db.query(COLL.walletTx, {
          where: topupWhere, orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 1,
        }),
        this.db.sum(COLL.walletTx, 'amount', adminWhere),
        this.db.count(COLL.walletTx, adminWhere),
      ]);
      const last = lastRows[0];
      topups = {
        total: Number(total || 0),
        count: Number(count || 0),
        last: last ? { date: fmtDate(last.createdAt), amount: Number(last.amount || 0), reference: last.reference || last.id } : null,
        adminCredited: { total: Number(adminTotal || 0), count: Number(adminCount || 0) },
        error: null,
      };
    } catch (_) {
      topups.error = 'Could not load top-up totals. Try again.';
    }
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
      topups,
    };
  }

  async adminUserPage(uid, kind, { page = 0, limit = 20 } = {}) {
    const per = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const p = Math.max(Number(page) || 0, 0);
    const where = [{ field: 'userId', op: '==', value: String(uid) }];
    const topupWhere = where.concat([
      { field: 'type', op: '==', value: 'credit' },
      { field: 'status', op: '==', value: 'success' },
      { field: 'method', op: 'in', value: [...TOPUP_METHODS] },
    ]);
    const spec = {
      tx: { col: COLL.walletTx, where, order: 'createdAt', map: (r) => this.walletTxDto(r) },
      topups: { col: COLL.walletTx, where: topupWhere, order: 'createdAt', map: (r) => this.walletTxDto(r) },
      matches: { col: COLL.joins, where, order: 'joinedAt', map: (r) => this.joinDto(r) },
      withdraws: { col: COLL.withdraws, where, order: 'createdAt', map: (r) => this.withdrawDto(r) },
    }[kind];
    if (!spec) throw new RepoError('INVALID_KIND', 'Unknown history type', 400);
    const [rows, total] = await Promise.all([
      this.db.query(spec.col, {
        where: spec.where, orderBy: [{ field: spec.order, dir: 'desc' }], offset: p * per, limit: per,
      }),
      this.db.count(spec.col, spec.where),
    ]);
    let items = rows.map(spec.map);
    if (kind === 'topups') {
      const users = await this.db.getMany(COLL.users, [...new Set(rows.map((r) => r.userId))]);
      const byId = new Map(users.map((u) => [String(u.id), u]));
      items = rows.map((r) => {
        const dto = this.walletTxDto(r);
        const u = byId.get(String(r.userId));
        dto.username = u ? (u.username || 'Player') : 'Deleted user';
        dto.phone = u ? maskPhone(u.phone) : '';
        dto.in_game_name = r.inGameName || '';
        return dto;
      });
    }
    return { items, page: p, limit: per, total };
  }

  // A ban removes the player's gameplay and wallet activity. Payment orders are
  // deliberately kept for reconciliation and are shown as "Banned" instead of a
  // name. The user document stays as a minimal banned stub so ids never change.
  async purgeUserData(uid) {
    const where = [{ field: 'userId', op: '==', value: String(uid) }];
    const cols = [COLL.joins, COLL.walletTx, COLL.withdraws, COLL.otps,
      COLL.otpCodes, COLL.resetTokens, COLL.refunds, COLL.bankSms];
    const removed = {};
    const joins = await this.db.query(COLL.joins, { where, limit: 500 });
    const slotIds = [];
    for (const j of joins) {
      if (Array.isArray(j.slotNumbers)) {
        for (const n of j.slotNumbers) slotIds.push(`${j.tournamentId}_slot_${n}`);
      }
    }
    for (const col of cols) {
      const rows = await this.db.query(col, { where, limit: 500 });
      if (rows.length) { await this.db.deleteMany(col, rows.map((r) => r.id)); }
      removed[col] = rows.length;
    }
    if (slotIds.length) await this.db.deleteMany(COLL.slots, [...new Set(slotIds)]);
    const notes = await this.db.query(COLL.notifications, {
      where: [{ field: 'targetUserId', op: '==', value: String(uid) }], limit: 500,
    });
    if (notes.length) await this.db.deleteMany(COLL.notifications, notes.map((n) => n.id));
    removed.notifications = notes.length;
    removed.slots = slotIds.length;
    await this.db.update(COLL.users, uid, { fcmTokens: [], emailVerifiedAt: null });
    this._clearContentCache();
    this._statsCache = null;
    return removed;
  }

  async setBan(uid, banned, reason) {
    const user = await this.db.get(COLL.users, uid);
    if (!user) throw new RepoError('NOT_FOUND', 'Not found', 404);
    await this.db.update(COLL.users, uid, {
      banned: !!banned,
      banReason: banned ? (reason || 'Violation of fair play') : '',
    });
    if (banned) await this.purgeUserData(uid);
  }

  // Aggregates, cached 60s. No counter document is used.
  async getFinanceOverrides() {
    const rows = await this.db.query(COLL.financeOverrides, { limit: 20 });
    const map = {};
    for (const row of rows) map[String(row.key)] = row;
    return map;
  }

  async setFinanceOverride(key, amount, reason, adminUsername) {
    const allowed = ['entry', 'payouts', 'refunds', 'profit'];
    const k = String(key || '');
    if (!allowed.includes(k)) throw new RepoError('INVALID_KEY', 'Unknown finance box.', 400);
    if (!Number.isInteger(Number(amount))) throw new RepoError('INVALID_AMOUNT', 'Enter a whole coin amount.', 400);
    const value = Number(amount);
    const text = String(reason || '').trim();
    if (text.length < 3) throw new RepoError('REASON_REQUIRED', 'A reason is required.', 400);
    const doc = {
      key: k,
      amount: value,
      reason: text,
      adminUsername: adminUsername || 'admin',
      updatedAt: new Date(),
    };
    await this.db.set(COLL.financeOverrides, k, doc);
    await this.audit(adminUsername, 'finance_override', 'finance', k, { amount: value, reason: text });
    this._statsCache = null;
    return doc;
  }

  async financeDetail(key) {
    const allowed = ['entry', 'payouts', 'refunds', 'profit'];
    const k = String(key || '');
    if (!allowed.includes(k)) throw new RepoError('INVALID_KEY', 'Unknown finance box.', 400);
    const [tx, withdraws, refunds, overrides] = await Promise.all([
      this.db.query(COLL.walletTx, { orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 500 }),
      this.db.query(COLL.withdraws, { orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 500 }),
      this.db.query(COLL.refunds, { orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 500 }),
      this.getFinanceOverrides(),
    ]);
    const ids = [...new Set([
      ...tx.map((r) => r.userId), ...withdraws.map((w) => w.userId), ...refunds.map((r) => r.userId),
    ].filter(Boolean))];
    const users = await this.db.getMany(COLL.users, ids);
    const name = new Map(users.map((u) => [String(u.id), u.username || 'Player']));
    let items = [];
    if (k === 'entry') {
      items = tx.filter((r) => r.type === 'debit' && r.method === 'entry_fee').map((r) => ({
        user: name.get(String(r.userId)) || 'Player',
        amount: Math.abs(Number(r.amount || 0)),
        type: 'Entry fee', date: fmtDate(r.createdAt), reference: r.transactionId || r.id,
      }));
    } else if (k === 'payouts') {
      items = [
        ...tx.filter((r) => r.type === 'credit' && r.method === 'match_winnings').map((r) => ({
          user: name.get(String(r.userId)) || 'Player',
          amount: Number(r.amount || 0), type: 'Match winnings',
          date: fmtDate(r.createdAt), reference: r.transactionId || r.id,
        })),
        ...withdraws.filter((w) => String(w.status || '') === 'approved').map((w) => ({
          user: name.get(String(w.userId)) || 'Player',
          amount: Number(w.amount || 0), type: 'Withdrawal',
          date: fmtDate(w.processedAt || w.createdAt), reference: w.adminTxnId || w.id,
        })),
      ];
    } else if (k === 'refunds') {
      items = [
        ...tx.filter((r) => r.type === 'credit' && ['match_cancelled_refund', 'manual_refund'].includes(r.method)).map((r) => ({
          user: name.get(String(r.userId)) || 'Player',
          amount: Number(r.amount || 0),
          type: r.method === 'manual_refund' ? 'Manual refund' : 'Automatic refund',
          date: fmtDate(r.createdAt), reference: r.transactionId || r.id,
        })),
        ...refunds.map((r) => ({
          user: name.get(String(r.userId)) || 'Player',
          amount: Number(r.amount || 0),
          type: String(r.type || 'manual') === 'automatic' ? 'Automatic refund' : 'Manual refund',
          date: fmtDate(r.createdAt), reference: r.id,
          note: r.reason || '',
        })),
      ];
    } else {
      const entry = tx.filter((r) => r.type === 'debit' && r.method === 'entry_fee')
        .reduce((a, r) => a + Math.abs(Number(r.amount || 0)), 0);
      const payouts = tx.filter((r) => r.type === 'credit' && r.method === 'match_winnings')
        .reduce((a, r) => a + Number(r.amount || 0), 0) +
        withdraws.filter((w) => String(w.status || '') === 'approved').reduce((a, w) => a + Number(w.amount || 0), 0);
      const refundsTotal = tx.filter((r) => r.type === 'credit' && ['match_cancelled_refund', 'manual_refund'].includes(r.method))
        .reduce((a, r) => a + Number(r.amount || 0), 0);
      items = [
        { user: 'Total entry', amount: entry, type: 'Income', date: '', reference: '' },
        { user: 'Payouts / withdrawals', amount: payouts, type: 'Outgoing', date: '', reference: '' },
        { user: 'Refunds', amount: refundsTotal, type: 'Outgoing', date: '', reference: '' },
        { user: 'Profit', amount: entry - payouts - refundsTotal, type: 'Net', date: '', reference: '' },
      ];
    }
    items.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const total = items.reduce((sum, item) => sum + (k === 'profit' ? (item.type === 'Net' ? Number(item.amount || 0) : 0) : Number(item.amount || 0)), 0);
    const override = overrides[k] || null;
    return {
      key: k,
      items,
      total,
      override: override ? {
        amount: Number(override.amount || 0),
        reason: override.reason || '',
        admin: override.adminUsername || '',
        updatedAt: fmtDate(override.updatedAt),
      } : null,
    };
  }

  async adminStats() {
    if (this._statsCache && Date.now() - this._statsCache.at < 60000) {
      return this._statsCache.value;
    }
    const liveRows = await this.db.query(COLL.tournaments, {
      where: [{ field: 'status', op: 'in', value: ['upcoming', 'ongoing'] }], limit: 1000,
    });
    const [
      users, tournaments, joins, entryTotal, winningPayouts, approvedWithdrawals,
      entryRefunds, pendingWithdrawals, overrides,
    ] = await Promise.all([
      this.db.count(COLL.users),
      this.db.count(COLL.tournaments),
      this.db.count(COLL.joins),
      this.db.sum(COLL.walletTx, 'amount', [
        { field: 'type', op: '==', value: 'debit' },
        { field: 'method', op: '==', value: 'entry_fee' },
      ]),
      this.db.sum(COLL.walletTx, 'amount', [
        { field: 'type', op: '==', value: 'credit' },
        { field: 'method', op: '==', value: 'match_winnings' },
      ]),
      this.db.sum(COLL.withdraws, 'amount', [{ field: 'status', op: '==', value: 'approved' }]),
      this.db.sum(COLL.walletTx, 'amount', [
        { field: 'type', op: '==', value: 'credit' },
        { field: 'method', op: 'in', value: ['match_cancelled_refund', 'manual_refund'] },
      ]),
      this.db.count(COLL.withdraws, [{ field: 'status', op: '==', value: 'pending' }]),
      this.getFinanceOverrides(),
    ]);
    const liveMatches = liveRows.filter((t) => effectiveStatus(t) === 'ongoing').length;
    const override = (key, fallback) => {
      const row = overrides[key];
      return row && Number.isFinite(Number(row.amount)) ? Number(row.amount) : fallback;
    };
    const rawEntry = Math.abs(Number(entryTotal || 0));
    const rawPayouts = Math.abs(Number(winningPayouts || 0)) + Math.abs(Number(approvedWithdrawals || 0));
    const rawRefunds = Math.abs(Number(entryRefunds || 0));
    const totalEntry = override('entry', rawEntry);
    const totalPayouts = override('payouts', rawPayouts);
    const totalRefunds = override('refunds', rawRefunds);
    const value = {
      users, tournaments, joins, liveMatches, pendingWithdrawals,
      revenue: totalEntry,
      totalEntry,
      totalPayouts,
      totalRefunds,
      profit: override('profit', totalEntry - totalPayouts - totalRefunds),
      rawEntry,
      rawPayouts,
      rawRefunds,
    };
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
        join_id: j.id,
        user_id: j.userId,
        short_id: shortId(j.userId),
        username: u ? (u.username || 'Player') : 'Player',
        phone: u ? (u.phone || '') : '',
        game_id: j.inGameName || '',
        in_game_name: j.inGameName || '',
        in_game_names: Array.isArray(j.inGameNames) && j.inGameNames.length
          ? j.inGameNames : [j.inGameName || ''],
        team_id: j.teamId || null,
        team_size: Number(j.teamSize || 1),
        slot_numbers: Array.isArray(j.slotNumbers) ? j.slotNumbers : [],
        slot_number: Array.isArray(j.slotNumbers) && j.slotNumbers.length ? j.slotNumbers[0] : null,
        joined_at: j.joinedAt || j.createdAt || null,
        is_payer: true,
        kills: Number(j.kills || 0),
        rank: j.rank,
        winnings: Number(j.winnings || 0),
        paid: !!j.paid,
        refunded: !!j.refunded,
      };
    });
  }

  // Debounced username autocomplete for result entry. Only joined players of
  // this match can be selected, so a result can never be assigned to a stranger.
  async searchTournamentPlayers(tid, query) {
    const t = await this.db.get(COLL.tournaments, tid);
    if (!t) throw new RepoError('NOT_FOUND', 'Match not found', 404);
    const joins = await this.db.query(COLL.joins, {
      where: [{ field: 'tournamentId', op: '==', value: String(tid) }],
      orderBy: [{ field: 'joinedAt', dir: 'asc' }],
      limit: 500,
    });
    const users = await this.db.getMany(COLL.users, joins.map((j) => j.userId));
    const byId = new Map(users.map((u) => [String(u.id), u]));
    const q = String(query || '').trim().toLowerCase();
    if (q.length < 2) return { items: [], total: 0, query: q };
    const rows = joins
      .filter((j) => !j.refunded)
      .map((j) => {
        const u = byId.get(String(j.userId));
        return {
          user_id: String(j.userId),
          short_id: shortId(j.userId),
          username: u ? (u.username || 'Player') : 'Player',
          in_game_name: j.inGameName || '',
          joined_at: fmtDate(j.joinedAt),
        };
      })
      .filter((row) => {
        if (!q) return true;
        return row.username.toLowerCase().includes(q) ||
          row.user_id.toLowerCase().includes(q) ||
          row.short_id.toLowerCase().includes(q) ||
          row.in_game_name.toLowerCase().includes(q);
      });
    rows.sort((a, b) => {
      const ax = a.username.toLowerCase() === q ? 0 : 1;
      const bx = b.username.toLowerCase() === q ? 0 : 1;
      if (ax !== bx) return ax - bx;
      const ap = a.username.toLowerCase().startsWith(q) ? 0 : 1;
      const bp = b.username.toLowerCase().startsWith(q) ? 0 : 1;
      if (ap !== bp) return ap - bp;
      return a.username.localeCompare(b.username);
    });
    return { items: rows.slice(0, 20), total: rows.length, query: q };
  }

  // Live pre-match lobby data. Deliberately excludes room credentials, phone
  // numbers and post-match results.
  async getLobby(tid) {
    const t = await this.getTournament(tid);
    if (!t) throw new RepoError('NOT_FOUND', 'Match not found', 404);
    const joins = await this.db.query(COLL.joins, {
      where: [{ field: 'tournamentId', op: '==', value: String(tid) }],
      orderBy: [{ field: 'joinedAt', dir: 'asc' }],
      limit: 500,
    });
    const activeJoins = joins.filter((j) => !j.refunded);
    const users = await this.db.getMany(COLL.users, activeJoins.map((j) => j.userId));
    const byId = new Map(users.map((u) => [String(u.id), u]));
    const players = [];
    activeJoins.forEach((j) => {
      const u = byId.get(String(j.userId));
      const names = Array.isArray(j.inGameNames) && j.inGameNames.length
        ? j.inGameNames : [j.inGameName || ''];
      const nums = Array.isArray(j.slotNumbers) && j.slotNumbers.length
        ? j.slotNumbers : [];
      names.forEach((name, i) => {
        players.push({
          slot: nums[i] != null ? nums[i] : (players.length + 1),
          team_id: j.teamId || null,
          username: u ? (u.username || 'Player') : 'Player',
          game_id: name || '',
          in_game_name: name || '',
          joined_at: fmtDate(j.joinedAt),
        });
      });
    });
    players.sort((a, b) => a.slot - b.slot);
    const total = Math.max(0, Number(t.maxPlayers || 0));
    // minPlayers and slot counts measure slots, not paying accounts.
    const joined = activeJoins.reduce((n, j) => n + (Array.isArray(j.slotNumbers) && j.slotNumbers.length ? j.slotNumbers.length : 1), 0);
    const remaining = Math.max(0, total - joined);
    const status = effectiveStatus(t);
    return {
      id: t.id,
      match_id: t.id,
      match_no: t.matchNo || String(t.id).slice(-6).toUpperCase(),
      title: t.title || '',
      game: t.game || t.gameId || 'Free Fire',
      game_id: t.gameId || null,
      match_type: t.type || t.matchType || 'Solo',
      game_mode: t.type || t.matchType || 'Solo',
      team_size: Number(t.teamSize || 1),
      map: t.map || '',
      status,
      start_time: isoDate(t.startTime),
      match_time: fmtDate(t.startTime),
      registration_deadline: isoDate(t.registrationDeadline),
      entry_fee: Number(t.entryFee || 0),
      prize_pool: Number(t.prizePool || 0),
      per_kill: Number(t.perKill || 0),
      min_players: Number(t.minPlayers || 0),
      max_slots: total,
      slots_total: total,
      joined_count: joined,
      slots: {
        total,
        joined,
        remaining,
        available: remaining,
      },
      available_slots: remaining,
      players,
      joined_players: players,
      instructions: ((t.useDefaultRules === false && String(t.rules || '').trim()) ? String(t.rules || '').trim() : (this._getCachedDefaultMatchRules() || 'Join before the match start time. Room ID and password are released to joined players by the admin before the match begins.')),
      rules: ((t.useDefaultRules === false && String(t.rules || '').trim()) ? String(t.rules || '').trim() : this._getCachedDefaultMatchRules()),
    };
  }

  async createTournament(data, createdBy) {
    const id = this.db.genId();
    let gameTitle = data.game || 'Free Fire';
    let gameId = data.game_id || null;
    let gameDoc = null;
    if (gameId) {
      gameDoc = await this.db.get(COLL.games, gameId);
      if (!gameDoc) throw new RepoError('GAME_NOT_FOUND', 'Select a valid game', 400);
      if (gameDoc.title) gameTitle = gameDoc.title;
    }
    const status = data.status || 'upcoming';
    const entryFee = asCoin(data.entry_fee, 'Entry fee', { min: 0 });
    const prizePool = asCoin(data.prize_pool, 'Prize pool', { min: 0 });
    const perKill = asCoin(data.per_kill, 'Per-kill reward', { min: 0 });
    const slots = data.slots_total === undefined || data.slots_total === null || data.slots_total === ''
      ? 48 : optionalPositiveInt(data.slots_total, 'Total slots');
    const teamRaw = data.team_size !== undefined ? data.team_size : data.teamSize;
    const teamSize = parseTeamSize(teamRaw, slots);
    // Only derive the display type from team size when it was actually supplied;
    // older callers pass match_type directly and must keep working unchanged.
    const typeFromTeam = teamRaw !== undefined && teamRaw !== null && teamRaw !== ''
      ? ({ 1: 'Solo', 2: 'Duo', 4: 'Squad' })[teamSize]
      : null;
    const rawMin = data.min_players !== undefined ? data.min_players : data.minPlayers;
    const minPlayers = rawMin === undefined || rawMin === null || rawMin === '' ? 0 : optionalPositiveInt(rawMin, 'Minimum players');
    const rawPrizes = data.position_prizes !== undefined ? data.position_prizes : data.positionPrizes;
    const positionPrizes = parsePositionPrizes(rawPrizes);
    const deadlineRaw = data.registration_deadline !== undefined ? data.registration_deadline : data.registrationDeadline;
    const registrationDeadline = deadlineRaw ? parseMatchTime(deadlineRaw) : null;
    const explicitUseDefault = (data.use_default_rules !== undefined) ? !!data.use_default_rules
      : (data.useDefaultRules !== undefined ? !!data.useDefaultRules : null);
    const customRules = String(data.rules || '').trim();
    let useDefaultRules = explicitUseDefault === false ? false : true; // global default by default
    if (!useDefaultRules && !customRules) useDefaultRules = true; // no custom text => global default

    await this.db.create(COLL.tournaments, id, {
      title: data.title,
      game: gameTitle,
      gameId,
      matchNo: Math.floor(100000 + Math.random() * 900000),
      type: typeFromTeam || data.match_type || 'Solo',
      teamSize,
      map: data.map || 'Bermuda',
      entryFee,
      prizePool,
      perKill,
      positionPrizes,
      minPlayers,
      registrationDeadline,
      allowTies: !!(data.allow_ties || data.allowTies),
      maxPlayers: slots,
      joinedCount: 0,
      startTime: data.match_time ? parseMatchTime(data.match_time) : new Date(),
      status,
      bannerUrl: data.image_url || null,
      // Default rules are resolved dynamically from global settings so updates
      // apply to all matches using the global template.
      rules: useDefaultRules ? '' : customRules,
      useDefaultRules,
      roomId: data.room_id || '',
      roomPassword: data.room_password || '',
      roomVisible: !!(data.room_id && Number(data.room_visible) === 1),
      resultDeclared: false,
      payoutStatus: PAYOUT_STATUS.NOT_PUBLISHED,
      resultVersion: 0,
      publishedResults: [],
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
      position_prizes: t.positionPrizes || [],
      min_players: t.minPlayers || 0,
      allow_ties: !!t.allowTies,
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
    const nextRoomId = data.room_id !== undefined ? String(data.room_id || '') : String(cur.roomId || '');
    const nextRoomPassword = data.room_password !== undefined ? String(data.room_password || '') : String(cur.roomPassword || '');
    const credsChanged = (data.room_id !== undefined && nextRoomId !== String(cur.roomId || ''))
      || (data.room_password !== undefined && nextRoomPassword !== String(cur.roomPassword || ''));
    if (data.room_id !== undefined && !nextRoomId) roomVisible = false;
    // Corrected credentials must be explicitly released again so joined players get the new IDP.
    if (credsChanged && nextRoomId && nextRoomPassword && data.room_visible === undefined) roomVisible = false;

    let gameId = cur.gameId || null;
    let gameTitle = cur.game || 'Free Fire';
    // Validate the game only when the caller is actually changing it. A status
    // change or a legacy match with a missing gameId must never be blocked.
    const wantsGameChange = data.game_id !== undefined && data.game_id !== null && String(data.game_id).trim() !== '';
    let gameDoc = gameId ? await this.db.get(COLL.games, gameId) : null;
    if (wantsGameChange && String(data.game_id) !== String(cur.gameId || '')) {
      gameDoc = await this.db.get(COLL.games, data.game_id);
      if (!gameDoc) throw new RepoError('GAME_NOT_FOUND', 'Select a valid game', 400);
      gameId = data.game_id;
      gameTitle = gameDoc.title || gameTitle;
    } else if (data.game !== undefined) {
      gameTitle = data.game;
    }

    const nextStatus = data.status || cur.status || 'upcoming';
    const oldStatus = cur.status || 'upcoming';
    const nextOngoingAt = (nextStatus === 'ongoing')
      ? (cur.ongoingAt || new Date())
      : (cur.ongoingAt || null);
    const nextEntryFee = data.entry_fee !== undefined ? asCoin(data.entry_fee, 'Entry fee', { min: 0 }) : Number(cur.entryFee || 0);
    const nextPrizePool = data.prize_pool !== undefined ? asCoin(data.prize_pool, 'Prize pool', { min: 0 }) : Number(cur.prizePool || 0);
    const nextPerKill = data.per_kill !== undefined ? asCoin(data.per_kill, 'Per-kill reward', { min: 0 }) : Number(cur.perKill || 0);
    const nextPositions = (data.position_prizes !== undefined || data.positionPrizes !== undefined)
      ? parsePositionPrizes(data.position_prizes !== undefined ? data.position_prizes : data.positionPrizes)
      : sanitizePositionPrizesForDto(cur);
    const rawMin = data.min_players !== undefined ? data.min_players : data.minPlayers;
    const nextMin = rawMin !== undefined
      ? (rawMin === null || rawMin === '' || Number(rawMin) === 0 ? 0 : optionalPositiveInt(rawMin, 'Minimum players'))
      : Number(cur.minPlayers || 0);
    const nextSlots = data.slots_total !== undefined
      ? optionalPositiveInt(data.slots_total, 'Total slots')
      : Number(cur.maxPlayers || 0);
    const teamRaw = data.team_size !== undefined ? data.team_size : data.teamSize;
    const nextTeamSize = teamRaw !== undefined && teamRaw !== null && teamRaw !== ''
      ? parseTeamSize(teamRaw, nextSlots)
      : Number(cur.teamSize || 1);

    const explicitUseDefault = (data.use_default_rules !== undefined) ? !!data.use_default_rules
      : (data.useDefaultRules !== undefined ? !!data.useDefaultRules : null);
    let nextUseDefaultRules = explicitUseDefault !== null ? explicitUseDefault : !!cur.useDefaultRules;
    let nextRules;
    if (explicitUseDefault === true) {
      nextRules = '';
    } else if (explicitUseDefault === false) {
      nextRules = String(data.rules || '').trim();
      if (!nextRules) nextUseDefaultRules = true;
    } else {
      if (data.rules !== undefined && !nextUseDefaultRules) {
        nextRules = String(data.rules || '').trim();
        if (!nextRules) nextUseDefaultRules = true;
      } else {
        nextRules = nextUseDefaultRules ? '' : String(cur.rules || '');
      }
    }
    if (nextSlots % nextTeamSize !== 0) {
      throw new RepoError('INVALID_TEAM_SIZE', 'Total slots must be a multiple of team size.', 400);
    }
    const deadlineRaw = data.registration_deadline !== undefined ? data.registration_deadline : data.registrationDeadline;
    const nextDeadline = deadlineRaw !== undefined
      ? (deadlineRaw ? parseMatchTime(deadlineRaw) : null)
      : (cur.registrationDeadline || null);

    await this.db.update(COLL.tournaments, id, {
      title: data.title !== undefined ? data.title : cur.title,
      game: gameTitle,
      gameId,
      type: data.match_type !== undefined ? data.match_type : ({ 1: 'Solo', 2: 'Duo', 4: 'Squad' })[nextTeamSize] || cur.type,
      teamSize: nextTeamSize,
      map: data.map !== undefined ? data.map : cur.map,
      entryFee: nextEntryFee,
      prizePool: nextPrizePool,
      perKill: nextPerKill,
      positionPrizes: nextPositions,
      minPlayers: nextMin,
      registrationDeadline: nextDeadline,
      allowTies: data.allow_ties !== undefined ? !!data.allow_ties
        : (data.allowTies !== undefined ? !!data.allowTies : !!cur.allowTies),
      maxPlayers: nextSlots,
      startTime: data.match_time ? parseMatchTime(data.match_time) : cur.startTime,
      status: nextStatus,
      ongoingAt: nextOngoingAt,
      bannerUrl: data.image_url !== undefined ? (data.image_url || null) : (cur.bannerUrl || null),
      // Default rules resolve dynamically from global settings.
      rules: nextRules,
      useDefaultRules: nextUseDefaultRules,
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

    // Release event identity is the actual credential pair. A corrected pair is a
    // new event; the same pair is a duplicate (no re-spam).
    const releaseKey = crypto.createHash('sha256')
      .update(String(t.roomId) + '\n' + String(t.roomPassword), 'utf8')
      .digest('hex').slice(0, 16);
    const sameEvent = !!t.roomVisible && String(t.roomNotifiedReleaseKey || '') === releaseKey;
    const now = new Date();

    if (!sameEvent) {
      await this.db.update(COLL.tournaments, id, {
        roomVisible: true,
        roomReleasedAt: now,
        roomNotifiedReleaseKey: releaseKey,
        roomNotifiedAt: now,
      });
    } else if (!t.roomVisible) {
      await this.db.update(COLL.tournaments, id, { roomVisible: true, roomReleasedAt: t.roomReleasedAt || now });
    }

    const joins = await this.db.query(COLL.joins, {
      where: [{ field: 'tournamentId', op: '==', value: String(id) }],
      limit: 500,
    });
    const joinedUserIds = [...new Set(joins.map((j) => String(j.userId || '')).filter(Boolean))];

    // Spec: title "Room ready - Match #<id>", body with start time, tap opens match.
    const matchNo = t.matchNo || t.match_no || String(id).slice(-6);
    const startRaw = t.startTime || t.match_time || null;
    let startLabel = '';
    try { if (startRaw) { const d = new Date(startRaw); if (!isNaN(d.getTime())) startLabel = d.toLocaleString('en-IN', { hour12:true, timeZone:'Asia/Kolkata' }); } } catch (_) {}
    const title = `Room ready - Match #${matchNo}`;
    const body = startLabel ? `Match starts ${startLabel}. Tap to view room details.` : 'Room details are available. Tap to view.';
    const screen = `match:${id}`;
    const eventNotificationId = `roomrel_evt_${String(id)}_${releaseKey}`;

    // Inbox records are per-user and deterministic so a retry never duplicates.
    if (!sameEvent) {
      for (const uid of joinedUserIds) {
        const nid = `roomrel_${String(id)}_${releaseKey}_${String(uid)}`;
        const existing = await this.db.get(COLL.notifications, nid);
        if (existing) continue;
        await this.db.create(COLL.notifications, nid, {
          title, body, imageUrl: null,
          target: 'specific', targetUserId: uid, targetMatchId: String(id),
          screen, sentBy: 'system', sentCount: 0, failCount: 0, pushStatus: 'pending', createdAt: now,
        });
      }
    }

    // One event record tracks push delivery for this release event (outbox).
    let eventDoc = await this.db.get(COLL.notifications, eventNotificationId);
    if (!eventDoc) {
      await this.db.create(COLL.notifications, eventNotificationId, {
        title, body, imageUrl: null,
        target: 'match_release', targetUserId: null, targetMatchId: String(id),
        screen, sentBy: 'system', sentCount: 0, failCount: 0, pushStatus: 'pending',
        releaseKey, createdAt: now,
      });
      eventDoc = { pushStatus: 'pending' };
    }
    const pushStatus = String((eventDoc && eventDoc.pushStatus) || 'pending');
    // Retry when nothing was delivered or delivery was partial/failed.
    // Dedupe is by credential hash (same details) so inbox records are not duplicated.
    const pushAlreadySent = pushStatus === 'sent' || pushStatus === 'no_tokens';

    return {
      firstRelease: !sameEvent,
      released: !sameEvent,
      duplicate: sameEvent,
      joinedUserIds,
      title,
      body,
      screen,
      releaseKey,
      eventNotificationId,
      pushAlreadySent,
    };
  }

  // ------------------------------------------------------ cancel / refunds
  _refundDocId(tid, uid) {
    return `refund_${String(tid)}_${String(uid)}`;
  }

  // Legacy joins did not store the charged amount. Use the per-join receipt when
  // available and only fall back to the match fee for old documents; later fee
  // edits can never change an original refund amount.
  _entryRefundAmount(join, t) {
    if (!join || join.entryPaid === false || join.paymentStatus === 'unpaid') return 0;
    let raw = join.paidAmount != null ? join.paidAmount : join.entryFee;
    if (raw == null) raw = t && t.entryFee;
    try { return asCoin(raw, 'Original entry fee', { min: 0 }); } catch (_) { return 0; }
  }

  // Cancellation and the insufficient-player scheduler share this engine.
  // A deterministic refund/ledger id makes duplicate and simultaneous refunds
  // impossible; the per-join `refunded` marker makes partial retries safe.
  async cancelTournament(id, opts = {}) {
    const t = await this.db.get(COLL.tournaments, id);
    if (!t) throw new RepoError('NOT_FOUND', 'Match not found', 404);
    if (t.resultDeclared || t.resultPublishedAt || derivePayoutStatus(t) !== PAYOUT_STATUS.NOT_PUBLISHED) {
      throw new RepoError('RESULT_PUBLISHED', 'Results have been published. This match cannot be cancelled.', 409);
    }

    const type = opts.type === 'automatic' ? 'automatic' : 'manual';
    const reason = String(opts.reason || (type === 'automatic'
      ? 'Match could not start: not enough players joined.'
      : 'Match cancelled by admin')).trim();
    const initiatedBy = opts.initiatedBy || (type === 'automatic' ? 'system:refund-scheduler' : 'admin:system');
    const now = opts.now ? new Date(opts.now) : new Date();

    if ((t.status || 'upcoming') !== 'cancelled') {
      await this.db.update(COLL.tournaments, id, {
        status: 'cancelled',
        cancelReason: reason,
        cancelledAt: now,
        cancelledBy: initiatedBy,
        refundedAt: now,
        cancellationType: type,
      });
      if ((t.status || 'upcoming') === 'upcoming') await this._bumpGameUpcoming(t.gameId, -1);
    }

    const allJoins = await this.db.query(COLL.joins, {
      where: [{ field: 'tournamentId', op: '==', value: String(id) }],
      orderBy: [{ field: 'joinedAt', dir: 'asc' }],
      limit: 500,
    });
    const pending = allJoins.filter((j) => !j.refunded);
    let creditedTotal = 0;
    const outcomes = [];

    for (let i = 0; i < pending.length; i += 50) {
      const chunk = pending.slice(i, i + 50);
      const chunkResult = await this.db.runTransaction(async (tx) => {
        // Every read happens before every write (Firestore transaction rule).
        const rows = [];
        for (const join of chunk) {
          const fresh = await tx.get(COLL.joins, join.id);
          if (!fresh || fresh.refunded) continue;
          const refundId = this._refundDocId(id, fresh.userId);
          rows.push({
            join: fresh,
            refundId,
            refund: await tx.get(COLL.refunds, refundId),
            user: await tx.get(COLL.users, fresh.userId),
            ledger: await tx.get(COLL.walletTx, refundId),
          });
        }

        const stamp = new Date();
        let credited = 0;
        const rowOutcomes = [];
        for (const row of rows) {
          const { join, refundId, refund, user, ledger } = row;
          const amount = this._entryRefundAmount(join, t);
          const originalTransactionId = join.entryTransactionId || `entry_${String(id)}_${String(join.userId)}`;
          const base = {
            userId: String(join.userId),
            username: user ? (user.username || 'Player') : 'Player',
            tournamentId: String(id),
            matchName: t.title || '',
            amount,
            type,
            reason,
            initiatedBy,
            originalTransactionId,
            originalAmount: amount,
            refundTransactionId: (ledger || amount > 0) ? refundId : null,
            status: 'completed',
            createdAt: join.refundedAt || stamp,
            completedAt: stamp,
            adminUsername: initiatedBy.startsWith('admin:') ? initiatedBy.slice(6) : null,
            requestId: opts.requestId || null,
            auditLog: [{ action: type === 'automatic' ? 'automatic_refund' : 'cancel_refund', by: initiatedBy, at: stamp, reason }],
          };

          if (!user && !refund) {
            tx.create(COLL.refunds, refundId, Object.assign({}, base, {
              status: 'failed', failureReason: 'User account not found', refundTransactionId: null,
            }));
            rowOutcomes.push({ userId: String(join.userId), amount, status: 'failed', refundId, reason: 'User account not found' });
            continue;
          }
          if (!user) {
            rowOutcomes.push({ userId: String(join.userId), amount, status: 'failed', refundId, reason: 'User account not found' });
            continue;
          }

          if (!ledger && amount > 0 && (!refund || refund.status !== 'completed')) {
            const before = Number(user.walletBalance || 0);
            if (!Number.isInteger(before)) {
              if (!refund) {
                tx.create(COLL.refunds, refundId, Object.assign({}, base, {
                  status: 'failed', failureReason: 'Invalid wallet balance', refundTransactionId: null,
                }));
              }
              rowOutcomes.push({ userId: String(join.userId), amount, status: 'failed', refundId, reason: 'Invalid wallet balance' });
              continue;
            }
            const after = before + amount;
            tx.update(COLL.users, join.userId, { walletBalance: after });
            tx.create(COLL.walletTx, refundId, walletTxFields({
              id: refundId, userId: join.userId, amount, type: 'credit', status: 'success',
              method: 'match_cancelled_refund', tournamentId: id, now: stamp,
              previousBalance: before, newBalance: after,
              initiator: initiatedBy, idempotencyKey: refundId,
              extra: { refundType: type, originalTransactionId },
            }));
            credited++;
          }

          if (!refund) tx.create(COLL.refunds, refundId, base);
          else tx.update(COLL.refunds, refundId, Object.assign({}, base, { failureReason: null }));
          tx.update(COLL.joins, join.id, {
            refunded: true,
            refundId,
            refundedAt: stamp,
            refundedAmount: amount,
            status: 'refunded',
          });
          // A refunded team releases its slots so the grid reflects reality.
          if (Array.isArray(join.slotNumbers)) {
            for (const n of join.slotNumbers) tx.delete(COLL.slots, `${String(id)}_slot_${n}`);
          }
          rowOutcomes.push({ userId: String(join.userId), amount, status: 'completed', refundId, reason: null });
        }
        return { credited, outcomes: rowOutcomes };
      });
      creditedTotal += Number(chunkResult.credited || 0);
      outcomes.push(...(chunkResult.outcomes || []));
    }

    this._clearContentCache();
    this._statsCache = null;
    // credited counts wallet movements; free joins are still marked refunded.
    return {
      success: true,
      refunded: pending.length,
      credited: creditedTotal,
      type,
      reason,
      status: 'cancelled',
      joinedUserIds: [...new Set(allJoins.map((j) => String(j.userId || '')).filter(Boolean))],
      refundOutcomes: outcomes,
    };
  }

  // Prize for a position comes only from the match's configured positionPrizes.
  // A position with no configured prize pays zero; there is no percentage split.
  rankPrize(t, rank) {
    return positionPrizeMap(t).get(Number(rank)) || 0;
  }

  // Validate and calculate every row server-side. Client-supplied reward values
  // are never trusted: if they are present and wrong, publishing is rejected.
  computeResult(t, results) {
    return normalizeResultRows(t, results, { allowTies: !!(t && t.allowTies) });
  }

  _resultSummary(rows) {
    return rows
      .slice()
      .sort((a, b) => (a.position || 999) - (b.position || 999) || b.kills - a.kills)
      .slice(0, 3)
      .map((r) => ({
        username: r.username || 'Player',
        kills: r.kills,
        rank: r.position,
        winnings: r.totalReward,
      }));
  }

  // Publishes results without moving any coins. Payout is a separate explicit
  // action. Re-publishing is blocked; corrections go through correctResult().
  async saveResultDraft(id, rows, adminUsername) {
    const t = await this.db.get(COLL.tournaments, id);
    if (!t) throw new RepoError('NOT_FOUND', 'Match not found', 404);
    if (t.status === 'cancelled' || t.resultPublishedAt) {
      throw new RepoError('RESULT_LOCKED', 'Results are locked for this match.', 409);
    }
    const all = Array.isArray(rows) ? rows : [];
    const active = all.filter((r) => !r.removed);
    const joins = await this.db.query(COLL.joins, {
      where: [{ field: 'tournamentId', op: '==', value: String(id) }], limit: 500,
    });
    const joined = new Set(joins.map((j) => String(j.userId)));
    for (const row of active) {
      if (!joined.has(String(row.userId))) {
        throw new RepoError('NOT_JOINED', `${row.username || row.userId} did not join this match.`, 400);
      }
    }
    const ids = active.map((r) => String(r.userId));
    if (new Set(ids).size !== ids.length) {
      throw new RepoError('DUPLICATE_PLAYER', 'A player can appear only once.', 409);
    }
    const now = new Date();
    const draft = all.map((r) => ({
      userId: String(r.userId || ''),
      username: r.username || 'Player',
      inGameName: r.inGameName || '',
      position: r.position === '' || r.position === null || r.position === undefined ? null : asCoin(r.position, 'Position', { min: 1 }),
      kills: r.kills === '' || r.kills === null || r.kills === undefined ? null : asCoin(r.kills, 'Kills', { min: 0 }),
      removed: !!r.removed,
      removedReason: r.removedReason || '',
      savedAt: !r.removed ? now : (r.savedAt || null),
    }));
    await this.db.update(COLL.tournaments, id, {
      resultDraft: draft,
      resultDraftAt: now,
      resultDraftBy: adminUsername || 'admin',
    });
    await this.audit(adminUsername, 'save_result_draft', 'tournament', id, {
      players: active.length, removed: all.length - active.length,
    });
    return { success: true, draft };
  }

  async publishResult(id, results, adminUsername) {
    const published = await this.db.runTransaction(async (tx) => {
      const cur = await tx.get(COLL.tournaments, id);
      if (!cur) throw new RepoError('NOT_FOUND', 'Match not found', 404);
      if (cur.resultDeclared || cur.resultPublishedAt || derivePayoutStatus(cur) !== PAYOUT_STATUS.NOT_PUBLISHED) {
        throw new RepoError('ALREADY_PUBLISHED', 'Results for this match have already been published.', 409);
      }
      if (cur.status === 'cancelled' || derivePayoutStatus(cur) === PAYOUT_STATUS.PAID) {
        throw new RepoError('MATCH_CLOSED', 'Results cannot be published for this match.', 409);
      }
      const effective = effectiveStatus(cur);
      if (cur.status === 'upcoming' && effective === 'upcoming') {
        throw new RepoError('MATCH_NOT_STARTED', 'Results can only be published after the match starts.', 409);
      }
      const rows = normalizeResultRows(cur, results, { allowTies: !!cur.allowTies });
      if (rows.length > 200) throw new RepoError('TOO_MANY_RESULTS', 'A match can have at most 200 result rows.', 400);

      const joins = await tx.query(COLL.joins, {
        where: [{ field: 'tournamentId', op: '==', value: String(id) }], limit: 500,
      });
      const joinById = new Map(joins.map((j) => [String(j.userId), j]));
      const users = new Map();
      for (const row of rows) {
        const join = joinById.get(row.userId);
        if (!join || join.refunded) {
          throw new RepoError('NOT_JOINED', `${row.username || row.userId} did not join this match.`, 400);
        }
        if (!users.has(row.userId)) users.set(row.userId, await tx.get(COLL.users, row.userId));
      }

      const now = new Date();
      const game = cur.status === 'upcoming' && cur.gameId ? await tx.get(COLL.games, cur.gameId) : null;
      const enriched = rows.map((row) => Object.assign({}, row, {
        username: (users.get(row.userId) && users.get(row.userId).username) || 'Player',
        inGameName: joinById.get(row.userId).inGameName || '',
        publishedAt: now,
      }));

      for (const row of enriched) {
        tx.update(COLL.joins, joinById.get(row.userId).id, {
          kills: row.kills,
          rank: row.position,
          killReward: row.killReward,
          killsReward: row.killReward,
          positionReward: row.positionReward,
          totalReward: row.totalReward,
          winnings: row.totalReward,
          resultPublished: true,
          publishedAt: now,
          paid: false,
          payoutStatus: 'pending',
          status: 'resulted',
        });
      }
      tx.update(COLL.tournaments, id, {
        status: 'result',
        resultDeclared: true,
        resultedAt: now,
        resultPublishedAt: now,
        resultPublishedBy: adminUsername || 'admin',
        resultVersion: Number(cur.resultVersion || 0) + 1,
        publishedResults: enriched,
        resultSummary: this._resultSummary(enriched),
        payoutStatus: PAYOUT_STATUS.PUBLISHED,
        payoutStartedAt: null,
        payoutCompletedAt: null,
        payoutInitiatedBy: null,
        payoutFailureReason: null,
        payoutSummary: null,
      });
      if (game) {
        tx.update(COLL.games, game.id, {
          upcomingCount: Math.max(0, Number(game.upcomingCount || 0) - 1),
        });
      }
      return { success: true, results: enriched, version: Number(cur.resultVersion || 0) + 1 };
    });
    this._clearContentCache();
    this._statsCache = null;
    return published;
  }

  // Audited correction for published-but-unpaid results. Replays with the same
  // requestId are harmless; paid matches are locked against silent changes.
  async correctResult(id, results, adminUsername, { reason, requestId } = {}) {
    const text = String(reason || '').trim();
    if (text.length < 5) throw new RepoError('REASON_REQUIRED', 'A correction reason of at least 5 characters is required.', 400);
    const current = await this.db.get(COLL.tournaments, id);
    if (!current) throw new RepoError('NOT_FOUND', 'Match not found', 404);
    const status = derivePayoutStatus(current);
    if (!current.resultPublishedAt || status === PAYOUT_STATUS.NOT_PUBLISHED) {
      throw new RepoError('NOT_PUBLISHED', 'Only published results can be corrected.', 409);
    }
    if (requestId && current.lastCorrectionRequestId === requestId) {
      return { already: true, results: current.publishedResults || [] };
    }

    const correctionId = requestId || this.db.genId();
    const corrected = await this.db.runTransaction(async (tx) => {
      const cur = await tx.get(COLL.tournaments, id);
      if (!cur) throw new RepoError('NOT_FOUND', 'Match not found', 404);
      const rows = normalizeResultRows(cur, results, { allowTies: !!cur.allowTies });
      const joins = await tx.query(COLL.joins, {
        where: [{ field: 'tournamentId', op: '==', value: String(id) }], limit: 500,
      });
      if (joins.some((j) => j.paid) || [PAYOUT_STATUS.PROCESSING, PAYOUT_STATUS.PAID].includes(derivePayoutStatus(cur))) {
        throw new RepoError('PAYOUT_LOCKED', 'Winnings have already been paid. Use an audited wallet adjustment for financial corrections.', 409);
      }
      const existingCorrection = await tx.get(COLL.resultCorrections, correctionId);
      const joinById = new Map(joins.map((j) => [String(j.userId), j]));
      const users = new Map();
      for (const row of rows) {
        const join = joinById.get(row.userId);
        if (!join || join.refunded) {
          throw new RepoError('NOT_JOINED', `${row.username || row.userId} did not join this match.`, 400);
        }
        if (!users.has(row.userId)) users.set(row.userId, await tx.get(COLL.users, row.userId));
      }
      const now = new Date();
      const enriched = rows.map((row) => Object.assign({}, row, {
        username: (users.get(row.userId) && users.get(row.userId).username) || 'Player',
        inGameName: joinById.get(row.userId).inGameName || '',
        publishedAt: now,
      }));
      const before = Array.isArray(cur.publishedResults) ? cur.publishedResults : [];
      const nextIds = new Set(enriched.map((r) => r.userId));

      for (const old of before) {
        if (nextIds.has(String(old.userId))) continue;
        const join = joinById.get(String(old.userId));
        if (join) {
          tx.update(COLL.joins, join.id, {
            kills: 0, rank: null, killReward: 0, positionReward: 0, totalReward: 0, winnings: 0,
            resultPublished: false, payoutStatus: 'pending',
          });
        }
      }
      for (const row of enriched) {
        tx.update(COLL.joins, joinById.get(row.userId).id, {
          kills: row.kills,
          rank: row.position,
          killReward: row.killReward,
          killsReward: row.killReward,
          positionReward: row.positionReward,
          totalReward: row.totalReward,
          winnings: row.totalReward,
          resultPublished: true,
          publishedAt: now,
          paid: false,
          payoutStatus: 'pending',
        });
      }
      tx.update(COLL.tournaments, id, {
        publishedResults: enriched,
        resultSummary: this._resultSummary(enriched),
        resultVersion: Number(cur.resultVersion || 0) + 1,
        correctedAt: now,
        correctedBy: adminUsername || 'admin',
        lastCorrectionRequestId: requestId || null,
        payoutStatus: PAYOUT_STATUS.PUBLISHED,
        payoutFailureReason: null,
      });
      const record = {
        tournamentId: String(id),
        adminUsername: adminUsername || 'admin',
        reason: text,
        requestId: requestId || null,
        before,
        after: enriched,
        createdAt: now,
      };
      if (existingCorrection) tx.set(COLL.resultCorrections, correctionId, record, { merge: true });
      else tx.create(COLL.resultCorrections, correctionId, record);
      return { success: true, results: enriched, correctionId, version: Number(cur.resultVersion || 0) + 1 };
    });
    return corrected;
  }

  // Explicit, backend-only payout. Each player has a deterministic ledger id
  // (`payout_<match>_<user>`) and the per-join `paid` marker, so simultaneous
  // calls and replays can never credit twice. A failed run can be retried.
  async processPayout(id, adminUsername) {
    const t = await this.db.get(COLL.tournaments, id);
    if (!t) throw new RepoError('NOT_FOUND', 'Match not found', 404);
    const rows = Array.isArray(t.publishedResults) ? t.publishedResults : [];
    if (!rows.length || !t.resultPublishedAt) {
      throw new RepoError('NOT_PUBLISHED', 'Publish the results before processing payouts.', 409);
    }
    const status = derivePayoutStatus(t);
    if (status === PAYOUT_STATUS.NOT_PUBLISHED) {
      throw new RepoError('NOT_PUBLISHED', 'Publish the results before processing payouts.', 409);
    }

    const buildSummary = (tour) => {
      const published = Array.isArray(tour.publishedResults) ? tour.publishedResults : [];
      const totalPayout = published.reduce((sum, r) => sum + Number(r.totalReward || r.winnings || 0), 0);
      return {
        players: published.length,
        totalPayout,
        status: derivePayoutStatus(tour),
        payoutCompletedAt: fmtDate(tour.payoutCompletedAt),
        payoutInitiatedBy: tour.payoutInitiatedBy || null,
      };
    };

    if (status === PAYOUT_STATUS.PAID) {
      return { already: true, paid: 0, skipped: rows.length, summary: buildSummary(t) };
    }

    const lock = await this.db.runTransaction(async (tx) => {
      const cur = await tx.get(COLL.tournaments, id);
      if (!cur) throw new RepoError('NOT_FOUND', 'Match not found', 404);
      const now = new Date();
      const st = derivePayoutStatus(cur);
      if (st === PAYOUT_STATUS.PAID) return { already: true, cur };
      if (!cur.resultPublishedAt || !Array.isArray(cur.publishedResults) || !cur.publishedResults.length) {
        throw new RepoError('NOT_PUBLISHED', 'Publish the results before processing payouts.', 409);
      }
      tx.update(COLL.tournaments, id, {
        payoutStatus: PAYOUT_STATUS.PROCESSING,
        payoutStartedAt: cur.payoutStartedAt || now,
        payoutInitiatedBy: adminUsername || 'admin',
        payoutFailureReason: null,
      });
      return { proceed: true, results: cur.publishedResults };
    });
    if (lock.already) return { already: true, paid: 0, skipped: rows.length, summary: buildSummary(lock.cur) };

    let paid = 0;
    let skipped = 0;
    let totalPaid = 0;
    try {
      for (const row of lock.results) {
        const uid = String(row.userId);
        const joinId = `${String(id)}_${uid}`;
        const payoutTxId = `payout_${String(id)}_${uid}`;
        const amount = asCoin(row.totalReward != null ? row.totalReward : row.winnings, 'Winning amount', { min: 0 });
        const kills = asCoin(row.kills, 'Kills', { min: 0 });
        const result = await this.db.runTransaction(async (tx) => {
          // All reads before writes.
          const join = await tx.get(COLL.joins, joinId);
          const user = await tx.get(COLL.users, uid);
          const existing = await tx.get(COLL.walletTx, payoutTxId);
          if (!join) throw new RepoError('JOIN_NOT_FOUND', 'A result player is no longer joined to this match.', 409);
          if (join.paid) return { skipped: true };
          if (!user) throw new RepoError('USER_NOT_FOUND', 'A result player no longer exists.', 409);

          const now = new Date();
          const before = Number(user.walletBalance || 0);
          if (!Number.isInteger(before)) throw new RepoError('INVALID_BALANCE', 'Player wallet balance is invalid. Contact support.', 500);
          const after = before + amount;
          tx.update(COLL.users, uid, {
            walletBalance: after,
            totalKills: Number(user.totalKills || 0) + kills,
            totalEarning: Number(user.totalEarning || 0) + amount,
            matchesPlayed: Number(user.matchesPlayed || 0) + 1,
          });
          if (amount > 0 && !existing) {
            tx.create(COLL.walletTx, payoutTxId, walletTxFields({
              id: payoutTxId, userId: uid, amount, type: 'credit', status: 'success',
              method: 'match_winnings', tournamentId: id, now,
              previousBalance: before, newBalance: after,
              initiator: `admin:${adminUsername || 'admin'}`,
              idempotencyKey: payoutTxId,
              extra: {
                position: row.position || row.rank || null,
                kills,
                resultVersion: Number(t.resultVersion || 0),
                payoutStatus: 'completed',
              },
            }));
          }
          tx.update(COLL.joins, join.id, {
            kills,
            rank: row.position || row.rank || null,
            killReward: Number(row.killReward || 0),
            positionReward: Number(row.positionReward || 0),
            totalReward: amount,
            winnings: amount,
            paid: true,
            payoutStatus: 'completed',
            payoutAmount: amount,
            payoutAt: now,
            payoutTransactionId: amount > 0 ? payoutTxId : null,
            payoutBy: adminUsername || 'admin',
            status: 'resulted',
          });
          return { paid: true, amount, skipped: false };
        });
        if (result.skipped) skipped++;
        else { paid++; totalPaid += result.amount; }
      }
    } catch (e) {
      try {
        await this.db.update(COLL.tournaments, id, {
          payoutStatus: PAYOUT_STATUS.FAILED,
          payoutFailureReason: String(e && e.message ? e.message : e).slice(0, 300),
          payoutFailedAt: new Date(),
        });
      } catch (_) { /* best effort */ }
      throw new RepoError('PAYOUT_FAILED', `Payout stopped after ${paid} player(s). Retry is safe: already paid players are skipped. Reason: ${e && e.message ? e.message : e}`, 500);
    }

    const finished = await this.db.runTransaction(async (tx) => {
      const cur = await tx.get(COLL.tournaments, id);
      if (!cur) return null;
      if (derivePayoutStatus(cur) === PAYOUT_STATUS.PAID) return cur;
      const now = new Date();
      tx.update(COLL.tournaments, id, {
        payoutStatus: PAYOUT_STATUS.PAID,
        payoutCompletedAt: now,
        payoutInitiatedBy: adminUsername || 'admin',
        payoutFailureReason: null,
        payoutSummary: {
          players: lock.results.length,
          paid: paid + skipped,
          totalPayout: lock.results.reduce((sum, r) => sum + Number(r.totalReward != null ? r.totalReward : (r.winnings || 0)), 0),
          initiatedBy: adminUsername || 'admin',
          at: now,
        },
      });
      return cur;
    });
    this._statsCache = null;
    const latest = await this.db.get(COLL.tournaments, id) || finished || t;
    return {
      success: true,
      paid,
      skipped,
      totalPaid,
      payoutStatus: PAYOUT_STATUS.PAID,
      summary: buildSummary(latest),
      payoutCompletedAt: fmtDate(latest.payoutCompletedAt),
      payoutInitiatedBy: latest.payoutInitiatedBy || adminUsername || 'admin',
    };
  }

  // --------------------------------------------------------------- refunds
  async listRefunds({ type, status, search, page = 0, limit = 50 } = {}) {
    const rows = await this.db.query(COLL.refunds, {
      orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 500,
    });
    const q = String(search || '').trim().toLowerCase();
    const filtered = rows.filter((r) => {
      if (type && String(r.type || '') !== String(type)) return false;
      if (status && String(r.status || '') !== String(status)) return false;
      if (!q) return true;
      return String(r.username || '').toLowerCase().includes(q) ||
        String(r.tournamentId || '').toLowerCase().includes(q) ||
        String(r.id || '').toLowerCase().includes(q) ||
        String(r.userId || '').toLowerCase().includes(q);
    });
    const per = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const p = Math.max(Number(page) || 0, 0);
    return {
      items: filtered.slice(p * per, p * per + per).map((r) => this.refundDto(r)),
      page: p,
      limit: per,
      total: filtered.length,
      counts: {
        automatic: rows.filter((r) => r.type === 'automatic').length,
        manual: rows.filter((r) => r.type === 'manual').length,
        completed: rows.filter((r) => r.status === 'completed').length,
        failed: rows.filter((r) => r.status === 'failed').length,
        pending: rows.filter((r) => ['pending', 'processing'].includes(r.status)).length,
      },
    };
  }

  async getRefundDetails(refundId) {
    const r = await this.db.get(COLL.refunds, refundId);
    if (!r) throw new RepoError('NOT_FOUND', 'Refund not found', 404);
    const dto = this.refundDto(r);
    const [original, refundTx] = await Promise.all([
      dto.original_transaction_id ? this.db.get(COLL.walletTx, dto.original_transaction_id) : null,
      dto.refund_transaction_id ? this.db.get(COLL.walletTx, dto.refund_transaction_id) : null,
    ]);
    dto.original_transaction = original ? this.walletTxDto(original) : null;
    dto.refund_transaction = refundTx ? this.walletTxDto(refundTx) : null;
    return dto;
  }

  // Authorized manual refund of an exact original entry debit. The deterministic
  // refund id and the join marker prevent duplicate or simultaneous refunds.
  async manualRefund(tid, uid, { reason, requestId, adminUsername } = {}) {
    const text = String(reason || '').trim();
    if (text.length < 5) throw new RepoError('REASON_REQUIRED', 'A reason of at least 5 characters is required.', 400);
    const t = await this.db.get(COLL.tournaments, tid);
    if (!t) throw new RepoError('NOT_FOUND', 'Match not found', 404);
    const refundId = this._refundDocId(tid, uid);
    const existing = await this.db.get(COLL.refunds, refundId);
    if (existing && requestId && existing.requestId === requestId) {
      return { already: true, refund: this.refundDto(existing) };
    }

    const result = await this.db.runTransaction(async (tx) => {
      const join = await tx.get(COLL.joins, `${String(tid)}_${String(uid)}`);
      if (!join) throw new RepoError('NOT_JOINED', 'This player did not join the match.', 404);
      if (join.refunded) throw new RepoError('ALREADY_REFUNDED', 'This entry fee was already refunded.', 409);
      if (join.entryPaid === false || join.paymentStatus === 'unpaid') {
        throw new RepoError('NOT_PAID', 'No entry fee was charged for this player.', 400);
      }
      const refundDoc = await tx.get(COLL.refunds, refundId);
      if (refundDoc && refundDoc.status === 'completed') {
        throw new RepoError('ALREADY_REFUNDED', 'This entry fee was already refunded.', 409);
      }
      const user = await tx.get(COLL.users, join.userId);
      if (!user) throw new RepoError('USER_NOT_FOUND', 'Player not found', 404);
      const existingLedger = await tx.get(COLL.walletTx, refundId);
      const amount = this._entryRefundAmount(join, t);
      const originalTransactionId = join.entryTransactionId || `entry_${String(tid)}_${String(join.userId)}`;
      const now = new Date();
      const by = `admin:${adminUsername || 'admin'}`;
      const before = Number(user.walletBalance || 0);
      if (!Number.isInteger(before)) throw new RepoError('INVALID_BALANCE', 'Wallet balance is invalid. Contact support.', 500);
      const after = before + amount;

      if (amount > 0 && !existingLedger) {
        tx.update(COLL.users, join.userId, { walletBalance: after });
        tx.create(COLL.walletTx, refundId, walletTxFields({
          id: refundId, userId: join.userId, amount, type: 'credit', status: 'success',
          method: 'manual_refund', tournamentId: tid, now,
          previousBalance: before, newBalance: after,
          initiator: by, idempotencyKey: refundId,
          adminUsername: adminUsername || undefined,
          extra: { refundType: 'manual', originalTransactionId, reason: text },
        }));
      }
      const record = {
        userId: String(join.userId),
        username: user.username || 'Player',
        tournamentId: String(tid),
        matchName: t.title || '',
        amount,
        type: 'manual',
        reason: text,
        status: 'completed',
        initiatedBy: by,
        adminUsername: adminUsername || 'admin',
        originalTransactionId,
        originalAmount: amount,
        refundTransactionId: amount > 0 ? refundId : null,
        completedAt: now,
        createdAt: refundDoc && refundDoc.createdAt ? refundDoc.createdAt : now,
        requestId: requestId || null,
        auditLog: [{ action: 'manual_refund', by, at: now, reason: text }],
      };
      if (refundDoc) tx.set(COLL.refunds, refundId, record, { merge: true });
      else tx.create(COLL.refunds, refundId, record);
      tx.update(COLL.joins, join.id, {
        refunded: true,
        refundId,
        refundedAt: now,
        refundedAmount: amount,
        refundedBy: by,
        status: 'refunded',
      });
      return { success: true, refund: record };
    });
    this._statsCache = null;
    return { success: true, already: false, refund: this.refundDto(result.refund) };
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
      defaultRules: g.defaultRules || '',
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
      defaultRules: String((data || {}).defaultRules || '').trim(),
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
    if (data.defaultRules !== undefined) patch.defaultRules = String(data.defaultRules || '').trim();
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
    const allowed = [
      'announcementText', 'importanceNotice', 'contact', 'socials', 'faq', 'aboutUs', 'privacyPolicy', 'terms',
      'minPlayersByType', 'minPlayersByGame', 'defaultMatchRules',
    ];
    const clean = {};
    for (const key of allowed) {
      if (patch && patch[key] !== undefined) clean[key] = patch[key];
    }
    if (clean.faq !== undefined && !Array.isArray(clean.faq)) {
      throw new RepoError('INVALID_FAQ', 'FAQ must be a list', 400);
    }
    for (const key of ['minPlayersByType', 'minPlayersByGame']) {
      if (clean[key] === undefined) continue;
      if (clean[key] === null || typeof clean[key] !== 'object' || Array.isArray(clean[key])) {
        throw new RepoError('INVALID_MIN_PLAYERS', `${key} must be an object.`, 400);
      }
      const map = {};
      for (const [name, value] of Object.entries(clean[key])) {
        map[name] = optionalPositiveInt(value, `Minimum players for ${name}`) || 0;
      }
      clean[key] = map;
    }
    if (clean.contact !== undefined && (typeof clean.contact !== 'object' || Array.isArray(clean.contact))) {
      throw new RepoError('INVALID_CONTACT', 'Contact must be an object', 400);
    }
    if (clean.defaultMatchRules !== undefined) {
      clean.defaultMatchRules = String(clean.defaultMatchRules || '').trim().slice(0, 20000);
    }
    if (clean.socials !== undefined) {
      if (clean.socials === null || typeof clean.socials !== 'object' || Array.isArray(clean.socials)) {
        throw new RepoError('INVALID_SOCIALS', 'Social links must be an object', 400);
      }
      const socials = {};
      for (const [key, value] of Object.entries(clean.socials)) {
        const name = String(key).replace(/[^a-z]/gi, '').toLowerCase();
        const raw = String(value == null ? '' : value).trim();
        if (!raw || !/^[a-z]+$/.test(name)) continue;
        let url = raw;
        if (!/^https?:\/\//i.test(url)) {
          if (name === 'telegram') url = `https://t.me/${raw.replace(/^@/, '')}`;
          else if (name === 'whatsapp') url = `https://wa.me/${raw.replace(/\D/g, '')}`;
          else if (name === 'instagram') url = `https://instagram.com/${raw.replace(/^@/, '')}`;
          else if (name === 'youtube') url = `https://youtube.com/${raw.replace(/^@/, '')}`;
          else if (name === 'x') url = `https://x.com/${raw.replace(/^@/, '')}`;
          else url = `https://${raw}`;
        }
        try {
          const parsed = new URL(url);
          if (!['http:', 'https:'].includes(parsed.protocol)) continue;
          socials[name] = url.slice(0, 500);
        } catch (_) { /* ignore invalid link */ }
      }
      clean.socials = socials;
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
  async createNotification({ title, body, target, targetUserId, targetMatchId, sentBy, imageUrl, screen }) {
    const id = this.db.genId();
    await this.db.create(COLL.notifications, id, {
      title, body, imageUrl: imageUrl || null,
      target: target || 'all',
      targetUserId: targetUserId || null,
      targetMatchId: targetMatchId || null,
      screen: screen || (targetMatchId ? `match:${targetMatchId}` : 'notifications'),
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
      socials: {},
      faq: [],
      aboutUs: '',
      privacyPolicy: '',
      terms: '',
      appVersion: '1.1',
      apkUrl: '',
      defaultMatchRules: DEFAULT_MATCH_RULES,
    };
    const value = Object.assign({}, defaults, doc || {});
    delete value.id;
    // Branding normalization for the default rules template.
    if (typeof value.defaultMatchRules === 'string' && value.defaultMatchRules.includes('GameX')) {
      value.defaultMatchRules = value.defaultMatchRules.replace(/GameX/g, 'REAL PLAY');
    }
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
      if (field === 'username') patch.usernameLower = value.toLowerCase();
      if (field === 'email') patch.emailLower = value.toLowerCase();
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

module.exports = {
  Repo, RepoError, COLL, RANK_PRIZE_SHARE, PAYOUT_STATUS, REFUND_STATUS, TOPUP_METHODS, ADMIN_CREDIT_METHODS,
  effectiveStatus, INDIAN_MOBILE, EMAIL_RE,
};

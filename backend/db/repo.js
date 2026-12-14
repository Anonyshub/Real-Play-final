'use strict';
// Domain/data-access layer. Route handlers only ever talk to this module.
// Every balance change goes through runTransaction() and writes a walletTx doc,
// so it is atomic and idempotent.

const COLL = {
  users: 'users',
  admins: 'admins',
  phoneIndex: 'phoneIndex',
  referralIndex: 'referralIndex',
  utrIndex: 'utrIndex',
  games: 'games',
  tournaments: 'tournaments',
  joins: 'joins',
  walletTx: 'walletTx',
  withdraws: 'withdrawRequests',
  otps: 'otps',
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
  constructor(code, message, status) {
    super(message || code);
    this.code = code;
    this.status = status || 400;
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
      wallet_balance: Number(u.walletBalance || 0),
      referral_code: u.referralCode || null,
      referred_by: u.referredBy || null,
      banned: u.banned ? 1 : 0,
      ban_reason: u.banReason || '',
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
      created_at: fmtDate(w.createdAt),
    };
  }

  notificationDto(n) {
    if (!n) return null;
    return {
      id: n.id,
      title: n.title,
      message: n.body || n.message || '',
      target: n.target || 'all',
      target_user_id: n.targetUserId || null,
      created_at: fmtDate(n.createdAt),
    };
  }

  // ------------------------------------------------------------------- auth
  async sendOtp(phone, purpose, otp, expiresAt) {
    const old = await this.db.query(COLL.otps, {
      where: [{ field: 'phone', op: '==', value: phone }, { field: 'purpose', op: '==', value: purpose }],
      orderBy: [{ field: 'createdAt', dir: 'desc' }],
      limit: 20,
    });
    const now = Date.now();
    for (const row of old) {
      const exp = row.expiresAt ? new Date(row.expiresAt).getTime() : 0;
      if (row.used || exp <= now) await this.db.delete(COLL.otps, row.id);
    }
    await this.db.create(COLL.otps, this.db.genId(), {
      phone, otp, purpose,
      used: false,
      expiresAt: new Date(expiresAt),
      createdAt: new Date(),
    });
  }

  async verifyOtp(phone, otp, purpose) {
    const rows = await this.db.query(COLL.otps, {
      where: [
        { field: 'phone', op: '==', value: phone },
        { field: 'otp', op: '==', value: otp },
        { field: 'purpose', op: '==', value: purpose },
        { field: 'used', op: '==', value: false },
      ],
      orderBy: [{ field: 'createdAt', dir: 'desc' }],
      limit: 5,
    });
    const now = Date.now();
    const row = rows.find((r) => r.expiresAt && new Date(r.expiresAt).getTime() > now);
    if (!row) return false;
    await this.db.update(COLL.otps, row.id, { used: true });
    return true;
  }

  async register({ phone, username, passwordHash, referralCode }) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randCode();
      try {
        return await this.db.runTransaction(async (tx) => {
          const existing = await tx.get(COLL.phoneIndex, phone);
          if (existing) throw new RepoError('PHONE_EXISTS', 'Phone already exists', 409);

          let referrer = null;
          if (referralCode) {
            const ref = await tx.get(COLL.referralIndex, referralCode);
            if (ref && ref.uid) referrer = await tx.get(COLL.users, ref.uid);
          }

          const now = new Date();
          const created = await tx.create(COLL.users, this.db.genId(), {
            phone,
            username: username || phone,
            passwordHash,
            walletBalance: 0,
            referralCode: code,
            referredBy: referrer ? referrer.id : null,
            banned: false,
            banReason: '',
            totalKills: 0,
            totalEarning: 0,
            matchesPlayed: 0,
            fcmTokens: [],
            createdAt: now,
          });
          const uid = created && created.id ? created.id : created;

          tx.create(COLL.phoneIndex, phone, { uid });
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
    return this.db.get(COLL.admins, username);
  }

  // Seeds exactly one admin, and only when the collection is empty.
  async ensureAdmin(username, passwordHash) {
    return this.db.runTransaction(async (tx) => {
      const any = await tx.query(COLL.admins, { limit: 1 });
      if (any.length) return { created: false, username: any[0].id };
      tx.create(COLL.admins, String(username), {
        username: String(username),
        passwordHash,
        role: 'admin',
        createdAt: new Date(),
      });
      return { created: true, username: String(username) };
    });
  }

  async setPassword(uid, passwordHash) {
    await this.db.update(COLL.users, uid, { passwordHash });
  }

  // ------------------------------------------------------------ tournaments
  async listTournaments(status) {
    const where = status ? [{ field: 'status', op: '==', value: status }] : [];
    const rows = await this.db.query(COLL.tournaments, {
      where, orderBy: [{ field: 'startTime', dir: 'asc' }], limit: 100,
    });
    return rows.map((r) => this.tournamentDto(r, false));
  }

  // One page of a game's contests. Room credentials are attached only for a
  // joined user and only after the admin has released them.
  async listGameTournaments(gameId, status, { limit = 10, cursor = null, uid = null } = {}) {
    if (!gameId) throw new RepoError('GAME_REQUIRED', 'Game required', 400);
    const normalized = status === 'resulted' ? 'result' : status;
    const where = [{ field: 'gameId', op: '==', value: String(gameId) }];
    if (normalized) where.push({ field: 'status', op: '==', value: normalized });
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
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);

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
    return this.db.get(COLL.tournaments, id);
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
      if (user.banned) throw new RepoError('BANNED', 'You are banned and cannot join tournaments.', 403);
      if (!tournament) throw new RepoError('TOURNAMENT_NOT_FOUND', 'Not found', 404);
      if (tournament.status !== 'upcoming') throw new RepoError('NOT_UPCOMING', 'Not upcoming', 400);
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

      return { balance: balance - fee };
    });
  }

  async myContests(uid) {
    const joins = await this.db.query(COLL.joins, {
      where: [{ field: 'userId', op: '==', value: String(uid) }],
      orderBy: [{ field: 'joinedAt', dir: 'desc' }],
      limit: 100,
    });
    const tours = await this.db.getMany(COLL.tournaments, joins.map((j) => j.tournamentId));
    const byId = new Map(tours.map((t) => [t.id, t]));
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
    return {
      balance: user ? Number(user.walletBalance || 0) : 0,
      tx: tx.map((t) => this.walletTxDto(t)),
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
  async adminUsers(search) {
    if (search) {
      const idx = await this.db.get(COLL.phoneIndex, search);
      if (idx) {
        const u = await this.db.get(COLL.users, idx.uid);
        return u ? [this.userDto(u)] : [];
      }
      const byName = await this.db.query(COLL.users, {
        where: [{ field: 'username', op: '==', value: search }], limit: 20,
      });
      return byName.map((u) => this.userDto(u));
    }
    const rows = await this.db.query(COLL.users, {
      orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 100,
    });
    return rows.map((u) => this.userDto(u));
  }

  async adminUserDetails(uid) {
    const user = await this.db.get(COLL.users, uid);
    if (!user) throw new RepoError('NOT_FOUND', 'Not found', 404);
    const [joins, tx, withdraws] = await Promise.all([
      this.db.query(COLL.joins, {
        where: [{ field: 'userId', op: '==', value: String(uid) }],
        orderBy: [{ field: 'joinedAt', dir: 'desc' }], limit: 20,
      }),
      this.db.query(COLL.walletTx, {
        where: [{ field: 'userId', op: '==', value: String(uid) }],
        orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 20,
      }),
      this.db.query(COLL.withdraws, {
        where: [{ field: 'userId', op: '==', value: String(uid) }],
        orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 20,
      }),
    ]);
    return {
      user: this.userDto(user),
      joins: joins.map((j) => this.joinDto(j)),
      tx: tx.map((t) => this.walletTxDto(t)),
      withdraws: withdraws.map((w) => this.withdrawDto(w)),
    };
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
    const [users, tournaments, joins, revenue, liveMatches, pendingWithdrawals] = await Promise.all([
      this.db.count(COLL.users),
      this.db.count(COLL.tournaments),
      this.db.count(COLL.joins),
      this.db.sum(COLL.walletTx, 'amount', [{ field: 'type', op: '==', value: 'debit' }]),
      this.db.count(COLL.tournaments, [{ field: 'status', op: '==', value: 'ongoing' }]),
      this.db.count(COLL.withdraws, [{ field: 'status', op: '==', value: 'pending' }]),
    ]);
    const value = { users, tournaments, joins, revenue: Math.abs(Number(revenue || 0)), liveMatches, pendingWithdrawals };
    this._statsCache = { at: Date.now(), value };
    return value;
  }

  async adminTournaments() {
    const rows = await this.db.query(COLL.tournaments, {
      orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 200,
    });
    return rows.map((t) => this.tournamentDto(t, true));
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
      status: data.status || 'upcoming',
      bannerUrl: data.image_url || null,
      rules: data.rules || '',
      roomId: data.room_id || '',
      roomPassword: data.room_password || '',
      roomVisible: !!(data.room_id && Number(data.room_visible) === 1),
      resultDeclared: false,
      createdBy: createdBy || null,
      createdAt: new Date(),
    });
    return id;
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
    if (data.game_id !== undefined) {
      if (!data.game_id) throw new RepoError('GAME_REQUIRED', 'Select a game for this match', 400);
      const game = await this.db.get(COLL.games, data.game_id);
      if (!game) throw new RepoError('GAME_NOT_FOUND', 'Select a valid game', 400);
      gameId = data.game_id;
      gameTitle = game.title || gameTitle;
    } else if (data.game !== undefined) {
      gameTitle = data.game;
    }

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
      status: data.status || cur.status,
      bannerUrl: data.image_url !== undefined ? (data.image_url || null) : (cur.bannerUrl || null),
      rules: data.rules !== undefined ? (data.rules || '') : (cur.rules || ''),
      roomId: data.room_id !== undefined ? (data.room_id || '') : (cur.roomId || ''),
      roomPassword: data.room_password !== undefined ? (data.room_password || '') : (cur.roomPassword || ''),
      roomVisible,
    });
  }

  // Deleting a tournament removes its join rows too, so no orphan docs are left
  // behind (chunked batched deletes, no transaction-limit risk).
  async deleteTournament(id) {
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

    // In-app notification for joined players only. Repeated releases must not
    // spam the inbox.
    if (firstRelease) {
      const joins = await this.db.query(COLL.joins, {
        where: [{ field: 'tournamentId', op: '==', value: String(id) }],
        limit: 500,
      });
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

    const counts = new Map();
    const titleToId = new Map(rows.map((g) => [String(g.title || ''), String(g.id)]));
    for (const t of upcoming) {
      let key = t.gameId ? String(t.gameId) : '';
      if (!key && t.game) key = titleToId.get(String(t.game)) || '';
      if (key) counts.set(key, (counts.get(key) || 0) + 1);
    }

    const games = rows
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
  async seedContent() {
    if (await this.db.count(COLL.games) === 0) {
      for (let i = 0; i < GAME_SEED.length; i++) {
        const g = GAME_SEED[i];
        await this.db.create(COLL.games, this.db.genId(), {
          title: g.title,
          subtitle: g.subtitle,
          imageUrl: `/assets/placeholders/games/${g.image}.svg`,
          order: i + 1,
          active: true,
          createdAt: new Date(),
        });
      }
      this._clearContentCache();
    }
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

  async addFcmToken(uid, token, isAdmin) {
    const col = isAdmin ? COLL.admins : COLL.users;
    const doc = await this.db.get(col, uid);
    if (!doc) throw new RepoError('NOT_FOUND', 'Not found', 404);
    const tokens = Array.isArray(doc.fcmTokens) ? doc.fcmTokens.slice() : [];
    if (!tokens.includes(token)) tokens.push(token);
    await this.db.update(col, uid, { fcmTokens: tokens.slice(0, 20) });
  }

  async removeFcmToken(uid, token, isAdmin) {
    const col = isAdmin ? COLL.admins : COLL.users;
    const doc = await this.db.get(col, uid);
    if (!doc) return;
    const tokens = (Array.isArray(doc.fcmTokens) ? doc.fcmTokens : []).filter((t) => t !== token);
    await this.db.update(col, uid, { fcmTokens: tokens });
  }
}

module.exports = { Repo, RepoError, COLL, RANK_PRIZE_SHARE };

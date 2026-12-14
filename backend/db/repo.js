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
        dto.game_id = j.inGameName || '';
        dto.join_status = j.status || 'joined';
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
    const [users, tournaments, joins, revenue] = await Promise.all([
      this.db.count(COLL.users),
      this.db.count(COLL.tournaments),
      this.db.count(COLL.joins),
      this.db.sum(COLL.walletTx, 'amount', [{ field: 'type', op: '==', value: 'debit' }]),
    ]);
    const value = { users, tournaments, joins, revenue };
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
    await this.db.create(COLL.tournaments, id, {
      title: data.title,
      game: data.game || 'Free Fire',
      gameId: data.game_id || null,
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

  async updateTournament(id, data) {
    const cur = await this.db.get(COLL.tournaments, id);
    if (!cur) throw new RepoError('NOT_FOUND', 'Not found', 404);
    let roomVisible = !!cur.roomVisible;
    if (data.room_visible !== undefined) roomVisible = Number(data.room_visible) === 1;
    if (data.room_id !== undefined && !data.room_id) roomVisible = false;
    await this.db.update(COLL.tournaments, id, {
      title: data.title,
      game: data.game,
      type: data.match_type,
      map: data.map,
      entryFee: Number(data.entry_fee || 0),
      prizePool: Number(data.prize_pool || 0),
      perKill: Number(data.per_kill || 0),
      maxPlayers: Number(data.slots_total || 0),
      startTime: data.match_time ? parseMatchTime(data.match_time) : cur.startTime,
      status: data.status || cur.status,
      roomId: data.room_id || '',
      roomPassword: data.room_password || '',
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
    await this.db.update(COLL.tournaments, id, { roomVisible: true });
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

    await this.db.update(COLL.tournaments, id, {
      resultDeclared: true, status: 'result', resultedAt: new Date(),
    });
    return { success: true, paid, results: computed };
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

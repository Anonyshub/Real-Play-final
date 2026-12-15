'use strict';
// Firestore driver. firebase-admin v14 is modular, so the app/firestore
// subpaths are required explicitly.

let _db = null;

// Render (and some shells) can wrap a pasted secret in quotes, and a
// single-line base64 value is easier to paste than multi-line JSON. Accept
// both without ever logging the secret.
function parseServiceAccount(raw) {
  let text = String(raw || '').trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      const unwrapped = JSON.parse(text);
      if (typeof unwrapped === 'string') text = unwrapped.trim();
    } catch (_) {
      text = text.slice(1, -1).trim();
    }
  } else if (text.startsWith("'") && text.endsWith("'")) {
    text = text.slice(1, -1).trim();
  }

  const candidates = [text];
  if (!text.startsWith('{')) {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8').trim();
      if (decoded.startsWith('{')) candidates.push(decoded);
    } catch (_) { /* not base64; the JSON check below reports it */ }
  }

  let creds = null;
  for (const candidate of candidates) {
    try {
      creds = JSON.parse(candidate);
      break;
    } catch (_) { /* try the next candidate */ }
  }
  if (!creds) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is not valid JSON. Paste the entire service-account file contents, or a base64 encoding of them.');
  }
  if (!creds.project_id || !creds.client_email || !creds.private_key) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is missing project_id, client_email or private_key. Use the service-account JSON downloaded from Firebase.');
  }
  return creds;
}

function boot() {
  if (_db) return _db;

  const { initializeApp, getApps, applicationDefault, cert } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');

  if (!getApps().length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (raw) {
      const creds = parseServiceAccount(raw);
      initializeApp({ credential: cert(creds), projectId: creds.project_id });
    } else {
      // GOOGLE_APPLICATION_CREDENTIALS or the platform's metadata server.
      initializeApp({ credential: applicationDefault() });
    }
  }

  _db = getFirestore();
  if (typeof _db.settings === 'function') {
    _db.settings({ ignoreUndefinedProperties: true });
  }
  return _db;
}

class FirestoreDriver {
  constructor() {
    this.name = 'firestore';
    // Firebase v14 exports are loaded on first use so that a memory-driver test
    // run does not need the SDK initialised.
    this._timestamp = null;
  }

  get db() {
    return boot();
  }

  _ts() {
    if (!this._timestamp) {
      const { Timestamp } = require('firebase-admin/firestore');
      this._timestamp = Timestamp;
    }
    return this._timestamp;
  }

  _in(v) {
    if (v instanceof Date) return this._ts().fromDate(v);
    if (Array.isArray(v)) return v.map((x) => this._in(x));
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      const o = {};
      for (const k of Object.keys(v)) {
        if (v[k] !== undefined) o[k] = this._in(v[k]);
      }
      return o;
    }
    return v;
  }

  _out(v) {
    if (v && typeof v.toDate === 'function' && v.seconds !== undefined) return v.toDate();
    if (Array.isArray(v)) return v.map((x) => this._out(x));
    if (v && typeof v === 'object') {
      const o = {};
      for (const k of Object.keys(v)) o[k] = this._out(v[k]);
      return o;
    }
    return v;
  }

  _doc(snap) {
    if (!snap || !snap.exists) return null;
    const data = this._out(snap.data());
    return Object.assign({ id: snap.id }, data);
  }

  _build(base, opts = {}) {
    let q = base;
    for (const w of opts.where || []) q = q.where(w.field, w.op, this._in(w.value));
    for (const o of opts.orderBy || []) q = q.orderBy(o.field, o.dir || 'asc');
    if (opts.startAfter !== undefined) q = q.startAfter(this._in(opts.startAfter));
    if (opts.offset) q = q.offset(Number(opts.offset) || 0);
    if (opts.limit) q = q.limit(opts.limit);
    return q;
  }

  genId() {
    return this.db.collection('_ids').doc().id;
  }

  async get(col, id) {
    if (id === undefined || id === null || id === '') return null;
    const snap = await this.db.collection(col).doc(String(id)).get();
    return this._doc(snap);
  }

  async getMany(col, ids) {
    const list = (ids || []).filter((x) => x !== undefined && x !== null && x !== '');
    if (!list.length) return [];
    const refs = list.map((id) => this.db.collection(col).doc(String(id)));
    const snaps = await this.db.getAll(...refs);
    return snaps.map((s) => this._doc(s)).filter(Boolean);
  }

  async query(col, opts = {}) {
    const q = this._build(this.db.collection(col), opts);
    const snap = await q.get();
    return snap.docs.map((d) => this._doc(d));
  }

  async count(col, where = []) {
    const q = this._build(this.db.collection(col), { where });
    if (typeof q.count === 'function') {
      const snap = await q.count().get();
      return snap.data().count;
    }
    const snap = await q.get();
    return snap.size;
  }

  async sum(col, field, where = []) {
    const q = this._build(this.db.collection(col), { where });
    try {
      const { AggregateField } = require('firebase-admin/firestore');
      const snap = await q.aggregate({ total: AggregateField.sum(field) }).get();
      return Number(snap.data().total || 0);
    } catch (e) {
      const snap = await q.get();
      let total = 0;
      snap.docs.forEach((d) => { total += Number(d.data()[field] || 0); });
      return total;
    }
  }

  async create(col, id, data) {
    const ref = id ? this.db.collection(col).doc(String(id)) : this.db.collection(col).doc();
    await ref.create(this._in(data));
    return { id: ref.id };
  }

  async set(col, id, data, opts = {}) {
    const ref = this.db.collection(col).doc(String(id));
    await ref.set(this._in(data), { merge: !!opts.merge });
    return { id: ref.id };
  }

  async update(col, id, patch) {
    await this.db.collection(col).doc(String(id)).update(this._in(patch));
    return { id: String(id) };
  }

  async delete(col, id) {
    await this.db.collection(col).doc(String(id)).delete();
  }

  // Batched deletes, well under the 500-write commit limit.
  async deleteMany(col, ids) {
    const list = (ids || []).filter(Boolean).map(String);
    let deleted = 0;
    for (let i = 0; i < list.length; i += 400) {
      const batch = this.db.batch();
      for (const id of list.slice(i, i + 400)) {
        batch.delete(this.db.collection(col).doc(id));
        deleted++;
      }
      await batch.commit();
    }
    return deleted;
  }

  async runTransaction(fn) {
    const self = this;
    return this.db.runTransaction(async (t) => {
      const tx = {
        get: async (col, id) => {
          if (id === undefined || id === null || id === '') return null;
          const snap = await t.get(self.db.collection(col).doc(String(id)));
          return self._doc(snap);
        },
        query: async (col, opts = {}) => {
          const q = self._build(self.db.collection(col), opts);
          const snap = await t.get(q);
          return snap.docs.map((d) => self._doc(d));
        },
        create: (col, id, data) => {
          const ref = id ? self.db.collection(col).doc(String(id)) : self.db.collection(col).doc();
          t.create(ref, self._in(data));
          return ref.id;
        },
        set: (col, id, data, opts = {}) => {
          t.set(self.db.collection(col).doc(String(id)), self._in(data), { merge: !!opts.merge });
        },
        update: (col, id, patch) => {
          t.update(self.db.collection(col).doc(String(id)), self._in(patch));
        },
        delete: (col, id) => {
          t.delete(self.db.collection(col).doc(String(id)));
        },
      };
      return fn(tx);
    });
  }
}

module.exports = { FirestoreDriver, boot };

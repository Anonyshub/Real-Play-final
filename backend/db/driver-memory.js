'use strict';
// In-memory driver implementing the exact same primitive interface as
// driver-firestore.js. Used by the test suite when the Firestore emulator is
// not available, so the repository/route logic is exercised for real.

const { randomUUID } = require('crypto');

function clone(v) {
  if (v === undefined) return undefined;
  if (v instanceof Date) return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = clone(v[k]);
    return o;
  }
  return v;
}

function val(v) {
  return v instanceof Date ? v.getTime() : v;
}

function cmp(a, b) {
  const x = val(a), y = val(b);
  if (x === y) return 0;
  return x < y ? -1 : 1;
}

function matches(doc, where) {
  for (const w of where || []) {
    const have = doc[w.field];
    const want = w.value;
    switch (w.op) {
      case '==': if (val(have) !== val(want)) return false; break;
      case '!=': if (val(have) === val(want)) return false; break;
      case '>':  if (!(cmp(have, want) > 0)) return false; break;
      case '>=': if (!(cmp(have, want) >= 0)) return false; break;
      case '<':  if (!(cmp(have, want) < 0)) return false; break;
      case '<=': if (!(cmp(have, want) <= 0)) return false; break;
      case 'in': if (!(w.value || []).some((v) => val(v) === val(have))) return false; break;
      case 'array-contains': if (!Array.isArray(have) || !have.some((v) => val(v) === val(want))) return false; break;
      default: throw new Error('Unsupported operator: ' + w.op);
    }
  }
  return true;
}

class MemoryDriver {
  constructor() {
    this.cols = new Map();
    this._lock = Promise.resolve();
    this.name = 'memory';
  }

  _c(name) {
    if (!this.cols.has(name)) this.cols.set(name, new Map());
    return this.cols.get(name);
  }

  genId() {
    return randomUUID().replace(/-/g, '').slice(0, 20);
  }

  async get(col, id) {
    const d = this._c(col).get(String(id));
    return d ? Object.assign({ id: String(id) }, clone(d)) : null;
  }

  async getMany(col, ids) {
    const out = [];
    for (const id of ids || []) {
      const d = await this.get(col, id);
      if (d) out.push(d);
    }
    return out;
  }

  async query(col, opts = {}) {
    const { where = [], orderBy = [], limit, startAfter } = opts;
    let rows = [...this._c(col).entries()]
      .map(([id, d]) => Object.assign({ id }, d))
      .filter((d) => matches(d, where));

    for (let i = orderBy.length - 1; i >= 0; i--) {
      const { field, dir } = orderBy[i];
      const sign = dir === 'desc' ? -1 : 1;
      rows.sort((a, b) => sign * cmp(a[field], b[field]));
    }

    if (startAfter !== undefined && orderBy.length) {
      const field = orderBy[0].field;
      const sign = orderBy[0].dir === 'desc' ? -1 : 1;
      rows = rows.filter((r) => sign * cmp(r[field], startAfter) > 0);
    }

    if (opts.offset) rows = rows.slice(Number(opts.offset) || 0);
    if (limit) rows = rows.slice(0, limit);
    return rows.map(clone);
  }

  async count(col, where = []) {
    let n = 0;
    for (const d of this._c(col).values()) if (matches(d, where)) n++;
    return n;
  }

  async sum(col, field, where = []) {
    let total = 0;
    for (const d of this._c(col).values()) if (matches(d, where)) total += Number(d[field] || 0);
    return total;
  }

  async create(col, id, data) {
    const key = String(id);
    if (this._c(col).has(key)) {
      const e = new Error('Document already exists: ' + col + '/' + key);
      e.code = 6;
      throw e;
    }
    this._c(col).set(key, clone(data));
    return { id: key };
  }

  async set(col, id, data, opts = {}) {
    const key = String(id);
    const prev = opts.merge ? this._c(col).get(key) || {} : {};
    this._c(col).set(key, Object.assign({}, clone(prev), clone(data)));
    return { id: key };
  }

  async update(col, id, patch) {
    const key = String(id);
    const cur = this._c(col).get(key);
    if (!cur) {
      const e = new Error('Document not found: ' + col + '/' + key);
      e.code = 5;
      throw e;
    }
    this._c(col).set(key, Object.assign({}, cur, clone(patch)));
    return { id: key };
  }

  async delete(col, id) {
    this._c(col).delete(String(id));
  }

  async deleteMany(col, ids) {
    for (const id of ids || []) this._c(col).delete(String(id));
    return (ids || []).length;
  }

  // Serialized, all-or-nothing transaction with the same read/write helpers as
  // the Firestore driver.
  async runTransaction(fn) {
    const run = this._lock.then(async () => {
      const backup = new Map();
      for (const [name, map] of this.cols) {
        backup.set(name, new Map([...map].map(([k, v]) => [k, clone(v)])));
      }
      const self = this;
      let wrote = false;
      const mustReadFirst = () => {
        if (wrote) {
          const e = new Error('Firestore transactions require all reads before all writes');
          e.code = 9;
          throw e;
        }
      };
      const tx = {
        get: (c, id) => { mustReadFirst(); return self.get(c, id); },
        query: (c, o) => { mustReadFirst(); return self.query(c, o); },
        create: (c, id, d) => { wrote = true; return self.create(c, id, d); },
        set: (c, id, d, o) => { wrote = true; return self.set(c, id, d, o || {}); },
        update: (c, id, p) => { wrote = true; return self.update(c, id, p); },
        delete: (c, id) => { wrote = true; return self.delete(c, id); },
      };
      try {
        return await fn(tx);
      } catch (err) {
        this.cols = backup;
        throw err;
      }
    });
    this._lock = run.then(() => {}, () => {});
    return run;
  }
}

module.exports = { MemoryDriver };

/* In-memory Firestore for the PMS multi-user checks. Beyond the desk fake it has: transactions with optimistic-concurrency retry (a doc read
 * then changed by someone else aborts and re-runs the callback) and the real "all reads before writes" rule, collection groups, where
 * (== in array-contains < <= > >=), orderBy/limit/startAfter(documentId), count(), listDocuments(), batches, create() with ALREADY_EXISTS,
 * and the FieldValue sentinels of firebase-admin (increment, arrayUnion, delete, serverTimestamp). Also a fake admin.auth(). */
const admin = require("firebase-admin");
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const kind = (v) => (v && typeof v === "object" && v.constructor ? v.constructor.name : "");
let auto = 0;
const getPath = (o, p) => p.split(".").reduce((a, k) => (a == null ? undefined : a[k]), o);
function resolve(cur, data, merge) {
  const next = merge ? { ...cur } : {};
  for (const [k, v] of Object.entries(data)) {
    const t = kind(v);
    if (t === "DeleteTransform") delete next[k];
    else if (t === "NumericIncrementTransform") next[k] = (Number(next[k]) || 0) + v.operand;
    else if (t === "ArrayUnionTransform") next[k] = [...new Set([...(next[k] || []), ...v.elements])];
    else if (t === "ServerTimestampTransform") next[k] = new Date().toISOString();
    else next[k] = clone(v);
  }
  return next;
}
class Err extends Error { constructor(code, m) { super(m); this.code = code; } }
class Snap { constructor(path, data) { this.ref = new DocRef(path); this.id = this.ref.id; this._d = data; this.exists = data !== undefined; } data() { return clone(this._d); } }
class QSnap { constructor(docs) { this.docs = docs; this.size = docs.length; this.empty = !docs.length; } }
class DocRef {
  constructor(path) { this.path = path; this.id = path.split("/").pop(); }
  get parent() { return new CollRef(this.path.split("/").slice(0, -1).join("/")); }
  collection(n) { return new CollRef(`${this.path}/${n}`); }
  get _db() { return DB.cur; }
  async get() { return new Snap(this.path, DB.cur.docs.get(this.path)); }
  async set(d, o) { DB.cur.write(this.path, resolve(DB.cur.docs.get(this.path) || {}, d, !!(o && o.merge))); }
  async create(d) { if (DB.cur.docs.has(this.path)) throw new Err(6, `ALREADY_EXISTS ${this.path}`); DB.cur.write(this.path, resolve({}, d, false)); }
  async update(d) { if (!DB.cur.docs.has(this.path)) throw new Err(5, `NOT_FOUND ${this.path}`); DB.cur.write(this.path, resolve(DB.cur.docs.get(this.path), d, true)); }
  async delete() { DB.cur.remove(this.path); }
}
class Query {
  constructor(base, filters = [], order = null, lim = null, after = null, group = false) { Object.assign(this, { base, filters, order, lim, after, group }); }
  where(f, op, v) { return new Query(this.base, [...this.filters, [f, op, v]], this.order, this.lim, this.after, this.group); }
  orderBy(f) { return new Query(this.base, this.filters, f, this.lim, this.after, this.group); }
  limit(n) { return new Query(this.base, this.filters, this.order, n, this.after, this.group); }
  startAfter(x) { return new Query(this.base, this.filters, this.order, this.lim, typeof x === "string" ? x : x.id, this.group); }
  select() { return this; }
  _match() {
    const out = [];
    for (const [p, d] of DB.cur.docs) {
      const parts = p.split("/"); const col = parts.slice(0, -1).join("/");
      if (this.group ? parts[parts.length - 2] !== this.base : col !== this.base) continue;
      if (this.filters.every(([f, op, v]) => { const x = getPath(d, f); return op === "==" ? x === v : op === "in" ? v.includes(x) : op === "array-contains" ? Array.isArray(x) && x.includes(v) : op === "<" ? x < v : op === "<=" ? x <= v : op === ">" ? x > v : op === ">=" ? x >= v : op === "!=" ? x !== v : false; })) out.push(new Snap(p, d));
    }
    const key = (s) => (this.order && typeof this.order === "string" && this.order !== "__name__" ? getPath(s._d, this.order) : s.id);
    out.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    let r = out; if (this.after != null) r = r.filter((s) => key(s) > (typeof this.after === "string" && this.order && this.order !== "__name__" ? this.after : this.after));
    return this.lim != null ? r.slice(0, this.lim) : r;
  }
  async get() { if (DB.cur.tx && DB.cur.tx.wrote) throw new Error("Firestore transactions require all reads to be executed before all writes."); const docs = this._match(); if (DB.cur.tx) docs.forEach((s) => DB.cur.tx.reads.set(s.ref.path, DB.cur.ver.get(s.ref.path) || 0)); return new QSnap(docs); }
  count() { return { get: async () => ({ data: () => ({ count: this._match().length }) }) }; }
}
class CollRef extends Query {
  constructor(path) { super(path); this.path = path; this.id = path.split("/").pop(); }
  get parent() { const p = this.path.split("/").slice(0, -1).join("/"); return p ? new DocRef(p) : null; }
  doc(id) { return new DocRef(`${this.path}/${id || `auto${++auto}`}`); }
  async add(d) { const r = this.doc(); await r.set(d); return r; }
  async listDocuments() { const ids = new Set(); for (const p of DB.cur.docs.keys()) if (p.startsWith(this.path + "/")) ids.add(p.slice(this.path.length + 1).split("/")[0]); return [...ids].map((i) => this.doc(i)); }
}
// the tests rely on a single current db at a time
class DB {
  constructor() { this.docs = new Map(); this.ver = new Map(); this.tx = null; this.chain = Promise.resolve(); DB.cur = this; }
  use() { DB.cur = this; return this; }
  write(p, d) { this.docs.set(p, d); this.ver.set(p, (this.ver.get(p) || 0) + 1); if (this.tx) this.tx.wrote = true; }
  remove(p) { this.docs.delete(p); this.ver.set(p, (this.ver.get(p) || 0) + 1); }
  doc(p) { return new DocRef(p); }
  collection(p) { return new CollRef(p); }
  collectionGroup(n) { return new Query(n, [], null, null, null, true); }
  seed(map) { for (const [p, d] of Object.entries(map)) this.docs.set(p, clone(d)); return this; }
  get(p) { return clone(this.docs.get(p)); }
  list(prefix) { return [...this.docs.keys()].filter((p) => p.startsWith(prefix)).sort(); }
  batch() {
    const ops = [];
    const b = { set: (r, d, o) => (ops.push(() => r.set(d, o)), b), update: (r, d) => (ops.push(() => r.update(d)), b), create: (r, d) => (ops.push(() => r.create(d)), b), delete: (r) => (ops.push(() => r.delete()), b),
      commit: async () => { DB.cur = this; for (const o of ops) await o(); } };
    return b;
  }
  async runTransaction(fn, opts, tries = 0) {
    const max = (opts && opts.maxAttempts) || 5;   // same default as the Admin SDK: contention beyond it ABORTS
    DB.cur = this;
    const tx = { reads: new Map(), wrote: false, pending: [] };
    const t = {
      get: async (x) => { DB.cur = this; if (tx.wrote) throw new Error("Firestore transactions require all reads to be executed before all writes."); DB.cur.tx = tx; try { if (x instanceof DocRef) { tx.reads.set(x.path, this.ver.get(x.path) || 0); return await x.get(); } return await x.get(); } finally { DB.cur.tx = null; } },
      set: (r, d, o) => { tx.wrote = true; tx.pending.push(() => r.set(d, o)); return t; },
      update: (r, d) => { tx.wrote = true; tx.pending.push(() => r.update(d)); return t; },
      create: (r, d) => { tx.wrote = true; tx.pending.push(() => r.create(d)); return t; },
      delete: (r) => { tx.wrote = true; tx.pending.push(() => r.delete()); return t; },
    };
    const res = await fn(t);
    await Promise.resolve();                        // let a concurrent transaction commit first: this is what makes retries real
    for (const [p, v] of tx.reads) if ((this.ver.get(p) || 0) !== v) { if (tries + 1 >= max) throw new Error("ABORTED: too much contention"); return this.runTransaction(fn, opts, tries + 1); }
    DB.cur = this; for (const w of tx.pending) await w();
    return res;
  }
}
DB.cur = null;

/** Fake admin.auth(): records claims and revocations. */
function fakeAuth(users = {}) {
  const st = { users: { ...users }, revoked: [], created: [], deleted: [] };
  const api = {
    getUser: async (uid) => { if (!st.users[uid]) { const e = new Error("nf"); e.code = "auth/user-not-found"; throw e; } return { uid, customClaims: st.users[uid].claims || {} }; },
    setCustomUserClaims: async (uid, c) => { if (!st.users[uid]) { const e = new Error("nf"); e.code = "auth/user-not-found"; throw e; } st.users[uid].claims = c; },
    revokeRefreshTokens: async (uid) => { st.revoked.push(uid); },
    createUser: async (o) => { if (st.users[o.uid]) { const e = new Error("exists"); e.code = "auth/uid-already-exists"; throw e; } st.users[o.uid] = { claims: {}, ...o }; st.created.push(o.uid); return { uid: o.uid }; },
    deleteUser: async (uid) => { delete st.users[uid]; st.deleted.push(uid); },
    updateUser: async () => ({}),
  };
  Object.defineProperty(admin, "auth", { value: () => api, configurable: true, writable: true });
  return st;
}
module.exports = { DB, fakeAuth };

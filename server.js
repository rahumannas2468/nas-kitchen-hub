'use strict';
/*
 * NAS Kitchen Hub — server edition (v1)
 * Node 22+, no npm dependencies: node:http, node:sqlite, node:crypto.
 * Same stack as the NAS Hotel Ops app, tables prefixed kc_ so it can be merged into OPS later.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.KC_DATA_DIR || path.join(__dirname, 'data', 'live');
const FILES_DIR = process.env.KC_FILES_DIR || path.join(DATA_DIR, 'files');
const SECURE_COOKIE = process.env.KC_SECURE_COOKIE === '1';
const SESSION_HOURS = Number(process.env.KC_SESSION_HOURS || 12);
const PUBLIC = path.join(__dirname, 'public');
const SEED = path.join(__dirname, 'data', 'seed-state.json');
const PERMS = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'perms.json'), 'utf8'));
PERMS.admin = ['*'];
PERMS.accountant = [...new Set([...PERMS.accountant])];
PERMS.chef = [...new Set([...PERMS.chef])];
const ROLES = ['admin', 'accountant', 'chef'];

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(FILES_DIR, { recursive: true });

/* ------------------------------------------------------------------ database */
const db = new DatabaseSync(path.join(DATA_DIR, 'kitchen.db'));
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS kc_users(id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
  pw_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, last_login TEXT, created_at TEXT NOT NULL, failed INTEGER NOT NULL DEFAULT 0, locked_until TEXT);
CREATE TABLE IF NOT EXISTS kc_sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES kc_users(id), created_at TEXT NOT NULL, expires_at TEXT NOT NULL, ip TEXT);
CREATE TABLE IF NOT EXISTS kc_records(coll TEXT NOT NULL, id TEXT NOT NULL, json TEXT, ver INTEGER NOT NULL, chg INTEGER NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(coll,id));
CREATE INDEX IF NOT EXISTS kc_records_chg ON kc_records(chg);
CREATE TABLE IF NOT EXISTS kc_singles(key TEXT PRIMARY KEY, json TEXT NOT NULL, ver INTEGER NOT NULL, chg INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT);
CREATE INDEX IF NOT EXISTS kc_singles_chg ON kc_singles(chg);
CREATE TABLE IF NOT EXISTS kc_seq(prefix TEXT PRIMARY KEY, n INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kc_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kc_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, server_at TEXT NOT NULL, user_id TEXT, user_name TEXT, role TEXT,
  action TEXT, entity TEXT, ref TEXT, detail TEXT, extra TEXT, ip TEXT);
CREATE TABLE IF NOT EXISTS kc_files(id TEXT PRIMARY KEY, mime TEXT, size INTEGER, sha256 TEXT, path TEXT, previews TEXT, uploaded_by TEXT, uploaded_at TEXT);
`);
const now = () => new Date().toISOString();
const meta = (k, v) => { if (v === undefined) { const r = db.prepare('SELECT value FROM kc_meta WHERE key=?').get(k); return r ? r.value : null; } db.prepare('INSERT INTO kc_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v)); };
function nextChg() { const n = Number(meta('chg') || 0) + 1; meta('chg', n); return n; }
function tx(fn) { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }

/* State layout: top-level arrays of records -> collections; cafe.items/sales/closes too; everything else -> singletons. */
const COLLS = ['ingredients', 'suppliers', 'dishes', 'flags', 'customers', 'orders', 'extras', 'purchaseRequests', 'invoices', 'stock', 'counts', 'waste', 'cafe.items', 'cafe.sales'];
const SERVER_ONLY = new Set(['users', 'audit', 'seq']);

function seedIfEmpty() {
  if (meta('seeded')) return;
  const st = JSON.parse(fs.readFileSync(SEED, 'utf8'));
  tx(() => {
    const chg = nextChg(); const at = now();
    const insR = db.prepare('INSERT INTO kc_records(coll,id,json,ver,chg,updated_at,updated_by) VALUES(?,?,?,?,?,?,?)');
    const insS = db.prepare('INSERT INTO kc_singles(key,json,ver,chg,updated_at,updated_by) VALUES(?,?,?,?,?,?)');
    for (const [k, v] of Object.entries(st)) {
      if (SERVER_ONLY.has(k)) continue;
      if (k === 'cafe') {
        for (const [ck, cv] of Object.entries(v)) {
          const key = 'cafe.' + ck;
          if (COLLS.includes(key)) cv.forEach(r => insR.run(key, r.id, JSON.stringify(r), 1, chg, at, 'seed'));
          else insS.run(key, JSON.stringify(cv), 1, chg, at, 'seed');
        }
      } else if (COLLS.includes(k)) v.forEach(r => insR.run(k, r.id, JSON.stringify(r), 1, chg, at, 'seed'));
      else insS.run(k, JSON.stringify(v), 1, chg, at, 'seed');
    }
    const insQ = db.prepare('INSERT INTO kc_seq(prefix,n) VALUES(?,?) ON CONFLICT(prefix) DO UPDATE SET n=MAX(n,excluded.n)');
    for (const [p, n] of Object.entries(st.seq || {})) if (p !== 'U') insQ.run(p, n);
    meta('seeded', at);
  });
  console.log('[kc] seeded initial data from Excel import (no sample customers/orders).');
}
seedIfEmpty();

/* ------------------------------------------------------------------ users & sessions */
function hashPw(pw) { const salt = crypto.randomBytes(16); const h = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }); return 'scrypt$' + salt.toString('hex') + '$' + h.toString('hex'); }
function checkPw(pw, stored) { try { const [k, s, h] = stored.split('$'); if (k !== 'scrypt') return false; const x = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64, { N: 16384, r: 8, p: 1 }); return crypto.timingSafeEqual(x, Buffer.from(h, 'hex')); } catch (e) { return false; } }
function nextSeq(prefix) { const r = db.prepare('INSERT INTO kc_seq(prefix,n) VALUES(?,1) ON CONFLICT(prefix) DO UPDATE SET n=n+1 RETURNING n').get(prefix); return r.n; }
const fmtId = (p, n) => p + String(n).padStart(p === 'I' ? 3 : 2, '0');
function createUser({ username, name, role, password }, by) {
  username = String(username || '').trim().toLowerCase(); name = String(name || '').trim();
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) throw httpErr(400, 'Username: 3–32 letters/digits');
  if (!name) throw httpErr(400, 'Name required');
  if (!ROLES.includes(role)) throw httpErr(400, 'Bad role');
  if (String(password || '').length < 8) throw httpErr(400, 'Password: at least 8 characters');
  if (db.prepare('SELECT 1 FROM kc_users WHERE username=?').get(username)) throw httpErr(409, 'Username already exists');
  let id; do { id = fmtId('U', nextSeq('U')); } while (db.prepare('SELECT 1 FROM kc_users WHERE id=?').get(id));
  db.prepare('INSERT INTO kc_users(id,username,name,role,pw_hash,active,created_at) VALUES(?,?,?,?,?,1,?)').run(id, username, name, role, hashPw(password), now());
  return id;
}
const publicUser = u => ({ id: u.id, username: u.username, name: u.name, role: u.role, active: !!u.active, lastLogin: u.last_login || null });
function bootstrapAdmin() {
  const n = db.prepare('SELECT COUNT(*) c FROM kc_users').get().c;
  if (n) return;
  const u = process.env.KC_ADMIN_USERNAME, p = process.env.KC_ADMIN_PASSWORD;
  if (u && p) { createUser({ username: u, name: process.env.KC_ADMIN_NAME || 'Administrator', role: 'admin', password: p }); console.log('[kc] first admin created:', u); }
  else console.log('[kc] no users yet — set KC_ADMIN_USERNAME / KC_ADMIN_PASSWORD or run: node scripts/create-user.js');
}
bootstrapAdmin();

function parseCookies(h) { const o = {}; (h || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return o; }
const tokenHash = t => crypto.createHash('sha256').update(t).digest('hex');
function sessionUser(req) {
  const tok = parseCookies(req.headers.cookie).kc_session; if (!tok) return null;
  const s = db.prepare('SELECT * FROM kc_sessions WHERE token_hash=?').get(tokenHash(tok));
  if (!s || s.expires_at < now()) return null;
  const u = db.prepare('SELECT * FROM kc_users WHERE id=?').get(s.user_id);
  if (!u || !u.active) return null;
  return u;
}
const can = (u, p) => { const ps = PERMS[u.role] || []; return ps.includes('*') || ps.includes(p); };
const canAny = (u, ...ps) => ps.some(p => can(u, p));

/* ------------------------------------------------------------------ server-side rules for every write */
const same = (a, b, keys) => keys.every(k => JSON.stringify(a ? a[k] : undefined) === JSON.stringify(b ? b[k] : undefined));
const changed = (a, b, k) => JSON.stringify(a ? a[k] : undefined) !== JSON.stringify(b ? b[k] : undefined);
const RULES = {
  ingredients: (u, b, a) => canAny(u, 'price.ingredient', 'edit.minstock', 'review.invoice') || 'ingredients',
  suppliers: (u, b, a) => canAny(u, 'edit.supplier', 'approve.supplier', 'review.invoice') || 'suppliers',
  flags: (u, b, a) => can(u, 'resolve.review') || 'review flags',
  dishes: (u, b, a) => {
    if (can(u, '*')) return true;
    const priceSame = same(b, a, ['price', 'priceHistory']);
    if (canAny(u, 'edit.recipe', 'toggle.dish', 'create.dish') && priceSame) return true;
    if (can(u, 'approve.price') && same(b, a, ['lines', 'versions', 'portions'])) return true;
    return 'menu prices / recipes';
  },
  customers: (u) => canAny(u, 'edit.customer', 'edit.packing') || 'customers',
  orders: (u, b, a) => b ? (canAny(u, 'edit.order', 'status.order', 'post.roomcharge', 'edit.packing') || 'orders') : (can(u, 'edit.order') || 'new orders'),
  extras: (u) => can(u, 'edit.production') || 'production extras',
  purchaseRequests: (u, b, a) => {
    if (!canAny(u, 'create.pr', 'approve.pr')) return 'purchase requests';
    if (changed(b, a, 'status') && ['approved', 'returned', 'rejected'].includes(a && a.status) && !can(u, 'approve.pr')) return 'purchase request approval';
    return true;
  },
  invoices: (u, b, a) => {
    if (!canAny(u, 'upload.invoice', 'review.invoice')) return 'invoices';
    if (b && a && changed(b, a, 'status')) {
      if (['in_review', 'approved', 'posted', 'rejected', 'returned'].includes(a.status) && !can(u, 'review.invoice')) return 'invoice review';
      if (a.status === 'approved' || a.status === 'posted') {
        if (a.approvedById !== u.id) return 'invoice approval (approver must be the signed-in user)';
        if (a.createdById === u.id || a.submittedById === u.id) return 'approving your own invoice';
      }
    }
    if (b && ['approved', 'posted'].includes(b.status) && !can(u, '*') && changed(b, a, 'lines')) return 'changing an approved invoice';
    return true;
  },
  stock: (u, b, a) => (!b ? true : (can(u, '*') || 'stock movements are append-only')),
  counts: (u, b, a) => {
    if (!canAny(u, 'count.stock', 'approve.count')) return 'stock counts';
    if (b && a && changed(b, a, 'status') && a.status === 'approved') {
      if (!can(u, 'approve.count')) return 'count approval';
      if ((a.createdById && a.createdById === u.id) || (a.submittedById && a.submittedById === u.id)) return 'approving your own count';
    }
    return true;
  },
  waste: (u, b, a) => (!b ? (can(u, 'record.waste') || 'waste') : (can(u, 'void.waste') || 'voiding waste')),
  'cafe.items': (u) => canAny(u, 'edit.cafe.recipe', 'edit.cafe.price', 'confirm.cafe.vat') || 'coffee shop menu',
  'cafe.sales': (u) => canAny(u, 'import.sales', 'close.day') || 'coffee shop sales',
};
const SINGLE_RULES = {
  settings: u => canAny(u, 'edit.settings', 'confirm.settings'),
  settingsMeta: u => canAny(u, 'edit.settings', 'confirm.settings'),
  packing: u => can(u, 'edit.packing'),
  aliases: u => canAny(u, 'upload.invoice', 'review.invoice'),
  'cafe.settings': u => canAny(u, 'edit.cafe.price', 'confirm.cafe.vat'),
  'cafe.settingsMeta': u => canAny(u, 'edit.cafe.price', 'confirm.cafe.vat'),
  'cafe.aliases': u => canAny(u, 'import.sales', 'edit.cafe.recipe'),
  'cafe.mapping': u => canAny(u, 'import.sales'),
  'cafe.closes': u => canAny(u, 'close.day'),
};
const DELETABLE = new Set(['extras']);

function httpErr(status, msg, extra) { const e = new Error(msg); e.status = status; e.extra = extra; return e; }

/* ------------------------------------------------------------------ state */
function loadState() {
  const st = { cafe: {} };
  for (const r of db.prepare('SELECT key,json FROM kc_singles').all()) { if (r.key.startsWith('cafe.')) st.cafe[r.key.slice(5)] = JSON.parse(r.json); else st[r.key] = JSON.parse(r.json); }
  for (const c of COLLS) { const arr = db.prepare('SELECT json FROM kc_records WHERE coll=? AND deleted=0 ORDER BY rowid').all(c).map(r => JSON.parse(r.json)); if (c.startsWith('cafe.')) st.cafe[c.slice(5)] = arr; else st[c] = arr; }
  st.seq = Object.fromEntries(db.prepare('SELECT prefix,n FROM kc_seq').all().map(r => [r.prefix, r.n]));
  st.users = db.prepare('SELECT * FROM kc_users ORDER BY id').all().map(publicUser);
  st.audit = db.prepare('SELECT * FROM kc_audit ORDER BY id DESC LIMIT 3000').all().map(auditRow);
  const vers = {};
  for (const r of db.prepare('SELECT coll,id,ver FROM kc_records WHERE deleted=0').all()) (vers[r.coll] = vers[r.coll] || {})[r.id] = r.ver;
  const sver = Object.fromEntries(db.prepare('SELECT key,ver FROM kc_singles').all().map(r => [r.key, r.ver]));
  return { state: st, vers, sver, chg: Number(meta('chg') || 0), auditId: (db.prepare('SELECT MAX(id) m FROM kc_audit').get().m || 0) };
}
function auditRow(r) { let x = {}; try { x = r.extra ? JSON.parse(r.extra) : {}; } catch (e) { } return { ...x, at: r.at, userId: r.user_id, userName: r.user_name, role: r.role, action: r.action, entity: r.entity, ref: r.ref, detail: r.detail, _aid: r.id }; }
function insertAudit(u, e, ip) {
  const { at, action, entity, ref, detail, userId, userName, role, _aid, ...extra } = e || {};
  db.prepare('INSERT INTO kc_audit(at,server_at,user_id,user_name,role,action,entity,ref,detail,extra,ip) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(String(at || now()), now(), u ? u.id : null, u ? u.name : 'system', u ? u.role : '', String(action || ''), String(entity || ''), ref == null ? null : String(ref), String(detail || '').slice(0, 2000), JSON.stringify(extra).slice(0, 20000), ip || null);
}

function applySync(u, body, ip) {
  const { records = [], singles = [], audit = [] } = body || {};
  if (records.length > 5000 || singles.length > 100 || audit.length > 500) throw httpErr(413, 'Too many changes in one request');
  return tx(() => {
    const getR = db.prepare('SELECT * FROM kc_records WHERE coll=? AND id=?');
    const conflicts = [];
    for (const c of records) {
      if (!COLLS.includes(c.coll)) throw httpErr(403, 'Unknown collection ' + c.coll);
      const row = getR.get(c.coll, String(c.id));
      const curVer = row && !row.deleted ? row.ver : 0;
      if ((c.baseVer || 0) !== curVer) conflicts.push({ coll: c.coll, id: c.id, server: curVer, base: c.baseVer || 0 });
    }
    for (const s of singles) {
      if (SERVER_ONLY.has(s.key)) throw httpErr(403, 'Read-only: ' + s.key);
      const row = db.prepare('SELECT ver FROM kc_singles WHERE key=?').get(s.key);
      if ((s.baseVer || 0) !== (row ? row.ver : 0)) conflicts.push({ key: s.key, server: row ? row.ver : 0, base: s.baseVer || 0 });
    }
    if (conflicts.length) throw httpErr(409, 'Someone else changed the same data. Your screen has been refreshed — please check and repeat the change.', { conflicts });
    for (const c of records) {
      const row = getR.get(c.coll, String(c.id));
      const before = row && !row.deleted ? JSON.parse(row.json) : null;
      const after = c.json == null ? null : c.json;
      if (after && String(after.id) !== String(c.id)) throw httpErr(400, 'Record id mismatch');
      if (!after && !DELETABLE.has(c.coll) && !can(u, '*')) throw httpErr(403, 'Records cannot be deleted here (' + c.coll + ') — deactivate or void with a reason instead.');
      const rule = RULES[c.coll]; const ok = rule ? rule(u, before, after) : can(u, '*');
      if (ok !== true) throw httpErr(403, 'Not allowed for your role: ' + (typeof ok === 'string' ? ok : c.coll));
    }
    for (const s of singles) {
      const rule = SINGLE_RULES[s.key];
      const ok = rule ? rule(u) : can(u, '*');
      if (!ok) throw httpErr(403, 'Not allowed for your role: ' + s.key);
    }
    const chg = nextChg(); const at = now(); const out = { vers: [], sver: [] };
    for (const c of records) {
      const row = getR.get(c.coll, String(c.id)); const ver = (row ? row.ver : 0) + 1;
      if (c.json == null) db.prepare('UPDATE kc_records SET deleted=1,json=NULL,ver=?,chg=?,updated_at=?,updated_by=? WHERE coll=? AND id=?').run(ver, chg, at, u.id, c.coll, String(c.id));
      else if (row) db.prepare('UPDATE kc_records SET json=?,deleted=0,ver=?,chg=?,updated_at=?,updated_by=? WHERE coll=? AND id=?').run(JSON.stringify(c.json), ver, chg, at, u.id, c.coll, String(c.id));
      else db.prepare('INSERT INTO kc_records(coll,id,json,ver,chg,updated_at,updated_by) VALUES(?,?,?,?,?,?,?)').run(c.coll, String(c.id), JSON.stringify(c.json), ver, chg, at, u.id);
      out.vers.push([c.coll, String(c.id), c.json == null ? 0 : ver]);
    }
    for (const s of singles) {
      const row = db.prepare('SELECT ver FROM kc_singles WHERE key=?').get(s.key); const ver = (row ? row.ver : 0) + 1;
      db.prepare('INSERT INTO kc_singles(key,json,ver,chg,updated_at,updated_by) VALUES(?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json,ver=excluded.ver,chg=excluded.chg,updated_at=excluded.updated_at,updated_by=excluded.updated_by')
        .run(s.key, JSON.stringify(s.json), ver, chg, at, u.id);
      out.sver.push([s.key, ver]);
    }
    for (const e of audit.slice().reverse()) { if (e && (e.action === 'login' || e.action === 'logout')) continue; insertAudit(u, e, ip); }
    out.chg = chg;
    return out;
  });
}
function changesSince(since) {
  const recs = db.prepare('SELECT coll,id,json,ver,deleted FROM kc_records WHERE chg>?').all(since).map(r => ({ coll: r.coll, id: r.id, json: r.deleted ? null : JSON.parse(r.json), ver: r.deleted ? 0 : r.ver }));
  const singles = db.prepare('SELECT key,json,ver FROM kc_singles WHERE chg>?').all(since).map(r => ({ key: r.key, json: JSON.parse(r.json), ver: r.ver }));
  return { records: recs, singles, chg: Number(meta('chg') || 0) };
}

/* ------------------------------------------------------------------ page: app.html + bundled libraries (stored gzipped in vendor/) */
let INDEX = null;
function buildIndex() {
  const zlib = require('node:zlib'); const V = path.join(__dirname, 'vendor');
  const js = f => zlib.gunzipSync(fs.readFileSync(path.join(V, f + '.gz'))).toString('utf8').replace(/<\/script/gi, '<\\/script');
  const b64 = f => fs.readFileSync(path.join(V, f)).toString('base64');
  const libs = ['jsQR.js', 'xlsx.full.min.js', 'pdf.min.js', 'tesseract.min.js', 'pdf.worker.min.js'].map(f => '<script>' + js(f) + '</script>\n').join('')
    + '<script type="text/plain" id="emb-tworker">' + js('worker.min.js') + '</script>\n'
    + '<script type="text/plain" id="emb-tcore">' + js('tesseract-core-lstm.wasm.js') + '</script>\n'
    + '<script type="text/plain" id="emb-lang-ara">' + b64('ara.traineddata.gz') + '</script>\n'
    + '<script type="text/plain" id="emb-lang-eng">' + b64('eng.traineddata.gz') + '</script>\n';
  const html = fs.readFileSync(path.join(PUBLIC, 'app.html'), 'utf8');
  if (!html.includes('<!--KC_LIBS-->')) throw new Error('app.html has no <!--KC_LIBS--> marker');
  INDEX = Buffer.from(html.replace('<!--KC_LIBS-->', () => libs), 'utf8');
  INDEX_GZ = zlib.gzipSync(INDEX);
}
let INDEX_GZ = null;
buildIndex();

/* ------------------------------------------------------------------ http */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const data = isBuf ? body : (typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { ...SEC_HEADERS, 'Cache-Control': 'no-store', ...(isBuf || typeof body === 'string' ? {} : { 'Content-Type': 'application/json; charset=utf-8' }), ...headers });
  res.end(data);
}
function readBody(req, limit) {
  return new Promise((ok, ko) => { const parts = []; let n = 0; req.on('data', c => { n += c.length; if (n > limit) { ko(httpErr(413, 'Too large')); req.destroy(); } else parts.push(c); }); req.on('end', () => ok(Buffer.concat(parts))); req.on('error', ko); });
}
async function readJSON(req, limit = 8e6) { const b = await readBody(req, limit); try { return JSON.parse(b.toString('utf8') || '{}'); } catch (e) { throw httpErr(400, 'Bad JSON'); } }
const ipOf = req => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const LOGIN_TRIES = new Map();

async function handle(req, res) {
  const url = new URL(req.url, 'http://x'); const p = url.pathname; const m = req.method;
  if (p.startsWith('/api/')) {
    if (m !== 'GET' && m !== 'HEAD') {
      const origin = req.headers.origin; if (origin && new URL(origin).host !== req.headers.host) throw httpErr(403, 'Bad origin');
    }
    if (p === '/api/health') return send(res, 200, { ok: true, time: now() });
    if (p === '/api/login' && m === 'POST') {
      const ip = ipOf(req); const t = LOGIN_TRIES.get(ip) || { n: 0, at: 0 };
      if (t.n >= 10 && Date.now() - t.at < 15 * 60e3) throw httpErr(429, 'Too many attempts. Try again in 15 minutes.');
      const { username, password } = await readJSON(req, 1e4);
      const u = db.prepare('SELECT * FROM kc_users WHERE username=?').get(String(username || '').trim().toLowerCase());
      if (u && u.locked_until && u.locked_until > now()) throw httpErr(429, 'Account temporarily locked. Try again later.');
      if (!u || !u.active || !checkPw(String(password || ''), u.pw_hash)) {
        LOGIN_TRIES.set(ip, { n: t.n + 1, at: Date.now() });
        if (u) { const f = u.failed + 1; db.prepare('UPDATE kc_users SET failed=?,locked_until=? WHERE id=?').run(f, f >= 5 ? new Date(Date.now() + 15 * 60e3).toISOString() : null, u.id); }
        throw httpErr(401, 'bad-login');
      }
      LOGIN_TRIES.delete(ip);
      const tok = crypto.randomBytes(32).toString('base64url'); const exp = new Date(Date.now() + SESSION_HOURS * 3600e3).toISOString();
      db.prepare('INSERT INTO kc_sessions(token_hash,user_id,created_at,expires_at,ip) VALUES(?,?,?,?,?)').run(tokenHash(tok), u.id, now(), exp, ip);
      db.prepare('UPDATE kc_users SET last_login=?,failed=0,locked_until=NULL WHERE id=?').run(now(), u.id);
      insertAudit(u, { action: 'login', entity: 'user', ref: u.id }, ip);
      return send(res, 200, { user: publicUser(u) }, { 'Set-Cookie': `kc_session=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}${SECURE_COOKIE ? '; Secure' : ''}` });
    }
    const u = sessionUser(req);
    if (!u) throw httpErr(401, 'not-signed-in');
    if (p === '/api/logout' && m === 'POST') {
      const tok = parseCookies(req.headers.cookie).kc_session; db.prepare('DELETE FROM kc_sessions WHERE token_hash=?').run(tokenHash(tok));
      insertAudit(u, { action: 'logout', entity: 'user', ref: u.id }, ipOf(req));
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'kc_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
    }
    if (p === '/api/me') return send(res, 200, { user: publicUser(u) });
    if (p === '/api/state' && m === 'GET') return send(res, 200, { user: publicUser(u), ...loadState() });
    if (p === '/api/changes' && m === 'GET') {
      const since = Number(url.searchParams.get('since') || 0); const aid = Number(url.searchParams.get('audit') || 0);
      const ch = changesSince(since);
      ch.users = db.prepare('SELECT * FROM kc_users ORDER BY id').all().map(publicUser);
      ch.audit = db.prepare('SELECT * FROM kc_audit WHERE id>? ORDER BY id DESC LIMIT 500').all(aid).map(auditRow);
      return send(res, 200, ch);
    }
    if (p === '/api/sync' && m === 'POST') { const body = await readJSON(req, 20e6); return send(res, 200, applySync(u, body, ipOf(req))); }
    if (p === '/api/seq' && m === 'POST') {
      const { prefix } = await readJSON(req, 1e3); if (!/^[A-Z]{1,4}$/.test(String(prefix))) throw httpErr(400, 'Bad prefix');
      if (prefix === 'U') throw httpErr(403, 'Users are created by the server');
      return send(res, 200, { n: nextSeq(prefix) });
    }
    /* users (admin) */
    if (p === '/api/users' && m === 'POST') {
      if (!can(u, '*')) throw httpErr(403, 'Admins only');
      const b = await readJSON(req, 1e4); const id = createUser(b, u); insertAudit(u, { action: 'create', entity: 'user', ref: id, detail: b.username + ' · ' + b.role }, ipOf(req));
      return send(res, 200, { id });
    }
    let mm;
    if ((mm = p.match(/^\/api\/users\/(U\d+)\/(password|active)$/)) && m === 'POST') {
      const target = db.prepare('SELECT * FROM kc_users WHERE id=?').get(mm[1]); if (!target) throw httpErr(404, 'No such user');
      const b = await readJSON(req, 1e4);
      if (mm[2] === 'password') {
        if (!can(u, '*') && u.id !== target.id) throw httpErr(403, 'Admins only');
        if (String(b.password || '').length < 8) throw httpErr(400, 'Password: at least 8 characters');
        if (u.id === target.id && !can(u, '*') && !checkPw(String(b.current || ''), target.pw_hash)) throw httpErr(403, 'Current password is wrong');
        db.prepare('UPDATE kc_users SET pw_hash=?,failed=0,locked_until=NULL WHERE id=?').run(hashPw(b.password), target.id);
        db.prepare('DELETE FROM kc_sessions WHERE user_id=? AND token_hash<>?').run(target.id, tokenHash(parseCookies(req.headers.cookie).kc_session));
        insertAudit(u, { action: 'password', entity: 'user', ref: target.id, detail: target.username }, ipOf(req));
      } else {
        if (!can(u, '*')) throw httpErr(403, 'Admins only');
        if (target.id === u.id) throw httpErr(400, 'You cannot deactivate yourself');
        const act = b.active ? 1 : 0;
        if (!act && target.role === 'admin' && db.prepare("SELECT COUNT(*) c FROM kc_users WHERE role='admin' AND active=1").get().c <= 1) throw httpErr(400, 'Keep at least one active admin');
        db.prepare('UPDATE kc_users SET active=? WHERE id=?').run(act, target.id);
        if (!act) db.prepare('DELETE FROM kc_sessions WHERE user_id=?').run(target.id);
        insertAudit(u, { action: act ? 'activate' : 'deactivate', entity: 'user', ref: target.id, detail: target.username }, ipOf(req));
      }
      return send(res, 200, { ok: true });
    }
    /* invoice files */
    if ((mm = p.match(/^\/api\/files\/([A-Za-z0-9_.:-]{1,80})(\/blob)?$/))) {
      const fid = mm[1]; const row = db.prepare('SELECT * FROM kc_files WHERE id=?').get(fid);
      if (m === 'GET') {
        if (!row) throw httpErr(404, 'No file');
        if (mm[2]) return send(res, 200, fs.readFileSync(row.path), { 'Content-Type': row.mime || 'application/octet-stream', 'Content-Disposition': 'inline' });
        return send(res, 200, { id: fid, mime: row.mime, size: row.size, sha256: row.sha256, previews: JSON.parse(row.previews || '[]') });
      }
      if (m === 'POST' && mm[2]) {
        if (!canAny(u, 'upload.invoice', 'review.invoice')) throw httpErr(403, 'Not allowed');
        if (row) throw httpErr(409, 'File already stored');
        const buf = await readBody(req, 25e6); const sha = crypto.createHash('sha256').update(buf).digest('hex');
        const fp = path.join(FILES_DIR, fid.replace(/[^A-Za-z0-9_.-]/g, '_') + '-' + sha.slice(0, 12));
        fs.writeFileSync(fp, buf);
        db.prepare('INSERT INTO kc_files(id,mime,size,sha256,path,previews,uploaded_by,uploaded_at) VALUES(?,?,?,?,?,?,?,?)').run(fid, String(req.headers['content-type'] || 'application/octet-stream').slice(0, 100), buf.length, sha, fp, '[]', u.id, now());
        return send(res, 200, { ok: true, sha256: sha });
      }
      if (m === 'POST' && !mm[2]) {
        if (!row) throw httpErr(404, 'Upload the file first');
        if (row.uploaded_by !== u.id && !can(u, 'review.invoice')) throw httpErr(403, 'Not allowed');
        const b = await readJSON(req, 30e6); const prev = Array.isArray(b.previews) ? b.previews.filter(x => typeof x === 'string' && x.startsWith('data:image/')).slice(0, 30) : [];
        db.prepare('UPDATE kc_files SET previews=? WHERE id=?').run(JSON.stringify(prev), fid);
        return send(res, 200, { ok: true });
      }
    }
    if (p === '/api/backup' && m === 'GET') {
      if (!can(u, '*')) throw httpErr(403, 'Admins only');
      const st = loadState().state; st.audit = db.prepare('SELECT * FROM kc_audit ORDER BY id DESC').all().map(auditRow);
      const files = db.prepare('SELECT id,mime,size,sha256 FROM kc_files').all();
      insertAudit(u, { action: 'export', entity: 'backup', detail: 'server backup (records) · ' + files.length + ' file(s) listed' }, ipOf(req));
      return send(res, 200, { kind: 'kc-server-backup', createdAt: now(), db: st, files }, { 'Content-Disposition': `attachment; filename="NAS_Kitchen_Hub_server_backup_${now().slice(0, 10)}.json"` });
    }
    throw httpErr(404, 'Not found');
  }
  /* static */
  if (m !== 'GET' && m !== 'HEAD') throw httpErr(405, 'Method not allowed');
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  return send(res, 200, gz ? INDEX_GZ : INDEX, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...(gz ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}) });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    const st = e.status || 500; if (st >= 500) console.error(e);
    send(res, st, { error: st >= 500 ? 'Server error' : e.message, ...(e.extra || {}) });
  });
});
if (require.main === module && !process.env.KC_NO_LISTEN) server.listen(PORT, () => console.log(`[kc] NAS Kitchen Hub server on :${PORT} · data ${DATA_DIR}`));
setInterval(() => { try { db.prepare('DELETE FROM kc_sessions WHERE expires_at<?').run(now()); } catch (e) { } }, 3600e3).unref();
module.exports = { server, db, createUser };

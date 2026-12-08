'use strict';
// API tests without a browser: node tests/server.test.js
const os = require('node:os'), fs = require('node:fs'), path = require('node:path'), assert = require('node:assert');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-test-'));
process.env.KC_DATA_DIR = dir; process.env.KC_NO_LISTEN = '1';
process.env.KC_ADMIN_USERNAME = 'admin'; process.env.KC_ADMIN_PASSWORD = 'Admin#2026';
const { server, createUser } = require('../server.js');
createUser({ username: 'chef1', name: 'Chef', role: 'chef', password: 'Chef#2026' });
createUser({ username: 'acc1', name: 'Accountant', role: 'accountant', password: 'Acc#20266' });
server.listen(0, async () => {
  const base = 'http://127.0.0.1:' + server.address().port;
  const jar = {};
  async function call(who, p, method = 'GET', body) {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(jar[who] ? { Cookie: jar[who] } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = r.headers.get('set-cookie'); if (sc) jar[who] = sc.split(';')[0];
    let data = null; try { data = await r.json(); } catch (e) { }
    return { status: r.status, data };
  }
  let ok = 0; const t = (name, cond) => { assert.ok(cond, name); ok++; console.log('✓', name); };
  try {
    t('anonymous cannot read state', (await call('x', '/api/state')).status === 401);
    t('wrong password rejected', (await call('chef', '/api/login', 'POST', { username: 'chef1', password: 'nope' })).status === 401);
    for (const [w, u, p] of [['admin', 'admin', 'Admin#2026'], ['chef', 'chef1', 'Chef#2026'], ['acc', 'acc1', 'Acc#20266']]) t(w + ' signs in', (await call(w, '/api/login', 'POST', { username: u, password: p })).status === 200);
    const st = (await call('chef', '/api/state')).data;
    t('seed loaded: 19 dishes, 66 ingredients, no sample orders', st.state.dishes.length === 19 && st.state.ingredients.length === 66 && st.state.orders.length === 0);
    t('users have no password hashes', st.state.users.every(u => !('pw' in u) && !('pw_hash' in u)));
    t('chef cannot change VAT', (await call('chef', '/api/sync', 'POST', { singles: [{ key: 'settings', json: { ...st.state.settings, vat: 0 }, baseVer: st.sver.settings }] })).status === 403);
    const acc = await call('acc', '/api/sync', 'POST', { singles: [{ key: 'settings', json: { ...st.state.settings, vat: 0.15 }, baseVer: st.sver.settings }] });
    t('accountant can change settings', acc.status === 200);
    t('stale version -> 409 conflict', (await call('admin', '/api/sync', 'POST', { singles: [{ key: 'settings', json: st.state.settings, baseVer: st.sver.settings }] })).status === 409);
    const d1 = st.state.dishes[0];
    t('chef cannot change a menu price', (await call('chef', '/api/sync', 'POST', { records: [{ coll: 'dishes', id: d1.id, json: { ...d1, price: 1 }, baseVer: st.vers.dishes[d1.id] }] })).status === 403);
    t('chef can edit a recipe', (await call('chef', '/api/sync', 'POST', { records: [{ coll: 'dishes', id: d1.id, json: { ...d1, note: 'x' }, baseVer: st.vers.dishes[d1.id] }] })).status === 200);
    t('nobody but admin deletes ingredients', (await call('acc', '/api/sync', 'POST', { records: [{ coll: 'ingredients', id: 'I001', json: null, baseVer: 1 }] })).status === 403);
    const n = (await call('chef', '/api/seq', 'POST', { prefix: 'O' })).data.n, n2 = (await call('acc', '/api/seq', 'POST', { prefix: 'O' })).data.n;
    t('server hands out unique ids', n2 === n + 1);
    const inv = { id: 'INV90', status: 'submitted', lines: [], createdById: 'U02', submittedById: 'U02' };
    t('chef uploads invoice', (await call('chef', '/api/sync', 'POST', { records: [{ coll: 'invoices', id: 'INV90', json: inv, baseVer: 0 }] })).status === 200);
    t('chef cannot approve invoices', (await call('chef', '/api/sync', 'POST', { records: [{ coll: 'invoices', id: 'INV90', json: { ...inv, status: 'posted', approvedById: 'U02' }, baseVer: 1 }] })).status === 403);
    t('accountant must approve as herself', (await call('acc', '/api/sync', 'POST', { records: [{ coll: 'invoices', id: 'INV90', json: { ...inv, status: 'posted', approvedById: 'U01' }, baseVer: 1 }] })).status === 403);
    t('accountant approves', (await call('acc', '/api/sync', 'POST', { records: [{ coll: 'invoices', id: 'INV90', json: { ...inv, status: 'posted', approvedById: 'U03' }, baseVer: 1 }] })).status === 200);
    t('stock movements are append-only', (await call('chef', '/api/sync', 'POST', { records: [{ coll: 'stock', id: 'M01', json: { id: 'M01', qty: 1 }, baseVer: 0 }] })).status === 200
      && (await call('chef', '/api/sync', 'POST', { records: [{ coll: 'stock', id: 'M01', json: { id: 'M01', qty: 99 }, baseVer: 1 }] })).status === 403);
    await call('chef', '/api/sync', 'POST', { audit: [{ action: 'approve', entity: 'x', ref: 'FORGE', userName: 'Admin', userId: 'U01' }] });
    const a = (await call('admin', '/api/changes?since=0&audit=0')).data.audit.find(e => e.ref === 'FORGE');
    t('audit entries are stamped with the real user', a && a.userName === 'Chef');
    t('chef cannot create users', (await call('chef', '/api/users', 'POST', { username: 'x1x', name: 'x', role: 'admin', password: '12345678' })).status === 403);
    t('admin creates user', (await call('admin', '/api/users', 'POST', { username: 'chef2', name: 'Chef 2', role: 'chef', password: 'Chef2#2026' })).status === 200);
    t('chef cannot download backup', (await call('chef', '/api/backup')).status === 403);
    t('admin downloads backup', (await call('admin', '/api/backup')).status === 200);
    t('sign out ends session', (await call('chef', '/api/logout', 'POST', {})).status === 200 && (await call('chef', '/api/state')).status === 401);
    console.log(`\nALL ${ok} TESTS PASSED`);
  } catch (e) { console.error('FAILED:', e.message); process.exitCode = 1; }
  server.close(); fs.rmSync(dir, { recursive: true, force: true });
});

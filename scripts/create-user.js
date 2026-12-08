'use strict';
// Usage: node scripts/create-user.js <username> <role: admin|accountant|chef> "<Full name>"   (password is asked, or KC_NEW_PASSWORD)
process.env.KC_NO_LISTEN = '1';
const { createUser, db } = require('../server.js');
const [username, role, name] = process.argv.slice(2);
if (!username || !role) { console.log('Usage: node scripts/create-user.js <username> <admin|accountant|chef> "<Full name>"'); process.exit(1); }
async function ask(q) { if (process.env.KC_NEW_PASSWORD) return process.env.KC_NEW_PASSWORD; const rl = require('node:readline').createInterface({ input: process.stdin, output: process.stdout }); return new Promise(r => rl.question(q, a => { rl.close(); r(a); })); }
ask('Password (min 8): ').then(pw => { try { const id = createUser({ username, role, name: name || username, password: pw }); console.log('Created', id, username, role); } catch (e) { console.error('Error:', e.message); process.exitCode = 1; } db.close(); });

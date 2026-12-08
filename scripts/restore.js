'use strict';
// Usage (server stopped!): node scripts/restore.js <backup folder>   — replaces the live database and invoice files.
const fs = require('node:fs'), path = require('node:path');
const src = process.argv[2]; if (!src || !fs.existsSync(path.join(src, 'kitchen.db'))) { console.log('Usage: node scripts/restore.js <backup folder containing kitchen.db>'); process.exit(1); }
const DATA_DIR = process.env.KC_DATA_DIR || path.join(__dirname, '..', 'data', 'live');
const FILES_DIR = process.env.KC_FILES_DIR || path.join(DATA_DIR, 'files');
const keep = path.join(DATA_DIR, 'before-restore-' + new Date().toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(keep, { recursive: true });
for (const f of ['kitchen.db', 'kitchen.db-wal', 'kitchen.db-shm']) if (fs.existsSync(path.join(DATA_DIR, f))) fs.renameSync(path.join(DATA_DIR, f), path.join(keep, f));
fs.copyFileSync(path.join(src, 'kitchen.db'), path.join(DATA_DIR, 'kitchen.db'));
fs.mkdirSync(FILES_DIR, { recursive: true });
if (fs.existsSync(path.join(src, 'files'))) for (const f of fs.readdirSync(path.join(src, 'files'))) fs.copyFileSync(path.join(src, 'files', f), path.join(FILES_DIR, f));
console.log('Restored from', src, '· previous database kept in', keep);

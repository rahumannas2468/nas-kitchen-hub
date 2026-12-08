'use strict';
// Consistent copy of the SQLite database + invoice files into KC_BACKUP_DIR (default data/backups/<timestamp>).
const fs = require('node:fs'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const DATA_DIR = process.env.KC_DATA_DIR || path.join(__dirname, '..', 'data', 'live');
const FILES_DIR = process.env.KC_FILES_DIR || path.join(DATA_DIR, 'files');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = path.join(process.env.KC_BACKUP_DIR || path.join(__dirname, '..', 'data', 'backups'), stamp);
fs.mkdirSync(path.join(out, 'files'), { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'kitchen.db'));
db.exec(`VACUUM INTO '${path.join(out, 'kitchen.db').replace(/'/g, "''")}'`); db.close();
let n = 0; if (fs.existsSync(FILES_DIR)) for (const f of fs.readdirSync(FILES_DIR)) { fs.copyFileSync(path.join(FILES_DIR, f), path.join(out, 'files', f)); n++; }
console.log('Backup written to', out, '·', n, 'invoice file(s)');

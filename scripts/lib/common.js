'use strict';
const fs = require('fs');
const path = require('path');

// Minimal .env loader (no dependency)
const envFile = path.join(__dirname, '..', '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || m[1] in process.env) continue;
    let v = m[2];
    const q = v.match(/^(["'])(.*)\1/); // quoted values may contain spaces and '#'
    v = q ? q[2] : v.replace(/\s+#.*$/, '');
    process.env[m[1]] = v;
  }
}

const KEY_FILE = process.env.PRIVATE_KEY_FILE || path.join(__dirname, '..', '..', 'keys', 'private.pem');

function config() {
  if (!fs.existsSync(KEY_FILE)) throw new Error(`Private key not found at ${KEY_FILE} - run: npm run keys`);
  return {
    privateKey: fs.readFileSync(KEY_FILE, 'utf8'),
    event: process.env.EVENT_CODE || 'OP26',
    eventName: process.env.EVENT_NAME || 'Office Party',
    eventDate: process.env.EVENT_DATE || '',
  };
}

let pool = null;
/** Postgres pool for the Supabase database (SUPABASE_DB_URL in .env: Project Settings > Database > Connection string, "Session pooler"). */
function getDb() {
  if (pool) return pool;
  const url = process.env.SUPABASE_DB_URL;
  if (!url) throw new Error('SUPABASE_DB_URL is not set (see .env.example)');
  const { Pool } = require('pg');
  const local = /@(localhost|127\.0\.0\.1|\[::1\])[:\/]/.test(url) || /[?&]host=\//.test(url);
  // Encrypted but not certificate-verified: Supabase's pooler certificate is not in the system trust store.
  pool = new Pool({ connectionString: url, max: 4, ssl: local ? false : { rejectUnauthorized: false } });
  return pool;
}
const closeDb = async () => { if (pool) { const p = pool; pool = null; await p.end(); } };

function args(argv = process.argv.slice(2)) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      o[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    } else o._.push(argv[i]);
  }
  return o;
}

const csvCell = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

module.exports = { KEY_FILE, config, getDb, closeDb, args, csvCell };

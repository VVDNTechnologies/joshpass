#!/usr/bin/env node
'use strict';
// Export for HR / Looker Studio / Sheets import: node scripts/export-csv.js [--out out]
// Writes tickets.csv and scan_log.csv with the same columns as the database tables.
const fs = require('fs');
const { getDb, closeDb, args, csvCell } = require('./lib/common');

const cell = (v) => csvCell(v instanceof Date ? v.toISOString() : v);
async function dump(db, table, cols, order, file) {
  const { rows } = await db.query(`select ${cols.join(', ')} from ${table} order by ${order}`);
  fs.writeFileSync(file, [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n') + '\n');
  console.log(`${table}: ${rows.length} rows -> ${file}`);
}
(async () => {
  const a = args();
  const out = a.out || 'out';
  fs.mkdirSync(out, { recursive: true });
  const db = getDb();
  await dump(db, 'tickets', ['ticket_id', 'emp_id', 'name', 'dept', 'location', 'status', 'issued_at', 'used_at', 'gate_id', 'device_id', 'operator', 'replaced_by'], 'emp_id, issued_at', `${out}/tickets.csv`);
  await dump(db, 'scan_log', ['scan_id', 'ts', 'ticket_id', 'emp_id', 'gate_id', 'device_id', 'operator', 'result', 'reason', 'offline', 'offline_dup', 'first_gate'], 'ts', `${out}/scan_log.csv`);
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(closeDb);

#!/usr/bin/env node
'use strict';
// Usage: node scripts/generate-tickets.js --csv employees.csv [--dry-run] [--out out]
// CSV columns: emp_id,name,dept,location[,email][,phone]   (email/phone optional; stored for invites and the WhatsApp bot)
// Creates one ISSUED ticket per employee (skips employees who already have a live ticket),
// then writes out/tickets.html (printable cards) and out/tickets.csv (emp_id,ticket_id,qr).
const fs = require('fs');
const path = require('path');
const { config, getDb, closeDb, args, csvCell } = require('./lib/common');
const { parseRows, issueTickets, storeQr } = require('./lib/generate');
const { encode } = require('../shared/ticket');
const { renderCards } = require('./lib/render');

(async () => {
  const a = args();
  if (!a.csv) throw new Error('--csv <file> required');
  const cfg = config();
  const outDir = a.out || 'out';
  const { rows, warnings } = parseRows(fs.readFileSync(a.csv));
  warnings.forEach((w) => console.warn('warning: ' + w));
  const { created: tickets, existing, used } = await issueTickets(rows, { dryRun: !!a['dry-run'], getDb });

  if (!a['dry-run']) await storeQr(getDb, cfg, [...tickets, ...existing]);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'tickets.html'), await renderCards(cfg, tickets));
  fs.writeFileSync(path.join(outDir, 'tickets.csv'), ['emp_id,name,email,ticket_id,qr',
    ...tickets.map((t) => [t.emp_id, t.name, t.email, t.ticket_id, encode(cfg.privateKey, cfg.event, t.ticket_id, t.emp_id)].map(csvCell).join(','))].join('\n') + '\n');
  console.log(`${a['dry-run'] ? '[dry-run] ' : ''}${tickets.length} tickets generated, ${existing.length + used.length} skipped (already issued) -> ${outDir}/`);
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(closeDb);

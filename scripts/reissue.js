#!/usr/bin/env node
'use strict';
// Help desk: node scripts/reissue.js --emp 104523 [--force] [--out out]
// Revokes the employee's live ticket and issues a new one; writes out/reissue-<emp>.html to print.
// Refuses if the old ticket is already USED (the person is already inside) unless --force.
const fs = require('fs');
const { config, getDb, closeDb, args } = require('./lib/common');
const { newTicketId, encode } = require('../shared/ticket');
const { renderCards } = require('./lib/render');

(async () => {
  const a = args();
  if (!a.emp || a.emp === true) throw new Error('--emp <employee id> required');
  const cfg = config();
  const client = await getDb().connect();
  let fresh, revoked;
  try {
    await client.query('begin');
    // lock the employee's tickets so a scan cannot slip in between the check and the revoke
    const { rows } = await client.query('select * from tickets where emp_id = $1 for update', [String(a.emp)]);
    if (!rows.length) throw new Error(`No ticket found for employee ${a.emp}`);
    const live = rows.filter((d) => ['ISSUED', 'USED'].includes(d.status));
    if (live.some((d) => d.status === 'USED') && !a.force) {
      throw new Error('Ticket already USED - this person has entered. Use --force only after the help desk verified ID.');
    }
    const src = live[0] || rows[0];
    const newId = newTicketId();
    fresh = { ticket_id: newId, emp_id: src.emp_id, name: src.name, dept: src.dept, location: src.location };
    // the new ticket keeps the guest's contact details; invite / WhatsApp status starts again (the old pass is void)
    await client.query('insert into tickets (ticket_id, emp_id, name, dept, location, email, phone, qr) values ($1, $2, $3, $4, $5, $6, $7, $8)',
      [fresh.ticket_id, fresh.emp_id, fresh.name, fresh.dept, fresh.location, src.email, src.phone, encode(cfg.privateKey, cfg.event, fresh.ticket_id, fresh.emp_id)]);
    await client.query("update tickets set status = 'REVOKED', replaced_by = $2 where ticket_id = any($1)", [live.map((d) => d.ticket_id), newId]);
    await client.query('commit');
    revoked = live.length;
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
  const out = `${a.out || 'out'}/reissue-${a.emp}.html`;
  fs.mkdirSync(a.out || 'out', { recursive: true });
  fs.writeFileSync(out, await renderCards(cfg, [fresh]));
  console.log(`Revoked ${revoked} ticket(s); new ticket ${fresh.ticket_id} -> ${out}`);
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(closeDb);

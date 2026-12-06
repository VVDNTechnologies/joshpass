'use strict';
// Shared by the CLI (scripts/generate-tickets.js) and the web app (qr-app/server.js).
const { parse } = require('csv-parse/sync');
const { newTicketId } = require('../../shared/ticket');

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** CSV text/Buffer -> { rows, warnings }. Columns: emp_id,name,dept,location,email (dept/location/email optional). */
function parseRows(input) {
  const rows = parse(input, {
    columns: (h) => h.map((x) => String(x).trim().toLowerCase()),
    skip_empty_lines: true, trim: true, bom: true,
  });
  const seen = new Set();
  const warnings = [];
  for (const r of rows) {
    if (!r.emp_id || !r.name) throw new Error(`Bad row (emp_id and name required): ${JSON.stringify(r)}`);
    if (seen.has(r.emp_id)) throw new Error(`Duplicate emp_id in CSV: ${r.emp_id}`);
    seen.add(r.emp_id);
    r.email = (r.email || '').trim();
    if (r.email && !EMAIL_RE.test(r.email)) {
      warnings.push(`Row ${r.emp_id}: "${r.email}" is not a valid email address - ignored`);
      r.email = '';
    }
  }
  return { rows, warnings };
}

/**
 * Registers tickets for `rows` (unless dryRun).
 * -> { created: [ticket], existing: [ticket] (already ISSUED, ticket_id recovered), used: [emp_id] (already entered) }
 * A ticket is { ticket_id, emp_id, name, dept, location, email }. Email is never written to the database.
 */
async function issueTickets(rows, { dryRun, getDb }) {
  const db = dryRun ? null : getDb();
  const live = new Map(); // emp_id -> { ticket_id, status }
  if (db) {
    const { rows: found } = await db.query("select emp_id, ticket_id, status from tickets where status in ('ISSUED', 'USED')");
    for (const d of found) {
      const prev = live.get(d.emp_id);
      if (!prev || d.status === 'USED') live.set(d.emp_id, { ticket_id: d.ticket_id, status: d.status });
    }
  }
  const mk = (r, id) => ({ ticket_id: id, emp_id: r.emp_id, name: r.name, dept: r.dept || '', location: r.location || '', email: r.email || '' });

  const created = [], existing = [], used = [];
  const ids = new Set();
  for (const r of rows) {
    const l = live.get(r.emp_id);
    if (l && l.status === 'USED') { used.push(r.emp_id); continue; }
    if (l) { existing.push(mk(r, l.ticket_id)); continue; }
    let id; do { id = newTicketId(); } while (ids.has(id));
    ids.add(id);
    created.push(mk(r, id));
  }

  if (db && created.length) {
    const client = await db.connect();
    try {
      await client.query('begin'); // all or nothing; a ticket_id collision fails the insert instead of overwriting
      for (let i = 0; i < created.length; i += 500) {
        const c = created.slice(i, i + 500);
        await client.query(
          `insert into tickets (ticket_id, emp_id, name, dept, location)
           select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])`,
          [c.map((t) => t.ticket_id), c.map((t) => t.emp_id), c.map((t) => t.name), c.map((t) => t.dept), c.map((t) => t.location)]);
      }
      await client.query('commit');
    } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
  }
  return { created, existing, used };
}

module.exports = { parseRows, issueTickets, EMAIL_RE };

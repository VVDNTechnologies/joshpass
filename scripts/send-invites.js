#!/usr/bin/env node
'use strict';
// Sends the pass by email to guests queued from the admin page (Email invites > Queue invites).
// Usage: node scripts/send-invites.js [--dry-run] [--limit 50] [--test-to you@company.com]
//   --dry-run   only list how many are waiting
//   --test-to   mail the FIRST waiting guest's pass to this address instead, and do not mark anything as sent
// Needs SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM (and EVENT_NAME / EVENT_DATE for the text) in .env. No private key needed.
const { getDb, closeDb, args } = require('./lib/common');
const { sendTicket, smtpStatus } = require('./lib/mail');
const { sendInvites } = require('./lib/invites');

const SUBJECT = process.env.INVITE_SUBJECT || 'Your entry pass for {event}';
const MESSAGE = process.env.INVITE_MESSAGE || `Hi {name},

You're invited to {event} on {date}. Please show the QR code below at the entry desk - on your phone or printed.

See you there!`;

(async () => {
  const a = args();
  const cfg = { event: process.env.EVENT_CODE || '', eventName: process.env.EVENT_NAME || 'the party', eventDate: process.env.EVENT_DATE || '' };
  const db = getDb();
  const limit = a.limit && a.limit !== true ? Number(a.limit) : Infinity;
  if (!a['dry-run'] && !smtpStatus().configured) throw new Error('SMTP not configured: set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM in .env');

  if (a['test-to'] && a['test-to'] !== true) {
    const { rows } = await db.query("select ticket_id, emp_id, name, dept, location, email, qr from tickets where invite_requested_at is not null and invite_sent_on_email is null and qr is not null order by invite_requested_at, emp_id limit 1");
    if (!rows.length) throw new Error('Nobody is queued. Queue invites on the admin page first.');
    await sendTicket(cfg, rows[0], { subject: SUBJECT, message: MESSAGE, to: a['test-to'] });
    console.log(`Test mail for ${rows[0].emp_id} sent to ${a['test-to']} (nothing marked as sent).`);
    return;
  }
  const r = await sendInvites(db, {
    dry: !!a['dry-run'], limit, delayMs: 250,
    send: (t) => sendTicket(cfg, t, { subject: SUBJECT, message: MESSAGE }),
    onProgress: (t, e) => console.log(e ? `FAILED ${t.emp_id} ${t.email}: ${e.message}` : `sent ${t.emp_id} ${t.email}`),
  });
  console.log(`${a['dry-run'] ? '[dry-run] ' : ''}${r.pending} waiting${a['dry-run'] ? '' : `, ${r.sent} sent, ${r.failed.length} failed (failed ones stay queued: run again)`}`);
  if (r.failed.length) process.exitCode = 1;
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(closeDb);

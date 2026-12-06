'use strict';
// Email invites for guests queued from the admin page ("Send invites"). Used by scripts/send-invites.js.
// A guest is sent only if: queued (invite_requested_at), has an email and a stored QR, was not emailed yet and did not
// already fetch the pass on WhatsApp. invite_sent_on_email is set only after the mail server accepted the message.

const PENDING_SQL = `select ticket_id, emp_id, name, dept, location, email, qr from tickets
   where invite_requested_at is not null and invite_sent_on_email is null and whatsapp_sent_on is null
     and status in ('ISSUED', 'USED') and email is not null and qr is not null
   order by invite_requested_at, emp_id`;

/**
 * db: { query }  send: async (ticket) => void  -> { pending, sent, failed: [{emp_id, error}] }
 * dry: only count. limit: stop after this many. delayMs: pause between mails (SMTP providers rate-limit).
 */
async function sendInvites(db, { send, dry = false, limit = Infinity, delayMs = 0, onProgress = () => {} }) {
  const { rows } = await db.query(PENDING_SQL);
  const result = { pending: rows.length, sent: 0, failed: [] };
  if (dry) return result;
  for (const t of rows.slice(0, limit)) {
    try {
      await send(t);
    } catch (e) {
      result.failed.push({ emp_id: t.emp_id, error: e.message || String(e) }); // stays queued: run again to retry
      onProgress(t, e);
      continue;
    }
    await db.query('update tickets set invite_sent_on_email = now(), invite_requested_at = null where ticket_id = $1 and invite_sent_on_email is null', [t.ticket_id]);
    result.sent++;
    onProgress(t);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  }
  return result;
}
module.exports = { sendInvites, PENDING_SQL };

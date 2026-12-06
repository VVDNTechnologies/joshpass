'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { sendInvites, PENDING_SQL } = require('../scripts/lib/invites');

const fakeDb = (rows) => { const calls = []; return { calls, query: async (sql, p) => { calls.push([sql, p]); return { rows: sql === PENDING_SQL ? rows : [] }; } }; };

test('sends queued guests, marks each only after it was accepted, failures stay queued', async () => {
  const rows = [{ ticket_id: 'A', emp_id: '1', email: 'a@x.com' }, { ticket_id: 'B', emp_id: '2', email: 'b@x.com' }, { ticket_id: 'C', emp_id: '3', email: 'c@x.com' }];
  const db = fakeDb(rows), sent = [];
  const r = await sendInvites(db, { send: async (t) => { if (t.ticket_id === 'B') throw new Error('mailbox full'); sent.push(t.ticket_id); } });
  assert.deepStrictEqual(sent, ['A', 'C']);
  assert.deepStrictEqual(r, { pending: 3, sent: 2, failed: [{ emp_id: '2', error: 'mailbox full' }] });
  const marked = db.calls.filter(([sql]) => sql !== PENDING_SQL).map(([, p]) => p[0]);
  assert.deepStrictEqual(marked, ['A', 'C']);
});
test('dry run and limit', async () => {
  const rows = [{ ticket_id: 'A', emp_id: '1' }, { ticket_id: 'B', emp_id: '2' }];
  const db = fakeDb(rows);
  assert.deepStrictEqual(await sendInvites(db, { dry: true, send: async () => { throw new Error('must not send'); } }), { pending: 2, sent: 0, failed: [] });
  assert.strictEqual(db.calls.length, 1);
  assert.strictEqual((await sendInvites(fakeDb(rows), { send: async () => {}, limit: 1 })).sent, 1);
});
test('the query only picks guests who are queued, not yet emailed, not on WhatsApp, with a QR and an email', () => {
  for (const part of ['invite_requested_at is not null', 'invite_sent_on_email is null', 'whatsapp_sent_on is null', 'email is not null', 'qr is not null']) assert.ok(PENDING_SQL.includes(part), part);
});

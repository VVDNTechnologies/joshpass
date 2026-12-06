'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

test('webhook signature', async () => {
  const { verifySignature } = await import('../supabase/functions/whatsapp-webhook/wa.mjs');
  const body = '{"entry":[]}', sig = 'sha256=' + crypto.createHmac('sha256', 's3cret').update(body).digest('hex');
  assert.ok(await verifySignature('s3cret', body, sig));
  assert.ok(!(await verifySignature('other', body, sig)));
  assert.ok(!(await verifySignature('s3cret', body + ' ', sig)));
  assert.ok(!(await verifySignature('s3cret', body, null)));
  assert.ok(!(await verifySignature('s3cret', body, 'sha256=abc')));
  assert.ok(!(await verifySignature('', body, sig)));
});
test('extract messages, skip statuses', async () => {
  const { extractMessages } = await import('../supabase/functions/whatsapp-webhook/wa.mjs');
  const p = { entry: [{ changes: [{ value: { messages: [{ from: '919876543210', id: 'wamid.1', type: 'text', text: { body: 'Hi' } }, { from: '919876543210', id: 'wamid.2', type: 'image' }] } },
    { value: { statuses: [{ id: 'x', status: 'delivered' }] } }] }] };
  assert.deepStrictEqual(extractMessages(p), [{ from: '919876543210', id: 'wamid.1', text: 'Hi' }, { from: '919876543210', id: 'wamid.2', text: '' }]);
  assert.deepStrictEqual(extractMessages({}), []);
});
test('replies', async () => {
  const { buildReply } = await import('../supabase/functions/whatsapp-webhook/wa.mjs');
  const pass = buildReply({ action: 'pass', name: 'Rohit Iyer', emp_id: '104500', qr: 'Q', event_name: 'Party', event_date: '10 Dec' });
  assert.strictEqual(pass.type, 'image'); assert.strictEqual(pass.qr, 'Q');
  assert.ok(pass.caption.startsWith('Hi Rohit!') && pass.caption.includes('Emp ID 104500') && pass.caption.includes('Party'));
  assert.strictEqual(buildReply({ action: 'duplicate' }), null);
  assert.ok(buildReply({ action: 'unregistered', help_text: 'Call 123' }).body.includes('Call 123'));
  assert.ok(buildReply({ action: 'info', event_name: 'Party', event_date: '10 Dec', info_text: 'Venue X' }).body.includes('Venue X'));
  assert.ok(buildReply({ action: 'help' }).body.length > 0);
  for (const a of ['ambiguous', 'no_pass', 'rate_limited', 'disabled', 'whatever']) assert.strictEqual(buildReply({ action: a }).type, 'text');
});

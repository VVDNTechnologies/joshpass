'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { newTicketId, generateKeyPair, encode, parse, verify } = require('../shared/ticket');

const K = generateKeyPair(), OTHER = generateKeyPair();
test('round trip verifies with public key only', () => {
  const id = newTicketId();
  assert.match(id, /^[A-Z2-7]{10}$/);
  const qr = encode(K.privateKeyPem, 'OP26', id, '104523');
  assert.ok(qr.length < 120, `payload ${qr.length} chars`);
  assert.deepStrictEqual(verify(K.publicKey, 'OP26', qr), { ok: true, ticket_id: id, emp_id: '104523' });
});
test('tampering, other key, wrong event, garbage rejected', () => {
  const qr = encode(K.privateKeyPem, 'OP26', '7Q3K5XMA2B', '104523');
  assert.strictEqual(verify(K.publicKey, 'OP26', qr.replace('104523', '104524')).reason, 'SIG');
  assert.strictEqual(verify(OTHER.publicKey, 'OP26', qr).reason, 'SIG');
  assert.strictEqual(verify(K.publicKey, 'OP27', qr).reason, 'EVENT');
  assert.strictEqual(verify(K.publicKey, 'OP26', 'hello').reason, 'FORMAT');
  assert.strictEqual(parse(null), null);
});
test('ticket ids are unique', () => {
  assert.strictEqual(new Set(Array.from({ length: 20000 }, newTicketId)).size, 20000);
});

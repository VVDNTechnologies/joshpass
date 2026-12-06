'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { generateKeyPair, verify, parse } = require('../shared/ticket');

// The admin page signs in the browser; prove its output verifies with the same code the server-side tools use.
test('admin page tickets verify with the public key', async () => {
  const { importPrivateKey, keyMatchesPublic, encodeTicket, newTicketId } = await import('../web/admin/ticketcrypto.js');
  const K = generateKeyPair(), OTHER = generateKeyPair();
  const key = await importPrivateKey(K.privateKeyPem);
  assert.ok(await keyMatchesPublic(key, K.publicKey));
  assert.ok(!(await keyMatchesPublic(key, OTHER.publicKey)));
  const id = newTicketId();
  const qr = await encodeTicket(key, 'Josh26', id, '104500');
  assert.ok(parse(qr));
  assert.deepStrictEqual(verify(K.publicKey, 'Josh26', qr), { ok: true, ticket_id: id, emp_id: '104500' });
  await assert.rejects(importPrivateKey('nonsense'));
});
test('parseCsv', async () => {
  const { parseCsv } = await import('../web/admin/ticketcrypto.js');
  const ok = parseCsv('﻿emp_id,Name,dept,location\r\n1,"Doe, Jane",QA,BLR\r\n2,Bob,,\r\n');
  assert.deepStrictEqual(ok.errors, []);
  assert.deepStrictEqual(ok.rows[0], { emp_id: '1', name: 'Doe, Jane', dept: 'QA', location: 'BLR' });
  assert.strictEqual(ok.rows.length, 2);
  assert.ok(parseCsv('emp_id,name\n1,A\n1,B').errors[0].includes('duplicate'));
  assert.ok(parseCsv('id,name\n1,A').errors.length);
  assert.ok(parseCsv('emp_id,name\nbad id!,A').errors.length);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');

test('roster helpers', async () => {
  const { hashRows, toMap } = await import('../web/scanner/roster.js');
  const rows = [['1', 'A. Kumar', 'R&D', 'BLR'], ['2', 'Zoë Rao', '', 'HYD']];
  // same text the database hashes: tab between fields, newline between rows, UTF-8
  const crypto = require('crypto');
  assert.strictEqual(await hashRows(rows), crypto.createHash('sha256').update('1\tA. Kumar\tR&D\tBLR\n2\tZoë Rao\t\tHYD', 'utf8').digest('hex'));
  assert.strictEqual(await hashRows([]), crypto.createHash('sha256').update('').digest('hex'));
  assert.deepStrictEqual(toMap(rows).get('2'), { name: 'Zoë Rao', dept: '', location: 'HYD' });
});

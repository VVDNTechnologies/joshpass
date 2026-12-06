#!/usr/bin/env node
'use strict';
// One-time per event: node scripts/gen-keys.js
// Writes keys/private.pem (keep on THIS machine only, back it up offline) and prints the PUBLIC_KEY for web/config.js.
const fs = require('fs');
const path = require('path');
const { KEY_FILE } = require('./lib/common');
const { generateKeyPair } = require('../shared/ticket');

if (fs.existsSync(KEY_FILE)) {
  console.error(`${KEY_FILE} already exists. Refusing to overwrite: a new key invalidates every printed ticket.`);
  process.exit(1);
}
const { privateKeyPem, publicKey } = generateKeyPair();
fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
fs.writeFileSync(KEY_FILE, privateKeyPem, { mode: 0o600 });
fs.writeFileSync(path.join(path.dirname(KEY_FILE), 'public.txt'), publicKey + '\n');
console.log(`Private key: ${KEY_FILE}  (never share or commit)\n\nSet in web/config.js:\nexport const PUBLIC_KEY = '${publicKey}';`);

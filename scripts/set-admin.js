#!/usr/bin/env node
'use strict';
// Grants dashboard access: node scripts/set-admin.js ops@company.com [--remove]
// Takes effect immediately (the dashboard checks the admins table on every refresh); no re-sign-in needed.
const { getDb, closeDb, args } = require('./lib/common');
(async () => {
  const a = args();
  const email = String(a._[0] || '').trim().toLowerCase();
  if (!email) throw new Error('email required');
  const db = getDb();
  if (a.remove) await db.query('delete from admins where lower(email) = $1', [email]);
  else await db.query('insert into admins (email) values ($1) on conflict do nothing', [email]);
  console.log(`${email}: admin=${!a.remove}`);
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(closeDb);

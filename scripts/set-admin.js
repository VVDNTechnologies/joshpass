#!/usr/bin/env node
'use strict';
// Grants access: node scripts/set-admin.js ops@company.com [--role viewer|manager] [--remove]
// viewer = dashboard only; manager (default) = dashboard + admin page (upload tickets, clear data). Re-running changes the role.
// Takes effect immediately (the dashboard checks the admins table on every refresh); no re-sign-in needed.
const { getDb, closeDb, args } = require('./lib/common');
(async () => {
  const a = args();
  const email = String(a._[0] || '').trim().toLowerCase();
  if (!email) throw new Error('email required');
  const db = getDb();
  if (a.remove) await db.query('delete from admins where lower(email) = $1', [email]);
  else {
    const role = a.role === undefined ? 'manager' : String(a.role);
    if (!['viewer', 'manager'].includes(role)) throw new Error('--role must be viewer or manager');
    await db.query('insert into admins (email, role) values ($1, $2) on conflict (email) do update set role = excluded.role', [email, role]);
    console.log(`${email}: ${role}`);
    return;
  }
  console.log(`${email}: removed`);
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(closeDb);

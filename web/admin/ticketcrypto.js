// Browser-side ticket helpers (no DOM, so they can be unit-tested in Node). Mirrors shared/ticket.js:
// QR = EVENT|TICKET_ID|EMP_ID|SIG, SIG = Ed25519 over the UTF-8 bytes "EVENT|TICKET_ID|EMP_ID", base64url.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const EMP_RE = /^[A-Za-z0-9_-]{1,16}$/;

export const b64uToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export const bytesToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function newTicketId() {
  const b = crypto.getRandomValues(new Uint8Array(10));
  return [...b].map((x) => B32[x & 31]).join('');
}

/** PEM (PKCS#8, as written by `npm run keys`) -> CryptoKey. Throws a readable error. */
export async function importPrivateKey(pem) {
  const body = String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  if (!body) throw new Error('Paste the private key (the text of keys/private.pem).');
  try {
    return await crypto.subtle.importKey('pkcs8', b64uToBytes(body), { name: 'Ed25519' }, false, ['sign']);
  } catch {
    throw new Error('Not a valid Ed25519 private key (expected the PKCS#8 PEM from `npm run keys`). Use Chrome 137+ / current Safari or Firefox.');
  }
}

/** Signs a probe and verifies it with PUBLIC_KEY from config.js, so a wrong key is caught before any ticket is made. */
export async function keyMatchesPublic(privateKey, publicKeyB64u) {
  const pub = await crypto.subtle.importKey('raw', b64uToBytes(publicKeyB64u), { name: 'Ed25519' }, false, ['verify']);
  const msg = new TextEncoder().encode('probe');
  return crypto.subtle.verify('Ed25519', pub, await crypto.subtle.sign('Ed25519', privateKey, msg), msg);
}

export async function encodeTicket(privateKey, event, ticketId, empId) {
  const p = `${event}|${ticketId}|${empId}`;
  return `${p}|${bytesToB64u(await crypto.subtle.sign('Ed25519', privateKey, new TextEncoder().encode(p)))}`;
}

/** Copy of shared/phone.js (test/admin.test.js keeps the two identical): digits only, with country code, no "+". '' if invalid. */
export function normalizePhone(raw, defaultCc = '91') {
  const s = String(raw == null ? '' : raw).trim();
  let d = s.replace(/\D/g, '');
  if (!d) return '';
  if (!s.startsWith('+')) {
    if (d.startsWith('00')) d = d.slice(2);
    else if (d.length === 11 && d.startsWith('0')) d = defaultCc + d.slice(1);
    else if (d.length === 10) d = defaultCc + d;
  }
  return /^[0-9]{8,15}$/.test(d) ? d : '';
}
const EMAIL_RE = /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/;

/** CSV text -> { rows: [{emp_id,name,dept,location,email,phone}], errors, warnings }. Handles quotes, CRLF and a BOM. email/phone optional. */
export function parseCsv(text, defaultCc = '91') {
  const recs = []; let rec = [], cell = '', q = false;
  const t = String(text).replace(/^﻿/, '');
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { rec.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; rec.push(cell); cell = ''; recs.push(rec); rec = []; }
    else cell += c;
  }
  if (cell || rec.length) { rec.push(cell); recs.push(rec); }
  const lines = recs.filter((r) => r.some((x) => x.trim()));
  const errors = [], warnings = [];
  if (!lines.length) return { rows: [], errors: ['The CSV is empty.'], warnings };
  const head = lines[0].map((h) => h.trim().toLowerCase());
  for (const need of ['emp_id', 'name']) if (!head.includes(need)) errors.push(`Missing column "${need}". Expected: emp_id,name,dept,location`);
  if (errors.length) return { rows: [], errors, warnings };
  const rows = [], seen = new Set();
  lines.slice(1).forEach((l, i) => {
    const o = Object.fromEntries(head.map((h, k) => [h, (l[k] || '').trim()]));
    const row = `Row ${i + 2}`;
    if (!o.emp_id || !o.name) return errors.push(`${row}: emp_id and name are required`);
    if (!EMP_RE.test(o.emp_id)) return errors.push(`${row}: emp_id "${o.emp_id}" must be 1-16 letters, digits, "-" or "_"`);
    if (seen.has(o.emp_id)) return errors.push(`${row}: duplicate emp_id ${o.emp_id}`);
    seen.add(o.emp_id);
    let email = (o.email || '').trim().toLowerCase();
    if (email && !EMAIL_RE.test(email)) { warnings.push(`${row}: "${o.email}" is not a valid email - ignored`); email = ''; }
    const phone = normalizePhone(o.phone, defaultCc);
    if ((o.phone || '').trim() && !phone) warnings.push(`${row}: "${o.phone}" is not a valid phone number - ignored`);
    rows.push({ emp_id: o.emp_id, name: o.name, dept: o.dept || '', location: o.location || '', email, phone });
  });
  return { rows, errors, warnings };
}

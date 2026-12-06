'use strict';
// QR format:  EVENT|TICKET_ID|EMP_ID|SIG   e.g. OP26|7Q3K5XMA2B|104523|<86 chars base64url>
// SIG = Ed25519 signature over the UTF-8 bytes "EVENT|TICKET_ID|EMP_ID".
// Only the ticket-generating machine holds the PRIVATE key. The server and desk phones hold the public key,
// so they can verify tickets but never create them.
// The browser scanner re-implements verify() with WebCrypto (web/scanner/scanner.js) - keep them in sync.
const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RE = { event: /^[A-Za-z0-9]{2,8}$/, ticket: /^[A-Z2-7]{10}$/, emp: /^[A-Za-z0-9_-]{1,16}$/, sig: /^[A-Za-z0-9_-]{86}$/ };
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex'); // DER header for a raw 32-byte Ed25519 public key

function newTicketId() {
  const b = crypto.randomBytes(10);
  let s = '';
  for (const x of b) s += B32[x & 31]; // 256 % 32 == 0, so no modulo bias
  return s;
}

// -> { privateKeyPem, publicKey } where publicKey is the raw 32 bytes as base64url (what PUBLIC_KEY holds)
function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).subarray(SPKI_PREFIX.length).toString('base64url'),
  };
}

const payload = (event, ticketId, empId) => `${event}|${ticketId}|${empId}`;

function sign(privateKeyPem, event, ticketId, empId) {
  return crypto.sign(null, Buffer.from(payload(event, ticketId, empId)), privateKeyPem).toString('base64url');
}

function encode(privateKeyPem, event, ticketId, empId) {
  return `${payload(event, ticketId, empId)}|${sign(privateKeyPem, event, ticketId, empId)}`;
}

function parse(qr) {
  const p = String(qr == null ? '' : qr).trim().split('|');
  if (p.length !== 4) return null;
  const [event, ticket_id, emp_id, sig] = p;
  if (!RE.event.test(event) || !RE.ticket.test(ticket_id) || !RE.emp.test(emp_id) || !RE.sig.test(sig)) return null;
  return { event, ticket_id, emp_id, sig };
}

function publicKeyObject(publicKeyB64u) {
  const raw = Buffer.from(publicKeyB64u, 'base64url');
  if (raw.length !== 32) throw new Error('PUBLIC_KEY must be a 32-byte Ed25519 key (base64url)');
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

// -> { ok, reason?, ticket_id?, emp_id? }
function verify(publicKeyB64u, expectedEvent, qr) {
  const p = parse(qr);
  if (!p) return { ok: false, reason: 'FORMAT' };
  const ids = { ticket_id: p.ticket_id, emp_id: p.emp_id };
  if (p.event !== expectedEvent) return { ok: false, reason: 'EVENT', ...ids };
  const good = crypto.verify(null, Buffer.from(payload(p.event, p.ticket_id, p.emp_id)), publicKeyObject(publicKeyB64u), Buffer.from(p.sig, 'base64url'));
  return good ? { ok: true, ...ids } : { ok: false, reason: 'SIG', ...ids };
}

module.exports = { newTicketId, generateKeyPair, sign, encode, parse, verify };

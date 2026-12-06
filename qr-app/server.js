#!/usr/bin/env node
'use strict';
// QR generator web app. Run on the PRINTING machine: it needs keys/private.pem, which must never be hosted.
//   npm run web            -> http://localhost:3000   (PORT / --port to change)
// Default: binds to 127.0.0.1, no login. Remote access (e.g. over Tailscale): set in .env
//   QR_APP_PASSWORD=<long passphrase>   QR_APP_HOST=0.0.0.0 (or the Tailscale IP)   QR_APP_ALLOWED_HOSTS=my-pc,100.x.y.z
// A password is mandatory whenever the host is not loopback. Mutating calls also need a custom header and an allowed Origin.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { config, getDb, args, csvCell } = require('../scripts/lib/common');
const { parseRows, issueTickets, storeQr } = require('../scripts/lib/generate');
const { renderCards } = require('../scripts/lib/render');
const { smtpStatus, sendTicket } = require('../scripts/lib/mail');
const { encode } = require('../shared/ticket');

const PORT = Number(args().port || process.env.PORT || 3000);
const OUT = path.join(__dirname, '..', 'out', 'web'); // separate from the CLI's out/ so the two never overwrite each other
const MAX_BODY = 5 * 1024 * 1024;
let cfg;
let state = null; // { dryRun, tickets: Map emp_id -> ticket + {status, mail} }

const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function body(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > MAX_BODY) { reject(new Error('Request too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(new Error('Invalid JSON')); } });
  });
}

const view = async (t) => ({
  emp_id: t.emp_id, name: t.name, dept: t.dept, location: t.location, email: t.email, ticket_id: t.ticket_id,
  status: t.status, mail: t.mail || null,
  svg: await QRCode.toString(encode(cfg.privateKey, cfg.event, t.ticket_id, t.emp_id), { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }),
});

async function generate(req, res) {
  const { csv, dryRun } = await body(req);
  if (!csv || !String(csv).trim()) return json(res, 400, { error: 'CSV is empty' });
  const { rows, warnings } = parseRows(String(csv));
  const { created, existing, used } = await issueTickets(rows, { dryRun: !!dryRun, getDb });
  if (!dryRun) await storeQr(getDb, cfg, [...created, ...existing]);
  const tickets = new Map();
  for (const t of created) tickets.set(t.emp_id, { ...t, status: 'new' });
  for (const t of existing) tickets.set(t.emp_id, { ...t, status: 'existing' });
  state = { dryRun: !!dryRun, tickets };
  fs.mkdirSync(OUT, { recursive: true });
  const list = [...tickets.values()];
  fs.writeFileSync(path.join(OUT, 'tickets.html'), await renderCards(cfg, list));
  fs.writeFileSync(path.join(OUT, 'tickets.csv'), csvOf(list));
  json(res, 200, {
    dryRun: state.dryRun, warnings, usedSkipped: used,
    counts: { new: created.length, existing: existing.length, used: used.length, withEmail: list.filter((t) => t.email).length },
    tickets: await Promise.all(list.map(view)),
  });
}

const csvOf = (list) => ['emp_id,name,email,ticket_id,qr',
  ...list.map((t) => [t.emp_id, t.name, t.email, t.ticket_id, encode(cfg.privateKey, cfg.event, t.ticket_id, t.emp_id)].map(csvCell).join(','))].join('\n') + '\n';

async function email(req, res) {
  if (!state) return json(res, 400, { error: 'Generate tickets first' });
  if (state.dryRun) return json(res, 400, { error: 'Dry-run tickets are not registered in the database - they would be rejected at the gate. Generate without dry-run to email.' });
  if (!smtpStatus().configured) return json(res, 400, { error: 'SMTP is not configured in .env (see README)' });
  const { emp_ids, subject, message, testTo } = await body(req);
  if (!subject || !message) return json(res, 400, { error: 'Subject and message are required' });
  const to = String(testTo || '').trim();
  if (to && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return json(res, 400, { error: 'Test address is not a valid email' });
  const picked = (Array.isArray(emp_ids) ? emp_ids : []).map((id) => state.tickets.get(String(id))).filter(Boolean);
  if (!picked.length) return json(res, 400, { error: 'No tickets selected' });
  const results = [];
  for (const t of picked) {
    if (!to && !t.email) { results.push({ emp_id: t.emp_id, ok: false, error: 'No email address' }); continue; }
    try {
      await sendTicket(cfg, t, { subject, message, to });
      if (!to) t.mail = { ok: true, at: new Date().toISOString() };
      results.push({ emp_id: t.emp_id, ok: true });
    } catch (e) {
      if (!to) t.mail = { ok: false, error: e.message };
      results.push({ emp_id: t.emp_id, ok: false, error: e.message });
    }
    await sleep(Number(process.env.MAIL_DELAY_MS || 150)); // be gentle with SMTP rate limits
  }
  json(res, 200, { testMode: !!to, results });
}

const HOST = process.env.QR_APP_HOST || '127.0.0.1';
const PASSWORD = process.env.QR_APP_PASSWORD || '';
const ALLOWED = new Set(['localhost', '127.0.0.1', '[::1]', ...(process.env.QR_APP_ALLOWED_HOSTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)]);
const hostOk = (h) => ALLOWED.has(String(h || '').toLowerCase().replace(/:\d+$/, ''));

// --- login (only when QR_APP_PASSWORD is set) ---
const sessions = new Map(); // token -> expiry ms
const fails = new Map();    // ip -> { n, until }
const SESSION_MS = 8 * 3600e3;
const sha = (x) => crypto.createHash('sha256').update(String(x)).digest();
const cookie = (req) => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).map((c) => c.split(/=(.*)/s).slice(0, 2)));
const authed = (req) => {
  if (!PASSWORD) return true;
  const exp = sessions.get(cookie(req).qr_session);
  return !!exp && exp > Date.now();
};
async function login(req, res) {
  const ip = req.socket.remoteAddress, f = fails.get(ip) || { n: 0, until: 0 };
  if (f.until > Date.now()) return json(res, 429, { error: 'Too many attempts - wait a minute' });
  const { password } = await body(req);
  if (!crypto.timingSafeEqual(sha(password), sha(PASSWORD))) {
    f.n++; if (f.n >= 5) { f.n = 0; f.until = Date.now() + 60e3; } fails.set(ip, f);
    return json(res, 401, { error: 'Wrong password' });
  }
  fails.delete(ip);
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(token, Date.now() + SESSION_MS);
  res.setHeader('Set-Cookie', `qr_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`);
  json(res, 200, { ok: true });
}
const LOGIN_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in</title>
<body style="font:16px system-ui;max-width:320px;margin:15vh auto;padding:0 16px"><h2>Ticket QR Generator</h2>
<form id=f><input id=p type=password placeholder=Password autofocus style="width:100%;padding:10px;font:inherit;box-sizing:border-box"><button style="margin-top:10px;padding:10px 16px;font:inherit">Sign in</button></form><p id=e style="color:#b42318"></p>
<script>f.onsubmit=async(ev)=>{ev.preventDefault();const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'joshpass'},body:JSON.stringify({password:p.value})});
if(r.ok)location.reload();else e.textContent=(await r.json()).error}</script>`;

const server = http.createServer(async (req, res) => {
  try {
    if (!hostOk(req.headers.host)) return json(res, 403, { error: 'Forbidden host' });
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'POST') {
      if (req.headers['x-requested-with'] !== 'joshpass' || (req.headers.origin && !hostOk(new URL(req.headers.origin).host))) return json(res, 403, { error: 'Forbidden' });
      if (url.pathname === '/api/login' && PASSWORD) return await login(req, res);
    }
    if (!authed(req)) {
      if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(LOGIN_PAGE); }
      return json(res, 401, { error: 'Sign in required' });
    }
    if (req.method === 'GET') {
      if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(__dirname, 'index.html'))); }
      if (url.pathname === '/api/config') return json(res, 200, { event: cfg.eventName, code: cfg.event, date: cfg.eventDate, smtp: smtpStatus(), hasDb: !!process.env.SUPABASE_DB_URL });
      if (url.pathname === '/cards.html' && state) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(await renderCards(cfg, [...state.tickets.values()])); }
      if (url.pathname === '/tickets.csv' && state) { res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="tickets.csv"' }); return res.end(csvOf([...state.tickets.values()])); }
      return json(res, 404, { error: 'Not found' });
    }
    if (req.method === 'POST') {
      if (url.pathname === '/api/generate') return await generate(req, res);
      if (url.pathname === '/api/email') return await email(req, res);
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    json(res, 400, { error: e.message });
  }
});

try { cfg = config(); } catch (e) { console.error(e.message); process.exit(1); }
if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && !PASSWORD) { console.error('Refusing to listen on ' + HOST + ' without QR_APP_PASSWORD set in .env'); process.exit(1); }
if (PASSWORD && PASSWORD.length < 12) { console.error('QR_APP_PASSWORD must be at least 12 characters'); process.exit(1); }
server.listen(PORT, HOST, () => console.log(`QR generator: http://${HOST}:${PORT}${PASSWORD ? '  (password required)' : ''}  (Ctrl+C to stop)`));

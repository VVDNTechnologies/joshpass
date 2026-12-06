import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';
import { downloadRoster, loadRoster, saveRoster, wipeRoster, toMap } from './roster.js';
import { SUPABASE_URL, SUPABASE_ANON_KEY, EVENT_CODE, PUBLIC_KEY, ALLOWED_DOMAIN, GATES } from '../config.js';

const APP_VERSION = '3.1.0';
const SERVER_TIMEOUT_MS = 3000;   // after this, fall back to offline acceptance
const RESULT_MS = 1500;           // full-screen result duration
const REPEAT_IGNORE_MS = 3000;    // ignore the same code re-read while it is still in front of the camera
const HEARTBEAT_MS = 60000;

const $ = (id) => document.getElementById(id);
const configured = !SUPABASE_URL.includes('YOUR-PROJECT-REF');
const sb = createClient(configured ? SUPABASE_URL : 'https://invalid.supabase.co', SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });

// ---- persisted state (localStorage; wrapped because it can throw in private mode) ----
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
};
let queue = store.get('queue', []);          // scans accepted offline, awaiting sync
let seen = new Set(store.get('seen', []));   // ticket ids this phone has accepted
let latencies = [];                          // last 50 scan->response times (ms), reported via heartbeat as p95
let lastScanAt = null;
let pubKey = null;
let accepted = 0;
let operator = '';
let roster = new Map();   // emp_id -> { name, dept, location }, pre-loaded on office Wi-Fi (see Sync roster)
const persist = () => { store.set('queue', queue); store.set('seen', [...seen]); };

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

// ---- sign-in / setup screen ----
for (const g of GATES) $('gate').add(new Option(g, g));
$('gate').value = store.get('gate', GATES[0]);
$('device').value = store.get('device', '');
const err = (m) => { $('err').textContent = m || ''; };

$('signin').onclick = async () => {
  if (!configured) return err('Set SUPABASE_URL and SUPABASE_ANON_KEY in web/config.js');
  const queryParams = { prompt: 'select_account' };
  if (ALLOWED_DOMAIN) queryParams.hd = ALLOWED_DOMAIN;
  const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname, queryParams } });
  if (error) err(error.message);
};
const setUser = (session) => {
  const u = session && session.user;
  operator = u ? u.email : '';
  $('who').textContent = u ? `Signed in: ${u.email}` : 'Not signed in';
  $('start').disabled = !u;
  $('syncRoster').disabled = !u;
};
sb.auth.onAuthStateChange((_ev, session) => setUser(session));
sb.auth.getSession().then(({ data }) => setUser(data.session));

// ---- roster pre-load ----
const showRoster = (meta) => {
  $('rosterInfo').textContent = meta
    ? `Roster: ${meta.count.toLocaleString()} people · #${meta.hash.slice(0, 6)} · synced ${new Date(meta.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`
    : 'Roster: not loaded (offline scans will show Emp ID only)';
  $('rosterInfo').className = meta ? 'ok' : 'warn';
  $('bar-roster').textContent = meta ? `#${meta.hash.slice(0, 6)}` : 'no roster';
};
loadRoster().then((r) => { if (r && r.rows) { roster = toMap(r.rows); showRoster(r); } else showRoster(null); });

$('syncRoster').onclick = async () => {
  $('syncRoster').disabled = true; err('');
  try {
    const r = await downloadRoster(sb, (n) => { $('rosterInfo').textContent = `Downloading... ${n}`; });
    await saveRoster(r);
    roster = toMap(r.rows); showRoster(r);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); // ask the browser not to evict it
  } catch (e) { err(`Roster sync failed: ${e.message || e}`); loadRoster().then(showRoster); }
  finally { $('syncRoster').disabled = !operator; }
};
$('wipeRoster').onclick = async () => {
  if (!confirm('Delete the employee roster from this phone? Do this after the event.')) return;
  await wipeRoster(); roster = new Map(); showRoster(null);
};

$('start').onclick = async () => {
  const device = $('device').value.trim();
  if (!device) return err('Enter a device ID');
  if (!roster.size && !confirm('No roster on this phone. If the network drops, offline scans will show only the Emp ID, not the name. Start anyway?')) return;
  store.set('gate', $('gate').value); store.set('device', device);
  try {
    err('');
    try {
      pubKey = await crypto.subtle.importKey('raw', b64uToBytes(PUBLIC_KEY), { name: 'Ed25519' }, false, ['verify']);
    } catch {
      throw new Error('This browser cannot verify Ed25519 signatures. Update Chrome (v137+), and check PUBLIC_KEY in config.js.');
    }
    await begin($('gate').value, device);
  } catch (e) { err(e.message || String(e)); }
};

// ---- crypto (mirrors shared/ticket.js): Ed25519 verify with the public key ----
const RE = /^([A-Za-z0-9]{2,8})\|([A-Z2-7]{10})\|([A-Za-z0-9_-]{1,16})\|([A-Za-z0-9_-]{86})$/;
function b64uToBytes(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
async function verifyLocal(text) {
  const m = RE.exec(text.trim());
  if (!m || m[1] !== EVENT_CODE) return null;
  const ok = await crypto.subtle.verify('Ed25519', pubKey, b64uToBytes(m[4]), new TextEncoder().encode(`${m[1]}|${m[2]}|${m[3]}`));
  return ok ? { ticket_id: m[2], emp_id: m[3] } : null;
}

// ---- result screen ----
let beepCtx = null; // created in begin(), after the Start click (browsers block audio before a user gesture)
function beep(freq, ms) {
  if (!beepCtx) return;
  const o = beepCtx.createOscillator(); const g = beepCtx.createGain();
  o.frequency.value = freq; g.gain.value = 0.2; o.connect(g); g.connect(beepCtx.destination);
  o.start(); o.stop(beepCtx.currentTime + ms / 1000);
}
const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

// What the desk sees. name = who the ticket was issued to, meta = Emp ID line, sub = department / location or the reason.
const who = (r) => (r.emp_id ? `Emp ID ${r.emp_id}` : '');
const where = (r) => [r.dept, r.location].filter(Boolean).join(' · ');
function view(r) {
  switch (r.result) {
    case 'OK':
      if (r.dir === 'out') return { cls: 'OUT', big: '←', name: r.name, meta: who(r), sub: ['OUT - can come back in', where(r)].filter(Boolean).join(' · '), ok: true };
      return { cls: 'OK', big: '✓', name: r.name, meta: who(r), sub: [r.reentry ? 'Welcome back (re-entry)' : '', where(r)].filter(Boolean).join(' · '), ok: true };
    case 'NOT_INSIDE': return { cls: 'FAIL', big: '✗', name: r.name || 'Not inside', meta: who(r), sub: r.reason === 'ALREADY_OUT' ? 'Already marked out' : 'Has not entered yet', ok: false };
    case 'OFFLINE_OK': return { cls: 'OFFLINE_OK', big: r.dir === 'out' ? '←' : '✓', name: r.name || `Emp ID ${r.emp_id}`, meta: r.name ? who(r) : '', sub: [r.dir === 'out' ? 'OUT' : '', where(r), 'Offline - will sync'].filter(Boolean).join(' · '), ok: true };
    case 'DUPLICATE': return { cls: 'FAIL', big: '✗', name: r.name || 'Already used', meta: who(r), sub: r.used_at ? `Used at ${r.gate_id || '?'}, ${fmtTime(r.used_at)}` : [where(r), r.sub || 'Already used'].filter(Boolean).join(' · '), ok: false };
    case 'REVOKED': return { cls: 'FAIL', big: '✗', name: r.name || 'Ticket replaced', meta: who(r), sub: 'Ticket replaced - send to help desk', ok: false };
    case 'AUTH': return { cls: 'FAIL', big: '!', name: 'Sign-in problem', sub: r.sub || 'Sign in again', ok: false };
    default: return { cls: 'FAIL', big: '✗', name: 'Invalid ticket', sub: 'Send to help desk', ok: false };
  }
}
let showing = false;
function show(r) {
  const v = view(r);
  const el = $('result');
  el.className = v.cls; el.style.display = 'flex';
  el.querySelector('.big').textContent = v.big;
  el.querySelector('.name').textContent = v.name || '';
  el.querySelector('.meta').textContent = v.meta || '';
  el.querySelector('.sub').textContent = v.sub || '';
  beep(v.ok ? 880 : 220, v.ok ? 120 : 400);
  navigator.vibrate && navigator.vibrate(v.ok ? 80 : [200, 80, 200]);
  showing = true;
  setTimeout(() => { el.style.display = 'none'; showing = false; }, RESULT_MS);
  if (r.result === 'OK' || r.result === 'OFFLINE_OK') { accepted += r.dir === 'out' ? -1 : (r.reentry ? 0 : 1); $('count').textContent = `${accepted} net in`; }
}

// ---- check-in: one atomic database function (see supabase/schema.sql). Two desks racing for a ticket: exactly one wins. ----
// usedAtMs = null for a live scan (server time); a past time when flushing an offline scan.
// The function also records failures (DUPLICATE / REVOKED / ...) in scan_log, so the phone does not have to.
const AUTH_CODES = new Set(['42501', 'PGRST301', 'PGRST302']);
async function checkIn(v, scanId, usedAtMs, g, d, dir = 'in') {
  const { data, error } = await sb.rpc('checkin', {
    p_ticket_id: v.ticket_id, p_emp_id: v.emp_id, p_scan_id: scanId, p_gate: g, p_device: d,
    p_used_at: usedAtMs ? new Date(usedAtMs).toISOString() : null, p_dir: dir,
  });
  if (error) {
    const auth = AUTH_CODES.has(error.code) || error.status === 401 || error.status === 403;
    throw Object.assign(new Error(error.message), { code: auth ? 'auth' : 'net' });
  }
  return data;
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'timeout' })), ms))]);

// A code the phone rejected locally. Best effort: never blocks the desk.
function logBadScan(scanId, raw) {
  sb.rpc('log_event', { p_scan_id: scanId, p_result: 'BAD_SIG', p_gate: gate, p_device: device, p_raw: raw.slice(0, 100) }).then(() => {}, () => {});
}

// ---- scan handling ----
let gate = '', device = '', lastText = '', lastTextAt = 0;
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));

async function onScan(text) {
  const now = Date.now();
  if (showing || (text === lastText && now - lastTextAt < REPEAT_IGNORE_MS)) return;
  lastText = text; lastTextAt = now;
  const t0 = performance.now();
  const id = uuid();

  const v = await verifyLocal(text);
  if (!v) { // fake / edited / other event: red immediately
    show({ result: 'BAD_SIG' });
    logBadScan(id, text);
    return;
  }

  const dir = mode;
  try {
    const r = await withTimeout(checkIn(v, id, null, gate, device, dir), SERVER_TIMEOUT_MS);
    latencies.push(Math.round(performance.now() - t0)); latencies = latencies.slice(-50);
    lastScanAt = Date.now();
    if (r.result === 'OK') { if (r.dir === 'out') seen.delete(v.ticket_id); else seen.add(v.ticket_id); persist(); }
    show(r);
  } catch (e) {
    if (e.code === 'auth') return show({ result: 'AUTH', sub: 'Not allowed - sign in with your company account' });
    // No answer within 3 s (or network down): signature is already valid, so accept; this phone blocks repeats.
    lastScanAt = Date.now();
    const p = roster.get(v.emp_id) || {};
    if (dir === 'in' && seen.has(v.ticket_id)) return show({ result: 'DUPLICATE', emp_id: v.emp_id, name: p.name || `Emp ID ${v.emp_id}`, dept: p.dept, location: p.location, sub: 'Already scanned on this phone' });
    if (dir === 'in') seen.add(v.ticket_id); else seen.delete(v.ticket_id); // the server settles re-entry / not-inside when this syncs
    queue.push({ qr: text, client_scan_id: id, scanned_at: Date.now(), gate_id: gate, device_id: device, dir });
    persist(); updateQueueLbl();
    show({ result: 'OFFLINE_OK', dir, emp_id: v.emp_id, name: p.name, dept: p.dept, location: p.location });
  }
}

// ---- offline sync + heartbeat ----
const updateQueueLbl = () => { $('queue').textContent = queue.length ? `${queue.length} queued` : ''; };
let syncing = false;
async function sync() {
  if (syncing || !queue.length) return;
  syncing = true;
  let dups = 0;
  try {
    while (queue.length) {
      const q = queue[0];
      const m = RE.exec(q.qr);
      if (m) {
        // flush with the gate/device the scan happened at; the database logs duplicates / revoked itself
        const r = await withTimeout(checkIn({ ticket_id: m[2], emp_id: m[3] }, q.client_scan_id, q.scanned_at, q.gate_id, q.device_id, q.dir || 'in'), 10000);
        if (r.result === 'DUPLICATE') dups++;
      }
      queue.shift(); persist(); updateQueueLbl();
    }
  } catch { /* still offline or transient: retry on next tick */ } finally { syncing = false; }
  if (dups) $('count').textContent = `${dups} dup at sync!`;
}

function p95(a) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]; }

async function heartbeat() {
  const p = p95(latencies);
  try {
    const { error } = await withTimeout(sb.rpc('heartbeat', {
      p_device: device, p_gate: gate, p_queued: queue.length, p_version: APP_VERSION, p_p95: p, p_n: latencies.length,
      p_last_scan: lastScanAt ? new Date(lastScanAt).toISOString() : null,
    }), 10000);
    if (error) throw error;
    $('net').textContent = 'online'; $('net').className = 'on';
  } catch {
    $('net').textContent = 'offline'; $('net').className = 'off';
  }
}

// ---- entry / exit mode (temporary out and back in): tap the bar button to switch. Always starts in ENTRY. ----
let mode = 'in';
function setMode(m) {
  mode = m;
  const b = $('mode'); b.textContent = m === 'in' ? 'ENTRY MODE · tap to switch to EXIT' : 'EXIT MODE · tap to switch to ENTRY'; b.className = m === 'in' ? 'in' : 'out';
}
$('mode').onclick = () => setMode(mode === 'in' ? 'out' : 'in');

// ---- start ----
async function begin(g, d) {
  gate = g; device = d; setMode('in');
  $('login').style.display = 'none'; $('app').style.display = 'block';
  $('gateLbl').textContent = `${gate} · ${device}`;
  updateQueueLbl();
  try { await navigator.wakeLock.request('screen'); } catch { /* optional */ }
  try { beepCtx = new AudioContext(); await beepCtx.resume(); } catch { /* audio optional */ }
  // Dense QR (~110 chars): use the phone's native detector when present, ask for a HD frame, scan the whole frame (no small box).
  const scanner = new Html5Qrcode('reader', { formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE], experimentalFeatures: { useBarCodeDetectorIfSupported: true }, verbose: false });
  try {
    await scanner.start({ facingMode: 'environment' }, { fps: 10, videoConstraints: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } } }, onScan, () => {});
  } catch (e) {
    $('login').style.display = 'block'; $('app').style.display = 'none';
    alert(`Camera could not start: ${e && e.message || e}\nAllow camera access for this site (it needs HTTPS) and try again.`);
    return;
  }
  heartbeat(); setInterval(heartbeat, HEARTBEAT_MS); setInterval(sync, 10000);
  addEventListener('online', sync);
}

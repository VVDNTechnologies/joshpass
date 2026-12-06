import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY, ALLOWED_DOMAIN, EVENT_CODE, PUBLIC_KEY } from '../config.js';
import { importPrivateKey, keyMatchesPublic, encodeTicket, newTicketId, parseCsv } from './ticketcrypto.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const configured = !SUPABASE_URL.includes('YOUR-PROJECT-REF');
const sb = createClient(configured ? SUPABASE_URL : 'https://invalid.supabase.co', SUPABASE_ANON_KEY);
const say = (id, cls, text) => { $(id).innerHTML = text ? `<div class="msg ${cls}">${esc(text)}</div>` : ''; };

$('ev').textContent = EVENT_CODE;
$('signin').onclick = async () => {
  if (!configured) return ($('msg').textContent = 'Set SUPABASE_URL and SUPABASE_ANON_KEY in web/config.js');
  const queryParams = { prompt: 'select_account' };
  if (ALLOWED_DOMAIN) queryParams.hd = ALLOWED_DOMAIN;
  const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname, queryParams } });
  if (error) $('msg').textContent = error.message;
};
let started = false, me = '';
async function enter(session) {
  if (!session || started) return;
  const { data, error } = await sb.rpc('is_manager');
  if (error || !data) { $('msg').textContent = `${session.user.email} does not have access to this page. Ask for: npm run set-admin -- ${session.user.email} --role manager`; return; }
  started = true; me = session.user.email.toLowerCase(); $('gate').style.display = 'none'; $('main').style.display = 'block'; loadUsers(); loadGuests(); loadStats(); loadBot();
}
sb.auth.onAuthStateChange((_ev, session) => { setTimeout(() => enter(session), 0); });
sb.auth.getSession().then(({ data }) => enter(data.session));

// ---- CSV input ----
$('file').onchange = async (e) => { const f = e.target.files[0]; if (f) $('csv').value = await f.text(); };
$('sample').onclick = () => { $('csv').value = 'emp_id,name,dept,location\n900001,Test One,QA,BLR\n900002,Test Two,R&D,HYD\n900003,Test Three,HR,BLR\n'; };

// ---- QR rendering (qrcode-generator, byte mode, level M; ~110 chars = version 7) ----
function qrSvg(text) {
  const q = window.qrcode(0, 'M'); q.addData(text, 'Byte'); q.make();
  const n = q.getModuleCount(), m = 1; let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!q.isDark(r, c)) continue;
    let e = c; while (e + 1 < n && q.isDark(r, e + 1)) e++;
    d += `M${c + m} ${r + m}h${e - c + 1}v1h-${e - c + 1}z`; c = e;
  }
  const s = n + 2 * m;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s} ${s}" shape-rendering="crispEdges"><rect width="${s}" height="${s}" fill="#fff"/><path d="${d}"/></svg>`;
}

let tickets = []; // [{emp_id,name,dept,location,ticket_id,qr,status}]
const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

$('gen').onclick = async () => {
  say('genmsg', '', ''); $('results').hidden = true;
  const { rows, errors, warnings } = parseCsv($('csv').value, ($('cc').value || '91').replace(/\D/g, '') || '91');
  if (errors.length) return say('genmsg', 'err', errors.slice(0, 10).join('\n') + (errors.length > 10 ? `\n…and ${errors.length - 10} more` : ''));
  if (!rows.length) return say('genmsg', 'err', 'No employees found in the CSV.');
  $('gen').disabled = true;
  try {
    const key = await importPrivateKey($('pk').value);
    if (!(await keyMatchesPublic(key, PUBLIC_KEY))) throw new Error('This private key does not match PUBLIC_KEY in config.js. Tickets made with it would be rejected by every scanner.');
    const dry = $('dry').checked;
    let out;
    if (dry) out = rows.map((r) => ({ ...r, ticket_id: newTicketId(), status: 'preview' }));
    else {
      out = [];
      const done = [];
      for (const part of chunk(rows, 500)) {
        $('note').textContent = `Uploading ${done.length + part.length} / ${rows.length}…`;
        const { data, error } = await sb.rpc('admin_issue_tickets', { p_rows: part.map((r) => ({ ...r, ticket_id: newTicketId() })) });
        if (error) throw new Error(`${error.message}${done.length ? `\n(${done.length} employees were already uploaded before this error: run again, they will be reused)` : ''}`);
        const by = new Map(data.map((d) => [d.emp_id, d]));
        for (const r of part) { const d = by.get(r.emp_id); done.push(r); if (d) out.push({ ...r, ticket_id: d.ticket_id, status: d.status }); }
      }
    }
    // already-entered employees keep their ticket and are not reissued
    const usable = out.filter((t) => t.status !== 'used');
    for (const t of usable) t.qr = await encodeTicket(key, EVENT_CODE, t.ticket_id, t.emp_id);
    tickets = usable;
    if (!dry) { // keep the signed QR text on the server: the WhatsApp bot and the email script deliver it (the private key stays here)
      let n = 0;
      for (const part of chunk(usable, 500)) {
        $('note').textContent = `Saving QR codes ${n + part.length} / ${usable.length}…`;
        const { error } = await sb.rpc('admin_store_qr', { p_rows: part.map((t) => ({ ticket_id: t.ticket_id, qr: t.qr })) });
        if (error) throw new Error(`QR codes could not be saved: ${error.message}\n(tickets are uploaded; run again to retry)`);
        n += part.length;
      }
    }
    const n = (s) => out.filter((t) => t.status === s).length;
    const parts = dry ? [`${out.length} preview tickets (not uploaded)`] : [`${n('created')} created`, n('existing') && `${n('existing')} already had a ticket (same QR re-generated)`, n('used') && `${n('used')} already entered (skipped)`];
    $('summary').textContent = parts.filter(Boolean).join(' · ');
    $('rows').innerHTML = usable.slice(0, 200).map((t) => `<tr><td>${esc(t.emp_id)}</td><td>${esc(t.name)}</td><td>${t.ticket_id}</td><td>${t.status}</td></tr>`).join('') +
      (usable.length > 200 ? `<tr><td colspan="4" class="hint">…${usable.length - 200} more (see the cards / CSV)</td></tr>` : '');
    $('results').hidden = false;
    const w = warnings.length ? `\n\nWarnings:\n${warnings.slice(0, 8).join('\n')}${warnings.length > 8 ? `\n…and ${warnings.length - 8} more` : ''}` : '';
    say('genmsg', dry || warnings.length ? 'warn' : 'ok', (dry ? 'Preview only: nothing was uploaded.' : `Uploaded. ${usable.length} QR codes ready: print the cards or download the CSV.`) + w);
    $('note').textContent = '';
    if (!dry) { loadGuests(); loadStats(); }
  } catch (e) { say('genmsg', 'err', e.message || String(e)); $('note').textContent = ''; }
  $('gen').disabled = false;
};

$('print').onclick = () => {
  if (!tickets.length) return;
  const name = esc($('evname').value), date = esc($('evdate').value);
  const cards = tickets.map((t) => `<div class="card"><div class="qr">${qrSvg(t.qr)}</div><div class="meta"><div class="ev">${name}</div><div class="nm">${esc(t.name)}</div>` +
    `<div>Emp ID: <b>${esc(t.emp_id)}</b></div><div>${esc(t.dept)}${t.location ? ' · ' + esc(t.location) : ''}</div><div class="dt">${date}</div><div class="one">One entry · do not share</div></div></div>`).join('\n');
  const html = `<!doctype html><meta charset="utf-8"><title>${name} tickets</title><style>
@page{size:A4;margin:10mm}body{font:12px/1.4 system-ui,sans-serif;margin:0}.sheet{display:grid;grid-template-columns:1fr 1fr;gap:6mm}
.card{display:flex;gap:4mm;align-items:center;border:1px dashed #888;padding:4mm;height:60mm;box-sizing:border-box;break-inside:avoid}
.qr{width:40mm;height:40mm;flex:none}.qr svg{width:100%;height:100%}.ev{font-weight:700;font-size:13px}.nm{font-size:16px;font-weight:700;margin:2mm 0}.dt{margin-top:2mm}.one{margin-top:2mm;color:#666;font-size:10px}
</style><div class="sheet">${cards}</div>`;
  window.open(URL.createObjectURL(new Blob([html], { type: 'text/html' })), '_blank');
};
$('dl').onclick = () => {
  const cell = (v) => /[",\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : v;
  const csv = ['emp_id,name,dept,location,email,phone,ticket_id,qr', ...tickets.map((t) => [t.emp_id, t.name, t.dept, t.location, t.email, t.phone, t.ticket_id, t.qr].map(cell).join(','))].join('\n') + '\n';
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: 'tickets.csv' });
  a.click();
};

// ---- clear data ----
async function clear(scope, word, what) {
  say('clrmsg', '', '');
  const typed = prompt(`${what}\n\nThis cannot be undone. Type ${word} to continue.`);
  if (typed !== word) return;
  const { data, error } = await sb.rpc('admin_clear', { p_scope: scope });
  if (error) return say('clrmsg', 'err', error.message);
  tickets = []; $('results').hidden = true; loadGuests(); loadStats();
  say('clrmsg', 'ok', scope === 'all' ? `Everything cleared (${data.tickets} tickets deleted).` : `Entries reset (${data.tickets} tickets back to unused).`);
}
$('clrscans').onclick = () => clear('scans', 'RESET', 'Reset all entries? Every ticket becomes unused again and the scan log is emptied.');
$('clrall').onclick = () => clear('all', 'DELETE', 'Delete ALL tickets, scan log and devices?');

// ---- access management ----
const ERR = { cannot_change_self: 'You cannot change or remove your own access (so you can never lock yourself out).', bad_email: 'Use a company address (@vvdntech.com or @vvdntech.in).', not_allowed: 'Managers only.' };
async function loadUsers() {
  const { data, error } = await sb.rpc('admin_list_users');
  if (error) return say('umsg', 'err', ERR[error.message] || error.message);
  $('users').innerHTML = data.map((u) => {
    const you = u.email.toLowerCase() === me;
    return `<tr><td>${esc(u.email)}${you ? ' <span class="hint">(you)</span>' : ''}</td><td>${u.role}</td><td>` + (you ? '' :
      `<button class="sec" data-e="${esc(u.email)}" data-r="${u.role === 'manager' ? 'viewer' : 'manager'}">Make ${u.role === 'manager' ? 'viewer' : 'manager'}</button> <button class="danger" data-e="${esc(u.email)}" data-rm="1">Remove</button>`) + '</td></tr>';
  }).join('');
}
async function setUser(email, role) {
  say('umsg', '', '');
  const { error } = await sb.rpc('admin_set_user', { p_email: email, p_role: role });
  if (error) return say('umsg', 'err', ERR[error.message] || error.message);
  say('umsg', 'ok', `${email.toLowerCase()} is now a ${role}.`); loadUsers();
}
$('uadd').onclick = () => { const e = $('uemail').value.trim(); if (e) setUser(e, $('urole').value).then(() => { $('uemail').value = ''; }); };
$('users').onclick = async (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  if (b.dataset.rm) {
    if (!confirm(`Remove access for ${b.dataset.e}?`)) return;
    const { error } = await sb.rpc('admin_remove_user', { p_email: b.dataset.e });
    if (error) return say('umsg', 'err', ERR[error.message] || error.message);
    say('umsg', 'ok', `${b.dataset.e} removed.`); loadUsers();
  } else setUser(b.dataset.e, b.dataset.r);
};

// ---- guest list + roster check ----
// Phones download the same list (Sync roster on the scanner). The short checksum below is what each phone shows as "#xxxxxx",
// so a phone showing a different one needs to sync again.
const G = { rows: [], page: 0, size: 50 };
async function loadGuests() {
  $('gsync').disabled = true; $('gsum').textContent = 'Loading…';
  try {
    const rows = []; let after = '';
    for (;;) {
      const { data, error } = await sb.rpc('participants', { p_after: after, p_limit: 5000 });
      if (error) throw new Error(error.message);
      rows.push(...data);
      if (data.length < 5000) break;
      after = data[data.length - 1][0];
    }
    G.rows = rows.map(([emp_id, name, dept, location, st, , , outside, , hasEmail, hasPhone, emailed, wa]) => ({ emp_id, name, dept, location, sent: [emailed ? 'emailed' : hasEmail ? 'email: not sent' : 'no email', wa ? 'WhatsApp: fetched' : hasPhone ? 'WhatsApp: ready' : 'no phone'].join(' · '), status: st === 'USED' ? (outside ? 'Out' : 'Inside') : st === 'REVOKED' ? 'Revoked' : 'Not entered' }));
    const { data: info } = await sb.rpc('roster_info');
    const entered = G.rows.filter((r) => r.status === 'Inside' || r.status === 'Out').length, out = G.rows.filter((r) => r.status === 'Out').length;
    $('gsum').textContent = `${G.rows.length} guests · ${entered} entered (${out} temporarily out) · roster checksum #${info ? info.hash.slice(0, 6) : '?'} (phones must show the same; if not, tap Sync roster on the scanner) · synced ${new Date().toLocaleTimeString()}`;
    renderGuests();
  } catch (e) { $('gsum').textContent = `Could not load: ${e.message}`; }
  $('gsync').disabled = false;
}
function renderGuests() {
  const q = $('gsearch').value.trim().toLowerCase();
  const rows = G.rows.filter((r) => !q || `${r.emp_id} ${r.name} ${r.dept} ${r.location}`.toLowerCase().includes(q));
  const pages = Math.max(1, Math.ceil(rows.length / G.size));
  G.page = Math.min(G.page, pages - 1);
  $('gcount').textContent = `(${rows.length}${q ? ` of ${G.rows.length}` : ''})`;
  $('glist').innerHTML = rows.slice(G.page * G.size, (G.page + 1) * G.size).map((r) =>
    `<tr><td>${esc(r.emp_id)}</td><td>${esc(r.name)}</td><td>${esc(r.dept)}</td><td>${esc(r.location)}</td><td>${r.status}</td><td class="hint">${r.sent}</td></tr>`).join('') || '<tr><td colspan="6" class="hint">No guests</td></tr>';
  $('gpage').textContent = `Page ${G.page + 1} / ${pages}`;
  $('gprev').disabled = G.page === 0; $('gnext').disabled = G.page >= pages - 1;
}
$('gsync').onclick = loadGuests;
$('gsearch').oninput = () => { G.page = 0; renderGuests(); };
$('gprev').onclick = () => { G.page--; renderGuests(); };
$('gnext').onclick = () => { G.page++; renderGuests(); };

// ---- pass delivery: who has been reached, queue email invites ----
async function loadStats() {
  const { data, error } = await sb.rpc('admin_contact_stats');
  if (error) return ($('cstats').textContent = error.message);
  $('cstats').innerHTML = `${data.total} guests · <b>${data.with_email}</b> with email (${data.emailed} emailed, ${data.queued} queued) · <b>${data.with_phone}</b> with phone (${data.whatsapp} fetched on WhatsApp) · ` +
    `${data.no_email} without email · ${data.no_contact ? `<span style="color:var(--warn)">${data.no_contact} with no email or phone</span>` : 'everyone has an email or phone'}` +
    `<br>Not yet reached and eligible for an email: <b>${data.eligible}</b>${data.missing_qr ? ` · <span style="color:var(--warn)">${data.missing_qr} without a stored QR (upload their row again with the private key)</span>` : ''}`;
}
$('cref').onclick = loadStats;
$('invq').onclick = async () => {
  say('invmsg', '', '');
  const { data, error } = await sb.rpc('admin_request_invites');
  if (error) return say('invmsg', 'err', error.message);
  say('invmsg', data ? 'ok' : 'warn', data ? `${data} email(s) queued. Run "npm run send-invites" on the mailing PC to send them.` : 'Nobody to queue: everyone with an email has been reached, or has no stored QR yet.'); loadStats();
};
$('invc').onclick = async () => {
  const { data, error } = await sb.rpc('admin_cancel_invites');
  if (error) return say('invmsg', 'err', error.message);
  say('invmsg', 'ok', `${data} queued email(s) cancelled.`); loadStats();
};

// ---- WhatsApp bot settings ----
async function loadBot() {
  const { data, error } = await sb.rpc('admin_get_bot');
  if (error) return say('botmsg', 'err', error.message);
  $('botOn').checked = data.enabled; $('botName').value = data.event_name; $('botDate').value = data.event_date;
  $('botInfo').value = data.info_text; $('botHelp').value = data.help_text;
  $('botStats').textContent = `Passes sent: ${data.passes_sent} · failed: ${data.pass_failed} · unknown numbers: ${data.unregistered}`;
}
$('botSave').onclick = async () => {
  say('botmsg', '', '');
  const { error } = await sb.rpc('admin_set_bot', { p_enabled: $('botOn').checked, p_event_name: $('botName').value, p_event_date: $('botDate').value, p_info: $('botInfo').value, p_help: $('botHelp').value });
  if (error) return say('botmsg', 'err', error.message);
  say('botmsg', 'ok', $('botOn').checked ? 'Saved. The bot is ON.' : 'Saved. The bot is OFF: it replies that passes are not available.'); loadBot();
};

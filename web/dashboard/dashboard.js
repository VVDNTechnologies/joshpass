import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY, ALLOWED_DOMAIN } from '../config.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const configured = !SUPABASE_URL.includes('YOUR-PROJECT-REF');
const sb = createClient(configured ? SUPABASE_URL : 'https://invalid.supabase.co', SUPABASE_ANON_KEY);

const WINDOW_MIN = 60, BIN_MS = 5 * 60e3;
const FAILS = ['DUPLICATE', 'BAD_SIG', 'REVOKED', 'NOT_FOUND', 'NOT_INSIDE'];
const COLORS = ['#60a5fa', '#34d399', '#f472b6', '#fbbf24', '#a78bfa', '#f87171', '#2dd4bf', '#fb923c', '#a3e635', '#e879f9', '#38bdf8', '#94a3b8'];

$('signin').onclick = async () => {
  if (!configured) return ($('msg').textContent = 'Set SUPABASE_URL and SUPABASE_ANON_KEY in web/config.js');
  const queryParams = { prompt: 'select_account' };
  if (ALLOWED_DOMAIN) queryParams.hd = ALLOWED_DOMAIN;
  const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname, queryParams } });
  if (error) $('msg').textContent = error.message;
};

const state = { total: 0, entered: 0, ok: [], logs: [], devices: [], skew: 0, snapNow: 0, auto: localStorage.getItem('dashAuto') !== '0' };
let started = false;
async function enter(session) {
  if (!session || started) return;
  const { data, error } = await sb.rpc('is_admin');
  if (error || !data) { $('msg').textContent = `${session.user.email} is not an admin. Ask for: npm run set-admin ${session.user.email}`; return; }
  started = true;
  $('gate').style.display = 'none'; $('main').style.display = 'block';
  start();
}
sb.auth.onAuthStateChange((_ev, session) => { setTimeout(() => enter(session), 0); }); // not awaited inside the callback (supabase-js deadlock guard)
sb.auth.getSession().then(({ data }) => enter(data.session));

// One RPC returns everything; polled every few seconds (a handful of viewers at most).
async function refresh() {
  const { data, error } = await sb.rpc('dashboard_snapshot', { p_minutes: WINDOW_MIN });
  $('upd').style.color = error ? 'var(--bad)' : '';
  if (error || !data) return;
  state.snapNow = data.now;
  state.skew = data.now - Date.now(); // use the database clock so heartbeat ages are right even if this laptop's clock is off
  state.total = data.total; state.entered = data.entered; state.inside = data.inside;
  state.ok = data.ok;          // [{ gate_id, t (5-min bin start, ms), n }]
  state.logs = data.logs;
  state.devices = data.devices;
}
let timers = [];
function setAuto(on) {
  state.auto = on; localStorage.setItem('dashAuto', on ? '1' : '0'); $('auto').checked = on;
  timers.forEach(clearInterval); timers = [];
  if (on) { refresh(); loadParticipants(); timers = [setInterval(refresh, 5000), setInterval(loadParticipants, 20000)]; }
  render();
}
function start() {
  setInterval(render, 1000);
  $('auto').checked = state.auto;
  $('auto').onchange = (e) => setAuto(e.target.checked);
  $('refreshnow').onclick = async () => { $('refreshnow').disabled = true; await Promise.all([refresh(), loadParticipants()]); $('refreshnow').disabled = false; render(); };
  if (state.auto) setAuto(true); else { refresh(); loadParticipants(); } // load once even when paused
}

const hhmmss = (ms) => new Date(ms).toLocaleTimeString([], { hour12: false });

function render() {
  // paused: freeze time at the last snapshot so heartbeat ages and the chart don't drift into false alarms
  const now = state.auto || !state.snapNow ? Date.now() + state.skew : state.snapNow;
  const alerts = [];
  const { entered, total } = state;
  $('entered').textContent = entered; $('total').textContent = total || '-';
  const pct = total ? Math.round((entered / total) * 1000) / 10 : 0;
  $('pct').textContent = total ? `${pct}%` : ''; $('barfill').style.width = `${Math.min(100, pct)}%`;
  $('inside').textContent = state.inside == null ? '' : `Inside now: ${state.inside} · temporarily out: ${entered - state.inside}`;
  $('upd').textContent = state.auto ? `updated ${hhmmss(now)}` : `auto-refresh off · data as of ${hhmmss(now)}`;

  const logs = state.logs;
  const okLogs = state.ok;
  const gates = [...new Set([...okLogs, ...logs].map((l) => l.gate_id).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  // throughput: scans per 5-min bin per gate
  const nb = WINDOW_MIN * 60e3 / BIN_MS, t0 = Math.floor(now / BIN_MS) * BIN_MS - (nb - 1) * BIN_MS;
  const series = Object.fromEntries(gates.map((g) => [g, Array(nb).fill(0)]));
  for (const l of okLogs) { const i = Math.round((l.t - t0) / BIN_MS); if (i >= 0 && i < nb && series[l.gate_id]) series[l.gate_id][i] += l.n; }
  drawChart(series, t0);
  const cur = gates.map((g) => series[g].slice(-2).reduce((a, b) => a + b, 0)); // last ~5-10 min
  const avg = cur.reduce((a, b) => a + b, 0) / (cur.length || 1);
  gates.forEach((g, i) => { if (cur.length > 1 && avg > 5 && cur[i] > 2 * avg) alerts.push(`Gate ${g}: queue building (${cur[i]} scans vs avg ${avg.toFixed(0)})`); });

  // response time: each phone reports the p95 of its last 50 scans in its heartbeat
  $('lat').innerHTML = '<tr><th>Device</th><th>Gate</th><th>p95 ms</th><th>n</th></tr>' + state.devices.filter((d) => d.p95_ms != null).map((d) => {
    if (d.p95_ms > 2000) alerts.push(`Device ${d.device_id} (${d.gate_id}): p95 response ${d.p95_ms} ms (> 2 s)`);
    return `<tr><td>${esc(d.device_id)}</td><td>${esc(d.gate_id)}</td><td class="${d.p95_ms > 2000 ? 'bad' : d.p95_ms > 1500 ? 'warn' : 'ok'}">${d.p95_ms}</td><td>${d.n || 0}</td></tr>`;
  }).join('');

  // failed scans feed + repeated failures
  const fails = logs.filter((l) => FAILS.includes(l.result));
  const byTicket = {};
  for (const l of fails) { const k = l.ticket_id || l.emp_id; if (k) byTicket[k] = (byTicket[k] || 0) + 1; }
  for (const [k, n] of Object.entries(byTicket)) if (n >= 3) alerts.push(`Ticket ${k} failed ${n} times - send security`);
  $('fails').innerHTML = '<tr><th>Time</th><th>Result</th><th>Ticket</th><th>Gate</th></tr>' +
    fails.slice(-50).reverse().map((l) => `<tr><td>${hhmmss(l.t)}</td><td class="bad">${l.result}</td><td>${esc(l.ticket_id || l.emp_id || '-')}</td><td>${esc(l.gate_id)}</td></tr>`).join('');

  // devices
  $('devs').innerHTML = '<tr><th>Device</th><th>Gate</th><th>Heartbeat</th><th>Last scan</th><th>Queued</th></tr>' +
    state.devices.sort((a, b) => String(a.device_id).localeCompare(String(b.device_id))).map((d) => {
      const age = (now - d.hb) / 1000, dead = age > 150;
      if (dead) alerts.push(`Device ${d.device_id} (${d.gate_id}): no heartbeat for ${Math.round(age)} s - swap phone`);
      return `<tr><td>${esc(d.device_id)}</td><td>${esc(d.gate_id)}</td><td class="${dead ? 'bad' : 'ok'}">${Math.round(age)} s ago</td><td>${d.ls ? hhmmss(d.ls) : '-'}</td><td class="${d.queued_offline ? 'warn' : ''}">${d.queued_offline || 0}</td></tr>`;
    }).join('');

  // offline duplicates (found at sync)
  const od = logs.filter((l) => l.offline_dup);
  if (od.length) alerts.push(`${od.length} ticket(s) accepted at two desks during an outage`);
  $('offdup').innerHTML = od.length ? '<tr><th>Time</th><th>Ticket</th><th>First</th><th>Second</th></tr>' +
    od.slice().reverse().map((l) => `<tr><td>${hhmmss(l.t)}</td><td>${esc(l.ticket_id)}</td><td>${esc(l.first_gate || '?')}</td><td>${esc(l.gate_id)}</td></tr>`).join('') : '<tr><td class="ok">none</td></tr>';

  $('alerts').innerHTML = alerts.map((a) => `<div class="alert">${esc(a)}</div>`).join('');
}

function drawChart(series, t0) {
  const W = 900, H = 200, L = 30, B = 20, gates = Object.keys(series);
  const max = Math.max(5, ...gates.flatMap((g) => series[g]));
  const nb = Object.values(series)[0]?.length || 12;
  const x = (i) => L + (i * (W - L - 8)) / (nb - 1), y = (v) => H - B - (v / max) * (H - B - 8);
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}">`;
  for (let k = 0; k <= 4; k++) { const v = Math.round((max * k) / 4); s += `<line x1="${L}" x2="${W}" y1="${y(v)}" y2="${y(v)}" stroke="#262b36"/><text x="0" y="${y(v) + 3}">${v}</text>`; }
  for (let i = 0; i < nb; i += 2) s += `<text x="${x(i) - 12}" y="${H - 4}">${new Date(t0 + i * BIN_MS).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</text>`;
  gates.forEach((g, gi) => { s += `<polyline fill="none" stroke="${COLORS[gi % COLORS.length]}" stroke-width="2" points="${series[g].map((v, i) => `${x(i)},${y(v)}`).join(' ')}"/>`; });
  $('chart').innerHTML = s + '</svg>';
  $('legend').innerHTML = gates.map((g, gi) => `<span style="color:${COLORS[gi % COLORS.length]}">● ${esc(g)}</span>`).join('');
}

// ---- participants: list / search / sort / filter (all client-side; ~8000 rows) ----
const P = { rows: [], sort: 'name', dir: 1, page: 0, size: 50 };
const PCOLS = [['emp_id', 'Emp ID'], ['name', 'Name'], ['dept', 'Dept'], ['location', 'Location'], ['status', 'Status'], ['used_at', 'Entered at'], ['gate', 'Gate']];
async function loadParticipants() {
  const rows = []; let after = '';
  for (;;) {
    const { data, error } = await sb.rpc('participants', { p_after: after, p_limit: 5000 });
    if (error) { $('pcount').textContent = `(${error.message})`; return; }
    rows.push(...data);
    if (data.length < 5000) break;
    after = data[data.length - 1][0];
  }
  P.rows = rows.map(([emp_id, name, dept, location, st, used_at, gate, outside, reentries]) =>
    ({ emp_id, name, dept, location, status: st === 'USED' ? (outside ? 'Out' : 'Inside') : st === 'REVOKED' ? 'Revoked' : 'Not entered', used_at, gate: gate || '', reentries: reentries || 0 }));
  const cur = $('pdept').value;
  $('pdept').innerHTML = '<option value="">All departments</option>' + [...new Set(P.rows.map((r) => r.dept).filter(Boolean))].sort()
    .map((d) => `<option${d === cur ? ' selected' : ''} value="${esc(d)}">${esc(d)}</option>`).join('');
  renderParticipants();
}
function renderParticipants() {
  const q = $('psearch').value.trim().toLowerCase(), sf = $('pstatus').value, df = $('pdept').value;
  const want = { inside: ['Inside'], out: ['Out'], entered: ['Inside', 'Out'], pending: ['Not entered'], revoked: ['Revoked'] }[sf];
  let rows = P.rows.filter((r) => (!want || want.includes(r.status)) && (!df || r.dept === df) &&
    (!q || `${r.emp_id} ${r.name} ${r.dept} ${r.location} ${r.gate}`.toLowerCase().includes(q)));
  const k = P.sort;
  rows.sort((a, b) => {
    const x = a[k], y = b[k];
    if (k === 'used_at') return ((x ?? 0) - (y ?? 0)) * P.dir;
    return String(x ?? '').localeCompare(String(y ?? ''), undefined, { numeric: true, sensitivity: 'base' }) * P.dir;
  });
  const pages = Math.max(1, Math.ceil(rows.length / P.size));
  P.page = Math.min(P.page, pages - 1);
  const slice = rows.slice(P.page * P.size, (P.page + 1) * P.size);
  $('pcount').textContent = `(${rows.length} of ${P.rows.length})`;
  $('plist').innerHTML = '<tr>' + PCOLS.map(([c, l]) => `<th class="s" data-c="${c}">${l}${k === c ? (P.dir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('') + '</tr>' +
    (slice.map((r) => `<tr><td>${esc(r.emp_id)}</td><td>${esc(r.name)}</td><td>${esc(r.dept)}</td><td>${esc(r.location)}</td>` +
      `<td class="${r.status === 'Inside' ? 'ok' : r.status === 'Out' ? 'warn' : r.status === 'Revoked' ? 'bad' : ''}">${r.status}${r.reentries ? ` (${r.reentries}× back)` : ''}</td><td>${r.used_at ? hhmmss(r.used_at) : '-'}</td><td>${esc(r.gate || '-')}</td></tr>`).join('') ||
      '<tr><td colspan="7">No matches</td></tr>');
  $('ppage').textContent = `Page ${P.page + 1} / ${pages}`;
  $('pprev').disabled = P.page === 0; $('pnext').disabled = P.page >= pages - 1;
}
$('plist').onclick = (e) => {
  const c = e.target.closest('th.s')?.dataset.c; if (!c) return;
  if (P.sort === c) P.dir = -P.dir; else { P.sort = c; P.dir = 1; }
  renderParticipants();
};
for (const id of ['psearch', 'pstatus', 'pdept']) $(id).oninput = () => { P.page = 0; renderParticipants(); };
$('pprev').onclick = () => { P.page--; renderParticipants(); };
$('pnext').onclick = () => { P.page++; renderParticipants(); };

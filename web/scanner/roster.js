// Roster pre-load: emp_id -> name / dept / location, downloaded once on office Wi-Fi and kept in IndexedDB, so an
// offline scan can still show who the ticket belongs to. Pure helpers (hashRows, toMap) have no browser dependencies.

/** SHA-256 (hex) of the rows in the order given. Must match roster_info() in supabase/schema.sql. */
export async function hashRows(rows) {
  const text = rows.map((r) => r.join('\t')).join('\n');
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const toMap = (rows) => new Map(rows.map(([e, n, d, l]) => [e, { name: n, dept: d, location: l }]));

const PAGE = 2000;
/** Downloads the whole roster through the database functions and checks it against the server's checksum. */
export async function downloadRoster(sb, onProgress = () => {}) {
  const rows = [];
  let after = '';
  for (;;) {
    const { data, error } = await sb.rpc('roster', { p_after: after, p_limit: PAGE });
    if (error) throw new Error(error.message);
    rows.push(...data);
    onProgress(rows.length);
    if (data.length < PAGE) break;
    after = data[data.length - 1][0];
  }
  const { data: info, error } = await sb.rpc('roster_info');
  if (error) throw new Error(error.message);
  const hash = await hashRows(rows);
  if (info.count !== rows.length || info.hash !== hash) {
    throw new Error(`Roster check failed (got ${rows.length} people, expected ${info.count}). Tickets may have changed during the download: try again.`);
  }
  return { rows, hash, count: rows.length, at: Date.now() };
}

// ---- IndexedDB (a single record; localStorage is too small and synchronous for ~8000 people) ----
const open = () => new Promise((resolve, reject) => {
  const r = indexedDB.open('joshpass', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const tx = async (mode, fn) => {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction('kv', mode);
    const req = fn(t.objectStore('kv'));
    t.oncomplete = () => { db.close(); resolve(req && req.result); };
    t.onerror = t.onabort = () => { db.close(); reject(t.error); };
  });
};
export const loadRoster = () => tx('readonly', (s) => s.get('roster')).catch(() => null);
export const saveRoster = (r) => tx('readwrite', (s) => s.put(r, 'roster'));
export const wipeRoster = () => tx('readwrite', (s) => s.delete('roster'));

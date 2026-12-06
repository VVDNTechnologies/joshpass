// Cache app shell + SDKs so the scanner reloads with no network. Only same-origin and CDN GETs are cached; Supabase API calls (POST) are never touched.
const CACHE = 'scanner-v8';
const SHELL = ['./', './scanner.js', './roster.js', './manifest.webmanifest', './icon.svg', '../config.js'];
const HOSTS = ['cdn.jsdelivr.net', 'unpkg.com'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.searchParams.has('code') || !(u.origin === location.origin || HOSTS.includes(u.hostname))) return;
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const hit = await c.match(e.request, { ignoreSearch: false });
    const net = fetch(e.request).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; });
    if (u.origin !== location.origin) return hit || net.catch(() => hit); // CDN libraries: cache first
    // the app's own files: network first so phones always get the latest deploy; cache only when offline / slow (> 2.5 s)
    if (!hit) return net;
    return Promise.race([net, new Promise((res) => setTimeout(() => res(hit), 2500))]).catch(() => hit);
  }));
});

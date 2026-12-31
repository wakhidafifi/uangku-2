// Keeps the app's own files on the phone so it opens without internet.
// Bump VERSION with every change to any file below.
// Other apps on wakhidafifi.github.io share this origin and its caches, so
// only caches starting with PREFIX are this app's to keep or delete.
const PREFIX = 'uangku-2-';
const VERSION = `${PREFIX}1.7.2`;
const FILES = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/theme.js',
  'js/db.js',
  'js/logic.js',
  'js/prices.js',
  'js/xlsx.js',
  'js/charts.js',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
];

// Every file is fetched fresh for the new version: past the browser's cache
// (cache: 'reload') and past GitHub's CDN, which keeps a file up to 10 minutes
// (the ?v= query is a URL it has not seen). Otherwise a new version could
// install with the old version's files and keep them.
self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await Promise.all(FILES.map(async (f) => {
      const res = await fetch(new Request(`${f}${f.includes('?') ? '&' : '?'}v=${encodeURIComponent(VERSION)}`, { cache: 'reload' }));
      if (!res.ok) throw new Error(`${f}: ${res.status}`);
      await cache.put(f, res);
    }));
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith(PREFIX) && key !== VERSION) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => {
  if (e.data === 'skipWaiting') self.skipWaiting();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Prices from CoinGecko always go to the network.
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const hit = await cache.match(e.request, { ignoreSearch: true });
    if (hit) return hit;
    if (e.request.mode === 'navigate') {
      const shell = await cache.match('index.html');
      if (shell) return shell;
    }
    return fetch(e.request);
  })());
});

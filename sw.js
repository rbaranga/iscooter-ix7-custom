// Service Worker for iX7 Pro DE PWA (R1, R2).
// Offline-first cache. All URLs relative (./) for GitHub Pages subpath hosting.

const CACHE_NAME = 'ix7pro-de-v40';
const ASSETS = [
  './',
  './index.html',
  './manual.html',
  './manifest.json',
  './sw.js',
  './styles.css',
  './app/ble.js',
  './app/crc.js',
  './app/controls.js',
  './app/telemetry.js',
  './app/gearbox.js',
  './app/debuglog.js',
  './app/testplan.js',
  './app/version.js',
  './app/i18n.js',
  './app/i18n/en.js',
  './app/i18n/de.js',
  './app/prefs.js',
  './app/ride.js',
  './app/rides.js',
  './app/sun.js',
  './app/alerts.js',
  './app/range.js',
  './app/wake-lock.js',
  './app/dashboard.js',
  './app/simulator.js',
  './app/icon-192.png',
  './app/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })))) // skip the HTTP cache (GitHub Pages: max-age 10 min)
      .then(() => self.skipWaiting())
  );
});

// Network-first: online you always get the newest files (and the cache is refreshed);
// offline the cached copy is used. Cache-first would serve stale code until CACHE_NAME changes.
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    // 'no-cache' = always revalidate: a stale HTTP-cached module next to a new index.html broke the app
    fetch(event.request, { cache: 'no-cache' }).then((resp) => {
      if (resp.ok) {
        const clone = resp.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
      }
      return resp;
    }).catch(() => caches.match(event.request))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

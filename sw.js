// Service Worker for iX7 Pro DE PWA (R1, R2).
// Offline-first cache. All URLs relative (./) for GitHub Pages subpath hosting.

const CACHE_NAME = 'ix7pro-de-v12';
const ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './sw.js',
  './styles.css',
  './app/ble.js',
  './app/crc.js',
  './app/controls.js',
  './app/telemetry.js',
  './app/gearbox.js',
  './app/wake-lock.js',
  './app/dashboard.js',
  './app/simulator.js',
  './app/icon-192.png',
  './app/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('fetch', (event) => {
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((resp) => {
        const clone = resp.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        return resp;
      }).catch(() => cached);
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

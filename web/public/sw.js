// Offline shell for the GEEK console. The BLE work always needs the device,
// so this only keeps the page itself available: it stays usable offline for
// browsing, viewing and downloading records already cached in IndexedDB.
// Injected at build time with a hash of the built page and PWA assets, so changes
// invalidates the previous cache. Unbuilt (dev) copies keep the placeholder.
const BUILD_VERSION = '__BUILD_VERSION__';
const CACHE_PREFIX = `geek-console-${self.registration.scope}:`;
const VERSION = CACHE_PREFIX + (BUILD_VERSION.startsWith('__') ? 'dev' : BUILD_VERSION);
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './favicon.ico',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // A single unreachable entry must not leave the app without a worker.
    await Promise.all(SHELL.map(async url => {
      try {
        const response = await fetch(new Request(url, { cache: 'reload' }));
        if (response.ok) await cache.put(url, response);
      } catch { /* Keep installing with whatever is reachable. */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(CACHE_PREFIX) && name !== VERSION).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Navigations go to the network first so a deployed update is picked up
  // immediately; the cached shell is only a fallback for being offline.
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) {
          const cache = await caches.open(VERSION);
          await cache.put('./index.html', response.clone());
        }
        return response;
      } catch {
        const cached = await caches.match('./index.html');
        return cached || Response.error();
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response.ok && response.type === 'basic') {
        const cache = await caches.open(VERSION);
        await cache.put(request, response.clone());
      }
      return response;
    } catch {
      return Response.error();
    }
  })());
});

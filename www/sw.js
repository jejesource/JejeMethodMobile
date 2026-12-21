/* JejeMethod Mobile — service worker (PWA install + offline shell)
 *
 * Strategy
 *   • App navigations : network-first, fall back to the cached shell offline.
 *   • Static assets   : stale-while-revalidate (served fast from cache, then
 *                       refreshed in the background so deploys roll out).
 *   • OAuth callback  : never intercepted (always hits the network).
 *   • Cross-origin / non-GET (Supabase, TIKQUICK, Edge Functions): untouched.
 *
 * Bump CACHE_VERSION whenever the precache list changes.
 */

const CACHE_VERSION = 'jm-static-v2';
const PRECACHE = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/manifest.webmanifest',
  '/logo.png',
  '/icons/favicon-64.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_VERSION);
      await cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' })));
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key !== CACHE_VERSION).map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

function offlineResponse() {
  return new Response('You are offline. Reconnect and try again.', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/auth/')) return; // OAuth callback stays live

  // ── Page navigations: network-first, cache fallback ───────────────────
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(req);
          if (fresh && fresh.ok) {
            const copy = fresh.clone();
            try {
              const cache = await caches.open(CACHE_VERSION);
              await cache.put('/index.html', copy);
            } catch (_) {}
          }
          return fresh;
        } catch (_) {
          try {
            const cache = await caches.open(CACHE_VERSION);
            const cached = (await cache.match('/index.html')) || (await cache.match('/'));
            if (cached) return cached;
          } catch (_) {}
          return offlineResponse();
        }
      })()
    );
    return;
  }

  // ── Static assets: stale-while-revalidate ─────────────────────────────
  const network = fetch(req)
    .then(async (res) => {
      if (res && res.ok && res.type === 'basic') {
        try {
          const cache = await caches.open(CACHE_VERSION);
          await cache.put(req, res.clone());
        } catch (_) {}
      }
      return res;
    })
    .catch(() => null);

  // Keep the worker alive long enough to refresh the cache entry.
  event.waitUntil(network.then(() => {}));

  event.respondWith(
    (async () => {
      try {
        const cache = await caches.open(CACHE_VERSION);
        const cached = await cache.match(req);
        if (cached) return cached;
      } catch (_) {}
      const fresh = await network;
      return fresh || offlineResponse();
    })()
  );
});

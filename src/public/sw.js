// Service Worker MyRestoGest : mise en cache de l'interface statique uniquement.
// Les requêtes /api/* et /health passent systématiquement par le réseau (aucune vente hors-ligne simulée).
const CACHE_NAME = 'myrestogest-shell-v2';
const SHELL_ASSETS = [
  '/',
  '/styles.css',
  '/landing.css',
  '/manifest.json',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/js/api.js',
  '/js/illustrations.js',
  '/js/app.js',
  '/js/qr-and-saas-ui.js',
  '/js/staff-ui.js',
  '/js/landing.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .catch(() => undefined)
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/health')) return;

  // Network-first avec repli sur le cache local pour l'interface statique
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => undefined);
        }
        return res;
      })
      .catch(() =>
        caches.match(req).then((cached) => {
          if (cached) return cached;
          if (req.mode === 'navigate') return caches.match('/');
          return Response.error();
        })
      )
  );
});

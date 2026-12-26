// Service Worker MyRestoGest : mise en cache de l'interface statique uniquement.
// Les requêtes /api/* et /health passent systématiquement par le réseau (aucune vente hors-ligne simulée).
// ASSET_VERSION doit rester identique au paramètre ?v= utilisé dans index.html : les URLs
// mises en cache correspondent ainsi exactement à celles demandées par la page.
const ASSET_VERSION = '20261248';
const CACHE_NAME = `myrestogest-shell-${ASSET_VERSION}`;
const SHELL_ASSETS = [
  '/',
  `/styles.css?v=${ASSET_VERSION}`,
  `/landing.css?v=${ASSET_VERSION}`,
  '/manifest.json',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/js/api.js',
  '/js/illustrations.js',
  '/js/labels.js',
  '/js/connection-watch.js',
  '/js/catalog-helpers.js',
  '/js/motion.js',
  `/js/back-nav.js?v=${ASSET_VERSION}`,
  `/js/app.js?v=${ASSET_VERSION}`,
  '/js/qr-and-saas-ui.js',
  '/js/staff-ui.js',
  '/js/password-toggle.js',
  '/js/form-errors.js',
  '/js/decimal-inputs.js',
  '/js/read-only-lock.js',
  '/js/control-center.js',
  '/js/cash-opening.js',
  '/js/plan-limits.js',
  `/js/landing.js?v=${ASSET_VERSION}`,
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
  // Images de la vitrine : noms versionnés et cache HTTP long, inutile de les copier dans le cache de l'application
  if (url.pathname.startsWith('/img/vitrine/') || url.pathname.startsWith('/fonts/')) return;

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
        caches.match(req).then((cached) => cached || caches.match(req, { ignoreSearch: true })).then((cached) => {
          if (cached) return cached;
          if (req.mode === 'navigate') return caches.match('/');
          return Response.error();
        })
      )
  );
});

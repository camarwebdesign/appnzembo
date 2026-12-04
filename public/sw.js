// Nzembo PWA Service Worker (Network-First + écran hors ligne personnalisé Nzembo)
const CACHE_NAME = 'nzembo-cache-v8';
const STATIC_ASSETS = [
  '/no-zoom.js',
  '/offline.html',
  '/404.html',
  '/manifest.json',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.map((key) => (key !== CACHE_NAME ? caches.delete(key) : Promise.resolve()))
    ))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  // Ne jamais intercepter les médias externes (Range 206 audio/vidéo) ni les appels API
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname === '/env.local.js') {
    return;
  }

  // Navigation hors ligne : afficher directement la page hors ligne Nzembo
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(() => caches.match('/offline.html'))
    );
    return;
  }

  // Network-First pour les assets statiques
  event.respondWith(
    fetch(event.request)
      .then((networkRes) => {
        if (networkRes && networkRes.ok && url.origin === self.location.origin) {
          const copy = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)).catch(() => {});
        }
        return networkRes;
      })
      .catch(() => caches.match(event.request))
  );
});

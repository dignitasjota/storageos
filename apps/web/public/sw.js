/* Service worker mínimo de TrasterOS (PWA del inquilino).
 *
 * Objetivos:
 *  - Instalabilidad (junto al manifest).
 *  - App-shell offline: las navegaciones caen a /offline.html sin red.
 *  - Cache-first de assets estáticos de Next (/_next/static).
 *
 * NO cachea NUNCA llamadas a la API (/api ni el backend), respuestas
 * autenticadas, ni peticiones que no sean GET de mismo origen. El pago y las
 * facturas requieren red por diseño.
 */
const CACHE = 'storageos-pwa-v5';
const PRECACHE = [
  '/offline.html',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/manifest.webmanifest',
  '/manifest-staff.webmanifest',
  '/manifest-admin.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // cross-origin (API backend, Stripe…)
  if (url.pathname.startsWith('/api/')) return; // rutas API del propio Next

  // Navegaciones (documentos): network-first con fallback a offline.html.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() =>
        caches.match(req).then((cached) => cached ?? caches.match('/offline.html')),
      ),
    );
    return;
  }

  // Assets estáticos de Next: cache-first + revalidación en background.
  if (url.pathname.startsWith('/_next/static/') || PRECACHE.includes(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const network = fetch(req)
          .then((res) => {
            if (res.ok) {
              const clone = res.clone();
              caches.open(CACHE).then(async (cache) => {
                await cache.put(req, clone);
                // Los ficheros de despliegues viejos no se acumulan sin fin.
                const keys = await cache.keys();
                const old = keys.filter((k) => k.url.includes('/_next/static/'));
                for (const k of old.slice(0, Math.max(0, old.length - 250))) await cache.delete(k);
              });
            }
            return res;
          })
          .catch(() => cached);
        return cached ?? network;
      }),
    );
  }
});

// Web Push: muestra la notificación que envía el backend.
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = data.title || 'TrasterOS';
  const options = {
    body: data.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { url: data.url || '/portal/login' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// Parte de la web a la que pertenece una ruta: una notificación del panel no
// debe enfocar ni mover una pestaña del área de clientes o del super admin.
function appArea(pathname) {
  const first = pathname.split('/')[1] || '';
  if (first === 'portal' || first === 'admin') return first;
  if (['s', 'book', 'sign', 'pay'].includes(first)) return 'public';
  return 'panel';
}

// Al pulsar la notificación: enfoca la pestaña que ya está en esa dirección; si
// no, lleva allí una de la misma parte de la web; si no hay, abre una.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const raw = (event.notification.data && event.notification.data.url) || '/portal/login';
  let url = new URL(raw, self.location.origin);
  // Solo direcciones de esta web.
  if (url.origin !== self.location.origin) url = new URL('/', self.location.origin);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
      const exact = clients.find((c) => c.url === url.href);
      if (exact) return exact.focus();
      const sameArea = clients.find((c) => {
        const at = new URL(c.url);
        return at.origin === url.origin && appArea(at.pathname) === appArea(url.pathname);
      });
      if (sameArea) {
        try {
          const moved = await sameArea.navigate(url.href);
          if (moved) return moved.focus();
        } catch {
          // Pestaña que este service worker no controla: se abre otra.
        }
      }
      return self.clients.openWindow(url.href);
    }),
  );
});

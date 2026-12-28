/* Truquito · service worker mínimo.
 * - Navegación: red primero; sin red, el index cacheado (la app muestra su propio
 *   estado offline: online no funciona sin conexión, contra la CPU sí).
 * - /assets/* (hash de Vite): caché primero.
 * - NUNCA toca '/api/' ni '/socket.io/': sesión, partidas y sockets van siempre a la red.
 */
const VERSION = 'truquemos-v2';
const MODERN = [
  '/cards/moderna/dorso.webp',
  ...['oro', 'copa', 'espada', 'basto'].flatMap((suit) =>
    [1, 10, 11, 12].map((rank) => `/cards/moderna/${rank}-${suit}.webp`),
  ),
];
const BYPASS = ['/api/', '/socket.io/'];

// El index y los assets que referencia. La primera visita los carga antes de que
// el SW tome control: sin esto, recargar sin red dejaría la pantalla en blanco.
async function precache() {
  const res = await fetch('/', { cache: 'no-cache' });
  if (!res.ok) throw new Error(`No se pudo precachear /: ${res.status}`);
  const html = await res.clone().text();
  const cache = await caches.open(VERSION);
  await cache.addAll([...(html.match(/\/assets\/[^"']+/g) ?? []), ...MODERN]);
  await cache.put('/', res);
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache());
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (BYPASS.some((p) => url.pathname.startsWith(p))) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() =>
        caches.match('/').then((r) => r ?? Response.error()),
      ),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/') || MODERN.includes(url.pathname)) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ??
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(VERSION).then((c) => c.put(req, copy));
            }
            return res;
          }),
      ),
    );
  }
});

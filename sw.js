const CACHE_NAME = 'catalogo-dc-v6';
const IMAGE_CACHE_NAME = 'catalogo-dc-fotos-v1';

const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './logo.png',
  'https://cdn.tailwindcss.com',
  'https://cdn.jsdelivr.net/npm/lucide@0.344.0/dist/umd/lucide.min.js'
];

function esPeticionImagen(request) {
  if (request.destination === 'image') return true;
  const url = request.url;
  return (
    url.includes('drive.google.com/thumbnail') ||
    url.includes('googleusercontent.com') ||
    /\.(png|jpe?g|webp|gif|svg)(\?.*)?$/i.test(url)
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        ASSETS_TO_CACHE.map((url) => {
          const isExternal = url.startsWith('http');
          return fetch(url, { mode: isExternal ? 'cors' : 'same-origin' })
            .then((resp) => {
              if (resp && (resp.ok || resp.type === 'opaque')) {
                return cache.put(url, resp);
              }
            })
            .catch(() => {
              if (!isExternal) return;
              return fetch(new Request(url, { mode: 'no-cors' }))
                .then((opResp) => {
                  if (opResp && (opResp.ok || opResp.type === 'opaque')) {
                    return cache.put(url, opResp);
                  }
                })
                .catch(() => {});
            });
        })
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== IMAGE_CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = event.request.url;

  // Nunca interceptar peticiones POST ni las consultas JSON en vivo a Google Apps Script
  if (
    event.request.method !== 'GET' ||
    url.includes('script.google.com') ||
    url.includes('script.googleusercontent.com')
  ) {
    return;
  }

  // 1. Estrategia Cache-First para todas las FOTOS de productos (Drive / Web / Logo)
  if (esPeticionImagen(event.request)) {
    event.respondWith(
      caches.open(IMAGE_CACHE_NAME).then((imgCache) =>
        imgCache.match(event.request, { ignoreVary: true }).then((cached) => {
          if (cached) return cached;

          const isCrossOrigin = !url.startsWith(self.location.origin);
          return fetch(event.request)
            .then((resp) => {
              if (resp && (resp.ok || resp.type === 'opaque')) {
                imgCache.put(event.request, resp.clone());
                return resp;
              }
              throw new Error('Respuesta de imagen no válida');
            })
            .catch(() => {
              if (!isCrossOrigin) throw new Error('Imagen local no disponible');
              return fetch(new Request(url, { mode: 'no-cors' })).then((opResp) => {
                if (opResp && (opResp.ok || opResp.type === 'opaque')) {
                  imgCache.put(event.request, opResp.clone());
                }
                return opResp;
              });
            });
        })
      )
    );
    return;
  }

  // 2. Estrategia Stale-While-Revalidate para la app (abre al instante sin esperar red y actualiza caché en segundo plano)
  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(event.request).then((cachedExact) => {
        const matchPromise = cachedExact
          ? Promise.resolve(cachedExact)
          : cache.match(event.request, { ignoreSearch: true });

        return matchPromise.then((cached) => {
          const networkPromise = fetch(event.request)
            .then((resp) => {
              if (resp && (resp.ok || resp.type === 'opaque')) {
                cache.put(event.request, resp.clone());
                // Guardar también versión sin query string para navegación offline limpia
                if (url.startsWith(self.location.origin) && url.includes('?')) {
                  cache.put(url.split('?')[0], resp.clone());
                }
              }
              return resp;
            })
            .catch(() => null);

          if (cached) {
            event.waitUntil(networkPromise);
            return cached;
          }

          return networkPromise.then((resp) => {
            if (resp) return resp;
            if (event.request.mode === 'navigate') {
              return cache.match('./index.html') || cache.match('./');
            }
            return new Response('', { status: 504, statusText: 'Offline' });
          });
        });
      })
    )
  );
});

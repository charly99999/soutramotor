// ─── SOUTRAMOTOR — Service worker (PWA + Web Push Firebase) ───────────────
// injectManifest (vite-plugin-pwa) : même cache qu'avant (coquille app +
// tuiles OSM), PLUS l'affichage des notifications push FCM quand
// l'application est en arrière-plan ou fermée, et l'ouverture directe de
// la course au clic. Aucune donnée sensible n'arrive ici (prix + ville,
// posés par le serveur) ; le clic rouvre l'app connectée qui relit la
// course côté serveur avec les droits du compte.
import { precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkFirst } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision?: string | null }>;
};

precacheAndRoute(self.__WB_MANIFEST);

// Navigation : la page est TOUJOURS demandée fraîche au serveur (4 s max),
// avec la copie hors ligne en secours seulement si le réseau manque.
// Avant, la page venait du cache : un téléphone pouvait rester bloqué des
// jours sur une ancienne version malgré les mises à jour. Le téléchargement
// de l'APK n'est jamais intercepté.
registerRoute(new NavigationRoute(
  new NetworkFirst({ cacheName: 'soutra-pages', networkTimeoutSeconds: 4 }),
  { denylist: [/^\/apk\//] },
));

// Tuiles OpenStreetMap : cache 30 jours (comme l'ancien generateSW).
registerRoute(
  /^https:\/\/[a-c]\.tile\.openstreetmap\.org\/.*/i,
  new CacheFirst({
    cacheName: 'osm-tiles',
    plugins: [new ExpirationPlugin({ maxEntries: 400, maxAgeSeconds: 60 * 60 * 24 * 30 })],
  }),
);

self.addEventListener('install', () => {
  void self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Push FCM (Web) : payload JSON { notification, data } ou data seul.
self.addEventListener('push', (event) => {
  let payload: {
    notification?: { title?: string; body?: string; icon?: string; tag?: string };
    data?: Record<string, string>;
  } = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { notification: { title: 'SOUTRAMOTOR', body: event.data?.text() ?? '' } };
  }
  const data = payload.data ?? {};
  const title = payload.notification?.title || data.title || '🐘 SOUTRAMOTOR';
  const body = payload.notification?.body || data.body || 'Nouvelle activité sur ta course.';
  const isOffer = data.kind === 'new_offer' || data.type === 'new_offer';
  const url = data.url && data.url.startsWith('/')
    ? data.url
    : data.delivery_id
      ? `/?delivery=${data.delivery_id}`
      : '/';
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: data.delivery_id ? `soutra-${data.delivery_id}` : 'soutramotor',
      renotify: isOffer,
      requireInteraction: isOffer,
      vibrate: isOffer ? [200, 100, 200, 100, 400] : [200],
      data: { url, delivery_id: data.delivery_id ?? null },
    } as NotificationOptions),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data as { url?: string } | undefined)?.url || '/';
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus();
        client.postMessage({ type: 'soutra:open-delivery', url: target });
        if ('navigate' in client) {
          try { await client.navigate(target); } catch { /* déjà sur l'app */ }
        }
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

// SOUTRAMOTOR — build de production.
// L'application est hébergée et publiée via AI Studio (comme Afrique Business) ;
// le plugin PWA la rend installable sans Play Store : manifeste + service
// worker générés dans dist/ à chaque build (voir DEPLOIEMENT.md).
export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icons/apple-touch-icon.png'],
      manifest: {
        name: 'SOUTRAMOTOR — Livraison moto en Côte d’Ivoire',
        short_name: 'SOUTRAMOTOR',
        description:
          'Envoyez vos colis en moto partout en Côte d’Ivoire. Livreurs abonnés, 0 % de commission, suivi GPS et code de confirmation.',
        lang: 'fr',
        theme_color: '#0A0A0A',
        background_color: '#0A0A0A',
        display: 'standalone',
        orientation: 'portrait',
        scope: '/',
        start_url: '/',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,png,svg,woff2}'],
        // Le téléchargement de l'APK ne doit jamais être intercepté par le SW.
        navigateFallbackDenylist: [/^\/apk\//],
        runtimeCaching: [
          {
            // Tuiles de carte OpenStreetMap : cache pour rouvrir l'app vite
            // et tolérer les micro-coupures réseau.
            urlPattern: /^https:\/\/[a-c]\.tile\.openstreetmap\.org\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'osm-tiles',
              expiration: { maxEntries: 400, maxAgeSeconds: 60 * 60 * 24 * 30 },
            },
          },
        ],
      },
    }),
  ],
  server: { host: true, port: 5173 },
});

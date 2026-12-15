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
      // Service worker maison (src/sw.ts) : cache PWA + affichage des
      // notifications push FCM Web et ouverture de la course au clic.
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'autoUpdate',
      includeAssets: ['icons/apple-touch-icon.png'],
      manifest: {
        name: 'SOUTRAMOTOR — Livraison moto en Côte d’Ivoire',
        short_name: 'SOUTRAMOTOR',
        description:
          'Livraison moto à Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo et Daloa. 0 % de commission, suivi GPS et code de confirmation.',
        lang: 'fr',
        theme_color: '#FF6B00',
        background_color: '#FF6B00',
        display: 'standalone',
        orientation: 'portrait',
        scope: '/',
        start_url: '/',
        // Partage de localisation depuis WhatsApp/Maps vers la PWA installée
        // (Android/Chrome) : l'app reçoit title/text/url et préremplit le point.
        share_target: {
          action: '/',
          method: 'GET',
          params: { title: 'title', text: 'text', url: 'url' },
        },
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,png,svg,woff2}'],
      },
    }),
  ],
  server: { host: true, port: 5173 },
});

import type { CapacitorConfig } from '@capacitor/cli';

// ─── SOUTRAMOTOR — Application Android (Capacitor) ───────────────────────────
// APK v5 (versionCode 5, versionName 1.4.3, notifications push FCM) : l'application installée charge la version web EN LIGNE
// (https://www.soutramotor.com, site officiel) via la WebView système Android — toujours
// aucune dépendance à Chrome (contrairement à la v1 en TWA/Bubblewrap,
// bloquée sur les téléphones où Chrome est désactivé : Tecno, Infinix…).
// Avantage du server.url : les corrections d'interface publiées sur le site
// arrivent chez les utilisateurs SANS retélécharger l'APK. Les assets web
// embarqués (dossier dist/) restent présents dans l'APK en secours.
// Les données, elles, viennent toujours de Supabase (en ligne).
// Voir DEPLOIEMENT.md pour la procédure de génération de l'APK.
const config: CapacitorConfig = {
  appId: 'ci.soutramotor.app',
  appName: 'SOUTRAMOTOR',
  webDir: 'dist',
  server: {
    url: 'https://www.soutramotor.com/?shell=1.4.3',
  },
};

export default config;

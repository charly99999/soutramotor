import type { CapacitorConfig } from '@capacitor/cli';

// ─── SOUTRAMOTOR — Application Android (Capacitor) ───────────────────────────
// APK v4 (versionCode 4, versionName 1.3) : l'application installée charge la version web EN LIGNE
// (https://soutramotor.ai.studio) via la WebView système Android — toujours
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
    url: 'https://soutramotor.ai.studio/?shell=1.3',
  },
};

export default config;

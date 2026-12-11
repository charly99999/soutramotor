// Version de la COQUILLE de l'application (PWA / APK).
// Le contenu (écrans, données) se met à jour tout seul via l'hébergement
// AI Studio + Supabase. Cette version ne sert qu'à un seul cas : quand la
// coquille native (l'APK) évolue, l'app compare cette version à celle
// publiée dans /apk/version.json et propose le nouvel APK à télécharger.
// → À incrémenter uniquement lors d'une nouvelle génération d'APK
//   (voir DEPLOIEMENT.md, section « Mises à jour de l'APK »).
export const APP_VERSION = '1.0.0';

/** Compare deux versions « x.y.z » : retourne true si `a` est plus récente que `b`. */
export function isNewerVersion(a: string, b: string): boolean {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db;
  }
  return false;
}

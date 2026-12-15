// Version de la COQUILLE de l'application (PWA / APK).
// Le contenu (écrans, données) se met à jour tout seul via l'hébergement
// AI Studio + Supabase. Cette version ne sert qu'à un seul cas : quand la
// coquille native (l'APK) évolue, l'app compare cette version à celle
// publiée dans /apk/version.json et propose le nouvel APK à télécharger.
// → À incrémenter uniquement lors d'une nouvelle génération d'APK
//   (voir DEPLOIEMENT.md, section « Mises à jour de l'APK »).
export const APP_VERSION = '1.4.3';

/**
 * Version de la COQUILLE native réellement installée : posée par l'APK
 * lui-même (?shell=x.y dans capacitor.config.ts / MainActivity), jamais
 * par le web — sinon l'ancien APK chargeant le nouveau web croirait être
 * à jour et la bannière de mise à jour ne s'afficherait jamais. Ancien
 * APK sans paramètre = 1.2 (dernière coquille sans ?shell=).
 */
export function shellVersion(): string {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('shell');
    if (fromUrl && /^\d+(\.\d+)*$/.test(fromUrl)) {
      sessionStorage.setItem('soutra-shell-version', fromUrl);
      return fromUrl;
    }
    return sessionStorage.getItem('soutra-shell-version') ?? '1.2';
  } catch {
    return '1.2';
  }
}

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

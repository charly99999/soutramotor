// Version de la COQUILLE de l'application (PWA / APK).
// Le contenu (Ã©crans, donnÃ©es) se met Ã  jour tout seul via l'hÃ©bergement
// AI Studio + Supabase. Cette version ne sert qu'Ã  un seul cas : quand la
// coquille native (l'APK) Ã©volue, l'app compare cette version Ã  celle
// publiÃ©e dans /apk/version.json et propose le nouvel APK Ã  tÃ©lÃ©charger.
// â Ã incrÃ©menter uniquement lors d'une nouvelle gÃ©nÃ©ration d'APK
//   (voir DEPLOIEMENT.md, section Â« Mises Ã  jour de l'APK Â»).
export const APP_VERSION = '1.4.10';

/**
 * Version de la COQUILLE native rÃ©ellement installÃ©e : posÃ©e par l'APK
 * lui-mÃªme (?shell=x.y dans capacitor.config.ts / MainActivity), jamais
 * par le web â sinon l'ancien APK chargeant le nouveau web croirait Ãªtre
 * Ã  jour et la banniÃ¨re de mise Ã  jour ne s'afficherait jamais. Ancien
 * APK sans paramÃ¨tre = 1.2 (derniÃ¨re coquille sans ?shell=).
 */
export function shellVersion(): string {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('shell');
    if (fromUrl && /^\d+(\.\d+)*$/.test(fromUrl)) {
      // Mémorisé durablement : la navigation interne de l'app retire le
      // paramètre ?shell= de l'adresse, et sans cette mémoire l'app se
      // croyait plus ancienne qu'elle ne l'est (bannière « nouvelle version »
      // affichée alors que l'APK installé est déjà à jour).
      localStorage.setItem('soutra-shell-version', fromUrl);
      sessionStorage.setItem('soutra-shell-version', fromUrl);
      return fromUrl;
    }
    return localStorage.getItem('soutra-shell-version')
      ?? sessionStorage.getItem('soutra-shell-version')
      ?? '';
  } catch {
    return '';
  }
}

/** Compare deux versions Â« x.y.z Â» : retourne true si `a` est plus rÃ©cente que `b`. */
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

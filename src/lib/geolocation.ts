// ─── Géolocalisation honnête (client « Me localiser » + livreur) ────────────
// Avant : un seul message « Impossible de te localiser » quelle que soit la
// cause, et un seul essai en haute précision. Sur ordinateur (souvent sans
// puce GPS), enableHighAccuracy:true échoue là où une position approximative
// (Wi-Fi / réseau) aurait réussi : l'utilisateur était dans une impasse.
//
// Ici :
//  • chaque cause GeolocationPositionError a SON message vrai et ses
//    instructions (1 = permission refusée, 2 = position indisponible,
//    3 = délai dépassé), plus les cas « pas de géolocalisation » et
//    « page non sécurisée » ;
//  • getCurrentPositionWithFallback essaie d'abord le GPS précis, puis —
//    seulement si la cause le permet (2 ou 3, jamais un refus) — une
//    position approximative enableHighAccuracy:false, en le disant ;
//  • watchPositionWithFallback fait la même bascule pour le suivi livreur.
// Aucune position n'est jamais inventée : en cas d'échec on renvoie la
// cause, et l'écran propose le repli manuel (saisie + suggestions, carte).

export type GeoAudience = 'client' | 'courier';

export type GeoFailureKind =
  | 'denied' // code 1 : permission refusée / bloquée
  | 'unavailable' // code 2 : l'appareil ne sait pas où il est
  | 'timeout' // code 3 : pas de réponse dans le délai
  | 'unsupported' // pas d'API géolocalisation
  | 'insecure'; // page non HTTPS : le navigateur interdit la localisation

export interface GeoFailure {
  kind: GeoFailureKind;
  /** Code GeolocationPositionError d'origine (1/2/3), null si hors API. */
  code: number | null;
  /** Message complet en français simple : cause vraie + quoi faire. */
  message: string;
}

export interface GeoFix {
  lat: number;
  lng: number;
  /** Horodatage réel du fix (pos.timestamp), pas l'heure de réception. */
  at: number;
  accuracyM: number | null;
  /** Vrai si obtenu en repli basse précision ou avec une grosse marge. */
  approximate: boolean;
}

const manualFallback = (audience: GeoAudience): string =>
  audience === 'client'
    ? 'Pas de blocage : tape ton quartier / ta rue dans le champ de départ ci-dessous (les suggestions te proposeront le lieu), ou touche la carte pour placer le point toi-même.'
    : 'Sans position transmise, tu ne reçois pas les offres proches et le client ne te voit pas : réessaie après correction, ou utilise ton téléphone (avec GPS) pour passer en ligne.';

/** Message vrai selon la cause, avec les instructions adaptées. */
export function geolocationFailure(
  err: GeolocationPositionError | null | undefined,
  audience: GeoAudience,
): GeoFailure {
  const code = err && typeof err.code === 'number' ? err.code : null;
  if (code === 1) {
    return {
      kind: 'denied',
      code,
      message:
        'Localisation refusée : le navigateur a bloqué l’accès à ta position (tu as touché « Bloquer », ou c’est le réglage par défaut). ' +
        'Pour l’autoriser : touche l’icône à gauche de l’adresse du site (cadenas / réglages du site) → « Localisation » → « Autoriser », puis ' +
        (audience === 'client' ? 'réessaie « Me localiser ». ' : 'touche « Relancer le GPS » (ou « Passer en ligne »). ') +
        'Sur téléphone, vérifie aussi Réglages → Localisation (activée) et l’autorisation de l’application / du navigateur. ' +
        manualFallback(audience),
    };
  }
  if (code === 2) {
    return {
      kind: 'unavailable',
      code,
      message:
        'Position introuvable : ton appareil n’arrive pas à déterminer où il est. ' +
        'Sur ordinateur, c’est fréquent : la plupart n’ont pas de GPS, le navigateur estime la position par le Wi-Fi / le réseau et peut échouer. ' +
        'Active la localisation du système (Windows : Paramètres → Confidentialité → Localisation ; Mac : Réglages → Confidentialité → Service de localisation) et le Wi-Fi, puis réessaie. ' +
        'Sur téléphone : active la localisation et sors à l’air libre quelques secondes. ' +
        manualFallback(audience),
    };
  }
  if (code === 3) {
    return {
      kind: 'timeout',
      code,
      message:
        'Localisation trop lente : aucune position reçue dans le délai (signal faible, intérieur, ordinateur sans GPS). ' +
        'Rapproche-toi d’une fenêtre ou sors à l’air libre, puis réessaie. ' +
        manualFallback(audience),
    };
  }
  return {
    kind: 'unavailable',
    code,
    message:
      'Position introuvable pour le moment (cause inconnue du navigateur). Réessaie dans quelques secondes. ' +
      manualFallback(audience),
  };
}

/** Cas hors API : navigateur sans géolocalisation, ou page non sécurisée. */
export function geolocationUnsupported(audience: GeoAudience): GeoFailure | null {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    return {
      kind: 'unsupported',
      code: null,
      message:
        'La localisation n’est pas disponible sur cet appareil ou ce navigateur. ' +
        manualFallback(audience),
    };
  }
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    return {
      kind: 'insecure',
      code: null,
      message:
        'Le navigateur interdit la localisation sur une page non sécurisée (adresse en http://). ' +
        'Ouvre SOUTRAMOTOR depuis son adresse officielle en https://, puis réessaie. ' +
        manualFallback(audience),
    };
  }
  return null;
}

function toFix(pos: GeolocationPosition, approximate: boolean): GeoFix | null {
  const { latitude: lat, longitude: lng, accuracy } = pos.coords;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null; // placeholder, jamais une vraie position
  const accuracyM = Number.isFinite(accuracy) && accuracy >= 0 ? Math.round(accuracy) : null;
  return {
    lat,
    lng,
    at: Number.isFinite(pos.timestamp) ? pos.timestamp : Date.now(),
    accuracyM,
    // Une marge > 500 m (estimation Wi-Fi/IP d'ordinateur) est approximative
    // même si l'essai « précis » l'a produite : on le dit à l'utilisateur.
    approximate: approximate || (accuracyM !== null && accuracyM > 500),
  };
}

function attempt(options: PositionOptions): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, options);
  });
}

/**
 * Position actuelle avec repli : GPS précis d'abord (7 s), puis position
 * approximative réseau/Wi-Fi (10 s) si la cause est « indisponible » ou
 * « délai dépassé ». Un refus de permission n'est jamais re-demandé en
 * boucle : on explique comment l'autoriser.
 */
export async function getCurrentPositionWithFallback(opts: {
  audience: GeoAudience;
  /** Âge max d'une position en cache acceptée (livreur : court, fraîcheur). */
  maximumAgeMs?: number;
  /** Âge max en cache pour le repli approximatif (défaut 60 s). */
  fallbackMaximumAgeMs?: number;
  /** Appelé quand on bascule en position approximative (texte d'attente vrai). */
  onFallback?: () => void;
}): Promise<{ fix: GeoFix } | { failure: GeoFailure }> {
  const unsupported = geolocationUnsupported(opts.audience);
  if (unsupported) return { failure: unsupported };
  const maximumAge = opts.maximumAgeMs ?? 30_000;
  try {
    const pos = await attempt({ enableHighAccuracy: true, timeout: 7_000, maximumAge });
    const fix = toFix(pos, false);
    if (fix) return { fix };
    return { failure: geolocationFailure(null, opts.audience) };
  } catch (e) {
    const err = e as GeolocationPositionError;
    if (err && (err.code === 2 || err.code === 3)) {
      // Repli basse précision : sur ordinateur sans GPS, c'est souvent le
      // seul moyen d'obtenir une position (estimée par Wi-Fi / réseau).
      opts.onFallback?.();
      try {
        const pos = await attempt({
          enableHighAccuracy: false,
          timeout: 10_000,
          maximumAge: opts.fallbackMaximumAgeMs ?? 60_000,
        });
        const fix = toFix(pos, true);
        if (fix) return { fix };
      } catch (e2) {
        return { failure: geolocationFailure(e2 as GeolocationPositionError, opts.audience) };
      }
      return { failure: geolocationFailure(err, opts.audience) };
    }
    return { failure: geolocationFailure(err, opts.audience) };
  }
}

/**
 * Suivi de position (livreur) avec la même bascule : si le GPS précis
 * échoue (indisponible / délai), on relance le suivi en basse précision au
 * lieu d'abandonner. Un refus arrête le suivi et est remonté tel quel.
 * Le suivi basse précision reste actif après une erreur : il peut repartir
 * tout seul quand le signal revient. Renvoie la fonction d'arrêt.
 */
export function watchPositionWithFallback(opts: {
  audience: GeoAudience;
  onFix: (fix: GeoFix) => void;
  onFailure: (failure: GeoFailure) => void;
  /** Bascule précis → approximatif en cours (état « recherche », pas d'erreur). */
  onFallback?: () => void;
}): () => void {
  let watchId: number | null = null;
  let stopped = false;
  let lowAccuracy = false;

  const clear = () => {
    if (watchId !== null && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(watchId);
    }
    watchId = null;
  };

  const start = (highAccuracy: boolean) => {
    if (stopped) return;
    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (stopped) return;
        const fix = toFix(pos, !highAccuracy);
        if (fix) opts.onFix(fix);
      },
      (err) => {
        if (stopped) return;
        if (err.code === 1) {
          // Refus : inutile de continuer à demander, on arrête et on dit vrai.
          stopped = true;
          clear();
          opts.onFailure(geolocationFailure(err, opts.audience));
          return;
        }
        if (!lowAccuracy && (err.code === 2 || err.code === 3)) {
          lowAccuracy = true;
          clear();
          opts.onFallback?.();
          start(false);
          return;
        }
        // Déjà en basse précision : on remonte la cause mais le suivi
        // continue (le signal peut revenir sans action de l'utilisateur).
        opts.onFailure(geolocationFailure(err, opts.audience));
      },
      highAccuracy
        ? { enableHighAccuracy: true, timeout: 20_000, maximumAge: 10_000 }
        : { enableHighAccuracy: false, timeout: 20_000, maximumAge: 30_000 },
    );
  };

  const unsupported = geolocationUnsupported(opts.audience);
  if (unsupported) {
    // Asynchrone : l'appelant a le temps d'enregistrer la fonction d'arrêt.
    queueMicrotask(() => { if (!stopped) opts.onFailure(unsupported); });
  } else {
    start(true);
  }

  return () => {
    stopped = true;
    clear();
  };
}

/** « ±35 m » / « ±1,2 km », ou null si la précision est inconnue. */
export function formatAccuracy(accuracyM: number | null): string | null {
  if (accuracyM === null || !Number.isFinite(accuracyM)) return null;
  if (accuracyM < 1000) return `±${Math.round(accuracyM)} m`;
  return `±${(accuracyM / 1000).toFixed(1).replace('.', ',')} km`;
}

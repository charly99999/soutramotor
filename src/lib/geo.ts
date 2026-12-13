import type { LatLng } from '../types';

// ─── Géographie SOUTRAMOTOR ───────────────────────────────────────────────────
// 1) Dictionnaire intégré des communes / quartiers d'Abidjan et environs :
//    permet de placer un point sur la carte dès que le client tape un lieu
//    connu (« Angré », « Plateau », « Yopougon »…), sans appel réseau.
// 2) Repli Nominatim (OpenStreetMap) si le dictionnaire ne connaît pas le lieu.
// 3) Distance routière via OSRM, repli vol d'oiseau × 1,35.
// 4) Prix automatique fixé par l'application (jamais choisi par le client).

export interface Area {
  name: string;
  lat: number;
  lng: number;
  aliases?: string[];
}

export const AREAS: Area[] = [
  { name: 'Plateau', lat: 5.3250, lng: -4.0186, aliases: ['Le Plateau', 'Abidjan Plateau'] },
  { name: 'Cocody', lat: 5.3600, lng: -3.9950 },
  { name: 'Angré', lat: 5.3955, lng: -3.9740, aliases: ['Angre', 'Cocody Angré'] },
  { name: 'Riviera 1', lat: 5.3575, lng: -3.9765, aliases: ['Riviera I'] },
  { name: 'Riviera 2', lat: 5.3625, lng: -3.9625, aliases: ['Riviera II', 'Riviera'] },
  { name: 'Riviera 3', lat: 5.3685, lng: -3.9490, aliases: ['Riviera III'] },
  { name: 'Riviera 4', lat: 5.3755, lng: -3.9375, aliases: ['Riviera IV'] },
  { name: 'Deux-Plateaux', lat: 5.3715, lng: -4.0050, aliases: ['Deux Plateaux', '2 Plateaux', 'Les Deux Plateaux'] },
  { name: "M'Badon", lat: 5.3785, lng: -3.9340, aliases: ['Mbadon', 'M Badon'] },
  { name: 'Abatta', lat: 5.3870, lng: -3.9060 },
  { name: 'Djorobité', lat: 5.3545, lng: -3.8660, aliases: ['Djorobite', 'Djorogobité', 'Djorogobite'] },
  { name: 'Bingerville', lat: 5.3570, lng: -3.8890 },
  { name: 'Yopougon', lat: 5.3300, lng: -4.0700, aliases: ['Yop'] },
  { name: 'Abobo', lat: 5.4200, lng: -4.0200 },
  { name: 'Adjamé', lat: 5.3515, lng: -4.0275, aliases: ['Adjame'] },
  { name: 'Attécoubé', lat: 5.3395, lng: -4.0430, aliases: ['Attecoube'] },
  { name: 'Williamsville', lat: 5.3655, lng: -4.0315 },
  { name: 'Treichville', lat: 5.2995, lng: -4.0115 },
  { name: 'Marcory', lat: 5.3000, lng: -3.9850 },
  { name: 'Koumassi', lat: 5.2895, lng: -3.9545 },
  { name: 'Port-Bouët', lat: 5.2595, lng: -3.9260, aliases: ['Port Bouet', 'Port-Bouet'] },
  { name: 'Vridi', lat: 5.2775, lng: -4.0055 },
  { name: 'Grand-Bassam', lat: 5.1960, lng: -3.7390, aliases: ['Bassam', 'Grand Bassam'] },
  { name: 'Anyama', lat: 5.4930, lng: -4.0560 },
  { name: 'Songon', lat: 5.3195, lng: -4.2200 },
];

/** Minuscules, sans accents, apostrophes/tirets → espaces. */
export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Cherche un lieu dans le dictionnaire (insensible aux accents et à la casse,
 * par inclusion). Un match exact gagne toujours ; sinon le nom le plus long
 * contenu dans la saisie (ex. « Riviera 3 » avant « Riviera »).
 */
export function findArea(query: string): Area | null {
  const q = normalizeText(query);
  if (q.length < 3) return null;
  let best: { area: Area; len: number } | null = null;
  for (const area of AREAS) {
    const keys = [area.name, ...(area.aliases ?? [])];
    for (const key of keys) {
      const nk = normalizeText(key);
      if (nk === q) return area; // correspondance exacte : prioritaire
      if (q.includes(nk)) {
        if (!best || nk.length > best.len) best = { area, len: nk.length };
      }
    }
  }
  if (best) return best.area;
  // La saisie est peut-être un préfixe (« riviera 3 » tapé en cours) :
  // on accepte si un nom du dictionnaire commence par la saisie.
  if (q.length >= 4) {
    for (const area of AREAS) {
      const keys = [area.name, ...(area.aliases ?? [])];
      for (const key of keys) {
        if (normalizeText(key).startsWith(q)) return area;
      }
    }
  }
  return null;
}

/** Quartier du dictionnaire le plus proche d'un point (rayon max en km). */
export function nearestArea(pos: LatLng, maxKm = 3): Area | null {
  let best: { area: Area; d: number } | null = null;
  for (const area of AREAS) {
    const d = haversineKm(pos, area);
    if (!best || d < best.d) best = { area, d };
  }
  return best && best.d <= maxKm ? best.area : null;
}

// ─── Demande express (v10) : le retrait est-il dans la zone du livreur ? ────
// La « zone » déclarée par le livreur à l'inscription est une commune large
// (ex. « Cocody »), alors que le dictionnaire connaît des quartiers plus fins
// (Angré, Riviera…). On rattache donc les quartiers à leur commune.
const AREA_TO_COMMUNE: Record<string, string> = {
  'angre': 'cocody',
  'riviera 1': 'cocody',
  'riviera 2': 'cocody',
  'riviera 3': 'cocody',
  'riviera 4': 'cocody',
  'deux plateaux': 'cocody',
  'm badon': 'cocody',
  'abatta': 'cocody',
  'djorobite': 'cocody',
  'vridi': 'port bouet',
};

/**
 * Vrai si le point de retrait d'une demande tombe dans le secteur du livreur :
 * même commune/quartier que sa zone déclarée, ou zone citée dans le libellé
 * d'adresse du client. Sert à prioriser l'affichage des demandes (le premier
 * livreur abonné qui accepte remporte la course — garde atomique en base).
 */
export function isPickupInCourierZone(
  courierZone: string,
  pickup: LatLng,
  pickupLabel: string,
): boolean {
  const zone = normalizeText(courierZone ?? '');
  if (!zone) return false;
  const area = nearestArea(pickup, 4);
  if (area) {
    const areaName = normalizeText(area.name);
    if (areaName === zone) return true;
    if (AREA_TO_COMMUNE[areaName] === zone) return true;
  }
  const label = normalizeText(pickupLabel ?? '');
  return label.includes(zone);
}

/**
 * Géocodage d'une adresse saisie : dictionnaire d'abord (instantané),
 * sinon Nominatim limité à la Côte d'Ivoire.
 */
export async function geocodeAddress(query: string, city: string): Promise<LatLng | null> {
  const area = findArea(query);
  if (area) return { lat: area.lat, lng: area.lng };
  try {
    const url =
      'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=ci&q=' +
      encodeURIComponent(`${query}, ${city}, Côte d'Ivoire`);
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    if (Array.isArray(data) && data.length > 0) {
      const lat = parseFloat(String((data[0] as { lat?: string }).lat));
      const lng = parseFloat(String((data[0] as { lon?: string }).lon));
      if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    }
  } catch {
    // réseau indisponible : on laisse l'utilisateur placer le point à la main
  }
  return null;
}

/**
 * Libellé lisible pour un point GPS / posé sur la carte :
 * quartier du dictionnaire si proche, sinon géocodage inverse Nominatim,
 * sinon le préfixe seul (ex. « Ma position actuelle »).
 */
export async function labelForPoint(pos: LatLng, prefix: string): Promise<string> {
  const area = nearestArea(pos);
  if (area) return `${prefix} (${area.name})`;
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${pos.lat}&lon=${pos.lng}&zoom=14`;
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (res.ok) {
      const data = (await res.json()) as {
        address?: Record<string, string | undefined>;
      };
      const a = data.address ?? {};
      const name = a.neighbourhood || a.suburb || a.city_district || a.quarter || a.village || a.town;
      if (name) return `${prefix} (${name})`;
    }
  } catch {
    // pas grave : le préfixe suffit
  }
  return prefix;
}

/** Distance à vol d'oiseau en km. */
export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const la1 = (a.lat * Math.PI) / 180;
  const la2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Distance routière OSRM en km ; repli : vol d'oiseau × 1,35. */
export async function roadDistanceKm(a: LatLng, b: LatLng): Promise<number> {
  return (await roadRoute(a, b)).distanceKm;
}

// ─── Temps estimé d'arrivée (ETA) — estimation honnête, jamais du trafic
// en temps réel ─────────────────────────────────────────────────────────────
// Principe (exigence de Marc : tout ce qui est affiché doit être vrai) :
// 1) Durée routière réelle OSRM (routes[0].duration) entre la position GPS
//    RÉELLE du livreur et sa cible (retrait ou destination).
// 2) Coefficient « heure de pointe » d'Abidjan appliqué à cette durée.
//    Ce n'est PAS une mesure du trafic en direct (aucun service payant) :
//    c'est un allongement prudent et documenté aux heures où Abidjan
//    sature. La moto se faufile entre les voitures, donc le coefficient
//    reste modéré : ×1,25 en pointe franche (7h-9h, 17h-20h), ×1,10 en
//    semi-pointe (6h-7h, 9h-10h, 16h-17h, 20h-21h), ×1,00 sinon.
// 3) Repli si OSRM est injoignable : distance estimée (vol d'oiseau ×1,35)
//    parcourue à 25 km/h, vitesse moyenne prudente d'une moto en ville
//    (feux, ralentissements, arrêts courts inclus). Marqué « estimation ».
// 4) Aucun ETA n'est calculé ni affiché si la position GPS du livreur est
//    absente ou périmée (> ~2 min) : l'écran dit alors honnêtement que le
//    livreur ne transmet plus sa position, au lieu d'inventer un temps.

export interface RoadRoute {
  distanceKm: number;
  /** Durée routière de base en minutes, AVANT coefficient de pointe. */
  durationMin: number;
  source: 'osrm' | 'estimation';
}

/** Vitesse moyenne prudente d'une moto en ville, pour le repli sans OSRM. */
export const FALLBACK_URBAN_SPEED_KMH = 25;

/** Itinéraire routier OSRM : distance ET durée réelles. Repli honnête. */
export async function roadRoute(a: LatLng, b: LatLng): Promise<RoadRoute> {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=false`;
    const res = await fetch(url);
    if (res.ok) {
      const data = (await res.json()) as {
        routes?: { distance?: number; duration?: number }[];
      };
      const route = data.routes?.[0];
      if (
        route &&
        typeof route.distance === 'number' && route.distance > 0 &&
        typeof route.duration === 'number' && route.duration > 0
      ) {
        return {
          distanceKm: route.distance / 1000,
          durationMin: route.duration / 60,
          source: 'osrm',
        };
      }
    }
  } catch {
    // OSRM indisponible : repli ci-dessous
  }
  const distanceKm = haversineKm(a, b) * 1.35;
  return {
    distanceKm,
    durationMin: (distanceKm / FALLBACK_URBAN_SPEED_KMH) * 60,
    source: 'estimation',
  };
}

/** Heure locale d'Abidjan (0-23), quel que soit le fuseau du téléphone. */
export function abidjanHour(date: Date = new Date()): number {
  const h = new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'Africa/Abidjan',
    hour: 'numeric',
    hour12: false,
  }).format(date);
  return parseInt(h, 10) % 24;
}

/**
 * Coefficient d'allongement aux heures de pointe d'Abidjan (voir en-tête).
 * Estimation prudente pour une moto — jamais présenté comme du trafic
 * mesuré en temps réel.
 */
export function trafficCoefficient(date: Date = new Date()): number {
  const h = abidjanHour(date);
  if ((h >= 7 && h < 9) || (h >= 17 && h < 20)) return 1.25; // pointe franche
  if ((h >= 6 && h < 7) || (h >= 9 && h < 10) || (h >= 16 && h < 17) || (h >= 20 && h < 21)) {
    return 1.1; // semi-pointe
  }
  return 1.0;
}

/**
 * ETA en minutes entières (minimum 1) : durée routière × coefficient de
 * pointe, arrondie. À afficher avec « environ ».
 */
export function etaMinutes(route: RoadRoute, date: Date = new Date()): number {
  return Math.max(1, Math.round(route.durationMin * trafficCoefficient(date)));
}

/**
 * TARIF OFFICIEL SOUTRAMOTOR — fixé par l'application, jamais par le client :
 * 600 F de prise en charge + 90 F/km, arrondi au 50 F supérieur, minimum 800 F.
 * 100 % du prix revient au livreur (aucune commission).
 */
export function priceForDistance(distanceKm: number): number {
  const raw = 600 + 90 * distanceKm;
  const rounded = Math.ceil(raw / 50) * 50;
  return Math.max(800, rounded);
}

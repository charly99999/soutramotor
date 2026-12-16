import type { DeliverySpeed, LatLng } from '../types';
import { CITIES } from '../data.ts';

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

/** Délai max des appels réseau géographiques (OSRM / Nominatim). */
export const GEO_FETCH_TIMEOUT_MS = 8000;

export interface GeoFetchOptions {
  /** Signal d'annulation de l'appelant (ex. saisie modifiée entre-temps). */
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * fetch borné dans le temps : avant, un OSRM/Nominatim qui ne répondait
 * pas bloquait le calcul du prix indéfiniment. AbortController + timeout
 * 8 s par défaut ; le signal de l'appelant est respecté aussi.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  opts: GeoFetchOptions = {},
): Promise<Response> {
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? GEO_FETCH_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onCallerAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onCallerAbort);
  }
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
/**
 * Distance maximale d'une course (km à vol d'oiseau retrait → livraison).
 * Au-delà, ce n'est plus une livraison moto dans la ville choisie : la
 * demande expirerait sans livreur. Même borne appliquée dans le store.
 */
export const MAX_DELIVERY_KM = 60;
/** Rayon maximal d'un point autour du centre de la ville choisie. */
export const MAX_CITY_RADIUS_KM = 55;

export function cityCenter(city: string): LatLng | null {
  const found = CITIES.find((c) => normalizeText(c.name) === normalizeText(city));
  return found ? found.center : null;
}

/** Vrai si le point est raisonnablement dans la ville choisie. */
export function isPointInCity(point: LatLng, city: string): boolean {
  const center = cityCenter(city);
  if (!center) return true; // ville inconnue : on ne bloque pas à tort
  return haversineKm(point, center) <= MAX_CITY_RADIUS_KM;
}

/**
 * Message honnête si la course est trop longue / hors de la ville choisie,
 * sinon null. Utilisé par les formulaires ET le store (double garde).
 */
export function deliveryDistanceError(
  city: string, pickup: LatLng, dropoff: LatLng,
): string | null {
  if (!isPointInCity(pickup, city) || !isPointInCity(dropoff, city)) {
    return `Un des points est trop loin de ${city} : vérifie la ville choisie et replace les points dans ${city}. Les courses entre deux villes ne sont pas proposées.`;
  }
  const km = haversineKm(pickup, dropoff);
  if (km > MAX_DELIVERY_KM) {
    return `Distance trop grande (${Math.round(km)} km) : SOUTRAMOTOR livre dans une même ville, ${MAX_DELIVERY_KM} km maximum entre le retrait et la destination. Vérifie les deux adresses.`;
  }
  return null;
}

export interface GeocodeResult {
  point: LatLng;
  /** 'area_center' = centre du quartier reconnu (point approximatif, à
   *  signaler et à déplacer) ; 'address' = résultat Nominatim précis. */
  kind: 'area_center' | 'address';
  /** Nom du quartier reconnu quand kind = 'area_center', sinon null. */
  areaName: string | null;
  /** Libellé cohérent avec le point (suffixe « centre de X » si approximatif). */
  label: string;
}

/**
 * Géocodage détaillé (M11) : dit si le point est le CENTRE d'un quartier
 * du dictionnaire (approximatif) ou une adresse Nominatim, pour que
 * l'écran le signale et garde libellé et point cohérents.
 */
export async function geocodeAddressDetailed(
  query: string, city: string, opts: GeoFetchOptions = {},
): Promise<GeocodeResult | null> {
  // C16 : le dictionnaire ne connaît que des quartiers d'Abidjan. Il ne
  // doit JAMAIS répondre pour une autre ville (« Bouaké + Angré » donnait
  // les coordonnées d'Abidjan, dispatchées aux livreurs de Bouaké).
  if (normalizeText(city) === 'abidjan') {
    // Dictionnaire = correspondance EXACTE seulement. Avant, une saisie
    // contenant un quartier (« Angré 8e tranche, rue des Jardins ») ou un
    // préfixe en cours de frappe était écrasée par le centre du quartier
    // et le libellé réécrit (« … (centre de Angré — point à préciser) »),
    // ce qui cassait la saisie et l'autocomplétion. Une adresse détaillée
    // part maintenant chez Nominatim ; le libellé de l'utilisateur n'est
    // JAMAIS réécrit (l'écran signale le point approximatif à côté).
    const area = findArea(query);
    if (area && [area.name, ...(area.aliases ?? [])]
      .some((k) => normalizeText(k) === normalizeText(query))) {
      return {
        point: { lat: area.lat, lng: area.lng },
        kind: 'area_center',
        areaName: area.name,
        label: query.trim(),
      };
    }
  }
  try {
    const url =
      'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=ci&q=' +
      encodeURIComponent(`${query}, ${city}, Côte d'Ivoire`);
    const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, opts);
    if (!res.ok) return null;
    const data: unknown = await res.json();
    if (Array.isArray(data) && data.length > 0) {
      const lat = parseFloat(String((data[0] as { lat?: string }).lat));
      const lng = parseFloat(String((data[0] as { lon?: string }).lon));
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        const point = { lat, lng };
        // Résultat hors de la ville choisie = lieu homonyme ailleurs :
        // on le refuse plutôt que d'envoyer les livreurs dans une autre ville.
        return isPointInCity(point, city)
          ? { point, kind: 'address' as const, areaName: null, label: query.trim() }
          : null;
      }
    }
  } catch {
    // réseau indisponible : on laisse l'utilisateur placer le point à la main
  }
  return null;
}

/** Géocodage simple (point seul) — préférer geocodeAddressDetailed à l'écran. */
export async function geocodeAddress(
  query: string, city: string, opts: GeoFetchOptions = {},
): Promise<LatLng | null> {
  const r = await geocodeAddressDetailed(query, city, opts);
  return r?.point ?? null;
}

/**
 * Libellé lisible pour un point GPS / posé sur la carte :
 * quartier du dictionnaire si proche, sinon géocodage inverse Nominatim,
 * sinon le préfixe seul (ex. « Ma position actuelle »).
 */
export async function labelForPoint(pos: LatLng, prefix: string, opts: GeoFetchOptions = {}): Promise<string> {
  // Nom de rue exact d'abord (zoom 18 : numéro + rue), comme Yango.
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&zoom=18&addressdetails=1&lat=${pos.lat}&lon=${pos.lng}`;
    const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, opts);
    if (res.ok) {
      const data = (await res.json()) as {
        address?: Record<string, string | undefined>;
      };
      const a = data.address ?? {};
      const street = [a.house_number, a.road || a.pedestrian || a.footway].filter(Boolean).join(' ');
      const name = a.neighbourhood || a.suburb || a.city_district || a.quarter || a.village || a.town;
      if (street) return name ? `${street}, ${name}` : street;
      if (name) return `${prefix} (${name})`;
    }
  } catch {
    // pas grave : repli dictionnaire / préfixe
  }
  const area = nearestArea(pos);
  if (area) return `${prefix} (${area.name})`;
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
export async function roadDistanceKm(a: LatLng, b: LatLng, opts: GeoFetchOptions = {}): Promise<number> {
  return (await roadRoute(a, b, opts)).distanceKm;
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
  /** Tracé routier réel (points lat/lng), absent quand OSRM n'a pas répondu. */
  geometry?: LatLng[];
}

/** Vitesse moyenne prudente d'une moto en ville, pour le repli sans OSRM. */
export const FALLBACK_URBAN_SPEED_KMH = 25;

/** Itinéraire routier OSRM : distance ET durée réelles. Repli honnête. */
export async function roadRoute(a: LatLng, b: LatLng, opts: GeoFetchOptions = {}): Promise<RoadRoute> {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=full&geometries=geojson`;
    const res = await fetchWithTimeout(url, {}, opts);
    if (res.ok) {
      const data = (await res.json()) as {
        routes?: { distance?: number; duration?: number; geometry?: { coordinates?: [number, number][] } }[];
      };
      const route = data.routes?.[0];
      if (
        route &&
        typeof route.distance === 'number' && route.distance > 0 &&
        typeof route.duration === 'number' && route.duration > 0
      ) {
        const coords = route.geometry?.coordinates;
        const geometry = Array.isArray(coords) && coords.length > 1
          ? coords
              .filter((c) => Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]))
              .map((c) => ({ lat: c[1], lng: c[0] }))
          : undefined;
        return {
          distanceKm: route.distance / 1000,
          durationMin: route.duration / 60,
          source: 'osrm',
          geometry,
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

/**
 * PLANCHER SERVEUR (soutra_price_floor, migration dispatch) : le serveur
 * REJETTE tout prix sous le plancher calculé sur la distance à vol
 * d'oiseau × 1,0 (il ne stocke pas greatest(prix, plancher)). Le prix
 * affiché/envoyé doit donc être au moins ce plancher, sinon la demande
 * est refusée après coup. Le repli distance routière, lui, est
 * haversine × 1,35 (roadRoute) — à ne pas confondre avec le plancher.
 *   standard = max(800, plafond50(600 + 90 × haversine))
 *   urgent   = max(1200, plafond50(standard × 1,5))
 */
export function serverPriceFloor(haversineDistanceKm: number, speed: DeliverySpeed): number {
  const km = Math.max(0, Number.isFinite(haversineDistanceKm) ? haversineDistanceKm : 0);
  const standard = Math.max(800, Math.ceil((600 + 90 * km) / 50) * 50);
  if (speed !== 'urgent') return standard;
  return Math.max(1200, Math.ceil((standard * 1.5) / 50) * 50);
}

/**
 * Prix FINAL d'une course : max(prix sur distance routière — repli
 * haversine × 1,35 si OSRM muet —, plancher serveur haversine × 1,0).
 * Envoyer au moins le plancher évite le rejet serveur sous-plancher.
 */
export function finalPriceForRoute(
  pickup: LatLng,
  dropoff: LatLng,
  roadDistanceKmValue: number,
  speed: DeliverySpeed,
): number {
  const roadKm = Math.max(0, Number.isFinite(roadDistanceKmValue) ? roadDistanceKmValue : 0);
  const standardRoad = priceForDistance(roadKm);
  const roadPrice = speed === 'urgent'
    ? Math.max(1200, Math.ceil((standardRoad * 1.5) / 50) * 50)
    : standardRoad;
  return Math.max(roadPrice, serverPriceFloor(haversineKm(pickup, dropoff), speed));
}

// ─── Devis prix : invalidation dès que l'adresse / le point change ───────────
// Le prix affiché n'est valable que pour le couple (départ, destination,
// libellés, ville) exact qui l'a produit. Tout changement invalide le
// devis : l'écran doit recalculer et bloquer l'envoi entre-temps, au lieu
// de laisser partir l'ancien prix avec la nouvelle adresse.

/** En dessous de cette distance, départ et destination sont le même point. */
export const SAME_POINT_KM = 0.2; // 200 m, aligné sur le garde serveur (audit : 50 m app vs 200 m serveur = envoi refusé après prix affiché)

export function isSamePoint(a: LatLng | null, b: LatLng | null): boolean {
  if (!a || !b) return false;
  return haversineKm(a, b) < SAME_POINT_KM;
}

export interface PriceQuoteInput {
  city: string;
  pickup: LatLng;
  dropoff: LatLng;
  pickupLabel: string;
  dropoffLabel: string;
}

export interface PriceQuote extends PriceQuoteInput {
  /** Empreinte des entrées : si elle change, le devis est périmé. */
  key: string;
  distanceKm: number;
  price: number;
  source: RoadRoute['source'];
  computedAt: number;
}

export function priceQuoteKey(input: PriceQuoteInput): string {
  const pt = (p: LatLng) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;
  return [
    input.city.trim().toLowerCase(),
    pt(input.pickup),
    pt(input.dropoff),
    input.pickupLabel.trim().toLowerCase(),
    input.dropoffLabel.trim().toLowerCase(),
  ].join('|');
}

/** Vrai seulement si le devis correspond encore exactement aux entrées actuelles. */
export function isPriceQuoteCurrent(
  quote: PriceQuote | null,
  input: PriceQuoteInput,
): boolean {
  return Boolean(quote) && quote!.key === priceQuoteKey(input);
}

/**
 * Calcule un devis prix. Rejette départ = destination (avant : accepté
 * au minimum de 800 F). L'appelant doit vérifier isPriceQuoteCurrent
 * avant l'envoi et invalider le devis à tout changement d'adresse/point.
 */
export async function makePriceQuote(
  input: PriceQuoteInput,
  opts: GeoFetchOptions = {},
): Promise<PriceQuote> {
  if (isSamePoint(input.pickup, input.dropoff)) {
    throw new Error('Le point de départ et la destination sont identiques : précisez deux lieux différents.');
  }
  const route = await roadRoute(input.pickup, input.dropoff, opts);
  return {
    ...input,
    key: priceQuoteKey(input),
    distanceKm: route.distanceKm,
    // Prix final ≥ plancher serveur ×1,0 (sinon rejet serveur) ; repli route ×1,35.
    price: finalPriceForRoute(input.pickup, input.dropoff, route.distanceKm, 'standard'),
    source: route.source,
    computedAt: Date.now(),
  };
}

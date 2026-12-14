import type { LatLng } from '../types';

// Localisation partagée (WhatsApp / Google Maps / lien SOUTRAMOTOR).
// Formats reconnus honnêtement :
// - Lien SOUTRAMOTOR : ?lat=&lng=&label=&cible=retrait|livraison
//   (alias pickup_lat/pickup_lng, dropoff_lat/dropoff_lng)
// - Google Maps : !3dlat!4dlng (le PIN du lieu, prioritaire), ?q=lat,lng,
//   ?query=lat,lng, /@lat,lng (centre de la carte, en dernier recours),
//   /place/.../@lat,lng ; geo:lat,lng ; geo:0,0?q=lat,lng (WhatsApp/Maps) ;
//   coordonnées brutes « lat, lng » ; le tout même noyé dans un texte
//   partagé (« 📍 Voici ma position : https://… »).
// - Liens courts maps.app.goo.gl / goo.gl : NON résolubles depuis le
//   navigateur (redirection bloquée CORS) → message honnête, jamais inventé.
export interface SharedLocation {
  point: LatLng;
  label: string | null;
  target: 'pickup' | 'dropoff';
}

const valid = (lat: number, lng: number): LatLng | null =>
  Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    && !(lat === 0 && lng === 0) ? { lat, lng } : null;

const COORD = /(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/;

export function parseSharedLocationText(text: string): SharedLocation | null {
  const t = (text ?? '').trim();
  if (!t) return null;
  // Texte partagé WhatsApp/Maps : le lien est souvent noyé dans une phrase
  // (« 📍 Localisation : https://maps… »). On extrait d'abord l'URL ou le
  // geo: contenu dans le texte, sinon on analyse le texte tel quel.
  const embedded = t.match(/https?:\/\/[^\s<>"']+/)?.[0]
    ?? t.match(/geo:[^\s<>"']+/i)?.[0]
    ?? t;
  const candidate = embedded.replace(/[).,;]+$/, '');
  try {
    const url = new URL(candidate.startsWith('http') || candidate.startsWith('geo:')
      ? candidate : `https://x/?${candidate.replace(/^\?/, '')}`);
    const p = url.searchParams;
    const target = (p.get('cible') === 'livraison' || p.get('target') === 'dropoff') ? 'dropoff' : 'pickup';
    const label = p.get('label') || p.get('title') || null;
    const pairs: [string, string, 'pickup' | 'dropoff'][] = [
      ['pickup_lat', 'pickup_lng', 'pickup'], ['dropoff_lat', 'dropoff_lng', 'dropoff'],
      ['lat', 'lng', target], ['latitude', 'longitude', target],
    ];
    for (const [a, b, tgt] of pairs) {
      if (p.get(a) && p.get(b)) {
        const point = valid(parseFloat(p.get(a)!), parseFloat(p.get(b)!));
        if (point) return { point, label, target: tgt };
      }
    }
    // PIN du lieu Google Maps (!3dlat!4dlng) : prioritaire sur le @lat,lng,
    // qui n'est que le centre de la carte affichée (souvent décalé du lieu).
    const pin = candidate.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
    if (pin) {
      const point = valid(parseFloat(pin[1]), parseFloat(pin[2]));
      if (point) return { point, label, target };
    }
    // Google Maps / WhatsApp : q/query/ll/center = coordonnées.
    // Couvre aussi geo:0,0?q=lat,lng (le 0,0 est un placeholder, le vrai
    // point est dans q) et geo:0,0?q=Nom+du+lieu (pas de coordonnées :
    // on ne fabrique rien, retour null plus bas).
    for (const k of ['q', 'query', 'll', 'center', 'destination', 'daddr']) {
      const v = p.get(k);
      const m = v?.match(COORD);
      if (m) {
        const point = valid(parseFloat(m[1]), parseFloat(m[2]));
        if (point) {
          // Libellé éventuel après les coordonnées : « 5.35,-4.02 (Angré) »
          const rest = (v ?? '').replace(m[0], '').replace(/^[\s(,]+|[\s)]+$/g, '').trim();
          return { point, label: label ?? (rest && rest.length <= 120 ? rest : null), target };
        }
      }
    }
    // geo:lat,lng (hors placeholder 0,0 déjà traité via q ci-dessus)
    const geo = candidate.match(/^geo:(-?\d+\.\d+),(-?\d+\.\d+)/i);
    if (geo) {
      const point = valid(parseFloat(geo[1]), parseFloat(geo[2]));
      if (point) return { point, label, target };
    }
    // Dernier recours : /@lat,lng = centre de la carte Google Maps.
    const at = candidate.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
    if (at) {
      const point = valid(parseFloat(at[1]), parseFloat(at[2]));
      if (point) return { point, label, target };
    }
  } catch { /* pas une URL : coordonnées brutes ci-dessous */ }
  // Coordonnées brutes, même précédées d'un texte (« Ma position : 5.3599,
  // -4.0083 »). Bornes Côte d'Ivoire larges pour ne pas prendre un prix ou
  // un numéro pour un point : lat 4–11, lng -9–-2 (coordonnées CI).
  const raw = t.match(COORD);
  if (raw) {
    const lat = parseFloat(raw[1]); const lng = parseFloat(raw[2]);
    if (lat >= 4 && lat <= 11 && lng >= -9 && lng <= -2) {
      const point = valid(lat, lng);
      if (point) return { point, label: null, target: 'pickup' };
    }
  }
  return null;
}

export function isShortMapsLink(text: string): boolean {
  return /maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs/i.test(text ?? '');
}

/** Paramètres de l'URL courante (ouverture via lien partagé / share target). */
export function sharedLocationFromUrl(): SharedLocation | null {
  try {
    const { search, href } = window.location;
    if (!search) return null;
    const p = new URLSearchParams(search);
    // Web Share Target : title/text/url partagés depuis une autre app
    for (const k of ['url', 'text', 'title']) {
      const v = p.get(k);
      if (v) {
        const parsed = parseSharedLocationText(v);
        if (parsed) return parsed;
      }
    }
    return parseSharedLocationText(href);
  } catch {
    return null;
  }
}

const KEY = 'soutra-shared-location';
export function stashSharedLocation(loc: SharedLocation): void {
  try { sessionStorage.setItem(KEY, JSON.stringify(loc)); } catch { /* ignore */ }
}
export function takeSharedLocation(): SharedLocation | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    sessionStorage.removeItem(KEY);
    return JSON.parse(raw) as SharedLocation;
  } catch { return null; }
}

/** Lien SOUTRAMOTOR partageable : ouvre l'app, point prérempli, prix calculé. */
export function buildShareLink(point: LatLng, label: string, target: 'pickup' | 'dropoff' = 'pickup'): string {
  const base = 'https://www.soutramotor.com/';
  const q = new URLSearchParams({
    lat: point.lat.toFixed(6), lng: point.lng.toFixed(6),
    cible: target === 'dropoff' ? 'livraison' : 'retrait',
  });
  if (label) q.set('label', label.slice(0, 120));
  return `${base}?${q.toString()}`;
}

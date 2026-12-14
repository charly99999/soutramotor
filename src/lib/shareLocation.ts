import type { LatLng } from '../types';

// Localisation partagée (WhatsApp / Google Maps / lien SOUTRAMOTOR).
// Formats reconnus honnêtement :
// - Lien SOUTRAMOTOR : ?lat=&lng=&label=&cible=retrait|livraison
//   (alias pickup_lat/pickup_lng, dropoff_lat/dropoff_lng)
// - Google Maps : /@lat,lng, ?q=lat,lng, ?query=lat,lng, !3dlat!4dlng,
//   /place/.../@lat,lng ; geo:lat,lng ; coordonnées brutes « lat, lng »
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

const COORD = /(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/;

export function parseSharedLocationText(text: string): SharedLocation | null {
  const t = (text ?? '').trim();
  if (!t) return null;
  // Paramètres d'URL (lien SOUTRAMOTOR ou Web Share Target)
  try {
    const url = new URL(t.startsWith('http') || t.startsWith('geo:') ? t : `https://x/?${t.replace(/^\?/, '')}`);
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
    // Google Maps : q/query/ll/center = coordonnées
    for (const k of ['q', 'query', 'll', 'center', 'destination', 'daddr']) {
      const v = p.get(k);
      const m = v?.match(COORD);
      if (m) {
        const point = valid(parseFloat(m[1]), parseFloat(m[2]));
        if (point) return { point, label: label ?? (v && !COORD.test(v.replace(m[0], '')) ? null : null), target };
      }
    }
    // Google Maps : /@lat,lng et !3dlat!4dlng dans le chemin
    const at = t.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) || t.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
    if (at) {
      const point = valid(parseFloat(at[1]), parseFloat(at[2]));
      if (point) return { point, label, target };
    }
    // geo:lat,lng
    const geo = t.match(/^geo:(-?\d+\.\d+),(-?\d+\.\d+)/i);
    if (geo) {
      const point = valid(parseFloat(geo[1]), parseFloat(geo[2]));
      if (point) return { point, label, target };
    }
  } catch { /* pas une URL : coordonnées brutes ci-dessous */ }
  const raw = t.match(COORD);
  if (raw && t.length < 80) {
    const point = valid(parseFloat(raw[1]), parseFloat(raw[2]));
    if (point) return { point, label: null, target: 'pickup' };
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

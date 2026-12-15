import type { LatLng } from '../types';
import { cityCenter, fetchWithTimeout, haversineKm, isPointInCity, normalizeText } from './geo';

// Autocomplétion d'adresses niveau Yango : Photon (komoot, données
// OpenStreetMap, gratuit sans clé, conçu pour l'autocomplete) biaisé vers
// la ville choisie. Chaque suggestion porte son type de lieu (pharmacie,
// église, quartier…) comme dans Yango, plus le quartier et la ville.
export interface PlaceSuggestion {
  label: string;      // ligne principale (rue / lieu)
  detail: string;     // quartier, rue, ville
  point: LatLng;
  category?: string;  // « Pharmacie », « Quartier », « Arrêt de bus »…
}

const cache = new Map<string, PlaceSuggestion[]>();

interface PhotonProps {
  name?: string; street?: string; housenumber?: string;
  district?: string; city?: string; county?: string; state?: string;
  country?: string; countrycode?: string; type?: string;
  osm_key?: string; osm_value?: string;
}

/** Type de lieu en français, comme la ligne de catégorie de Yango. */
function placeCategory(p: PhotonProps): string {
  const k = p.osm_key ?? '';
  const v = p.osm_value ?? '';
  if (k === 'place') {
    if (v === 'neighbourhood' || v === 'quarter' || v === 'suburb') return 'Quartier';
    if (v === 'village' || v === 'hamlet') return 'Village';
    return 'Lieu';
  }
  if (k === 'amenity') {
    if (v === 'pharmacy') return 'Pharmacie';
    if (v === 'hospital' || v === 'clinic' || v === 'doctors') return 'Santé';
    if (v === 'place_of_worship') return 'Lieu de culte';
    if (v === 'school' || v === 'college' || v === 'university' || v === 'kindergarten') return 'École';
    if (v === 'bank' || v === 'atm') return 'Banque';
    if (v === 'fuel') return 'Station-service';
    if (v === 'restaurant' || v === 'fast_food' || v === 'cafe') return 'Restaurant';
    if (v === 'parking') return 'Parking';
    if (v === 'marketplace') return 'Marché';
    if (v === 'police') return 'Police';
  }
  if (k === 'shop') {
    if (v === 'electronics' || v === 'computer' || v === 'mobile_phone') return 'Magasin d’électronique';
    if (v === 'supermarket' || v === 'convenience') return 'Supermarché';
    if (v === 'clothes') return 'Boutique de vêtements';
    return 'Commerce';
  }
  if (k === 'leisure') {
    if (v === 'sports_centre' || v === 'stadium' || v === 'pitch' || v === 'track') return 'Complexe sportif';
    return 'Loisir';
  }
  if (k === 'highway') {
    if (v === 'bus_stop') return 'Arrêt de bus';
    return 'Rue';
  }
  if (k === 'tourism') return 'Hôtel / tourisme';
  if (k === 'railway') return 'Gare';
  if (p.type === 'house' || p.type === 'street') return 'Adresse';
  return 'Lieu';
}

export async function searchPlaces(
  query: string, city: string, signal?: AbortSignal,
): Promise<PlaceSuggestion[]> {
  const q = query.trim();
  if (q.length < 3) return [];
  const key = `${normalizeText(city)}|${normalizeText(q)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const center = cityCenter(city) ?? { lat: 5.345, lng: -4.024 };
  const cityNorm = normalizeText(city);
  const words = q.split(/\s+/).filter((w) => w.length >= 2);
  // Plusieurs essais, du plus précis au plus large : c'est ce qui fait
  // sortir « Siporex » quand on tape « yopougon siporex ».
  const attempts: string[] = [q];
  if (words.length > 1) {
    attempts.push(words[words.length - 1]);
    attempts.push(`${words[words.length - 1]} ${words[0]}`);
  }
  const out: PlaceSuggestion[] = [];
  const seen = new Set<string>();
  for (const attempt of attempts) {
    if (out.length >= 8) break;
    const url = 'https://photon.komoot.io/api/?limit=12&lang=fr'
      + `&lat=${center.lat}&lon=${center.lng}&location_bias_scale=0.7`
      + '&q=' + encodeURIComponent(attempt);
    try {
      const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, { signal, timeoutMs: 6000 });
      if (!res.ok) continue;
      const data = (await res.json()) as {
        features?: { geometry?: { coordinates?: [number, number] }; properties?: PhotonProps }[];
      };
      for (const f of data.features ?? []) {
        const c = f.geometry?.coordinates;
        const p = f.properties ?? {};
        if (!c) continue;
        if (p.countrycode && p.countrycode.toUpperCase() !== 'CI') continue;
        const point = { lat: c[1], lng: c[0] };
        const inCity = normalizeText(p.city ?? '') === cityNorm
          || normalizeText(p.state ?? '') === cityNorm
          || isPointInCity(point, city);
        if (!inCity) continue;
        const street = [p.housenumber, p.street].filter(Boolean).join(' ');
        const label = (p.name && p.name !== street ? p.name : street) || p.district || p.city || q;
        const detailParts = [p.district, street && label !== street ? street : '', p.city || city]
          .filter((x, i, a) => Boolean(x) && a.indexOf(x) === i);
        const dedupe = `${normalizeText(label)}|${point.lat.toFixed(3)},${point.lng.toFixed(3)}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        out.push({ label, detail: detailParts.join(', '), point, category: placeCategory(p) });
        if (out.length >= 8) break;
      }
    } catch {
      // Service indisponible : on passe à l'essai suivant.
    }
  }
  out.sort((a, b) => haversineKm(a.point, center) - haversineKm(b.point, center));
  if (cache.size > 200) cache.clear();
  cache.set(key, out);
  return out;
}

/** Nom de rue exact d'un point (reverse zoom 18 : numéro + rue + quartier). */
export async function streetLabelForPoint(pos: LatLng): Promise<string | null> {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&zoom=18&addressdetails=1&lat=${pos.lat}&lon=${pos.lng}`;
    const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, { timeoutMs: 6000 });
    if (!res.ok) return null;
    const data = (await res.json()) as { address?: Record<string, string | undefined> };
    const a = data.address ?? {};
    const street = [a.house_number, a.road || a.pedestrian || a.footway].filter(Boolean).join(' ');
    const area = a.neighbourhood || a.suburb || a.quarter || a.city_district;
    const city = a.city || a.town || a.village;
    const parts = [street, area, city].filter((x, i, arr) => x && arr.indexOf(x) === i);
    return parts.length ? parts.join(', ') : null;
  } catch {
    return null;
  }
}

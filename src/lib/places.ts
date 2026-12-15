import type { LatLng } from '../types';
import { cityCenter, fetchWithTimeout, haversineKm, isPointInCity, normalizeText } from './geo';

// Autocomplétion d'adresses niveau Yango : Photon (komoot, données
// OpenStreetMap, gratuit sans clé, conçu pour l'autocomplete) biaisé vers
// la ville choisie. Attribution OSM affichée dans l'interface.
export interface PlaceSuggestion {
  label: string;      // ligne principale (rue / lieu)
  detail: string;     // quartier, commune, ville
  point: LatLng;
}

const cache = new Map<string, PlaceSuggestion[]>();

interface PhotonProps {
  name?: string; street?: string; housenumber?: string;
  district?: string; city?: string; county?: string; state?: string;
  country?: string; countrycode?: string; type?: string;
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
  // sortir « Siporex » quand on tape « yopougon siporex » (le service
  // cartographique connaît le lieu, mais pas la phrase entière).
  const attempts: string[] = [q];
  if (words.length > 1) {
    attempts.push(words[words.length - 1]);
    attempts.push(`${words[words.length - 1]} ${words[0]}`);
    if (words.length > 2) attempts.push(words.slice(0, 2).join(' '));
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
        // Appartenance à la ville : nom de ville de la fiche, ou point
        // réellement dans la commune choisie.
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
        out.push({ label, detail: detailParts.join(', '), point });
        if (out.length >= 8) break;
      }
    } catch {
      // Service indisponible : on passe à l'essai suivant, jamais d'écran
      // vide sans explication (le message d'aide reste affiché).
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

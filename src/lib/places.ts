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
  // Biais fort vers la ville + contexte ville dans la requête : taper
  // « Yopougon » propose les rues/lieux de Yopougon, comme Yango.
  const url = 'https://photon.komoot.io/api/?limit=8&lang=fr'
    + `&lat=${center.lat}&lon=${center.lng}&location_bias_scale=0.6`
    + '&q=' + encodeURIComponent(`${q}, ${city}, Côte d'Ivoire`);
  try {
    const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, { signal, timeoutMs: 6000 });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      features?: { geometry?: { coordinates?: [number, number] }; properties?: PhotonProps }[];
    };
    const out: PlaceSuggestion[] = [];
    const seen = new Set<string>();
    for (const f of data.features ?? []) {
      const c = f.geometry?.coordinates;
      const p = f.properties ?? {};
      if (!c || (p.countrycode && p.countrycode.toUpperCase() !== 'CI')) continue;
      const point = { lat: c[1], lng: c[0] };
      if (!isPointInCity(point, city)) continue;
      const street = [p.housenumber, p.street].filter(Boolean).join(' ');
      const label = (p.name && p.name !== street ? p.name : street) || p.district || p.city || q;
      const detailParts = [street && label !== street ? street : '', p.district, p.city || city]
        .filter((x, i, a) => x && a.indexOf(x) === i);
      const dedupe = `${normalizeText(label)}|${point.lat.toFixed(4)},${point.lng.toFixed(4)}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push({ label, detail: detailParts.join(', '), point });
      if (out.length >= 7) break;
    }
    out.sort((a, b) => haversineKm(a.point, center) - haversineKm(b.point, center));
    if (cache.size > 200) cache.clear();
    cache.set(key, out);
    return out;
  } catch {
    return [];
  }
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

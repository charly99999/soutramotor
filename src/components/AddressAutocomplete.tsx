import { useEffect, useRef, useState } from 'react';
import {
  Loader2, MapPin, Clock, Cross, Fuel, Church, GraduationCap, UtensilsCrossed,
  Store, Landmark, Car, Building2, TreePine,
} from 'lucide-react';
import type { LatLng } from '../types';
import { searchPlaces, type PlaceSuggestion } from '../lib/places';
import { haversineKm } from '../lib/geo';
import { isShortMapsLink, parseSharedLocationText, type SharedLocation } from '../lib/shareLocation';

// Champ adresse avec suggestions comme Yango : taper « Yopougon » propose
// les quartiers, rues et lieux connus, avec le type de lieu, l'adresse
// complète et la distance. Coller un lien Google Maps / coordonnées est
// aussi reconnu et appliqué directement.
const RECENTS_KEY = 'soutra-recent-places';
const MAX_RECENTS = 5;

type Recent = { label: string; detail: string; point: LatLng; category?: string };

function loadRecents(): Recent[] {
  try {
    const raw = localStorage.getItem(RECENTS_KEY);
    const arr = raw ? JSON.parse(raw) as Recent[] : [];
    return Array.isArray(arr) ? arr.filter((r) => r && r.label && r.point).slice(0, MAX_RECENTS) : [];
  } catch { return []; }
}

function saveRecent(r: Recent) {
  try {
    const list = loadRecents().filter((x) => x.label !== r.label);
    list.unshift(r);
    localStorage.setItem(RECENTS_KEY, JSON.stringify(list.slice(0, MAX_RECENTS)));
  } catch { /* stockage plein : sans effet */ }
}

function categoryIcon(category?: string) {
  const c = (category ?? '').toLowerCase();
  if (c.includes('pharmacie') || c.includes('santé')) return Cross;
  if (c.includes('station')) return Fuel;
  if (c.includes('culte')) return Church;
  if (c.includes('école') || c.includes('université')) return GraduationCap;
  if (c.includes('restaurant') || c.includes('marché')) return UtensilsCrossed;
  if (c.includes('commerce') || c.includes('magasin') || c.includes('supermarché')) return Store;
  if (c.includes('sport') || c.includes('parking') || c.includes('gare') || c.includes('arrêt')) return Car;
  if (c.includes('banque') || c.includes('police')) return Landmark;
  if (c.includes('quartier') || c.includes('village')) return TreePine;
  if (c.includes('hôtel') || c.includes('tourisme')) return Building2;
  return MapPin;
}

function formatDistance(km: number): string {
  if (!Number.isFinite(km)) return '';
  if (km < 1) return `${Math.max(50, Math.round((km * 1000) / 50) * 50)} m`;
  return `${km.toFixed(1).replace('.', ',')} km`;
}

/** Surligne les mots tapés, comme Yango. */
function Highlighted({ text, query }: { text: string; query: string }) {
  const words = query.trim().split(/\s+/).filter((w) => w.length >= 2).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return <>{text}</>;
  const re = new RegExp(`(${words.join('|')})`, 'gi');
  const parts = text.split(re);
  return (
    <>
      {parts.map((p, i) => (i % 2 === 1
        ? <mark key={i} className="bg-orange-100 text-orange-700 rounded px-0.5">{p}</mark>
        : <span key={i}>{p}</span>))}
    </>
  );
}

export default function AddressAutocomplete({
  value, onChange, onSelect, onSharedLocation, city, placeholder, className, maxLength = 200, inputRef, origin,
}: {
  value: string;
  onChange: (v: string) => void;
  onSelect: (label: string, point: LatLng) => void;
  onSharedLocation?: (loc: SharedLocation) => void;
  city: string;
  placeholder: string;
  className: string;
  maxLength?: number;
  inputRef?: React.RefObject<HTMLInputElement>;
  /** Point de référence pour afficher la distance (départ, position GPS). */
  origin?: LatLng | null;
}) {
  const [suggestions, setSuggestions] = useState<PlaceSuggestion[]>([]);
  const [showRecents, setShowRecents] = useState(false);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState('');
  const timer = useRef<number | null>(null);
  const abort = useRef<AbortController | null>(null);
  const justSelected = useRef('');

  useEffect(() => () => { abort.current?.abort(); if (timer.current) clearTimeout(timer.current); }, []);

  const handleChange = (v: string) => {
    setNote('');
    setShowRecents(false);
    if (v.length > 12 && (v.includes('http') || v.includes('geo:') || /-?\d+\.\d{3,}\s*,\s*-?\d+\.\d{3,}/.test(v))) {
      const loc = parseSharedLocationText(v);
      if (loc) {
        if (timer.current) clearTimeout(timer.current);
        abort.current?.abort();
        setLoading(false);
        setOpen(false); setSuggestions([]);
        if (onSharedLocation) onSharedLocation(loc);
        else onSelect(loc.label ?? 'Localisation partagée', loc.point);
        return;
      }
      if (isShortMapsLink(v)) {
        setNote('Lien court Google Maps non lisible ici : ouvre-le dans Google Maps, puis partage la localisation ou copie les coordonnées. Tu peux aussi taper le quartier.');
      } else if (v.length > maxLength) {
        setNote('Ce texte collé ne contient pas de localisation lisible : tape le quartier ou colle un lien Google Maps complet.');
      }
    }
    onChange(v.slice(0, maxLength));
    if (timer.current) clearTimeout(timer.current);
    abort.current?.abort();
    if (v.trim().length < 3 || v.length > maxLength || v === justSelected.current) { setSuggestions([]); setOpen(false); setLoading(false); return; }
    setLoading(true);
    timer.current = window.setTimeout(() => {
      const ctrl = new AbortController();
      abort.current = ctrl;
      void searchPlaces(v, city, ctrl.signal).then((res) => {
        if (ctrl.signal.aborted) return;
        setLoading(false);
        setSuggestions(res);
        setOpen(res.length > 0);
        if (res.length === 0) {
          setNote('Aucune suggestion pour ce texte : vérifie l’orthographe, précise le quartier, ou touche la carte pour placer le point toi-même.');
        }
      });
    }, 250);
  };

  const pick = (s: PlaceSuggestion) => {
    const label = s.detail && !s.label.includes(s.detail.split(',')[0])
      ? `${s.label}, ${s.detail}` : s.label;
    justSelected.current = label.slice(0, maxLength);
    saveRecent({ label: s.label, detail: s.detail, point: s.point, category: s.category });
    if (timer.current) clearTimeout(timer.current);
    abort.current?.abort();
    setLoading(false);
    setNote('');
    setOpen(false); setSuggestions([]);
    onSelect(justSelected.current, s.point);
  };

  const onFocus = () => {
    if (suggestions.length) { setShowRecents(false); setOpen(true); return; }
    if (value.trim().length < 3) {
      const recents = loadRecents();
      if (recents.length) { setShowRecents(true); setOpen(true); }
    }
  };

  const rows: PlaceSuggestion[] = showRecents
    ? loadRecents().map((r) => ({ label: r.label, detail: r.detail, point: r.point, category: r.category }))
    : suggestions;

  return (
    <div className="relative">
      <input
        ref={inputRef}
        value={value} maxLength={2000}
        onChange={(e) => handleChange(e.target.value)}
        onFocus={onFocus}
        onBlur={() => window.setTimeout(() => setOpen(false), 200)}
        placeholder={placeholder}
        className={className}
        autoComplete="off"
      />
      {loading && <Loader2 className="w-4 h-4 animate-spin text-neutral-400 absolute right-3 top-3" />}
      {open && rows.length > 0 && (
        <div className="absolute z-30 left-0 right-0 mt-1 bg-white border border-neutral-200 rounded-2xl shadow-xl overflow-hidden">
          {showRecents && (
            <p className="px-3 py-2 text-[11px] font-black text-neutral-400 uppercase tracking-wide bg-neutral-50 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5" /> Récents
            </p>
          )}
          {rows.map((s, i) => {
            const Icon = showRecents ? Clock : categoryIcon(s.category);
            const km = origin ? haversineKm(origin, s.point) : null;
            return (
              <button key={i} type="button" onMouseDown={(e) => { e.preventDefault(); pick(s); }} onClick={() => pick(s)}
                className="w-full text-left px-3 py-3 hover:bg-orange-50 border-b border-neutral-100 last:border-0 flex gap-3 items-start">
                <span className="w-9 h-9 rounded-full bg-neutral-100 flex items-center justify-center shrink-0 mt-0.5">
                  <Icon className="w-4 h-4 text-neutral-600" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px] font-bold text-neutral-900 truncate">
                    <Highlighted text={s.label} query={showRecents ? '' : value} />
                  </span>
                  <span className="block text-[12px] text-neutral-500 leading-snug line-clamp-2">
                    {[s.category, s.detail].filter(Boolean).join(' · ')}
                  </span>
                </span>
                {km !== null && (
                  <span className="text-[12px] font-semibold text-neutral-500 shrink-0 mt-0.5">{formatDistance(km)}</span>
                )}
              </button>
            );
          })}
          <p className="px-3 py-1.5 text-[10px] text-neutral-400 bg-neutral-50">Adresses © OpenStreetMap</p>
        </div>
      )}
      {note && <p className="text-xs font-semibold text-amber-700 mt-1">{note}</p>}
    </div>
  );
}

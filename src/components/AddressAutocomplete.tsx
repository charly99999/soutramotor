import { useEffect, useRef, useState } from 'react';
import { Loader2, MapPin } from 'lucide-react';
import type { LatLng } from '../types';
import { searchPlaces, type PlaceSuggestion } from '../lib/places';
import { isShortMapsLink, parseSharedLocationText, type SharedLocation } from '../lib/shareLocation';

// Champ adresse avec suggestions comme Yango : taper « Yopougon » propose
// les rues/lieux, toucher une suggestion remplit adresse + point exact.
// Coller un lien Google Maps / coordonnées / lien SOUTRAMOTOR est aussi
// reconnu et appliqué directement.
export default function AddressAutocomplete({
  value, onChange, onSelect, onSharedLocation, city, placeholder, className, maxLength = 200, inputRef,
}: {
  value: string;
  onChange: (v: string) => void;
  onSelect: (label: string, point: LatLng) => void;
  onSharedLocation?: (loc: SharedLocation) => void;
  city: string;
  placeholder: string;
  className: string;
  maxLength?: number;
  /** Permet au parent de donner le focus au champ (repli si le GPS échoue :
   *  l'utilisateur tape son quartier, les suggestions prennent le relais). */
  inputRef?: React.RefObject<HTMLInputElement>;
}) {
  const [suggestions, setSuggestions] = useState<PlaceSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState('');
  const timer = useRef<number | null>(null);
  const abort = useRef<AbortController | null>(null);
  const justSelected = useRef('');

  useEffect(() => () => { abort.current?.abort(); if (timer.current) clearTimeout(timer.current); }, []);

  const handleChange = (v: string) => {
    setNote('');
    // Lien / coordonnées collés (même noyés dans un texte WhatsApp :
    // « 📍 Voici ma position : https://… ») : point exact appliqué.
    if (v.length > 12 && (v.includes('http') || v.includes('geo:') || /-?\d+\.\d{3,}\s*,\s*-?\d+\.\d{3,}/.test(v))) {
      const loc = parseSharedLocationText(v);
      if (loc) {
        // Annuler toute recherche en attente : elle rouvrirait la liste
        // de suggestions par-dessus le point déjà appliqué.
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
    // Le champ accepte un collage long (lien) sans le tronquer avant
    // analyse ; seule l'adresse retenue est bornée à maxLength.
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
          setNote('Aucune suggestion trouvée pour ce texte : vérifie l’orthographe, précise le quartier, ou touche la carte pour placer le point toi-même.');
        }
      });
    }, 300);
  };

  const pick = (s: PlaceSuggestion) => {
    const label = s.detail && !s.label.includes(s.detail.split(',')[0])
      ? `${s.label}, ${s.detail}` : s.label;
    justSelected.current = label.slice(0, maxLength);
    // Annuler la recherche en attente, sinon ses résultats rouvrent la
    // liste après le choix (bouton qui « ne fait rien » en apparence).
    if (timer.current) clearTimeout(timer.current);
    abort.current?.abort();
    setLoading(false);
    setNote('');
    setOpen(false); setSuggestions([]);
    onSelect(justSelected.current, s.point);
  };

  return (
    <div className="relative">
      <input
        ref={inputRef}
        value={value} maxLength={2000}
        onChange={(e) => handleChange(e.target.value)}
        onFocus={() => { if (suggestions.length) setOpen(true); }}
        onBlur={() => window.setTimeout(() => setOpen(false), 200)}
        placeholder={placeholder}
        className={className}
        autoComplete="off"
      />
      {loading && <Loader2 className="w-4 h-4 animate-spin text-neutral-400 absolute right-3 top-3" />}
      {open && suggestions.length > 0 && (
        <div className="absolute z-30 left-0 right-0 mt-1.5 bg-white border border-neutral-200/90 rounded-2xl shadow-xl overflow-hidden">
          {suggestions.map((s, i) => (
            <button key={i} type="button" onMouseDown={(e) => { e.preventDefault(); pick(s); }} onClick={() => pick(s)}
              className="w-full text-left px-3.5 py-2.5 hover:bg-peach/60 border-b border-neutral-100 last:border-0 flex gap-2.5 transition">
              <MapPin className="w-4 h-4 text-brand shrink-0 mt-0.5" />
              <span className="min-w-0">
                <span className="block text-sm font-bold text-ink truncate">{s.label}</span>
                {s.detail && <span className="block text-[11px] text-neutral-500 truncate">{s.detail}</span>}
              </span>
            </button>
          ))}
          <p className="px-3.5 py-1.5 text-[10px] text-neutral-400 bg-canvas">Adresses © OpenStreetMap</p>
        </div>
      )}
      {note && <p className="text-xs font-semibold text-amber-700 mt-1">{note}</p>}
    </div>
  );
}

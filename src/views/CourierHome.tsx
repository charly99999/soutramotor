import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BadgeCheck, Banknote, Bell, Camera, CheckCircle2, ChevronLeft, ChevronRight, Clock, FileBadge, Loader2, Map as MapIcon,
  Navigation, Pause, Play, Truck, Wallet, XCircle, Zap,
} from 'lucide-react';
import {
  useStore, cancellationRate, formatPrice, formatDate, formatDateTime, isSubscriptionActive,
  isStalePending, isThisMonth, isToday, isThisWeek, subscriptionOf,
} from '../store';
import type { Delivery, DeliveryOffer, LatLng } from '../types';
import { SUBSCRIPTION_PRICE } from '../types';
import { ABIDJAN_AREAS, CITIES } from '../data';
import { FALLBACK_URBAN_SPEED_KMH, haversineKm, isPickupInCourierZone, nearestArea, trafficCoefficient } from '../lib/geo';
import { routeOrder as dispatchRouteOrder } from '../lib/dispatch';
import type { DispatchStop } from '../lib/dispatch';
import MapView from '../components/MapView';
import {
  AccountSecurity, AddressLine, CourierVerificationBadge, EmptyState, RefreshButton,
  SpeedBadge, Stars, StatusBadge, SupportWhatsAppButton, withTimeout,
} from '../components/ui';
import { isPositionStale, positionAgeLabel } from '../store';
import { requireSupabase } from '../lib/supabase';
import { uploadCourierDocument } from '../lib/documents';
import { streetLabelForPoint } from '../lib/places';
import { buildShareLink } from '../lib/shareLocation';
import { formatAccuracy } from '../lib/geolocation';
import {
  currentPushPermission, enablePushNotifications, type PushStatus,
} from '../lib/push';
import {
  arreterSonnerieOffre, demarrerSonnerieOffre, installerReveilAudio, reveillerAudio,
} from '../lib/notifSonore';
import NotificationCenter from '../components/NotificationCenter';

// ─── Inscription livreur ──────────────────────────────────────────────────────

export function fileToDataUrl(file: File, cb: (url: string) => void, onError?: (msg: string) => void) {
  if (!file.type.startsWith('image/')) {
    onError?.('Choisis une image (photo de ton visage ou de ta pièce).');
    return;
  }
  if (file.size > 8 * 1024 * 1024) {
    onError?.('Image trop lourde (8 Mo maximum) : reprends la photo en qualité normale puis réessaie.');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const raw = String(reader.result);
    // Compression avant envoi : une photo de téléphone brute (plusieurs Mo,
    // ×3 images en base64) faisait échouer l'enregistrement sur mobile.
    // Redimensionnée à 1600 px max, JPEG 0,85 : lisible, ~200-500 Ko.
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
        if (scale >= 1 && raw.length < 900_000) { cb(raw); return; }
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        if (!ctx) { cb(raw); return; }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        cb(canvas.toDataURL('image/jpeg', 0.85));
      } catch { cb(raw); }
    };
    img.onerror = () => cb(raw);
    img.src = raw;
  };
  reader.onerror = () => onError?.('La photo n’a pas pu être lue : réessaie.');
  reader.readAsDataURL(file);
}

/** Photo de profil carrée 320 px, compressée pour être affichée au client. */
async function fileToCourierAvatarDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('Choisis une image.');
  if (file.size > 8 * 1024 * 1024) throw new Error('Image trop lourde (8 Mo maximum).');
  const raw = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Lecture de l’image impossible.'));
    reader.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Image illisible. Choisis une autre photo.'));
    image.src = raw;
  });
  const size = 320;
  const canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Retouche image indisponible sur ce téléphone.');
  const side = Math.min(img.naturalWidth, img.naturalHeight);
  ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
  const out = canvas.toDataURL('image/jpeg', 0.82);
  if (out.length > 400000) throw new Error('Photo trop lourde après compression. Choisis une autre image.');
  return out;
}

/** Divulgation avant envoi des documents (transparence IA). */
export function GeminiDisclosure() {
  return (
    <p className="text-[11px] text-neutral-500 bg-blue-50 border border-blue-200 rounded-xl px-3 py-2 leading-relaxed">
      Avant l’envoi, votre photo et votre pièce d’identité (recto et verso) sont transmises à un prestataire technique de vérification d’identité, uniquement pour une comparaison automatique. En cas de doute, l’administration SOUTRAMOTOR tranche. La vérification est automatique dès l’envoi.
    </p>
  );
}

export function CourierRegister() {
  const { currentProfile, registerCourier } = useStore();
  const [name, setName] = useState(currentProfile?.name ?? '');
  const [phone, setPhone] = useState(currentProfile?.phone ?? '');
  const [plate, setPlate] = useState('');
  const [city, setCity] = useState('Abidjan');
  const [zone, setZone] = useState('Cocody');
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [idCardUrl, setIdCardUrl] = useState<string | null>(null);
  const [idCardBackUrl, setIdCardBackUrl] = useState<string | null>(null);
  const [sponsorCode, setSponsorCode] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const photoRef = useRef<HTMLInputElement>(null);
  const idRef = useRef<HTMLInputElement>(null);
  const idBackRef = useRef<HTMLInputElement>(null);

  const zones = city === 'Abidjan' ? ABIDJAN_AREAS : ['Centre-ville', 'Commerce', 'Gare', 'Université', 'Périphérie'];

  const submit = async () => {
    if (saving) return;
    if (!name.trim()) return setError('Ton nom complet est obligatoire.');
    if (!phone.trim()) return setError('Ton numéro de téléphone est obligatoire.');
    if (!plate.trim()) return setError('L’immatriculation de la moto est obligatoire.');
    if (plate.trim().length < 4) return setError('Vérifie l’immatriculation de ta moto : elle semble incomplète.');
    // Sécurité (décision Marc, 12 déc. 2026) : aucun livreur anonyme —
    // photo ET pièce d'identité obligatoires avant de pouvoir rouler.
    if (!photoUrl) return setError('Ta photo est obligatoire : ajoute une photo de ton visage pour continuer.');
    if (!idCardUrl) return setError('Le RECTO de ta pièce d’identité est obligatoire : ajoute une photo du recto (CNI, permis…) pour continuer.');
    if (!idCardBackUrl) return setError('Le VERSO de ta pièce d’identité est obligatoire : retourne ta pièce et ajoute une photo du verso pour continuer.');
    setError(''); setNotice('');
    setSaving(true);
    try {
      // Les photos partent d'abord dans l'espace privé : la base ne reçoit
      // qu'un lien signé. Si l'envoi échoue, on garde l'image locale pour que
      // l'inscription reste possible.
      setNotice('Envoi des photos…');
      const [photoStored, idCardStored, idCardBackStored] = await Promise.all([
        uploadCourierDocument(photoUrl, 'photo'),
        uploadCourierDocument(idCardUrl, 'cnie-recto'),
        uploadCourierDocument(idCardBackUrl, 'cnie-verso'),
      ]);
      const result = await registerCourier({
        name, phone, plate: plate.toUpperCase(), city, zone,
        photoUrl: photoStored ?? photoUrl,
        idCardUrl: idCardStored ?? idCardUrl,
        idCardBackUrl: idCardBackStored ?? idCardBackUrl,
        referralCode: sponsorCode.trim() || undefined,
      });
      if (result.status === 'error') setError(result.message ?? 'L’enregistrement a échoué. Réessaie.');
      else if (result.message) setNotice(result.message);
    } catch {
      setError('L’enregistrement a échoué (problème de connexion). Réessayez.');
    } finally {
      setSaving(false);
    }
  };

  const inputCls =
    'w-full border border-neutral-200 rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink placeholder:font-normal focus:border-brand focus:ring-2 focus:ring-brand/15 text-sm bg-canvas transition';

  return (
    <div className="bg-white border border-neutral-200/80 rounded-3xl p-5 shadow-card">
      <h2 className="font-display text-xl font-extrabold text-ink">Devenir livreur SOUTRAMOTOR</h2>
      <p className="text-sm text-neutral-500 mt-1">
        Abonnement unique : <b className="text-brand">{formatPrice(SUBSCRIPTION_PRICE)} / mois</b> — 0 % de commission,
        tu gardes 100 % du prix de tes livraisons.
      </p>

      <div className="space-y-3 mt-5">
        <input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Nom complet (80 caractères max)" className={inputCls} />
        <input value={phone} maxLength={20} onChange={(e) => setPhone(e.target.value)} placeholder="Téléphone (WhatsApp)" inputMode="tel" className={inputCls} />
        <p className="text-[11px] text-neutral-400 -mt-1.5">Ton nom sera enregistré tel quel et comparé à ta pièce d’identité. Ton numéro de téléphone est l’identifiant de ton compte : il ne peut pas être changé ici.</p>
        <input value={plate} maxLength={20} onChange={(e) => setPlate(e.target.value)} placeholder="Immatriculation moto (ex. CI-ABJ-4521-KT)" className={inputCls} />
        <div className="grid grid-cols-2 gap-3">
          <select value={city} onChange={(e) => {
            const next = e.target.value;
            setCity(next);
            setZone(next === 'Abidjan' ? ABIDJAN_AREAS[0] : 'Centre-ville');
          }} className={inputCls}>
            {CITIES.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
          </select>
          <select value={zone} onChange={(e) => setZone(e.target.value)} className={inputCls}>
            {zones.map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <button
            onClick={() => photoRef.current?.click()}
            className="bg-canvas border-2 border-dashed border-neutral-300 rounded-2xl py-4 flex flex-col items-center gap-1.5 text-neutral-500 hover:border-brand transition"
          >
            {photoUrl ? (
              <img src={photoUrl} alt="Ta photo" className="w-14 h-14 rounded-full object-cover" />
            ) : (
              <Camera className="w-6 h-6" />
            )}
            <span className="text-xs font-bold">{photoUrl ? 'Photo ajoutée ✓' : 'Ta photo (obligatoire)'}</span>
          </button>
          <button
            onClick={() => idRef.current?.click()}
            className="bg-canvas border-2 border-dashed border-neutral-300 rounded-2xl py-4 flex flex-col items-center gap-1.5 text-neutral-500 hover:border-brand transition"
          >
            {idCardUrl ? (
              <img src={idCardUrl} alt="Pièce d'identité" className="w-14 h-14 rounded-xl object-cover" />
            ) : (
              <FileBadge className="w-6 h-6" />
            )}
            <span className="text-xs font-bold">{idCardUrl ? 'Recto ajouté ✓' : 'Pièce RECTO (obligatoire)'}</span>
          </button>
          <button
            onClick={() => idBackRef.current?.click()}
            className="bg-canvas border-2 border-dashed border-neutral-300 rounded-2xl py-4 flex flex-col items-center gap-1.5 text-neutral-500 col-span-2 hover:border-brand transition"
          >
            {idCardBackUrl ? (
              <img src={idCardBackUrl} alt="Verso de la pièce d'identité" className="w-14 h-14 rounded-xl object-cover" />
            ) : (
              <FileBadge className="w-6 h-6" />
            )}
            <span className="text-xs font-bold">{idCardBackUrl ? 'Verso ajouté ✓' : 'Pièce VERSO (obligatoire) — retourne ta pièce'}</span>
          </button>
          <input ref={photoRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) fileToDataUrl(f, setPhotoUrl, setError); }} />
          <input ref={idRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) fileToDataUrl(f, setIdCardUrl, setError); }} />
          <input ref={idBackRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) fileToDataUrl(f, setIdCardBackUrl, setError); }} />
        </div>
        <GeminiDisclosure />

        <input
          value={sponsorCode} maxLength={40}
          onChange={(e) => setSponsorCode(e.target.value.toUpperCase())}
          placeholder="Code parrain d’un autre livreur (optionnel)"
          className={inputCls}
        />
        <p className="text-[11px] text-neutral-400 -mt-1.5">
          Un livreur t’a invité ? Son code lui offrira 7 jours d’abonnement quand tu activeras le tien.
        </p>
      </div>

      {notice && <p className="text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-2xl px-3.5 py-2.5 text-sm font-semibold mt-3">{notice}</p>}
      {error && <p className="text-red-600 text-sm font-medium mt-3">{error}</p>}
      <button onClick={() => void submit()} disabled={saving} className="w-full mt-5 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-bold py-3.5 rounded-full shadow-sm transition">
        {saving ? 'Enregistrement et vérification automatique en cours…' : 'Créer mon compte livreur'}
      </button>
    </div>
  );
}

// ─── Compléter le dossier (comptes existants sans photo/pièce) ───────────────
// Depuis le 12 déc. 2026, photo + pièce d'identité sont obligatoires pour
// rouler. Les livreurs déjà inscrits sans documents voient ce parcours de
// complétion et ne peuvent pas passer en ligne tant qu'il n'est pas terminé.

function CompleteCourierDocs() {
  const { currentCourier, registerCourier } = useStore();
  const [name, setName] = useState(currentCourier?.name ?? '');
  const [plate, setPlate] = useState(currentCourier?.plate ?? '');
  const [city, setCity] = useState(currentCourier?.city || 'Abidjan');
  const [zone, setZone] = useState(currentCourier?.zone || 'Cocody');
  const [notice, setNotice] = useState('');
  const [photoUrl, setPhotoUrl] = useState<string | null>(currentCourier?.photoUrl ?? null);
  const [idCardUrl, setIdCardUrl] = useState<string | null>(currentCourier?.idCardUrl ?? null);
  const [idCardBackUrl, setIdCardBackUrl] = useState<string | null>(currentCourier?.idCardBackUrl ?? null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const photoRef = useRef<HTMLInputElement>(null);
  const idRef = useRef<HTMLInputElement>(null);
  const idBackRef = useRef<HTMLInputElement>(null);
  if (!currentCourier) return null;

  const submit = async () => {
    if (saving) return;
    if (!photoUrl) return setError('Ta photo est obligatoire : ajoute une photo de ton visage.');
    if (!idCardUrl) return setError('Le RECTO de ta pièce d’identité est obligatoire : ajoute une photo du recto (CNI, permis…).');
    if (!idCardBackUrl) return setError('Le VERSO de ta pièce d’identité est obligatoire : retourne ta pièce et ajoute une photo du verso.');
    if (name.trim().length < 2) return setError('Ton nom complet est obligatoire (il sera comparé à ta pièce).');
    if (!plate.trim() || plate.trim().length < 4) return setError('L’immatriculation de ta moto est obligatoire (profil sans plaque = dossier incomplet).');
    if (!city.trim() || !zone.trim()) return setError('Ville et zone d’activité sont obligatoires.');
    setError(''); setNotice('');
    setSaving(true);
    try {
      const result = await registerCourier({
        name: name.trim(), phone: currentCourier.phone, plate: plate.trim().toUpperCase(),
        city, zone, photoUrl, idCardUrl, idCardBackUrl,
      });
      if (result.status === 'error') setError(result.message ?? 'L’enregistrement a échoué. Réessaie.');
      else if (result.message) setNotice(result.message);
    } catch {
      setError('L’enregistrement a échoué (problème de connexion). Réessayez.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-3 rounded-3xl p-4 bg-red-50 border border-red-200 shadow-card">
      <p className="font-display font-extrabold text-red-800 text-sm">🪪 Dossier incomplet — {currentCourier.plate ? 'photo et pièce d’identité recto + verso obligatoires' : 'plaque, photo et pièce d’identité recto + verso obligatoires'}</p>
      <div className="space-y-2 mt-3">
        <input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Nom complet (comme sur ta pièce)"
          className="w-full border border-red-200 rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink text-sm bg-white" />
        <input value={plate} maxLength={20} onChange={(e) => setPlate(e.target.value.toUpperCase())} placeholder="Immatriculation moto (obligatoire)"
          className="w-full border border-red-200 rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink text-sm bg-white" />
        <div className="grid grid-cols-2 gap-2">
          <select value={city} onChange={(e) => { setCity(e.target.value); setZone(e.target.value === 'Abidjan' ? ABIDJAN_AREAS[0] : 'Centre-ville'); }}
            className="w-full border border-red-200 rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink text-sm bg-white">
            {CITIES.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
          </select>
          <select value={zone} onChange={(e) => setZone(e.target.value)}
            className="w-full border border-red-200 rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink text-sm bg-white">
            {(city === 'Abidjan' ? ABIDJAN_AREAS : ['Centre-ville', 'Commerce', 'Gare', 'Université', 'Périphérie']).map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
        </div>
      </div>
      <p className="text-xs text-red-700 mt-1.5 leading-relaxed">
        Pour la sécurité des clients, aucun livreur SOUTRAMOTOR n’est anonyme.
        Ajoute ta photo et ta pièce d’identité : tu pourras ensuite passer en ligne et recevoir des courses.
      </p>
      <div className="grid grid-cols-2 gap-3 mt-3">
        <button onClick={() => photoRef.current?.click()} className="bg-white border-2 border-dashed border-red-300 rounded-2xl py-4 flex flex-col items-center gap-1.5 text-neutral-600">
          {photoUrl ? <img src={photoUrl} alt="Ta photo" className="w-14 h-14 rounded-full object-cover" /> : <Camera className="w-6 h-6" />}
          <span className="text-xs font-bold">{photoUrl ? 'Photo ajoutée ✓' : 'Ta photo (obligatoire)'}</span>
        </button>
        <button onClick={() => idRef.current?.click()} className="bg-white border-2 border-dashed border-red-300 rounded-2xl py-4 flex flex-col items-center gap-1.5 text-neutral-600">
          {idCardUrl ? <img src={idCardUrl} alt="Pièce d'identité" className="w-14 h-14 rounded-xl object-cover" /> : <FileBadge className="w-6 h-6" />}
          <span className="text-xs font-bold">{idCardUrl ? 'Recto ajouté ✓' : 'Pièce RECTO (obligatoire)'}</span>
        </button>
        <button onClick={() => idBackRef.current?.click()} className="bg-white border-2 border-dashed border-red-300 rounded-2xl py-4 flex flex-col items-center gap-1.5 text-neutral-600 col-span-2">
          {idCardBackUrl ? <img src={idCardBackUrl} alt="Verso de la pièce d'identité" className="w-14 h-14 rounded-xl object-cover" /> : <FileBadge className="w-6 h-6" />}
          <span className="text-xs font-bold">{idCardBackUrl ? 'Verso ajouté ✓' : 'Pièce VERSO (obligatoire) — retourne ta pièce'}</span>
        </button>
        <input ref={photoRef} type="file" accept="image/*" className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) fileToDataUrl(f, setPhotoUrl, setError); }} />
        <input ref={idRef} type="file" accept="image/*" className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) fileToDataUrl(f, setIdCardUrl, setError); }} />
        <input ref={idBackRef} type="file" accept="image/*" className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) fileToDataUrl(f, setIdCardBackUrl, setError); }} />
      </div>
      <div className="mt-3"><GeminiDisclosure /></div>
      {notice && <p className="text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-2xl px-3.5 py-2.5 text-sm font-semibold mt-3">{notice}</p>}
      {error && <p className="text-red-600 text-sm font-medium mt-3">{error}</p>}
      <button onClick={() => void submit()} disabled={saving} className="w-full mt-3 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-bold py-3 rounded-full transition">
        {saving ? 'Enregistrement et vérification automatique en cours…' : 'Valider mon dossier'}
      </button>
    </div>
  );
}


// ─── Dispatch par vagues : offres prioritaires ────────────────────────────────
// Les demandes sont proposées d'abord aux livreurs en ligne les plus
// proches, par vagues de 30 s, refus gratuit. La liste « Demandes » ne
// contient plus que le secours (dispatchOpen) : les demandes en vagues
// n'y sont pas listées comme libres.

function formatKm(km: number): string {
  return km < 1
    ? `${Math.round(km * 1000)} m`
    : `${km.toFixed(1).replace('.', ',')} km`;
}

/** Sonnerie de course (Yango / inDrive) + vibration, à l'arrivée d'une offre. */
function playOfferAlert() {
  try {
    navigator.vibrate?.([200, 100, 200]);
  } catch {
    /* vibration non supportée : la sonnerie suffit */
  }
  // Sonnerie longue et forte, en boucle, jusqu'à acceptation, refus ou
  // expiration : un simple bip restait inaudible sur une moto.
  reveillerAudio();
  demarrerSonnerieOffre();
}

interface RouteStop {
  delivery: Delivery;
  kind: 'pickup' | 'dropoff';
  label: string;
  point: LatLng;
}

/**
 * Ordre des points des courses actives (≤ 2, regroupées même direction) :
 * routeOrder de lib/dispatch (même critère que le SQL : pire retard
 * minimisé, retrait avant livraison). Sans position GPS du livreur, on
 * part du premier point restant — l'ordre reste valide, juste moins fin.
 */
function orderedStops(active: Delivery[], from: LatLng | null): RouteStop[] {
  const stops: RouteStop[] = [];
  for (const d of active) {
    if (d.status === 'acceptee') {
      stops.push({ delivery: d, kind: 'pickup', label: d.pickupLabel, point: d.pickup });
    }
    if (['acceptee', 'recuperee', 'en_route'].includes(d.status)) {
      stops.push({ delivery: d, kind: 'dropoff', label: d.dropoffLabel, point: d.dropoff });
    }
  }
  if (!stops.length) return [];
  const byId = new Map(stops.map((stop) => [`${stop.delivery.id}:${stop.kind}`, stop]));
  const dispatchStops: DispatchStop[] = stops.map((stop) => ({
    id: `${stop.delivery.id}:${stop.kind}`,
    courseId: stop.delivery.id,
    kind: stop.kind,
    point: stop.point,
  }));
  const start = from ?? stops[0].point;
  return dispatchRouteOrder(start, dispatchStops)
    .map((ds) => byId.get(ds.id))
    .filter((stop): stop is RouteStop => Boolean(stop));
}

/** Carte d'offre prioritaire : tout ce qu'il faut pour décider en 30 s. */
function OfferCard({
  offer,
  delivery,
  nowMs,
  busy,
  activeRuns,
  courierPosition,
  onAccept,
  onRefuse,
}: {
  offer: DeliveryOffer;
  delivery: Delivery | undefined;
  nowMs: number;
  busy: boolean;
  activeRuns: Delivery[];
  courierPosition: LatLng | null;
  onAccept: () => void;
  onRefuse: () => void;
}) {
  const secondsLeft = Math.max(0, Math.ceil((new Date(offer.expiresAt).getTime() - nowMs) / 1000));
  const totalSec = Math.max(
    1,
    Math.round((new Date(offer.expiresAt).getTime() - new Date(offer.offeredAt).getTime()) / 1000) || 30,
  );
  const pct = Math.min(100, Math.max(0, (secondsLeft / totalSec) * 100));
  // Distance retrait → livraison à vol d'oiseau (haversine), étiquetée comme telle.
  const tripKm = delivery ? haversineKm(delivery.pickup, delivery.dropoff) : null;
  // Durée estimée honnête : distance routière estimée (vol d'oiseau × 1,35)
  // à 25 km/h, allongée par le coefficient d'heure de pointe d'Abidjan.
  const etaMin = tripKm !== null
    ? Math.max(1, Math.round(((tripKm * 1.35) / FALLBACK_URBAN_SPEED_KMH) * 60 * trafficCoefficient()))
    : null;
  // ETA en 2 segments (M14) : toi → retrait, puis retrait → livraison.
  const toPickupMin = offer.distanceKm !== null
    ? Math.max(1, Math.round(((offer.distanceKm * 1.35) / FALLBACK_URBAN_SPEED_KMH) * 60 * trafficCoefficient()))
    : null;
  const totalEtaMin = toPickupMin !== null && etaMin !== null ? toPickupMin + etaMin : null;
  const multiOrder = delivery && activeRuns.length > 0
    ? orderedStops([...activeRuns, delivery], courierPosition)
    : [];
  return (
    <div className="bg-ink border-2 border-brand rounded-3xl p-5 shadow-dock">
      <div className="flex items-center justify-between gap-2">
        <span className="text-white font-display font-extrabold text-sm">🏍️ Nouvelle course pour toi</span>
        {delivery ? <SpeedBadge speed={delivery.speed} /> : (
          <span className="text-[11px] font-black bg-brand text-white px-2.5 py-0.5 rounded-full">OFFRE</span>
        )}
      </div>

      {/* Compte à rebours réel de l'offre (30 s par vague) */}
      <div className="mt-3">
        <div className="flex items-center justify-between text-xs font-bold">
          <span className="text-neutral-300">Temps pour répondre</span>
          <span className={`tabular-nums ${secondsLeft <= 10 ? 'text-red-400 font-black text-base' : 'text-white font-black text-base'}`}>
            {secondsLeft} s
          </span>
        </div>
        <div className="h-2 bg-neutral-800 rounded-full mt-1 overflow-hidden">
          <div
            className={`h-full rounded-full transition-[width] duration-500 ${secondsLeft <= 10 ? 'bg-red-500' : 'bg-brand'}`}
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>

      {delivery ? (
        <>
          <div className="mt-3 flex items-end justify-between gap-2">
            <div>
              <div className="font-display text-3xl font-extrabold text-white tabular-nums">{formatPrice(delivery.price)}</div>
              <div className="text-xs font-bold text-emerald-400">100 % pour toi — 0 % de commission</div>
            </div>
            {delivery.speed === 'urgent' && (
              <span className="text-[11px] font-bold text-red-300 text-right leading-tight">
                Livreur dédié,<br />jamais regroupée
              </span>
            )}
          </div>
          <div className="bg-white rounded-2xl p-3.5 mt-3 space-y-2">
            <AddressLine icon="pickup" label={delivery.pickupLabel} />
            <AddressLine icon="dropoff" label={delivery.dropoffLabel} />
            <p className="text-xs text-neutral-500 pt-1 border-t border-neutral-100">📦 {delivery.parcelDescription}</p>
            {delivery.parcelPhotoUrl && (
              <img src={delivery.parcelPhotoUrl} alt="Photo du colis" className="w-full h-28 rounded-xl object-cover border border-neutral-200" />
            )}
          </div>
          <div className="flex flex-wrap gap-1.5 mt-3">
            <span className="text-[11px] font-bold bg-neutral-800 text-neutral-200 px-2.5 py-1 rounded-full">
              {offer.distanceKm !== null
                ? `📍 Retrait à ~${formatKm(offer.distanceKm)} de toi`
                : '📍 Distance jusqu’au retrait : inconnue — GPS'}
            </span>
            {tripKm !== null && (
              <span className="text-[11px] font-bold bg-neutral-800 text-neutral-200 px-2.5 py-1 rounded-full">
                🛣️ Livraison : ~{formatKm(tripKm)} à vol d’oiseau
              </span>
            )}
            {toPickupMin !== null && (
              <span className="text-[11px] font-bold bg-neutral-800 text-neutral-200 px-2.5 py-1 rounded-full">
                ⏱️ Jusqu’au retrait : ~{toPickupMin} min (estimation)
              </span>
            )}
            {etaMin !== null && (
              <span className="text-[11px] font-bold bg-neutral-800 text-neutral-200 px-2.5 py-1 rounded-full">
                ⏱️ Puis livraison : ~{etaMin} min (estimation)
              </span>
            )}
            {totalEtaMin !== null && (
              <span className="text-[11px] font-bold bg-brand text-white px-2.5 py-1 rounded-full">
                Total estimé : ~{totalEtaMin} min
              </span>
            )}
          </div>
          {activeRuns.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3 mt-3">
              <p className="text-xs font-black text-amber-900">
                ⚠️ Tu as déjà {activeRuns.length} course{activeRuns.length > 1 ? 's' : ''} en cours
                {delivery.speed === 'urgent' ? ' — une course URGENT doit être faite seule, le serveur refusera ce regroupement.' : ' : ce colis serait regroupé avec la course en cours.'}
              </p>
              {multiOrder.length > 0 && (
                <ol className="mt-2 space-y-1">
                  {multiOrder.map((stop, i) => (
                    <li key={`${stop.delivery.id}-${stop.kind}`} className="text-xs text-amber-900">
                      <b>{i + 1}.</b> {stop.kind === 'pickup' ? '📦 Retrait' : '📍 Livraison'} — {stop.label}
                      {stop.delivery.id === delivery.id ? ' (nouvelle course)' : ' (course en cours)'}
                    </li>
                  ))}
                </ol>
              )}
              <p className="text-[11px] text-amber-800 mt-1.5">Ordre conseillé des points avant acceptation (retrait avant livraison pour chaque colis).</p>
            </div>
          )}
        </>
      ) : (
        <p className="text-sm text-neutral-300 mt-3">
          Détails de la course en cours de chargement… N’accepte pas à l’aveugle :
          le bouton « Accepter » s’activera dès que le prix et les adresses seront affichés.
          Tu peux refuser tout de suite, c’est gratuit.
        </p>
      )}

      <div className="grid grid-cols-2 gap-2.5 mt-4">
        <button
          onClick={onRefuse}
          disabled={busy}
          className="py-3.5 rounded-full bg-neutral-800 disabled:opacity-50 text-white font-bold text-sm"
        >
          Refuser
        </button>
        <button
          onClick={onAccept}
          disabled={busy || secondsLeft === 0 || !delivery}
          className="py-3.5 rounded-full bg-brand disabled:bg-neutral-600 text-white font-bold text-sm"
        >
          {busy ? 'Patiente…' : '✅ Accepter'}
        </button>
      </div>
      <p className="text-[11px] text-neutral-400 text-center mt-2">
        Refus gratuit : aucun impact sur ton compte ni sur tes prochaines offres.
        Sans réponse, l’offre passe au livreur suivant.
      </p>
    </div>
  );
}

// ─── Espace livreur ───────────────────────────────────────────────────────────

type Tab = 'demandes' | 'courses' | 'gains' | 'stats' | 'abonnement' | 'profil' | 'notifications';

// ── Auto-IA : décision selon l'ÉTAT SERVEUR uniquement (M3) ────────────────
// Aucun localStorage : en_attente = vérification automatique à lancer ;
// a_renvoyer = documents à renvoyer par le livreur (la vérification repart
// dès l'envoi via registerCourier), on ne re-soumet pas le même dossier.
// Verrou promesse unique + timeout dans le store (C-3).


// ─── Alertes push : autorisation + état honnête ────────────────────────────
// Sans autorisation, aucune alerte téléphone verrouillé : on le dit et on
// propose l'activation en un geste. GPS actif ≠ notifications actives.
function PushAlertBanner({ online }: { online: boolean }) {
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const permission = status?.permission ?? currentPushPermission();
  if (permission === 'granted' && status?.registered !== false && !status?.message) {
    return null;
  }
  const enable = async () => {
    setBusy(true);
    try { setStatus(await enablePushNotifications()); }
    finally { setBusy(false); }
  };
  return (
    <div className={`rounded-3xl px-4 py-3.5 mt-3 border shadow-sm ${
      permission === 'denied'
        ? 'bg-red-50 border-red-200 text-red-900'
        : 'bg-peach border-peach-border text-ink'}`}>
      <p className="text-sm font-extrabold">
        {permission === 'denied'
          ? '🔕 Alertes de courses désactivées sur ce téléphone'
          : permission === 'not_configured'
            ? '🔔 Alertes push en cours de configuration'
            : '🔔 Active les alertes de nouvelles courses'}
      </p>
      <p className="text-xs leading-relaxed mt-1">
        {status?.message ?? (permission === 'denied'
          ? 'Sans autorisation, tu ne seras pas alerté téléphone verrouillé ou application fermée : tu risques de manquer les courses. Active les notifications SOUTRAMOTOR dans les réglages du téléphone, puis reviens ici.'
          : permission === 'not_configured'
            ? 'Le serveur d’alertes Firebase n’est pas encore branché : garde l’application ouverte quand tu es en ligne, les offres arrivent ici en 5 secondes.'
            : `Nouvelle course proche de toi = sonnerie + vibration + fenêtre d’acceptation 30 secondes, même écran verrouillé${online ? '' : ' (quand tu seras en ligne)'}.`)}
      </p>
      {permission !== 'not_configured' && permission !== 'unsupported' && (
        <button
          onClick={() => void enable()}
          disabled={busy}
          className="mt-2.5 bg-brand hover:bg-brand-dark text-white text-xs font-bold px-4 py-2 rounded-full disabled:opacity-50 transition"
        >
          {busy ? 'Activation…' : permission === 'denied' ? 'Réessayer l’activation' : 'Activer les alertes'}
        </button>
      )}
    </div>
  );
}

export default function CourierHome({ openDelivery }: { openDelivery: (d: Delivery) => void }) {
  const store = useStore();
  const { state, currentCourier } = store;
  const [tab, setTab] = useState<Tab>('demandes');
  // Vrai quand on revient de la page de paiement SasPay (?saspay=retour) :
  // l'écran Abonnement affiche alors un bandeau « activation en cours »
  // puis la confirmation dès que le webhook a activé l'abonnement.
  const [saspayReturn, setSaspayReturn] = useState(false);
  // Acceptation d'une demande : course en cours + message d'échec visible
  // (avant, un échec — course déjà prise, abonnement inactif — ne disait
  // rien au livreur, qui croyait à un bug de l'application).
  const [acceptingId, setAcceptingId] = useState<string | null>(null);
  const [acceptError, setAcceptError] = useState('');
  const [onlineError, setOnlineError] = useState('');
  const [onlineBusy, setOnlineBusy] = useState(false);
  // Panneau « Ma position GPS » (clic sur le bouton) : à quoi ça sert,
  // état vrai, détail + actions (recentrer, relancer, partager).
  const [gpsPanelOpen, setGpsPanelOpen] = useState(false);
  const [gpsStreet, setGpsStreet] = useState<string | null>(null);
  const [gpsStreetBusy, setGpsStreetBusy] = useState(false);
  const [gpsShareNote, setGpsShareNote] = useState('');
  const [mapFocus, setMapFocus] = useState<{ pos: LatLng; nonce: number } | null>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  // Onglet actif toujours visible dans la barre défilante.
  useEffect(() => {
    tabsRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  }, [tab]);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMsg, setAiMsg] = useState('');
  const aiAutoTriedRef = useRef<string | null>(null);
  // Offres de dispatch (vagues de 30 s) : polling 5 s quand en ligne.
  const [offers, setOffers] = useState<DeliveryOffer[]>([]);
  const [offerBusyId, setOfferBusyId] = useState<string | null>(null);
  const [dismissedOfferKey, setDismissedOfferKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  // Horloge d'âge GPS : réévalue « en direct / périmée » toutes les 15 s,
  // sinon un écran resté ouvert afficherait « il y a 5 s » indéfiniment.
  const [, setGpsTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setGpsTick((t) => t + 1), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  const seenOffersRef = useRef<Map<string, string>>(new Map());
  const offersSeqRef = useRef(0);
  const stateRefForOffers = useRef<Delivery[]>([]);
  stateRefForOffers.current = state.deliveries;
  const gpsStatus = (store as unknown as Record<string, unknown>).gpsStatus as string | undefined;
  const gpsError = (store as unknown as Record<string, unknown>).gpsError as string | null | undefined;

  // Retour depuis une page de paiement hébergée : Paystack ajoutait
  // ?reference=… (et trxref=…) à l'URL, SasPay revient sur
  // ?saspay=retour (return_url). On ouvre l'onglet Abonnement, on
  // nettoie l'URL, et on rafraîchit les données plusieurs fois — c'est le
  // webhook qui active l'abonnement, parfois quelques secondes après le
  // retour du livreur (le temps réel prend ensuite le relais).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.get('reference') && !params.get('trxref') && !params.get('saspay')) return;
    setTab('abonnement');
    const fromSaspay = Boolean(params.get('saspay'));
    if (fromSaspay) {
      setSaspayReturn(true);
      const begin = (store as unknown as Record<string, unknown>).beginPaymentReturnCheck as (() => void) | undefined;
      begin?.call(store);
    }
    window.history.replaceState({}, '', window.location.pathname);
    // Retour SasPay : on relit l'état toutes les ~5 s pendant ~1 minute,
    // le temps que le webhook active l'abonnement (le bandeau du panneau
    // Abonnement passe alors en confirmation de succès).
    const delays = fromSaspay
      ? Array.from({ length: 19 }, (_, i) => i * 5000) // 0 → 90 s maximum
      : [0, 2500, 6000, 12000];
    const timers = delays.map((delay) =>
      window.setTimeout(() => {
        void store.refreshData();
      }, delay),
    );
    return () => timers.forEach((t) => window.clearTimeout(t));
    // Au montage uniquement : `store` est stable pour cette vérification.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Offres de dispatch : rafraîchies toutes les 5 s quand le livreur
  // est en ligne (abonnement actif). Son + vibration uniquement à
  // l'arrivée d'une NOUVELLE offre, jamais en boucle. Intervalle nettoyé
  // au démontage / passage hors ligne : aucune fuite.
  const courierOnline = Boolean(currentCourier?.online);
  const courierIdForOffers = currentCourier?.id ?? null;
  useEffect(() => {
    if (!courierOnline || !courierIdForOffers) {
      setOffers([]);
      seenOffersRef.current.clear();
      return;
    }
    let cancelled = false;
    const poll = async () => {
      const seq = ++offersSeqRef.current;
      try {
        const fresh = await store.getMyOffers();
        // Anti-réponse tardive (M13) + échec ≠ aucune offre.
        if (cancelled || seq !== offersSeqRef.current || fresh === null) return;
        const seen = seenOffersRef.current;
        const hasNew = fresh.some((o) => seen.get(o.deliveryId) !== o.expiresAt);
        seenOffersRef.current = new Map(fresh.map((o) => [o.deliveryId, o.expiresAt]));
        setOffers(fresh);
        if (hasNew) playOfferAlert();
        // Détails d'une offre absents de l'état local : recharger une fois.
        if (fresh.some((o) => !stateRefForOffers.current.some((d) => d.id === o.deliveryId))) {
          void store.refresh();
        }
      } catch {
        /* réseau : le prochain polling réessaiera, les offres affichées
           expirent d'elles-mêmes via le compte à rebours */
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courierOnline, courierIdForOffers]);

  // Réveil du son dès le premier toucher de l'écran : sans cela Chrome
  // garde l'audio en pause et la sonnerie reste muette.
  useEffect(() => {
    installerReveilAudio();
  }, []);

  // Sonnerie en boucle tant qu'une offre est vivante ; elle s'arrête à
  // l'acceptation, au refus, à l'expiration ou hors ligne.
  useEffect(() => {
    if (offers.length > 0) demarrerSonnerieOffre();
    else arreterSonnerieOffre();
    return () => arreterSonnerieOffre();
  }, [offers.length]);

  // Horloge 1 s pour le compte à rebours, seulement quand une offre vit.
  useEffect(() => {
    if (!offers.length) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [offers.length]);

  const sub = currentCourier ? subscriptionOf(state, currentCourier.id) : undefined;
  const subActive = isSubscriptionActive(sub);

  // Liste « Demandes » = SECOURS uniquement (dispatchOpen) : après les
  // vagues d'offres aux livreurs les plus proches, la demande devient
  // ouverte à tous les livreurs éligibles. Les demandes encore en vagues
  // ne sont PAS listées ici comme libres — elles arrivent en offre
  // prioritaire ci-dessus. Tri secours : prioritaire, même secteur, proche.
  const available = useMemo(
    () =>
      state.deliveries
        .filter((d) => d.status === 'en_attente' && d.dispatchOpen && d.city === currentCourier?.city && !isStalePending(d))
        .map((d) => ({
          delivery: d,
          zoneMatch: currentCourier
            ? isPickupInCourierZone(currentCourier.zone, d.pickup, d.pickupLabel)
            : false,
          // Distance seulement depuis une position GPS fraîche (≤ 2 min) :
          // une position périmée ne doit pas donner un « retrait à X km ».
          distKm: currentCourier?.position && !isPositionStale(currentCourier.positionUpdatedAt)
            ? haversineKm(currentCourier.position, d.pickup)
            : null,
        }))
        .sort((a, b) => {
          if (a.delivery.priority !== b.delivery.priority) return a.delivery.priority ? -1 : 1;
          if (a.zoneMatch !== b.zoneMatch) return a.zoneMatch ? -1 : 1;
          if (a.distKm !== null && b.distKm !== null && a.distKm !== b.distKm) return a.distKm - b.distKm;
          if (a.distKm !== null && b.distKm === null) return -1;
          if (a.distKm === null && b.distKm !== null) return 1;
          return b.delivery.createdAt.localeCompare(a.delivery.createdAt);
        }),
    [state.deliveries, currentCourier?.city, currentCourier?.zone, currentCourier?.position, currentCourier?.positionUpdatedAt],
  );
  const myRuns = useMemo(
    () =>
      state.deliveries
        .filter((d) => d.courierId === currentCourier?.id)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [state.deliveries, currentCourier?.id],
  );
  const activeRuns = myRuns.filter((d) => ['acceptee', 'recuperee', 'en_route', 'a_restituer'].includes(d.status));

  // Acceptation (offre ou secours) : la RPC renvoie la raison exacte,
  // affichée telle quelle — jamais un échec muet.
  const handleAccept = async (deliveryId: string) => {
    if (acceptingId !== null || offerBusyId !== null) return;
    setAcceptError('');
    setAcceptingId(deliveryId);
    setOfferBusyId(deliveryId);
    try {
      const result = await store.acceptDelivery(deliveryId);
      if (result.ok) {
        setOffers((prev) => prev.filter((o) => o.deliveryId !== deliveryId));
        const d = stateRefForOffers.current.find((x) => x.id === deliveryId);
        if (d) openDelivery(d);
        else setTab('courses');
      } else {
        setAcceptError(result.message);
        if (['already_taken', 'not_offered', 'expired', 'not_found'].includes(result.reason)) {
          setOffers((prev) => prev.filter((o) => o.deliveryId !== deliveryId));
        }
      }
    } catch {
      setAcceptError('Acceptation impossible (connexion). Vérifie ton internet puis réessaie.');
    } finally {
      setAcceptingId(null);
      setOfferBusyId(null);
    }
  };

  // Refus d'offre : gratuit, la demande passe au livreur suivant.
  const handleRefuse = async (deliveryId: string) => {
    if (offerBusyId !== null) return;
    setAcceptError('');
    setOfferBusyId(deliveryId);
    try {
      const ok = await store.refuseOffer(deliveryId);
      if (ok) {
        setOffers((prev) => prev.filter((o) => o.deliveryId !== deliveryId));
      } else {
        // Refus NON confirmé : l'offre reste affichée jusqu'à son expiration.
        setAcceptError('Ton refus n’a pas été confirmé par le serveur (connexion ?) : l’offre reste affichée et expirera d’elle-même dans quelques secondes, sans aucun impact sur ton compte.');
      }
    } catch {
      setAcceptError('Ton refus n’a pas été confirmé par le serveur (connexion ?) : l’offre reste affichée et expirera d’elle-même dans quelques secondes, sans aucun impact sur ton compte.');
    } finally {
      setOfferBusyId(null);
    }
  };

  const delivered = myRuns.filter((d) => d.status === 'livree');
  const gainsToday = delivered.filter((d) => isToday(d.deliveredAt)).reduce((s, d) => s + d.price, 0);
  const gainsWeek = delivered.filter((d) => isThisWeek(d.deliveredAt)).reduce((s, d) => s + d.price, 0);
  const deliveredTodayCount = delivered.filter((d) => isToday(d.deliveredAt)).length;
  // Statistiques (lot V4)
  const deliveredThisMonth = delivered.filter((d) => isThisMonth(d.deliveredAt));
  const gainsTotal = delivered.reduce((s, d) => s + d.price, 0);
  const gainsMonth = deliveredThisMonth.reduce((s, d) => s + d.price, 0);
  const cancelRatePct = Math.round(
    cancellationRate(currentCourier?.cancellationsCount ?? 0, delivered.length) * 100,
  );

  // ── Écran « Mes Statistiques » : taux de livraison, répartition, top communes ──
  const cancelledCount = currentCourier?.cancellationsCount ?? 0;
  const finishedTotal = delivered.length + cancelledCount;
  const deliveryRatePct = finishedTotal > 0 ? (delivered.length / finishedTotal) * 100 : 0;
  const topAreas = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of delivered) {
      const area = nearestArea(d.dropoff);
      const name = area ? area.name : d.city;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);
  }, [delivered]);

  const docsComplete = Boolean(
    currentCourier && (
      (currentCourier.hasPhoto ?? currentCourier.photoUrl) &&
      (currentCourier.hasIdCard ?? currentCourier.idCardUrl) &&
      (currentCourier.hasIdCardBack ?? currentCourier.idCardBackUrl)
    ),
  );
  // Validation IA 100 % automatique (Marc) : aucun bouton. Décision selon
  // l'état SERVEUR : en_attente (dossier complet jamais tranché) → lancement
  // automatique. a_renvoyer → le livreur renvoie ses documents ; dès
  // l'enregistrement, registerCourier relance l'IA. Jamais si refusé admin,
  // suspendu ou en arbitrage admin. Une série d'essais par état serveur
  // observé (clé mémoire seulement, anti-boucle).
  const needsAutoAi = Boolean(
    currentCourier && docsComplete && currentCourier.plate.trim().length >= 4
    && !currentCourier.verified && !currentCourier.suspended
    && !currentCourier.verificationRefusedAt
    && currentCourier.verificationStatus === 'en_attente',
  );
  const courierIdForAi = currentCourier?.id ?? null;
  const verificationCheckedAtForAi = currentCourier?.verificationCheckedAt ?? null;

  useEffect(() => {
    if (!needsAutoAi || !courierIdForAi) return;
    // Une série d'essais par dossier : si le dossier change ensuite
    // (nouvelle empreinte), une nouvelle série peut repartir.
    const attemptKey = `${courierIdForAi}:en_attente:${verificationCheckedAtForAi ?? ''}`;
    if (aiAutoTriedRef.current === attemptKey) return;
    aiAutoTriedRef.current = attemptKey;
    let cancelled = false;
    const timers: number[] = [];
    const attempt = (n: number) => {
      if (cancelled) return;
      setAiBusy(true);
      setAiMsg('🤖 Vérification automatique en cours…');
      store.requestAiVerification()
        .then((msg) => {
          if (cancelled) return;
          if (/indisponible/i.test(msg) && n < 3) {
            timers.push(window.setTimeout(() => attempt(n + 1), n === 1 ? 5_000 : 15_000));
            return;
          }
          setAiMsg(msg);
        })
        .catch(() => {
          if (cancelled) return;
          if (n < 3) {
            timers.push(window.setTimeout(() => attempt(n + 1), n === 1 ? 5_000 : 15_000));
            return;
          }
          setAiMsg('Vérification automatique indisponible pour le moment : ton dossier reste enregistré, l’administration pourra le vérifier.');
        })
        .finally(() => { if (!cancelled) setAiBusy(false); });
    };
    attempt(1);
    return () => { cancelled = true; timers.forEach((x) => window.clearTimeout(x)); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsAutoAi, courierIdForAi, verificationCheckedAtForAi]);

  if (!currentCourier) return <CourierRegister />;

  const city = CITIES.find((c) => c.name === currentCourier.city) ?? CITIES[0];
  const gpsDenied = gpsStatus === 'denied';
  // C9 : « Ma position GPS ✓ » seulement si le fix a moins de 60 s.
  const gpsReal =
    gpsStatus === 'ok' &&
    Boolean(currentCourier.position) &&
    Boolean(currentCourier.positionUpdatedAt) &&
    Date.now() - new Date(currentCourier.positionUpdatedAt!).getTime() <= 60_000 &&
    Date.now() - new Date(currentCourier.positionUpdatedAt!).getTime() >= -5_000;
  const onlineCouriers = state.couriers.filter((c) => c.online && c.position && c.city === currentCourier.city);

  // En ligne / hors ligne : le store exige une position GPS réelle avant de
  // confirmer « en ligne » et renvoie un message honnête en cas d’échec.
  const onlineLabel = currentCourier.online
    ? 'Passer hors ligne'
    : currentCourier.suspended
      ? 'Compte suspendu — en ligne impossible'
      : !docsComplete || currentCourier.plate.trim().length < 4
        ? 'Dossier à compléter avant de passer en ligne'
        : !currentCourier.verified
          ? 'Dossier en vérification — en ligne après validation'
          : !subActive
            ? 'Abonnement requis pour passer en ligne'
            : 'Passer en ligne (GPS requis)';
  const toggleOnline = async () => {
    if (onlineBusy) return;
    setOnlineError('');
    if (!currentCourier.online && !docsComplete) {
      setOnlineError('Dossier incomplet : ajoute ta photo et ta pièce d’identité ci-dessus pour pouvoir passer en ligne.');
      return;
    }
    if (!currentCourier.online && !currentCourier.verified) {
      setOnlineError('Ton dossier n’est pas encore validé : tu pourras passer en ligne dès que le badge « identité vérifiée » sera accordé.');
      return;
    }
    if (!currentCourier.online && !subActive) {
      setOnlineError('Ton abonnement n’est pas actif : paie ton abonnement (2 000 F/mois) dans l’onglet Abonnement pour passer en ligne.');
      return;
    }
    setOnlineBusy(true);
    // En passant en ligne, on (ré)active les alertes sur ce téléphone : sans
    // jeton enregistré côté serveur, les offres partent sans sonner (écran
    // verrouillé ou application fermée). Geste volontaire du livreur :
    // l'autorisation peut être demandée ici sans blocage.
    if (!currentCourier.online) void enablePushNotifications().catch(() => null);
    try {
      const msg = await store.setOnline(!currentCourier.online);
      if (typeof msg === 'string' && msg) setOnlineError(msg);
    } catch {
      setOnlineError('Le changement de statut n’a pas abouti (connexion). Réessaie.');
    } finally {
      setOnlineBusy(false);
    }
  };
  const goOnline = () => { if (!currentCourier.online) void toggleOnline(); };
  // Réessayer le GPS même déjà marqué en ligne (position refusée/arrêtée) :
  // setOnline(true) redemande une position réelle avant de confirmer.
  const retryGps = async () => {
    if (onlineBusy) return;
    if (!currentCourier.online) { goOnline(); return; }
    setOnlineBusy(true);
    setOnlineError('');
    try {
      const msg = await store.setOnline(true);
      if (typeof msg === 'string' && msg) setOnlineError(msg);
    } catch {
      setOnlineError('La demande de position n’a pas abouti (connexion). Réessaie.');
    } finally {
      setOnlineBusy(false);
    }
  };


  // Clic « Ma position GPS » : ouvre/ferme TOUJOURS le panneau qui explique
  // à quoi sert le partage de position et montre l'état vrai (en direct,
  // recherche, refusée, introuvable, hors ligne) + les actions utiles.
  // Avant, sans GPS réel le clic relançait la demande sans rien expliquer.
  const onGpsButton = () => {
    const opening = !gpsPanelOpen;
    setGpsPanelOpen(opening);
    if (!opening || !currentCourier.position) return;
    setMapFocus({ pos: currentCourier.position, nonce: Date.now() });
    setGpsStreet(null);
    setGpsStreetBusy(true);
    streetLabelForPoint(currentCourier.position)
      .then((label) => setGpsStreet(label))
      .catch(() => setGpsStreet(null))
      .finally(() => setGpsStreetBusy(false));
  };

  // Partager ma localisation (lien SOUTRAMOTOR) via WhatsApp / copie.
  const shareMyPosition = async () => {
    if (!currentCourier.position) return;
    const link = buildShareLink(currentCourier.position, gpsStreet ?? 'Ma position', 'pickup');
    // Position ancienne : le lien partagé le dit, il ne prétend pas
    // être ta position actuelle.
    const stale = !gpsReal;
    const text = stale
      ? `📍 Ma dernière position SOUTRAMOTOR (${positionAgeLabel(currentCourier.positionUpdatedAt)}, pas en direct) : ${link}`
      : `📍 Ma localisation SOUTRAMOTOR : ${link}`;
    setGpsShareNote('');
    try {
      if (navigator.share) {
        await navigator.share({ title: 'Ma localisation SOUTRAMOTOR', text, url: link });
        if (stale) setGpsShareNote('⚠️ Lien partagé avec ta DERNIÈRE position connue (pas en direct) : le message le précise.');
      } else {
        await navigator.clipboard.writeText(text);
        setGpsShareNote(stale
          ? '🔗 Lien copié — attention, c’est ta DERNIÈRE position connue (pas en direct), le texte copié le précise.'
          : '🔗 Lien de ta localisation copié : colle-le dans WhatsApp.');
      }
    } catch (e) {
      if ((e as { name?: string })?.name !== 'AbortError') {
        setGpsShareNote(`Partage impossible sur cet appareil : copie ce lien manuellement — ${link}`);
      }
    }
  };

  return (
    <div className="pb-4">
      {tab === 'demandes' && (<>
      {/* Carte + statut */}
            <div className="relative -mx-4 -mt-4 bg-white overflow-hidden shadow-card" style={{ height: 460 }}>
        <MapView
          center={gpsReal && currentCourier.position ? currentCourier.position : city.center}
          zoom={16}
          markers={[
            ...onlineCouriers.map((c) => ({
              id: c.id,
              pos: c.position!,
              kind: 'courier' as const,
              label: `${c.name} - ${c.zone}`,
              ageLabel: positionAgeLabel(c.positionUpdatedAt),
              stale: isPositionStale(c.positionUpdatedAt),
            })),
            ...(currentCourier.position
              ? [{
                  id: 'me', pos: currentCourier.position, kind: 'courier' as const, label: 'Ta position',
                  ageLabel: positionAgeLabel(currentCourier.positionUpdatedAt),
                  stale: isPositionStale(currentCourier.positionUpdatedAt),
                }]
              : []),
          ]}
          height={460}
          focus={mapFocus}
          bleed
        />
        {/* Avatar + gains du jour (haut gauche, comme la maquette) */}
        <div className="absolute top-3 left-3 z-[500] flex flex-col items-start gap-2 pointer-events-none">
          <img
            src={store.currentProfile?.avatarUrl || '/mascotte.webp'}
            alt="Photo de profil"
            className="w-11 h-11 rounded-full object-cover ring-2 ring-white shadow-lg bg-white"
          />
          <div className="bg-brand text-white rounded-full pl-2.5 pr-4 py-1.5 flex items-center gap-2 shadow-lg">
            <span className="w-7 h-7 rounded-full bg-white flex items-center justify-center shrink-0">
              <Wallet className="w-4 h-4 text-brand" />
            </span>
            <span className="leading-tight">
              <span className="block text-[10px] font-semibold text-white/90">Aujourd'hui</span>
              <span className="block text-[11px] font-extrabold tabular-nums">{deliveredTodayCount} livraison{deliveredTodayCount > 1 ? 's' : ''} - {formatPrice(gainsToday)}</span>
            </span>
          </div>
        </div>
        {/* Cloche + recentrage (haut droite) */}
        <div className="absolute top-3 right-3 z-[500] flex flex-col gap-2">
          <button
            type="button"
            aria-label="Notifications"
            onClick={() => setTab('notifications')}
            className="w-11 h-11 rounded-full bg-white shadow-lg border border-neutral-200/70 flex items-center justify-center text-ink active:scale-95 transition"
          >
            <Bell className="w-5 h-5" />
          </button>
          <button
            type="button"
            aria-label="Recentrer la carte"
            onClick={() => setMapFocus({ pos: gpsReal && currentCourier.position ? currentCourier.position : city.center, nonce: Date.now() })}
            className="w-11 h-11 rounded-full bg-white shadow-lg border border-neutral-200/70 flex items-center justify-center text-brand active:scale-95 transition"
          >
            <Navigation className="w-5 h-5" />
          </button>
        </div>
        {/* Statut en ligne */}
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 bg-white/95 backdrop-blur rounded-full px-5 py-2.5 shadow-lg border border-neutral-200/70 flex items-center gap-2.5 z-[500]">
          <span className={`w-3 h-3 rounded-full ${currentCourier.online && gpsReal ? 'bg-emerald-500' : currentCourier.online ? 'bg-amber-500' : 'bg-neutral-300'}`} />
          <span className="text-sm font-extrabold text-ink">
            {currentCourier.online
              ? gpsReal
                ? 'EN LIGNE'
                : `EN LIGNE - GPS ${currentCourier.positionUpdatedAt ? positionAgeLabel(currentCourier.positionUpdatedAt) : 'non recu'}`
              : 'HORS LIGNE'}
          </span>
        </div>
      </div>

      <div className="cv-availability-wrap mt-3">
        <button type="button" onClick={() => void toggleOnline()} disabled={onlineBusy} className={`cv-availability ${currentCourier.online ? 'is-online' : ''}`}>
          <span className="cv-availability-icon">
            {currentCourier.online ? <Pause className="w-6 h-6" /> : <Play className="w-6 h-6" />}
          </span>
          <span className="min-w-0 flex-1 text-left">
            <span className="cv-availability-title">{onlineBusy ? 'Mise à jour…' : currentCourier.online ? 'Tu es en ligne' : 'Passer en ligne'}</span>
            <span className="cv-availability-sub">
              {currentCourier.online
                ? gpsReal ? 'Les clients proches te voient et les courses arrivent ici.' : 'Vérifie ta position GPS pour recevoir les courses proches.'
                : 'Disponible pour les nouvelles courses autour de toi.'}
            </span>
          </span>
          <span className="cv-availability-pill">{currentCourier.online ? 'EN LIGNE' : 'HORS LIGNE'}</span>
        </button>
      </div>

      {!docsComplete && <CompleteCourierDocs />}

      <div className="flex items-center justify-between gap-2 mt-3.5">
        <CourierVerificationBadge verified={currentCourier.verified} docsComplete={docsComplete} />
        <RefreshButton />
      </div>
      <PushAlertBanner online={currentCourier.online} />
      {docsComplete && !currentCourier.verified && !currentCourier.suspended && (
        currentCourier.verificationRefusedAt ? (
          <div className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-3xl px-4 py-3 mt-2.5 leading-relaxed">
            <p>
              Ton dossier a été <b>refusé</b> par l’administration. Seul l’admin peut lever ce refus : corriger ta photo ou ta pièce ne suffit pas et la vérification automatique ne le re-contrôlera pas. Contacte le support. Aucun paiement ne t’a été demandé
              et aucun paiement n’est possible tant que ton dossier n’est pas validé.
            </p>
            <button
              onClick={() => setTab('profil')}
              className="mt-2.5 bg-red-600 text-white text-xs font-bold px-4 py-2 rounded-full"
            >
              Ouvrir mon profil / corriger mes documents
            </button>
          </div>
        ) : (
          <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-3xl px-4 py-3 mt-2.5 leading-relaxed">
            {currentCourier.verificationStatus === 'a_renvoyer' ? (
              <>🤖 Tes documents ne sont pas lisibles : renvoie une <b>photo nette de ton visage</b> et
              de ta <b>pièce d’identité</b> dans ton profil, la vérification repartira automatiquement dès l’envoi.</>
            ) : currentCourier.verificationStatus === 'a_verifier_admin' ? (
              <>Ton dossier est en cours de vérification par l’administration SOUTRAMOTOR (identité seulement ; plaque déclarée, non vérifiée).
              Tu pourras payer ton abonnement dès validation — aucun argent ne t’est demandé avant.</>
            ) : (
              <>🤖 Dossier en cours de <b>vérification automatique</b> par SOUTRAMOTOR. Si tout concorde,
              ton badge est validé tout de suite ; sinon l’administration tranche. Tu pourras payer
              ton abonnement dès validation — aucun argent ne t’est demandé avant.</>
            )}
            {aiMsg && <p className="mt-1.5 font-semibold">{aiMsg}</p>}
            {aiBusy && !aiMsg && <p className="mt-1.5 font-semibold">🤖 Vérification automatique en cours…</p>}
            <button
              onClick={() => setTab('profil')}
              className="mt-2.5 bg-ink text-white text-xs font-bold px-4 py-2 rounded-full"
            >
              {currentCourier.verificationStatus === 'a_renvoyer'
                ? 'Ouvrir mon profil / renvoyer mes documents'
                : 'Ouvrir mon profil / mon dossier'}
            </button>
          </div>
        )
      )}
      {currentCourier.suspended && (
        <div className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-3xl px-4 py-3 mt-2.5 leading-relaxed">
          <p>
            Ton compte livreur est <b>suspendu</b>. Contacte l’administration SOUTRAMOTOR :
            aucun paiement n’est possible pendant la suspension.
          </p>
          <button
            onClick={() => setTab('profil')}
            className="mt-2.5 bg-red-600 text-white text-xs font-bold px-4 py-2 rounded-full"
          >
            Ouvrir mon profil / assistance
          </button>
        </div>
      )}

      {/* Badge abonnement */}
      <div className={`mt-3 rounded-3xl p-4 flex items-center gap-3 shadow-card ${subActive ? 'bg-emerald-50 border border-emerald-200' : 'bg-peach border border-peach-border'}`}>
        <BadgeCheck className={`w-7 h-7 shrink-0 ${subActive ? 'text-emerald-600' : 'text-brand'}`} />
        <div className="flex-1 min-w-0">
          {subActive ? (
            <>
              <div className="font-display font-extrabold text-emerald-800 text-sm">Abonnement actif</div>
              <div className="text-xs text-emerald-700">
                Jusqu'au {formatDate(sub?.effectiveEndsAt ?? sub?.endsAt ?? null)}
                {sub?.daysRemaining !== undefined ? ` (${sub.daysRemaining} jour(s) restant(s))` : ''}
                {sub?.deferredDays ? `, dont ${sub.deferredDays} jour(s) en crédit différé` : ''}
                {' '}— tu peux accepter des courses.
              </div>
            </>
          ) : sub?.frozen ? (
            <>
              <div className="font-display font-extrabold text-amber-800 text-sm">Abonnement gelé</div>
              <div className="text-xs text-amber-700">
                Tes jours payés sont conservés
                {sub.effectiveEndsAt ? ` jusqu’au ${formatDate(sub.effectiveEndsAt)}` : ''}
                {sub.deferredDays ? `, avec ${sub.deferredDays} jour(s) en crédit différé` : ''}.
                Le décompte reprendra après {sub.freezeReason === 'suspension' ? 'la levée de la suspension' : 'la validation de ton dossier'}.
              </div>
            </>
          ) : sub?.status === 'en_attente_validation' ? (
            <>
              <div className="font-display font-extrabold text-amber-800 text-sm">Paiement en cours de confirmation</div>
              <div className="text-xs text-amber-700">Ton paiement est en cours de confirmation par l’opérateur : l’activation est automatique, aucune validation manuelle. Ne paie pas une deuxième fois.</div>
            </>
          ) : sub?.status === 'suspendu' ? (
            <>
              <div className="font-display font-extrabold text-red-700 text-sm">Compte suspendu</div>
              <div className="text-xs text-red-600">Contactez l'administration SOUTRAMOTOR.</div>
            </>
          ) : !currentCourier.verified ? (
            <>
              <div className="font-display font-extrabold text-amber-900 text-sm">
                {currentCourier.verificationRefusedAt ? 'Dossier refusé' : 'Dossier en vérification'}
              </div>
              <div className="text-xs text-amber-800">
                {currentCourier.verificationRefusedAt
                  ? 'Corrige tes documents : aucun paiement possible pour le moment.'
                  : 'Tu pourras payer ton abonnement dès validation de ton dossier.'}
              </div>
            </>
          ) : (
            <>
              <div className="font-display font-extrabold text-ink text-sm">Abonnement inactif</div>
              <div className="text-xs text-neutral-600">Payez {formatPrice(SUBSCRIPTION_PRICE)} pour accepter des courses.</div>
            </>
          )}
        </div>
        {!subActive && sub?.status !== 'en_attente_validation' && currentCourier.verified && !currentCourier.suspended && (
          <button onClick={() => setTab('abonnement')} className="bg-brand hover:bg-brand-dark text-white text-xs font-bold px-3.5 py-2 rounded-full shrink-0 transition">
            S'abonner
          </button>
        )}
        {!currentCourier.verified && !currentCourier.suspended && (
          <button onClick={() => setTab('profil')} className="bg-ink text-white text-xs font-bold px-3.5 py-2 rounded-full shrink-0">
            Mon dossier
          </button>
        )}
      </div>

      {/* Position GPS — le grand bouton de disponibilité est juste au-dessus */}
      <button
        type="button"
        onClick={onGpsButton}
        aria-expanded={gpsPanelOpen}
        className={`w-full mt-3 py-3 px-4 rounded-2xl font-bold text-xs flex items-center justify-center gap-2 text-center leading-tight shadow-sm transition ${gpsReal ? 'bg-blue-600 text-white' : gpsDenied || gpsStatus === 'unavailable' ? 'bg-red-50 text-red-700 border border-red-200' : 'bg-white border border-neutral-200 text-neutral-700'}`}
      >
        <Navigation className="w-4 h-4 shrink-0" />
        {gpsReal
          ? '📍 Ma position GPS ✓'
          : gpsStatus === 'requesting'
            ? '📍 Recherche de ma position…'
            : gpsDenied
              ? '📍 Ma position GPS : refusée'
              : gpsStatus === 'unavailable'
                ? '📍 Ma position GPS : introuvable'
                : '📍 Ma position GPS'}
      </button>
      <p className="text-[11px] text-neutral-400 mt-1.5 text-center">
        « Ma position GPS » : touche pour voir à quoi ça sert, si les clients proches te voient,
        et relancer ou partager ta localisation.
      </p>
      {gpsError && !gpsReal && (
        <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2.5 mt-2 leading-relaxed">{gpsError}</p>
      )}
      {currentCourier.online && !gpsReal && (
        <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-2xl px-3.5 py-2.5 mt-2 leading-relaxed">
          Tu es marqué en ligne, mais ta position GPS n’est pas transmise en ce moment :
          tu ne reçois pas les offres des clients proches et les clients ne voient pas ta position.
          Vérifie la localisation de ton téléphone, puis touche « Ma position GPS » pour relancer.
        </p>
      )}
      {onlineError && (
        <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-2xl px-3.5 py-2.5 mt-2 leading-relaxed">{onlineError}</p>
      )}
      {currentCourier.position ? (
        <p className="text-[11px] text-neutral-400 mt-1.5 text-center">
          Dernière position GPS : {positionAgeLabel(currentCourier.positionUpdatedAt)}
          {formatAccuracy(currentCourier.positionAccuracyM) ? ` · précision ${formatAccuracy(currentCourier.positionAccuracyM)}` : ' · précision inconnue'}
          {isPositionStale(currentCourier.positionUpdatedAt) ? ' — elle n’est plus en direct.' : ' — en direct.'}
        </p>
      ) : (
        <p className="text-[11px] text-neutral-400 mt-1.5 text-center">Aucune position GPS reçue pour le moment.</p>
      )}
      {gpsPanelOpen && (
        <div className="mt-2.5 rounded-3xl border border-blue-200 bg-blue-50 px-4 py-3.5 text-sm shadow-sm">
          <div className="font-display font-extrabold text-blue-900">
            📍 Ma position GPS {gpsReal ? '— en direct ✓' : gpsStatus === 'requesting' ? '— recherche en cours…' : '— pas en direct'}
          </div>
          <p className="mt-1.5 text-xs text-blue-900 leading-relaxed">
            <b>À quoi ça sert ?</b> Quand tu es en ligne, SOUTRAMOTOR envoie ta position pour te
            proposer d’abord les demandes des <b>clients proches de toi</b>. Pendant une course,
            le client suit ton arrivée sur la carte. <b>Sans position transmise, tu ne reçois pas
            les offres proches et le client ne te voit pas.</b> Ta position n’est transmise que
            lorsque tu es en ligne ou en course.
          </p>
          <p className="mt-1.5 text-xs font-bold text-blue-900 leading-relaxed">
            {gpsReal
              ? '✅ En direct : les clients proches peuvent te voir et recevoir tes offres.'
              : gpsStatus === 'requesting'
                ? '⏳ Recherche de ta position en cours : patiente quelques secondes, à l’air libre si possible.'
                : gpsDenied
                  ? '⛔ Localisation refusée : autorise-la (icône à gauche de l’adresse du site → Localisation → Autoriser ; sur téléphone, Réglages → Localisation), puis relance ci-dessous.'
                  : gpsStatus === 'unavailable'
                    ? '⚠️ Position introuvable : active la localisation de l’appareil et sors à l’air libre, puis relance ci-dessous. Sur ordinateur sans GPS, utilise plutôt ton téléphone pour passer en ligne.'
                    : '💤 Pas encore partagée : passe en ligne ci-dessous pour transmettre ta position et recevoir les offres proches.'}
          </p>
          {currentCourier.position ? (
            <>
              <p className="mt-1.5 text-blue-900 font-semibold">
                {gpsStreetBusy ? 'Recherche du nom de ta rue…' : gpsStreet ?? 'Rue inconnue de la carte à cet endroit.'}
              </p>
              <p className="mt-1 text-xs text-blue-800">
                Coordonnées : {currentCourier.position.lat.toFixed(6)}, {currentCourier.position.lng.toFixed(6)}
                {formatAccuracy(currentCourier.positionAccuracyM) ? ` · précision ${formatAccuracy(currentCourier.positionAccuracyM)}` : ' · précision inconnue'}
                {' '}· {positionAgeLabel(currentCourier.positionUpdatedAt)}
                {gpsReal ? '' : ' — cette dernière position n’est plus en direct.'}
              </p>
            </>
          ) : (
            <p className="mt-1.5 text-xs text-blue-800">
              Aucune position reçue pour le moment : « Recentrer » et « Partager » seront possibles
              dès la première position transmise.
            </p>
          )}
          <div className="grid grid-cols-2 gap-2 mt-2.5">
            <button
              onClick={() => currentCourier.position && setMapFocus({ pos: currentCourier.position, nonce: Date.now() })}
              disabled={!currentCourier.position}
              className="py-2.5 px-3 rounded-full bg-blue-600 text-white font-bold text-xs disabled:opacity-40 leading-tight"
            >
              🎯 Recentrer la carte sur moi
            </button>
            <button
              onClick={() => void retryGps()}
              disabled={onlineBusy}
              className="py-2.5 px-3 rounded-full bg-white border border-blue-200 text-blue-800 font-bold text-xs disabled:opacity-60 leading-tight"
            >
              {onlineBusy
                ? 'Patiente…'
                : currentCourier.online
                  ? '🔄 Relancer le GPS'
                  : '▶️ Passer en ligne et partager ma position'}
            </button>
            <button
              onClick={() => void shareMyPosition()}
              disabled={!currentCourier.position}
              className="col-span-2 py-2.5 px-3 rounded-full bg-white border border-blue-200 text-blue-800 font-bold text-xs disabled:opacity-40 leading-tight"
            >
              🔗 Partager ma localisation (WhatsApp…)
            </button>
          </div>
          {gpsShareNote && <p className="mt-2 text-xs font-semibold text-blue-900">{gpsShareNote}</p>}
        </div>
      )}

      </>)}

      {/* Offre(s) de dispatch prioritaire(s) */}
      {currentCourier.online && offers.length > 0 && (
        <div className="space-y-3 mt-4">
          {acceptError && (
            <p className="text-red-600 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2.5 text-xs font-semibold">
              {acceptError}
            </p>
          )}
          {offers.map((offer) => (
            <OfferCard
              key={`${offer.deliveryId}-${offer.expiresAt}`}
              offer={offer}
              delivery={state.deliveries.find((d) => d.id === offer.deliveryId)}
              nowMs={nowMs}
              busy={offerBusyId === offer.deliveryId}
              activeRuns={activeRuns}
              courierPosition={!isPositionStale(currentCourier.positionUpdatedAt) ? currentCourier.position : null}
              onAccept={() => void handleAccept(offer.deliveryId)}
              onRefuse={() => void handleRefuse(offer.deliveryId)}
            />
          ))}
        </div>
      )}

      {/* Fenêtre d'alerte plein écran */}
      {currentCourier.online && offers.length > 0
        && dismissedOfferKey !== `${offers[0].deliveryId}-${offers[0].expiresAt}` && (
        <div className="fixed inset-0 z-[1000] bg-black/70 flex items-end sm:items-center justify-center p-3">
          <div className="w-full max-w-md animate-pulse [animation-iteration-count:2]">
            <OfferCard
              offer={offers[0]}
              delivery={state.deliveries.find((d) => d.id === offers[0].deliveryId)}
              nowMs={nowMs}
              busy={offerBusyId === offers[0].deliveryId}
              activeRuns={activeRuns}
              courierPosition={!isPositionStale(currentCourier.positionUpdatedAt) ? currentCourier.position : null}
              onAccept={() => void handleAccept(offers[0].deliveryId)}
              onRefuse={() => void handleRefuse(offers[0].deliveryId)}
            />
            <button
              onClick={() => setDismissedOfferKey(`${offers[0].deliveryId}-${offers[0].expiresAt}`)}
              className="w-full mt-2 bg-white text-ink font-bold py-3 rounded-full text-sm shadow"
            >
              Voir plus tard (l’offre reste affichée ci-dessous)
            </button>
          </div>
        </div>
      )}

      {/* Contenu de l'onglet actif */}
      <div className="mt-4">
        {tab === 'demandes' && (
          <div className="space-y-3">
            {acceptError && offers.length === 0 && (
              <p className="text-red-600 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2.5 text-xs font-semibold">
                {acceptError}
              </p>
            )}
            {!subActive ? (
              <div className="text-sm text-amber-900 bg-peach border border-peach-border rounded-3xl px-4 py-4">
                <p>🔒 Les demandes des clients sont réservées aux livreurs avec un abonnement actif.</p>
                <button
                  onClick={() => setTab('abonnement')}
                  className="mt-2.5 bg-brand text-white text-xs font-bold px-4 py-2 rounded-full"
                >
                  Voir mon abonnement
                </button>
              </div>
            ) : !currentCourier.online ? (
              <div className="text-sm text-neutral-600 bg-white border border-neutral-200/80 rounded-3xl px-4 py-4 shadow-card">
                <p>Tu es hors ligne : les demandes des clients sont proposées aux livreurs <b>en ligne</b> de ta ville. Passe en ligne pour les recevoir.</p>
                <button
                  onClick={goOnline}
                  className="mt-2.5 bg-ink text-white text-xs font-bold px-4 py-2 rounded-full"
                >
                  {onlineLabel}
                </button>
              </div>
            ) : available.length === 0 ? (
              <>
                <p className="text-xs text-neutral-500 bg-white border border-neutral-200/80 rounded-2xl px-3.5 py-3 leading-relaxed">
                  Les nouvelles demandes sont d’abord <b>proposées en priorité aux livreurs en ligne
                  les plus proches</b> (offre de 30 s, refus gratuit). Cette liste ne contient que les
                  demandes <b>ouvertes à tous</b> après ces vagues.
                </p>
                <EmptyState text={`Aucune demande ouverte à tous à ${currentCourier.city} pour le moment. Reste en ligne : dès qu’une demande proche de toi arrivera, elle te sera proposée en offre prioritaire.`} />
              </>
            ) : (
              <>
                <p className="text-xs text-neutral-500 bg-white border border-neutral-200/80 rounded-2xl px-3.5 py-3 leading-relaxed">
                  📋 <b>Demandes ouvertes à tous les livreurs en ligne</b> (après les vagues d’offres
                  aux plus proches). Le premier qui accepte remporte la course.
                </p>
                {available.map(({ delivery: d, zoneMatch, distKm }) => (
                <div key={d.id} className={`bg-white border rounded-3xl p-4 shadow-card ${d.priority ? 'border-brand ring-1 ring-brand/30' : 'border-neutral-200/80'}`}>
                  <div className="flex items-center justify-between mb-2">
                    <span className="flex items-center gap-2">
                      <span className="font-display font-extrabold text-lg text-ink tabular-nums">{formatPrice(d.price)}</span>
                      <SpeedBadge speed={d.speed} />
                    </span>
                    {d.priority ? (
                      <span className="text-[11px] font-black bg-brand text-white px-2.5 py-0.5 rounded-full">⚡ PRIORITAIRE</span>
                    ) : (
                      <span className="text-xs text-neutral-500">{formatDateTime(d.createdAt)}</span>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <AddressLine icon="pickup" label={d.pickupLabel} />
                    <AddressLine icon="dropoff" label={d.dropoffLabel} />
                  </div>
                  <div className="mt-2 flex items-center gap-2.5">
                    {d.parcelPhotoUrl && <img src={d.parcelPhotoUrl} alt="Photo du colis" className="w-12 h-12 rounded-xl object-cover border border-neutral-200 shrink-0" />}
                    <p className="text-xs text-neutral-500 min-w-0 flex-1">{d.parcelDescription}</p>
                  </div>
                  {(zoneMatch || distKm !== null) && (
                    <div className="flex flex-wrap gap-1.5 mt-2">
                      {zoneMatch && (
                        <span className="text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 px-2.5 py-0.5 rounded-full">📍 Ta zone</span>
                      )}
                      {distKm !== null && (
                        <span className="text-[11px] font-bold bg-canvas text-neutral-600 px-2.5 py-0.5 rounded-full">
                          Retrait à ~{distKm < 1 ? `${Math.round(distKm * 1000)} m` : `${distKm.toFixed(1).replace('.', ',')} km`} de toi
                        </span>
                      )}
                    </div>
                  )}
                  <button
                    disabled={acceptingId !== null}
                    onClick={() => void handleAccept(d.id)}
                    className="w-full mt-3 bg-brand hover:bg-brand-dark text-white font-bold py-3 rounded-full disabled:bg-neutral-300 transition shadow-sm"
                  >
                    {acceptingId === d.id ? 'Acceptation…' : 'Accepter cette course'}
                  </button>
                </div>
                ))}
              </>
            )}
          </div>
        )}

        {tab === 'courses' && (
          <div className="space-y-3">
            {activeRuns.length >= 2 && (
              <div className="bg-ink rounded-3xl p-4 shadow-card">
                <p className="text-white font-display font-extrabold text-sm">
                  🧭 Ordre des points — {activeRuns.length} courses regroupées
                </p>
                <p className="text-neutral-400 text-[11px] mt-0.5">
                  Ordre conseillé depuis ta position (retrait avant livraison pour chaque colis).
                  Touche un point pour ouvrir la course.
                </p>
                <div className="space-y-2 mt-3">
                  {orderedStops(activeRuns, isPositionStale(currentCourier.positionUpdatedAt) ? null : currentCourier.position).map((stop, i) => (
                    <button
                      key={`${stop.delivery.id}-${stop.kind}`}
                      onClick={() => openDelivery(stop.delivery)}
                      className="w-full text-left bg-neutral-900 hover:bg-neutral-800 rounded-2xl px-3.5 py-2.5 flex items-center gap-3 transition"
                    >
                      <span className="w-7 h-7 shrink-0 rounded-full bg-brand text-white font-black text-sm flex items-center justify-center">
                        {i + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-white text-sm font-bold truncate">
                          {stop.kind === 'pickup' ? '📦 Retrait' : '📍 Livraison'} — {stop.label}
                        </span>
                        <span className="block text-neutral-400 text-[11px]">
                          {formatPrice(stop.delivery.price)} · {stop.delivery.parcelDescription}
                        </span>
                      </span>
                      <SpeedBadge speed={stop.delivery.speed} />
                    </button>
                  ))}
                </div>
              </div>
            )}
            {myRuns.length === 0 ? (
              <EmptyState text="Tu n’as pas encore de course. Accepte une demande pour commencer !" />
            ) : (
              myRuns.map((d) => (
                <button
                  key={d.id}
                  onClick={() => openDelivery(d)}
                  className="w-full text-left bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card hover:border-brand transition"
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="flex items-center gap-2">
                      <span className="font-display font-extrabold text-ink tabular-nums">{formatPrice(d.price)}</span>
                      <SpeedBadge speed={d.speed} />
                    </span>
                    <StatusBadge status={d.status} />
                  </div>
                  <div className="space-y-1.5">
                    <AddressLine icon="pickup" label={d.pickupLabel} />
                    <AddressLine icon="dropoff" label={d.dropoffLabel} />
                  </div>
                  <div className="mt-2 flex items-center gap-2.5">
                    {d.parcelPhotoUrl && <img src={d.parcelPhotoUrl} alt="Photo du colis" className="w-11 h-11 rounded-xl object-cover border border-neutral-200 shrink-0" />}
                    <p className="text-xs text-neutral-500 min-w-0 flex-1"><b className="text-ink">Colis :</b> {d.parcelDescription}</p>
                  </div>
                  <div className="flex items-center justify-between mt-2.5 text-xs text-neutral-500">
                    <span className="flex items-center gap-1"><MapIcon className="w-3.5 h-3.5" /> {d.city}</span>
                    <span className="flex items-center gap-1 font-bold text-ink">Détail <ChevronRight className="w-3.5 h-3.5" /></span>
                  </div>
                </button>
              ))
            )}
          </div>
        )}

        {tab === 'gains' && (
          <div>
            <div className="mk-wallet">
              <div className="mk-wallet-head">
                <div className="mk-wallet-head-title"><Wallet className="w-5 h-5 text-[#FFB673]" /> Mon portefeuille</div>
                <span className="mk-wallet-zero">0 % commission</span>
              </div>
              <div className="mk-wallet-label">Gains aujourd’hui</div>
              <div className="mk-wallet-amount">{formatPrice(gainsToday)}</div>
              <div className="mk-wallet-sub">
                {deliveredTodayCount} course{deliveredTodayCount > 1 ? 's' : ''} terminée{deliveredTodayCount > 1 ? 's' : ''} aujourd’hui
              </div>
              <div className="mk-wallet-grid">
                <div className="mk-wallet-cell"><span>7 jours</span><b>{formatPrice(gainsWeek)}</b></div>
                <div className="mk-wallet-cell"><span>Ce mois</span><b>{formatPrice(gainsMonth)}</b></div>
                <div className="mk-wallet-cell"><span>Total</span><b>{formatPrice(gainsTotal)}</b></div>
              </div>
              <p className="mk-wallet-note">
                💵 Le client te paie directement, en espèces ou par son Wave : SOUTRAMOTOR prend <b>0 %</b> et ne touche jamais cet argent.
                Ce portefeuille compte les courses terminées dans l’application (100 dernières chargées) pour te montrer ce que tu gagnes par jour et par mois.
              </p>
            </div>

            {/* Statistiques du livreur */}
            <h3 className="font-display font-extrabold text-ink mt-5 mb-2.5 flex items-center gap-2">
              Mes statistiques
              <CourierVerificationBadge verified={currentCourier.verified} docsComplete={docsComplete} />
            </h3>
            <div className="grid grid-cols-2 gap-3">
              <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
                <div className="font-display font-extrabold text-lg text-ink tabular-nums">{delivered.length}</div>
                <div className="text-xs text-neutral-500">Livraisons terminées (100 dernières courses chargées)</div>
                <div className="text-xs font-semibold text-neutral-600 mt-1">{deliveredThisMonth.length} ce mois-ci</div>
              </div>
              <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
                <div className="font-display font-extrabold text-lg text-ink tabular-nums">{formatPrice(gainsTotal)}</div>
                <div className="text-xs text-neutral-500">Montant des courses terminées (100 dernières chargées, pas un total depuis l’inscription)</div>
                <div className="text-xs font-semibold text-neutral-600 mt-1">{formatPrice(gainsMonth)} ce mois-ci</div>
              </div>
              <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
                <div className="font-display font-extrabold text-lg text-ink tabular-nums">{currentCourier.ratingCount > 0 ? `${currentCourier.ratingAvg.toFixed(1)}/5` : '—'}</div>
                <div className="text-xs text-neutral-500">Note moyenne ({currentCourier.ratingCount} avis)</div>
              </div>
              <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
                <div className={`font-display font-extrabold text-lg tabular-nums ${cancelRatePct >= 20 ? 'text-red-600' : 'text-ink'}`}>{cancelRatePct} %</div>
                <div className="text-xs text-neutral-500">
                  Taux d’annulation ({currentCourier.cancellationsCount} annulation{currentCourier.cancellationsCount > 1 ? 's' : ''} au total du compte, livrées des 100 dernières chargées)
                </div>
              </div>
            </div>
            <p className="text-[11px] text-neutral-400 mt-2">
              Un taux d’annulation bas inspire confiance aux clients et à l’administration : n’annulez une course acceptée qu’en cas d’empêchement réel.
              Les montants et compteurs ci-dessus portent sur les 100 dernières courses chargées dans l’application, pas sur tout l’historique depuis l’inscription.
            </p>
            <h3 className="font-display font-extrabold text-ink mt-5 mb-2.5">Historique des courses terminées</h3>
            {delivered.length === 0 ? (
              <EmptyState text="Aucune livraison terminée pour le moment." />
            ) : (
              <div className="space-y-2">
                {delivered.map((d) => (
                  <div key={d.id} className="flex items-center justify-between bg-white border border-neutral-200/80 rounded-2xl px-4 py-3 shadow-sm">
                    <div className="min-w-0">
                      <div className="text-sm font-bold text-ink truncate">{d.dropoffLabel}</div>
                      <div className="text-xs text-neutral-500">{formatDateTime(d.deliveredAt)}</div>
                    </div>
                    <span className="font-display font-extrabold text-emerald-700 shrink-0 ml-2 tabular-nums">+{formatPrice(d.price)}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="flex items-center gap-2 mt-4 justify-center">
              <Stars value={currentCourier.ratingAvg} size={15} />
              <span className="text-xs text-neutral-500">Note moyenne : {currentCourier.ratingAvg.toFixed(1)}/5 ({currentCourier.ratingCount} avis)</span>
            </div>
          </div>
        )}

        {tab === 'stats' && (
          <div>
            <p className="text-[11px] text-neutral-500 bg-white border border-neutral-200/80 rounded-2xl px-3.5 py-2.5 mb-3 leading-relaxed">
              Périmètre honnête : les livrées, le mois et les communes portent sur les <b>100 dernières courses chargées</b> ;
              les annulations sont le <b>compteur total du compte</b>. Le taux mélange donc ces deux périmètres : il est indicatif, pas un total depuis l’inscription.
            </p>
            {/* Taux de livraison */}
            <div className="bg-brand rounded-3xl p-5 flex items-center justify-between shadow-card">
              <div>
                <div className="text-white/85 text-sm font-semibold">Taux de livraison</div>
                <div className="font-display text-white font-extrabold text-5xl mt-1 tabular-nums">
                  {(Math.round(deliveryRatePct * 10) / 10).toFixed(1).replace('.', ',')} %
                </div>
                <div className="text-white/85 text-sm mt-1.5">
                  {delivered.length} livrée{delivered.length > 1 ? 's' : ''} sur {finishedTotal} au total
                </div>
              </div>
              <svg width="86" height="86" viewBox="0 0 86 86" className="shrink-0" aria-hidden="true">
                <circle cx="43" cy="43" r="34" fill="none" stroke="rgba(255,255,255,0.3)" strokeWidth="8" />
                <circle
                  cx="43" cy="43" r="34" fill="none" stroke="#ffffff" strokeWidth="8" strokeLinecap="round"
                  strokeDasharray={2 * Math.PI * 34}
                  strokeDashoffset={2 * Math.PI * 34 * (1 - deliveryRatePct / 100)}
                  transform="rotate(-90 43 43)"
                />
                <text x="43" y="48" textAnchor="middle" fill="#ffffff" fontSize="15" fontWeight="800">
                  {Math.round(deliveryRatePct)} %
                </text>
              </svg>
            </div>

            {/* Répartition des livraisons */}
            <h3 className="font-display font-extrabold text-ink mt-5 mb-2.5">Répartition des livraisons</h3>
            <div className="grid grid-cols-2 gap-3">
              <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
                <div className="w-9 h-9 rounded-2xl bg-violet-100 flex items-center justify-center">
                  <Truck className="w-5 h-5 text-violet-600" />
                </div>
                <div className="font-display font-extrabold text-2xl text-ink mt-2 tabular-nums">{activeRuns.length}</div>
                <div className="text-xs text-neutral-500">En cours</div>
              </div>
              <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
                <div className="w-9 h-9 rounded-2xl bg-emerald-100 flex items-center justify-center">
                  <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                </div>
                <div className="font-display font-extrabold text-2xl text-emerald-600 mt-2 tabular-nums">{delivered.length}</div>
                <div className="text-xs text-neutral-500">Livrées (100 dernières courses chargées)</div>
              </div>
              <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
                <div className="w-9 h-9 rounded-2xl bg-amber-100 flex items-center justify-center">
                  <Clock className="w-5 h-5 text-amber-600" />
                </div>
                <div className="font-display font-extrabold text-2xl text-ink mt-2 tabular-nums">{deliveredThisMonth.length}</div>
                <div className="text-xs text-neutral-500">Livrées ce mois-ci (100 dernières chargées)</div>
              </div>
              <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
                <div className="w-9 h-9 rounded-2xl bg-red-100 flex items-center justify-center">
                  <XCircle className="w-5 h-5 text-red-500" />
                </div>
                <div className="font-display font-extrabold text-2xl text-red-500 mt-2 tabular-nums">{cancelledCount}</div>
                <div className="text-xs text-neutral-500">Annulées (compteur total du compte)</div>
              </div>
            </div>

            {/* Top communes de livraison */}
            <h3 className="font-display font-extrabold text-ink mt-5 mb-2.5">Top communes de livraison (100 dernières courses chargées)</h3>
            {topAreas.length === 0 ? (
              <EmptyState text="Aucune livraison terminée pour le moment : tes communes apparaîtront ici après tes premières livraisons." />
            ) : (
              <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card space-y-3.5">
                {topAreas.map((a) => (
                  <div key={a.name}>
                    <div className="flex items-center justify-between text-sm">
                      <span className="font-bold text-ink">{a.name}</span>
                      <span className="text-neutral-500 tabular-nums">
                        {a.count} ({delivered.length > 0 ? Math.round((a.count / delivered.length) * 100) : 0} %)
                      </span>
                    </div>
                    <div className="h-2 bg-neutral-100 rounded-full mt-1.5 overflow-hidden">
                      <div
                        className="h-full bg-brand rounded-full"
                        style={{ width: `${topAreas[0].count > 0 ? (a.count / topAreas[0].count) * 100 : 0}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
            <p className="text-[11px] text-neutral-400 mt-3">
              Le taux de livraison = livrées (100 dernières chargées) ÷ (livrées chargées + annulations totales du compte) : périmètres différents, taux indicatif.
              Les communes sont déduites du point de livraison GPS de chaque course terminée chargée.
            </p>
          </div>
        )}

        {tab === 'abonnement' && <SubscriptionPanel saspayReturn={saspayReturn} />}
        {tab === 'notifications' && (
          <div className="space-y-3">
            <button
              type="button"
              onClick={() => setTab('demandes')}
              className="inline-flex items-center gap-2 bg-white border border-neutral-200/80 shadow-sm px-3.5 py-2 rounded-full font-bold text-xs text-ink hover:border-brand transition"
            >
              <ChevronLeft className="w-4 h-4" /> Retour aux demandes
            </button>
            <NotificationCenter title="Mes notifications" />
          </div>
        )}
        {tab === 'profil' && <CourierProfilePanel />}
      </div>

      {/* Dock flottant sombre façon Screen 2 */}
      <div className="fixed bottom-3 inset-x-0 z-40 pointer-events-none">
        <div className="max-w-md mx-auto px-3">
          <div
            ref={tabsRef}
            className="bg-ink rounded-full p-1.5 shadow-dock flex items-center gap-1 overflow-x-auto soutra-no-scrollbar pointer-events-auto border border-white/10"
            role="tablist"
            aria-label="Sections livreur"
          >
            {(
              [
                { key: 'demandes', label: offers.length ? `⚡ Offre (${offers.length})` : `Demandes${available.length ? ` (${available.length})` : ''}` },
                { key: 'courses', label: `Courses${activeRuns.length ? ` (${activeRuns.length})` : ''}` },
                { key: 'gains', label: 'Gains' },
                { key: 'stats', label: 'Statistiques' },
                { key: 'abonnement', label: 'Abonnement' },
                { key: 'profil', label: 'Profil' },
              ] as { key: Tab; label: string }[]
            ).map((t) => (
              <button
                key={t.key}
                data-active={tab === t.key}
                onClick={() => setTab(t.key)}
                className={`shrink-0 whitespace-nowrap px-4 py-2.5 rounded-full font-bold text-xs transition ${
                  tab === t.key
                    ? 'bg-brand text-white shadow-sm'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Écran Abonnement ─────────────────────────────────────────────────────────

function SubscriptionPanel({ saspayReturn = false }: { saspayReturn?: boolean }) {
  const store = useStore();
  const { state, currentCourier } = store;
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState('');
  // Lot V4 : code promo + parrainage
  const [promoInput, setPromoInput] = useState('');
  const [promoMsg, setPromoMsg] = useState('');
  const [promoBusy, setPromoBusy] = useState(false);
  const [returnElapsed, setReturnElapsed] = useState(0);
  const [rechecking, setRechecking] = useState(false);
  useEffect(() => {
    if (!saspayReturn) return;
    setReturnElapsed(0);
    const started = Date.now();
    const id = window.setInterval(() => {
      const sec = Math.floor((Date.now() - started) / 1000);
      setReturnElapsed(sec);
      if (sec >= 90) window.clearInterval(id);
    }, 1000);
    return () => window.clearInterval(id);
  }, [saspayReturn]);
  if (!currentCourier) return null;

  const submitPromo = async () => {
    if (promoBusy) return;
    setPromoBusy(true);
    setPromoMsg('');
    try {
      const msg = await store.redeemPromoCode(promoInput);
      setPromoMsg(msg);
      if (msg.startsWith('✅')) setPromoInput('');
    } catch {
      setPromoMsg('Le code promo n’a pas pu être vérifié (connexion). Réessaie.');
    } finally {
      setPromoBusy(false);
    }
  };

  const myReferrals = state.referrals.filter((r) => r.referrerCourierId === currentCourier.id);
  const shareReferral = () => {
    if (!currentCourier.referralCode) return;
    const text = encodeURIComponent(
      `🏍️ Tu es livreur moto à Abidjan ? Rejoins SOUTRAMOTOR : 0 % de commission, tu gardes 100 % de tes courses pour 2 000 F/mois. Inscris-toi sur https://www.soutramotor.com et utilise mon code parrain : ${currentCourier.referralCode}`,
    );
    window.open(`https://wa.me/?text=${text}`, '_blank');
  };

  const startSaspay = async () => {
    if (paying) return;
    setPayError('');
    setPaying(true);
    try {
      const err = await store.startSaspaySubscription();
      if (err) {
        setPayError(err);
        setPaying(false);
      } else {
        window.setTimeout(() => {
          setPaying(false);
          setPayError('La redirection vers le paiement n’est pas partie : vérifie ta connexion, puis réessaie. Ne paie pas deux fois si une page de paiement s’est ouverte.');
        }, 15_000);
      }
    } catch {
      setPayError('Le paiement n’a pas pu démarrer (connexion). Vérifie ton internet et réessaie.');
      setPaying(false);
    }
  };

  // Retour de paiement : vérification bornée à 90 s, jamais de spinner éternel.
  const recheckPayment = async () => {
    if (rechecking) return;
    setRechecking(true);
    try {
      const anyStore = store as unknown as Record<string, unknown>;
      const fn = (anyStore.refresh ?? anyStore.refreshData) as (() => Promise<void>) | undefined;
      if (fn) await fn.call(anyStore);
    } catch {
      /* le message borné reste affiché */
    } finally {
      setRechecking(false);
    }
  };
  const sub = subscriptionOf(state, currentCourier.id);
  const active = isSubscriptionActive(sub);
  // Validation AVANT paiement (Marc, 14 déc.) : pas de bouton paiement tant
  // que l'admin n'a pas validé le dossier. Refus = aucun argent pris.
  const docsComplete = Boolean(
    (currentCourier.hasPhoto ?? currentCourier.photoUrl) &&
    (currentCourier.hasIdCard ?? currentCourier.idCardUrl) &&
    (currentCourier.hasIdCardBack ?? currentCourier.idCardBackUrl),
  );
  const canPay = currentCourier.verified && !currentCourier.suspended;
  const paymentStatus = (store as unknown as Record<string, unknown>).paymentReturnStatus as string | undefined;
  const returnConfirmed = saspayReturn && paymentStatus === 'confirmed';
  const returnVerifying = saspayReturn && !returnConfirmed &&
    (paymentStatus === 'verifying' || (paymentStatus !== 'unconfirmed' && returnElapsed < 90));
  const returnUnconfirmed = saspayReturn && !returnConfirmed &&
    (paymentStatus === 'unconfirmed' || returnElapsed >= 90);

  return (
    <div>
      <div className="bg-ink rounded-3xl p-5 text-center shadow-card">
        <div className="text-neutral-400 text-xs font-bold uppercase tracking-widest">Abonnement livreur</div>
        <div className="font-display text-white font-extrabold text-4xl mt-2 tabular-nums">{formatPrice(SUBSCRIPTION_PRICE)}<span className="text-base text-neutral-400"> / mois</span></div>
        <ul className="text-left text-sm text-neutral-300 mt-4 space-y-1.5">
          <li>✅ Accès illimité aux demandes des clients</li>
          <li>✅ 0 % de commission — 100 % du prix pour toi</li>
          <li>✅ Badge « identité vérifiée » après vérification automatique photo/pièce par IA (administration en cas de doute) — plaque déclarée non vérifiée, abonnement seul ne donne pas le badge</li>
        </ul>
      </div>

      {active && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-3xl p-4 mt-4 text-center">
          <BadgeCheck className="w-8 h-8 mx-auto text-emerald-600" />
          <p className="font-extrabold text-emerald-800 mt-1">Ton abonnement est actif jusqu’au {formatDate(sub?.effectiveEndsAt ?? sub?.endsAt ?? null)}</p>
          {(sub?.daysRemaining !== undefined || Boolean(sub?.deferredDays)) && (
            <p className="text-xs text-emerald-700 mt-1">
              {sub?.daysRemaining !== undefined ? `${sub.daysRemaining} jour(s) restant(s). ` : ''}
              {sub?.deferredDays ? `${sub.deferredDays} jour(s) en crédit différé sont inclus dans cette date.` : ''}
            </p>
          )}
          <p className="text-xs text-emerald-700 mt-1">
            {canPay
              ? 'Tu peux renouveler à tout moment : le renouvellement ajoutera 30 jours après confirmation du paiement.'
              : 'Tes jours déjà payés sont conservés : le décompte est gelé jusqu’à la validation de ton dossier.'}
          </p>
        </div>
      )}

      {!active && sub?.frozen && (
        <div className="bg-amber-50 border border-amber-300 rounded-3xl p-4 mt-4 text-center">
          <p className="font-extrabold text-amber-900">Abonnement gelé — jours conservés</p>
          <p className="text-xs text-amber-800 mt-1 leading-relaxed">
            {sub.effectiveEndsAt ? `Fin effective : ${formatDate(sub.effectiveEndsAt)}. ` : ''}
            {sub.deferredDays ? `${sub.deferredDays} jour(s) en crédit différé. ` : ''}
            Le décompte reprendra après {sub.freezeReason === 'suspension' ? 'la levée de la suspension' : 'la validation de ton dossier'}.
          </p>
        </div>
      )}

      {/* Retour de la page de paiement SasPay (?saspay=retour) */}
      {returnVerifying && (
        <div className="bg-blue-50 border border-blue-200 rounded-3xl p-4 mt-4 text-center">
          <Loader2 className="w-7 h-7 mx-auto text-blue-600 animate-spin" />
          <p className="font-extrabold text-blue-800 mt-1">Retour du paiement : vérification en cours…</p>
          <p className="text-xs text-blue-700 mt-1 leading-relaxed">
            Ton paiement n’est pas encore confirmé par l’opérateur. Si tu as validé le paiement,
            l’activation est automatique dès la confirmation (vérification pendant 90 secondes maximum).
            Ne paie pas une deuxième fois pendant cette vérification.
          </p>
        </div>
      )}
      {returnUnconfirmed && !returnVerifying && (
        <div className="bg-amber-50 border border-amber-300 rounded-3xl p-4 mt-4 text-center">
          <p className="font-extrabold text-amber-900">Activation non confirmée après 90 secondes</p>
          <p className="text-xs text-amber-800 mt-1 leading-relaxed">
            Le paiement a pu être refusé, abandonné, ou la confirmation peut encore arriver.
            Vérifie d’abord si ton compte Mobile Money a été débité : si oui, ne repayes pas et
            contacte le support avec l’heure du paiement ; si non, tu peux réessayer le paiement.
          </p>
          <button
            onClick={() => void recheckPayment()}
            disabled={rechecking}
            className="mt-3 bg-ink disabled:bg-neutral-400 text-white font-bold px-5 py-2.5 rounded-full text-sm"
          >
            {rechecking ? 'Vérification…' : 'Réessayer la vérification'}
          </button>
          <SupportWhatsAppButton
            className="mt-2"
            message="Bonjour SOUTRAMOTOR, j’ai payé mon abonnement livreur mais il n’est toujours pas activé. Pouvez-vous vérifier ?"
          />
        </div>
      )}
      {returnConfirmed && (
        <div className="bg-emerald-50 border border-emerald-300 rounded-3xl p-4 mt-4 text-center">
          <p className="font-extrabold text-emerald-800">✅ Paiement confirmé — abonnement activé !</p>
          <p className="text-xs text-emerald-700 mt-1">
            Ton paiement en ligne a bien été confirmé par l’opérateur et ton abonnement est actif.
          </p>
        </div>
      )}

      {!canPay && (
        <div className={`rounded-3xl p-4 mt-4 text-center border ${currentCourier.suspended || currentCourier.verificationRefusedAt ? 'bg-red-50 border-red-200' : 'bg-peach border-peach-border'}`}>
          <p className={`font-extrabold ${currentCourier.suspended || currentCourier.verificationRefusedAt ? 'text-red-800' : 'text-ink'}`}>
            {currentCourier.suspended
              ? 'Compte suspendu — paiement impossible'
              : currentCourier.verificationRefusedAt
                ? 'Dossier refusé — paiement impossible'
                : docsComplete
                  ? 'Dossier en cours de vérification par SOUTRAMOTOR'
                  : 'Dossier incomplet'}
          </p>
          <p className="text-xs text-neutral-600 mt-1 leading-relaxed">
            {currentCourier.suspended
              ? 'Contacte l’administration SOUTRAMOTOR. Aucun paiement n’est accepté pendant la suspension.'
              : currentCourier.verificationRefusedAt
                ? 'Seul l’admin peut lever ce refus : contacte le support. Corriger tes documents ne suffit pas. Aucun argent ne t’a été pris.'
                : docsComplete
                  ? 'Tu pourras payer ton abonnement dès validation. Aucun argent ne t’est demandé avant : si ton dossier est refusé, tu n’auras rien payé.'
                  : 'Ajoute ta photo et ta pièce d’identité : ton dossier sera vérifié avant tout paiement.'}
          </p>
        </div>
      )}
      {canPay && (<>
          {/* Paiement en ligne (SasPay) */}
          <div className="bg-white border-2 border-emerald-500/40 rounded-3xl p-4 mt-4 shadow-card">
            <p className="font-display font-extrabold text-ink flex items-center gap-1.5">
              <Zap className="w-4 h-4 text-emerald-600" />
              {active ? 'Renouveler — paiement en ligne' : 'Paiement en ligne — activation automatique'}
            </p>
            <p className="text-xs text-neutral-500 mt-1 leading-relaxed">
              MTN Money ou Wave : paie en ligne, ton abonnement s’active
              automatiquement dès que l’opérateur confirme le paiement.
            </p>
            <button
              onClick={startSaspay}
              disabled={paying}
              className="w-full mt-3 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white font-bold py-3.5 rounded-full transition flex items-center justify-center gap-2 shadow-sm"
            >
              {paying && <Loader2 className="w-5 h-5 animate-spin" />}
              {paying ? 'Redirection vers le paiement…' : `Payer ${formatPrice(SUBSCRIPTION_PRICE)} avec Mobile Money`}
            </button>
            {payError && <p className="text-xs font-bold text-red-600 mt-2">{payError}</p>}
          </div>

          {!active && (
            <div className="bg-peach border border-peach-border rounded-3xl p-4 mt-3 text-center">
              <p className="text-sm font-bold text-brand-dark leading-relaxed">
                Sans abonnement actif, tu ne peux pas recevoir de livraisons. Paie en ligne : l’activation est automatique après confirmation du paiement par l’opérateur.
              </p>
            </div>
          )}
      </>)}

      {/* Code promo */}
      {canPay && (
      <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 mt-4 shadow-card">
        <p className="font-display font-extrabold text-ink flex items-center gap-1.5">
          🎟️ Un code promo ?
        </p>
        <p className="text-xs text-neutral-500 mt-1">
          Les codes promo SOUTRAMOTOR ajoutent des jours gratuits à ton abonnement.
        </p>
        <div className="flex gap-2 mt-3">
          <input
            value={promoInput} maxLength={40}
            onChange={(e) => setPromoInput(e.target.value.toUpperCase())}
            placeholder="Ex. BIENVENUE7 (8 à 40 caractères)"
            className="flex-1 min-w-0 bg-canvas border border-neutral-200 rounded-2xl px-3.5 py-2.5 outline-none font-bold text-ink placeholder:font-normal focus:border-brand text-sm uppercase"
          />
          <button
            onClick={() => void submitPromo()}
            disabled={promoBusy || !promoInput.trim()}
            className="bg-ink disabled:bg-neutral-300 text-white font-bold px-4 rounded-2xl text-sm shrink-0"
          >
            {promoBusy ? '…' : 'Utiliser'}
          </button>
        </div>
        {promoMsg && (
          <p className={`text-xs font-semibold mt-2 ${promoMsg.startsWith('✅') ? 'text-emerald-700' : 'text-red-600'}`}>
            {promoMsg}
          </p>
        )}
      </div>
      )}

      {/* Parrainage */}
      <div className="bg-ink rounded-3xl p-5 mt-4 shadow-card">
        <p className="font-display font-extrabold text-white flex items-center gap-1.5">🤝 Parrainez un livreur</p>
        <p className="text-xs text-neutral-400 mt-1 leading-relaxed">
          Pour chaque livreur qui s’inscrit avec ton code et active son premier abonnement,
          tu reçois <b className="text-white">+7 jours d’abonnement offerts</b>.
        </p>
        {currentCourier.referralCode ? (
          <>
            <div className="bg-neutral-900 border border-neutral-700 rounded-2xl py-3 mt-3 text-center">
              <div className="text-[10px] font-bold text-neutral-400 uppercase tracking-widest">Ton code parrain</div>
              <div className="font-display text-2xl font-extrabold tracking-widest text-brand mt-0.5 tabular-nums">{currentCourier.referralCode}</div>
            </div>
            <button
              onClick={shareReferral}
              className="w-full mt-3 bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-3 rounded-full transition"
            >
              💬 Partager sur WhatsApp
            </button>
            <p className="text-[11px] text-neutral-500 mt-2 text-center">
              {myReferrals.length === 0
                ? 'Aucun filleul pour le moment — partage ton code pour commencer.'
                : `${myReferrals.length} filleul(s) inscrit(s) avec ton code · ${myReferrals.filter((r) => r.bonusApplied).length} bonus de +7 jours déjà reçu(s).`}
            </p>
          </>
        ) : (
          <p className="text-xs text-neutral-500 mt-2">
            Ton code parrain sera généré dès la complétion de ton profil livreur.
          </p>
        )}
      </div>
    </div>
  );
}

// ─── Profil livreur modifiable + assistance ──────────────────────────────────
// Plaque / ville / zone / photo modifiables. Avertissement honnête : changer
// la plaque ou la photo demande une nouvelle validation par l’administration
// (le badge « vérifié » peut repasser en attente le temps du contrôle).
// Enregistrement via RPC update_courier_profile si elle existe, sinon mise à
// jour directe de sa propre ligne couriers (RLS propriétaire).

function CourierProfilePanel() {
  const store = useStore();
  const { currentCourier, currentProfile } = store;
  const [name, setName] = useState(currentCourier?.name ?? '');
  const [plate, setPlate] = useState(currentCourier?.plate ?? '');
  const [city, setCity] = useState(currentCourier?.city ?? 'Abidjan');
  const [zone, setZone] = useState(currentCourier?.zone ?? 'Cocody');
  const [photoUrl, setPhotoUrl] = useState<string | null>(currentCourier?.photoUrl ?? null);
  // C15 : remplacement recto/verso possible ici (avant : aucun champ,
  // impasse quand l'IA demandait de renvoyer les documents).
  const [idCardUrl, setIdCardUrl] = useState<string | null>(currentCourier?.idCardUrl ?? null);
  const [idCardBackUrl, setIdCardBackUrl] = useState<string | null>(currentCourier?.idCardBackUrl ?? null);
  // Identité changée UNIQUEMENT si l'utilisateur choisit un nouveau
  // fichier ou modifie la plaque : la simple ouverture du profil (ou le
  // chargement asynchrone des documents) ne retire plus le badge.
  const [docsDirty, setDocsDirty] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [saving, setSaving] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarMsg, setAvatarMsg] = useState('');
  const [avatarErr, setAvatarErr] = useState('');
  const avatarRef = useRef<HTMLInputElement>(null);
  const photoRef = useRef<HTMLInputElement>(null);
  const idRef = useRef<HTMLInputElement>(null);
  const idBackRef = useRef<HTMLInputElement>(null);
  // Assistance livreur
  const [helpCategory, setHelpCategory] = useState('autre');
  const [helpMessage, setHelpMessage] = useState('');
  const [helpBusy, setHelpBusy] = useState(false);
  const [helpMsg, setHelpMsg] = useState('');
  const [myReports, setMyReports] = useState<{ id: string; category: string; message: string; status: string; createdAt: string }[]>([]);
  const [reportsNonce, setReportsNonce] = useState(0);

  // Documents actuels via la RPC documents (soi uniquement).
  useEffect(() => {
    if (!currentCourier?.id) return;
    let cancelled = false;
    void (async () => {
      try {
        const docs = await store.getCourierDocuments(currentCourier.id);
        if (cancelled || !docs) return;
        // Ne jamais écraser un fichier que l'utilisateur vient de choisir.
        setPhotoUrl((v) => v ?? docs.photoUrl);
        setIdCardUrl((v) => v ?? docs.idCardUrl);
        setIdCardBackUrl((v) => v ?? docs.idCardBackUrl);
      } catch { /* l’utilisateur peut re-choisir ses documents */ }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentCourier?.id]);

  useEffect(() => {
    if (!currentProfile?.id) return;
    let cancelled = false;
    void (async () => {
      try {
        const { data, error: err } = await withTimeout(
          Promise.resolve(
            requireSupabase()
              .from('support_reports')
              .select('id, category, message, status, created_at')
              .eq('reporter_id', currentProfile.id)
              .order('created_at', { ascending: false })
              .limit(10),
          ),
          12_000,
        );
        if (cancelled || err || !data) return;
        setMyReports((data as { id: string; category: string; message: string; status: string; created_at: string }[])
          .map((r) => ({ id: r.id, category: r.category, message: r.message, status: r.status, createdAt: r.created_at })));
      } catch {
        /* liste simplement vide si la lecture échoue */
      }
    })();
    return () => { cancelled = true; };
  }, [currentProfile?.id, reportsNonce]);

  if (!currentCourier) return null;
  const zones = city === 'Abidjan' ? ABIDJAN_AREAS : ['Centre-ville', 'Commerce', 'Gare', 'Université', 'Périphérie'];
  const identityChanged =
    name.trim() !== currentCourier.name
    || plate.trim().toUpperCase() !== currentCourier.plate.toUpperCase() || docsDirty;
  const docsComplete = Boolean(
    (currentCourier.hasPhoto ?? currentCourier.photoUrl) &&
    (currentCourier.hasIdCard ?? currentCourier.idCardUrl) &&
    (currentCourier.hasIdCardBack ?? currentCourier.idCardBackUrl),
  );

  const save = async () => {
    if (saving) return;
    if (name.trim().length < 2 || name.trim().length > 80) return setError('Ton nom complet est obligatoire (80 caractères maximum, comme sur ta pièce).');
    if (!plate.trim() || plate.trim().length < 4 || plate.trim().length > 20) return setError('Vérifie l’immatriculation de ta moto : elle semble incomplète.');
    if (!photoUrl) return setError('Ta photo est obligatoire : aucun livreur anonyme sur SOUTRAMOTOR.');
    if (!idCardUrl) return setError('Le RECTO de ta pièce d’identité est obligatoire.');
    if (!idCardBackUrl) return setError('Le VERSO de ta pièce d’identité est obligatoire : retourne ta pièce.');
    setError(''); setSaved(''); setSaving(true);
    try {
      // Enregistrement du dossier complet (photo + recto + verso) :
      // si l'identité a changé, le serveur retire le badge et la
      // vérification automatique repart ; sinon le badge est conservé.
      const result = await withTimeout(
        store.registerCourier({
          name: name.trim(), phone: currentCourier.phone,
          plate: plate.trim().toUpperCase(), city, zone,
          photoUrl, idCardUrl, idCardBackUrl,
        }),
        30_000,
      );
      if (result.status === 'error') {
        setError(result.message ?? 'Ton profil n’a pas pu être enregistré. Réessaie.');
        return;
      }
      setDocsDirty(false);
      setSaved(
        identityChanged
          ? 'Profil enregistré. Comme tu as changé ton nom, ta plaque ou tes documents, la vérification automatique repart toute seule : badge validé si tout concorde, sinon administration en cas de doute.'
          : 'Profil enregistré.',
      );
      if (result.message) setSaved((v) => `${v} ${result.message}`);
    } catch {
      setError('Ton profil n’a pas pu être enregistré (connexion ou refus du serveur). Vérifie ton internet et réessaie ; si ça persiste, contacte le support ci-dessous.');
    } finally {
      setSaving(false);
    }
  };

  const sendHelp = async () => {
    if (helpBusy) return;
    if (helpMessage.trim().length < 5) { setHelpMsg('Décris ton problème en quelques mots (5 caractères minimum).'); return; }
    if (helpMessage.trim().length > 1000) { setHelpMsg('Message trop long (1 000 caractères maximum).'); return; }
    setHelpBusy(true); setHelpMsg('');
    try {
      const ok = await store.submitSupportReport({ deliveryId: null, category: helpCategory, message: helpMessage.trim() });
      if (ok) {
        setHelpMessage('');
        setHelpMsg('Signalement envoyé à l’équipe SOUTRAMOTOR. Tu peux suivre son statut ci-dessous.');
        setReportsNonce((n) => n + 1);
      } else {
        setHelpMsg('L’envoi a échoué (connexion). Réessaie, ou écris au support sur WhatsApp ci-dessous.');
      }
    } catch {
      setHelpMsg('L’envoi a échoué (connexion). Réessaie, ou écris au support sur WhatsApp ci-dessous.');
    } finally {
      setHelpBusy(false);
    }
  };

  const saveCourierAvatar = async (file: File) => {
    setAvatarMsg(''); setAvatarErr(''); setAvatarBusy(true);
    try {
      const url = await fileToCourierAvatarDataUrl(file);
      const ok = await store.updateMyAvatar(url);
      if (ok) setAvatarMsg('✅ Photo de profil enregistrée : elle est visible par le client pendant la course.');
      else setAvatarErr('La photo n’a pas pu être enregistrée. Vérifie ta connexion et réessaie.');
    } catch (e) {
      setAvatarErr(e instanceof Error ? e.message : 'Photo refusée.');
    } finally {
      setAvatarBusy(false);
    }
  };

  const inputCls =
    'w-full border border-neutral-200 rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink placeholder:font-normal focus:border-brand focus:ring-2 focus:ring-brand/15 text-sm bg-canvas transition';
  const reportLabel = (st: string) => st === 'resolu' ? 'Résolu' : st === 'en_cours' ? 'En cours' : 'Nouveau';

  return (
    <div className="space-y-4">
      <div className="bg-white border border-neutral-200/80 rounded-3xl p-5 shadow-card">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-display font-extrabold text-ink">Mon profil livreur</h3>
          <CourierVerificationBadge verified={currentCourier.verified} docsComplete={docsComplete} />
        </div>
        <div className="mt-3 flex items-center gap-3 bg-canvas border border-neutral-200/70 rounded-2xl p-3">
          <img src={currentProfile?.avatarUrl || '/mascotte.webp'} alt="Photo de profil livreur" className="w-16 h-16 rounded-full object-cover border-2 border-white shadow shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="text-sm font-extrabold text-ink">Photo de profil visible par le client</div>
            <p className="text-[11px] text-neutral-500 leading-snug mt-0.5">Elle s’affiche sur la carte de suivi et sur ta fiche pendant la course.</p>
            {avatarMsg && <p className="text-[11px] font-semibold text-emerald-700 mt-1">{avatarMsg}</p>}
            {avatarErr && <p className="text-[11px] font-semibold text-red-600 mt-1">{avatarErr}</p>}
          </div>
          <button type="button" onClick={() => avatarRef.current?.click()} disabled={avatarBusy}
            className="bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white text-xs font-bold px-3.5 py-2.5 rounded-full shrink-0 shadow-sm transition">
            {avatarBusy ? '…' : currentProfile?.avatarUrl ? 'Changer' : 'Choisir'}
          </button>
          <input ref={avatarRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void saveCourierAvatar(f); }} />
        </div>
        <p className="text-xs text-neutral-500 mt-1.5 leading-relaxed">
          Téléphone du compte : {currentCourier.phone} (identifiant de connexion, non modifiable ici).
          Tu peux corriger ton nom, ta plaque, ta ville, ta zone, ta photo et ta pièce d’identité
          (recto + verso). <b>Attention :</b> changer le nom, la plaque ou les documents relance
          automatiquement la vérification IA (administration en cas de doute).
          Ouvrir ce profil sans rien changer ne retire pas ton badge.
        </p>
        <div className="space-y-3 mt-3.5">
          <input value={name} maxLength={80} onChange={(e) => setName(e.target.value)}
            placeholder="Nom complet (comme sur ta pièce, 80 caractères max)" className={inputCls} />
          <input value={plate} maxLength={20} onChange={(e) => setPlate(e.target.value.toUpperCase())}
            placeholder="Immatriculation moto (ex. CI-ABJ-4521-KT)" className={inputCls} />
          <div className="grid grid-cols-2 gap-3">
            <select value={city} onChange={(e) => {
              const next = e.target.value;
              setCity(next);
              setZone(next === 'Abidjan' ? ABIDJAN_AREAS[0] : 'Centre-ville');
            }} className={inputCls}>
              {CITIES.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
            </select>
            <select value={zone} onChange={(e) => setZone(e.target.value)} className={inputCls}>
              {zones.map((z) => <option key={z} value={z}>{z}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <button onClick={() => photoRef.current?.click()}
              className="bg-canvas border-2 border-dashed border-neutral-300 rounded-2xl py-4 flex flex-col items-center gap-1.5 text-neutral-500 hover:border-brand transition">
              {photoUrl ? <img src={photoUrl} alt="Ta photo" className="w-14 h-14 rounded-full object-cover" /> : <Camera className="w-6 h-6" />}
              <span className="text-xs font-bold">{photoUrl ? 'Changer ma photo' : 'Ajouter ma photo (obligatoire)'}</span>
            </button>
            <button onClick={() => idRef.current?.click()}
              className="bg-canvas border-2 border-dashed border-neutral-300 rounded-2xl py-4 flex flex-col items-center gap-1.5 text-neutral-500 hover:border-brand transition">
              {idCardUrl ? <img src={idCardUrl} alt="Recto de ta pièce" className="w-14 h-14 rounded-xl object-cover" /> : <FileBadge className="w-6 h-6" />}
              <span className="text-xs font-bold">{idCardUrl ? 'Remplacer le RECTO' : 'Pièce RECTO (obligatoire)'}</span>
            </button>
            <button onClick={() => idBackRef.current?.click()}
              className="bg-canvas border-2 border-dashed border-neutral-300 rounded-2xl py-4 flex flex-col items-center gap-1.5 text-neutral-500 col-span-2 hover:border-brand transition">
              {idCardBackUrl ? <img src={idCardBackUrl} alt="Verso de ta pièce" className="w-14 h-14 rounded-xl object-cover" /> : <FileBadge className="w-6 h-6" />}
              <span className="text-xs font-bold">{idCardBackUrl ? 'Remplacer le VERSO' : 'Pièce VERSO (obligatoire) — retourne ta pièce'}</span>
            </button>
          </div>
          <p className="text-[11px] text-neutral-400">
            Documents flous ou illisibles ? Remplace la photo, le recto ou le verso ici :
            dès l’enregistrement, la vérification automatique repart toute seule.
          </p>
          <GeminiDisclosure />
          <input ref={photoRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) fileToDataUrl(f, (v) => { setPhotoUrl(v); setDocsDirty(true); }, setError); }} />
          <input ref={idRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) fileToDataUrl(f, (v) => { setIdCardUrl(v); setDocsDirty(true); }, setError); }} />
          <input ref={idBackRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) fileToDataUrl(f, (v) => { setIdCardBackUrl(v); setDocsDirty(true); }, setError); }} />
        </div>
        {identityChanged && (
          <p className="text-xs font-semibold text-amber-800 bg-peach border border-peach-border rounded-2xl px-3.5 py-2.5 mt-3">
            Tu as modifié ton nom, ta plaque ou tes documents : après l’enregistrement, la vérification
            automatique IA repart toute seule (administration en cas de doute).
          </p>
        )}
        {error && <p className="text-red-600 text-sm font-medium mt-3">{error}</p>}
        {saved && <p className="text-emerald-700 text-sm font-semibold mt-3">{saved}</p>}
        <button onClick={() => void save()} disabled={saving}
          className="w-full mt-3.5 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-bold py-3.5 rounded-full shadow-sm transition">
          {saving ? 'Enregistrement…' : 'Enregistrer mon profil'}
        </button>
      </div>

      <AccountSecurity />

      <div className="bg-white border border-neutral-200/80 rounded-3xl p-5 shadow-card">
        <h3 className="font-display font-extrabold text-ink">Assistance livreur</h3>
        <p className="text-xs text-neutral-500 mt-1 leading-relaxed">
          Un problème de course, de paiement d’abonnement, de code ou de compte ?
          Signale-le ici : l’équipe SOUTRAMOTOR le verra dans son espace d’administration.
        </p>
        <select value={helpCategory} onChange={(e) => setHelpCategory(e.target.value)} className={`${inputCls} mt-3`}>
          <option value="course">Problème pendant une course</option>
          <option value="paiement">Abonnement / paiement</option>
          <option value="code">Code de confirmation</option>
          <option value="compte">Mon compte / mon dossier</option>
          <option value="autre">Autre problème</option>
        </select>
        <textarea value={helpMessage} maxLength={1000} onChange={(e) => setHelpMessage(e.target.value)} rows={3}
          placeholder="Décris ton problème (que s’est-il passé ?)" className={`${inputCls} mt-2.5`} />
        <p className="text-[11px] text-neutral-400 mt-1">Message : 1 000 caractères maximum ({helpMessage.length}/1000).</p>
        {helpMsg && <p className="text-xs font-semibold text-neutral-700 mt-2">{helpMsg}</p>}
        <button onClick={() => void sendHelp()} disabled={helpBusy}
          className="w-full mt-3 bg-ink hover:bg-neutral-800 disabled:bg-neutral-300 text-white font-bold py-3 rounded-full transition">
          {helpBusy ? 'Envoi…' : 'Envoyer mon signalement'}
        </button>
        <SupportWhatsAppButton className="mt-2" message="Bonjour SOUTRAMOTOR, je suis livreur et j’ai besoin d’aide." />
        {myReports.length > 0 && (
          <div className="mt-4 space-y-2">
            <h4 className="font-bold text-sm text-ink">Mes signalements ({myReports.length} affichés, plafond 10 plus récents)</h4>
            {myReports.map((r) => (
              <div key={r.id} className="flex items-start justify-between gap-2 bg-canvas border border-neutral-200/60 rounded-2xl px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-ink truncate">{r.message}</div>
                  <div className="text-[11px] text-neutral-500">{formatDateTime(r.createdAt)} — {r.category}</div>
                </div>
                <span className="text-[11px] font-bold bg-peach text-brand-dark px-2.5 py-1 rounded-full shrink-0">{reportLabel(r.status)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

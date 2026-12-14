import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BadgeCheck, Banknote, Camera, CheckCircle2, ChevronRight, Clock, FileBadge, Loader2, Map as MapIcon,
  Navigation, Pause, Play, Truck, Wallet, XCircle, Zap,
} from 'lucide-react';
import {
  useStore, cancellationRate, formatPrice, formatDate, formatDateTime, isSubscriptionActive,
  isStalePending, isThisMonth, isToday, isThisWeek, subscriptionOf,
} from '../store';
import type { Delivery } from '../types';
import { SUBSCRIPTION_PRICE } from '../types';
import { ABIDJAN_AREAS, CITIES } from '../data';
import { haversineKm, isPickupInCourierZone, nearestArea } from '../lib/geo';
import MapView, { useGeolocation } from '../components/MapView';
import { AddressLine, EmptyState, Stars, StatusBadge } from '../components/ui';

// ─── Inscription livreur ──────────────────────────────────────────────────────

function fileToDataUrl(file: File, cb: (url: string) => void) {
  const reader = new FileReader();
  reader.onload = () => cb(String(reader.result));
  reader.readAsDataURL(file);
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
  const [sponsorCode, setSponsorCode] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const photoRef = useRef<HTMLInputElement>(null);
  const idRef = useRef<HTMLInputElement>(null);

  const zones = city === 'Abidjan' ? ABIDJAN_AREAS : ['Centre-ville', 'Commerce', 'Gare', 'Université', 'Périphérie'];

  const submit = async () => {
    if (saving) return;
    if (!name.trim()) return setError('Votre nom complet est obligatoire.');
    if (!phone.trim()) return setError('Votre numéro de téléphone est obligatoire.');
    if (!plate.trim()) return setError('L’immatriculation de la moto est obligatoire.');
    // Sécurité (décision Marc, 12 déc. 2026) : aucun livreur anonyme —
    // photo ET pièce d'identité obligatoires avant de pouvoir rouler.
    if (!photoUrl) return setError('Votre photo est obligatoire : ajoutez une photo de votre visage pour continuer.');
    if (!idCardUrl) return setError('Votre pièce d’identité est obligatoire : ajoutez une photo de votre pièce (CNI, permis…) pour continuer.');
    setError('');
    setSaving(true);
    try {
      await registerCourier({
        name, phone, plate: plate.toUpperCase(), city, zone, photoUrl, idCardUrl,
        referralCode: sponsorCode.trim() || undefined,
      });
    } catch {
      setError('L’enregistrement a échoué (problème de connexion). Réessayez.');
    } finally {
      setSaving(false);
    }
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm';

  return (
    <div>
      <h2 className="text-xl font-black text-neutral-900">Devenir livreur SOUTRAMOTOR</h2>
      <p className="text-sm text-neutral-500 mt-1">
        Abonnement unique : <b className="text-brand">{formatPrice(SUBSCRIPTION_PRICE)} / mois</b> — 0 % de commission,
        vous gardez 100 % du prix de vos livraisons.
      </p>

      <div className="space-y-3 mt-5">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nom complet" className={inputCls} />
        <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="Téléphone (WhatsApp)" inputMode="tel" className={inputCls} />
        <input value={plate} onChange={(e) => setPlate(e.target.value)} placeholder="Immatriculation moto (ex. CI-ABJ-4521-KT)" className={inputCls} />
        <div className="grid grid-cols-2 gap-3">
          <select value={city} onChange={(e) => setCity(e.target.value)} className={inputCls}>
            {CITIES.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
          </select>
          <select value={zone} onChange={(e) => setZone(e.target.value)} className={inputCls}>
            {zones.map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <button
            onClick={() => photoRef.current?.click()}
            className="border-2 border-dashed border-neutral-300 rounded-xl py-4 flex flex-col items-center gap-1.5 text-neutral-500"
          >
            {photoUrl ? (
              <img src={photoUrl} alt="Votre photo" className="w-14 h-14 rounded-full object-cover" />
            ) : (
              <Camera className="w-6 h-6" />
            )}
            <span className="text-xs font-bold">{photoUrl ? 'Photo ajoutée ✓' : 'Votre photo (obligatoire)'}</span>
          </button>
          <button
            onClick={() => idRef.current?.click()}
            className="border-2 border-dashed border-neutral-300 rounded-xl py-4 flex flex-col items-center gap-1.5 text-neutral-500"
          >
            {idCardUrl ? (
              <img src={idCardUrl} alt="Pièce d'identité" className="w-14 h-14 rounded-lg object-cover" />
            ) : (
              <FileBadge className="w-6 h-6" />
            )}
            <span className="text-xs font-bold">{idCardUrl ? 'Pièce ajoutée ✓' : 'Pièce d’identité (obligatoire)'}</span>
          </button>
          <input ref={photoRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => e.target.files?.[0] && fileToDataUrl(e.target.files[0], setPhotoUrl)} />
          <input ref={idRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => e.target.files?.[0] && fileToDataUrl(e.target.files[0], setIdCardUrl)} />
        </div>
        <p className="text-[11px] text-neutral-400">Vos documents sont transmis à l'administration SOUTRAMOTOR, qui les vérifie avant d'activer le badge « livreur vérifié » de votre profil.</p>

        <input
          value={sponsorCode}
          onChange={(e) => setSponsorCode(e.target.value.toUpperCase())}
          placeholder="Code parrain d’un autre livreur (optionnel)"
          className={inputCls}
        />
        <p className="text-[11px] text-neutral-400 -mt-1.5">
          Un livreur vous a invité ? Son code lui offrira 7 jours d’abonnement quand vous activerez le vôtre.
        </p>
      </div>

      {error && <p className="text-red-600 text-sm font-medium mt-3">{error}</p>}
      <button onClick={() => void submit()} disabled={saving} className="w-full mt-5 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-black py-3.5 rounded-2xl transition">
        {saving ? 'Enregistrement…' : 'Créer mon compte livreur'}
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
  const [photoUrl, setPhotoUrl] = useState<string | null>(currentCourier?.photoUrl ?? null);
  const [idCardUrl, setIdCardUrl] = useState<string | null>(currentCourier?.idCardUrl ?? null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const photoRef = useRef<HTMLInputElement>(null);
  const idRef = useRef<HTMLInputElement>(null);
  if (!currentCourier) return null;

  const submit = async () => {
    if (saving) return;
    if (!photoUrl) return setError('Votre photo est obligatoire : ajoutez une photo de votre visage.');
    if (!idCardUrl) return setError('Votre pièce d’identité est obligatoire : ajoutez une photo de votre pièce (CNI, permis…).');
    setError('');
    setSaving(true);
    try {
      await registerCourier({
        name: currentCourier.name, phone: currentCourier.phone, plate: currentCourier.plate,
        city: currentCourier.city, zone: currentCourier.zone, photoUrl, idCardUrl,
      });
    } catch {
      setError('L’enregistrement a échoué (problème de connexion). Réessayez.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-3 rounded-2xl p-4 bg-red-50 border-2 border-red-300">
      <p className="font-black text-red-800 text-sm">🪪 Dossier incomplet — photo et pièce d’identité obligatoires</p>
      <p className="text-xs text-red-700 mt-1 leading-relaxed">
        Pour la sécurité des clients, aucun livreur SOUTRAMOTOR n’est anonyme.
        Ajoutez votre photo et votre pièce d’identité : vous pourrez ensuite passer en ligne et recevoir des courses.
      </p>
      <div className="grid grid-cols-2 gap-3 mt-3">
        <button onClick={() => photoRef.current?.click()} className="bg-white border-2 border-dashed border-red-300 rounded-xl py-4 flex flex-col items-center gap-1.5 text-neutral-600">
          {photoUrl ? <img src={photoUrl} alt="Votre photo" className="w-14 h-14 rounded-full object-cover" /> : <Camera className="w-6 h-6" />}
          <span className="text-xs font-bold">{photoUrl ? 'Photo ajoutée ✓' : 'Votre photo (obligatoire)'}</span>
        </button>
        <button onClick={() => idRef.current?.click()} className="bg-white border-2 border-dashed border-red-300 rounded-xl py-4 flex flex-col items-center gap-1.5 text-neutral-600">
          {idCardUrl ? <img src={idCardUrl} alt="Pièce d'identité" className="w-14 h-14 rounded-lg object-cover" /> : <FileBadge className="w-6 h-6" />}
          <span className="text-xs font-bold">{idCardUrl ? 'Pièce ajoutée ✓' : 'Pièce d’identité (obligatoire)'}</span>
        </button>
        <input ref={photoRef} type="file" accept="image/*" className="hidden"
          onChange={(e) => e.target.files?.[0] && fileToDataUrl(e.target.files[0], setPhotoUrl)} />
        <input ref={idRef} type="file" accept="image/*" className="hidden"
          onChange={(e) => e.target.files?.[0] && fileToDataUrl(e.target.files[0], setIdCardUrl)} />
      </div>
      {error && <p className="text-red-600 text-sm font-medium mt-3">{error}</p>}
      <button onClick={() => void submit()} disabled={saving} className="w-full mt-3 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-black py-3 rounded-2xl transition">
        {saving ? 'Enregistrement…' : 'Valider mon dossier'}
      </button>
    </div>
  );
}

// ─── Espace livreur ───────────────────────────────────────────────────────────

type Tab = 'demandes' | 'courses' | 'gains' | 'stats' | 'abonnement';

export default function CourierHome({ openDelivery }: { openDelivery: (d: Delivery) => void }) {
  const store = useStore();
  const { state, currentCourier } = store;
  const [tab, setTab] = useState<Tab>('demandes');
  const [gpsOn, setGpsOn] = useState(false);
  // Vrai quand on revient de la page de paiement SasPay (?saspay=retour) :
  // l'écran Abonnement affiche alors un bandeau « activation en cours »
  // puis la confirmation dès que le webhook a activé l'abonnement.
  const [saspayReturn, setSaspayReturn] = useState(false);
  // Acceptation d'une demande : course en cours + message d'échec visible
  // (avant, un échec — course déjà prise, abonnement inactif — ne disait
  // rien au livreur, qui croyait à un bug de l'application).
  const [acceptingId, setAcceptingId] = useState<string | null>(null);
  const [acceptError, setAcceptError] = useState('');
  const geo = useGeolocation((lat, lng) => store.setCourierPosition(lat, lng));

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
    if (fromSaspay) setSaspayReturn(true);
    window.history.replaceState({}, '', window.location.pathname);
    // Retour SasPay : on relit l'état toutes les ~5 s pendant ~1 minute,
    // le temps que le webhook active l'abonnement (le bandeau du panneau
    // Abonnement passe alors en confirmation de succès).
    const delays = fromSaspay
      ? [0, 5000, 10000, 15000, 20000, 25000, 30000, 35000, 40000, 45000, 50000, 55000, 60000]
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

  const sub = currentCourier ? subscriptionOf(state, currentCourier.id) : undefined;
  const subActive = isSubscriptionActive(sub);

  // Demandes en attente de ma ville, enrichies pour la demande express (v10) :
  // même secteur que le livreur d'abord, puis les plus proches du retrait.
  // L'ordre d'affichage ne crée aucun droit : le premier livreur abonné qui
  // accepte remporte la course (garde atomique eq(status,'en_attente') en
  // base + policy RLS « abonné actif de la ville »).
  const available = useMemo(
    () =>
      state.deliveries
        .filter((d) => d.status === 'en_attente' && d.city === currentCourier?.city && !isStalePending(d))
        .map((d) => ({
          delivery: d,
          zoneMatch: currentCourier
            ? isPickupInCourierZone(currentCourier.zone, d.pickup, d.pickupLabel)
            : false,
          distKm: currentCourier?.position ? haversineKm(currentCourier.position, d.pickup) : null,
        }))
        .sort((a, b) => {
          if (a.delivery.priority !== b.delivery.priority) return a.delivery.priority ? -1 : 1;
          if (a.zoneMatch !== b.zoneMatch) return a.zoneMatch ? -1 : 1;
          if (a.distKm !== null && b.distKm !== null && a.distKm !== b.distKm) return a.distKm - b.distKm;
          if (a.distKm !== null && b.distKm === null) return -1;
          if (a.distKm === null && b.distKm !== null) return 1;
          return b.delivery.createdAt.localeCompare(a.delivery.createdAt);
        }),
    [state.deliveries, currentCourier?.city, currentCourier?.zone, currentCourier?.position],
  );
  const myRuns = useMemo(
    () =>
      state.deliveries
        .filter((d) => d.courierId === currentCourier?.id)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [state.deliveries, currentCourier?.id],
  );
  const activeRuns = myRuns.filter((d) => ['acceptee', 'recuperee', 'en_route'].includes(d.status));

  const delivered = myRuns.filter((d) => d.status === 'livree');
  const gainsToday = delivered.filter((d) => isToday(d.deliveredAt)).reduce((s, d) => s + d.price, 0);
  const gainsWeek = delivered.filter((d) => isThisWeek(d.deliveredAt)).reduce((s, d) => s + d.price, 0);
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

  if (!currentCourier) return <CourierRegister />;

  const city = CITIES.find((c) => c.name === currentCourier.city) ?? CITIES[0];
  const onlineCouriers = state.couriers.filter((c) => c.online && c.position && c.city === currentCourier.city);

  const toggleGps = () => {
    if (gpsOn) {
      geo.stop();
      setGpsOn(false);
    } else {
      const ok = geo.start();
      setGpsOn(ok);
      if (!ok) alert('La géolocalisation n’est pas disponible sur cet appareil/navigateur.');
    }
  };

  const docsComplete = Boolean(currentCourier.photoUrl && currentCourier.idCardUrl);
  const goOnline = () => {
    if (!docsComplete) {
      alert('Dossier incomplet : ajoutez votre photo et votre pièce d’identité ci-dessus pour pouvoir passer en ligne.');
      return;
    }
    store.setOnline(true);
  };

  return (
    <div>
      {/* Carte + statut */}
      <div className="relative">
        <MapView
          center={currentCourier.position ?? city.center}
          zoom={city.zoom}
          markers={[
            ...onlineCouriers.map((c) => ({
              id: c.id,
              pos: c.position!,
              kind: 'courier' as const,
              label: `${c.name} — ${c.zone}`,
            })),
            ...(currentCourier.position
              ? [{ id: 'me', pos: currentCourier.position, kind: 'me' as const, label: 'Votre position' }]
              : []),
          ]}
          height={210}
        />
        <div className="absolute top-3 left-3 bg-white/95 backdrop-blur rounded-2xl px-3 py-2 shadow flex items-center gap-2 z-[500]">
          <span className={`w-2.5 h-2.5 rounded-full ${currentCourier.online ? 'bg-green-500' : 'bg-neutral-300'}`} />
          <span className="text-xs font-black text-neutral-800">{currentCourier.online ? 'EN LIGNE' : 'HORS LIGNE'}</span>
        </div>
      </div>

      {!docsComplete && <CompleteCourierDocs />}

      {/* Badge abonnement */}
      <div className={`mt-3 rounded-2xl p-3.5 flex items-center gap-3 ${subActive ? 'bg-green-50 border border-green-200' : 'bg-amber-50 border border-amber-200'}`}>
        <BadgeCheck className={`w-7 h-7 ${subActive ? 'text-green-600' : 'text-amber-500'}`} />
        <div className="flex-1">
          {subActive ? (
            <>
              <div className="font-black text-green-800 text-sm">Abonnement actif</div>
              <div className="text-xs text-green-700">Jusqu'au {formatDate(sub?.endsAt ?? null)} — vous pouvez accepter des courses.</div>
            </>
          ) : sub?.status === 'en_attente_validation' ? (
            <>
              <div className="font-black text-amber-800 text-sm">Paiement en attente de validation</div>
              <div className="text-xs text-amber-700">L'admin validera votre abonnement très vite.</div>
            </>
          ) : sub?.status === 'suspendu' ? (
            <>
              <div className="font-black text-red-700 text-sm">Compte suspendu</div>
              <div className="text-xs text-red-600">Contactez l'administration SOUTRAMOTOR.</div>
            </>
          ) : (
            <>
              <div className="font-black text-amber-800 text-sm">Abonnement inactif</div>
              <div className="text-xs text-amber-700">Payez {formatPrice(SUBSCRIPTION_PRICE)} pour accepter des courses.</div>
            </>
          )}
        </div>
        {!subActive && sub?.status !== 'en_attente_validation' && (
          <button onClick={() => setTab('abonnement')} className="bg-brand text-white text-xs font-black px-3 py-2 rounded-xl">
            S'abonner
          </button>
        )}
      </div>

      {/* Interrupteurs : en ligne + GPS */}
      <div className="grid grid-cols-2 gap-2 mt-3">
        <button
          onClick={() => (currentCourier.online ? store.setOnline(false) : goOnline())}
          className={`py-3 rounded-2xl font-black text-sm flex items-center justify-center gap-2 ${currentCourier.online ? 'bg-neutral-900 text-white' : 'bg-neutral-100 text-neutral-600'}`}
        >
          {currentCourier.online ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
          {currentCourier.online ? 'Me déconnecter' : 'Passer en ligne'}
        </button>
        <button
          onClick={toggleGps}
          className={`py-3 rounded-2xl font-black text-sm flex items-center justify-center gap-2 ${gpsOn ? 'bg-blue-600 text-white' : 'bg-neutral-100 text-neutral-600'}`}
        >
          <Navigation className="w-4 h-4" />
          {gpsOn ? 'GPS partagé ✓' : 'Partager ma position'}
        </button>
      </div>
      {currentCourier.position && (
        <p className="text-[11px] text-neutral-400 mt-1.5 text-center">
          Dernière position : {currentCourier.position.lat.toFixed(5)}, {currentCourier.position.lng.toFixed(5)}
          {currentCourier.positionUpdatedAt ? ` — ${formatDateTime(currentCourier.positionUpdatedAt)}` : ''}
        </p>
      )}

      {/* Onglets */}
      <div className="grid grid-cols-5 gap-1 p-1 bg-neutral-100 rounded-2xl mt-4 mb-4">
        {(
          [
            { key: 'demandes', label: `Demandes${available.length ? ` (${available.length})` : ''}` },
            { key: 'courses', label: `Courses${activeRuns.length ? ` (${activeRuns.length})` : ''}` },
            { key: 'gains', label: 'Gains' },
            { key: 'stats', label: 'Stats' },
            { key: 'abonnement', label: 'Abonnement' },
          ] as { key: Tab; label: string }[]
        ).map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`py-2 rounded-xl font-bold text-[11px] ${tab === t.key ? 'bg-neutral-900 text-white shadow' : 'text-neutral-500'}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'demandes' && (
        <div className="space-y-3">
          {acceptError && (
            <p className="text-red-600 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5 text-xs font-semibold">
              {acceptError}
            </p>
          )}
          {/* Demande express (v10) : les demandes ne sont visibles qu'en
              ligne ET avec un abonnement actif (la base l'impose déjà par
              RLS pour l'abonnement ; l'écran aligne l'affichage). */}
          {!subActive ? (
            <div className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-3">
              <p>🔒 Les demandes des clients sont réservées aux livreurs avec un abonnement actif.</p>
              <button
                onClick={() => setTab('abonnement')}
                className="mt-2.5 bg-brand text-white text-xs font-black px-3 py-2 rounded-xl"
              >
                Voir mon abonnement
              </button>
            </div>
          ) : !currentCourier.online ? (
            <div className="text-sm text-neutral-600 bg-neutral-50 border border-neutral-200 rounded-xl px-3 py-3">
              <p>Vous êtes hors ligne : les demandes des clients partent aux livreurs <b>en ligne</b>. Passez en ligne pour les recevoir en temps réel.</p>
              <button
                onClick={goOnline}
                className="mt-2.5 bg-neutral-900 text-white text-xs font-black px-3 py-2 rounded-xl"
              >
                Passer en ligne
              </button>
            </div>
          ) : available.length === 0 ? (
            <EmptyState text={`Aucune demande en attente à ${currentCourier.city} pour le moment. Restez en ligne, les nouvelles demandes arrivent en temps réel !`} />
          ) : (
            available.map(({ delivery: d, zoneMatch, distKm }) => (
              <div key={d.id} className={`bg-white border-2 rounded-2xl p-4 shadow-sm ${d.priority ? 'border-brand' : 'border-neutral-200'}`}>
                <div className="flex items-center justify-between mb-2">
                  <span className="font-black text-lg text-neutral-900">{formatPrice(d.price)}</span>
                  {d.priority ? (
                    <span className="text-[11px] font-black bg-brand text-white px-2 py-0.5 rounded-full">⚡ PRIORITAIRE</span>
                  ) : (
                    <span className="text-xs text-neutral-500">{formatDateTime(d.createdAt)}</span>
                  )}
                </div>
                <div className="space-y-1.5">
                  <AddressLine icon="pickup" label={d.pickupLabel} />
                  <AddressLine icon="dropoff" label={d.dropoffLabel} />
                </div>
                <p className="text-xs text-neutral-500 mt-2">{d.parcelDescription}</p>
                {(zoneMatch || distKm !== null) && (
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {zoneMatch && (
                      <span className="text-[11px] font-black bg-green-100 text-green-700 px-2 py-0.5 rounded-full">📍 Votre zone</span>
                    )}
                    {distKm !== null && (
                      <span className="text-[11px] font-bold bg-neutral-100 text-neutral-600 px-2 py-0.5 rounded-full">
                        Retrait à ~{distKm < 1 ? `${Math.round(distKm * 1000)} m` : `${distKm.toFixed(1).replace('.', ',')} km`} de vous
                      </span>
                    )}
                  </div>
                )}
                <button
                  disabled={acceptingId !== null}
                  onClick={async () => {
                    setAcceptError('');
                    setAcceptingId(d.id);
                    const ok = await store.acceptDelivery(d.id);
                    setAcceptingId(null);
                    if (ok) openDelivery(d);
                    else {
                      setAcceptError(
                        'Cette course n’a pas pu être acceptée : elle a peut-être déjà été prise par un autre livreur, ou votre abonnement n’est pas actif. La liste a été actualisée.',
                      );
                    }
                  }}
                  className="w-full mt-3 bg-brand text-white font-black py-2.5 rounded-xl disabled:bg-neutral-300"
                >
                  {acceptingId === d.id ? 'Acceptation…' : 'Accepter cette course'}
                </button>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'courses' && (
        <div className="space-y-3">
          {myRuns.length === 0 ? (
            <EmptyState text="Vous n'avez pas encore de course. Acceptez une demande pour commencer !" />
          ) : (
            myRuns.map((d) => (
              <button
                key={d.id}
                onClick={() => openDelivery(d)}
                className="w-full text-left bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm hover:border-brand transition"
              >
                <div className="flex items-center justify-between mb-2">
                  <span className="font-black text-neutral-900">{formatPrice(d.price)}</span>
                  <StatusBadge status={d.status} />
                </div>
                <div className="space-y-1.5">
                  <AddressLine icon="pickup" label={d.pickupLabel} />
                  <AddressLine icon="dropoff" label={d.dropoffLabel} />
                </div>
                <div className="flex items-center justify-between mt-2 text-xs text-neutral-500">
                  <span className="flex items-center gap-1"><MapIcon className="w-3.5 h-3.5" /> {d.city}</span>
                  <span className="flex items-center gap-1">Détail <ChevronRight className="w-3.5 h-3.5" /></span>
                </div>
              </button>
            ))
          )}
        </div>
      )}

      {tab === 'gains' && (
        <div>
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-neutral-950 rounded-2xl p-4">
              <Wallet className="w-5 h-5 text-brand" />
              <div className="text-white font-black text-xl mt-2">{formatPrice(gainsToday)}</div>
              <div className="text-neutral-400 text-xs">Gains du jour</div>
            </div>
            <div className="bg-brand rounded-2xl p-4">
              <Banknote className="w-5 h-5 text-white" />
              <div className="text-white font-black text-xl mt-2">{formatPrice(gainsWeek)}</div>
              <div className="text-white/80 text-xs">Gains des 7 derniers jours</div>
            </div>
          </div>
          <p className="text-xs text-neutral-500 mt-3 bg-green-50 border border-green-200 rounded-xl px-3 py-2.5">
            ✅ SOUTRAMOTOR prend <b>0 % de commission</b> : le client vous paie directement, vous gardez tout.
            Seul l'abonnement de {formatPrice(SUBSCRIPTION_PRICE)}/mois vous donne accès aux demandes.
          </p>

          {/* Statistiques du livreur (lot V4) */}
          <h3 className="font-black text-neutral-900 mt-5 mb-2 flex items-center gap-2">
            Mes statistiques
            {currentCourier.verified && (
              <span className="text-[10px] bg-green-100 text-green-700 font-bold px-2 py-0.5 rounded-full flex items-center gap-1">
                <BadgeCheck className="w-3 h-3" /> Profil vérifié
              </span>
            )}
          </h3>
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-white border border-neutral-200 rounded-2xl p-3.5 shadow-sm">
              <div className="font-black text-lg text-neutral-900">{delivered.length}</div>
              <div className="text-xs text-neutral-500">Livraisons terminées (total)</div>
              <div className="text-xs font-semibold text-neutral-600 mt-1">{deliveredThisMonth.length} ce mois-ci</div>
            </div>
            <div className="bg-white border border-neutral-200 rounded-2xl p-3.5 shadow-sm">
              <div className="font-black text-lg text-neutral-900">{formatPrice(gainsTotal)}</div>
              <div className="text-xs text-neutral-500">Gains totaux (100 % pour vous)</div>
              <div className="text-xs font-semibold text-neutral-600 mt-1">{formatPrice(gainsMonth)} ce mois-ci</div>
            </div>
            <div className="bg-white border border-neutral-200 rounded-2xl p-3.5 shadow-sm">
              <div className="font-black text-lg text-neutral-900">{currentCourier.ratingCount > 0 ? `${currentCourier.ratingAvg.toFixed(1)}/5` : '—'}</div>
              <div className="text-xs text-neutral-500">Note moyenne ({currentCourier.ratingCount} avis)</div>
            </div>
            <div className="bg-white border border-neutral-200 rounded-2xl p-3.5 shadow-sm">
              <div className={`font-black text-lg ${cancelRatePct >= 20 ? 'text-red-600' : 'text-neutral-900'}`}>{cancelRatePct} %</div>
              <div className="text-xs text-neutral-500">
                Taux d’annulation ({currentCourier.cancellationsCount} annulation{currentCourier.cancellationsCount > 1 ? 's' : ''})
              </div>
            </div>
          </div>
          <p className="text-[11px] text-neutral-400 mt-2">
            Un taux d’annulation bas inspire confiance aux clients et à l’administration : n’annulez une course acceptée qu’en cas d’empêchement réel.
          </p>
          <h3 className="font-black text-neutral-900 mt-5 mb-2">Historique des livraisons payées</h3>
          {delivered.length === 0 ? (
            <EmptyState text="Aucune livraison terminée pour le moment." />
          ) : (
            <div className="space-y-2">
              {delivered.map((d) => (
                <div key={d.id} className="flex items-center justify-between bg-white border border-neutral-200 rounded-xl px-3.5 py-3">
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-neutral-800 truncate">{d.dropoffLabel}</div>
                    <div className="text-xs text-neutral-500">{formatDateTime(d.deliveredAt)}</div>
                  </div>
                  <span className="font-black text-green-700">+{formatPrice(d.price)}</span>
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
          {/* Taux de livraison */}
          <div className="bg-brand rounded-3xl p-5 flex items-center justify-between shadow-sm">
            <div>
              <div className="text-white/80 text-sm font-semibold">Taux de livraison</div>
              <div className="text-white font-black text-5xl mt-1">
                {(Math.round(deliveryRatePct * 10) / 10).toFixed(1).replace('.', ',')} %
              </div>
              <div className="text-white/80 text-sm mt-1.5">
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
          <h3 className="font-black text-neutral-900 mt-5 mb-2">Répartition des livraisons</h3>
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
              <div className="w-9 h-9 rounded-xl bg-violet-100 flex items-center justify-center">
                <Truck className="w-5 h-5 text-violet-600" />
              </div>
              <div className="font-black text-2xl text-neutral-900 mt-2">{activeRuns.length}</div>
              <div className="text-xs text-neutral-500">En cours</div>
            </div>
            <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
              <div className="w-9 h-9 rounded-xl bg-green-100 flex items-center justify-center">
                <CheckCircle2 className="w-5 h-5 text-green-600" />
              </div>
              <div className="font-black text-2xl text-green-600 mt-2">{delivered.length}</div>
              <div className="text-xs text-neutral-500">Livrées</div>
            </div>
            <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
              <div className="w-9 h-9 rounded-xl bg-amber-100 flex items-center justify-center">
                <Clock className="w-5 h-5 text-amber-600" />
              </div>
              <div className="font-black text-2xl text-neutral-900 mt-2">{deliveredThisMonth.length}</div>
              <div className="text-xs text-neutral-500">Livrées ce mois-ci</div>
            </div>
            <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
              <div className="w-9 h-9 rounded-xl bg-red-100 flex items-center justify-center">
                <XCircle className="w-5 h-5 text-red-500" />
              </div>
              <div className="font-black text-2xl text-red-500 mt-2">{cancelledCount}</div>
              <div className="text-xs text-neutral-500">Annulées</div>
            </div>
          </div>

          {/* Top communes de livraison */}
          <h3 className="font-black text-neutral-900 mt-5 mb-2">Top communes de livraison</h3>
          {topAreas.length === 0 ? (
            <EmptyState text="Aucune livraison terminée pour le moment : vos communes apparaîtront ici après vos premières livraisons." />
          ) : (
            <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm space-y-3.5">
              {topAreas.map((a) => (
                <div key={a.name}>
                  <div className="flex items-center justify-between text-sm">
                    <span className="font-bold text-neutral-800">{a.name}</span>
                    <span className="text-neutral-500">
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
            Le taux de livraison = livraisons réussies ÷ courses terminées (livrées + annulées).
            Les communes sont déduites du point de livraison GPS de chaque course terminée.
          </p>
        </div>
      )}

      {tab === 'abonnement' && <SubscriptionPanel saspayReturn={saspayReturn} />}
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
  if (!currentCourier) return null;

  const submitPromo = async () => {
    setPromoBusy(true);
    setPromoMsg('');
    const msg = await store.redeemPromoCode(promoInput);
    setPromoMsg(msg);
    setPromoBusy(false);
    if (msg.startsWith('✅')) setPromoInput('');
  };

  const myReferrals = state.referrals.filter((r) => r.referrerCourierId === currentCourier.id);
  const shareReferral = () => {
    if (!currentCourier.referralCode) return;
    const text = encodeURIComponent(
      `🏍️ Tu es livreur moto à Abidjan ? Rejoins SOUTRAMOTOR : 0 % de commission, tu gardes 100 % de tes courses pour 2 000 F/mois. Inscris-toi sur https://soutramotor.ai.studio et utilise mon code parrain : ${currentCourier.referralCode}`,
    );
    window.open(`https://wa.me/?text=${text}`, '_blank');
  };

  const startSaspay = async () => {
    setPayError('');
    setPaying(true);
    const err = await store.startSaspaySubscription();
    // Si err vaut null, la redirection vers SasPay est en cours :
    // on laisse `paying` actif jusqu'à ce que la page quitte l'app.
    if (err) {
      setPayError(err);
      setPaying(false);
    }
  };
  const sub = subscriptionOf(state, currentCourier.id);
  const active = isSubscriptionActive(sub);

  return (
    <div>
      <div className="bg-neutral-950 rounded-3xl p-5 text-center">
        <div className="text-neutral-400 text-xs font-bold uppercase tracking-widest">Abonnement livreur</div>
        <div className="text-white font-black text-4xl mt-2">{formatPrice(SUBSCRIPTION_PRICE)}<span className="text-base text-neutral-400"> / mois</span></div>
        <ul className="text-left text-sm text-neutral-300 mt-4 space-y-1.5">
          <li>✅ Accès illimité aux demandes des clients</li>
          <li>✅ 0 % de commission — 100 % du prix pour vous</li>
          <li>✅ Badge « livreur vérifié » après contrôle des documents</li>
        </ul>
      </div>

      {active && (
        <div className="bg-green-50 border border-green-200 rounded-2xl p-4 mt-4 text-center">
          <BadgeCheck className="w-8 h-8 mx-auto text-green-600" />
          <p className="font-black text-green-800 mt-1">Votre abonnement est actif jusqu'au {formatDate(sub?.endsAt ?? null)}</p>
          <p className="text-xs text-green-700 mt-1">Vous pouvez renouveler à tout moment : le renouvellement ajoutera 30 jours automatiquement.</p>
        </div>
      )}

      {/* Retour de la page de paiement SasPay (?saspay=retour) : le
          webhook active l'abonnement quelques secondes après le retour ;
          CourierHome relit l'état toutes les ~5 s pendant ~1 minute. */}
      {saspayReturn && !(active && sub?.paymentMethod === 'saspay') && (
        <div className="bg-blue-50 border border-blue-200 rounded-2xl p-4 mt-4 text-center">
          <Loader2 className="w-7 h-7 mx-auto text-blue-600 animate-spin" />
          <p className="font-black text-blue-800 mt-1">Paiement reçu — activation automatique en cours…</p>
          <p className="text-xs text-blue-700 mt-1">
            Ne refaites pas de transfert direct : votre abonnement va s'activer tout seul dans quelques secondes.
          </p>
        </div>
      )}
      {saspayReturn && active && sub?.paymentMethod === 'saspay' && (
        <div className="bg-green-50 border border-green-300 rounded-2xl p-4 mt-4 text-center">
          <p className="font-black text-green-800">✅ Paiement reçu — abonnement activé !</p>
          <p className="text-xs text-green-700 mt-1">
            Votre paiement en ligne a bien été confirmé : l'activation est automatique, aucune validation à attendre.
          </p>
        </div>
      )}

      <>
          {/* ── Paiement en ligne (SasPay) : activation immédiate ──────── */}
          <div className="bg-white border-2 border-green-500/50 rounded-2xl p-4 mt-4">
            <p className="font-black text-neutral-900 flex items-center gap-1.5">
              <Zap className="w-4 h-4 text-green-600" />
              {active ? 'Renouveler — paiement en ligne' : 'Paiement en ligne — activation immédiate'}
            </p>
            <p className="text-xs text-neutral-500 mt-1 leading-relaxed">
              MTN Money ou Wave : payez en ligne et votre
              abonnement s'active tout seul en quelques secondes — sans
              attendre de validation.
            </p>
            <button
              onClick={startSaspay}
              disabled={paying}
              className="w-full mt-3 bg-green-600 hover:bg-green-700 disabled:opacity-60 text-white font-black py-3.5 rounded-2xl transition flex items-center justify-center gap-2"
            >
              {paying && <Loader2 className="w-5 h-5 animate-spin" />}
              {paying ? 'Redirection vers le paiement…' : `Payer ${formatPrice(SUBSCRIPTION_PRICE)} avec Mobile Money`}
            </button>
            {payError && <p className="text-xs font-bold text-red-600 mt-2">{payError}</p>}
          </div>

          {/* Paiement 100 % automatique (v9) : le transfert direct et la
              déclaration manuelle « J'ai payé » ont été supprimés — seul le
              paiement en ligne SasPay ci-dessus active l'abonnement,
              immédiatement et sans validation. */}
          {!active && (
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 mt-3 text-center">
              <p className="text-sm font-bold text-amber-800 leading-relaxed">
                Sans abonnement actif, vous ne pouvez pas recevoir de livraisons. Payez en ligne : l'activation est immédiate et automatique.
              </p>
            </div>
          )}
      </>

      {/* Code promo (lot V4) */}
      <div className="bg-white border border-neutral-200 rounded-2xl p-4 mt-4 shadow-sm">
        <p className="font-black text-neutral-900 flex items-center gap-1.5">
          🎟️ Un code promo ?
        </p>
        <p className="text-xs text-neutral-500 mt-1">
          Les codes promo SOUTRAMOTOR ajoutent des jours gratuits à votre abonnement.
        </p>
        <div className="flex gap-2 mt-3">
          <input
            value={promoInput}
            onChange={(e) => setPromoInput(e.target.value.toUpperCase())}
            placeholder="Ex. BIENVENUE7"
            className="flex-1 min-w-0 border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-bold text-neutral-900 placeholder:font-normal focus:border-brand text-sm uppercase"
          />
          <button
            onClick={() => void submitPromo()}
            disabled={promoBusy || !promoInput.trim()}
            className="bg-neutral-900 disabled:bg-neutral-300 text-white font-black px-4 rounded-xl text-sm shrink-0"
          >
            {promoBusy ? '…' : 'Utiliser'}
          </button>
        </div>
        {promoMsg && (
          <p className={`text-xs font-semibold mt-2 ${promoMsg.startsWith('✅') ? 'text-green-700' : 'text-red-600'}`}>
            {promoMsg}
          </p>
        )}
      </div>

      {/* Parrainage (lot V4) : +7 jours par filleul qui active son abonnement */}
      <div className="bg-neutral-950 rounded-2xl p-4 mt-4">
        <p className="font-black text-white flex items-center gap-1.5">🤝 Parrainez un livreur</p>
        <p className="text-xs text-neutral-400 mt-1 leading-relaxed">
          Pour chaque livreur qui s’inscrit avec votre code et active son premier abonnement,
          vous recevez <b className="text-white">+7 jours d’abonnement offerts</b>.
        </p>
        {currentCourier.referralCode ? (
          <>
            <div className="bg-neutral-900 border border-neutral-700 rounded-xl py-3 mt-3 text-center">
              <div className="text-[10px] font-bold text-neutral-400 uppercase tracking-widest">Votre code parrain</div>
              <div className="text-2xl font-black tracking-widest text-brand mt-0.5">{currentCourier.referralCode}</div>
            </div>
            <button
              onClick={shareReferral}
              className="w-full mt-3 bg-green-600 hover:bg-green-700 text-white font-black py-3 rounded-xl transition"
            >
              💬 Partager sur WhatsApp
            </button>
            <p className="text-[11px] text-neutral-500 mt-2 text-center">
              {myReferrals.length === 0
                ? 'Aucun filleul pour le moment — partagez votre code pour commencer.'
                : `${myReferrals.length} filleul(s) inscrit(s) avec votre code · ${myReferrals.filter((r) => r.bonusApplied).length} bonus de +7 jours déjà reçu(s).`}
            </p>
          </>
        ) : (
          <p className="text-xs text-neutral-500 mt-2">
            Votre code parrain sera généré dès la complétion de votre profil livreur.
          </p>
        )}
      </div>
    </div>
  );
}

import { useMemo, useRef, useState } from 'react';
import {
  BadgeCheck, Banknote, Camera, ChevronRight, FileBadge, Map as MapIcon,
  Navigation, Pause, Play, Wallet,
} from 'lucide-react';
import {
  useStore, formatPrice, formatDate, formatDateTime, isSubscriptionActive,
  isToday, isThisWeek, subscriptionOf,
} from '../store';
import type { Delivery } from '../types';
import { SUBSCRIPTION_PAYMENT_PHONE, SUBSCRIPTION_PRICE } from '../types';
import { ABIDJAN_AREAS, CITIES } from '../data';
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
    setError('');
    setSaving(true);
    try {
      await registerCourier({ name, phone, plate: plate.toUpperCase(), city, zone, photoUrl, idCardUrl });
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
            <span className="text-xs font-bold">{photoUrl ? 'Photo ajoutée ✓' : 'Votre photo'}</span>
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
            <span className="text-xs font-bold">{idCardUrl ? 'Pièce ajoutée ✓' : 'Pièce d’identité'}</span>
          </button>
          <input ref={photoRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => e.target.files?.[0] && fileToDataUrl(e.target.files[0], setPhotoUrl)} />
          <input ref={idRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => e.target.files?.[0] && fileToDataUrl(e.target.files[0], setIdCardUrl)} />
        </div>
        <p className="text-[11px] text-neutral-400">Vos documents sont transmis à l'administration SOUTRAMOTOR, qui les vérifie avant d'activer le badge « livreur vérifié » de votre profil.</p>
      </div>

      {error && <p className="text-red-600 text-sm font-medium mt-3">{error}</p>}
      <button onClick={() => void submit()} disabled={saving} className="w-full mt-5 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-black py-3.5 rounded-2xl transition">
        {saving ? 'Enregistrement…' : 'Créer mon compte livreur'}
      </button>
    </div>
  );
}

// ─── Espace livreur ───────────────────────────────────────────────────────────

type Tab = 'demandes' | 'courses' | 'gains' | 'abonnement';

export default function CourierHome({ openDelivery }: { openDelivery: (d: Delivery) => void }) {
  const store = useStore();
  const { state, currentCourier } = store;
  const [tab, setTab] = useState<Tab>('demandes');
  const [gpsOn, setGpsOn] = useState(false);
  const geo = useGeolocation((lat, lng) => store.setCourierPosition(lat, lng));

  const sub = currentCourier ? subscriptionOf(state, currentCourier.id) : undefined;
  const subActive = isSubscriptionActive(sub);

  const available = useMemo(
    () =>
      state.deliveries
        .filter((d) => d.status === 'en_attente' && d.city === currentCourier?.city)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [state.deliveries, currentCourier?.city],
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
          onClick={() => store.setOnline(!currentCourier.online)}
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
      <div className="grid grid-cols-4 gap-1 p-1 bg-neutral-100 rounded-2xl mt-4 mb-4">
        {(
          [
            { key: 'demandes', label: `Demandes${available.length ? ` (${available.length})` : ''}` },
            { key: 'courses', label: `Courses${activeRuns.length ? ` (${activeRuns.length})` : ''}` },
            { key: 'gains', label: 'Gains' },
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
          {!subActive && (
            <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
              🔒 Seuls les livreurs avec un abonnement actif peuvent accepter une demande.
            </p>
          )}
          {!currentCourier.online && (
            <p className="text-sm text-neutral-600 bg-neutral-50 border border-neutral-200 rounded-xl px-3 py-2.5">
              Vous êtes hors ligne : passez en ligne pour apparaître aux clients (les demandes restent visibles).
            </p>
          )}
          {available.length === 0 ? (
            <EmptyState text={`Aucune demande en attente à ${currentCourier.city} pour le moment. Revenez vite !`} />
          ) : (
            available.map((d) => (
              <div key={d.id} className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
                <div className="flex items-center justify-between mb-2">
                  <span className="font-black text-lg text-neutral-900">{formatPrice(d.price)}</span>
                  <span className="text-xs text-neutral-500">{formatDateTime(d.createdAt)}</span>
                </div>
                <div className="space-y-1.5">
                  <AddressLine icon="pickup" label={d.pickupLabel} />
                  <AddressLine icon="dropoff" label={d.dropoffLabel} />
                </div>
                <p className="text-xs text-neutral-500 mt-2">{d.parcelDescription}</p>
                <button
                  disabled={!subActive}
                  onClick={async () => { if (await store.acceptDelivery(d.id)) openDelivery(d); }}
                  className="w-full mt-3 bg-brand disabled:bg-neutral-300 text-white font-black py-2.5 rounded-xl"
                >
                  Accepter cette course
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

      {tab === 'abonnement' && <SubscriptionPanel />}
    </div>
  );
}

// ─── Écran Abonnement ─────────────────────────────────────────────────────────

function SubscriptionPanel() {
  const store = useStore();
  const { state, currentCourier } = store;
  const [method, setMethod] = useState<'wave' | 'mtn_money'>('wave');
  if (!currentCourier) return null;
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

      {active ? (
        <div className="bg-green-50 border border-green-200 rounded-2xl p-4 mt-4 text-center">
          <BadgeCheck className="w-8 h-8 mx-auto text-green-600" />
          <p className="font-black text-green-800 mt-1">Votre abonnement est actif jusqu'au {formatDate(sub?.endsAt ?? null)}</p>
          <p className="text-xs text-green-700 mt-1">Vous pouvez renouveler à tout moment : la validation ajoutera 30 jours.</p>
        </div>
      ) : sub?.status === 'en_attente_validation' ? (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 mt-4 text-center">
          <p className="font-black text-amber-800">Paiement déclaré — en attente de validation</p>
          <p className="text-xs text-amber-700 mt-1">
            Envoyé le {formatDateTime(sub.requestedAt)} via {sub.paymentMethod === 'wave' ? 'Wave' : 'MTN Money'}.
            L'admin confirmera dès réception.
          </p>
        </div>
      ) : (
        <div className="mt-4">
          <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">1. Choisissez le moyen de paiement</span>
          <div className="grid grid-cols-2 gap-2 mt-1.5">
            <button
              onClick={() => setMethod('wave')}
              className={`py-3 rounded-2xl font-black text-sm border-2 ${method === 'wave' ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-neutral-200 text-neutral-500'}`}
            >
              Wave
            </button>
            <button
              onClick={() => setMethod('mtn_money')}
              className={`py-3 rounded-2xl font-black text-sm border-2 ${method === 'mtn_money' ? 'border-yellow-500 bg-yellow-50 text-yellow-700' : 'border-neutral-200 text-neutral-500'}`}
            >
              MTN Money
            </button>
          </div>
          <div className="bg-neutral-50 border border-neutral-200 rounded-2xl p-4 mt-3 text-sm text-neutral-700 leading-relaxed">
            <p className="font-bold text-neutral-900">2. Envoyez {formatPrice(SUBSCRIPTION_PRICE)} au numéro SOUTRAMOTOR :</p>
            <p className="text-2xl font-black text-brand tracking-wider mt-1">{SUBSCRIPTION_PAYMENT_PHONE}</p>
            <p className="text-xs text-neutral-500 mt-1">Payez depuis le numéro de votre compte livreur ({currentCourier.phone}) : c'est ce numéro qui vous identifiera. Aucun motif à écrire.</p>
          </div>
          <button
            onClick={() => store.requestSubscriptionPayment(method)}
            className="w-full mt-3 bg-brand hover:bg-brand-dark text-white font-black py-3.5 rounded-2xl transition"
          >
            3. J'ai payé — activer mon abonnement
          </button>
        </div>
      )}
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { Briefcase, ChevronRight, Home, Loader2, LocateFixed, MapPin, Package, Plus, RefreshCw, Rocket, X } from 'lucide-react';
import { useStore, formatPrice, formatDateTime } from '../store';
import type { Delivery, DeliverySpeed, DispatchStatus, LatLng, SavedAddress } from '../types';
import { CITIES } from '../data';
import { deliveryDistanceError, finalPriceForRoute, geocodeAddressDetailed, haversineKm, isSamePoint, labelForPoint, normalizeText, roadDistanceKm, type GeocodeResult } from '../lib/geo';
import { normalizeCiPhone, requireSupabase } from '../lib/supabase';
import MapView from '../components/MapView';
import { AddressLine, EmptyState, RefreshButton, SpeedBadge, StatusBadge, withTimeout } from '../components/ui';
import ClientProfile from './ClientProfile';
import AddressAutocomplete from '../components/AddressAutocomplete';
import { buildShareLink, sharedLocationFromUrl, takeSharedLocation, type SharedLocation } from '../lib/shareLocation';
import { formatAccuracy, getCurrentPositionWithFallback } from '../lib/geolocation';

type Tab = 'nouvelle' | 'mes-livraisons' | 'profil';

/** Départ et destination confondus (même point à 50 m près ou même libellé). */
function samePlace(a: LatLng | null, b: LatLng | null, labelA: string, labelB: string): boolean {
  // Deux points placés : seule la distance tranche (200 m, aligné serveur).
  // Avant, deux libellés identiques (« Point indiqué sur la carte » des
  // deux côtés, « Ma position actuelle »…) bloquaient une course valide
  // entre deux points éloignés.
  if (a && b) return isSamePoint(a, b);
  const la = normalizeText(labelA); const lb = normalizeText(labelB);
  return la.length >= 3 && la === lb;
}

/** Distance avec timeout dur : repli vol d’oiseau × 1,35 si le service ne répond pas. */
async function distanceWithTimeout(a: LatLng, b: LatLng): Promise<number> {
  try {
    return await withTimeout(roadDistanceKm(a, b), 8_000);
  } catch {
    return haversineKm(a, b) * 1.35;
  }
}

/** Géocodage avec timeout dur : null visible à l’écran, jamais d’attente infinie. */
async function geocodeWithTimeout(label: string, city: string): Promise<GeocodeResult | null> {
  try {
    return await withTimeout(geocodeAddressDetailed(label, city), 8_000);
  } catch {
    return null;
  }
}

/** Choix destinataire explicite (M19) : aucun préremplissage silencieux. */
function RecipientChoice({
  mode, onMode, name, phone, onName, onPhone, myName, myPhone, inputCls,
}: {
  mode: 'me' | 'other' | null;
  onMode: (m: 'me' | 'other') => void;
  name: string; phone: string;
  onName: (v: string) => void; onPhone: (v: string) => void;
  myName: string; myPhone: string; inputCls: string;
}) {
  return (
    <div>
      <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Qui reçoit le colis ?</span>
      <div className="grid grid-cols-2 gap-2 mt-1.5">
        <button type="button" onClick={() => onMode('me')} aria-pressed={mode === 'me'}
          className={`py-2.5 rounded-xl text-sm font-black border-2 ${mode === 'me' ? 'border-brand bg-orange-50 text-neutral-900' : 'border-neutral-200 text-neutral-600'}`}>
          🙋 Pour moi
        </button>
        <button type="button" onClick={() => onMode('other')} aria-pressed={mode === 'other'}
          className={`py-2.5 rounded-xl text-sm font-black border-2 ${mode === 'other' ? 'border-brand bg-orange-50 text-neutral-900' : 'border-neutral-200 text-neutral-600'}`}>
          👤 Autre personne
        </button>
      </div>
      {mode === null && (
        <p className="text-[11px] text-neutral-400 mt-1">Choisis : le livreur appellera ce numéro et lui demandera le code à 6 chiffres.</p>
      )}
      {mode !== null && (
        <>
          <div className="grid grid-cols-2 gap-3 mt-2">
            <input value={name} onChange={(e) => onName(e.target.value)} maxLength={80}
              placeholder="Nom du destinataire" className={inputCls} />
            <input value={phone} onChange={(e) => onPhone(e.target.value)} maxLength={20}
              placeholder="Tél. destinataire" inputMode="tel" className={inputCls} />
          </div>
          <p className="text-[11px] text-neutral-400 mt-1">
            {mode === 'me'
              ? `Tes coordonnées (${myName} — ${myPhone}) : vérifie-les, tu peux les corriger.`
              : 'Coordonnées de la personne qui recevra le colis : le livreur l’appellera.'}
            {' '}Nom : 80 caractères max.
          </p>
        </>
      )}
    </div>
  );
}

/** Confirmation après envoi (C-2) : formulaire effacé, pas de renvoi possible. */
function CreatedConfirmation({ delivery, dispatchStatus, statusLoading, statusError, onRefresh, onOpen, onNew }: {
  delivery: Delivery;
  dispatchStatus: DispatchStatus | null;
  statusLoading: boolean;
  statusError: boolean;
  onRefresh: () => void;
  onOpen: () => void;
  onNew: () => void;
}) {
  let title = 'Demande enregistrée';
  let message = 'La demande est enregistrée. Le statut de la recherche n’a pas encore pu être confirmé.';

  if (delivery.status === 'acceptee') {
    title = 'Livreur trouvé';
    message = 'Un livreur a accepté votre demande. Consultez les détails de la livraison.';
  } else if (delivery.status === 'recuperee') {
    title = 'Colis récupéré';
    message = 'Le livreur a confirmé la récupération du colis.';
  } else if (delivery.status === 'en_route') {
    title = 'Livraison en cours';
    message = 'Le colis est en route vers sa destination.';
  } else if (delivery.status === 'a_restituer') {
    title = 'Incident à traiter';
    message = 'La livraison nécessite une restitution. Consultez les détails et contactez le support.';
  } else if (delivery.status === 'livree') {
    title = 'Livraison terminée';
    message = 'La livraison a été confirmée comme terminée.';
  } else if (delivery.status === 'annulee') {
    title = 'Demande annulée';
    message = 'Cette demande a été annulée.';
  } else if (dispatchStatus) {
    if (dispatchStatus.activeOffers > 0) {
      title = 'Livreurs sollicités';
      message = `${dispatchStatus.activeOffers} offre(s) sont actuellement envoyées à des livreurs et attendent leur réponse.`;
    } else if (dispatchStatus.dispatchOpen) {
      title = 'Recherche élargie dans la zone';
      message = 'Aucune offre active n’est en cours. La demande est maintenant visible aux livreurs éligibles de la zone, en attente d’une acceptation.';
    } else if (dispatchStatus.offeredCount > 0) {
      title = 'Recherche en cours';
      message = 'Les offres précédentes sont terminées. Le système poursuit la recherche par vagues.';
    } else {
      title = 'Demande enregistrée';
      message = 'Aucun livreur n’a encore été sollicité. La recherche automatique va réessayer.';
    }
  }

  return (
    <div className="bg-white border-2 border-neutral-200 rounded-2xl p-4 space-y-3">
      <p className="font-black text-neutral-900">{title}</p>
      <p className="text-sm text-neutral-700 leading-relaxed">
        {delivery.pickupLabel} → {delivery.dropoffLabel} · {formatPrice(delivery.price)}.
      </p>
      <p className="text-sm text-neutral-700 leading-relaxed">{message}</p>
      {statusError && <p className="text-xs text-amber-700">Le statut du dispatch n’a pas pu être vérifié. La demande reste enregistrée ; actualisez ou ouvrez le suivi.</p>}
      {statusLoading && <p className="text-xs text-neutral-500">Vérification du statut réel…</p>}
      {dispatchStatus && delivery.status === 'en_attente' && (
        <p className="text-xs text-neutral-500">Vague {dispatchStatus.wave} · {dispatchStatus.offeredCount} livreur(s) sollicités au total.</p>
      )}
      <button onClick={onOpen} className="w-full bg-neutral-900 text-white font-black py-3 rounded-2xl text-sm">
        Voir ma livraison et le suivi
      </button>
      <button onClick={onRefresh} disabled={statusLoading} className="w-full bg-neutral-100 text-neutral-800 font-bold py-2.5 rounded-xl text-sm disabled:opacity-50">
        Actualiser le statut
      </button>
      <button onClick={onNew} className="w-full border border-neutral-200 text-neutral-700 font-bold py-2.5 rounded-xl text-sm">
        Nouvelle livraison
      </button>
    </div>
  );
}
/** Vérifie les offres réellement créées côté serveur, sans afficher de succès fictif. */
function useCreatedDispatchStatus(created: Delivery | null) {
  const { getDispatchStatus } = useStore();
  const loaderRef = useRef(getDispatchStatus);
  loaderRef.current = getDispatchStatus;
  const [dispatchStatus, setDispatchStatus] = useState<DispatchStatus | null>(null);
  const [dispatchStatusLoading, setDispatchStatusLoading] = useState(false);
  const [dispatchStatusError, setDispatchStatusError] = useState(false);

  useEffect(() => {
    if (!created) {
      setDispatchStatus(null);
      setDispatchStatusError(false);
      setDispatchStatusLoading(false);
      return;
    }
    let cancelled = false;
    let timer: number | null = null;
    let attempts = 0;
    const loadStatus = async () => {
      attempts += 1;
      setDispatchStatusLoading(true);
      const result = await loaderRef.current(created.id).catch(() => null);
      if (cancelled) return;
      setDispatchStatus(result);
      setDispatchStatusError(!result);
      setDispatchStatusLoading(false);
      if (attempts < 9) timer = window.setTimeout(loadStatus, 5_000);
    };
    void loadStatus();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [created?.id]);

  const refreshDispatchStatus = async () => {
    if (!created) return;
    setDispatchStatusLoading(true);
    const result = await loaderRef.current(created.id).catch(() => null);
    setDispatchStatus(result);
    setDispatchStatusError(!result);
    setDispatchStatusLoading(false);
  };

  return { dispatchStatus, dispatchStatusLoading, dispatchStatusError, refreshDispatchStatus };
}


export default function ClientHome({ openDelivery }: { openDelivery: (d: Delivery) => void }) {
  const { state, currentProfile } = useStore();
  const [tab, setTab] = useState<Tab>('nouvelle');
  // Demande express (v10) par défaut : « Je cherche un livreur » — position,
  // destination, prix affiché, envoi. Le formulaire détaillé reste disponible.
  const [mode, setMode] = useState<'express' | 'detaillee'>('express');
  const mine = useMemo(
    () =>
      state.deliveries
        .filter((d) => d.clientId === currentProfile?.id)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [state.deliveries, currentProfile?.id],
  );
  const activeCount = mine.filter((d) => !['livree', 'annulee'].includes(d.status)).length;

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <p className="text-xs text-neutral-500 font-semibold">
          {activeCount > 0 ? `${activeCount} livraison(s) en cours` : 'Aucune livraison en cours'}
        </p>
        <RefreshButton />
      </div>
      <div className="s-hero mb-4">
        <p className="s-hero-kicker">SOUTRAMOTOR</p>
        <h2 className="s-hero-title">Votre colis, livré vite.</h2>
        <p className="s-hero-sub">Un livreur vérifié, suivi sur la carte.</p>
        <div className="s-hero-chips">
          <span>{activeCount > 0 ? activeCount + ' en cours' : 'Prêt à commander'}</span>
          <span>0 % commission</span>
        </div>
      </div>
      <div className="grid grid-cols-3 gap-1 p-1 bg-white border border-neutral-200 rounded-2xl mb-4">
        <button
          onClick={() => setTab('nouvelle')}
          className={`min-w-0 px-1 py-2.5 rounded-xl font-bold text-[12px] leading-tight ${tab === 'nouvelle' ? 'bg-brand text-white shadow' : 'text-neutral-500'}`}
        >
          Nouvelle
        </button>
        <button
          onClick={() => setTab('mes-livraisons')}
          className={`min-w-0 px-1 py-2.5 rounded-xl font-bold text-[12px] leading-tight ${tab === 'mes-livraisons' ? 'bg-brand text-white shadow' : 'text-neutral-500'}`}
        >
          Mes livraisons{activeCount > 0 ? ` (${activeCount})` : ''}
        </button>
        <button
          onClick={() => setTab('profil')}
          className={`min-w-0 px-1 py-2.5 rounded-xl font-bold text-[12px] leading-tight ${tab === 'profil' ? 'bg-brand text-white shadow' : 'text-neutral-500'}`}
        >
          Profil
        </button>
      </div>

      {/* Formulaire conservé au changement d'onglet : monté en permanence,
          simplement masqué — plus de saisie perdue en allant voir ses
          livraisons ou son profil. Sécurité : un seul formulaire, dans
          Profil → Sécurité (ClientProfile), avec mot de passe actuel. */}
      <div className={tab === 'nouvelle' ? '' : 'hidden'}>
        <div>
          <div className="grid grid-cols-2 gap-2 mb-4">
            <button
              onClick={() => setMode('express')}
              className={`py-3 rounded-2xl font-black text-sm flex items-center justify-center gap-2 transition ${mode === 'express' ? 'bg-brand text-white shadow' : 'bg-white border-2 border-neutral-200 text-neutral-600'}`}
            >
              <Rocket className="w-4 h-4" /> Je cherche un livreur
            </button>
            <button
              onClick={() => setMode('detaillee')}
              className={`py-3 rounded-2xl font-black text-sm flex items-center justify-center gap-2 transition ${mode === 'detaillee' ? 'bg-brand text-white shadow' : 'bg-white border-2 border-neutral-200 text-neutral-600'}`}
            >
              <Package className="w-4 h-4" /> Demande détaillée
            </button>
          </div>
          <div className={mode === 'express' ? '' : 'hidden'}>
            <ExpressRequestForm onCreated={(d) => openDelivery(d)} />
          </div>
          <div className={mode === 'detaillee' ? '' : 'hidden'}>
            <CreateDeliveryForm onCreated={(d) => openDelivery(d)} />
          </div>
        </div>
      </div>
      {tab === 'profil' ? (
        <ClientProfile openDelivery={openDelivery} />
      ) : tab === 'mes-livraisons' ? (
        <div className="space-y-3">
          <BusinessRequestsFollow />
          {mine.length === 0 ? (
            <EmptyState text="Tu n’as pas encore de livraison. Crée ta première demande !" />
          ) : (<>
          {mine.map((d) => (
            <button
              key={d.id}
              onClick={() => openDelivery(d)}
              className="w-full text-left bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm hover:border-brand transition"
            >
              <div className="flex items-center justify-between mb-2">
                <span className="flex items-center gap-2">
                  <span className="font-black text-neutral-900">{formatPrice(d.price)}</span>
                  <SpeedBadge speed={d.speed} />
                </span>
                <StatusBadge status={d.status} />
              </div>
              <div className="space-y-1.5">
                <AddressLine icon="pickup" label={d.pickupLabel} />
                <AddressLine icon="dropoff" label={d.dropoffLabel} />
              </div>
              {d.priority && d.status === 'en_attente' && (
                <p className="text-[11px] font-bold text-brand-dark bg-brand-light border border-brand/30 rounded-lg px-2 py-1.5 mt-2.5">
                  ⚡ Livraison prioritaire — proposée en premier aux livreurs
                  {d.cancelledByCourierAt ? ' (un livreur avait annulé : ta demande a été relancée automatiquement)' : ''}
                </p>
              )}
              <div className="flex items-center justify-between mt-3 text-xs text-neutral-500">
                <span>{d.parcelDescription}</span>
                <span className="flex items-center gap-1">
                  {formatDateTime(d.createdAt)} <ChevronRight className="w-3.5 h-3.5" />
                </span>
              </div>
            </button>
          ))}
          </>)}
        </div>
      ) : null}
    </div>
  );
}

// ─── Suivi des demandes entreprise du client ─────────────────────────────────
// Chargées directement (lecture de ses propres demandes) : l’écran montre
// leur vrai statut au lieu d’un suivi toujours vide. Aucune promesse de
// priorité n’est faite ici : l’équipe traite la demande et recontacte le client.

function BusinessRequestsFollow() {
  const { state, currentProfile } = useStore();
  const [rows, setRows] = useState<{ id: string; companyName: string; status: string; createdAt: string }[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!currentProfile?.id) return;
    let cancelled = false;
    void (async () => {
      try {
        const { data, error } = await withTimeout(
          Promise.resolve(
            requireSupabase()
              .from('business_requests')
              .select('id, company_name, status, created_at')
              .eq('profile_id', currentProfile.id)
              .order('created_at', { ascending: false })
              .limit(20),
          ),
          12_000,
        );
        if (cancelled) return;
        if (error) { setFailed(true); return; }
        setFailed(false);
        setRows(((data ?? []) as { id: string; company_name: string; status: string; created_at: string }[])
          .map((r) => ({ id: r.id, companyName: r.company_name, status: r.status, createdAt: r.created_at })));
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [currentProfile?.id, nonce]);

  const fromStore = state.businessRequests
    .filter((b) => b.profileId === currentProfile?.id)
    .map((b) => ({ id: b.id, companyName: b.companyName, status: b.status as string, createdAt: b.createdAt }));
  const list = rows ?? fromStore;
  if (!failed && list.length === 0) return null;
  const label = (st: string) => st === 'resolu' ? 'Traitée' : st === 'en_cours' ? 'En cours de traitement' : 'Reçue, en attente de traitement';
  return (
    <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <h3 className="font-black text-neutral-900 flex items-center gap-2">
          <Briefcase className="w-4 h-4 text-brand" /> Tes demandes entreprise
        </h3>
        <button onClick={() => setNonce((n) => n + 1)} className="text-xs font-black text-brand-dark inline-flex items-center gap-1">
          <RefreshCw className="w-3.5 h-3.5" /> Actualiser
        </button>
      </div>
      {failed && list.length === 0 ? (
        <p className="text-xs text-red-600 font-semibold mt-2">
          Tes demandes entreprise n’ont pas pu être chargées (connexion). Touche « Actualiser » pour réessayer.
        </p>
      ) : (
        <div className="space-y-2 mt-3">
          {list.map((b) => (
            <div key={b.id} className="flex items-center justify-between gap-2 bg-neutral-50 border border-neutral-100 rounded-xl px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-sm font-bold text-neutral-800 truncate">{b.companyName}</div>
                <div className="text-[11px] text-neutral-500">Demande du {formatDateTime(b.createdAt)}</div>
              </div>
              <span className="text-[11px] font-black bg-brand-light text-brand-dark px-2 py-1 rounded-full shrink-0">{label(b.status)}</span>
            </div>
          ))}
          <p className="text-[11px] text-neutral-400">
            L’équipe SOUTRAMOTOR te recontactera au numéro indiqué dans ta demande. En attendant,
            tes livraisons passent par les demandes normales ci-dessous.
          </p>
        </div>
      )}
    </div>
  );
}

// ─── Demande express (v10) : « Je cherche un livreur » ───────────────────────
// Parcours court voulu par Marc : la personne indique SA POSITION (départ,
// posée par le GPS) et LA DESTINATION, voit le prix automatique AVANT
// l'envoi, et publie. La demande part aux livreurs en ligne abonnés de son
// secteur (table deliveries, statut 'en_attente' — même moteur que la
// demande détaillée) ; le premier qui accepte vient à elle et l'appelle.
// Destinataire : choix explicite « Pour moi / Autre personne » (M19),
// aucun préremplissage silencieux.

/**
 * Choix Standard / Urgent avec les DEUX prix affichés avant confirmation.
 * Explications honnêtes : Standard peut être regroupé avec un autre colis
 * dans la même direction ; Urgent = livreur dédié, jamais regroupé,
 * priorité d'attribution. Le prix envoyé est celui du choix.
 */
function SpeedChoice({
  distanceKm,
  pickup,
  dropoff,
  speed,
  onChange,
  calculating,
}: {
  distanceKm: number | null;
  pickup: LatLng | null;
  dropoff: LatLng | null;
  speed: DeliverySpeed;
  onChange: (s: DeliverySpeed) => void;
  calculating: boolean;
}) {
  const options: { key: DeliverySpeed; title: string; desc: string }[] = [
    {
      key: 'standard',
      title: 'Standard',
      desc: 'Proposée aux livreurs en ligne les plus proches. Peut être regroupée avec un autre colis dans la même direction.',
    },
    {
      key: 'urgent',
      title: '⚡ Urgent',
      desc: 'Livreur dédié à ton colis, jamais regroupé avec un autre. Priorité d’attribution aux livreurs les plus proches.',
    },
  ];
  return (
    <div>
      <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">
        Vitesse de livraison
      </span>
      <div className="grid grid-cols-2 gap-2 mt-1.5">
        {options.map((o) => {
          const selected = speed === o.key;
          const price = distanceKm !== null && pickup && dropoff && !calculating
            ? finalPriceForRoute(pickup, dropoff, distanceKm, o.key)
            : null;
          return (
            <button
              key={o.key}
              type="button"
              onClick={() => onChange(o.key)}
              aria-pressed={selected}
              className={`text-left rounded-2xl border-2 p-3 transition ${
                selected
                  ? o.key === 'urgent'
                    ? 'border-red-600 bg-red-50'
                    : 'border-brand bg-orange-50'
                  : 'border-neutral-200 bg-white'
              }`}
            >
              <span className="flex items-center justify-between gap-1">
                <span className="font-black text-sm text-neutral-900">{o.title}</span>
                {selected && <span className="text-[11px] font-black text-brand-dark">✓ Choisi</span>}
              </span>
              <span className="block text-xl font-black text-neutral-900 mt-1">
                {price !== null ? formatPrice(price) : calculating ? 'Calcul…' : '—'}
              </span>
              <span className="block text-[11px] text-neutral-500 leading-snug mt-1">{o.desc}</span>
            </button>
          );
        })}
      </div>
      <p className="text-[11px] text-neutral-400 mt-1.5">
        {distanceKm !== null && !calculating
          ? `Distance estimée : ${distanceKm.toFixed(1).replace('.', ',')} km — prix final affiché avant confirmation, c’est celui qui sera enregistré. 100 % pour le livreur, aucune commission.`
          : 'Les deux prix s’afficheront dès que le départ et la destination seront placés. Envoi bloqué tant que le prix du choix n’est pas affiché.'}
      </p>
    </div>
  );
}

function ExpressRequestForm({ onCreated }: { onCreated: (d: Delivery) => void }) {
  const { createDelivery, state, currentProfile, resetCreateDeliveryFingerprint } = useStore();
  const [cityName, setCityName] = useState('Abidjan');
  const city = CITIES.find((c) => c.name === cityName) ?? CITIES[0];
  const [pickup, setPickup] = useState<LatLng | null>(null);
  const [dropoff, setDropoff] = useState<LatLng | null>(null);
  const [picking, setPicking] = useState<'pickup' | 'dropoff'>('pickup');
  const [pickupLabel, setPickupLabel] = useState('');
  const [dropoffLabel, setDropoffLabel] = useState('');
  const [parcel, setParcel] = useState('');
  const [recipientMode, setRecipientMode] = useState<'me' | 'other' | null>(null);
  const [recipientName, setRecipientName] = useState('');
  const [recipientPhone, setRecipientPhone] = useState('');
  const [created, setCreated] = useState<Delivery | null>(null);
  const { dispatchStatus, dispatchStatusLoading, dispatchStatusError, refreshDispatchStatus } = useCreatedDispatchStatus(created);
  const currentCreated = created
    ? state.deliveries.find((delivery) => delivery.id === created.id) ?? created
    : null;
  const [geoNote, setGeoNote] = useState<{ pickup: string; dropoff: string }>({ pickup: '', dropoff: '' });
  const [distanceKm, setDistanceKm] = useState<number | null>(null);
  const [speed, setSpeed] = useState<DeliverySpeed>('standard');
  const [distanceLoading, setDistanceLoading] = useState(false);
  const [geocoding, setGeocoding] = useState<'pickup' | 'dropoff' | null>(null);
  const [geoError, setGeoError] = useState<{ pickup: string; dropoff: string }>({ pickup: '', dropoff: '' });
  const [locating, setLocating] = useState(false);
  const [locatingText, setLocatingText] = useState('Localisation en cours…');
  // Repli si le GPS échoue : focus + défilement vers la saisie du quartier.
  const pickupInputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const submitLock = useRef(false);

  const programmaticLabel = useRef<{ pickup: string; dropoff: string }>({ pickup: '', dropoff: '' });
  // Génération anti-course : un libellé async (labelForPoint) ne s'applique
  // que si rien n'a changé entre-temps (saisie, autre point, ville…).
  const labelGen = useRef<{ pickup: number; dropoff: number }>({ pickup: 0, dropoff: 0 });
  const autoLocated = useRef(false);

  const applyShared = (loc: SharedLocation) => {
    const label = loc.label ?? 'Localisation partagée';
    programmaticLabel.current[loc.target] = label;
    if (loc.target === 'pickup') { setPickup(loc.point); setPickupLabel(label); setPicking('dropoff'); }
    else { setDropoff(loc.point); setDropoffLabel(label); }
    setGeoError((e) => ({ ...e, [loc.target]: '' }));
    setGeoNote((n) => ({ ...n, [loc.target]: '📍 Localisation partagée appliquée : point exact placé, prix calculé automatiquement.' }));
  };
  // Ouverture via lien partagé (WhatsApp/Maps/lien SOUTRAMOTOR) : point prérempli.
  useEffect(() => {
    const loc = sharedLocationFromUrl() ?? takeSharedLocation();
    if (loc) {
      applyShared(loc);
      try { window.history.replaceState({}, '', window.location.pathname); } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const selectPlace = (kind: 'pickup' | 'dropoff') => (label: string, point: LatLng) => {
    programmaticLabel.current[kind] = label;
    setGeoError((e) => ({ ...e, [kind]: '' }));
    setGeoNote((n) => ({ ...n, [kind]: '' }));
    if (kind === 'pickup') { setPickup(point); setPickupLabel(label); setPicking('dropoff'); }
    else { setDropoff(point); setDropoffLabel(label); }
  };
  const shareMyLocation = async () => {
    if (!pickup) { setError('Touche d’abord « Me localiser » pour partager ta position exacte.'); return; }
    const link = buildShareLink(pickup, pickupLabel || 'Ma position', 'pickup');
    const text = `📍 Ma localisation SOUTRAMOTOR : ${link}`;
    try {
      if (navigator.share) await navigator.share({ title: 'Ma localisation SOUTRAMOTOR', text, url: link });
      else { await navigator.clipboard.writeText(text); setGeoNote((n) => ({ ...n, pickup: '🔗 Lien de ta localisation copié : colle-le dans WhatsApp.' })); }
    } catch (e) {
      // Annulation par l'utilisateur : rien à dire. Échec réel (copie
      // refusée, partage indisponible) : le dire, avec le lien à copier.
      if ((e as { name?: string })?.name !== 'AbortError') {
        setGeoNote((n) => ({ ...n, pickup: `Partage impossible sur cet appareil : copie ce lien manuellement — ${link}` }));
      }
    }
  };

  // Hors ville / trop loin : aucun prix affiché avant le refus (avant, le
  // prix s'affichait puis l'envoi était refusé).
  const distErr = pickup && dropoff ? deliveryDistanceError(cityName, pickup, dropoff) : null;
  const price = distanceKm !== null && pickup && dropoff && !distanceLoading && !distErr
    ? finalPriceForRoute(pickup, dropoff, distanceKm, speed)
    : null;
  const identical = samePlace(pickup, dropoff, pickupLabel, dropoffLabel);

  // Tout changement d’adresse invalide immédiatement le point ET le prix :
  // jamais d’ancien prix envoyé avec une nouvelle adresse.
  const onLabelChange = (kind: 'pickup' | 'dropoff', value: string) => {
    setPicking(kind);
    labelGen.current[kind] += 1;
    programmaticLabel.current[kind] = '';
    setDistanceKm(null);
    setGeoNote((n) => ({ ...n, [kind]: '' }));
    setGeoError((e) => ({ ...e, [kind]: '' }));
    if (kind === 'pickup') { setPickup(null); setPickupLabel(value); }
    else { setDropoff(null); setDropoffLabel(value); }
  };
  const onCityChange = (name: string) => {
    if (name === cityName) return;
    setCityName(name);
    setPickup(null); setDropoff(null); setDistanceKm(null);
    setPickupLabel(''); setDropoffLabel('');
    labelGen.current = { pickup: labelGen.current.pickup + 1, dropoff: labelGen.current.dropoff + 1 };
    programmaticLabel.current = { pickup: '', dropoff: '' };
    setGeoError({ pickup: '', dropoff: '' });
    setGeoNote({ pickup: '', dropoff: '' });
    setPicking('pickup');
  };

  // « Me localiser » : GPS précis, puis position approximative (Wi-Fi/réseau,
  // utile sur ordinateur sans GPS) si la cause le permet. En cas d'échec,
  // message VRAI selon la cause (refus / introuvable / trop lent) affiché
  // sous le champ de départ, et repli automatique : focus sur la saisie du
  // quartier (suggestions) — jamais d'impasse.
  const locateMe = async () => {
    if (locating) return;
    setLocating(true);
    setLocatingText('Localisation en cours…');
    setGeoError((e) => ({ ...e, pickup: '' }));
    const result = await getCurrentPositionWithFallback({
      audience: 'client',
      onFallback: () => setLocatingText('GPS précis introuvable, essai en position approximative…'),
    });
    setLocating(false);
    if ('failure' in result) {
      setPicking('pickup');
      setGeoError((e) => ({ ...e, pickup: result.failure.message }));
      // Repli immédiat : curseur dans le champ quartier, suggestions prêtes.
      requestAnimationFrame(() => {
        pickupInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        pickupInputRef.current?.focus({ preventScroll: true });
      });
      return;
    }
    const { fix } = result;
    const pos = { lat: fix.lat, lng: fix.lng };
    setPickup(pos);
    const acc = formatAccuracy(fix.accuracyM);
    setGeoNote((n) => ({
      ...n,
      pickup: fix.approximate
        ? `📍 Position approximative placée${acc ? ` (précision ${acc})` : ''} — fréquent sur ordinateur sans GPS : vérifie le marqueur sur la carte et glisse-le au bon endroit si besoin.`
        : `✓ Position placée${acc ? ` (précision ${acc})` : ''}.`,
    }));
    const gen = ++labelGen.current.pickup;
    programmaticLabel.current.pickup = 'Ma position actuelle';
    setPickupLabel('Ma position actuelle');
    void labelForPoint(pos, 'Ma position actuelle').then((label) => {
      if (labelGen.current.pickup !== gen) return; // saisie/point changé entre-temps
      programmaticLabel.current.pickup = label;
      setPickupLabel(label);
    });
    setPicking('dropoff');
  };

  // GPS demandé uniquement sur toucher de « Me localiser », avec
  // l'explication affichée à côté du bouton (pas de demande surprise
  // à l'ouverture de l'écran).
  void autoLocated;

  // Géocodage des adresses tapées : échec VISIBLE, point effacé, prix bloqué.
  useEffect(() => {
    const value = pickupLabel.trim();
    if (!value || programmaticLabel.current.pickup === pickupLabel) return;
    let cancelled = false;
    setGeocoding('pickup');
    const t = setTimeout(() => {
      void geocodeWithTimeout(value, cityName).then((res) => {
        if (cancelled) return;
        setGeocoding((g) => (g === 'pickup' ? null : g));
        if (res) {
          setPickup(res.point);
          setGeoError((e) => ({ ...e, pickup: '' }));
          if (res.kind === 'area_center') {
            programmaticLabel.current.pickup = res.label;
            setPickupLabel(res.label);
            setGeoNote((n) => ({ ...n, pickup: `📍 Point placé au CENTRE de ${res.areaName} (approximatif) : glisse le marqueur sur la carte pour le mettre au bon endroit.` }));
          } else setGeoNote((n) => ({ ...n, pickup: '' }));
        } else {
          setPickup(null);
          setGeoError((e) => ({ ...e, pickup: 'Adresse de départ non reconnue : précise le quartier ou touche la carte pour placer le point.' }));
        }
      });
    }, 600);
    return () => { cancelled = true; clearTimeout(t); };
  }, [pickupLabel, cityName]);
  useEffect(() => {
    const value = dropoffLabel.trim();
    if (!value || programmaticLabel.current.dropoff === dropoffLabel) return;
    let cancelled = false;
    setGeocoding('dropoff');
    const t = setTimeout(() => {
      void geocodeWithTimeout(value, cityName).then((res) => {
        if (cancelled) return;
        setGeocoding((g) => (g === 'dropoff' ? null : g));
        if (res) {
          setDropoff(res.point);
          setGeoError((e) => ({ ...e, dropoff: '' }));
          if (res.kind === 'area_center') {
            programmaticLabel.current.dropoff = res.label;
            setDropoffLabel(res.label);
            setGeoNote((n) => ({ ...n, dropoff: `📍 Point placé au CENTRE de ${res.areaName} (approximatif) : glisse le marqueur sur la carte pour le mettre au bon endroit.` }));
          } else setGeoNote((n) => ({ ...n, dropoff: '' }));
        } else {
          setDropoff(null);
          setGeoError((e) => ({ ...e, dropoff: 'Adresse de destination non reconnue : précise le quartier ou touche la carte pour placer le point.' }));
        }
      });
    }, 600);
    return () => { cancelled = true; clearTimeout(t); };
  }, [dropoffLabel, cityName]);

  // Distance routière + prix automatique : l’ancien prix disparaît dès que
  // les points changent, et l’envoi reste bloqué pendant le calcul.
  useEffect(() => {
    if (!pickup || !dropoff) {
      setDistanceKm(null);
      setDistanceLoading(false);
      return;
    }
    let cancelled = false;
    setDistanceKm(null);
    setDistanceLoading(true);
    void distanceWithTimeout(pickup, dropoff).then((km) => {
      if (cancelled) return;
      setDistanceKm(km);
      setDistanceLoading(false);
    });
    return () => { cancelled = true; };
  }, [pickup, dropoff]);

  const placeByTap = (pos: LatLng) => {
    setDistanceKm(null);
    setGeoError((e) => ({ ...e, [picking]: '' }));
    const kind = picking;
    if (kind === 'pickup') { setPickup(pos); setPicking('dropoff'); }
    else setDropoff(pos);
    // Libellé toujours aligné sur le point touché (anti-course par génération).
    const gen = ++labelGen.current[kind];
    programmaticLabel.current[kind] = 'Point indiqué sur la carte';
    if (kind === 'pickup') setPickupLabel('Point indiqué sur la carte');
    else setDropoffLabel('Point indiqué sur la carte');
    void labelForPoint(pos, 'Point indiqué sur la carte').then((label) => {
      if (labelGen.current[kind] !== gen) return;
      programmaticLabel.current[kind] = label;
      if (kind === 'pickup') setPickupLabel(label);
      else setDropoffLabel(label);
    });
  };

  const missing: string[] = [
    ...(!pickup ? ['ta position de départ'] : []),
    ...(!dropoff ? ['la destination'] : []),
    ...(!parcel.trim() ? ['ce qu’il faut livrer'] : []),
    ...(recipientMode === null ? ['qui reçoit le colis (Pour moi / Autre personne)'] : []),
    ...(recipientMode !== null && !recipientName.trim() ? ['le nom du destinataire'] : []),
    ...(recipientMode !== null && !recipientPhone.trim() ? ['le téléphone du destinataire'] : []),
  ];
  const canSubmit =
    missing.length === 0 && price !== null && !sending && !distanceLoading && !geocoding && !identical && !distErr;

  const submit = async () => {
    if (sending || submitLock.current) return;
    if (identical) return setError('Le départ et la destination sont au même endroit (moins de 200 m) : corrige l’une des deux adresses.');
    if (pickup && dropoff) {
      const distErr = deliveryDistanceError(cityName, pickup, dropoff);
      if (distErr) return setError(distErr);
    }
    if (distanceLoading || geocoding) return setError('Le prix est encore en cours de calcul : patiente une seconde puis réessaie.');
    if (!normalizeCiPhone(recipientPhone)) return setError('Le numéro du destinataire doit être un numéro ivoirien à 10 chiffres (ex. 07 07 07 07 07).');
    if (!pickup) return setError('Il manque ta position : touche « Me localiser » ou tape ton quartier de départ.');
    if (!dropoff) return setError('Il manque la destination : tapez le quartier où la livraison doit arriver.');
    if (!pickupLabel.trim()) return setError('Précisez l’adresse de départ (quartier, repère).');
    if (!dropoffLabel.trim()) return setError('Précisez l’adresse de destination (quartier, repère).');
    if (!parcel.trim()) return setError('Dites ce qu’il faut livrer (ex. documents, repas, petit carton).');
    if (recipientMode === null) return setError('Choisis qui reçoit le colis : « Pour moi » ou « Autre personne ».');
    if (!recipientName.trim()) return setError('Le nom du destinataire est obligatoire.');
    if (!recipientPhone.trim()) return setError('Le téléphone du destinataire est obligatoire : c’est celui que le livreur appellera.');
    if (price === null) return setError('Le prix est encore en cours de calcul : patiente une seconde puis réessaie.');
    setError('');
    submitLock.current = true;
    setSending(true);
    try {
      const d = await createDelivery({
        city: cityName, pickup, dropoff, pickupLabel, dropoffLabel,
        parcelDescription: parcel, price, speed,
        recipientName: recipientName.trim(),
        recipientPhone: normalizeCiPhone(recipientPhone) ?? recipientPhone,
      });
      // C-2 : formulaire effacé + confirmation, jamais de renvoi doublon.
      setPickup(null); setDropoff(null); setPickupLabel(''); setDropoffLabel('');
      setParcel(''); setRecipientMode(null); setRecipientName(''); setRecipientPhone('');
      setDistanceKm(null); setSpeed('standard'); setGeoNote({ pickup: '', dropoff: '' });
      setGeoError({ pickup: '', dropoff: '' }); setPicking('pickup');
      programmaticLabel.current = { pickup: '', dropoff: '' };
      setCreated(d);
    } catch (e) {
      setError(e instanceof Error && e.message
        ? e.message
        : 'La demande n’a pas pu être envoyée (problème de connexion). Vérifie ton internet, puis réessaie une seule fois : si la demande apparaît dans « Mes livraisons », ne la renvoie pas.');
    } finally {
      submitLock.current = false;
      setSending(false);
    }
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm';

  const markers = [
    ...(pickup ? [{ id: 'p', pos: pickup, kind: 'pickup' as const, label: 'Ta position (départ)', draggable: true }] : []),
    ...(dropoff ? [{ id: 'd', pos: dropoff, kind: 'dropoff' as const, label: 'Destination de la livraison', draggable: true }] : []),
  ];

  if (currentCreated) {
    return <CreatedConfirmation
      delivery={currentCreated}
      dispatchStatus={dispatchStatus}
      statusLoading={dispatchStatusLoading}
      statusError={dispatchStatusError}
      onRefresh={() => { void refreshDispatchStatus(); }}
      onOpen={() => onCreated(currentCreated)}
      onNew={() => { resetCreateDeliveryFingerprint(); setCreated(null); }}
    />;
  }
  return (
    <div className="space-y-4">
      <div className="bg-neutral-950 rounded-2xl p-4">
        <p className="text-white font-black flex items-center gap-2">
          <Rocket className="w-5 h-5 text-brand" /> Je cherche un livreur
        </p>
        <p className="text-neutral-400 text-xs mt-1 leading-relaxed">
          Indique où tu es et où la livraison doit arriver : ta demande est proposée
          d’abord aux livreurs abonnés en ligne les plus proches de toi, puis élargie
          si besoin. Le livreur qui accepte vient vers toi et t’appelle.
        </p>
      </div>

      <div>
        <label className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Ville</label>
        <div className="flex flex-wrap gap-1.5 mt-1.5">
          {CITIES.map((c) => (
            <button
              key={c.name}
              onClick={() => onCityChange(c.name)}
              className={`px-3 py-1.5 rounded-full text-xs font-bold ${cityName === c.name ? 'bg-brand text-white' : 'bg-neutral-100 text-neutral-600'}`}
            >
              {c.name}
            </button>
          ))}
        </div>
        <p className="text-[11px] text-neutral-400 mt-1">Changer de ville efface les points placés : replace-les dans la nouvelle ville.</p>
      </div>

      <div>
        <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">1. Ta position (départ)</span>
        <button
          onClick={() => void locateMe()}
          disabled={locating}
          className="w-full mt-1.5 bg-neutral-900 hover:bg-neutral-800 disabled:bg-neutral-400 text-white font-black py-3 px-2 rounded-2xl flex items-center justify-center gap-2 transition text-center leading-tight"
        >
          {locating ? <Loader2 className="w-5 h-5 animate-spin shrink-0" /> : <LocateFixed className="w-5 h-5 shrink-0" />}
          {locating ? locatingText : '📍 Me localiser'}
        </button>
        <p className="text-[11px] text-neutral-400 mt-1">
          « Me localiser » demande l’autorisation de localisation pour placer ton point de départ
          automatiquement. Sur ordinateur (souvent sans GPS), la position peut être approximative
          ou introuvable : dans ce cas, tape ton quartier ci-dessous ou touche la carte, sans GPS.
        </p>
        <div className="mt-2">
          <AddressAutocomplete value={pickupLabel} city={cityName} inputRef={pickupInputRef}
            onChange={(v) => onLabelChange('pickup', v)} onSelect={selectPlace('pickup')}
            onSharedLocation={applyShared}
            placeholder="Tape ta rue / ton quartier (ex. Yopougon…) ou colle un lien de localisation"
            className={inputCls} />
        </div>
        {pickup && (
          <button type="button" onClick={() => void shareMyLocation()}
            className="mt-2 w-full bg-white border-2 border-neutral-200 text-neutral-800 font-black py-2.5 rounded-2xl text-sm">
            🔗 Partager ma localisation (WhatsApp…)
          </button>
        )}
        <p className="text-[11px] text-neutral-400 mt-1">Adresse : 200 caractères maximum ({pickupLabel.length}/200).</p>
        {geocoding === 'pickup' && <p className="text-xs font-medium text-neutral-500 mt-1">Recherche du lieu sur la carte…</p>}
        {geoNote.pickup && <p className="text-xs font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 mt-1">{geoNote.pickup}</p>}
        {geoError.pickup && <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2 mt-1 leading-relaxed">{geoError.pickup}</p>}
      </div>

      <div>
        <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">2. Où la livraison doit arriver</span>
        <div className="mt-1.5">
          <AddressAutocomplete value={dropoffLabel} city={cityName}
            onChange={(v) => onLabelChange('dropoff', v)} onSelect={selectPlace('dropoff')}
            onSharedLocation={(loc) => applyShared({ ...loc, target: 'dropoff' })}
            placeholder="Tape la rue / le quartier de destination, ou colle un lien de localisation"
            className={inputCls} />
        </div>
        <p className="text-[11px] text-neutral-400 mt-1">Adresse : 200 caractères maximum ({dropoffLabel.length}/200).</p>
        {geocoding === 'dropoff' && <p className="text-xs font-medium text-neutral-500 mt-1">Recherche du lieu sur la carte…</p>}
        {geoNote.dropoff && <p className="text-xs font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 mt-1">{geoNote.dropoff}</p>}
        {geoError.dropoff && <p className="text-xs font-semibold text-red-600 mt-1">{geoError.dropoff}</p>}
      </div>

      <div>
        <div className="grid grid-cols-2 gap-2 mb-2">
          <button
            onClick={() => setPicking('pickup')}
            className={`py-2 rounded-xl text-sm font-bold border-2 ${picking === 'pickup' ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-200 text-neutral-600'}`}
          >
            📦 Départ {pickup ? '✓' : ''}
          </button>
          <button
            onClick={() => setPicking('dropoff')}
            className={`py-2 rounded-xl text-sm font-bold border-2 ${picking === 'dropoff' ? 'border-brand bg-brand text-white' : 'border-neutral-200 text-neutral-600'}`}
          >
            📍 Destination {dropoff ? '✓' : ''}
          </button>
        </div>
        <MapView
          center={city.center}
          zoom={city.zoom}
          markers={markers}
          route={pickup && dropoff ? [pickup, dropoff] : null}
          onClick={placeByTap}
          onMarkerDragEnd={(id, pos) => {
            setDistanceKm(null);
            const kind = id === 'p' ? 'pickup' : 'dropoff';
            if (kind === 'pickup') setPickup(pos);
            else setDropoff(pos);
            // Libellé aligné sur le marqueur déplacé (pas de divergence
            // silencieuse entre l'adresse écrite et le point envoyé).
            const gen = ++labelGen.current[kind];
            programmaticLabel.current[kind] = 'Point indiqué sur la carte';
            if (kind === 'pickup') setPickupLabel('Point indiqué sur la carte');
            else setDropoffLabel('Point indiqué sur la carte');
            void labelForPoint(pos, 'Point indiqué sur la carte').then((label) => {
              if (labelGen.current[kind] !== gen) return;
              programmaticLabel.current[kind] = label;
              if (kind === 'pickup') setPickupLabel(label);
              else setDropoffLabel(label);
            });
          }}
          height={200}
        />
        <p className="text-[11px] text-neutral-400 mt-1">Touchez la carte pour placer un point, ou glissez les marqueurs pour les ajuster.</p>
      </div>

      <div>
        <input
          value={parcel} maxLength={300}
          onChange={(e) => setParcel(e.target.value)}
          placeholder="Qu’est-ce qu’il faut livrer ? (ex. documents, repas, petit carton…)"
          className={inputCls}
        />
        <p className="text-[11px] text-neutral-400 mt-1">Description : 300 caractères maximum ({parcel.length}/300).</p>
      </div>
      <RecipientChoice
        mode={recipientMode}
        onMode={(m) => {
          setRecipientMode(m);
          if (m === 'me') { setRecipientName(currentProfile?.name ?? ''); setRecipientPhone(currentProfile?.phone ?? ''); }
          else { setRecipientName(''); setRecipientPhone(''); }
        }}
        name={recipientName} phone={recipientPhone}
        onName={setRecipientName} onPhone={setRecipientPhone}
        myName={currentProfile?.name ?? ''} myPhone={currentProfile?.phone ?? ''}
        inputCls={inputCls}
      />

      <SpeedChoice
        distanceKm={distErr ? null : distanceKm}
        pickup={pickup}
        dropoff={dropoff}
        speed={speed}
        onChange={setSpeed}
        calculating={distanceLoading || Boolean(geocoding)}
      />

      {distErr && (
        <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
          {distErr} Aucun prix n’est calculé tant que les points ne sont pas dans la ville choisie.
        </p>
      )}
      {identical && pickup && dropoff && (
        <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
          Le départ et la destination sont au même endroit : corrige l’une des deux adresses pour envoyer ta demande.
        </p>
      )}
      {missing.length > 0 && (
        <p className="text-xs font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
          Pour envoyer, complétez : {missing.join(', ')}.
        </p>
      )}
      {error && <p className="text-red-600 text-sm font-medium">{error}</p>}

      <button
        onClick={() => void submit()}
        disabled={!canSubmit}
        className="w-full bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-black py-3.5 rounded-2xl flex items-center justify-center gap-2 transition"
      >
        <Rocket className="w-5 h-5" /> {sending ? 'Envoi…' : price !== null ? `Envoyer ma demande — ${formatPrice(price)}` : 'Envoyer ma demande'}
      </button>
      <p className="text-[11px] text-neutral-400 text-center">
        Un code de confirmation à 6 chiffres sécurisera la remise du colis au destinataire.
      </p>
    </div>
  );
}

// ─── Formulaire de création : points automatiques + prix automatique ────────
// - Bouton « Me localiser » : le GPS pose le point de retrait tout seul.
// - Les adresses tapées sont géocodées (dictionnaire d'Abidjan + Nominatim) :
//   l'application place les points elle-même sur la carte.
// - Le toucher sur la carte et le glisser des marqueurs restent possibles.
// - Le PRIX est calculé par l'application selon la distance routière
//   (voir lib/geo.ts) — le client ne choisit plus le prix.

type GeoHint = { kind: 'idle' | 'searching' | 'found' | 'notfound' | 'error'; text: string };
const IDLE_HINT: GeoHint = { kind: 'idle', text: '' };

function CreateDeliveryForm({ onCreated }: { onCreated: (d: Delivery) => void }) {
  const { createDelivery, state, currentProfile, resetCreateDeliveryFingerprint } = useStore();
  const [cityName, setCityName] = useState('Abidjan');
  const city = CITIES.find((c) => c.name === cityName) ?? CITIES[0];
  const [pickup, setPickup] = useState<LatLng | null>(null);
  const [dropoff, setDropoff] = useState<LatLng | null>(null);
  const [picking, setPicking] = useState<'pickup' | 'dropoff'>('pickup');
  const [pickupLabel, setPickupLabel] = useState('');
  const [dropoffLabel, setDropoffLabel] = useState('');
  const [parcel, setParcel] = useState('');
  const [recipientMode, setRecipientMode] = useState<'me' | 'other' | null>(null);
  const [recipientName, setRecipientName] = useState('');
  const [recipientPhone, setRecipientPhone] = useState('');
  const [created, setCreated] = useState<Delivery | null>(null);
  const { dispatchStatus, dispatchStatusLoading, dispatchStatusError, refreshDispatchStatus } = useCreatedDispatchStatus(created);
  const currentCreated = created
    ? state.deliveries.find((delivery) => delivery.id === created.id) ?? created
    : null;
  const [distanceKm, setDistanceKm] = useState<number | null>(null);
  const [speed, setSpeed] = useState<DeliverySpeed>('standard');
  const [distanceLoading, setDistanceLoading] = useState(false);
  const [locating, setLocating] = useState(false);
  const [locatingText, setLocatingText] = useState('Localisation en cours…');
  // Repli si le GPS échoue : focus + défilement vers la saisie du quartier.
  const pickupInputRef = useRef<HTMLInputElement>(null);
  const [pickupHint, setPickupHint] = useState<GeoHint>(IDLE_HINT);
  const [dropoffHint, setDropoffHint] = useState<GeoHint>(IDLE_HINT);
  const [focus, setFocus] = useState<{ pos: LatLng; nonce: number } | null>(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const submitLock = useRef(false);

  // Libellés posés par le code (GPS, carte) : à ne pas re-géocoder en boucle.
  const programmaticLabel = useRef<{ pickup: string; dropoff: string }>({ pickup: '', dropoff: '' });
  // Génération anti-course : un libellé async (labelForPoint) ne s'applique
  // que si rien n'a changé entre-temps (saisie, autre point, ville…).
  const labelGen = useRef<{ pickup: number; dropoff: number }>({ pickup: 0, dropoff: 0 });
  const autoLocated = useRef(false);
  const focusNonce = useRef(0);

  const distErr = pickup && dropoff ? deliveryDistanceError(cityName, pickup, dropoff) : null;
  const price = distanceKm !== null && pickup && dropoff && !distanceLoading && !distErr
    ? finalPriceForRoute(pickup, dropoff, distanceKm, speed)
    : null;
  const identical = samePlace(pickup, dropoff, pickupLabel, dropoffLabel);
  const searching = pickupHint.kind === 'searching' || dropoffHint.kind === 'searching';

  // Tout changement d’adresse invalide point + prix ; changer de ville
  // efface les points (ils appartenaient à l’ancienne ville).
  const onLabelChange = (kind: 'pickup' | 'dropoff', value: string) => {
    setPicking(kind);
    labelGen.current[kind] += 1;
    programmaticLabel.current[kind] = '';
    setDistanceKm(null);
    if (kind === 'pickup') { setPickup(null); setPickupLabel(value); }
    else { setDropoff(null); setDropoffLabel(value); }
  };
  const onCityChange = (name: string) => {
    if (name === cityName) return;
    setCityName(name);
    setPickup(null); setDropoff(null); setDistanceKm(null);
    setPickupLabel(''); setDropoffLabel('');
    labelGen.current = { pickup: labelGen.current.pickup + 1, dropoff: labelGen.current.dropoff + 1 };
    programmaticLabel.current = { pickup: '', dropoff: '' };
    setPickupHint(IDLE_HINT); setDropoffHint(IDLE_HINT);
    setPicking('pickup');
  };

  const focusOn = (pos: LatLng) => {
    focusNonce.current += 1;
    setFocus({ pos, nonce: focusNonce.current });
  };

  // ── Géolocalisation : pose le point de retrait automatiquement ────────────
  // GPS précis, puis position approximative (Wi-Fi/réseau, utile sur
  // ordinateur sans GPS) si la cause le permet. En cas d'échec, message
  // VRAI selon la cause (refus / introuvable / trop lent) et repli
  // automatique : focus sur la saisie du quartier — jamais d'impasse.
  const locateMe = async () => {
    if (locating) return;
    setLocating(true);
    setLocatingText('Localisation en cours…');
    const result = await getCurrentPositionWithFallback({
      audience: 'client',
      onFallback: () => setLocatingText('GPS précis introuvable, essai en position approximative…'),
    });
    setLocating(false);
    if ('failure' in result) {
      setPicking('pickup');
      setPickupHint({ kind: 'error', text: result.failure.message });
      requestAnimationFrame(() => {
        pickupInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        pickupInputRef.current?.focus({ preventScroll: true });
      });
      return;
    }
    const { fix } = result;
    const pos = { lat: fix.lat, lng: fix.lng };
    setPickup(pos);
    focusOn(pos);
    const acc = formatAccuracy(fix.accuracyM);
    setPickupHint({
      kind: 'found',
      text: fix.approximate
        ? `📍 Position approximative placée${acc ? ` (précision ${acc})` : ''} — fréquent sur ordinateur sans GPS : vérifie le marqueur sur la carte et glisse-le au bon endroit si besoin.`
        : `✓ Point de retrait placé sur ta position${acc ? ` (précision ${acc})` : ''}.`,
    });
    const gen = ++labelGen.current.pickup;
    programmaticLabel.current.pickup = 'Ma position actuelle';
    setPickupLabel('Ma position actuelle');
    void labelForPoint(pos, 'Ma position actuelle').then((label) => {
      if (labelGen.current.pickup !== gen) return;
      programmaticLabel.current.pickup = label;
      setPickupLabel(label);
    });
    setPicking('dropoff');
  };

  // Tentative automatique à l'ouverture de l'écran (sans bloquer si refusée).
  // GPS demandé uniquement sur toucher de « Me localiser », avec
  // l'explication affichée à côté du bouton (pas de demande surprise
  // à l'ouverture de l'écran).
  void autoLocated;

  // ── Géocodage des adresses tapées (debounce 600 ms) ───────────────────────
  const geocodeField = (
    kind: 'pickup' | 'dropoff',
    label: string,
    setPoint: (p: LatLng | null) => void,
    setHint: (h: GeoHint) => void,
  ) => {
    const value = label.trim();
    if (!value) {
      setPoint(null);
      setHint(IDLE_HINT);
      return;
    }
    if (programmaticLabel.current[kind] === label) return; // posé par le code
    setHint({ kind: 'searching', text: 'Recherche du lieu sur la carte…' });
    let cancelled = false;
    const t = setTimeout(() => {
      void geocodeWithTimeout(value, cityName).then((res) => {
        if (cancelled) return;
        if (res) {
          setPoint(res.point);
          focusOn(res.point);
          if (res.kind === 'area_center') {
            programmaticLabel.current[kind] = res.label;
            if (kind === 'pickup') setPickupLabel(res.label); else setDropoffLabel(res.label);
            setHint({ kind: 'found', text: `📍 Point placé au CENTRE de ${res.areaName} (approximatif) : glisse le marqueur sur la carte pour le mettre au bon endroit. Le libellé indique ce centre.` });
          } else {
            setHint({ kind: 'found', text: '✓ Point placé automatiquement sur la carte. Glisse le marqueur pour l’ajuster précisément.' });
          }
        } else {
          setPoint(null);
          setHint({
            kind: 'notfound',
            text: 'Lieu non reconnu automatiquement : le point et le prix ont été effacés. Précise le quartier, ou touche la carte pour placer le point toi-même.',
          });
        }
      });
    }, 600);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  };

  useEffect(
    () => geocodeField('pickup', pickupLabel, setPickup, setPickupHint),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pickupLabel, cityName],
  );
  useEffect(
    () => geocodeField('dropoff', dropoffLabel, setDropoff, setDropoffHint),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dropoffLabel, cityName],
  );

  // ── Distance routière + prix automatique ──────────────────────────────────
  useEffect(() => {
    if (!pickup || !dropoff) {
      setDistanceKm(null);
      setDistanceLoading(false);
      return;
    }
    let cancelled = false;
    setDistanceKm(null);
    setDistanceLoading(true);
    void distanceWithTimeout(pickup, dropoff).then((km) => {
      if (cancelled) return;
      setDistanceKm(km);
      setDistanceLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [pickup, dropoff]);

  // Adresse favorite en un toucher (lot V4) : remplit le champ ; si elle a
  // un point GPS, le point est posé directement, sinon le géocodage habituel
  // prend le relais à partir du texte.
  const applySavedAddress = (kind: 'pickup' | 'dropoff', addr: SavedAddress) => {
    if (kind === 'pickup') setPicking('pickup');
    else setPicking('dropoff');
    if (!addr.city) {
      (kind === 'pickup' ? setPickupHint : setDropoffHint)({
        kind: 'error',
        text: 'Cette ancienne adresse favorite n’a pas de ville enregistrée : complète-la dans Profil → Adresses favorites (ville obligatoire), puis réutilise-la ici.',
      });
      return;
    }
    if (addr.city !== cityName) {
      // Géocodage/point dans LA ville de l'adresse favorite (M10) :
      // la course bascule dans cette ville, l'autre point est effacé.
      setCityName(addr.city);
      setDistanceKm(null);
      if (kind === 'pickup') { setDropoff(null); setDropoffLabel(''); programmaticLabel.current.dropoff = ''; setDropoffHint(IDLE_HINT); }
      else { setPickup(null); setPickupLabel(''); programmaticLabel.current.pickup = ''; setPickupHint(IDLE_HINT); }
    }
    if (addr.point) {
      programmaticLabel.current[kind] = addr.addressText;
      if (kind === 'pickup') {
        setPickup(addr.point);
        setPickupLabel(addr.addressText);
        setPickupHint({ kind: 'found', text: '✓ Adresse favorite appliquée, point GPS posé.' });
      } else {
        setDropoff(addr.point);
        setDropoffLabel(addr.addressText);
        setDropoffHint({ kind: 'found', text: '✓ Adresse favorite appliquée, point GPS posé.' });
      }
      focusOn(addr.point);
    } else if (kind === 'pickup') {
      setPickupLabel(addr.addressText);
    } else {
      setDropoffLabel(addr.addressText);
    }
  };

  const savedChips = (kind: 'pickup' | 'dropoff') =>
    state.addresses.length > 0 ? (
      <div className="flex flex-wrap gap-1.5 mt-1.5">
        {state.addresses.map((a) => (
          <button
            key={`${kind}-${a.id}`}
            onClick={() => applySavedAddress(kind, a)}
            className="flex items-center gap-1 px-2.5 py-1 rounded-full bg-neutral-100 hover:bg-brand-light text-neutral-600 text-[11px] font-bold transition"
          >
            {a.label === 'Maison' ? <Home className="w-3 h-3" /> : a.label === 'Bureau' ? <Briefcase className="w-3 h-3" /> : <MapPin className="w-3 h-3" />}
            {a.label}{a.city ? ` · ${a.city}` : ' · ville à préciser'}
          </button>
        ))}
      </div>
    ) : null;

  const markers = [
    ...(pickup ? [{ id: 'p', pos: pickup, kind: 'pickup' as const, label: 'Point de retrait (glissez pour ajuster)', draggable: true }] : []),
    ...(dropoff ? [{ id: 'd', pos: dropoff, kind: 'dropoff' as const, label: 'Point de livraison (glissez pour ajuster)', draggable: true }] : []),
  ];

  // Point posé au toucher sur la carte : on remplit le libellé si vide.
  const placeByTap = (kind: 'pickup' | 'dropoff', pos: LatLng) => {
    if (kind === 'pickup') setPickup(pos);
    else setDropoff(pos);
    // Libellé TOUJOURS réaligné sur le point touché : avant, un ancien
    // libellé non vide restait avec le nouveau point (divergence
    // libellé/point envoyée au livreur).
    const gen = ++labelGen.current[kind];
    programmaticLabel.current[kind] = 'Point indiqué sur la carte';
    if (kind === 'pickup') setPickupLabel('Point indiqué sur la carte');
    else setDropoffLabel('Point indiqué sur la carte');
    void labelForPoint(pos, 'Point indiqué sur la carte').then((label) => {
      if (labelGen.current[kind] !== gen) return;
      programmaticLabel.current[kind] = label;
      if (kind === 'pickup') setPickupLabel(label);
      else setDropoffLabel(label);
    });
    (kind === 'pickup' ? setPickupHint : setDropoffHint)({
      kind: 'found',
      text: '✓ Point placé sur la carte. Vous pouvez le glisser pour l’ajuster.',
    });
  };

  const missing: string[] = [
    ...(!pickup ? ['le point de retrait'] : []),
    ...(!dropoff ? ['le point de livraison'] : []),
    ...(!parcel.trim() ? ['la description du colis'] : []),
    ...(recipientMode === null ? ['qui reçoit le colis (Pour moi / Autre personne)'] : []),
    ...(recipientMode !== null && !recipientName.trim() ? ['le nom du destinataire'] : []),
    ...(recipientMode !== null && !recipientPhone.trim() ? ['le téléphone du destinataire'] : []),
  ];
  const canSubmit =
    missing.length === 0 && price !== null && !sending && !distanceLoading && !searching && !identical && !distErr;

  const submit = async () => {
    if (sending || submitLock.current) return;
    if (identical) return setError('Le départ et la destination sont au même endroit (moins de 200 m) : corrige l’une des deux adresses.');
    if (pickup && dropoff) {
      const distErr = deliveryDistanceError(cityName, pickup, dropoff);
      if (distErr) return setError(distErr);
    }
    if (distanceLoading || searching) return setError('Le prix est encore en cours de calcul : patiente une seconde puis réessaie.');
    if (!normalizeCiPhone(recipientPhone)) return setError('Le téléphone du destinataire doit être un numéro ivoirien à 10 chiffres (ex. 07 07 07 07 07).');
    if (!pickup) return setError('Il manque le point de retrait : utilisez « Me localiser » ou tapez le quartier de départ.');
    if (!dropoff) return setError('Il manque le point de livraison : tapez le quartier de destination ou touchez la carte.');
    if (!pickupLabel.trim()) return setError('Précisez l’adresse de départ (quartier, repère).');
    if (!dropoffLabel.trim()) return setError('Précisez l’adresse de destination (quartier, repère).');
    if (!parcel.trim()) return setError('Décrivez le colis à livrer (ex. documents, repas, carton 3 kg).');
    if (recipientMode === null) return setError('Choisis qui reçoit le colis : « Pour moi » ou « Autre personne ».');
    if (!recipientName.trim()) return setError('Le nom du destinataire est obligatoire.');
    if (!recipientPhone.trim()) return setError('Le téléphone du destinataire est obligatoire.');
    if (price === null) return setError('Le prix est encore en cours de calcul : patiente une seconde puis réessaie.');
    setError('');
    submitLock.current = true;
    setSending(true);
    try {
      const d = await createDelivery({
        city: cityName, pickup, dropoff, pickupLabel, dropoffLabel,
        parcelDescription: parcel, price, speed, recipientName: recipientName.trim(),
        recipientPhone: normalizeCiPhone(recipientPhone) ?? recipientPhone,
      });
      setPickup(null); setDropoff(null); setPickupLabel(''); setDropoffLabel('');
      setParcel(''); setRecipientMode(null); setRecipientName(''); setRecipientPhone('');
      setDistanceKm(null); setSpeed('standard');
      setPickupHint(IDLE_HINT); setDropoffHint(IDLE_HINT); setPicking('pickup');
      programmaticLabel.current = { pickup: '', dropoff: '' };
      setCreated(d);
    } catch (e) {
      setError(e instanceof Error && e.message
        ? e.message
        : 'La demande n’a pas pu être publiée (problème de connexion). Vérifie ton internet, puis réessaie une seule fois : si la demande apparaît dans « Mes livraisons », ne la renvoie pas.');
    } finally {
      submitLock.current = false;
      setSending(false);
    }
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm';

  const hintCls = (h: GeoHint) =>
    h.kind === 'found'
      ? 'text-emerald-600'
      : h.kind === 'error' || h.kind === 'notfound'
        ? 'text-red-600'
        : 'text-neutral-500';

  if (currentCreated) {
    return <CreatedConfirmation
      delivery={currentCreated}
      dispatchStatus={dispatchStatus}
      statusLoading={dispatchStatusLoading}
      statusError={dispatchStatusError}
      onRefresh={() => { void refreshDispatchStatus(); }}
      onOpen={() => onCreated(currentCreated)}
      onNew={() => { resetCreateDeliveryFingerprint(); setCreated(null); }}
    />;
  }
  return (
    <div className="space-y-4">
      <div>
        <label className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Ville</label>
        <div className="flex flex-wrap gap-1.5 mt-1.5">
          {CITIES.map((c) => (
            <button
              key={c.name}
              onClick={() => onCityChange(c.name)}
              className={`px-3 py-1.5 rounded-full text-xs font-bold ${cityName === c.name ? 'bg-brand text-white' : 'bg-neutral-100 text-neutral-600'}`}
            >
              {c.name}
            </button>
          ))}
        </div>
        <p className="text-[11px] text-neutral-400 mt-1">Changer de ville efface les points placés : replace-les dans la nouvelle ville.</p>
      </div>

      <div>
        <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">
          1. Point de retrait : laisse l’application te localiser
        </span>
        <button
          onClick={() => void locateMe()}
          disabled={locating}
          className="w-full mt-1.5 bg-neutral-900 hover:bg-neutral-800 disabled:bg-neutral-400 text-white font-black py-3 px-2 rounded-2xl flex items-center justify-center gap-2 transition text-center leading-tight"
        >
          {locating ? <Loader2 className="w-5 h-5 animate-spin shrink-0" /> : <LocateFixed className="w-5 h-5 shrink-0" />}
          {locating ? locatingText : '📍 Me localiser (point de retrait automatique)'}
        </button>
        <p className="text-[11px] text-neutral-400 mt-1">
          Sur ordinateur (souvent sans GPS), la position peut être approximative ou introuvable :
          tapez alors simplement le quartier de départ et de destination ci-dessous, les points se
          placent tout seuls sur la carte — ou touchez la carte pour placer le point.
        </p>

        <div className="grid grid-cols-2 gap-2 mt-3 mb-2">
          <button
            onClick={() => setPicking('pickup')}
            className={`py-2 rounded-xl text-sm font-bold border-2 ${picking === 'pickup' ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-200 text-neutral-600'}`}
          >
            📦 Retrait {pickup ? '✓' : ''}
          </button>
          <button
            onClick={() => setPicking('dropoff')}
            className={`py-2 rounded-xl text-sm font-bold border-2 ${picking === 'dropoff' ? 'border-brand bg-brand text-white' : 'border-neutral-200 text-neutral-600'}`}
          >
            📍 Livraison {dropoff ? '✓' : ''}
          </button>
        </div>
        <MapView
          center={city.center}
          zoom={city.zoom}
          markers={markers}
          route={pickup && dropoff ? [pickup, dropoff] : null}
          focus={focus}
          onClick={(pos) => {
            if (picking === 'pickup') {
              placeByTap('pickup', pos);
              setPicking('dropoff');
            } else {
              placeByTap('dropoff', pos);
            }
          }}
          onMarkerDragEnd={(id, pos) => {
            setDistanceKm(null);
            const kind = id === 'p' ? 'pickup' : 'dropoff';
            if (kind === 'pickup') setPickup(pos);
            else setDropoff(pos);
            // Libellé aligné sur le marqueur déplacé (pas de divergence
            // silencieuse entre l'adresse écrite et le point envoyé).
            const gen = ++labelGen.current[kind];
            programmaticLabel.current[kind] = 'Point indiqué sur la carte';
            if (kind === 'pickup') setPickupLabel('Point indiqué sur la carte');
            else setDropoffLabel('Point indiqué sur la carte');
            void labelForPoint(pos, 'Point indiqué sur la carte').then((label) => {
              if (labelGen.current[kind] !== gen) return;
              programmaticLabel.current[kind] = label;
              if (kind === 'pickup') setPickupLabel(label);
              else setDropoffLabel(label);
            });
          }}
          height={280}
        />
        {(pickup || dropoff) && (
          <button
            onClick={() => {
              setPickup(null);
              setDropoff(null);
              setDistanceKm(null);
              setPickupHint(IDLE_HINT);
              setDropoffHint(IDLE_HINT);
              setPicking('pickup');
              programmaticLabel.current = { pickup: '', dropoff: '' };
            }}
            className="mt-1.5 text-xs font-semibold text-neutral-500 flex items-center gap-1"
          >
            <X className="w-3.5 h-3.5" /> Effacer les points
          </button>
        )}
      </div>

      <div className="space-y-3">
        <div>
          <AddressAutocomplete value={pickupLabel} city={cityName} inputRef={pickupInputRef}
            onChange={(v) => onLabelChange('pickup', v)}
            onSelect={(label, point) => { programmaticLabel.current.pickup = label; setPickup(point); setPickupLabel(label); focusOn(point); setPickupHint({ kind: 'found', text: '✓ Adresse choisie, point exact placé.' }); setPicking('dropoff'); }}
            onSharedLocation={(loc) => { programmaticLabel.current.pickup = loc.label ?? 'Localisation partagée'; setPickup(loc.point); setPickupLabel(loc.label ?? 'Localisation partagée'); focusOn(loc.point); }}
            placeholder="Adresse de départ : tape ta rue (ex. Yopougon…) ou colle un lien"
            className={inputCls} />
          {savedChips('pickup')}
          {pickupHint.text && (
            <p className={pickupHint.kind === 'error'
              ? 'text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2 mt-1 leading-relaxed'
              : `text-xs font-medium mt-1 ${hintCls(pickupHint)}`}>
              {pickupHint.text}
            </p>
          )}
        </div>
        <div>
          <AddressAutocomplete value={dropoffLabel} city={cityName}
            onChange={(v) => onLabelChange('dropoff', v)}
            onSelect={(label, point) => { programmaticLabel.current.dropoff = label; setDropoff(point); setDropoffLabel(label); focusOn(point); setDropoffHint({ kind: 'found', text: '✓ Adresse choisie, point exact placé.' }); }}
            onSharedLocation={(loc) => { programmaticLabel.current.dropoff = loc.label ?? 'Localisation partagée'; setDropoff(loc.point); setDropoffLabel(loc.label ?? 'Localisation partagée'); focusOn(loc.point); }}
            placeholder="Adresse de destination : tape la rue ou colle un lien de localisation"
            className={inputCls} />
          {savedChips('dropoff')}
          {dropoffHint.text && <p className={`text-xs font-medium mt-1 ${hintCls(dropoffHint)}`}>{dropoffHint.text}</p>}
        </div>
        <div>
          <input value={parcel} maxLength={300} onChange={(e) => setParcel(e.target.value)} placeholder="Description du colis (ex. documents, repas, carton 3 kg)…" className={inputCls} />
          <p className="text-[11px] text-neutral-400 mt-1">Adresses : 200 caractères max · description : 300 max ({parcel.length}/300).</p>
        </div>
        <RecipientChoice
          mode={recipientMode}
          onMode={(m) => {
            setRecipientMode(m);
            if (m === 'me') { setRecipientName(currentProfile?.name ?? ''); setRecipientPhone(currentProfile?.phone ?? ''); }
            else { setRecipientName(''); setRecipientPhone(''); }
          }}
          name={recipientName} phone={recipientPhone}
          onName={setRecipientName} onPhone={setRecipientPhone}
          myName={currentProfile?.name ?? ''} myPhone={currentProfile?.phone ?? ''}
          inputCls={inputCls}
        />
      </div>

      <SpeedChoice
        distanceKm={distErr ? null : distanceKm}
        pickup={pickup}
        dropoff={dropoff}
        speed={speed}
        onChange={setSpeed}
        calculating={distanceLoading || searching}
      />

      {distErr && (
        <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
          {distErr} Aucun prix n’est calculé tant que les points ne sont pas dans la ville choisie.
        </p>
      )}
      {identical && pickup && dropoff && (
        <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
          Le départ et la destination sont au même endroit : corrige l’une des deux adresses pour publier ta demande.
        </p>
      )}
      {missing.length > 0 && (
        <p className="text-xs font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
          Pour publier, complète : {missing.join(', ')}.
        </p>
      )}
      {error && <p className="text-red-600 text-sm font-medium">{error}</p>}

      <button
        onClick={() => void submit()}
        disabled={!canSubmit}
        className="w-full bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-black py-3.5 rounded-2xl flex items-center justify-center gap-2 transition"
      >
        <Plus className="w-5 h-5" /> {sending ? 'Publication…' : price !== null ? `Publier ma demande — ${formatPrice(price)}` : 'Publier ma demande'}
      </button>
      <p className="text-[11px] text-neutral-400 text-center flex items-center justify-center gap-1">
        <MapPin className="w-3 h-3" /> Un code de confirmation à 6 chiffres sera généré pour sécuriser la remise du colis.
      </p>
    </div>
  );
}

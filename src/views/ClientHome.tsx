import { useEffect, useMemo, useRef, useState } from 'react';
import { Briefcase, ChevronRight, Home, Loader2, LocateFixed, MapPin, Package, Plus, Rocket, X } from 'lucide-react';
import { useStore, formatPrice, formatDateTime } from '../store';
import type { Delivery, LatLng, SavedAddress } from '../types';
import { CITIES } from '../data';
import { geocodeAddress, labelForPoint, priceForDistance, roadDistanceKm } from '../lib/geo';
import MapView from '../components/MapView';
import { AddressLine, EmptyState, StatusBadge } from '../components/ui';
import ClientProfile from './ClientProfile';

type Tab = 'nouvelle' | 'mes-livraisons' | 'profil';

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
      <div className="grid grid-cols-3 gap-1 p-1 bg-neutral-100 rounded-2xl mb-4">
        <button
          onClick={() => setTab('nouvelle')}
          className={`py-2.5 rounded-xl font-bold text-[13px] ${tab === 'nouvelle' ? 'bg-neutral-900 text-white shadow' : 'text-neutral-500'}`}
        >
          Nouvelle
        </button>
        <button
          onClick={() => setTab('mes-livraisons')}
          className={`py-2.5 rounded-xl font-bold text-[13px] ${tab === 'mes-livraisons' ? 'bg-neutral-900 text-white shadow' : 'text-neutral-500'}`}
        >
          Mes livraisons{activeCount > 0 ? ` (${activeCount})` : ''}
        </button>
        <button
          onClick={() => setTab('profil')}
          className={`py-2.5 rounded-xl font-bold text-[13px] ${tab === 'profil' ? 'bg-neutral-900 text-white shadow' : 'text-neutral-500'}`}
        >
          Profil
        </button>
      </div>

      {tab === 'profil' ? (
        <ClientProfile openDelivery={openDelivery} />
      ) : tab === 'nouvelle' ? (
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
              className={`py-3 rounded-2xl font-black text-sm flex items-center justify-center gap-2 transition ${mode === 'detaillee' ? 'bg-neutral-900 text-white shadow' : 'bg-white border-2 border-neutral-200 text-neutral-600'}`}
            >
              <Package className="w-4 h-4" /> Demande détaillée
            </button>
          </div>
          {mode === 'express' ? (
            <ExpressRequestForm onCreated={(d) => openDelivery(d)} />
          ) : (
            <CreateDeliveryForm onCreated={(d) => openDelivery(d)} />
          )}
        </div>
      ) : mine.length === 0 ? (
        <EmptyState text="Vous n'avez pas encore de livraison. Créez votre première demande !" />
      ) : (
        <div className="space-y-3">
          {mine.map((d) => (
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
              {d.priority && d.status === 'en_attente' && (
                <p className="text-[11px] font-bold text-brand-dark bg-brand-light border border-brand/30 rounded-lg px-2 py-1.5 mt-2.5">
                  ⚡ Livraison prioritaire — proposée en premier aux livreurs
                  {d.cancelledByCourierAt ? ' (un livreur avait annulé : votre demande a été relancée automatiquement)' : ''}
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
// Le destinataire est pré-rempli avec le client lui-même (nom + numéro du
// profil) : c'est ce numéro que le livreur appellera.

function ExpressRequestForm({ onCreated }: { onCreated: (d: Delivery) => void }) {
  const { createDelivery, currentProfile } = useStore();
  const [cityName, setCityName] = useState('Abidjan');
  const city = CITIES.find((c) => c.name === cityName) ?? CITIES[0];
  const [pickup, setPickup] = useState<LatLng | null>(null);
  const [dropoff, setDropoff] = useState<LatLng | null>(null);
  const [picking, setPicking] = useState<'pickup' | 'dropoff'>('pickup');
  const [pickupLabel, setPickupLabel] = useState('');
  const [dropoffLabel, setDropoffLabel] = useState('');
  const [parcel, setParcel] = useState('');
  const [recipientName, setRecipientName] = useState(currentProfile?.name ?? '');
  const [recipientPhone, setRecipientPhone] = useState(currentProfile?.phone ?? '');
  const [distanceKm, setDistanceKm] = useState<number | null>(null);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);

  const programmaticLabel = useRef<{ pickup: string; dropoff: string }>({ pickup: '', dropoff: '' });
  const autoLocated = useRef(false);

  const price = distanceKm !== null ? priceForDistance(distanceKm) : null;

  const locateMe = (silent = false) => {
    if (!('geolocation' in navigator)) {
      if (!silent) setError('La localisation GPS n’est pas disponible sur cet appareil : tapez votre quartier de départ ci-dessous.');
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (geo) => {
        const pos = { lat: geo.coords.latitude, lng: geo.coords.longitude };
        setPickup(pos);
        setLocating(false);
        void labelForPoint(pos, 'Ma position actuelle').then((label) => {
          programmaticLabel.current.pickup = label;
          setPickupLabel(label);
        });
        setPicking('dropoff');
      },
      () => {
        setLocating(false);
        if (!silent) setError('Impossible de vous localiser : activez le GPS et autorisez l’application, ou tapez votre quartier de départ.');
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 },
    );
  };

  useEffect(() => {
    if (autoLocated.current) return;
    autoLocated.current = true;
    locateMe(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Géocodage des adresses tapées (même moteur que le formulaire détaillé).
  useEffect(() => {
    const value = pickupLabel.trim();
    if (!value || programmaticLabel.current.pickup === pickupLabel) return;
    let cancelled = false;
    const t = setTimeout(() => {
      void geocodeAddress(value, cityName).then((pos) => {
        if (!cancelled && pos) setPickup(pos);
      });
    }, 600);
    return () => { cancelled = true; clearTimeout(t); };
  }, [pickupLabel, cityName]);
  useEffect(() => {
    const value = dropoffLabel.trim();
    if (!value || programmaticLabel.current.dropoff === dropoffLabel) return;
    let cancelled = false;
    const t = setTimeout(() => {
      void geocodeAddress(value, cityName).then((pos) => {
        if (!cancelled && pos) setDropoff(pos);
      });
    }, 600);
    return () => { cancelled = true; clearTimeout(t); };
  }, [dropoffLabel, cityName]);

  // Distance routière + prix automatique.
  useEffect(() => {
    if (!pickup || !dropoff) {
      setDistanceKm(null);
      return;
    }
    let cancelled = false;
    void roadDistanceKm(pickup, dropoff).then((km) => {
      if (!cancelled) setDistanceKm(km);
    });
    return () => { cancelled = true; };
  }, [pickup, dropoff]);

  const placeByTap = (pos: LatLng) => {
    if (picking === 'pickup') {
      setPickup(pos);
      if (!pickupLabel.trim()) {
        void labelForPoint(pos, 'Point indiqué sur la carte').then((label) => {
          programmaticLabel.current.pickup = label;
          setPickupLabel(label);
        });
      }
      setPicking('dropoff');
    } else {
      setDropoff(pos);
      if (!dropoffLabel.trim()) {
        void labelForPoint(pos, 'Point indiqué sur la carte').then((label) => {
          programmaticLabel.current.dropoff = label;
          setDropoffLabel(label);
        });
      }
    }
  };

  const missing: string[] = [
    ...(!pickup ? ['votre position de départ'] : []),
    ...(!dropoff ? ['la destination'] : []),
    ...(!parcel.trim() ? ['ce qu’il faut livrer'] : []),
    ...(!recipientPhone.trim() ? ['votre numéro de téléphone'] : []),
  ];
  const canSubmit = missing.length === 0 && price !== null && !sending;

  const submit = async () => {
    if (sending) return;
    if (!pickup) return setError('Il manque votre position : touchez « Me localiser » ou tapez votre quartier de départ.');
    if (!dropoff) return setError('Il manque la destination : tapez le quartier où la livraison doit arriver.');
    if (!pickupLabel.trim()) return setError('Précisez l’adresse de départ (quartier, repère).');
    if (!dropoffLabel.trim()) return setError('Précisez l’adresse de destination (quartier, repère).');
    if (!parcel.trim()) return setError('Dites ce qu’il faut livrer (ex. documents, repas, petit carton).');
    if (!recipientPhone.trim()) return setError('Votre numéro est obligatoire : c’est celui que le livreur appellera.');
    if (price === null) return setError('Le prix est encore en cours de calcul : patientez une seconde puis réessayez.');
    setError('');
    setSending(true);
    try {
      const d = await createDelivery({
        city: cityName, pickup, dropoff, pickupLabel, dropoffLabel,
        parcelDescription: parcel, price,
        recipientName: recipientName.trim() || currentProfile?.name || 'Moi-même',
        recipientPhone,
      });
      onCreated(d);
    } catch {
      setError('La demande n’a pas pu être envoyée (problème de connexion). Vérifiez votre internet et réessayez.');
    } finally {
      setSending(false);
    }
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm';

  const markers = [
    ...(pickup ? [{ id: 'p', pos: pickup, kind: 'pickup' as const, label: 'Votre position (départ)', draggable: true }] : []),
    ...(dropoff ? [{ id: 'd', pos: dropoff, kind: 'dropoff' as const, label: 'Destination de la livraison', draggable: true }] : []),
  ];

  return (
    <div className="space-y-4">
      <div className="bg-neutral-950 rounded-2xl p-4">
        <p className="text-white font-black flex items-center gap-2">
          <Rocket className="w-5 h-5 text-brand" /> Je cherche un livreur
        </p>
        <p className="text-neutral-400 text-xs mt-1 leading-relaxed">
          Indiquez où vous êtes et où la livraison doit arriver : votre demande part
          immédiatement aux livreurs en ligne de votre secteur. Le premier qui accepte
          vient vers vous et vous appelle.
        </p>
      </div>

      <div>
        <label className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Ville</label>
        <div className="flex flex-wrap gap-1.5 mt-1.5">
          {CITIES.map((c) => (
            <button
              key={c.name}
              onClick={() => setCityName(c.name)}
              className={`px-3 py-1.5 rounded-full text-xs font-bold ${cityName === c.name ? 'bg-brand text-white' : 'bg-neutral-100 text-neutral-600'}`}
            >
              {c.name}
            </button>
          ))}
        </div>
      </div>

      <div>
        <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">1. Votre position (départ)</span>
        <button
          onClick={() => locateMe(false)}
          disabled={locating}
          className="w-full mt-1.5 bg-neutral-900 hover:bg-neutral-800 disabled:bg-neutral-400 text-white font-black py-3 rounded-2xl flex items-center justify-center gap-2 transition"
        >
          {locating ? <Loader2 className="w-5 h-5 animate-spin" /> : <LocateFixed className="w-5 h-5" />}
          {locating ? 'Localisation en cours…' : '📍 Me localiser'}
        </button>
        <input
          value={pickupLabel}
          onChange={(e) => { setPicking('pickup'); setPickupLabel(e.target.value); }}
          placeholder="Votre quartier / adresse de départ (ex. Angré, près de la pharmacie…)"
          className={`${inputCls} mt-2`}
        />
      </div>

      <div>
        <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">2. Où la livraison doit arriver</span>
        <input
          value={dropoffLabel}
          onChange={(e) => { setPicking('dropoff'); setDropoffLabel(e.target.value); }}
          placeholder="Quartier / adresse de destination (ex. Plateau, rue des Jardins…)"
          className={`${inputCls} mt-1.5`}
        />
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
            if (id === 'p') setPickup(pos);
            else setDropoff(pos);
          }}
          height={200}
        />
        <p className="text-[11px] text-neutral-400 mt-1">Touchez la carte pour placer un point, ou glissez les marqueurs pour les ajuster.</p>
      </div>

      <input
        value={parcel}
        onChange={(e) => setParcel(e.target.value)}
        placeholder="Qu’est-ce qu’il faut livrer ? (ex. documents, repas, petit carton…)"
        className={inputCls}
      />
      <div className="grid grid-cols-2 gap-3">
        <input value={recipientName} onChange={(e) => setRecipientName(e.target.value)} placeholder="Nom du destinataire" className={inputCls} />
        <input value={recipientPhone} onChange={(e) => setRecipientPhone(e.target.value)} placeholder="Tél. destinataire" inputMode="tel" className={inputCls} />
      </div>
      <p className="text-[11px] text-neutral-400 -mt-2">
        Pré-rempli avec vos coordonnées : le livreur qui accepte vous appellera au {currentProfile?.phone ?? 'numéro de votre profil'}.
      </p>

      <div className="bg-orange-50 border-2 border-brand/40 rounded-2xl p-4 text-center">
        <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Prix de la livraison</span>
        {price !== null && distanceKm !== null ? (
          <>
            <p className="text-3xl font-black text-neutral-900 mt-1">{formatPrice(price)}</p>
            <p className="text-xs font-semibold text-neutral-600 mt-1">
              Distance estimée : {distanceKm.toFixed(1).replace('.', ',')} km — prix fixé par l’application, affiché avant l’envoi.
            </p>
          </>
        ) : (
          <p className="text-sm font-semibold text-neutral-600 mt-1.5">
            Le prix sera calculé automatiquement selon la distance, dès que le départ et la destination seront placés.
          </p>
        )}
      </div>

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
        Un code de confirmation à 4 chiffres sécurisera la remise du colis au destinataire.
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
  const { createDelivery, state } = useStore();
  const [cityName, setCityName] = useState('Abidjan');
  const city = CITIES.find((c) => c.name === cityName) ?? CITIES[0];
  const [pickup, setPickup] = useState<LatLng | null>(null);
  const [dropoff, setDropoff] = useState<LatLng | null>(null);
  const [picking, setPicking] = useState<'pickup' | 'dropoff'>('pickup');
  const [pickupLabel, setPickupLabel] = useState('');
  const [dropoffLabel, setDropoffLabel] = useState('');
  const [parcel, setParcel] = useState('');
  const [recipientName, setRecipientName] = useState('');
  const [recipientPhone, setRecipientPhone] = useState('');
  const [distanceKm, setDistanceKm] = useState<number | null>(null);
  const [distanceLoading, setDistanceLoading] = useState(false);
  const [locating, setLocating] = useState(false);
  const [pickupHint, setPickupHint] = useState<GeoHint>(IDLE_HINT);
  const [dropoffHint, setDropoffHint] = useState<GeoHint>(IDLE_HINT);
  const [focus, setFocus] = useState<{ pos: LatLng; nonce: number } | null>(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);

  // Libellés posés par le code (GPS, carte) : à ne pas re-géocoder en boucle.
  const programmaticLabel = useRef<{ pickup: string; dropoff: string }>({ pickup: '', dropoff: '' });
  const autoLocated = useRef(false);
  const focusNonce = useRef(0);

  const price = distanceKm !== null ? priceForDistance(distanceKm) : null;

  const focusOn = (pos: LatLng) => {
    focusNonce.current += 1;
    setFocus({ pos, nonce: focusNonce.current });
  };

  // ── Géolocalisation : pose le point de retrait automatiquement ────────────
  const locateMe = (silent = false) => {
    if (!('geolocation' in navigator)) {
      if (!silent) setPickupHint({ kind: 'error', text: 'La localisation GPS n’est pas disponible sur cet appareil.' });
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (geo) => {
        const pos = { lat: geo.coords.latitude, lng: geo.coords.longitude };
        setPickup(pos);
        focusOn(pos);
        setLocating(false);
        setPickupHint({ kind: 'found', text: '✓ Point de retrait placé sur votre position.' });
        void labelForPoint(pos, 'Ma position actuelle').then((label) => {
          programmaticLabel.current.pickup = label;
          setPickupLabel(label);
        });
        setPicking('dropoff');
      },
      () => {
        setLocating(false);
        if (!silent) {
          setPickupHint({
            kind: 'error',
            text: 'Impossible de vous localiser : activez la localisation (GPS) du téléphone, autorisez l’application, puis réessayez — ou tapez votre quartier ci-dessous.',
          });
        }
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 },
    );
  };

  // Tentative automatique à l'ouverture de l'écran (sans bloquer si refusée).
  useEffect(() => {
    if (autoLocated.current) return;
    autoLocated.current = true;
    locateMe(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
      void geocodeAddress(value, cityName).then((pos) => {
        if (cancelled) return;
        if (pos) {
          setPoint(pos);
          focusOn(pos);
          setHint({ kind: 'found', text: '✓ Point placé automatiquement sur la carte. Vous pouvez le glisser pour l’ajuster.' });
        } else {
          setHint({
            kind: 'notfound',
            text: 'Lieu non reconnu automatiquement : touchez la carte ou glissez le marqueur pour placer le point précisément.',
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
    setDistanceLoading(true);
    void roadDistanceKm(pickup, dropoff).then((km) => {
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
            {a.label}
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
    const currentLabel = kind === 'pickup' ? pickupLabel : dropoffLabel;
    if (kind === 'pickup') setPickup(pos);
    else setDropoff(pos);
    if (!currentLabel.trim()) {
      void labelForPoint(pos, 'Point indiqué sur la carte').then((label) => {
        programmaticLabel.current[kind] = label;
        if (kind === 'pickup') setPickupLabel(label);
        else setDropoffLabel(label);
      });
    }
    (kind === 'pickup' ? setPickupHint : setDropoffHint)({
      kind: 'found',
      text: '✓ Point placé sur la carte. Vous pouvez le glisser pour l’ajuster.',
    });
  };

  const missing: string[] = [
    ...(!pickup ? ['le point de retrait'] : []),
    ...(!dropoff ? ['le point de livraison'] : []),
    ...(!parcel.trim() ? ['la description du colis'] : []),
    ...(!recipientName.trim() ? ['le nom du destinataire'] : []),
    ...(!recipientPhone.trim() ? ['le téléphone du destinataire'] : []),
  ];
  const canSubmit = missing.length === 0 && price !== null && !sending;

  const submit = async () => {
    if (sending) return;
    if (!pickup) return setError('Il manque le point de retrait : utilisez « Me localiser » ou tapez le quartier de départ.');
    if (!dropoff) return setError('Il manque le point de livraison : tapez le quartier de destination ou touchez la carte.');
    if (!pickupLabel.trim()) return setError('Précisez l’adresse de départ (quartier, repère).');
    if (!dropoffLabel.trim()) return setError('Précisez l’adresse de destination (quartier, repère).');
    if (!parcel.trim()) return setError('Décrivez le colis à livrer (ex. documents, repas, carton 3 kg).');
    if (!recipientName.trim()) return setError('Le nom du destinataire est obligatoire.');
    if (!recipientPhone.trim()) return setError('Le téléphone du destinataire est obligatoire.');
    if (price === null) return setError('Le prix est encore en cours de calcul : patientez une seconde puis réessayez.');
    setError('');
    setSending(true);
    try {
      const d = await createDelivery({
        city: cityName, pickup, dropoff, pickupLabel, dropoffLabel,
        parcelDescription: parcel, price, recipientName, recipientPhone,
      });
      onCreated(d);
    } catch {
      setError('La demande n’a pas pu être publiée (problème de connexion). Vérifiez votre internet et réessayez.');
    } finally {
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

  return (
    <div className="space-y-4">
      <div>
        <label className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Ville</label>
        <div className="flex flex-wrap gap-1.5 mt-1.5">
          {CITIES.map((c) => (
            <button
              key={c.name}
              onClick={() => setCityName(c.name)}
              className={`px-3 py-1.5 rounded-full text-xs font-bold ${cityName === c.name ? 'bg-brand text-white' : 'bg-neutral-100 text-neutral-600'}`}
            >
              {c.name}
            </button>
          ))}
        </div>
      </div>

      <div>
        <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">
          1. Point de retrait : laissez l’application vous localiser
        </span>
        <button
          onClick={() => locateMe(false)}
          disabled={locating}
          className="w-full mt-1.5 bg-neutral-900 hover:bg-neutral-800 disabled:bg-neutral-400 text-white font-black py-3 rounded-2xl flex items-center justify-center gap-2 transition"
        >
          {locating ? <Loader2 className="w-5 h-5 animate-spin" /> : <LocateFixed className="w-5 h-5" />}
          {locating ? 'Localisation en cours…' : '📍 Me localiser (point de retrait automatique)'}
        </button>
        <p className="text-[11px] text-neutral-400 mt-1">
          Ou tapez simplement le quartier de départ et de destination ci-dessous : les points se placent tout seuls sur la carte.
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
            if (id === 'p') setPickup(pos);
            else setDropoff(pos);
          }}
          height={280}
        />
        {(pickup || dropoff) && (
          <button
            onClick={() => {
              setPickup(null);
              setDropoff(null);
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
          <input
            value={pickupLabel}
            onChange={(e) => { setPicking('pickup'); setPickupLabel(e.target.value); }}
            placeholder="Adresse de départ (ex. Angré, Yopougon, Plateau…)"
            className={inputCls}
          />
          {savedChips('pickup')}
          {pickupHint.text && <p className={`text-xs font-medium mt-1 ${hintCls(pickupHint)}`}>{pickupHint.text}</p>}
        </div>
        <div>
          <input
            value={dropoffLabel}
            onChange={(e) => { setPicking('dropoff'); setDropoffLabel(e.target.value); }}
            placeholder="Adresse de destination (ex. Plateau, Riviera, Koumassi…)"
            className={inputCls}
          />
          {savedChips('dropoff')}
          {dropoffHint.text && <p className={`text-xs font-medium mt-1 ${hintCls(dropoffHint)}`}>{dropoffHint.text}</p>}
        </div>
        <input value={parcel} onChange={(e) => setParcel(e.target.value)} placeholder="Description du colis (ex. documents, repas, carton 3 kg)…" className={inputCls} />
        <div className="grid grid-cols-2 gap-3">
          <input value={recipientName} onChange={(e) => setRecipientName(e.target.value)} placeholder="Nom du destinataire" className={inputCls} />
          <input value={recipientPhone} onChange={(e) => setRecipientPhone(e.target.value)} placeholder="Tél. destinataire" inputMode="tel" className={inputCls} />
        </div>
      </div>

      <div className="bg-orange-50 border-2 border-brand/40 rounded-2xl p-4 text-center">
        <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Prix de la livraison</span>
        {price !== null && distanceKm !== null ? (
          <>
            <p className="text-3xl font-black text-neutral-900 mt-1">{formatPrice(price)}</p>
            <p className="text-xs font-semibold text-neutral-600 mt-1">
              Distance estimée : {distanceKm.toFixed(1).replace('.', ',')} km
            </p>
            <p className="text-[11px] text-neutral-500 mt-1">
              Prix fixé par l’application selon la distance — 100 % pour le livreur, aucune commission.
            </p>
          </>
        ) : (
          <p className="text-sm font-semibold text-neutral-600 mt-1.5">
            {pickup && dropoff
              ? distanceLoading
                ? 'Calcul du prix en cours…'
                : 'Calcul du prix en cours…'
              : 'Le prix sera calculé automatiquement selon la distance, dès que les deux points seront placés.'}
          </p>
        )}
      </div>

      {missing.length > 0 && (
        <p className="text-xs font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
          Pour publier, complétez : {missing.join(', ')}.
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
        <MapPin className="w-3 h-3" /> Un code de confirmation à 4 chiffres sera généré pour sécuriser la remise du colis.
      </p>
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight, Briefcase, ChevronRight, ChevronLeft, Gift, Home, LayoutGrid, Loader2, LocateFixed, MapPin, Package, Plus, RefreshCw, Rocket, ShieldCheck, ShoppingCart, User, Utensils, Wrench, X, ImagePlus, LifeBuoy, Trash2,
} from 'lucide-react';
import { useStore, formatPrice, formatDateTime } from '../store';
import type { Delivery, DeliverySpeed, DispatchStatus, LatLng, SavedAddress } from '../types';
import { CITIES } from '../data';
import { deliveryDistanceError, finalPriceForRoute, geocodeAddressDetailed, haversineKm, isSamePoint, labelForPoint, normalizeText, roadDistanceKm, type GeocodeResult } from '../lib/geo';
import { normalizeCiPhone, requireSupabase } from '../lib/supabase';
import MapView from '../components/MapView';
import { AddressLine, DeliveryProgressStepper, EmptyState, RefreshButton, SpeedBadge, StatusBadge, withTimeout } from '../components/ui';
import ClientProfile, { SettingsSection, type Section as ProfileSection } from './ClientProfile';
import NotificationCenter from '../components/NotificationCenter';
import AddressAutocomplete from '../components/AddressAutocomplete';
import { buildShareLink, sharedLocationFromUrl, takeSharedLocation, type SharedLocation } from '../lib/shareLocation';
import { formatAccuracy, getCurrentPositionWithFallback } from '../lib/geolocation';

type Tab = 'nouvelle' | 'mes-livraisons' | 'profil' | 'notifications';

/** Départ et destination confondus (même point à 50 m près ou même libellé). */
function samePlace(a: LatLng | null, b: LatLng | null, labelA: string, labelB: string): boolean {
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

const ORDER_STEPS = ['Retrait', 'Dépôt', 'Colis', 'Photo & infos', 'Vitesse', 'Prix'] as const;

/** Compresse une photo de colis (max 720 px, JPEG) pour rester légère sur mobile. */
async function fileToParcelPhoto(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('Choisis une image.');
  if (file.size > 8 * 1024 * 1024) throw new Error('Photo trop lourde (8 Mo maximum).');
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
  const max = 720;
  const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Retouche image indisponible sur ce téléphone.');
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  let out = canvas.toDataURL('image/jpeg', 0.72);
  if (out.length > 460000) out = canvas.toDataURL('image/jpeg', 0.55);
  if (out.length > 480000) throw new Error('Photo trop lourde après compression. Choisis une autre image.');
  return out;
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
          className={`py-2.5 rounded-full text-sm font-bold border transition ${mode === 'me' ? 'border-brand bg-peach text-ink shadow-sm' : 'border-neutral-200 bg-white text-neutral-600'}`}>
          🙋 Pour moi
        </button>
        <button type="button" onClick={() => onMode('other')} aria-pressed={mode === 'other'}
          className={`py-2.5 rounded-full text-sm font-bold border transition ${mode === 'other' ? 'border-brand bg-peach text-ink shadow-sm' : 'border-neutral-200 bg-white text-neutral-600'}`}>
          👤 Autre personne
        </button>
      </div>
      {mode === null && (
        <p className="text-[11px] text-neutral-400 mt-1.5">Choisis : le livreur appellera ce numéro et lui demandera le code à 6 chiffres.</p>
      )}
      {mode !== null && (
        <>
          <div className="grid grid-cols-2 gap-2.5 mt-2.5">
            <input value={name} onChange={(e) => onName(e.target.value)} maxLength={80}
              placeholder="Nom du destinataire" className={inputCls} />
            <input value={phone} onChange={(e) => onPhone(e.target.value)} maxLength={20}
              placeholder="Tél. destinataire" inputMode="tel" className={inputCls} />
          </div>
          <p className="text-[11px] text-neutral-400 mt-1.5">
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
  let title = 'Livraison confirmée !';
  let message = 'Ton colis est entre de bonnes mains.';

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
    <div className="mk-success-card">
      <div className="mk-success-anim" aria-hidden="true">
        <span className="mk-success-ring" />
        <span className="mk-success-ring mk-success-ring--2" />
        <span className="mk-success-spark mk-success-spark--1">✦</span>
        <span className="mk-success-spark mk-success-spark--2">✦</span>
        <span className="mk-success-spark mk-success-spark--3">●</span>
        <img src="/mascotte.webp" alt="" />
      </div>
      <p className="mk-success-title">{title}</p>
      <p className="mk-success-sub">{message}</p>
      <div className="bg-white/85 border border-white rounded-2xl p-3.5 mt-4 text-left space-y-3 shadow-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-extrabold text-neutral-500 uppercase tracking-wide">Suivi en direct</span>
          <StatusBadge status={delivery.status} />
        </div>
        <DeliveryProgressStepper status={delivery.status} />
        <p className="text-sm text-neutral-700 leading-relaxed tabular-nums">
          {delivery.pickupLabel} → {delivery.dropoffLabel} · <b>{formatPrice(delivery.price)}</b>.
        </p>
        {statusError && <p className="text-xs text-amber-800">Le statut du dispatch n’a pas pu être vérifié. La demande reste enregistrée ; actualisez ou ouvrez le suivi.</p>}
        {statusLoading && <p className="text-xs text-neutral-500">Vérification du statut réel…</p>}
        {dispatchStatus && delivery.status === 'en_attente' && (
          <p className="text-xs text-neutral-500 tabular-nums">Vague {dispatchStatus.wave} · {dispatchStatus.offeredCount} livreur(s) sollicités au total.</p>
        )}
      </div>
      <button onClick={onOpen} className="w-full mt-3 bg-ink hover:bg-neutral-800 text-white font-bold py-3.5 rounded-2xl text-sm transition shadow-lg">
        Voir ma livraison et le suivi
      </button>
      <div className="grid grid-cols-2 gap-2 mt-2.5">
        <button onClick={onRefresh} disabled={statusLoading} className="bg-white text-ink font-bold py-2.5 rounded-full text-xs border border-neutral-200 disabled:opacity-50">
          Actualiser le statut
        </button>
        <button onClick={onNew} className="bg-white text-neutral-700 font-bold py-2.5 rounded-full text-xs border border-neutral-200">
          Nouvelle livraison
        </button>
      </div>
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

/** Carte vedette pêche inspirée de l’écran 2 du mockup pour une livraison en cours. */
function FeaturedActiveCard({ delivery, onOpen }: { delivery: Delivery; onOpen: () => void }) {
  return (
    <button
      onClick={onOpen}
      className="w-full text-left bg-peach border border-peach-border rounded-3xl p-4 shadow-card hover:shadow-md transition"
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-11 h-11 rounded-2xl bg-white border border-peach-border flex items-center justify-center shrink-0 shadow-sm">
            <Package className="w-5 h-5 text-brand" />
          </div>
          <div className="min-w-0">
            <div className="font-display font-extrabold text-ink text-sm truncate tabular-nums">
              {formatPrice(delivery.price)} · {delivery.city}
            </div>
            <div className="text-xs text-neutral-600 truncate mt-0.5">
              {delivery.parcelDescription}
            </div>
          </div>
        </div>
        <StatusBadge status={delivery.status} />
      </div>

      <div className="mt-4">
        <DeliveryProgressStepper status={delivery.status} />
      </div>

      <div className="grid grid-cols-3 gap-2 mt-3.5 pt-3 border-t border-peach-border/70 text-[11px]">
        <div className="min-w-0">
          <span className="block text-neutral-500">Retrait</span>
          <span className="block font-bold text-ink truncate mt-0.5">{delivery.pickupLabel}</span>
        </div>
        <div className="min-w-0 text-center">
          <span className="block text-brand-dark font-semibold">En cours</span>
          <span className="block font-bold text-ink truncate mt-0.5 tabular-nums">{formatDateTime(delivery.createdAt)}</span>
        </div>
        <div className="min-w-0 text-right">
          <span className="block text-neutral-500">Livraison</span>
          <span className="block font-bold text-ink truncate mt-0.5">{delivery.dropoffLabel}</span>
        </div>
      </div>
    </button>
  );
}

export default function ClientHome({ openDelivery }: { openDelivery: (d: Delivery) => void }) {
  const { state, currentProfile, logout } = useStore();
  const [tab, setTab] = useState<Tab>('nouvelle');
  // Dernier onglet quitté pour ouvrir la cloche : le bouton Retour y revient.
  const prevTabRef = useRef<Tab>('nouvelle');
  // Demande express (v10) par défaut : « Je cherche un livreur » — position,
  // destination, prix affiché, envoi. Le formulaire détaillé reste disponible.
  const [mode, setMode] = useState<'express' | 'detaillee'>('express');
  // Écran d'accueil façon maquette (bandeau + services) puis écran de commande.
  const [stage, setStage] = useState<'home' | 'form'>('home');
  // Rubrique du profil à ouvrir depuis le menu latéral (adresses, notifications, assistance).
  const [profileTarget, setProfileTarget] = useState<{ section: ProfileSection; n: number }>({ section: 'menu', n: 0 });
  const [quickParcel, setQuickParcel] = useState<{ text: string; n: number } | null>(null);
  const mine = useMemo(
    () =>
      state.deliveries
        .filter((d) => d.clientId === currentProfile?.id)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [state.deliveries, currentProfile?.id],
  );
  const activeDeliveries = mine.filter((d) => !['livree', 'annulee'].includes(d.status));
  const activeCount = activeDeliveries.length;
  const featured = activeDeliveries[0] ?? null;
  const recentHome = mine.filter((d) => d.id !== featured?.id).slice(0, 3);

  // Le menu latéral (en-tête) pilote les onglets de cet écran.
  useEffect(() => {
    const onTab = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === 'notifications') {
        setTab((prev) => {
          if (prev !== 'notifications') prevTabRef.current = prev;
          return 'notifications';
        });
      } else if (detail === 'nouvelle' || detail === 'mes-livraisons') {
        setTab(detail);
        if (detail === 'nouvelle') setStage('home');
      } else if (detail === 'profil') {
        setTab('profil');
        setProfileTarget({ section: 'menu', n: Date.now() });
      } else if (detail.startsWith('profil:')) {
        setTab('profil');
        setProfileTarget({ section: detail.slice(7) as ProfileSection, n: Date.now() });
      }
    };
    window.addEventListener('soutra:client-tab', onTab);
    return () => window.removeEventListener('soutra:client-tab', onTab);
  }, []);

  return (
    <div>
      <div className="flex items-center justify-between mb-3.5">
        <p className="text-xs text-neutral-500 font-semibold tabular-nums">
          {activeCount > 0 ? `${activeCount} livraison(s) en cours` : 'Aucune livraison en cours'}
        </p>
        <RefreshButton />
      </div>

      {/* Formulaire conservé au changement d'onglet : monté en permanence,
          simplement masqué — plus de saisie perdue en allant voir ses
          livraisons ou son profil. Sécurité : un seul formulaire, dans
          Profil → Sécurité (ClientProfile), avec mot de passe actuel. */}
      <div className={tab === 'nouvelle' ? '' : 'hidden'}>
        {stage === 'home' && (
          <div className="space-y-4">
            <div className="mk-hero-v2">
              <div className="mk-hero-v2-copy">
                <span className="mk-hero-kicker">Livraison moto · Côte d’Ivoire</span>
                <p className="mk-hero-v2-title">Vos colis arrivent à destination, <span>simplement.</span></p>
                <div className="mk-hero-v2-trust">
                  <span><ShieldCheck className="w-3.5 h-3.5" /> Sécurisé</span>
                  <span><Rocket className="w-3.5 h-3.5" /> Rapide</span>
                  <span><b>0 %</b> commission</span>
                </div>
              </div>
              <div className="mk-hero-v2-art">
                <img src="/mascotte.webp" alt="L’éléphant SOUTRAMOTOR sur sa moto" />
              </div>
              <span className="mk-hero-v2-badge">SOUTRAMOTOR</span>
            </div>

            <button type="button" onClick={() => { setQuickParcel({ text: '', n: Date.now() }); setMode('express'); setStage('form'); }} className="mk-cta mk-cta-hero mk-cta-home">
              <span className="mk-cta-icon"><Rocket className="w-5 h-5" /></span>
              <span className="flex-1 text-left">COMMANDER UNE LIVRAISON</span>
              <ArrowRight className="w-5 h-5 shrink-0" />
            </button>

            {featured && <FeaturedActiveCard delivery={featured} onOpen={() => openDelivery(featured)} />}

            {recentHome.length > 0 && (
              <div>
                <div className="flex items-center justify-between px-1 mb-2">
                  <h2 className="mk-section-title !mb-0">Dernières livraisons</h2>
                  <button type="button" onClick={() => setTab('mes-livraisons')} className="text-xs font-bold text-brand inline-flex items-center gap-0.5">
                    Tout voir <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="space-y-2.5">
                  {recentHome.map((d) => (
                    <button key={d.id} type="button" onClick={() => openDelivery(d)} className="mk-recent-card">
                      <span className="mk-recent-thumb">
                        {d.parcelPhotoUrl ? <img src={d.parcelPhotoUrl} alt="" /> : <Package className="w-5 h-5" />}
                      </span>
                      <span className="flex-1 min-w-0">
                        <span className="flex items-center justify-between gap-2">
                          <b className="font-display font-extrabold text-ink tabular-nums">{formatPrice(d.price)}</b>
                          <StatusBadge status={d.status} />
                        </span>
                        <span className="block text-xs text-neutral-600 truncate mt-1">{d.pickupLabel} → {d.dropoffLabel}</span>
                        <span className="block text-[11px] text-neutral-400 truncate mt-0.5 tabular-nums">{formatDateTime(d.createdAt)} · {d.parcelDescription}</span>
                      </span>
                      <ChevronRight className="w-3.5 h-3.5 text-neutral-300 shrink-0" />
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div>
              <h2 className="mk-section-title">Que voulez-vous livrer ?</h2>
              <div className="mk-tiles">
                {([
                  { label: 'Colis express', text: 'Colis express', Icon: Package },
                  { label: 'Repas', text: 'Repas', Icon: Utensils },
                  { label: 'Courses & achats', text: 'Courses et achats', Icon: ShoppingCart },
                  { label: 'Cadeaux', text: 'Cadeau', Icon: Gift },
                  { label: 'Services', text: 'Service / document', Icon: Wrench },
                  { label: 'Autres', text: '', Icon: LayoutGrid },
                ] as { label: string; text: string; Icon: typeof Package }[]).map(({ label, text, Icon }) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => { if (text) setQuickParcel({ text, n: Date.now() }); setMode('express'); setStage('form'); }}
                    className="mk-tile"
                  >
                    <span className="mk-tile-icon"><Icon className="w-5 h-5" /></span>
                    <span className="mk-tile-label">{label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="mk-trust">
              <ShieldCheck className="w-5 h-5 shrink-0 text-emerald-600" />
              <div>
                <b>Livraison sécurisée</b> et en temps réel
                <br />
                <span className="font-normal text-[11.5px] text-emerald-800/80">Code de confirmation à la remise du colis</span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => { setTab('profil'); setProfileTarget({ section: 'assistance', n: Date.now() }); }}
              className="mk-assist-card"
            >
              <span className="mk-assist-icon"><LifeBuoy className="w-5 h-5" /></span>
              <span className="flex-1 text-left">
                <span className="block text-sm font-extrabold text-ink">Besoin d’aide ?</span>
                <span className="block text-xs text-neutral-500">Assistance SOUTRAMOTOR — réponse rapide</span>
              </span>
              <ArrowRight className="w-4 h-4 text-brand shrink-0" />
            </button>


          </div>
        )}

        <div className={stage === 'form' ? '' : 'hidden'}>
          <button type="button" onClick={() => setStage('home')} className="mk-back">
            <ChevronLeft className="w-4 h-4" /> Accueil
          </button>
          {featured && (
            <div className="mb-4">
              <FeaturedActiveCard delivery={featured} onOpen={() => openDelivery(featured)} />
            </div>
          )}
          <div className="grid grid-cols-2 gap-2 p-1.5 bg-white border border-neutral-200/80 rounded-full mb-4 shadow-card">
            <button
              onClick={() => setMode('express')}
              className={`py-2.5 px-3 rounded-full font-bold text-xs flex items-center justify-center gap-1.5 transition whitespace-nowrap ${mode === 'express' ? 'bg-brand text-white shadow-sm' : 'text-neutral-600 hover:text-ink'}`}
            >
              <Rocket className="w-3.5 h-3.5 shrink-0" /> Je cherche un livreur
            </button>
            <button
              onClick={() => setMode('detaillee')}
              className={`py-2.5 px-3 rounded-full font-bold text-xs flex items-center justify-center gap-1.5 transition whitespace-nowrap ${mode === 'detaillee' ? 'bg-ink text-white shadow-sm' : 'text-neutral-600 hover:text-ink'}`}
            >
              <Package className="w-3.5 h-3.5 shrink-0" /> Demande détaillée
            </button>
          </div>
          <div className={mode === 'express' ? '' : 'hidden'}>
            <ExpressRequestForm onCreated={(d) => openDelivery(d)} prefill={quickParcel} />
          </div>
          <div className={mode === 'detaillee' ? '' : 'hidden'}>
            <CreateDeliveryForm onCreated={(d) => openDelivery(d)} />
          </div>
        </div>
      </div>

      {tab === 'notifications' ? (
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => setTab(prevTabRef.current === 'notifications' ? 'nouvelle' : prevTabRef.current)}
            className="inline-flex items-center gap-2 bg-white border border-neutral-200/80 shadow-sm px-3.5 py-2 rounded-full font-bold text-xs text-ink hover:border-brand transition"
          >
            <ChevronLeft className="w-4 h-4" /> Retour
          </button>
          <NotificationCenter title="Mes notifications" />
          <SettingsSection onLogout={logout} notifOnly />
        </div>
      ) : tab === 'profil' ? (
        <ClientProfile openDelivery={openDelivery} initialSection={profileTarget.section} sectionNonce={profileTarget.n} />
      ) : tab === 'mes-livraisons' ? (
        <div className="space-y-3">
          {featured && <FeaturedActiveCard delivery={featured} onOpen={() => openDelivery(featured)} />}
          <BusinessRequestsFollow />
          {mine.length === 0 ? (
            <EmptyState text="Tu n’as pas encore de livraison. Crée ta première demande !" />
          ) : (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between px-1 pt-1">
                <h2 className="font-display font-extrabold text-ink text-sm">Toutes mes livraisons</h2>
                <span className="text-xs font-semibold text-neutral-400 tabular-nums">{mine.length}</span>
              </div>
              {mine.map((d) => (
                <button
                  key={d.id}
                  onClick={() => openDelivery(d)}
                  className="w-full text-left bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card hover:border-brand transition"
                >
                  <div className="flex items-center justify-between gap-2 mb-2.5">
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="w-8 h-8 rounded-2xl bg-canvas flex items-center justify-center shrink-0">
                        <Package className="w-4 h-4 text-brand" />
                      </span>
                      <span className="font-display font-extrabold text-ink tabular-nums">{formatPrice(d.price)}</span>
                      <SpeedBadge speed={d.speed} />
                    </span>
                    <StatusBadge status={d.status} />
                  </div>
                  <div className="space-y-2">
                    <AddressLine icon="pickup" label={d.pickupLabel} />
                    <AddressLine icon="dropoff" label={d.dropoffLabel} />
                  </div>
                  {d.priority && d.status === 'en_attente' && (
                    <p className="text-[11px] font-bold text-brand-dark bg-peach border border-peach-border rounded-2xl px-3 py-2 mt-2.5">
                      ⚡ Livraison prioritaire — proposée en premier aux livreurs
                      {d.cancelledByCourierAt ? ' (un livreur avait annulé : ta demande a été relancée automatiquement)' : ''}
                    </p>
                  )}
                  <div className="flex items-center justify-between gap-2 mt-3 pt-2.5 border-t border-neutral-100 text-xs text-neutral-500">
                    <span className="truncate">{d.parcelDescription}</span>
                    <span className="flex items-center gap-1 shrink-0 tabular-nums">
                      {formatDateTime(d.createdAt)} <ChevronRight className="w-3.5 h-3.5" />
                    </span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {/* Dock de navigation sombre flottant inspiré de l’écran 2 du mockup */}
      <nav aria-label="Navigation client" className="fixed bottom-3 inset-x-0 z-40 pointer-events-none">
        <div className="max-w-md mx-auto px-4">
          <div className="mk-dock pointer-events-auto">
            <button
              type="button"
              onClick={() => { setTab('nouvelle'); setStage('home'); }}
              className={`mk-dock-btn ${tab === 'nouvelle' ? 'is-active' : ''}`}
            >
              <Home className="w-5 h-5" />
              <span>Accueil</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('mes-livraisons')}
              className={`mk-dock-btn ${tab === 'mes-livraisons' ? 'is-active' : ''}`}
            >
              <Package className="w-5 h-5" />
              <span className="truncate">Mes livraisons{activeCount > 0 ? ` (${activeCount})` : ''}</span>
            </button>
            <button
              type="button"
              onClick={() => { setTab('profil'); setProfileTarget({ section: 'menu', n: Date.now() }); }}
              className={`mk-dock-btn ${tab === 'profil' ? 'is-active' : ''}`}
            >
              <User className="w-5 h-5" />
              <span>Profil</span>
            </button>
          </div>
        </div>
      </nav>
    </div>
  );
}

// ─── Suivi des demandes entreprise du client ─────────────────────────────────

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
    <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
      <div className="flex items-center justify-between">
        <h3 className="font-display font-extrabold text-ink text-sm flex items-center gap-2">
          <Briefcase className="w-4 h-4 text-brand" /> Tes demandes entreprise
        </h3>
        <button onClick={() => setNonce((n) => n + 1)} className="text-xs font-bold text-brand-dark inline-flex items-center gap-1">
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
            <div key={b.id} className="flex items-center justify-between gap-2 bg-canvas border border-neutral-200/60 rounded-2xl px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="text-sm font-bold text-ink truncate">{b.companyName}</div>
                <div className="text-[11px] text-neutral-500">Demande du {formatDateTime(b.createdAt)}</div>
              </div>
              <span className="text-[11px] font-bold bg-peach text-brand-dark px-2.5 py-1 rounded-full shrink-0">{label(b.status)}</span>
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

// ─── Choix Standard / Urgent ──────────────────────────────────────────────────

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
      <div className="grid grid-cols-2 gap-2.5 mt-1.5">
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
              className={`text-left rounded-3xl border p-3.5 transition ${
                selected
                  ? o.key === 'urgent'
                    ? 'border-red-500 bg-red-50/90 shadow-sm'
                    : 'border-brand bg-peach shadow-sm'
                  : 'border-neutral-200/90 bg-white'
              }`}
            >
              <span className="flex items-center justify-between gap-1">
                <span className="font-display font-extrabold text-sm text-ink">{o.title}</span>
                {selected && <span className="text-[11px] font-bold text-brand-dark">✓ Choisi</span>}
              </span>
              <span className="block font-display text-xl font-extrabold text-ink mt-1 tabular-nums">
                {price !== null ? formatPrice(price) : calculating ? 'Calcul…' : '—'}
              </span>
              <span className="block text-[11px] text-neutral-500 leading-snug mt-1">{o.desc}</span>
            </button>
          );
        })}
      </div>
      <p className="text-[11px] text-neutral-400 mt-1.5 leading-relaxed">
        {distanceKm !== null && !calculating
          ? `Distance estimée : ${distanceKm.toFixed(1).replace('.', ',')} km — prix final affiché avant confirmation, c’est celui qui sera enregistré. 100 % pour le livreur, aucune commission.`
          : 'Les deux prix s’afficheront dès que le départ et la destination seront placés. Envoi bloqué tant que le prix du choix n’est pas affiché.'}
      </p>
    </div>
  );
}

// ─── Demande express (v10) : « Je cherche un livreur » ───────────────────────

function ExpressRequestForm({ onCreated, prefill }: { onCreated: (d: Delivery) => void; prefill?: { text: string; n: number } | null }) {
  const { createDelivery, state, currentProfile, resetCreateDeliveryFingerprint } = useStore();
  const [cityName, setCityName] = useState('Abidjan');
  const city = CITIES.find((c) => c.name === cityName) ?? CITIES[0];
  const [pickup, setPickup] = useState<LatLng | null>(null);
  const [dropoff, setDropoff] = useState<LatLng | null>(null);
  const [picking, setPicking] = useState<'pickup' | 'dropoff'>('pickup');
  const [pickupLabel, setPickupLabel] = useState('');
  const [dropoffLabel, setDropoffLabel] = useState('');
  const [parcel, setParcel] = useState('');
  const [step, setStep] = useState(1);
  // Service choisi sur l'accueil (Colis express, Repas, Cadeaux…) : remplit la description.
  useEffect(() => {
    if (prefill && prefill.n) { setParcel(prefill.text); setStep(1); }
  }, [prefill?.n]);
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
  const pickupInputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const submitLock = useRef(false);
  const [parcelPhoto, setParcelPhoto] = useState<string | null>(null);
  const [parcelPhotoErr, setParcelPhotoErr] = useState('');
  const parcelPhotoRef = useRef<HTMLInputElement>(null);

  const programmaticLabel = useRef<{ pickup: string; dropoff: string }>({ pickup: '', dropoff: '' });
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
      if ((e as { name?: string })?.name !== 'AbortError') {
        setGeoNote((n) => ({ ...n, pickup: `Partage impossible sur cet appareil : copie ce lien manuellement — ${link}` }));
      }
    }
  };

  const distErr = pickup && dropoff ? deliveryDistanceError(cityName, pickup, dropoff) : null;
  const price = distanceKm !== null && pickup && dropoff && !distanceLoading && !distErr
    ? finalPriceForRoute(pickup, dropoff, distanceKm, speed)
    : null;
  const identical = samePlace(pickup, dropoff, pickupLabel, dropoffLabel);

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
      if (labelGen.current.pickup !== gen) return;
      programmaticLabel.current.pickup = label;
      setPickupLabel(label);
    });
    setPicking('dropoff');
  };

  void autoLocated;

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

  const goNext = () => {
    setError('');
    if (step === 1) {
      if (!pickup || !pickupLabel.trim()) return setError('Indique où récupérer le colis : touche « Me localiser » ou tape ton quartier.');
      if (geocoding === 'pickup') return setError('Recherche du lieu de départ sur la carte : patiente une seconde.');
      if (geoError.pickup) return setError(geoError.pickup);
      setStep(2);
      return;
    }
    if (step === 2) {
      if (!dropoff || !dropoffLabel.trim()) return setError('Indique où déposer le colis : tape la destination ou touche la carte.');
      if (geocoding === 'dropoff') return setError('Recherche de la destination sur la carte : patiente une seconde.');
      if (identical) return setError('Le départ et la destination sont au même endroit : corrige l’une des deux adresses.');
      if (distErr) return setError(distErr);
      if (distanceLoading) return setError('Le trajet est en cours de calcul : patiente une seconde.');
      setStep(3);
      return;
    }
    if (step === 3) {
      if (!parcel.trim()) return setError('Dis ce qu’il faut livrer (ex. documents, repas, petit carton).');
      setStep(4);
      return;
    }
    if (step === 4) {
      if (recipientMode === null) return setError('Choisis qui reçoit le colis : « Pour moi » ou « Autre personne ».');
      if (!recipientName.trim() || !recipientPhone.trim()) return setError('Renseigne le nom et le téléphone du destinataire.');
      if (!normalizeCiPhone(recipientPhone)) return setError('Le numéro du destinataire doit être un numéro ivoirien à 10 chiffres (ex. 07 07 07 07 07).');
      setStep(5);
      return;
    }
    if (step === 5) {
      setStep(6);
      return;
    }
  };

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
        parcelDescription: parcel, parcelPhotoUrl: parcelPhoto, price, speed,
        recipientName: recipientName.trim(),
        recipientPhone: normalizeCiPhone(recipientPhone) ?? recipientPhone,
      });
      setPickup(null); setDropoff(null); setPickupLabel(''); setDropoffLabel('');
      setParcel(''); setRecipientMode(null); setRecipientName(''); setRecipientPhone('');
      setParcelPhoto(null); setParcelPhotoErr(''); setStep(1);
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

  const pickParcelPhoto = async (file: File) => {
    setParcelPhotoErr('');
    try {
      const url = await fileToParcelPhoto(file);
      setParcelPhoto(url);
    } catch (e) {
      setParcelPhotoErr(e instanceof Error ? e.message : 'Photo illisible. Choisis une autre image.');
    }
  };

  const inputCls =
    'w-full border border-neutral-200/90 bg-canvas rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink placeholder:font-normal focus:border-brand focus:bg-white focus:ring-2 focus:ring-brand/15 text-sm transition';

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
      onNew={() => { resetCreateDeliveryFingerprint(); setCreated(null); setParcelPhoto(null); setParcelPhotoErr(''); setStep(1); }}
    />;
  }
  return (
    <div className="space-y-4 mk-order">
      <div className="y-express-hero mk-form-hero">
        <img src="/mascotte.webp" alt="" aria-hidden="true" className="mk-form-mascot" />
        <div className="relative pr-28">
          <p className="font-display text-white font-extrabold text-lg flex items-center gap-2">
            <Rocket className="w-5 h-5 text-white shrink-0" /> Commande guidée
          </p>
          <p className="text-white text-xs font-semibold mt-1 leading-snug">
            6 étapes simples. Le prix s’affiche avant confirmation.
          </p>
          <p className="text-white/85 text-[11px] mt-1 leading-relaxed">
            Ta demande part d’abord aux livreurs en ligne les plus proches.
          </p>
        </div>
      </div>

      <div className="mk-progress" aria-label="Étapes de la commande">
        <div className="mk-progress-head">
          <span>Étape {step} sur 6</span>
          <b>{ORDER_STEPS[step - 1]}</b>
        </div>
        <div className="mk-progress-track" role="progressbar" aria-valuemin={1} aria-valuemax={6} aria-valuenow={step}>
          <span style={{ width: `${(step / 6) * 100}%` }} />
        </div>
        <div className="mk-progress-dots">
          {ORDER_STEPS.map((label, k) => (
            <span key={label} className={`mk-progress-pip ${k + 1 < step ? 'is-done' : ''} ${k + 1 === step ? 'is-active' : ''}`} />
          ))}
        </div>
      </div>

      <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card space-y-4">
        {/* Étape 1 — Retrait */}
        <div className={step === 1 ? 'space-y-4' : 'hidden'}>
          <div className="mk-step-head">
            <span className="mk-step-num">1</span>
            <div>
              <h3>Où récupérer le colis ?</h3>
              <p>Ta position ou l’adresse de l’expéditeur.</p>
            </div>
          </div>
          <div>
            <label className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Ville</label>
            <div className="flex flex-wrap gap-1.5 mt-1.5">
              {CITIES.map((c) => (
                <button
                  key={c.name}
                  type="button"
                  onClick={() => onCityChange(c.name)}
                  className={`px-3.5 py-1.5 rounded-full text-xs font-bold transition ${cityName === c.name ? 'bg-brand text-white shadow-sm' : 'bg-canvas text-neutral-600 hover:text-ink'}`}
                >
                  {c.name}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-neutral-400 mt-1.5">Changer de ville efface les points placés : replace-les dans la nouvelle ville.</p>
          </div>
          <div>
            <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Adresse de retrait</span>
            <button
              type="button"
              onClick={() => void locateMe()}
              disabled={locating}
              className="w-full mt-2 bg-ink hover:bg-neutral-800 disabled:bg-neutral-400 text-white font-bold py-3 px-4 rounded-2xl flex items-center justify-center gap-2 transition text-sm text-center leading-tight"
            >
              {locating ? <Loader2 className="w-4 h-4 animate-spin shrink-0" /> : <LocateFixed className="w-4 h-4 shrink-0 text-brand" />}
              {locating ? locatingText : '📍 Me localiser'}
            </button>
            <div className="mt-2.5">
              <AddressAutocomplete value={pickupLabel} city={cityName} inputRef={pickupInputRef}
                onChange={(v) => onLabelChange('pickup', v)} onSelect={selectPlace('pickup')}
                onSharedLocation={applyShared}
                placeholder="Tape ta rue / ton quartier (ex. Yopougon…) ou colle un lien de localisation"
                className={inputCls} />
            </div>
            {pickup && (
              <button type="button" onClick={() => void shareMyLocation()}
                className="mt-2 w-full bg-canvas border border-neutral-200 text-ink font-bold py-2.5 rounded-full text-xs">
                🔗 Partager ma localisation (WhatsApp…)
              </button>
            )}
            <p className="text-[11px] text-neutral-400 mt-1">Adresse : 200 caractères maximum ({pickupLabel.length}/200).</p>
            {geocoding === 'pickup' && <p className="text-xs font-medium text-neutral-500 mt-1">Recherche du lieu sur la carte…</p>}
            {geoNote.pickup && <p className="text-xs font-semibold text-amber-800 bg-peach border border-peach-border rounded-2xl px-3.5 py-2 mt-1">{geoNote.pickup}</p>}
            {geoError.pickup && <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2 mt-1 leading-relaxed">{geoError.pickup}</p>}
          </div>
        </div>

        {/* Étape 2 — Dépôt */}
        <div className={step === 2 ? 'space-y-4' : 'hidden'}>
          <div className="mk-step-head">
            <span className="mk-step-num">2</span>
            <div>
              <h3>Où déposer le colis ?</h3>
              <p>Tape la destination ou place le point sur la carte.</p>
            </div>
          </div>
          <div>
            <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Adresse de destination</span>
            <div className="mt-1.5">
              <AddressAutocomplete value={dropoffLabel} city={cityName}
                onChange={(v) => onLabelChange('dropoff', v)} onSelect={selectPlace('dropoff')}
                onSharedLocation={(loc) => applyShared({ ...loc, target: 'dropoff' })}
                placeholder="Tape la rue / le quartier de destination, ou colle un lien de localisation"
                className={inputCls} />
            </div>
            <p className="text-[11px] text-neutral-400 mt-1">Adresse : 200 caractères maximum ({dropoffLabel.length}/200).</p>
            {geocoding === 'dropoff' && <p className="text-xs font-medium text-neutral-500 mt-1">Recherche du lieu sur la carte…</p>}
            {geoNote.dropoff && <p className="text-xs font-semibold text-amber-800 bg-peach border border-peach-border rounded-2xl px-3.5 py-2 mt-1">{geoNote.dropoff}</p>}
            {geoError.dropoff && <p className="text-xs font-semibold text-red-600 mt-1">{geoError.dropoff}</p>}
          </div>
          <div>
            <div className="grid grid-cols-2 gap-2 mb-2">
              <button
                type="button"
                onClick={() => setPicking('pickup')}
                className={`py-2 rounded-full text-xs font-bold border transition ${picking === 'pickup' ? 'border-ink bg-ink text-white' : 'border-neutral-200 bg-white text-neutral-600'}`}
              >
                📦 Départ {pickup ? '✓' : ''}
              </button>
              <button
                type="button"
                onClick={() => setPicking('dropoff')}
                className={`py-2 rounded-full text-xs font-bold border transition ${picking === 'dropoff' ? 'border-brand bg-brand text-white' : 'border-neutral-200 bg-white text-neutral-600'}`}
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
              height={300}
            />
            <p className="text-[11px] text-neutral-400 mt-1.5">Touchez la carte pour placer un point, ou glissez les marqueurs pour les ajuster.</p>
          </div>
        </div>

        {/* Étape 3 — Colis */}
        <div className={step === 3 ? 'space-y-4' : 'hidden'}>
          <div className="mk-step-head">
            <span className="mk-step-num">3</span>
            <div>
              <h3>Quel colis faut-il transporter ?</h3>
              <p>Décris simplement ce que le livreur doit prendre.</p>
            </div>
          </div>
          <div>
            <input
              value={parcel} maxLength={300}
              onChange={(e) => setParcel(e.target.value)}
              placeholder="Ex. documents, repas, petit carton, vêtements…"
              className={inputCls}
            />
            <div className="flex flex-wrap gap-2 mt-2.5">
              {['Document', 'Repas', 'Cadeau', 'Petit colis', 'Vêtements'].map((tag) => (
                <button key={tag} type="button" onClick={() => setParcel(tag)}
                  className={`mk-quick-tag ${parcel === tag ? 'is-active' : ''}`}>
                  {tag}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-neutral-400 mt-1">Description : 300 caractères maximum ({parcel.length}/300).</p>
          </div>
        </div>

        {/* Étape 4 — Photo et informations */}
        <div className={step === 4 ? 'space-y-4' : 'hidden'}>
          <div className="mk-step-head">
            <span className="mk-step-num">4</span>
            <div>
              <h3>Photo et informations du colis</h3>
              <p>Une photo aide le livreur à reconnaître le colis. Qui le reçoit ?</p>
            </div>
          </div>
          <div className="mk-photo-upload">
            {parcelPhoto ? (
              <div className="relative">
                <img src={parcelPhoto} alt="Aperçu du colis" className="w-full max-h-52 rounded-2xl object-cover border border-white shadow-sm" />
                <button type="button" onClick={() => setParcelPhoto(null)}
                  className="absolute top-2 right-2 w-9 h-9 rounded-full bg-ink/85 text-white flex items-center justify-center shadow-lg"
                  aria-label="Retirer la photo">
                  <Trash2 className="w-4 h-4" />
                </button>
                <button type="button" onClick={() => parcelPhotoRef.current?.click()}
                  className="mt-2 text-xs font-bold text-brand underline underline-offset-2">
                  Changer la photo
                </button>
              </div>
            ) : (
              <button type="button" onClick={() => parcelPhotoRef.current?.click()}
                className="w-full flex flex-col items-center justify-center gap-2 py-5 px-4 rounded-2xl text-center">
                <span className="w-12 h-12 rounded-full bg-white text-brand flex items-center justify-center shadow-sm">
                  <ImagePlus className="w-6 h-6" />
                </span>
                <span className="text-sm font-extrabold text-ink">Ajouter une photo du colis</span>
                <span className="text-[11px] text-neutral-500">Optionnel — aide le livreur à reconnaître le colis</span>
              </button>
            )}
            <input ref={parcelPhotoRef} type="file" accept="image/*" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void pickParcelPhoto(f); }} />
            {parcelPhotoErr && <p className="text-xs font-semibold text-red-600 mt-2">{parcelPhotoErr}</p>}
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

        {/* Étape 5 — Vitesse */}
        <div className={step === 5 ? 'space-y-4' : 'hidden'}>
          <div className="mk-step-head">
            <span className="mk-step-num">5</span>
            <div>
              <h3>Choix de la vitesse de livraison</h3>
              <p>Standard ou urgent : le prix reste 100 % pour le livreur.</p>
            </div>
          </div>
          <SpeedChoice
            distanceKm={distErr ? null : distanceKm}
            pickup={pickup}
            dropoff={dropoff}
            speed={speed}
            onChange={setSpeed}
            calculating={distanceLoading || Boolean(geocoding)}
          />
        </div>
      </div>

      {step < 6 && (
        <>
          <div className="flex items-center gap-2">
            {step > 1 && (
              <button type="button" onClick={() => { setError(''); setStep(step - 1); }} className="px-4 py-3.5 rounded-full bg-white border border-neutral-200 text-ink font-bold text-sm">
                Retour
              </button>
            )}
            <button
              type="button"
              onClick={() => goNext()}
              className="mk-next-btn flex-1 flex items-center justify-center gap-2 bg-ink hover:bg-neutral-800 text-white font-display font-extrabold text-sm py-4 px-5 rounded-full shadow-lg transition"
            >
              {['Continuer — le dépôt', 'Continuer — le colis', 'Continuer — photo & infos', 'Continuer — la vitesse', 'Continuer — le prix'][step - 1]} <ArrowRight className="w-4 h-4" />
            </button>
          </div>
          {error && <p className="text-red-600 text-sm font-semibold">{error}</p>}
        </>
      )}

      {/* Étape 6 — Prix et confirmation */}
      <div className={step === 6 ? 'space-y-4' : 'hidden'}>
        <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card space-y-3">
          <div className="flex items-center gap-2 text-xs font-bold text-neutral-500 uppercase tracking-wide">
            <Package className="w-4 h-4 text-brand" /> Récapitulatif
          </div>
          <div className="flex items-start gap-2 text-sm">
            <span className="w-6 h-6 rounded-full bg-ink text-white flex items-center justify-center text-[11px] font-bold shrink-0">A</span>
            <div className="min-w-0"><div className="text-[11px] text-neutral-400 font-semibold">Départ</div><div className="font-bold text-ink break-words">{pickupLabel || 'Non renseigné'}</div></div>
          </div>
          <div className="flex items-start gap-2 text-sm">
            <span className="w-6 h-6 rounded-full bg-brand text-white flex items-center justify-center text-[11px] font-bold shrink-0">B</span>
            <div className="min-w-0"><div className="text-[11px] text-neutral-400 font-semibold">Destination</div><div className="font-bold text-ink break-words">{dropoffLabel || 'Non renseignée'}</div></div>
          </div>
          <div className="grid grid-cols-2 gap-2 border-t border-neutral-100 pt-3 text-xs">
            <div className="bg-canvas rounded-2xl p-3"><div className="text-neutral-400 font-semibold">Colis</div><div className="font-bold text-ink mt-0.5 break-words">{parcel || '—'}</div></div>
            <div className="bg-canvas rounded-2xl p-3"><div className="text-neutral-400 font-semibold">Destinataire</div><div className="font-bold text-ink mt-0.5 break-words">{recipientName || '—'}</div></div>
            <div className="bg-canvas rounded-2xl p-3"><div className="text-neutral-400 font-semibold">Distance</div><div className="font-bold text-ink mt-0.5 tabular-nums">{distanceKm !== null ? `${distanceKm.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} km` : '—'}</div></div>
            <div className="bg-canvas rounded-2xl p-3"><div className="text-neutral-400 font-semibold">Vitesse</div><div className="font-bold text-ink mt-0.5">{speed === 'urgent' ? 'Urgent' : 'Standard'}</div></div>
            <div className="bg-peach border border-peach-border rounded-2xl p-3 col-span-2 flex items-center justify-between gap-2">
              <div className="text-neutral-500 font-bold uppercase tracking-wide text-[10px]">Tarif estimé</div>
              <div className="font-display font-extrabold text-brand text-lg tabular-nums">{price !== null ? formatPrice(price) : 'Calcul…'}</div>
            </div>
          </div>
          {parcelPhoto && (
            <div>
              <div className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide mb-1.5">Photo du colis</div>
              <img src={parcelPhoto} alt="Photo du colis" className="w-full max-h-40 rounded-2xl object-cover border border-neutral-200" />
            </div>
          )}
        </div>

        {distErr && (
          <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2.5">
            {distErr} Aucun prix n’est calculé tant que les points ne sont pas dans la ville choisie.
          </p>
        )}
        {identical && pickup && dropoff && (
          <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2.5">
            Le départ et la destination sont au même endroit : corrige l’une des deux adresses pour envoyer ta demande.
          </p>
        )}
        {missing.length > 0 && (
          <p className="text-xs font-semibold text-amber-800 bg-peach border border-peach-border rounded-2xl px-3.5 py-2.5">
            Pour envoyer, complétez : {missing.join(', ')}.
          </p>
        )}
        {error && <p className="text-red-600 text-sm font-semibold">{error}</p>}

        <div className="flex items-center gap-2">
          <button type="button" onClick={() => { setError(''); setStep(5); }} className="px-4 py-3.5 rounded-full bg-white border border-neutral-200 text-ink font-bold text-sm">
            Retour
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!canSubmit}
            className="flex-1 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-bold p-1.5 pr-4 rounded-full flex items-center justify-between gap-2 transition shadow-lg"
          >
            <span className="w-10 h-10 rounded-full bg-white text-brand flex items-center justify-center shrink-0">
              <Rocket className="w-5 h-5" />
            </span>
            <span className="font-display font-extrabold text-sm tabular-nums">
              {sending ? 'Envoi…' : price !== null ? `Confirmer — ${formatPrice(price)}` : 'Confirmer ma demande'}
            </span>
            <ArrowRight className="w-5 h-5 shrink-0" />
          </button>
        </div>
        <p className="text-[11px] text-neutral-400 text-center">
          Un code de confirmation à 6 chiffres sécurisera la remise du colis au destinataire.
        </p>
      </div>
    </div>
  );
}

// ─── Formulaire de création détaillée ────────────────────────────────────────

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
  const pickupInputRef = useRef<HTMLInputElement>(null);
  const [pickupHint, setPickupHint] = useState<GeoHint>(IDLE_HINT);
  const [dropoffHint, setDropoffHint] = useState<GeoHint>(IDLE_HINT);
  const [focus, setFocus] = useState<{ pos: LatLng; nonce: number } | null>(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const submitLock = useRef(false);

  const programmaticLabel = useRef<{ pickup: string; dropoff: string }>({ pickup: '', dropoff: '' });
  const labelGen = useRef<{ pickup: number; dropoff: number }>({ pickup: 0, dropoff: 0 });
  const autoLocated = useRef(false);
  const focusNonce = useRef(0);

  const distErr = pickup && dropoff ? deliveryDistanceError(cityName, pickup, dropoff) : null;
  const price = distanceKm !== null && pickup && dropoff && !distanceLoading && !distErr
    ? finalPriceForRoute(pickup, dropoff, distanceKm, speed)
    : null;
  const identical = samePlace(pickup, dropoff, pickupLabel, dropoffLabel);
  const searching = pickupHint.kind === 'searching' || dropoffHint.kind === 'searching';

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

  void autoLocated;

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
    if (programmaticLabel.current[kind] === label) return;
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
            className="flex items-center gap-1 px-3 py-1 rounded-full bg-canvas hover:bg-peach text-neutral-600 text-[11px] font-bold transition"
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

  const placeByTap = (kind: 'pickup' | 'dropoff', pos: LatLng) => {
    if (kind === 'pickup') setPickup(pos);
    else setDropoff(pos);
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
    'w-full border border-neutral-200/90 bg-canvas rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink placeholder:font-normal focus:border-brand focus:bg-white focus:ring-2 focus:ring-brand/15 text-sm transition';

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
      <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card space-y-4">
        <div>
          <label className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Ville</label>
          <div className="flex flex-wrap gap-1.5 mt-1.5">
            {CITIES.map((c) => (
              <button
                key={c.name}
                onClick={() => onCityChange(c.name)}
                className={`px-3.5 py-1.5 rounded-full text-xs font-bold transition ${cityName === c.name ? 'bg-brand text-white shadow-sm' : 'bg-canvas text-neutral-600 hover:text-ink'}`}
              >
                {c.name}
              </button>
            ))}
          </div>
          <p className="text-[11px] text-neutral-400 mt-1.5">Changer de ville efface les points placés : replace-les dans la nouvelle ville.</p>
        </div>

        <div>
          <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">
            1. Point de retrait : laisse l’application te localiser
          </span>
          <button
            onClick={() => void locateMe()}
            disabled={locating}
            className="w-full mt-2 bg-ink hover:bg-neutral-800 disabled:bg-neutral-400 text-white font-bold py-3 px-4 rounded-full flex items-center justify-center gap-2 transition text-sm text-center leading-tight"
          >
            {locating ? <Loader2 className="w-4 h-4 animate-spin shrink-0" /> : <LocateFixed className="w-4 h-4 shrink-0 text-brand" />}
            {locating ? locatingText : '📍 Me localiser (point de retrait automatique)'}
          </button>
          <p className="text-[11px] text-neutral-400 mt-1.5 leading-relaxed">
            Sur ordinateur (souvent sans GPS), la position peut être approximative ou introuvable :
            tapez alors simplement le quartier de départ et de destination ci-dessous, les points se
            placent tout seuls sur la carte — ou touchez la carte pour placer le point.
          </p>

          <div className="grid grid-cols-2 gap-2 mt-3 mb-2">
            <button
              onClick={() => setPicking('pickup')}
              className={`py-2 rounded-full text-xs font-bold border transition ${picking === 'pickup' ? 'border-ink bg-ink text-white' : 'border-neutral-200 bg-white text-neutral-600'}`}
            >
              📦 Retrait {pickup ? '✓' : ''}
            </button>
            <button
              onClick={() => setPicking('dropoff')}
              className={`py-2 rounded-full text-xs font-bold border transition ${picking === 'dropoff' ? 'border-brand bg-brand text-white' : 'border-neutral-200 bg-white text-neutral-600'}`}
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
              className="mt-2 text-xs font-semibold text-neutral-500 flex items-center gap-1"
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
                ? 'text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2 mt-1.5 leading-relaxed'
                : `text-xs font-medium mt-1.5 ${hintCls(pickupHint)}`}>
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
            {dropoffHint.text && <p className={`text-xs font-medium mt-1.5 ${hintCls(dropoffHint)}`}>{dropoffHint.text}</p>}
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
      </div>

      {distErr && (
        <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2.5">
          {distErr} Aucun prix n’est calculé tant que les points ne sont pas dans la ville choisie.
        </p>
      )}
      {identical && pickup && dropoff && (
        <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2.5">
          Le départ et la destination sont au même endroit : corrige l’une des deux adresses pour publier ta demande.
        </p>
      )}
      {missing.length > 0 && (
        <p className="text-xs font-semibold text-amber-800 bg-peach border border-peach-border rounded-2xl px-3.5 py-2.5">
          Pour publier, complète : {missing.join(', ')}.
        </p>
      )}
      {error && <p className="text-red-600 text-sm font-semibold">{error}</p>}

      <button
        onClick={() => void submit()}
        disabled={!canSubmit}
        className="w-full bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-bold p-1.5 pr-5 rounded-full flex items-center justify-between gap-2 transition shadow-lg"
      >
        <span className="w-10 h-10 rounded-full bg-white text-brand flex items-center justify-center shrink-0">
          <Plus className="w-5 h-5" />
        </span>
        <span className="font-display font-extrabold text-sm sm:text-base tabular-nums">
          {sending ? 'Publication…' : price !== null ? `Publier ma demande — ${formatPrice(price)}` : 'Publier ma demande'}
        </span>
        <ArrowRight className="w-5 h-5 shrink-0" />
      </button>
      <p className="text-[11px] text-neutral-400 text-center flex items-center justify-center gap-1">
        <MapPin className="w-3 h-3" /> Un code de confirmation à 6 chiffres sera généré pour sécuriser la remise du colis.
      </p>
    </div>
  );
}

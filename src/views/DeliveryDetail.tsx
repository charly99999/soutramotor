import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Camera, CheckCircle2, Flag, KeyRound, LifeBuoy, Navigation, Phone, RefreshCw, Share2, User, XCircle } from 'lucide-react';
import { useStore, formatPrice, formatDateTime, isExpiredDelivery, isPositionStale, isSubscriptionActive, pendingMinutesLeft, positionAgeLabel, publicTrackingUrl, subscriptionOf, MAX_CODE_ATTEMPTS, PENDING_EXPIRY_MINUTES } from '../store';
import type { Delivery, DispatchStatus, LatLng } from '../types';
import { CITIES } from '../data';
import MapView from '../components/MapView';
import EtaEstimate from '../components/EtaEstimate';
import {
  AddressLine, CourierVerificationBadge, DeliveryProgressStepper, RefreshButton, SpeedBadge, Stars, StatusBadge,
  SupportWhatsAppButton, withTimeout,
} from '../components/ui';
import { requireSupabase } from '../lib/supabase';

// Coordonnées réciproques d’une course, obtenues uniquement via la RPC
// get_delivery_contact (client et livreur assignés, ou admin). Aucun
// téléphone n’est lu depuis les listes générales.
interface DeliveryContact {
  clientName?: string; clientPhone?: string;
  recipientName?: string; recipientPhone?: string;
  courierName?: string; courierPhone?: string; courierPlate?: string;
  courierZone?: string; courierCity?: string; courierVerified?: boolean;
  courierRatingAvg?: number; courierRatingCount?: number;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (typeof v === 'number') return String(v);
  }
  return undefined;
}

function parseContact(data: unknown): DeliveryContact | null {
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== 'object') return null;
  const o = row as Record<string, unknown>;
  const parsed: DeliveryContact = {
    clientName: pickString(o, ['client_name', 'clientName']),
    clientPhone: pickString(o, ['client_phone', 'clientPhone']),
    recipientName: pickString(o, ['recipient_name', 'recipientName']),
    recipientPhone: pickString(o, ['recipient_phone', 'recipientPhone']),
    courierName: pickString(o, ['courier_name', 'courierName']),
    courierPhone: pickString(o, ['courier_phone', 'courierPhone']),
    courierPlate: pickString(o, ['courier_plate', 'courierPlate', 'plate']),
    courierZone: pickString(o, ['courier_zone', 'courierZone', 'zone']),
    courierCity: pickString(o, ['courier_city', 'courierCity', 'city']),
    courierVerified: typeof o.courier_verified === 'boolean' ? o.courier_verified
      : typeof o.verified === 'boolean' ? o.verified : undefined,
    courierRatingAvg: typeof o.courier_rating_avg === 'number' ? o.courier_rating_avg
      : typeof o.rating_avg === 'number' ? o.rating_avg : undefined,
    courierRatingCount: typeof o.courier_rating_count === 'number' ? o.courier_rating_count
      : typeof o.rating_count === 'number' ? o.rating_count : undefined,
  };
  // Objet vide / aucun champ utile = réponse inexploitable : repli sur les
  // coordonnées déjà connues ou erreur visible, jamais coordonnées vides.
  return Object.values(parsed).some((v) => v !== undefined && v !== '') ? parsed : null;
}

function parseCode(data: unknown): string | null {
  if (typeof data === 'string' && /^\d{6}$/.test(data.trim())) return data.trim();
  const row = Array.isArray(data) ? data[0] : data;
  if (row && typeof row === 'object') {
    const v = pickString(row as Record<string, unknown>, ['confirmation_code', 'code', 'confirmationCode']);
    if (v && /^\d{6}$/.test(v.trim())) return v.trim();
  }
  return null;
}

const REPORT_CATEGORIES = [
  { value: 'retard', label: 'Livraison en retard' },
  { value: 'code', label: 'Problème avec le code de confirmation' },
  { value: 'colis', label: 'Colis perdu ou abîmé' },
  { value: 'comportement', label: 'Comportement pendant la course' },
  { value: 'paiement', label: 'Question de paiement / prix' },
  { value: 'autre', label: 'Autre problème' },
];

export default function DeliveryDetail({ deliveryId, back, openDelivery }: { deliveryId: string; back: () => void; openDelivery?: (d: Delivery) => void }) {
  const store = useStore();
  const { state, currentProfile } = store;
  const delivery: Delivery | undefined = state.deliveries.find((d) => d.id === deliveryId);
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState('');
  const [failReason, setFailReason] = useState<'wrong_code' | 'locked' | 'already_closed' | 'network' | 'busy' | 'unknown' | null>(null);
  const [completing, setCompleting] = useState(false);
  const [helpSent, setHelpSent] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const proofRef = useRef<HTMLInputElement>(null);
  const [stars, setStars] = useState(0); // aucune présélection
  const [comment, setComment] = useState('');
  const [rated, setRated] = useState(false);
  // Lot V4 : signalement + annulation par le livreur
  const [showReport, setShowReport] = useState(false);
  const [reportCategory, setReportCategory] = useState('autre');
  const [reportMessage, setReportMessage] = useState('');
  const [reportSending, setReportSending] = useState(false);
  const [reportSent, setReportSent] = useState(false);
  const [reportError, setReportError] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');
  // Annulation de la demande par le client : état occupé + échec affiché
  // (avant, l'écran revenait en arrière dans tous les cas, même si
  // l'annulation avait échoué côté serveur).
  const [cancellingDemand, setCancellingDemand] = useState(false);
  const [cancelDemandError, setCancelDemandError] = useState('');
  // Expiration 15 min : horloge locale pour le compte à rebours vrai
  // (calculé depuis created_at) + relance après expiration.
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [relaunching, setRelaunching] = useState(false);
  const [relaunchError, setRelaunchError] = useState('');
  const [contact, setContact] = useState<DeliveryContact | null>(null);
  const [contactState, setContactState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [contactNonce, setContactNonce] = useState(0);
  const [codeValue, setCodeValue] = useState<string | null>(null);
  const [codeState, setCodeState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [codeNonce, setCodeNonce] = useState(0);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [unlockMsg, setUnlockMsg] = useState('');
  // Tracé routier réel livreur → cible (calculé par EtaEstimate, dessiné sur la carte)
  const [courierPath, setCourierPath] = useState<LatLng[] | null>(null);
  const [etaInfo, setEtaInfo] = useState<{ minutes: number; distanceKm: number } | null>(null);
  const handleRoute = (info: { minutes: number; distanceKm: number; geometry?: LatLng[] } | null) => {
    setCourierPath(info?.geometry ?? null);
    setEtaInfo(info ? { minutes: info.minutes, distanceKm: info.distanceKm } : null);
  };
  const [confirmError, setConfirmError] = useState('');
  const [helpBusy, setHelpBusy] = useState(false);
  const [helpError, setHelpError] = useState('');
  const [proofBusy, setProofBusy] = useState(false);
  const [proofError, setProofError] = useState('');
  const [proofSent, setProofSent] = useState(false);
  const [advanceBusy, setAdvanceBusy] = useState(false);
  const [advanceError, setAdvanceError] = useState('');
  const [ratingBusy, setRatingBusy] = useState(false);
  const [ratingError, setRatingError] = useState('');
  // Recherche d'un livreur : compteurs réels du dispatch (RPC), jamais inventés.
  const [dispatchStatus, setDispatchStatus] = useState<DispatchStatus | null>(null);
  const [pushStatus, setPushStatus] = useState<{ offersAlerted: number; offersPending: number; offersFailed: number } | null>(null);
  const [showRestitution, setShowRestitution] = useState(false);
  const [restitutionReason, setRestitutionReason] = useState('');
  const [restitutionBusy, setRestitutionBusy] = useState(false);
  const [restitutionMsg, setRestitutionMsg] = useState('');
  const [confirmRestitutionBusy, setConfirmRestitutionBusy] = useState(false);
  const [confirmRestitutionMsg, setConfirmRestitutionMsg] = useState('');
  const actionLock = useRef(false);
  const contactSeqRef = useRef(0);
  const codeSeqRef = useRef(0);
  const dispatchSeqRef = useRef(0);
  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 20_000);
    return () => window.clearInterval(timer);
  }, []);

  const courier = useMemo(
    () => state.couriers.find((c) => c.id === delivery?.courierId) ?? null,
    [state.couriers, delivery?.courierId],
  );
  const alreadyRated = useMemo(
    () => state.ratings.some((r) => r.deliveryId === deliveryId),
    [state.ratings, deliveryId],
  );

  const deliveryStatus = delivery?.status;
  const deliveryCourierId = delivery?.courierId;
  const myRole = currentProfile?.role;

  // Contact via RPC pour les parties de la course — y compris SANS
  // livreur assigné (C12 : la relance après expiration doit retrouver le
  // vrai destinataire, jamais le substituer par le client). La RPC ne
  // répond qu'au client propriétaire, au livreur assigné ou à l'admin.
  useEffect(() => {
    if (!deliveryStatus) return;
    let cancelled = false;
    const seq = ++contactSeqRef.current;
    setContactState('loading');
    void (async () => {
      try {
        const anyStore = store as unknown as Record<string, unknown>;
        const fn = anyStore.getDeliveryContact as ((id: string, force?: boolean) => Promise<unknown>) | undefined;
        let parsed: DeliveryContact | null = null;
        if (fn) {
          parsed = parseContact(await withTimeout(Promise.resolve(fn.call(anyStore, deliveryId, contactNonce > 0)), 12_000));
        }
        if (!parsed) {
          const { data, error } = await withTimeout(
            Promise.resolve(requireSupabase().rpc('get_delivery_contact', { p_delivery: deliveryId })),
            12_000,
          );
          parsed = error ? null : parseContact(data);
        }
        if (cancelled || seq !== contactSeqRef.current) return;
        if (parsed) { setContact(parsed); setContactState('idle'); }
        else setContactState('error');
      } catch {
        if (!cancelled && seq === contactSeqRef.current) setContactState('error');
      }
    })();
    return () => { cancelled = true; };
  }, [deliveryId, deliveryCourierId, deliveryStatus, contactNonce]);

  // Code de confirmation : affiché au client UNIQUEMENT via RPC (jamais lu
  // depuis l’objet livraison, qui ne doit plus le contenir).
  useEffect(() => {
    if (myRole !== 'client' || !deliveryStatus || deliveryStatus === 'annulee' || deliveryStatus === 'livree') return;
    let cancelled = false;
    const seq = ++codeSeqRef.current;
    setCodeState('loading');
    void (async () => {
      try {
        const anyStore = store as unknown as Record<string, unknown>;
        const fn = (anyStore.getMyConfirmationCode ?? anyStore.getDeliveryCode ?? anyStore.getConfirmationCode) as
          | ((id: string) => Promise<unknown>) | undefined;
        let value: string | null = null;
        if (fn) value = parseCode(await withTimeout(Promise.resolve(fn.call(anyStore, deliveryId)), 12_000));
        if (!value) {
          const { data, error } = await withTimeout(
            Promise.resolve(requireSupabase().rpc('get_my_confirmation_code', { p_delivery: deliveryId })),
            12_000,
          );
          if (!error) value = parseCode(data);
        }
        if (cancelled || seq !== codeSeqRef.current) return;
        if (value) { setCodeValue(value); setCodeState('idle'); }
        else setCodeState('error');
      } catch {
        if (!cancelled && seq === codeSeqRef.current) setCodeState('error');
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deliveryId, myRole, deliveryStatus, codeNonce]);

  // Statut de recherche VRAI, rafraîchi toutes les 5 s tant que la
  // demande du client est en attente : livreurs sollicités, vague en
  // cours, ou ouverture à tous. RPC absente/en erreur → null, et
  // l'écran affiche un texte sans compteur plutôt qu'un faux chiffre.
  useEffect(() => {
    if (myRole !== 'client' || deliveryStatus !== 'en_attente') {
      setDispatchStatus(null);
      return;
    }
    let cancelled = false;
    const poll = async () => {
      const seq = ++dispatchSeqRef.current;
      try {
        const status = await withTimeout(Promise.resolve(store.getDispatchStatus(deliveryId)), 10_000);
        if (!cancelled && seq === dispatchSeqRef.current) setDispatchStatus(status);
        const push = await withTimeout(Promise.resolve(store.getDeliveryPushStatus(deliveryId)), 10_000).catch(() => null);
        if (!cancelled && seq === dispatchSeqRef.current) setPushStatus(push);
      } catch {
        if (!cancelled && seq === dispatchSeqRef.current) setDispatchStatus(null);
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deliveryId, myRole, deliveryStatus]);

  if (!delivery || !currentProfile) {
    return (
      <div className="bg-white border border-neutral-200/80 rounded-3xl p-8 text-center shadow-card">
        <p className="text-neutral-500 text-sm">Livraison introuvable.</p>
        <button onClick={back} className="mt-4 inline-flex items-center gap-1.5 bg-brand text-white font-bold text-sm px-5 py-2.5 rounded-full">← Retour</button>
      </div>
    );
  }

  const isClient = currentProfile.role === 'client';
  const isMyRun = currentProfile.role === 'courier' && delivery.courierId === currentProfile.id;
  const city = CITIES.find((c) => c.name === delivery.city) ?? CITIES[0];
  const statusStr = delivery.status as string;
  // Restitution : statut a_restituer, ou ancien parcours (motif posé
  // avant la migration, statut encore recuperee/en_route) que les RPC
  // courier_confirm_restitution / admin_close_restitution acceptent.
  const isRestitution =
    ['restitution', 'en_restitution', 'a_restituer'].includes(statusStr) ||
    (Boolean(delivery.restitutionRequestedAt) &&
      ['recuperee', 'en_route'].includes(delivery.status) &&
      !delivery.restitutionClosedAt);
  // Marqueur livreur : position GPS RÉELLE uniquement, avec son âge.
  // Jamais de marqueur par défaut au point de retrait.
  const courierPos = courier?.position ?? null;
  const showCourierMarker =
    Boolean(courierPos) &&
    (['acceptee', 'recuperee', 'en_route'].includes(delivery.status) || isRestitution);
  const showCourier = ['acceptee', 'recuperee', 'en_route', 'livree'].includes(delivery.status) || isRestitution;
  const clientName = contact?.clientName || delivery.clientName;
  const clientPhone = contact?.clientPhone || delivery.clientPhone;
  const recipientName = contact?.recipientName || delivery.recipientName;
  const recipientPhone = contact?.recipientPhone || delivery.recipientPhone;
  const courierName = contact?.courierName || courier?.name || '';
  const courierPhone = contact?.courierPhone || courier?.phone || '';
  const courierPlate = contact?.courierPlate || courier?.plate || '';
  const courierProfile = delivery.courierId ? state.profiles.find((p) => p.id === delivery.courierId) ?? null : null;
  const courierAvatar = courierProfile?.avatarUrl ?? null;
  const codeLocked = delivery.codeAttempts >= MAX_CODE_ATTEMPTS &&
    !['livree', 'annulee'].includes(delivery.status);
  const knownStatus = ['en_attente', 'acceptee', 'recuperee', 'en_route', 'a_restituer', 'livree', 'annulee'].includes(statusStr);
  const acceptedMinutes = delivery.acceptedAt
    ? Math.floor((nowTick - new Date(delivery.acceptedAt).getTime()) / 60_000)
    : null;
  const clientCanCancelAccepted = delivery.status === 'acceptee'
    && acceptedMinutes !== null && acceptedMinutes > 30;

  // Course coincée : délais honnêtes selon le statut.
  const stuckMinutes = (() => {
    const since = delivery.status === 'acceptee' ? delivery.acceptedAt
      : ['recuperee', 'en_route'].includes(delivery.status) ? (delivery.pickedUpAt ?? delivery.acceptedAt)
      : null;
    if (!since) return null;
    const mins = Math.floor((nowTick - new Date(since).getTime()) / 60_000);
    const limit = delivery.status === 'acceptee' ? 30 : 60;
    return mins >= limit ? mins : null;
  })();

  const markers = [
    { id: 'p', pos: delivery.pickup, kind: 'pickup' as const, label: `Retrait : ${delivery.pickupLabel}` },
    { id: 'd', pos: delivery.dropoff, kind: 'dropoff' as const, label: `Livraison : ${delivery.dropoffLabel}` },
    ...(showCourierMarker && courierPos
      ? [{
          id: 'c', pos: courierPos, kind: 'courier' as const,
          label: courierName ? `Livreur : ${courierName}` : 'Livreur',
          ageLabel: positionAgeLabel(courier?.positionUpdatedAt),
          stale: isPositionStale(courier?.positionUpdatedAt),
          avatarUrl: courierAvatar,
        }]
      : []),
  ];

  const refreshAll = async () => {
    const anyStore = store as unknown as Record<string, unknown>;
    const fn = (anyStore.refresh ?? anyStore.refreshData) as (() => Promise<void>) | undefined;
    if (fn) await fn.call(anyStore).catch(() => undefined);
  };

  // Validation par le code : vérifié CÔTÉ SERVEUR. Les nouvelles tentatives
  // sont autorisées ; erreurs distinctes affichées à l'écran.
  const tryComplete = async () => {
    if (completing || actionLock.current) return;
    if (codeLocked) {
      setCodeError('La saisie du code est bloquée après trop d’échecs. Le client peut déverrouiller depuis son application, ou contacte le support.');
      return;
    }
    actionLock.current = true;
    setCompleting(true);
    setCodeError('');
    setFailReason(null);
    let res;
    try {
      res = await withTimeout(Promise.resolve(store.completeDelivery(delivery.id, code)), 25_000);
    } catch {
      res = { ok: false as const, reason: 'network' as const };
    } finally {
      actionLock.current = false;
      setCompleting(false);
    }
    if (res.ok) {
      setCode('');
      return;
    }
    setFailReason(res.reason);
    if (res.reason === 'wrong_code') {
      setCodeError(
        `Code incorrect — il te reste ${res.attemptsLeft ?? 'quelques'} tentative(s) avant blocage. ` +
          'Vérifie le code auprès du destinataire et réessaie.',
      );
    } else if (res.reason === 'locked') {
      setCodeError(
        'Trop de codes incorrects : la saisie est bloquée. Demande au client de déverrouiller la saisie ' +
          'depuis son application, ou contacte le support. Le client peut aussi confirmer la réception lui-même.',
      );
    } else if (res.reason === 'already_closed') {
      setCodeError('Cette livraison est déjà clôturée.');
    } else if (res.reason === 'busy') {
      setCodeError('Une vérification est déjà en cours : patiente une seconde avant de réessayer.');
    } else if (res.reason === 'network') {
      setCodeError('Problème réseau : la vérification du code n’a pas abouti. Touchez « Réessayer » pour recommencer.');
    } else {
      setCodeError('La validation n’a pas abouti. Réessayez.');
    }
  };

  // Filet de sécurité client : clôturer sa propre livraison sans le code.
  const confirmReception = async () => {
    if (confirming || actionLock.current) return;
    if (!window.confirm('Confirmer que le colis est bien arrivé ? La livraison sera clôturée dans l’application. Le paiement de la course se règle directement avec le livreur.')) return;
    actionLock.current = true;
    setConfirming(true);
    setConfirmError('');
    try {
      const ok = await withTimeout(Promise.resolve(store.clientConfirmDelivery(delivery.id)), 15_000);
      if (!ok) {
        setConfirmError('La confirmation n’a pas abouti (connexion ou course déjà clôturée). Actualise la page et réessaie ; si ça persiste, contacte le support.');
        await refreshAll();
      }
    } catch {
      setConfirmError('La confirmation n’a pas abouti (connexion). Réessaie dans quelques instants.');
    } finally {
      actionLock.current = false;
      setConfirming(false);
    }
  };

  // Déverrouillage du code par le client (RPC / fonction store).
  const unlockCode = async () => {
    if (unlockBusy) return;
    setUnlockBusy(true);
    setUnlockMsg('');
    try {
      const anyStore = store as unknown as Record<string, unknown>;
      const fn = anyStore.clientUnlockCode as ((id: string) => Promise<unknown>) | undefined;
      let ok = false;
      if (fn) {
        const res = await withTimeout(Promise.resolve(fn.call(anyStore, delivery.id)), 12_000);
        ok = res === true || res === 'ok';
      } else {
        const { data, error } = await withTimeout(
          Promise.resolve(requireSupabase().rpc('unlock_confirmation_code', { p_delivery_id: delivery.id })),
          12_000,
        );
        ok = !error && (data === true || data === 'ok');
      }
      if (ok) {
        setUnlockMsg('Saisie déverrouillée : le livreur peut à nouveau saisir le code. Transmets le bon code au destinataire.');
        await refreshAll();
      } else {
        setUnlockMsg('Le déverrouillage n’a pas abouti. Réessaie, confirme la réception si le colis est arrivé, ou contacte le support ci-dessous.');
      }
    } catch {
      setUnlockMsg('Le déverrouillage n’a pas abouti (connexion). Réessaie, ou contacte le support ci-dessous.');
    } finally {
      setUnlockBusy(false);
    }
  };

  // Filet de sécurité livreur : signaler un problème de code au client.
  const reportProblem = async () => {
    if (helpBusy) return;
    setHelpBusy(true);
    setHelpError('');
    try {
      const ok = await withTimeout(Promise.resolve(store.reportCodeProblem(delivery.id)), 12_000);
      if (ok === false) throw new Error('refusé');
      setHelpSent(true);
      await refreshAll();
    } catch {
      setHelpError('Le problème de code n’a pas pu être enregistré dans l’application (connexion). Appelle directement le client ou le destinataire ci-dessous.');
    } finally {
      setHelpBusy(false);
    }
  };

  // Lot V4 : lien de suivi public partageable (WhatsApp).
  const shareTracking = () => {
    if (!delivery.trackingToken) return;
    const url = publicTrackingUrl(delivery.trackingToken);
    const text = encodeURIComponent(
      `📍 Suis ta livraison SOUTRAMOTOR en direct (statut et position du livreur quand il la partage) : ${url}`,
    );
    window.open(`https://wa.me/?text=${text}`, '_blank');
  };

  // Lot V4 : signalement vers l'équipe SOUTRAMOTOR (visible par l'admin).
  const submitReport = async () => {
    if (reportSending) return;
    if (reportMessage.trim().length < 5) return setReportError('Décris le problème en quelques mots (5 caractères minimum).');
    if (reportMessage.trim().length > 1000) return setReportError('Message trop long (1 000 caractères maximum).');
    setReportSending(true);
    setReportError('');
    try {
      const ok = await withTimeout(Promise.resolve(store.submitSupportReport({
        deliveryId: delivery.id,
        category: reportCategory,
        message: reportMessage,
      })), 15_000);
      if (ok) {
        setReportSent(true);
        setShowReport(false);
      } else {
        setReportError('L’envoi a échoué : vérifie le message (5 à 1 000 caractères) et ta connexion, puis réessaie.');
      }
    } catch {
      setReportError('L’envoi a échoué : vérifie le message (5 à 1 000 caractères) et ta connexion, puis réessaie.');
    } finally {
      setReportSending(false);
    }
  };

  // Lot V4 : annulation d'une course acceptée par le livreur (comptée).
  const cancelRun = async () => {
    if (cancelling || actionLock.current) return;
    if (delivery.status !== 'acceptee') return; // après récupération : restitution, pas annulation
    if (
      !window.confirm(
        'Annuler cette course ? Tu n’as pas encore récupéré le colis : la demande repartira en attente pour le client, et l’annulation sera comptée dans ton profil.',
      )
    ) return;
    actionLock.current = true;
    setCancelling(true);
    setCancelError('');
    try {
      const err = await withTimeout(Promise.resolve(store.courierCancelRun(delivery.id)), 15_000);
      if (err) setCancelError(err);
      else back();
    } catch {
      setCancelError('L’annulation n’a pas abouti (connexion). Réessaie.');
    } finally {
      actionLock.current = false;
      setCancelling(false);
    }
  };

  // Problème après récupération : restitution du colis, JAMAIS remise en
  // vente comme si le colis était encore au point de retrait.
  const requestRestitution = async () => {
    if (restitutionBusy) return;
    if (restitutionReason.trim().length < 5) {
      setRestitutionMsg('Explique le problème en quelques mots (destinataire absent, adresse introuvable, panne…).');
      return;
    }
    if (restitutionReason.trim().length > 1000) {
      setRestitutionMsg('Motif trop long (1 000 caractères maximum).');
      return;
    }
    setRestitutionBusy(true);
    setRestitutionMsg('');
    try {
      const anyStore = store as unknown as Record<string, unknown>;
      const fn = anyStore.requestRestitution as ((...a: unknown[]) => Promise<unknown>) | undefined;
      let ok = false;
      let storeError = '';
      if (fn) {
        const res = await withTimeout(
          Promise.resolve(fn.call(anyStore, delivery.id, restitutionReason.trim())),
          15_000,
        );
        ok = res === null || res === true;
        if (typeof res === 'string' && res) storeError = res;
      } else {
        const { data, error } = await withTimeout(
          Promise.resolve(
            requireSupabase().rpc('request_restitution', {
              p_delivery_id: delivery.id,
              p_reason: restitutionReason.trim(),
            }),
          ),
          15_000,
        );
        ok = !error && (data === 'ok' || data === 'already_requested');
        if (!ok && typeof data === 'string') storeError = data;
      }
      if (ok) {
        setRestitutionMsg(
          'Demande de restitution enregistrée dans l’application (notification seulement si elle est ouverte et autorisée). Garde le colis en sécurité, appelle le client et attends les instructions du client ou de l’administration — la course n’est pas remise en vente.',
        );
        setShowRestitution(false);
        await refreshAll();
      } else {
        setRestitutionMsg(storeError || 'La demande de restitution n’a pas abouti. Garde le colis en sécurité, appelle le client, et contacte le support ci-dessous.');
      }
    } catch {
      setRestitutionMsg('La demande de restitution n’a pas abouti (connexion). Garde le colis en sécurité, appelle le client, et contacte le support ci-dessous.');
    } finally {
      setRestitutionBusy(false);
    }
  };

  // Le livreur confirme avoir rapporté le colis (RPC
  // courier_confirm_restitution via le store). Ne clôture pas la
  // course : l'administration vérifie puis clôture.
  const confirmRestitution = async () => {
    if (confirmRestitutionBusy) return;
    if (!window.confirm('Tu confirmes avoir rapporté le colis ? L’administration vérifiera puis clôturera la restitution.')) return;
    setConfirmRestitutionBusy(true);
    setConfirmRestitutionMsg('');
    try {
      const err = await withTimeout(
        Promise.resolve(store.confirmRestitution(delivery.id)),
        15_000,
      );
      if (err) {
        setConfirmRestitutionMsg(err);
      } else {
        setConfirmRestitutionMsg('✅ Confirmation enregistrée dans l’application : l’administration vérifiera puis clôturera la restitution. Si c’est urgent, écris aussi au support.');
        await refreshAll();
      }
    } catch {
      setConfirmRestitutionMsg('La confirmation n’a pas abouti (connexion). Réessaie dans un instant.');
    } finally {
      setConfirmRestitutionBusy(false);
    }
  };

  // Avancement gardé : un seul toucher, statut attendu, erreur visible.
  const advance = async (expected: string) => {
    if (advanceBusy || actionLock.current) return;
    // Confirmation avant avancement : un toucher accidentel ne doit pas
    // faire passer la course à l'étape suivante sans retour arrière.
    const confirmText = expected === 'acceptee'
      ? 'Tu as bien récupéré le colis chez l’expéditeur ? Après cette étape, la course ne pourra plus être annulée : en cas de problème, ce sera la restitution.'
      : 'Tu pars bien vers le destinataire avec le colis ?';
    if (!window.confirm(confirmText)) return;
    if (delivery.status !== expected) {
      setAdvanceError('Le statut de la course a changé entre-temps : la page a été actualisée.');
      await refreshAll();
      return;
    }
    actionLock.current = true;
    setAdvanceBusy(true);
    setAdvanceError('');
    try {
      const err = await withTimeout(Promise.resolve(store.advanceDelivery(delivery.id)), 15_000);
      await refreshAll();
      if (err) setAdvanceError(err);
    } catch {
      setAdvanceError('Le changement de statut n’a pas abouti (connexion). Vérifie le statut affiché avant de retoucher le bouton.');
    } finally {
      actionLock.current = false;
      setAdvanceBusy(false);
    }
  };

  // Notation vérifiée : seulement après livraison, jamais sa propre course.
  const submitRating = async () => {
    if (ratingBusy) return;
    if (delivery.status !== 'livree' || !delivery.courierId) return;
    if (delivery.courierId === currentProfile.id || delivery.clientId === delivery.courierId) {
      setRatingError('Tu ne peux pas noter ta propre course.');
      return;
    }
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
      setRatingError('Choisis d’abord une note en touchant les étoiles (aucune note n’est présélectionnée).');
      return;
    }
    if (comment.trim().length > 500) {
      setRatingError('Commentaire trop long (500 caractères maximum).');
      return;
    }
    setRatingBusy(true);
    setRatingError('');
    try {
      const ok = await withTimeout(
        Promise.resolve(store.rateDelivery(delivery.id, stars, comment.trim())),
        12_000,
      );
      if (ok === false) throw new Error('refusé');
      setRated(true);
      await refreshAll();
    } catch {
      setRatingError('Ta note n’a pas pu être enregistrée : vérifie la note, le commentaire (500 caractères maximum) et ta connexion, puis réessaie.');
    } finally {
      setRatingBusy(false);
    }
  };

  const onProofFile = (file: File) => {
    if (proofBusy) return;
    if (!file.type.startsWith('image/')) { setProofError('Choisis une image (photo du colis remis ou photo du lieu si le destinataire est absent).'); return; }
    if (file.size > 8 * 1024 * 1024) { setProofError('Image trop lourde (8 Mo maximum) : reprends la photo en qualité normale.'); return; }
    setProofBusy(true);
    setProofError('');
    setProofSent(false);
    const reader = new FileReader();
    reader.onerror = () => { setProofBusy(false); setProofError('La photo n’a pas pu être lue : réessaie.'); };
    reader.onload = () => {
      void (async () => {
        try {
          // Compression avant envoi (audit mineur : jusqu'à 8 Mo en 3G).
          const compressed = await new Promise<string>((resolve) => {
            const raw = String(reader.result);
            const img = new Image();
            img.onload = () => {
              try {
                const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
                if (scale >= 1 && raw.length < 700_000) { resolve(raw); return; }
                const canvas = document.createElement('canvas');
                canvas.width = Math.round(img.width * scale);
                canvas.height = Math.round(img.height * scale);
                const ctx = canvas.getContext('2d');
                if (!ctx) { resolve(raw); return; }
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(canvas.toDataURL('image/jpeg', 0.8));
              } catch { resolve(raw); }
            };
            img.onerror = () => resolve(raw);
            img.src = raw;
          });
          const ok = await withTimeout(
            Promise.resolve(store.setDeliveryProof(delivery.id, compressed)),
            20_000,
          );
          if (ok === false) throw new Error('refusé');
          setProofSent(true);
          await refreshAll();
        } catch {
          setProofError('La photo n’a pas pu être envoyée : elle n’est pas enregistrée. Vérifie ta connexion et réessaie avant de quitter cette page.');
        } finally {
          setProofBusy(false);
        }
      })();
    };
    reader.readAsDataURL(file);
  };

  return (
    <div className="pb-4">
      {/* Carte en tête avec contrôles flottants (Screen 3) */}
      <div className="relative rounded-3xl overflow-hidden shadow-card border border-neutral-200/70 bg-white">
        <div className="absolute top-3 inset-x-3 z-[500] flex items-center justify-between gap-2 pointer-events-none">
          <button
            onClick={back}
            aria-label="Retour"
            className="pointer-events-auto h-10 px-3.5 rounded-full bg-white/95 backdrop-blur border border-neutral-200/80 shadow-md flex items-center gap-1.5 font-bold text-xs text-ink hover:border-brand transition"
          >
            <ArrowLeft className="w-4 h-4" /> Retour
          </button>
          <span className="hidden sm:inline-flex pointer-events-auto bg-white/95 backdrop-blur border border-neutral-200/80 shadow-md rounded-full px-3.5 py-1.5 text-xs font-extrabold text-ink">
            Suivi de livraison
          </span>
          <div className="pointer-events-auto">
            <RefreshButton />
          </div>
        </div>
        <MapView
          center={city.center}
          zoom={city.zoom}
          markers={markers}
          route={[delivery.pickup, delivery.dropoff]}
          path={courierPath}
          fitRoute
          height={Math.min(760, Math.max(460, typeof window !== 'undefined' ? Math.round(window.innerHeight * 0.66) : 520))}
        />
        {etaInfo && ['acceptee', 'recuperee', 'en_route'].includes(delivery.status) && (
          <div className="gps-hud" aria-live="polite">
            <div className="gps-hud-chip">
              <span>Distance restante</span>
              <b>{etaInfo.distanceKm < 1 ? `${Math.round(etaInfo.distanceKm * 1000)} m` : `${etaInfo.distanceKm.toFixed(1).replace('.', ',')} km`}</b>
            </div>
            <div className="gps-hud-chip gps-hud-chip--eta">
              <span>Temps estimé</span>
              <b>{etaInfo.minutes} min</b>
            </div>
          </div>
        )}
      </div>

      {/* Feuille blanche superposée (Screen 3) */}
      <div className="bg-white rounded-3xl -mt-5 relative z-20 px-4 pt-5 pb-4 shadow-card border border-neutral-200/80">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="font-display text-2xl font-extrabold text-ink tabular-nums">{formatPrice(delivery.price)}</div>
            <div className="text-xs text-neutral-500 mt-0.5">{delivery.city} — {formatDateTime(delivery.createdAt)}</div>
          </div>
          <span className="flex items-center gap-1.5 shrink-0">
            <SpeedBadge speed={delivery.speed} />
            <StatusBadge status={delivery.status} />
          </span>
        </div>

        {/* Stepper compact 4 étapes */}
        {delivery.status !== 'annulee' && delivery.status !== 'a_restituer' && (
          <div className="mt-4 bg-peach/70 border border-peach-border rounded-2xl p-3">
            <DeliveryProgressStepper status={delivery.status} />
          </div>
        )}

        {/* Itinéraire vertical en pointillés (Screen 3) */}
        <div className="mt-4 pt-4 border-t border-neutral-100">
          <div className="relative pl-0.5 space-y-4">
            <span className="absolute left-3.5 top-8 bottom-8 w-px border-l-2 border-dashed border-neutral-200" aria-hidden="true" />
            <AddressLine
              icon="pickup"
              label={delivery.pickupLabel}
              sub={clientName || clientPhone ? `Expéditeur : ${clientName}${clientPhone ? ` — ${clientPhone}` : ''}` : 'Expéditeur : coordonnées en cours de chargement…'}
            />
            <AddressLine
              icon="dropoff"
              label={delivery.dropoffLabel}
              sub={recipientName || recipientPhone ? `Destinataire : ${recipientName}${recipientPhone ? ` — ${recipientPhone}` : ''}` : 'Destinataire : coordonnées en cours de chargement…'}
            />
          </div>
          <div className="text-sm text-neutral-600 border-t border-neutral-100 pt-3 mt-4">
            <span className="font-bold text-ink">Colis :</span> {delivery.parcelDescription}
          </div>
          {delivery.parcelPhotoUrl && (
            <div className="mt-3">
              <div className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide mb-1.5">Photo du colis</div>
              <img src={delivery.parcelPhotoUrl} alt="Photo du colis" className="w-full max-h-56 rounded-2xl object-cover border border-neutral-200" />
            </div>
          )}
        </div>
      </div>

      {/* Temps estimé d'arrivée — estimation honnête depuis la position
          GPS réelle du livreur (jamais la position de repli de la carte).
          Rien n'est affiché si le GPS est absent ou périmé. */}
      {delivery.status === 'acceptee' && (
        <EtaEstimate
          courierPos={courier?.position ?? null}
          positionUpdatedAt={courier?.positionUpdatedAt}
          positionAccuracyM={courier?.positionAccuracyM}
          target={delivery.pickup}
          label="Le livreur arrive"
          showStaleMessage
          onRoute={handleRoute}
        />
      )}
      {(delivery.status === 'recuperee' || delivery.status === 'en_route') && (
        <EtaEstimate
          courierPos={courier?.position ?? null}
          positionUpdatedAt={courier?.positionUpdatedAt}
          positionAccuracyM={courier?.positionAccuracyM}
          target={delivery.dropoff}
          label="Livraison"
          onRoute={handleRoute}
        />
      )}
      {(['acceptee', 'recuperee', 'en_route'].includes(delivery.status) || isRestitution) && !courierPos && (
        <p className="text-[11px] text-neutral-500 mt-2.5 px-1">
          Position GPS du livreur pas encore reçue : aucun marqueur n’est affiché sur la carte
          tant qu’il n’a pas transmis sa vraie position.
        </p>
      )}
      {showCourierMarker && courierPos && (
        <p className="text-[11px] text-neutral-500 mt-2.5 px-1">
          {isPositionStale(courier?.positionUpdatedAt)
            ? `Dernière position connue du livreur : ${positionAgeLabel(courier?.positionUpdatedAt)} — elle n’est plus en direct (marqueur gris).`
            : `Position GPS du livreur en direct (${positionAgeLabel(courier?.positionUpdatedAt)}).`}
          {courier?.positionAccuracyM !== null && courier?.positionAccuracyM !== undefined
            ? ` Précision ±${courier.positionAccuracyM} m.`
            : ' Précision GPS inconnue.'}
          {' '}La ligne pointillée relie le retrait à la destination, ce n’est pas l’itinéraire routier.
        </p>
      )}

      {!knownStatus && (
        <div className="bg-amber-50 border border-amber-300 rounded-3xl p-4 mt-3">
          <p className="text-sm font-black text-amber-900">Statut ancien ou inconnu : « {statusStr} »</p>
          <p className="text-xs text-amber-800 mt-1 leading-relaxed">
            Cette livraison vient peut-être d’une ancienne version. Aucune action automatique n’est
            proposée pour ne pas faire d’erreur : actualisez, revenez en arrière, ou écrivez au support
            avec les adresses et le prix affichés.
          </p>
          <div className="flex flex-wrap items-center gap-2 mt-3">
            <RefreshButton />
            <button onClick={back} className="font-black text-sm text-brand-dark underline underline-offset-2">← Retour</button>
          </div>
          <SupportWhatsAppButton className="mt-3" message="Bonjour SOUTRAMOTOR, une livraison affiche un statut ancien ou inconnu. Pouvez-vous vérifier ?" />
        </div>
      )}

      {isRestitution && (
        <div className="bg-red-50 border border-red-300 rounded-3xl p-4 mt-3">
          <p className="text-sm font-black text-red-800">Restitution du colis en cours</p>
          <p className="text-xs text-red-700 mt-1 leading-relaxed">
            Un problème a été signalé après la récupération du colis. La course n’est pas remise en
            vente : le livreur garde le colis en sécurité et l’administration coordonne sa restitution.
            {isClient ? ' Tu seras recontacté ; en cas d’urgence, écris au support ci-dessous.' : ' Attends les instructions du client ou de l’administration.'}
          </p>
          {delivery.restitutionReason && (
            <p className="text-xs text-red-800 mt-1.5"><b>Motif signalé :</b> {delivery.restitutionReason}</p>
          )}
          {delivery.restitutionConfirmedAt ? (
            <p className="text-xs font-semibold text-red-800 mt-1.5">
              ✅ Le livreur a confirmé avoir rapporté le colis le {formatDateTime(delivery.restitutionConfirmedAt)}.
              L’administration vérifie et clôture la restitution : la course reste ouverte jusque-là.
            </p>
          ) : isMyRun ? (
            <>
              <p className="text-xs text-red-700 mt-1.5">
                Rapporte le colis selon les instructions du client ou de l’administration,
                puis confirme ci-dessous. La confirmation ne clôture pas la course :
                l’administration vérifie et clôture la restitution.
              </p>
              <button
                onClick={() => void confirmRestitution()}
                disabled={confirmRestitutionBusy}
                className="w-full mt-3 bg-red-600 disabled:bg-neutral-300 text-white font-bold py-3 rounded-full"
              >
                {confirmRestitutionBusy ? 'Confirmation…' : '📦 J’ai rapporté le colis'}
              </button>
            </>
          ) : (
            <p className="text-xs text-red-700 mt-1.5">
              Fin de parcours : une fois le colis rapporté, le livreur le confirme dans
              l’application, puis l’administration vérifie et clôture la restitution.
            </p>
          )}
          {isClient && (
            <>
              <p className="text-xs text-red-700 mt-2 leading-relaxed">
                Tu as récupéré ton colis ? Confirme-le ici : la course sera clôturée immédiatement,
                sans attendre l’administration.
              </p>
              <button
                onClick={() => void (async () => {
                  if (!window.confirm('Tu confirmes avoir récupéré ton colis ? La course sera clôturée.')) return;
                  setConfirmRestitutionBusy(true);
                  try {
                    const err = await store.clientConfirmRestitution(delivery.id);
                    if (err) setConfirmRestitutionMsg(err);
                    else { setConfirmRestitutionMsg('✅ Restitution confirmée : course clôturée.'); await refreshAll(); }
                  } finally { setConfirmRestitutionBusy(false); }
                })()}
                disabled={confirmRestitutionBusy}
                className="w-full mt-2 bg-emerald-600 disabled:bg-neutral-300 text-white font-bold py-3 rounded-full"
              >
                {confirmRestitutionBusy ? 'Confirmation…' : '✅ J’ai récupéré mon colis'}
              </button>
            </>
          )}
          {confirmRestitutionMsg && (
            <p className="text-xs font-semibold text-red-800 mt-2 leading-relaxed">{confirmRestitutionMsg}</p>
          )}
          <SupportWhatsAppButton className="mt-3" message="Bonjour SOUTRAMOTOR, je vous écris au sujet d’une restitution de colis en cours." />
        </div>
      )}
      {stuckMinutes !== null && !isRestitution && (
        <div className="bg-amber-50 border border-amber-300 rounded-3xl p-4 mt-3">
          <p className="text-sm font-black text-amber-900">
            Cette course semble coincée depuis environ {stuckMinutes} min
          </p>
          <p className="text-xs text-amber-800 mt-1 leading-relaxed">
            {delivery.status === 'acceptee'
              ? 'Le livreur a accepté mais n’a pas encore récupéré le colis (délai normal : environ 30 minutes). '
              : 'Le colis a été récupéré mais la livraison n’est pas terminée (délai normal : environ 60 minutes selon la distance). '}
            {isClient
              ? 'Appelle le livreur ci-dessous ; sans réponse, signale le problème ou écris au support pour faire relancer ou clôturer la course.'
              : 'Si tu es bloqué (panne, destinataire absent…), appelle le client, puis utilise « Problème / restitution » ci-dessous plutôt que de garder le colis sans rien dire.'}
          </p>
          <SupportWhatsAppButton className="mt-3" message="Bonjour SOUTRAMOTOR, ma course semble coincée depuis longtemps. Pouvez-vous vérifier ?" />
        </div>
      )}

      {delivery.priority && delivery.status === 'en_attente' && (
        <p className="text-xs font-bold text-brand-dark bg-peach border border-peach-border rounded-2xl px-3.5 py-2.5 mt-3">
          ⚡ Livraison prioritaire — cette demande est proposée en premier aux livreurs.
          {delivery.cancelledByCourierAt ? ' Elle a été relancée automatiquement après une annulation.' : ''}
        </p>
      )}

      {/* Suivi en étapes — statuts serveur réels uniquement. « Alertés »
          n'apparaît que si FCM a accepté au moins un envoi (pushStatus). */}
      {isClient && delivery.status !== 'annulee' && (() => {
        const order = ['en_attente', 'acceptee', 'recuperee', 'en_route', 'livree'];
        const idx = delivery.status === 'a_restituer' ? 2 : order.indexOf(delivery.status);
        const steps: { label: string; done: boolean; current: boolean }[] = [
          { label: 'Demande enregistrée', done: true, current: false },
          {
            label: pushStatus && pushStatus.offersAlerted > 0
              ? `Livreurs proches alertés (${pushStatus.offersAlerted})`
              : dispatchStatus && dispatchStatus.activeOffers > 0
                ? `Un livreur consulte ta demande (${dispatchStatus.activeOffers})`
                : 'Recherche d’un livreur',
            done: idx > 0, current: idx === 0,
          },
          { label: 'Livreur trouvé, en route vers le retrait', done: idx > 1, current: idx === 1 },
          { label: delivery.status === 'a_restituer' ? 'Restitution du colis en cours' : 'Colis récupéré', done: idx > 2, current: idx === 2 },
          { label: 'Livraison en route', done: idx > 3, current: idx === 3 },
          { label: 'Livraison terminée', done: idx >= 4, current: idx === 4 },
        ];
        return (
          <ol className="bg-white border border-neutral-200/80 rounded-3xl px-4 py-3.5 mt-3 space-y-2.5 shadow-card">
            {steps.map((step) => (
              <li key={step.label} className="flex items-center gap-2.5 text-xs">
                <span className={`w-5 h-5 shrink-0 rounded-full flex items-center justify-center text-[11px] font-black ${
                  step.done ? 'bg-emerald-600 text-white'
                    : step.current ? 'bg-brand text-white animate-pulse'
                      : 'bg-neutral-200 text-neutral-500'}`}>
                  {step.done ? '✓' : '•'}
                </span>
                <span className={step.current ? 'font-extrabold text-ink' : step.done ? 'font-semibold text-neutral-700' : 'text-neutral-400'}>
                  {step.label}
                </span>
              </li>
            ))}
          </ol>
        );
      })()}

      {/* Recherche d'un livreur — compteurs RÉELS du dispatch par vagues
          (RPC get_dispatch_status, rafraîchi toutes les 5 s). */}
      {isClient && delivery.status === 'en_attente' && (
        <div className="text-xs font-semibold text-neutral-600 bg-white border border-neutral-200/80 rounded-2xl px-4 py-3 mt-3 shadow-sm">
          {dispatchStatus ? (
            <>
              <p>
                🔎 <b>Recherche d'un livreur…</b>{' '}
                {dispatchStatus.offeredCount > 0 ? (
                  <>
                    {dispatchStatus.offeredCount} livreur{dispatchStatus.offeredCount > 1 ? 's' : ''} sollicité{dispatchStatus.offeredCount > 1 ? 's' : ''} jusqu’ici
                    {dispatchStatus.activeOffers > 0
                      ? `, dont ${dispatchStatus.activeOffers} en train d’examiner ta demande (30 s chacun)`
                      : ''}
                    .
                  </>
                ) : (
                  <>Aucun livreur sollicité pour le moment : dès qu’un livreur en ligne proche de toi sera disponible, ta demande lui sera proposée en priorité.</>
                )}
              </p>
              <p className="mt-1">
                {dispatchStatus.dispatchOpen
                  ? '📋 Ta demande est maintenant ouverte à tous les livreurs en ligne de ta ville.'
                  : dispatchStatus.wave > 0
                    ? `Ta demande est proposée par vagues aux livreurs les plus proches (vague ${dispatchStatus.wave} en cours), puis élargie si besoin.`
                    : 'Ta demande va être proposée aux livreurs en ligne les plus proches de toi.'}
                {' '}Le livreur qui accepte viendra vers toi et t’appellera au {delivery.clientPhone}.
              </p>
            </>
          ) : (
            <p>
              🔎 <b>Recherche d'un livreur…</b> Ta demande est proposée aux livreurs <b>en ligne</b> et{' '}
              <b>abonnés</b> de ta ville, d’abord les plus proches de toi. Le livreur qui accepte
              viendra vers toi et t’appellera au {delivery.clientPhone}.
            </p>
          )}
          <p className="mt-1.5 text-brand-dark">
            ⏱️ Sans livreur, cette demande expire dans {pendingMinutesLeft(delivery, nowTick) ?? PENDING_EXPIRY_MINUTES} min.
            Tu peux l’annuler librement à tout moment ci-dessous.
          </p>
        </div>
      )}

      {/* Demande expirée faute de livreur (15 min) */}
      {isClient && isExpiredDelivery(delivery) && (
        <div className="bg-amber-50 border border-amber-300 rounded-3xl p-4 mt-3">
          <p className="text-sm font-bold text-amber-900">
            Aucun livreur n'a accepté dans les {PENDING_EXPIRY_MINUTES} minutes. Ta demande a expiré.
          </p>
          <p className="text-xs text-amber-800 mt-1">
            Elle n'est plus proposée aux livreurs. Tu peux relancer la même demande, avec le même destinataire : elle repartira
            pour {PENDING_EXPIRY_MINUTES} minutes. Le prix final affiché dans le détail de la nouvelle demande fait foi.
          </p>
          <button
            disabled={relaunching}
            onClick={async () => {
              if (relaunching) return;
              setRelaunchError('');
              setRelaunching(true);
              try {
                let phone = recipientPhone;
                let name = recipientName;
                if (!phone) {
                  const fresh = await withTimeout(Promise.resolve(store.getDeliveryContact(delivery.id, true)), 12_000).catch(() => null);
                  phone = fresh?.recipientPhone ?? null;
                  name = fresh?.recipientName ?? name;
                }
                if (!phone) {
                  setRelaunchError('Le numéro du destinataire n’a pas pu être récupéré (connexion) : la relance est bloquée pour ne pas appeler la mauvaise personne. Réessaie dans un instant.');
                  return;
                }
                const created = await withTimeout(Promise.resolve(store.createDelivery({
                  city: delivery.city,
                  pickupLabel: delivery.pickupLabel,
                  pickup: delivery.pickup,
                  dropoffLabel: delivery.dropoffLabel,
                  dropoff: delivery.dropoff,
                  parcelDescription: delivery.parcelDescription,
                  price: delivery.price,
                  speed: delivery.speed,
                  recipientName: name || delivery.recipientName,
                  recipientPhone: phone,
                })), 25_000);
                if (openDelivery) openDelivery(created);
                else back();
              } catch (e) {
                const msg = e instanceof Error && e.message ? e.message : '';
                setRelaunchError(msg && !/timeout/i.test(msg)
                  ? `La relance n’a pas abouti : ${msg}`
                  : 'La relance n’a pas abouti (connexion ou délai dépassé). Actualise pour vérifier si une nouvelle demande existe déjà avant de relancer encore.');
              } finally {
                setRelaunching(false);
              }
            }}
            className="w-full mt-3 bg-brand hover:bg-brand-dark disabled:opacity-50 text-white font-bold py-3 rounded-full flex items-center justify-center gap-2 transition shadow-sm"
          >
            <RefreshCw className="w-4 h-4" /> {relaunching ? 'Relance…' : 'Relancer la demande'}
          </button>
          {relaunchError && <p className="text-red-600 text-xs font-medium mt-2">{relaunchError}</p>}
        </div>
      )}

      {/* Partage du suivi public — côté client */}
      {isClient && delivery.trackingToken && ['en_attente', 'acceptee', 'recuperee', 'en_route'].includes(delivery.status) && (
        <button
          onClick={shareTracking}
          className="w-full mt-3.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-3.5 rounded-full flex items-center justify-center gap-2 transition shadow-sm"
        >
          <Share2 className="w-5 h-5" /> Partager le suivi avec le destinataire
        </button>
      )}

      {/* Code de confirmation — côté client, masqué après livraison */}
      {isClient && delivery.status === 'livree' && (
        <p className="text-center text-xs text-neutral-500 mt-4 bg-white border border-neutral-200/80 rounded-2xl px-3.5 py-2.5">
          🔒 Livraison terminée : le code de confirmation est masqué.
        </p>
      )}
      {isClient && delivery.status !== 'annulee' && delivery.status !== 'livree' && (
        <div className="bg-ink rounded-3xl p-5 mt-3.5 text-center shadow-card">
          <div className="flex items-center justify-center gap-1.5 text-neutral-400 text-xs font-bold uppercase tracking-widest">
            <KeyRound className="w-4 h-4 text-brand" /> Code de confirmation
          </div>
          {codeValue ? (
            <div className="font-display text-4xl font-extrabold tracking-[0.4em] text-white mt-2 ml-2 tabular-nums">{codeValue}</div>
          ) : codeState === 'loading' ? (
            <div className="text-sm font-bold text-neutral-300 mt-3 animate-pulse">Chargement sécurisé du code…</div>
          ) : (
            <div className="mt-3">
              <p className="text-sm font-bold text-red-300">Le code n’a pas pu être chargé (connexion).</p>
              <button onClick={() => setCodeNonce((n) => n + 1)}
                className="mt-2 bg-white text-ink font-bold px-5 py-2 rounded-full text-sm inline-flex items-center gap-2">
                <RefreshCw className="w-4 h-4" /> Réessayer
              </button>
            </div>
          )}
          <p className="text-neutral-400 text-xs mt-2.5 leading-relaxed">
            Code à 6 chiffres, à communiquer uniquement au destinataire : le livreur le saisira à la
            remise pour valider la livraison. Ce code ne déclenche aucun paiement.
          </p>
        </div>
      )}

      {/* Alertes liées au code — côté client */}
      {isClient && delivery.status !== 'livree' && delivery.status !== 'annulee' && delivery.codeHelpRequestedAt && (
        <div className="bg-amber-50 border border-amber-300 rounded-3xl p-4 mt-3.5 text-sm text-amber-800">
          🆘 <b>Le livreur signale un problème avec le code.</b> Vérifie que le destinataire a bien le code
          {codeValue ? <> <b>{codeValue}</b></> : ''}, appelle le livreur, ou confirme la réception ci-dessous si le colis est arrivé.
        </div>
      )}
      {isClient && codeLocked && (
        <div className="bg-red-50 border border-red-200 rounded-3xl p-4 mt-3.5 text-sm text-red-700">
          <p>
            ⚠️ <b>{MAX_CODE_ATTEMPTS} codes incorrects ont été saisis</b> : la saisie est bloquée côté livreur.
            Si tu fais confiance au livreur et que le destinataire a maintenant le bon code, déverrouille la saisie.
            Si le colis est déjà arrivé, confirme plutôt la réception ci-dessous.
          </p>
          <button onClick={() => void unlockCode()} disabled={unlockBusy}
            className="w-full mt-3 bg-red-600 disabled:bg-neutral-300 text-white font-bold py-3 rounded-full">
            {unlockBusy ? 'Déverrouillage…' : 'Déverrouiller la saisie du code'}
          </button>
          {unlockMsg && <p className="text-xs font-semibold mt-2">{unlockMsg}</p>}
          <SupportWhatsAppButton className="mt-2"
            message="Bonjour SOUTRAMOTOR, la saisie du code de ma livraison est bloquée. Pouvez-vous m’aider ?" />
        </div>
      )}

      {/* Preuve de récupération : client */}
      {isClient && delivery.status === 'acceptee' && !delivery.pickupConfirmedAt && (
        <div className="bg-white border-2 border-ink rounded-3xl p-4 mt-3.5 shadow-card">
          <p className="text-sm text-neutral-600">
            Le livreur vient de récupérer ton colis ? Confirme-le ici : cela prouve la récupération
            et lui permet de passer la course en « récupérée ».
          </p>
          <button
            onClick={() => void (async () => {
              if (!window.confirm('Tu confirmes que le livreur a bien récupéré le colis ?')) return;
              const err = await store.clientConfirmPickup(delivery.id);
              if (err) setConfirmError(err); else await refreshAll();
            })()}
            className="w-full mt-3 bg-ink hover:bg-neutral-800 text-white font-bold py-3 rounded-full transition"
          >
            📦 Le livreur a récupéré mon colis
          </button>
          {confirmError && <p className="text-red-600 text-xs font-semibold mt-2">{confirmError}</p>}
        </div>
      )}
      {isClient && delivery.status === 'acceptee' && delivery.pickupConfirmedAt && (
        <p className="text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-2xl px-3.5 py-2.5 mt-3.5">
          ✅ Récupération confirmée par toi le {formatDateTime(delivery.pickupConfirmedAt)} : le livreur peut passer la course en « récupérée ».
        </p>
      )}

      {/* Confirmation de réception par le client */}
      {isClient && delivery.status === 'en_route' && (
        <div className="bg-white border-2 border-emerald-600 rounded-3xl p-4 mt-3.5 shadow-card">
          <p className="text-sm text-neutral-600">
            Le colis est arrivé mais le code pose problème ? Tu peux clôturer la livraison toi-même :
          </p>
          <button
            onClick={() => void confirmReception()}
            disabled={confirming}
            className="w-full mt-3 bg-emerald-600 hover:bg-emerald-700 disabled:bg-neutral-300 text-white font-bold py-3 rounded-full transition"
          >
            {confirming ? 'Confirmation…' : '✅ Confirmer la réception'}
          </button>
          {confirmError && <p className="text-red-600 text-xs font-semibold mt-2">{confirmError}</p>}
        </div>
      )}

      {/* Livreur assigné — carte partenaire façon Screen 3 */}
      {isClient && showCourier && delivery.courierId && (
        courierName || courierPhone ? (
          <div className="mk-courier-card bg-white border border-neutral-200/80 rounded-3xl p-4 mt-3.5 shadow-card flex items-center gap-3">
            <div className="mk-courier-avatar shrink-0">
              <img src={courierAvatar || '/mascotte.webp'} alt={courierAvatar ? `Photo de ${courierName || 'ton livreur'}` : 'Mascotte SOUTRAMOTOR'} />
            </div>
            <div className="flex-1 min-w-0">
              <div className="font-display font-extrabold text-ink">{courierName || 'Ton livreur'}</div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                <CourierVerificationBadge
                  verified={contact?.courierVerified ?? courier?.verified}
                  docsComplete={Boolean(courier?.photoUrl && courier?.idCardUrl && courier?.idCardBackUrl)}
                />
                <StatusBadge status={delivery.status} />
              </div>
              {courierPhone && <div className="text-xs font-bold text-ink mt-1 tabular-nums">{courierPhone}</div>}
              <div className="text-xs text-neutral-500 mt-1">
                {[courierPlate, contact?.courierZone || courier?.zone, contact?.courierCity || courier?.city]
                  .filter(Boolean).join(' — ')}
              </div>
              {((contact?.courierRatingCount ?? courier?.ratingCount ?? 0) > 0) && (
                <div className="flex items-center gap-1.5 mt-0.5">
                  <Stars value={contact?.courierRatingAvg ?? courier?.ratingAvg ?? 0} size={13} />
                  <span className="text-xs text-neutral-500">
                    {(contact?.courierRatingAvg ?? courier?.ratingAvg ?? 0).toFixed(1)} ({contact?.courierRatingCount ?? courier?.ratingCount} avis)
                  </span>
                </div>
              )}
            </div>
            {courierPhone && (
              <a href={`tel:${courierPhone}`} className="bg-brand hover:bg-brand-dark text-white rounded-2xl px-3 py-3 shadow-sm shrink-0 transition flex flex-col items-center gap-0.5" aria-label="Appeler le livreur">
                <Phone className="w-5 h-5" />
                <span className="text-[10px] font-extrabold">Appeler</span>
              </a>
            )}
          </div>
        ) : (
          <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 mt-3.5 shadow-card text-sm text-neutral-600">
            {contactState === 'loading'
              ? 'Chargement des coordonnées de ton livreur…'
              : 'Les coordonnées de ton livreur n’ont pas pu être chargées (connexion).'}
            {contactState === 'error' && (
              <button onClick={() => setContactNonce((n) => n + 1)}
                className="mt-2 bg-ink text-white font-bold px-4 py-2 rounded-full text-sm inline-flex items-center gap-2">
                <RefreshCw className="w-4 h-4" /> Réessayer
              </button>
            )}
          </div>
        )
      )}

      {/* Traces de clôture particulière */}
      {delivery.status === 'livree' && delivery.closedByAdmin && (
        <p className="text-center text-xs text-neutral-500 mt-3.5 bg-white border border-neutral-200/80 rounded-2xl px-3.5 py-2.5">
          Livraison clôturée manuellement par l’administration
          {delivery.adminCloseReason ? ` — motif : ${delivery.adminCloseReason}` : ''}.
        </p>
      )}
      {delivery.status === 'livree' && delivery.clientConfirmed && (
        <p className="text-center text-sm text-emerald-700 font-semibold mt-3.5">
          Réception confirmée par le client. ✅
        </p>
      )}

      {/* Preuve photo de la remise */}
      {delivery.deliveryProofUrl && (
        <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 mt-3.5 shadow-card">
          <div className="text-xs font-bold text-neutral-500 uppercase tracking-wide mb-2">
            Photo enregistrée — colis remis, ou lieu de passage si destinataire absent
          </div>
          <img src={delivery.deliveryProofUrl} alt="Preuve de livraison" className="w-full rounded-2xl object-cover max-h-64" />
        </div>
      )}

      {/* Signaler un problème — client et livreur */}
      {(isClient || isMyRun) && delivery.status !== 'annulee' && (
        <div className="mt-3.5">
          {reportSent ? (
            <p className="text-center text-sm text-emerald-700 font-semibold bg-emerald-50 border border-emerald-200 rounded-3xl px-4 py-3">
              ✅ Signalement envoyé à l’équipe SOUTRAMOTOR, qui le verra dans son espace d’administration. Pour une urgence, écris aussi au support sur WhatsApp.
            </p>
          ) : showReport ? (
            <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
              <div className="font-display font-extrabold text-ink flex items-center gap-2">
                <Flag className="w-4 h-4 text-brand" /> Signaler un problème sur cette livraison
              </div>
              <select
                value={reportCategory}
                onChange={(e) => setReportCategory(e.target.value)}
                className="mt-3 w-full border border-neutral-200 rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink focus:border-brand text-sm bg-canvas"
              >
                {REPORT_CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>{c.label}</option>
                ))}
              </select>
              <textarea
                value={reportMessage}
                maxLength={1000}
                onChange={(e) => setReportMessage(e.target.value)}
                rows={3}
                placeholder="Décrivez le problème (que s’est-il passé ?)"
                className="mt-2.5 w-full border border-neutral-200 rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink placeholder:font-normal focus:border-brand text-sm bg-canvas"
              />
              <p className="text-[11px] text-neutral-400 mt-1">Message : 1 000 caractères maximum ({reportMessage.length}/1000).</p>
              {reportError && <p className="text-red-600 text-sm font-medium mt-2">{reportError}</p>}
              <div className="grid grid-cols-2 gap-2 mt-3">
                <button
                  onClick={() => setShowReport(false)}
                  className="py-2.5 rounded-full border border-neutral-200 font-bold text-sm text-neutral-600"
                >
                  Annuler
                </button>
                <button
                  onClick={() => void submitReport()}
                  disabled={reportSending}
                  className="py-2.5 rounded-full bg-ink disabled:bg-neutral-300 text-white font-bold text-sm"
                >
                  {reportSending ? 'Envoi…' : 'Envoyer'}
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setShowReport(true)}
              className="w-full py-3 rounded-full bg-white border border-neutral-200 text-neutral-600 font-bold text-sm flex items-center justify-center gap-2 shadow-sm hover:border-brand transition"
            >
              <Flag className="w-4 h-4" /> Signaler un problème
            </button>
          )}
        </div>
      )}

      {/* Notation — côté client, après livraison */}
      {isClient && delivery.status === 'livree' && delivery.courierId && delivery.courierId !== currentProfile.id && delivery.clientId !== delivery.courierId && !alreadyRated && !rated && (
        <div className="bg-peach border border-peach-border rounded-3xl p-4 mt-3.5">
          <div className="font-display font-extrabold text-ink mb-2">Comment s'est passée la livraison ?</div>
          <Stars value={stars} onRate={setStars} size={28} />
          <p className="text-xs text-neutral-500 mt-1">{stars === 0 ? 'Aucune note choisie pour le moment.' : `Ta note : ${stars}/5`}</p>
          <input
            value={comment}
            maxLength={500}
            onChange={(e) => setComment(e.target.value)}
            placeholder="Un petit commentaire (optionnel, 500 caractères maximum)…"
            className="mt-3 w-full border border-white rounded-2xl px-3.5 py-2.5 outline-none text-sm font-medium focus:border-brand bg-white"
          />
          <p className="text-[11px] text-neutral-400 mt-1">Commentaire : {comment.length}/500.</p>
          {ratingError && <p className="text-red-600 text-xs font-semibold mt-2">{ratingError}</p>}
          <button
            onClick={() => void submitRating()}
            disabled={ratingBusy || stars === 0}
            className="w-full mt-3 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-bold py-3 rounded-full transition"
          >
            {ratingBusy ? 'Envoi…' : stars === 0 ? 'Choisis une note d’abord' : 'Envoyer ma note'}
          </button>
        </div>
      )}
      {isClient && delivery.status === 'livree' && (alreadyRated || rated) && (
        <p className="text-center text-sm text-emerald-700 font-semibold mt-3.5">Merci ! Ta note a été enregistrée. ✅</p>
      )}

      {/* Règles d'annulation */}
      {(isClient || isMyRun) && !['livree', 'annulee'].includes(delivery.status) && (
        <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 mt-3.5 shadow-card">
          <p className="font-display font-extrabold text-ink text-sm">Annulations : comment ça marche</p>
          <ul className="text-xs text-neutral-600 leading-relaxed mt-2 space-y-1.5 list-none">
            <li>
              🟢 <b>Demande en attente :</b> le client peut l’annuler librement à tout moment,
              sans frais, tant qu’aucun livreur n’a accepté.
            </li>
            <li>
              🟡 <b>Course acceptée :</b> pendant les 30 premières minutes, l’annulation directe
              n’est pas possible (appelle le livreur, ou le support si le colis ne doit plus partir).
              Après plus de 30 min sans récupération, le client peut annuler directement ci-dessous.
            </li>
            <li>
              🔴 <b>Colis déjà récupéré :</b> plus d’annulation ni de remise en vente. En cas de
              problème, c’est la <b>restitution</b> du colis, coordonnée avec le support.
            </li>
            <li>
              🏍️ <b>Le livreur annule avant récupération :</b> la course est automatiquement
              relancée auprès des autres livreurs (demande prioritaire), le client n’a rien à refaire.
            </li>
          </ul>
          {isClient && delivery.status === 'acceptee' && !clientCanCancelAccepted && (
            <div className="mt-3">
              <p className="text-xs text-neutral-600 leading-relaxed">
                Annulation directe pas encore possible : le serveur l’autorise seulement si la course
                reste acceptée plus de 30 minutes sans récupération. En attendant, appelle le livreur ;
                si le colis ne doit plus partir, écris au support.
              </p>
              <SupportWhatsAppButton
                className="mt-2"
                message="Bonjour SOUTRAMOTOR, ma course vient d’être acceptée et je dois l’annuler. Pouvez-vous m’aider ?"
              />
            </div>
          )}
        </div>
      )}

      {/* Annulation — côté client */}
      {isClient && (delivery.status === 'en_attente' || clientCanCancelAccepted) && (
        <div className="mt-3.5">
          {clientCanCancelAccepted && (
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-2xl px-3.5 py-2.5 mb-2 leading-relaxed">
              Course acceptée depuis plus de 30 minutes sans récupération : l’annulation directe est
              maintenant autorisée par le serveur. Appelle d’abord le livreur si tu peux.
            </p>
          )}
          <button
            disabled={cancellingDemand}
            onClick={async () => {
              if (cancellingDemand) return;
              setCancelDemandError('');
              setCancellingDemand(true);
              try {
                const reason = await withTimeout(Promise.resolve(store.cancelDelivery(delivery.id)), 15_000);
                if (reason === null) back();
                else setCancelDemandError(reason);
              } catch {
                setCancelDemandError('L’annulation n’a pas été confirmée (connexion ou délai dépassé). Actualise l’écran pour voir l’état réel avant de réessayer.');
              } finally {
                setCancellingDemand(false);
              }
            }}
            className="w-full py-3 rounded-full bg-white border border-red-200 text-red-600 font-bold text-sm disabled:opacity-50"
          >
            {cancellingDemand ? 'Annulation…' : delivery.status === 'en_attente' ? 'Annuler cette demande' : 'Annuler cette course coincée'}
          </button>
          {cancelDemandError && (
            <p className="text-red-600 text-xs font-medium mt-2">{cancelDemandError}</p>
          )}
        </div>
      )}

      {/* Flux de course — côté livreur */}
      {isMyRun && (
        <div className="mt-3.5 space-y-3">
          <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
            <div className="flex items-center gap-2 text-sm text-neutral-600">
              <User className="w-4 h-4 text-brand shrink-0" />
              {clientName || clientPhone ? (
                <>Client : <b className="text-ink">{clientName}</b>{clientPhone ? ` — ${clientPhone}` : ''}</>
              ) : contactState === 'loading' ? (
                'Chargement des coordonnées du client…'
              ) : (
                <>
                  Coordonnées du client non chargées.
                  <button onClick={() => setContactNonce((n) => n + 1)} className="font-bold text-brand-dark underline underline-offset-2">
                    Réessayer
                  </button>
                </>
              )}
            </div>
            {delivery.status !== 'livree' && (
              <div className="grid grid-cols-2 gap-2 mt-3">
                {clientPhone ? (
                  <a
                    href={`tel:${clientPhone}`}
                    className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 rounded-full flex items-center justify-center gap-2 text-sm transition"
                  >
                    <Phone className="w-4 h-4" /> Appeler le client
                  </a>
                ) : (
                  <span className="bg-neutral-100 text-neutral-500 font-bold py-2.5 rounded-full flex items-center justify-center gap-2 text-sm">
                    <Phone className="w-4 h-4" /> Numéro non chargé
                  </span>
                )}
                <a
                  href={`https://www.google.com/maps/dir/?api=1&destination=${
                    delivery.status === 'acceptee'
                      ? `${delivery.pickup.lat},${delivery.pickup.lng}`
                      : `${delivery.dropoff.lat},${delivery.dropoff.lng}`
                  }`}
                  target="_blank"
                  rel="noreferrer"
                  className="bg-ink hover:bg-neutral-800 text-white font-bold py-2.5 rounded-full flex items-center justify-center gap-2 text-sm transition"
                >
                  <Navigation className="w-4 h-4" /> {delivery.status === 'acceptee' ? 'Itinéraire retrait' : 'Itinéraire livraison'}
                </a>
              </div>
            )}
            {!isSubscriptionActive(subscriptionOf(state, currentProfile.id)) && delivery.status !== 'livree' && (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-2xl px-3 py-2 mt-3">
                ⚠️ Ton abonnement n’est plus actif : tu pourras terminer cette course, mais pas en accepter de nouvelle.
              </p>
            )}
          </div>

          {advanceError && <p className="text-red-600 text-xs font-semibold">{advanceError}</p>}
          {delivery.status === 'acceptee' && (
            <button
              onClick={() => void advance('acceptee')}
              disabled={advanceBusy}
              className="mk-action-big w-full bg-ink hover:bg-neutral-800 disabled:bg-neutral-300 text-white font-bold py-3.5 rounded-full transition"
            >
              {advanceBusy ? 'Enregistrement…' : '📦 J’ai récupéré le colis'}
            </button>
          )}
          {delivery.status === 'recuperee' && (
            <button
              onClick={() => void advance('recuperee')}
              disabled={advanceBusy}
              className="mk-action-big w-full bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-bold py-3.5 rounded-full shadow-sm transition"
            >
              {advanceBusy ? 'Enregistrement…' : '🏍️ Je suis en route vers le destinataire'}
            </button>
          )}
          {delivery.status === 'en_route' && (
            <div className="bg-white border-2 border-brand rounded-3xl p-4 shadow-card">
              <label className="text-xs font-bold text-neutral-500 uppercase tracking-wide">
                Code de confirmation du destinataire (6 chiffres)
              </label>
              <input
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                inputMode="numeric"
                autoComplete="one-time-code"
                disabled={codeLocked}
                placeholder="• • • • • •"
                className="mt-2 w-full text-center text-3xl font-black tracking-[0.4em] bg-canvas border border-neutral-200 rounded-2xl py-3 outline-none focus:border-brand disabled:bg-neutral-100 disabled:text-neutral-400 tabular-nums"
              />
              {codeLocked && (
                <div className="bg-red-50 border border-red-200 rounded-2xl px-3 py-2.5 mt-2 text-xs text-red-700 leading-relaxed">
                  <b>Saisie bloquée</b> après {MAX_CODE_ATTEMPTS} codes incorrects. Demande au client de
                  déverrouiller la saisie depuis son application, ou contacte le support. Ne force pas :
                  le colis ne doit être remis qu’avec le bon code ou la confirmation du client.
                  <SupportWhatsAppButton className="mt-2"
                    message="Bonjour SOUTRAMOTOR, je suis livreur et la saisie du code de ma course est bloquée." />
                </div>
              )}
              {delivery.codeAttempts > 0 && delivery.codeAttempts < MAX_CODE_ATTEMPTS && (
                <p className="text-xs text-amber-700 font-semibold mt-2">
                  Essais incorrects : {delivery.codeAttempts}/{MAX_CODE_ATTEMPTS} — la saisie se bloque à {MAX_CODE_ATTEMPTS}.
                </p>
              )}
              {codeError && <p className="text-red-600 text-sm font-medium mt-2">{codeError}</p>}
              <button
                onClick={() => void tryComplete()}
                disabled={code.length !== 6 || completing || codeLocked}
                className="mk-action-big w-full mt-3 bg-emerald-600 hover:bg-emerald-700 disabled:bg-neutral-300 text-white font-bold py-3.5 rounded-full transition"
              >
                {completing ? 'Vérification du code…' : `Valider la livraison — course de ${formatPrice(delivery.price)}`}
              </button>
              {failReason === 'network' && (
                <button
                  onClick={() => void tryComplete()}
                  className="w-full mt-2 bg-ink text-white font-bold py-3 rounded-full flex items-center justify-center gap-2"
                >
                  <RefreshCw className="w-4 h-4" /> Réessayer
                </button>
              )}

              {/* Preuve photo du colis remis */}
              <div className="border-t border-neutral-100 mt-4 pt-3">
                {delivery.deliveryProofUrl ? (
                  <div>
                    <div className="text-xs font-bold text-neutral-500 uppercase tracking-wide mb-1.5">
                      Photo enregistrée ✓ (colis remis ou lieu de passage)
                    </div>
                    <img src={delivery.deliveryProofUrl} alt="Photo du colis remis ou du lieu de passage" className="w-full rounded-2xl object-cover max-h-52" />
                    <button onClick={() => proofRef.current?.click()} disabled={proofBusy} className="text-xs font-bold text-brand mt-1.5 disabled:opacity-50">
                      {proofBusy ? 'Envoi de la photo…' : 'Remplacer la photo'}
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => proofRef.current?.click()}
                    disabled={proofBusy}
                    className="w-full py-2.5 rounded-2xl border-2 border-dashed border-neutral-300 disabled:opacity-50 text-neutral-500 text-sm font-bold flex items-center justify-center gap-2"
                  >
                    <Camera className="w-4 h-4" /> {proofBusy ? 'Envoi de la photo…' : 'Ajouter une photo : colis remis, ou lieu si destinataire absent'}
                  </button>
                )}
                <input
                  ref={proofRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onProofFile(f); }}
                />
                {proofSent && <p className="text-xs font-semibold text-emerald-700 mt-2">✅ Photo de preuve bien enregistrée.</p>}
                {proofError && <p className="text-xs font-semibold text-red-600 mt-2">{proofError}</p>}
              </div>

              {/* Problème avec le code */}
              <div className="border-t border-neutral-100 mt-4 pt-3">
                {helpSent || delivery.codeHelpRequestedAt ? (
                  <div className="text-sm text-neutral-600">
                    <p className="font-bold text-ink">Problème de code enregistré dans l’application. 📲</p>
                    <p className="mt-1">Notification au client seulement si son application est ouverte et autorisée : appelle aussi le destinataire.</p>
                    <p className="mt-1">Appelle le destinataire pour vérifier le code avec lui :</p>
                    {recipientPhone && (
                      <a
                        href={`tel:${recipientPhone}`}
                        className="mt-2 bg-ink text-white font-bold py-2.5 rounded-full flex items-center justify-center gap-2"
                      >
                        <Phone className="w-4 h-4" /> {recipientName} — {recipientPhone}
                      </a>
                    )}
                  </div>
                ) : (
                  <>
                    <button
                      onClick={() => void reportProblem()}
                      disabled={helpBusy}
                      className="w-full py-2.5 rounded-full bg-amber-50 border border-amber-300 disabled:opacity-50 text-amber-800 text-sm font-bold flex items-center justify-center gap-2"
                    >
                      <LifeBuoy className="w-4 h-4" /> {helpBusy ? 'Enregistrement…' : 'Problème avec le code'}
                    </button>
                    {helpError && <p className="text-xs font-semibold text-red-600 mt-2">{helpError}</p>}
                  </>
                )}
              </div>
            </div>
          )}
          {/* Protocole destinataire absent — côté livreur en route */}
          {delivery.status === 'en_route' && (
            <div className="bg-amber-50 border border-amber-300 rounded-3xl p-4">
              <p className="font-black text-amber-900 text-sm">🚪 Destinataire absent ? Voici le protocole</p>
              <ol className="text-xs text-amber-800 leading-relaxed mt-2 space-y-1.5 list-decimal list-inside">
                <li><b>Appelle le destinataire</b> dès ton arrivée{recipientPhone ? ` (${recipientName} — ${recipientPhone})` : ''}.</li>
                <li><b>Attends 5 minutes</b> sur place.</li>
                <li><b>Rappelle une 2ᵉ fois</b> (destinataire, puis le client si besoin).</li>
                <li>Toujours absent : <b>prends une photo du lieu</b> (devanture / point de rendez-vous) comme preuve de ton passage, via le bouton photo ci-dessus (« lieu si destinataire absent »).</li>
                <li>Ne laisse jamais le colis sans le code : <b>contacte le support</b> ci-dessous, qui organisera le retour / la restitution du colis avec le client.</li>
              </ol>
              {recipientPhone && (
                <a
                  href={`tel:${recipientPhone}`}
                  className="mt-3 bg-ink text-white font-bold py-2.5 rounded-full flex items-center justify-center gap-2 text-sm"
                >
                  <Phone className="w-4 h-4" /> Appeler le destinataire
                </a>
              )}
              <SupportWhatsAppButton
                className="mt-2"
                message="Bonjour SOUTRAMOTOR, je suis livreur sur place et le destinataire est absent après deux appels et 5 minutes d’attente. Que dois-je faire du colis ?"
              />
            </div>
          )}
          {delivery.status === 'livree' && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-3xl p-4 text-center">
              <CheckCircle2 className="w-8 h-8 mx-auto text-emerald-600" />
              <p className="font-bold text-emerald-800 mt-1">Livraison terminée — montant de la course : {formatPrice(delivery.price)} (à encaisser directement auprès du client)</p>
            </div>
          )}

          {/* Avant récupération : annulation possible (comptée) */}
          {delivery.status === 'acceptee' && (
            <div>
              {cancelError && <p className="text-red-600 text-sm font-medium mb-2">{cancelError}</p>}
              <button
                onClick={() => void cancelRun()}
                disabled={cancelling}
                className="w-full py-3 rounded-full bg-white border border-red-200 text-red-600 disabled:opacity-50 font-bold text-sm flex items-center justify-center gap-2"
              >
                <XCircle className="w-4 h-4" /> {cancelling ? 'Annulation…' : 'Annuler cette course (colis pas encore récupéré)'}
              </button>
              <p className="text-[11px] text-neutral-400 mt-1.5 text-center">
                À n’utiliser qu’en cas d’empêchement réel : l’annulation est comptée dans ton taux d’annulation.
              </p>
            </div>
          )}
          {['recuperee', 'en_route'].includes(delivery.status) && !delivery.restitutionRequestedAt && (
            <div className="bg-white border border-red-200 rounded-3xl p-4 shadow-card">
              <p className="font-display font-extrabold text-ink text-sm">Un problème avec ce colis ?</p>
              <p className="text-xs text-neutral-500 mt-1 leading-relaxed">
                Tu as déjà récupéré le colis : la course ne peut plus être annulée ni remise en vente.
                Si tu ne peux pas livrer (destinataire absent, adresse introuvable, panne…), demande la
                restitution : elle sera enregistrée dans l’application (notification seulement si elle est ouverte et autorisée), puis appelle le client pour savoir où rapporter le colis.
              </p>
              {restitutionMsg && <p className="text-xs font-semibold text-neutral-700 mt-2 leading-relaxed">{restitutionMsg}</p>}
              {showRestitution ? (
                <>
                  <textarea value={restitutionReason} maxLength={1000} onChange={(e) => setRestitutionReason(e.target.value)} rows={3}
                    placeholder="Explique le problème (destinataire absent, adresse introuvable, panne…)"
                    className="mt-3 w-full border border-neutral-200 rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink focus:border-brand text-sm bg-canvas" />
                  <p className="text-[11px] text-neutral-400 mt-1">Motif : 1 000 caractères maximum ({restitutionReason.length}/1000).</p>
                  <div className="grid grid-cols-2 gap-2 mt-2">
                    <button onClick={() => setShowRestitution(false)}
                      className="py-2.5 rounded-full border border-neutral-200 font-bold text-sm text-neutral-600">
                      Retour
                    </button>
                    <button onClick={() => void requestRestitution()} disabled={restitutionBusy}
                      className="py-2.5 rounded-full bg-red-600 disabled:bg-neutral-300 text-white font-bold text-sm">
                      {restitutionBusy ? 'Envoi…' : 'Demander la restitution'}
                    </button>
                  </div>
                </>
              ) : (
                <button onClick={() => setShowRestitution(true)}
                  className="w-full mt-3 py-3 rounded-full border border-red-200 text-red-600 font-bold text-sm flex items-center justify-center gap-2">
                  <LifeBuoy className="w-4 h-4" /> Problème / restitution du colis
                </button>
              )}
              <SupportWhatsAppButton className="mt-2"
                message="Bonjour SOUTRAMOTOR, je suis livreur, j’ai récupéré un colis et je ne peux pas le livrer. Que dois-je faire ?" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

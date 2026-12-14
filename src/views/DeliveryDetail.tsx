import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Bike, Camera, CheckCircle2, Flag, KeyRound, LifeBuoy, Navigation, Phone, RefreshCw, Share2, User, XCircle } from 'lucide-react';
import { useStore, courierDisplayPosition, formatPrice, formatDateTime, isExpiredDelivery, isPositionStale, isSubscriptionActive, pendingMinutesLeft, positionAgeLabel, publicTrackingUrl, subscriptionOf, MAX_CODE_ATTEMPTS, PENDING_EXPIRY_MINUTES } from '../store';
import type { Delivery } from '../types';
import { CITIES } from '../data';
import MapView from '../components/MapView';
import EtaEstimate from '../components/EtaEstimate';
import { AddressLine, Stars, StatusBadge } from '../components/ui';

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
  const [failReason, setFailReason] = useState<'wrong_code' | 'locked' | 'already_closed' | 'network' | 'unknown' | null>(null);
  const [completing, setCompleting] = useState(false);
  const [helpSent, setHelpSent] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const proofRef = useRef<HTMLInputElement>(null);
  const [stars, setStars] = useState(5);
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

  if (!delivery || !currentProfile) {
    return (
      <div className="py-10 text-center">
        <p className="text-neutral-500 text-sm">Livraison introuvable.</p>
        <button onClick={back} className="mt-4 font-bold text-brand">← Retour</button>
      </div>
    );
  }

  const isClient = currentProfile.role === 'client';
  const isMyRun = currentProfile.role === 'courier' && delivery.courierId === currentProfile.id;
  const city = CITIES.find((c) => c.name === delivery.city) ?? CITIES[0];
  const livePos = courierDisplayPosition(delivery, courier);
  const showCourier = ['acceptee', 'recuperee', 'en_route', 'livree'].includes(delivery.status);

  const markers = [
    { id: 'p', pos: delivery.pickup, kind: 'pickup' as const, label: `Retrait : ${delivery.pickupLabel}` },
    { id: 'd', pos: delivery.dropoff, kind: 'dropoff' as const, label: `Livraison : ${delivery.dropoffLabel}` },
    ...(showCourier
      ? [{ id: 'c', pos: livePos, kind: 'courier' as const, label: courier ? `Livreur : ${courier.name}` : 'Livreur' }]
      : []),
  ];

  // Validation par le code : vérifié CÔTÉ SERVEUR. Les nouvelles tentatives
  // sont autorisées ; erreurs distinctes affichées à l'écran.
  const tryComplete = async () => {
    if (completing) return;
    setCompleting(true);
    setCodeError('');
    setFailReason(null);
    const res = await store.completeDelivery(delivery.id, code);
    setCompleting(false);
    if (res.ok) {
      setCode('');
      return;
    }
    setFailReason(res.reason);
    if (res.reason === 'wrong_code') {
      setCodeError(
        `Code incorrect — il vous reste ${res.attemptsLeft ?? 'quelques'} tentative(s) avant blocage. ` +
          'Vérifiez le code auprès du destinataire et réessayez.',
      );
    } else if (res.reason === 'locked') {
      setCodeError(
        'Trop de codes incorrects : la saisie est bloquée et le client a été alerté. ' +
          'Utilisez « Problème avec le code » ci-dessous, ou demandez au client de confirmer la réception dans son application.',
      );
    } else if (res.reason === 'already_closed') {
      setCodeError('Cette livraison est déjà clôturée.');
    } else if (res.reason === 'network') {
      setCodeError('Problème réseau : la vérification du code n’a pas abouti. Touchez « Réessayer » pour recommencer.');
    } else {
      setCodeError('La validation n’a pas abouti. Réessayez.');
    }
  };

  // Filet de sécurité client : clôturer sa propre livraison sans le code.
  const confirmReception = async () => {
    if (confirming) return;
    if (!window.confirm('Confirmer que le colis est bien arrivé ? La livraison sera clôturée et le livreur payé.')) return;
    setConfirming(true);
    await store.clientConfirmDelivery(delivery.id);
    setConfirming(false);
  };

  // Filet de sécurité livreur : signaler un problème de code au client.
  const reportProblem = async () => {
    await store.reportCodeProblem(delivery.id);
    setHelpSent(true);
  };

  // Lot V4 : lien de suivi public partageable (WhatsApp).
  const shareTracking = () => {
    if (!delivery.trackingToken) return;
    const url = publicTrackingUrl(delivery.trackingToken);
    const text = encodeURIComponent(
      `📍 Suivez votre livraison SOUTRAMOTOR en direct (statut + position du livreur) : ${url}`,
    );
    window.open(`https://wa.me/?text=${text}`, '_blank');
  };

  // Lot V4 : signalement vers l'équipe SOUTRAMOTOR (visible par l'admin).
  const submitReport = async () => {
    if (!reportMessage.trim()) return setReportError('Décrivez le problème en quelques mots.');
    setReportSending(true);
    setReportError('');
    const ok = await store.submitSupportReport({
      deliveryId: delivery.id,
      category: reportCategory,
      message: reportMessage,
    });
    setReportSending(false);
    if (ok) {
      setReportSent(true);
      setShowReport(false);
    } else {
      setReportError('L’envoi a échoué (problème de connexion). Réessayez.');
    }
  };

  // Lot V4 : annulation d'une course acceptée par le livreur (comptée).
  const cancelRun = async () => {
    if (cancelling) return;
    if (
      !window.confirm(
        'Annuler cette course ? La demande repartira en attente, en priorité pour le client, et l’annulation sera comptée dans votre profil.',
      )
    ) return;
    setCancelling(true);
    setCancelError('');
    const err = await store.courierCancelRun(delivery.id);
    setCancelling(false);
    if (err) setCancelError(err);
    else back();
  };

  const onProofFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      void store.setDeliveryProof(delivery.id, String(reader.result));
    };
    reader.readAsDataURL(file);
  };

  return (
    <div>
      <button onClick={back} className="flex items-center gap-1 font-bold text-sm text-neutral-600 mb-3">
        <ArrowLeft className="w-4 h-4" /> Retour
      </button>

      <div className="flex items-center justify-between mb-3">
        <div>
          <div className="text-2xl font-black text-neutral-900">{formatPrice(delivery.price)}</div>
          <div className="text-xs text-neutral-500">{delivery.city} — {formatDateTime(delivery.createdAt)}</div>
        </div>
        <StatusBadge status={delivery.status} />
      </div>

      <MapView
        center={city.center}
        zoom={city.zoom}
        markers={markers}
        route={[delivery.pickup, delivery.dropoff]}
        fitRoute
        height={300}
      />
      {/* Temps estimé d'arrivée — estimation honnête depuis la position
          GPS réelle du livreur (jamais la position de repli de la carte).
          Rien n'est affiché si le GPS est absent ou périmé. */}
      {delivery.status === 'acceptee' && (
        <EtaEstimate
          courierPos={courier?.position ?? null}
          positionUpdatedAt={courier?.positionUpdatedAt}
          target={delivery.pickup}
          label="Le livreur arrive"
          showStaleMessage
        />
      )}
      {(delivery.status === 'recuperee' || delivery.status === 'en_route') && (
        <EtaEstimate
          courierPos={courier?.position ?? null}
          positionUpdatedAt={courier?.positionUpdatedAt}
          target={delivery.dropoff}
          label="Livraison"
        />
      )}
      {delivery.status === 'en_route' && (
        <div className="mt-2">
          <div className="h-2 bg-neutral-100 rounded-full overflow-hidden">
            <div className="h-full bg-brand rounded-full transition-all" style={{ width: `${Math.round(delivery.progress * 100)}%` }} />
          </div>
          <p className="text-[11px] text-neutral-500 mt-1">
            {!courier?.position
              ? 'Livreur en route — position GPS pas encore reçue, en attente de la première transmission du livreur.'
              : isPositionStale(courier.positionUpdatedAt)
                ? `Livreur en route — dernière position connue (${positionAgeLabel(courier.positionUpdatedAt)}) : le livreur ne transmet plus sa position pour le moment.`
                : `Livreur en route — position GPS suivie en temps réel : ${Math.round(delivery.progress * 100)} %`}
          </p>
        </div>
      )}

      <div className="bg-white border border-neutral-200 rounded-2xl p-4 mt-4 space-y-3 shadow-sm">
        <AddressLine icon="pickup" label={delivery.pickupLabel} sub={`Expéditeur : ${delivery.clientName} — ${delivery.clientPhone}`} />
        <AddressLine icon="dropoff" label={delivery.dropoffLabel} sub={`Destinataire : ${delivery.recipientName} — ${delivery.recipientPhone}`} />
        <div className="text-sm text-neutral-600 border-t border-neutral-100 pt-3">
          <span className="font-bold text-neutral-800">Colis :</span> {delivery.parcelDescription}
        </div>
      </div>

      {delivery.priority && delivery.status === 'en_attente' && (
        <p className="text-xs font-bold text-brand-dark bg-brand-light border border-brand/30 rounded-xl px-3 py-2 mt-3">
          ⚡ Livraison prioritaire — cette demande est proposée en premier aux livreurs.
          {delivery.cancelledByCourierAt ? ' Elle a été relancée automatiquement après une annulation.' : ''}
        </p>
      )}

      {/* Demande express (v10) — côté client en attente : la demande est en
          ce moment proposée aux livreurs en ligne abonnés du secteur. */}
      {isClient && delivery.status === 'en_attente' && (
        <div className="text-xs font-semibold text-neutral-600 bg-white border border-neutral-200 rounded-xl px-3 py-2.5 mt-3">
          <p>
            🔎 Recherche d'un livreur… Votre demande est proposée en ce moment aux livreurs <b>en ligne</b> et{' '}
            <b>abonnés</b> de votre secteur. Le premier qui accepte viendra vers vous et vous appellera
            au {delivery.clientPhone}.
          </p>
          <p className="mt-1.5 text-brand-dark">
            ⏱️ Sans livreur, cette demande expire dans {pendingMinutesLeft(delivery, nowTick) ?? PENDING_EXPIRY_MINUTES} min.
            Vous pouvez l'annuler à tout moment ci-dessous.
          </p>
        </div>
      )}

      {/* Demande expirée faute de livreur (15 min) : message honnête +
          relance d'une demande identique. */}
      {isClient && isExpiredDelivery(delivery) && (
        <div className="bg-amber-50 border border-amber-300 rounded-2xl p-4 mt-3">
          <p className="text-sm font-bold text-amber-900">
            Aucun livreur n'a accepté dans les {PENDING_EXPIRY_MINUTES} minutes. Ta demande a expiré.
          </p>
          <p className="text-xs text-amber-800 mt-1">
            Elle n'est plus proposée aux livreurs. Tu peux relancer la même demande : elle repartira
            pour {PENDING_EXPIRY_MINUTES} minutes, au même prix.
          </p>
          <button
            disabled={relaunching}
            onClick={async () => {
              setRelaunchError('');
              setRelaunching(true);
              try {
                const created = await store.createDelivery({
                  city: delivery.city,
                  pickupLabel: delivery.pickupLabel,
                  pickup: delivery.pickup,
                  dropoffLabel: delivery.dropoffLabel,
                  dropoff: delivery.dropoff,
                  parcelDescription: delivery.parcelDescription,
                  price: delivery.price,
                  recipientName: delivery.recipientName,
                  recipientPhone: delivery.recipientPhone,
                });
                if (openDelivery) openDelivery(created);
                else back();
              } catch {
                setRelaunchError('La relance n’a pas abouti. Vérifiez votre connexion et réessayez.');
              } finally {
                setRelaunching(false);
              }
            }}
            className="w-full mt-3 bg-brand hover:bg-brand-dark disabled:opacity-50 text-white font-black py-3 rounded-xl flex items-center justify-center gap-2 transition"
          >
            <RefreshCw className="w-4 h-4" /> {relaunching ? 'Relance…' : 'Relancer la demande'}
          </button>
          {relaunchError && <p className="text-red-600 text-xs font-medium mt-2">{relaunchError}</p>}
        </div>
      )}

      {/* Partage du suivi public — côté client (lot V4) */}
      {isClient && delivery.trackingToken && ['en_attente', 'acceptee', 'recuperee', 'en_route'].includes(delivery.status) && (
        <button
          onClick={shareTracking}
          className="w-full mt-4 bg-green-600 hover:bg-green-700 text-white font-black py-3 rounded-2xl flex items-center justify-center gap-2 transition"
        >
          <Share2 className="w-5 h-5" /> Partager le suivi avec le destinataire
        </button>
      )}

      {/* Code de confirmation — côté client */}
      {isClient && delivery.status !== 'annulee' && (
        <div className="bg-neutral-950 rounded-2xl p-4 mt-4 text-center">
          <div className="flex items-center justify-center gap-1.5 text-neutral-400 text-xs font-bold uppercase tracking-widest">
            <KeyRound className="w-4 h-4" /> Code de confirmation
          </div>
          <div className="text-4xl font-black tracking-[0.4em] text-white mt-2 ml-2">{delivery.confirmationCode}</div>
          <p className="text-neutral-400 text-xs mt-2">
            Communiquez ce code au destinataire : le livreur devra le saisir pour valider la livraison.
          </p>
        </div>
      )}

      {/* Alertes liées au code — côté client */}
      {isClient && delivery.status !== 'livree' && delivery.status !== 'annulee' && delivery.codeHelpRequestedAt && (
        <div className="bg-amber-50 border border-amber-300 rounded-2xl p-4 mt-4 text-sm text-amber-800">
          🆘 <b>Le livreur signale un problème avec le code.</b> Vérifiez que le destinataire a bien le code{' '}
          <b>{delivery.confirmationCode}</b>, appelez le livreur, ou confirmez la réception ci-dessous si le colis est arrivé.
        </div>
      )}
      {isClient && delivery.status !== 'livree' && delivery.status !== 'annulee' && delivery.codeAttempts >= MAX_CODE_ATTEMPTS && (
        <div className="bg-red-50 border border-red-200 rounded-2xl p-4 mt-4 text-sm text-red-700">
          ⚠️ <b>{MAX_CODE_ATTEMPTS} codes incorrects ont été saisis</b> pour cette livraison : la saisie est bloquée
          côté livreur. Si le colis est bien arrivé, confirmez la réception ci-dessous ; sinon, l'administration
          peut clôturer la course manuellement après vérification.
        </div>
      )}

      {/* Confirmation de réception par le client (contournement du code) */}
      {isClient && ['acceptee', 'recuperee', 'en_route'].includes(delivery.status) && (
        <div className="bg-white border-2 border-green-600 rounded-2xl p-4 mt-4">
          <p className="text-sm text-neutral-600">
            Le colis est arrivé mais le code pose problème ? Vous pouvez clôturer la livraison vous-même :
          </p>
          <button
            onClick={() => void confirmReception()}
            disabled={confirming}
            className="w-full mt-2.5 bg-green-600 disabled:bg-neutral-300 text-white font-black py-3 rounded-xl"
          >
            {confirming ? 'Confirmation…' : '✅ Confirmer la réception'}
          </button>
        </div>
      )}

      {/* Livreur assigné — côté client */}
      {isClient && courier && showCourier && (
        <div className="bg-white border border-neutral-200 rounded-2xl p-4 mt-4 shadow-sm flex items-center gap-3">
          <div className="bg-brand-light rounded-full p-3">
            <Bike className="w-6 h-6 text-brand" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="font-black text-neutral-900 flex items-center gap-2">
              {courier.name}
              {courier.verified && <CheckCircle2 className="w-4 h-4 text-green-600" />}
            </div>
            <div className="text-xs text-neutral-500">{courier.plate} — {courier.zone}, {courier.city}</div>
            <div className="flex items-center gap-1.5 mt-0.5">
              <Stars value={courier.ratingAvg} size={13} />
              <span className="text-xs text-neutral-500">{courier.ratingAvg.toFixed(1)} ({courier.ratingCount} avis)</span>
            </div>
          </div>
          <a href={`tel:${courier.phone}`} className="bg-neutral-900 text-white rounded-full p-3" aria-label="Appeler le livreur">
            <Phone className="w-5 h-5" />
          </a>
        </div>
      )}

      {/* Traces de clôture particulière */}
      {delivery.status === 'livree' && delivery.closedByAdmin && (
        <p className="text-center text-xs text-neutral-500 mt-4 bg-neutral-100 rounded-xl px-3 py-2">
          Livraison clôturée manuellement par l’administration
          {delivery.adminCloseReason ? ` — motif : ${delivery.adminCloseReason}` : ''}.
        </p>
      )}
      {delivery.status === 'livree' && delivery.clientConfirmed && (
        <p className="text-center text-sm text-green-700 font-semibold mt-4">
          Réception confirmée par le client. ✅
        </p>
      )}

      {/* Preuve photo de la remise */}
      {delivery.deliveryProofUrl && (
        <div className="bg-white border border-neutral-200 rounded-2xl p-4 mt-4 shadow-sm">
          <div className="text-xs font-bold text-neutral-500 uppercase tracking-wide mb-2">
            Preuve de livraison — photo du colis remis
          </div>
          <img src={delivery.deliveryProofUrl} alt="Preuve de livraison" className="w-full rounded-xl object-cover max-h-64" />
        </div>
      )}

      {/* Signaler un problème — client et livreur (lot V4) */}
      {(isClient || isMyRun) && delivery.status !== 'annulee' && (
        <div className="mt-4">
          {reportSent ? (
            <p className="text-center text-sm text-green-700 font-semibold bg-green-50 border border-green-200 rounded-2xl px-3 py-3">
              ✅ Signalement envoyé à l’équipe SOUTRAMOTOR. Suivez son traitement dans Profil → Assistance.
            </p>
          ) : showReport ? (
            <div className="bg-white border-2 border-neutral-200 rounded-2xl p-4">
              <div className="font-black text-neutral-900 flex items-center gap-2">
                <Flag className="w-4 h-4 text-brand" /> Signaler un problème sur cette livraison
              </div>
              <select
                value={reportCategory}
                onChange={(e) => setReportCategory(e.target.value)}
                className="mt-3 w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 focus:border-brand text-sm bg-white"
              >
                {REPORT_CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>{c.label}</option>
                ))}
              </select>
              <textarea
                value={reportMessage}
                onChange={(e) => setReportMessage(e.target.value)}
                rows={3}
                placeholder="Décrivez le problème (que s’est-il passé ?)"
                className="mt-2.5 w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm bg-white"
              />
              {reportError && <p className="text-red-600 text-sm font-medium mt-2">{reportError}</p>}
              <div className="grid grid-cols-2 gap-2 mt-3">
                <button
                  onClick={() => setShowReport(false)}
                  className="py-2.5 rounded-xl border-2 border-neutral-200 font-bold text-sm text-neutral-600"
                >
                  Annuler
                </button>
                <button
                  onClick={() => void submitReport()}
                  disabled={reportSending}
                  className="py-2.5 rounded-xl bg-neutral-900 disabled:bg-neutral-300 text-white font-black text-sm"
                >
                  {reportSending ? 'Envoi…' : 'Envoyer'}
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setShowReport(true)}
              className="w-full py-3 rounded-2xl border-2 border-neutral-200 text-neutral-600 font-bold text-sm flex items-center justify-center gap-2"
            >
              <Flag className="w-4 h-4" /> Signaler un problème
            </button>
          )}
        </div>
      )}

      {/* Notation — côté client, après livraison */}
      {isClient && delivery.status === 'livree' && !alreadyRated && !rated && (
        <div className="bg-brand-light border border-brand/30 rounded-2xl p-4 mt-4">
          <div className="font-black text-neutral-900 mb-2">Comment s'est passée la livraison ?</div>
          <Stars value={stars} onRate={setStars} size={28} />
          <input
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="Un petit commentaire (optionnel)…"
            className="mt-3 w-full border-2 border-white rounded-xl px-3 py-2.5 outline-none text-sm font-medium focus:border-brand bg-white"
          />
          <button
            onClick={() => { store.rateDelivery(delivery.id, stars, comment); setRated(true); }}
            className="w-full mt-3 bg-brand text-white font-black py-2.5 rounded-xl"
          >
            Envoyer ma note
          </button>
        </div>
      )}
      {isClient && delivery.status === 'livree' && (alreadyRated || rated) && (
        <p className="text-center text-sm text-green-700 font-semibold mt-4">Merci ! Votre note a été enregistrée. ✅</p>
      )}

      {/* Annulation — côté client : résultat vérifié avant de revenir en
          arrière ; en cas d'échec (demande déjà acceptée entre-temps,
          connexion…), le message s'affiche et l'écran reste ouvert. */}
      {isClient && delivery.status === 'en_attente' && (
        <div className="mt-4">
          <button
            disabled={cancellingDemand}
            onClick={async () => {
              setCancelDemandError('');
              setCancellingDemand(true);
              const ok = await store.cancelDelivery(delivery.id);
              setCancellingDemand(false);
              if (ok) back();
              else {
                setCancelDemandError(
                  'L’annulation n’a pas abouti : la demande vient peut-être d’être acceptée par un livreur, ou la connexion a échoué. L’écran a été mis à jour.',
                );
              }
            }}
            className="w-full py-3 rounded-2xl border-2 border-red-200 text-red-600 font-bold text-sm disabled:opacity-50"
          >
            {cancellingDemand ? 'Annulation…' : 'Annuler cette demande'}
          </button>
          {cancelDemandError && (
            <p className="text-red-600 text-xs font-medium mt-2">{cancelDemandError}</p>
          )}
        </div>
      )}

      {/* Flux de course — côté livreur */}
      {isMyRun && (
        <div className="mt-4 space-y-3">
          <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
            <div className="flex items-center gap-2 text-sm text-neutral-600">
              <User className="w-4 h-4" />
              Client : <b className="text-neutral-900">{delivery.clientName}</b> — {delivery.clientPhone}
            </div>
            {/* Demande express (v10) : après acceptation, le livreur appelle
                le client et se rend au point de retrait (itinéraire). */}
            {delivery.status !== 'livree' && (
            <div className="grid grid-cols-2 gap-2 mt-3">
              <a
                href={`tel:${delivery.clientPhone}`}
                className="bg-green-600 text-white font-black py-2.5 rounded-xl flex items-center justify-center gap-2 text-sm"
              >
                <Phone className="w-4 h-4" /> Appeler le client
              </a>
              <a
                href={`https://www.google.com/maps/dir/?api=1&destination=${
                  delivery.status === 'acceptee'
                    ? `${delivery.pickup.lat},${delivery.pickup.lng}`
                    : `${delivery.dropoff.lat},${delivery.dropoff.lng}`
                }`}
                target="_blank"
                rel="noreferrer"
                className="bg-neutral-900 text-white font-black py-2.5 rounded-xl flex items-center justify-center gap-2 text-sm"
              >
                <Navigation className="w-4 h-4" /> {delivery.status === 'acceptee' ? 'Itinéraire retrait' : 'Itinéraire livraison'}
              </a>
            </div>
            )}
            {!isSubscriptionActive(subscriptionOf(state, currentProfile.id)) && delivery.status !== 'livree' && (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 mt-3">
                ⚠️ Votre abonnement n'est plus actif : vous pourrez terminer cette course, mais pas en accepter de nouvelle.
              </p>
            )}
          </div>

          {delivery.status === 'acceptee' && (
            <button
              onClick={() => store.advanceDelivery(delivery.id)}
              className="w-full bg-neutral-900 text-white font-black py-3.5 rounded-2xl"
            >
              📦 J'ai récupéré le colis
            </button>
          )}
          {delivery.status === 'recuperee' && (
            <button
              onClick={() => store.advanceDelivery(delivery.id)}
              className="w-full bg-brand text-white font-black py-3.5 rounded-2xl"
            >
              🏍️ Je suis en route vers le destinataire
            </button>
          )}
          {delivery.status === 'en_route' && (
            <div className="bg-white border-2 border-brand rounded-2xl p-4">
              <label className="text-xs font-bold text-neutral-500 uppercase tracking-wide">
                Code de confirmation du destinataire
              </label>
              <input
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
                inputMode="numeric"
                placeholder="• • • •"
                className="mt-2 w-full text-center text-3xl font-black tracking-[0.4em] border-2 border-neutral-200 rounded-xl py-3 outline-none focus:border-brand"
              />
              {delivery.codeAttempts > 0 && delivery.codeAttempts < MAX_CODE_ATTEMPTS && (
                <p className="text-xs text-amber-700 font-semibold mt-2">
                  Essais incorrects : {delivery.codeAttempts}/{MAX_CODE_ATTEMPTS} — la saisie se bloque à {MAX_CODE_ATTEMPTS}.
                </p>
              )}
              {codeError && <p className="text-red-600 text-sm font-medium mt-2">{codeError}</p>}
              <button
                onClick={() => void tryComplete()}
                disabled={code.length !== 4 || completing}
                className="w-full mt-3 bg-green-600 disabled:bg-neutral-300 text-white font-black py-3.5 rounded-2xl"
              >
                {completing ? 'Vérification du code…' : `Valider la livraison — ${formatPrice(delivery.price)} pour vous`}
              </button>
              {failReason === 'network' && (
                <button
                  onClick={() => void tryComplete()}
                  className="w-full mt-2 bg-neutral-900 text-white font-black py-3 rounded-xl flex items-center justify-center gap-2"
                >
                  <RefreshCw className="w-4 h-4" /> Réessayer
                </button>
              )}

              {/* Preuve photo du colis remis */}
              <div className="border-t border-neutral-100 mt-4 pt-3">
                {delivery.deliveryProofUrl ? (
                  <div>
                    <div className="text-xs font-bold text-neutral-500 uppercase tracking-wide mb-1.5">
                      Photo du colis remis ✓ (preuve)
                    </div>
                    <img src={delivery.deliveryProofUrl} alt="Colis remis" className="w-full rounded-xl object-cover max-h-52" />
                    <button onClick={() => proofRef.current?.click()} className="text-xs font-bold text-brand mt-1.5">
                      Remplacer la photo
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => proofRef.current?.click()}
                    className="w-full py-2.5 rounded-xl border-2 border-dashed border-neutral-300 text-neutral-500 text-sm font-bold flex items-center justify-center gap-2"
                  >
                    <Camera className="w-4 h-4" /> Ajouter une photo du colis remis (preuve)
                  </button>
                )}
                <input
                  ref={proofRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => e.target.files?.[0] && onProofFile(e.target.files[0])}
                />
              </div>

              {/* Problème avec le code : alerte le client + appel destinataire */}
              <div className="border-t border-neutral-100 mt-4 pt-3">
                {helpSent || delivery.codeHelpRequestedAt ? (
                  <div className="text-sm text-neutral-600">
                    <p className="font-bold text-neutral-800">Le client a été prévenu du problème. 📲</p>
                    <p className="mt-1">Appelez le destinataire pour vérifier le code avec lui :</p>
                    <a
                      href={`tel:${delivery.recipientPhone}`}
                      className="mt-2 bg-neutral-900 text-white font-black py-2.5 rounded-xl flex items-center justify-center gap-2"
                    >
                      <Phone className="w-4 h-4" /> {delivery.recipientName} — {delivery.recipientPhone}
                    </a>
                  </div>
                ) : (
                  <button
                    onClick={() => void reportProblem()}
                    className="w-full py-2.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-800 text-sm font-bold flex items-center justify-center gap-2"
                  >
                    <LifeBuoy className="w-4 h-4" /> Problème avec le code
                  </button>
                )}
              </div>
            </div>
          )}
          {delivery.status === 'livree' && (
            <div className="bg-green-50 border border-green-200 rounded-2xl p-4 text-center">
              <CheckCircle2 className="w-8 h-8 mx-auto text-green-600" />
              <p className="font-black text-green-800 mt-1">Livraison terminée — {formatPrice(delivery.price)} gagnés (100 % pour vous)</p>
            </div>
          )}

          {/* Annulation de la course par le livreur (lot V4) : comptée dans
              son profil, la demande repart en attente et prioritaire. */}
          {['acceptee', 'recuperee'].includes(delivery.status) && (
            <div>
              {cancelError && <p className="text-red-600 text-sm font-medium mb-2">{cancelError}</p>}
              <button
                onClick={() => void cancelRun()}
                disabled={cancelling}
                className="w-full py-3 rounded-2xl border-2 border-red-200 text-red-600 disabled:opacity-50 font-bold text-sm flex items-center justify-center gap-2"
              >
                <XCircle className="w-4 h-4" /> {cancelling ? 'Annulation…' : 'Annuler cette course'}
              </button>
              <p className="text-[11px] text-neutral-400 mt-1.5 text-center">
                À n’utiliser qu’en cas d’empêchement réel : l’annulation est comptée dans votre taux d’annulation.
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

import { useMemo, useRef, useState } from 'react';
import { ArrowLeft, Bike, Camera, CheckCircle2, KeyRound, LifeBuoy, Phone, RefreshCw, User } from 'lucide-react';
import { useStore, courierDisplayPosition, formatPrice, formatDateTime, isSubscriptionActive, subscriptionOf, MAX_CODE_ATTEMPTS } from '../store';
import type { Delivery } from '../types';
import { CITIES } from '../data';
import MapView from '../components/MapView';
import { AddressLine, Stars, StatusBadge } from '../components/ui';

export default function DeliveryDetail({ deliveryId, back }: { deliveryId: string; back: () => void }) {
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
      {delivery.status === 'en_route' && (
        <div className="mt-2">
          <div className="h-2 bg-neutral-100 rounded-full overflow-hidden">
            <div className="h-full bg-brand rounded-full transition-all" style={{ width: `${Math.round(delivery.progress * 100)}%` }} />
          </div>
          <p className="text-[11px] text-neutral-500 mt-1">
            Livreur en route — position GPS suivie en temps réel : {Math.round(delivery.progress * 100)} %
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

      {/* Annulation — côté client */}
      {isClient && delivery.status === 'en_attente' && (
        <button
          onClick={() => { store.cancelDelivery(delivery.id); back(); }}
          className="w-full mt-4 py-3 rounded-2xl border-2 border-red-200 text-red-600 font-bold text-sm"
        >
          Annuler cette demande
        </button>
      )}

      {/* Flux de course — côté livreur */}
      {isMyRun && (
        <div className="mt-4 space-y-3">
          <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
            <div className="flex items-center gap-2 text-sm text-neutral-600">
              <User className="w-4 h-4" />
              Client : <b className="text-neutral-900">{delivery.clientName}</b> — {delivery.clientPhone}
            </div>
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
        </div>
      )}
    </div>
  );
}

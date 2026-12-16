import { useEffect, useRef, useState } from 'react';
import { Bike, CheckCircle2, MapPin, Package, RefreshCw, XCircle } from 'lucide-react';
import { requireSupabase } from '../lib/supabase';
import { formatDateTime, isPositionStale, positionAgeLabel } from '../store';
import type { DeliveryStatus, LatLng } from '../types';
import { STATUS_LABELS } from '../types';
import MapView from '../components/MapView';
import EtaEstimate from '../components/EtaEstimate';
import { AddressLine, DeliveryProgressStepper, Logo, StatusBadge, withTimeout } from '../components/ui';

// ─── Page publique de suivi partageable (lot V4) ─────────────────────────────
// URL : /suivi/<token> — accessible SANS compte. Les données viennent de la
// fonction RPC get_public_tracking (migration V4) qui ne renvoie que le
// statut, les adresses, le prénom du livreur et sa position GPS pour CETTE
// livraison. Aucune donnée privée n'est exposée. La position est rafraîchie
// par interrogation régulière (les anonymes n'ont pas accès au temps réel).

interface TrackingData {
  found: boolean;
  status?: DeliveryStatus;
  city?: string;
  pickup_label?: string;
  dropoff_label?: string;
  pickup_lat?: number;
  pickup_lng?: number;
  dropoff_lat?: number;
  dropoff_lng?: number;
  priority?: boolean;
  courier_first_name?: string | null;
  courier_lat?: number | null;
  courier_lng?: number | null;
  position_updated_at?: string | null;
  created_at?: string;
  delivered_at?: string | null;
  /** Le serveur peut signaler lui-même l’expiration du lien. */
  expired?: boolean;
}

const STEPS: { key: DeliveryStatus; label: string }[] = [
  { key: 'en_attente', label: 'Demande publiée' },
  { key: 'acceptee', label: 'Livreur assigné' },
  { key: 'recuperee', label: 'Colis récupéré' },
  { key: 'en_route', label: 'En route' },
  { key: 'livree', label: 'Livrée' },
];

function stepIndex(status: DeliveryStatus): number {
  return STEPS.findIndex((s) => s.key === status);
}
const KNOWN_STATUSES = ['en_attente', 'acceptee', 'recuperee', 'en_route', 'a_restituer', 'livree', 'annulee'];

export default function PublicTracking({ token }: { token: string }) {
  const [data, setData] = useState<TrackingData | null>(null);
  const [error, setError] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [retrying, setRetrying] = useState(false);
  const timerRef = useRef<number | null>(null);
  const loadRef = useRef<(() => Promise<void>) | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const seq = ++seqRef.current;
      try {
        const sb = requireSupabase();
        // RPC publique uniquement : statut, adresses, prénom du livreur et
        // position pendant la course. Jamais de téléphone, jamais de code.
        const { data: result, error: rpcError } = await withTimeout(
          Promise.resolve(sb.rpc('get_public_tracking', { p_token: token })),
          12_000,
        );
        if (cancelled || seq !== seqRef.current) return;
        if (rpcError) {
          setError(true);
          return;
        }
        setData(result as TrackingData);
        setError(false);
        setUpdatedAt(new Date());
      } catch {
        if (!cancelled && seq === seqRef.current) setError(true);
      }
    };
    loadRef.current = load;
    void load();
    // Rafraîchissement automatique tant que la livraison n'est pas terminée.
    timerRef.current = window.setInterval(() => {
      setData((current) => {
        if (current?.status === 'livree' || current?.status === 'annulee') {
          if (timerRef.current) window.clearInterval(timerRef.current);
          return current;
        }
        void load();
        return current;
      });
    }, 10000);
    return () => {
      cancelled = true;
      if (timerRef.current) window.clearInterval(timerRef.current);
    };
  }, [token]);

  const shell = (children: React.ReactNode) => (
    <div className="min-h-screen bg-canvas">
      <div className="max-w-md mx-auto bg-canvas min-h-screen shadow-xl flex flex-col">
        <header className="bg-ink px-4 py-3.5 sticky top-0 z-40">
          <Logo light />
        </header>
        <main className="flex-1 px-4 py-4">{children}</main>
        <footer className="px-4 pb-6">
          <a
            href="/"
            className="flex items-center justify-between w-full bg-brand hover:bg-brand-dark text-white font-bold p-1.5 pr-4 rounded-full shadow-sm transition"
          >
            <span className="w-9 h-9 rounded-full bg-white text-brand flex items-center justify-center shrink-0 font-black">📲</span>
            <span>Ouvrir l’application SOUTRAMOTOR</span>
            <span className="text-sm font-bold">→</span>
          </a>
          <p className="text-center text-[11px] text-neutral-400 mt-3">
            Livraison moto à Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo et Daloa — 0 % de commission pour les livreurs.
          </p>
        </footer>
      </div>
    </div>
  );

  if (error && !data) {
    return shell(
      <div className="bg-white border border-neutral-200/80 rounded-3xl text-center py-12 px-6 shadow-card">
        <RefreshCw className="w-10 h-10 mx-auto text-neutral-300" />
        <p className="mt-3 text-sm text-neutral-500">
          Le suivi est momentanément indisponible (connexion). Vérifie ton internet puis réessaie.
        </p>
        <button
          onClick={async () => {
            if (retrying) return;
            setRetrying(true);
            try { await loadRef.current?.(); } finally { setRetrying(false); }
          }}
          disabled={retrying}
          className="mt-4 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-bold px-6 py-3 rounded-full inline-flex items-center gap-2 transition"
        >
          <RefreshCw className={`w-4 h-4 ${retrying ? 'animate-spin' : ''}`} />
          {retrying ? 'Nouvelle tentative…' : 'Réessayer'}
        </button>
      </div>,
    );
  }

  if (!data) {
    return shell(
      <div className="bg-white border border-neutral-200/80 rounded-3xl text-center py-12 px-6 shadow-card">
        <p className="text-neutral-500 text-sm font-semibold animate-pulse">Chargement du suivi…</p>
      </div>,
    );
  }

  if (!data.found || !data.status) {
    return shell(
      <div className="bg-white border border-neutral-200/80 rounded-3xl text-center py-12 px-6 shadow-card">
        <XCircle className="w-10 h-10 mx-auto text-neutral-300" />
        <h1 className="font-display font-extrabold text-ink mt-3">Lien de suivi introuvable</h1>
        <p className="mt-2 text-sm text-neutral-500">
          Ce lien de suivi n’existe pas ou n’est plus valable. Vérifie le lien reçu, ou demande à
          l’expéditeur de te le renvoyer.
        </p>
      </div>,
    );
  }

  const status = data.status;
  // Le lien public expire 24 h après la livraison : passé ce délai, on
  // n’affiche plus ni adresses ni position, seulement l’explication.
  const deliveredMs = data.delivered_at ? new Date(data.delivered_at).getTime() : null;
  const trackingExpired =
    data.expired === true ||
    (status === 'livree' && deliveredMs !== null && Date.now() - deliveredMs > 24 * 3600_000);
  if (trackingExpired) {
    return shell(
      <div className="bg-white border border-neutral-200/80 rounded-3xl text-center py-12 px-6 shadow-card">
        <CheckCircle2 className="w-10 h-10 mx-auto text-emerald-500" />
        <h1 className="font-display font-extrabold text-ink mt-3">Livraison terminée — suivi expiré</h1>
        <p className="mt-2 text-sm text-neutral-500 leading-relaxed">
          Ce colis a été livré{data.delivered_at ? ` le ${formatDateTime(data.delivered_at)}` : ''}.
          Pour protéger la vie privée du client et du livreur, ce lien de suivi n’affiche plus
          les adresses ni la position 24 heures après la livraison.
        </p>
      </div>,
    );
  }
  const validPoint = (lat?: number | null, lng?: number | null): LatLng | null =>
    typeof lat === 'number' && typeof lng === 'number' &&
    Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)
      ? { lat, lng }
      : null;
  const pickup = validPoint(data.pickup_lat, data.pickup_lng);
  const dropoff = validPoint(data.dropoff_lat, data.dropoff_lng);
  const courierPos: LatLng | null = validPoint(data.courier_lat, data.courier_lng);
  const showCourier = courierPos !== null && (['acceptee', 'recuperee', 'en_route'].includes(status) || status === 'a_restituer');
  const positionStale = isPositionStale(data.position_updated_at);
  const currentStep = stepIndex(status);
  const knownStatus = KNOWN_STATUSES.includes(status as string);

  return shell(
    <div>
      {/* Carte en haut façon Screen 3 */}
      {status !== 'annulee' && pickup && dropoff && (
        <div className="mb-4">
          <div className="rounded-3xl overflow-hidden shadow-card border border-neutral-200/80 bg-white">
            <MapView
              center={pickup}
              zoom={13}
              markers={[
                { id: 'p', pos: pickup, kind: 'pickup', label: `Retrait : ${data.pickup_label ?? ''}` },
                { id: 'd', pos: dropoff, kind: 'dropoff', label: `Livraison : ${data.dropoff_label ?? ''}` },
                ...(showCourier && courierPos
                  ? [{
                      id: 'c', pos: courierPos, kind: 'courier' as const,
                      label: `Livreur${data.courier_first_name ? ` : ${data.courier_first_name}` : ''}`,
                      ageLabel: data.position_updated_at ? positionAgeLabel(data.position_updated_at) : undefined,
                      stale: positionStale,
                    }]
                  : []),
              ]}
              route={[pickup, dropoff]}
              fitRoute
              height={280}
            />
          </div>
        </div>
      )}

      {/* Feuille blanche principale */}
      <div className={`bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card ${status !== 'annulee' && pickup && dropoff ? '-mt-7 relative z-20' : ''}`}>
        <div className="flex items-center justify-between gap-2">
          <div>
            <h1 className="font-display font-extrabold text-xl text-ink">Suivi de livraison</h1>
            <p className="text-xs text-neutral-500">
              {data.city} — demande du {formatDateTime(data.created_at ?? null)}
            </p>
          </div>
          <StatusBadge status={status} />
        </div>

        {status !== 'annulee' && status !== 'a_restituer' && knownStatus && (
          <div className="mt-3.5 bg-peach/70 border border-peach-border rounded-2xl p-3">
            <DeliveryProgressStepper status={status} />
          </div>
        )}

        <div className="relative pl-0.5 space-y-4 mt-4 pt-3 border-t border-neutral-100">
          <span className="absolute left-3.5 top-7 bottom-7 w-px border-l-2 border-dashed border-neutral-200" aria-hidden="true" />
          <AddressLine icon="pickup" label={data.pickup_label ?? ''} sub="Point de retrait" />
          <AddressLine icon="dropoff" label={data.dropoff_label ?? ''} sub="Point de livraison" />
        </div>
      </div>

      {status !== 'annulee' && pickup && dropoff && (
        <div className="mt-2.5">
          <p className="text-[11px] text-neutral-400 px-1 flex items-center gap-1">
            <RefreshCw className="w-3 h-3 shrink-0" />
            <span>
              {showCourier
                ? positionStale
                  ? `Dernière position connue du livreur : ${positionAgeLabel(data.position_updated_at)} — il ne transmet plus sa position pour le moment.`
                  : `Position GPS du livreur en direct (dernière transmission : ${positionAgeLabel(data.position_updated_at)}).`
                : 'La position du livreur apparaîtra ici quand un livreur aura accepté et partagera son GPS.'}
              {updatedAt ? ` Page actualisée à ${updatedAt.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}.` : ''}
            </span>
          </p>
          {status === 'acceptee' && (
            <EtaEstimate
              courierPos={courierPos}
              positionUpdatedAt={data.position_updated_at}
              target={pickup}
              label="Le livreur arrive"
            />
          )}
          {(status === 'recuperee' || status === 'en_route') && (
            <EtaEstimate
              courierPos={courierPos}
              positionUpdatedAt={data.position_updated_at}
              target={dropoff}
              label="Livraison"
            />
          )}
        </div>
      )}

      {error && (
        <p className="text-xs font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded-2xl px-3.5 py-2.5 mt-3">
          La dernière actualisation a échoué (connexion) : les informations ci-dessous datent de la
          précédente mise à jour.
        </p>
      )}
      {!knownStatus && (
        <div className="bg-amber-50 border border-amber-300 rounded-3xl p-4 mt-3">
          <p className="text-sm font-black text-amber-900">Statut ancien ou inconnu : « {String(status)} »</p>
          <p className="text-xs text-amber-800 mt-1 leading-relaxed">
            Cette livraison vient peut-être d’une ancienne version. Aucune étape n’est inventée :
            actualisez la page ou demandez à l’expéditeur de vérifier dans l’application.
          </p>
        </div>
      )}
      {status === 'a_restituer' && (
        <div className="bg-red-50 border border-red-300 rounded-3xl p-4 mt-3">
          <p className="text-sm font-black text-red-800">Restitution du colis en cours</p>
          <p className="text-xs text-red-700 mt-1 leading-relaxed">
            Un problème a été signalé après la récupération du colis. Le livreur le garde en
            sécurité et l’administration coordonne sa restitution. Ce n’est pas une nouvelle
            recherche de livreur.
          </p>
        </div>
      )}
      {data.priority && status === 'en_attente' && (
        <p className="text-xs font-bold text-brand-dark bg-peach border border-peach-border rounded-2xl px-3.5 py-2.5 mt-3">
          ⚡ Livraison prioritaire : cette demande est proposée en premier aux livreurs.
        </p>
      )}

      {/* Étapes détaillées */}
      {!knownStatus || status === 'a_restituer' ? null : status === 'annulee' ? (
        <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 mt-3.5 text-center shadow-card">
          <XCircle className="w-8 h-8 mx-auto text-neutral-400" />
          <p className="font-bold text-neutral-700 mt-1">Cette demande a été annulée</p>
        </div>
      ) : (
        <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 mt-3.5 shadow-card">
          {STEPS.map((step, i) => {
            const done = status === 'livree' ? true : i < currentStep;
            const current = i === currentStep && status !== 'livree';
            return (
              <div key={step.key} className="flex items-start gap-3">
                <div className="flex flex-col items-center">
                  <span
                    className={`w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-black ${
                      done || (status === 'livree' && i === STEPS.length - 1)
                        ? 'bg-emerald-600 text-white'
                        : current
                          ? 'bg-brand text-white'
                          : 'bg-neutral-200 text-neutral-500'
                    }`}
                  >
                    {done || (status === 'livree' && i === STEPS.length - 1) ? '✓' : i + 1}
                  </span>
                  {i < STEPS.length - 1 && (
                    <span className={`w-0.5 h-5 ${i < currentStep || status === 'livree' ? 'bg-emerald-400' : 'bg-neutral-200'}`} />
                  )}
                </div>
                <span
                  className={`text-sm pt-0.5 ${
                    current ? 'font-extrabold text-ink' : done ? 'font-semibold text-neutral-700' : 'text-neutral-400'
                  }`}
                >
                  {step.label}
                  {current && status === 'en_attente' ? ' — recherche d’un livreur…' : ''}
                </span>
              </div>
            );
          })}
          {status === 'livree' && (
            <p className="text-sm text-emerald-700 font-semibold mt-2 flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4" /> Colis livré le {formatDateTime(data.delivered_at ?? null)}.
            </p>
          )}
        </div>
      )}

      {/* Livreur */}
      {data.courier_first_name && (['acceptee', 'recuperee', 'en_route', 'livree'].includes(status) || status === 'a_restituer') && (
        <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 mt-3.5 shadow-card flex items-center gap-3">
          <div className="bg-peach border border-peach-border rounded-full p-3 shrink-0">
            <Bike className="w-6 h-6 text-brand" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-display font-extrabold text-ink">{data.courier_first_name}</div>
            <div className="text-xs text-neutral-500 flex items-center gap-1">
              <Package className="w-3.5 h-3.5 shrink-0" /> Ton livreur SOUTRAMOTOR — statut : {STATUS_LABELS[status] ?? String(status)}
            </div>
          </div>
          {showCourier && (positionStale ? (
            <span className="ml-auto flex items-center gap-1 text-[11px] font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-2.5 py-1 shrink-0">
              <MapPin className="w-3 h-3" /> Dernière position {positionAgeLabel(data.position_updated_at)}
            </span>
          ) : (
            <span className="ml-auto flex items-center gap-1 text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-2.5 py-1 shrink-0">
              <MapPin className="w-3 h-3" /> En direct ({positionAgeLabel(data.position_updated_at)})
            </span>
          ))}
        </div>
      )}
    </div>,
  );
}

import { useEffect, useRef, useState } from 'react';
import { etaMinutes, haversineKm, roadRoute, trafficCoefficient, FALLBACK_URBAN_SPEED_KMH } from '../lib/geo';
import { withTimeout } from './ui';
import { isPositionStale, positionAgeLabel } from '../store';
import type { LatLng } from '../types';

// ─── Temps estimé d'arrivée, affiché au client ─────────────────────────────
// Estimation honnête (voir geo.ts) : durée routière OSRM depuis la position
// GPS RÉELLE du livreur jusqu'à sa cible, × coefficient d'heure de pointe
// d'Abidjan. Jamais présenté comme du trafic en temps réel.
// Si la position est absente ou périmée (> ~2 min), AUCUN temps n'est
// affiché : on dit honnêtement que le livreur ne transmet plus sa position.
// Recalcul throttlé : seulement si le livreur a bougé de plus de 100 m,
// si la cible a changé, ou toutes les 30 s — pour ne pas marteler OSRM.

interface Props {
  /** Position GPS réelle du livreur, ou null si jamais reçue. */
  courierPos: LatLng | null;
  positionUpdatedAt: string | null | undefined;
  positionAccuracyM?: number | null;
  /** Cible : point de retrait (acceptee) ou destination (en_route). */
  target: LatLng;
  /** Début de phrase, ex. « Le livreur arrive » ou « Livraison ». */
  label: string;
  /** Afficher le message honnête quand le GPS est absent/périmé. */
  showStaleMessage?: boolean;
  /** Remonter l'itinéraire calculé (tracé + distance) au parent, pour la carte. */
  onRoute?: (info: { minutes: number; distanceKm: number; geometry?: LatLng[] } | null) => void;
  /** Afficher aussi la distance restante. */
  showDistance?: boolean;
}

interface EtaState {
  minutes: number;
  distanceKm?: number;
  peak: boolean;
  /** Vrai si le service d’itinéraire n’a pas répondu : estimation grossière. */
  rough?: boolean;
}

export default function EtaEstimate({
  courierPos,
  positionUpdatedAt,
  positionAccuracyM,
  target,
  label,
  showStaleMessage = false,
  onRoute,
  showDistance = true,
}: Props) {
  const onRouteRef = useRef(onRoute);
  onRouteRef.current = onRoute;
  const [eta, setEta] = useState<EtaState | null>(null);
  const [tick, setTick] = useState(0);
  const lastCalcRef = useRef<{ pos: LatLng; targetKey: string; at: number } | null>(null);

  // Réévalue la fraîcheur GPS toutes les 15 s : si la position devient
  // périmée, l'ETA disparaît au lieu de rester affiché à tort.
  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), 15_000);
    return () => window.clearInterval(id);
  }, []);

  const stale = !courierPos || isPositionStale(positionUpdatedAt);
  const targetKey = `${target.lat},${target.lng}`;
  const posKey = courierPos ? `${courierPos.lat},${courierPos.lng}` : '';

  useEffect(() => {
    if (stale || !courierPos) {
      setEta(null);
      lastCalcRef.current = null;
      onRouteRef.current?.(null);
      return;
    }
    const last = lastCalcRef.current;
    const now = Date.now();
    if (
      last &&
      last.targetKey === targetKey &&
      haversineKm(last.pos, courierPos) < 0.1 &&
      now - last.at < 30_000
    ) {
      return; // throttle : pas de nouvel appel OSRM
    }
    lastCalcRef.current = { pos: courierPos, targetKey, at: now };
    let cancelled = false;
    // Pendant le recalcul (≤ 8 s), l’ancienne estimation reste affichée :
    // elle est étiquetée « environ » et disparaît dès que le GPS devient périmé.
    // Timeout dur : si le service d’itinéraire ne répond pas en 8 s, on
    // affiche une estimation grossière étiquetée comme telle, pas un blocage.
    void withTimeout(roadRoute(courierPos, target), 8_000)
      .then((route) => {
        if (cancelled) return;
        const minutes = etaMinutes(route);
        setEta({
          minutes,
          distanceKm: route.distanceKm,
          peak: trafficCoefficient() > 1,
          rough: route.source === 'estimation',
        });
        onRouteRef.current?.({ minutes, distanceKm: route.distanceKm, geometry: route.geometry });
      })
      .catch(() => {
        if (cancelled) return;
        const km = haversineKm(courierPos, target) * 1.35;
        const minutes = Math.max(1, Math.round(((km / FALLBACK_URBAN_SPEED_KMH) * 60) * trafficCoefficient()));
        setEta({
          minutes,
          distanceKm: km,
          peak: trafficCoefficient() > 1,
          rough: true,
        });
        onRouteRef.current?.({ minutes, distanceKm: km });
      });
    return () => {
      cancelled = true;
    };
    // posKey/targetKey résument les coordonnées ; stale couvre la fraîcheur.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [posKey, targetKey, stale, tick]);

  if (stale) {
    if (!showStaleMessage) return null;
    return (
      <p className="text-[11px] text-neutral-500 mt-2">
        {!courierPos
          ? 'Position GPS du livreur pas encore reçue — le temps d’arrivée s’affichera dès la première transmission.'
          : `Dernière position du livreur : ${positionAgeLabel(positionUpdatedAt)} — il ne transmet plus sa position pour le moment, temps d’arrivée non affiché.`}
      </p>
    );
  }

  if (!eta) return null;

  return (
    <div className="mt-2.5 bg-peach border border-peach-border rounded-2xl px-4 py-3">
      <p className="text-sm font-extrabold text-ink tabular-nums">
        🏍️ {label} dans environ {eta.minutes} min
        {showDistance && eta.distanceKm ? ' · ' + eta.distanceKm.toFixed(1) + ' km' : ''}
      </p>
      <p className="text-[11px] text-neutral-600 mt-0.5 leading-relaxed">
        {eta.rough
          ? 'Estimation approximative (service d’itinéraire injoignable) d’après la position GPS du livreur'
          : 'Estimation d’après la position GPS du livreur et le trajet routier'}
        {eta.peak ? ', heure de pointe prise en compte' : ''} — ce n’est pas du
        trafic en temps réel, le temps réel peut varier.
        {' '}Position : {positionAgeLabel(positionUpdatedAt)}
        {positionAccuracyM !== null && positionAccuracyM !== undefined
          ? `, précision ±${positionAccuracyM} m.`
          : ', précision GPS inconnue.'}
      </p>
    </div>
  );
}

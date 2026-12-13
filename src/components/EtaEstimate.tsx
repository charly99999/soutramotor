import { useEffect, useRef, useState } from 'react';
import { etaMinutes, haversineKm, roadRoute, trafficCoefficient } from '../lib/geo';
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
  /** Cible : point de retrait (acceptee) ou destination (en_route). */
  target: LatLng;
  /** Début de phrase, ex. « Le livreur arrive » ou « Livraison ». */
  label: string;
  /** Afficher le message honnête quand le GPS est absent/périmé. */
  showStaleMessage?: boolean;
}

interface EtaState {
  minutes: number;
  peak: boolean;
}

export default function EtaEstimate({
  courierPos,
  positionUpdatedAt,
  target,
  label,
  showStaleMessage = false,
}: Props) {
  const [eta, setEta] = useState<EtaState | null>(null);
  const [, setTick] = useState(0);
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
    void roadRoute(courierPos, target).then((route) => {
      if (cancelled) return;
      setEta({
        minutes: etaMinutes(route),
        peak: trafficCoefficient() > 1,
      });
    });
    return () => {
      cancelled = true;
    };
    // posKey/targetKey résument les coordonnées ; stale couvre la fraîcheur.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [posKey, targetKey, stale]);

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
    <div className="mt-2 bg-brand-light border border-brand/30 rounded-xl px-3 py-2.5">
      <p className="text-sm font-black text-neutral-900">
        🏍️ {label} dans environ {eta.minutes} min
      </p>
      <p className="text-[11px] text-neutral-500 mt-0.5">
        Estimation d’après la position GPS du livreur et le trajet routier
        {eta.peak ? ', heure de pointe prise en compte' : ''} — ce n’est pas du
        trafic en temps réel, le temps réel peut varier.
      </p>
    </div>
  );
}

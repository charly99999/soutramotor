// ─── SOUTRAMOTOR — Dispatch « comme Yango, en mieux » (logique pure) ───────
// Miroir testable de supabase/migration_dispatch_yango.sql. Le serveur reste
// l'autorité (offres, vagues, acceptation) ; ce module ne sert qu'à afficher
// les mêmes prix / ordres de points / estimations de détour que le SQL, sans
// jamais inventer un chiffre différent.
//
// RÈGLES (identiques côté SQL) :
//   • Vitesses : 'standard' et 'urgent'.
//   • Prix standard = max(800, plafond50(600 + 90 × km_route_estimée)).
//     Prix urgent   = max(1200, plafond50(standard × 1,5)).
//     Ici `distanceKm` est la distance ROUTIÈRE estimée (OSRM ; repli
//     prix haversine × 1,35 dans geo.ts). Le plancher serveur, lui, est
//     haversine × 1,0 et le serveur REJETTE tout prix sous ce plancher.
//     100 % pour le livreur.
//   • Vagues d'offres : vague 1 = 3 livreurs, vague 2 = 5 suivants,
//     vague 3 = 10 suivants, ensuite liste ouverte (dispatch_open).
//   • Une offre expire après 30 s. Refuser ou laisser expirer est GRATUIT :
//     aucune pénalité, aucun compteur punitif.
//   • Multi-courses : 2 courses actives maximum, et seulement en standard
//     des deux côtés. Une course urgente est toujours SOLO (si la nouvelle
//     OU une course active est urgente, il faut 0 course active).
//   • Détour (1 active standard + 1 nouvelle standard) : on énumère tous
//     les ordres de points restants en respectant retrait avant livraison
//     pour chaque course, départ = position fraîche du livreur (sinon le
//     retrait de la course active). Distances de détour haversine × 1,25
//     à 25 km/h (estimation de détour uniquement : ni plancher prix ×1,0,
//     ni repli prix ×1,35).
//     Pour chaque course, le retard d'arrivée estimé par rapport à son
//     trajet direct (depuis le même départ) doit être ≤ 15 min OU ≤ 30 %
//     de la durée directe. On retient l'ordre qui minimise le pire retard
//     normalisé : retard / max(15 min, 30 % du direct).

import type { DeliverySpeed, LatLng } from '../types';

/** Alias local du type de vitesse du modèle (types.ts). */
export type Speed = DeliverySpeed;

/** Durée de vie d'une offre, en secondes. Refus/expiration gratuits. */
export const OFFER_TTL_S = 30;

/** Nombre maximum de courses actives simultanées par livreur. */
export const MAX_ACTIVE = 2;

/** Tailles des vagues 1, 2, 3 (ensuite : liste ouverte). */
export const WAVE_SIZES: readonly number[] = [3, 5, 10];

/** Une position GPS est « fraîche » pendant 5 minutes (tri des offres). */
export const FRESH_POSITION_MS = 5 * 60_000;

/** Majoration haversine → route estimée pour les DÉTOURS uniquement
 *  (plancher prix serveur = ×1,0 avec rejet en dessous ; repli prix = ×1,35). */
export const ROAD_FACTOR = 1.25;

/** Vitesse moyenne prudente d'une moto en ville, pour les estimations. */
export const URBAN_SPEED_KMH = 25;

/** Détour maximal accepté, en minutes (ou 30 % du trajet direct). */
export const MAX_DETOUR_MIN = 15;
export const MAX_DETOUR_RATIO = 0.3;

export const STANDARD_MIN_PRICE = 800;
export const URGENT_MIN_PRICE = 1200;

function ceil50(x: number): number {
  return Math.ceil(x / 50) * 50;
}

/**
 * Prix officiel pour une distance routière estimée (km) et une vitesse.
 * standard = max(800, plafond50(600 + 90 × km))
 * urgent   = max(1200, plafond50(standard × 1,5))
 * 100 % du prix revient au livreur (0 % de commission), les deux vitesses.
 */
export function priceForSpeed(distanceKm: number, speed: DeliverySpeed): number {
  const km = Number.isFinite(distanceKm) && distanceKm > 0 ? distanceKm : 0;
  const standard = Math.max(STANDARD_MIN_PRICE, ceil50(600 + 90 * km));
  if (speed !== 'urgent') return standard;
  return Math.max(URGENT_MIN_PRICE, ceil50(standard * 1.5));
}

/**
 * Taille d'une vague d'offres (1 → 3, 2 → 5, 3 → 10).
 * 0 pour toute autre vague : après la vague 3, la demande passe en liste
 * ouverte (dispatch_open), il n'y a plus de vague numérotée.
 */
export function waveSize(wave: number): number {
  return WAVE_SIZES[wave - 1] ?? 0;
}

/** Distance à vol d'oiseau en km (même formule que geo.haversineKm / SQL). */
export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const la1 = (a.lat * Math.PI) / 180;
  const la2 = (b.lat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Durée estimée d'un trajet direct a → b, en minutes (détour : haversine × 1,25 à 25 km/h). */
export function legMinutes(a: LatLng, b: LatLng): number {
  return ((haversineKm(a, b) * ROAD_FACTOR) / URBAN_SPEED_KMH) * 60;
}

// ─── Ordre des points ───────────────────────────────────────────────────────

export interface DispatchStop {
  /** Identifiant stable du point (ex. `${deliveryId}:pickup`). */
  id: string;
  /** Course à laquelle appartient le point. */
  courseId: string;
  kind: 'pickup' | 'dropoff';
  point: LatLng;
}

interface ScoredOrder {
  order: DispatchStop[];
  /** Pire retard normalisé : retard / max(15, 30 % du direct), par course. */
  worstRatio: number;
  /** Durée totale de l'ordre, en minutes (départage). */
  totalMinutes: number;
  /** Minute d'arrivée estimée à la livraison de chaque course. */
  arrivalByCourse: Map<string, number>;
  /** Durée directe (départ → points de la course dans l'ordre) par course. */
  directByCourse: Map<string, number>;
}

function directMinutes(start: LatLng, stops: DispatchStop[]): Map<string, number> {
  const byCourse = new Map<string, DispatchStop[]>();
  for (const s of stops) {
    const list = byCourse.get(s.courseId) ?? [];
    list.push(s);
    byCourse.set(s.courseId, list);
  }
  const direct = new Map<string, number>();
  for (const [courseId, list] of byCourse) {
    // Retrait avant livraison, quel que soit l'ordre d'entrée.
    const ordered = [...list].sort((x, y) =>
      x.kind === y.kind ? 0 : x.kind === 'pickup' ? -1 : 1,
    );
    let minutes = 0;
    let from = start;
    for (const s of ordered) {
      minutes += legMinutes(from, s.point);
      from = s.point;
    }
    direct.set(courseId, minutes);
  }
  return direct;
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([items[i], ...tail]);
  }
  return out;
}

function respectsPrecedence(order: DispatchStop[]): boolean {
  const coursesWithPickup = new Set<string>();
  for (const s of order) {
    if (s.kind === 'pickup') coursesWithPickup.add(s.courseId);
  }
  const seenPickup = new Set<string>();
  for (const s of order) {
    if (s.kind === 'pickup') seenPickup.add(s.courseId);
    // Une livraison sans retrait dans la liste = colis déjà récupéré : OK.
    // Avec retrait dans la liste, il doit venir avant.
    else if (coursesWithPickup.has(s.courseId) && !seenPickup.has(s.courseId)) return false;
  }
  return true;
}

function bestOrder(start: LatLng, stops: DispatchStop[]): ScoredOrder {
  const directByCourse = directMinutes(start, stops);
  let best: ScoredOrder | null = null;
  for (const order of permutations(stops)) {
    if (!respectsPrecedence(order)) continue;
    let minutes = 0;
    let from = start;
    const arrivalByCourse = new Map<string, number>();
    for (const s of order) {
      minutes += legMinutes(from, s.point);
      from = s.point;
      if (s.kind === 'dropoff') arrivalByCourse.set(s.courseId, minutes);
    }
    let worstRatio = 0;
    for (const [courseId, arrival] of arrivalByCourse) {
      const direct = directByCourse.get(courseId) ?? arrival;
      const delay = arrival - direct;
      const allowance = Math.max(MAX_DETOUR_MIN, MAX_DETOUR_RATIO * direct);
      worstRatio = Math.max(worstRatio, delay / allowance);
    }
    if (
      best === null ||
      worstRatio < best.worstRatio - 1e-9 ||
      (Math.abs(worstRatio - best.worstRatio) <= 1e-9 && minutes < best.totalMinutes)
    ) {
      best = { order, worstRatio, totalMinutes: minutes, arrivalByCourse, directByCourse };
    }
  }
  // stops vide : ordre vide, aucun retard.
  return (
    best ?? {
      order: [],
      worstRatio: 0,
      totalMinutes: 0,
      arrivalByCourse: new Map(),
      directByCourse,
    }
  );
}

/**
 * Meilleur ordre des points restants depuis `start`, en respectant retrait
 * avant livraison pour chaque course. « Meilleur » = minimise le pire retard
 * d'arrivée normalisé (retard / max(15 min, 30 % du trajet direct de la
 * course)), départagé par la durée totale. Même critère que le SQL.
 */
export function routeOrder(start: LatLng, stops: DispatchStop[]): DispatchStop[] {
  return bestOrder(start, stops).order;
}

// ─── Estimation de détour (multi-courses) ───────────────────────────────────

export interface DetourCourse {
  /** Point de retrait restant, ou null si le colis est déjà récupéré. */
  pickup: LatLng | null;
  dropoff: LatLng;
}

export interface DetourEstimate {
  /** true si chaque course passe le critère (≤ 15 min ou ≤ 30 % de retard). */
  compatible: boolean;
  /** Retard d'arrivée estimé de la course active, en minutes (≥ 0). */
  delayActiveMin: number;
  /** Retard d'arrivée estimé de la nouvelle course, en minutes (≥ 0). */
  delayNewMin: number;
  /** Le pire des deux retards, en minutes. */
  worstDelayMin: number;
  /** Durée directe estimée de la course active depuis le départ. */
  directActiveMin: number;
  /** Durée directe estimée de la nouvelle course depuis le départ. */
  directNewMin: number;
  /** Ordre des points retenu (retraits avant livraisons). */
  order: DispatchStop[];
}

/**
 * Estime le détour si le livreur prend `candidate` en plus de `active`.
 * `start` = position fraîche du livreur, sinon le retrait de la course
 * active (même repli que le SQL). Ne décide pas de l'urgent/max : voir
 * canTakeAnother / le garde SQL courier_can_take_delivery.
 */
export function estimateDetour(args: {
  start: LatLng;
  active: DetourCourse;
  candidate: DetourCourse;
}): DetourEstimate {
  const stops: DispatchStop[] = [];
  if (args.active.pickup) {
    stops.push({ id: 'active:pickup', courseId: 'active', kind: 'pickup', point: args.active.pickup });
  }
  stops.push({ id: 'active:dropoff', courseId: 'active', kind: 'dropoff', point: args.active.dropoff });
  if (args.candidate.pickup) {
    stops.push({ id: 'new:pickup', courseId: 'new', kind: 'pickup', point: args.candidate.pickup });
  }
  stops.push({ id: 'new:dropoff', courseId: 'new', kind: 'dropoff', point: args.candidate.dropoff });

  const best = bestOrder(args.start, stops);
  const directActiveMin = best.directByCourse.get('active') ?? 0;
  const directNewMin = best.directByCourse.get('new') ?? 0;
  const delayActiveMin = Math.max(0, (best.arrivalByCourse.get('active') ?? 0) - directActiveMin);
  const delayNewMin = Math.max(0, (best.arrivalByCourse.get('new') ?? 0) - directNewMin);
  return {
    compatible: best.worstRatio <= 1,
    delayActiveMin,
    delayNewMin,
    worstDelayMin: Math.max(delayActiveMin, delayNewMin),
    directActiveMin,
    directNewMin,
    order: best.order,
  };
}

export type CanTakeResult = 'ok' | 'urgent_solo' | 'max_courses' | 'detour_too_big';

/**
 * Miroir pur de la partie multi-courses du garde SQL (hors éligibilité
 * livreur/ville, qui reste serveur) : urgent = solo, max 2 actives, sinon
 * critère de détour. `active` = courses actives actuelles (0, 1 ou 2).
 */
export function canTakeAnother(args: {
  start: LatLng;
  active: Array<DetourCourse & { speed: DeliverySpeed }>;
  candidate: DetourCourse & { speed: DeliverySpeed };
}): CanTakeResult {
  const urgentInvolved =
    args.candidate.speed === 'urgent' || args.active.some((c) => c.speed === 'urgent');
  if (urgentInvolved) return args.active.length === 0 ? 'ok' : 'urgent_solo';
  if (args.active.length >= MAX_ACTIVE) return 'max_courses';
  if (args.active.length === 0) return 'ok';
  const estimate = estimateDetour({
    start: args.start,
    active: args.active[0],
    candidate: args.candidate,
  });
  return estimate.compatible ? 'ok' : 'detour_too_big';
}

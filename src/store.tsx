import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { frenchServerError, isMissingRpcError, requireSupabase, syntheticEmail, normalizeCiPhone, SITE_URL, SUPABASE_URL, SUPABASE_ANON_KEY } from './lib/supabase';
import { EXPIRY_REASON, isStalePending, pendingCutoffIso } from './lib/expiry';
import { deliveryDistanceError, haversineKm, isSamePoint, serverPriceFloor } from './lib/geo';
import { getCurrentPositionWithFallback, watchPositionWithFallback } from './lib/geolocation';
import { flushPushForDelivery, unregisterPushToken } from './lib/push';
export {
  PENDING_EXPIRY_MINUTES, isExpiredDelivery, isStalePending, pendingMinutesLeft,
} from './lib/expiry';
import type {
  AddressLabel, AppState, BusinessRequest, Courier, CourierDocuments, Delivery,
  DeliveryContact, DeliveryOffer, DeliverySpeed, DeliveryStatus, DispatchStatus,
  GpsStatus, LatLng, PaymentReturnStatus, Profile,
  PromoCode, Rating, Referral, ReportStatus, Role, SavedAddress, Subscription,
  SupportReport,
} from './types';
import { SUBSCRIPTION_PRICE } from './types';
import { CITIES } from './data';

// ─── SOUTRAMOTOR — Couche de données PRODUCTION (Supabase) ────────────────────
// Correction du 14 déc. 2026 (AUDIT_COMPLET_2026-12-14.md, lot données) :
//   • Colonnes explicites partout, aucun select('*') sensible. Le code de
//     confirmation, le jeton de suivi et le téléphone du destinataire ne
//     sont plus lus en direct (RPC get_my_confirmation_code /
//     get_delivery_contact) ; photo/pièce du livreur via
//     get_courier_documents (soi/admin) ; téléphone du profil via
//     get_my_profile / get_delivery_contact.
//   • GPS global au niveau du store (survit à la navigation), heartbeat
//     30 s (courier_heartbeat), en ligne confirmé seulement après une
//     position réelle, offline serveur avant déconnexion.
//   • Aucune confirmation optimiste mensongère : chaque mutation attend
//     le serveur et remonte un boolean/message honnête.
//   • Idempotence des demandes (idempotency_key), expiration 15 min sur
//     pending_since, Realtime recréé en cas de chute + polling 20 s.
//   • Paystack et la déclaration manuelle « J'ai payé » sont supprimés :
//     seul SasPay (automatique) active l'abonnement.

const EMPTY_STATE: AppState = {
  profiles: [], couriers: [], subscriptions: [], deliveries: [], ratings: [],
  addresses: [], supportReports: [], businessRequests: [], referrals: [], promoCodes: [],
  session: null,
};

export const ACTIVE_STATUSES: DeliveryStatus[] = ['acceptee', 'recuperee', 'en_route', 'a_restituer'];
const CONTACT_TTL_MS = 60_000;
const PAYMENT_VERIFY_MS = 90_000;
const PAYMENT_POLL_MS = 5_000;
const HEARTBEAT_MS = 20_000;
const POSITION_SEND_MS = 4_000;

/**
 * Code de confirmation à 6 chiffres (audit C2 : le serveur impose
 * ^[0-9]{6}$ et remplace tout code non conforme — un code local à
 * 4 chiffres ne pouvait jamais être saisi correctement par le livreur).
 */
export function newConfirmationCode(): string {
  if (typeof crypto !== 'undefined' && 'getRandomValues' in crypto) {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return String(100000 + (buf[0] % 900000));
  }
  return String(Math.floor(100000 + Math.random() * 900000));
}

/** Délai maximal d'un appel serveur avant message honnête + réessayer. */
export const SERVER_TIMEOUT_MS = 15_000;

/** Course bornée dans le temps : rejette après `ms` (jamais d'écran pendu). */
export function withServerTimeout<T>(promise: PromiseLike<T>, ms = SERVER_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('timeout')), ms);
    Promise.resolve(promise).then(
      (v) => { window.clearTimeout(timer); resolve(v); },
      (e) => { window.clearTimeout(timer); reject(e); },
    );
  });
}

function uuidv4(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/** Code parrain lisible et partageable, ex. « KOUADIO-4832 ». */
function newReferralCode(name: string): string {
  const base =
    name
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^A-Za-z]/g, '')
      .toUpperCase()
      .slice(0, 7) || 'SOUTRA';
  return `${base}-${Math.floor(1000 + Math.random() * 9000)}`;
}

// ─── Lignes brutes Supabase (snake_case, colonnes explicites) ────────────────

interface ProfileRow {
  id: string; phone?: string | null; name: string; role: Role; is_admin: boolean;
  recovery_email?: string | null; avatar_url?: string | null; created_at: string;
}
interface CourierRow {
  id: string; plate: string; city: string; zone: string;
  verified: boolean; online: boolean;
  suspended?: boolean | null; last_seen_at?: string | null;
  verification_refused_at?: string | null;
  verification_status?: string | null;
  verification_method?: string | null;
  verification_score?: number | null;
  verification_checked_at?: string | null;
  rating_avg: number | string; rating_count: number; created_at: string;
  referral_code: string | null; cancellations_count: number;
}
interface SubscriptionRow {
  id: string; courier_id: string; amount: number;
  status: Subscription['status'];
  starts_at: string | null; ends_at: string | null;
  payment_method: string | null;
  requested_at: string | null; validated_at: string | null; created_at: string;
}
interface DeliveryRow {
  id: string; client_id: string; courier_id: string | null; city: string;
  pickup_label: string; pickup_lat: number; pickup_lng: number;
  dropoff_label: string; dropoff_lat: number; dropoff_lng: number;
  parcel_description: string; parcel_photo_url?: string | null; price: number;
  // Dispatch par vagues (migration parallèle) : absentes avant elle,
  // repli propre dans mapDelivery / queryDeliveries.
  speed?: string | null;
  dispatch_wave?: number | null;
  dispatch_open?: boolean | null;
  recipient_name: string;
  status: DeliveryStatus;
  created_at: string; pending_since?: string | null;
  accepted_at: string | null; picked_up_at: string | null; delivered_at: string | null;
  code_attempts: number; code_help_requested_at: string | null;
  delivery_proof_url: string | null;
  client_confirmed: boolean; closed_by_admin: boolean; admin_close_reason: string | null;
  priority: boolean;
  cancelled_by_courier_id: string | null; cancelled_by_courier_at: string | null;
  // Champs restitution / blocage : lus s'ils existent, jamais sélectionnés
  // tant que leurs noms de colonnes ne sont pas au contrat SQL.
  stuck_flagged_at?: string | null;
  restitution_requested_at?: string | null;
  restitution_reason?: string | null;
  restitution_confirmed_at?: string | null;
  restitution_closed_at?: string | null;
  pickup_confirmed_at?: string | null;
}
interface RatingRow {
  id: string; delivery_id: string; courier_id: string; client_id: string;
  stars: number; comment: string; created_at: string;
}
interface AddressRow {
  id: string; client_id: string; label: AddressLabel; address_text: string;
  lat: number | null; lng: number | null; created_at: string;
}
interface SupportReportRow {
  id: string; reporter_id: string; delivery_id: string | null;
  category: string; message: string; status: ReportStatus; created_at: string;
}
interface BusinessRequestRow {
  id: string; profile_id: string | null; company_name: string; phone: string;
  estimated_volume: string; message: string; status: ReportStatus; created_at: string;
}
interface ReferralRow {
  id: string; referrer_courier_id: string; referred_courier_id: string;
  referral_code_used: string; bonus_applied: boolean; bonus_applied_at: string | null;
  created_at: string;
}
interface PromoCodeRow {
  id: string; code: string; days: number; max_uses: number | null;
  uses_count: number; active: boolean; expires_at: string | null; created_at: string;
}
interface PositionRow {
  courier_id: string; lat: number; lng: number; updated_at: string;
}

type PositionsMap = Record<string, { lat: number; lng: number; updatedAt: string }>;
interface CodeCacheEntry { code: string | null; token: string | null }
interface ContactCacheEntry { contact: DeliveryContact; at: number }

// Colonnes explicites — jamais de select('*') sur les tables sensibles.
const PROFILE_COLS = 'id, name, role, is_admin, avatar_url, created_at';
const COURIER_COLS =
  'id, plate, city, zone, verified, online, suspended, last_seen_at, verification_refused_at, verification_status, verification_method, verification_score, verification_checked_at, rating_avg, rating_count, created_at, referral_code, cancellations_count';
const COURIER_COLS_LEGACY =
  'id, plate, city, zone, verified, online, rating_avg, rating_count, created_at, referral_code, cancellations_count';
const SUBSCRIPTION_COLS =
  'id, courier_id, amount, status, starts_at, ends_at, payment_method, requested_at, validated_at, created_at';
const DELIVERY_COLS =
  'id, client_id, courier_id, city, pickup_label, pickup_lat, pickup_lng, dropoff_label, dropoff_lat, dropoff_lng, parcel_description, parcel_photo_url, price, speed, dispatch_wave, dispatch_open, recipient_name, status, created_at, pending_since, accepted_at, picked_up_at, delivered_at, code_attempts, code_help_requested_at, delivery_proof_url, client_confirmed, closed_by_admin, admin_close_reason, priority, cancelled_by_courier_id, cancelled_by_courier_at, stuck_flagged_at, restitution_requested_at, restitution_reason, restitution_confirmed_at, restitution_closed_at, pickup_confirmed_at';
const DELIVERY_COLS_LEGACY = DELIVERY_COLS
  .replace('pending_since, ', '')
  .replace('speed, dispatch_wave, dispatch_open, ', '')
  .replace(', stuck_flagged_at, restitution_requested_at, restitution_reason, restitution_confirmed_at, restitution_closed_at, pickup_confirmed_at', '');
const RATING_COLS = 'id, delivery_id, courier_id, client_id, stars, comment, created_at';
const ADDRESS_COLS = 'id, client_id, label, address_text, lat, lng, created_at';
const SUPPORT_COLS = 'id, reporter_id, delivery_id, category, message, status, created_at';
const BUSINESS_COLS = 'id, profile_id, company_name, phone, estimated_volume, message, status, created_at';
const REFERRAL_COLS = 'id, referrer_courier_id, referred_courier_id, referral_code_used, bonus_applied, bonus_applied_at, created_at';
const PROMO_COLS = 'id, code, days, max_uses, uses_count, active, expires_at, created_at';
const POSITION_COLS = 'courier_id, lat, lng, updated_at';

// ─── Conversions lignes → modèle de l'application ─────────────────────────────

function mapProfile(r: ProfileRow): Profile {
  return {
    id: r.id, phone: r.phone ?? '', name: r.name,
    role: r.is_admin ? 'admin' : r.role,
    recoveryEmail: r.recovery_email ?? null,
    avatarUrl: r.avatar_url ?? null,
    createdAt: r.created_at,
  };
}

function mapCourier(
  r: CourierRow,
  profilesById: Map<string, Profile>,
  positions: PositionsMap,
  docs: Map<string, CourierDocuments>,
): Courier {
  const p = profilesById.get(r.id);
  const pos = positions[r.id];
  const d = docs.get(r.id);
  return {
    id: r.id,
    name: p?.name ?? 'Livreur',
    phone: p?.phone ?? '',
    plate: r.plate, city: r.city, zone: r.zone,
    photoUrl: d?.photoUrl ?? null,
    idCardUrl: d?.idCardUrl ?? null,
    idCardBackUrl: d?.idCardBackUrl ?? null,
    hasPhoto: d ? Boolean(d.photoUrl) : null,
    hasIdCard: d ? Boolean(d.idCardUrl) : null,
    hasIdCardBack: d ? Boolean(d.idCardBackUrl) : null,
    verified: r.verified,
    verificationStatus: r.verification_status ?? (r.verified ? 'valide_admin' : 'en_attente'),
    verificationMethod: (r.verification_method === 'ia' || r.verification_method === 'admin') ? r.verification_method : null,
    verificationScore: r.verification_score ?? null,
    verificationCheckedAt: r.verification_checked_at ?? null,
    suspended: r.suspended ?? false,
    verificationRefusedAt: r.verification_refused_at ?? null,
    online: r.online,
    lastSeenAt: r.last_seen_at ?? null,
    position: pos ? { lat: pos.lat, lng: pos.lng } : null,
    positionUpdatedAt: pos?.updatedAt ?? null,
    positionAccuracyM: null, // précision connue seulement pour mon propre fix GPS
    ratingAvg: Number(r.rating_avg) || 0,
    ratingCount: r.rating_count ?? 0,
    referralCode: r.referral_code ?? null,
    cancellationsCount: r.cancellations_count ?? 0,
    createdAt: r.created_at,
  };
}

function mapSubscription(r: SubscriptionRow): Subscription {
  const method = r.payment_method;
  return {
    id: r.id, courierId: r.courier_id, amount: r.amount, status: r.status,
    startsAt: r.starts_at, endsAt: r.ends_at,
    // Toute ancienne valeur (paystack…) devient null : flux supprimé.
    paymentMethod: method === 'wave' || method === 'mtn_money' || method === 'saspay' ? method : null,
    requestedAt: r.requested_at, validatedAt: r.validated_at,
  };
}

/** État d'abonnement SOURCE UNIQUE (rang 14) : get_my_subscription_state(). */
function mapMySubscriptionState(data: unknown, courierId: string): Subscription | null {
  const o = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined;
  if (!o || o.found !== true) return null;
  const rawStatus = String(o.status ?? 'none');
  const status: Subscription['status'] =
    rawStatus === 'actif' || rawStatus === 'suspendu' || rawStatus === 'en_attente_validation'
      ? rawStatus
      : 'inactif';
  const effectiveEndsAt = typeof o.effective_ends_at === 'string' ? o.effective_ends_at : null;
  const endsAt = typeof o.ends_at === 'string' ? o.ends_at : null;
  return {
    id: `my-subscription-state-${courierId}`,
    courierId,
    amount: 2000,
    status,
    startsAt: null,
    // Fin EFFECTIVE (crédit différé inclus) = date affichée/utilisable.
    endsAt: effectiveEndsAt ?? endsAt,
    paymentMethod: null,
    requestedAt: null,
    validatedAt: null,
    usable: o.usable === true,
    effectiveEndsAt,
    deferredDays: typeof o.deferred_days === 'number' ? o.deferred_days : 0,
    frozen: o.frozen === true,
    freezeReason: o.freeze_reason === 'validation' || o.freeze_reason === 'suspension'
      ? o.freeze_reason
      : null,
    daysRemaining: typeof o.days_remaining === 'number' ? o.days_remaining : 0,
  };
}

/** Choisit l'abonnement « courant » d'un livreur parmi ses lignes d'historique. */
function pickCurrentSubscription(rows: SubscriptionRow[]): Subscription | undefined {
  if (!rows.length) return undefined;
  const nowMs = Date.now();
  const active = rows
    .filter((r) => r.status === 'actif' && r.ends_at && new Date(r.ends_at).getTime() > nowMs)
    .sort((a, b) => (b.ends_at ?? '').localeCompare(a.ends_at ?? ''))[0];
  if (active) return mapSubscription(active);
  const pending = rows.find((r) => r.status === 'en_attente_validation');
  if (pending) return mapSubscription(pending);
  const suspended = rows.find((r) => r.status === 'suspendu');
  if (suspended) return mapSubscription(suspended);
  return mapSubscription(rows[0]);
}

/**
 * Progression honnête : calculée uniquement depuis la position GPS
 * réelle du livreur en route. Sans position → null (aucun % inventé).
 */
function progressFor(status: DeliveryStatus, pickup: LatLng, dropoff: LatLng, courierPos?: LatLng | null): number | null {
  switch (status) {
    case 'livree': return 1;
    case 'en_attente': return 0;
    case 'en_route': {
      if (!courierPos) return null;
      const dx = dropoff.lat - pickup.lat;
      const dy = dropoff.lng - pickup.lng;
      const len2 = dx * dx + dy * dy;
      if (len2 === 0) return null;
      const t = ((courierPos.lat - pickup.lat) * dx + (courierPos.lng - pickup.lng) * dy) / len2;
      return Math.min(0.97, Math.max(0.05, t));
    }
    default: return null; // acceptee / recuperee / a_restituer / annulee
  }
}

function mapDelivery(
  r: DeliveryRow,
  profilesById: Map<string, Profile>,
  positions: PositionsMap,
  codes: Map<string, CodeCacheEntry>,
  contacts: Map<string, ContactCacheEntry>,
): Delivery {
  const client = profilesById.get(r.client_id);
  const contact = contacts.get(r.id)?.contact;
  const codeEntry = codes.get(r.id);
  const pickup = { lat: r.pickup_lat, lng: r.pickup_lng };
  const dropoff = { lat: r.dropoff_lat, lng: r.dropoff_lng };
  const courierPos = r.courier_id ? positions[r.courier_id] : undefined;
  return {
    id: r.id,
    clientId: r.client_id,
    clientName: contact?.clientName ?? client?.name ?? 'Client',
    clientPhone: contact?.clientPhone ?? client?.phone ?? '',
    courierId: r.courier_id,
    city: r.city,
    pickupLabel: r.pickup_label, pickup,
    dropoffLabel: r.dropoff_label, dropoff,
    parcelDescription: r.parcel_description,
    parcelPhotoUrl: r.parcel_photo_url ?? null,
    price: r.price,
    // Dispatch : repli honnête si les colonnes n'existent pas encore —
    // standard, aucune vague, demande ouverte (ancien comportement :
    // liste visible par tous les livreurs éligibles de la ville).
    speed: r.speed === 'urgent' ? 'urgent' : 'standard',
    dispatchWave: typeof r.dispatch_wave === 'number' ? r.dispatch_wave : 0,
    dispatchOpen: typeof r.dispatch_open === 'boolean' ? r.dispatch_open : true,
    recipientName: contact?.recipientName ?? r.recipient_name,
    recipientPhone: contact?.recipientPhone ?? null,
    confirmationCode: codeEntry?.code ?? null,
    status: r.status,
    // Progression seulement depuis une position GPS fraîche (≤ 2 min) :
    // une position périmée ne doit pas produire un % présenté comme actuel.
    progress: progressFor(r.status, pickup, dropoff,
      courierPos && !isPositionStale(courierPos.updatedAt) ? { lat: courierPos.lat, lng: courierPos.lng } : null),
    createdAt: r.created_at,
    pendingSince: r.pending_since ?? r.created_at,
    acceptedAt: r.accepted_at, pickedUpAt: r.picked_up_at, deliveredAt: r.delivered_at,
    codeAttempts: r.code_attempts ?? 0,
    codeHelpRequestedAt: r.code_help_requested_at,
    deliveryProofUrl: r.delivery_proof_url,
    clientConfirmed: r.client_confirmed ?? false,
    closedByAdmin: r.closed_by_admin ?? false,
    adminCloseReason: r.admin_close_reason,
    trackingToken: codeEntry?.token ?? null,
    priority: r.priority ?? false,
    cancelledByCourierId: r.cancelled_by_courier_id ?? null,
    cancelledByCourierAt: r.cancelled_by_courier_at ?? null,
    stuckSince: r.stuck_flagged_at ?? null,
    restitutionRequestedAt: r.restitution_requested_at ?? null,
    restitutionReason: r.restitution_reason ?? null,
    restitutionConfirmedAt: r.restitution_confirmed_at ?? null,
    restitutionClosedAt: r.restitution_closed_at ?? null,
    pickupConfirmedAt: r.pickup_confirmed_at ?? null,
  };
}

function mapRating(r: RatingRow): Rating {
  return {
    id: r.id, deliveryId: r.delivery_id, courierId: r.courier_id,
    clientId: r.client_id, stars: r.stars, comment: r.comment, createdAt: r.created_at,
  };
}

/**
 * Ville d'une adresse favorite (M10) : la table saved_addresses n'a pas de
 * colonne ville, elle est donc encodée en suffixe visible « — Ville » dans
 * address_text (lisible partout, aucune colonne inventée). Les anciennes
 * adresses sans suffixe connu ont city=null : à compléter avant usage.
 */
export function parseSavedAddressCity(addressText: string): { city: string | null; text: string } {
  for (const c of CITIES) {
    const suffix = ` — ${c.name}`;
    if (addressText.endsWith(suffix)) {
      return { city: c.name, text: addressText.slice(0, -suffix.length).trim() };
    }
  }
  return { city: null, text: addressText };
}
export function encodeSavedAddressText(addressText: string, city: string): string {
  const parsed = parseSavedAddressCity(addressText.trim());
  return `${parsed.text} — ${city}`;
}

function mapAddress(r: AddressRow): SavedAddress {
  const parsed = parseSavedAddressCity(r.address_text);
  return {
    id: r.id, clientId: r.client_id, label: r.label,
    city: parsed.city, addressText: parsed.text,
    point: r.lat !== null && r.lng !== null ? { lat: r.lat, lng: r.lng } : null,
    createdAt: r.created_at,
  };
}

function mapSupportReport(r: SupportReportRow, profilesById: Map<string, Profile>): SupportReport {
  return {
    id: r.id, reporterId: r.reporter_id,
    reporterName: profilesById.get(r.reporter_id)?.name ?? 'Utilisateur',
    deliveryId: r.delivery_id, category: r.category, message: r.message,
    status: r.status, createdAt: r.created_at,
  };
}

function mapBusinessRequest(r: BusinessRequestRow, profilesById: Map<string, Profile>): BusinessRequest {
  return {
    id: r.id, profileId: r.profile_id,
    requesterName: r.profile_id ? profilesById.get(r.profile_id)?.name ?? '' : '',
    companyName: r.company_name, phone: r.phone,
    estimatedVolume: r.estimated_volume, message: r.message,
    status: r.status, createdAt: r.created_at,
  };
}

function mapReferral(r: ReferralRow): Referral {
  return {
    id: r.id, referrerCourierId: r.referrer_courier_id, referredCourierId: r.referred_courier_id,
    referralCodeUsed: r.referral_code_used, bonusApplied: r.bonus_applied,
    bonusAppliedAt: r.bonus_applied_at, createdAt: r.created_at,
  };
}

function mapPromoCode(r: PromoCodeRow): PromoCode {
  return {
    id: r.id, code: r.code, days: r.days, maxUses: r.max_uses,
    usesCount: r.uses_count, active: r.active, expiresAt: r.expires_at, createdAt: r.created_at,
  };
}

// ─── Interface du store ───────────────────────────────────────────────────────

export type CompleteResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'wrong_code' | 'locked' | 'already_closed' | 'network' | 'busy' | 'unknown';
      attempts?: number;
      attemptsLeft?: number;
    };

export const MAX_CODE_ATTEMPTS = 5;

/**
 * Résultat honnête d'une acceptation (RPC accept_delivery) : la raison
 * serveur exacte, traduite en message affichable — jamais un simple
 * « ça n'a pas marché » quand le serveur sait pourquoi.
 */
export type AcceptDeliveryResult =
  | { ok: true; message: string }
  | {
      ok: false;
      reason:
        | 'already_taken' | 'not_offered' | 'not_eligible' | 'urgent_solo'
        | 'max_courses' | 'detour_too_big' | 'expired' | 'own_delivery'
        | 'not_found' | 'busy' | 'network' | 'unknown';
      message: string;
    };

export interface CreateDeliveryInput {
  city: string;
  pickupLabel: string;
  pickup: LatLng;
  dropoffLabel: string;
  dropoff: LatLng;
  parcelDescription: string;
  /** Photo optionnelle du colis (compressée en data URL). */
  parcelPhotoUrl?: string | null;
  price: number;
  /** Vitesse choisie par le client ; défaut 'standard' (relances anciennes). */
  speed?: DeliverySpeed;
  recipientName: string;
  recipientPhone: string;
  /** Optionnel : clé d'idempotence fournie par l'écran (sinon gérée ici,
   *  réutilisée automatiquement au réessai de la même demande). */
  idempotencyKey?: string;
}

/** Résultat d'enregistrement du dossier livreur : succès, avertissement
 *  (dossier enregistré mais point à corriger / message IA) et erreur
 *  (rien enregistré) sont trois états distincts (C-4). */
export interface RegisterCourierResult {
  status: 'success' | 'warning' | 'error';
  message: string | null;
}

interface Store {
  state: AppState;
  authReady: boolean;
  loadError: string | null;
  currentProfile: Profile | null;
  currentCourier: Courier | null;
  /** GPS global : idle/requesting/ok/denied/unavailable + message honnête. */
  gpsStatus: GpsStatus;
  gpsError: string | null;
  /** Retour paiement SasPay honnête (vérification bornée 90 s). */
  paymentReturnStatus: PaymentReturnStatus;
  /** Session de récupération mot de passe (lien e-mail) en cours. */
  passwordRecovery: boolean;
  /** Il reste de l'historique à charger via loadMoreDeliveries(). */
  hasMoreDeliveries: boolean;
  signIn: (phone: string, password: string) => Promise<string | null>;
  signUp: (phone: string, password: string, name: string, role: 'client' | 'courier') => Promise<string | null>;
  /** Offline serveur (si livreur en ligne) AVANT la déconnexion. */
  logout: () => Promise<void>;
  // Mot de passe / récupération
  setRecoveryEmail: (email: string) => Promise<string | null>;
  requestPasswordReset: (phone: string, email: string) => Promise<string | null>;
  /** Mot de passe actuel vérifié si fourni (formulaire sécurité unique). */
  changePassword: (newPassword: string, currentPassword?: string) => Promise<string | null>;
  // Client
  createDelivery: (d: CreateDeliveryInput) => Promise<Delivery>;
  /** Après « Nouvelle livraison » : autorise une demande identique à la précédente. */
  resetCreateDeliveryFingerprint: () => void;
  /** null = annulée ; sinon raison française honnête (trop tôt, mauvais statut…). */
  cancelDelivery: (id: string) => Promise<string | null>;
  clientUnlockCode: (id: string) => Promise<boolean>;
  rateDelivery: (deliveryId: string, stars: number, comment: string) => Promise<boolean>;
  clientConfirmDelivery: (id: string) => Promise<boolean>;
  /** Contacts d'une course via RPC (parties uniquement), mis en cache. */
  getDeliveryContact: (id: string, force?: boolean) => Promise<DeliveryContact | null>;
  /** Code de confirmation via RPC (client propriétaire uniquement). */
  getMyConfirmationCode: (id: string) => Promise<string | null>;
  // Profil / adresses / assistance / entreprise
  updateMyName: (name: string) => Promise<boolean>;
  /** Photo de profil : petite image compressée (data URL) ou null pour la retirer. */
  updateMyAvatar: (avatarUrl: string | null) => Promise<boolean>;
  addAddress: (a: { label: AddressLabel; city: string; addressText: string; point: LatLng | null }) => Promise<boolean>;
  updateAddress: (id: string, a: { label: AddressLabel; city: string; addressText: string; point: LatLng | null }) => Promise<boolean>;
  deleteAddress: (id: string) => Promise<boolean>;
  submitSupportReport: (r: { deliveryId: string | null; category: string; message: string }) => Promise<boolean>;
  submitBusinessRequest: (r: { companyName: string; phone: string; estimatedVolume: string; message: string }) => Promise<boolean>;
  // Livreur
  registerCourier: (c: Pick<Courier, 'name' | 'phone' | 'plate' | 'city' | 'zone' | 'photoUrl' | 'idCardUrl' | 'idCardBackUrl'> & { referralCode?: string }) => Promise<RegisterCourierResult>;
  /** Lance la vérification automatique IA du dossier ; message honnête retourné. */
  requestAiVerification: () => Promise<string>;
  /** Dernière trace de vérification (soi/admin) : méthode, score, raisons. */
  getVerificationTrace: (courierId: string) => Promise<{ method: string; decision: string; score: number | null; reasons: string; created_at: string } | null>;
  /** null = appliqué côté serveur ; sinon message honnête à afficher. */
  setOnline: (online: boolean) => Promise<string | null>;
  setCourierPosition: (lat: number, lng: number) => void;
  /** Acceptation via RPC accept_delivery : résultat + raison honnête. */
  acceptDelivery: (id: string) => Promise<AcceptDeliveryResult>;
  /** Refus d'une offre de dispatch : gratuit, aucun impact sur le compte. */
  refuseOffer: (id: string) => Promise<boolean>;
  /** Offres de dispatch actives du livreur connecté (vagues, 30 s). */
  /** null = échec de chargement (garder les offres affichées), [] = aucune offre. */
  getMyOffers: () => Promise<DeliveryOffer[] | null>;
  /** État réel de la recherche d'un livreur (compteurs serveur) ou null. */
  getDispatchStatus: (id: string) => Promise<DispatchStatus | null>;
  /** Compteurs push honnêtes (alertés = envois FCM acceptés) ou null. */
  getDeliveryPushStatus: (id: string) => Promise<{ offersAlerted: number; offersPending: number; offersFailed: number } | null>;
  /** null = avancement confirmé ; sinon raison honnête (preuve de récupération…). */
  advanceDelivery: (id: string) => Promise<string | null>;
  /** Le client confirme que le livreur a récupéré le colis (preuve). */
  clientConfirmPickup: (id: string) => Promise<string | null>;
  /** Le client confirme avoir récupéré son colis restitué : clôture. */
  clientConfirmRestitution: (id: string) => Promise<string | null>;
  /** Déverrouillage admin du code (au-delà de la limite client). */
  adminUnlockCode: (id: string, reason: string) => Promise<string | null>;
  completeDelivery: (id: string, code: string) => Promise<CompleteResult>;
  courierCancelRun: (id: string) => Promise<string | null>;
  /** Colis récupéré mais course interrompue : demande de restitution. */
  requestRestitution: (id: string, reason?: string) => Promise<string | null>;
  /** Le livreur confirme avoir rapporté le colis (ne clôture pas la course). */
  confirmRestitution: (id: string) => Promise<string | null>;
  reportCodeProblem: (id: string) => Promise<boolean>;
  setDeliveryProof: (id: string, dataUrl: string) => Promise<boolean>;
  startSaspaySubscription: () => Promise<string | null>;
  /** À appeler au retour de la page de paiement : vérifie en base ≤ 90 s. */
  beginPaymentReturnCheck: () => void;
  redeemPromoCode: (code: string) => Promise<string>;
  refresh: () => Promise<void>;
  refreshData: () => Promise<void>;
  /** Comme refresh, mais rejette si le chargement a échoué (bouton Actualiser). */
  refreshOrThrow: () => Promise<void>;
  /** Pagination simple de l'historique (append dédupliqué dans state). */
  loadMoreDeliveries: (limit?: number) => Promise<boolean>;
  /** Documents d'un livreur via RPC (soi/admin), fusionnés dans state. */
  getCourierDocuments: (courierId: string, force?: boolean) => Promise<CourierDocuments | null>;
  // Admin
  suspendCourier: (courierId: string, suspended?: boolean) => Promise<boolean>;
  verifyCourier: (courierId: string, seenDossierHash?: string | null) => Promise<boolean>;
  adminRevenueStats: () => Promise<Record<string, unknown> | null>;
  /**
   * Clôture admin d'une restitution (RPC admin_close_restitution, motif
   * obligatoire) : a_restituer → annulee. Aucune clôture manuelle
   * « livrée » par UPDATE direct : le serveur la refuse (trigger), et
   * aucune RPC générique n'existe pour cela.
   */
  adminCloseRestitution: (id: string, reason: string) => Promise<void>;
  adminSetReportStatus: (id: string, status: ReportStatus) => Promise<boolean>;
  adminSetBusinessStatus: (id: string, status: ReportStatus) => Promise<boolean>;
  adminCreatePromoCode: (p: { code: string; days: number; maxUses: number | null; expiresAt: string | null }) => Promise<string | null>;
  adminTogglePromoCode: (id: string, active: boolean) => Promise<boolean>;
}

const StoreContext = createContext<Store | null>(null);

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const sb = requireSupabase();
  const [state, setState] = useState<AppState>(EMPTY_STATE);
  const [authReady, setAuthReady] = useState(false);
  const [loadError, setLoadErrorState] = useState<string | null>(null);
  const [gpsStatus, setGpsStatus] = useState<GpsStatus>('idle');
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [paymentReturnStatus, setPaymentReturnStatus] = useState<PaymentReturnStatus>('idle');
  const [passwordRecovery, setPasswordRecovery] = useState(false);
  const [hasMoreDeliveries, setHasMoreDeliveries] = useState(false);

  const stateRef = useRef(state);
  stateRef.current = state;
  const profileRef = useRef<Profile | null>(null);
  const userIdRef = useRef<string | null>(null);
  const positionsRef = useRef<PositionsMap>({});
  const channelsRef = useRef<RealtimeChannel[]>([]);
  const channelsIntentionalCloseRef = useRef(false);
  const realtimeRetryRef = useRef<{ timer: number | null; attempt: number }>({ timer: null, attempt: 0 });
  const refreshTimerRef = useRef<number | null>(null);
  const loadingRef = useRef<Promise<void> | null>(null);
  const lastPosSentRef = useRef(0);
  const lastExpireCallRef = useRef(0);
  const inFlightRef = useRef<Set<string>>(new Set());
  const codesRef = useRef<Map<string, CodeCacheEntry>>(new Map());
  const contactsRef = useRef<Map<string, ContactCacheEntry>>(new Map());
  const docsRef = useRef<Map<string, CourierDocuments>>(new Map());
  const historyOffsetRef = useRef(0);
  const createAttemptRef = useRef<{ signature: string; key: string } | null>(null);
  const createInFlightRef = useRef<{ signature: string; promise: Promise<Delivery> } | null>(null);
  // Fonction d'arrêt du suivi GPS (watchPositionWithFallback), ou null.
  const gpsWatchRef = useRef<(() => void) | null>(null);
  const heartbeatRef = useRef<number | null>(null);
  const lastFixRef = useRef<{ lat: number; lng: number; at: number; accuracyM: number | null } | null>(null);
  // Dernière position réellement transmise : sert à envoyer tout de suite
  // quand le livreur avance (au lieu d'attendre le créneau de 4 s).
  const lastSentPosRef = useRef<{ lat: number; lng: number } | null>(null);
  // Dernier redémarrage automatique du suivi GPS (garde-fou anti-boucle).
  const lastGpsRestartRef = useRef(0);
  const paymentTimersRef = useRef<number[]>([]);
  /** Verrou IA (C-3) : un seul appel verify-courier-documents à la fois. */
  const aiPromiseRef = useRef<Promise<string> | null>(null);
  /** Session SasPay courante (M15) : baseline capturée AVANT le départ payer. */
  const paymentSessionRef = useRef<{
    startedAt: number; sessionId: string | null; courierId: string;
    baselineValidated: string | null; baselineEnds: number;
  } | null>(null);
  const loadAgainRef = useRef<string | null>(null);
  const loadErrorRef = useRef<string | null>(null);
  /** Dernière demande créée (signature contenu) : anti-doublon immédiat. */
  const createLastSuccessRef = useRef<{ signature: string; deliveryId: string; at: number } | null>(null);
  const setLoadErrorBoth = (v: string | null) => { loadErrorRef.current = v; setLoadErrorState(v); };

  const myProfile = () => profileRef.current;
  const myCourierFromState = () =>
    stateRef.current.couriers.find((c) => c.id === profileRef.current?.id) ?? null;

  /** Garde anti double-clic : une seule exécution par clé à la fois. */
  const guard = async <T,>(key: string, busyValue: T, fn: () => Promise<T>): Promise<T> => {
    if (inFlightRef.current.has(key)) return busyValue;
    inFlightRef.current.add(key);
    try {
      return await fn();
    } finally {
      inFlightRef.current.delete(key);
    }
  };

  // ── Requêtes avec repli colonnes (migration pas encore appliquée) ─────────
  // Si pending_since / suspended / last_seen_at n'existent pas encore, on
  // réessaie sans ces colonnes au lieu de casser tout le chargement.
  // Repli aussi sur « permission denied » / cache schéma PostgREST :
  // PostgreSQL ne nomme PAS la colonne refusée (« permission denied for
  // table couriers »), donc un repli conditionné au nom de colonne ne se
  // déclenche jamais et le bandeau d'erreur reste permanent (bug Mario
  // 14 déc. 13h49). Les colonnes legacy sont toutes non sensibles.
  const needsColumnFallback = (error: unknown): boolean => {
    const e = error as { message?: string; code?: string } | null;
    const msg = String(e?.message ?? '').toLowerCase();
    return Boolean(error) && (
      msg.includes('permission denied') ||
      msg.includes('schema cache') ||
      msg.includes('does not exist') ||
      e?.code === '42501' || e?.code === '42703' || e?.code === 'PGRST204'
    );
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const queryDeliveries = async (build: (cols: string) => PromiseLike<any>): Promise<{ rows: DeliveryRow[]; error: unknown }> => {
    let res = await withServerTimeout(build(DELIVERY_COLS), 20_000)
      .catch(() => ({ data: null, error: new Error('timeout') }));
    const msg = String(res.error?.message ?? '');
    if (
      res.error &&
      (needsColumnFallback(res.error) ||
        msg.includes('pending_since') || msg.includes('speed') ||
        msg.includes('dispatch_wave') || msg.includes('dispatch_open') ||
        msg.includes('stuck_flagged_at') || msg.includes('restitution_requested_at') || msg.includes('restitution_reason') ||
        msg.includes('restitution_confirmed_at') || msg.includes('restitution_closed_at') || msg.includes('pickup_confirmed_at'))
    ) {
      res = await withServerTimeout(build(DELIVERY_COLS_LEGACY), 20_000).catch(() => ({ data: null, error: new Error('timeout') }));
    }
    return { rows: (res.data as DeliveryRow[] | null) ?? [], error: res.error ?? null };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const queryCouriers = async (build: (cols: string) => PromiseLike<any>): Promise<{ rows: CourierRow[]; error: unknown }> => {
    let res = await withServerTimeout(build(COURIER_COLS), 20_000)
      .catch(() => ({ data: null, error: new Error('timeout') }));
    const msg = String(res.error?.message ?? '');
    if (res.error && (needsColumnFallback(res.error) || msg.includes('suspended') || msg.includes('last_seen_at') || msg.includes('verification_refused_at') || msg.includes('verification_status') || msg.includes('verification_checked_at'))) {
      res = await withServerTimeout(build(COURIER_COLS_LEGACY), 20_000).catch(() => ({ data: null, error: new Error('timeout') }));
    }
    return { rows: (res.data as CourierRow[] | null) ?? [], error: res.error ?? null };
  };

  // ── Enrichissement RPC : code, contacts, documents (avec caches) ──────────

  const fetchConfirmationCode = async (deliveryId: string): Promise<CodeCacheEntry> => {
    const cached = codesRef.current.get(deliveryId);
    if (cached?.code) return cached;
    const [{ data, error }, tokenRes] = await Promise.all([
      withServerTimeout(sb.rpc('get_my_confirmation_code', { p_delivery: deliveryId }))
        .catch(() => ({ data: null, error: new Error('timeout') })),
      withServerTimeout(sb.rpc('get_my_tracking_token', { p_delivery: deliveryId }))
        .catch(() => ({ data: null, error: new Error('timeout') })),
    ]);
    if (error) return cached ?? { code: null, token: null };
    let entry: CodeCacheEntry = { code: null, token: (typeof tokenRes.data === 'string' ? tokenRes.data : cached?.token ?? null) };
    if (typeof data === 'string') {
      entry = { code: data, token: entry.token };
    } else if (data && typeof data === 'object') {
      const obj = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined;
      if (obj) {
        entry = {
          code: (obj.confirmation_code ?? obj.code ?? null) as string | null,
          token: (obj.tracking_token ?? obj.token ?? entry.token) as string | null,
        };
      }
    }
    // Objet vide / aucun code : ne pas mettre en cache un « vide » qui
    // masquerait le vrai code au prochain essai.
    if (entry.code || entry.token) codesRef.current.set(deliveryId, entry);
    return entry.code || entry.token ? entry : (cached ?? entry);
  };

  const fetchDeliveryContact = async (deliveryId: string, force = false): Promise<DeliveryContact | null> => {
    const cached = contactsRef.current.get(deliveryId);
    if (!force && cached && Date.now() - cached.at < CONTACT_TTL_MS) return cached.contact;
    const { data, error } = await withServerTimeout(sb.rpc('get_delivery_contact', { p_delivery: deliveryId })).catch(() => ({ data: null, error: new Error('timeout') }));
    if (error || !data) return cached?.contact ?? null;
    const obj = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined;
    if (!obj) return cached?.contact ?? null;
    const contact: DeliveryContact = {
      clientName: (obj.client_name ?? null) as string | null,
      clientPhone: (obj.client_phone ?? null) as string | null,
      recipientName: (obj.recipient_name ?? null) as string | null,
      recipientPhone: (obj.recipient_phone ?? null) as string | null,
      courierName: (obj.courier_name ?? null) as string | null,
      courierPhone: (obj.courier_phone ?? null) as string | null,
      courierPlate: (obj.courier_plate ?? null) as string | null,
    };
    // Objet vide (aucun champ) = repli, jamais un contact vide affiché.
    if (!contact.clientName && !contact.clientPhone && !contact.recipientName
      && !contact.recipientPhone && !contact.courierName && !contact.courierPhone) {
      return cached?.contact ?? null;
    }
    contactsRef.current.set(deliveryId, { contact, at: Date.now() });
    return contact;
  };

  const fetchCourierDocuments = async (courierId: string, force = false): Promise<CourierDocuments | null> => {
    const cached = docsRef.current.get(courierId);
    if (!force && cached) return cached;
    const { data, error } = await withServerTimeout(sb.rpc('get_courier_documents', { p_courier: courierId })).catch(() => ({ data: null, error: new Error('timeout') }));
    if (error || !data) return cached ?? null;
    const obj = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined;
    if (!obj) return cached ?? null;
    const docs: CourierDocuments = {
      photoUrl: (obj.photo_url ?? obj.photoUrl ?? null) as string | null,
      idCardUrl: (obj.id_card_url ?? obj.idCardUrl ?? null) as string | null,
      idCardBackUrl: (obj.id_card_back_url ?? obj.idCardBackUrl ?? null) as string | null,
      dossierHash: (obj.dossier_hash ?? obj.dossierHash ?? null) as string | null,
    };
    if (!docs.photoUrl && !docs.idCardUrl && !docs.idCardBackUrl) return cached ?? docs;
    docsRef.current.set(courierId, docs);
    return docs;
  };

  /** Fusionne contacts/documents/code dans l'état déjà affiché. */
  const applyCachesToState = () => {
    setState((s) => ({
      ...s,
      couriers: s.couriers.map((c) => {
        const d = docsRef.current.get(c.id);
        return d
          ? { ...c, photoUrl: d.photoUrl, idCardUrl: d.idCardUrl, idCardBackUrl: d.idCardBackUrl, hasPhoto: Boolean(d.photoUrl), hasIdCard: Boolean(d.idCardUrl), hasIdCardBack: Boolean(d.idCardBackUrl) }
          : c;
      }),
      deliveries: s.deliveries.map((d) => {
        const contact = contactsRef.current.get(d.id)?.contact;
        const code = codesRef.current.get(d.id);
        if (!contact && !code) return d;
        return {
          ...d,
          clientName: contact?.clientName ?? d.clientName,
          clientPhone: contact?.clientPhone ?? d.clientPhone,
          recipientName: contact?.recipientName ?? d.recipientName,
          recipientPhone: contact?.recipientPhone ?? d.recipientPhone,
          confirmationCode: code?.code ?? d.confirmationCode,
          trackingToken: code?.token ?? d.trackingToken,
        };
      }),
    }));
  };

  // ── Chargement complet des données pour l'utilisateur connecté ────────────
  // ── Session : renouvellement AVANT le premier appel ───────────────────────
  // Après plusieurs heures d'absence (app fermée), le jeton d'accès (~1 h)
  // est périmé. Sans renouvellement préalable, la première requête part avec
  // un jeton mort : le serveur renvoie alors une fiche profil vide, ce qui
  // déconnectait l'utilisateur. On renouvelle donc la session d'abord, et une
  // panne réseau ne supprime jamais la session enregistrée.
  const ensureFreshSession = async (): Promise<void> => {
    try {
      const { data } = await sb.auth.getSession();
      const session = data.session;
      if (!session) return;
      const expiresAtMs = (session.expires_at ?? 0) * 1000;
      if (expiresAtMs - Date.now() > 60_000) return;
      const refreshed = await sb.auth.refreshSession().catch(() => null);
      if (refreshed && !refreshed.error) return;
      await new Promise((resolve) => window.setTimeout(resolve, 1_500));
      await sb.auth.refreshSession().catch(() => undefined);
    } catch {
      /* hors ligne : on garde la session telle quelle, aucun signOut */
    }
  };

  const loadForUser = (userId: string): Promise<void> => {
    if (loadingRef.current) {
      // Anti-réponse tardive (M12) : un refresh demandé pendant un
      // chargement repart APRÈS lui, au lieu de rendre l'état d'avant
      // la mutation qui vient d'avoir lieu.
      loadAgainRef.current = userId;
      return loadingRef.current.then(() => {
        const again = loadAgainRef.current;
        if (!again) return undefined;
        loadAgainRef.current = null;
        return loadForUser(again);
      });
    }
    const run = (async () => {
      setLoadErrorBoth(null);
      // Jeton renouvelé avant tout appel (retour après plusieurs heures).
      await ensureFreshSession();
      // Expiration 15 min : on fait expirer côté serveur les demandes
      // sans livreur trop vieilles (pending_since). Erreur ignorée si la
      // migration n'est pas encore appliquée : les filtres restent le filet.
      if (Date.now() - lastExpireCallRef.current > 25_000) {
        lastExpireCallRef.current = Date.now();
        await withServerTimeout(sb.rpc('expire_stale_deliveries'), 8_000).then(() => undefined, () => undefined);
      }

      // Mon profil : RPC get_my_profile (phone + recovery_email pour soi).
      let me: Profile | null = null;
      const rpcProfile = await withServerTimeout(sb.rpc('get_my_profile')).catch(() => ({ data: null, error: new Error('timeout') }));
      if (!rpcProfile.error && rpcProfile.data) {
        const obj = (Array.isArray(rpcProfile.data) ? rpcProfile.data[0] : rpcProfile.data) as ProfileRow | undefined;
        if (obj) me = mapProfile(obj);
      }
      if (!me) {
        // Repli minimal : le téléphone est volontairement privé et
        // n'est jamais demandé via la lecture publique de profiles.
        const res = await sb.from('profiles')
          .select(PROFILE_COLS).eq('id', userId).maybeSingle();
        if (res.error) {
          userIdRef.current = userId;
          setLoadErrorBoth('Impossible de charger vos données. Vérifiez votre connexion internet, puis réessayez.');
          return;
        }
        if (res.data) me = mapProfile(res.data as ProfileRow);
      }
      if (!me) {
        // Jeton périmé pendant l'appel : un seul nouvel essai avec une
        // session fraîche avant de conclure quoi que ce soit.
        await sb.auth.refreshSession().catch(() => undefined);
        const retry = await withServerTimeout(sb.rpc('get_my_profile')).catch(() => ({ data: null, error: new Error('timeout') }));
        if (!retry.error && retry.data) {
          const obj = (Array.isArray(retry.data) ? retry.data[0] : retry.data) as ProfileRow | undefined;
          if (obj) me = mapProfile(obj);
        }
        if (!me) {
          const retryRow = await sb.from('profiles').select(PROFILE_COLS).eq('id', userId).maybeSingle();
          if (retryRow.data) me = mapProfile(retryRow.data as ProfileRow);
        }
      }
      if (!me) {
        // Déconnexion UNIQUEMENT si le serveur ne reconnaît plus la session.
        // Un profil vide ou une coupure réseau ne fait plus perdre la connexion.
        const stillLogged = await sb.auth.getSession().then((r) => r.data.session).catch(() => undefined);
        if (!stillLogged) {
          await sb.auth.signOut().catch(() => undefined);
          profileRef.current = null;
          userIdRef.current = null;
          setState(EMPTY_STATE);
          return;
        }
        userIdRef.current = userId;
        setLoadErrorBoth('Impossible de charger vos données. Vérifiez votre connexion internet, puis réessayez.');
        return;
      }
      profileRef.current = me;
      userIdRef.current = userId;
      const role = me.role;

      let profiles: Profile[] = [me];
      let couriers: Courier[] = [];
      let subscriptions: Subscription[] = [];
      let deliveries: Delivery[] = [];
      let ratings: Rating[] = [];
      const loadFailures: string[] = [];
      const noteFailure = (label: string, error: unknown) => {
        if (!error) return;
        const e = error as { message?: string; code?: string };
        loadFailures.push(label);
        // Diagnostic honnête en console, jamais de donnée sensible.
        console.warn('[SOUTRAMOTOR] chargement:', label, e.code ?? '', e.message ?? '');
      };
      let addresses: SavedAddress[] = [];
      let supportReports: SupportReport[] = [];
      let businessRequests: BusinessRequest[] = [];
      let referrals: Referral[] = [];
      let promoCodes: PromoCode[] = [];
      const profilesById = new Map<string, Profile>([[me.id, me]]);

      const addProfiles = (rows: ProfileRow[]) => {
        for (const r of rows) {
          const existing = profilesById.get(r.id);
          const mapped = mapProfile(r);
          // Ne jamais écraser mon téléphone (get_my_profile) par un ''.
          profilesById.set(r.id, existing?.phone && !mapped.phone ? { ...mapped, phone: existing.phone, recoveryEmail: existing.recoveryEmail } : mapped);
        }
      };
      const fetchProfiles = async (ids: string[]) => {
        const wanted = [...new Set(ids)].filter((id) => id && !profilesById.has(id));
        if (!wanted.length) return;
        const { data } = await sb.from('profiles').select(PROFILE_COLS).in('id', wanted);
        if (data) addProfiles(data as ProfileRow[]);
      };
      const fetchPositions = async (courierIds: string[]) => {
        const wanted = [...new Set(courierIds)].filter(Boolean);
        if (!wanted.length) return;
        const { data } = await sb.from('courier_positions').select(POSITION_COLS).in('courier_id', wanted);
        for (const p of (data as PositionRow[] | null) ?? []) {
          positionsRef.current[p.courier_id] = { lat: p.lat, lng: p.lng, updatedAt: p.updated_at };
        }
      };
      const mapRows = (rows: DeliveryRow[]) =>
        rows.map((r) => mapDelivery(r, profilesById, positionsRef.current, codesRef.current, contactsRef.current));
      const dedupRows = (rows: DeliveryRow[]) => {
        const seen = new Set<string>();
        return rows.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
      };

      if (role === 'admin') {
        const [pRes, cQ, sRes, dQ] = await Promise.all([
          sb.from('profiles').select(PROFILE_COLS).limit(500),
          queryCouriers((cols) => sb.from('couriers').select(cols).limit(500)),
          sb.from('subscriptions').select(SUBSCRIPTION_COLS).order('created_at', { ascending: false }).limit(1000),
          queryDeliveries((cols) => sb.from('deliveries').select(cols).order('created_at', { ascending: false }).limit(300)),
        ]);
        noteFailure('profils', pRes.error); noteFailure('livreurs', cQ.error); noteFailure('abonnements', sRes.error); noteFailure('livraisons', dQ.error);
        if (pRes.data) {
          addProfiles(pRes.data as ProfileRow[]);
          profiles = [...profilesById.values()];
        }
        couriers = cQ.rows.map((r) => mapCourier(r, profilesById, positionsRef.current, docsRef.current));
        const byCourier = new Map<string, SubscriptionRow[]>();
        for (const r of (sRes.data as SubscriptionRow[] | null) ?? []) {
          const arr = byCourier.get(r.courier_id) ?? [];
          arr.push(r);
          byCourier.set(r.courier_id, arr);
        }
        subscriptions = [...byCourier.values()]
          .map((rows) => pickCurrentSubscription(rows))
          .filter((s): s is Subscription => Boolean(s));
        historyOffsetRef.current = dQ.rows.length;
        setHasMoreDeliveries(dQ.rows.length >= 300);
        deliveries = mapRows(dQ.rows);
        const [repRes, bizRes, promoRes] = await Promise.all([
          sb.from('support_reports').select(SUPPORT_COLS).order('created_at', { ascending: false }).limit(200),
          sb.from('business_requests').select(BUSINESS_COLS).order('created_at', { ascending: false }).limit(200),
          sb.from('promo_codes').select(PROMO_COLS).order('created_at', { ascending: false }).limit(200),
        ]);
        supportReports = ((repRes.data as SupportReportRow[] | null) ?? []).map((r) => mapSupportReport(r, profilesById));
        businessRequests = ((bizRes.data as BusinessRequestRow[] | null) ?? []).map((r) => mapBusinessRequest(r, profilesById));
        promoCodes = ((promoRes.data as PromoCodeRow[] | null) ?? []).map(mapPromoCode);
      } else if (role === 'courier') {
        const [myCourierQ, mySubRes] = await Promise.all([
          queryCouriers((cols) => sb.from('couriers').select(cols).eq('id', userId).maybeSingle().then((r) => ({ data: r.data ? [r.data] : [], error: r.error }))),
          // SOURCE UNIQUE rang 14 : jamais de reconstruction locale depuis
          // la table subscriptions pour MON état (gel/crédit différé).
          withServerTimeout(sb.rpc('get_my_subscription_state'), 20_000)
            .catch(() => ({ data: null, error: new Error('timeout') })),
        ]);
        noteFailure('profil livreur', myCourierQ.error); noteFailure('abonnement', mySubRes.error);
        const current = mySubRes.error ? null : mapMySubscriptionState(mySubRes.data, userId);
        subscriptions = current ? [current] : [];

        const courierRowRaw = myCourierQ.rows[0] ?? null;
        // Plaque vide = profil livreur EXISTANT mais incomplet : on le
        // garde visible pour que l'écran propose de compléter plaque /
        // ville / zone / documents, au lieu de faire comme s'il n'existait pas.
        const courierRow = courierRowRaw;
        let deliveryRows: DeliveryRow[] = [];
        if (courierRow) {
          // Mes documents (soi) pour le gate photo/pièce, sans les exposer.
          await fetchCourierDocuments(userId);
          const [mineQ, activeQ, pendingQ, cityQ] = await Promise.all([
            queryDeliveries((cols) => sb.from('deliveries').select(cols).eq('courier_id', userId).order('created_at', { ascending: false }).limit(100)),
            // Course active TOUJOURS récupérée, même ancienne (requête dédiée).
            queryDeliveries((cols) => sb.from('deliveries').select(cols).eq('courier_id', userId).in('status', ACTIVE_STATUSES).order('created_at', { ascending: false }).limit(20)),
            queryDeliveries((cols) => sb.from('deliveries').select(cols).eq('status', 'en_attente').eq('city', courierRow.city)
              .gte('pending_since', pendingCutoffIso()).order('created_at', { ascending: false }).limit(100))
              .then(async (q) => q.error
                ? queryDeliveries((cols) => sb.from('deliveries').select(cols).eq('status', 'en_attente').eq('city', courierRow.city)
                    .gte('created_at', pendingCutoffIso()).order('created_at', { ascending: false }).limit(100))
                : q),
            queryCouriers((cols) => sb.from('couriers').select(cols).eq('city', courierRow.city).limit(200)),
          ]);
          noteFailure('mes courses', mineQ.error); noteFailure('courses actives', activeQ.error); noteFailure('demandes', pendingQ.error);
          historyOffsetRef.current = mineQ.rows.length;
          setHasMoreDeliveries(mineQ.rows.length >= 100);
          deliveryRows = dedupRows([...activeQ.rows, ...mineQ.rows, ...pendingQ.rows])
            .sort((a, b) => b.created_at.localeCompare(a.created_at));
          await fetchProfiles(deliveryRows.map((d) => d.client_id));
          await fetchProfiles(cityQ.rows.map((c) => c.id));
          await fetchPositions([userId, ...cityQ.rows.map((c) => c.id)]);
          const byId = new Map<string, CourierRow>();
          for (const r of [...cityQ.rows, courierRow]) byId.set(r.id, r);
          couriers = [...byId.values()].map((r) => mapCourier(r, profilesById, positionsRef.current, docsRef.current));
          // Contacts des courses qui me sont assignées (client/destinataire).
          const assigned = deliveryRows.filter((d) => d.courier_id === userId && ACTIVE_STATUSES.includes(d.status)).slice(0, 20);
          await Promise.all(assigned.map((d) => fetchDeliveryContact(d.id)));
        }
        deliveries = mapRows(deliveryRows);
        profiles = [...profilesById.values()];
        const { data: myReferrals } = await sb.from('referrals').select(REFERRAL_COLS)
          .eq('referrer_courier_id', userId).order('created_at', { ascending: false });
        referrals = ((myReferrals as ReferralRow[] | null) ?? []).map(mapReferral);
      } else {
        // Client : historique borné + courses actives toujours récupérées.
        const [historyQ, activeQ] = await Promise.all([
          queryDeliveries((cols) => sb.from('deliveries').select(cols).eq('client_id', userId).order('created_at', { ascending: false }).limit(100)),
          queryDeliveries((cols) => sb.from('deliveries').select(cols).eq('client_id', userId)
            .in('status', ['en_attente', ...ACTIVE_STATUSES]).order('created_at', { ascending: false }).limit(20)),
        ]);
        noteFailure('historique', historyQ.error); noteFailure('courses actives', activeQ.error);
        historyOffsetRef.current = historyQ.rows.length;
        setHasMoreDeliveries(historyQ.rows.length >= 100);
        const deliveryRows = dedupRows([...activeQ.rows, ...historyQ.rows])
          .sort((a, b) => b.created_at.localeCompare(a.created_at));
        // Filet client : expirer mes demandes en attente depuis > 15 min
        // (pending_since) si la RPC serveur n'a pas encore tourné.
        for (const r of deliveryRows) {
          if (isStalePending({ status: r.status, createdAt: r.created_at, pendingSince: r.pending_since })) {
            // RPC uniquement : aucun UPDATE direct de statut. Si la RPC
            // échoue, la demande reste affichée en attente (expire_stale_
            // deliveries côté serveur la clôturera) — jamais un faux
            // « annulée » local.
            const rpc = await sb.rpc('client_cancel_delivery', { p_delivery_id: r.id });
            const cancelled = !rpc.error && (rpc.data === true || rpc.data === 'ok');
            if (cancelled) {
              r.status = 'annulee';
              r.admin_close_reason = EXPIRY_REASON;
            }
          }
        }
        const courierIds = deliveryRows.map((d) => d.courier_id).filter((x): x is string => Boolean(x));
        await fetchProfiles(courierIds);
        if (courierIds.length) {
          const courierQ = await queryCouriers((cols) => sb.from('couriers').select(cols).in('id', courierIds));
          await fetchPositions(courierIds);
          couriers = courierQ.rows.map((r) => mapCourier(r, profilesById, positionsRef.current, docsRef.current));
        }
        // Code (propriétaire) + contacts de mes courses récentes/actives.
        const mine = deliveryRows.filter((d) => d.status !== 'annulee').slice(0, 20);
        await Promise.all(mine.map((d) => fetchConfirmationCode(d.id)));
        const contactRows = deliveryRows
          .filter((d) => d.status === 'en_attente' || ACTIVE_STATUSES.includes(d.status)).slice(0, 20);
        await Promise.all(contactRows.map((d) => fetchDeliveryContact(d.id)));
        // Livreur assigné invisible en RLS (non vérifié) : le contact RPC
        // donne nom/téléphone/plaque — on synthétise sa fiche minimale.
        for (const r of deliveryRows) {
          if (!r.courier_id || couriers.some((c) => c.id === r.courier_id)) continue;
          const contact = contactsRef.current.get(r.id)?.contact;
          if (!contact?.courierName && !contact?.courierPlate) continue;
          const pos = positionsRef.current[r.courier_id];
          couriers.push({
            id: r.courier_id, name: contact.courierName ?? 'Livreur',
            phone: contact.courierPhone ?? '', plate: contact.courierPlate ?? '',
            city: r.city, zone: '', photoUrl: null, idCardUrl: null, idCardBackUrl: null,
            hasPhoto: null, hasIdCard: null, hasIdCardBack: null, verified: false, verificationStatus: 'en_attente', verificationMethod: null, verificationScore: null, verificationCheckedAt: null, suspended: false, verificationRefusedAt: null,
            online: false, lastSeenAt: null,
            position: pos ? { lat: pos.lat, lng: pos.lng } : null,
            positionUpdatedAt: pos?.updatedAt ?? null, positionAccuracyM: null,
            ratingAvg: 0, ratingCount: 0, referralCode: null,
            cancellationsCount: 0, createdAt: r.created_at,
          });
        }
        const { data: myRatings } = await sb.from('ratings').select(RATING_COLS).eq('client_id', userId);
        ratings = ((myRatings as RatingRow[] | null) ?? []).map(mapRating);
        deliveries = mapRows(deliveryRows);
        profiles = [...profilesById.values()];
        const [addrRes, repRes] = await Promise.all([
          sb.from('saved_addresses').select(ADDRESS_COLS).eq('client_id', userId).order('created_at', { ascending: false }),
          sb.from('support_reports').select(SUPPORT_COLS).eq('reporter_id', userId).order('created_at', { ascending: false }).limit(100),
        ]);
        addresses = ((addrRes.data as AddressRow[] | null) ?? []).map(mapAddress);
        supportReports = ((repRes.data as SupportReportRow[] | null) ?? []).map((r) => mapSupportReport(r, profilesById));
      }

      setState({
        profiles, couriers, subscriptions, deliveries, ratings,
        addresses, supportReports, businessRequests, referrals, promoCodes,
        session: { profileId: me.id, role },
      });
      if (loadFailures.length) {
        setLoadErrorBoth(`Certaines données n’ont pas pu être chargées : ${[...new Set(loadFailures)].join(', ')}. Touchez « Réessayer » pour recharger.`);
      }
      subscribeRealtime();
    })();
    loadingRef.current = run;
    run.finally(() => {
      if (loadingRef.current === run) loadingRef.current = null;
    }).catch(() => undefined);
    return run;
  };

  const scheduleRefresh = () => {
    if (refreshTimerRef.current) window.clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = window.setTimeout(() => {
      const uid = userIdRef.current;
      if (uid) void loadForUser(uid);
    }, 500);
  };

  const refresh = async () => {
    const uid = userIdRef.current;
    if (uid) await loadForUser(uid);
  };
  const refreshOrThrow = async () => {
    const uid = userIdRef.current;
    if (!uid) throw new Error('Session expirée');
    await withServerTimeout(loadForUser(uid), 25_000);
    if (loadErrorRef.current) throw new Error(loadErrorRef.current);
  };

  // ── Temps réel : recréé automatiquement si un canal tombe ─────────────────
  const scheduleRealtimeReconnect = () => {
    if (channelsIntentionalCloseRef.current || !userIdRef.current) return;
    if (realtimeRetryRef.current.timer) return;
    const attempt = realtimeRetryRef.current.attempt;
    const delay = Math.min(30_000, 2_000 * 2 ** attempt);
    realtimeRetryRef.current.attempt = attempt + 1;
    realtimeRetryRef.current.timer = window.setTimeout(() => {
      realtimeRetryRef.current.timer = null;
      cleanupChannels();
      if (userIdRef.current) {
        subscribeRealtime();
        void refresh(); // rattraper ce qui a pu être manqué pendant la coupure
      }
    }, delay);
  };

  const subscribeRealtime = () => {
    if (channelsRef.current.length) return;
    channelsIntentionalCloseRef.current = false;
    const onStatus = (status: string) => {
      if (status === 'SUBSCRIBED') {
        realtimeRetryRef.current.attempt = 0;
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        scheduleRealtimeReconnect();
      }
    };
    const deliveriesChannel = sb
      .channel('soutra-deliveries')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'deliveries' }, () => scheduleRefresh())
      .subscribe(onStatus);
    const subsChannel = sb
      .channel('soutra-subscriptions')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'subscriptions' }, () => scheduleRefresh())
      .subscribe(onStatus);
    const positionsChannel = sb
      .channel('soutra-positions')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'courier_positions' }, (payload) => {
        const row = payload.new as PositionRow;
        if (!row || !row.courier_id) return;
        positionsRef.current[row.courier_id] = { lat: row.lat, lng: row.lng, updatedAt: row.updated_at };
        setState((s) => ({
          ...s,
          couriers: s.couriers.map((c) =>
            c.id === row.courier_id
              ? { ...c, position: { lat: row.lat, lng: row.lng }, positionUpdatedAt: row.updated_at }
              : c,
          ),
          deliveries: s.deliveries.map((d) => {
            if (d.courierId !== row.courier_id || d.status !== 'en_route') return d;
            // Âge réel : une position déjà périmée à la réception ne
            // produit pas une progression présentée comme actuelle.
            return {
              ...d,
              progress: isPositionStale(row.updated_at)
                ? null
                : progressFor(d.status, d.pickup, d.dropoff, { lat: row.lat, lng: row.lng }),
            };
          }),
        }));
      })
      .subscribe(onStatus);
    channelsRef.current = [deliveriesChannel, subsChannel, positionsChannel];
  };

  const cleanupChannels = () => {
    channelsIntentionalCloseRef.current = true;
    for (const ch of channelsRef.current) void sb.removeChannel(ch);
    channelsRef.current = [];
  };

  // ── GPS global (store) : survit à la navigation, heartbeat 30 s ───────────
  const sendHeartbeat = async (lat: number, lng: number): Promise<boolean> => {
    const me = myProfile();
    if (!me) return false;
    // C9 : ne jamais renvoyer une position périmée avec updated_at=now.
    // Sans fix de moins de 60 s, on ne transmet rien : la position vieillit
    // honnêtement côté serveur au lieu de paraître « en direct ».
    const fix = lastFixRef.current;
    const fixAgeMs = fix ? Date.now() - fix.at : Infinity;
    // Âge négatif = horloge incohérente : on ne transmet pas un futur.
    if (!fix || fixAgeMs > 60_000 || fixAgeMs < -5_000) return false;
    const [{ error }, { error: upsertError }] = await Promise.all([
      withServerTimeout(sb.rpc('courier_heartbeat'), 10_000).catch(() => ({ error: new Error('timeout') })),
      // Horodatage RÉEL du fix, pas l'heure d'envoi (M6).
      withServerTimeout(sb.from('courier_positions')
        .upsert({ courier_id: me.id, lat, lng, updated_at: new Date(fix.at).toISOString() }, { onConflict: 'courier_id' }), 10_000)
        .catch(() => ({ error: new Error('timeout') })),
    ]);
    return !upsertError && (!error || isMissingRpcError(error));
  };

  const handleFix = (lat: number, lng: number, fixAtMs?: number, accuracyM?: number | null) => {
    const me = myProfile();
    if (!me) return;
    // Âge RÉEL du fix GPS (pos.timestamp), pas l'heure de réception :
    // un fix en cache de 10 min ne doit pas paraître tout frais.
    // Âge réel, JAMAIS clampé : un fix « dans le futur » (horloge
    // décalée) doit rester visible comme incohérent (M6), pas paraître frais.
    const at = fixAtMs && Number.isFinite(fixAtMs) ? fixAtMs : Date.now();
    const nowIso = new Date(at).toISOString();
    const accuracy = accuracyM !== undefined && accuracyM !== null && Number.isFinite(accuracyM) && accuracyM >= 0
      ? Math.round(accuracyM) : null;
    lastFixRef.current = { lat, lng, at, accuracyM: accuracy };
    if (at - Date.now() > 5_000) {
      setGpsStatus('unavailable');
      setGpsError('Heure GPS incohérente (horloge du téléphone décalée) : règle l’heure automatique du téléphone, ta position n’est pas présentée comme actuelle.');
    } else if (Date.now() - at > 60_000) {
      setGpsStatus('unavailable');
      setGpsError('Ta position GPS ne se met plus à jour : vérifie que la localisation du téléphone est activée.');
    } else {
      setGpsStatus('ok');
      setGpsError(null);
    }
    positionsRef.current[me.id] = { lat, lng, updatedAt: nowIso };
    setState((s) => ({
      ...s,
      couriers: s.couriers.map((x) =>
        x.id === me.id ? { ...x, position: { lat, lng }, positionUpdatedAt: nowIso, positionAccuracyM: accuracy } : x,
      ),
      deliveries: s.deliveries.map((d) =>
        d.courierId === me.id && d.status === 'en_route'
          ? {
              ...d,
              progress: isPositionStale(nowIso)
                ? null
                : progressFor(d.status, d.pickup, d.dropoff, { lat, lng }),
            }
          : d,
      ),
    }));
    // Transmission seulement en ligne ou en course (promesse affichée au
    // livreur) : le fix de contrôle avant « Passer en ligne » ne part pas
    // au serveur tant que le passage en ligne n'est pas confirmé — c'est
    // setOnline qui envoie alors explicitement le heartbeat.
    const meCourier = stateRef.current.couriers.find((x) => x.id === me.id);
    const gpsTransmissible = Boolean(meCourier?.online)
      || stateRef.current.deliveries.some(
        (d) => d.courierId === me.id && ACTIVE_STATUSES.includes(d.status),
      );
    if (gpsTransmissible && at - Date.now() <= 5_000) {
      const sinceSend = Date.now() - lastPosSentRef.current;
      const prevSent = lastSentPosRef.current;
      // Distance réelle parcourue depuis la dernière transmission (mètres).
      const movedM = prevSent ? haversineKm(prevSent, { lat, lng }) * 1000 : Infinity;
      // Envoi immédiat si le livreur a avancé de 25 m ou plus (le client voit
      // la moto progresser sans attendre), sinon au moins toutes les 4 s ;
      // jamais plus d'un envoi toutes les 1,5 s pour ne pas saturer le serveur.
      const movedEnough = movedM >= 25 && sinceSend >= 1_500;
      if (sinceSend >= POSITION_SEND_MS || movedEnough) {
        lastPosSentRef.current = Date.now();
        lastSentPosRef.current = { lat, lng };
        void sendHeartbeat(lat, lng);
      }
    }
  };

  const stopGps = () => {
    gpsWatchRef.current?.();
    gpsWatchRef.current = null;
    if (heartbeatRef.current) window.clearInterval(heartbeatRef.current);
    heartbeatRef.current = null;
    setGpsStatus((s) => (s === 'denied' || s === 'unavailable' ? s : 'idle'));
  };

  const startGps = () => {
    if (gpsWatchRef.current !== null) return;
    setGpsStatus((s) => (s === 'ok' ? s : 'requesting'));
    // Suivi GPS précis, avec bascule automatique en position approximative
    // (Wi-Fi/réseau) si le précis est indisponible ou trop lent — sur
    // ordinateur sans GPS, l'ancien suivi haute précision seul échouait
    // définitivement. Messages vrais par cause (refus / introuvable /
    // trop lent), jamais « Ma position GPS ✓ » à tort.
    gpsWatchRef.current = watchPositionWithFallback({
      audience: 'courier',
      onFix: (fix) => handleFix(fix.lat, fix.lng, fix.at, fix.accuracyM),
      onFallback: () => {
        // Bascule en cours : recherche, pas encore une erreur définitive.
        // Le dernier fix est effacé (C9) : pas de retransmission périmée.
        lastFixRef.current = null;
        setGpsStatus('requesting');
        setGpsError(null);
      },
      onFailure: (failure) => {
        // C9 : une erreur GPS efface le dernier fix — le heartbeat ne doit
        // plus retransmettre une position morte comme si elle était fraîche.
        lastFixRef.current = null;
        if (failure.kind === 'denied') {
          // Le suivi est arrêté par le helper : libérer la référence pour
          // qu'un nouvel essai (après autorisation) puisse le relancer.
          gpsWatchRef.current = null;
          setGpsStatus('denied');
        } else {
          setGpsStatus('unavailable');
        }
        setGpsError(failure.message);
      },
    });
    if (!heartbeatRef.current) {
      heartbeatRef.current = window.setInterval(() => {
        const fix = lastFixRef.current;
        const now = Date.now();
        // Seulement un fix récent (< 60 s) : sinon silence honnête.
        if (fix && now - fix.at <= 60_000 && now - fix.at >= -5_000) {
          void sendHeartbeat(fix.lat, fix.lng);
          return;
        }
        if (fix) {
          // Position périmée : l'écran ne doit plus dire « Ma position GPS ✓ ».
          setGpsStatus((st) => (st === 'ok' ? 'unavailable' : st));
          setGpsError('Ta position GPS ne se met plus à jour : vérifie que la localisation de l’appareil est activée et sors à l’air libre. Sans position transmise, tu ne reçois pas les offres proches.');
        }
        // Chien de garde : sur certains téléphones, Android coupe le suivi
        // en silence (veille, changement de réseau). Sans nouveau fix depuis
        // 45 s, on relance le suivi tout seul, au plus une fois par minute.
        const lastAt = fix ? fix.at : 0;
        if (now - lastAt >= 45_000 && now - lastGpsRestartRef.current >= 60_000) {
          lastGpsRestartRef.current = now;
          gpsWatchRef.current?.();
          gpsWatchRef.current = null;
          startGps();
        }
      }, HEARTBEAT_MS);
    }
  };

  // Le GPS tourne dès que le livreur est en ligne OU a une course active,
  // quel que soit l'écran affiché (avant : arrêté à l'ouverture du détail).
  const gpsNeeded =
    state.session?.role === 'courier' &&
    Boolean(
      state.couriers.find((c) => c.id === state.session?.profileId)?.online ||
      state.deliveries.some(
        (d) => d.courierId === state.session?.profileId && ACTIVE_STATUSES.includes(d.status),
      ),
    );
  useEffect(() => {
    if (gpsNeeded) startGps();
    else stopGps();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpsNeeded]);

  // Ecran maintenu allume pendant le service : sur Android, la mise en veille
  // du telephone suspend la page et le GPS s'arrete. Ce verrou garde l'app
  // active, donc la position continue de partir toute seule, sans aucune
  // action du livreur.
  useEffect(() => {
    if (!gpsNeeded || typeof navigator === 'undefined') return;
    type WakeSentinel = { release?: () => Promise<void>; addEventListener?: (t: string, f: () => void) => void };
    const api = (navigator as unknown as { wakeLock?: { request: (t: string) => Promise<WakeSentinel> } }).wakeLock;
    if (!api?.request) return;
    let sentinel: WakeSentinel | null = null;
    let cancelled = false;
    const acquire = async () => {
      try {
        const lock = await api.request('screen');
        if (cancelled) { void lock.release?.(); return; }
        sentinel = lock;
        lock.addEventListener?.('release', () => { sentinel = null; });
      } catch {
        // Refuse (economie de batterie) : aucune consequence bloquante.
      }
    };
    void acquire();
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !sentinel) void acquire();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      void sentinel?.release?.();
      sentinel = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpsNeeded]);

  // ── Session : restauration au démarrage ────────────────────────────────────
  useEffect(() => {
    let mounted = true;
    if (typeof window !== 'undefined' && window.location.hash.includes('type=recovery')) {
      setPasswordRecovery(true);
    }
    sb.auth.getSession().then(async ({ data }) => {
      if (data.session?.user) {
        // Chargement initial borné : jamais d'écran bloqué sans réessayer.
        try {
          await Promise.race([
            loadForUser(data.session.user.id),
            new Promise((_, reject) => window.setTimeout(() => reject(new Error('timeout')), 25_000)),
          ]);
        } catch {
          setLoadErrorBoth('Le chargement a pris trop de temps (connexion lente). Touchez « Réessayer ».');
        }
      }
      if (mounted) setAuthReady(true);
    }).catch(() => {
      if (mounted) setAuthReady(true);
    });
    const { data: listener } = sb.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY') setPasswordRecovery(true);
      if (event === 'SIGNED_IN' && session?.user && userIdRef.current !== session.user.id) {
        void loadForUser(session.user.id);
      }
      if (event === 'SIGNED_OUT') {
        cleanupChannels();
        stopGps();
        profileRef.current = null;
        userIdRef.current = null;
        positionsRef.current = {};
        codesRef.current.clear();
        contactsRef.current.clear();
        docsRef.current.clear();
        setLoadErrorBoth(null);
        setState(EMPTY_STATE);
      }
    });
    return () => {
      mounted = false;
      listener.subscription.unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Polling de secours 20 s : courses actives / demandes en attente ───────
  // (expiration 15 min à l'heure + filet si le Realtime est tombé).
  useEffect(() => {
    const timer = window.setInterval(() => {
      const uid = userIdRef.current;
      if (!uid) return;
      const relevant = stateRef.current.deliveries.some(
        (d) => d.status === 'en_attente' || ACTIVE_STATUSES.includes(d.status),
      );
      if (relevant) void loadForUser(uid);
    }, 20_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Retour paiement SasPay : vérification bornée, jamais « reçu » sans DB ─
  const clearPaymentTimers = () => {
    paymentTimersRef.current.forEach((t) => window.clearTimeout(t));
    paymentTimersRef.current = [];
  };

  // Session SasPay courante persistée (survit au retour de la page de
  // paiement) : baseline capturée AVANT de partir payer. La confirmation
  // exige un changement POSTÉRIEUR au départ de CETTE session — un
  // abonnement SasPay préexistant ne confirme jamais à lui seul (M15).
  const PAYMENT_SESSION_KEY = 'soutra-saspay-session';
  const savePaymentSession = () => {
    try {
      if (paymentSessionRef.current) {
        window.sessionStorage.setItem(PAYMENT_SESSION_KEY, JSON.stringify(paymentSessionRef.current));
      } else {
        window.sessionStorage.removeItem(PAYMENT_SESSION_KEY);
      }
    } catch { /* stockage indisponible : la mémoire suffit pour cette page */ }
  };
  const loadPaymentSession = () => {
    if (paymentSessionRef.current) return paymentSessionRef.current;
    try {
      const raw = window.sessionStorage.getItem(PAYMENT_SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as {
        startedAt: number; sessionId: string | null; courierId: string;
        baselineValidated: string | null; baselineEnds: number;
      } | null;
      if (parsed && typeof parsed.startedAt === 'number'
        && Date.now() - parsed.startedAt < 2 * 3600_000) {
        paymentSessionRef.current = parsed;
        return parsed;
      }
    } catch { /* illisible : on repart sans session */ }
    return null;
  };
  /** Capture la baseline avant l'ouverture du checkout SasPay. */
  const capturePaymentSession = (sessionId: string | null = null) => {
    const me = myProfile();
    if (!me) return;
    const existing = loadPaymentSession();
    if (existing && existing.courierId === me.id && Date.now() - existing.startedAt < 30 * 60_000) {
      if (sessionId && !existing.sessionId) { existing.sessionId = sessionId; savePaymentSession(); }
      return; // même session en cours : ne pas recapturer une baseline plus récente
    }
    const baseline = stateRef.current.subscriptions.find((x) => x.courierId === me.id);
    paymentSessionRef.current = {
      startedAt: Date.now(),
      sessionId,
      courierId: me.id,
      baselineValidated: baseline
        ? `${baseline.status}|${baseline.usable === true}|${baseline.effectiveEndsAt ?? baseline.endsAt ?? ''}|${baseline.deferredDays ?? 0}`
        : null,
      baselineEnds: baseline?.endsAt ? new Date(baseline.endsAt).getTime() : 0,
    };
    savePaymentSession();
  };

  const beginPaymentReturnCheck = () => {
    clearPaymentTimers();
    const me = myProfile();
    const session = loadPaymentSession();
    // Sans session capturée (retour direct), la baseline est MAINTENANT :
    // seul un changement postérieur confirmera, jamais l'existant.
    if (!session || (me && session.courierId !== me.id)) capturePaymentSession();
    const sess = paymentSessionRef.current;
    const baselineEnds = sess?.baselineEnds ?? 0;
    const baselineValidated = sess?.baselineValidated ?? null;
    const sessionStartedAt = sess?.startedAt ?? Date.now();
    setPaymentReturnStatus('verifying');
    const startedAt = Date.now();
    const check = async () => {
      await refresh();
      const courierId = myProfile()?.id;
      const sub = courierId
        ? stateRef.current.subscriptions.find((x) => x.courierId === courierId)
        : undefined;
      void sessionStartedAt;
      const stateSignature = sub
        ? `${sub.status}|${sub.usable === true}|${sub.effectiveEndsAt ?? sub.endsAt ?? ''}|${sub.deferredDays ?? 0}`
        : null;
      const confirmed =
        isSubscriptionActive(sub) &&
        // Changement lié à CETTE session, lu dans la source unique :
        // état différent de la baseline capturée avant le départ ET fin
        // effective prolongée (ou première activation). Un abonnement
        // préexistant inchangé ne confirme jamais.
        stateSignature !== baselineValidated &&
        Boolean(sub?.endsAt) &&
        new Date(sub!.endsAt!).getTime() > baselineEnds;
      if (confirmed) {
        clearPaymentTimers();
        paymentSessionRef.current = null;
        savePaymentSession();
        setPaymentReturnStatus('confirmed');
        return;
      }
      if (Date.now() - startedAt >= PAYMENT_VERIFY_MS) {
        clearPaymentTimers();
        // Message neutre : on ne sait pas si le paiement a été refusé,
        // abandonné ou s'il arrive encore — l'écran propose de réessayer.
        setPaymentReturnStatus('unconfirmed');
        return;
      }
      paymentTimersRef.current.push(window.setTimeout(() => void check(), PAYMENT_POLL_MS));
    };
    paymentTimersRef.current.push(window.setTimeout(() => void check(), 0));
  };

  // ── Auth ───────────────────────────────────────────────────────────────────

  const signIn = async (phone: string, password: string): Promise<string | null> => {
    const email = syntheticEmail(phone);
    if (!email) return 'Numéro de téléphone invalide : entrez un numéro ivoirien à 10 chiffres (ex. 0707070707).';
    const { data, error } = await withServerTimeout(sb.auth.signInWithPassword({ email, password })).catch(() => ({ data: { user: null }, error: new Error('timeout') }));
    if (error || !data.user) {
      const msg = (error?.message ?? '').toLowerCase();
      if (msg.includes('fetch') || msg.includes('network') || msg.includes('failed')) {
        return 'Problème de connexion : vérifiez votre internet et réessayez.';
      }
      return 'Numéro ou mot de passe incorrect. Si vous n’avez pas encore de compte, créez-en un via « Inscription ».';
    }
    await loadForUser(data.user.id);
    if (!profileRef.current) return 'Votre profil est introuvable. Contactez l’administration SOUTRAMOTOR.';
    return null;
  };

  const signUp = async (
    phone: string, password: string, name: string, role: 'client' | 'courier',
  ): Promise<string | null> => {
    const national = normalizeCiPhone(phone);
    if (!national) return 'Numéro de téléphone invalide : entrez un numéro ivoirien à 10 chiffres (ex. 0707070707).';
    if (!password || password.length < 8) return 'Mot de passe trop court : 8 caractères minimum.';
    if (!name.trim()) return 'Votre nom est obligatoire.';
    if (name.trim().length > 80) return 'Ton nom est trop long (80 caractères maximum).';
    const { data, error } = await withServerTimeout(sb.functions.invoke('register-user', {
      body: { phone: national, password, name: name.trim(), role },
    }), 30_000).catch(() => ({ data: null, error: new Error('timeout') }));
    if (error) {
      let message = 'L’inscription a échoué. Vérifiez votre connexion internet et réessayez.';
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.json === 'function') {
        try {
          const j = (await ctx.json()) as { error?: string };
          if (j?.error) message = frenchServerError(j.error, message);
        } catch {
          /* corps illisible : on garde le message générique */
        }
      }
      return message;
    }
    if (data && typeof data === 'object' && 'error' in data && (data as { error?: unknown }).error) {
      return frenchServerError(String((data as { error: unknown }).error), 'L’inscription a échoué. Vérifiez votre connexion internet et réessayez.');
    }
    return signIn(phone, password);
  };

  const logout = async (): Promise<void> => {
    const courier = myCourierFromState();
    stopGps();
    clearPaymentTimers();
    setPaymentReturnStatus('idle');
    // Offline SERVEUR avant signOut (avant : « EN LIGNE » fantôme après
    // déconnexion). Borné à 4 s pour ne jamais bloquer la déconnexion.
    if (courier?.online) {
      // C1 : hors-ligne SERVEUR via la RPC (l'UPDATE direct est gelé par
      // le trigger protect_courier_columns et ne coupait rien).
      await Promise.race([
        sb.rpc('courier_set_online', { p_online: false }).then(() => undefined, () => undefined),
        new Promise((resolve) => window.setTimeout(resolve, 4_000)),
      ]);
    }
    cleanupChannels();
    profileRef.current = null;
    userIdRef.current = null;
    positionsRef.current = {};
    codesRef.current.clear();
    contactsRef.current.clear();
    docsRef.current.clear();
    lastFixRef.current = null;
    setLoadErrorBoth(null);
    setGpsStatus('idle');
    setGpsError(null);
    setPasswordRecovery(false);
    setState(EMPTY_STATE);
    // Ce téléphone ne doit plus recevoir les alertes de ce compte.
    await unregisterPushToken().catch(() => undefined);
    await sb.auth.signOut().catch(() => undefined);
  };


  const requestRestitutionImpl = async (id: string, reason?: string): Promise<string | null> => {
    return guard(`restitution:${id}`, 'Opération déjà en cours…', async () => {
      const { data, error } = await withServerTimeout(sb.rpc('request_restitution', {
        p_delivery_id: id,
        p_reason: reason?.trim() || null,
      }));
      if (error) return 'La demande de restitution n’a pas abouti (problème de connexion). Réessayez.';
      const result = String(data);
      if (result === 'ok' || data === true) {
        await refresh();
        return null;
      }
      if (result === 'already_requested') {
        await refresh();
        return null; // déjà en restitution : ce n'est pas un échec
      }
      if (result === 'reason_required') return 'Explique le problème en quelques mots : le motif de restitution est obligatoire.';
      if (result === 'bad_status') return 'Cette course ne peut pas passer en restitution à ce stade.';
      if (result === 'not_assigned') return 'Cette course ne vous est plus assignée.';
      if (result === 'not_found') return 'Cette course n’existe plus.';
      return 'La demande de restitution n’a pas abouti. Réessayez.';
    });
  };

  // Le livreur confirme avoir rapporté le colis (RPC
  // courier_confirm_restitution(p_delivery_id) -> 'ok' |
  // 'already_confirmed' | 'not_found' | 'not_assigned' | 'bad_status').
  // Ne clôture PAS la course : l'administration vérifie puis clôture
  // (admin_close_restitution). Aucun UPDATE direct de statut.
  const confirmRestitutionImpl = async (id: string): Promise<string | null> => {
    return guard(`restitution-confirm:${id}`, 'Opération déjà en cours…', async () => {
      try {
        const { data, error } = await withServerTimeout(
          sb.rpc('courier_confirm_restitution', { p_delivery_id: id }),
        );
        if (error) return 'La confirmation n’a pas abouti (problème de connexion). Réessayez.';
        const result = String(data);
        if (result === 'ok' || result === 'already_confirmed') {
          await refresh();
          return null;
        }
        if (result === 'bad_status') return 'Cette course n’est pas en restitution : la confirmation est impossible à ce stade.';
        if (result === 'not_assigned') return 'Cette course ne vous est plus assignée.';
        if (result === 'not_found') return 'Cette course n’existe plus.';
        return 'La confirmation n’a pas abouti. Réessayez.';
      } catch {
        return 'La confirmation n’a pas abouti (problème de connexion). Réessayez.';
      }
    });
  };

  // Vérification automatique IA (C-3) : promesse unique partagée — les
  // appels concurrents (inscription, profil, relance a_renvoyer) attendent
  // LE MÊME appel au lieu d'en lancer plusieurs. Timeout 60 s, message
  // honnête sans prétendre que l'admin a reçu quoi que ce soit.
  const requestAiVerificationImpl = (): Promise<string> => {
    if (aiPromiseRef.current) return aiPromiseRef.current;
    let promise!: Promise<string>;
    promise = (async (): Promise<string> => {
      try {
        const { data, error } = await withServerTimeout(
          sb.functions.invoke('verify-courier-documents', { body: {} }), 60_000,
        );
        await refresh();
        if (error) {
          return 'Vérification automatique indisponible pour le moment : ton dossier reste enregistré, l’administration pourra le vérifier. Tu n’as rien d’autre à faire.';
        }
        const msg = (data as { message?: string } | null)?.message;
        return msg ?? 'Dossier en cours de vérification automatique (IA, administration en cas de doute).';
      } catch {
        await refresh().catch(() => undefined);
        return 'La vérification automatique prend plus de temps que prévu : ton dossier reste enregistré et son statut se mettra à jour tout seul. Actualise dans quelques minutes.';
      } finally {
        if (aiPromiseRef.current === promise) aiPromiseRef.current = null;
      }
    })();
    aiPromiseRef.current = promise;
    return promise;
  };

  const store = useMemo<Store>(() => ({
    state,
    authReady,
    loadError,
    gpsStatus,
    gpsError,
    paymentReturnStatus,
    passwordRecovery,
    hasMoreDeliveries,
    currentProfile: state.session
      ? state.profiles.find((p) => p.id === state.session?.profileId) ?? null
      : null,
    currentCourier: state.session
      ? state.couriers.find((c) => c.id === state.session?.profileId) ?? null
      : null,

    signIn,
    signUp,
    logout,
    refresh,
    refreshData: refresh,
    refreshOrThrow,
    beginPaymentReturnCheck,

    // ── Mot de passe / e-mail de récupération ────────────────────────────────

    async setRecoveryEmail(email) {
      const me = myProfile();
      const trimmed = email.trim().toLowerCase();
      if (!me) return 'Session expirée : reconnectez-vous.';
      if (trimmed.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return 'Adresse e-mail invalide (120 caractères maximum).';
      // C14 : NE JAMAIS changer l'e-mail Auth. La connexion reconstruit
      // l'e-mail synthétique phone…@soutramotor.app : changer l'e-mail
      // Auth cassait la connexion par téléphone (« mot de passe
      // incorrect » avec le bon mot de passe). On stocke donc l'adresse
      // UNIQUEMENT dans le profil (recovery_email), comme preuve
      // d'identité auprès du support — avertissement honnête à l'écran.
      const { data, error } = await withServerTimeout(
        sb.rpc('set_recovery_email', { p_email: trimmed }),
      ).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || (typeof data === 'string' && data !== 'ok')) {
        // Repli : écriture directe de la seule colonne recovery_email.
        const { error: profileError } = await withServerTimeout(sb.from('profiles')
          .update({ recovery_email: trimmed }).eq('id', me.id)).catch(() => ({ error: new Error('timeout') }));
        if (profileError) return frenchServerError(profileError, 'L’e-mail de récupération n’a pas pu être enregistré. Réessayez.');
      }
      profileRef.current = { ...me, recoveryEmail: trimmed };
      setState((st) => ({
        ...st,
        profiles: st.profiles.map((p) => (p.id === me.id ? { ...p, recoveryEmail: trimmed } : p)),
      }));
      return null;
    },

    async requestPasswordReset(phone, email) {
      const trimmed = email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return 'Adresse e-mail invalide.';
      if (!normalizeCiPhone(phone)) return 'Entre ton numéro de téléphone du compte (10 chiffres).';
      // Rang 21 : Edge Function password-reset — si numéro + e-mail de
      // récupération correspondent, le lien Supabase Auth part vers cet
      // e-mail. Réponse générique anti-énumération ; 503 = envoi e-mail
      // pas encore configuré côté serveur (dit honnêtement, support).
      try {
        const base = SUPABASE_URL.replace(/\/$/, '');
        const anon = SUPABASE_ANON_KEY;
        const res = await withServerTimeout(fetch(`${base}/functions/v1/password-reset`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', apikey: anon, Authorization: `Bearer ${anon}` },
          body: JSON.stringify({ phone, recoveryEmail: trimmed }),
        }));
        if (res.status === 503) {
          return 'L’envoi automatique du lien n’est pas encore activé sur le serveur. Contacte le support WhatsApp depuis le numéro du compte, avec ton e-mail de récupération : l’administration réinitialisera ton mot de passe.';
        }
        const data = await res.json().catch(() => null);
        return data?.message ?? 'Si ce numéro et cet e-mail correspondent à un compte, un lien vient d’être envoyé à cet e-mail.';
      } catch {
        return 'Problème de connexion : vérifie ton internet puis réessaie.';
      }
    },

    async changePassword(newPassword, currentPassword) {
      if (!newPassword || newPassword.length < 8) return 'Mot de passe trop court : 8 caractères minimum.';
      // Formulaire sécurité unique : si le mot de passe actuel est fourni,
      // il est vérifié par reconnexion avant tout changement (sinon
      // n'importe qui avec le téléphone déverrouillé pourrait le changer).
      // Sans actuel = session de récupération par lien, déjà authentifiée.
      if (currentPassword !== undefined) {
        const me = myProfile();
        const authEmail = me ? syntheticEmail(me.phone) : null;
        if (!authEmail) return 'Session expirée : reconnectez-vous.';
        const { error: signErr } = await withServerTimeout(
          sb.auth.signInWithPassword({ email: authEmail, password: currentPassword }),
        ).catch(() => ({ error: new Error('timeout') }));
        if (signErr) return 'Mot de passe actuel incorrect : le mot de passe n’a pas été modifié.';
      }
      const { error } = await withServerTimeout(sb.auth.updateUser({ password: newPassword }))
        .catch(() => ({ error: new Error('timeout') }));
      if (error) return frenchServerError(error, 'Le mot de passe n’a pas pu être modifié. Réessayez.');
      setPasswordRecovery(false);
      return null;
    },

    // ── Client ───────────────────────────────────────────────────────────────

    async createDelivery(input) {
      const me = myProfile();
      if (!me) throw new Error('Session expirée : reconnectez-vous.');
      if (isSamePoint(input.pickup, input.dropoff) || haversineKm(input.pickup, input.dropoff) < 0.05) {
        throw new Error('Le point de départ et la destination sont identiques : précisez deux lieux différents.');
      }
      if (!input.recipientPhone.trim()) throw new Error('Le téléphone du destinataire est obligatoire.');
      if (!normalizeCiPhone(input.recipientPhone)) {
        throw new Error('Le téléphone du destinataire semble invalide : numéro ivoirien à 10 chiffres attendu.');
      }
      if (!input.recipientName.trim()) throw new Error('Le nom du destinataire est obligatoire.');
      if (input.recipientName.trim().length > 80) throw new Error('Le nom du destinataire est trop long (80 caractères maximum).');
      if (input.pickupLabel.trim().length < 3 || input.dropoffLabel.trim().length < 3) {
        throw new Error('Précise les deux adresses (retrait et destination).');
      }
      if (input.pickupLabel.length > 200 || input.dropoffLabel.length > 200) {
        throw new Error('Une adresse est trop longue (200 caractères maximum).');
      }
      if ((input.parcelDescription ?? '').length > 300) {
        throw new Error('La description du colis est trop longue (300 caractères maximum).');
      }
      if (input.parcelPhotoUrl) {
        if (input.parcelPhotoUrl.length > 500000 || !/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(input.parcelPhotoUrl)) {
          throw new Error('La photo du colis est invalide ou trop lourde. Retire-la puis réessaie.');
        }
      }
      // C16 : ville choisie respectée + distance maximale raisonnable.
      const distanceError = deliveryDistanceError(input.city, input.pickup, input.dropoff);
      if (distanceError) throw new Error(distanceError);
      const speed: DeliverySpeed = input.speed === 'urgent' ? 'urgent' : 'standard';
      if (!Number.isFinite(input.price) || input.price < 800 || (speed === 'urgent' && input.price < 1200)) {
        throw new Error('Le prix n’est pas encore calculé : patientez une seconde puis réessayez.');
      }
      // Prix envoyé ≥ plancher serveur haversine ×1,0 : le serveur
      // REJETTE tout prix sous ce plancher (pas de greatest silencieux).
      // Le repli distance routière est ×1,35 (geo.ts), autre chose.
      const effectivePrice = Math.max(
        input.price,
        serverPriceFloor(haversineKm(input.pickup, input.dropoff), speed),
      );
      // Idempotence : même demande réessayée (réponse réseau perdue,
      // double tap) = même idempotency_key, jamais deux demandes.
      const signature = JSON.stringify([
        me.id, input.city, input.pickup, input.dropoff, input.pickupLabel,
        input.dropoffLabel, input.parcelDescription, input.parcelPhotoUrl ?? '', effectivePrice, speed,
        input.recipientName, input.recipientPhone,
      ]);
      if (createInFlightRef.current?.signature === signature) {
        return createInFlightRef.current.promise;
      }
      // Anti-doublon lié au contenu (C-2) : la même demande vient d'être
      // créée il y a moins de 5 min → on rend LA demande existante au
      // lieu d'en créer une deuxième. « Nouvelle livraison » efface
      // cette empreinte pour autoriser une demande identique voulue.
      const lastSuccess = createLastSuccessRef.current;
      if (lastSuccess?.signature === signature && Date.now() - lastSuccess.at < 5 * 60_000) {
        const existing = stateRef.current.deliveries.find((d) => d.id === lastSuccess.deliveryId);
        if (existing && existing.status !== 'annulee') return existing;
      }
      const promise = (async (): Promise<Delivery> => {
        const key =
          input.idempotencyKey ??
          (createAttemptRef.current?.signature === signature
            ? createAttemptRef.current.key
            : uuidv4());
        createAttemptRef.current = { signature, key };
        const id = uuidv4();
        const code = newConfirmationCode();
        const nowIso = new Date().toISOString();
        const row: Record<string, unknown> = {
          id,
          client_id: me.id,
          courier_id: null,
          city: input.city,
          pickup_label: input.pickupLabel,
          pickup_lat: input.pickup.lat,
          pickup_lng: input.pickup.lng,
          dropoff_label: input.dropoffLabel,
          dropoff_lat: input.dropoff.lat,
          dropoff_lng: input.dropoff.lng,
          parcel_description: input.parcelDescription,
          ...(input.parcelPhotoUrl ? { parcel_photo_url: input.parcelPhotoUrl } : {}),
          price: effectivePrice,
          speed,
          recipient_name: input.recipientName,
          recipient_phone: input.recipientPhone,
          confirmation_code: code,
          status: 'en_attente',
          pending_since: nowIso,
          idempotency_key: key,
        };
        let insertRes = await withServerTimeout(sb.from('deliveries').insert(row).select('id, created_at').single(), 20_000)
          .catch(() => ({ data: null, error: new Error('timeout') }));
        const insertMsg = String(insertRes.error?.message ?? '');
        if (
          insertRes.error &&
          (insertMsg.includes('idempotency_key') || insertMsg.includes('pending_since') ||
            insertMsg.includes('speed'))
        ) {
          // Migration pas encore appliquée : même demande, sans les
          // nouvelles colonnes (l'idempotence serveur viendra avec elle).
          delete row.pending_since;
          delete row.idempotency_key;
          delete row.speed;
          insertRes = await withServerTimeout(sb.from('deliveries').insert(row).select('id, created_at').single(), 20_000)
            .catch(() => ({ data: null, error: new Error('timeout') }));
        }
        const { data: inserted, error } = insertRes;
        if (error) {
          // Conflit d'idempotence : la demande existe déjà côté serveur
          // (premier envoi réussi, réponse perdue) → on la récupère.
          const existingQ = await queryDeliveries((cols) =>
            sb.from('deliveries').select(cols).eq('idempotency_key', key).eq('client_id', me.id).maybeSingle()
              .then((r) => ({ data: r.data ? [r.data] : [], error: r.error })));
          const existing = existingQ.rows[0];
          if (existing) {
            createAttemptRef.current = null;
            createLastSuccessRef.current = { signature, deliveryId: existing.id, at: Date.now() };
            await fetchConfirmationCode(existing.id);
            await fetchDeliveryContact(existing.id, true);
            const delivery = mapDelivery(existing, new Map([[me.id, me]]), positionsRef.current, codesRef.current, contactsRef.current);
            setState((s) => ({
              ...s,
              deliveries: [delivery, ...s.deliveries.filter((d) => d.id !== delivery.id)],
            }));
            return delivery;
          }
          // La clé est conservée pour le réessai de la MÊME demande.
          throw new Error(frenchServerError(error, 'La demande n’a pas pu être publiée. Vérifiez votre connexion et réessayez.'));
        }
        createAttemptRef.current = null;
        createLastSuccessRef.current = { signature, deliveryId: id, at: Date.now() };
        // Le dispatch est déclenché par get_dispatch_status après contrôle
        // du propriétaire (écran de confirmation, PR#1/rang 22), et par les
        // RPC serveur des livreurs éligibles. Le client ne déclenche plus
        // le dispatch global directement.
        // Alertes push immédiates aux livreurs offerts (file rang 20) :
        // conservé — la file est remplie par le trigger sur les offres
        // créées par le dispatch ci-dessus, flush reste sans effet si vide.
        flushPushForDelivery(id);
        const createdAt = (inserted as { created_at?: string } | null)?.created_at ?? nowIso;
        contactsRef.current.set(id, {
          at: Date.now(),
          contact: {
            clientName: me.name, clientPhone: me.phone || null,
            recipientName: input.recipientName, recipientPhone: input.recipientPhone,
            courierName: null, courierPhone: null, courierPlate: null,
          },
        });
        // Code + jeton via la RPC propriétaire UNIQUEMENT. C2 : si la
        // récupération échoue, on n'affiche JAMAIS le code local — le
        // serveur a pu le remplacer, et un code différent bloque le
        // livreur après 5 essais. L'écran proposera « Réessayer ».
        const fetched = await fetchConfirmationCode(id).catch(() => null);
        if (!fetched?.code) {
          codesRef.current.set(id, { code: null, token: fetched?.token ?? null });
        }
        const delivery: Delivery = {
          city: input.city,
          pickupLabel: input.pickupLabel, pickup: input.pickup,
          dropoffLabel: input.dropoffLabel, dropoff: input.dropoff,
          parcelDescription: input.parcelDescription, parcelPhotoUrl: input.parcelPhotoUrl ?? null, price: effectivePrice,
          speed, dispatchWave: 0, dispatchOpen: false,
          recipientName: input.recipientName, recipientPhone: input.recipientPhone,
          id,
          clientId: me.id, clientName: me.name, clientPhone: me.phone,
          courierId: null,
          confirmationCode: codesRef.current.get(id)?.code ?? null,
          status: 'en_attente', progress: 0,
          createdAt, pendingSince: nowIso,
          acceptedAt: null, pickedUpAt: null, deliveredAt: null,
          codeAttempts: 0, codeHelpRequestedAt: null, deliveryProofUrl: null,
          clientConfirmed: false, closedByAdmin: false, adminCloseReason: null,
          trackingToken: codesRef.current.get(id)?.token ?? null,
          priority: false, cancelledByCourierId: null, cancelledByCourierAt: null,
          stuckSince: null, restitutionRequestedAt: null, restitutionReason: null, pickupConfirmedAt: null,
          restitutionConfirmedAt: null, restitutionClosedAt: null,
        };
        setState((s) => ({ ...s, deliveries: [delivery, ...s.deliveries.filter((d) => d.id !== id)] }));
        return delivery;
      })();
      createInFlightRef.current = { signature, promise };
      try {
        return await promise;
      } finally {
        if (createInFlightRef.current?.promise === promise) createInFlightRef.current = null;
      }
    },

    resetCreateDeliveryFingerprint() {
      createLastSuccessRef.current = null;
      createAttemptRef.current = null;
    },

    async cancelDelivery(id) {
      return guard<string | null>(`cancel:${id}`, 'Annulation déjà en cours…', async () => {
        // RPC client_cancel_delivery uniquement (retours : 'ok' |
        // 'not_found' | 'not_owner' | 'too_early' | 'bad_status').
        // Serveur : en_attente toujours ; acceptee seulement si coincée
        // > 30 min. Aucun UPDATE direct de statut en repli.
        const { data, error } = await withServerTimeout(
          sb.rpc('client_cancel_delivery', { p_delivery_id: id }),
        ).catch(() => ({ data: null, error: new Error('timeout') }));
        if (error) return frenchServerError(error, 'L’annulation n’a pas abouti (connexion). Réessaie.');
        const result = String(data);
        if (result === 'ok') { flushPushForDelivery(id); await refresh(); return null; }
        await refresh();
        if (result === 'too_early') {
          return 'Le livreur a accepté il y a moins de 30 minutes : l’annulation directe n’est pas encore possible. Contacte le livreur, ou le support WhatsApp si le colis ne doit plus partir.';
        }
        if (result === 'bad_status') {
          return 'Cette course ne peut plus être annulée ici (colis déjà récupéré ou course terminée). Contacte le support WhatsApp pour la restitution.';
        }
        if (result === 'not_owner') return 'Cette demande ne t’appartient pas.';
        if (result === 'not_found') return 'Cette demande n’existe plus.';
        return 'L’annulation n’a pas été confirmée par le serveur. Actualise l’écran pour voir l’état réel.';
      });
    },

    async clientUnlockCode(id) {
      return guard(`unlock:${id}`, false, async () => {
        const { data, error } = await withServerTimeout(sb.rpc('unlock_confirmation_code', { p_delivery_id: id })).catch(() => ({ data: null, error: new Error('timeout') }));
        if (error) return false;
        const ok = data === true || data === 'ok';
        if (ok) await refresh();
        return ok;
      });
    },

    async rateDelivery(deliveryId, stars, comment) {
      const me = myProfile();
      const delivery = stateRef.current.deliveries.find((d) => d.id === deliveryId);
      if (!me || !delivery?.courierId) return false;
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) return false;
      if ((comment ?? '').length > 500) return false;
      if (stateRef.current.ratings.some((r) => r.deliveryId === deliveryId)) return true;
      return guard(`rate:${deliveryId}`, false, async () => {
        const { error } = await withServerTimeout(sb.from('ratings').insert({
          delivery_id: deliveryId, courier_id: delivery.courierId, client_id: me.id, stars, comment: (comment ?? '').trim(),
        })).catch(() => ({ error: new Error('timeout') }));
        if (error) {
          // Déjà notée côté serveur (double envoi) : c'est un succès réel.
          if ((error as { code?: string }).code === '23505') {
            await refresh();
            return true;
          }
          return false;
        }
        await refresh();
        return true;
      });
    },

    async clientConfirmDelivery(id) {
      // Confirmation de réception : uniquement en_route. Dès recuperee,
      // le colis vient d'être pris : confirmer la réception à ce stade
      // clôturerait une livraison non faite (pression du livreur).
      const d0 = stateRef.current.deliveries.find((d) => d.id === id);
      if (d0 && d0.status !== 'en_route') return false;
      return guard(`confirm:${id}`, false, async () => {
        const { data, error } = await withServerTimeout(sb.rpc('client_confirm_delivery', { p_delivery_id: id })).catch(() => ({ data: null, error: new Error('timeout') }));
        if (error) return false;
        const ok = data === true || data === 'ok';
        if (ok) await refresh();
        return ok;
      });
    },

    async getDeliveryContact(id, force = false) {
      const contact = await fetchDeliveryContact(id, force);
      if (contact) applyCachesToState();
      return contact;
    },

    async getMyConfirmationCode(id) {
      const entry = await fetchConfirmationCode(id);
      if (entry.code) applyCachesToState();
      return entry.code;
    },

    async getCourierDocuments(courierId, force = false) {
      const docs = await fetchCourierDocuments(courierId, force);
      if (docs) applyCachesToState();
      return docs;
    },

    async loadMoreDeliveries(limit = 50) {
      const me = myProfile();
      if (!me || !hasMoreDeliveries) return false;
      return guard('load-more', false, async () => {
        const offset = historyOffsetRef.current;
        const build = (cols: string) => {
          let q = sb.from('deliveries').select(cols).order('created_at', { ascending: false });
          if (me.role === 'client') q = q.eq('client_id', me.id);
          else if (me.role === 'courier') q = q.eq('courier_id', me.id);
          return q.range(offset, offset + limit - 1);
        };
        const { rows, error } = await queryDeliveries(build);
        if (error) return false;
        historyOffsetRef.current = offset + rows.length;
        setHasMoreDeliveries(rows.length >= limit);
        const profilesById = new Map(stateRef.current.profiles.map((p) => [p.id, p]));
        const mapped = rows.map((r) =>
          mapDelivery(r, profilesById, positionsRef.current, codesRef.current, contactsRef.current));
        setState((s) => {
          const known = new Set(s.deliveries.map((d) => d.id));
          const fresh = mapped.filter((d) => !known.has(d.id));
          return {
            ...s,
            deliveries: [...s.deliveries, ...fresh]
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
          };
        });
        return rows.length > 0;
      });
    },

    // ── Profil / adresses / assistance / entreprise ──────────────────────────

    async updateMyName(name) {
      const me = myProfile();
      const trimmed = name.trim();
      if (!me || trimmed.length < 2 || trimmed.length > 80) return false;
      const { data, error } = await withServerTimeout(
        sb.from('profiles').update({ name: trimmed }).eq('id', me.id).select('id'),
      ).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !data?.length) return false;
      await refresh();
      return true;
    },

    async updateMyAvatar(avatarUrl) {
      const me = myProfile();
      if (!me) return false;
      if (avatarUrl !== null) {
        if (typeof avatarUrl !== 'string' || avatarUrl.length > 400000
          || !/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(avatarUrl)) return false;
      }
      const { data, error } = await withServerTimeout(
        sb.from('profiles').update({ avatar_url: avatarUrl }).eq('id', me.id).select('id'),
      ).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !data?.length) return false;
      profileRef.current = { ...me, avatarUrl };
      setState((st) => ({
        ...st,
        profiles: st.profiles.map((p) => (p.id === me.id ? { ...p, avatarUrl } : p)),
      }));
      return true;
    },

    async addAddress(input) {
      const me = myProfile();
      if (!me || !input.city?.trim() || input.addressText.trim().length < 3
        || input.addressText.trim().length > 200) return false;
      const { error } = await withServerTimeout(sb.from('saved_addresses').insert({
        client_id: me.id, label: input.label,
        address_text: encodeSavedAddressText(input.addressText, input.city.trim()),
        lat: input.point?.lat ?? null, lng: input.point?.lng ?? null,
      })).catch(() => ({ error: new Error('timeout') }));
      if (error) return false;
      await refresh();
      return true;
    },

    async updateAddress(id, input) {
      if (!input.city?.trim() || input.addressText.trim().length < 3
        || input.addressText.trim().length > 200) return false;
      const { data, error } = await withServerTimeout(sb.from('saved_addresses')
        .update({
          label: input.label,
          address_text: encodeSavedAddressText(input.addressText, input.city.trim()),
          lat: input.point?.lat ?? null, lng: input.point?.lng ?? null,
        })
        .eq('id', id).select('id')).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !data?.length) return false;
      await refresh();
      return true;
    },

    async deleteAddress(id) {
      const { data, error } = await withServerTimeout(sb.from('saved_addresses').delete().eq('id', id).select('id')).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !data?.length) return false;
      await refresh();
      return true;
    },

    async submitSupportReport(input) {
      const me = myProfile();
      const message = input.message.trim();
      if (!me || message.length < 5 || message.length > 1000) return false;
      if (!['retard', 'code', 'colis', 'comportement', 'paiement', 'autre', 'course', 'compte'].includes(input.category)) return false;
      const { error } = await withServerTimeout(sb.from('support_reports').insert({
        reporter_id: me.id,
        delivery_id: input.deliveryId,
        category: input.category,
        message,
      })).catch(() => ({ error: new Error('timeout') }));
      if (error) return false;
      await refresh();
      return true;
    },

    async submitBusinessRequest(input) {
      const me = myProfile();
      if (!me || input.companyName.trim().length < 2 || input.companyName.trim().length > 120) return false;
      if (!normalizeCiPhone(input.phone)) return false;
      if (input.estimatedVolume.trim().length > 120 || input.message.trim().length > 1000) return false;
      const { error } = await withServerTimeout(sb.from('business_requests').insert({
        profile_id: me.id,
        company_name: input.companyName.trim(),
        phone: input.phone.trim(),
        estimated_volume: input.estimatedVolume.trim(),
        message: input.message.trim(),
      })).catch(() => ({ error: new Error('timeout') }));
      if (error) return false;
      await refresh();
      return true;
    },

    // ── Livreur ──────────────────────────────────────────────────────────────

    async registerCourier(input) {
      const me = myProfile();
      if (!me) return { status: 'error', message: 'Session expirée : reconnectez-vous.' };
      if ((input.name ?? '').trim().length > 80) return { status: 'error', message: 'Ton nom est trop long (80 caractères maximum).' };
      if (!input.plate?.trim() || input.plate.trim().length < 4 || input.plate.trim().length > 20) {
        return { status: 'error', message: 'Vérifie l’immatriculation de ta moto (4 à 20 caractères).' };
      }
      if (!input.city?.trim() || !input.zone?.trim() || input.zone.trim().length > 80) {
        return { status: 'error', message: 'Ville et zone d’activité sont obligatoires (zone : 80 caractères maximum).' };
      }
      if (!input.photoUrl || !input.idCardUrl || !input.idCardBackUrl) {
        return { status: 'error', message: 'Dossier incomplet : photo, pièce recto ET pièce verso sont obligatoires.' };
      }
      // Nom/téléphone du formulaire réellement envoyés (audit : modifiables
      // mais jamais transmis, l'IA comparait avec l'ancien nom). Le nom
      // part dans le profil ; le téléphone est l'identifiant de connexion,
      // il ne se change pas ici — s'il diffère, on le dit honnêtement.
      const nameWarning = await (async (): Promise<string | null> => {
        const trimmedName = input.name?.trim();
        if (trimmedName && trimmedName !== me.name) {
          const { data, error } = await withServerTimeout(sb.from('profiles')
            .update({ name: trimmedName }).eq('id', me.id).select('id'))
            .catch(() => ({ data: null, error: new Error('timeout') }));
          if (error || !data?.length) {
            return 'Ton nouveau nom n’a pas pu être enregistré : le dossier part avec l’ancien nom, corrige-le dans ton profil.';
          }
          profileRef.current = { ...me, name: trimmedName };
        }
        const national = normalizeCiPhone(input.phone ?? '');
        if (national && me.phone && national !== normalizeCiPhone(me.phone)) {
          return 'Le numéro de téléphone est ton identifiant de connexion : il ne peut pas être changé ici, ton dossier reste rattaché au numéro du compte.';
        }
        return null;
      })();
      // Correctif 14 déc. : l'ancien UPSERT échouait en « permission
      // denied » — ON CONFLICT DO UPDATE lit EXCLUDED.photo_url /
      // id_card_url, colonnes illisibles en direct (protection des
      // pièces). On enregistre via la RPC submit_courier_dossier
      // (security definer) ; repli UPDATE simple (jamais d'upsert) si la
      // RPC n'est pas encore appliquée.
      const { data: rpcData, error: rpcError } = await withServerTimeout(sb.rpc('submit_courier_dossier', {
        p_plate: input.plate.trim(), p_city: input.city.trim(), p_zone: input.zone.trim(),
        p_photo_url: input.photoUrl, p_id_card_url: input.idCardUrl,
        p_id_card_back_url: input.idCardBackUrl,
      }), 30_000).catch(() => ({ data: null, error: new Error('timeout') }));
      let saved = false;
      let adminRefused = false;
      if (!rpcError && rpcData === 'admin_refused') {
        // Rang 14 : dossier ENREGISTRÉ, mais refus administration non levé :
        // l'IA ne le re-contrôlera pas, seul l'admin peut lever le refus.
        saved = true;
        adminRefused = true;
      } else if (!rpcError && (rpcData === 'ok' || rpcData === 'revalidation_required')) {
        saved = true;
      } else if (!rpcError && typeof rpcData === 'string') {
        if (rpcData === 'incomplete_dossier') {
          return { status: 'error', message: 'Dossier incomplet : photo, pièce recto ET pièce verso sont obligatoires.' };
        }
        if (rpcData === 'invalid_plate') return { status: 'error', message: 'Vérifie l’immatriculation de ta moto : elle semble incomplète.' };
        if (rpcData === 'not_courier') {
          return { status: 'error', message: 'Le serveur n’a pas encore activé le rôle livreur sur ce compte : ton dossier n’est pas enregistré. Réessaie dans un instant ; si ça persiste, contacte le support WhatsApp avec ton numéro.' };
        }
      }
      if (!saved) {
        // Repli pré-migration recto/verso : UPDATE simple de ma ligne
        // (créée par register-user), INSERT seulement si elle n'existe pas.
        // C15 : le repli enregistre AUSSI le verso (avant : dossier
        // incomplet en base mais cache local « complet » + IA lancée).
        const payload: Record<string, unknown> = {
          plate: input.plate, city: input.city, zone: input.zone,
          photo_url: input.photoUrl, id_card_url: input.idCardUrl,
          id_card_back_url: input.idCardBackUrl,
        };
        let { data: updated, error: updateError } = await withServerTimeout(sb.from('couriers')
          .update(payload).eq('id', me.id).select('id'), 30_000)
          .catch(() => ({ data: null, error: new Error('timeout') }));
        if (updateError && String(updateError.message ?? '').includes('id_card_back_url')) {
          // Colonne verso pas encore migrée : on ne prétend pas le dossier
          // complet — échec honnête plutôt qu'un cache mensonger.
          return { status: 'error', message: 'Le serveur ne peut pas encore enregistrer le verso de ta pièce : réessaie dans quelques minutes, ton dossier n’est pas complet pour le moment.' };
        }
        if (!updateError && updated?.length) {
          saved = true;
        } else if (!updateError) {
          for (let attempt = 0; attempt < 4 && !saved; attempt++) {
            const { error } = await withServerTimeout(sb.from('couriers').insert({
              id: me.id, ...payload,
              referral_code: newReferralCode(input.name || me.name),
            }), 30_000).catch(() => ({ error: new Error('timeout') }));
            if (!error) saved = true;
            else if ((error as { code?: string }).code !== '23505') break;
          }
        }
      }
      if (!saved) return { status: 'error', message: 'Enregistrement du profil livreur impossible : rien n’a été enregistré. Vérifie ta connexion et réessaie.' };
      docsRef.current.set(me.id, {
        photoUrl: input.photoUrl, idCardUrl: input.idCardUrl,
        idCardBackUrl: input.idCardBackUrl,
      });
      let warning: string | null = null;
      if (input.referralCode && input.referralCode.trim()) {
        const { data, error } = await withServerTimeout(sb.rpc('register_referral', { p_code: input.referralCode.trim().slice(0, 40) })).catch(() => ({ data: null, error: new Error('timeout') }));
        if (error || (typeof data === 'string' && data !== 'ok')) {
          warning = 'Profil enregistré, mais le code parrain n’a pas été accepté : vérifiez-le auprès de votre parrain.';
        }
      }
      await refresh();
      if (adminRefused) {
        return {
          status: 'warning',
          message: [
            nameWarning,
            'Ton dossier est enregistré, mais il est bloqué par un refus de l’administration : seul l’admin peut lever ce refus, la vérification automatique ne le re-contrôlera pas. Contacte le support WhatsApp pour demander la levée du refus.',
          ].filter(Boolean).join(' '),
        };
      }
      // Validation automatique par IA dès la soumission du dossier :
      // si tout concorde, badge identité immédiat ; sinon admin/renvoi.
      const aiMsg = await requestAiVerificationImpl().catch(() => null);
      const message = [nameWarning, warning, aiMsg].filter(Boolean).join(' ') || null;
      // Dossier ENREGISTRÉ dans tous les cas ici : avertissement si un
      // point reste à corriger, succès sinon (le message IA n'est pas un échec).
      return { status: (nameWarning || warning) ? 'warning' : 'success', message };
    },

    async setOnline(online) {
      const c = myCourierFromState();
      if (!c) return 'Profil livreur introuvable. Reconnectez-vous.';
      return guard('set-online', 'Opération déjà en cours…', async () => {
        const applyOnline = (value: boolean) => setState((st) => ({
          ...st,
          couriers: st.couriers.map((x) => (x.id === c.id ? { ...x, online: value } : x)),
        }));
        // Appel serveur unique, borné dans le temps. Le serveur est
        // l'autorité : dossier, badge et abonnement y sont revérifiés.
        const callServer = async (): Promise<string> => {
          try {
            const { data, error } = await withServerTimeout(
              sb.rpc('courier_set_online', { p_online: online }),
            );
            if (error) return `__error__:${frenchServerError(error, 'Le serveur n’a pas confirmé le changement de statut. Réessaie.')}`;
            return String(data);
          } catch {
            return '__error__:Le serveur n’a pas répondu (connexion lente). Ton statut n’a pas changé : réessaie.';
          }
        };
        const explain = (result: string): string | null => {
          switch (result) {
            case 'ok': return null;
            case 'not_courier': return 'Profil livreur introuvable côté serveur. Reconnectez-vous.';
            case 'suspended': return 'Ton compte livreur est suspendu : tu ne peux pas passer en ligne. Contacte l’administration.';
            case 'incomplete_dossier': return 'Dossier incomplet : ajoute ta photo et ta pièce d’identité recto ET verso pour passer en ligne.';
            case 'not_verified': return 'Ton dossier n’est pas encore validé : tu pourras passer en ligne dès que le badge « identité vérifiée » sera accordé. Aucun paiement ne t’est demandé avant.';
            case 'no_active_subscription': return 'Ton abonnement n’est pas actif : paie ton abonnement (2 000 F/mois) pour passer en ligne et recevoir des demandes.';
            case 'gps_required': return 'Ta position GPS n’a pas été confirmée par le serveur. Active la localisation, attends une position récente et réessaie.';
            default:
              return result.startsWith('__error__:')
                ? result.slice('__error__:'.length)
                : 'Le passage en ligne n’a pas été confirmé par le serveur. Tu n’es pas en ligne : réessaie.';
          }
        };

        if (!online) {
          const result = await callServer();
          const problem = explain(result);
          if (problem) return problem; // échec affiché, statut inchangé
          applyOnline(false);
          stopGps();
          return null;
        }

        // Refus clairs AVANT de demander le GPS (audit majeur : en ligne
        // sans badge ni abonnement, le livreur croyait travailler).
        if (c.suspended) return explain('suspended');
        let docs = docsRef.current.get(c.id) ?? null;
        if (!docs) docs = await fetchCourierDocuments(c.id);
        const photo = docs?.photoUrl ?? c.photoUrl;
        const idCard = docs?.idCardUrl ?? c.idCardUrl;
        const idCardBack = docs?.idCardBackUrl ?? c.idCardBackUrl;
        if (!photo || !idCard || !idCardBack) return explain('incomplete_dossier');
        if (!c.verified) return explain('not_verified');
        const sub = stateRef.current.subscriptions.find((x) => x.courierId === c.id);
        if (!isSubscriptionActive(sub)) return explain('no_active_subscription');

        // En ligne confirmé seulement après une position réelle : GPS
        // précis, puis repli approximatif (Wi-Fi/réseau) si indisponible
        // ou trop lent — sur ordinateur sans GPS, l'ancien essai haute
        // précision seul bloquait le passage en ligne sans explication.
        // Cache court (10 s) : la position doit être fraîche.
        setGpsStatus('requesting');
        const located = await getCurrentPositionWithFallback({
          audience: 'courier',
          maximumAgeMs: 10_000,
          fallbackMaximumAgeMs: 10_000,
        });
        if ('failure' in located) {
          lastFixRef.current = null;
          setGpsStatus(located.failure.kind === 'denied' ? 'denied' : 'unavailable');
          setGpsError(located.failure.message);
          return `Tu n’es pas en ligne. ${located.failure.message}`;
        }
        const fix = located.fix;
        handleFix(fix.lat, fix.lng, fix.at, fix.accuracyM);
        // Publier le vrai fix AVANT le passage en ligne : le dispatch
        // serveur (rang 22) n'offre des courses qu'aux livreurs avec une
        // position GPS fraîche (< 2 min) confirmée côté serveur.
        const positionSynced = await sendHeartbeat(fix.lat, fix.lng);
        if (!positionSynced) {
          setGpsStatus('unavailable');
          setGpsError('La position GPS n’a pas été confirmée par le serveur. Vérifie ta connexion et réessaie.');
          return 'Tu n’es pas en ligne : la position GPS n’a pas été confirmée par le serveur. Réessaie.';
        }
        const result = await callServer();
        const problem = explain(result);
        if (problem) {
          // Échec serveur affiché honnêtement : on ne marque pas en ligne.
          applyOnline(false);
          return problem;
        }
        applyOnline(true);
        await sendHeartbeat(fix.lat, fix.lng);
        startGps();
        return null;
      });
    },

    setCourierPosition(lat, lng) {
      handleFix(lat, lng);
    },

    async acceptDelivery(id): Promise<AcceptDeliveryResult> {
      const fail = (
        reason: Extract<AcceptDeliveryResult, { ok: false }>['reason'],
        message: string,
      ): AcceptDeliveryResult => ({ ok: false, reason, message });
      const c = myCourierFromState();
      if (!c) return fail('not_eligible', 'Profil livreur introuvable. Reconnecte-toi.');
      if (c.suspended) {
        return fail('not_eligible', 'Ton compte livreur est suspendu : tu ne peux pas accepter de course. Contacte l’administration.');
      }
      const target = stateRef.current.deliveries.find((d) => d.id === id);
      if (target && isStalePending(target)) {
        await refresh();
        return fail('expired', 'Cette demande a expiré (plus de 15 minutes sans livreur) : elle n’est plus proposée.');
      }
      const sub = stateRef.current.subscriptions.find((x) => x.courierId === c.id);
      if (!isSubscriptionActive(sub)) {
        return fail('not_eligible', 'Ton abonnement n’est pas actif : tu ne peux pas accepter de course. Renouvelle ton abonnement pour recevoir des demandes.');
      }
      return guard<AcceptDeliveryResult>(
        `accept:${id}`,
        fail('busy', 'Acceptation déjà en cours…'),
        async () => {
          // Acceptation atomique côté serveur (dispatch par vagues) :
          // la RPC vérifie l'offre, l'éligibilité, le regroupement
          // (max 2 standard même direction, urgent toujours seul) et
          // renvoie la raison exacte en cas de refus.
          const { data, error } = await withServerTimeout(sb.rpc('accept_delivery', { p_delivery: id }))
            .catch(() => ({ data: null, error: new Error('timeout') }));
          if (error) {
            return fail('network', 'Acceptation impossible (connexion). Vérifie ton internet puis réessaie : si l’offre a expiré entre-temps, elle te sera reproposée ou passera au livreur suivant.');
          }
          const result = String(data);
          if (result === 'ok') {
            flushPushForDelivery(id);
            await fetchDeliveryContact(id, true);
            await refresh();
            return { ok: true, message: 'Course acceptée ! Appelle le client et rends-toi au point de retrait.' };
          }
          await refresh();
          switch (result) {
            case 'already_taken':
              return fail('already_taken', 'Trop tard : un autre livreur vient d’accepter cette course.');
            case 'not_offered':
              return fail('not_offered', 'Cette course ne t’est plus proposée (offre expirée ou passée à la vague suivante). Reste en ligne : la prochaine demande proche te sera proposée en priorité.');
            case 'not_eligible':
              return fail('not_eligible', 'Tu n’es pas éligible pour cette course en ce moment (abonnement, dossier validé et statut en ligne requis). Vérifie ton abonnement et ton dossier.');
            case 'urgent_solo':
              return fail('urgent_solo', 'Course URGENT : elle doit être faite seule, sans autre colis. Termine ta course en cours avant d’accepter une urgente.');
            case 'max_courses':
              return fail('max_courses', 'Tu as déjà 2 courses actives : c’est le maximum. Termine-en une avant d’en accepter une autre.');
            case 'detour_too_big':
              return fail('detour_too_big', 'Ce colis t’éloignerait trop de ta course en cours : il n’est pas regroupable avec ton trajet actuel.');
            case 'expired':
              return fail('expired', 'Cette demande a expiré (plus de 15 minutes sans livreur) : elle n’est plus proposée.');
            case 'restitution_in_progress':
              return fail('not_eligible', 'Tu as un colis en restitution à rapporter avant de prendre une nouvelle course. Termine la restitution en cours.');
            case 'previously_cancelled':
              return fail('not_offered', 'Tu avais annulé ou refusé cette demande : elle ne peut plus t’être attribuée. Elle reste proposée aux autres livreurs.');
            case 'own_delivery':
              return fail('own_delivery', 'C’est ta propre demande : tu ne peux pas l’accepter comme livreur.');
            case 'not_found':
              return fail('not_found', 'Cette demande n’existe plus (annulée ou expirée). La liste a été actualisée.');
            default:
              return fail('unknown', 'Cette course n’a pas pu être acceptée. La liste a été actualisée : réessaie sur une autre demande.');
          }
        },
      );
    },

    async refuseOffer(id) {
      return guard(`refuse:${id}`, false, async () => {
        // Refus gratuit : la demande passe immédiatement au livreur
        // suivant de la vague, sans aucun impact sur ton compte.
        const { data, error } = await withServerTimeout(sb.rpc('refuse_offer', { p_delivery: id })).catch(() => ({ data: null, error: new Error('timeout') }));
        if (error) return false;
        // 'not_offered' veut dire que l'offre n'était déjà plus active
        // (expirée, ou course prise par un autre livreur). Le livreur voulait
        // refuser : c'est fait, la carte doit disparaître sans message rouge.
        const ok = data === 'ok' || data === 'not_offered' || data === true;
        if (ok) flushPushForDelivery(id); // vague suivante alertée tout de suite
        return ok;
      });
    },

    async getMyOffers() {
      const { data, error } = await withServerTimeout(sb.rpc('get_my_offers'), 10_000)
        .catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !Array.isArray(data)) return null; // échec ≠ aucune offre
      const now = Date.now();
      const offers: DeliveryOffer[] = [];
      for (const row of data as Record<string, unknown>[]) {
        const deliveryId = typeof row.delivery_id === 'string' ? row.delivery_id : null;
        const expiresAt = typeof row.expires_at === 'string' ? row.expires_at : null;
        if (!deliveryId || !expiresAt) continue;
        if (new Date(expiresAt).getTime() <= now) continue; // déjà expirée
        offers.push({
          deliveryId,
          wave: typeof row.wave === 'number' ? row.wave : 0,
          offeredAt: typeof row.offered_at === 'string' ? row.offered_at : expiresAt,
          expiresAt,
          distanceKm: typeof row.distance_km === 'number' ? row.distance_km : null,
        });
      }
      // L'offre qui expire le plus tôt d'abord (compte à rebours le plus court).
      return offers.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
    },

    async getDispatchStatus(id) {
      const { data, error } = await withServerTimeout(sb.rpc('get_dispatch_status', { p_delivery: id }), 10_000).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !data) return null;
      let obj: Record<string, unknown> | null = null;
      if (typeof data === 'string') {
        try { obj = JSON.parse(data) as Record<string, unknown>; } catch { return null; }
      } else if (Array.isArray(data)) {
        obj = (data[0] as Record<string, unknown> | undefined) ?? null;
      } else if (typeof data === 'object') {
        obj = data as Record<string, unknown>;
      }
      if (!obj) return null;
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      const status = {
        wave: num(obj.wave),
        offeredCount: num(obj.offered_count),
        activeOffers: num(obj.active_offers),
        dispatchOpen: obj.dispatch_open === true,
      };
      // Rang 20 + 22 : ce statut vient de déclencher le dispatch côté
      // serveur ; si des offres actives existent, pousser tout de suite
      // leurs alertes FCM (file dédupliquée, flush throttlé dans push.ts).
      if (status.activeOffers > 0) flushPushForDelivery(id);
      return status;
    },

    async getDeliveryPushStatus(id) {
      const { data, error } = await withServerTimeout(
        sb.rpc('get_delivery_push_status', { p_delivery: id }), 10_000,
      ).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !data || typeof data !== 'object') return null;
      const obj = data as Record<string, unknown>;
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      return {
        offersAlerted: num(obj.offers_alerted),
        offersPending: num(obj.offers_pending),
        offersFailed: num(obj.offers_failed),
      };
    },

    async advanceDelivery(id) {
      return guard(`advance:${id}`, 'Opération déjà en cours…', async () => {
        // RPC advance_delivery (rang 16) : acceptee -> recuperee exige une
        // PREUVE de récupération (GPS frais du livreur à ≤ 750 m du retrait
        // OU confirmation du client), recuperee -> en_route libre. Avant,
        // un UPDATE direct sans preuve piégeait le client (plus d'annulation
        // possible, colis jamais pris).
        const { data, error } = await withServerTimeout(sb.rpc('advance_delivery', { p_delivery_id: id }))
          .catch(() => ({ data: null, error: new Error('timeout') }));
        if (error) {
          await refresh();
          return 'Le changement de statut n’a pas été confirmé par le serveur (connexion). Vérifie le statut affiché avant de retoucher le bouton.';
        }
        const result = String(data);
        if (result === 'ok') flushPushForDelivery(id);
        await refresh();
        switch (result) {
          case 'ok': return null;
          case 'pickup_proof_required':
            return 'Récupération non prouvée : ton GPS doit être actif et proche du point de retrait (750 m), ou le client doit confirmer la récupération depuis son application. Rapproche-toi du retrait, vérifie ton GPS, puis réessaie.';
          case 'not_assigned': return 'Cette course ne t’est plus assignée.';
          case 'bad_status': return 'Le statut de la course a changé entre-temps : la page a été actualisée.';
          case 'not_found': return 'Cette course n’existe plus.';
          default: return 'Le changement de statut n’a pas été confirmé par le serveur : vérifie le statut affiché.';
        }
      });
    },

    async clientConfirmPickup(id) {
      return guard(`pickup-confirm:${id}`, 'Opération déjà en cours…', async () => {
        const { data, error } = await withServerTimeout(sb.rpc('client_confirm_pickup', { p_delivery_id: id }))
          .catch(() => ({ data: null, error: new Error('timeout') }));
        if (error) return 'La confirmation n’a pas abouti (connexion). Réessaie.';
        const result = String(data);
        if (result === 'ok' || result === 'already_confirmed') { await refresh(); return null; }
        if (result === 'bad_status') return 'La récupération ne peut plus être confirmée à ce stade.';
        return 'La confirmation n’a pas abouti. Réessaie.';
      });
    },

    async clientConfirmRestitution(id) {
      return guard(`restitution-client:${id}`, 'Opération déjà en cours…', async () => {
        const { data, error } = await withServerTimeout(sb.rpc('client_confirm_restitution', { p_delivery_id: id }))
          .catch(() => ({ data: null, error: new Error('timeout') }));
        if (error) return 'La confirmation n’a pas abouti (connexion). Réessaie.';
        const result = String(data);
        if (result === 'ok') { await refresh(); return null; }
        if (result === 'bad_status') return 'Cette course n’est pas en restitution : confirmation impossible à ce stade.';
        if (result === 'not_owner') return 'Cette demande ne t’appartient pas.';
        return 'La confirmation n’a pas abouti. Réessaie.';
      });
    },

    async adminUnlockCode(id, reason) {
      return guard(`admin-unlock:${id}`, 'Opération déjà en cours…', async () => {
        const { data, error } = await withServerTimeout(sb.rpc('admin_unlock_confirmation_code', {
          p_delivery_id: id, p_reason: reason.trim(),
        })).catch(() => ({ data: null, error: new Error('timeout') }));
        if (error) return 'Le déverrouillage n’a pas abouti (connexion). Réessaie.';
        const result = String(data);
        if (result === 'ok') { await refresh(); return null; }
        if (result === 'reason_required') return 'Le motif de déverrouillage est obligatoire.';
        if (result === 'not_admin') return 'Déverrouillage réservé à l’administration.';
        if (result === 'not_locked') return 'La saisie du code n’est pas bloquée sur cette course.';
        if (result === 'already_closed') return 'Cette course est déjà terminée.';
        return 'Le déverrouillage n’a pas abouti. Réessaie.';
      });
    },

    async completeDelivery(id, code): Promise<CompleteResult> {
      return guard<CompleteResult>(`complete:${id}`, { ok: false, reason: 'busy' }, async () => {
        try {
          const { data, error } = await withServerTimeout(sb.rpc('complete_delivery', {
            p_delivery_id: id,
            p_code: code.trim(),
          }), 20_000).catch(() => ({ data: null, error: new Error('timeout') }));
          if (error) return { ok: false, reason: 'network' };
          const result = String(data);
          if (result === 'ok') {
            flushPushForDelivery(id);
            await refresh();
            return { ok: true };
          }
          await refresh();
          const fresh = stateRef.current.deliveries.find((d) => d.id === id);
          const attempts = fresh?.codeAttempts ?? 0;
          if (result === 'wrong_code') {
            return { ok: false, reason: 'wrong_code', attempts, attemptsLeft: Math.max(0, MAX_CODE_ATTEMPTS - attempts) };
          }
          if (result === 'locked') return { ok: false, reason: 'locked', attempts };
          if (result === 'already_closed') return { ok: false, reason: 'already_closed' };
          return { ok: false, reason: 'unknown' };
        } catch {
          return { ok: false, reason: 'network' };
        }
      });
    },

    requestRestitution: requestRestitutionImpl,
    confirmRestitution: confirmRestitutionImpl,

    async courierCancelRun(id) {
      const d0 = stateRef.current.deliveries.find((d) => d.id === id);
      // Colis déjà récupéré : jamais de remise en attente comme si le colis
      // était encore au retrait → restitution enregistrée dans l'application.
      if (d0 && (d0.status === 'recuperee' || d0.status === 'en_route' || d0.status === 'a_restituer')) {
        return requestRestitutionImpl(id);
      }
      return guard(`courier-cancel:${id}`, 'Opération déjà en cours…', async () => {
        try {
          const { data, error } = await withServerTimeout(sb.rpc('courier_cancel_delivery', { p_delivery_id: id })).catch(() => ({ data: null, error: new Error('timeout') }));
          if (error) return 'L’annulation n’a pas abouti (problème de connexion). Réessayez.';
          const result = String(data);
          if (result === 'ok' || result === 'cancelled_definitively') {
            await refresh();
            return null;
          }
          if (result === 'restitution_required') {
            return 'Le colis a déjà été récupéré : ce n’est plus une annulation, utilise « Problème / restitution » pour rapporter le colis.';
          }
          if (result === 'bad_status') return 'Cette course ne peut plus être annulée à ce stade.';
          if (result === 'not_assigned') return 'Cette course ne vous est plus assignée.';
          if (result === 'not_found') return 'Cette course n’existe plus.';
          return 'L’annulation n’a pas abouti. Réessayez.';
        } catch {
          return 'L’annulation n’a pas abouti (problème de connexion). Réessayez.';
        }
      });
    },

    async reportCodeProblem(id) {
      // Pas un changement de statut et aucune RPC dédiée : le serveur
      // laisse code_help_requested_at modifiable par les parties.
      return guard(`code-help:${id}`, false, async () => {
        const nowIso = new Date().toISOString();
        const { data, error } = await withServerTimeout(sb.from('deliveries')
          .update({ code_help_requested_at: nowIso }).eq('id', id).select('id'))
          .catch(() => ({ data: null, error: new Error('timeout') }));
        if (error || !data?.length) return false;
        setState((s) => ({
          ...s,
          deliveries: s.deliveries.map((d) => (d.id === id ? { ...d, codeHelpRequestedAt: nowIso } : d)),
        }));
        return true;
      });
    },

    async setDeliveryProof(id, dataUrl) {
      // Pas un changement de statut et aucune RPC dédiée : le serveur
      // laisse delivery_proof_url modifiable par les parties.
      if (!dataUrl || dataUrl.length > 3_000_000) return false;
      return guard(`proof:${id}`, false, async () => {
        const { data, error } = await withServerTimeout(sb.from('deliveries')
          .update({ delivery_proof_url: dataUrl }).eq('id', id).select('id'), 30_000)
          .catch(() => ({ data: null, error: new Error('timeout') }));
        if (error || !data?.length) return false;
        setState((s) => ({
          ...s,
          deliveries: s.deliveries.map((d) => (d.id === id ? { ...d, deliveryProofUrl: dataUrl } : d)),
        }));
        return true;
      });
    },

    async startSaspaySubscription() {
      const c = myCourierFromState();
      if (!c) return 'Session livreur introuvable. Reconnectez-vous.';
      if (c.suspended) return 'Votre compte livreur est suspendu : contactez l’administration avant de payer.';
      // Validation AVANT paiement (Marc, 14 déc.) : aucun argent pris tant
      // que l'admin n'a pas validé le dossier — si refus, rien à rembourser.
      if (!c.verified) return c.verificationRefusedAt
        ? 'Ton dossier a été refusé par l’administration : seul l’admin peut lever ce refus, contacte le support. Aucun paiement n’est possible pour le moment.'
        : 'Dossier en cours de vérification automatique (IA, administration en cas de doute). Tu pourras payer ton abonnement dès validation.';
      return guard('saspay-start', 'Un paiement est déjà en cours d’ouverture…', async () => {
        capturePaymentSession(); // baseline AVANT départ (M15)
        const { data, error } = await withServerTimeout(sb.functions.invoke('saspay-create-checkout', {
          body: { return_url: `${window.location.origin}/?saspay=retour` },
        }), 30_000).catch(() => ({ data: null, error: new Error('timeout') }));
        const payload = (data ?? {}) as {
          checkout_url?: string; status?: string; message?: string; error?: string; code?: string;
          session_id?: string; sessionId?: string; id?: string;
        };
        const sessionId = payload.session_id ?? payload.sessionId ?? null;
        if (sessionId) capturePaymentSession(sessionId);
        // Messages Edge affichés TELS QUELS (recent_payment,
        // already_pending, reconciliation_error HTTP 502…) : ils disent
        // déjà « ne paie pas une deuxième fois », ne pas les paraphraser.
        const exactCheckoutMessage = (code: string, message?: string, errorText?: string) => {
          if (!/recent_payment|already_pending|reconciliation_error/.test(code)) return null;
          beginPaymentReturnCheck();
          return message || errorText ||
            'Un paiement est déjà en cours ou en rapprochement pour ton compte : ne paie pas une deuxième fois.';
        };
        const payloadExact = exactCheckoutMessage(
          String(payload.code ?? payload.status ?? ''), payload.message, payload.error,
        );
        if (payloadExact) return payloadExact;
        const errCtx = (error as { context?: Response } | null)?.context;
        if (error && errCtx && typeof errCtx.json === 'function') {
          try {
            const j = (await errCtx.clone().json()) as { error?: string; message?: string; code?: string; status?: string };
            const exact = exactCheckoutMessage(String(j.code ?? j.status ?? ''), j.message, j.error);
            if (exact) return exact;
            if (j.message || j.error) return String(j.message ?? j.error);
          } catch { /* corps illisible : message générique ci-dessous */ }
        }
        if (error || !payload.checkout_url) {
          return 'Le paiement en ligne est momentanément indisponible. Réessayez dans un instant.';
        }
        window.location.assign(payload.checkout_url);
        return null;
      });
    },

    async redeemPromoCode(code) {
      const me = myCourierFromState();
      if (me && !me.verified) return 'Ton dossier doit d’abord être validé par SOUTRAMOTOR avant d’activer un abonnement ou un code promo.';
      const trimmed = code.trim();
      if (!trimmed) return 'Entrez un code promo.';
      if (trimmed.length < 8) return 'Ce code promo est trop court : les codes SOUTRAMOTOR font au moins 8 caractères.';
      return guard('promo', 'Vérification déjà en cours…', async () => {
        try {
          const { data, error } = await withServerTimeout(sb.rpc('redeem_promo_code', { p_code: trimmed.slice(0, 40) })).catch(() => ({ data: null, error: new Error('timeout') }));
          if (error) return 'Le code n’a pas pu être vérifié (problème de connexion). Réessayez.';
          const result = String(data);
          if (result === 'ok') {
            await refresh();
            return '✅ Code accepté : des jours ont été ajoutés à votre abonnement.';
          }
          if (result === 'not_found') return 'Ce code promo n’existe pas.';
          if (result === 'inactive') return 'Ce code promo n’est plus actif.';
          if (result === 'expired') return 'Ce code promo est expiré.';
          if (result === 'exhausted') return 'Ce code promo a atteint son nombre maximum d’utilisations.';
          if (result === 'already_used') return 'Vous avez déjà utilisé ce code promo : il ne peut pas être réutilisé sur ce compte.';
          if (result === 'suspended') return 'Votre compte livreur est suspendu : aucun code promo ne peut être activé pendant la suspension. Contactez l’administration.';
          if (result === 'invalid') return 'Ce code promo est invalide ou expiré.';
          if (result === 'not_courier') return 'Les codes promo sont réservés aux livreurs validés.';
          if (result === 'rate_limited') return 'Trop de tentatives : patiente une minute puis réessaie.';
          return 'Ce code promo ne peut pas être utilisé sur ce compte.';
        } catch {
          return 'Le code n’a pas pu être vérifié (problème de connexion). Réessayez.';
        }
      });
    },

    // ── Admin ────────────────────────────────────────────────────────────────


    async suspendCourier(courierId, suspended = true) {
      return guard(`suspend:${courierId}`, false, async () => {
        try {
          const { data, error } = await withServerTimeout(sb.rpc('suspend_courier', {
            p_courier_id: courierId,
            p_suspend: suspended,
          }));
          if (error) return false;
          const ok = data === 'ok'; // null/autre code ≠ succès (C-1)
          if (ok) await refresh();
          return ok;
        } catch {
          return false;
        }
      });
    },

    async requestAiVerification() {
      return requestAiVerificationImpl();
    },

    async getVerificationTrace(courierId) {
      const { data, error } = await withServerTimeout(sb.rpc('get_verification_trace', { p_courier: courierId })).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !Array.isArray(data) || !data.length) return null;
      return data[0] as { method: string; decision: string; score: number | null; reasons: string; created_at: string };
    },

    async verifyCourier(courierId, seenDossierHash) {
      return guard(`verify:${courierId}`, false, async () => {
        const { data, error } = await withServerTimeout(sb.rpc('admin_verify_courier', {
          p_courier: courierId, p_verified: true,
          p_seen_dossier_hash: seenDossierHash ?? null,
        }))
          .catch(() => ({ data: null, error: new Error('timeout') }));
        if (!error) {
          const ok = data === 'ok'; // null/autre code ≠ succès (C-1)
          if (ok) await refresh();
          return ok;
        }
        // Aucun repli en UPDATE direct : la colonne verified est gelée
        // par le serveur, un « succès » local serait mensonger.
        return false;
      });
    },

    async adminRevenueStats() {
      const { data, error } = await withServerTimeout(sb.rpc('admin_revenue_stats')).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !data) return null;
      const obj = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined;
      return obj ?? null;
    },

    async adminSetReportStatus(id, status) {
      const { data, error } = await withServerTimeout(sb.from('support_reports')
        .update({ status }).eq('id', id).select('id')).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !data?.length) return false;
      await refresh();
      return true;
    },

    async adminSetBusinessStatus(id, status) {
      const { data, error } = await withServerTimeout(sb.from('business_requests')
        .update({ status }).eq('id', id).select('id')).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !data?.length) return false;
      await refresh();
      return true;
    },

    async adminCreatePromoCode(input) {
      const me = myProfile();
      const code = input.code.trim().toUpperCase();
      if (code.length < 8 || code.length > 40) return 'Le code promo doit faire entre 8 et 40 caractères.';
      if (!Number.isInteger(input.days) || input.days < 1 || input.days > 365) {
        return 'Le nombre de jours offerts doit être un entier entre 1 et 365.';
      }
      if (input.maxUses !== null && (!Number.isInteger(input.maxUses) || input.maxUses < 1 || input.maxUses > 100_000)) {
        return 'Le nombre maximum d’utilisations doit être un entier entre 1 et 100 000 (ou vide = illimité).';
      }
      if (input.expiresAt && new Date(input.expiresAt).getTime() <= Date.now()) {
        return 'La date d’expiration doit être dans le futur.';
      }
      return guard('promo-create', 'Création déjà en cours…', async () => {
        const { error } = await withServerTimeout(sb.from('promo_codes').insert({
          code, days: input.days, max_uses: input.maxUses,
          expires_at: input.expiresAt, created_by: me?.id ?? null,
        })).catch(() => ({ error: new Error('timeout') }));
        if (error) {
          if ((error as { code?: string }).code === '23505') return 'Un code promo porte déjà ce nom.';
          return 'La création du code a échoué. Réessayez.';
        }
        await refresh();
        return null;
      });
    },

    async adminTogglePromoCode(id, active) {
      if (active) {
        const promo = stateRef.current.promoCodes.find((x) => x.id === id);
        if (promo?.expiresAt && new Date(promo.expiresAt).getTime() <= Date.now()) return false;
        if (promo && promo.maxUses !== null && promo.usesCount >= promo.maxUses) return false;
      }
      const { data, error } = await withServerTimeout(sb.from('promo_codes')
        .update({ active }).eq('id', id).select('id')).catch(() => ({ data: null, error: new Error('timeout') }));
      if (error || !data?.length) return false;
      await refresh();
      return true;
    },

    async adminCloseRestitution(id, reason) {
      const trimmed = reason.trim();
      if (!trimmed) throw new Error('Le motif de clôture de la restitution est obligatoire.');
      if (trimmed.length > 1000) throw new Error('Le motif est trop long (1 000 caractères maximum).');
      await guard(`admin-close-restitution:${id}`, undefined, async () => {
        // RPC admin_close_restitution(p_delivery_id, p_reason) ->
        // 'ok' | 'not_admin' | 'reason_required' | 'not_found' |
        // 'bad_status'. Fin de parcours : a_restituer -> annulee,
        // motif enregistré côté serveur. Aucun UPDATE direct.
        const { data, error } = await withServerTimeout(
          sb.rpc('admin_close_restitution', { p_delivery_id: id, p_reason: trimmed }),
        ).catch(() => ({ data: null, error: new Error('timeout') }));
        if (error) {
          throw new Error(frenchServerError(error, 'La clôture de la restitution a échoué (connexion). Réessayez.'));
        }
        const result = String(data);
        if (result === 'ok') {
          await refresh();
          return;
        }
        if (result === 'reason_required') throw new Error('Le motif de clôture de la restitution est obligatoire.');
        if (result === 'not_admin') throw new Error('Clôture réservée à l’administration.');
        if (result === 'not_found') throw new Error('Cette livraison n’existe plus.');
        if (result === 'bad_status') throw new Error('Cette course n’est pas en restitution : clôture de restitution impossible (déjà terminée, ou colis pas encore en restitution).');
        throw new Error('La clôture de la restitution a échoué. Réessayez.');
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [state, authReady, loadError, gpsStatus, gpsError, paymentReturnStatus, passwordRecovery, hasMoreDeliveries]);

  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

export function useStore(): Store {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error('useStore doit être utilisé dans <StoreProvider>');
  return ctx;
}

// ─── Helpers partagés ─────────────────────────────────────────────────────────

export function isSubscriptionActive(sub?: Subscription | null): boolean {
  if (!sub || !sub.endsAt) return false;
  // Mon état vient de get_my_subscription_state : usable fait foi
  // (gel validation/suspension et crédit différé déjà appliqués).
  if (typeof sub.usable === 'boolean') {
    return sub.usable && new Date(sub.endsAt).getTime() > Date.now();
  }
  if (sub.status !== 'actif') return false;
  return new Date(sub.endsAt).getTime() > Date.now();
}

/** Un livreur peut accepter : abonnement actif ET non suspendu. */
export function canCourierAccept(courier: Courier | null | undefined, sub?: Subscription | null): boolean {
  return Boolean(courier) && !courier!.suspended && isSubscriptionActive(sub);
}

export function subscriptionOf(state: AppState, courierId: string): Subscription | undefined {
  return state.subscriptions.find((s) => s.courierId === courierId);
}

/**
 * Position affichée d'un livreur pour une livraison : position GPS réelle
 * uniquement. null si inconnue — avant, le marqueur était placé au point
 * de retrait, donnant l'impression que le livreur était déjà là.
 */
export function courierDisplayPosition(delivery: Delivery, courier?: Courier | null): LatLng | null {
  if (delivery.status === 'livree') return delivery.dropoff;
  // Jamais une position périmée présentée comme la position actuelle.
  if (!courier?.position || isPositionStale(courier.positionUpdatedAt)) return null;
  return courier.position;
}

/** Au-delà de ~2 minutes sans transmission, une position GPS est périmée. */
export const POSITION_STALE_MS = 2 * 60_000;

export function isPositionStale(updatedAt: string | null | undefined): boolean {
  if (!updatedAt) return true;
  const ageMs = Date.now() - new Date(updatedAt).getTime();
  // Horloge décalée (position « dans le futur ») : pas une position fraîche.
  if (ageMs < -5_000) return true; // futur = incohérent, pas frais
  return ageMs > POSITION_STALE_MS;
}

/**
 * « En ligne » frais : heartbeat serveur récent (≤ 90 s). Un livreur
 * online=true sans heartbeat récent est un fantôme (app fermée).
 */
export function isCourierOnlineFresh(courier: Courier | null | undefined): boolean {
  if (!courier?.online || courier.suspended) return false;
  if (!courier.lastSeenAt) return false;
  const ageMs = Date.now() - new Date(courier.lastSeenAt).getTime();
  return ageMs >= -5_000 && ageMs <= 90_000;
}

/** Ancienneté lisible d'une position (« il y a 5 min »). */
export function positionAgeLabel(updatedAt: string | null | undefined): string {
  if (!updatedAt) return 'position inconnue';
  const ageMs = Date.now() - new Date(updatedAt).getTime();
  if (ageMs < -5_000) return 'heure GPS incohérente (horloge décalée)';
  const secs = Math.max(0, Math.round(ageMs / 1000));
  if (secs < 10) return 'à l’instant';
  if (secs < 60) return `il y a ${secs} s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `il y a ${mins} min`;
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `il y a ${hours} h ${String(mins % 60).padStart(2, '0')}` : `il y a ${Math.floor(hours / 24)} j`;
}

export function formatPrice(n: number): string {
  return `${n.toLocaleString('fr-FR')} F`;
}

export function formatDate(isoStr: string | null): string {
  if (!isoStr) return '—';
  return new Date(isoStr).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function formatDateTime(isoStr: string | null): string {
  if (!isoStr) return '—';
  return new Date(isoStr).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function isToday(isoStr: string | null): boolean {
  if (!isoStr) return false;
  const d = new Date(isoStr);
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

export function isThisMonth(isoStr: string | null): boolean {
  if (!isoStr) return false;
  const d = new Date(isoStr);
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
}

/** Lien public de suivi d'une livraison (page /suivi/<token>, sans compte). */
export function publicTrackingUrl(token: string): string {
  if (typeof window === 'undefined') return `${SITE_URL}/suivi/${token}`;
  return `${window.location.origin}/suivi/${token}`;
}

/** Taux d'annulation d'un livreur : annulations / (annulations + livrées). */
export function cancellationRate(cancellations: number, deliveredCount: number): number {
  const total = cancellations + deliveredCount;
  if (total === 0) return 0;
  return cancellations / total;
}

export function isThisWeek(isoStr: string | null): boolean {
  if (!isoStr) return false;
  return Date.now() - new Date(isoStr).getTime() < 7 * 24 * 3600_000;
}

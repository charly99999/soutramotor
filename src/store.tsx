import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { requireSupabase, syntheticEmail, normalizeCiPhone } from './lib/supabase';
import {
  EXPIRY_REASON, isStalePending, pendingCutoffIso,
} from './lib/expiry';
export {
  PENDING_EXPIRY_MINUTES, isExpiredDelivery, isStalePending, pendingMinutesLeft,
} from './lib/expiry';
import type {
  AddressLabel, AppState, BusinessRequest, Courier, Delivery, DeliveryStatus, LatLng,
  Profile, PromoCode, Rating, Referral, ReportStatus, Role, SavedAddress, Subscription,
  SupportReport,
} from './types';
import { SUBSCRIPTION_PRICE } from './types';

// ─── SOUTRAMOTOR — Couche de données PRODUCTION (Supabase) ────────────────────
// Les écrans (Client, Livreur, Admin, carte) consomment le même `state`
// qu'en v1, mais il est désormais alimenté par Supabase :
//   • Auth : numéro de téléphone + mot de passe (e-mail synthétique
//     phone{10 chiffres}@soutramotor.app, inscription via l'Edge Function
//     « register-user » — voir supabase/functions/register-user).
//   • Livraisons, abonnements, positions : tables Postgres + Realtime
//     (postgres_changes) pour le temps réel entre téléphones.
//   • Le code de confirmation est vérifié CÔTÉ SERVEUR par la fonction RPC
//     complete_delivery (voir supabase/schema.sql), avec compteur d'échecs
//     et verrouillage après 5 tentatives.
//   • Lot V4 : suivi public (RPC get_public_tracking), adresses favorites,
//     signalements, demandes entreprise, parrainage et codes promo — voir
//     supabase/migration_v4.sql.
// Sans variables d'environnement, App.tsx affiche l'écran
// « Configuration serveur manquante » — aucun retour aux données de démo.

const EMPTY_STATE: AppState = {
  profiles: [], couriers: [], subscriptions: [], deliveries: [], ratings: [],
  addresses: [], supportReports: [], businessRequests: [], referrals: [], promoCodes: [],
  session: null,
};

export function newConfirmationCode(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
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

// ─── Lignes brutes Supabase (snake_case) ──────────────────────────────────────

interface ProfileRow {
  id: string; phone: string; name: string; role: Role; is_admin: boolean; created_at: string;
}
interface CourierRow {
  id: string; plate: string; city: string; zone: string;
  photo_url: string | null; id_card_url: string | null;
  verified: boolean; online: boolean;
  rating_avg: number | string; rating_count: number; created_at: string;
  referral_code: string | null; cancellations_count: number;
}
interface SubscriptionRow {
  id: string; courier_id: string; amount: number;
  status: Subscription['status'];
  starts_at: string | null; ends_at: string | null;
  payment_method: Subscription['paymentMethod'];
  requested_at: string | null; validated_at: string | null; created_at: string;
}
interface DeliveryRow {
  id: string; client_id: string; courier_id: string | null; city: string;
  pickup_label: string; pickup_lat: number; pickup_lng: number;
  dropoff_label: string; dropoff_lat: number; dropoff_lng: number;
  parcel_description: string; price: number;
  recipient_name: string; recipient_phone: string;
  confirmation_code: string | null;
  status: DeliveryStatus;
  created_at: string; accepted_at: string | null; picked_up_at: string | null; delivered_at: string | null;
  code_attempts: number; code_help_requested_at: string | null;
  delivery_proof_url: string | null;
  client_confirmed: boolean; closed_by_admin: boolean; admin_close_reason: string | null;
  tracking_token: string | null; priority: boolean;
  cancelled_by_courier_id: string | null; cancelled_by_courier_at: string | null;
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

// ─── Conversions lignes → modèle de l'application ─────────────────────────────

function mapProfile(r: ProfileRow): Profile {
  return {
    id: r.id, phone: r.phone, name: r.name,
    role: r.is_admin ? 'admin' : r.role,
    createdAt: r.created_at,
  };
}

function mapCourier(r: CourierRow, profilesById: Map<string, Profile>, positions: PositionsMap): Courier {
  const p = profilesById.get(r.id);
  const pos = positions[r.id];
  return {
    id: r.id,
    name: p?.name ?? 'Livreur',
    phone: p?.phone ?? '',
    plate: r.plate, city: r.city, zone: r.zone,
    photoUrl: r.photo_url, idCardUrl: r.id_card_url,
    verified: r.verified, online: r.online,
    position: pos ? { lat: pos.lat, lng: pos.lng } : null,
    positionUpdatedAt: pos?.updatedAt ?? null,
    ratingAvg: Number(r.rating_avg) || 0,
    ratingCount: r.rating_count ?? 0,
    referralCode: r.referral_code ?? null,
    cancellationsCount: r.cancellations_count ?? 0,
    createdAt: r.created_at,
  };
}

function mapSubscription(r: SubscriptionRow): Subscription {
  return {
    id: r.id, courierId: r.courier_id, amount: r.amount, status: r.status,
    startsAt: r.starts_at, endsAt: r.ends_at,
    paymentMethod: r.payment_method,
    requestedAt: r.requested_at, validatedAt: r.validated_at,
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
  const pending = rows.find((r) => r.status === 'en_attente_validation'); // triées par created_at desc
  if (pending) return mapSubscription(pending);
  const suspended = rows.find((r) => r.status === 'suspendu');
  if (suspended) return mapSubscription(suspended);
  return mapSubscription(rows[0]);
}

function progressFor(status: DeliveryStatus, pickup: LatLng, dropoff: LatLng, courierPos?: LatLng | null): number {
  switch (status) {
    case 'livree': return 1;
    case 'acceptee': return 0.2;
    case 'recuperee': return 0.45;
    case 'en_route': {
      if (!courierPos) return 0.6;
      // Projection du livreur sur le segment retrait → destination.
      const dx = dropoff.lat - pickup.lat;
      const dy = dropoff.lng - pickup.lng;
      const len2 = dx * dx + dy * dy;
      if (len2 === 0) return 0.6;
      const t = ((courierPos.lat - pickup.lat) * dx + (courierPos.lng - pickup.lng) * dy) / len2;
      return Math.min(0.97, Math.max(0.05, t));
    }
    default: return 0;
  }
}

function mapDelivery(r: DeliveryRow, profilesById: Map<string, Profile>, positions: PositionsMap): Delivery {
  const client = profilesById.get(r.client_id);
  const pickup = { lat: r.pickup_lat, lng: r.pickup_lng };
  const dropoff = { lat: r.dropoff_lat, lng: r.dropoff_lng };
  const courierPos = r.courier_id ? positions[r.courier_id] : undefined;
  return {
    id: r.id,
    clientId: r.client_id,
    clientName: client?.name ?? 'Client',
    clientPhone: client?.phone ?? '',
    courierId: r.courier_id,
    city: r.city,
    pickupLabel: r.pickup_label, pickup,
    dropoffLabel: r.dropoff_label, dropoff,
    parcelDescription: r.parcel_description,
    price: r.price,
    recipientName: r.recipient_name,
    recipientPhone: r.recipient_phone,
    // Le code n'est sélectionné que pour le client propriétaire et l'admin ;
    // pour le livreur, la colonne n'est pas demandée (vérification serveur).
    confirmationCode: r.confirmation_code ?? '',
    status: r.status,
    progress: progressFor(r.status, pickup, dropoff, courierPos ? { lat: courierPos.lat, lng: courierPos.lng } : null),
    createdAt: r.created_at,
    acceptedAt: r.accepted_at, pickedUpAt: r.picked_up_at, deliveredAt: r.delivered_at,
    codeAttempts: r.code_attempts ?? 0,
    codeHelpRequestedAt: r.code_help_requested_at,
    deliveryProofUrl: r.delivery_proof_url,
    clientConfirmed: r.client_confirmed ?? false,
    closedByAdmin: r.closed_by_admin ?? false,
    adminCloseReason: r.admin_close_reason,
    trackingToken: r.tracking_token ?? '',
    priority: r.priority ?? false,
    cancelledByCourierId: r.cancelled_by_courier_id ?? null,
    cancelledByCourierAt: r.cancelled_by_courier_at ?? null,
  };
}

function mapRating(r: RatingRow): Rating {
  return {
    id: r.id, deliveryId: r.delivery_id, courierId: r.courier_id,
    clientId: r.client_id, stars: r.stars, comment: r.comment, createdAt: r.created_at,
  };
}

function mapAddress(r: AddressRow): SavedAddress {
  return {
    id: r.id, clientId: r.client_id, label: r.label, addressText: r.address_text,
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

// Colonnes demandées pour les livraisons : le livreur ne reçoit JAMAIS le code.
const DELIVERY_COLS_CLIENT =
  'id, client_id, courier_id, city, pickup_label, pickup_lat, pickup_lng, dropoff_label, dropoff_lat, dropoff_lng, parcel_description, price, recipient_name, recipient_phone, confirmation_code, status, created_at, accepted_at, picked_up_at, delivered_at, code_attempts, code_help_requested_at, delivery_proof_url, client_confirmed, closed_by_admin, admin_close_reason, tracking_token, priority, cancelled_by_courier_id, cancelled_by_courier_at';
const DELIVERY_COLS_COURIER =
  'id, client_id, courier_id, city, pickup_label, pickup_lat, pickup_lng, dropoff_label, dropoff_lat, dropoff_lng, parcel_description, price, recipient_name, recipient_phone, status, created_at, accepted_at, picked_up_at, delivered_at, code_attempts, code_help_requested_at, delivery_proof_url, client_confirmed, closed_by_admin, admin_close_reason, priority';

// ─── Interface du store ───────────────────────────────────────────────────────

export type CompleteResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'wrong_code' | 'locked' | 'already_closed' | 'network' | 'unknown';
      attempts?: number; // échecs enregistrés côté serveur
      attemptsLeft?: number; // tentatives restantes avant verrouillage (sur wrong_code)
    };

export const MAX_CODE_ATTEMPTS = 5;

interface Store {
  state: AppState;
  authReady: boolean;
  /** Message d'échec du chargement principal (réseau/serveur), sinon null.
   *  Avant : les erreurs de chargement étaient avalées et l'app affichait
   *  des états vides (« Aucune demande ») en pleine panne réseau. */
  loadError: string | null;
  currentProfile: Profile | null;
  currentCourier: Courier | null;
  signIn: (phone: string, password: string) => Promise<string | null>;
  signUp: (phone: string, password: string, name: string, role: 'client' | 'courier') => Promise<string | null>;
  logout: () => void;
  // Client
  createDelivery: (d: Omit<Delivery, 'id' | 'clientId' | 'clientName' | 'clientPhone' | 'courierId' | 'confirmationCode' | 'status' | 'progress' | 'createdAt' | 'acceptedAt' | 'pickedUpAt' | 'deliveredAt' | 'codeAttempts' | 'codeHelpRequestedAt' | 'deliveryProofUrl' | 'clientConfirmed' | 'closedByAdmin' | 'adminCloseReason' | 'trackingToken' | 'priority' | 'cancelledByCourierId' | 'cancelledByCourierAt'>) => Promise<Delivery>;
  cancelDelivery: (id: string) => Promise<boolean>; // false = annulation non appliquée (déjà acceptée, erreur…)
  rateDelivery: (deliveryId: string, stars: number, comment: string) => Promise<void>;
  clientConfirmDelivery: (id: string) => Promise<boolean>;
  // Profil / adresses / assistance / entreprise (lot V4)
  updateMyName: (name: string) => Promise<boolean>;
  addAddress: (a: { label: AddressLabel; addressText: string; point: LatLng | null }) => Promise<void>;
  updateAddress: (id: string, a: { label: AddressLabel; addressText: string; point: LatLng | null }) => Promise<void>;
  deleteAddress: (id: string) => Promise<void>;
  submitSupportReport: (r: { deliveryId: string | null; category: string; message: string }) => Promise<boolean>;
  submitBusinessRequest: (r: { companyName: string; phone: string; estimatedVolume: string; message: string }) => Promise<boolean>;
  // Livreur
  registerCourier: (c: Pick<Courier, 'name' | 'phone' | 'plate' | 'city' | 'zone' | 'photoUrl' | 'idCardUrl'> & { referralCode?: string }) => Promise<void>;
  setOnline: (online: boolean) => void;
  setCourierPosition: (lat: number, lng: number) => void;
  acceptDelivery: (id: string) => Promise<boolean>;
  advanceDelivery: (id: string) => Promise<void>;
  completeDelivery: (id: string, code: string) => Promise<CompleteResult>;
  courierCancelRun: (id: string) => Promise<string | null>; // null = succès, sinon message
  reportCodeProblem: (id: string) => Promise<void>;
  setDeliveryProof: (id: string, dataUrl: string) => Promise<void>;
  requestSubscriptionPayment: (method: 'wave' | 'mtn_money') => Promise<string | null>; // null = déclaration enregistrée, sinon message à afficher (garde-fou SasPay)
  startPaystackSubscription: () => Promise<string | null>;
  startSaspaySubscription: () => Promise<string | null>;
  redeemPromoCode: (code: string) => Promise<string>; // message affichable
  refreshData: () => Promise<void>;
  // Admin
  validateSubscription: (courierId: string) => Promise<void>;
  suspendCourier: (courierId: string) => Promise<void>;
  verifyCourier: (courierId: string) => Promise<void>;
  adminCloseDelivery: (id: string, reason: string) => Promise<void>;
  adminSetReportStatus: (id: string, status: ReportStatus) => Promise<void>;
  adminSetBusinessStatus: (id: string, status: ReportStatus) => Promise<void>;
  adminCreatePromoCode: (p: { code: string; days: number; maxUses: number | null; expiresAt: string | null }) => Promise<string | null>;
  adminTogglePromoCode: (id: string, active: boolean) => Promise<void>;
}

const StoreContext = createContext<Store | null>(null);

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const sb = requireSupabase();
  const [state, setState] = useState<AppState>(EMPTY_STATE);
  const [authReady, setAuthReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const stateRef = useRef(state);
  stateRef.current = state;
  const profileRef = useRef<Profile | null>(null);
  const userIdRef = useRef<string | null>(null);
  const positionsRef = useRef<PositionsMap>({});
  const channelsRef = useRef<RealtimeChannel[]>([]);
  const refreshTimerRef = useRef<number | null>(null);
  const loadingRef = useRef<Promise<void> | null>(null);
  const lastPosSentRef = useRef(0);
  const lastExpireCallRef = useRef(0);

  const myProfile = () => profileRef.current;
  const myCourierFromState = () =>
    stateRef.current.couriers.find((c) => c.id === profileRef.current?.id) ?? null;

  // ── Chargement complet des données pour l'utilisateur connecté ────────────
  const loadForUser = (userId: string): Promise<void> => {
    if (loadingRef.current) return loadingRef.current;
    const run = (async () => {
      setLoadError(null);
      // Expiration 15 min (décision Marc 14 déc.) : avant de charger,
      // on fait expirer côté serveur les demandes sans livreur trop
      // vieilles. Erreur ignorée si la migration n'est pas encore
      // appliquée : les filtres ci-dessous restent le filet.
      if (Date.now() - lastExpireCallRef.current > 25_000) {
        lastExpireCallRef.current = Date.now();
        await sb.rpc('expire_stale_deliveries').then(
          () => undefined,
          () => undefined,
        );
      }
      const { data: myRow, error } = await sb
        .from('profiles')
        .select('id, phone, name, role, is_admin, created_at')
        .eq('id', userId)
        .single();
      if (error && (error as { code?: string }).code !== 'PGRST116') {
        // Échec de CHARGEMENT (réseau/serveur), à distinguer du « profil
        // absent » ci-dessous : on ne déconnecte PAS l'utilisateur, on
        // signale l'erreur pour qu'il puisse réessayer (userIdRef est posé
        // pour que refreshData() puisse relancer le chargement).
        userIdRef.current = userId;
        setLoadError('Impossible de charger vos données. Vérifiez votre connexion internet, puis réessayez.');
        return;
      }
      if (!myRow) {
        // Compte Auth sans profil : on ne laisse pas l'app dans un état incohérent.
        await sb.auth.signOut().catch(() => undefined);
        profileRef.current = null;
        userIdRef.current = null;
        setState(EMPTY_STATE);
        return;
      }
      const me = mapProfile(myRow as ProfileRow);
      profileRef.current = me;
      userIdRef.current = userId;
      const role = me.role;

      let profiles: Profile[] = [me];
      let couriers: Courier[] = [];
      let subscriptions: Subscription[] = [];
      let deliveries: Delivery[] = [];
      let ratings: Rating[] = [];
      // Échec d'au moins une requête principale du chargement : signalé à
      // l'écran (bandeau + « Réessayer ») au lieu d'états vides silencieux.
      let mainLoadFailed = false;
      // Lot V4
      let addresses: SavedAddress[] = [];
      let supportReports: SupportReport[] = [];
      let businessRequests: BusinessRequest[] = [];
      let referrals: Referral[] = [];
      let promoCodes: PromoCode[] = [];
      const profilesById = new Map<string, Profile>([[me.id, me]]);

      const addProfiles = (rows: ProfileRow[]) => {
        for (const r of rows) profilesById.set(r.id, mapProfile(r));
      };
      const fetchProfiles = async (ids: string[]) => {
        const wanted = [...new Set(ids)].filter((id) => id && !profilesById.has(id));
        if (!wanted.length) return;
        const { data } = await sb
          .from('profiles')
          .select('id, phone, name, role, is_admin, created_at')
          .in('id', wanted);
        if (data) addProfiles(data as ProfileRow[]);
      };
      const fetchPositions = async (courierIds: string[]) => {
        const wanted = [...new Set(courierIds)].filter(Boolean);
        if (!wanted.length) return;
        const { data } = await sb.from('courier_positions').select('*').in('courier_id', wanted);
        for (const p of (data as PositionRow[] | null) ?? []) {
          positionsRef.current[p.courier_id] = { lat: p.lat, lng: p.lng, updatedAt: p.updated_at };
        }
      };

      if (role === 'admin') {
        const [pRes, cRes, sRes, dRes] = await Promise.all([
          sb.from('profiles').select('id, phone, name, role, is_admin, created_at').limit(1000),
          sb.from('couriers').select('*').limit(1000),
          sb.from('subscriptions').select('*').order('created_at', { ascending: false }).limit(1000),
          sb.from('deliveries').select(DELIVERY_COLS_CLIENT).order('created_at', { ascending: false }).limit(1000),
        ]);
        if (pRes.error || cRes.error || sRes.error || dRes.error) mainLoadFailed = true;
        if (pRes.data) {
          profilesById.clear();
          addProfiles(pRes.data as ProfileRow[]);
          profiles = [...profilesById.values()];
        }
        const courierRows = (cRes.data as CourierRow[] | null) ?? [];
        couriers = courierRows.map((r) => mapCourier(r, profilesById, positionsRef.current));
        const subRows = (sRes.data as SubscriptionRow[] | null) ?? [];
        const byCourier = new Map<string, SubscriptionRow[]>();
        for (const r of subRows) {
          const arr = byCourier.get(r.courier_id) ?? [];
          arr.push(r);
          byCourier.set(r.courier_id, arr);
        }
        subscriptions = [...byCourier.values()]
          .map((rows) => pickCurrentSubscription(rows))
          .filter((s): s is Subscription => Boolean(s));
        deliveries = ((dRes.data as DeliveryRow[] | null) ?? []).map((r) =>
          mapDelivery(r, profilesById, positionsRef.current),
        );
        // Lot V4 (admin) : signalements, demandes entreprise, codes promo.
        const [repRes, bizRes, promoRes] = await Promise.all([
          sb.from('support_reports').select('*').order('created_at', { ascending: false }).limit(500),
          sb.from('business_requests').select('*').order('created_at', { ascending: false }).limit(500),
          sb.from('promo_codes').select('*').order('created_at', { ascending: false }).limit(500),
        ]);
        supportReports = ((repRes.data as SupportReportRow[] | null) ?? []).map((r) =>
          mapSupportReport(r, profilesById),
        );
        businessRequests = ((bizRes.data as BusinessRequestRow[] | null) ?? []).map((r) =>
          mapBusinessRequest(r, profilesById),
        );
        promoCodes = ((promoRes.data as PromoCodeRow[] | null) ?? []).map(mapPromoCode);
      } else if (role === 'courier') {
        const { data: myCourierRow, error: myCourierError } = await sb.from('couriers').select('*').eq('id', userId).maybeSingle();
        const { data: mySubRows, error: mySubError } = await sb
          .from('subscriptions')
          .select('*')
          .eq('courier_id', userId)
          .order('created_at', { ascending: false });
        if (myCourierError || mySubError) mainLoadFailed = true;
        const current = pickCurrentSubscription((mySubRows as SubscriptionRow[] | null) ?? []);
        subscriptions = current ? [current] : [];

        const courierRowRaw = myCourierRow as CourierRow | null;
        // Plaque vide = ligne de départ créée à l'inscription, profil livreur
        // pas encore complété → l'écran d'inscription livreur doit s'afficher.
        const courierRow = courierRowRaw && courierRowRaw.plate ? courierRowRaw : null;
        let deliveryRows: DeliveryRow[] = [];
        if (courierRow) {
          const [mineRes, pendingRes, cityCouriersRes] = await Promise.all([
            sb.from('deliveries').select(DELIVERY_COLS_COURIER).eq('courier_id', userId)
              .order('created_at', { ascending: false }).limit(300),
            // Les livreurs ne voient JAMAIS une demande de plus de
            // 15 minutes (expiration), même si la RPC serveur n'a
            // pas encore tourné.
            sb.from('deliveries').select(DELIVERY_COLS_COURIER).eq('status', 'en_attente')
              .eq('city', courierRow.city)
              .gte('created_at', pendingCutoffIso())
              .order('created_at', { ascending: false }).limit(300),
            sb.from('couriers').select('*').eq('city', courierRow.city).limit(200),
          ]);
          if (mineRes.error || pendingRes.error) mainLoadFailed = true;
          const seen = new Set<string>();
          for (const r of [...((mineRes.data as DeliveryRow[] | null) ?? []), ...((pendingRes.data as DeliveryRow[] | null) ?? [])]) {
            if (!seen.has(r.id)) {
              seen.add(r.id);
              deliveryRows.push(r);
            }
          }
          await fetchProfiles(deliveryRows.map((d) => d.client_id));
          const cityCourierRows = (cityCouriersRes.data as CourierRow[] | null) ?? [];
          await fetchProfiles(cityCourierRows.map((c) => c.id));
          await fetchPositions([userId, ...cityCourierRows.map((c) => c.id)]);
          const byId = new Map<string, CourierRow>();
          for (const r of [...cityCourierRows, courierRow]) byId.set(r.id, r);
          couriers = [...byId.values()].map((r) => mapCourier(r, profilesById, positionsRef.current));
        }
        deliveries = deliveryRows.map((r) => mapDelivery(r, profilesById, positionsRef.current));
        profiles = [...profilesById.values()];
        // Lot V4 (livreur) : ses filleuls parrainés.
        const { data: myReferrals } = await sb
          .from('referrals')
          .select('*')
          .eq('referrer_courier_id', userId)
          .order('created_at', { ascending: false });
        referrals = ((myReferrals as ReferralRow[] | null) ?? []).map(mapReferral);
      } else {
        // Client
        const { data: myDeliveries, error: myDeliveriesError } = await sb
          .from('deliveries')
          .select(DELIVERY_COLS_CLIENT)
          .eq('client_id', userId)
          .order('created_at', { ascending: false })
          .limit(300);
        if (myDeliveriesError) mainLoadFailed = true;
        const deliveryRows = (myDeliveries as DeliveryRow[] | null) ?? [];
        // Filet client : si la RPC serveur n'a pas (encore) expiré
        // une de MES demandes en attente depuis plus de 15 minutes,
        // je l'annule moi-même (RLS : le client peut annuler sa
        // demande en attente) et je pose le motif d'expiration en
        // local pour afficher le vrai message + « Relancer ».
        for (const r of deliveryRows) {
          if (isStalePending({ status: r.status, createdAt: r.created_at })) {
            const { data: cancelled } = await sb
              .from('deliveries')
              .update({ status: 'annulee' })
              .eq('id', r.id)
              .eq('status', 'en_attente')
              .select('id');
            if (cancelled?.length) {
              r.status = 'annulee';
              r.admin_close_reason = EXPIRY_REASON;
            }
          }
        }
        const courierIds = deliveryRows.map((d) => d.courier_id).filter((x): x is string => Boolean(x));
        await fetchProfiles(courierIds);
        if (courierIds.length) {
          const { data: courierRows } = await sb.from('couriers').select('*').in('id', courierIds);
          await fetchPositions(courierIds);
          couriers = ((courierRows as CourierRow[] | null) ?? []).map((r) =>
            mapCourier(r, profilesById, positionsRef.current),
          );
        }
        const { data: myRatings } = await sb.from('ratings').select('*').eq('client_id', userId);
        ratings = ((myRatings as RatingRow[] | null) ?? []).map(mapRating);
        deliveries = deliveryRows.map((r) => mapDelivery(r, profilesById, positionsRef.current));
        profiles = [...profilesById.values()];
        // Lot V4 (client) : adresses favorites + mes signalements.
        const [addrRes, repRes] = await Promise.all([
          sb.from('saved_addresses').select('*').eq('client_id', userId)
            .order('created_at', { ascending: false }),
          sb.from('support_reports').select('*').eq('reporter_id', userId)
            .order('created_at', { ascending: false }).limit(100),
        ]);
        addresses = ((addrRes.data as AddressRow[] | null) ?? []).map(mapAddress);
        supportReports = ((repRes.data as SupportReportRow[] | null) ?? []).map((r) =>
          mapSupportReport(r, profilesById),
        );
      }

      setState({
        profiles, couriers, subscriptions, deliveries, ratings,
        addresses, supportReports, businessRequests, referrals, promoCodes,
        session: { profileId: me.id, role },
      });
      if (mainLoadFailed) {
        setLoadError('Certaines données n’ont pas pu être chargées (connexion ?). Touchez « Réessayer » pour recharger.');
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

  // ── Temps réel : livraisons, abonnements, positions GPS ────────────────────
  const subscribeRealtime = () => {
    if (channelsRef.current.length) return;
    const deliveriesChannel = sb
      .channel('soutra-deliveries')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'deliveries' }, () => scheduleRefresh())
      .subscribe();
    const subsChannel = sb
      .channel('soutra-subscriptions')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'subscriptions' }, () => scheduleRefresh())
      .subscribe();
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
            return { ...d, progress: progressFor(d.status, d.pickup, d.dropoff, { lat: row.lat, lng: row.lng }) };
          }),
        }));
      })
      .subscribe();
    channelsRef.current = [deliveriesChannel, subsChannel, positionsChannel];
  };

  const cleanupChannels = () => {
    for (const ch of channelsRef.current) void sb.removeChannel(ch);
    channelsRef.current = [];
  };

  // ── Session : restauration au démarrage ────────────────────────────────────
  useEffect(() => {
    let mounted = true;
    sb.auth.getSession().then(async ({ data }) => {
      if (data.session?.user) await loadForUser(data.session.user.id);
      if (mounted) setAuthReady(true);
    }).catch(() => {
      if (mounted) setAuthReady(true);
    });
    const { data: listener } = sb.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') {
        cleanupChannels();
        profileRef.current = null;
        userIdRef.current = null;
        positionsRef.current = {};
        setLoadError(null);
        setState(EMPTY_STATE);
      }
    });
    return () => {
      mounted = false;
      listener.subscription.unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Expiration 15 min : pendant qu'une demande est en attente, on
  // recharge toutes les 30 s pour qu'elle expire à l'heure (RPC
  // serveur + filtres) même si aucun événement temps réel n'arrive.
  useEffect(() => {
    const timer = window.setInterval(() => {
      const uid = userIdRef.current;
      if (!uid) return;
      if (stateRef.current.deliveries.some((d) => d.status === 'en_attente')) {
        void loadForUser(uid);
      }
    }, 30_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Actions ────────────────────────────────────────────────────────────────

  const signIn = async (phone: string, password: string): Promise<string | null> => {
    const email = syntheticEmail(phone);
    if (!email) return 'Numéro de téléphone invalide : entrez un numéro ivoirien à 10 chiffres (ex. 0707070707).';
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error || !data.user) {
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
    if (!password || password.length < 6) return 'Mot de passe trop court : 6 caractères minimum.';
    if (!name.trim()) return 'Votre nom est obligatoire.';
    const { data, error } = await sb.functions.invoke('register-user', {
      body: { phone: national, password, name: name.trim(), role },
    });
    if (error) {
      let message = 'L’inscription a échoué. Vérifiez votre connexion internet et réessayez.';
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.json === 'function') {
        try {
          const j = (await ctx.json()) as { error?: string };
          if (j?.error) message = j.error;
        } catch {
          /* corps illisible : on garde le message générique */
        }
      }
      return message;
    }
    if (data && typeof data === 'object' && 'error' in data && (data as { error?: unknown }).error) {
      return String((data as { error: unknown }).error);
    }
    // Compte créé par l'Edge Function → connexion immédiate.
    return signIn(phone, password);
  };

  const logout = () => {
    cleanupChannels();
    profileRef.current = null;
    userIdRef.current = null;
    positionsRef.current = {};
    setLoadError(null);
    setState(EMPTY_STATE);
    void sb.auth.signOut().catch(() => undefined);
  };

  const refresh = async () => {
    const uid = userIdRef.current;
    if (uid) await loadForUser(uid);
  };

  const store = useMemo<Store>(() => ({
    state,
    authReady,
    loadError,
    currentProfile: state.session
      ? state.profiles.find((p) => p.id === state.session?.profileId) ?? null
      : null,
    currentCourier: state.session
      ? state.couriers.find((c) => c.id === state.session?.profileId) ?? null
      : null,

    signIn,
    signUp,
    logout,

    async createDelivery(input) {
      const me = myProfile();
      if (!me) throw new Error('Session expirée : reconnectez-vous.');
      const id = uuidv4();
      const code = newConfirmationCode();
      const nowIso = new Date().toISOString();
      // Le jeton de suivi public est généré côté base (migration V4) :
      // on le récupère dans la réponse pour pouvoir partager le lien.
      const { data: inserted, error } = await sb.from('deliveries').insert({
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
        price: input.price,
        recipient_name: input.recipientName,
        recipient_phone: input.recipientPhone,
        confirmation_code: code,
        status: 'en_attente',
      }).select('tracking_token').single();
      if (error) throw new Error('La demande n’a pas pu être publiée. Vérifiez votre connexion et réessayez.');
      const delivery: Delivery = {
        ...input,
        id,
        clientId: me.id, clientName: me.name, clientPhone: me.phone,
        courierId: null, confirmationCode: code,
        status: 'en_attente', progress: 0,
        createdAt: nowIso, acceptedAt: null, pickedUpAt: null, deliveredAt: null,
        codeAttempts: 0, codeHelpRequestedAt: null, deliveryProofUrl: null,
        clientConfirmed: false, closedByAdmin: false, adminCloseReason: null,
        trackingToken: (inserted as { tracking_token?: string } | null)?.tracking_token ?? '',
        priority: false, cancelledByCourierId: null, cancelledByCourierAt: null,
      };
      setState((s) => ({ ...s, deliveries: [delivery, ...s.deliveries] }));
      return delivery;
    },

    async cancelDelivery(id) {
      // UPDATE conditionné au statut encore « en attente », résultat
      // VÉRIFIÉ (erreur ou nombre de lignes) : si un livreur vient
      // d'accepter la demande, l'annulation n'a pas lieu et l'écran doit
      // le dire. Avant : ni l'erreur ni les lignes n'étaient lues et
      // l'état local passait à « annulée » dans tous les cas, même à tort.
      const { data, error } = await sb
        .from('deliveries')
        .update({ status: 'annulee' })
        .eq('id', id)
        .eq('status', 'en_attente')
        .select('id');
      if (error || !data?.length) {
        await refresh();
        return false;
      }
      setState((s) => ({
        ...s,
        deliveries: s.deliveries.map((d) => (d.id === id ? { ...d, status: 'annulee' as const } : d)),
      }));
      return true;
    },

    async rateDelivery(deliveryId, stars, comment) {
      const me = myProfile();
      const delivery = stateRef.current.deliveries.find((d) => d.id === deliveryId);
      if (!me || !delivery?.courierId) return;
      const { error } = await sb.from('ratings').insert({
        delivery_id: deliveryId, courier_id: delivery.courierId, client_id: me.id, stars, comment,
      });
      if (!error) await refresh();
    },

    async clientConfirmDelivery(id) {
      // Filet de sécurité : le client peut clôturer sa propre livraison
      // (vérification du destinataire faite par le client lui-même).
      const { data, error } = await sb.rpc('client_confirm_delivery', { p_delivery_id: id });
      if (error) return false;
      if (data === true) await refresh();
      return data === true;
    },

    // ── Lot V4 : profil, adresses, assistance, entreprise ────────────────────

    async updateMyName(name) {
      const me = myProfile();
      const trimmed = name.trim();
      if (!me || !trimmed) return false;
      const { error } = await sb.from('profiles').update({ name: trimmed }).eq('id', me.id);
      if (error) return false;
      await refresh();
      return true;
    },

    async addAddress(input) {
      const me = myProfile();
      if (!me) return;
      const { error } = await sb.from('saved_addresses').insert({
        client_id: me.id, label: input.label, address_text: input.addressText.trim(),
        lat: input.point?.lat ?? null, lng: input.point?.lng ?? null,
      });
      if (!error) await refresh();
    },

    async updateAddress(id, input) {
      const { error } = await sb
        .from('saved_addresses')
        .update({
          label: input.label, address_text: input.addressText.trim(),
          lat: input.point?.lat ?? null, lng: input.point?.lng ?? null,
        })
        .eq('id', id);
      if (!error) await refresh();
    },

    async deleteAddress(id) {
      const { error } = await sb.from('saved_addresses').delete().eq('id', id);
      if (!error) await refresh();
    },

    async submitSupportReport(input) {
      const me = myProfile();
      if (!me || !input.message.trim()) return false;
      const { error } = await sb.from('support_reports').insert({
        reporter_id: me.id,
        delivery_id: input.deliveryId,
        category: input.category,
        message: input.message.trim(),
      });
      if (error) return false;
      await refresh();
      return true;
    },

    async submitBusinessRequest(input) {
      const me = myProfile();
      if (!me || !input.companyName.trim() || !input.phone.trim()) return false;
      const { error } = await sb.from('business_requests').insert({
        profile_id: me.id,
        company_name: input.companyName.trim(),
        phone: input.phone.trim(),
        estimated_volume: input.estimatedVolume.trim(),
        message: input.message.trim(),
      });
      if (error) return false;
      await refresh();
      return true;
    },

    async registerCourier(input) {
      const me = myProfile();
      if (!me) return;
      // Code parrain du nouveau livreur : généré à la première complétion du
      // profil (la migration V4 le fige ensuite — il ne change plus).
      const { data: existingRow } = await sb
        .from('couriers')
        .select('referral_code')
        .eq('id', me.id)
        .maybeSingle();
      const payload: Record<string, unknown> = {
        id: me.id, plate: input.plate, city: input.city, zone: input.zone,
        photo_url: input.photoUrl, id_card_url: input.idCardUrl,
      };
      const hasCode = Boolean((existingRow as { referral_code?: string } | null)?.referral_code);
      let lastError: unknown = null;
      let saved = false;
      for (let attempt = 0; attempt < 4 && !saved; attempt++) {
        if (!hasCode) payload.referral_code = newReferralCode(input.name || me.name);
        const { error } = await sb.from('couriers').upsert(payload, { onConflict: 'id' });
        if (!error) {
          saved = true;
        } else {
          lastError = error;
          // Conflit d'unicité sur le code parrain généré : on régénère.
          const errObj = error as { code?: string; message?: string; details?: string };
          const isUniqueConflict = errObj.code === '23505';
          if (hasCode || !isUniqueConflict) break;
        }
      }
      if (!saved) {
        void lastError;
        throw new Error('Enregistrement du profil livreur impossible. Réessayez.');
      }
      // Parrainage : le nouveau livreur a été invité par un autre livreur.
      if (input.referralCode && input.referralCode.trim()) {
        await sb
          .rpc('register_referral', { p_code: input.referralCode.trim() })
          .then(undefined, () => undefined);
      }
      // Garantit l'existence d'une ligne d'abonnement (inactif au départ).
      const existing = stateRef.current.subscriptions.find((s) => s.courierId === me.id);
      if (!existing) {
        await sb.from('subscriptions').insert({
          courier_id: me.id, amount: SUBSCRIPTION_PRICE, status: 'inactif',
        });
      }
      await refresh();
    },

    setOnline(online) {
      const c = myCourierFromState();
      if (!c) return;
      // Sécurité : pas de mise en ligne sans photo + pièce d'identité.
      if (online && (!c.photoUrl || !c.idCardUrl)) return;
      setState((s) => ({
        ...s,
        couriers: s.couriers.map((x) => (x.id === c.id ? { ...x, online } : x)),
      }));
      void sb.from('couriers').update({ online }).eq('id', c.id).then(() => undefined);
    },

    setCourierPosition(lat, lng) {
      const c = myCourierFromState();
      if (!c) return;
      const nowIso = new Date().toISOString();
      positionsRef.current[c.id] = { lat, lng, updatedAt: nowIso };
      setState((s) => ({
        ...s,
        couriers: s.couriers.map((x) =>
          x.id === c.id ? { ...x, position: { lat, lng }, positionUpdatedAt: nowIso } : x,
        ),
        deliveries: s.deliveries.map((d) =>
          d.courierId === c.id && d.status === 'en_route'
            ? { ...d, progress: progressFor(d.status, d.pickup, d.dropoff, { lat, lng }) }
            : d,
        ),
      }));
      // Envoi au serveur au plus toutes les ~10 secondes.
      if (Date.now() - lastPosSentRef.current >= 9000) {
        lastPosSentRef.current = Date.now();
        void sb
          .from('courier_positions')
          .upsert({ courier_id: c.id, lat, lng, updated_at: nowIso }, { onConflict: 'courier_id' })
          .then(() => undefined);
      }
    },

    async acceptDelivery(id) {
      const c = myCourierFromState();
      if (!c) return false;
      // Une demande expirée (plus de 15 min sans livreur) ne peut
      // plus être acceptée, même si l'écran l'affichait encore.
      const target = stateRef.current.deliveries.find((d) => d.id === id);
      if (target && isStalePending(target)) {
        await refresh();
        return false;
      }
      const sub = stateRef.current.subscriptions.find((x) => x.courierId === c.id);
      if (!isSubscriptionActive(sub)) return false; // seuls les abonnés actifs acceptent
      const { data, error } = await sb
        .from('deliveries')
        .update({ courier_id: c.id, status: 'acceptee', accepted_at: new Date().toISOString() })
        .eq('id', id)
        .eq('status', 'en_attente') // garde anti-course : un seul gagnant
        .gte('created_at', pendingCutoffIso()) // garde expiration 15 min
        .select('id');
      if (error || !data?.length) {
        await refresh();
        return false;
      }
      await refresh();
      return true;
    },

    async advanceDelivery(id) {
      const d0 = stateRef.current.deliveries.find((d) => d.id === id);
      if (!d0) return;
      const patch =
        d0.status === 'acceptee'
          ? { status: 'recuperee' as const, picked_up_at: new Date().toISOString() }
          : d0.status === 'recuperee'
            ? { status: 'en_route' as const }
            : null;
      if (!patch) return;
      const { data } = await sb
        .from('deliveries')
        .update(patch)
        .eq('id', id)
        .eq('status', d0.status)
        .select('id');
      if (data?.length) {
        setState((s) => ({
          ...s,
          deliveries: s.deliveries.map((d) =>
            d.id === id
              ? { ...d, status: patch.status, pickedUpAt: patch.status === 'recuperee' ? patch.picked_up_at ?? d.pickedUpAt : d.pickedUpAt }
              : d,
          ),
        }));
      } else {
        await refresh();
      }
    },

    async completeDelivery(id, code): Promise<CompleteResult> {
      // Vérification CÔTÉ SERVEUR (RPC) : le code n'est jamais comparé
      // dans le navigateur du livreur. Erreurs distinctes renvoyées à l'écran.
      try {
        const { data, error } = await sb.rpc('complete_delivery', {
          p_delivery_id: id,
          p_code: code.trim(),
        });
        if (error) return { ok: false, reason: 'network' };
        const result = String(data);
        if (result === 'ok') {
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
    },

    async courierCancelRun(id) {
      // Garantie anti-annulation (lot V4) : la demande repart en attente ET
      // prioritaire ; l'annulation est comptée chez le livreur (RPC serveur).
      try {
        const { data, error } = await sb.rpc('courier_cancel_delivery', { p_delivery_id: id });
        if (error) return 'L’annulation n’a pas abouti (problème de connexion). Réessayez.';
        const result = String(data);
        if (result === 'ok') {
          await refresh();
          return null;
        }
        if (result === 'bad_status') return 'Cette course ne peut plus être annulée à ce stade.';
        if (result === 'not_assigned') return 'Cette course ne vous est plus assignée.';
        return 'L’annulation n’a pas abouti. Réessayez.';
      } catch {
        return 'L’annulation n’a pas abouti (problème de connexion). Réessayez.';
      }
    },

    async reportCodeProblem(id) {
      // Signale le problème au client (temps réel via la ligne de livraison)
      // et laisse une trace horodatée visible aussi par l'admin.
      const nowIso = new Date().toISOString();
      setState((s) => ({
        ...s,
        deliveries: s.deliveries.map((d) => (d.id === id ? { ...d, codeHelpRequestedAt: nowIso } : d)),
      }));
      await sb.from('deliveries').update({ code_help_requested_at: nowIso }).eq('id', id);
    },

    async setDeliveryProof(id, dataUrl) {
      setState((s) => ({
        ...s,
        deliveries: s.deliveries.map((d) => (d.id === id ? { ...d, deliveryProofUrl: dataUrl } : d)),
      }));
      await sb.from('deliveries').update({ delivery_proof_url: dataUrl }).eq('id', id);
    },

    async requestSubscriptionPayment(method) {
      const c = myCourierFromState();
      if (!c) return null;
      const existing = stateRef.current.subscriptions.find((x) => x.courierId === c.id);
      const nowIso = new Date().toISOString();

      // ── Garde-fou SasPay (bug vécu le 2 déc. 2026) ──────────────────────
      // Un livreur qui vient de payer EN LIGNE ne doit jamais repasser en
      // « en_attente_validation » en cliquant aussi sur « J'ai payé » : le
      // webhook SasPay a déjà activé son abonnement (ou va le faire dans
      // les secondes qui viennent). On bloque donc la déclaration manuelle
      // si un paiement SasPay de moins de 24 h existe pour ce livreur,
      // AVANT toute écriture sur subscriptions.
      const GUARD_MSG =
        'Vous avez déjà payé en ligne — l’activation est automatique, inutile de déclarer un transfert.';
      const DAY_MS = 24 * 3600_000;
      const nowMs = Date.now();
      // Signal 1 : la session SasPay la plus récente du livreur (table
      // saspay_sessions). NB : la RLS ne laisse lire cette table qu'aux
      // admins — pour un livreur, la requête rend simplement 0 ligne,
      // sans erreur ; le signal 2 ci-dessous couvre alors le blocage.
      try {
        const { data: sessions } = await sb
          .from('saspay_sessions')
          .select('status, paid_at, created_at')
          .eq('courier_id', c.id)
          .order('created_at', { ascending: false })
          .limit(5);
        const recentPaid = (sessions ?? []).some((s) => {
          if (s.status !== 'paid') return false;
          const when = s.paid_at ?? s.created_at;
          return when ? nowMs - new Date(when).getTime() < DAY_MS : false;
        });
        if (recentPaid) return GUARD_MSG;
      } catch {
        // Best-effort : le signal 2 prend le relais.
      }
      // Signal 2 : l'abonnement courant a été activé par SasPay il y a
      // moins de 24 h (payment_method = 'saspay', validé récemment) —
      // c'est exactement l'état que le clic « J'ai payé » écrasait.
      if (
        existing?.paymentMethod === 'saspay' &&
        existing.status === 'actif' &&
        existing.validatedAt &&
        nowMs - new Date(existing.validatedAt).getTime() < DAY_MS
      ) {
        return GUARD_MSG;
      }

      if (existing) {
        await sb
          .from('subscriptions')
          .update({ status: 'en_attente_validation', payment_method: method, requested_at: nowIso })
          .eq('id', existing.id);
      } else {
        await sb.from('subscriptions').insert({
          courier_id: c.id, amount: SUBSCRIPTION_PRICE,
          status: 'en_attente_validation', payment_method: method, requested_at: nowIso,
        });
      }
      await refresh();
      return null;
    },

    async refreshData() {
      await refresh();
    },

    async startPaystackSubscription() {
      // Paiement en ligne de l'abonnement (Paystack) : l'Edge Function
      // « paystack-init » crée la transaction côté serveur (montant fixé
      // là-bas) et renvoie l'URL de paiement hébergée. L'activation de
      // l'abonnement se fera par le webhook Paystack, jamais ici.
      // Retourne un message d'erreur affichable, ou null si la redirection
      // vers la page de paiement est en cours.
      const c = myCourierFromState();
      if (!c) return 'Session livreur introuvable. Reconnectez-vous.';
      const { data, error } = await sb.functions.invoke('paystack-init', {
        body: { courier_id: c.id, callback_url: `${window.location.origin}/` },
      });
      const url = (data as { authorization_url?: string } | null)?.authorization_url;
      if (error || !url) {
        return 'Le paiement en ligne est momentanément indisponible. Réessayez dans un instant.';
      }
      window.location.assign(url);
      return null;
    },

    async startSaspaySubscription() {
      // Paiement en ligne de l'abonnement (SasPay) : l'Edge Function
      // « saspay-create-checkout » crée la session côté serveur (livreur
      // déduit du JWT, montant de 2 000 F fixé là-bas) et renvoie l'URL
      // de paiement hébergée. L'activation de l'abonnement se fera par
      // le webhook SasPay, jamais ici : au retour, l'écran Abonnement
      // relit le statut réel en base (rafraîchissements + temps réel).
      // Retourne un message d'erreur affichable, ou null si la
      // redirection vers la page de paiement est en cours.
      const c = myCourierFromState();
      if (!c) return 'Session livreur introuvable. Reconnectez-vous.';
      const { data, error } = await sb.functions.invoke('saspay-create-checkout', {
        body: { return_url: `${window.location.origin}/?saspay=retour` },
      });
      const url = (data as { checkout_url?: string } | null)?.checkout_url;
      if (error || !url) {
        return 'Le paiement en ligne est momentanément indisponible. Réessayez dans un instant.';
      }
      window.location.assign(url);
      return null;
    },

    async redeemPromoCode(code) {
      // Codes promo d'abonnement (lot V4) : la vérification et l'ajout des
      // jours se font côté serveur (RPC redeem_promo_code).
      const trimmed = code.trim();
      if (!trimmed) return 'Entrez un code promo.';
      try {
        const { data, error } = await sb.rpc('redeem_promo_code', { p_code: trimmed });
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
        if (result === 'already_used') return 'Vous avez déjà utilisé ce code promo.';
        return 'Ce code promo ne peut pas être utilisé sur ce compte.';
      } catch {
        return 'Le code n’a pas pu être vérifié (problème de connexion). Réessayez.';
      }
    },

    async validateSubscription(courierId) {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const existing = stateRef.current.subscriptions.find((x) => x.courierId === courierId);
      if (existing) {
        const base =
          existing.endsAt && new Date(existing.endsAt).getTime() > nowMs
            ? new Date(existing.endsAt).getTime()
            : nowMs;
        await sb
          .from('subscriptions')
          .update({
            status: 'actif',
            starts_at: existing.startsAt ?? nowIso,
            ends_at: new Date(base + 30 * 24 * 3600_000).toISOString(),
            validated_at: nowIso,
          })
          .eq('id', existing.id);
      } else {
        await sb.from('subscriptions').insert({
          courier_id: courierId, amount: SUBSCRIPTION_PRICE, status: 'actif',
          starts_at: nowIso, ends_at: new Date(nowMs + 30 * 24 * 3600_000).toISOString(),
          validated_at: nowIso,
        });
      }
      // Valider un abonnement marque aussi le profil comme vérifié.
      await sb.from('couriers').update({ verified: true }).eq('id', courierId);
      // Parrainage (lot V4) : si ce livreur a été parrainé, l'activation de
      // son abonnement offre +7 jours à son parrain (une seule fois).
      await sb
        .rpc('apply_referral_bonus', { p_referred: courierId })
        .then(undefined, () => undefined);
      await refresh();
    },

    async suspendCourier(courierId) {
      const existing = stateRef.current.subscriptions.find((x) => x.courierId === courierId);
      if (existing) {
        await sb.from('subscriptions').update({ status: 'suspendu' }).eq('id', existing.id);
      }
      await sb.from('couriers').update({ online: false }).eq('id', courierId);
      await refresh();
    },

    async verifyCourier(courierId) {
      await sb.from('couriers').update({ verified: true }).eq('id', courierId);
      await refresh();
    },

    async adminSetReportStatus(id, status) {
      await sb.from('support_reports').update({ status }).eq('id', id);
      await refresh();
    },

    async adminSetBusinessStatus(id, status) {
      await sb.from('business_requests').update({ status }).eq('id', id);
      await refresh();
    },

    async adminCreatePromoCode(input) {
      const me = myProfile();
      const code = input.code.trim().toUpperCase();
      if (!code) return 'Le code est obligatoire.';
      if (!input.days || input.days <= 0) return 'Le nombre de jours offerts doit être positif.';
      const { error } = await sb.from('promo_codes').insert({
        code, days: input.days, max_uses: input.maxUses,
        expires_at: input.expiresAt, created_by: me?.id ?? null,
      });
      if (error) {
        if ((error as { code?: string }).code === '23505') return 'Un code promo porte déjà ce nom.';
        return 'La création du code a échoué. Réessayez.';
      }
      await refresh();
      return null;
    },

    async adminTogglePromoCode(id, active) {
      await sb.from('promo_codes').update({ active }).eq('id', id);
      await refresh();
    },

    async adminCloseDelivery(id, reason) {
      // Clôture manuelle par l'admin (après vérification téléphonique) :
      // le motif est obligatoire et enregistré avec la livraison.
      // UPDATE CONDITIONNÉ au statut : impossible de « clôturer » une
      // livraison déjà livrée ou annulée (avant, seul l'écran filtrait —
      // un double tap ou un appel direct écrasait sa date et son motif).
      const trimmed = reason.trim();
      if (!trimmed) throw new Error('Le motif de clôture est obligatoire.');
      const { data, error } = await sb
        .from('deliveries')
        .update({
          status: 'livree',
          delivered_at: new Date().toISOString(),
          closed_by_admin: true,
          admin_close_reason: trimmed,
        })
        .eq('id', id)
        .in('status', ['en_attente', 'acceptee', 'recuperee', 'en_route'])
        .select('id');
      if (error) throw new Error('La clôture manuelle a échoué. Réessayez.');
      if (!data?.length) throw new Error('Cette livraison est déjà terminée ou annulée : clôture impossible.');
      await refresh();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [state, authReady, loadError]);

  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

export function useStore(): Store {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error('useStore doit être utilisé dans <StoreProvider>');
  return ctx;
}

// ─── Helpers partagés ─────────────────────────────────────────────────────────

export function isSubscriptionActive(sub?: Subscription | null): boolean {
  if (!sub || sub.status !== 'actif' || !sub.endsAt) return false;
  return new Date(sub.endsAt).getTime() > Date.now();
}

export function subscriptionOf(state: AppState, courierId: string): Subscription | undefined {
  return state.subscriptions.find((s) => s.courierId === courierId);
}

/** Position affichée d'un livreur pour une livraison : position GPS réelle
 *  (table courier_positions, temps réel) ; à défaut, le point de retrait. */
export function courierDisplayPosition(delivery: Delivery, courier?: Courier | null) {
  if (delivery.status === 'livree') return delivery.dropoff;
  return courier?.position ?? delivery.pickup;
}

/** Au-delà de ~2 minutes sans transmission, une position GPS est périmée :
 *  elle ne doit plus être présentée comme « en direct » (le livreur a pu
 *  couper son GPS, perdre le réseau ou fermer l'application). */
export const POSITION_STALE_MS = 2 * 60_000;

export function isPositionStale(updatedAt: string | null | undefined): boolean {
  if (!updatedAt) return true;
  return Date.now() - new Date(updatedAt).getTime() > POSITION_STALE_MS;
}

/** Ancienneté lisible d'une position (« il y a 5 min »). */
export function positionAgeLabel(updatedAt: string | null | undefined): string {
  if (!updatedAt) return 'position inconnue';
  const mins = Math.max(1, Math.round((Date.now() - new Date(updatedAt).getTime()) / 60_000));
  return `il y a ${mins} min`;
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
  if (typeof window === 'undefined') return `/suivi/${token}`;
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

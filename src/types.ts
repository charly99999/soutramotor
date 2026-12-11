// ─── SOUTRAMOTOR — Modèle de données ─────────────────────────────────────────
// Ce modèle est aligné 1:1 avec le schéma de production Supabase
// (voir supabase/schema.sql : profiles, couriers, subscriptions, deliveries,
// ratings). Les données vivent dans Supabase (voir src/store.tsx et
// src/lib/supabase.ts) ; le déploiement est décrit dans DEPLOIEMENT.md.

export type Role = 'client' | 'courier' | 'admin';

export type DeliveryStatus =
  | 'en_attente' // créée par le client, aucun livreur
  | 'acceptee' // un livreur abonné a accepté
  | 'recuperee' // colis récupéré chez l'expéditeur
  | 'en_route' // en cours de livraison (position GPS suivie)
  | 'livree' // terminée (code de confirmation saisi)
  | 'annulee';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface City {
  name: string;
  center: LatLng;
  zoom: number;
}

export interface Profile {
  id: string;
  phone: string;
  name: string;
  role: Role;
  createdAt: string; // ISO
}

export type SubscriptionStatus = 'actif' | 'inactif' | 'en_attente_validation' | 'suspendu';

export interface Courier {
  id: string; // = profile id
  name: string;
  phone: string;
  plate: string; // immatriculation moto
  city: string; // ville principale
  zone: string; // quartier / zone d'activité
  photoUrl: string | null; // v1 : upload simulé (data URL ou null)
  idCardUrl: string | null; // pièce d'identité (upload simulé)
  verified: boolean; // profil vérifié par l'admin
  online: boolean;
  position: LatLng | null; // dernière position GPS connue
  positionUpdatedAt: string | null;
  ratingAvg: number;
  ratingCount: number;
  // ── Lot V4 ──
  referralCode: string | null; // code parrain unique du livreur
  cancellationsCount: number; // courses acceptées puis annulées par ce livreur
  createdAt: string;
}

export interface Subscription {
  id: string;
  courierId: string;
  amount: number; // 2000 FCFA
  status: SubscriptionStatus;
  startsAt: string | null;
  endsAt: string | null; // fin de validité (badge « Actif jusqu'au… »)
  paymentMethod: 'wave' | 'mtn_money' | 'paystack' | 'saspay' | null;
  requestedAt: string | null; // quand le livreur a cliqué « J'ai payé »
  validatedAt: string | null;
}

export interface Delivery {
  id: string;
  clientId: string;
  clientName: string;
  clientPhone: string;
  courierId: string | null;
  city: string;
  pickupLabel: string;
  pickup: LatLng;
  dropoffLabel: string;
  dropoff: LatLng;
  parcelDescription: string;
  price: number; // FCFA — 100 % pour le livreur, 0 % de commission
  recipientName: string;
  recipientPhone: string;
  confirmationCode: string; // code à 4 chiffres donné au destinataire (vérifié côté serveur)
  status: DeliveryStatus;
  progress: number; // 0 → 1, dérivé du statut et de la position GPS réelle du livreur
  createdAt: string;
  acceptedAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string | null;
  // ── Filets de sécurité autour du code de confirmation ──
  codeAttempts: number; // nombre d'échecs de saisie du code (blocage à 5)
  codeHelpRequestedAt: string | null; // le livreur a cliqué « Problème avec le code »
  deliveryProofUrl: string | null; // photo du colis remis (preuve de secours)
  clientConfirmed: boolean; // le client a confirmé la réception lui-même (contournement)
  closedByAdmin: boolean; // clôture manuelle par l'administration
  adminCloseReason: string | null; // motif obligatoire de la clôture admin
  // ── Lot V4 ──
  trackingToken: string; // jeton du lien de suivi public /suivi/<token>
  priority: boolean; // demande prioritaire (relancée après annulation livreur)
  cancelledByCourierId: string | null; // livreur ayant annulé cette demande
  cancelledByCourierAt: string | null; // quand l'annulation a eu lieu
}

export interface Rating {
  id: string;
  deliveryId: string;
  courierId: string;
  clientId: string;
  stars: number; // 1 → 5
  comment: string;
  createdAt: string;
}

// ─── Lot V4 : adresses favorites, assistance, entreprise, parrainage, promos ──

export type AddressLabel = 'Maison' | 'Bureau' | 'Autre';

export interface SavedAddress {
  id: string;
  clientId: string;
  label: AddressLabel;
  addressText: string;
  point: LatLng | null; // point GPS optionnel (géocodage)
  createdAt: string;
}

export type ReportStatus = 'nouveau' | 'en_cours' | 'resolu';

export interface SupportReport {
  id: string;
  reporterId: string;
  reporterName: string; // résolu côté app (profils chargés)
  deliveryId: string | null;
  category: string;
  message: string;
  status: ReportStatus;
  createdAt: string;
}

export interface BusinessRequest {
  id: string;
  profileId: string | null;
  requesterName: string; // résolu côté app
  companyName: string;
  phone: string;
  estimatedVolume: string;
  message: string;
  status: ReportStatus;
  createdAt: string;
}

export interface Referral {
  id: string;
  referrerCourierId: string;
  referredCourierId: string;
  referralCodeUsed: string;
  bonusApplied: boolean;
  bonusAppliedAt: string | null;
  createdAt: string;
}

export interface PromoCode {
  id: string;
  code: string;
  days: number; // jours d'abonnement offerts
  maxUses: number | null; // null = illimité
  usesCount: number;
  active: boolean;
  expiresAt: string | null;
  createdAt: string;
}

export interface AppState {
  profiles: Profile[];
  couriers: Courier[];
  subscriptions: Subscription[];
  deliveries: Delivery[];
  ratings: Rating[];
  // Lot V4
  addresses: SavedAddress[];
  supportReports: SupportReport[];
  businessRequests: BusinessRequest[];
  referrals: Referral[];
  promoCodes: PromoCode[];
  session: { profileId: string; role: Role } | null;
}

/** Numéro WhatsApp officiel du support SOUTRAMOTOR (format international). */
export const SUPPORT_WHATSAPP_INTL = '2250565242349';

export const SUBSCRIPTION_PRICE = 2000;
export const SUBSCRIPTION_PAYMENT_PHONE = '0565242349';

export const STATUS_LABELS: Record<DeliveryStatus, string> = {
  en_attente: 'En attente',
  acceptee: 'Acceptée',
  recuperee: 'Récupérée',
  en_route: 'En route',
  livree: 'Livrée',
  annulee: 'Annulée',
};

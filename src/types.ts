// ─── SOUTRAMOTOR — Modèle de données ─────────────────────────────────────────
// Aligné avec le schéma Supabase de production + migration de sécurité
// du 14 déc. 2026 (voir AUDIT_COMPLET_2026-12-14.md) :
//   • deliveries.confirmation_code / tracking_token / recipient_phone ne
//     sont PLUS lisibles en direct : code via RPC get_my_confirmation_code
//     (client propriétaire), téléphones via RPC get_delivery_contact.
//   • couriers.photo_url / id_card_url ne sont plus sélectionnés en liste :
//     documents via RPC get_courier_documents (soi-même ou admin).
//   • profiles.phone n'est plus lisible en direct : RPC get_my_profile
//     pour soi, get_delivery_contact pour les parties d'une course.
// Les champs sensibles valent donc `null` / '' tant qu'ils n'ont pas été
// chargés par la RPC autorisée — jamais de valeur inventée.

export type Role = 'client' | 'courier' | 'admin';

export type DeliveryStatus =
  | 'en_attente' // créée par le client, aucun livreur
  | 'acceptee' // un livreur abonné a accepté
  | 'recuperee' // colis récupéré chez l'expéditeur
  | 'en_route' // en cours de livraison (position GPS suivie)
  | 'a_restituer' // colis récupéré mais course interrompue : restitution requise
  | 'livree' // terminée (code de confirmation saisi)
  | 'annulee';

export interface LatLng {
  lat: number;
  lng: number;
}

/**
 * Vitesse choisie par le client à la création (dispatch par vagues) :
 *   • 'standard' : prix de base, peut être regroupée avec un autre colis
 *     dans la même direction (max 2 courses actives par livreur) ;
 *   • 'urgent'   : prix majoré, livreur dédié, jamais regroupée,
 *     priorité d'attribution.
 */
export type DeliverySpeed = 'standard' | 'urgent';

export const SPEED_LABELS: Record<DeliverySpeed, string> = {
  standard: 'Standard',
  urgent: 'Urgent',
};

/**
 * Offre de dispatch reçue par le livreur connecté (RPC get_my_offers) :
 * la demande lui est proposée en exclusivité de vague pendant 30 s,
 * refus gratuit. distanceKm = distance livreur → retrait calculée par
 * le serveur ; null si la position du livreur est inconnue (jamais
 * inventée côté écran).
 */
export interface DeliveryOffer {
  deliveryId: string;
  wave: number;
  offeredAt: string; // ISO
  expiresAt: string; // ISO — fin des 30 s de l'offre
  distanceKm: number | null;
}

/**
 * État réel de la recherche d'un livreur (RPC get_dispatch_status),
 * affiché au client : compteurs serveur uniquement, aucun faux compteur.
 */
export interface DispatchStatus {
  /** Vague en cours (0 = pas encore de vague lancée). */
  wave: number;
  /** Nombre total de livreurs sollicités jusqu'ici. */
  offeredCount: number;
  /** Offres actuellement en cours d'examen (30 s chacune). */
  activeOffers: number;
  /** true = après les vagues, demande ouverte à tous les livreurs éligibles. */
  dispatchOpen: boolean;
}

export interface City {
  name: string;
  center: LatLng;
  zoom: number;
}

export interface Profile {
  id: string;
  /** Téléphone : rempli uniquement pour SOI (get_my_profile). '' pour les autres. */
  phone: string;
  name: string;
  role: Role;
  /** E-mail de récupération (mot de passe oublié), soi uniquement. */
  recoveryEmail: string | null;
  /** Photo de profil (petite image compressée en data URL). */
  avatarUrl?: string | null;
  createdAt: string; // ISO
}

export type SubscriptionStatus = 'actif' | 'inactif' | 'en_attente_validation' | 'suspendu';

export interface Courier {
  id: string; // = profile id
  name: string;
  /** Téléphone : soi, ou partie d'une course via get_delivery_contact. '' sinon. */
  phone: string;
  plate: string; // immatriculation moto
  city: string; // ville principale
  zone: string; // quartier / zone d'activité
  /** Photo : soi/admin uniquement, via get_courier_documents. null sinon. */
  photoUrl: string | null;
  /** Pièce d'identité : soi/admin uniquement, via get_courier_documents. */
  idCardUrl: string | null;
  /** Verso de la pièce : soi/admin uniquement, via get_courier_documents. */
  idCardBackUrl: string | null;
  /** true/false si les documents ont été chargés, null = pas encore vérifié. */
  hasPhoto: boolean | null;
  hasIdCard: boolean | null;
  hasIdCardBack: boolean | null;
  verified: boolean; // badge IDENTITÉ seulement (photo/pièce) : plaque déclarée, non vérifiée
  /** en_attente | valide_ia | valide_admin | a_verifier_admin | a_renvoyer | refuse */
  verificationStatus: string;
  verificationMethod: 'ia' | 'admin' | null;
  verificationScore: number | null;
  /** Dernière vérification (IA ou admin) ; null = jamais vérifié. */
  verificationCheckedAt: string | null;
  /** Refus explicite de l'admin (null = en attente ou jamais refusé). */
  verificationRefusedAt: string | null;
  /** Suspension portée par le livreur (pas seulement l'abonnement). */
  suspended: boolean;
  online: boolean;
  /** Dernier heartbeat serveur (courier_heartbeat) ; null = jamais vu. */
  lastSeenAt: string | null;
  position: LatLng | null; // dernière position GPS connue
  positionUpdatedAt: string | null;
  /** Précision GPS réelle du dernier fix local (mètres) ; null si inconnue/serveur. */
  positionAccuracyM: number | null;
  ratingAvg: number;
  ratingCount: number;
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
  // Paystack et la déclaration manuelle « J'ai payé » sont supprimés :
  // seul le paiement en ligne SasPay active l'abonnement (automatique).
  paymentMethod: 'wave' | 'mtn_money' | 'saspay' | null;
  requestedAt: string | null; // historique uniquement (ancien flux manuel)
  validatedAt: string | null;
  /** Source unique get_my_subscription_state() pour MON abonnement. */
  usable?: boolean;
  effectiveEndsAt?: string | null;
  deferredDays?: number;
  frozen?: boolean;
  freezeReason?: 'validation' | 'suspension' | null;
  daysRemaining?: number;
}

export interface Delivery {
  id: string;
  clientId: string;
  clientName: string;
  /** Via get_delivery_contact (parties de la course) ; '' si non chargé. */
  clientPhone: string;
  courierId: string | null;
  city: string;
  pickupLabel: string;
  pickup: LatLng;
  dropoffLabel: string;
  dropoff: LatLng;
  parcelDescription: string;
  /** Photo optionnelle du colis (petite image compressée en data URL). */
  parcelPhotoUrl?: string | null;
  price: number; // FCFA — 100 % pour le livreur, 0 % de commission
  /** Vitesse choisie par le client ('standard' par défaut, anciennes demandes incluses). */
  speed: DeliverySpeed;
  /** Vague de dispatch en cours (0 = aucune vague encore lancée / inconnu). */
  dispatchWave: number;
  /**
   * true = demande ouverte à tous les livreurs éligibles (liste de secours,
   * après les vagues). Avant la migration dispatch (colonnes absentes),
   * toutes les demandes sont ouvertes : c'est l'ancien comportement.
   */
  dispatchOpen: boolean;
  recipientName: string;
  /** Via get_delivery_contact uniquement ; null si non chargé/non autorisé. */
  recipientPhone: string | null;
  /**
   * Code de confirmation : chargé via get_my_confirmation_code pour le
   * client propriétaire (et l'admin, à la demande explicite).
   * null pour le livreur, et masqué après livraison.
   */
  confirmationCode: string | null;
  status: DeliveryStatus;
  /**
   * Progression 0 → 1 calculée depuis la position GPS réelle du livreur.
   * null quand elle est inconnue (pas de position) : aucun pourcentage
   * inventé (avant : 60 % affiché en « en_route » sans GPS).
   */
  progress: number | null;
  createdAt: string;
  /** Début de l'attente en cours (expiration 15 min calculée dessus). */
  pendingSince: string | null;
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
  // ── Suivi / relance ──
  /** Jeton du lien public /suivi/<token> ; null si non chargé. */
  trackingToken: string | null;
  priority: boolean; // demande prioritaire (relancée après annulation livreur)
  cancelledByCourierId: string | null; // livreur ayant annulé cette demande
  cancelledByCourierAt: string | null; // quand l'annulation a eu lieu
  // ── Course coincée / restitution ──
  /** Depuis quand la course est bloquée (statut sans progression), si connu. */
  stuckSince: string | null;
  restitutionRequestedAt: string | null;
  restitutionReason: string | null;
  /** Le livreur a confirmé avoir rapporté le colis (RPC courier_confirm_restitution). */
  restitutionConfirmedAt: string | null;
  /** Clôture admin de la restitution (RPC admin_close_restitution). */
  restitutionClosedAt: string | null;
  /** Le client a confirmé la récupération du colis par le livreur. */
  pickupConfirmedAt: string | null;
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

// ─── Adresses favorites, assistance, entreprise, parrainage, promos ──────────

export type AddressLabel = 'Maison' | 'Bureau' | 'Autre';

export interface SavedAddress {
  id: string;
  clientId: string;
  label: AddressLabel;
  /** Ville obligatoire à la création (M10) ; null = ancienne adresse sans ville, à compléter. */
  city: string | null;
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
  addresses: SavedAddress[];
  supportReports: SupportReport[];
  businessRequests: BusinessRequest[];
  referrals: Referral[];
  promoCodes: PromoCode[];
  session: { profileId: string; role: Role } | null;
}

// ─── Contrats RPC (migration sécurité) ────────────────────────────────────────

/** get_delivery_contact(p_delivery) : contacts des parties d'UNE course. */
export interface DeliveryContact {
  clientName: string | null;
  clientPhone: string | null;
  recipientName: string | null;
  recipientPhone: string | null;
  courierName: string | null;
  courierPhone: string | null;
  courierPlate: string | null;
}

/** get_courier_documents(p_courier) : soi-même ou admin uniquement. */
export interface CourierDocuments {
  photoUrl: string | null;
  idCardUrl: string | null;
  idCardBackUrl: string | null;
  dossierHash?: string | null;
}

/** État GPS global (livreur en ligne ou course active). */
export type GpsStatus = 'idle' | 'requesting' | 'ok' | 'denied' | 'unavailable';

/**
 * Retour de paiement SasPay, honnête : « verifying » borné à 90 s, puis
 * « unconfirmed » (message neutre + réessayer) — jamais « reçu » sans
 * preuve en base. « confirmed » seulement si l'abonnement est actif en DB.
 */
export type PaymentReturnStatus = 'idle' | 'verifying' | 'confirmed' | 'unconfirmed';

/** Numéro WhatsApp officiel du support SOUTRAMOTOR (format international). */
export const SUPPORT_WHATSAPP_INTL = '2250565242349';

export const SUBSCRIPTION_PRICE = 2000;
export const SUBSCRIPTION_PAYMENT_PHONE = '0565242349';

export const STATUS_LABELS: Record<DeliveryStatus, string> = {
  en_attente: 'En attente',
  acceptee: 'Acceptée',
  recuperee: 'Récupérée',
  en_route: 'En route',
  a_restituer: 'À restituer',
  livree: 'Livrée',
  annulee: 'Annulée',
};

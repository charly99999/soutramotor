// Expiration des demandes sans livreur — décision Marc, 14 déc. 2026 :
// une demande « en_attente » qu'aucun livreur n'a acceptée après
// 15 minutes expire automatiquement (elle ne reste jamais des heures
// ou des jours, comme l'ancienne commande fantôme). Le client garde
// le choix d'annuler à tout moment pendant l'attente, et peut
// relancer une demande identique après expiration.
// L'horloge est `pending_since` (début de l'attente EN COURS), pas
// `created_at` : une relance crée une nouvelle demande avec un nouveau
// pending_since, elle repart donc pour 15 minutes pleines.
// Côté serveur : RPC expire_stale_deliveries() + pg_cron si disponible.
// Côté app : ces helpers servent de filet (filtre livreur, compte à
// rebours vrai, message d'expiration).

export const PENDING_EXPIRY_MINUTES = 15;
export const PENDING_EXPIRY_MS = PENDING_EXPIRY_MINUTES * 60_000;

/** Motif posé par la RPC serveur dans admin_close_reason. */
export const EXPIRY_REASON =
  'Expiration automatique : aucun livreur n’a accepté dans les 15 minutes.';

interface ExpiryFields {
  status: string;
  createdAt: string;
  /** Début de l'attente en cours ; repli createdAt si absent (anciennes lignes). */
  pendingSince?: string | null;
  adminCloseReason?: string | null;
}

/** Instant de départ de l'attente en cours (pending_since, sinon created_at). */
export function pendingStartMs(d: ExpiryFields): number | null {
  const raw = d.pendingSince ?? d.createdAt;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? null : t;
}

/** Demande encore en attente mais en attente depuis plus de 15 minutes. */
export function isStalePending(d: ExpiryFields, now: number = Date.now()): boolean {
  if (d.status !== 'en_attente') return false;
  const start = pendingStartMs(d);
  if (start === null) return false;
  return now - start > PENDING_EXPIRY_MS;
}

/** Demande expirée (annulée automatiquement faute de livreur). */
export function isExpiredDelivery(d: ExpiryFields): boolean {
  return d.status === 'annulee' && d.adminCloseReason === EXPIRY_REASON;
}

/**
 * Minutes restantes avant expiration (arrondi supérieur, jamais
 * négatif). null si la demande n'est pas en attente.
 */
export function pendingMinutesLeft(
  d: ExpiryFields,
  now: number = Date.now(),
): number | null {
  if (d.status !== 'en_attente') return null;
  const start = pendingStartMs(d);
  if (start === null) return null;
  const leftMs = start + PENDING_EXPIRY_MS - now;
  return Math.max(0, Math.ceil(leftMs / 60_000));
}

/**
 * Borne ISO : les livreurs ne voient que les demandes dont le
 * pending_since est postérieur à cette borne.
 */
export function pendingCutoffIso(now: number = Date.now()): string {
  return new Date(now - PENDING_EXPIRY_MS).toISOString();
}

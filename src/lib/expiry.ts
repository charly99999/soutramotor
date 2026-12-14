// Expiration des demandes sans livreur — décision Marc, 14 déc. 2026 :
// une demande « en_attente » qu'aucun livreur n'a acceptée après
// 15 minutes expire automatiquement (elle ne reste jamais des heures
// ou des jours, comme l'ancienne commande fantôme). Le client garde
// le choix d'annuler à tout moment pendant l'attente, et peut
// relancer une demande identique après expiration.
// Côté serveur : RPC expire_stale_deliveries() (voir
// supabase/migration_expiration_15min.sql) + pg_cron si disponible.
// Côté app : ces helpers servent de filet (filtre livreur, compte à
// rebours vrai calculé depuis created_at, message d'expiration).

export const PENDING_EXPIRY_MINUTES = 15;
export const PENDING_EXPIRY_MS = PENDING_EXPIRY_MINUTES * 60_000;

/** Motif posé par la RPC serveur dans admin_close_reason. */
export const EXPIRY_REASON =
  'Expiration automatique : aucun livreur n’a accepté dans les 15 minutes.';

interface ExpiryFields {
  status: string;
  createdAt: string;
  adminCloseReason?: string | null;
}

/** Demande encore en attente mais plus vieille que 15 minutes. */
export function isStalePending(d: ExpiryFields, now: number = Date.now()): boolean {
  if (d.status !== 'en_attente') return false;
  const created = Date.parse(d.createdAt);
  if (Number.isNaN(created)) return false;
  return now - created > PENDING_EXPIRY_MS;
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
  const created = Date.parse(d.createdAt);
  if (Number.isNaN(created)) return null;
  const leftMs = created + PENDING_EXPIRY_MS - now;
  return Math.max(0, Math.ceil(leftMs / 60_000));
}

/** Borne ISO : les livreurs ne voient que les demandes créées après. */
export function pendingCutoffIso(now: number = Date.now()): string {
  return new Date(now - PENDING_EXPIRY_MS).toISOString();
}

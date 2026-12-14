// ─── SOUTRAMOTOR — Logique pure webhook SasPay (testable) ───────────────────
// Montant d'abonnement EXACT : 2 000 F = 30 jours. Un événement à un
// autre montant n'active rien (le montant événement doit égaler le
// montant session, vérifié aussi en SQL par saspay_mark_session_paid).

export const SUBSCRIPTION_PRICE_FCFA = 2000;
export const SUBSCRIPTION_DAYS = 30;
export const EXPECTED_CURRENCY = 'XOF';

/** Raisons SQL déterministes : le rejeu donnerait le même refus. */
export const DETERMINISTIC_MARK_REASONS = new Set([
  'invalid_amount_or_currency',
  'amount_or_currency_mismatch',
  'missing_reference',
  'already_paid_other_reference',
  'payment_ref_conflict',
  'courier_not_found',
  'session_refunded_no_activation',
  'session_not_payable',
]);

export function validateSuccessEvent(input: {
  transactionReference: string;
  amount: number;
  currency: string;
  type: string;
  status: string;
}): string {
  if (input.transactionReference.length === 0) return 'missing_reference';
  if (input.currency !== EXPECTED_CURRENCY) return 'invalid_currency';
  if (!Number.isFinite(input.amount) || input.amount !== SUBSCRIPTION_PRICE_FCFA) {
    return 'amount_not_subscription_price';
  }
  if (input.type !== '' && input.type !== 'PAIEMENT') return 'invalid_type';
  if (input.status !== '' && input.status !== 'SUCCESS') {
    return 'invalid_status';
  }
  return '';
}

/** Jours à retirer pour un remboursement (proportionnel, plafond 366). */
export function refundDaysToRemove(amount: number): number {
  const effective = Number.isFinite(amount) && amount > 0
    ? amount
    : SUBSCRIPTION_PRICE_FCFA;
  return Math.min(
    366,
    Math.max(
      1,
      Math.ceil((effective / SUBSCRIPTION_PRICE_FCFA) * SUBSCRIPTION_DAYS),
    ),
  );
}

export interface SubscriptionRow {
  status: string;
  ends_at: string;
  frozen_since: string | null;
  suspension_frozen_since?: string | null;
  deferred_days?: number | null;
}

/**
 * Retrait des jours remboursés : crédit différé d'abord, puis ends_at.
 * Aucun gel résiduel ne doit ressusciter les jours remboursés.
 */
export function applyRefundToSubscription(
  sub: SubscriptionRow,
  daysToRemove: number,
  now: Date,
): {
  ends_at: string;
  deferred_days: number;
  status: string;
  frozen_since: string | null;
  suspension_frozen_since: string | null;
  deactivated: boolean;
} {
  const deferred = Math.max(0, sub.deferred_days ?? 0);
  const fromDeferred = Math.min(deferred, daysToRemove);
  const remaining = daysToRemove - fromDeferred;
  const endsAt = new Date(sub.ends_at);
  const newEnds = new Date(
    Math.max(now.getTime(), endsAt.getTime() - remaining * 24 * 3600_000),
  );
  const newDeferred = deferred - fromDeferred;
  const effectiveEnd = newEnds.getTime() + newDeferred * 24 * 3600_000;
  const stillActive = effectiveEnd > now.getTime() + 60_000;
  return {
    ends_at: newEnds.toISOString(),
    deferred_days: newDeferred,
    status: stillActive ? sub.status : 'inactif',
    frozen_since: stillActive ? sub.frozen_since : null,
    suspension_frozen_since: stillActive
      ? (sub.suspension_frozen_since ?? null)
      : null,
    deactivated: !stillActive,
  };
}

/** Référence SasPay normalisée : string/number acceptés, jamais de crash. */
export function normalizeRef(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return '';
}

/**
 * Base API SasPay valide : HTTPS + saspay.me ou sous-domaine *.saspay.me.
 * Une env mal posée ne doit jamais envoyer le secret SasPay vers un
 * hôte arbitraire.
 */
export function isValidApiBase(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  return host === 'saspay.me' || host.endsWith('.saspay.me');
}

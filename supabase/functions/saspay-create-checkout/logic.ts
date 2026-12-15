// ─── SOUTRAMOTOR — Logique pure checkout SasPay (testable) ──────────────────
// Aucun accès réseau/base ici : validation de preuve et décision après
// examen de TOUTES les sessions pending du livreur.

export const SUBSCRIPTION_PRICE_FCFA = 2000;
export const SASPAY_CURRENCY = 'XOF';

/** checkout_url acceptable : https + domaine SasPay (ou liste explicite). */
export function isValidCheckoutUrl(
  raw: unknown,
  extraHosts: string[] = [],
): raw is string {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  // Hôtes extra : match EXACT seulement, hôte plausible (≥ 2 labels).
  // Avant, l'expansion sous-domaines + une valeur trop large (« com »)
  // ouvrait n'importe quel domaine. Les sous-domaines légitimes doivent
  // être listés explicitement.
  const extra = extraHosts
    .map((h) => h.trim().toLowerCase())
    .filter((h) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h));
  if (extra.length > 0) {
    return extra.includes(host);
  }
  return host === 'saspay.me' || host.endsWith('.saspay.me');
}

export interface SessionProof {
  amount: number | null;
  currency: string | null;
}

export interface SaspayStatusProof {
  status: string;
  transactionReference: string | null;
  amount?: number | null;
  currency?: string | null;
}

/**
 * Preuve de paiement suffisante pour appeler saspay_mark_session_paid :
 * statut PAID relu chez SasPay, référence de transaction présente,
 * montant session = 2 000 F, devise session = XOF, et montant/devise
 * relus chez SasPay (quand l'API les fournit) identiques. Sans preuve
 * complète, on ne répond JAMAIS « recent_payment » : erreur de
 * réconciliation explicite.
 */
export function validatePaidProof(
  session: SessionProof,
  proof: SaspayStatusProof,
): { ok: true; reference: string } | { ok: false; reason: string } {
  if (proof.status !== 'PAID') return { ok: false, reason: 'not_paid' };
  const reference = normalizeRef(proof.transactionReference);
  if (!reference) return { ok: false, reason: 'missing_reference' };
  if (session.amount !== SUBSCRIPTION_PRICE_FCFA) {
    return { ok: false, reason: 'session_amount_mismatch' };
  }
  if (
    typeof session.currency !== 'string' ||
    session.currency.trim().toUpperCase() !== SASPAY_CURRENCY
  ) {
    return { ok: false, reason: 'session_currency_mismatch' };
  }
  if (
    proof.amount !== null && proof.amount !== undefined &&
    proof.amount !== session.amount
  ) {
    return { ok: false, reason: 'amount_mismatch' };
  }
  if (
    proof.currency !== null && proof.currency !== undefined &&
    (typeof proof.currency !== 'string' ||
      proof.currency.trim().toUpperCase() !== SASPAY_CURRENCY)
  ) {
    return { ok: false, reason: 'currency_mismatch' };
  }
  return { ok: true, reference };
}

export type PendingOutcome =
  | { kind: 'paid_marked' }
  | { kind: 'reconciliation_error' }
  | { kind: 'unknown' }
  | { kind: 'pending_reusable'; sessionId: string; checkoutUrl: string }
  | { kind: 'pending_unusable' }
  | { kind: 'terminal_marked' };

export type PendingAction =
  | 'reconciliation_error'
  | 'already_pending'
  | 'recent_payment'
  | 'reuse'
  | 'create';

/**
 * Décision après examen de toutes les sessions pending, par priorité :
 * 1. erreur de réconciliation (paiement vu, activation non confirmée) ;
 * 2. statut inconnu ou session vivante sans URL utilisable : on ne crée
 *    pas une deuxième session payable dans le doute ;
 * 3. paiement marqué/activé : recent_payment (vrai, activation confirmée) ;
 * 4. session pending vivante : réutiliser son URL ;
 * 5. sinon créer.
 */
export function decidePendingAction(
  outcomes: PendingOutcome[],
): { action: PendingAction; reuse?: PendingOutcome } {
  if (outcomes.some((o) => o.kind === 'reconciliation_error')) {
    return { action: 'reconciliation_error' };
  }
  if (
    outcomes.some((o) => o.kind === 'unknown' || o.kind === 'pending_unusable')
  ) {
    return { action: 'already_pending' };
  }
  if (outcomes.some((o) => o.kind === 'paid_marked')) {
    return { action: 'recent_payment' };
  }
  const reuse = outcomes.find((o) => o.kind === 'pending_reusable');
  if (reuse) return { action: 'reuse', reuse };
  return { action: 'create' };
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

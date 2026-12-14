// Tests logique webhook SasPay (mocks d'événements, aucun réseau).
// Lancer : deno test supabase/functions/saspay-webhook/logic.test.ts
import {
  applyRefundToSubscription,
  DETERMINISTIC_MARK_REASONS,
  refundDaysToRemove,
  validateSuccessEvent,
} from './logic.ts';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}
const base = {
  transactionReference: 'REF123',
  amount: 2000,
  currency: 'XOF',
  type: 'PAIEMENT',
  status: 'SUCCESS',
};

Deno.test('événement 2 000 F XOF valide', () => {
  assert(validateSuccessEvent(base) === '', 'valide');
});
Deno.test('montant supérieur refusé (exact exigé, pas >=)', () => {
  assert(
    validateSuccessEvent({ ...base, amount: 4000 }) ===
      'amount_not_subscription_price',
    '4000',
  );
  assert(
    validateSuccessEvent({ ...base, amount: 1999 }) ===
      'amount_not_subscription_price',
    '1999',
  );
});
Deno.test('devise/référence/type/statut refusés', () => {
  assert(validateSuccessEvent({ ...base, currency: 'EUR' }) !== '', 'eur');
  assert(
    validateSuccessEvent({ ...base, transactionReference: '' }) ===
      'missing_reference',
    'ref',
  );
  assert(validateSuccessEvent({ ...base, status: 'FAILED' }) !== '', 'status');
});
Deno.test('raisons déterministes incluent refunded et mismatch', () => {
  assert(
    DETERMINISTIC_MARK_REASONS.has('session_refunded_no_activation'),
    'refunded',
  );
  assert(
    DETERMINISTIC_MARK_REASONS.has('amount_or_currency_mismatch'),
    'mismatch',
  );
  assert(!DETERMINISTIC_MARK_REASONS.has('not_found'), 'not_found retry');
});
Deno.test('jours remboursés proportionnels bornés', () => {
  assert(refundDaysToRemove(2000) === 30, '2000');
  assert(refundDaysToRemove(1000) === 15, '1000');
  assert(refundDaysToRemove(NaN) === 30, 'absent = standard');
});
Deno.test('remboursement retire le différé d\'abord', () => {
  const now = new Date('2026-12-14T12:00:00Z');
  const r = applyRefundToSubscription(
    {
      status: 'actif',
      ends_at: '2027-12-01T12:00:00Z',
      frozen_since: null,
      suspension_frozen_since: null,
      deferred_days: 40,
    },
    30,
    now,
  );
  assert(r.deferred_days === 10, String(r.deferred_days));
  assert(r.ends_at === '2027-12-01T12:00:00.000Z', r.ends_at);
  assert(!r.deactivated, 'toujours actif');
});
Deno.test('remboursement total désactive et purge les gels', () => {
  const now = new Date('2026-12-14T12:00:00Z');
  const r = applyRefundToSubscription(
    {
      status: 'actif',
      ends_at: '2027-01-13T12:00:00Z',
      frozen_since: '2026-12-01T12:00:00Z',
      suspension_frozen_since: null,
      deferred_days: 0,
    },
    30,
    now,
  );
  assert(r.deactivated && r.status === 'inactif', JSON.stringify(r));
  assert(r.frozen_since === null, 'gel purgé');
});

import { isValidApiBase, normalizeRef } from './logic.ts';
Deno.test('webhook : référence numérique + API base stricte', () => {
  assert(normalizeRef(98765) === '98765', 'nombre');
  assert(normalizeRef(null) === '', 'absente');
  assert(isValidApiBase('https://api.saspay.me/api/v1'), 'officielle');
  assert(!isValidApiBase('https://evil.example.com/'), 'hôte arbitraire');
  assert(!isValidApiBase('http://api.saspay.me/'), 'http refusé');
});

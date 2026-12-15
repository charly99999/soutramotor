// Tests logique checkout SasPay (mocks de statuts/preuves, aucun réseau).
// Lancer : deno test supabase/functions/saspay-create-checkout/logic.test.ts
import {
  decidePendingAction,
  isValidCheckoutUrl,
  validatePaidProof,
} from './logic.ts';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

Deno.test('preuve PAID complète acceptée', () => {
  const r = validatePaidProof(
    { amount: 2000, currency: 'XOF' },
    {
      status: 'PAID',
      transactionReference: 'REF123',
      amount: 2000,
      currency: 'XOF',
    },
  );
  assert(r.ok && r.reference === 'REF123', JSON.stringify(r));
});
Deno.test('preuve PAID sans référence refusée (pas de recent_payment)', () => {
  const r = validatePaidProof(
    { amount: 2000, currency: 'XOF' },
    { status: 'PAID', transactionReference: null },
  );
  assert(!r.ok && r.reason === 'missing_reference', JSON.stringify(r));
});
Deno.test('montant relu différent refusé', () => {
  const r = validatePaidProof(
    { amount: 2000, currency: 'XOF' },
    { status: 'PAID', transactionReference: 'REF', amount: 1500 },
  );
  assert(!r.ok && r.reason === 'amount_mismatch', JSON.stringify(r));
});
Deno.test('session à montant non standard refusée', () => {
  const r = validatePaidProof(
    { amount: 4000, currency: 'XOF' },
    { status: 'PAID', transactionReference: 'REF', amount: 4000 },
  );
  assert(!r.ok, JSON.stringify(r));
});
Deno.test('décision : réconciliation prime sur tout', () => {
  const d = decidePendingAction([
    { kind: 'paid_marked' },
    { kind: 'reconciliation_error' },
    { kind: 'pending_reusable', sessionId: 's1', checkoutUrl: 'https://x' },
  ]);
  assert(d.action === 'reconciliation_error', d.action);
});
Deno.test('décision : inconnu bloque la création', () => {
  const d = decidePendingAction([
    { kind: 'terminal_marked' },
    { kind: 'unknown' },
  ]);
  assert(d.action === 'already_pending', d.action);
});
Deno.test('décision : payé marqué => recent_payment avant réutilisation', () => {
  const d = decidePendingAction([
    { kind: 'pending_reusable', sessionId: 's1', checkoutUrl: 'https://x' },
    { kind: 'paid_marked' },
  ]);
  assert(d.action === 'recent_payment', d.action);
});
Deno.test('décision : pending vivante réutilisée, sinon création', () => {
  const reuse = decidePendingAction([
    { kind: 'terminal_marked' },
    { kind: 'pending_reusable', sessionId: 's2', checkoutUrl: 'https://y' },
  ]);
  assert(reuse.action === 'reuse', reuse.action);
  assert(decidePendingAction([]).action === 'create', 'create');
  assert(
    decidePendingAction([{ kind: 'terminal_marked' }]).action === 'create',
    'create après terminales',
  );
});
Deno.test('checkout_url : domaine SasPay https uniquement', () => {
  assert(isValidCheckoutUrl('https://checkout.saspay.me/abc'), 'saspay');
  assert(!isValidCheckoutUrl('http://checkout.saspay.me/abc'), 'http');
  assert(!isValidCheckoutUrl('https://saspay.me.evil.com/abc'), 'evil');
  assert(!isValidCheckoutUrl(null), 'null');
});

import { isValidApiBase, normalizeRef } from './logic.ts';
Deno.test('référence numérique : normalisée, jamais de crash', () => {
  assert(normalizeRef(123456) === '123456', 'nombre');
  assert(normalizeRef('  ABC  ') === 'ABC', 'chaîne');
  assert(normalizeRef(null) === '' && normalizeRef(undefined) === '', 'absente');
  assert(normalizeRef({}) === '', 'objet');
});
Deno.test('API base : https saspay.me uniquement', () => {
  assert(isValidApiBase('https://api.saspay.me/api/v1'), 'officielle');
  assert(!isValidApiBase('https://evil.example.com/api'), 'hôte arbitraire');
  assert(!isValidApiBase('http://api.saspay.me/api/v1'), 'http refusé');
  assert(!isValidApiBase('https://saspay.me.evil.com/'), 'suffixe piégé');
});
Deno.test('checkout hosts extra : exact seulement, pas d’expansion', () => {
  assert(isValidCheckoutUrl('https://pay.exemple.ci/x', ['pay.exemple.ci']),
    'exact accepté');
  assert(!isValidCheckoutUrl('https://evil.pay.exemple.ci/x', ['pay.exemple.ci']),
    'sous-domaine non listé refusé');
  assert(!isValidCheckoutUrl('https://nimporte.com/x', ['com']),
    '« com » n’ouvre pas tout');
});
Deno.test('preuve PAID : devise non-chaîne refusée sans crash', () => {
  const r = validatePaidProof(
    { amount: 2000, currency: 'XOF' },
    // deno-lint-ignore no-explicit-any
    { status: 'PAID', transactionReference: 'REF1', amount: 2000, currency: 123 as any },
  );
  assert(!r.ok && r.reason === 'currency_mismatch', 'devise numérique');
  const r2 = validatePaidProof(
    // deno-lint-ignore no-explicit-any
    { amount: 2000, currency: 123 as any },
    { status: 'PAID', transactionReference: 'REF1' },
  );
  assert(!r2.ok && r2.reason === 'session_currency_mismatch', 'session numérique');
});

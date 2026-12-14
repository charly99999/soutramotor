// Tests de la logique pure dispatch (src/lib/dispatch.ts), miroir du SQL
// supabase/migration_dispatch_yango.sql.
// Lancer : node scripts/test-dispatch.mjs   (Node ≥ 22, type-stripping natif)
import assert from 'node:assert/strict';
import {
  OFFER_TTL_S,
  MAX_ACTIVE,
  priceForSpeed,
  waveSize,
  estimateDetour,
  routeOrder,
  canTakeAnother,
} from '../src/lib/dispatch.ts';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}
const P = (lat, lng) => ({ lat, lng });

// ─── Prix ───────────────────────────────────────────────────────────────────
check('prix standard : plancher 800 F sur courte distance', () => {
  assert.equal(priceForSpeed(0, 'standard'), 800);
  assert.equal(priceForSpeed(2, 'standard'), 800); // 600+180=780 → plafond50 800
});
check('prix standard : 600 + 90/km, plafond au 50 F', () => {
  assert.equal(priceForSpeed(3, 'standard'), 900); // 870 → 900
  assert.equal(priceForSpeed(7, 'standard'), 1250); // 1230 → 1250
  assert.equal(priceForSpeed(10, 'standard'), 1500);
});
check('prix urgent : plancher 1200 F', () => {
  assert.equal(priceForSpeed(0, 'urgent'), 1200); // 800×1,5=1200
  assert.equal(priceForSpeed(2, 'urgent'), 1200);
});
check('prix urgent : plafond50(standard × 1,5)', () => {
  assert.equal(priceForSpeed(3, 'urgent'), 1350); // 900×1,5
  assert.equal(priceForSpeed(7, 'urgent'), 1900); // 1250×1,5=1875 → 1900
  assert.equal(priceForSpeed(10, 'urgent'), 2250);
});
check('prix : distance invalide traitée comme 0 (plancher)', () => {
  assert.equal(priceForSpeed(Number.NaN, 'standard'), 800);
  assert.equal(priceForSpeed(-5, 'urgent'), 1200);
});

// ─── Vagues / constantes ────────────────────────────────────────────────────
check('vagues : 3, puis 5, puis 10, ensuite liste ouverte (0)', () => {
  assert.equal(waveSize(1), 3);
  assert.equal(waveSize(2), 5);
  assert.equal(waveSize(3), 10);
  assert.equal(waveSize(4), 0);
  assert.equal(waveSize(0), 0);
});
check('constantes : offre 30 s, max 2 courses actives', () => {
  assert.equal(OFFER_TTL_S, 30);
  assert.equal(MAX_ACTIVE, 2);
});

// ─── Détour ─────────────────────────────────────────────────────────────────
check('détour compatible : même axe, retards quasi nuls', () => {
  const est = estimateDetour({
    start: P(5.35, -4.0),
    active: { pickup: P(5.35, -3.99), dropoff: P(5.35, -3.97) },
    candidate: { pickup: P(5.35, -3.985), dropoff: P(5.35, -3.965) },
  });
  assert.equal(est.compatible, true);
  assert.ok(est.worstDelayMin < 1, `retard ${est.worstDelayMin}`);
  assert.deepEqual(
    est.order.map((s) => s.id),
    ['active:pickup', 'new:pickup', 'active:dropoff', 'new:dropoff'],
  );
});
check('détour incompatible : directions opposées, retard > 15 min et > 30 %', () => {
  const est = estimateDetour({
    start: P(5.35, -4.0),
    active: { pickup: P(5.35, -3.99), dropoff: P(5.35, -3.9) }, // plein est
    candidate: { pickup: P(5.35, -4.1), dropoff: P(5.35, -4.11) }, // plein ouest
  });
  assert.equal(est.compatible, false);
  assert.ok(est.worstDelayMin > 15);
  assert.ok(est.delayNewMin > 0.3 * est.directNewMin);
});
check('détour > 15 min mais ≤ 30 % du direct long : compatible', () => {
  const est = estimateDetour({
    start: P(5.35, -4.0),
    active: { pickup: P(5.35, -3.99), dropoff: P(5.35, -3.7) }, // direct ≈ 100 min
    candidate: { pickup: P(5.45, -3.85), dropoff: P(5.45, -3.84) }, // crochet nord
  });
  assert.ok(est.delayActiveMin > 15, `retard actif ${est.delayActiveMin}`);
  assert.ok(est.delayActiveMin <= 0.3 * est.directActiveMin);
  assert.equal(est.compatible, true);
});
check('détour avec colis actif déjà récupéré (pickup null)', () => {
  const est = estimateDetour({
    start: P(5.35, -4.0),
    active: { pickup: null, dropoff: P(5.35, -3.97) },
    candidate: { pickup: P(5.35, -3.99), dropoff: P(5.35, -3.96) },
  });
  assert.equal(est.compatible, true);
  assert.deepEqual(
    est.order.map((s) => s.id),
    ['new:pickup', 'active:dropoff', 'new:dropoff'],
  );
});

// ─── Ordre des points ───────────────────────────────────────────────────────
check('routeOrder : retrait avant livraison, ordre géographique', () => {
  const stops = [
    { id: 'b:dropoff', courseId: 'b', kind: 'dropoff', point: P(5.35, -3.965) },
    { id: 'a:dropoff', courseId: 'a', kind: 'dropoff', point: P(5.35, -3.97) },
    { id: 'b:pickup', courseId: 'b', kind: 'pickup', point: P(5.35, -3.985) },
    { id: 'a:pickup', courseId: 'a', kind: 'pickup', point: P(5.35, -3.99) },
  ];
  const order = routeOrder(P(5.35, -4.0), stops);
  assert.deepEqual(
    order.map((s) => s.id),
    ['a:pickup', 'b:pickup', 'a:dropoff', 'b:dropoff'],
  );
});
check('routeOrder : jamais une livraison avant son retrait', () => {
  // Le retrait de b est loin à l'ouest, sa livraison près du départ :
  // l'ordre naïf au plus proche livrerait b avant de l'avoir récupéré.
  const stops = [
    { id: 'a:pickup', courseId: 'a', kind: 'pickup', point: P(5.35, -3.99) },
    { id: 'a:dropoff', courseId: 'a', kind: 'dropoff', point: P(5.35, -3.98) },
    { id: 'b:pickup', courseId: 'b', kind: 'pickup', point: P(5.35, -4.1) },
    { id: 'b:dropoff', courseId: 'b', kind: 'dropoff', point: P(5.35, -3.995) },
  ];
  const order = routeOrder(P(5.35, -4.0), stops).map((s) => s.id);
  assert.ok(order.indexOf('b:pickup') < order.indexOf('b:dropoff'), order.join(','));
  assert.ok(order.indexOf('a:pickup') < order.indexOf('a:dropoff'), order.join(','));
  assert.equal(order.length, 4);
});

// ─── Garde multi-courses (miroir pur) ───────────────────────────────────────
const start = P(5.35, -4.0);
const stdCourse = { pickup: P(5.35, -3.99), dropoff: P(5.35, -3.97), speed: 'standard' };
const urgentCourse = { pickup: P(5.35, -3.99), dropoff: P(5.35, -3.97), speed: 'urgent' };

check('urgent solo : nouvelle urgente + 1 active standard refusée', () => {
  assert.equal(
    canTakeAnother({ start, active: [stdCourse], candidate: urgentCourse }),
    'urgent_solo',
  );
});
check('urgent solo : nouvelle standard + 1 active urgente refusée', () => {
  assert.equal(
    canTakeAnother({ start, active: [urgentCourse], candidate: stdCourse }),
    'urgent_solo',
  );
});
check('urgent sans course active : ok', () => {
  assert.equal(canTakeAnother({ start, active: [], candidate: urgentCourse }), 'ok');
});
check('max 2 courses actives', () => {
  assert.equal(
    canTakeAnother({ start, active: [stdCourse, stdCourse], candidate: stdCourse }),
    'max_courses',
  );
});
check('1 active standard + nouvelle standard compatible : ok', () => {
  assert.equal(
    canTakeAnother({
      start,
      active: [stdCourse],
      candidate: { pickup: P(5.35, -3.985), dropoff: P(5.35, -3.965), speed: 'standard' },
    }),
    'ok',
  );
});
check('1 active standard + nouvelle standard incompatible : detour_too_big', () => {
  assert.equal(
    canTakeAnother({
      start,
      active: [{ pickup: P(5.35, -3.99), dropoff: P(5.35, -3.9), speed: 'standard' }],
      candidate: { pickup: P(5.35, -4.1), dropoff: P(5.35, -4.11), speed: 'standard' },
    }),
    'detour_too_big',
  );
});

console.log(`\n${passed} tests dispatch OK`);

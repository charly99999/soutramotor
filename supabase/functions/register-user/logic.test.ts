// Tests logique inscription (téléphone + IP non spoofable).
// Lancer : deno test supabase/functions/register-user/logic.test.ts
import { clientIpFromHeaders, normalizeCiPhone } from './logic.ts';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}
const headers = (map: Record<string, string>) => (name: string) =>
  map[name.toLowerCase()] ?? null;

Deno.test('téléphone CI normalisé', () => {
  assert(normalizeCiPhone('0707070707') === '0707070707', 'national');
  assert(normalizeCiPhone('+2250707070707') === '0707070707', '+225');
  assert(normalizeCiPhone('002250707070707') === '0707070707', '00225');
  assert(normalizeCiPhone('123') === null, 'court');
});
Deno.test('IP : cf-connecting-ip prioritaire', () => {
  const ip = clientIpFromHeaders(headers({
    'cf-connecting-ip': '203.0.113.7',
    'x-forwarded-for': '1.1.1.1, 198.51.100.2',
  }));
  assert(ip === '203.0.113.7', ip);
});
Deno.test('IP : dernière entrée x-forwarded-for (première spoofable)', () => {
  const ip = clientIpFromHeaders(headers({
    'x-forwarded-for': '6.6.6.6, 198.51.100.2',
  }));
  assert(ip === '198.51.100.2', ip);
});
Deno.test('IP invalide ou absente => unknown', () => {
  assert(clientIpFromHeaders(headers({})) === 'unknown', 'absente');
  assert(
    clientIpFromHeaders(headers({ 'x-forwarded-for': 'pas-une-ip' })) ===
      'unknown',
    'invalide',
  );
});

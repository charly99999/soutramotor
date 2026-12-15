import { normalizeCiPhone, validRecoveryEmail } from './logic.ts';
function assert(cond: boolean, msg: string) { if (!cond) throw new Error(msg); }
Deno.test('normalizeCiPhone', () => {
  assert(normalizeCiPhone('+225 07 07 07 07 07') === '0707070707', 'intl');
  assert(normalizeCiPhone('0707070707') === '0707070707', 'national');
  assert(normalizeCiPhone('123') === null, 'court');
});
Deno.test('validRecoveryEmail', () => {
  assert(validRecoveryEmail(' A@B.CI ') === 'a@b.ci', 'ok');
  assert(validRecoveryEmail('phone0707070707@soutramotor.app') === null, 'synthétique refusé');
  assert(validRecoveryEmail('pas-un-email') === null, 'invalide');
});

// ─── SOUTRAMOTOR — Logique pure inscription (testable) ──────────────────────

/** Normalisation téléphone CI : 10 chiffres nationaux ou null. */
export function normalizeCiPhone(raw: unknown): string | null {
  let digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.startsWith('00225')) digits = digits.slice(2);
  if (digits.startsWith('225') && digits.length === 13) {
    digits = digits.slice(3);
  }
  return /^\d{10}$/.test(digits) ? digits : null;
}

function isPlausibleIp(value: string): boolean {
  const v = value.trim();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) {
    return v.split('.').every((part) => Number(part) <= 255);
  }
  // IPv6 : forme hexadécimale avec deux-points (validation volontairement
  // simple, la valeur ne sert qu'à un compteur haché).
  return /^[0-9a-fA-F:]+$/.test(v) && v.includes(':') && v.length <= 45;
}

/**
 * IP cliente aussi peu spoofable que possible :
 * 1. cf-connecting-ip (posé par Cloudflare, écrase toute valeur cliente
 *    quand le trafic passe par Cloudflare) ;
 * 2. DERNIÈRE entrée de x-forwarded-for (ajoutée par le proxy de
 *    confiance le plus proche ; la première est contrôlable par le
 *    client et donc spoofable) ;
 * 3. x-real-ip en dernier recours ;
 * sinon 'unknown' (compteur commun, borne large).
 */
export function clientIpFromHeaders(
  get: (name: string) => string | null,
): string {
  const cf = (get('cf-connecting-ip') ?? '').trim();
  if (isPlausibleIp(cf)) return cf.slice(0, 64);
  const forwarded = (get('x-forwarded-for') ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const last = forwarded[forwarded.length - 1] ?? '';
  if (isPlausibleIp(last)) return last.slice(0, 64);
  const real = (get('x-real-ip') ?? '').trim();
  if (isPlausibleIp(real)) return real.slice(0, 64);
  return 'unknown';
}

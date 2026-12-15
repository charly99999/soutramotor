// Logique pure mot de passe oublié (testable sans Deno).
export function normalizeCiPhone(raw: unknown): string | null {
  let digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.startsWith('00225')) digits = digits.slice(2);
  if (digits.startsWith('225') && digits.length === 13) digits = digits.slice(3);
  return /^\d{10}$/.test(digits) ? digits : null;
}
export function validRecoveryEmail(raw: unknown): string | null {
  const email = String(raw ?? '').trim().toLowerCase();
  if (email.length > 120) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return null;
  if (email.endsWith('@soutramotor.app')) return null; // domaine synthétique
  return email;
}
export const GENERIC_MESSAGE =
  'Si ce numéro et cet e-mail de récupération correspondent à un compte, un lien de réinitialisation vient d’être envoyé à cet e-mail. Vérifie aussi les spams. Le lien expire vite : utilise-le tout de suite.';
export function clientIpFromHeaders(get: (n: string) => string | null): string {
  const cf = (get('cf-connecting-ip') ?? '').trim();
  if (/^[\d.]{7,15}$/.test(cf) || (cf.includes(':') && cf.length <= 45)) return cf;
  const parts = (get('x-forwarded-for') ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  const last = parts[parts.length - 1] ?? '';
  if (/^[\d.]{7,15}$/.test(last) || (last.includes(':') && last.length <= 45)) return last;
  return 'unknown';
}

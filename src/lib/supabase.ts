import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// ─── Client Supabase ──────────────────────────────────────────────────────────
// L'application est branchée sur le projet Supabase de production via les
// variables d'environnement Vite :
//   VITE_SUPABASE_URL       → https://<ref-du-projet>.supabase.co
//   VITE_SUPABASE_ANON_KEY  → clé « anon / publishable » du projet
// Voir DEPLOIEMENT.md pour la procédure complète de mise en production.
//
// Si les variables sont absentes, `supabase` vaut null et l'écran
// « Configuration serveur manquante » s'affiche (voir App.tsx) —
// l'application ne retombe JAMAIS sur les anciennes données de démonstration.

// Valeurs de production du projet Supabase « SOUTRAMOTOR » : la clé
// « publishable » est PUBLIQUE par conception (elle est de toute façon
// visible dans le code livré au navigateur) — la protection des données
// vient de la RLS, pas du secret de cette clé. Les variables
// d'environnement, si elles sont renseignées, priment sur ces valeurs.
const url =
  import.meta.env.VITE_SUPABASE_URL?.trim() ||
  'https://qvnhtxsyyjlzgujxhwap.supabase.co';
const anonKey =
  import.meta.env.VITE_SUPABASE_ANON_KEY?.trim() ||
  'sb_publishable_yPpR53m9XsTo6lbX--iWNQ_dT05Ijts';

export const isSupabaseConfigured = Boolean(url && anonKey);

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(url as string, anonKey as string, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true, // requis pour le lien « mot de passe oublié » (session de récupération dans l'URL)
      },
    })
  : null;

/** Retourne le client Supabase ou lève une erreur claire s'il n'est pas configuré. */
export function requireSupabase(): SupabaseClient {
  if (!supabase) {
    throw new Error(
      'Configuration serveur manquante : VITE_SUPABASE_URL et VITE_SUPABASE_ANON_KEY doivent être renseignées (voir DEPLOIEMENT.md).',
    );
  }
  return supabase;
}

// ─── Téléphone ivoirien → e-mail synthétique ─────────────────────────────────
// Même modèle éprouvé que l'application Afrique Business : l'authentification
// Supabase se fait par e-mail + mot de passe, et chaque numéro de téléphone
// correspond à un e-mail interne « phone{10 chiffres}@soutramotor.app ».
// Les comptes sont créés par l'Edge Function « register-user » (API Admin),
// car le signUp public peut refuser ces e-mails internes.

export const AUTH_EMAIL_DOMAIN = 'soutramotor.app';

/**
 * Normalise un numéro ivoirien vers ses 10 chiffres nationaux.
 * Accepte : « 0707070707 », « 07 07 07 07 07 », « +2250707070707 »,
 * « 2250707070707 ». Retourne null si le numéro n'est pas valide.
 */
export function normalizeCiPhone(raw: string): string | null {
  let digits = (raw ?? '').replace(/\D/g, '');
  if (digits.startsWith('00225')) digits = digits.slice(2);
  if (digits.startsWith('225') && digits.length === 13) digits = digits.slice(3);
  if (!/^\d{10}$/.test(digits)) return null;
  return digits;
}

/** Numéro complet au format international : +225 + 10 chiffres. */
export function toInternationalPhone(raw: string): string | null {
  const national = normalizeCiPhone(raw);
  return national ? `+225${national}` : null;
}

/** E-mail synthétique utilisé pour Supabase Auth à partir du numéro. */
export function syntheticEmail(rawPhone: string): string | null {
  const national = normalizeCiPhone(rawPhone);
  return national ? `phone${national}@${AUTH_EMAIL_DOMAIN}` : null;
}

/** Domaine public officiel (retours paiement, réinitialisation mot de passe). */
export const SITE_URL = 'https://www.soutramotor.com';

/**
 * Vrai si l'erreur vient d'une RPC absente (migration pas encore
 * appliquée) : permet un repli explicite et temporaire, jamais un
 * contournement silencieux d'un refus serveur.
 */
export function isMissingRpcError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: string; message?: string };
  if (e.code === 'PGRST202' || e.code === '42883') return true;
  const msg = (e.message ?? '').toLowerCase();
  return msg.includes('could not find the function') || msg.includes('function') && msg.includes('does not exist');
}

/**
 * Suivi public d'UNE livraison via RPC get_public_tracking(p_token).
 * Le jeton n'est jamais lu en direct dans la table deliveries.
 * Retourne null en cas d'échec réseau/serveur (à distinguer d'un
 * jeton inconnu, où la RPC répond { found: false }).
 */
export async function fetchPublicTracking<T = Record<string, unknown>>(
  token: string,
): Promise<T | null> {
  const sb = requireSupabase();
  const { data, error } = await sb.rpc('get_public_tracking', { p_token: token });
  if (error) return null;
  return (data as T) ?? null;
}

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

// Réutilisées aussi par les appels directs aux Edge Functions : mêmes
// valeurs effectives que le client Supabase, y compris les valeurs de secours.
export const SUPABASE_URL = url;
export const SUPABASE_ANON_KEY = anonKey;

export const isSupabaseConfigured = Boolean(url && anonKey);

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(url as string, anonKey as string, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        // Détection d'URL : le lien « mot de passe oublié » (rang 21,
        // Edge Function password-reset) ouvre une session de récupération ici.
        detectSessionInUrl: true,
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

/**
 * Traduit une erreur serveur (souvent en anglais technique) en français
 * simple affichable à l'utilisateur. Le détail technique reste en console
 * pour le diagnostic, jamais à l'écran (audit : erreurs brutes montrées).
 */
export function frenchServerError(error: unknown, fallback = 'Une erreur est survenue. Réessaie dans un instant.'): string {
  if (!error) return fallback;
  const raw = typeof error === 'string'
    ? error
    : String((error as { message?: string }).message ?? '');
  const msg = raw.toLowerCase();
  if (typeof console !== 'undefined' && raw) {
    console.warn('[SOUTRAMOTOR] erreur serveur:', raw);
  }
  if (/fetch|network|failed to|load failed|timeout|timed out|connexion/.test(msg)) {
    return 'Problème de connexion : vérifie ton internet puis réessaie.';
  }
  if (/permission denied|row-level security|rls|not authorized|unauthorized|jwt|42501/.test(msg)) {
    return 'Cette action n’est pas autorisée pour ton compte. Reconnecte-toi, et si ça persiste contacte le support.';
  }
  if (/duplicate key|unique|23505|already exists/.test(msg)) {
    return 'Cet élément existe déjà : vérifie les informations saisies.';
  }
  if (/does not exist|could not find|schema cache|pgrst|42883|42703/.test(msg)) {
    return 'Le serveur est en cours de mise à jour : réessaie dans quelques minutes.';
  }
  if (/invalid login credentials|invalid credentials/.test(msg)) {
    return 'Numéro ou mot de passe incorrect.';
  }
  if (/rate limit|too many/.test(msg)) {
    return 'Trop de tentatives : patiente une minute puis réessaie.';
  }
  // Causes métier traduites une par une (M20) : jamais l'anglais brut.
  if (/price.*floor|below.*floor|plancher|price_too_low|invalid_price/.test(msg)) {
    return 'Le prix calculé est sous le minimum autorisé pour cette distance : replace les points sur la carte, le prix se recalcule automatiquement.';
  }
  if (/incomplete_dossier|dossier.*incomplet|missing.*document/.test(msg)) {
    return 'Dossier incomplet : photo du visage et pièce d’identité recto ET verso sont obligatoires.';
  }
  if (/not_verified|unverified|verification.*pending/.test(msg)) {
    return 'Ton dossier n’est pas encore validé (vérification automatique par IA, administration en cas de doute) : cette action sera possible après validation.';
  }
  if (/suspended/.test(msg)) {
    return 'Ton compte livreur est suspendu : contacte l’administration SOUTRAMOTOR.';
  }
  if (/no_active_subscription|subscription.*inactive|expired.*subscription/.test(msg)) {
    return 'Ton abonnement n’est pas actif : paie ton abonnement (2 000 F/mois) pour continuer.';
  }
  if (/wrong_code|invalid.*code|code.*incorrect/.test(msg)) {
    return 'Code de confirmation incorrect : demande au destinataire de te redonner le code à 6 chiffres.';
  }
  if (/code.*locked|locked.*code|too many.*attempt/.test(msg)) {
    return 'Saisie du code bloquée après trop d’essais : le blocage est enregistré dans l’application, le client peut le débloquer depuis sa commande.';
  }
  if (/promo|coupon/.test(msg) && /expir/.test(msg)) return 'Ce code promo est expiré.';
  if (/promo|coupon/.test(msg)) return 'Ce code promo ne peut pas être utilisé sur ce compte.';
  if (/check constraint|violates check|23514/.test(msg)) {
    return 'Une information saisie n’est pas acceptée (format ou longueur) : vérifie les champs puis réessaie.';
  }
  if (/value too long|too long for|22001/.test(msg)) {
    return 'Un texte saisi est trop long : raccourcis-le puis réessaie.';
  }
  if (/invalid.*phone|phone.*invalid|invalid.*email|email.*invalid/.test(msg)) {
    return 'Numéro de téléphone ou adresse e-mail invalide : vérifie la saisie puis réessaie.';
  }
  if (/already.*taken|already_taken/.test(msg)) {
    return 'Trop tard : un autre livreur vient d’accepter cette course.';
  }
  if (/bad_status|invalid.*status|status.*transition/.test(msg)) {
    return 'Cette action n’est plus possible à ce stade de la course : actualise l’écran pour voir l’état réel.';
  }
  if (/not_found|no rows|pgrst116/.test(msg)) {
    return 'Élément introuvable : il a peut-être déjà été traité ou supprimé. Actualise l’écran.';
  }
  if (/payment|checkout|saspay/.test(msg)) {
    return 'Le paiement n’a pas abouti : aucun abonnement n’a été activé par cette tentative. Réessaie, ou contacte le support si tu as été débité.';
  }
  // Message déjà en français (levé par notre code) : on le garde tel quel.
  if (/[àâäéèêëîïôöùûüç]/i.test(raw) && !/error|failed|invalid/i.test(raw)) return raw;
  return fallback;
}

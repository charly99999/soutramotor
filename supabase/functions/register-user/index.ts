// ─── SOUTRAMOTOR — Edge Function « register-user » ────────────────────────────
// Inscription par numéro de téléphone + mot de passe, sans SMS et sans e-mail
// réel : chaque compte Supabase Auth est créé avec un e-mail synthétique
//   phone{10 chiffres}@soutramotor.app
// (même modèle éprouvé que l'application Afrique Business).
//
// La création passe par l'API Admin (clé service_role) car le signUp public
// peut refuser ces e-mails internes. La fonction valide les données, crée
// l'utilisateur CONFIRMÉ, puis sa ligne `profiles` (et une ligne `couriers`
// de départ si livreur, complétée ensuite par le formulaire d'inscription
// livreur dans l'app). Le client se connecte ensuite avec
// signInWithPassword(e-mail synthétique, mot de passe).
//
// verify_jwt = false (supabase/config.toml) : inscription publique, pas
// encore de compte. Protections internes à la place (audit n°2, 14/12) :
//   • Rate-limit par IP et par numéro (fenêtre 1 h, mémoire bornée de
//     l'isolate — voir limite honnête ci-dessous) : création massive et
//     énumération freinées, réponse 429 générique.
//   • Mot de passe : 8 caractères minimum (128 max).
//   • Téléphone normalisé comme l'app (src/lib/supabase.ts) : accepte
//     0707070707, +2250707070707, 2250707070707 ET 002250707070707.
//   • Réponses anti-énumération : « compte déjà existant » et échec de
//     création renvoient le MÊME message générique (même code HTTP) —
//     impossible de tester si un numéro est inscrit.
//   • Rollback propre et VÉRIFIÉ : si profiles/couriers échoue, le compte
//     Auth (et le profil) sont supprimés ; un échec de suppression est
//     journalisé en erreur critique (compte orphelin à nettoyer).
//   • recovery_email validé strictement (format, longueur, domaine réel,
//     jamais le domaine synthétique soutramotor.app). Non prouvé par
//     l'utilisateur : il ne doit servir qu'après confirmation par e-mail.
//   • Corps borné (16 Kio), CORS restreint à soutramotor.com.
//
// Limite honnête du rate-limit : la mémoire est celle de l'isolate Edge
// (réinitialisée au redémarrage, non partagée entre isolates/régions).
// Elle freine les abus simples ; un rate-limit durable exige une table
// SQL ou un service externe (besoin SQL signalé dans le rapport).
// Sans OTP SMS, le squat du numéro d'autrui reste possible : l'admin peut
// libérer un numéro sur preuve (décision produit, pas technique).
import { createClient } from 'jsr:@supabase/supabase-js@2';

const ALLOWED_ORIGINS = new Set([
  'https://www.soutramotor.com',
  'https://soutramotor.com',
]);

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '';
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
  if (ALLOWED_ORIGINS.has(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function json(req: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), 'Content-Type': 'application/json' },
  });
}

const MAX_BODY_BYTES = 16 * 1024;
const RATE_WINDOW_MS = 3600_000; // 1 heure
const RATE_MAX_PER_IP = 30; // NAT mobile partagé : borne large mais réelle
const RATE_MAX_PER_PHONE = 5;
const RATE_MAX_ENTRIES = 5000; // mémoire bornée

// Compteurs par clé (ip:… / phone:…) : horodatages dans la fenêtre.
const rateBuckets = new Map<string, number[]>();

function rateLimitHit(key: string, max: number, now: number): boolean {
  let hits = rateBuckets.get(key);
  if (!hits) {
    if (rateBuckets.size >= RATE_MAX_ENTRIES) {
      // Éviction : d'abord les clés expirées, sinon les plus anciennes.
      for (const [k, v] of rateBuckets) {
        if (v.length === 0 || v[v.length - 1] <= now - RATE_WINDOW_MS) {
          rateBuckets.delete(k);
        }
      }
      while (rateBuckets.size >= RATE_MAX_ENTRIES) {
        const oldest = rateBuckets.keys().next().value;
        if (oldest === undefined) break;
        rateBuckets.delete(oldest);
      }
    }
    hits = [];
    rateBuckets.set(key, hits);
  }
  while (hits.length > 0 && hits[0] <= now - RATE_WINDOW_MS) hits.shift();
  if (hits.length >= max) return true;
  hits.push(now);
  return false;
}

function clientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for') ?? '';
  const first = forwarded.split(',')[0]?.trim();
  return (
    first ||
    req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-real-ip') ||
    'unknown'
  ).slice(0, 64);
}

/** Même normalisation que l'app : 10 chiffres nationaux ou null. */
function normalizeCiPhone(raw: unknown): string | null {
  let digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.startsWith('00225')) digits = digits.slice(2);
  if (digits.startsWith('225') && digits.length === 13) digits = digits.slice(3);
  return /^\d{10}$/.test(digits) ? digits : null;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) });
  if (req.method !== 'POST') return json(req, { error: 'Méthode non autorisée.' }, 405);

  // Message unique anti-énumération (compte existant OU échec création).
  const genericFailure = () =>
    json(req, {
      error:
        'Inscription impossible avec ces informations. Si tu as déjà un compte ' +
        'avec ce numéro, connecte-toi — ou contacte l’administration SOUTRAMOTOR ' +
        'si tu as oublié ton mot de passe.',
    }, 400);
  const tooMany = () =>
    json(req, {
      error: 'Trop de tentatives d’inscription. Réessaie dans une heure.',
    }, 429);

  try {
    const now = Date.now();
    if (rateLimitHit(`ip:${clientIp(req)}`, RATE_MAX_PER_IP, now)) {
      return tooMany();
    }

    const declared = Number(req.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return json(req, { error: 'Requête trop volumineuse.' }, 413);
    }
    const rawBody = await req.text();
    if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
      return json(req, { error: 'Requête trop volumineuse.' }, 413);
    }
    let payload: {
      phone?: unknown;
      password?: unknown;
      name?: unknown;
      role?: unknown;
      recovery_email?: unknown;
    };
    try {
      payload = JSON.parse(rawBody || '{}');
    } catch {
      return json(req, { error: 'Requête illisible.' }, 400);
    }

    // ── Validation ──────────────────────────────────────────────────────────
    const national = normalizeCiPhone(payload.phone);
    if (!national) {
      return json(req, {
        error: 'Numéro invalide : entrez un numéro ivoirien à 10 chiffres (ex. 0707070707), avec ou sans +225.',
      }, 400);
    }
    if (rateLimitHit(`phone:${national}`, RATE_MAX_PER_PHONE, now)) {
      return tooMany();
    }
    if (typeof payload.password !== 'string' || payload.password.length < 8) {
      return json(req, { error: 'Mot de passe trop court : 8 caractères minimum.' }, 400);
    }
    if (payload.password.length > 128) {
      return json(req, { error: 'Mot de passe trop long : 128 caractères maximum.' }, 400);
    }
    const name = typeof payload.name === 'string'
      ? payload.name.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
      : '';
    if (!name) return json(req, { error: 'Le nom est obligatoire.' }, 400);
    if (name.length > 120) {
      return json(req, { error: 'Nom trop long : 120 caractères maximum.' }, 400);
    }
    // E-mail de récupération optionnel : validé strictement, stocké dans
    // profiles.recovery_email (illisible en SELECT direct). Non prouvé :
    // ne jamais l'utiliser sans confirmation par e-mail.
    let recoveryEmail: string | null = null;
    if (
      payload.recovery_email !== undefined && payload.recovery_email !== null &&
      String(payload.recovery_email).trim() !== ''
    ) {
      const candidate = String(payload.recovery_email).trim().toLowerCase();
      const domain = candidate.split('@')[1] ?? '';
      if (
        candidate.length > 254 ||
        !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/
          .test(candidate) ||
        domain === 'soutramotor.app' ||
        domain.endsWith('.soutramotor.app')
      ) {
        return json(req, { error: 'E-mail de récupération invalide.' }, 400);
      }
      recoveryEmail = candidate;
    }
    if (payload.role !== 'client' && payload.role !== 'courier') {
      return json(req, { error: 'Rôle invalide : « client » ou « courier » attendu.' }, 400);
    }
    const role = payload.role;
    const phoneIntl = `+225${national}`;
    const email = `phone${national}@soutramotor.app`;

    // ── Client Admin (service_role) ─────────────────────────────────────────
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceKey) {
      return json(req, { error: 'Configuration serveur incomplète (secrets manquants).' }, 500);
    }
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // ── Création du compte Auth (confirmé d'office) ─────────────────────────
    const { data: created, error: createError } = await admin.auth.admin.createUser({
      email,
      password: payload.password,
      email_confirm: true,
      user_metadata: { name, role, phone: phoneIntl },
    });
    if (createError || !created?.user) {
      // Anti-énumération : même réponse que le compte existe déjà ou non.
      console.error('register-user: création Auth refusée', createError?.code ?? 'unknown');
      return genericFailure();
    }
    const userId = created.user.id;

    // Rollback vérifié : chaque suppression est contrôlée et journalisée.
    const rollback = async (withProfile: boolean): Promise<void> => {
      if (withProfile) {
        const { error } = await admin.from('profiles').delete().eq('id', userId);
        if (error) {
          console.error('register-user: CRITIQUE profil orphelin non supprimé', userId, error);
        }
      }
      const { error } = await admin.auth.admin.deleteUser(userId);
      if (error) {
        console.error('register-user: CRITIQUE compte Auth orphelin non supprimé', userId, error);
      }
    };

    // ── Ligne profiles ──────────────────────────────────────────────────────
    const { error: profileError } = await admin
      .from('profiles')
      .insert({ id: userId, phone: phoneIntl, name, role, recovery_email: recoveryEmail });
    if (profileError) {
      console.error('register-user: insertion profiles échouée', profileError);
      await rollback(false);
      // Doublon de téléphone (course) ou autre échec : même message
      // générique, aucune énumération.
      return genericFailure();
    }

    // ── Ligne couriers de départ (livreur) ──────────────────────────────────
    if (role === 'courier') {
      const { error: courierError } = await admin
        .from('couriers')
        .insert({
          id: userId, plate: '', city: 'Abidjan', zone: '',
          verified: false, online: false, suspended: false,
          rating_avg: 0, rating_count: 0,
        });
      if (courierError) {
        console.error('register-user: insertion couriers échouée', courierError);
        await rollback(true);
        return json(req, { error: 'La création du profil livreur a échoué. Réessaie.' }, 500);
      }
    }

    return json(req, { success: true, user_id: userId });
  } catch (err) {
    console.error('register-user: erreur inattendue', err);
    return json(req, { error: 'Erreur serveur. Réessaie dans un instant.' }, 500);
  }
});

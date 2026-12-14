// ─── SOUTRAMOTOR — Edge Function « saspay-create-checkout » ─────────────────
// Démarre le paiement en ligne de l'abonnement livreur (2 000 F) via
// SasPay : crée (ou réutilise) une session de checkout hébergée et renvoie
// son URL. Appelée par l'application avec le JWT du livreur connecté.
//
// Sécurité :
//   • Le livreur est déduit EXCLUSIVEMENT du JWT vérifié (API Admin) :
//     aucun identifiant envoyé par le client n'est lu ni accepté.
//   • La clé secrète SasPay vit dans le secret SASPAY_SECRET_KEY.
//   • Le montant est fixé ICI, côté serveur (2 000 XOF).
//   • return_url FORCÉ à https://www.soutramotor.com/?saspay=retour.
//   • checkout_url validée (https + domaine SasPay) avant tout renvoi :
//     jamais de redirection vers un domaine arbitraire.
//   • CORS restreint à soutramotor.com.
//
// Validation AVANT paiement (Marc, 14 déc. 2026) : un livreur non
// vérifié (ou suspendu) ne peut créer AUCUN checkout — si l'admin refuse
// son dossier, aucun argent n'a été pris, rien à rembourser.
//
// Corrections audit n°2 du 14 déc. 2026 (C8, double paiement) :
//   • Anti-double-session : verrou mémoire par livreur (même isolate) +
//     ligne « creating » de verrou en base (visible des autres isolates)
//     + contrôle post-création déterministe (la session pending la plus
//     ancienne gagne ; toute session surnuméraire créée en parallèle est
//     marquée cancelled et son URL n'est JAMAIS remise au livreur). Deux
//     onglets/appareils ne peuvent plus obtenir deux URLs payables.
//     Index unique partiel (courier_id) where status='pending' posé par
//     migration_corrections_finales_2026-12-14.sql.
//   • Session pending existante : statut RE-VÉRIFIÉ chez SasPay avant
//     réutilisation. PAID ⇒ recent_payment ; PENDING ⇒ même URL
//     réutilisée ; FAILED/EXPIRED/CANCELLED ⇒ session marquée et
//     nouvelle création ; statut inconnu/erreur ⇒ already_pending
//     (on ne crée pas une deuxième session payable dans le doute).
//   • Contrat de réponse aligné sur l'app (src/store.tsx) : HTTP 200
//     JSON avec `status` — 'recent_payment' / 'already_pending' (avec
//     `message`, aucun checkout_url) ou 'checkout_created' /
//     'checkout_reused' (avec checkout_url). Fini le 409 que l'app ne
//     savait pas lire et qui poussait au double paiement.
//   • Erreurs des requêtes gardes (activation récente, session pending,
//     profil) JAMAIS ignorées : échec = refus prudent 502, pas de garde
//     sautée silencieusement.
//
// Corrections finales du 14 déc. 2026 :
//   • saspay_expire_stale_pending(livreur, 30 min) appelée AVANT la
//     création d'une nouvelle session, mais APRÈS la re-vérification
//     SasPay des sessions pending existantes (comme l'exige le SQL :
//     « après vérification SasPay qu'elle n'est pas payée ») : une
//     session pending encore vivante chez SasPay est réutilisée, jamais
//     expirée localement puis doublée d'une deuxième URL payable. Au
//     point d'appel, il ne reste que des pending périmées non examinées
//     (hors fenêtre, doublons anciens) qui bloqueraient l'index unique
//     « 1 pending par livreur » à l'insertion. Échec de la RPC = refus
//     prudent 502 AVANT toute création chez SasPay.
//   • Insertion pending refusée par l'index unique (23505, session
//     créée en parallèle) ⇒ already_pending, pas une erreur générique.
//
// API SasPay (doc officielle, https://docs.saspay.me) :
//   POST https://api.saspay.me/api/v1/checkout-sessions/  (slash final)
//   Corps : amount en CHAÎNE décimale (« 2000.00 »), currency « XOF »,
//   customer_email et customer_name REQUIS, metadata libre.
//   Réponse 201 : enveloppe { success: true, data: { id, checkout_url,
//   status: « PENDING », … }, code: 201 } — session dans « data ».
//   Statut : GET /checkout-sessions/{id}/status/ → data.status
//   (PENDING / PAID / FAILED / EXPIRED / CANCELLED).
//
// L'activation ne se fait PAS ici : elle est déclenchée par l'événement
// « transaction.success » reçu par « saspay-webhook » (signature vérifiée),
// jamais par le simple retour du navigateur.
// verify_jwt = true (supabase/config.toml) + JWT relu ici via getUser.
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

const SUBSCRIPTION_PRICE_FCFA = 2000;
const SASPAY_AMOUNT = '2000.00'; // chaîne décimale (doc SasPay)
const SASPAY_CURRENCY = 'XOF';
const DEFAULT_API_BASE = 'https://api.saspay.me/api/v1';
const RETURN_URL = 'https://www.soutramotor.com/?saspay=retour';
const RECENT_PAYMENT_MS = 10 * 60_000; // anti double-paiement 10 min
const LOCK_TTL_MS = 2 * 60_000; // ligne verrou « creating » périmée après 2 min
const PENDING_LOOKBACK_MS = 30 * 24 * 3600_000; // sessions pending examinées
const MAX_PENDING_CHECKED = 5;

// Verrou mémoire par livreur (même isolate).
const inFlight = new Set<string>();

// deno-lint-ignore no-explicit-any
type AdminClient = any;

/** checkout_url acceptable : https + domaine SasPay (ou liste explicite). */
function isValidCheckoutUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  const extra = (Deno.env.get('SASPAY_CHECKOUT_HOSTS') ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (extra.length > 0) {
    return extra.some((h) => host === h || host.endsWith(`.${h}`));
  }
  return host === 'saspay.me' || host.endsWith('.saspay.me');
}

/**
 * Statut réel d'une session chez SasPay.
 * Retourne le statut en majuscules, 'NOT_FOUND' (404), ou null si le
 * statut est inconnu (réseau, timeout, 5xx…) — dans le doute, l'appelant
 * ne crée AUCUNE nouvelle session payable.
 */
async function fetchSaspaySessionStatus(
  apiBase: string,
  secret: string,
  sessionId: string,
): Promise<string | null> {
  try {
    const res = await fetch(
      `${apiBase}/checkout-sessions/${encodeURIComponent(sessionId)}/status/`,
      {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (res.status === 404) return 'NOT_FOUND';
    if (!res.ok) return null;
    const envelope = (await res.json().catch(() => null)) as {
      data?: { status?: string };
    } | null;
    const status = envelope?.data?.status;
    return typeof status === 'string' && status.trim()
      ? status.trim().toUpperCase()
      : null;
  } catch {
    return null;
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) });
  if (req.method !== 'POST') return json(req, { error: 'Méthode non autorisée.' }, 405);

  const unavailable = (status = 502) =>
    json(req, {
      status: 'error',
      code: 'payment_unavailable',
      error: 'Le paiement en ligne est momentanément indisponible. Réessayez dans un instant.',
      message: 'Le paiement en ligne est momentanément indisponible. Réessayez dans un instant.',
    }, status);
  const recentPayment = () => {
    const message =
      'Ton paiement vient d’être reçu et ton abonnement est déjà activé. ' +
      'Ne paie pas une deuxième fois. Si ton abonnement ne s’affiche pas, ' +
      'ferme et rouvre l’application.';
    // Contrat app : HTTP 200 + status + message (voir en-tête).
    return json(req, { status: 'recent_payment', code: 'recent_payment', message, error: message });
  };
  const alreadyPending = () => {
    const message =
      'Un paiement est déjà en cours pour ton compte : nous vérifions son ' +
      'activation, ne paie pas une deuxième fois. Réessaie dans quelques minutes ' +
      'si rien ne s’affiche.';
    return json(req, { status: 'already_pending', code: 'already_pending', message, error: message });
  };

  let lockedUid: string | null = null;
  let admin: AdminClient = null;
  let lockSessionId: string | null = null;

  try {
    const saspaySecret = Deno.env.get('SASPAY_SECRET_KEY');
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!saspaySecret || !supabaseUrl || !serviceKey) {
      return json(req, { error: 'Configuration serveur incomplète (secrets manquants).' }, 500);
    }
    const apiBase = (Deno.env.get('SASPAY_API_BASE') ?? DEFAULT_API_BASE).replace(/\/+$/, '');

    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!token) return json(req, { error: 'Connexion requise.' }, 401);

    admin = createClient(supabaseUrl, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: userData, error: userError } = await admin.auth.getUser(token);
    if (userError || !userData?.user) {
      return json(req, { error: 'Session invalide. Reconnectez-vous.' }, 401);
    }
    const user = userData.user;

    // Le corps n'est pas lu : ni identifiant, ni montant, ni return_url
    // ne viennent du client.
    const { data: courier, error: courierError } = await admin
      .from('couriers')
      .select('id, suspended, verified, verification_refused_at')
      .eq('id', user.id)
      .maybeSingle();
    if (courierError) {
      console.error('saspay-create-checkout: lecture livreur impossible', courierError);
      return unavailable();
    }
    if (!courier) {
      return json(req, { status: 'error', code: 'not_courier', error: 'Compte livreur introuvable.' }, 403);
    }
    if (courier.suspended === true) {
      return json(req, {
        status: 'error',
        code: 'suspended',
        error: 'Ton compte livreur est suspendu : contacte l’administration. Aucun paiement n’est possible pendant la suspension.',
      }, 403);
    }
    if (courier.verified !== true) {
      return json(req, {
        status: 'error',
        code: courier.verification_refused_at ? 'verification_refused' : 'not_verified',
        error: courier.verification_refused_at
          ? 'Ton dossier a été refusé par l’administration : corrige ta photo ou ta pièce d’identité, puis contacte le support. Aucun paiement n’est possible pour le moment.'
          : 'Dossier en cours de vérification par SOUTRAMOTOR. Tu pourras payer ton abonnement dès validation.',
      }, 403);
    }
    const { data: profile, error: profileError } = await admin
      .from('profiles')
      .select('name, phone')
      .eq('id', user.id)
      .maybeSingle();
    if (profileError) {
      console.error('saspay-create-checkout: lecture profil impossible', profileError);
      return unavailable();
    }
    const email = user.email;
    if (!email) return json(req, { error: 'Compte incomplet (e-mail absent).' }, 500);

    // ── Verrou mémoire (même isolate) ──────────────────────────────────────
    if (inFlight.has(user.id)) return alreadyPending();
    inFlight.add(user.id);
    lockedUid = user.id;

    // ── Anti double-paiement : activation récente (< 10 min) ───────────────
    // Erreurs de garde JAMAIS ignorées : échec de lecture = refus prudent.
    const recentSince = new Date(Date.now() - RECENT_PAYMENT_MS).toISOString();
    const { data: recentActivation, error: activationErr } = await admin
      .from('payment_activations')
      .select('id, created_at')
      .eq('courier_id', user.id)
      .eq('source', 'saspay')
      .gte('created_at', recentSince)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (activationErr) {
      console.error('saspay-create-checkout: garde activation illisible', activationErr);
      return unavailable();
    }
    if (recentActivation) return recentPayment();

    const { data: recentSub, error: subErr } = await admin
      .from('subscriptions')
      .select('validated_at')
      .eq('courier_id', user.id)
      .eq('payment_method', 'saspay')
      .gte('validated_at', recentSince)
      .order('validated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (subErr) {
      console.error('saspay-create-checkout: garde abonnement illisible', subErr);
      return unavailable();
    }
    if (recentSub) return recentPayment();

    const { data: recentPaid, error: paidErr } = await admin
      .from('saspay_sessions')
      .select('session_id, paid_at')
      .eq('courier_id', user.id)
      .eq('status', 'paid')
      .gte('paid_at', recentSince)
      .order('paid_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (paidErr) {
      console.error('saspay-create-checkout: garde session payée illisible', paidErr);
      return unavailable();
    }
    if (recentPaid) return recentPayment();

    // ── Session pending existante : re-vérifier chez SasPay avant tout ─────
    const pendingSince = new Date(Date.now() - PENDING_LOOKBACK_MS).toISOString();
    const { data: pendingRows, error: pendingErr } = await admin
      .from('saspay_sessions')
      .select('session_id, checkout_url, created_at')
      .eq('courier_id', user.id)
      .eq('status', 'pending')
      .gte('created_at', pendingSince)
      .order('created_at', { ascending: false })
      .limit(MAX_PENDING_CHECKED);
    if (pendingErr || !Array.isArray(pendingRows)) {
      console.error('saspay-create-checkout: sessions pending illisibles', pendingErr);
      return unavailable();
    }
    for (const pending of pendingRows) {
      const status = await fetchSaspaySessionStatus(
        apiBase, saspaySecret, pending.session_id,
      );
      if (status === 'PAID') return recentPayment();
      if (status === 'PENDING') {
        if (isValidCheckoutUrl(pending.checkout_url)) {
          return json(req, {
            status: 'checkout_reused',
            checkout_url: pending.checkout_url,
            session_id: pending.session_id,
            reused: true,
            suspended: false,
          });
        }
        // Session vivante mais URL inutilisable : ne pas en créer une 2e.
        console.error('saspay-create-checkout: checkout_url pending invalide', pending.session_id);
        return alreadyPending();
      }
      if (
        status === 'FAILED' || status === 'EXPIRED' ||
        status === 'CANCELLED' || status === 'NOT_FOUND'
      ) {
        const { error: markErr } = await admin
          .from('saspay_sessions')
          .update({
            status: status === 'NOT_FOUND' ? 'expired' : status.toLowerCase(),
            updated_at: new Date().toISOString(),
          })
          .eq('session_id', pending.session_id)
          .eq('status', 'pending');
        if (markErr) {
          console.error('saspay-create-checkout: session morte non marquée', markErr);
          return alreadyPending();
        }
        continue; // session morte : examiner la suivante / créer
      }
      // Statut inconnu (erreur SasPay/réseau) : doute = pas de 2e session.
      return alreadyPending();
    }

    // ── Verrou base « creating » (visible des autres isolates) ─────────────
    const lockSince = new Date(Date.now() - LOCK_TTL_MS).toISOString();
    const { data: creatingRows, error: creatingErr } = await admin
      .from('saspay_sessions')
      .select('session_id, created_at')
      .eq('courier_id', user.id)
      .eq('status', 'creating')
      .gte('created_at', lockSince)
      .limit(1);
    if (creatingErr || !Array.isArray(creatingRows)) {
      console.error('saspay-create-checkout: verrou illisible', creatingErr);
      return unavailable();
    }
    if (creatingRows.length > 0) return alreadyPending();
    // Nettoyage des verrous périmés (best-effort).
    await admin.from('saspay_sessions')
      .delete()
      .eq('courier_id', user.id)
      .eq('status', 'creating')
      .lt('created_at', lockSince)
      .then(undefined, () => undefined);

    lockSessionId = `creating-${user.id}-${crypto.randomUUID()}`;
    const { error: lockErr } = await admin.from('saspay_sessions').insert({
      session_id: lockSessionId,
      courier_id: user.id,
      amount: SUBSCRIPTION_PRICE_FCFA,
      currency: SASPAY_CURRENCY,
      status: 'creating',
      checkout_url: null,
    });
    if (lockErr) {
      console.error('saspay-create-checkout: verrou non posé', lockErr);
      return unavailable();
    }

    // ── Expirer les pending périmées AVANT création ─────────────────────────
    // À ce stade, les pending examinées ont été re-vérifiées chez SasPay
    // (PAID ⇒ recent_payment, PENDING ⇒ URL réutilisée, inconnue ⇒
    // already_pending, morte ⇒ marquée) : aucune session vivante ou
    // douteuse ne subsiste parmi elles. La RPC expire les pending de
    // plus de 30 minutes restantes (non examinées : hors fenêtre de
    // 30 jours, doublons anciens), qui sinon feraient échouer
    // l'insertion sur l'index unique « 1 pending par livreur » après
    // création chez SasPay. Erreur RPC = refus prudent, rien n'est créé.
    const { error: expireErr } = await admin.rpc(
      'saspay_expire_stale_pending',
      { p_courier: user.id, p_max_age_minutes: 30 },
    );
    if (expireErr) {
      console.error('saspay-create-checkout: expiration des pending périmées impossible', expireErr);
      return unavailable();
    }

    // ── Création de la session de checkout SasPay ───────────────────────────
    let createResponse: Response;
    try {
      createResponse = await fetch(`${apiBase}/checkout-sessions/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${saspaySecret}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          amount: SASPAY_AMOUNT,
          currency: SASPAY_CURRENCY,
          description: 'Abonnement SOUTRAMOTOR — 30 jours',
          country: 'CI',
          customer_email: email,
          customer_name: profile?.name ?? 'Livreur SOUTRAMOTOR',
          customer_phone: profile?.phone ?? '',
          return_url: RETURN_URL,
          metadata: { courier_id: user.id, purpose: 'subscription' },
        }),
      });
    } catch (e) {
      console.error('saspay-create-checkout: SasPay injoignable', e);
      return unavailable();
    }
    const envelope = (await createResponse.json().catch(() => null)) as {
      success?: boolean;
      code?: number;
      message?: string;
      data?: { id?: string; checkout_url?: string; status?: string };
    } | null;
    const sessionData = envelope?.data ?? null;
    if (
      !createResponse.ok ||
      envelope?.success !== true ||
      !sessionData?.id ||
      !isValidCheckoutUrl(sessionData.checkout_url)
    ) {
      console.error(
        'saspay-create-checkout: échec création session ou URL invalide',
        createResponse.status,
        envelope?.code,
        envelope?.message,
      );
      return unavailable();
    }

    // ── Traçabilité AVANT de répondre ───────────────────────────────────────
    // Sans cet enregistrement, le webhook ne peut pas relier le paiement
    // au livreur : on échoue ici et l'URL n'est jamais remise (session
    // orpheline non payée, elle expirera chez SasPay).
    const { error: sessionError } = await admin.from('saspay_sessions').insert({
      session_id: sessionData.id,
      courier_id: user.id,
      amount: SUBSCRIPTION_PRICE_FCFA,
      currency: SASPAY_CURRENCY,
      status: 'pending',
      checkout_url: sessionData.checkout_url,
    });
    if (sessionError) {
      console.error(
        'saspay-create-checkout: session non journalisée (URL non remise)',
        sessionData.id,
        sessionError,
      );
      // Index unique « 1 pending par livreur » : une session pending a
      // été créée en parallèle, c'est elle qui fait foi — réponse
      // honnête « paiement déjà en cours », URL surnuméraire non remise.
      if (sessionError.code === '23505') return alreadyPending();
      return unavailable();
    }

    // ── Contrôle post-création : une seule session payable remise ──────────
    // Si une autre requête a créé une session pending en parallèle, la
    // plus ancienne (created_at, puis session_id) gagne ; la nôtre est
    // marquée cancelled et son URL n'est jamais remise.
    const { data: rivals, error: rivalsErr } = await admin
      .from('saspay_sessions')
      .select('session_id, checkout_url, created_at')
      .eq('courier_id', user.id)
      .eq('status', 'pending')
      .gte('created_at', pendingSince)
      .order('created_at', { ascending: true })
      .order('session_id', { ascending: true })
      .limit(MAX_PENDING_CHECKED);
    if (rivalsErr || !Array.isArray(rivals) || rivals.length === 0) {
      console.error('saspay-create-checkout: contrôle concurrence impossible', rivalsErr);
      return alreadyPending();
    }
    const winner = rivals[0];
    if (winner.session_id !== sessionData.id) {
      await admin.from('saspay_sessions')
        .update({ status: 'cancelled', updated_at: new Date().toISOString() })
        .eq('session_id', sessionData.id)
        .eq('status', 'pending')
        .then(undefined, () => undefined);
      if (isValidCheckoutUrl(winner.checkout_url)) {
        return json(req, {
          status: 'checkout_reused',
          checkout_url: winner.checkout_url,
          session_id: winner.session_id,
          reused: true,
          suspended: false,
        });
      }
      return alreadyPending();
    }

    return json(req, {
      status: 'checkout_created',
      checkout_url: sessionData.checkout_url,
      session_id: sessionData.id,
      reused: false,
      suspended: false,
    });
  } catch (err) {
    console.error('saspay-create-checkout: erreur inattendue', err);
    return json(req, { status: 'error', code: 'server_error', error: 'Erreur serveur. Réessayez dans un instant.' }, 500);
  } finally {
    if (lockedUid) inFlight.delete(lockedUid);
    if (admin && lockSessionId) {
      await admin.from('saspay_sessions')
        .delete()
        .eq('session_id', lockSessionId)
        .eq('status', 'creating')
        .then(undefined, () => undefined);
    }
  }
});

// ─── SOUTRAMOTOR — Edge Function « saspay-create-checkout » ─────────────────
// Démarre le paiement en ligne de l'abonnement livreur (2 000 F) via
// SasPay : crée une session de checkout hébergée et renvoie son URL.
// Appelée par l'application (bouton « Payer 2 000 F avec Mobile Money »
// de l'écran Abonnement) avec le JWT du livreur connecté.
//
// Sécurité :
//   • Le livreur est déduit EXCLUSIVEMENT du JWT vérifié (API Admin) :
//     aucun identifiant envoyé par le client n'est lu ni accepté — il est
//     donc impossible de payer (ou de faire activer) l'abonnement d'un
//     autre livreur en trafiquant la requête.
//   • La clé secrète SasPay vit dans le secret SASPAY_SECRET_KEY
//     (Supabase → Edge Functions → Secrets) ; elle n'est JAMAIS dans le
//     code client ni dans le dépôt.
//   • Le montant est fixé ICI, côté serveur, en dur (2 000 XOF) : la
//     requête du client ne contient aucun montant, personne ne peut
//     payer moins en modifiant l'appel.
//
// API SasPay (doc officielle, https://docs.saspay.me) :
//   POST https://api.saspay.me/api/v1/checkout-sessions/  (slash final)
//   Corps : amount en CHAÎNE décimale (« 2000.00 » — le XOF n'est PAS
//   multiplié par 100, contrairement à Paystack), currency « XOF »,
//   customer_email et customer_name REQUIS, metadata libre.
//   Réponse 201 : enveloppe { success: true, data: { id, checkout_url,
//   status: « PENDING », … }, code: 201 } — l'objet session est dans
//   « data », JAMAIS au premier niveau (vérifié en réel le 2026-12-02 ;
//   lire id/checkout_url au premier niveau faisait échouer CHAQUE
//   création avec un faux « échec création session 201 201 undefined »).
//   L'endpoint ne prend pas de header Idempotency-Key : un double appel
//   crée deux sessions — sans conséquence, une session non payée ne
//   débite rien (elle expire côté SasPay).
//
// Traçabilité : la session créée est enregistrée dans la table
// saspay_sessions (voir migration_saspay.sql) AVANT de répondre. C'est
// indispensable : le webhook « transaction.success » de SasPay ne
// contient ni les metadata ni l'id de la session — la fonction
// « saspay-webhook » réconcilie la transaction avec cette table.
//
// L'activation de l'abonnement ne se fait PAS ici : elle est déclenchée
// par l'événement « transaction.success » reçu par « saspay-webhook »
// (signature vérifiée), jamais par le simple retour du navigateur.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const SUBSCRIPTION_PRICE_FCFA = 2000;
const SASPAY_AMOUNT = '2000.00'; // chaîne décimale (doc SasPay)
const SASPAY_CURRENCY = 'XOF';
const DEFAULT_API_BASE = 'https://api.saspay.me/api/v1';
const DEFAULT_RETURN_URL = 'https://soutramotor.ai.studio/?saspay=retour';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Méthode non autorisée.' }, 405);

  try {
    // ── Configuration ───────────────────────────────────────────────────────
    const saspaySecret = Deno.env.get('SASPAY_SECRET_KEY');
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!saspaySecret || !supabaseUrl || !serviceKey) {
      return json({ error: 'Configuration serveur incomplète (secrets manquants).' }, 500);
    }
    const apiBase = (Deno.env.get('SASPAY_API_BASE') ?? DEFAULT_API_BASE).replace(/\/+$/, '');

    // ── Vérification du JWT : qui appelle ? ─────────────────────────────────
    const authHeader = req.headers.get('Authorization') ?? '';
    const token = authHeader.replace(/^Bearer\s+/i, '');
    if (!token) return json({ error: 'Connexion requise.' }, 401);

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: userData, error: userError } = await admin.auth.getUser(token);
    if (userError || !userData?.user) {
      return json({ error: 'Session invalide. Reconnectez-vous.' }, 401);
    }
    const user = userData.user;

    // ── Le livreur = l'utilisateur du JWT vérifié, et rien d'autre ─────────
    // Aucun identifiant n'est lu dans le corps de la requête : seul un
    // return_url (https) peut être suggéré par l'application.
    const payload = (await req.json().catch(() => ({}))) as {
      return_url?: unknown;
    };
    // La table couriers ne contient ni le nom ni le téléphone (ils vivent
    // dans profiles) : on vérifie l'existence du livreur ici, puis on lit
    // ses coordonnées dans profiles, sous le même id.
    const { data: courier, error: courierError } = await admin
      .from('couriers')
      .select('id')
      .eq('id', user.id)
      .maybeSingle();
    if (courierError || !courier) {
      return json({ error: 'Compte livreur introuvable.' }, 403);
    }
    const { data: profile } = await admin
      .from('profiles')
      .select('name, phone')
      .eq('id', user.id)
      .maybeSingle();

    // SasPay exige un e-mail et un nom de client : on réutilise l'e-mail
    // synthétique du compte (phone…@soutramotor.app) et le nom du livreur.
    // Aucun reçu n'a besoin de parvenir à l'e-mail : la preuve du paiement
    // arrive par le webhook signé.
    const email = user.email;
    if (!email) return json({ error: 'Compte incomplet (e-mail absent).' }, 500);

    const returnUrl =
      typeof payload.return_url === 'string' && payload.return_url.startsWith('https://')
        ? payload.return_url
        : DEFAULT_RETURN_URL;

    // ── Création de la session de checkout SasPay ───────────────────────────
    const createResponse = await fetch(`${apiBase}/checkout-sessions/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${saspaySecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: SASPAY_AMOUNT,
        currency: SASPAY_CURRENCY,
        description: 'Abonnement SOUTRAMOTOR — 30 jours',
        country: 'CI', // présélectionne la Côte d'Ivoire sur la page de paiement
        customer_email: email,
        customer_name: profile?.name ?? 'Livreur SOUTRAMOTOR',
        customer_phone: profile?.phone ?? '',
        return_url: returnUrl,
        metadata: { courier_id: user.id, purpose: 'subscription' },
      }),
    });
    // Enveloppe SasPay réelle : { success, data: {…session…}, code }.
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
      !sessionData.checkout_url
    ) {
      console.error(
        'saspay-create-checkout: échec création session',
        createResponse.status,
        envelope?.code,
        envelope?.message,
      );
      return json(
        { error: 'Le paiement en ligne est momentanément indisponible. Réessayez dans un instant.' },
        502,
      );
    }

    // ── Traçabilité : enregistrer la session AVANT de répondre ─────────────
    // Si cet enregistrement échoue, le webhook ne pourra pas relier le
    // paiement au livreur : on préfère échouer ici (le livreur n'a encore
    // rien payé, la session SasPay orpheline expirera toute seule).
    const { error: sessionError } = await admin.from('saspay_sessions').insert({
      session_id: sessionData.id,
      courier_id: user.id,
      amount: SUBSCRIPTION_PRICE_FCFA,
      currency: SASPAY_CURRENCY,
      status: 'pending',
    });
    if (sessionError) {
      console.error('saspay-create-checkout: session non journalisée', sessionError);
      return json(
        { error: 'Le paiement en ligne est momentanément indisponible. Réessayez dans un instant.' },
        502,
      );
    }

    return json({ checkout_url: sessionData.checkout_url, session_id: sessionData.id });
  } catch (err) {
    console.error('saspay-create-checkout: erreur inattendue', err);
    return json({ error: 'Erreur serveur. Réessayez dans un instant.' }, 500);
  }
});

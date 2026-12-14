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
//   • return_url FORCÉ à https://www.soutramotor.com/?saspay=retour :
//     plus d'URL de retour arbitraire fournie par le client.
//
// Validation AVANT paiement (Marc, 14 déc. 2026) : un livreur non
// vérifié (ou suspendu) ne peut créer AUCUN checkout — si l'admin refuse
// son dossier, aucun argent n'a été pris, rien à rembourser.
//
// Corrections audit 14 déc. 2026 (double paiement) :
//   • Une session pending récente (< 30 min) du même livreur est
//     RÉUTILISÉE (même checkout_url) au lieu d'en créer une nouvelle à
//     chaque clic — fini l'accumulation de sessions abandonnées qui
//     noyait la réconciliation du webhook.
//   • Si un paiement a déjà été activé il y a moins de 10 minutes,
//     refus clair (409, code 'recent_payment') : pas de second débit
//     par double clic / retour arrière / impatience.
//   • L'URL de checkout est stockée dans saspay_sessions.checkout_url
//     (migration_corrections_2026-12-14.sql, prérequis).
//
// API SasPay (doc officielle, https://docs.saspay.me) :
//   POST https://api.saspay.me/api/v1/checkout-sessions/  (slash final)
//   Corps : amount en CHAÎNE décimale (« 2000.00 »), currency « XOF »,
//   customer_email et customer_name REQUIS, metadata libre.
//   Réponse 201 : enveloppe { success: true, data: { id, checkout_url,
//   status: « PENDING », … }, code: 201 } — session dans « data ».
//
// L'activation ne se fait PAS ici : elle est déclenchée par l'événement
// « transaction.success » reçu par « saspay-webhook » (signature vérifiée),
// jamais par le simple retour du navigateur.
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
const RETURN_URL = 'https://www.soutramotor.com/?saspay=retour';
const REUSE_SESSION_MS = 30 * 60_000; // session pending réutilisable 30 min
const RECENT_PAYMENT_MS = 10 * 60_000; // anti double-paiement 10 min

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

    // Le corps n'est pas lu : ni identifiant, ni montant, ni return_url
    // ne viennent du client.
    let { data: courier, error: courierError } = await admin
      .from('couriers')
      .select('id, suspended, verified, verification_refused_at')
      .eq('id', user.id)
      .maybeSingle();
    // Repli si migration_validation_avant_paiement.sql pas encore appliquée :
    // le garde verified/suspended s'applique quand même.
    if (courierError && String(courierError.message ?? '').includes('verification_refused_at')) {
      const retry = await admin
        .from('couriers')
        .select('id, suspended, verified')
        .eq('id', user.id)
        .maybeSingle();
      courier = retry.data ? { ...retry.data, verification_refused_at: null } : null;
      courierError = retry.error;
    }
    if (courierError || !courier) {
      return json({ error: 'Compte livreur introuvable.' }, 403);
    }
    // Défense en profondeur : l'UI masque déjà le bouton, le serveur refuse
    // aussi (appel direct à l'Edge Function, ancienne version de l'app…).
    // Avant tout réemploi de session pending : une session créée avant ce
    // garde-fou ne doit pas redevenir payable.
    if (courier.suspended === true) {
      return json(
        {
          error: 'Ton compte livreur est suspendu : contacte l’administration. Aucun paiement n’est possible pendant la suspension.',
          code: 'suspended',
        },
        403,
      );
    }
    if (courier.verified !== true) {
      return json(
        {
          error: courier.verification_refused_at
            ? 'Ton dossier a été refusé par l’administration : corrige ta photo ou ta pièce d’identité, puis contacte le support. Aucun paiement n’est possible pour le moment.'
            : 'Dossier en cours de vérification par SOUTRAMOTOR. Tu pourras payer ton abonnement dès validation.',
          code: courier.verification_refused_at ? 'verification_refused' : 'not_verified',
        },
        403,
      );
    }
    const { data: profile } = await admin
      .from('profiles')
      .select('name, phone')
      .eq('id', user.id)
      .maybeSingle();

    const email = user.email;
    if (!email) return json({ error: 'Compte incomplet (e-mail absent).' }, 500);

    // ── Anti double-paiement : activation SasPay il y a < 10 minutes ──────
    const recentSince = new Date(Date.now() - RECENT_PAYMENT_MS).toISOString();
    const { data: recentActivation } = await admin
      .from('payment_activations')
      .select('id, created_at')
      .eq('courier_id', user.id)
      .eq('source', 'saspay')
      .gte('created_at', recentSince)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (recentActivation) {
      return json(
        {
          error:
            'Ton paiement vient d’être reçu et ton abonnement est déjà activé. ' +
            'Ne paie pas une deuxième fois. Si ton abonnement ne s’affiche pas, ' +
            'ferme et rouvre l’application.',
          code: 'recent_payment',
        },
        409,
      );
    }
    // Filet historique (paiements d'avant payment_activations).
    const { data: recentSub } = await admin
      .from('subscriptions')
      .select('validated_at')
      .eq('courier_id', user.id)
      .eq('payment_method', 'saspay')
      .gte('validated_at', recentSince)
      .order('validated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (recentSub) {
      return json(
        {
          error:
            'Ton paiement vient d’être reçu et ton abonnement est déjà activé. ' +
            'Ne paie pas une deuxième fois. Si ton abonnement ne s’affiche pas, ' +
            'ferme et rouvre l’application.',
          code: 'recent_payment',
        },
        409,
      );
    }

    // ── Réutilisation d'une session pending récente du même livreur ────────
    const reuseSince = new Date(Date.now() - REUSE_SESSION_MS).toISOString();
    const { data: pendingSession } = await admin
      .from('saspay_sessions')
      .select('session_id, checkout_url, created_at')
      .eq('courier_id', user.id)
      .eq('status', 'pending')
      .gte('created_at', reuseSince)
      .not('checkout_url', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (pendingSession?.checkout_url) {
      return json({
        checkout_url: pendingSession.checkout_url,
        session_id: pendingSession.session_id,
        reused: true,
        suspended: courier.suspended === true,
      });
    }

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
        country: 'CI',
        customer_email: email,
        customer_name: profile?.name ?? 'Livreur SOUTRAMOTOR',
        customer_phone: profile?.phone ?? '',
        return_url: RETURN_URL,
        metadata: { courier_id: user.id, purpose: 'subscription' },
      }),
    });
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
    // Sans cet enregistrement, le webhook ne peut pas relier le paiement au
    // livreur : on préfère échouer ici (rien n'est encore payé).
    const { error: sessionError } = await admin.from('saspay_sessions').insert({
      session_id: sessionData.id,
      courier_id: user.id,
      amount: SUBSCRIPTION_PRICE_FCFA,
      currency: SASPAY_CURRENCY,
      status: 'pending',
      checkout_url: sessionData.checkout_url,
    });
    if (sessionError) {
      console.error('saspay-create-checkout: session non journalisée', sessionError);
      return json(
        { error: 'Le paiement en ligne est momentanément indisponible. Réessayez dans un instant.' },
        502,
      );
    }

    return json({
      checkout_url: sessionData.checkout_url,
      session_id: sessionData.id,
      reused: false,
      // Payé pendant une suspension : les jours sont conservés mais le
      // compte reste suspendu jusqu'à décision de l'admin (l'app peut
      // l'afficher honnêtement).
      suspended: courier.suspended === true,
    });
  } catch (err) {
    console.error('saspay-create-checkout: erreur inattendue', err);
    return json({ error: 'Erreur serveur. Réessayez dans un instant.' }, 500);
  }
});

// ─── SOUTRAMOTOR — Edge Function « paystack-init » ───────────────────────────
// Démarre le paiement en ligne de l'abonnement livreur (1 500 F) via
// Paystack. Appelée par l'application (bouton « Payer maintenant —
// activation immédiate » de l'écran Abonnement) avec le JWT du livreur
// connecté.
//
// Sécurité :
//   • Le JWT est vérifié (API Admin) et le `courier_id` reçu doit être
//     EXACTEMENT l'utilisateur connecté : un livreur ne peut payer que
//     pour son propre abonnement.
//   • La clé secrète Paystack vit dans le secret PAYSTACK_SECRET_KEY
//     (Supabase → Edge Functions → Secrets) ; elle n'est JAMAIS dans le
//     code client ni dans le dépôt.
//   • Le montant est fixé ICI, côté serveur (le client ne choisit pas).
//
// Montant XOF chez Paystack (doc officielle, « Supported currency ») :
// le XOF n'a pas de sous-unité, mais Paystack exige quand même de
// multiplier par 100 → 1 500 F s'envoie `amount: 150000`, currency 'XOF',
// et le webhook reçoit le même `amount: 150000` à vérifier.
//
// Réponse : { authorization_url, reference } — l'app redirige le livreur
// vers l'URL hébergée Paystack (MTN MoMo / Wave / Orange Money / carte).
// L'activation de l'abonnement ne se fait PAS ici : elle est déclenchée
// par l'événement « charge.success » reçu par « paystack-webhook »
// (signature vérifiée), jamais par le simple retour du navigateur.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const SUBSCRIPTION_PRICE_FCFA = 1500;
const PAYSTACK_AMOUNT = SUBSCRIPTION_PRICE_FCFA * 100; // XOF : ×100 (voir en-tête)
const DEFAULT_CALLBACK_URL = 'https://soutramotor.ai.studio/';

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
    const paystackSecret = Deno.env.get('PAYSTACK_SECRET_KEY');
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!paystackSecret || !supabaseUrl || !serviceKey) {
      return json({ error: 'Configuration serveur incomplète (secrets manquants).' }, 500);
    }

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

    // ── Le livreur concerné = l'utilisateur connecté, et rien d'autre ───────
    const payload = (await req.json().catch(() => ({}))) as {
      courier_id?: unknown;
      callback_url?: unknown;
    };
    if (typeof payload.courier_id !== 'string' || payload.courier_id !== user.id) {
      return json({ error: 'Vous ne pouvez payer que votre propre abonnement.' }, 403);
    }
    const { data: courier, error: courierError } = await admin
      .from('couriers')
      .select('id')
      .eq('id', user.id)
      .maybeSingle();
    if (courierError || !courier) {
      return json({ error: 'Compte livreur introuvable.' }, 403);
    }

    // Paystack identifie le payeur par un e-mail : on réutilise l'e-mail
    // synthétique du compte (phone…@soutramotor.app). Aucun reçu n'a besoin
    // d'y parvenir : la preuve du paiement arrive par le webhook signé.
    const email = user.email;
    if (!email) return json({ error: 'Compte incomplet (e-mail absent).' }, 500);

    // ── Référence unique + URL de retour ────────────────────────────────────
    const reference =
      `soutra_${user.id.replace(/-/g, '')}_${Date.now().toString(36)}` +
      `_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const callbackUrl =
      typeof payload.callback_url === 'string' && payload.callback_url.startsWith('https://')
        ? payload.callback_url
        : DEFAULT_CALLBACK_URL;

    // ── Création de la transaction Paystack ─────────────────────────────────
    const initResponse = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${paystackSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email,
        amount: PAYSTACK_AMOUNT,
        currency: 'XOF',
        reference,
        callback_url: callbackUrl,
        channels: ['mobile_money', 'card'],
        metadata: { courier_id: user.id, purpose: 'subscription' },
      }),
    });
    const initData = (await initResponse.json().catch(() => null)) as {
      status?: boolean;
      message?: string;
      data?: { authorization_url?: string };
    } | null;
    if (!initResponse.ok || !initData?.status || !initData.data?.authorization_url) {
      console.error('paystack-init: échec initialize', initResponse.status, initData?.message);
      return json(
        { error: 'Le paiement en ligne est momentanément indisponible. Réessayez ou utilisez le transfert direct.' },
        502,
      );
    }

    return json({ authorization_url: initData.data.authorization_url, reference });
  } catch (err) {
    console.error('paystack-init: erreur inattendue', err);
    return json({ error: 'Erreur serveur. Réessayez dans un instant.' }, 500);
  }
});

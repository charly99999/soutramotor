// ─── SOUTRAMOTOR — Edge Function « paystack-webhook » ────────────────────────
// Reçoit les événements Paystack et active AUTOMATIQUEMENT l'abonnement
// du livreur (+30 jours) dès qu'un paiement d'abonnement est confirmé.
//
// ⚠️ DÉPLOIEMENT : cette fonction doit être déployée SANS vérification JWT
//    (Paystack n'envoie pas de JWT Supabase) :
//      supabase functions deploy paystack-webhook --no-verify-jwt
//    Sa sécurité ne repose pas sur un JWT mais sur la SIGNATURE Paystack :
//    chaque requête est authentifiée par HMAC-SHA512 du corps BRUT avec
//    la clé secrète (header « x-paystack-signature »). Toute requête non
//    signée ou mal signée est rejetée (401) avant le moindre traitement.
//
// Traitement d'un « charge.success » valide :
//   1. metadata.purpose = 'subscription', montant = 150000 (= 1 500 F ×
//      100, convention XOF de Paystack) et devise XOF — sinon ignoré.
//   2. Idempotence : la référence Paystack est « réclamée » dans la table
//      payment_events (référence UNIQUE, voir migration_paystack.sql).
//      Un événement déjà traité (« processed ») n'ajoute JAMAIS 30 jours
//      une deuxième fois ; un événement resté en échec est retraité.
//   3. Activation : même logique que validateSubscription() dans l'app —
//      statut 'actif', fin = max(fin actuelle si encore valide, maintenant)
//      + 30 jours, validated_at = maintenant, payment_method = 'paystack'
//      (le canal exact — mobile_money / card — reste dans payment_events),
//      et le profil livreur est marqué « vérifié ».
//   4. Parrainage (lot V4, migration_v4.sql) : si le livreur a été parrainé,
//      l'activation de son abonnement déclenche apply_referral_bonus()
//      (+7 jours pour le parrain, une seule fois par filleul). Un échec du
//      bonus ne fait JAMAIS échouer le paiement déjà activé.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUBSCRIPTION_PRICE_FCFA = 1500;
const EXPECTED_AMOUNT = SUBSCRIPTION_PRICE_FCFA * 100; // XOF : ×100 (doc Paystack)
const EXPECTED_CURRENCY = 'XOF';
const THIRTY_DAYS_MS = 30 * 24 * 3600_000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function hmacSha512Hex(key: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(key),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(message));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json({ error: 'Méthode non autorisée.' }, 405);

  const paystackSecret = Deno.env.get('PAYSTACK_SECRET_KEY');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!paystackSecret || !supabaseUrl || !serviceKey) {
    // 500 → Paystack réessaiera plus tard, quand la config sera en place.
    return json({ error: 'Configuration serveur incomplète (secrets manquants).' }, 500);
  }

  // ── 1. Signature : HMAC-SHA512 du corps BRUT, avant tout parsing ──────────
  const rawBody = await req.text();
  const signature = req.headers.get('x-paystack-signature') ?? '';
  const expected = await hmacSha512Hex(paystackSecret, rawBody);
  if (!signature || !timingSafeEqual(signature, expected)) {
    return json({ error: 'Signature invalide.' }, 401);
  }

  // ── 2. Événement : seul « charge.success » nous concerne ─────────────────
  let payload: {
    event?: string;
    data?: {
      reference?: string;
      amount?: number;
      currency?: string;
      channel?: string;
      metadata?: unknown;
    };
  };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: 'Corps JSON illisible.' }, 400);
  }
  if (payload.event !== 'charge.success') {
    return json({ received: true, ignored: payload.event ?? null });
  }

  const data = payload.data ?? {};
  const reference = typeof data.reference === 'string' ? data.reference : '';
  let metadata: { courier_id?: unknown; purpose?: unknown } = {};
  if (typeof data.metadata === 'string') {
    try {
      metadata = JSON.parse(data.metadata);
    } catch {
      metadata = {};
    }
  } else if (data.metadata && typeof data.metadata === 'object') {
    metadata = data.metadata as { courier_id?: unknown; purpose?: unknown };
  }
  const courierId = typeof metadata.courier_id === 'string' ? metadata.courier_id : '';

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // ── 3. Validation métier : bon objet, bon montant, bonne devise ──────────
  const isValidSubscriptionPayment =
    metadata.purpose === 'subscription' &&
    courierId.length > 0 &&
    reference.length > 0 &&
    data.amount === EXPECTED_AMOUNT &&
    data.currency === EXPECTED_CURRENCY;

  if (!isValidSubscriptionPayment) {
    // Journalisé pour le support, mais 200 : rien à activer, inutile que
    // Paystack réessaie.
    await admin
      .from('payment_events')
      .insert({
        reference: reference || `invalid_${Date.now()}`,
        courier_id: courierId || null,
        amount_subunits: typeof data.amount === 'number' ? data.amount : 0,
        currency: typeof data.currency === 'string' ? data.currency : '',
        channel: data.channel ?? null,
        event: payload.event,
        outcome: 'invalid',
        raw: payload,
      })
      .then(undefined, () => undefined);
    return json({ received: true, ignored: 'invalid_subscription_payment' });
  }

  // ── 4. Idempotence : réclamer la référence ────────────────────────────────
  const { error: claimError } = await admin.from('payment_events').insert({
    reference,
    courier_id: courierId,
    amount_subunits: data.amount,
    currency: data.currency,
    channel: data.channel ?? null,
    event: payload.event,
    outcome: 'received',
    raw: payload,
  });
  if (claimError) {
    if (claimError.code === '23505') {
      // Référence déjà connue : déjà traitée → ne rien refaire ;
      // restée en échec → on retente l'activation ci-dessous.
      const { data: existing } = await admin
        .from('payment_events')
        .select('outcome')
        .eq('reference', reference)
        .maybeSingle();
      if (existing?.outcome === 'processed') {
        return json({ received: true, duplicate: true });
      }
    } else {
      // Autre erreur (ex. migration non appliquée) : 500 pour que
      // Paystack réessaie — jamais d'activation sans journal fiable.
      console.error('paystack-webhook: claim impossible', claimError);
      return json({ error: 'Journal de paiement indisponible.' }, 500);
    }
  }

  // ── 5. Activation de l'abonnement (+30 jours) ─────────────────────────────
  try {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const { data: existing, error: selectError } = await admin
      .from('subscriptions')
      .select('*')
      .eq('courier_id', courierId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (selectError) throw selectError;

    if (existing) {
      const base =
        existing.ends_at && new Date(existing.ends_at).getTime() > nowMs
          ? new Date(existing.ends_at).getTime()
          : nowMs;
      const { error: updateError } = await admin
        .from('subscriptions')
        .update({
          status: 'actif',
          starts_at: existing.starts_at ?? nowIso,
          ends_at: new Date(base + THIRTY_DAYS_MS).toISOString(),
          validated_at: nowIso,
          payment_method: 'paystack',
        })
        .eq('id', existing.id);
      if (updateError) throw updateError;
    } else {
      const { error: insertError } = await admin.from('subscriptions').insert({
        courier_id: courierId,
        amount: SUBSCRIPTION_PRICE_FCFA,
        status: 'actif',
        starts_at: nowIso,
        ends_at: new Date(nowMs + THIRTY_DAYS_MS).toISOString(),
        validated_at: nowIso,
        payment_method: 'paystack',
      });
      if (insertError) throw insertError;
    }

    // Comme la validation manuelle par l'admin : un abonnement payé marque
    // aussi le profil livreur comme vérifié.
    await admin.from('couriers').update({ verified: true }).eq('id', courierId);
  } catch (err) {
    console.error('paystack-webhook: activation échouée', reference, err);
    await admin
      .from('payment_events')
      .update({ outcome: 'failed', updated_at: new Date().toISOString() })
      .eq('reference', reference)
      .then(undefined, () => undefined);
    // 500 → Paystack réessaiera ; la référence étant « failed » (et non
    // « processed »), l'activation sera retentée au prochain essai.
    return json({ error: 'Activation échouée, nouvel essai attendu.' }, 500);
  }

  // ── 6. Parrainage : bonus +7 jours au parrain (idempotent, non bloquant) ──
  await admin
    .rpc('apply_referral_bonus', { p_referred: courierId })
    .then(undefined, (err: unknown) => {
      console.error('paystack-webhook: bonus parrainage non appliqué', reference, err);
    });

  await admin
    .from('payment_events')
    .update({ outcome: 'processed', updated_at: new Date().toISOString() })
    .eq('reference', reference);

  return json({ received: true, activated: true });
});

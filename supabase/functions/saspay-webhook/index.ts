// ─── SOUTRAMOTOR — Edge Function « saspay-webhook » ─────────────────────────
// Reçoit les événements SasPay et active AUTOMATIQUEMENT l'abonnement
// du livreur (+30 jours) dès qu'un paiement d'abonnement est confirmé.
//
// ⚠️ DÉPLOIEMENT : SANS vérification JWT (SasPay n'envoie pas de JWT
//    Supabase) :  supabase functions deploy saspay-webhook --no-verify-jwt
//    Sécurité = SIGNATURE SasPay : headers « X-Webhook-Signature »
//    (HMAC-SHA256 hex), « X-Webhook-Timestamp » (secondes Unix),
//    message signé = « {timestamp}.{corps brut} », clé =
//    SASPAY_WEBHOOK_SECRET. Âge du timestamp (≤ 5 min, anti-rejeu) PUIS
//    signature recalculée sur le corps BRUT, comparée en temps constant.
//
// Forme de l'événement : { event: 'transaction.success', data: { id,
// reference, type, status, amount, currency, network, … } }. data ne
// contient NI les metadata de la session NI l'id de la session : le lien
// transaction → session → livreur se fait par RÉCONCILIATION sur
// saspay_sessions (statut réel relu via GET /checkout-sessions/{id}/status/).
//
// Corrections audit 14 déc. 2026 :
//   • Claim atomique de l'événement AVANT tout traitement
//     (claim_saspay_event / saspay_events_processed) : un événement rejoué
//     ou reçu en parallèle ne peut plus activer deux fois. Un événement
//     « processing » récent renvoie 500 pour que SasPay réessaie ; un
//     événement en échec / non rapproché / bloqué > 10 min est réclamable.
//   • Réconciliation sur TOUTES les sessions pending, paginée (fini la
//     fenêtre des 50 dernières qui perdait les paiements lents), avec
//     nettoyage des sessions failed/expired anciennes à chaque événement.
//   • Activation par la RPC atomique activate_subscription_atomic :
//     idempotente par référence de paiement (même référence = jamais deux
//     fois ; deux paiements distincts = deux activations légitimes),
//     verrou de ligne, plafond now + 400 jours.
//   • Le paiement ne pose PLUS verified = true : le badge « vérifié » est
//     un contrôle admin des pièces (admin_verify_courier), pas un paiement.
//   • Livreur suspendu : le paiement est enregistré et les jours conservés,
//     mais le statut reste « suspendu » — payer ne lève pas une suspension.
// Prérequis : migration_corrections_2026-12-14.sql appliquée.
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';

const SUBSCRIPTION_PRICE_FCFA = 2000;
const EXPECTED_CURRENCY = 'XOF';
const TIMESTAMP_TOLERANCE_S = 300; // 5 minutes (doc SasPay)
const DEFAULT_API_BASE = 'https://api.saspay.me/api/v1';
const RECONCILE_PAGE_SIZE = 200;
const RECONCILE_CONCURRENCY = 10;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function hmacSha256Hex(key: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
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

// Client service_role sans schéma typé généré : any explicite.
// deno-lint-ignore no-explicit-any
type AdminClient = SupabaseClient<any, any, any>;

interface SaspaySessionRow {
  session_id: string;
  courier_id: string;
  status: string;
  transaction_reference: string | null;
  paid_at: string | null;
}

const SESSION_COLUMNS =
  'session_id, courier_id, status, transaction_reference, paid_at';

/** Interroge le statut réel d'une session SasPay (réconciliation). */
async function fetchSessionStatus(
  apiBase: string,
  secret: string,
  sessionId: string,
): Promise<
  { status?: string; transaction_id?: string | null; transaction_reference?: string | null } | null
> {
  try {
    const res = await fetch(`${apiBase}/checkout-sessions/${sessionId}/status/`, {
      headers: { Authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    // Enveloppe SasPay réelle (vérifiée le 2026-12-02) :
    // { success, data: { id, slug, status, transaction_id,
    // transaction_status, transaction_reference }, code }.
    const envelope = (await res.json()) as {
      success?: boolean;
      data?: {
        status?: string;
        transaction_id?: string | null;
        transaction_reference?: string | null;
      };
    };
    return envelope?.data ?? null;
  } catch {
    return null;
  }
}

/**
 * Cherche, parmi TOUTES les sessions pending (pagination par pages de 200,
 * vérifications de statut par lots parallèles), celle dont la transaction
 * PAID correspond à l'événement. Aucune borne de fenêtre : un paiement lent
 * ne sort plus du scan. Les sessions dont le statut SasPay est FAILED /
 * EXPIRED / CANCELLED sont marquées comme telles au passage (nettoyage),
 * pour qu'elles ne soient plus rescannées à chaque événement.
 */
async function reconcilePendingSession(
  admin: AdminClient,
  apiBase: string,
  secret: string,
  transactionId: string,
  transactionReference: string,
): Promise<SaspaySessionRow | null> {
  let from = 0;
  for (;;) {
    const { data: rows, error } = await admin
      .from('saspay_sessions')
      .select(SESSION_COLUMNS)
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .range(from, from + RECONCILE_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (rows ?? []) as SaspaySessionRow[];
    if (page.length === 0) return null;

    for (let i = 0; i < page.length; i += RECONCILE_CONCURRENCY) {
      const batch = page.slice(i, i + RECONCILE_CONCURRENCY);
      const statuses = await Promise.all(
        batch.map((row) => fetchSessionStatus(apiBase, secret, row.session_id)),
      );
      for (let j = 0; j < batch.length; j++) {
        const st = statuses[j];
        if (!st?.status) continue;
        const upper = st.status.toUpperCase();
        if (upper === 'PAID') {
          const idMatches =
            transactionId !== '' && st.transaction_id === transactionId;
          const refMatches =
            transactionReference !== '' &&
            st.transaction_reference === transactionReference;
          if (idMatches || refMatches) return batch[j];
        } else if (
          upper === 'FAILED' || upper === 'EXPIRED' || upper === 'CANCELLED'
        ) {
          // Session morte côté SasPay : on la sort du pending (best-effort).
          await admin
            .from('saspay_sessions')
            .update({
              status: upper.toLowerCase(),
              updated_at: new Date().toISOString(),
            })
            .eq('session_id', batch[j].session_id)
            .eq('status', 'pending')
            .then(undefined, () => undefined);
        }
      }
    }
    if (page.length < RECONCILE_PAGE_SIZE) return null;
    from += RECONCILE_PAGE_SIZE;
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json({ error: 'Méthode non autorisée.' }, 405);

  const webhookSecret = Deno.env.get('SASPAY_WEBHOOK_SECRET');
  const saspaySecret = Deno.env.get('SASPAY_SECRET_KEY');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!webhookSecret || !saspaySecret || !supabaseUrl || !serviceKey) {
    // 500 → SasPay réessaiera plus tard, quand la config sera en place.
    return json({ error: 'Configuration serveur incomplète (secrets manquants).' }, 500);
  }
  const apiBase = (Deno.env.get('SASPAY_API_BASE') ?? DEFAULT_API_BASE).replace(/\/+$/, '');

  // ── 1. Signature : âge du timestamp PUIS HMAC sur le corps BRUT ───────────
  const rawBody = await req.text();
  const signature = req.headers.get('x-webhook-signature') ?? '';
  const timestamp = req.headers.get('x-webhook-timestamp') ?? '';
  const tsSeconds = Number(timestamp);
  if (!signature || !timestamp || !Number.isFinite(tsSeconds)) {
    return json({ error: 'En-têtes de signature absents.' }, 401);
  }
  if (Math.abs(Date.now() / 1000 - tsSeconds) > TIMESTAMP_TOLERANCE_S) {
    return json({ error: 'Horodatage hors tolérance.' }, 403);
  }
  const expected = await hmacSha256Hex(webhookSecret, `${timestamp}.${rawBody}`);
  if (!timingSafeEqual(signature.toLowerCase(), expected)) {
    return json({ error: 'Signature invalide.' }, 401);
  }

  // ── 2. Événement ───────────────────────────────────────────────────────────
  let payload: {
    event?: string;
    data?: {
      id?: string;
      reference?: string;
      type?: string;
      status?: string;
      amount?: string | number;
      currency?: string;
      network?: string;
      metadata?: { courier_id?: unknown; session_id?: unknown };
    };
  };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: 'Corps JSON illisible.' }, 400);
  }
  const event = typeof payload.event === 'string' ? payload.event : '';
  const data = payload.data ?? {};
  const transactionId = typeof data.id === 'string' ? data.id : '';
  const transactionReference = typeof data.reference === 'string' ? data.reference : '';
  const amountNumber =
    typeof data.amount === 'number'
      ? data.amount
      : typeof data.amount === 'string'
        ? Number(data.amount)
        : NaN;

  const admin: AdminClient = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // Journal historique saspay_events (support / réconciliation admin).
  // Upsert sur la référence unique : un rejeu met à jour, ne duplique pas.
  const journal = async (
    outcome: string,
    extra: { sessionId?: string | null; courierId?: string | null } = {},
  ): Promise<void> => {
    const row = {
      event: event || 'unknown',
      transaction_id: transactionId || null,
      transaction_reference: transactionReference || null,
      session_id: extra.sessionId ?? null,
      courier_id: extra.courierId ?? null,
      amount: Number.isFinite(amountNumber) ? amountNumber : null,
      currency: typeof data.currency === 'string' ? data.currency : null,
      network: typeof data.network === 'string' ? data.network : null,
      outcome,
      raw: payload,
      updated_at: new Date().toISOString(),
    };
    if (transactionReference) {
      await admin
        .from('saspay_events')
        .upsert(row, { onConflict: 'transaction_reference' })
        .then(undefined, () => undefined);
    } else {
      await admin.from('saspay_events').insert(row).then(undefined, () => undefined);
    }
  };

  if (event === 'webhook.test') {
    await journal('ignored');
    return json({ received: true, test: true });
  }
  if (event !== 'transaction.success') {
    // transaction.failed / cancelled / settlement.* : journalisés, jamais
    // d'activation. (Un remboursement ne désactive rien automatiquement :
    // à traiter par l'admin, visible dans saspay_events.)
    await journal('ignored');
    return json({ received: true, ignored: event || null });
  }

  // ── 3. Validation métier : bon objet, bon montant, bonne devise ───────────
  const isValidSubscriptionPayment =
    transactionReference.length > 0 &&
    data.currency === EXPECTED_CURRENCY &&
    Number.isFinite(amountNumber) &&
    Math.abs(amountNumber - SUBSCRIPTION_PRICE_FCFA) < 0.005 &&
    (data.type === undefined || data.type === 'PAIEMENT') &&
    (data.status === undefined || data.status === 'SUCCESS');

  if (!isValidSubscriptionPayment) {
    await journal('invalid');
    return json({ received: true, ignored: 'invalid_subscription_payment' });
  }

  // ── 4. Claim atomique de l'événement AVANT tout traitement ────────────────
  const eventId = transactionReference;
  const { data: claim, error: claimError } = await admin.rpc(
    'claim_saspay_event',
    {
      p_event_id: eventId,
      p_event: event,
      p_transaction_reference: transactionReference,
    },
  );
  if (claimError) {
    // Migration non appliquée ou base indisponible : 500 pour que SasPay
    // réessaie — jamais d'activation sans claim fiable.
    console.error('saspay-webhook: claim impossible', claimError);
    return json({ error: 'Journal de paiement indisponible.' }, 500);
  }
  if (claim !== 'claimed') {
    // Déjà traité, ou traitement concurrent en cours. Dans le second cas,
    // un 500 fait réessayer SasPay : si le premier traitement a crashé,
    // l'événement redevient réclamable après 10 minutes ; s'il a réussi,
    // le rejeu tombera sur 'processed' et l'activation idempotente.
    const { data: existing } = await admin
      .from('saspay_events_processed')
      .select('outcome')
      .eq('event_id', eventId)
      .maybeSingle();
    if (existing?.outcome === 'processed') {
      return json({ received: true, duplicate: true });
    }
    return json({ error: 'Événement déjà en cours de traitement.' }, 500);
  }

  const completeEvent = async (outcome: string): Promise<void> => {
    await admin
      .rpc('complete_saspay_event', { p_event_id: eventId, p_outcome: outcome })
      .then(undefined, () => undefined);
  };

  try {
    // Nettoyage des vieilles sessions (best-effort, ne bloque jamais).
    await admin.rpc('cleanup_saspay_sessions').then(undefined, () => undefined);

    // ── 5. Résolution session → livreur ─────────────────────────────────────
    let session: SaspaySessionRow | null = null;
    let courierId = '';

    // Rejeu après incident : la session est peut-être déjà marquée paid
    // pour cette référence.
    const { data: paidRow } = await admin
      .from('saspay_sessions')
      .select(SESSION_COLUMNS)
      .eq('transaction_reference', transactionReference)
      .maybeSingle();
    if (paidRow) {
      session = paidRow as SaspaySessionRow;
      courierId = session.courier_id;
    }

    const metadata = data.metadata;
    if (!session && metadata && typeof metadata.session_id === 'string' && metadata.session_id) {
      const { data: row } = await admin
        .from('saspay_sessions')
        .select(SESSION_COLUMNS)
        .eq('session_id', metadata.session_id)
        .maybeSingle();
      if (row) {
        session = row as SaspaySessionRow;
        courierId = session.courier_id;
      }
    }

    if (!session) {
      session = await reconcilePendingSession(
        admin, apiBase, saspaySecret, transactionId, transactionReference,
      );
      if (session) courierId = session.courier_id;
    }

    // Dernier recours défensif (non documenté) : metadata.courier_id.
    if (!courierId && metadata && typeof metadata.courier_id === 'string' && metadata.courier_id) {
      const { data: courier } = await admin
        .from('couriers')
        .select('id')
        .eq('id', metadata.courier_id)
        .maybeSingle();
      if (courier) courierId = metadata.courier_id;
    }

    if (!courierId) {
      // Paiement valide mais aucun livreur identifiable : événement marqué
      // 'unmatched' (réclamable si SasPay renvoie, visible côté admin via
      // admin_revenue_stats), 200 pour ne pas boucler sur un renvoi qui ne
      // changerait rien tant que la session n'existe pas.
      await journal('unmatched');
      await completeEvent('unmatched');
      console.error(
        'saspay-webhook: transaction sans session correspondante',
        transactionReference,
      );
      return json({ received: true, ignored: 'unmatched_session' });
    }

    // ── 6. Activation atomique (+30 jours), idempotente par référence ──────
    // Gère verrou, plafond 400 jours et suspension (jours conservés, statut
    // reste suspendu). Ne touche pas à verified.
    const { data: activation, error: activationError } = await admin.rpc(
      'activate_subscription_atomic',
      { p_courier: courierId, p_days: 30, p_payment_ref: transactionReference },
    );
    if (activationError) throw activationError;
    const result = (activation ?? {}) as {
      activated?: boolean;
      duplicate?: boolean;
      suspended?: boolean;
      ends_at?: string | null;
    };

    // ── 7. Session marquée paid (après activation : en cas de crash entre
    //        les deux, le rejeu réactive en doublon idempotent puis marque).
    if (session && session.status !== 'paid') {
      await admin
        .from('saspay_sessions')
        .update({
          status: 'paid',
          transaction_id: transactionId || null,
          transaction_reference: transactionReference,
          paid_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('session_id', session.session_id)
        .then(undefined, () => undefined);
    }

    // ── 8. Parrainage : +7 jours au parrain si le filleul a bien payé
    //        (vérifié en SQL), idempotent, jamais bloquant.
    await admin
      .rpc('apply_referral_bonus', { p_referred: courierId })
      .then(undefined, (err: unknown) => {
        console.error('saspay-webhook: bonus parrainage non appliqué', transactionReference, err);
      });

    await journal('processed', {
      sessionId: session?.session_id ?? null,
      courierId,
    });
    await completeEvent('processed');

    return json({
      received: true,
      activated: result.activated === true,
      duplicate: result.duplicate === true,
      suspended: result.suspended === true,
    });
  } catch (err) {
    console.error('saspay-webhook: traitement échoué', transactionReference, err);
    await journal('failed');
    await completeEvent('failed');
    // 500 → SasPay réessaiera ; l'événement 'failed' est réclamable et
    // l'activation est idempotente par référence.
    return json({ error: 'Activation échouée, nouvel essai attendu.' }, 500);
  }
});

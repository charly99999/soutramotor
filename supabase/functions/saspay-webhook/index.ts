// ─── SOUTRAMOTOR — Edge Function « saspay-webhook » ─────────────────────────
// Reçoit les événements SasPay et active AUTOMATIQUEMENT l'abonnement
// du livreur (+30 jours) dès qu'un paiement d'abonnement est confirmé.
//
// ⚠️ DÉPLOIEMENT : SANS vérification JWT (SasPay n'envoie pas de JWT
//    Supabase) — épinglé dans supabase/config.toml :
//    [functions.saspay-webhook] verify_jwt = false.
//    Sécurité = SIGNATURE SasPay : headers « X-Webhook-Signature »
//    (HMAC-SHA256 hex), « X-Webhook-Timestamp » (secondes Unix),
//    message signé = « {timestamp}.{corps brut} », clé =
//    SASPAY_WEBHOOK_SECRET. Âge du timestamp (≤ 5 min, anti-rejeu) PUIS
//    signature recalculée sur le corps BRUT, comparée en temps constant.
//    Aucun CORS : appel serveur-à-serveur, aucun navigateur ne doit
//    pouvoir l'appeler (pas d'en-tête Access-Control-Allow-Origin).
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
//   • Activation par la RPC atomique activate_subscription_atomic :
//     idempotente par référence de paiement, verrou de ligne,
//     plafond now + 400 jours. Le paiement ne pose PLUS verified = true.
//   • Livreur suspendu : jours conservés, statut reste « suspendu ».
//
// Corrections audit n°2 du 14 déc. 2026 (C8) :
//   • Session non retrouvée (« unmatched ») ou réconciliation en échec
//     transitoire (API SasPay lente/en erreur, statut pas encore visible)
//     ⇒ HTTP 500 pour que SasPay RÉESSAIE — fini le 200 qui perdait un
//     paiement encaissé sans activation. L'événement reste réclamable.
//   • Réconciliation BORNÉE et efficace : sessions pending récentes
//     d'abord, plafond de sessions examinées et budget temps ; dépassement
//     = échec transitoire (500), jamais un scan illimité qui fait expirer
//     le webhook. Sessions mortes (FAILED/EXPIRED/CANCELLED/404) marquées
//     au passage pour sortir du scan.
//   • Devise/type/statut tolérants à la casse (« xof » accepté).
//   • Remboursements / chargebacks : désactivation proportionnelle
//     (retrait des jours remboursés, statut inactif si plus rien,
//     livreur mis hors ligne), idempotent par claim « refund:{référence} ».
//     Un remboursement non rapproché ⇒ 500 (retry), jamais ignoré en 200.
//   • Journal saspay_events SANS payload complet : seuls les champs
//     utiles au support sont conservés (pas de metadata ni de données
//     client). Purge à prévoir côté SQL (voir rapport).
//   • Limite de taille du corps (64 Kio) AVANT vérification de signature.
// Prérequis : migration_corrections_2026-12-14.sql appliquée.
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';

const SUBSCRIPTION_PRICE_FCFA = 2000;
const SUBSCRIPTION_DAYS = 30;
const EXPECTED_CURRENCY = 'XOF';
const TIMESTAMP_TOLERANCE_S = 300; // 5 minutes (doc SasPay)
const DEFAULT_API_BASE = 'https://api.saspay.me/api/v1';
const MAX_BODY_BYTES = 64 * 1024;
const RECONCILE_MAX_SESSIONS = 400;
const RECONCILE_TIME_BUDGET_MS = 25_000;
const RECONCILE_CONCURRENCY = 10;

function json(body: unknown, status = 200): Response {
  // Pas de CORS : serveur-à-serveur uniquement.
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Lit le corps avec plafond dur : au-delà, on coupe avant tout traitement. */
async function readBodyCapped(req: Request): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(merged);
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
  amount: number | null;
  currency: string | null;
  created_at: string;
}

const SESSION_COLUMNS =
  'session_id, courier_id, status, transaction_reference, paid_at, amount, currency, created_at';

type SessionStatusResult =
  | { kind: 'ok'; status: string; transaction_id: string | null; transaction_reference: string | null }
  | { kind: 'not_found' }
  | { kind: 'transient_error' };

/** Interroge le statut réel d'une session SasPay (réconciliation). */
async function fetchSessionStatus(
  apiBase: string,
  secret: string,
  sessionId: string,
): Promise<SessionStatusResult> {
  try {
    const res = await fetch(
      `${apiBase}/checkout-sessions/${encodeURIComponent(sessionId)}/status/`,
      {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (res.status === 404) return { kind: 'not_found' };
    if (!res.ok) return { kind: 'transient_error' };
    // Enveloppe SasPay réelle (vérifiée le 2026-12-02) :
    // { success, data: { id, slug, status, transaction_id,
    // transaction_status, transaction_reference }, code }.
    const envelope = (await res.json().catch(() => null)) as {
      success?: boolean;
      data?: {
        status?: string;
        transaction_id?: string | null;
        transaction_reference?: string | null;
      };
    } | null;
    if (!envelope?.data?.status) return { kind: 'transient_error' };
    return {
      kind: 'ok',
      status: envelope.data.status.trim().toUpperCase(),
      transaction_id: envelope.data.transaction_id ?? null,
      transaction_reference: envelope.data.transaction_reference ?? null,
    };
  } catch {
    return { kind: 'transient_error' };
  }
}

interface ReconcileResult {
  session: SaspaySessionRow | null;
  /** Vrai si le scan n'a pas pu conclure (erreur SasPay, plafond, budget). */
  transient: boolean;
}

/**
 * Cherche, parmi les sessions pending (récentes d'abord, scan borné en
 * nombre et en temps), celle dont la transaction PAID correspond à
 * l'événement. Les sessions mortes côté SasPay sont marquées au passage.
 * Si le scan est incomplet (erreur transitoire, plafond atteint), le
 * résultat est « transient » : l'appelant renvoie 500 pour retry SasPay
 * au lieu de perdre le paiement en répondant 200.
 */
async function reconcilePendingSession(
  admin: AdminClient,
  apiBase: string,
  secret: string,
  transactionId: string,
  transactionReference: string,
): Promise<ReconcileResult> {
  const startedAt = Date.now();
  let transient = false;
  // Une seule lecture bornée (récentes d'abord) : pas de pagination par
  // offset, qui sauterait des lignes quand les sessions mortes sont
  // marquées pendant le scan.
  const { data: rows, error } = await admin
    .from('saspay_sessions')
    .select(SESSION_COLUMNS)
    .eq('status', 'pending')
    .order('created_at', { ascending: false })
    .limit(RECONCILE_MAX_SESSIONS);
  if (error) throw error;
  const page = (rows ?? []) as SaspaySessionRow[];
  // Plafond atteint : il peut exister des sessions plus anciennes non
  // examinées → scan incomplet, retry SasPay plutôt que perte.
  if (page.length >= RECONCILE_MAX_SESSIONS) transient = true;

  for (let i = 0; i < page.length; i += RECONCILE_CONCURRENCY) {
    if (Date.now() - startedAt > RECONCILE_TIME_BUDGET_MS) {
      return { session: null, transient: true };
    }
    const batch = page.slice(i, i + RECONCILE_CONCURRENCY);
    const statuses = await Promise.all(
      batch.map((row) => fetchSessionStatus(apiBase, secret, row.session_id)),
    );
    for (let j = 0; j < batch.length; j++) {
      const st = statuses[j];
      if (st.kind === 'transient_error') {
        transient = true;
        continue;
      }
      if (st.kind === 'not_found') {
        await admin
          .from('saspay_sessions')
          .update({ status: 'expired', updated_at: new Date().toISOString() })
          .eq('session_id', batch[j].session_id)
          .eq('status', 'pending')
          .then(undefined, () => undefined);
        continue;
      }
      if (st.status === 'PAID') {
        const idMatches =
          transactionId !== '' && st.transaction_id === transactionId;
        const refMatches =
          transactionReference !== '' &&
          st.transaction_reference === transactionReference;
        if (idMatches || refMatches) return { session: batch[j], transient: false };
      } else if (
        st.status === 'FAILED' || st.status === 'EXPIRED' ||
        st.status === 'CANCELLED'
      ) {
        await admin
          .from('saspay_sessions')
          .update({
            status: st.status.toLowerCase(),
            updated_at: new Date().toISOString(),
          })
          .eq('session_id', batch[j].session_id)
          .eq('status', 'pending')
          .then(undefined, () => undefined);
      }
    }
  }
  return { session: null, transient };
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

  // ── 1. Corps borné, puis signature : âge du timestamp PUIS HMAC brut ──────
  const rawBody = await readBodyCapped(req);
  if (rawBody === null) return json({ error: 'Corps trop volumineux.' }, 413);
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
  const eventLower = event.toLowerCase();
  const data = payload.data ?? {};
  const transactionId = typeof data.id === 'string' ? data.id.slice(0, 200) : '';
  const transactionReference =
    typeof data.reference === 'string' ? data.reference.slice(0, 200) : '';
  const amountNumber =
    typeof data.amount === 'number'
      ? data.amount
      : typeof data.amount === 'string'
        ? Number(data.amount)
        : NaN;
  const currencyUpper =
    typeof data.currency === 'string' ? data.currency.trim().toUpperCase() : '';
  const typeUpper = typeof data.type === 'string' ? data.type.trim().toUpperCase() : '';
  const statusUpper =
    typeof data.status === 'string' ? data.status.trim().toUpperCase() : '';

  const admin: AdminClient = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // Journal saspay_events SANS payload complet : champs support seulement.
  const journal = async (
    outcome: string,
    extra: { sessionId?: string | null; courierId?: string | null } = {},
  ): Promise<void> => {
    const row = {
      event: (event || 'unknown').slice(0, 100),
      transaction_id: transactionId || null,
      transaction_reference: transactionReference || null,
      session_id: extra.sessionId ?? null,
      courier_id: extra.courierId ?? null,
      amount: Number.isFinite(amountNumber) ? amountNumber : null,
      currency: currencyUpper || null,
      network: typeof data.network === 'string' ? data.network.slice(0, 50) : null,
      outcome,
      raw: {
        event: (event || 'unknown').slice(0, 100),
        data: {
          id: transactionId || null,
          reference: transactionReference || null,
          type: typeUpper || null,
          status: statusUpper || null,
          amount: Number.isFinite(amountNumber) ? amountNumber : null,
          currency: currencyUpper || null,
          network: typeof data.network === 'string' ? data.network.slice(0, 50) : null,
        },
      },
      updated_at: new Date().toISOString(),
    };
    const { error } = transactionReference
      ? await admin.from('saspay_events')
        .upsert(row, { onConflict: 'transaction_reference' })
      : await admin.from('saspay_events').insert(row);
    if (error) console.error('saspay-webhook: journal non écrit', outcome, error);
  };

  const completeEvent = async (eventId: string, outcome: string): Promise<void> => {
    const { error } = await admin.rpc(
      'complete_saspay_event',
      { p_event_id: eventId, p_outcome: outcome },
    );
    if (error) console.error('saspay-webhook: complete_saspay_event en échec', eventId, error);
  };

  /** Résout le livreur d'une transaction déjà connue (session/activation). */
  const resolveKnownCourier = async (): Promise<
    { session: SaspaySessionRow | null; courierId: string }
  > => {
    if (transactionReference) {
      const { data: row, error } = await admin
        .from('saspay_sessions')
        .select(SESSION_COLUMNS)
        .eq('transaction_reference', transactionReference)
        .maybeSingle();
      if (error) throw error;
      if (row) return { session: row as SaspaySessionRow, courierId: row.courier_id };
      const { data: activation, error: actErr } = await admin
        .from('payment_activations')
        .select('courier_id')
        .eq('payment_ref', transactionReference)
        .maybeSingle();
      if (actErr) throw actErr;
      if (activation?.courier_id) {
        return { session: null, courierId: activation.courier_id };
      }
    }
    const metadata = data.metadata;
    if (metadata && typeof metadata.session_id === 'string' && metadata.session_id) {
      const { data: row, error } = await admin
        .from('saspay_sessions')
        .select(SESSION_COLUMNS)
        .eq('session_id', metadata.session_id)
        .maybeSingle();
      if (error) throw error;
      if (row) return { session: row as SaspaySessionRow, courierId: row.courier_id };
    }
    if (metadata && typeof metadata.courier_id === 'string' && metadata.courier_id) {
      const { data: courier, error } = await admin
        .from('couriers')
        .select('id')
        .eq('id', metadata.courier_id)
        .maybeSingle();
      if (error) throw error;
      if (courier) return { session: null, courierId: metadata.courier_id };
    }
    return { session: null, courierId: '' };
  };

  if (eventLower === 'webhook.test') {
    await journal('ignored');
    return json({ received: true, test: true });
  }

  // ── 3. Remboursements / chargebacks : désactivation, jamais ignorés ───────
  const isRefund =
    eventLower.includes('refund') ||
    eventLower.includes('chargeback') ||
    eventLower.includes('reversed') ||
    statusUpper === 'REFUNDED' ||
    statusUpper === 'CHARGEBACK' ||
    statusUpper === 'REVERSED';
  if (isRefund) {
    if (!transactionReference) {
      await journal('invalid');
      return json({ received: true, ignored: 'refund_without_reference' });
    }
    const refundEventId = `refund:${transactionReference}`;
    const { data: claim, error: claimError } = await admin.rpc(
      'claim_saspay_event',
      {
        p_event_id: refundEventId,
        p_event: event,
        p_transaction_reference: transactionReference,
      },
    );
    if (claimError) {
      console.error('saspay-webhook: claim remboursement impossible', claimError);
      return json({ error: 'Journal de paiement indisponible.' }, 500);
    }
    if (claim !== 'claimed') {
      const { data: existing } = await admin
        .from('saspay_events_processed')
        .select('outcome')
        .eq('event_id', refundEventId)
        .maybeSingle();
      if (existing?.outcome === 'processed') {
        return json({ received: true, duplicate: true });
      }
      return json({ error: 'Remboursement déjà en cours de traitement.' }, 500);
    }
    try {
      const { session, courierId } = await resolveKnownCourier();
      if (!courierId) {
        // Non rapproché : 500 pour retry (la session peut arriver après),
        // événement réclamable, visible admin via le journal.
        await journal('unmatched');
        await completeEvent(refundEventId, 'unmatched');
        console.error('saspay-webhook: remboursement sans livreur', transactionReference);
        return json({ error: 'Remboursement non rapproché, nouvel essai attendu.' }, 500);
      }
      // Retrait proportionnel des jours remboursés (30 j pour 2 000 F).
      const refundAmount = Number.isFinite(amountNumber) && amountNumber > 0
        ? amountNumber
        : SUBSCRIPTION_PRICE_FCFA;
      const daysToRemove = Math.min(
        SUBSCRIPTION_DAYS,
        Math.max(1, Math.ceil((refundAmount / SUBSCRIPTION_PRICE_FCFA) * SUBSCRIPTION_DAYS)),
      );
      const now = new Date();
      const { data: subs, error: subsErr } = await admin
        .from('subscriptions')
        .select('id, status, ends_at, frozen_since')
        .eq('courier_id', courierId)
        .in('status', ['actif', 'suspendu'])
        .gt('ends_at', now.toISOString())
        .order('ends_at', { ascending: false });
      if (subsErr) throw subsErr;
      let deactivated = false;
      for (const sub of subs ?? []) {
        const endsAt = new Date(sub.ends_at);
        const newEnds = new Date(
          Math.max(now.getTime(), endsAt.getTime() - daysToRemove * 24 * 3600_000),
        );
        const stillActive = newEnds.getTime() > now.getTime() + 60_000;
        const { error: updErr } = await admin
          .from('subscriptions')
          .update({
            ends_at: newEnds.toISOString(),
            status: stillActive ? sub.status : 'inactif',
            // Pas de gel résiduel qui ressusciterait les jours remboursés
            // lors d'une revalidation.
            frozen_since: stillActive ? sub.frozen_since : null,
          })
          .eq('id', sub.id);
        if (updErr) throw updErr;
        if (!stillActive) deactivated = true;
        break; // une seule ligne courante porte les jours
      }
      if (deactivated) {
        await admin.from('couriers')
          .update({ online: false })
          .eq('id', courierId)
          .then(undefined, () => undefined);
      }
      if (session) {
        await admin.from('saspay_sessions')
          .update({ status: 'refunded', updated_at: now.toISOString() })
          .eq('session_id', session.session_id)
          .then(undefined, () => undefined);
      }
      await journal('refunded', {
        sessionId: session?.session_id ?? null,
        courierId,
      });
      await completeEvent(refundEventId, 'processed');
      return json({ received: true, refunded: true, deactivated });
    } catch (err) {
      console.error('saspay-webhook: remboursement échoué', transactionReference, err);
      await journal('failed');
      await completeEvent(refundEventId, 'failed');
      return json({ error: 'Remboursement échoué, nouvel essai attendu.' }, 500);
    }
  }

  if (eventLower !== 'transaction.success') {
    // transaction.failed / cancelled / settlement.* : journalisés, jamais
    // d'activation.
    await journal('ignored');
    return json({ received: true, ignored: event || null });
  }

  // ── 4. Validation métier : bon objet, bon montant, bonne devise ───────────
  const isValidSubscriptionPayment =
    transactionReference.length > 0 &&
    currencyUpper === EXPECTED_CURRENCY &&
    Number.isFinite(amountNumber) &&
    Math.abs(amountNumber - SUBSCRIPTION_PRICE_FCFA) < 0.005 &&
    (typeUpper === '' || typeUpper === 'PAIEMENT') &&
    (statusUpper === '' || statusUpper === 'SUCCESS');

  if (!isValidSubscriptionPayment) {
    await journal('invalid');
    return json({ received: true, ignored: 'invalid_subscription_payment' });
  }

  // ── 5. Claim atomique de l'événement AVANT tout traitement ────────────────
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
    console.error('saspay-webhook: claim impossible', claimError);
    return json({ error: 'Journal de paiement indisponible.' }, 500);
  }
  if (claim !== 'claimed') {
    const { data: existing, error: existingErr } = await admin
      .from('saspay_events_processed')
      .select('outcome')
      .eq('event_id', eventId)
      .maybeSingle();
    if (!existingErr && existing?.outcome === 'processed') {
      return json({ received: true, duplicate: true });
    }
    return json({ error: 'Événement déjà en cours de traitement.' }, 500);
  }

  try {
    // Nettoyage des vieilles sessions (best-effort, ne bloque jamais).
    await admin.rpc('cleanup_saspay_sessions').then(undefined, () => undefined);

    // ── 6. Résolution session → livreur ─────────────────────────────────────
    let { session, courierId } = await resolveKnownCourier();
    let transient = false;
    if (!session && !courierId) {
      const reconciled = await reconcilePendingSession(
        admin, apiBase, saspaySecret, transactionId, transactionReference,
      );
      session = reconciled.session;
      transient = reconciled.transient;
      if (session) courierId = session.courier_id;
    }

    if (!courierId) {
      // Paiement valide mais aucun livreur identifiable : 500 pour que
      // SasPay réessaie (session pas encore journalisée, statut pas
      // encore visible, scan borné…). L'événement 'unmatched' est
      // réclamable et visible côté admin via le journal.
      await journal('unmatched');
      await completeEvent(eventId, 'unmatched');
      console.error(
        'saspay-webhook: transaction sans session correspondante',
        transactionReference,
        transient ? '(réconciliation transitoire)' : '',
      );
      return json(
        { error: 'Session non rapprochée, nouvel essai attendu.' },
        500,
      );
    }

    // Cohérence session résolue : montant/devise attendus.
    if (
      session &&
      ((session.amount !== null &&
        Math.abs(Number(session.amount) - SUBSCRIPTION_PRICE_FCFA) >= 0.005) ||
        (session.currency !== null &&
          session.currency.trim().toUpperCase() !== EXPECTED_CURRENCY))
    ) {
      await journal('invalid', { sessionId: session.session_id, courierId });
      await completeEvent(eventId, 'processed');
      console.error('saspay-webhook: session incohérente', session.session_id);
      return json({ received: true, ignored: 'session_mismatch' });
    }

    // ── 7. Activation atomique (+30 jours), idempotente par référence ──────
    const { data: activation, error: activationError } = await admin.rpc(
      'activate_subscription_atomic',
      { p_courier: courierId, p_days: SUBSCRIPTION_DAYS, p_payment_ref: transactionReference },
    );
    if (activationError) throw activationError;
    const result = (activation ?? {}) as {
      activated?: boolean;
      duplicate?: boolean;
      suspended?: boolean;
      ends_at?: string | null;
    };

    // ── 8. Session marquée paid (après activation : crash entre les deux
    //        ⇒ rejeu idempotent qui re-marque). Échec = 500 retry. ─────────
    if (session && session.status !== 'paid') {
      const { error: markErr } = await admin
        .from('saspay_sessions')
        .update({
          status: 'paid',
          transaction_id: transactionId || null,
          transaction_reference: transactionReference,
          paid_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('session_id', session.session_id);
      if (markErr) throw markErr;
    }

    // ── 9. Parrainage : +7 jours au parrain si le filleul a bien payé ───────
    await admin
      .rpc('apply_referral_bonus', { p_referred: courierId })
      .then(undefined, (err: unknown) => {
        console.error('saspay-webhook: bonus parrainage non appliqué', transactionReference, err);
      });

    await journal('processed', {
      sessionId: session?.session_id ?? null,
      courierId,
    });
    await completeEvent(eventId, 'processed');

    return json({
      received: true,
      activated: result.activated === true,
      duplicate: result.duplicate === true,
      suspended: result.suspended === true,
    });
  } catch (err) {
    console.error('saspay-webhook: traitement échoué', transactionReference, err);
    await journal('failed');
    await completeEvent(eventId, 'failed');
    // 500 → SasPay réessaiera ; l'événement 'failed' est réclamable et
    // l'activation est idempotente par référence.
    return json({ error: 'Activation échouée, nouvel essai attendu.' }, 500);
  }
});

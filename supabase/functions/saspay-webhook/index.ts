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
//   • Activation atomique, idempotente par référence de paiement,
//     verrou de ligne, plafond now + 400 jours (RPC remplacée par
//     saspay_mark_session_paid, voir « Corrections finales » ci-dessous).
//     Le paiement ne pose PLUS verified = true.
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
//     client).
//   • Limite de taille du corps (64 Kio) AVANT vérification de signature.
//
// Corrections finales du 14 déc. 2026 :
//   • Activation UNIQUEMENT par la RPC atomique saspay_mark_session_paid
//     (migration_corrections_finales) : session marquée « paid » et
//     abonnement activé dans la MÊME transaction SQL, idempotent par
//     référence. Fini activate_subscription_atomic + update manuel
//     séparés. Sans session retrouvée (metadata livreur seule), AUCUNE
//     activation : 500 pour retry SasPay, événement réclamable.
//   • Montant exact 2 000 F exigé (voir audit final ci-dessous : la
//     règle « >= 2 000 F » des corrections finales est remplacée).
//   • Remboursement SANS référence : rapproché par transaction_id si
//     présent (claim idempotent « refund:{id} ») ; sans référence NI
//     identifiant, aucune désactivation possible ni idempotente ⇒
//     journalisé « invalid », journal d'erreur serveur, HTTP 200 sans
//     retry (payload déterministiquement non identifiable).
//   • Purge du journal à rétention BORNÉE, opportuniste et par lots :
//     saspay_events terminal > 90 jours, alertes (invalid/unmatched/
//     failed) > 180 jours ; saspay_events_processed « processed »
//     > 365 jours (l'idempotence remboursement repose sur ce claim),
//     autres issues > 180 jours. Au plus une purge par heure et par
//     isolate, 500 lignes par catégorie : jamais bloquante.
// Corrections audit final du 14 déc. 2026 (migration rang 14) :
//   • Montant événement EXACTEMENT 2 000 F = montant session, devise
//     XOF des deux côtés ; la preuve stockée n'est jamais écrasée
//     (SQL + journal en insertion seule, sans upsert).
//   • Réconciliation étendue aux sessions 'expired'/'cancelled' : un
//     paiement signé prouvé (signature + statut SasPay PAID concordant)
//     active même si la session avait été marquée terminale. Session
//     'refunded'/'chargeback' : jamais d'activation.
//   • Sessions mortes marquées via saspay_mark_session_terminal
//     (trace durable), jamais supprimées par le nettoyage.
//   • Remboursement : crédit différé retiré d'abord, ordre d'écriture
//     session -> abonnement -> livreur (ordre canonique des verrous).
// Prérequis : chaîne complète jusqu'à migration_audit_final_2026-12-14.sql.
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import {
  DETERMINISTIC_MARK_REASONS,
  isValidApiBase,
  normalizeRef,
  refundDaysToRemove,
  validateSuccessEvent,
} from './logic.ts';

const SUBSCRIPTION_PRICE_FCFA = 2000;
const EXPECTED_CURRENCY = 'XOF';
const TIMESTAMP_TOLERANCE_S = 300; // 5 minutes (doc SasPay)
const DEFAULT_API_BASE = 'https://api.saspay.me/api/v1';
const MAX_BODY_BYTES = 64 * 1024;
const RECONCILE_MAX_SESSIONS = 400;
const RECONCILE_TIME_BUDGET_MS = 25_000;
const RECONCILE_CONCURRENCY = 10;
// Rétention bornée du journal webhook (voir en-tête).
const JOURNAL_RETENTION_DAYS = 90;
const JOURNAL_ALERT_RETENTION_DAYS = 180;
const PROCESSED_RETENTION_DAYS = 365;
const PROCESSED_ALERT_RETENTION_DAYS = 180;
const PURGE_BATCH_ROWS = 500;
const PURGE_MIN_INTERVAL_MS = 3600_000; // 1 purge / heure / isolate max
let lastPurgeAtMs = 0;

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

/**
 * Purge bornée d'une catégorie du journal : sélectionne au plus
 * PURGE_BATCH_ROWS identifiants périmés puis les supprime. Best-effort :
 * toute erreur est journalisée, jamais propagée (la purge ne doit pas
 * faire échouer un paiement). Un arriéré se résorbe au fil des purges.
 */
async function purgeOldRows(
  admin: AdminClient,
  table: string,
  idColumn: string,
  cutoffIso: string,
  outcomes: string[],
): Promise<void> {
  const { data, error } = await admin
    .from(table)
    .select(idColumn)
    .lt('updated_at', cutoffIso)
    .in('outcome', outcomes)
    .limit(PURGE_BATCH_ROWS);
  if (error) {
    console.error('saspay-webhook: purge lecture impossible', table, error);
    return;
  }
  const ids = ((data ?? []) as Record<string, unknown>[])
    .map((row) => row[idColumn])
    .filter((id) => id !== null && id !== undefined && id !== '');
  if (ids.length === 0) return;
  const { error: deleteError } = await admin
    .from(table)
    .delete()
    .in(idColumn, ids);
  if (deleteError) {
    console.error('saspay-webhook: purge suppression impossible', table, deleteError);
  }
}

/**
 * Rétention bornée du journal webhook (saspay_events) et des claims
 * (saspay_events_processed). Appelée après vérification de signature,
 * au plus une fois par heure et par isolate. Les issues d'alerte
 * (invalid/unmatched/failed) sont conservées plus longtemps pour le
 * support ; les claims « processed » un an, car l'idempotence des
 * remboursements repose sur eux (un rejeu SasPay très tardif ne doit
 * pas retirer les jours une deuxième fois).
 */
async function purgeWebhookJournal(admin: AdminClient): Promise<void> {
  const nowMs = Date.now();
  if (nowMs - lastPurgeAtMs < PURGE_MIN_INTERVAL_MS) return;
  lastPurgeAtMs = nowMs; // posé avant : pas de purge concurrente dans l'isolate
  const cutoff = (days: number) =>
    new Date(nowMs - days * 24 * 3600_000).toISOString();
  try {
    await purgeOldRows(
      admin, 'saspay_events', 'id', cutoff(JOURNAL_RETENTION_DAYS),
      ['processed', 'ignored', 'refunded', 'duplicate', 'received'],
    );
    await purgeOldRows(
      admin, 'saspay_events', 'id', cutoff(JOURNAL_ALERT_RETENTION_DAYS),
      ['invalid', 'unmatched', 'failed'],
    );
    await purgeOldRows(
      admin, 'saspay_events_processed', 'event_id',
      cutoff(PROCESSED_RETENTION_DAYS), ['processed'],
    );
    await purgeOldRows(
      admin, 'saspay_events_processed', 'event_id',
      cutoff(PROCESSED_ALERT_RETENTION_DAYS),
      ['failed', 'unmatched', 'processing'],
    );
  } catch (err) {
    console.error('saspay-webhook: purge du journal échouée (sans effet)', err);
  }
}

interface SaspaySessionRow {
  session_id: string;
  courier_id: string;
  status: string;
  transaction_id: string | null;
  transaction_reference: string | null;
  paid_at: string | null;
  amount: number | null;
  currency: string | null;
  created_at: string;
}

const SESSION_COLUMNS =
  'session_id, courier_id, status, transaction_id, transaction_reference, paid_at, amount, currency, created_at';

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
    if (typeof envelope?.data?.status !== 'string' || !envelope.data.status.trim()) {
      return { kind: 'transient_error' };
    }
    return {
      kind: 'ok',
      status: envelope.data.status.trim().toUpperCase(),
      // Références parfois numériques côté SasPay : normalisées en
      // chaîne, sinon la comparaison stricte avec l'événement signé
      // raterait le rapprochement et SasPay réessaierait sans fin.
      transaction_id: normalizeRef(envelope.data.transaction_id) || null,
      transaction_reference:
        normalizeRef(envelope.data.transaction_reference) || null,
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
  statuses: string[] = ['pending'],
): Promise<ReconcileResult> {
  const startedAt = Date.now();
  let transient = false;
  // Une seule lecture bornée (récentes d'abord) : pas de pagination par
  // offset, qui sauterait des lignes quand les sessions mortes sont
  // marquées pendant le scan.
  // Rotation (rang 16) : jamais vérifiées d'abord, puis vérifications
  // les plus anciennes. Chaque retry examine le lot suivant au lieu de
  // rescanner les mêmes 400 sessions récentes ; les sessions anciennes
  // au-delà du plafond deviennent atteignables.
  const { data: rows, error } = await admin
    .from('saspay_sessions')
    .select(SESSION_COLUMNS)
    .in('status', statuses)
    .order('reconcile_checked_at', { ascending: true, nullsFirst: true })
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
    // Marquer le lot comme examiné (rotation) avant traitement.
    const { error: checkedErr } = await admin
      .from('saspay_sessions')
      .update({ reconcile_checked_at: new Date().toISOString() })
      .in('session_id', batch.map((row) => row.session_id));
    if (checkedErr) {
      console.error('saspay-webhook: reconcile_checked_at non posé', checkedErr);
      transient = true;
    }
    for (let j = 0; j < batch.length; j++) {
      const st = statuses[j];
      if (st.kind === 'transient_error') {
        transient = true;
        continue;
      }
      if (st.kind === 'not_found') {
        if (batch[j].status === 'pending') {
          const { error: termErr } = await admin.rpc(
            'saspay_mark_session_terminal',
            {
              p_session_id: batch[j].session_id,
              p_saspay_status: 'NOT_FOUND',
              p_source: 'webhook_reconcile',
            },
          );
          if (termErr) {
            console.error('saspay-webhook: session NOT_FOUND non marquée', batch[j].session_id, termErr);
            transient = true;
          }
        }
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
        (st.status === 'FAILED' || st.status === 'EXPIRED' ||
          st.status === 'CANCELLED') &&
        batch[j].status === 'pending'
      ) {
        // Trace durable du statut terminal vérifié chez SasPay.
        const { error: termErr } = await admin.rpc(
          'saspay_mark_session_terminal',
          {
            p_session_id: batch[j].session_id,
            p_saspay_status: st.status,
            p_source: 'webhook_reconcile',
          },
        );
        if (termErr) {
          console.error('saspay-webhook: session terminale non marquée', batch[j].session_id, st.status, termErr);
          transient = true;
        }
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
  if (!isValidApiBase(apiBase)) {
    console.error('saspay-webhook: SASPAY_API_BASE invalide, refus');
    return json({ error: 'Configuration serveur invalide.' }, 500);
  }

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
  // JSON valide mais pas un objet (null, tableau…) : refus propre,
  // jamais un crash non rattrapé que SasPay réessaierait sans fin.
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return json({ error: 'Corps JSON illisible.' }, 400);
  }
  const event = typeof payload.event === 'string' ? payload.event : '';
  const eventLower = event.toLowerCase();
  const data = payload.data && typeof payload.data === 'object' &&
      !Array.isArray(payload.data)
    ? payload.data
    : {};
  const transactionId = normalizeRef(data.id).slice(0, 200);
  const transactionReference = normalizeRef(data.reference).slice(0, 200);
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

  // Rétention bornée du journal : opportuniste, bornée, jamais bloquante
  // (signature déjà vérifiée ; la ligne de l'événement courant est écrite
  // après, elle ne peut donc pas être purgée par cet appel).
  await purgeWebhookJournal(admin);

  // Journal saspay_events SANS payload complet : champs support seulement.
  // RPC saspay_journal_event (rang 16) : l'outcome FINAL remplace
  // l'outcome initial (unmatched/failed → processed/refunded) sans
  // écraser la preuve brute du premier événement.
  const journal = async (
    outcome: string,
    extra: { sessionId?: string | null; courierId?: string | null } = {},
  ): Promise<void> => {
    const { error } = await admin.rpc('saspay_journal_event', {
      p_event: (event || 'unknown').slice(0, 100),
      p_transaction_id: transactionId || null,
      p_transaction_reference: transactionReference || null,
      p_session_id: extra.sessionId ?? null,
      p_courier: extra.courierId ?? null,
      p_amount: Number.isFinite(amountNumber) ? amountNumber : null,
      p_currency: currencyUpper || null,
      p_network: typeof data.network === 'string' ? data.network.slice(0, 50) : null,
      p_outcome: outcome,
      p_raw: {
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
    });
    if (error) console.error('saspay-webhook: journal non écrit', outcome, error);
  };

  const completeEvent = async (eventId: string, outcome: string): Promise<void> => {
    const { error } = await admin.rpc(
      'complete_saspay_event',
      { p_event_id: eventId, p_outcome: outcome },
    );
    if (error) console.error('saspay-webhook: complete_saspay_event en échec', eventId, error);
  };

  /**
   * Résout le livreur d'une transaction déjà connue. `source` dit sur
   * quoi repose l'identification : 'session' (seule preuve permettant
   * l'activation atomique), 'activation' (paiement déjà activé, donc
   * doublon) ou 'metadata_courier' (livreur nommé mais aucune session :
   * insuffisant pour activer, voir section 6).
   */
  const resolveKnownCourier = async (): Promise<{
    session: SaspaySessionRow | null;
    courierId: string;
    source: 'session' | 'activation' | 'metadata_courier' | '';
  }> => {
    if (transactionReference) {
      const { data: row, error } = await admin
        .from('saspay_sessions')
        .select(SESSION_COLUMNS)
        .eq('transaction_reference', transactionReference)
        .maybeSingle();
      if (error) throw error;
      if (row) {
        return { session: row as SaspaySessionRow, courierId: row.courier_id, source: 'session' };
      }
      const { data: activation, error: actErr } = await admin
        .from('payment_activations')
        .select('courier_id')
        .eq('payment_ref', transactionReference)
        .maybeSingle();
      if (actErr) throw actErr;
      if (activation?.courier_id) {
        return { session: null, courierId: activation.courier_id, source: 'activation' };
      }
    }
    // Sans référence (remboursement notamment) : rapprochement par
    // identifiant de transaction, quand il a été journalisé sur la session.
    if (transactionId) {
      const { data: row, error } = await admin
        .from('saspay_sessions')
        .select(SESSION_COLUMNS)
        .eq('transaction_id', transactionId)
        .maybeSingle();
      if (error) throw error;
      if (row) {
        return { session: row as SaspaySessionRow, courierId: row.courier_id, source: 'session' };
      }
      const { data: activation, error: actErr } = await admin
        .from('payment_activations')
        .select('courier_id')
        .eq('payment_ref', transactionId)
        .maybeSingle();
      if (actErr) throw actErr;
      if (activation?.courier_id) {
        return { session: null, courierId: activation.courier_id, source: 'activation' };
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
      if (row) {
        return { session: row as SaspaySessionRow, courierId: row.courier_id, source: 'session' };
      }
    }
    if (metadata && typeof metadata.courier_id === 'string' && metadata.courier_id) {
      const { data: courier, error } = await admin
        .from('couriers')
        .select('id')
        .eq('id', metadata.courier_id)
        .maybeSingle();
      if (error) throw error;
      if (courier) {
        return { session: null, courierId: metadata.courier_id, source: 'metadata_courier' };
      }
    }
    return { session: null, courierId: '', source: '' };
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
    // Sans référence NI identifiant de transaction, le remboursement est
    // déterministiquement non identifiable : impossible de savoir quel
    // livreur désactiver, ni de garantir l'idempotence. On ne désactive
    // donc RIEN, on journalise « invalid » (+ erreur serveur visible),
    // et on répond 200 SANS retry : SasPay renverrait le même payload
    // sans identifiant, un nouvel essai ne changerait rien.
    // Avec un identifiant seul (sans référence), le rapprochement se
    // fait par transaction_id et le claim reste idempotent.
    const refundKey = transactionReference || transactionId;
    if (!refundKey) {
      await journal('invalid');
      console.error(
        'saspay-webhook: remboursement sans référence ni identifiant, ' +
          'aucune désactivation (non identifiable), pas de retry',
        event,
      );
      return json({
        received: true,
        ignored: 'refund_without_reference',
        retry: false,
      });
    }
    const refundEventId = `refund:${refundKey}`;
    const { data: claim, error: claimError } = await admin.rpc(
      'claim_saspay_event',
      {
        p_event_id: refundEventId,
        p_event: event,
        p_transaction_reference: transactionReference || null,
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
        console.error('saspay-webhook: remboursement sans livreur', refundKey);
        return json({ error: 'Remboursement non rapproché, nouvel essai attendu.' }, 500);
      }
      // Retrait ATOMIQUE et idempotent (rang 16, saspay_apply_refund) :
      // clé d'idempotence + session + abonnement + hors-ligne dans une
      // seule transaction. Un échec/rejeu ne retire jamais deux fois.
      const daysToRemove = refundDaysToRemove(amountNumber);
      const { data: refundResult, error: refundErr } = await admin.rpc(
        'saspay_apply_refund',
        {
          p_refund_key: refundKey,
          p_session_id: session?.session_id ?? null,
          p_courier: courierId,
          p_days: daysToRemove,
        },
      );
      if (refundErr) throw refundErr;
      const refund = (refundResult ?? {}) as {
        applied?: boolean;
        duplicate?: boolean;
        deactivated?: boolean;
      };
      const deactivated = refund.deactivated === true;
      await journal('refunded', {
        sessionId: session?.session_id ?? null,
        courierId,
      });
      await completeEvent(refundEventId, 'processed');
      return json({ received: true, refunded: true, deactivated });
    } catch (err) {
      console.error('saspay-webhook: remboursement échoué', refundKey, err);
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

  // ── 4. Validation métier : montant EXACT 2 000 F, devise XOF ────────────
  // Le montant événement doit égaler le montant session (2 000 F, le
  // seul produit vendu) : ni inférieur, ni supérieur. Refus honnête :
  // aucune activation, journal « invalid », HTTP 200 SANS retry.
  const invalidReason = validateSuccessEvent({
    transactionReference,
    amount: amountNumber,
    currency: currencyUpper,
    type: typeUpper,
    status: statusUpper,
  });
  if (invalidReason) {
    await journal('invalid');
    console.error(
      'saspay-webhook: paiement refusé, aucune activation',
      invalidReason,
      transactionReference || transactionId || '(sans référence)',
      Number.isFinite(amountNumber) ? amountNumber : '(montant illisible)',
      currencyUpper || '(devise absente)',
    );
    return json({
      received: true,
      ignored: 'invalid_subscription_payment',
      reason: invalidReason,
      retry: false,
    });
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
    const { error: cleanupErr } = await admin.rpc('cleanup_saspay_sessions');
    if (cleanupErr) {
      console.error('saspay-webhook: cleanup_saspay_sessions en échec', cleanupErr);
    }

    // ── 6. Résolution session → livreur ─────────────────────────────────────
    // L'activation atomique exige une SESSION : c'est elle que
    // saspay_mark_session_paid marque « paid » en activant. Un livreur
    // nommé par les seules metadata, sans session retrouvée, ne suffit
    // donc pas : on tente la réconciliation, sinon 500 pour retry.
    let { session, courierId, source } = await resolveKnownCourier();
    let transient = false;

    if (!session && source === 'activation') {
      // Référence déjà activée (session purgée depuis, par exemple) :
      // doublon avéré, rien à réactiver. Le bonus parrainage est
      // retenté (idempotent) au cas où un crash l'aurait sauté.
      const { error: bonusErr } = await admin
        .rpc('apply_referral_bonus', { p_referred: courierId });
      if (bonusErr) {
        console.error('saspay-webhook: bonus parrainage non appliqué', transactionReference, bonusErr);
      }
      await journal('processed', { courierId });
      await completeEvent(eventId, 'processed');
      return json({ received: true, activated: false, duplicate: true });
    }

    if (!session) {
      // Un seul scan rotatif pending+expired+cancelled (rang 16) : un
      // paiement signé prouvé active même si la session avait été
      // marquée terminale localement. Avant, deux scans successifs
      // plafonnés à 400 rendaient les sessions anciennes inatteignables.
      const reconciled = await reconcilePendingSession(
        admin, apiBase, saspaySecret, transactionId, transactionReference,
        ['pending', 'expired', 'cancelled'],
      );
      session = reconciled.session;
      transient = reconciled.transient;
      if (session && courierId && session.courier_id !== courierId) {
        // La session payée n'appartient pas au livreur des metadata :
        // incohérence déterministe, aucune activation, pas de retry.
        await journal('invalid', { sessionId: session.session_id, courierId });
        await completeEvent(eventId, 'processed');
        console.error(
          'saspay-webhook: session payée d’un autre livreur que les metadata',
          session.session_id,
          transactionReference,
        );
        return json({
          received: true,
          ignored: 'session_courier_mismatch',
          retry: false,
        });
      }
      if (session) {
        courierId = session.courier_id;
        source = 'session';
      }
    }

    if (!session || !courierId) {
      // Paiement valide mais aucune session rapprochée : 500 pour que
      // SasPay réessaie (session pas encore journalisée, statut pas
      // encore visible, scan borné…). L'événement 'unmatched' est
      // réclamable et visible côté admin via le journal. Aucune
      // activation sans session, jamais de validation manuelle.
      await journal('unmatched', { courierId: courierId || null });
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

    // Cohérence session résolue : montant session = montant événement
    // = 2 000 F, devise session = XOF. La preuve stockée n'est jamais
    // écrasée (le SQL revérifie et refuse tout écart).
    if (
      Number(session.amount) !== SUBSCRIPTION_PRICE_FCFA ||
      (session.currency ?? '').trim().toUpperCase() !== EXPECTED_CURRENCY
    ) {
      await journal('invalid', { sessionId: session.session_id, courierId });
      await completeEvent(eventId, 'processed');
      console.error(
        'saspay-webhook: montant/devise de session incohérents',
        session.session_id, session.amount, session.currency,
      );
      return json({ received: true, ignored: 'session_mismatch', retry: false });
    }
    if (['refunded', 'chargeback', 'reversed'].includes(session.status)) {
      await journal('invalid', { sessionId: session.session_id, courierId });
      await completeEvent(eventId, 'processed');
      console.error(
        'saspay-webhook: session remboursée, aucune activation',
        session.session_id,
      );
      return json({
        received: true,
        ignored: 'session_refunded_no_activation',
        retry: false,
      });
    }
    if (session.status === 'expired' || session.status === 'cancelled') {
      // Session marquée terminale localement : exiger en plus le statut
      // PAID relu chez SasPay, concordant avec l'événement signé.
      const proof = await fetchSessionStatus(
        apiBase, saspaySecret, session.session_id,
      );
      const proofMatches = proof.kind === 'ok' && proof.status === 'PAID' &&
        ((transactionId !== '' && proof.transaction_id === transactionId) ||
          (transactionReference !== '' &&
            proof.transaction_reference === transactionReference));
      if (!proofMatches) {
        await journal('unmatched', {
          sessionId: session.session_id, courierId,
        });
        await completeEvent(eventId, 'unmatched');
        console.error(
          'saspay-webhook: session terminale sans preuve PAID concordante, retry attendu',
          session.session_id,
          proof.kind === 'ok' ? proof.status : proof.kind,
        );
        return json(
          { error: 'Preuve de paiement non confirmée, nouvel essai attendu.' },
          500,
        );
      }
    }

    // ── 7. Marquer payée + activer, atomiquement (une seule RPC SQL) ───────
    // saspay_mark_session_paid : verrou de ligne, session « paid »,
    // activation idempotente par référence, 30 jours pour 2 000 F
    // exacts, gels validation et suspension respectés, plafond
    // d'affichage now + 400 jours avec crédit différé (aucun jour
    // payé perdu). Paiement 100 % automatique.
    const { data: mark, error: markError } = await admin.rpc(
      'saspay_mark_session_paid',
      {
        p_session_id: session.session_id,
        p_transaction_reference: transactionReference,
        p_amount: amountNumber,
        p_currency: currencyUpper,
      },
    );
    if (markError) throw markError;
    const result = (mark ?? {}) as {
      activated?: boolean;
      duplicate?: boolean;
      suspended?: boolean;
      days?: number;
      ends_at?: string | null;
      reason?: string;
    };

    if (result.activated !== true && result.duplicate !== true) {
      const reason = typeof result.reason === 'string' ? result.reason : '';
      // Raisons déterministes : le rejeu du même événement donnerait le
      // même refus ⇒ journal « invalid », claim clos, 200 sans retry,
      // aucune activation. (invalid_amount_or_currency ne devrait pas
      // arriver : montant/devise déjà validés à la section 4.)
      const deterministic = DETERMINISTIC_MARK_REASONS;
      if (deterministic.has(reason)) {
        await journal('invalid', { sessionId: session.session_id, courierId });
        await completeEvent(eventId, 'processed');
        console.error(
          'saspay-webhook: activation refusée par le SQL, aucune activation',
          reason,
          session.session_id,
          transactionReference,
        );
        return json({
          received: true,
          activated: false,
          ignored: reason,
          retry: false,
        });
      }
      // not_found / not_paid_no_activation / raison inconnue : la
      // session vient d'être résolue, c'est transitoire ou anormal ⇒
      // 500 pour retry, événement réclamable.
      await journal('unmatched', { sessionId: session.session_id, courierId });
      await completeEvent(eventId, 'unmatched');
      console.error(
        'saspay-webhook: saspay_mark_session_paid sans activation, retry attendu',
        reason || '(sans raison)',
        session.session_id,
        transactionReference,
      );
      return json(
        { error: 'Activation non confirmée, nouvel essai attendu.' },
        500,
      );
    }

    // ── 8. Traçabilité transaction_id (best-effort) ─────────────────────────
    // La RPC ne reçoit pas l'identifiant de transaction : on le pose à
    // côté, sans jamais remettre en cause l'activation déjà atomique.
    // Il sert au rapprochement d'un éventuel remboursement sans référence.
    if (transactionId && !session.transaction_id) {
      const { error: txErr } = await admin
        .from('saspay_sessions')
        .update({ transaction_id: transactionId })
        .eq('session_id', session.session_id)
        .is('transaction_id', null);
      if (txErr) {
        console.error('saspay-webhook: transaction_id non journalisé', session.session_id, txErr);
      }
    }

    // ── 9. Parrainage : +7 jours au parrain si le filleul a bien payé ───────
    // Idempotent côté SQL : retenté aussi sur doublon, au cas où un
    // crash aurait eu lieu entre activation et bonus.
    const { error: bonusErr } = await admin
      .rpc('apply_referral_bonus', { p_referred: courierId });
    if (bonusErr) {
      console.error('saspay-webhook: bonus parrainage non appliqué', transactionReference, bonusErr);
    }

    await journal('processed', {
      sessionId: session.session_id,
      courierId,
    });
    await completeEvent(eventId, 'processed');

    return json({
      received: true,
      activated: result.activated === true,
      duplicate: result.duplicate === true,
      suspended: result.suspended === true,
      days: typeof result.days === 'number' ? result.days : null,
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

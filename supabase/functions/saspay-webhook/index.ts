// ─── SOUTRAMOTOR — Edge Function « saspay-webhook » ─────────────────────────
// Reçoit les événements SasPay et active AUTOMATIQUEMENT l'abonnement
// du livreur (+30 jours) dès qu'un paiement d'abonnement est confirmé.
//
// ⚠️ DÉPLOIEMENT : cette fonction doit être déployée SANS vérification JWT
//    (SasPay n'envoie pas de JWT Supabase) :
//      supabase functions deploy saspay-webhook --no-verify-jwt
//    Sa sécurité ne repose pas sur un JWT mais sur la SIGNATURE SasPay
//    (doc officielle, page « Webhooks ») :
//      • headers « X-Webhook-Signature » (HMAC-SHA256 hex, minuscules),
//        « X-Webhook-Timestamp » (secondes Unix) et « X-Webhook-Event » ;
//      • message signé = « {timestamp}.{corps brut} », clé = le secret de
//        signature du webhook (SASPAY_WEBHOOK_SECRET, fourni par le
//        tableau de bord SasPay à la création du webhook) ;
//      • DEUX contrôles : âge du timestamp (rejet si écart > 5 minutes,
//        anti-rejeu) PUIS signature recalculée sur le corps BRUT, comparée
//        en temps constant. Toute requête non conforme est rejetée avant
//        le moindre traitement.
//
// ⚠️ Forme de l'événement (doc officielle) : l'enveloppe est
//    { event: 'transaction.success', data: { id, reference, type, status,
//    amount, fee, charged, net_amount, fee_charge_mode, currency, country,
//    network, msisdn } }. Point crucial : data ne contient NI les metadata
//    de la session de checkout NI l'id de la session. Le lien
//    transaction → session → livreur se fait donc par RÉCONCILIATION :
//      1. si data.metadata.courier_id est présent (non documenté, lu par
//         défense), on l'utilise après vérification du montant ;
//      2. sinon, pour chaque session encore « pending » dans
//         saspay_sessions, on interroge GET /checkout-sessions/{id}/status/
//         (l'API revérifie l'état réel côté gateway) et on retient la
//         session PAID dont transaction_id / transaction_reference
//         correspond à la transaction reçue.
//
// Traitement d'un « transaction.success » valide :
//   1. Montant = 2 000 XOF exactement et devise XOF — sinon journalisé
//      « invalid », rien n'est activé.
//   2. Idempotence : la référence de transaction est « réclamée » dans
//      saspay_events (référence UNIQUE, voir migration_saspay.sql). Un
//      événement déjà « processed » n'ajoute JAMAIS 30 jours une deuxième
//      fois ; un événement resté en échec est retraité. Deuxième verrou :
//      la session est marquée « paid » AVANT l'activation ; en cas de
//      renvoi, si elle est déjà « paid » pour cette référence ET que
//      l'abonnement a déjà été validé à/après son paid_at (paiement
//      SasPay), l'activation a déjà eu lieu — on clôt en doublon sans
//      rajouter 30 jours. Sinon, l'activation est (re)faite normalement.
//   3. Activation : même logique que validateSubscription() dans l'app —
//      statut 'actif', fin = max(fin actuelle si encore valide,
//      maintenant) + 30 jours, validated_at = maintenant,
//      payment_method = 'saspay' (le réseau exact reste dans
//      saspay_events.network + le payload brut).
//   4. Parrainage (lot V4) : apply_referral_bonus() (+7 jours au parrain,
//      une seule fois par filleul). Un échec du bonus ne fait JAMAIS
//      échouer le paiement déjà activé.
//   5. Échec / annulation : journalisés, rien n'est activé.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUBSCRIPTION_PRICE_FCFA = 2000;
const EXPECTED_CURRENCY = 'XOF';
const THIRTY_DAYS_MS = 30 * 24 * 3600_000;
const TIMESTAMP_TOLERANCE_S = 300; // 5 minutes (doc SasPay)
const DEFAULT_API_BASE = 'https://api.saspay.me/api/v1';
const RECONCILE_MAX_SESSIONS = 50; // borne le temps de réponse (timeout webhook : 15 s)
const RECONCILE_WINDOW_MS = 30 * 24 * 3600_000;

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

type AdminClient = ReturnType<typeof createClient>;

interface SaspaySessionRow {
  session_id: string;
  courier_id: string;
  status: string;
  transaction_reference: string | null;
  paid_at: string | null;
}

/** Interroge le statut réel d'une session SasPay (filet de réconciliation). */
async function fetchSessionStatus(
  apiBase: string,
  secret: string,
  sessionId: string,
): Promise<{ status?: string; transaction_id?: string | null; transaction_reference?: string | null } | null> {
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

  const journal = async (
    outcome: string,
    extra: { sessionId?: string | null; courierId?: string | null } = {},
  ): Promise<void> => {
    await admin
      .from('saspay_events')
      .insert({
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
      })
      .then(undefined, () => undefined);
  };

  // Test depuis le tableau de bord + événements qui ne nous concernent pas.
  if (event === 'webhook.test') {
    await journal('ignored');
    return json({ received: true, test: true });
  }
  if (event !== 'transaction.success') {
    // transaction.failed / transaction.cancelled / settlement.* / … :
    // journalisés, jamais d'activation.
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
    // Journalisé pour le support, mais 200 : rien à activer, inutile que
    // SasPay réessaie.
    await journal('invalid');
    return json({ received: true, ignored: 'invalid_subscription_payment' });
  }

  // ── 4. Résolution session → livreur ────────────────────────────────────────
  let session: SaspaySessionRow | null = null;
  let courierId = '';

  const metadata = data.metadata;
  if (metadata && typeof metadata.courier_id === 'string' && metadata.courier_id) {
    // Lecture défensive (non documentée) : la metadata de la session
    // ressortirait dans l'événement. On retrouve la session correspondante
    // si elle est identifiable, sinon on fait confiance au courier_id
    // APRÈS le verrou d'idempotence ci-dessous.
    courierId = metadata.courier_id;
    if (typeof metadata.session_id === 'string' && metadata.session_id) {
      const { data: row } = await admin
        .from('saspay_sessions')
        .select('session_id, courier_id, status, transaction_reference, paid_at')
        .eq('session_id', metadata.session_id)
        .maybeSingle();
      if (row) session = row as SaspaySessionRow;
    }
  }

  if (!session) {
    // Réconciliation : sessions encore « pending » des 30 derniers jours.
    const sinceIso = new Date(Date.now() - RECONCILE_WINDOW_MS).toISOString();
    const { data: pendingRows } = await admin
      .from('saspay_sessions')
      .select('session_id, courier_id, status, transaction_reference, paid_at')
      .eq('status', 'pending')
      .gte('created_at', sinceIso)
      .order('created_at', { ascending: false })
      .limit(RECONCILE_MAX_SESSIONS);
    for (const row of (pendingRows ?? []) as SaspaySessionRow[]) {
      const st = await fetchSessionStatus(apiBase, saspaySecret, row.session_id);
      if (!st || st.status !== 'PAID') continue;
      const idMatches = transactionId !== '' && st.transaction_id === transactionId;
      const refMatches =
        transactionReference !== '' && st.transaction_reference === transactionReference;
      if (idMatches || refMatches) {
        session = row;
        break;
      }
    }
    if (session) courierId = session.courier_id;
  }

  if (!courierId) {
    // Paiement valide mais aucun livreur identifiable : journalisé pour
    // traitement manuel par l'admin, 200 (un renvoi ne changerait rien
    // tant que la session n'est pas retrouvée).
    await journal('unmatched');
    console.error('saspay-webhook: transaction sans session correspondante', transactionReference);
    return json({ received: true, ignored: 'unmatched_session' });
  }

  // ── 5. Idempotence : réclamer la référence de transaction ─────────────────
  let claimWasDuplicate = false;
  const { error: claimError } = await admin.from('saspay_events').insert({
    event,
    transaction_id: transactionId || null,
    transaction_reference: transactionReference,
    session_id: session?.session_id ?? null,
    courier_id: courierId,
    amount: amountNumber,
    currency: data.currency,
    network: typeof data.network === 'string' ? data.network : null,
    outcome: 'received',
    raw: payload,
  });
  if (claimError) {
    if (claimError.code === '23505') {
      // Référence déjà connue : déjà traitée → ne rien refaire ;
      // restée en échec → on retente l'activation ci-dessous.
      const { data: existing } = await admin
        .from('saspay_events')
        .select('outcome')
        .eq('transaction_reference', transactionReference)
        .maybeSingle();
      if (existing?.outcome === 'processed') {
        return json({ received: true, duplicate: true });
      }
      // Référence déjà réclamée mais traitement inachevé (incident lors
      // d'une tentative précédente) : on retente, sous le contrôle du
      // verrou « session déjà payée » ci-dessous.
      claimWasDuplicate = true;
    } else {
      // Autre erreur (ex. migration non appliquée) : 500 pour que SasPay
      // réessaie — jamais d'activation sans journal fiable.
      console.error('saspay-webhook: claim impossible', claimError);
      return json({ error: 'Journal de paiement indisponible.' }, 500);
    }
  }

  // En retentative, la session a pu échapper à la résolution de l'étape 4
  // (la réconciliation ne scanne que les sessions « pending », et les
  // metadata peuvent ne porter que le courier_id) : on la retrouve alors
  // directement par la référence de transaction.
  if (claimWasDuplicate && !session) {
    const { data: paidRow } = await admin
      .from('saspay_sessions')
      .select('session_id, courier_id, status, transaction_reference, paid_at')
      .eq('transaction_reference', transactionReference)
      .maybeSingle();
    if (paidRow) session = paidRow as SaspaySessionRow;
  }

  // Deuxième verrou — chemin de RETENTATIVE après un incident : la session
  // est marquée « paid » AVANT l'activation (étape 6). Si elle l'est déjà
  // pour CETTE référence, deux cas :
  //   - l'abonnement du livreur a déjà été validé à/après le paid_at de la
  //     session, en paiement SasPay → l'activation a déjà eu lieu lors de
  //     la tentative précédente : on clôt l'événement en « processed »
  //     SANS rajouter 30 jours une seconde fois ;
  //   - sinon, l'incident a eu lieu avant ou pendant l'activation → on
  //     poursuit le traitement normal (étapes 6 et 7).
  if (session && session.status === 'paid' && session.transaction_reference === transactionReference) {
    let alreadyActivated = false;
    if (session.paid_at) {
      const { data: subRow } = await admin
        .from('subscriptions')
        .select('payment_method, validated_at')
        .eq('courier_id', courierId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      const sub = subRow as { payment_method?: string; validated_at?: string | null } | null;
      alreadyActivated = Boolean(
        sub &&
        sub.payment_method === 'saspay' &&
        sub.validated_at &&
        new Date(sub.validated_at).getTime() >= new Date(session.paid_at).getTime(),
      );
    }
    if (alreadyActivated) {
      await admin
        .from('saspay_events')
        .update({ outcome: 'processed', updated_at: new Date().toISOString() })
        .eq('transaction_reference', transactionReference);
      return json({ received: true, duplicate: true });
    }
  }

  // ── 6. Marquage de la session « paid » AVANT l'activation ─────────────────
  // Si le traitement meurt après cette étape, le renvoi de SasPay
  // retrouvera la session déjà payée et le verrou ci-dessus décidera — à
  // partir de l'état réel de l'abonnement — s'il faut activer ou clore en
  // doublon. (Avant : la session n'était marquée qu'à la toute fin, et un
  // incident entre l'activation et ce marquage pouvait rajouter 30 jours.)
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

  // ── 7. Activation de l'abonnement (+30 jours) ──────────────────────────────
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
          payment_method: 'saspay',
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
        payment_method: 'saspay',
      });
      if (insertError) throw insertError;
    }

    // Comme la validation manuelle par l'admin : un abonnement payé marque
    // aussi le profil livreur comme vérifié (best-effort : voir la note
    // « trigger protect_courier_columns » dans SASPAY_INTEGRATION.md).
    await admin
      .from('couriers')
      .update({ verified: true })
      .eq('id', courierId)
      .then(undefined, () => undefined);
  } catch (err) {
    console.error('saspay-webhook: activation échouée', transactionReference, err);
    await admin
      .from('saspay_events')
      .update({ outcome: 'failed', updated_at: new Date().toISOString() })
      .eq('transaction_reference', transactionReference)
      .then(undefined, () => undefined);
    // 500 → SasPay réessaiera ; la référence étant « failed » (et non
    // « processed »), l'activation sera retentée au prochain essai.
    return json({ error: 'Activation échouée, nouvel essai attendu.' }, 500);
  }

  // ── 8. Parrainage : bonus +7 jours au parrain (idempotent, non bloquant) ───
  await admin
    .rpc('apply_referral_bonus', { p_referred: courierId })
    .then(undefined, (err: unknown) => {
      console.error('saspay-webhook: bonus parrainage non appliqué', transactionReference, err);
    });

  // ── 9. Clôture : événement traité (la session a déjà été marquée « paid »
  //        à l'étape 6, avant l'activation) ───────────────────────────────────
  await admin
    .from('saspay_events')
    .update({ outcome: 'processed', updated_at: new Date().toISOString() })
    .eq('transaction_reference', transactionReference);

  return json({ received: true, activated: true });
});

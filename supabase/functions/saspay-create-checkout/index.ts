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
//     réutilisation. PAID ⇒ activation puis recent_payment ;
//     PENDING ⇒ même URL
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
// Corrections audit final du 14 déc. 2026 (migration rang 14) :
//   • Session pending relue PAID chez SasPay : saspay_mark_session_paid
//     est appelée AVANT toute réponse recent_payment, avec preuve
//     (référence, montant session 2 000 F, devise XOF, montant/devise
//     relus si fournis). Activation confirmée ou doublon => seulement
//     alors recent_payment. Sinon erreur de réconciliation EXPLICITE
//     (status 'reconciliation_error', HTTP 502, ne pas repayer) —
//     jamais un « déjà activé » mensonger.
//   • TOUTES les sessions pending du livreur sont examinées (plus de
//     fenêtre 30 jours ni plafond de 5) et aucune n'est expirée sans
//     statut terminal SasPay vérifié (saspay_mark_session_terminal,
//     trace durable). saspay_expire_stale_pending n'est plus appelée.
//   • Session déjà 'paid' en base mais non activée (webhook manqué) :
//     marquée/activée ici aussi, avant tout nouveau checkout.
//   • Verrou « creating » atomique en base via saspay_claim_checkout
//     (index unique partiel) + saspay_release_checkout_claim.
//
// (Historique : l'expiration locale des pending périmées des
// corrections finales est SUPPRIMÉE par l'audit final ci-dessus —
// aucune session payable n'expire sans statut SasPay vérifié.)
// Insertion pending refusée par l'index unique (23505, session créée
// en parallèle) => already_pending, pas une erreur générique.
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
// L'activation normale se fait par le webhook signé ; ici, seule la
// réconciliation d'un paiement DÉJÀ prouvé chez SasPay (statut PAID
// relu par l'API) peut activer, via la même RPC atomique. Jamais sur
// le simple retour du navigateur.
// verify_jwt = true (supabase/config.toml) + JWT relu ici via getUser.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import {
  decidePendingAction,
  isValidCheckoutUrl as isValidCheckoutUrlLogic,
  validatePaidProof,
  type PendingOutcome,
} from './logic.ts';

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

// Verrou mémoire par livreur (même isolate).
const inFlight = new Set<string>();

// deno-lint-ignore no-explicit-any
type AdminClient = any;

function isValidCheckoutUrl(raw: unknown): raw is string {
  const extra = (Deno.env.get('SASPAY_CHECKOUT_HOSTS') ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return isValidCheckoutUrlLogic(raw, extra);
}

/**
 * Statut réel d'une session chez SasPay, avec la preuve disponible
 * (référence/id de transaction, montant/devise si l'API les fournit).
 * Retourne null si le statut est inconnu (réseau, timeout, 5xx…) —
 * dans le doute, l'appelant ne crée AUCUNE nouvelle session payable
 * et n'expire rien.
 */
interface SaspaySessionStatus {
  status: string;
  transactionReference: string | null;
  transactionId: string | null;
  amount: number | null;
  currency: string | null;
}

async function fetchSaspaySessionStatus(
  apiBase: string,
  secret: string,
  sessionId: string,
): Promise<SaspaySessionStatus | null> {
  try {
    const res = await fetch(
      `${apiBase}/checkout-sessions/${encodeURIComponent(sessionId)}/status/`,
      {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (res.status === 404) {
      return {
        status: 'NOT_FOUND',
        transactionReference: null,
        transactionId: null,
        amount: null,
        currency: null,
      };
    }
    if (!res.ok) return null;
    const envelope = (await res.json().catch(() => null)) as {
      data?: {
        status?: string;
        transaction_id?: string | null;
        transaction_reference?: string | null;
        amount?: string | number | null;
        currency?: string | null;
      };
    } | null;
    const status = envelope?.data?.status;
    if (typeof status !== 'string' || !status.trim()) return null;
    const rawAmount = envelope?.data?.amount;
    const amount = typeof rawAmount === 'number'
      ? rawAmount
      : typeof rawAmount === 'string' && rawAmount.trim() !== ''
        ? Number(rawAmount)
        : null;
    return {
      status: status.trim().toUpperCase(),
      transactionReference: envelope?.data?.transaction_reference ?? null,
      transactionId: envelope?.data?.transaction_id ?? null,
      amount: amount !== null && Number.isFinite(amount) ? amount : null,
      currency: envelope?.data?.currency ?? null,
    };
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
  const reconciliationError = () => {
    const message =
      'Ton paiement est bien reçu chez SasPay, mais son activation ' +
      'n’est pas encore confirmée de notre côté. Ne paie surtout pas ' +
      'une deuxième fois : réessaie dans quelques minutes, et si ton ' +
      'abonnement ne s’affiche toujours pas, contacte l’administration ' +
      'SOUTRAMOTOR avec ta référence de paiement.';
    return json(req, {
      status: 'reconciliation_error',
      code: 'reconciliation_error',
      message,
      error: message,
    }, 502);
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

    // ── Examen de TOUTES les sessions pending + paid non activées ──────────
    // Aucune fenêtre de temps, aucun plafond d'examen, aucune expiration
    // sans statut terminal SasPay vérifié. PAID prouvé =>
    // saspay_mark_session_paid AVANT recent_payment.
    const outcomes: PendingOutcome[] = [];

    const markPaidAndBonus = async (
      sessionId: string,
      reference: string,
    ): Promise<boolean> => {
      const { data: mark, error: markErr } = await admin.rpc(
        'saspay_mark_session_paid',
        {
          p_session_id: sessionId,
          p_transaction_reference: reference,
          p_amount: SUBSCRIPTION_PRICE_FCFA,
          p_currency: SASPAY_CURRENCY,
        },
      );
      if (markErr) {
        console.error(
          'saspay-create-checkout: saspay_mark_session_paid en échec',
          sessionId, markErr,
        );
        return false;
      }
      const result = (mark ?? {}) as {
        activated?: boolean;
        duplicate?: boolean;
        reason?: string;
      };
      if (result.activated !== true && result.duplicate !== true) {
        console.error(
          'saspay-create-checkout: activation non confirmée',
          sessionId, result.reason ?? '(sans raison)',
        );
        return false;
      }
      await admin
        .rpc('apply_referral_bonus', { p_referred: user.id })
        .then(undefined, (err: unknown) => {
          console.error(
            'saspay-create-checkout: bonus parrainage non appliqué', err,
          );
        });
      return true;
    };

    const { data: pendingRows, error: pendingErr } = await admin
      .from('saspay_sessions')
      .select('session_id, checkout_url, amount, currency, created_at')
      .eq('courier_id', user.id)
      .eq('status', 'pending')
      .order('created_at', { ascending: true });
    if (pendingErr || !Array.isArray(pendingRows)) {
      console.error(
        'saspay-create-checkout: sessions pending illisibles', pendingErr,
      );
      return unavailable();
    }
    for (const pending of pendingRows) {
      const proof = await fetchSaspaySessionStatus(
        apiBase, saspaySecret, pending.session_id,
      );
      if (proof === null) {
        outcomes.push({ kind: 'unknown' });
        continue;
      }
      if (proof.status === 'PAID') {
        const validated = validatePaidProof(
          {
            amount: typeof pending.amount === 'number'
              ? pending.amount
              : Number(pending.amount),
            currency: pending.currency,
          },
          {
            status: proof.status,
            transactionReference: proof.transactionReference,
            amount: proof.amount,
            currency: proof.currency,
          },
        );
        if (!validated.ok) {
          console.error(
            'saspay-create-checkout: preuve PAID incomplète',
            pending.session_id, validated.reason,
          );
          outcomes.push({ kind: 'reconciliation_error' });
          continue;
        }
        const marked = await markPaidAndBonus(
          pending.session_id, validated.reference,
        );
        outcomes.push({
          kind: marked ? 'paid_marked' : 'reconciliation_error',
        });
        continue;
      }
      if (proof.status === 'PENDING') {
        outcomes.push(isValidCheckoutUrl(pending.checkout_url)
          ? {
            kind: 'pending_reusable',
            sessionId: pending.session_id,
            checkoutUrl: pending.checkout_url,
          }
          : { kind: 'pending_unusable' });
        continue;
      }
      if (
        proof.status === 'FAILED' || proof.status === 'EXPIRED' ||
        proof.status === 'CANCELLED' || proof.status === 'NOT_FOUND'
      ) {
        const { data: term, error: termErr } = await admin.rpc(
          'saspay_mark_session_terminal',
          {
            p_session_id: pending.session_id,
            p_saspay_status: proof.status,
            p_source: 'checkout_status_check',
          },
        );
        const termResult = (term ?? {}) as {
          marked?: boolean;
          duplicate?: boolean;
        };
        if (termErr || (termResult.marked !== true &&
            termResult.duplicate !== true)) {
          console.error(
            'saspay-create-checkout: session terminale non marquée',
            pending.session_id, proof.status, termErr, term,
          );
          outcomes.push({ kind: 'unknown' });
        } else {
          outcomes.push({ kind: 'terminal_marked' });
        }
        continue;
      }
      // REFUNDED / CHARGEBACK / statut inattendu : doute, pas de création.
      console.error(
        'saspay-create-checkout: statut SasPay inattendu',
        pending.session_id, proof.status,
      );
      outcomes.push({ kind: 'unknown' });
    }

    // Sessions déjà 'paid' en base mais jamais activées (webhook manqué) :
    // les activer ici plutôt que de vendre un deuxième abonnement.
    const { data: paidRows, error: paidRowsErr } = await admin
      .from('saspay_sessions')
      .select('session_id, transaction_reference, transaction_id, amount, currency')
      .eq('courier_id', user.id)
      .eq('status', 'paid')
      .order('paid_at', { ascending: false, nullsFirst: false });
    if (paidRowsErr || !Array.isArray(paidRows)) {
      console.error(
        'saspay-create-checkout: sessions paid illisibles', paidRowsErr,
      );
      return unavailable();
    }
    if (paidRows.length > 0) {
      const refs = paidRows
        .flatMap((row) => [row.transaction_reference, row.transaction_id,
          row.session_id])
        .filter((ref) => typeof ref === 'string' && ref.trim() !== '');
      const { data: activations, error: actErr } = await admin
        .from('payment_activations')
        .select('payment_ref')
        .eq('courier_id', user.id)
        .in('payment_ref', refs);
      if (actErr || !Array.isArray(activations)) {
        console.error(
          'saspay-create-checkout: activations illisibles', actErr,
        );
        return unavailable();
      }
      const activatedRefs = new Set(
        activations.map((row) => row.payment_ref),
      );
      for (const paid of paidRows) {
        const knownRefs = [paid.transaction_reference, paid.transaction_id,
          paid.session_id]
          .filter((ref) => typeof ref === 'string' && ref.trim() !== '');
        if (knownRefs.some((ref) => activatedRefs.has(ref))) continue;
        const reference = (paid.transaction_reference ?? '').trim();
        if (!reference ||
            Number(paid.amount) !== SUBSCRIPTION_PRICE_FCFA ||
            (paid.currency ?? '').trim().toUpperCase() !== SASPAY_CURRENCY) {
          console.error(
            'saspay-create-checkout: session paid sans preuve complète',
            paid.session_id,
          );
          outcomes.push({ kind: 'reconciliation_error' });
          continue;
        }
        const marked = await markPaidAndBonus(paid.session_id, reference);
        outcomes.push({
          kind: marked ? 'paid_marked' : 'reconciliation_error',
        });
      }
    }

    const decision = decidePendingAction(outcomes);
    if (decision.action === 'reconciliation_error') {
      return reconciliationError();
    }
    if (decision.action === 'already_pending') return alreadyPending();
    if (decision.action === 'recent_payment') return recentPayment();
    if (decision.action === 'reuse' &&
        decision.reuse?.kind === 'pending_reusable') {
      return json(req, {
        status: 'checkout_reused',
        checkout_url: decision.reuse.checkoutUrl,
        session_id: decision.reuse.sessionId,
        reused: true,
        suspended: false,
      });
    }

    // ── Anti double-paiement : activation récente (< 10 min) ───────────────
    // À ce stade, toute session payée connue a été activée ou a produit
    // une erreur de réconciliation : recent_payment dit vrai.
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
      console.error(
        'saspay-create-checkout: garde activation illisible', activationErr,
      );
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
      console.error(
        'saspay-create-checkout: garde abonnement illisible', subErr,
      );
      return unavailable();
    }
    if (recentSub) return recentPayment();

    // ── Verrou checkout atomique en base (tous isolates) ───────────────────
    const { data: claimData, error: claimErr } = await admin.rpc(
      'saspay_claim_checkout',
      { p_courier: user.id },
    );
    if (claimErr || !claimData || typeof claimData !== 'object') {
      console.error(
        'saspay-create-checkout: saspay_claim_checkout en échec', claimErr,
      );
      return unavailable();
    }
    const claim = claimData as {
      claimed?: boolean;
      lock_id?: string;
      reason?: string;
    };
    if (claim.claimed !== true || !claim.lock_id) {
      // creating_in_progress ou pending apparue en parallèle.
      return alreadyPending();
    }
    lockSessionId = claim.lock_id;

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
      .order('created_at', { ascending: true })
      .order('session_id', { ascending: true });
    if (rivalsErr || !Array.isArray(rivals) || rivals.length === 0) {
      console.error('saspay-create-checkout: contrôle concurrence impossible', rivalsErr);
      return alreadyPending();
    }
    const winner = rivals[0];
    if (winner.session_id !== sessionData.id) {
      await admin.rpc('saspay_mark_session_terminal', {
        p_session_id: sessionData.id,
        p_saspay_status: 'CANCELLED',
        p_source: 'checkout_duplicate_never_delivered',
      }).then(undefined, () => undefined);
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
      await admin.rpc('saspay_release_checkout_claim', {
        p_lock_id: lockSessionId,
      }).then(undefined, () => undefined);
    }
  }
});

// ─── SOUTRAMOTOR — Edge Function « send-push » ────────────────────────────
// Envoie les notifications de la file push_notifications (rang 20) via
// Firebase Cloud Messaging HTTP v1 (gratuit). Déclencheurs SQL : offre de
// dispatch → livreur ; changement de statut → client. Cette fonction ne
// fait QUE vider la file : elle ne crée ni course, ni offre, ni paiement.
//
// Déclenchement, deux voies :
//   1. App connectée (JWT, verify_jwt = true) avec { delivery_id } : le
//      client qui vient de créer sa demande, le livreur qui refuse/avance
//      une course. Périmètre vérifié serveur : l'appelant doit être le
//      client, le livreur assigné, un livreur offert, ou l'admin de CETTE
//      course. Claim limité à cette course.
//   2. Serveur (webhook base de données Supabase sur push_notifications
//      ou cron) avec l'en-tête x-push-secret = secret PUSH_DISPATCH_SECRET :
//      claim global. C'est la voie qui réveille les téléphones quand
//      aucune app n'est ouverte (vagues suivantes du dispatch).
//
// Secrets (jamais dans le frontend, jamais inventés) :
//   FCM_SERVICE_ACCOUNT_JSON : JSON du compte de service Firebase
//     (Console Firebase → Paramètres → Comptes de service → Générer une
//     clé privée). Sans lui : HTTP 503 { configured:false }, la file
//     n'est PAS réclamée, rien n'est annoncé comme envoyé.
//   PUSH_DISPATCH_SECRET : chaîne aléatoire longue choisie par Marc,
//     recopiée dans l'en-tête du webhook base de données.
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY : fournis par la plateforme.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import {
  base64UrlEncode,
  buildFcmMessage,
  classifyFcmResponse,
  isStaleOffer,
  parseServiceAccount,
  pemToPkcs8,
  type PushNotificationRow,
  type ServiceAccount,
} from './logic.ts';

const ALLOWED_ORIGINS = new Set([
  'https://www.soutramotor.com',
  'https://soutramotor.com',
  'https://soutramotor.ai.studio',
]);

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '';
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers':
      'authorization, x-client-info, apikey, content-type, x-push-secret',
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

// deno-lint-ignore no-explicit-any
type AdminClient = any;

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Jeton OAuth2 Google mis en cache dans l'isolate (durée ~1 h).
let oauthCache: { token: string; expiresAt: number } | null = null;

async function googleAccessToken(sa: ServiceAccount): Promise<string> {
  if (oauthCache && oauthCache.expiresAt > Date.now() + 60_000) {
    return oauthCache.token;
  }
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const header = base64UrlEncode(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = base64UrlEncode(enc.encode(JSON.stringify({
    iss: sa.clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })));
  const unsigned = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    'pkcs8', pemToPkcs8(sa.privateKeyPem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5', key, enc.encode(unsigned));
  const assertion = `${unsigned}.${base64UrlEncode(new Uint8Array(signature))}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`oauth_${res.status}`);
  const body = await res.json() as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new Error('oauth_no_token');
  oauthCache = {
    token: body.access_token,
    expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
  };
  return body.access_token;
}

async function sendOne(
  admin: AdminClient,
  sa: ServiceAccount,
  accessToken: string,
  notif: PushNotificationRow,
): Promise<'sent' | 'skipped' | 'retry' | 'failed'> {
  const complete = (outcome: string, error?: string) =>
    admin.rpc('complete_push_notification',
      { p_id: notif.id, p_outcome: outcome, p_error: error ?? null });
  if (isStaleOffer(notif, Date.now())) {
    await complete('skipped', 'stale_offer');
    return 'skipped';
  }
  const { data: tokens, error: tokErr } = await admin
    .from('device_push_tokens')
    .select('token, platform')
    .eq('user_id', notif.recipient_user_id)
    .eq('enabled', true);
  if (tokErr) {
    await complete('retry', 'tokens_query_failed');
    return 'retry';
  }
  if (!tokens?.length) {
    // Aucun appareil enregistré : tracé honnêtement, pas d'envoi fictif.
    await complete('skipped', 'no_device_token');
    return 'skipped';
  }
  let anySent = false;
  let anyRetry = false;
  let allInvalid = true;
  for (const t of tokens as { token: string; platform: string }[]) {
    let outcome: ReturnType<typeof classifyFcmResponse>;
    let errText = '';
    try {
      const res = await fetch(
        `https://fcm.googleapis.com/v1/projects/${sa.projectId}/messages:send`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(buildFcmMessage(t.token, t.platform, notif)),
          signal: AbortSignal.timeout(10_000),
        });
      errText = res.ok ? '' : (await res.text().catch(() => '')).slice(0, 300);
      outcome = classifyFcmResponse(res.status, errText);
    } catch {
      outcome = 'retry';
      errText = 'network';
    }
    await admin.rpc('report_push_token_result', {
      p_token: t.token,
      p_ok: outcome === 'sent',
      p_invalid: outcome === 'invalid_token',
      p_error: outcome === 'sent' ? null : `${outcome}:${errText}`.slice(0, 500),
    });
    if (outcome === 'sent') { anySent = true; allInvalid = false; }
    else if (outcome === 'retry') { anyRetry = true; allInvalid = false; }
    else if (outcome === 'failed') { allInvalid = false; }
  }
  if (anySent) { await complete('sent'); return 'sent'; }
  if (anyRetry) { await complete('retry', 'fcm_transient'); return 'retry'; }
  if (allInvalid) { await complete('skipped', 'invalid_tokens'); return 'skipped'; }
  await complete('failed', 'fcm_failed');
  return 'failed';
}

let lastPurgeAt = 0;

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) });
  if (req.method !== 'POST') return json(req, { error: 'Méthode non autorisée.' }, 405);

  const sa = parseServiceAccount(Deno.env.get('FCM_SERVICE_ACCOUNT_JSON') ?? Deno.env.get('FIREBASE_SERVICE_ACCOUNT'));
  if (!sa) {
    // Pas de configuration Firebase : on ne réclame rien, on le dit.
    return json(req, { configured: false, sent: 0, skipped: 0, retry: 0 }, 503);
  }
  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!supabaseUrl || !serviceKey) {
    return json(req, { configured: false, sent: 0 }, 503);
  }
  const admin: AdminClient = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Corps borné, JSON objet uniquement.
  let deliveryId: string | null = null;
  const raw = await req.text().catch(() => '');
  if (raw.length > 4096) return json(req, { error: 'Corps trop grand.' }, 413);
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          && typeof parsed.delivery_id === 'string'
          && /^[0-9a-f-]{36}$/i.test(parsed.delivery_id)) {
        deliveryId = parsed.delivery_id;
      }
    } catch { /* corps ignoré : périmètre décidé par l'authentification */ }
  }

  // Voie serveur : secret partagé (webhook base de données / cron).
  const dispatchSecret = Deno.env.get('PUSH_DISPATCH_SECRET') ?? '';
  const providedSecret = req.headers.get('x-push-secret') ?? '';
  const serverCall = dispatchSecret.length >= 24
    && timingSafeEqual(providedSecret, dispatchSecret);

  if (!serverCall) {
    // Voie app : JWT obligatoire + course précise + lien réel avec elle.
    const authHeader = req.headers.get('Authorization') ?? '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '');
    if (!jwt) return json(req, { error: 'Non authentifié.' }, 401);
    const { data: userData, error: userErr } = await admin.auth.getUser(jwt);
    const uid = userData?.user?.id as string | undefined;
    if (userErr || !uid) return json(req, { error: 'Session invalide.' }, 401);
    if (!deliveryId) {
      return json(req, { error: 'delivery_id requis.' }, 400);
    }
    const { data: delivery } = await admin
      .from('deliveries')
      .select('id, client_id, courier_id')
      .eq('id', deliveryId)
      .maybeSingle();
    if (!delivery) return json(req, { error: 'Course introuvable.' }, 404);
    let related = delivery.client_id === uid || delivery.courier_id === uid;
    if (!related) {
      const { data: offer } = await admin
        .from('delivery_offers')
        .select('id')
        .eq('delivery_id', deliveryId)
        .eq('courier_id', uid)
        .maybeSingle();
      related = Boolean(offer);
    }
    if (!related) {
      const { data: profile } = await admin
        .from('profiles').select('is_admin').eq('id', uid).maybeSingle();
      related = profile?.is_admin === true;
    }
    if (!related) return json(req, { error: 'Course non liée à ce compte.' }, 403);
  }

  let accessToken: string;
  try {
    accessToken = await googleAccessToken(sa);
  } catch {
    return json(req, { configured: true, sent: 0, error: 'oauth_failed' }, 502);
  }

  const { data: batch, error: claimErr } = await admin.rpc('claim_push_batch', {
    p_limit: serverCall ? 100 : 50,
    p_delivery: serverCall ? deliveryId : deliveryId,
  });
  if (claimErr) return json(req, { configured: true, sent: 0, error: 'claim_failed' }, 502);

  const counts = { sent: 0, skipped: 0, retry: 0, failed: 0 };
  for (const notif of (batch ?? []) as PushNotificationRow[]) {
    const outcome = await sendOne(admin, sa, accessToken, notif);
    counts[outcome] += 1;
  }

  if (Date.now() - lastPurgeAt > 3_600_000) {
    lastPurgeAt = Date.now();
    await admin.rpc('purge_push_notifications').catch(() => null);
  }
  return json(req, { configured: true, claimed: (batch ?? []).length, ...counts });
});

// ─── SOUTRAMOTOR — Edge Function « password-reset » (rang 21) ──────────────
// Mot de passe oublié RÉEL pour comptes téléphone (e-mail Auth synthétique
// phone…@soutramotor.app, inaccessible) : si le couple numéro + e-mail de
// récupération enregistré correspond, on génère le lien de récupération
// Supabase Auth (admin.generateLink, type recovery, redirection site
// officiel) et on l'envoie à l'e-mail de récupération via Brevo (gratuit,
// 300 e-mails/jour) — secrets BREVO_API_KEY + RESET_EMAIL_FROM dans les
// secrets Supabase, JAMAIS dans le code/frontend/GitHub.
// Sans ces secrets : 503 {configured:false}, aucun faux envoi promis.
// Réponse TOUJOURS générique (anti-énumération) quand configuré.
// Rate-limit durable rang 21 : 3/numéro/h, 10/IP/h (empreintes SHA-256).
// verify_jwt=false (utilisateur déconnecté) ; CORS soutramotor.com + ai.studio.
// Ne touche à aucun paiement.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { GENERIC_MESSAGE, clientIpFromHeaders, normalizeCiPhone, validRecoveryEmail } from './logic.ts';

const ALLOWED = new Set([
  'https://www.soutramotor.com', 'https://soutramotor.com',
  'https://soutramotor.ai.studio',
]);
function cors(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? '';
  return {
    'Access-Control-Allow-Origin': ALLOWED.has(origin) ? origin : 'https://www.soutramotor.com',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
}
async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req: Request) => {
  const headers = { ...cors(req), 'Content-Type': 'application/json' };
  if (req.method === 'OPTIONS') return new Response('ok', { headers });
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'method' }), { status: 405, headers });
  }
  const generic = () => new Response(
    JSON.stringify({ ok: true, message: GENERIC_MESSAGE }), { status: 200, headers });

  const brevoKey = Deno.env.get('BREVO_API_KEY');
  const fromEmail = Deno.env.get('RESET_EMAIL_FROM');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!brevoKey || !fromEmail || !supabaseUrl || !serviceKey) {
    return new Response(JSON.stringify({ ok: false, configured: false }),
      { status: 503, headers });
  }

  let body: Record<string, unknown>;
  try {
    const text = await req.text();
    if (text.length > 4096) return generic();
    body = JSON.parse(text);
  } catch { return generic(); }

  const national = normalizeCiPhone(body.phone);
  const email = validRecoveryEmail(body.recoveryEmail);
  if (!national || !email) return generic();

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const ip = clientIpFromHeaders((n) => req.headers.get(n));
  const { data: allowed, error: rlError } = await admin.rpc(
    'password_reset_rate_limit_hit',
    { p_phone_hash: await sha256('phone:' + national), p_ip_hash: await sha256('ip:' + ip) },
  );
  if (rlError || allowed !== true) return generic();

  // Le profil doit exister avec CE numéro et CET e-mail de récupération.
  const { data: profile } = await admin.from('profiles')
    .select('id')
    .in('phone', [national, '+225' + national, '225' + national])
    .eq('recovery_email', email)
    .maybeSingle();
  if (!profile) return generic();

  const { data: link, error: linkError } = await admin.auth.admin.generateLink({
    type: 'recovery',
    email: `phone${national}@soutramotor.app`,
    options: { redirectTo: 'https://www.soutramotor.com/' },
  });
  const actionLink = link?.properties?.action_link;
  if (linkError || !actionLink) {
    console.error('password-reset generateLink échec', linkError?.message);
    return generic();
  }

  const send = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': brevoKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sender: { name: 'SOUTRAMOTOR', email: fromEmail },
      to: [{ email }],
      subject: 'SOUTRAMOTOR — Réinitialise ton mot de passe',
      textContent:
        'Bonjour,\n\nTu as demandé à réinitialiser ton mot de passe SOUTRAMOTOR.\n' +
        'Clique sur ce lien (il expire vite, usage unique) :\n' + actionLink +
        '\n\nSi tu n’es pas à l’origine de cette demande, ignore cet e-mail : ' +
        'ton mot de passe ne changera pas.\nNe communique jamais ton mot de passe, même au support.\n\nSOUTRAMOTOR',
    }),
  }).catch(() => null);
  if (!send || !send.ok) console.error('password-reset envoi e-mail échec', send?.status);
  return generic();
});

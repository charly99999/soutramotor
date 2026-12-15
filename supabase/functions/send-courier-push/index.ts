import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = { "Content-Type": "application/json" };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

function base64Url(value: Uint8Array | string): string {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function firebaseAccessToken(serviceAccount: {
  client_email: string; private_key: string; token_uri?: string;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(JSON.stringify({
    iss: serviceAccount.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: serviceAccount.token_uri || "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = header + "." + claim;
  const pem = serviceAccount.private_key.replace(/\\n/g, "\n");
  const der = Uint8Array.from(atob(pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "")), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  const assertion = unsigned + "." + base64Url(signature);
  const response = await fetch(serviceAccount.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) throw new Error("Firebase OAuth a refusé le jeton de service.");
  return data.access_token as string;
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const firebaseJson = Deno.env.get("FIREBASE_SERVICE_ACCOUNT");
  if (!supabaseUrl || !serviceRoleKey || !firebaseJson) {
    return json({ error: "Configuration serveur des notifications incomplète." }, 503);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: expectedSecret, error: secretError } = await admin.rpc("get_fcm_webhook_secret");
  if (secretError || typeof expectedSecret !== "string" || !expectedSecret) {
    return json({ error: "Authentification interne indisponible." }, 503);
  }
  const suppliedSecret = request.headers.get("x-soutra-hook-secret") ?? "";
  if (suppliedSecret.length !== expectedSecret.length) return json({ error: "Non autorisé." }, 401);
  let diff = 0;
  for (let i = 0; i < expectedSecret.length; i++) diff |= expectedSecret.charCodeAt(i) ^ suppliedSecret.charCodeAt(i);
  if (diff !== 0) return json({ error: "Non autorisé." }, 401);

  let body: { offer_id?: string; health_check?: boolean };
  try { body = await request.json(); } catch { return json({ error: "Corps JSON invalide." }, 400); }

  // Diagnostic privé (même secret interne que le trigger) : vérifie le
  // compte de service et l'obtention d'un jeton OAuth sans envoyer de push.
  if (body.health_check === true) {
    let account: { project_id: string; client_email: string; private_key: string; token_uri?: string };
    try { account = JSON.parse(firebaseJson); }
    catch { return json({ error: "Secret Firebase mal formé." }, 503); }
    if (account.project_id !== "soutramotor") return json({ error: "Projet Firebase incorrect." }, 503);
    try {
      await firebaseAccessToken(account);
      return json({ ready: true, firebase_project: account.project_id });
    } catch {
      return json({ error: "La clé de service Firebase est refusée par Google." }, 502);
    }
  }

  const offerId = body.offer_id ?? "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(offerId)) {
    return json({ error: "Identifiant d’offre invalide." }, 400);
  }

  const { data: offer, error: offerError } = await admin
    .from("delivery_offers")
    .select("id,courier_id,status,expires_at,push_sent_at")
    .eq("id", offerId)
    .maybeSingle();
  if (offerError) return json({ error: "Lecture de l’offre impossible." }, 500);
  if (!offer || offer.status !== "offered" || new Date(offer.expires_at).getTime() <= Date.now()) {
    return json({ ignored: true, reason: "offre absente ou expirée" });
  }

  const [{ data: courier, error: courierError }, { data: profile, error: profileError }] = await Promise.all([
    admin.from("couriers").select("id,online,verified,suspended").eq("id", offer.courier_id).maybeSingle(),
    admin.from("profiles").select("id,role").eq("id", offer.courier_id).maybeSingle(),
  ]);
  if (courierError || profileError) return json({ error: "Vérification du livreur impossible." }, 500);
  if (!courier || !profile || profile.role !== "courier" || !courier.online || !courier.verified || courier.suspended) {
    return json({ ignored: true, reason: "livreur non éligible" });
  }

  const { data: devices, error: devicesError } = await admin
    .from("device_push_tokens")
    .select("token")
    .eq("user_id", offer.courier_id)
    .eq("platform", "android");
  if (devicesError) return json({ error: "Lecture des appareils impossible." }, 500);
  // Ne marque pas l’offre comme traitée si le livreur n’a pas encore
  // enregistré son téléphone : le trigger des jetons relancera l’envoi.
  if (!devices?.length) return json({ sent: 0, reason: "aucun appareil enregistré" });

  // Claim atomique : un même événement de dispatch ne déclenche jamais
  // plusieurs notifications, même si le webhook est rejoué.
  const nowIso = new Date().toISOString();
  const { data: claimed, error: claimError } = await admin
    .from("delivery_offers")
    .update({ push_sent_at: nowIso })
    .eq("id", offerId)
    .eq("status", "offered")
    .is("push_sent_at", null)
    .gt("expires_at", nowIso)
    .select("id")
    .maybeSingle();
  if (claimError) return json({ error: "Réservation de l’envoi impossible." }, 500);
  if (!claimed) return json({ ignored: true, reason: "notification déjà traitée ou offre expirée" });

  let serviceAccount: { project_id: string; client_email: string; private_key: string; token_uri?: string };
  try { serviceAccount = JSON.parse(firebaseJson); } catch { return json({ error: "Secret Firebase mal formé." }, 503); }
  if (serviceAccount.project_id !== "soutramotor") return json({ error: "Le projet Firebase configuré ne correspond pas à SOUTRAMOTOR." }, 503);

  let accessToken: string;
  try { accessToken = await firebaseAccessToken(serviceAccount); }
  catch { return json({ error: "Authentification Firebase impossible." }, 502); }

  const secondsLeft = Math.max(1, Math.min(30, Math.floor((new Date(offer.expires_at).getTime() - Date.now()) / 1000)));
  let sent = 0;
  let removed = 0;
  for (const device of devices) {
    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${serviceAccount.project_id}/messages:send`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({
          message: {
            token: device.token,
            notification: {
              title: "🏍️ Nouvelle demande de livraison",
              body: "Une course vous est proposée. Ouvrez SOUTRAMOTOR pour la consulter.",
            },
            data: { type: "delivery_offer", offer_id: offerId },
            android: {
              priority: "HIGH",
              ttl: `${secondsLeft}s`,
              notification: { channel_id: "soutramotor_offers", priority: "PRIORITY_MAX", sound: "default" },
            },
          },
        }),
      },
    );
    if (response.ok) { sent++; continue; }
    const errorBody = await response.json().catch(() => ({}));
    if (response.status === 404 || errorBody?.error?.details?.some?.((item: { errorCode?: string }) => item.errorCode === "UNREGISTERED")) {
      await admin.from("device_push_tokens").delete().eq("token", device.token);
      removed++;
    }
  }
  return json({ sent, removed, offer_id: offerId });
});

import { importPKCS8, SignJWT } from "npm:jose@5.9.6";
import webpush from "npm:web-push@3.6.7";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SR = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function sb(path: string, init: RequestInit = {}) {
  const r = await fetch(SB_URL + path, { ...init, headers: { apikey: SR, Authorization: "Bearer " + SR, "Content-Type": "application/json", ...(init.headers || {}) } });
  const t = await r.text();
  let d: any = null; try { d = t ? JSON.parse(t) : null; } catch { d = t; }
  return { ok: r.ok, status: r.status, data: d };
}

async function getSetting(key: string): Promise<string | null> {
  const r = await sb("/rest/v1/app_settings?key=eq." + key + "&select=value");
  return r.ok && Array.isArray(r.data) && r.data[0] ? (r.data[0] as any).value : null;
}

async function setSetting(key: string, value: string) {
  await sb("/rest/v1/app_settings?on_conflict=key", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify([{ key, value }])
  });
}

async function vapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  // La cle privee VAPID vit dans le secret serveur VAPID_KEYS ou, a defaut,
  // dans le coffre chiffre Supabase Vault. Plus aucune copie dans app_settings.
  let raw: string | null = Deno.env.get("VAPID_KEYS") ?? null;
  if (!raw) {
    const r = await sb("/rest/v1/rpc/get_server_secret", {
      method: "POST",
      body: JSON.stringify({ p_name: "soutramotor_vapid_keys" })
    });
    if (r.ok && typeof r.data === "string" && r.data) raw = r.data;
  }
  if (!raw) throw new Error("vapid_keys_missing");
  try {
    const k = JSON.parse(raw);
    if (k?.publicKey && k?.privateKey) return k;
  } catch { /* traite plus bas */ }
  throw new Error("vapid_keys_invalid");
}

let cache: { token: string; exp: number } | null = null;

async function googleToken(): Promise<string> {
  if (cache && cache.exp - 90 > Math.floor(Date.now() / 1000)) return cache.token;
  const raw = (Deno.env.get("FCM_SERVICE_ACCOUNT_JSON") ?? await getSetting("fcm_service_account"));
  if (!raw) throw new Error("service_account_missing");
  const sa = JSON.parse(raw);
  const pk = String(sa.private_key).replace(/\\n/g, "\n");
  const key = await importPKCS8(pk, "RS256");
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/firebase.messaging" })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(sa.client_email).setAudience("https://oauth2.googleapis.com/token")
    .setIssuedAt(now).setExpirationTime(now + 3600).sign(key);
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion })
  });
  const d: any = await r.json();
  if (!r.ok || !d.access_token) throw new Error("oauth_failed:" + (d.error || r.status));
  cache = { token: d.access_token, exp: now + Number(d.expires_in || 3600) };
  return d.access_token;
}

async function sendWeb(tokenRow: any, payload: any, keys: { publicKey: string; privateKey: string }): Promise<{ ok: boolean; err?: string; dead?: boolean }> {
  let sub: any;
  try { sub = JSON.parse(tokenRow.token); } catch { return { ok: false, err: "bad_subscription", dead: true }; }
  if (!sub || !sub.endpoint) return { ok: false, err: "bad_subscription", dead: true };
  try {
    webpush.setVapidDetails("mailto:contact@soutramotor.com", keys.publicKey, keys.privateKey);
    await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 3600, urgency: "high" });
    return { ok: true };
  } catch (e: any) {
    const code = e?.statusCode || 0;
    return { ok: false, err: code + ":" + String(e?.body || e?.message || e).slice(0, 250), dead: code === 404 || code === 410 };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    if (req.method === "GET") {
      const k = await vapidKeys();
      return json({ publicKey: k.publicKey });
    }
    const expected = await getSetting("push_hook_secret");
    if (!expected || req.headers.get("x-push-secret") !== expected) return json({ error: "forbidden" }, 403);
    const saRaw = (Deno.env.get("FCM_SERVICE_ACCOUNT_JSON") ?? await getSetting("fcm_service_account"));
    if (!saRaw) return json({ configured: false, sent: 0, skipped: 0, retry: 0 }, 503);
    const projectId = JSON.parse(saRaw).project_id;
    const keys = await vapidKeys();
    let at = "";
    try { at = await googleToken(); } catch (e) { return json({ configured: true, sent: 0, error: String(e) }, 502); }

    const claimed = await sb("/rest/v1/rpc/claim_push_batch", { method: "POST", body: JSON.stringify({ p_limit: 50 }) });
    if (!claimed.ok) return json({ error: "claim_failed", detail: claimed.data }, 500);
    const batch: any[] = Array.isArray(claimed.data) ? claimed.data : [];
    let sent = 0, skipped = 0, retry = 0;

    for (const n of batch) {
      const toks = await sb("/rest/v1/device_push_tokens?user_id=eq." + n.recipient_user_id + "&enabled=eq.true&select=id,token,platform");
      const list: any[] = toks.ok && Array.isArray(toks.data) ? toks.data : [];
      if (!list.length) {
        await sb("/rest/v1/rpc/complete_push_notification", { method: "POST", body: JSON.stringify({ p_id: n.id, p_outcome: "skipped", p_error: "no_device" }) });
        skipped++; continue;
      }
      const data: Record<string, string> = {};
      for (const [k, v] of Object.entries(n.data || {})) data[k] = typeof v === "string" ? v : JSON.stringify(v);
      if (n.delivery_id) data.delivery_id = String(n.delivery_id);
      data.title = n.title; data.body = n.body; data.kind = n.kind;
      const payload = { notification: { title: n.title, body: n.body, icon: "/icons/icon-192.png", tag: n.delivery_id ? "soutra-" + n.delivery_id : "soutramotor" }, data };

      let ok = 0; let lastErr = "";
      for (const t of list) {
        if (t.platform === "web") {
          const r = await sendWeb(t, payload, keys);
          if (r.ok) ok++; else { lastErr = r.err || "web_failed"; if (r.dead) await sb("/rest/v1/device_push_tokens?id=eq." + t.id, { method: "PATCH", body: JSON.stringify({ enabled: false, last_error: lastErr.slice(0, 500) }) }); }
          continue;
        }
        const res = await fetch("https://fcm.googleapis.com/v1/projects/" + projectId + "/messages:send", {
          method: "POST",
          headers: { Authorization: "Bearer " + at, "Content-Type": "application/json" },
          body: JSON.stringify({ message: {
            token: t.token,
            notification: { title: n.title, body: n.body },
            data,
            android: { priority: "HIGH", notification: { channel_id: "soutramotor_suivi", sound: "default" } },
            webpush: { headers: { Urgency: "high" } }
          } })
        });
        if (res.ok) ok++;
        else {
          lastErr = res.status + ":" + (await res.text()).slice(0, 300);
          if (res.status === 404 || (res.status === 400 && /UNREGISTERED|INVALID_ARGUMENT/.test(lastErr))) {
            await sb("/rest/v1/device_push_tokens?id=eq." + t.id, { method: "PATCH", body: JSON.stringify({ enabled: false, last_error: lastErr.slice(0, 500) }) });
          }
        }
      }
      if (ok > 0) {
        await sb("/rest/v1/rpc/complete_push_notification", { method: "POST", body: JSON.stringify({ p_id: n.id, p_outcome: "sent" }) });
        sent++;
      } else {
        await sb("/rest/v1/rpc/complete_push_notification", { method: "POST", body: JSON.stringify({ p_id: n.id, p_outcome: "retry", p_error: lastErr }) });
        retry++;
      }
    }
    return json({ configured: true, sent, skipped, retry });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});

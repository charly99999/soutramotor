// ─── SOUTRAMOTOR — Logique pure notifications push FCM (testable) ─────────
// Aucun secret ici, aucun appel réseau : construction du message FCM v1,
// classification des erreurs FCM, validation du compte de service.
// Principes honnêtes :
//   • Contenu minimal : jamais d'adresse complète, téléphone ou code dans
//     une notification (écran verrouillé). Prix + ville seulement, posés
//     par le déclencheur SQL (rang 20).
//   • Offre de course = TTL court (30 s) + priorité haute Android +
//     canal dédié : une alerte périmée ne doit pas sonner après coup.
//   • Jeton mort (UNREGISTERED) distingué d'un échec transitoire :
//     le premier est désactivé, le second réessayé avec backoff SQL.

export interface PushNotificationRow {
  id: string;
  recipient_user_id: string;
  delivery_id: string | null;
  kind: string;
  title: string;
  body: string;
  data: Record<string, unknown> | null;
  created_at: string;
  attempts: number;
}

export interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKeyPem: string;
}

/** Parse le secret FCM_SERVICE_ACCOUNT_JSON. Null si absent/invalide :
 *  l'appelant répond « non configuré », il n'invente aucune clé. */
export function parseServiceAccount(raw: string | undefined | null): ServiceAccount | null {
  if (!raw || !raw.trim()) return null;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const projectId = typeof obj.project_id === 'string' ? obj.project_id.trim() : '';
    const clientEmail = typeof obj.client_email === 'string' ? obj.client_email.trim() : '';
    const privateKey = typeof obj.private_key === 'string' ? obj.private_key : '';
    if (!projectId || !clientEmail.includes('@') || !privateKey.includes('PRIVATE KEY')) {
      return null;
    }
    return { projectId, clientEmail, privateKeyPem: privateKey };
  } catch {
    return null;
  }
}

function dataStrings(data: Record<string, unknown> | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!data) return out;
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string' && v.length <= 500) out[k] = v;
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
  }
  return out;
}

/** Message FCM HTTP v1 pour un jeton (Android natif ou Web Push Firebase).
 *  Données + notification : Android affiche même app fermée (sous réserve
 *  des autorisations), le Web passe par le service worker de l'app. */
export function buildFcmMessage(
  token: string,
  platform: string,
  notif: PushNotificationRow,
): Record<string, unknown> {
  const isOffer = notif.kind === 'new_offer';
  const data = {
    ...dataStrings(notif.data),
    kind: notif.kind,
    title: notif.title,
    body: notif.body,
  };
  const url = typeof data.url === 'string' && data.url.startsWith('/')
    ? `https://www.soutramotor.com${data.url}`
    : 'https://www.soutramotor.com/';
  return {
    message: {
      token,
      notification: { title: notif.title, body: notif.body },
      data,
      android: {
        priority: 'HIGH',
        ttl: isOffer ? '30s' : '3600s',
        collapse_key: notif.delivery_id
          ? `soutra-${notif.kind}-${notif.delivery_id}`
          : `soutra-${notif.kind}`,
        notification: {
          channel_id: isOffer ? 'soutramotor_courses' : 'soutramotor_suivi',
          sound: 'default',
          visibility: 'PUBLIC',
          notification_priority: isOffer ? 'PRIORITY_MAX' : 'PRIORITY_HIGH',
          default_vibrate_timings: true,
        },
      },
      webpush: {
        headers: { Urgency: isOffer ? 'high' : 'normal', TTL: isOffer ? '30' : '3600' },
        notification: {
          title: notif.title,
          body: notif.body,
          icon: '/icons/icon-192.png',
          badge: '/icons/icon-192.png',
          tag: notif.delivery_id ? `soutra-${notif.delivery_id}` : 'soutramotor',
          renotify: isOffer,
          requireInteraction: isOffer,
          vibrate: isOffer ? [200, 100, 200, 100, 400] : [200],
          data: { url },
        },
        fcm_options: { link: url },
      },
      apns: {
        headers: {
          'apns-priority': '10',
          'apns-expiration': String(
            Math.floor(Date.now() / 1000) + (isOffer ? 30 : 3600)),
        },
        payload: { aps: { sound: 'default', 'content-available': 1 } },
      },
    },
  };
}

export type FcmOutcome = 'sent' | 'invalid_token' | 'retry' | 'failed';

/** Classification d'une réponse FCM v1. UNREGISTERED / INVALID_ARGUMENT
 *  sur le jeton = appareil mort (désinstaller, jeton renouvelé) : on
 *  désactive. 429/5xx/quota = transitoire : backoff. Le reste = échec. */
export function classifyFcmResponse(status: number, bodyText: string): FcmOutcome {
  if (status >= 200 && status < 300) return 'sent';
  const body = (bodyText ?? '').toUpperCase();
  if (body.includes('UNREGISTERED') || body.includes('REGISTRATION-TOKEN-NOT-REGISTERED')
      || body.includes('INVALID-REGISTRATION-TOKEN')
      || (status === 400 && body.includes('INVALID_ARGUMENT') && body.includes('TOKEN'))) {
    return 'invalid_token';
  }
  if (status === 404) return 'invalid_token';
  if (status === 429 || status >= 500 || body.includes('QUOTA_EXCEEDED')
      || body.includes('UNAVAILABLE') || body.includes('INTERNAL')) {
    return 'retry';
  }
  if (status === 401 || status === 403) return 'retry'; // OAuth à renouveler
  return 'failed';
}

/** Une offre de 30 s envoyée après 90 s ne sert plus à rien : on la
 *  clôture en 'skipped' plutôt que de faire sonner un téléphone pour une
 *  course déjà passée au suivant. */
export function isStaleOffer(notif: PushNotificationRow, nowMs: number): boolean {
  if (notif.kind !== 'new_offer') return false;
  const created = Date.parse(notif.created_at);
  return Number.isFinite(created) && nowMs - created > 90_000;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function pemToPkcs8(pem: string): Uint8Array {
  const b64 = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

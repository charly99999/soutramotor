// ─── SOUTRAMOTOR — Notifications push FCM (Android + Web) ─────────────────
// Deux chemins, un seul serveur (Edge Function send-push, rang 20) :
//   • APK Capacitor : @capacitor/push-notifications (FCM natif Android,
//     google-services.json requis dans l'APK — voir PUSH_NOTIFICATIONS.md).
//   • PWA/navigateur : Firebase Web Messaging + clé VAPID publique,
//     service worker de l'app (src/sw.ts) qui affiche la notification.
// Aucune clé privée ici : la config Firebase web (apiKey, projectId…) et
// la clé VAPID PUBLIQUE sont publiques par conception. Sans elles,
// l'état est « non configuré » et on le dit — jamais de fausse alerte.
// Le jeton FCM est enregistré côté serveur par RPC (auth.uid() imposé) ;
// il n'est jamais relu par l'app.
import { requireSupabase, SUPABASE_URL } from './supabase';
import { isNativeShell } from './install';

export type PushPermissionState =
  | 'granted' | 'denied' | 'prompt' | 'unsupported' | 'not_configured';

export interface PushStatus {
  permission: PushPermissionState;
  platform: 'android' | 'web' | 'ios';
  /** Jeton obtenu sur CET appareil et enregistré côté serveur. */
  registered: boolean;
  message: string;
}

const TOKEN_STORAGE_KEY = 'soutra-push-token';

async function vapidPublicKey(): Promise<string | null> {
  try {
    const r = await fetch(SUPABASE_URL + '/functions/v1/push-dispatch-v2', { cache: 'no-store' });
    if (!r.ok) return null;
    const d = await r.json() as { publicKey?: string };
    return typeof d.publicKey === 'string' && d.publicKey.length > 20 ? d.publicKey : null;
  } catch { return null; }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawStr = atob(base64);
  const out = new Uint8Array(rawStr.length);
  for (let i = 0; i < rawStr.length; i++) out[i] = rawStr.charCodeAt(i);
  return out;
}

export function pushPlatform(): 'android' | 'web' | 'ios' {
  if (isNativeShell()) return 'android';
  return 'web';
}

/** État sans rien demander à l'utilisateur (affichage honnête). */
export function currentPushPermission(): PushPermissionState {
  if (isNativeShell()) {
    // Le plugin natif tranchera à la demande ; ici on ne sait pas encore.
    try {
      return localStorage.getItem(TOKEN_STORAGE_KEY) ? 'granted' : 'prompt';
    } catch { return 'prompt'; }
  }
  if (typeof window === 'undefined' || !('Notification' in window)
      || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    return 'unsupported';
  }
  return Notification.permission === 'default' ? 'prompt' : Notification.permission;
}

async function saveToken(platform: string, token: string): Promise<boolean> {
  const sb = requireSupabase();
  const { data, error } = await sb.rpc('register_push_token', {
    p_platform: platform,
    p_token: token,
    p_device_label: navigator.userAgent.slice(0, 120),
    p_app_version: null,
  });
  if (error || data !== 'ok') return false;
  try { localStorage.setItem(TOKEN_STORAGE_KEY, token); } catch { /* rien */ }
  return true;
}

/** Ouvre la course concernée : événement écouté par App.tsx. */
export function openDeliveryFromPush(deliveryId: string | undefined) {
  if (!deliveryId) return;
  try { sessionStorage.setItem('soutra-open-delivery', deliveryId); } catch { /* rien */ }
  window.dispatchEvent(new CustomEvent('soutra:open-delivery', { detail: deliveryId }));
}

let listenersInstalled = false;

async function installNativeListeners(): Promise<void> {
  if (listenersInstalled) return;
  listenersInstalled = true;
  const { PushNotifications } = await import('@capacitor/push-notifications');
  await PushNotifications.addListener('pushNotificationReceived', (n) => {
    // App ouverte : l'offre arrive aussi par le polling 5 s ; on vibre et
    // on ouvre l'écran livreur via l'événement, sans doublon d'alerte.
    try { navigator.vibrate?.([200, 100, 200]); } catch { /* rien */ }
    const deliveryId = (n.data as Record<string, string> | undefined)?.delivery_id;
    if (deliveryId) openDeliveryFromPush(deliveryId);
  });
  await PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
    const deliveryId = (action.notification.data as Record<string, string> | undefined)
      ?.delivery_id;
    openDeliveryFromPush(deliveryId);
  });
}

/**
 * Répare le son des notifications Android.
 *
 * Android fige le son d'un canal à sa création : si « Nouvelles courses
 * SOUTRAMOTOR » a été créé une première fois sans sonnerie, aucune mise à
 * jour ne peut le rendre sonore. La seule solution sans réinstaller l'appli
 * est de supprimer le canal puis de le recréer avec la sonnerie par défaut.
 * On le fait une seule fois par installation (drapeau local).
 */
export async function reparerCanauxAndroid(): Promise<void> {
  if (!isNativeShell()) return;
  const drapeau = 'soutra-canaux-son-v4';
  try {
    if (window.localStorage.getItem(drapeau) === 'ok') return;
  } catch {
    /* stockage indisponible : on tente quand même la réparation */
  }
  try {
    const { PushNotifications } = await import('@capacitor/push-notifications');
    const plugin = PushNotifications as unknown as {
      deleteChannel?: (options: { id: string }) => Promise<void>;
    };
    for (const id of ['soutramotor_courses', 'soutramotor_suivi']) {
      try {
        await plugin.deleteChannel?.({ id });
      } catch {
        /* canal inexistant : rien à supprimer */
      }
    }
    await PushNotifications.createChannel({
      id: 'soutramotor_courses',
      name: 'Nouvelles courses SOUTRAMOTOR',
      description: 'Alertes de nouvelles courses pour les livreurs en ligne',
      importance: 5,
      visibility: 1,
      vibration: true,
      sound: 'default',
    });
    await PushNotifications.createChannel({
      id: 'soutramotor_suivi',
      name: 'Suivi de livraison SOUTRAMOTOR',
      description: 'Acceptation, récupération, livraison de tes colis',
      importance: 4,
      visibility: 1,
      vibration: true,
      sound: 'default',
    });
    try {
      window.localStorage.setItem(drapeau, 'ok');
    } catch {
      /* ignoré */
    }
  } catch {
    /* plugin absent (site web) : rien à réparer */
  }
}

async function registerNative(): Promise<PushStatus> {
  const { PushNotifications } = await import('@capacitor/push-notifications');
  await installNativeListeners();
  let perm = await PushNotifications.checkPermissions();
  if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') {
    perm = await PushNotifications.requestPermissions();
  }
  if (perm.receive !== 'granted') {
    return {
      permission: 'denied', platform: 'android', registered: false,
      message: 'Notifications refusées : tu ne recevras pas les alertes de courses téléphone verrouillé. Active-les dans les réglages Android de SOUTRAMOTOR.',
    };
  }
  // Canal Android dédié (son + importance max) : créé avant l'enregistrement.
  try {
    await PushNotifications.createChannel({
      id: 'soutramotor_courses',
      name: 'Nouvelles courses SOUTRAMOTOR',
      description: 'Alertes de nouvelles courses pour les livreurs en ligne',
      importance: 5,
      visibility: 1,
      vibration: true,
      sound: 'default',
    });
    await PushNotifications.createChannel({
      id: 'soutramotor_suivi',
      name: 'Suivi de livraison SOUTRAMOTOR',
      description: 'Acceptation, récupération, livraison de tes colis',
      importance: 4,
      visibility: 1,
      vibration: true,
      sound: 'default',
    });
  } catch { /* Android < 8 : pas de canaux, l'alerte reste prioritaire */ }
  const token = await new Promise<string | null>((resolve) => {
    const timer = window.setTimeout(() => resolve(null), 15_000);
    void PushNotifications.addListener('registration', (t) => {
      window.clearTimeout(timer);
      resolve(t.value);
    });
    void PushNotifications.addListener('registrationError', () => {
      window.clearTimeout(timer);
      resolve(null);
    });
    void PushNotifications.register();
  });
  if (!token) {
    return {
      permission: 'granted', platform: 'android', registered: false,
      message: 'Autorisation accordée mais jeton Firebase non reçu : vérifie ta connexion, puis réessaie. (APK sans google-services.json = ce symptôme.)',
    };
  }
  const saved = await saveToken('android', token);
  return {
    permission: 'granted', platform: 'android', registered: saved,
    message: saved
      ? '✅ Alertes activées sur ce téléphone : nouvelle course = sonnerie + vibration, même écran verrouillé.'
      : 'Jeton reçu mais non enregistré côté serveur : réessaie dans un instant.',
  };
}

async function registerWeb(): Promise<PushStatus> {
  if (!('Notification' in window) || !('serviceWorker' in navigator)
      || !('PushManager' in window)) {
    return {
      permission: 'unsupported', platform: 'web', registered: false,
      message: 'Ce navigateur ne gère pas les notifications push. Installe l’application SOUTRAMOTOR pour recevoir les alertes.',
    };
  }
  const publicKey = await vapidPublicKey();
  if (!publicKey) {
    return {
      permission: 'not_configured', platform: 'web', registered: false,
      message: 'Notifications pas encore disponibles sur le site : réessaie dans un instant.',
    };
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    return {
      permission: 'denied', platform: 'web', registered: false,
      message: 'Notifications refusées : tu ne recevras pas les alertes téléphone verrouillé. Autorise-les dans les réglages du navigateur pour soutramotor.com.',
    };
  }
  const registration = await navigator.serviceWorker.ready;
  let sub = await registration.pushManager.getSubscription();
  if (!sub) {
    sub = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey) as unknown as BufferSource,
    });
  }
  const saved = await saveToken('web', JSON.stringify(sub.toJSON()));
  return {
    permission: 'granted', platform: 'web', registered: saved,
    message: saved
      ? '✅ Alertes activées sur cet appareil : nouvelle course = notification + vibration, même application en arrière-plan.'
      : 'Jeton reçu mais non enregistré côté serveur : réessaie dans un instant.',
  };
}

/** Demande l'autorisation (geste utilisateur) et enregistre le jeton. */
export async function enablePushNotifications(): Promise<PushStatus> {
  try {
    return isNativeShell() ? await registerNative() : await registerWeb();
  } catch {
    return {
      permission: currentPushPermission(), platform: pushPlatform(),
      registered: false,
      message: 'Activation impossible pour le moment : réessaie dans un instant.',
    };
  }
}

/** Réenregistre silencieusement si l'autorisation est déjà accordée
 *  (renouvellement de jeton au démarrage, sans popup). */
export async function refreshPushRegistration(): Promise<void> {
  // Android : on interroge l'autorisation réelle du téléphone, pas seulement
  // le drapeau local. Un jeton peut manquer côté serveur (jeton Firebase
  // renouvelé, appareil réinstallé, ancien enregistrement retiré) alors que
  // l'autorisation est toujours accordée : sans ce réenregistrement, les
  // alertes de course partent dans le vide (« aucun appareil »).
  if (isNativeShell()) {
    try {
      const { PushNotifications } = await import('@capacitor/push-notifications');
      const perm = await PushNotifications.checkPermissions();
      if (perm.receive !== 'granted') return;
    } catch { return; }
    await registerNative().catch(() => null);
    return;
  }
  if (currentPushPermission() !== 'granted') return;
  await enablePushNotifications().catch(() => null);
}

export async function unregisterPushToken(): Promise<void> {
  let token: string | null = null;
  try { token = localStorage.getItem(TOKEN_STORAGE_KEY); } catch { /* rien */ }
  if (!token) return;
  try {
    await requireSupabase().rpc('unregister_push_token', { p_token: token });
  } catch { /* la déconnexion continue quand même */ }
  try { localStorage.removeItem(TOKEN_STORAGE_KEY); } catch { /* rien */ }
}

const lastFlushByDelivery = new Map<string, number>();

/** Déclenche l'envoi immédiat de la file pour CETTE course (le serveur
 *  vérifie le lien avec l'appelant). Échec silencieux : le webhook base
 *  de données / le prochain déclenchement rattrapera, la file est durable. */
export function flushPushForDelivery(deliveryId: string): void {
  const now = Date.now();
  if (now - (lastFlushByDelivery.get(deliveryId) ?? 0) < 3_000) return;
  lastFlushByDelivery.set(deliveryId, now);
  // L'envoi est déclenché par le serveur lui-même à l'insertion de la
  // notification (déclencheur push_notifications_dispatch) : plus besoin
  // d'appeler l'ancienne fonction send-push, qui répondait 503 et laissait
  // une erreur silencieuse dans la console.
}

// ─── Réparation automatique du son à l'ouverture de l'application ───────────
// Sur Android, le canal de notification garde le réglage de sa première
// création. On le recrée donc une fois, dès que l'app s'ouvre, pour que les
// alertes de course SONNENT (et pas seulement vibrent), sans réinstallation.
if (isNativeShell()) {
  window.setTimeout(() => void reparerCanauxAndroid(), 1500);
}

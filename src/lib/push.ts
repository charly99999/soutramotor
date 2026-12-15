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
import { requireSupabase } from './supabase';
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

function firebaseWebConfig() {
  const cfg = {
    apiKey: import.meta.env.VITE_FIREBASE_API_KEY?.trim(),
    authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN?.trim(),
    projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID?.trim(),
    messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID?.trim(),
    appId: import.meta.env.VITE_FIREBASE_APP_ID?.trim(),
  };
  const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY?.trim();
  if (!cfg.apiKey || !cfg.projectId || !cfg.messagingSenderId || !cfg.appId || !vapidKey) {
    return null;
  }
  return { cfg, vapidKey };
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
  if (!firebaseWebConfig()) return 'not_configured';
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
  const conf = firebaseWebConfig();
  if (!conf) {
    return {
      permission: 'not_configured', platform: 'web', registered: false,
      message: 'Notifications push pas encore configurées côté serveur (Firebase) : pour l’instant, garde l’application ouverte pour recevoir les offres.',
    };
  }
  if (!('Notification' in window) || !('serviceWorker' in navigator)
      || !('PushManager' in window)) {
    return {
      permission: 'unsupported', platform: 'web', registered: false,
      message: 'Ce navigateur ne gère pas les notifications push. Installe l’application SOUTRAMOTOR pour recevoir les alertes.',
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
  const { initializeApp, getApps } = await import('firebase/app');
  const { getMessaging, getToken, onMessage } = await import('firebase/messaging');
  const app = getApps()[0] ?? initializeApp(conf.cfg);
  const messaging = getMessaging(app);
  if (!listenersInstalled) {
    listenersInstalled = true;
    onMessage(messaging, (payload) => {
      try { navigator.vibrate?.([200, 100, 200]); } catch { /* rien */ }
      const deliveryId = payload.data?.delivery_id;
      if (deliveryId) openDeliveryFromPush(deliveryId);
    });
  }
  const token = await getToken(messaging, {
    vapidKey: conf.vapidKey,
    serviceWorkerRegistration: registration,
  }).catch(() => null);
  if (!token) {
    return {
      permission: 'granted', platform: 'web', registered: false,
      message: 'Autorisation accordée mais jeton Firebase non reçu : réessaie dans un instant.',
    };
  }
  const saved = await saveToken('web', token);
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
  if (currentPushPermission() !== 'granted') return;
  await enablePushNotifications().catch(() => null);
}

/** Déconnexion : ce téléphone ne doit plus recevoir les alertes du compte. */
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
  void requireSupabase().functions
    .invoke('send-push', { body: { delivery_id: deliveryId } })
    .catch(() => null);
}

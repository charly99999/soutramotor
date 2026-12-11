// ─── Installation PWA (sans Play Store) ───────────────────────────────────────
// Capture l'événement `beforeinstallprompt` dès le chargement de l'app pour
// pouvoir proposer l'installation depuis notre propre bouton
// « 📲 Installer / Télécharger l'application » (voir components/InstallApp.tsx).
// Si l'événement n'est pas disponible (iPhone/Safari, invite déjà utilisée…),
// le bouton affiche les instructions manuelles à la place.

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((cb) => cb());
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    notify();
  });
}

/** L'invite d'installation native est-elle disponible ? */
export function canPromptInstall(): boolean {
  return deferredPrompt !== null;
}

/** L'app tourne-t-elle déjà en mode installé (écran d'accueil / APK) ? */
export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

/** L'app tourne-t-elle dans la coquille native Capacitor (APK) ? */
export function isNativeShell(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return Boolean(cap?.isNativePlatform?.());
}

/** Déclenche l'invite d'installation du navigateur. */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (!deferredPrompt) return 'unavailable';
  await deferredPrompt.prompt();
  const choice = await deferredPrompt.userChoice;
  if (choice.outcome === 'accepted') deferredPrompt = null;
  notify();
  return choice.outcome;
}

/** S'abonner aux changements de disponibilité de l'invite (pour React). */
export function subscribeInstall(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

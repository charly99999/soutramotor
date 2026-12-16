import { useEffect, useRef, useState } from 'react';
import { LogOut, MapPinOff, RefreshCw, ServerOff, WifiOff } from 'lucide-react';
import { StoreProvider, useStore } from './store';
import { isSupabaseConfigured } from './lib/supabase';
import type { Delivery } from './types';
import { Logo } from './components/ui';
import InstallAppSection, { ApkUpdateBanner } from './components/InstallApp';
import LoginView from './views/LoginView';
import LandingView, { type LandingIntent } from './views/LandingView';
import { isNativeShell, isStandalone } from './lib/install';
import ClientHome from './views/ClientHome';
import { useDeliveryNotifications } from './views/ClientProfile';
import CourierHome from './views/CourierHome';
import AdminHome from './views/AdminHome';
import DeliveryDetail from './views/DeliveryDetail';
import PublicTracking from './views/PublicTracking';
import { sharedLocationFromUrl, stashSharedLocation } from './lib/shareLocation';
import { refreshPushRegistration } from './lib/push';

// Écran affiché quand les variables d'environnement Supabase ne sont pas
// renseignées : l'application de production ne démarre jamais sur des
// données de démonstration.
function ConfigMissingScreen() {
  return (
    <div className="min-h-screen bg-neutral-950 flex flex-col items-center justify-center px-6 text-center">
      <Logo />
      <div className="bg-neutral-900 rounded-3xl p-6 mt-8 max-w-sm">
        <ServerOff className="w-10 h-10 mx-auto text-brand" />
        <h1 className="text-white font-black text-lg mt-3">Configuration serveur manquante</h1>
        <p className="text-neutral-400 text-sm mt-2 leading-relaxed">
          L’application SOUTRAMOTOR n’est pas encore reliée à son serveur.
          Les variables <b className="text-neutral-200">VITE_SUPABASE_URL</b> et{' '}
          <b className="text-neutral-200">VITE_SUPABASE_ANON_KEY</b> doivent être renseignées
          dans l’hébergement (AI Studio), puis l’application republiée.
        </p>
        <p className="text-neutral-500 text-xs mt-3">
          Procédure complète : fichier <b>DEPLOIEMENT.md</b> du projet.
        </p>
      </div>
    </div>
  );
}


// Lien « mot de passe oublié » : session de récupération ouverte par
// Supabase (detectSessionInUrl) → nouveau mot de passe, confirmé serveur.
function PasswordRecoveryForm() {
  const { changePassword, passwordRecovery } = useStore();
  const [pwd, setPwd] = useState('');
  const [pwd2, setPwd2] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  // Lien expiré/déjà utilisé : Supabase revient avec #error=...&error_code=otp_expired
  const [linkError] = useState(() => {
    try {
      const hash = window.location.hash;
      if (/error_code=otp_expired|error=access_denied/.test(hash)) {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
        return 'Ce lien de réinitialisation a expiré ou a déjà été utilisé. Demande un nouveau lien via « Mot de passe oublié ? » sur l’écran de connexion.';
      }
    } catch { /* ignore */ }
    return '';
  });
  if (!passwordRecovery && !linkError) return null;
  if (!passwordRecovery) {
    return (
      <div className="bg-red-50 border-b border-red-300 px-4 py-3">
        <p className="text-sm font-black text-red-900">Lien de réinitialisation invalide</p>
        <p className="text-xs text-red-800 mt-0.5">{linkError}</p>
      </div>
    );
  }
  return (
    <div className="bg-amber-50 border-b border-amber-300 px-4 py-3">
      <p className="text-sm font-black text-amber-900">Réinitialisation du mot de passe</p>
      <p className="text-xs text-amber-800 mt-0.5">Choisis un nouveau mot de passe (8 caractères minimum), puis confirme-le.</p>
      <div className="flex flex-col gap-2 mt-2">
        <input type="password" value={pwd} onChange={(e) => setPwd(e.target.value)}
          placeholder="Nouveau mot de passe (8 caractères minimum)" autoComplete="new-password"
          className="border-2 border-amber-200 rounded-xl px-3 py-2 text-sm outline-none" />
        <input type="password" value={pwd2} onChange={(e) => setPwd2(e.target.value)}
          placeholder="Confirme le nouveau mot de passe" autoComplete="new-password"
          className="border-2 border-amber-200 rounded-xl px-3 py-2 text-sm outline-none" />
        <button disabled={busy}
          onClick={async () => {
            if (pwd.length < 8) { setMsg('Mot de passe trop court : 8 caractères minimum.'); return; }
            if (pwd !== pwd2) { setMsg('Les deux mots de passe ne sont pas identiques.'); return; }
            setBusy(true); setMsg('');
            try {
              const err = await changePassword(pwd);
              setMsg(err ?? '✅ Mot de passe modifié. Tu peux te reconnecter avec ton numéro et ce nouveau mot de passe.');
              if (!err) { setPwd(''); setPwd2(''); }
            } finally { setBusy(false); }
          }}
          className="bg-brand text-white font-black px-4 py-2 rounded-xl text-sm disabled:opacity-50">
          {busy ? '…' : 'Valider le nouveau mot de passe'}
        </button>
      </div>
      {msg && <p className="text-xs font-bold text-amber-900 mt-2">{msg}</p>}
    </div>
  );
}

// Offres de dispatch visibles PARTOUT (audit post-GPS) : avant, le polling
// n'existait que dans CourierHome — un livreur dans le détail d'une course
// ne voyait pas l'offre de 30 s et la perdait. Bandeau global quand une
// offre active existe hors de l'écran livreur ; l'acceptation se fait dans
// CourierHome (un seul endroit pour décider, pas de double logique).
function GlobalOfferBanner({ visible, onOpen }: { visible: boolean; onOpen: () => void }) {
  const { currentProfile, currentCourier, getMyOffers, state } = useStore();
  const [count, setCount] = useState(0);
  const [bestPrice, setBestPrice] = useState<number | null>(null);
  const active = visible && currentProfile?.role === 'courier' && Boolean(currentCourier?.online);
  const getRef = useRef(getMyOffers);
  getRef.current = getMyOffers;
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(() => {
    if (!active) { setCount(0); return; }
    let cancelled = false;
    const poll = async () => {
      const offers = await getRef.current().catch(() => null);
      if (cancelled || !offers) return;
      setCount(offers.length);
      const prices = offers
        .map((o) => stateRef.current.deliveries.find((d) => d.id === o.deliveryId)?.price)
        .filter((v): v is number => typeof v === 'number');
      setBestPrice(prices.length ? Math.max(...prices) : null);
    };
    void poll();
    const t = window.setInterval(() => void poll(), 5000);
    return () => { cancelled = true; window.clearInterval(t); };
  }, [active]);
  if (!active || count === 0) return null;
  return (
    <button onClick={onOpen} className="w-full bg-green-600 text-white px-4 py-3 text-left animate-pulse">
      <span className="block text-sm font-black">
        🏍️ {count} offre{count > 1 ? 's' : ''} de course pour toi{bestPrice ? ` — jusqu’à ${bestPrice.toLocaleString('fr-FR')} F` : ''} !
      </span>
      <span className="block text-xs font-semibold">Chaque offre expire en 30 s : touche ici pour la voir et l’accepter.</span>
    </button>
  );
}

// GPS perdu = inéligibilité silencieuse (audit post-GPS) : le serveur
// n'offre plus rien si last_seen_at a plus de 2 min, mais l'écran disait
// toujours « EN LIGNE ». Bandeau rouge dès 90 s sans position fraîche.
function GpsStaleBanner() {
  const { currentProfile, currentCourier } = useStore();
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setTick((n) => n + 1), 15000);
    return () => window.clearInterval(t);
  }, []);
  if (currentProfile?.role !== 'courier' || !currentCourier?.online) return null;
  const updated = currentCourier.positionUpdatedAt ? Date.parse(currentCourier.positionUpdatedAt) : NaN;
  const ageMs = Number.isFinite(updated) ? Date.now() - updated : Infinity;
  if (ageMs < 90_000) return null;
  return (
    <div className="bg-red-600 text-white px-4 py-2.5 flex items-center gap-2">
      <MapPinOff className="w-4 h-4 shrink-0" />
      <span className="flex-1 text-xs font-semibold leading-snug">
        ⚠️ GPS perdu : tu es affiché en ligne mais tu ne reçois plus d’offres tant que ta position
        n’est pas transmise. Vérifie la localisation du téléphone, sors à l’air libre, puis attends
        le retour du GPS.
      </span>
    </div>
  );
}

function Shell() {
  const { state, currentProfile, currentCourier, logout, authReady, loadError, refreshData, gpsStatus, gpsError } = useStore();
  useDeliveryNotifications();
  const [selectedDelivery, setSelectedDelivery] = useState<Delivery | null>(null);
  // Page de présentation publique : affichée aux visiteurs non connectés.
  // L'app installée (PWA/APK) va directement à la connexion, comme avant.
  const [landingIntent, setLandingIntent] = useState<LandingIntent | null>(null);
  const [showLanding, setShowLanding] = useState(
    () => !isStandalone() && !isNativeShell(),
  );
  const [recoveryWarning, setRecoveryWarning] = useState(() => {
    try { return window.sessionStorage.getItem('soutra-recovery-email-warning') === '1'; }
    catch { return false; }
  });
  // Notifications push : réenregistrement silencieux du jeton si
  // l'autorisation est déjà accordée (renouvellement FCM), et ouverture
  // directe de la course depuis une notification (lien ?delivery=,
  // événement natif, message du service worker).
  const [pendingOpenId, setPendingOpenId] = useState<string | null>(() => {
    try {
      return new URLSearchParams(window.location.search).get('delivery')
        ?? window.sessionStorage.getItem('soutra-open-delivery');
    } catch { return null; }
  });
  useEffect(() => {
    if (currentProfile?.id) void refreshPushRegistration();
  }, [currentProfile?.id]);
  useEffect(() => {
    const onOpen = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (id) setPendingOpenId(id);
    };
    const onSwMessage = (e: MessageEvent) => {
      const data = e.data as { type?: string; url?: string } | undefined;
      if (data?.type === 'soutra:open-delivery' && data.url) {
        const id = new URL(data.url, window.location.origin)
          .searchParams.get('delivery');
        if (id) setPendingOpenId(id);
      }
    };
    window.addEventListener('soutra:open-delivery', onOpen);
    navigator.serviceWorker?.addEventListener('message', onSwMessage);
    return () => {
      window.removeEventListener('soutra:open-delivery', onOpen);
      navigator.serviceWorker?.removeEventListener('message', onSwMessage);
    };
  }, []);
  useEffect(() => {
    if (!pendingOpenId || !currentProfile) return;
    const found = state.deliveries.find((d) => d.id === pendingOpenId);
    if (found) {
      // Livreur : l'écran d'offre (accepter/refuser) est dans CourierHome,
      // pas dans le détail — on y retourne. Client : détail + suivi.
      setSelectedDelivery(currentProfile.role === 'courier' ? null : found);
      setPendingOpenId(null);
      try { window.sessionStorage.removeItem('soutra-open-delivery'); } catch { /* rien */ }
    } else {
      void refreshData();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingOpenId, currentProfile?.id, state.deliveries]);

  useEffect(() => {
    if (currentProfile?.recoveryEmail) {
      setRecoveryWarning(false);
      try { window.sessionStorage.removeItem('soutra-recovery-email-warning'); } catch { /* rien */ }
    }
  }, [currentProfile?.recoveryEmail]);

  // Restauration de session en cours (retour sur l'app déjà connecté).
  if (!authReady) {
    return (
      <div className="min-h-screen bg-neutral-950 flex flex-col items-center justify-center gap-4">
        <Logo light />
        <p className="text-neutral-400 text-sm font-semibold animate-pulse">Chargement de votre session…</p>
      </div>
    );
  }

  // Échec du chargement principal (panne réseau/serveur) AVANT tout profil
  // chargé : écran d'erreur explicite avec réessai — avant, l'utilisateur
  // retombait silencieusement sur l'écran de connexion ou des listes vides.
  if (!currentProfile && loadError) {
    return (
      <div className="min-h-screen bg-neutral-950 flex flex-col items-center justify-center px-6 text-center">
        <Logo light />
        <div className="bg-neutral-900 rounded-3xl p-6 mt-8 max-w-sm">
          <WifiOff className="w-10 h-10 mx-auto text-brand" />
          <h1 className="text-white font-black text-lg mt-3">Chargement impossible</h1>
          <p className="text-neutral-400 text-sm mt-2 leading-relaxed">{loadError}</p>
          <button
            onClick={() => void refreshData()}
            className="w-full mt-4 bg-brand text-white font-black py-3 rounded-2xl"
          >
            Réessayer
          </button>
          <button
            onClick={() => { void logout(); setSelectedDelivery(null); }}
            className="w-full mt-2 py-2 text-neutral-400 text-sm font-bold"
          >
            Se déconnecter
          </button>
        </div>
      </div>
    );
  }

  if (!currentProfile) {
    if (showLanding) {
      return (
        <LandingView
          onEnter={(intent) => { setLandingIntent(intent); setShowLanding(false); }}
        />
      );
    }
    return (
      <LoginView
        initialMode={landingIntent?.mode}
        initialRole={landingIntent?.role}
        onBack={() => setShowLanding(true)}
      />
    );
  }

  const openDelivery = (d: Delivery) => setSelectedDelivery(d);

  return (
    <div className="min-h-screen bg-neutral-50">
      <div className="w-full bg-neutral-50 min-h-screen flex flex-col">
        {/* Barre supérieure */}
        <header className="bg-[#FFFCF7]/95 backdrop-blur px-4 py-3 flex items-center justify-between sticky top-0 z-40 border-b border-[#F2E7DA]">
          <Logo light />
          <div className="flex items-center">
            <button onClick={() => void refreshData()} className="text-neutral-500 hover:text-brand p-2" title="Actualiser">
              <RefreshCw className="w-5 h-5" />
            </button>
            <button onClick={() => { void logout(); setSelectedDelivery(null); }} className="text-neutral-500 hover:text-brand p-2" title="Se déconnecter">
              <LogOut className="w-5 h-5" />
            </button>
          </div>
        </header>

        <ApkUpdateBanner />
        <GlobalOfferBanner visible={selectedDelivery !== null} onOpen={() => setSelectedDelivery(null)} />
        <GpsStaleBanner />

        {/* Bandeau d'échec de rechargement (données déjà affichées, mais
            leur actualisation a échoué) : l'utilisateur le voit au
            lieu de regarder des listes périmées sans le savoir. */}
        {loadError && (
          <div className="bg-red-600 text-white px-4 py-2.5 flex items-center gap-2">
            <WifiOff className="w-4 h-4 shrink-0" />
            <span className="flex-1 text-xs font-semibold leading-snug">{loadError}</span>
            <button onClick={() => void refreshData()} className="text-xs font-black underline shrink-0">
              Réessayer
            </button>
          </div>
        )}

        <PasswordRecoveryForm />

        {recoveryWarning && currentProfile && !currentProfile.recoveryEmail && (
          <div className="bg-amber-500 text-white px-4 py-2.5 flex items-center gap-2">
            <span className="flex-1 text-xs font-semibold leading-snug">
              ⚠️ Aucun e-mail de récupération n’est enregistré sur ton compte. Ajoute-le dans
              Sécurité de ton compte : il servira de preuve d’identité auprès du support si tu
              oublies ton mot de passe (aucun lien automatique ne peut être envoyé).
            </span>
            <button
              onClick={() => {
                setRecoveryWarning(false);
                try { window.sessionStorage.removeItem('soutra-recovery-email-warning'); } catch { /* rien */ }
              }}
              className="text-xs font-black underline shrink-0"
            >
              J’ai compris
            </button>
          </div>
        )}

        {/* GPS refusé/indisponible alors que le livreur est en ligne ou en
            course : cause vraie affichée (gpsError), jamais « Ma position
            GPS ✓ » à tort. Le détail et les actions sont dans le panneau
            « Ma position GPS » de l'espace livreur. */}
        {currentProfile.role === 'courier' && (gpsStatus === 'denied' || gpsStatus === 'unavailable') &&
          (currentCourier?.online || state.deliveries.some((d) => d.courierId === currentProfile.id && ['acceptee', 'recuperee', 'en_route', 'a_restituer'].includes(d.status))) && (
          <div className="bg-amber-500 text-white px-4 py-2.5 flex items-center gap-2">
            <MapPinOff className="w-4 h-4 shrink-0" />
            <span className="flex-1 text-xs font-semibold leading-snug">
              {gpsError ?? 'Position GPS indisponible : tu ne reçois pas les offres proches et le client ne voit pas ta position.'}
            </span>
          </div>
        )}

        {/* Bandeau utilisateur */}
        <div className="px-4 pt-3 pb-1 flex items-center gap-3">
          <div className="s-avatar">{(currentProfile.name || 'S').trim().charAt(0).toUpperCase()}</div>
          <div className="min-w-0 flex-1">
            <p className="text-[12px] text-neutral-500 leading-none">
              {currentProfile.role === 'admin'
                ? 'Administration'
                : currentProfile.role === 'courier'
                  ? 'Espace livreur'
                  : 'Espace client'}
            </p>
            <p className="text-[17px] font-black text-neutral-900 leading-tight truncate">
              Bonjour, {currentProfile.name} 👋
            </p>
            {currentProfile.role === 'courier' && currentCourier ? (
              <p className="text-[12px] text-neutral-500 truncate flex items-center gap-1">
                <MapPinOff className="w-3 h-3" />{currentCourier.zone}, {currentCourier.city}
              </p>
            ) : null}
          </div>
        </div>

        {/* Contenu */}
        <main className="flex-1 px-4 py-4">
          {selectedDelivery ? (
            <DeliveryDetail deliveryId={selectedDelivery.id} back={() => setSelectedDelivery(null)} openDelivery={openDelivery} />
          ) : currentProfile.role === 'admin' ? (
            <AdminHome />
          ) : currentProfile.role === 'courier' ? (
            <CourierHome openDelivery={openDelivery} />
          ) : (
            <ClientHome openDelivery={openDelivery} />
          )}
        </main>

        <footer className="px-4 pb-5 pt-1">
          <InstallAppSection />
          <p className="text-center text-[11px] text-neutral-400 mt-4">
            SOUTRAMOTOR — Livraison moto à Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo et Daloa.
            Abonnement livreur 2 000 F/mois, 0 % de commission.
          </p>
        </footer>
      </div>
    </div>
  );
}


// Écran d'ouverture : noir profond, halo orange, éléphant, nom de la marque.
// Il s'efface tout seul après une seconde et ne bloque jamais l'application.
function SplashOuverture() {
  const [closing, setClosing] = useState(false);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const t1 = window.setTimeout(() => setClosing(true), 950);
    const t2 = window.setTimeout(() => setVisible(false), 1420);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, []);
  if (!visible) return null;
  return (
    <div
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 2147483000,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 16,
        background:
          'radial-gradient(80% 60% at 50% 6%, rgba(255,107,0,.42) 0%, rgba(255,107,0,0) 62%), radial-gradient(70% 60% at 50% 108%, rgba(255,154,60,.22) 0%, rgba(255,154,60,0) 60%), #080808',
        opacity: closing ? 0 : 1,
        transition: 'opacity .42s ease',
        pointerEvents: closing ? 'none' : 'auto',
      }}
    >
      <img
        src="/icons/icon-192.png"
        alt=""
        style={{ width: 92, height: 92, borderRadius: 26, boxShadow: '0 26px 60px -22px rgba(255,107,0,.85)' }}
      />
      <div style={{ font: '900 1.35rem/1 Inter, system-ui, sans-serif', letterSpacing: '.16em', color: '#fff' }}>
        SOUTRAMOTOR
      </div>
      <div
        style={{
          font: '600 .7rem/1.3 Inter, system-ui, sans-serif',
          letterSpacing: '.14em',
          textTransform: 'uppercase',
          color: 'rgba(255,255,255,.62)',
        }}
      >
        Livraison moto · Côte d'Ivoire
      </div>
      <div style={{ width: 124, height: 3, borderRadius: 99, overflow: 'hidden', background: 'rgba(255,255,255,.12)' }}>
        <div
          className="animate-pulse"
          style={{ width: '55%', height: '100%', borderRadius: 99, background: 'linear-gradient(90deg,#ff9a3c,#ff6b00)' }}
        />
      </div>
    </div>
  );
}

export default function App() {
  // Lien de localisation partagée : conservé le temps de la connexion,
  // puis appliqué au formulaire client (point prérempli, prix calculé).
  useEffect(() => {
    const loc = sharedLocationFromUrl();
    if (loc) stashSharedLocation(loc);
  }, []);
  if (!isSupabaseConfigured) return <ConfigMissingScreen />;
  // Page publique de suivi partageable (lot V4) : /suivi/<token>, sans compte.
  // Elle n'utilise pas le Store : ses données viennent de la RPC
  // get_public_tracking, strictement limitée à cette livraison.
  const trackMatch =
    typeof window !== 'undefined'
      ? window.location.pathname.match(/^\/suivi\/([A-Za-z0-9_-]{16,})$/)
      : null;
  if (trackMatch) return <PublicTracking token={trackMatch[1]} />;
  return (
    <>
      <StoreProvider>
        <Shell />
      </StoreProvider>
      <SplashOuverture />
    </>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Bell, ChevronRight, Info, LifeBuoy, LogOut, MapPin, MapPinOff, Menu, Package as PackageIcon, RefreshCw, ServerOff, Share2, WifiOff, X } from 'lucide-react';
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
import { useUnreadNotifications } from './components/NotificationCenter';
import CourierHome from './views/CourierHome';
import CourierOnboarding from './views/CourierOnboarding';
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
    <div className="min-h-screen bg-ink flex flex-col items-center justify-center px-6 text-center">
      <Logo light />
      <div className="bg-white/5 border border-white/10 rounded-3xl p-6 mt-8 max-w-sm">
        <ServerOff className="w-10 h-10 mx-auto text-brand" />
        <h1 className="font-display text-white font-extrabold text-lg mt-3">Configuration serveur manquante</h1>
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
      <div className="bg-red-50 border-b border-red-200 px-4 py-3">
        <p className="text-sm font-extrabold text-red-900">Lien de réinitialisation invalide</p>
        <p className="text-xs text-red-800 mt-0.5">{linkError}</p>
      </div>
    );
  }
  return (
    <div className="bg-peach border-b border-peach-border px-4 py-3.5">
      <p className="text-sm font-extrabold text-ink">Réinitialisation du mot de passe</p>
      <p className="text-xs text-neutral-700 mt-0.5">Choisis un nouveau mot de passe (8 caractères minimum), puis confirme-le.</p>
      <div className="flex flex-col gap-2 mt-2.5">
        <input type="password" value={pwd} onChange={(e) => setPwd(e.target.value)}
          placeholder="Nouveau mot de passe (8 caractères minimum)" autoComplete="new-password"
          className="border border-peach-border bg-white rounded-2xl px-3.5 py-2.5 text-sm outline-none focus:border-brand" />
        <input type="password" value={pwd2} onChange={(e) => setPwd2(e.target.value)}
          placeholder="Confirme le nouveau mot de passe" autoComplete="new-password"
          className="border border-peach-border bg-white rounded-2xl px-3.5 py-2.5 text-sm outline-none focus:border-brand" />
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
          className="bg-brand text-white font-bold px-4 py-2.5 rounded-full text-sm disabled:opacity-50">
          {busy ? '…' : 'Valider le nouveau mot de passe'}
        </button>
      </div>
      {msg && <p className="text-xs font-bold text-ink mt-2">{msg}</p>}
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
    <button onClick={onOpen} className="w-full bg-emerald-600 text-white px-4 py-3 text-left animate-pulse">
      <span className="block text-sm font-extrabold">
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
  const unreadNotifications = useUnreadNotifications();
  const [selectedDelivery, setSelectedDelivery] = useState<Delivery | null>(null);
  // Menu latéral de l'espace client (écran 5 de la maquette).
  const [menuOpen, setMenuOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const goClientTab = (t: string) => {
    setMenuOpen(false);
    window.dispatchEvent(new CustomEvent('soutra:client-tab', { detail: t }));
  };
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
      <div className="min-h-screen bg-ink flex flex-col items-center justify-center gap-4">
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
      <div className="min-h-screen bg-ink flex flex-col items-center justify-center px-6 text-center">
        <Logo light />
        <div className="bg-white/5 border border-white/10 rounded-3xl p-6 mt-8 max-w-sm">
          <WifiOff className="w-10 h-10 mx-auto text-brand" />
          <h1 className="font-display text-white font-extrabold text-lg mt-3">Chargement impossible</h1>
          <p className="text-neutral-400 text-sm mt-2 leading-relaxed">{loadError}</p>
          <button
            onClick={() => void refreshData()}
            className="w-full mt-4 bg-brand hover:bg-brand-dark text-white font-bold py-3 rounded-full transition"
          >
            Réessayer
          </button>
          <button
            onClick={() => { void logout(); setSelectedDelivery(null); }}
            className="w-full mt-2 py-2 text-neutral-400 hover:text-white text-sm font-bold"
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
  const usesBottomDock = !selectedDelivery && (currentProfile.role === 'client' || currentProfile.role === 'courier');
  // Compte livreur tout juste créé, dossier pas encore rempli : parcours guidé.
  // Un livreur plus ancien garde son espace habituel, même si le chargement
  // de sa fiche tarde : jamais de dossier écrasé par erreur.
  const createdMs = Date.parse(currentProfile.createdAt);
  const courierNeedsOnboarding =
    currentProfile.role === 'courier'
    && !currentCourier
    && Number.isFinite(createdMs)
    && Date.now() - createdMs < 24 * 3600 * 1000;

  return (
    <div className="min-h-screen bg-canvas">
      <div className="max-w-md mx-auto bg-canvas min-h-screen shadow-xl flex flex-col">
        {/* En-tête épuré inspiré de l’écran 2 du mockup */}
        {currentProfile.role === 'client' ? (
          <header className="mk-appbar sticky top-0 z-40 px-4 py-3 flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => setMenuOpen(true)}
              aria-label="Ouvrir le menu"
              className="mk-appbar-icon"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="mk-wordmark">SOUTRA<span>MOTOR</span></div>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent('soutra:client-tab', { detail: 'profil:notifications' }))}
              aria-label="Notifications"
              className="mk-appbar-icon"
            >
              <Bell className="w-5 h-5" />
              {unreadNotifications > 0 && <span className="mk-bell-dot" />}
            </button>
          </header>
        ) : (
        <header className="y-appbar text-white border-b border-white/10 px-3.5 py-3 flex items-center justify-between gap-3 sticky top-0 z-40">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src="/logo-elephant.webp"
              alt="Logo SOUTRAMOTOR"
              className="w-10 h-10 rounded-2xl object-cover shrink-0 ring-2 ring-brand/60"
            />
            <div className="min-w-0">
              <div className="font-display font-extrabold text-[15px] tracking-tight leading-none text-white">
                SOUTRA<span className="text-brand">MOTOR</span>
              </div>
              <div className="text-[11px] font-semibold text-neutral-300 leading-tight truncate mt-1">
                {currentProfile.role === 'admin'
                  ? 'Administration'
                  : currentProfile.role === 'courier'
                    ? `Espace livreur${currentCourier ? ` · ${currentCourier.zone}, ${currentCourier.city}` : ''}`
                    : 'Espace client'}{' · '}{currentProfile.name}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => void refreshData()}
              className="y-appbar-btn w-9 h-9 rounded-full border flex items-center justify-center transition"
              title="Actualiser"
              aria-label="Actualiser"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
            <button
              onClick={() => { void logout(); setSelectedDelivery(null); }}
              className="y-appbar-btn w-9 h-9 rounded-full border flex items-center justify-center transition hover:!text-red-300"
              title="Se déconnecter"
              aria-label="Se déconnecter"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </header>
        )}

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
            <button onClick={() => void refreshData()} className="text-xs font-extrabold underline shrink-0">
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
              className="text-xs font-extrabold underline shrink-0"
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

        {/* Contenu */}
        <main className="flex-1 px-4 py-4">
          {selectedDelivery ? (
            <DeliveryDetail deliveryId={selectedDelivery.id} back={() => setSelectedDelivery(null)} openDelivery={openDelivery} />
          ) : currentProfile.role === 'admin' ? (
            <AdminHome />
          ) : currentProfile.role === 'courier' ? (
            courierNeedsOnboarding ? <CourierOnboarding /> : <CourierHome openDelivery={openDelivery} />
          ) : (
            <ClientHome openDelivery={openDelivery} />
          )}
        </main>

        {/* Menu latéral client (écran 5 de la maquette) */}
        {currentProfile.role === 'client' && menuOpen && (
          <div className="fixed inset-0 z-50 bg-black/45 flex justify-end" onClick={() => setMenuOpen(false)}>
            <div className="mk-sheet relative" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between gap-3 mb-4">
                <div className="flex items-center gap-3 min-w-0">
                  {currentProfile.avatarUrl ? (
                    <img src={currentProfile.avatarUrl} alt={`Photo de ${currentProfile.name}`} className="mk-avatar object-cover" />
                  ) : (
                  <div className="mk-avatar">
                    {(currentProfile.name || 'S').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('')}
                  </div>
                  )}
                  <div className="min-w-0">
                    <div className="font-display font-extrabold text-ink text-[15px] truncate">{currentProfile.name}</div>
                    <span className="mk-vip mt-1">★ Client VIP</span>
                  </div>
                </div>
                <button type="button" onClick={() => setMenuOpen(false)} aria-label="Fermer le menu" className="mk-appbar-icon">
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div>
                <button type="button" className="mk-menu-item" onClick={() => goClientTab('mes-livraisons')}>
                  <span className="mk-menu-item-icon"><PackageIcon className="w-[18px] h-[18px]" /></span>
                  Mes courses
                  <ChevronRight className="w-4 h-4 ml-auto text-neutral-300" />
                </button>
                <button type="button" className="mk-menu-item" onClick={() => goClientTab('profil:adresses')}>
                  <span className="mk-menu-item-icon"><MapPin className="w-[18px] h-[18px]" /></span>
                  Mes adresses
                  <ChevronRight className="w-4 h-4 ml-auto text-neutral-300" />
                </button>
                <button type="button" className="mk-menu-item" onClick={() => goClientTab('profil:notifications')}>
                  <span className="mk-menu-item-icon"><Bell className="w-[18px] h-[18px]" /></span>
                  Notifications
                  <ChevronRight className="w-4 h-4 ml-auto text-neutral-300" />
                </button>
                <button type="button" className="mk-menu-item" onClick={() => goClientTab('profil:assistance')}>
                  <span className="mk-menu-item-icon"><LifeBuoy className="w-[18px] h-[18px]" /></span>
                  Assistance
                  <ChevronRight className="w-4 h-4 ml-auto text-neutral-300" />
                </button>
                <button type="button" className="mk-menu-item" onClick={() => { setMenuOpen(false); setAboutOpen(true); }}>
                  <span className="mk-menu-item-icon"><Info className="w-[18px] h-[18px]" /></span>
                  À propos de SOUTRAMOTOR
                  <ChevronRight className="w-4 h-4 ml-auto text-neutral-300" />
                </button>
                <button
                  type="button"
                  className="mk-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    const url = 'https://www.soutramotor.com';
                    try {
                      if (navigator.share) void navigator.share({ title: 'SOUTRAMOTOR', text: 'SOUTRAMOTOR — Livraison moto rapide en Côte d’Ivoire', url }).catch(() => {});
                      else void navigator.clipboard?.writeText(url);
                    } catch { /* rien */ }
                  }}
                >
                  <span className="mk-menu-item-icon"><Share2 className="w-[18px] h-[18px]" /></span>
                  Partager l’application
                  <ChevronRight className="w-4 h-4 ml-auto text-neutral-300" />
                </button>
                <button type="button" className="mk-menu-item !text-red-600" onClick={() => { setMenuOpen(false); void logout(); setSelectedDelivery(null); }}>
                  <span className="mk-menu-item-icon !bg-red-50 !text-red-600"><LogOut className="w-[18px] h-[18px]" /></span>
                  Se déconnecter
                </button>
              </div>

              <div className="mk-menu-footer">
                <img src="/logo-elephant.webp" alt="SOUTRAMOTOR" />
                <b>SOUTRAMOTOR</b>
                <p>Toujours à vos côtés !</p>
              </div>
            </div>
          </div>
        )}

        {aboutOpen && (
          <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center px-6" onClick={() => setAboutOpen(false)}>
            <div className="bg-white rounded-3xl p-5 max-w-sm w-full shadow-2xl" onClick={(e) => e.stopPropagation()}>
              <img src="/logo-elephant.webp" alt="SOUTRAMOTOR" className="w-16 h-16 rounded-full object-cover mx-auto shadow-lg" />
              <h3 className="font-display font-extrabold text-ink text-center mt-3">SOUTRAMOTOR</h3>
              <p className="text-xs text-neutral-600 text-center leading-relaxed mt-2">
                Livraison moto rapide, sécurisée et partout en Côte d’Ivoire : Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo, Daloa.
                0 % de commission pour les livreurs, abonnement à 2 000 F/mois.
              </p>
              <button type="button" onClick={() => setAboutOpen(false)} className="mk-cta mt-4">
                Fermer
              </button>
            </div>
          </div>
        )}

        <footer className={`px-4 pt-1 ${usesBottomDock ? 'pb-24' : 'pb-6'}`}>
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
    <StoreProvider>
      <Shell />
    </StoreProvider>
  );
}

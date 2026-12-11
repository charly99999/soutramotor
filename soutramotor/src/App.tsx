import { useState } from 'react';
import { LogOut, ServerOff } from 'lucide-react';
import { StoreProvider, useStore } from './store';
import { isSupabaseConfigured } from './lib/supabase';
import type { Delivery } from './types';
import { Logo } from './components/ui';
import InstallAppSection, { ApkUpdateBanner } from './components/InstallApp';
import LoginView from './views/LoginView';
import ClientHome from './views/ClientHome';
import CourierHome from './views/CourierHome';
import AdminHome from './views/AdminHome';
import DeliveryDetail from './views/DeliveryDetail';

// Écran affiché quand les variables d'environnement Supabase ne sont pas
// renseignées : l'application de production ne démarre jamais sur des
// données de démonstration.
function ConfigMissingScreen() {
  return (
    <div className="min-h-screen bg-neutral-950 flex flex-col items-center justify-center px-6 text-center">
      <Logo light />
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

function Shell() {
  const { currentProfile, currentCourier, logout, authReady } = useStore();
  const [selectedDelivery, setSelectedDelivery] = useState<Delivery | null>(null);

  // Restauration de session en cours (retour sur l'app déjà connecté).
  if (!authReady) {
    return (
      <div className="min-h-screen bg-neutral-950 flex flex-col items-center justify-center gap-4">
        <Logo light />
        <p className="text-neutral-400 text-sm font-semibold animate-pulse">Chargement de votre session…</p>
      </div>
    );
  }

  if (!currentProfile) return <LoginView />;

  const openDelivery = (d: Delivery) => setSelectedDelivery(d);

  return (
    <div className="min-h-screen bg-neutral-100">
      <div className="max-w-md mx-auto bg-neutral-50 min-h-screen shadow-xl flex flex-col">
        {/* Barre supérieure */}
        <header className="bg-neutral-950 px-4 py-3 flex items-center justify-between sticky top-0 z-40">
          <Logo light />
          <button onClick={() => { logout(); setSelectedDelivery(null); }} className="text-neutral-400 hover:text-white p-2" title="Se déconnecter">
            <LogOut className="w-5 h-5" />
          </button>
        </header>

        <ApkUpdateBanner />

        {/* Bandeau utilisateur */}
        <div className="bg-neutral-950 px-4 pb-4">
          <div className="text-neutral-400 text-xs">
            {currentProfile.role === 'admin'
              ? 'Administration'
              : currentProfile.role === 'courier'
                ? 'Espace livreur'
                : 'Espace client'}
          </div>
          <div className="text-white font-black">
            Bonjour, {currentProfile.name}
            {currentProfile.role === 'courier' && currentCourier ? (
              <span className="text-neutral-400 font-semibold text-sm"> — {currentCourier.zone}, {currentCourier.city}</span>
            ) : null}
          </div>
        </div>

        {/* Contenu */}
        <main className="flex-1 px-4 py-4">
          {selectedDelivery ? (
            <DeliveryDetail deliveryId={selectedDelivery.id} back={() => setSelectedDelivery(null)} />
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
            SOUTRAMOTOR — Livraison moto, Abidjan & toute la Côte d'Ivoire.
            Abonnement livreur 1 500 F/mois, 0 % de commission.
          </p>
        </footer>
      </div>
    </div>
  );
}

export default function App() {
  if (!isSupabaseConfigured) return <ConfigMissingScreen />;
  return (
    <StoreProvider>
      <Shell />
    </StoreProvider>
  );
}

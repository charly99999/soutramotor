import { useEffect, useState, useSyncExternalStore } from 'react';
import { CheckCircle2, Copy, Download, MessageCircle, Share2, Smartphone } from 'lucide-react';
import {
  canPromptInstall, isIosDevice, isNativeShell, isStandalone, promptInstall, subscribeInstall,
} from '../lib/install';

// ─── Télécharger / installer / partager l'application ─────────────────────────
// SOUTRAMOTOR se distribue SANS Play Store :
//   1. Installation PWA (icône sur l'écran d'accueil) via le bouton ci-dessous ;
//   2. Fichier APK Android téléchargeable, transférable de téléphone à
//      téléphone par Xender (voir DEPLOIEMENT.md pour sa génération).
// Ce bloc est affiché sur l'écran d'accueil (connexion) et dans le pied de
// page de l'application connectée.

export const APK_URL = 'https://www.soutramotor.com/apk/soutramotor.apk';

function appPublicUrl(): string {
  return typeof window !== 'undefined' ? window.location.origin : '';
}

const SHARE_TEXT =
  '🚀 SOUTRAMOTOR — la livraison moto en Côte d’Ivoire ! Envoyez vos colis en quelques minutes, suivi GPS et identité des livreurs vérifiée (plaque déclarée). Ouvrez SOUTRAMOTOR ici, puis installez-le sur l’écran d’accueil si vous voulez :';

export default function InstallAppSection() {
  const promptAvailable = useSyncExternalStore(subscribeInstall, canPromptInstall, () => false);
  // État « installé » RÉACTIF (audit : il était figé au premier affichage) :
  // on écoute appinstalled + les changements de display-mode.
  const [installed, setInstalled] = useState(() => isStandalone() || isNativeShell());
  useEffect(() => {
    const check = () => setInstalled(isStandalone() || isNativeShell());
    const mq = window.matchMedia('(display-mode: standalone)');
    mq.addEventListener?.('change', check);
    window.addEventListener('appinstalled', check);
    window.addEventListener('focus', check);
    check();
    return () => {
      mq.removeEventListener?.('change', check);
      window.removeEventListener('appinstalled', check);
      window.removeEventListener('focus', check);
    };
  }, []);
  const [showHelp, setShowHelp] = useState(false);
  const [copied, setCopied] = useState(false);
  const [shareMsg, setShareMsg] = useState('');
  const [installMsg, setInstallMsg] = useState('');
  const ios = isIosDevice();

  const onInstall = async () => {
    setInstallMsg('');
    if (ios) { setShowHelp(true); return; }
    if (promptAvailable) {
      try {
        const outcome = await promptInstall();
        if (outcome === 'dismissed' || outcome === 'unavailable') {
          setShowHelp(true);
          setInstallMsg('L’installation automatique n’a pas démarré : suivez l’installation manuelle ci-dessous.');
        }
      } catch {
        setShowHelp(true);
        setInstallMsg('L’installation automatique a échoué : suivez l’installation manuelle ci-dessous.');
      }
    } else {
      setShowHelp((v) => !v);
    }
  };

  const shareUrl = appPublicUrl();
  const whatsappHref = `https://wa.me/?text=${encodeURIComponent(`${SHARE_TEXT} ${shareUrl}`)}`;

  const shareNative = async () => {
    setShareMsg('');
    // Partage natif disponible : si l'utilisateur ANNULE, on ne copie rien
    // en silence (audit : annuler le partage copiait le lien sans le dire).
    if (navigator.share) {
      try {
        await navigator.share({ title: 'SOUTRAMOTOR', text: SHARE_TEXT, url: shareUrl });
        setShareMsg('✅ Lien partagé.');
      } catch (e) {
        if ((e as { name?: string })?.name === 'AbortError') {
          setShareMsg('Partage annulé — rien n’a été envoyé ni copié.');
        } else {
          setShareMsg('Le partage a échoué. Utilisez le bouton WhatsApp ou copiez l’adresse du navigateur.');
        }
      }
      return;
    }
    // Pas de partage natif : copie explicite, annoncée comme telle.
    try {
      await navigator.clipboard.writeText(`${SHARE_TEXT} ${shareUrl}`);
      setCopied(true);
      setShareMsg('✅ Lien copié — collez-le où vous voulez.');
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setShareMsg(`Copie impossible sur cet appareil. Copiez l’adresse manuellement : ${shareUrl}`);
    }
  };

  // Déjà installée (APK ou PWA) : plus aucune invitation à installer.
  if (installed) return null;

  return (
    <div className="bg-white border border-neutral-200/80 rounded-3xl p-5 shadow-card">
      <div className="flex items-center gap-2.5">
        <span className="w-8 h-8 rounded-full bg-peach flex items-center justify-center shrink-0">
          <Smartphone className="w-4 h-4 text-brand" />
        </span>
        <h3 className="font-display font-extrabold text-ink text-sm">L’application SOUTRAMOTOR</h3>
      </div>

      {installed ? (
        <p className="flex items-center gap-1.5 text-sm text-emerald-700 font-semibold mt-3">
          <CheckCircle2 className="w-4 h-4" /> Application installée sur cet appareil ✅
        </p>
      ) : (
        <>
          <button
            onClick={() => void onInstall()}
            className="w-full mt-3.5 bg-brand hover:bg-brand-dark text-white font-bold py-3 px-4 rounded-full text-sm transition shadow-sm"
          >
            {ios ? '📲 Installer sur l’écran d’accueil (Safari)' : '📲 Installer / Télécharger l’application'}
          </button>
          {installMsg && <p className="text-xs font-semibold text-amber-800 bg-peach border border-peach-border rounded-2xl px-3.5 py-2.5 mt-2">{installMsg}</p>}

          {showHelp && (
            <div className="mt-3 bg-peach border border-peach-border rounded-2xl px-4 py-3 text-[13px] text-neutral-700 leading-relaxed">
              <p className="font-bold text-ink mb-1">Installation manuelle (30 secondes)</p>
              <p>
                <b>Sur Android (Chrome) :</b> touchez le menu <b>⋮</b> en haut à droite du navigateur,
                puis <b>« Installer l’application »</b> ou <b>« Ajouter à l’écran d’accueil »</b>.
              </p>
              <p className="mt-1.5">
                <b>Sur iPhone (Safari) :</b> touchez le bouton <b>Partager</b> (carré avec flèche, en bas),
                puis <b>« Sur l’écran d’accueil »</b>, puis <b>« Ajouter »</b>.
              </p>
              <p className="mt-1.5">
                <b>Sur iPad (Safari) :</b> touchez le bouton <b>Partager</b> en haut à droite de la barre
                d’adresse, puis <b>« Sur l’écran d’accueil »</b>, puis <b>« Ajouter »</b>.
                L’APK Android ne s’installe pas sur iPad/iPhone : c’est cette installation Safari qu’il faut utiliser.
              </p>
              <p className="mt-1.5">
                Sur iPhone/iPad, ouvrez bien le lien dans <b>Safari</b> (pas dans WhatsApp ou Facebook) :
                le bouton « Sur l’écran d’accueil » n’existe que dans Safari.
              </p>
              <p className="mt-1.5">
                L’icône SOUTRAMOTOR apparaîtra sur votre écran d’accueil, comme une vraie application —
                sans passer par le Play Store.
              </p>
            </div>
          )}

          {!ios && (
            <>
              <a
                href={APK_URL}
                download
                className="w-full mt-2.5 bg-ink hover:bg-neutral-800 text-white font-bold py-3 px-4 rounded-full text-sm flex items-center justify-center gap-2 transition"
              >
                <Download className="w-4 h-4" /> Télécharger l’APK Android
              </a>
              <p className="text-[11px] text-neutral-400 mt-2 leading-relaxed">
                Le fichier APK s’installe directement sur Android, sans Play Store.
                Vous pouvez le transférer à un autre téléphone Android par <b>Xender</b> (ou Bluetooth) :
                à l’installation, autorisez les « sources inconnues » si le téléphone le demande.
              </p>
            </>
          )}
          {ios && (
            <p className="text-[11px] text-neutral-400 mt-2 leading-relaxed">
              Sur iPhone/iPad, pas d’APK Android : ouvrez ce lien dans Safari, puis Partager →
              « Sur l’écran d’accueil ».
            </p>
          )}
        </>
      )}

      {/* Partager l'application */}
      <div className="border-t border-neutral-100 mt-4 pt-3.5">
        <div className="text-xs font-bold text-neutral-500 uppercase tracking-wide mb-2">
          Partager l’application
        </div>
        <div className="grid grid-cols-2 gap-2">
          <a
            href={whatsappHref}
            target="_blank"
            rel="noreferrer"
            className="py-2.5 px-3 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 transition"
          >
            <MessageCircle className="w-4 h-4 shrink-0" /> WhatsApp
          </a>
          <button
            onClick={() => void shareNative()}
            className="py-2.5 px-3 rounded-full bg-canvas hover:bg-neutral-200/70 text-ink text-xs font-bold flex items-center justify-center gap-1.5 transition"
          >
            {copied ? <Copy className="w-4 h-4 shrink-0" /> : <Share2 className="w-4 h-4 shrink-0" />}
            {copied ? 'Lien copié ✓' : 'Partager le lien'}
          </button>
        </div>
        {shareMsg && (
          <p className="text-xs font-semibold text-neutral-700 bg-canvas border border-neutral-200 rounded-2xl px-3.5 py-2 mt-2">{shareMsg}</p>
        )}
        {!ios && (
          <p className="text-[11px] text-neutral-400 mt-2 leading-relaxed">
            Astuce Android : le fichier APK peut aussi passer de téléphone à téléphone par Xender —
            pratique pour les livreurs sans connexion.
          </p>
        )}
      </div>
    </div>
  );
}

// ─── Bannière « nouvel APK disponible » (coquille native uniquement) ─────────
// L'APK charge l'app hébergée : le contenu est toujours à jour tout seul.
// Seule une nouvelle coquille justifie un nouvel APK ; dans ce cas,
// /apk/version.json annonce la version et l'app propose le téléchargement.
export function ApkUpdateBanner() {
  // Volontairement désactivé dans l'application.
  //
  // Le contenu (écrans, correctifs) se met à jour tout seul puisque l'APK
  // affiche le site en direct. Cette bannière ne servait qu'à annoncer une
  // nouvelle « coquille » APK, et elle revenait sans cesse sur certains
  // téléphones en se trompant de version installée : elle inquiétait les
  // livreurs pour rien. Le téléchargement de l'APK reste disponible sur le
  // site (page d'accueil, bloc d'installation).
  return null;
}

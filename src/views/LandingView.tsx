import {
  ArrowRight, BadgeCheck, Bike, Camera, ClipboardCheck, Coins, Download,
  IdCard, KeyRound, MapPin, Navigation, Package, PhoneCall, ShieldCheck,
  Smartphone, Star, Wallet, Zap,
} from 'lucide-react';
import { Logo, SupportWhatsAppButton } from '../components/ui';
import InstallAppSection from '../components/InstallApp';

// ─── Page de présentation publique SOUTRAMOTOR ────────────────────────────────
// Affichée aux visiteurs NON connectés (www.soutramotor.com). Les utilisateurs
// déjà connectés — et l'app installée (PWA/APK) — arrivent directement dans
// l'application : voir App.tsx. Les boutons entrent dans le parcours existant
// connexion / inscription (LoginView) avec le rôle présélectionné.

export type LandingIntent = { mode: 'login' | 'signup'; role: 'client' | 'courier' };

const VILLES = ['Abidjan', 'Bouaké', 'Yamoussoukro', 'San Pedro', 'Korhogo', 'Daloa'];

function SectionTitle({ kicker, title }: { kicker: string; title: string }) {
  return (
    <div className="text-center px-2">
      <div className="text-brand font-black text-xs tracking-[0.2em] uppercase">{kicker}</div>
      <h2 className="text-neutral-950 font-black text-2xl leading-tight mt-1.5">{title}</h2>
    </div>
  );
}

function Step({ n, icon: Icon, title, text }: { n: number; icon: typeof Bike; title: string; text: string }) {
  return (
    <div className="flex gap-3.5 bg-white border border-neutral-200 rounded-3xl p-4 shadow-sm">
      <div className="relative shrink-0">
        <div className="bg-brand-light rounded-2xl p-3">
          <Icon className="w-6 h-6 text-brand" />
        </div>
        <span className="absolute -top-1.5 -right-1.5 bg-neutral-950 text-white text-[11px] font-black w-5 h-5 rounded-full flex items-center justify-center">
          {n}
        </span>
      </div>
      <div className="min-w-0">
        <div className="font-black text-neutral-950">{title}</div>
        <p className="text-sm text-neutral-500 leading-relaxed mt-0.5">{text}</p>
      </div>
    </div>
  );
}

export default function LandingView({ onEnter }: { onEnter: (intent: LandingIntent) => void }) {
  const enterCourier = () => onEnter({ mode: 'signup', role: 'courier' });
  const enterClient = () => onEnter({ mode: 'signup', role: 'client' });
  const enterLogin = () => onEnter({ mode: 'login', role: 'client' });

  return (
    <div className="min-h-screen bg-neutral-50">
      <div className="max-w-3xl mx-auto shadow-xl bg-white min-h-screen flex flex-col">
        {/* ── Barre supérieure ── */}
        <header className="bg-neutral-950 px-4 py-3 flex items-center justify-between sticky top-0 z-40">
          <Logo light />
          <button
            onClick={enterLogin}
            className="bg-white/10 hover:bg-white/20 text-white text-sm font-black px-4 py-2 rounded-full transition"
          >
            Se connecter
          </button>
        </header>

        {/* ── Hero ── */}
        <section className="bg-gradient-to-b from-[#FF7A1A] via-brand to-brand-dark text-white px-5 pt-8 pb-0 overflow-hidden">
          <div className="text-center">
            <span className="inline-flex items-center gap-1.5 bg-neutral-950/25 text-white text-xs font-black px-3 py-1.5 rounded-full">
              <Zap className="w-3.5 h-3.5" /> 0 % DE COMMISSION POUR LES LIVREURS
            </span>
            <h1 className="font-black text-[42px] leading-[1.02] tracking-tight mt-4">
              SOUTRAMOTOR<br />EST LÀ !
            </h1>
            <p className="font-bold text-lg mt-2 text-white/95">
              Livraison moto à Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo et Daloa 🇨🇮
            </p>
            <p className="text-white/85 text-sm leading-relaxed mt-2 max-w-md mx-auto">
              Envoie ton colis et suis le livreur sur la carte quand il partage
              sa position GPS. Pour les livreurs : tu gardes <b className="text-white">100 % du prix de tes courses</b>.
            </p>
          </div>

          <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-2.5 mt-6 max-w-md mx-auto">
            <button
              onClick={enterCourier}
              className="bg-neutral-950 hover:bg-neutral-900 text-white font-black py-4 px-4 rounded-2xl text-base flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] transition"
            >
              <Bike className="w-5 h-5 text-brand" /> Je suis livreur
            </button>
            <button
              onClick={enterClient}
              className="bg-white hover:bg-brand-light text-neutral-950 font-black py-4 px-4 rounded-2xl text-base flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] transition"
            >
              <Package className="w-5 h-5 text-brand" /> Envoyer un colis
            </button>
          </div>
          <button onClick={enterLogin} className="block mx-auto mt-3.5 text-white/90 text-sm font-bold underline underline-offset-4">
            J’ai déjà un compte, je me connecte
          </button>

          <img
            src="/mascotte.webp"
            alt="La mascotte SOUTRAMOTOR : l’éléphant orange et sa moto"
            className="w-full max-w-lg mx-auto mt-4 rounded-t-3xl"
            width={900}
            height={685}
            loading="eager"
          />
        </section>

        {/* ── Bandeau confiance ── */}
        <section className="bg-neutral-950 text-white px-5 py-4">
          <div className="grid grid-cols-3 gap-2 text-center max-w-lg mx-auto">
            {[
              { icon: Coins, label: '0 % de commission' },
              { icon: Navigation, label: 'Suivi GPS quand il est partagé' },
              { icon: ShieldCheck, label: 'Documents contrôlés : contrôle automatique + administration' },
            ].map(({ icon: Icon, label }) => (
              <div key={label}>
                <Icon className="w-5 h-5 mx-auto text-brand" />
                <div className="text-[11px] font-bold mt-1 leading-tight">{label}</div>
              </div>
            ))}
          </div>
        </section>

        {/* ── Arguments livreurs ── */}
        <section className="px-5 py-10">
          <SectionTitle kicker="Pour les livreurs" title="Ton argent t’appartient. En entier." />
          <div className="bg-neutral-950 rounded-[2rem] px-5 py-7 mt-6 text-center text-white">
            <div className="font-black text-[64px] leading-none text-brand">0&nbsp;%</div>
            <div className="font-black tracking-[0.25em] text-sm mt-1">DE COMMISSION</div>
            <p className="text-neutral-300 text-sm leading-relaxed mt-4 max-w-md mx-auto">
              Pas de pourcentage pris sur tes courses, jamais. Tu paies un simple
              abonnement de <b className="text-white">2 000 F par mois</b> et
              <b className="text-white"> 100 % du prix de chaque livraison est pour toi</b>.
            </p>
          </div>

          <div className="grid grid-cols-1 min-[520px]:grid-cols-3 gap-2.5 mt-3">
            <div className="bg-brand-light border border-brand/20 rounded-3xl p-4 text-center">
              <Wallet className="w-6 h-6 mx-auto text-brand" />
              <div className="font-black text-neutral-950 mt-2">2 000 F / mois</div>
              <p className="text-xs text-neutral-500 leading-relaxed mt-1">
                Un seul abonnement, payé par <b>MTN Money</b> ou <b>Wave</b>. Activation automatique après confirmation du paiement par l’opérateur.
              </p>
            </div>
            <div className="bg-brand-light border border-brand/20 rounded-3xl p-4 text-center">
              <Coins className="w-6 h-6 mx-auto text-brand" />
              <div className="font-black text-neutral-950 mt-2">Minimum 800 F</div>
              <p className="text-xs text-neutral-500 leading-relaxed mt-1">
                Prix calculé automatiquement selon la distance. Aucune course au rabais.
              </p>
            </div>
            <div className="bg-brand-light border border-brand/20 rounded-3xl p-4 text-center">
              <Zap className="w-6 h-6 mx-auto text-brand" />
              <div className="font-black text-neutral-950 mt-2">Tu es ton patron</div>
              <p className="text-xs text-neutral-500 leading-relaxed mt-1">
                Tu te mets en ligne quand tu veux, tu acceptes les courses que tu veux.
              </p>
            </div>
          </div>

          <button
            onClick={enterCourier}
            className="w-full max-w-md mx-auto mt-5 bg-brand hover:bg-brand-dark text-white font-black py-4 rounded-2xl text-base flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] transition"
          >
            Je m’inscris comme livreur <ArrowRight className="w-5 h-5" />
          </button>
        </section>

        {/* ── Comment ça marche : livreur ── */}
        <section className="px-5 pb-10">
          <SectionTitle kicker="Livreur" title="Comment ça marche" />
          <div className="space-y-2.5 mt-6 max-w-xl mx-auto">
            <Step
              n={1}
              icon={Smartphone}
              title="Inscris-toi et envoie ton dossier"
              text="Numéro de téléphone et mot de passe, puis ton dossier livreur : moto, plaque, photo et pièce d’identité recto + verso. Le contrôle est automatique dès l’envoi, et l’administration tranche en cas de doute ; aucun paiement n’est demandé avant validation. Une fois le badge accordé, active ton abonnement de 2 000 F par MTN Money ou Wave."
            />
            <Step
              n={2}
              icon={Navigation}
              title="Passe en ligne et reçois des courses"
              text="Les demandes des clients de ta ville arrivent sur ton téléphone, avec le prix déjà calculé. Celles de ton secteur sont mises en avant. Tu acceptes, tu appelles le client, tu récupères le colis."
            />
            <Step
              n={3}
              icon={KeyRound}
              title="Livre et saisis le code"
              text="À la remise, le destinataire te donne son code de confirmation. Tu le saisis pour valider la livraison dans l’application. Le paiement de la course se fait entre le client et toi : SOUTRAMOTOR ne prend aucune commission dessus."
            />
          </div>
        </section>

        {/* ── Comment ça marche : client ── */}
        <section className="bg-neutral-950 px-5 py-10">
          <div className="text-center px-2">
            <div className="text-brand font-black text-xs tracking-[0.2em] uppercase">Pour les clients</div>
            <h2 className="text-white font-black text-2xl leading-tight mt-1.5">
              Ton colis livré en moto, en toute confiance
            </h2>
            <p className="text-neutral-400 text-sm leading-relaxed mt-2.5 max-w-md mx-auto">
              Prix affiché avant de commander, position du livreur sur la carte quand il la partage,
              et un code de confirmation pour valider la remise.
            </p>
          </div>
          <div className="space-y-2.5 mt-6 max-w-xl mx-auto">
            <Step
              n={1}
              icon={Package}
              title="Décris ta livraison"
              text="Point de retrait, destination, colis : le prix est calculé automatiquement selon la distance. Tu valides, la demande est proposée aux livreurs abonnés en ligne dans ta ville."
            />
            <Step
              n={2}
              icon={PhoneCall}
              title="Un livreur accepte ta demande"
              text="Tu vois son nom, sa plaque, sa zone et ses notes, ainsi que son badge « identité vérifiée » quand ses documents ont passé le contrôle automatique, avec l’administration qui tranche en cas de doute. Il t’appelle, récupère le colis, et tu peux suivre sa position sur la carte tant qu’il partage son GPS."
            />
            <Step
              n={3}
              icon={ClipboardCheck}
              title="Code de confirmation à la remise"
              text="Tu transmets ton code au destinataire, qui le donne au livreur à la remise : le livreur le saisit pour valider la livraison. Le livreur peut aussi ajouter une photo du colis remis comme preuve. Ensuite, tu peux noter ton livreur."
            />
          </div>
          <button
            onClick={enterClient}
            className="w-full max-w-md mx-auto mt-6 bg-brand hover:bg-brand-dark text-white font-black py-4 rounded-2xl text-base flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] transition"
          >
            Envoyer un colis maintenant <ArrowRight className="w-5 h-5" />
          </button>
        </section>

        {/* ── Sécurité ── */}
        <section className="px-5 py-10">
          <SectionTitle kicker="Sécurité" title="Aucun livreur n’est anonyme" />
          <p className="text-center text-sm text-neutral-500 leading-relaxed mt-3 max-w-md mx-auto">
            Pour passer en ligne, chaque livreur doit fournir sa photo, sa pièce d’identité recto + verso
            et la plaque déclarée de sa moto : contrôle automatique de l’identité, administration en cas de doute ; la plaque n’est pas vérifiée par le badge.
            En cas de problème, l’administration sait quel compte a pris ton colis.
          </p>
          <div className="grid grid-cols-2 min-[520px]:grid-cols-4 gap-2.5 mt-6 max-w-xl mx-auto text-center">
            {[
              { icon: Camera, label: 'Photo du livreur' },
              { icon: IdCard, label: 'Pièce d’identité' },
              { icon: Bike, label: 'Plaque de la moto' },
              { icon: Star, label: 'Notes des clients' },
            ].map(({ icon: Icon, label }) => (
              <div key={label} className="bg-white border border-neutral-200 rounded-3xl py-4 px-2 shadow-sm">
                <Icon className="w-6 h-6 mx-auto text-brand" />
                <div className="text-xs font-black text-neutral-800 mt-2 leading-tight">{label}</div>
              </div>
            ))}
          </div>
          <div className="flex items-start gap-2.5 bg-brand-light border border-brand/20 rounded-3xl p-4 mt-3 max-w-xl mx-auto">
            <BadgeCheck className="w-5 h-5 text-brand shrink-0 mt-0.5" />
            <p className="text-sm text-neutral-600 leading-relaxed">
              <b className="text-neutral-900">Badge « identité vérifiée »</b> : il concerne uniquement la photo et la pièce d’identité — contrôle automatique + administration en cas de doute. La plaque affichée est déclarée par le livreur, non vérifiée par le badge. Tant que ce contrôle n’est pas fait, le profil indique « en vérification ». Le suivi GPS dépend du partage de position du livreur,
              et le code de confirmation valide la remise au destinataire.
            </p>
          </div>
        </section>

        {/* ── Villes ── */}
        <section className="px-5 pb-10">
          <SectionTitle kicker="Couverture" title="6 villes pour commencer" />
          <div className="flex flex-wrap justify-center gap-2 mt-6 max-w-xl mx-auto">
            {VILLES.map((ville) => (
              <span
                key={ville}
                className="inline-flex items-center gap-1.5 bg-neutral-950 text-white font-black text-sm px-4 py-2.5 rounded-full"
              >
                <MapPin className="w-4 h-4 text-brand" /> {ville}
              </span>
            ))}
          </div>
          <p className="text-center text-sm text-neutral-500 leading-relaxed mt-4 max-w-md mx-auto">
            SOUTRAMOTOR fonctionne aujourd’hui à Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo et Daloa.
            Les autres villes ouvriront progressivement : si ta ville n’est pas encore dans la liste,
            les demandes n’y sont pas encore proposées aux livreurs.
          </p>
        </section>

        {/* ── Installation ── */}
        <section className="px-5 pb-10">
          <SectionTitle kicker="Sans Play Store" title="Installation directe, en 30 secondes" />
          <p className="text-center text-sm text-neutral-500 leading-relaxed mt-3 max-w-md mx-auto">
            Pas besoin du Play Store : installe l’application depuis cette page,
            ou, sur Android, télécharge le fichier APK et partage-le de téléphone à téléphone par Xender. Sur iPhone/iPad, utilise Safari → Partager → « Sur l’écran d’accueil ».
          </p>
          <div className="max-w-xl mx-auto mt-6">
            <InstallAppSection />
          </div>
          <p className="flex items-center justify-center gap-1.5 text-xs text-neutral-400 font-semibold mt-3">
            <Download className="w-3.5 h-3.5" /> Android, iPhone et iPad — directement depuis le navigateur
          </p>
        </section>

        {/* ── Conditions, confidentialité, support ── */}
        <section className="px-5 pb-10">
          <SectionTitle kicker="En toute clarté" title="Conditions, confidentialité et support" />
          <div className="space-y-2.5 mt-6 max-w-xl mx-auto text-sm text-neutral-600 leading-relaxed">
            <div className="bg-white border border-neutral-200 rounded-3xl p-4 shadow-sm">
              <h3 className="font-black text-neutral-950">Conditions d’utilisation</h3>
              <p className="mt-1">
                SOUTRAMOTOR met en relation des clients et des livreurs moto indépendants dans les villes
                listées ci-dessus. Le prix de chaque course est calculé par l’application selon la distance
                (minimum 800 F) et revient en entier au livreur : aucune commission n’est prélevée.
                Le livreur paie un abonnement de 2 000 F par mois, activé après confirmation du paiement
                Mobile Money. Le client paie la course directement au livreur, selon ce qu’ils conviennent.
                Le code de confirmation sert uniquement à valider la remise du colis au destinataire :
                il ne déclenche aucun paiement. Ne confie pas de colis interdit ou dangereux, et décris
                honnêtement ce que tu envoies.
              </p>
            </div>
            <div className="bg-white border border-neutral-200 rounded-3xl p-4 shadow-sm">
              <h3 className="font-black text-neutral-950">Confidentialité</h3>
              <p className="mt-1">
                Ton numéro de téléphone sert à créer ton compte et à permettre au client et au livreur
                d’une même course de s’appeler. La photo et la pièce d’identité des livreurs sont demandées
                pour le contrôle d’identité (contrôle automatique + administration en cas de doute) et l’attribution du badge « identité vérifiée » :
                elles ne sont pas affichées aux clients. La position GPS du livreur n’est partagée que
                pendant son activité, pour le suivi de la course en cours ; le lien de suivi public ne
                montre ni numéro de téléphone ni code, et il cesse d’afficher la position après la livraison.
                Pour demander la suppression de ton compte ou de tes documents, contacte le support.
              </p>
            </div>
            <div className="bg-white border border-neutral-200 rounded-3xl p-4 shadow-sm">
              <h3 className="font-black text-neutral-950">Besoin d’aide ?</h3>
              <p className="mt-1">
                Mot de passe oublié, paiement d’abonnement non activé, colis en retard ou problème avec
                un code : écris au support sur WhatsApp en indiquant ton numéro de compte et, si tu en as
                une, la course concernée. Ne communique jamais ton mot de passe, même au support.
              </p>
              <SupportWhatsAppButton className="mt-3" />
            </div>
          </div>
        </section>

        {/* ── Signature ── */}
        <section className="bg-gradient-to-b from-brand to-brand-dark text-white px-5 py-12 text-center">
          <img
            src="/mascotte.webp"
            alt=""
            aria-hidden="true"
            className="w-40 mx-auto rounded-3xl shadow-xl"
            width={900}
            height={685}
            loading="lazy"
          />
          <h2 className="font-black text-3xl leading-tight mt-6">
            Ton abonnement.<br />Tes courses. Tes revenus.
          </h2>
          <p className="font-black text-xl mt-2 text-neutral-950">Rien à partager.</p>
          <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-2.5 mt-7 max-w-md mx-auto">
            <button
              onClick={enterCourier}
              className="bg-neutral-950 hover:bg-neutral-900 text-white font-black py-4 px-4 rounded-2xl text-base flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] transition"
            >
              <Bike className="w-5 h-5 text-brand" /> Je suis livreur
            </button>
            <button
              onClick={enterClient}
              className="bg-white hover:bg-brand-light text-neutral-950 font-black py-4 px-4 rounded-2xl text-base flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] transition"
            >
              <Package className="w-5 h-5 text-brand" /> Envoyer un colis
            </button>
          </div>
        </section>

        <footer className="bg-neutral-950 px-5 py-7 text-center">
          <div className="flex justify-center">
            <Logo light />
          </div>
          <p className="text-neutral-400 text-xs leading-relaxed mt-4 max-w-md mx-auto">
            SOUTRAMOTOR — Livraison moto à Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo et Daloa.
            Abonnement livreur 2 000 F/mois, 0 % de commission, paiement MTN Money et Wave.
          </p>
          <button onClick={enterLogin} className="mt-3 text-brand text-sm font-black underline underline-offset-4">
            Se connecter à mon compte
          </button>
        </footer>
      </div>
    </div>
  );
}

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
      <div className="text-brand font-extrabold text-xs tracking-[0.2em] uppercase">{kicker}</div>
      <h2 className="font-display text-ink font-extrabold text-2xl leading-tight mt-1.5">{title}</h2>
    </div>
  );
}

function Step({ n, icon: Icon, title, text }: { n: number; icon: typeof Bike; title: string; text: string }) {
  return (
    <div className="flex gap-3.5 bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
      <div className="relative shrink-0">
        <div className="bg-peach rounded-2xl p-3 border border-peach-border/60">
          <Icon className="w-6 h-6 text-brand" />
        </div>
        <span className="absolute -top-1.5 -right-1.5 bg-ink text-white text-[11px] font-extrabold w-5 h-5 rounded-full flex items-center justify-center tabular-nums">
          {n}
        </span>
      </div>
      <div className="min-w-0">
        <div className="font-display font-extrabold text-ink">{title}</div>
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
    <div className="min-h-screen bg-canvas">
      <div className="max-w-3xl mx-auto shadow-2xl bg-canvas min-h-screen flex flex-col">
        {/* ── Barre supérieure sombre épurée ── */}
        <header className="y-appbar backdrop-blur border-b border-white/10 px-4 py-3.5 flex items-center justify-between sticky top-0 z-40">
          <Logo light />
          <button
            onClick={enterLogin}
            className="bg-white/10 hover:bg-white/20 text-white text-xs sm:text-sm font-bold px-4 py-2 rounded-full transition whitespace-nowrap"
          >
            Se connecter
          </button>
        </header>

        {/* ── Affiche d’accueil pleine largeur (écran 1 de la maquette) ── */}
        <section className="y-poster relative text-white px-4 pt-4 pb-7 overflow-hidden">
          <div className="relative max-w-lg mx-auto">
            <div className="y-poster-frame">
              <img
                src="/mascotte.webp"
                alt="La mascotte SOUTRAMOTOR : l’éléphant orange et sa moto"
                className="w-full h-auto object-cover"
                width={900}
                height={685}
                loading="eager"
              />
            </div>

            <div className="text-center mt-5">
              <h1 className="y-wordmark text-[40px] sm:text-[46px]">
                SOUTRA<span className="text-brand">MOTOR</span>
              </h1>
              <p className="font-semibold text-[15px] sm:text-base text-white mt-2 leading-snug">
                Livraison rapide, sécurisée et partout en Côte d’Ivoire
              </p>
              <p className="text-neutral-400 text-[13px] leading-relaxed mt-2 max-w-md mx-auto">
                Envoie ton colis et suis le livreur sur la carte quand il partage sa position GPS.
                Pour les livreurs : tu gardes <b className="text-white">100 % du prix de tes courses</b>.
              </p>
            </div>

            <div className="mt-5 grid grid-cols-4 gap-2 text-center">
              {[
                { icon: Zap, label: 'Rapidité' },
                { icon: ShieldCheck, label: 'Sécurité' },
                { icon: BadgeCheck, label: 'Confiance' },
                { icon: Navigation, label: 'Côte d’Ivoire' },
              ].map(({ icon: Icon, label }) => (
                <div key={label} className="rounded-2xl bg-white/5 border border-white/10 py-2.5 px-1">
                  <Icon className="w-[18px] h-[18px] mx-auto text-brand" />
                  <div className="text-[10px] font-bold text-white mt-1 leading-tight">{label}</div>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-5">
              <button
                onClick={enterClient}
                className="bg-brand hover:bg-brand-dark text-white font-bold p-1.5 pr-4 rounded-full text-sm flex items-center justify-between gap-2 shadow-lg active:scale-[0.99] transition"
              >
                <span className="w-10 h-10 rounded-full bg-white text-ink flex items-center justify-center shrink-0">
                  <Package className="w-5 h-5 text-brand" />
                </span>
                <span className="font-display font-extrabold text-[15px] whitespace-nowrap">Commander maintenant</span>
                <ArrowRight className="w-4 h-4 shrink-0" />
              </button>
              <button
                onClick={enterCourier}
                className="bg-white/10 hover:bg-white/15 border border-white/15 text-white font-bold p-1.5 pr-4 rounded-full text-sm flex items-center justify-between gap-2 shadow-lg active:scale-[0.99] transition"
              >
                <span className="w-10 h-10 rounded-full bg-brand text-white flex items-center justify-center shrink-0">
                  <Bike className="w-5 h-5" />
                </span>
                <span className="font-display font-extrabold text-[15px] whitespace-nowrap">Je suis livreur</span>
                <ArrowRight className="w-4 h-4 shrink-0 text-neutral-300" />
              </button>
            </div>

            <div className="flex justify-center gap-1.5 mt-4" aria-hidden="true">
              <span className="w-5 h-1.5 rounded-full bg-brand" />
              <span className="w-1.5 h-1.5 rounded-full bg-white/30" />
              <span className="w-1.5 h-1.5 rounded-full bg-white/30" />
            </div>

            <button
              onClick={enterLogin}
              className="block mx-auto mt-4 text-neutral-300 hover:text-white text-sm font-semibold underline underline-offset-4 transition"
            >
              J’ai déjà un compte, je me connecte
            </button>
          </div>
        </section>

        {/* ── Bandeau confiance ── */}
        <section className="bg-ink border-t border-white/10 text-white px-5 py-4">
          <div className="grid grid-cols-3 gap-2 text-center max-w-lg mx-auto">
            {[
              { icon: Coins, label: '0 % de commission' },
              { icon: Navigation, label: 'Suivi GPS quand il est partagé' },
              { icon: ShieldCheck, label: 'Documents contrôlés : contrôle automatique + administration' },
            ].map(({ icon: Icon, label }) => (
              <div key={label} className="px-1">
                <Icon className="w-5 h-5 mx-auto text-brand" />
                <div className="text-[11px] font-semibold text-neutral-200 mt-1.5 leading-tight">{label}</div>
              </div>
            ))}
          </div>
        </section>

        {/* ── Arguments livreurs ── */}
        <section className="px-5 py-10">
          <SectionTitle kicker="Pour les livreurs" title="Ton argent t’appartient. En entier." />
          <div className="bg-ink rounded-3xl px-5 py-7 mt-6 text-center text-white shadow-card">
            <div className="font-display font-extrabold text-[64px] leading-none text-brand tabular-nums">0&nbsp;%</div>
            <div className="font-extrabold tracking-[0.25em] text-xs text-neutral-300 mt-1.5">DE COMMISSION</div>
            <p className="text-neutral-300 text-sm leading-relaxed mt-4 max-w-md mx-auto">
              Pas de pourcentage pris sur tes courses, jamais. Tu paies un simple
              abonnement de <b className="text-white">2 000 F par mois</b> et
              <b className="text-white"> 100 % du prix de chaque livraison est pour toi</b>.
            </p>
          </div>

          <div className="grid grid-cols-1 min-[520px]:grid-cols-3 gap-3 mt-3">
            <div className="bg-peach border border-peach-border rounded-3xl p-4 text-center">
              <div className="w-10 h-10 rounded-full bg-white flex items-center justify-center mx-auto shadow-sm">
                <Wallet className="w-5 h-5 text-brand" />
              </div>
              <div className="font-display font-extrabold text-ink mt-2.5">2 000 F / mois</div>
              <p className="text-xs text-neutral-600 leading-relaxed mt-1">
                Un seul abonnement, payé par <b>MTN Money</b> ou <b>Wave</b>. Activation automatique après confirmation du paiement par l’opérateur.
              </p>
            </div>
            <div className="bg-peach border border-peach-border rounded-3xl p-4 text-center">
              <div className="w-10 h-10 rounded-full bg-white flex items-center justify-center mx-auto shadow-sm">
                <Coins className="w-5 h-5 text-brand" />
              </div>
              <div className="font-display font-extrabold text-ink mt-2.5">Minimum 800 F</div>
              <p className="text-xs text-neutral-600 leading-relaxed mt-1">
                Prix calculé automatiquement selon la distance. Aucune course au rabais.
              </p>
            </div>
            <div className="bg-peach border border-peach-border rounded-3xl p-4 text-center">
              <div className="w-10 h-10 rounded-full bg-white flex items-center justify-center mx-auto shadow-sm">
                <Zap className="w-5 h-5 text-brand" />
              </div>
              <div className="font-display font-extrabold text-ink mt-2.5">Tu es ton patron</div>
              <p className="text-xs text-neutral-600 leading-relaxed mt-1">
                Tu te mets en ligne quand tu veux, tu acceptes les courses que tu veux.
              </p>
            </div>
          </div>

          <button
            onClick={enterCourier}
            className="w-full max-w-md mx-auto mt-5 bg-brand hover:bg-brand-dark text-white font-bold p-1.5 pr-5 rounded-full text-sm flex items-center justify-between gap-2 shadow-lg active:scale-[0.99] transition"
          >
            <span className="w-10 h-10 rounded-full bg-white text-brand flex items-center justify-center shrink-0">
              <Bike className="w-5 h-5" />
            </span>
            <span className="font-display font-extrabold text-base">Je m’inscris comme livreur</span>
            <ArrowRight className="w-5 h-5 shrink-0" />
          </button>
        </section>

        {/* ── Comment ça marche : livreur ── */}
        <section className="px-5 pb-10">
          <SectionTitle kicker="Livreur" title="Comment ça marche" />
          <div className="space-y-3 mt-6 max-w-xl mx-auto">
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
        <section className="bg-ink px-5 py-10">
          <div className="text-center px-2">
            <div className="text-brand font-extrabold text-xs tracking-[0.2em] uppercase">Pour les clients</div>
            <h2 className="font-display text-white font-extrabold text-2xl leading-tight mt-1.5">
              Ton colis livré en moto, en toute confiance
            </h2>
            <p className="text-neutral-400 text-sm leading-relaxed mt-2.5 max-w-md mx-auto">
              Prix affiché avant de commander, position du livreur sur la carte quand il la partage,
              et un code de confirmation pour valider la remise.
            </p>
          </div>
          <div className="space-y-3 mt-6 max-w-xl mx-auto">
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
            className="w-full max-w-md mx-auto mt-6 bg-brand hover:bg-brand-dark text-white font-bold p-1.5 pr-5 rounded-full text-sm flex items-center justify-between gap-2 shadow-lg active:scale-[0.99] transition"
          >
            <span className="w-10 h-10 rounded-full bg-white text-brand flex items-center justify-center shrink-0">
              <Package className="w-5 h-5" />
            </span>
            <span className="font-display font-extrabold text-base">Envoyer un colis maintenant</span>
            <ArrowRight className="w-5 h-5 shrink-0" />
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
              <div key={label} className="bg-white border border-neutral-200/80 rounded-3xl py-4 px-2 shadow-card">
                <div className="w-10 h-10 rounded-full bg-peach flex items-center justify-center mx-auto">
                  <Icon className="w-5 h-5 text-brand" />
                </div>
                <div className="text-xs font-bold text-ink mt-2 leading-tight">{label}</div>
              </div>
            ))}
          </div>
          <div className="flex items-start gap-3 bg-peach border border-peach-border rounded-3xl p-4 mt-3 max-w-xl mx-auto">
            <BadgeCheck className="w-5 h-5 text-brand shrink-0 mt-0.5" />
            <p className="text-sm text-neutral-700 leading-relaxed">
              <b className="text-ink">Badge « identité vérifiée »</b> : il concerne uniquement la photo et la pièce d’identité — contrôle automatique + administration en cas de doute. La plaque affichée est déclarée par le livreur, non vérifiée par le badge. Tant que ce contrôle n’est pas fait, le profil indique « en vérification ». Le suivi GPS dépend du partage de position du livreur,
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
                className="inline-flex items-center gap-1.5 bg-ink text-white font-bold text-sm px-4 py-2.5 rounded-full shadow-sm"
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
          <div className="space-y-3 mt-6 max-w-xl mx-auto text-sm text-neutral-600 leading-relaxed">
            <div className="bg-white border border-neutral-200/80 rounded-3xl p-5 shadow-card">
              <h3 className="font-display font-extrabold text-ink">Conditions d’utilisation</h3>
              <p className="mt-1.5">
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
            <div className="bg-white border border-neutral-200/80 rounded-3xl p-5 shadow-card">
              <h3 className="font-display font-extrabold text-ink">Confidentialité</h3>
              <p className="mt-1.5">
                Ton numéro de téléphone sert à créer ton compte et à permettre au client et au livreur
                d’une même course de s’appeler. La photo et la pièce d’identité des livreurs sont demandées
                pour le contrôle d’identité (contrôle automatique + administration en cas de doute) et l’attribution du badge « identité vérifiée » :
                elles ne sont pas affichées aux clients. La position GPS du livreur n’est partagée que
                pendant son activité, pour le suivi de la course en cours ; le lien de suivi public ne
                montre ni numéro de téléphone ni code, et il cesse d’afficher la position après la livraison.
                Pour demander la suppression de ton compte ou de tes documents, contacte le support.
              </p>
            </div>
            <div className="bg-white border border-neutral-200/80 rounded-3xl p-5 shadow-card">
              <h3 className="font-display font-extrabold text-ink">Besoin d’aide ?</h3>
              <p className="mt-1.5">
                Mot de passe oublié, paiement d’abonnement non activé, colis en retard ou problème avec
                un code : écris au support sur WhatsApp en indiquant ton numéro de compte et, si tu en as
                une, la course concernée. Ne communique jamais ton mot de passe, même au support.
              </p>
              <SupportWhatsAppButton className="mt-3.5" />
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
          <h2 className="font-display font-extrabold text-3xl leading-tight mt-6">
            Ton abonnement.<br />Tes courses. Tes revenus.
          </h2>
          <p className="font-display font-extrabold text-xl mt-2 text-ink">Rien à partager.</p>
          <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-3 mt-7 max-w-md mx-auto">
            <button
              onClick={enterCourier}
              className="bg-ink hover:bg-neutral-900 text-white font-bold p-1.5 pr-4 rounded-full text-sm flex items-center justify-between gap-2 shadow-lg active:scale-[0.99] transition"
            >
              <span className="w-9 h-9 rounded-full bg-brand text-white flex items-center justify-center shrink-0">
                <Bike className="w-4 h-4" />
              </span>
              <span className="font-extrabold">Je suis livreur</span>
              <ArrowRight className="w-4 h-4 shrink-0" />
            </button>
            <button
              onClick={enterClient}
              className="bg-white hover:bg-peach text-ink font-bold p-1.5 pr-4 rounded-full text-sm flex items-center justify-between gap-2 shadow-lg active:scale-[0.99] transition"
            >
              <span className="w-9 h-9 rounded-full bg-peach text-brand flex items-center justify-center shrink-0">
                <Package className="w-4 h-4" />
              </span>
              <span className="font-extrabold">Envoyer un colis</span>
              <ArrowRight className="w-4 h-4 shrink-0" />
            </button>
          </div>
        </section>

        <footer className="bg-ink px-5 py-8 text-center">
          <div className="flex justify-center">
            <Logo light />
          </div>
          <p className="text-neutral-400 text-xs leading-relaxed mt-4 max-w-md mx-auto">
            SOUTRAMOTOR — Livraison moto à Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo et Daloa.
            Abonnement livreur 2 000 F/mois, 0 % de commission, paiement MTN Money et Wave.
          </p>
          <button onClick={enterLogin} className="mt-3 text-brand text-sm font-bold underline underline-offset-4">
            Se connecter à mon compte
          </button>
        </footer>
      </div>
    </div>
  );
}

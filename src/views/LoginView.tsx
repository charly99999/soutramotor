import { useState } from 'react';
import { ArrowLeft, Bike, Eye, EyeOff, Lock, Package, ShieldCheck, Smartphone, User } from 'lucide-react';
import { useStore } from '../store';
import { Logo, SupportWhatsAppButton, withTimeout } from '../components/ui';
import { frenchServerError, normalizeCiPhone } from '../lib/supabase';
import InstallAppSection from '../components/InstallApp';

// Écran d'accueil PRODUCTION : connexion / inscription par numéro de
// téléphone + mot de passe. Les comptes vivent dans Supabase Auth
// (e-mail synthétique phone{numéro}@soutramotor.app — voir lib/supabase.ts) ;
// l'inscription passe par l'Edge Function « register-user ».
export default function LoginView({
  initialMode = 'login',
  initialRole = 'client',
  onBack,
}: {
  initialMode?: 'login' | 'signup';
  initialRole?: 'client' | 'courier';
  onBack?: () => void;
} = {}) {
  const store = useStore();
  const { signIn, signUp } = store;
  const [mode, setMode] = useState<'login' | 'signup'>(initialMode);
  const [role, setRole] = useState<'client' | 'courier'>(initialRole);
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showForgot, setShowForgot] = useState(false);
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotMsg, setForgotMsg] = useState('');
  const [forgotBusy, setForgotBusy] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // Validation locale AVANT tout appel réseau : numéro ivoirien à 10 chiffres
  // (préfixes mobiles/fixes CI acceptés : 01, 05, 07, 21, 22, 23, 24, 25, 27…),
  // nom, mot de passe et sa confirmation à l’inscription.
  const validate = (): string | null => {
    const national = normalizeCiPhone(phone);
    if (!national) return 'Numéro invalide : entre un numéro ivoirien à 10 chiffres (ex. 07 07 07 07 07), avec ou sans +225.';
    if (!/^(01|05|07|21|22|23|24|25|27)/.test(national)) {
      return 'Ce numéro ne ressemble pas à un numéro ivoirien : vérifie les 10 chiffres (ex. 07 07 07 07 07).';
    }
    if (!password) return 'Entre ton mot de passe.';
    if (mode === 'signup') {
      if (name.trim().length < 2) return 'Entre ton nom (2 caractères minimum).';
      if (name.trim().length > 80) return 'Nom trop long : 80 caractères maximum.';
      if (password.length < 8) return 'Mot de passe trop court : 8 caractères minimum.';
      if (password !== password2) return 'Les deux mots de passe ne sont pas identiques : vérifie la confirmation.';
      if (recoveryEmail.trim().length > 120) return 'E-mail de récupération trop long : 120 caractères maximum.';
      if (recoveryEmail.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(recoveryEmail.trim())) {
        return 'L’e-mail de récupération n’est pas valide : corrige-le ou laisse le champ vide.';
      }
    }
    return null;
  };

  // Messages du serveur traduits sans énumération de comptes : on ne dit
  // jamais si un numéro est déjà inscrit ou non, et on distingue un problème
  // de connexion d’un refus d’identifiants.
  const friendlyError = (raw: string): string => {
    const t = raw.toLowerCase();
    if (/fetch|network|connexion|internet|timeout|failed to|load failed/.test(t)) {
      return 'Problème de connexion : vérifie ton internet puis réessaie. Ton compte n’est pas en cause.';
    }
    if (mode === 'login' && /incorrect|invalid|identifiant|mot de passe|numéro/.test(t)) {
      return 'Numéro ou mot de passe incorrect. Vérifie tes informations, ou utilise « Mot de passe oublié ? » ci-dessous.';
    }
    if (mode === 'signup' && /déjà|already|existe|409|registered|utilisé/.test(t)) {
      return 'L’inscription n’a pas pu aboutir avec ces informations. Si tu as déjà un compte, connecte-toi ; sinon, vérifie ton numéro et réessaie.';
    }
    return frenchServerError(raw, 'L’opération n’a pas abouti. Vérifie les informations puis réessaie.');
  };

  const submit = async () => {
    if (busy) return;
    const invalid = validate();
    if (invalid) { setError(invalid); return; }
    setError('');
    setBusy(true);
    try {
      const err = await withTimeout(
        mode === 'login' ? signIn(phone, password) : signUp(phone, password, name, role),
        20_000,
      );
      if (err) {
        setError(friendlyError(err));
        return;
      }
      // Inscription réussie : enregistrer l’e-mail de récupération si fourni.
      // S’il est absent ou si l’enregistrement échoue, avertissement visible
      // et persistant après le changement d’écran (bandeau dans App.tsx).
      if (mode === 'signup') {
        let recoverySaved = false;
        if (recoveryEmail.trim()) {
          const value = recoveryEmail.trim().toLowerCase();
          try {
            const res = await withTimeout(Promise.resolve(store.setRecoveryEmail(value)), 8_000);
            recoverySaved = res === null;
            if (!recoverySaved) setError(`Compte créé, mais e-mail de récupération non enregistré : ${res}`);
          } catch {
            setError('Compte créé, mais e-mail de récupération non enregistré (connexion). Ajoute-le dans Sécurité de ton compte.');
          }
        }
        try {
          if (recoverySaved) window.sessionStorage.removeItem('soutra-recovery-email-warning');
          else window.sessionStorage.setItem('soutra-recovery-email-warning', '1');
        } catch { /* le message ci-dessus reste visible si l’écran ne change pas */ }
      }
      // En cas de succès, la session change et App.tsx affiche l'espace du rôle.
    } catch {
      setError('Problème de connexion : le serveur n’a pas répondu. Vérifie ton internet puis réessaie.');
    } finally {
      setBusy(false);
    }
  };

  // Mot de passe oublié : AUCUN lien automatique (compte identifié par le
  // téléphone). L’e-mail enregistré est une preuve d’identité auprès du
  // support, qui vérifie puis réinitialise. Aucune énumération de comptes.
  const submitForgot = async () => {
    if (forgotBusy) return;
    const email = forgotEmail.trim().toLowerCase();
    if (email.length > 120) {
      setForgotMsg('E-mail trop long : 120 caractères maximum.');
      return;
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      setForgotMsg('Vérifie l’e-mail de récupération que tu avais enregistré, ou laisse le champ vide et contacte directement le support.');
      return;
    }
    setForgotBusy(true);
    setForgotMsg('');
    try {
      const msg = await withTimeout(Promise.resolve(store.requestPasswordReset(email)), 15_000);
      setForgotMsg(msg ?? 'Aucun lien automatique ne peut être envoyé : contacte le support WhatsApp ci-dessous depuis le numéro du compte.');
    } catch {
      setForgotMsg('Aucun lien automatique ne peut être envoyé : ton compte est identifié par ton numéro de téléphone, et l’e-mail de récupération n’est qu’une preuve d’identité. Contacte le support WhatsApp ci-dessous depuis le numéro du compte, en indiquant cet e-mail si tu en avais enregistré un.');
    } finally {
      setForgotBusy(false);
    }
  };

  const inputWrap =
    'mt-1.5 flex items-center gap-2 border-2 border-neutral-200 rounded-2xl px-3 focus-within:border-brand';
  const inputCls = 'w-full py-3 outline-none font-semibold text-neutral-900 placeholder:font-normal bg-transparent';

  return (
    <div className="min-h-screen bg-neutral-950 flex flex-col">
      <div className="px-6 pt-10 pb-6">
        {onBack && (
          <button
            onClick={onBack}
            className="flex items-center gap-1.5 text-neutral-400 hover:text-white text-sm font-bold mb-5 transition"
          >
            <ArrowLeft className="w-4 h-4" /> Retour à la présentation
          </button>
        )}
        <Logo light />
        <h1 className="text-white text-2xl font-black mt-8 leading-tight">
          Tes colis livrés en moto,<br />dans <span className="text-brand">6 villes de Côte d’Ivoire</span>.
        </h1>
        <p className="text-neutral-400 text-sm mt-3 leading-relaxed">
          Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo et Daloa.
          Les clients postent leur livraison, les livreurs abonnés en ligne la prennent en charge.
        </p>
        <div className="grid grid-cols-3 gap-2 mt-6 text-center">
          {[
            { icon: Package, label: '0 % de commission' },
            { icon: Bike, label: 'Documents des livreurs contrôlés' },
            { icon: ShieldCheck, label: 'Code de confirmation' },
          ].map(({ icon: Icon, label }) => (
            <div key={label} className="bg-neutral-900 rounded-xl py-3 px-1">
              <Icon className="w-5 h-5 mx-auto text-brand" />
              <div className="text-[10px] text-neutral-300 font-semibold mt-1.5 leading-tight">{label}</div>
            </div>
          ))}
        </div>
      </div>

      <div className="bg-white rounded-t-3xl flex-1 px-6 pt-6 pb-8">
        {/* Onglets Connexion / Inscription */}
        <div className="grid grid-cols-2 gap-2 p-1 bg-neutral-100 rounded-2xl">
          <button
            onClick={() => { setMode('login'); setError(''); }}
            className={`py-2.5 rounded-xl font-bold text-sm transition ${mode === 'login' ? 'bg-neutral-900 text-white shadow' : 'text-neutral-500'}`}
          >
            Connexion
          </button>
          <button
            onClick={() => { setMode('signup'); setError(''); }}
            className={`py-2.5 rounded-xl font-bold text-sm transition ${mode === 'signup' ? 'bg-brand text-white shadow' : 'text-neutral-500'}`}
          >
            Inscription
          </button>
        </div>

        {/* Choix du rôle — inscription uniquement */}
        {mode === 'signup' && (
          <div className="grid grid-cols-2 gap-2 mt-3">
            <button
              onClick={() => setRole('client')}
              className={`py-2.5 rounded-xl font-bold text-sm border-2 transition ${role === 'client' ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-200 text-neutral-500'}`}
            >
              Je suis client
            </button>
            <button
              onClick={() => setRole('courier')}
              className={`py-2.5 rounded-xl font-bold text-sm border-2 transition ${role === 'courier' ? 'border-brand bg-brand text-white' : 'border-neutral-200 text-neutral-500'}`}
            >
              Je suis livreur
            </button>
          </div>
        )}

        {mode === 'signup' && (
          <label className="block mt-5">
            <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Ton nom</span>
            <div className={inputWrap}>
              <User className="w-5 h-5 text-neutral-400 shrink-0" />
              <input
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
                placeholder={role === 'courier' ? 'Ex. Kouadio N’Guessan (80 caractères max)' : 'Ex. Aïcha Koné (80 caractères max)'}
                className={inputCls}
              />
            </div>
          </label>
        )}

        <label className="block mt-5">
          <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Numéro de téléphone</span>
          <div className={inputWrap}>
            <Smartphone className="w-5 h-5 text-neutral-400 shrink-0" />
            <input
              value={phone}
              maxLength={20}
              onChange={(e) => setPhone(e.target.value)}
              inputMode="tel"
              autoComplete="tel"
              placeholder="07 07 07 07 07"
              className={inputCls}
            />
          </div>
        </label>

        <label className="block mt-4">
          <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Mot de passe</span>
          <div className={inputWrap}>
            <Lock className="w-5 h-5 text-neutral-400 shrink-0" />
            <input
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === 'signup' ? '8 caractères minimum' : 'Ton mot de passe'}
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
              className={inputCls}
            />
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              className="text-neutral-400 shrink-0"
              aria-label={showPassword ? 'Masquer le mot de passe' : 'Afficher le mot de passe'}
            >
              {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
            </button>
          </div>
        </label>

        {mode === 'signup' && (
          <>
            <label className="block mt-4">
              <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Confirme ton mot de passe</span>
              <div className={inputWrap}>
                <Lock className="w-5 h-5 text-neutral-400 shrink-0" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={password2}
                  onChange={(e) => setPassword2(e.target.value)}
                  placeholder="Retape le même mot de passe"
                  autoComplete="new-password"
                  onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
                  className={inputCls}
                />
              </div>
            </label>
            <label className="block mt-4">
              <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">E-mail de récupération (recommandé)</span>
              <div className={inputWrap}>
                <Smartphone className="w-5 h-5 text-neutral-400 shrink-0" />
                <input
                  type="email"
                  value={recoveryEmail}
                  maxLength={120}
                  onChange={(e) => setRecoveryEmail(e.target.value)}
                  placeholder="ton@email.ci — preuve d’identité (120 caractères max)"
                  autoComplete="email"
                  className={inputCls}
                />
              </div>
              <span className="text-[11px] text-neutral-400 mt-1 block">
                E-mail de récupération (optionnel) : conservé dans ton profil comme preuve d’identité auprès du support. Aucun lien automatique ne peut y être envoyé, et ta connexion se fait toujours par téléphone.
              </span>
            </label>
          </>
        )}

        {mode === 'login' && (
          <button
            type="button"
            onClick={() => { setShowForgot((v) => !v); setForgotMsg(''); }}
            className="mt-3 text-sm font-black text-brand-dark underline underline-offset-4"
          >
            Mot de passe oublié ?
          </button>
        )}
        {mode === 'login' && showForgot && (
          <div className="mt-3 bg-brand-light border border-brand/30 rounded-2xl p-4">
            <p className="text-sm font-black text-neutral-900">Mot de passe oublié : comment récupérer ton compte</p>
            <p className="text-xs text-neutral-600 mt-1 leading-relaxed">
              Aucun lien automatique ne peut être envoyé : ton compte est identifié par ton numéro
              de téléphone. Si tu avais enregistré un e-mail de récupération, indique-le ici comme
              preuve d’identité, puis contacte le support WhatsApp depuis le numéro du compte :
              l’administration vérifiera ton identité avant de réinitialiser ton mot de passe.
            </p>
            <input
              type="email"
              value={forgotEmail}
              maxLength={120}
              onChange={(e) => setForgotEmail(e.target.value)}
              placeholder="Ton e-mail de récupération, si tu en avais enregistré un (120 max)"
              autoComplete="email"
              className="mt-3 w-full border-2 border-white rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 focus:border-brand text-sm bg-white"
            />
            <button
              type="button"
              onClick={() => void submitForgot()}
              disabled={forgotBusy}
              className="w-full mt-2 bg-neutral-900 disabled:bg-neutral-400 text-white font-black py-3 rounded-xl text-sm transition"
            >
              {forgotBusy ? 'Patiente…' : 'Voir comment récupérer mon compte'}
            </button>
            {forgotMsg && <p className="text-xs font-semibold text-neutral-700 mt-2 leading-relaxed">{forgotMsg}</p>}
            <p className="text-xs text-neutral-600 mt-3 leading-relaxed">
              Tu n’avais pas enregistré d’e-mail ? Le support peut t’aider sur WhatsApp.
              Ne communique jamais ton mot de passe, même au support.
            </p>
            <SupportWhatsAppButton
              className="mt-2"
              message={`Bonjour SOUTRAMOTOR, j’ai oublié mon mot de passe${normalizeCiPhone(phone) ? ` (mon numéro : ${normalizeCiPhone(phone)})` : ''}. Pouvez-vous m’aider ?`}
            />
          </div>
        )}

        {error && <p className="text-red-600 text-sm mt-3 font-medium">{error}</p>}

        <button
          onClick={() => void submit()}
          disabled={busy}
          className="w-full mt-6 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-black py-3.5 rounded-2xl text-base transition"
        >
          {busy
            ? 'Patiente…'
            : mode === 'login'
              ? 'Se connecter'
              : role === 'courier'
                ? 'Créer mon compte livreur'
                : 'Créer mon compte'}
        </button>

        <div className="mt-6 bg-brand-light rounded-2xl p-4 text-xs text-neutral-600 leading-relaxed">
          {mode === 'signup' ? (
            <>
              <p className="font-bold text-neutral-800 mb-1">Ton compte est lié à ton numéro</p>
              <p>Ton numéro de téléphone et ton mot de passe suffisent pour te connecter. Ajoute un e-mail de récupération comme preuve d’identité : aucun lien automatique ne peut y être envoyé, le support vérifiera ton identité en cas d’oubli.</p>
              {role === 'courier' && (
                <p className="mt-1">Livreur : après l’inscription, complète ton profil (moto, photo, pièce d’identité) puis active ton abonnement de <b>2 000 F / mois</b> — 0 % de commission, tu gardes 100 % du prix de tes livraisons. Le badge « identité vérifiée » arrive après la vérification automatique IA photo/pièce (administration en cas de doute) ; la plaque reste déclarée, non vérifiée.</p>
              )}
            </>
          ) : (
            <>
              <p className="font-bold text-neutral-800 mb-1">Mot de passe oublié ?</p>
              <p>Aucun lien automatique ne peut être envoyé. Utilise « Mot de passe oublié ? » ci-dessus, puis contacte le support sur WhatsApp depuis le numéro du compte, avec ton e-mail de récupération comme preuve si tu en avais enregistré un.</p>
            </>
          )}
        </div>

        {/* Télécharger / partager l'application (sans Play Store) */}
        <div className="mt-6">
          <InstallAppSection />
        </div>
      </div>
    </div>
  );
}

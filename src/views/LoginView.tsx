import { useState } from 'react';
import { ArrowLeft, ArrowRight, Bike, Eye, EyeOff, Lock, Package, ShieldCheck, Smartphone, User } from 'lucide-react';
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

  // Mot de passe oublié (rang 21) : numéro + e-mail de récupération
  // enregistré → lien de réinitialisation envoyé à cet e-mail par
  // l'Edge Function password-reset. Réponse générique anti-énumération.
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
      const msg = await withTimeout(Promise.resolve(store.requestPasswordReset(phone, email)), 15_000);
      setForgotMsg(msg ?? 'Si ce numéro et cet e-mail correspondent à un compte, un lien vient d’être envoyé à cet e-mail.');
    } catch {
      setForgotMsg('Problème de connexion : vérifie ton internet puis réessaie, ou contacte le support WhatsApp ci-dessous depuis le numéro du compte.');
    } finally {
      setForgotBusy(false);
    }
  };

  const inputWrap =
    'mt-1.5 flex items-center gap-2.5 border border-neutral-200/90 bg-canvas rounded-2xl px-3.5 focus-within:border-brand focus-within:bg-white focus-within:ring-2 focus-within:ring-brand/15 transition';
  const inputCls = 'w-full py-3 outline-none font-semibold text-ink placeholder:font-normal bg-transparent text-sm';

  return (
    <div className="min-h-screen bg-ink">
      <div className="max-w-md mx-auto min-h-screen flex flex-col bg-ink relative overflow-hidden">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 -right-24 w-72 h-72 rounded-full bg-brand/20 blur-3xl"
        />

        <div className="relative px-6 pt-8 pb-7">
          {onBack && (
            <button
              onClick={onBack}
              className="inline-flex items-center gap-2 bg-white/10 hover:bg-white/15 text-white text-xs font-bold px-3.5 py-2 rounded-full mb-5 transition"
            >
              <ArrowLeft className="w-4 h-4" /> Retour à la présentation
            </button>
          )}
          <Logo light />
          <h1 className="font-display text-white text-[26px] font-extrabold mt-7 leading-tight tracking-tight">
            Tes colis livrés en moto,<br />dans <span className="text-brand">6 villes de Côte d’Ivoire</span>.
          </h1>
          <p className="text-neutral-400 text-sm mt-2.5 leading-relaxed">
            Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo et Daloa.
            Les clients postent leur livraison, les livreurs abonnés en ligne la prennent en charge.
          </p>
          <div className="grid grid-cols-3 gap-2 mt-5 text-center">
            {[
              { icon: Package, label: '0 % de commission' },
              { icon: Bike, label: 'Documents des livreurs contrôlés' },
              { icon: ShieldCheck, label: 'Code de confirmation' },
            ].map(({ icon: Icon, label }) => (
              <div key={label} className="bg-white/[0.06] border border-white/10 rounded-2xl py-3 px-1.5">
                <Icon className="w-5 h-5 mx-auto text-brand" />
                <div className="text-[10px] text-neutral-300 font-semibold mt-1.5 leading-tight">{label}</div>
              </div>
            ))}
          </div>
        </div>

        <div className="relative bg-white rounded-t-[32px] flex-1 px-6 pt-6 pb-8 shadow-2xl">
          {/* Onglets Connexion / Inscription */}
          <div className="grid grid-cols-2 gap-1.5 p-1.5 bg-canvas rounded-full border border-neutral-200/70">
            <button
              onClick={() => { setMode('login'); setError(''); }}
              className={`py-2.5 rounded-full font-bold text-sm transition ${mode === 'login' ? 'bg-ink text-white shadow-sm' : 'text-neutral-500 hover:text-ink'}`}
            >
              Connexion
            </button>
            <button
              onClick={() => { setMode('signup'); setError(''); }}
              className={`py-2.5 rounded-full font-bold text-sm transition ${mode === 'signup' ? 'bg-brand text-white shadow-sm' : 'text-neutral-500 hover:text-ink'}`}
            >
              Inscription
            </button>
          </div>

          {/* Choix du rôle — inscription uniquement */}
          {mode === 'signup' && (
            <div className="grid grid-cols-2 gap-2 mt-3.5">
              <button
                onClick={() => setRole('client')}
                className={`py-2.5 rounded-full font-bold text-sm border transition ${role === 'client' ? 'border-ink bg-ink text-white shadow-sm' : 'border-neutral-200 bg-white text-neutral-600'}`}
              >
                Je suis client
              </button>
              <button
                onClick={() => setRole('courier')}
                className={`py-2.5 rounded-full font-bold text-sm border transition ${role === 'courier' ? 'border-brand bg-brand text-white shadow-sm' : 'border-neutral-200 bg-white text-neutral-600'}`}
              >
                Je suis livreur
              </button>
            </div>
          )}

          {mode === 'signup' && role === 'courier' && (
            <div className="mt-4">
              <div className="flex items-center gap-2">
                {[1, 2, 3].map((n) => (
                  <div key={n} className="flex-1">
                    <div className={`h-1.5 rounded-full ${n === 1 ? 'bg-brand' : 'bg-neutral-200'}`} />
                    <div className={`text-[10px] font-bold mt-1.5 ${n === 1 ? 'text-ink' : 'text-neutral-400'}`}>
                      {n === 1 ? 'Compte' : n === 2 ? 'Documents' : 'Véhicule'}
                    </div>
                  </div>
                ))}
              </div>
              <p className="text-[11px] text-neutral-500 font-semibold mt-2">
                Étape 1 sur 3 · Ton compte. Ensuite : tes documents, puis ta moto.
              </p>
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
                className="text-neutral-400 hover:text-ink shrink-0"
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
                    placeholder="ton@email.ci — pour recevoir le lien si tu oublies ton mot de passe"
                    autoComplete="email"
                    className={inputCls}
                  />
                </div>
                <span className="text-[11px] text-neutral-400 mt-1.5 block leading-relaxed">
                  E-mail de récupération (fortement recommandé) : si tu oublies ton mot de passe, le lien de réinitialisation sera envoyé à cette adresse. Ta connexion se fait toujours par téléphone.
                </span>
              </label>
            </>
          )}

          {mode === 'login' && (
            <button
              type="button"
              onClick={() => { setShowForgot((v) => !v); setForgotMsg(''); }}
              className="mt-3.5 text-sm font-bold text-brand-dark underline underline-offset-4"
            >
              Mot de passe oublié ?
            </button>
          )}
          {mode === 'login' && showForgot && (
            <div className="mt-3 bg-peach border border-peach-border rounded-3xl p-4">
              <p className="text-sm font-extrabold text-ink">Mot de passe oublié : comment récupérer ton compte</p>
              <p className="text-xs text-neutral-600 mt-1 leading-relaxed">
                Entre ton numéro de téléphone du compte (ci-dessus) et l’e-mail de récupération
                que tu avais enregistré : si les deux correspondent, un lien de réinitialisation
                sera envoyé à cet e-mail. Clique dessus pour choisir un nouveau mot de passe.
              </p>
              <input
                type="email"
                value={forgotEmail}
                maxLength={120}
                onChange={(e) => setForgotEmail(e.target.value)}
                placeholder="Ton e-mail de récupération, si tu en avais enregistré un (120 max)"
                autoComplete="email"
                className="mt-3 w-full border border-peach-border rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink focus:border-brand text-sm bg-white"
              />
              <button
                type="button"
                onClick={() => void submitForgot()}
                disabled={forgotBusy}
                className="w-full mt-2.5 bg-ink hover:bg-neutral-800 disabled:bg-neutral-400 text-white font-bold py-3 rounded-full text-sm transition"
              >
                {forgotBusy ? 'Patiente…' : 'Recevoir le lien de réinitialisation'}
              </button>
              {forgotMsg && <p className="text-xs font-semibold text-neutral-700 mt-2 leading-relaxed">{forgotMsg}</p>}
              <p className="text-xs text-neutral-600 mt-3 leading-relaxed">
                Tu n’avais pas enregistré d’e-mail ? Le support peut t’aider sur WhatsApp.
                Ne communique jamais ton mot de passe, même au support.
              </p>
              <SupportWhatsAppButton
                className="mt-2.5"
                message={`Bonjour SOUTRAMOTOR, j’ai oublié mon mot de passe${normalizeCiPhone(phone) ? ` (mon numéro : ${normalizeCiPhone(phone)})` : ''}. Pouvez-vous m’aider ?`}
              />
            </div>
          )}

          {error && <p className="text-red-600 text-sm mt-3 font-semibold">{error}</p>}

          <button
            onClick={() => void submit()}
            disabled={busy}
            className="w-full mt-6 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-bold p-1.5 pr-5 rounded-full text-base transition shadow-lg flex items-center justify-between gap-2 active:scale-[0.99]"
          >
            <span className="w-10 h-10 rounded-full bg-white text-brand flex items-center justify-center shrink-0">
              {role === 'courier' && mode === 'signup' ? <Bike className="w-5 h-5" /> : <Package className="w-5 h-5" />}
            </span>
            <span className="font-display font-extrabold">
              {busy
                ? 'Patiente…'
                : mode === 'login'
                  ? 'Se connecter'
                  : role === 'courier'
                    ? 'Créer mon compte livreur'
                    : 'Créer mon compte'}
            </span>
            <ArrowRight className="w-5 h-5 shrink-0" />
          </button>

          <div className="mt-6 bg-peach border border-peach-border rounded-3xl p-4 text-xs text-neutral-600 leading-relaxed">
            {mode === 'signup' ? (
              <>
                <p className="font-bold text-ink mb-1">Ton compte est lié à ton numéro</p>
                <p>Ton numéro de téléphone et ton mot de passe suffisent pour te connecter. Ajoute un e-mail de récupération : en cas d’oubli, le lien pour créer un nouveau mot de passe y sera envoyé.</p>
                {role === 'courier' && (
                  <p className="mt-1.5">Livreur : après l’inscription, complète ton profil (moto, photo, pièce d’identité) puis active ton abonnement de <b>2 000 F / mois</b> — 0 % de commission, tu gardes 100 % du prix de tes livraisons. Le badge « identité vérifiée » arrive après la vérification automatique IA photo/pièce (administration en cas de doute) ; la plaque reste déclarée, non vérifiée.</p>
                )}
              </>
            ) : (
              <>
                <p className="font-bold text-ink mb-1">Mot de passe oublié ?</p>
                <p>Utilise « Mot de passe oublié ? » ci-dessus : le lien de réinitialisation sera envoyé à ton e-mail de récupération enregistré. Sans e-mail enregistré, contacte le support sur WhatsApp depuis le numéro du compte.</p>
              </>
            )}
          </div>

          {/* Télécharger / partager l'application (sans Play Store) */}
          <div className="mt-6">
            <InstallAppSection />
          </div>
        </div>
      </div>
    </div>
  );
}

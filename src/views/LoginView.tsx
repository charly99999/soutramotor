import { useState } from 'react';
import { ArrowLeft, Bike, Eye, EyeOff, Lock, Package, ShieldCheck, Smartphone, User } from 'lucide-react';
import { useStore } from '../store';
import { Logo } from '../components/ui';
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
  const { signIn, signUp } = useStore();
  const [mode, setMode] = useState<'login' | 'signup'>(initialMode);
  const [role, setRole] = useState<'client' | 'courier'>(initialRole);
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy) return;
    setError('');
    setBusy(true);
    const err =
      mode === 'login'
        ? await signIn(phone, password)
        : await signUp(phone, password, name, role);
    setBusy(false);
    if (err) setError(err);
    // En cas de succès, la session change et App.tsx affiche l'espace du rôle.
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
          Vos colis livrés en moto,<br />partout en <span className="text-brand">Côte d'Ivoire</span>.
        </h1>
        <p className="text-neutral-400 text-sm mt-3 leading-relaxed">
          Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo, Daloa…
          Les clients postent leur livraison, les livreurs abonnés la prennent en charge.
        </p>
        <div className="grid grid-cols-3 gap-2 mt-6 text-center">
          {[
            { icon: Package, label: '0 % de commission' },
            { icon: Bike, label: 'Livreurs vérifiés' },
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
            <span className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Votre nom</span>
            <div className={inputWrap}>
              <User className="w-5 h-5 text-neutral-400 shrink-0" />
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={role === 'courier' ? 'Ex. Kouadio N’Guessan' : 'Ex. Aïcha Koné'}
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
              placeholder={mode === 'signup' ? '6 caractères minimum' : 'Votre mot de passe'}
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

        {error && <p className="text-red-600 text-sm mt-3 font-medium">{error}</p>}

        <button
          onClick={() => void submit()}
          disabled={busy}
          className="w-full mt-6 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-black py-3.5 rounded-2xl text-base transition"
        >
          {busy
            ? 'Patientez…'
            : mode === 'login'
              ? 'Se connecter'
              : role === 'courier'
                ? 'Créer mon compte livreur'
                : 'Créer mon compte'}
        </button>

        <div className="mt-6 bg-brand-light rounded-2xl p-4 text-xs text-neutral-600 leading-relaxed">
          {mode === 'signup' ? (
            <>
              <p className="font-bold text-neutral-800 mb-1">Votre compte est lié à votre numéro</p>
              <p>Pas d’e-mail, pas de SMS : votre numéro de téléphone et votre mot de passe suffisent, ici et à chaque connexion.</p>
              {role === 'courier' && (
                <p className="mt-1">Livreurs : après l’inscription, complétez votre profil (moto, photo, pièce d’identité) puis activez l’abonnement de <b>2 000 F / mois</b> — 0 % de commission, vous gardez 100 % du prix de vos livraisons.</p>
              )}
            </>
          ) : (
            <>
              <p className="font-bold text-neutral-800 mb-1">Mot de passe oublié ?</p>
              <p>Contactez l’administration SOUTRAMOTOR en donnant votre numéro : votre compte y est lié, la réinitialisation se fait par l’admin.</p>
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

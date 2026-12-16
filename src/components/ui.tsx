import { useState } from 'react';
import { BadgeCheck, Clock, MapPin, MessageCircle, Package, RefreshCw, Star } from 'lucide-react';
import type { DeliverySpeed, DeliveryStatus } from '../types';
import { STATUS_LABELS, SUPPORT_WHATSAPP_INTL } from '../types';
import { useStore } from '../store';
import { frenchServerError, requireSupabase } from '../lib/supabase';

// ─── Helpers partagés des écrans client / livreur ────────────────────────────

/** Lien WhatsApp du support officiel, message pré-rempli (sans données sensibles). */
export function supportWhatsAppUrl(message = 'Bonjour SOUTRAMOTOR, j’ai besoin d’aide.') {
  return `https://wa.me/${SUPPORT_WHATSAPP_INTL}?text=${encodeURIComponent(message)}`;
}

export function SupportWhatsAppButton({
  message,
  label = 'Contacter le support sur WhatsApp',
  className = '',
}: {
  message?: string;
  label?: string;
  className?: string;
}) {
  return (
    <a
      href={supportWhatsAppUrl(message)}
      target="_blank"
      rel="noreferrer"
      className={`w-full bg-green-600 hover:bg-green-700 text-white font-black py-3 rounded-2xl flex items-center justify-center gap-2 transition ${className}`}
    >
      <MessageCircle className="w-5 h-5" /> {label}
    </a>
  );
}

/** Actualisation manuelle : utilise refresh() du store si présent, sinon refreshData(). */
export function RefreshButton({ className = '' }: { className?: string }) {
  const store = useStore() as unknown as Record<string, unknown>;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const onClick = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      // refreshOrThrow en priorité : un échec de chargement doit être
      // visible, pas avalé comme un succès.
      const fn = (store.refreshOrThrow ?? store.refresh ?? store.refreshData) as (() => Promise<void>) | undefined;
      if (!fn) throw new Error('refresh indisponible');
      await withTimeout(Promise.resolve(fn.call(store)), 20_000);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className={`inline-flex flex-col items-end gap-1 shrink-0 ${className}`}>
      <button
        type="button"
        onClick={() => void onClick()}
        disabled={busy}
        className="inline-flex items-center gap-1.5 bg-white border-2 border-neutral-200 hover:border-brand disabled:opacity-50 text-neutral-700 font-black text-xs px-3 py-2 rounded-xl transition"
      >
        <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
        {busy ? 'Actualisation…' : 'Actualiser'}
      </button>
      {failed && <span className="text-[11px] font-semibold text-red-600">Actualisation impossible : vérifie ta connexion.</span>}
    </span>
  );
}

/**
 * Badge livreur honnête : « vérifié » seulement si le contrôle automatique
 * IA (administration en cas de doute) a validé les documents côté serveur.
 * Dossier complet mais pas encore contrôlé = « en vérification », jamais
 * « vérifié ».
 */
export function CourierVerificationBadge({
  verified,
  docsComplete,
  className = '',
}: {
  verified?: boolean | null;
  docsComplete?: boolean;
  className?: string;
}) {
  if (verified) {
    return (
      <span className={`inline-flex items-center gap-1 text-[11px] font-black bg-green-100 text-green-700 px-2 py-0.5 rounded-full ${className}`}>
        <BadgeCheck className="w-3.5 h-3.5" /> Identité vérifiée
      </span>
    );
  }
  if (docsComplete) {
    return (
      <span className={`inline-flex items-center gap-1 text-[11px] font-black bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full ${className}`}>
        <Clock className="w-3.5 h-3.5" /> Vérification automatique IA (administration en cas de doute)
      </span>
    );
  }
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] font-black bg-neutral-100 text-neutral-600 px-2 py-0.5 rounded-full ${className}`}>
      <Clock className="w-3.5 h-3.5" /> Dossier à compléter
    </span>
  );
}

/** Course avec délai : rejette après `ms` au lieu d’attendre indéfiniment. */
export function withTimeout<T>(promise: Promise<T>, ms = 12_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value); },
      (err) => { window.clearTimeout(timer); reject(err); },
    );
  });
}

/**
 * Sécurité du compte (connecté) : e-mail de récupération + changement de mot
 * de passe. Utilise les fonctions du store si elles existent, sinon les RPC /
 * l’API Auth Supabase directement. Aucun succès n’est affiché sans réponse
 * positive du serveur.
 */
export function AccountSecurity() {
  const store = useStore() as unknown as Record<string, unknown>;
  const profile = store.currentProfile as { recoveryEmail?: string | null } | null | undefined;
  const [savedEmail, setSavedEmail] = useState<string>(profile?.recoveryEmail ?? '');
  const [email, setEmail] = useState<string>(profile?.recoveryEmail ?? '');
  const [currentPassword, setCurrentPassword] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'email' | 'password' | null>(null);

  const saveEmail = async () => {
    if (busy) return;
    const value = email.trim().toLowerCase();
    if (value.length > 120) {
      setError('E-mail trop long : 120 caractères maximum.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) {
      setError('Entre un e-mail valide : il servira de preuve d’identité auprès du support (aucun lien automatique).');
      return;
    }
    setBusy('email'); setError(''); setMsg('');
    try {
      const fn = store.setRecoveryEmail as ((e: string) => Promise<unknown>) | undefined;
      if (fn) {
        const res = await withTimeout(Promise.resolve(fn.call(store, value)));
        if (res === false || (typeof res === 'string' && res)) throw new Error('refusé');
      } else {
        const { error: rpcError } = await withTimeout(
          Promise.resolve(requireSupabase().rpc('set_recovery_email', { p_email: value })),
        );
        if (rpcError) throw rpcError;
      }
      setSavedEmail(value);
      setEmail(value);
      setMsg('E-mail de récupération enregistré dans ton profil. Attention : aucun lien automatique ne peut y être envoyé (ton compte est identifié par ton téléphone) — il servira de preuve d’identité auprès du support si tu perds ton mot de passe. Ta connexion par téléphone ne change pas.');
    } catch (e) {
      setError(`L’e-mail de récupération n’est pas enregistré : ${frenchServerError(e, 'vérifie ta connexion et réessaie, ou contacte le support.')}`);
    } finally {
      setBusy(null);
    }
  };

  const savePassword = async () => {
    if (busy) return;
    if (!currentPassword) { setError('Saisis ton mot de passe actuel pour le changer.'); return; }
    if (password.length < 8) { setError('Mot de passe trop court : 8 caractères minimum.'); return; }
    if (password !== password2) { setError('Les deux mots de passe ne sont pas identiques.'); return; }
    setBusy('password'); setError(''); setMsg('');
    try {
      const fn = store.changePassword as ((p: string, c?: string) => Promise<unknown>) | undefined;
      if (fn) {
        const res = await withTimeout(Promise.resolve(fn.call(store, password, currentPassword)));
        if (typeof res === 'string' && res) { setError(res); return; }
        if (res === false) throw new Error('refusé');
      } else {
        const { error: authError } = await withTimeout(
          Promise.resolve(requireSupabase().auth.updateUser({ password })),
        );
        if (authError) throw authError;
      }
      setMsg('Mot de passe modifié. Utilise le nouveau à ta prochaine connexion.');
      setCurrentPassword(''); setPassword(''); setPassword2('');
    } catch {
      setError('Le mot de passe n’a pas pu être modifié. Vérifie ta connexion et réessaie.');
    } finally {
      setBusy(null);
    }
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm bg-white';
  return (
    <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
      <h3 className="font-black text-neutral-900">Sécurité de ton compte</h3>
      <p className="text-xs text-neutral-500 mt-1 leading-relaxed">
        Ajoute un e-mail de récupération : si tu oublies ton mot de passe, le lien de
        réinitialisation sera envoyé à cette adresse (ton compte reste identifié par ton téléphone).
        Enregistrer cet e-mail ne change pas ta connexion par téléphone.
      </p>
      <div className="flex gap-2 mt-3">
        <input value={email} maxLength={120} onChange={(e) => setEmail(e.target.value)} type="email" autoComplete="email"
          placeholder="Ton e-mail de récupération (120 caractères max)" className={`${inputCls} flex-1 min-w-0`} />
        <button onClick={() => void saveEmail()} disabled={busy !== null}
          className="bg-neutral-900 disabled:bg-neutral-300 text-white font-black px-3 rounded-xl text-sm shrink-0">
          {busy === 'email' ? '…' : 'Enregistrer'}
        </button>
      </div>
      <input value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} type="password" autoComplete="current-password"
        placeholder="Mot de passe actuel" className={`${inputCls} mt-3`} />
      <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-2 mt-2">
        <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" autoComplete="new-password"
          placeholder="Nouveau mot de passe (8 caractères minimum)" className={inputCls} />
        <input value={password2} onChange={(e) => setPassword2(e.target.value)} type="password" autoComplete="new-password"
          placeholder="Confirme le nouveau mot de passe" className={inputCls} />
      </div>
      <button onClick={() => void savePassword()} disabled={busy !== null}
        className="w-full mt-2 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-black py-2.5 rounded-xl text-sm transition">
        {busy === 'password' ? 'Modification…' : 'Changer mon mot de passe'}
      </button>
      {savedEmail ? (
        <p className="text-xs font-semibold text-green-800 bg-green-50 border border-green-200 rounded-xl px-3 py-2 mt-2">
          ✅ E-mail de récupération déjà enregistré : {savedEmail}
        </p>
      ) : (
        <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 mt-2">
          ⚠️ Aucun e-mail de récupération enregistré pour le moment.
        </p>
      )}
      {msg && <p className="text-xs font-semibold text-green-700 mt-2">{msg}</p>}
      {error && <p className="text-xs font-semibold text-red-600 mt-2">{error}</p>}
    </div>
  );
}

export function Logo({ light = false }: { light?: boolean }) {
  return (
    <div className="flex items-center gap-2.5">
      <div className="w-11 h-11 rounded-2xl overflow-hidden bg-brand ring-2 ring-white/20 shadow-lg shadow-brand/30 shrink-0">
        <img
          src="/logo-elephant.webp"
          alt="SOUTRAMOTOR"
          className="w-full h-full object-cover"
          width={44}
          height={44}
          loading="eager"
          decoding="async"
        />
      </div>
      <div className="leading-none">
        <div className={`font-black text-xl tracking-tight ${light ? 'text-white' : 'text-neutral-900'}`}>
          SOUTRA<span className="text-brand">MOTOR</span>
        </div>
        <div className={`text-[9px] font-bold tracking-[0.2em] mt-1 ${light ? 'text-neutral-400' : 'text-neutral-500'}`}>
          LIVRAISON MOTO · CÔTE D&apos;IVOIRE
        </div>
      </div>
    </div>
  );
}

export function StatusBadge({ status }: { status: DeliveryStatus }) {
  // Libellés locaux en repli : un statut ajouté côté serveur (ex. restitution)
  // ne doit jamais casser l’affichage ni montrer un libellé mensonger.
  const labels: Record<string, string> = {
    ...STATUS_LABELS,
    restitution: 'Restitution en cours',
    en_restitution: 'Restitution en cours',
    a_restituer: 'À restituer',
    probleme: 'Problème signalé',
  };
  const colors: Record<string, string> = {
    en_attente: 'bg-amber-100 text-amber-800',
    acceptee: 'bg-blue-100 text-blue-800',
    recuperee: 'bg-indigo-100 text-indigo-800',
    en_route: 'bg-brand-light text-brand-dark',
    livree: 'bg-green-100 text-green-800',
    annulee: 'bg-neutral-200 text-neutral-600',
    restitution: 'bg-red-100 text-red-700',
    en_restitution: 'bg-red-100 text-red-700',
    a_restituer: 'bg-red-100 text-red-700',
    probleme: 'bg-red-100 text-red-700',
  };
  return (
    <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${colors[status] ?? 'bg-neutral-100 text-neutral-600'}`}>
      {labels[status] ?? `Statut inconnu : ${status}`}
    </span>
  );
}

/** Badge vitesse de la course : URGENT bien visible, STANDARD discret. */
export function SpeedBadge({ speed }: { speed: DeliverySpeed }) {
  return speed === 'urgent' ? (
    <span className="text-[11px] font-black bg-red-600 text-white px-2 py-0.5 rounded-full">⚡ URGENT</span>
  ) : (
    <span className="text-[11px] font-bold bg-neutral-100 text-neutral-600 px-2 py-0.5 rounded-full">STANDARD</span>
  );
}

export function Stars({ value, onRate, size = 18 }: { value: number; onRate?: (n: number) => void; size?: number }) {
  return (
    <div className="flex items-center gap-0.5">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          disabled={!onRate}
          onClick={() => onRate?.(n)}
          className={onRate ? 'cursor-pointer' : 'cursor-default'}
          aria-label={`${n} étoile(s)`}
        >
          <Star
            style={{ width: size, height: size }}
            className={n <= Math.round(value) ? 'fill-amber-400 text-amber-400' : 'text-neutral-300'}
          />
        </button>
      ))}
    </div>
  );
}

export function AddressLine({ icon, label, sub }: { icon: 'pickup' | 'dropoff'; label: string; sub?: string }) {
  return (
    <div className="flex items-start gap-2">
      {icon === 'pickup' ? (
        <Package className="w-4 h-4 mt-0.5 text-neutral-700 shrink-0" />
      ) : (
        <MapPin className="w-4 h-4 mt-0.5 text-brand shrink-0" />
      )}
      <div className="min-w-0">
        <div className="text-sm font-medium text-neutral-800 leading-snug">{label}</div>
        {sub && <div className="text-xs text-neutral-500">{sub}</div>}
      </div>
    </div>
  );
}

export function EmptyState({ text }: { text: string }) {
  return (
    <div className="text-center py-10 px-6">
      <Package className="w-10 h-10 mx-auto text-neutral-300" />
      <p className="mt-3 text-sm text-neutral-500">{text}</p>
    </div>
  );
}

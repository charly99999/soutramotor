import { useState } from 'react';
import {
  BadgeCheck, Check, Clock, Home, MapPin, MessageCircle, Package, RefreshCw, Star, Truck,
} from 'lucide-react';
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
      className={`w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-3 px-4 rounded-full flex items-center justify-center gap-2 transition shadow-sm whitespace-nowrap ${className}`}
    >
      <MessageCircle className="w-4 h-4 shrink-0" /> <span>{label}</span>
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
        className="inline-flex items-center gap-1.5 bg-white border border-neutral-200/90 hover:border-brand disabled:opacity-50 text-ink font-bold text-xs px-3.5 py-2 rounded-full shadow-sm transition whitespace-nowrap"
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
      <span className={`inline-flex items-center gap-1 text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200/70 px-2.5 py-1 rounded-full ${className}`}>
        <BadgeCheck className="w-3.5 h-3.5 shrink-0" /> Identité vérifiée
      </span>
    );
  }
  if (docsComplete) {
    return (
      <span className={`inline-flex items-center gap-1 text-[11px] font-bold bg-peach text-brand-dark border border-peach-border px-2.5 py-1 rounded-full ${className}`}>
        <Clock className="w-3.5 h-3.5 shrink-0" /> Vérification automatique IA (administration en cas de doute)
      </span>
    );
  }
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] font-bold bg-neutral-100 text-neutral-600 px-2.5 py-1 rounded-full ${className}`}>
      <Clock className="w-3.5 h-3.5 shrink-0" /> Dossier à compléter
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
    'w-full border border-neutral-200 rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink placeholder:font-normal focus:border-brand focus:ring-2 focus:ring-brand/15 text-sm bg-canvas transition';
  return (
    <div className="bg-white border border-neutral-200/80 rounded-3xl p-5 shadow-card">
      <h3 className="font-display font-extrabold text-ink">Sécurité de ton compte</h3>
      <p className="text-xs text-neutral-500 mt-1 leading-relaxed">
        Ajoute un e-mail de récupération : si tu oublies ton mot de passe, le lien de
        réinitialisation sera envoyé à cette adresse (ton compte reste identifié par ton téléphone).
        Enregistrer cet e-mail ne change pas ta connexion par téléphone.
      </p>
      <div className="flex gap-2 mt-3">
        <input value={email} maxLength={120} onChange={(e) => setEmail(e.target.value)} type="email" autoComplete="email"
          placeholder="Ton e-mail de récupération (120 caractères max)" className={`${inputCls} flex-1 min-w-0`} />
        <button onClick={() => void saveEmail()} disabled={busy !== null}
          className="bg-ink hover:bg-neutral-800 disabled:bg-neutral-300 text-white font-bold px-4 rounded-2xl text-sm shrink-0 transition">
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
        className="w-full mt-3 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-bold py-3 rounded-full text-sm transition shadow-sm">
        {busy === 'password' ? 'Modification…' : 'Changer mon mot de passe'}
      </button>
      {savedEmail ? (
        <p className="text-xs font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-2xl px-3.5 py-2.5 mt-3">
          ✅ E-mail de récupération déjà enregistré : {savedEmail}
        </p>
      ) : (
        <p className="text-xs font-semibold text-amber-800 bg-peach border border-peach-border rounded-2xl px-3.5 py-2.5 mt-3">
          ⚠️ Aucun e-mail de récupération enregistré pour le moment.
        </p>
      )}
      {msg && <p className="text-xs font-semibold text-emerald-700 mt-2">{msg}</p>}
      {error && <p className="text-xs font-semibold text-red-600 mt-2">{error}</p>}
    </div>
  );
}

export function Logo({ light = false }: { light?: boolean }) {
  return (
    <div className="flex items-center gap-2.5">
      <img
        src="/logo-elephant.webp"
        alt=""
        aria-hidden="true"
        className="w-10 h-10 rounded-2xl object-cover shrink-0 shadow-sm"
      />
      <div className="leading-none">
        <div className={`font-display font-extrabold text-lg tracking-tight ${light ? 'text-white' : 'text-ink'}`}>
          SOUTRA<span className="text-brand">MOTOR</span>
        </div>
        <div className={`text-[10px] font-semibold tracking-widest mt-0.5 ${light ? 'text-neutral-400' : 'text-neutral-500'}`}>
          LIVRAISON MOTO — CÔTE D'IVOIRE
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
    en_attente: 'bg-white/90 text-amber-800 border border-amber-200/80',
    acceptee: 'bg-blue-50 text-blue-700 border border-blue-200/70',
    recuperee: 'bg-indigo-50 text-indigo-700 border border-indigo-200/70',
    en_route: 'bg-white/95 text-brand-dark border border-peach-border',
    livree: 'bg-emerald-50 text-emerald-700 border border-emerald-200/70',
    annulee: 'bg-neutral-100 text-neutral-600',
    restitution: 'bg-red-50 text-red-700 border border-red-200/70',
    en_restitution: 'bg-red-50 text-red-700 border border-red-200/70',
    a_restituer: 'bg-red-50 text-red-700 border border-red-200/70',
    probleme: 'bg-red-50 text-red-700 border border-red-200/70',
  };
  return (
    <span className={`text-[11px] font-bold px-2.5 py-1 rounded-full whitespace-nowrap shrink-0 ${colors[status] ?? 'bg-neutral-100 text-neutral-600'}`}>
      {labels[status] ?? `Statut inconnu : ${status}`}
    </span>
  );
}

/** Badge vitesse de la course : URGENT bien visible, STANDARD discret. */
export function SpeedBadge({ speed }: { speed: DeliverySpeed }) {
  return speed === 'urgent' ? (
    <span className="text-[11px] font-extrabold bg-red-600 text-white px-2.5 py-0.5 rounded-full whitespace-nowrap shrink-0">⚡ URGENT</span>
  ) : (
    <span className="text-[11px] font-bold bg-neutral-100 text-neutral-600 px-2.5 py-0.5 rounded-full whitespace-nowrap shrink-0">STANDARD</span>
  );
}

/** Stepper horizontal 4 étapes inspiré du mockup (pêche/orange). */
export function DeliveryProgressStepper({ status }: { status: DeliveryStatus }) {
  if (status === 'annulee' || status === 'a_restituer') return null;
  const idx =
    status === 'livree' ? 3
      : status === 'recuperee' || status === 'en_route' ? 2
        : status === 'acceptee' ? 1
          : 0;
  const steps = [
    { key: 'attente', Icon: Check },
    { key: 'acceptee', Icon: Truck },
    { key: 'route', Icon: Package },
    { key: 'livree', Icon: Home },
  ];
  return (
    <div className="flex items-center w-full">
      {steps.map(({ key, Icon }, i) => {
        const done = i < idx || status === 'livree';
        const active = i === idx && status !== 'livree';
        return (
          <div key={key} className={`flex items-center ${i < steps.length - 1 ? 'flex-1' : ''}`}>
            <div
              className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 transition ${
                done
                  ? 'bg-brand text-white shadow-sm'
                  : active
                    ? 'bg-brand text-white ring-4 ring-brand/20 shadow-sm'
                    : 'bg-white text-neutral-700 border border-neutral-200/80'
              }`}
            >
              {done && i < idx ? <Check className="w-4 h-4 stroke-[2.8]" /> : <Icon className="w-4 h-4" />}
            </div>
            {i < steps.length - 1 && (
              <div
                className={`flex-1 h-0 border-t-2 border-dashed mx-1.5 ${
                  i < idx || status === 'livree' ? 'border-brand' : 'border-neutral-300/80'
                }`}
              />
            )}
          </div>
        );
      })}
    </div>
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
    <div className="flex items-start gap-2.5">
      {icon === 'pickup' ? (
        <span className="w-7 h-7 rounded-full bg-neutral-100 flex items-center justify-center shrink-0 mt-0.5">
          <Package className="w-3.5 h-3.5 text-ink" />
        </span>
      ) : (
        <span className="w-7 h-7 rounded-full bg-peach flex items-center justify-center shrink-0 mt-0.5">
          <MapPin className="w-3.5 h-3.5 text-brand" />
        </span>
      )}
      <div className="min-w-0">
        {sub && <div className="text-[11px] font-semibold text-neutral-400 leading-tight">{sub}</div>}
        <div className="text-sm font-semibold text-ink leading-snug">{label}</div>
      </div>
    </div>
  );
}

export function EmptyState({ text }: { text: string }) {
  return (
    <div className="bg-white border border-neutral-200/70 rounded-3xl text-center py-10 px-6 shadow-card">
      <div className="w-12 h-12 rounded-2xl bg-peach flex items-center justify-center mx-auto">
        <Package className="w-6 h-6 text-brand" />
      </div>
      <p className="mt-3 text-sm font-medium text-neutral-500">{text}</p>
    </div>
  );
}

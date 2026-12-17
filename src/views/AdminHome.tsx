import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, BadgeCheck, Ban, Bike, CheckCircle2, ClipboardList, Eye, EyeOff,
  LifeBuoy, Phone, RefreshCw, Search, ShieldCheck, Ticket, Users, Wallet,
} from 'lucide-react';
import { useStore, cancellationRate, formatPrice, formatDate, formatDateTime, isSubscriptionActive, isToday, withServerTimeout } from '../store';
import type { ReportStatus } from '../types';
import { SUBSCRIPTION_PRICE } from '../types';
import { AddressLine, EmptyState, Stars, StatusBadge } from '../components/ui';
import { frenchServerError, supabase } from '../lib/supabase';
import { resolveDocumentUrl } from '../lib/documents';

// ─── Admin SOUTRAMOTOR (correction audit 2026-12-14) ─────────────────────────
// Principes appliqués ici :
//  • Le badge « identité vérifiée » ne se pose qu'APRÈS visualisation réelle de la
//    photo + pièce d'identité (RPC get_courier_documents, admin uniquement),
//    via admin_verify_courier. Valider un abonnement ne vérifie personne.
//  • Suspension via suspend_courier (drapeau serveur) : un paiement ne
//    doit pas la lever. Dé-suspension explicite, même RPC.
//  • Revenus via admin_revenue_stats() — jamais « validés × 2 000 ».
//  • Listes chargées par pages de 100 côté serveur + recherche nom/téléphone,
//    total affiché : plus de plafond silencieux à 1 000 lignes du store.
//  • Code de confirmation masqué par défaut, révélé à la demande (admin).
//  • File « courses coincées », onglet paiements SasPay (sessions,
//    événements non rapprochés, activations), erreurs toujours affichées,
//    doubles clics gardés (boutons désactivés pendant l'action).
// Les RPC ci-dessus viennent de la migration parallèle : si l'une n'est pas
// encore appliquée en base, l'écran affiche l'erreur honnêtement au lieu de
// simuler un succès.

type Tab = 'dashboard' | 'livreurs' | 'coincees' | 'livraisons' | 'paiements' | 'support' | 'promos';
const PAGE_SIZE = 100;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const REPORT_CATEGORY_LABELS: Record<string, string> = {
  retard: 'Livraison en retard', code: 'Problème de code', colis: 'Colis perdu / abîmé',
  comportement: 'Comportement', paiement: 'Paiement / prix', autre: 'Autre',
  course: 'Course', compte: 'Compte',
};

function errText(e: unknown): string {
  // Erreurs serveur traduites en français simple (détail en console).
  if (!e) return 'Erreur inconnue.';
  if (typeof e === 'string') return frenchServerError(e, e);
  const o = e as Row;
  return frenchServerError(o.message ?? o.error_description ?? o.details ?? e);
}
function cleanSearch(q: string): string {
  return q.replace(/[,()%_\\]/g, ' ').trim();
}
function ageLabel(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ageMs = Date.now() - new Date(iso).getTime();
  if (ageMs < -60000) return 'heure incohérente (horloge décalée)';
  const secs = Math.max(0, Math.round(ageMs / 1000));
  if (secs < 60) return `il y a ${secs} s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `il y a ${mins} min`;
  const h = Math.floor(mins / 60);
  if (h < 48) return `il y a ${h} h ${String(mins % 60).padStart(2, '0')}`;
  return `il y a ${Math.floor(h / 24)} j`;
}

/** Raison pour laquelle une course est « coincée », sinon null. */
function stuckReason(d: Row): string | null {
  const status = String(d.status ?? '');
  if (status === 'livree' || status === 'annulee') return null;
  if (d.stuck_flagged_at) return `Signalée coincée ${ageLabel(d.stuck_flagged_at)}`;
  if (status === 'a_restituer' || d.restitution_requested_at)
    return d.restitution_confirmed_at
      ? `Colis rapporté par le livreur (confirmé ${ageLabel(d.restitution_confirmed_at)}) — restitution à clôturer après vérification${d.restitution_reason ? ` — motif : ${d.restitution_reason}` : ''}`
      : `Colis à restituer, retour pas encore confirmé par le livreur${d.restitution_reason ? ` — ${d.restitution_reason}` : ''}`;
  const now = Date.now();
  const since = (iso: unknown) => (iso ? now - new Date(String(iso)).getTime() : 0);
  if (status === 'acceptee' && since(d.accepted_at ?? d.created_at) > 30 * 60000)
    return `Acceptée ${ageLabel(d.accepted_at ?? d.created_at)} sans récupération (> 30 min)`;
  if (status === 'recuperee' && since(d.picked_up_at ?? d.accepted_at ?? d.created_at) > 60 * 60000)
    return `Récupérée ${ageLabel(d.picked_up_at ?? d.accepted_at)} sans départ (> 1 h)`;
  if (status === 'en_route' && since(d.picked_up_at ?? d.accepted_at ?? d.created_at) > 3 * 3600000)
    return `En route depuis ${ageLabel(d.picked_up_at ?? d.accepted_at ?? d.created_at)} (> 3 h)`;
  if ((d.code_attempts ?? 0) >= 5) return 'Code bloqué après 5 échecs — intervention admin requise';
  if (d.code_help_requested_at) return `Problème de code signalé ${ageLabel(d.code_help_requested_at)}`;
  return null;
}

async function rpc(name: string, args?: Row): Promise<unknown> {
  if (!supabase) throw new Error('Configuration serveur manquante.');
  const { data, error } = await withServerTimeout(supabase.rpc(name, args ?? {}), 20_000);
  if (error) throw error;
  return data;
}
/** Codes retour RPC traduits (C-1) : seul le code succès explicite vaut succès, null ≠ succès. */
function verifyCodeText(code: unknown): string | null {
  switch (String(code)) {
    case 'ok': return null;
    case 'not_admin': return 'Action réservée à l’administration : reconnectez-vous avec le compte admin.';
    case 'not_found': return 'Livreur introuvable côté serveur : actualisez la liste.';
    case 'incomplete_dossier': return 'Dossier incomplet côté serveur (photo ou pièce recto/verso manquante) : badge identité non accordé.';
    case 'dossier_changed': return 'Le dossier a changé depuis que vous l’avez vu : décision refusée. Rechargez les documents, contrôlez les 3 images, puis recommencez.';
    default: return 'Le serveur n’a pas confirmé la vérification (réponse inattendue) : aucun badge n’a été posé.';
  }
}
function suspendCodeText(code: unknown, suspended: boolean): string | null {
  switch (String(code)) {
    case 'ok': return null;
    case 'already_suspended': return 'Ce livreur est déjà suspendu côté serveur.';
    case 'not_suspended': return 'Ce livreur n’est pas suspendu côté serveur : rien à lever.';
    case 'not_admin': return 'Action réservée à l’administration : reconnectez-vous avec le compte admin.';
    case 'not_found': return 'Livreur introuvable côté serveur : actualisez la liste.';
    default: return `Le serveur n’a pas confirmé la ${suspended ? 'suspension' : 'dé-suspension'} (réponse inattendue) : état inchangé.`;
  }
}
function firstRow(data: unknown): Row {
  if (Array.isArray(data)) return (data[0] as Row) ?? {};
  if (data && typeof data === 'object') return data as Row;
  return {};
}
function pickStr(o: Row, keys: string[]): string | null {
  for (const k of keys) if (typeof o[k] === 'string' && o[k]) return o[k];
  return null;
}

function StatusPill({ status }: { status: ReportStatus }) {
  return (
    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${status === 'resolu' ? 'bg-green-100 text-green-700' : status === 'en_cours' ? 'bg-blue-100 text-blue-700' : 'bg-amber-100 text-amber-800'}`}>
      {status === 'resolu' ? 'Résolu' : status === 'en_cours' ? 'En cours' : 'Nouveau'}
    </span>
  );
}

function Pager({ page, total, onPage }: { page: number; total: number | null; onPage: (p: number) => void }) {
  const pages = total === null ? null : Math.max(1, Math.ceil(total / PAGE_SIZE));
  return (
    <div className="flex items-center justify-between gap-2 mt-4 text-xs font-bold text-neutral-600 tabular-nums">
      <button disabled={page <= 0} onClick={() => onPage(page - 1)} className="px-3.5 py-2 rounded-full bg-white border border-neutral-200/80 shadow-card disabled:opacity-40">← Précédent</button>
      <span className="text-center">
        Page {page + 1}{pages ? ` / ${pages}` : ''} · {PAGE_SIZE} par page
        {total !== null ? ` · ${total.toLocaleString('fr-FR')} au total (serveur)` : ''}
      </span>
      <button disabled={pages !== null && page + 1 >= pages} onClick={() => onPage(page + 1)} className="px-3.5 py-2 rounded-full bg-white border border-neutral-200/80 shadow-card disabled:opacity-40">Suivant →</button>
    </div>
  );
}

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="relative mb-3.5">
      <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-neutral-400" />
      <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder}
        className="w-full border border-neutral-200/80 rounded-2xl pl-10 pr-3.5 py-2.5 text-sm font-medium outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 bg-white shadow-card" />
    </div>
  );
}

/** Recherche débouncée : retourne la valeur stabilisée et remet la page à 0. */
function useDebouncedSearch(onResetPage: () => void) {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const resetRef = useRef(onResetPage);
  resetRef.current = onResetPage;
  useEffect(() => {
    const t = setTimeout(() => { setQuery(cleanSearch(input)); resetRef.current(); }, 400);
    return () => clearTimeout(t);
  }, [input]);
  return { input, setInput, query };
}

interface DocsState {
  photo: string | null; idCard: string | null; idCardBack: string | null;
  /** true seulement après chargement RÉEL des 3 images (M1). */
  viewed: boolean;
  loaded: { photo: boolean; idCard: boolean; idCardBack: boolean };
  loadFailed: string;
  /** Empreinte des URLs : si le dossier change, l'ancien « vu » est invalidé. */
  fingerprint: string;
  /** Empreinte serveur du dossier vu (get_courier_documents.dossier_hash). */
  dossierHash: string | null;
  error: string; note: string; trace?: string;
}
const emptyLoaded = () => ({ photo: false, idCard: false, idCardBack: false });

export default function AdminHome() {
  const store = useStore();
  const { state } = store;
  const [tab, setTab] = useState<Tab>('dashboard');
  const [banner, setBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const busyRef = useRef<Record<string, boolean>>({});

  /** Garde anti double-clic : une même action ne part jamais deux fois. */
  const run = useCallback(async (key: string, fn: () => Promise<void>) => {
    if (busyRef.current[key]) return;
    busyRef.current[key] = true;
    setBusy((b) => ({ ...b, [key]: true }));
    try { await fn(); } finally {
      busyRef.current[key] = false;
      setBusy((b) => ({ ...b, [key]: false }));
    }
  }, []);
  const ok = (text: string) => setBanner({ kind: 'ok', text });
  const fail = (text: string) => setBanner({ kind: 'err', text });
  const refreshStore = useCallback(async () => {
    try { await (store as Row).refreshData?.(); } catch { /* le rechargement local suffit */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Tableau de bord : compteurs serveur + revenus RPC ─────────────────────
  const [counts, setCounts] = useState<Row | null>(null);
  const [revenue, setRevenue] = useState<{ data: Row | null; error: string }>({ data: null, error: '' });
  const loadDashboard = useCallback(async () => {
    if (!supabase) return;
    const head = async (table: string, build?: (q: Row) => Row): Promise<number | null> => {
      try {
        const idCol = table === 'saspay_sessions' ? 'session_id' : 'id';
        let q: Row = supabase!.from(table).select(idCol, { count: 'exact', head: true });
        if (build) q = build(q);
        const { count, error } = await withServerTimeout(q as PromiseLike<Row>, 20_000);
        return error ? null : count;
      } catch { return null; }
    };
    const [couriers, clients, deliveries, delivered, activeSubs, pendingSessions, unverified] = await Promise.all([
      head('couriers'),
      head('profiles', (q) => q.eq('role', 'client')),
      head('deliveries'),
      head('deliveries', (q) => q.eq('status', 'livree')),
      head('subscriptions', (q) => q.eq('status', 'actif').gt('ends_at', new Date().toISOString())),
      head('saspay_sessions', (q) => q.eq('status', 'pending')),
      head('couriers', (q) => q.eq('verified', false)),
    ]);
    setCounts({ couriers, clients, deliveries, delivered, activeSubs, pendingSessions, unverified });
    try {
      const data = await rpc('admin_revenue_stats');
      setRevenue({ data: firstRow(data), error: '' });
    } catch (e) {
      setRevenue({ data: null, error: errText(e) });
    }
  }, []);
  useEffect(() => { if (tab === 'dashboard') void loadDashboard(); }, [tab, loadDashboard]);

  const stuckFromState = useMemo(
    () => state.deliveries.filter((d) => stuckReason({
      status: d.status, accepted_at: d.acceptedAt, picked_up_at: d.pickedUpAt,
      created_at: d.createdAt, code_attempts: d.codeAttempts,
      code_help_requested_at: d.codeHelpRequestedAt,
      stuck_flagged_at: d.stuckSince ?? null,
      restitution_requested_at: d.restitutionRequestedAt ?? null,
      restitution_reason: d.restitutionReason ?? null,
      restitution_confirmed_at: d.restitutionConfirmedAt ?? null,
    })).length,
    [state.deliveries],
  );
  const pendingValidation = state.subscriptions.filter((s) => s.status === 'en_attente_validation').length;
  const newSupport = state.supportReports.filter((r) => r.status === 'nouveau').length
    + state.businessRequests.filter((r) => r.status === 'nouveau').length;

  const revenueTotal = revenue.data
    ? pickNum(revenue.data, ['total_revenue', 'revenue_total', 'total', 'paid_total', 'amount_total', 'total_amount', 'revenue'])
    : null;
  const revenueMonth = revenue.data
    ? pickNum(revenue.data, ['month_revenue', 'revenue_month', 'current_month', 'this_month_revenue', 'monthly_revenue'])
    : null;
  const revenueCount = revenue.data
    ? pickNum(revenue.data, ['paid_count', 'payments_count', 'activations', 'paid_sessions', 'transactions'])
    : null;

  return (
    <div>
      <div className="flex flex-wrap gap-1.5 p-1.5 bg-ink rounded-3xl mb-4 shadow-card">
        {([
          { key: 'dashboard', label: 'Tableau de bord' },
          { key: 'livreurs', label: `Livreurs${counts?.unverified ? ` (${counts.unverified} à vérifier)` : ''}` },
          { key: 'coincees', label: `⚠️ Coincées${stuckFromState ? ` (${stuckFromState})` : ''}` },
          { key: 'livraisons', label: 'Livraisons' },
          { key: 'paiements', label: `Paiements${counts?.pendingSessions ? ` (${counts.pendingSessions} ⏳)` : ''}` },
          { key: 'support', label: `Support${newSupport ? ` (${newSupport})` : ''}` },
          { key: 'promos', label: 'Codes promo' },
        ] as { key: Tab; label: string }[]).map((t) => (
          <button key={t.key} onClick={() => setTab(t.key)}
            className={`flex-1 min-w-[30%] py-2 px-2 rounded-full font-bold text-[11px] transition-colors ${tab === t.key ? 'bg-brand text-white shadow-sm' : 'text-white/65 hover:text-white'}`}>
            {t.label}
          </button>
        ))}
      </div>

      {banner && (
        <div className={`mb-4 rounded-2xl px-4 py-3 text-sm font-semibold border ${banner.kind === 'ok' ? 'bg-green-50 border-green-300 text-green-800' : 'bg-red-50 border-red-300 text-red-800'}`}>
          {banner.kind === 'ok' ? '✅ ' : '⚠️ '}{banner.text}
          <button onClick={() => setBanner(null)} className="float-right font-black px-1" aria-label="Fermer">✕</button>
        </div>
      )}

      {tab === 'dashboard' && (
        <div>
          <div className="grid grid-cols-2 gap-3">
            {[
              { icon: Bike, label: 'Livreurs inscrits', value: fmtCount(counts?.couriers, state.couriers.length), dark: false },
              { icon: Users, label: 'Clients inscrits', value: fmtCount(counts?.clients, state.profiles.filter((p) => p.role === 'client').length), dark: false },
              { icon: BadgeCheck, label: 'Abonnements actifs', value: fmtCount(counts?.activeSubs, state.subscriptions.filter((s) => isSubscriptionActive(s)).length), dark: true },
              { icon: Wallet, label: 'Revenus encaissés (SasPay)', value: revenueTotal !== null ? formatPrice(revenueTotal) : '—', dark: true },
              { icon: ClipboardList, label: 'Livraisons du jour (chargées)', value: String(state.deliveries.filter((d) => isToday(d.deliveredAt)).length), dark: false },
              { icon: CheckCircle2, label: 'Livraisons livrées / total', value: `${fmtCount(counts?.delivered, state.deliveries.filter((d) => d.status === 'livree').length)} / ${fmtCount(counts?.deliveries, state.deliveries.length)}`, dark: false },
            ].map(({ icon: Icon, label, value, dark }) => (
              <div key={label} className={`rounded-3xl p-4 shadow-card ${dark ? 'bg-ink text-white' : 'bg-white border border-neutral-200/80'}`}>
                <div className={`w-9 h-9 rounded-2xl flex items-center justify-center ${dark ? 'bg-white/10' : 'bg-peach border border-peach-border'}`}>
                  <Icon className="w-4 h-4 text-brand" />
                </div>
                <div className={`font-display font-extrabold text-xl mt-3 tabular-nums ${dark ? 'text-white' : 'text-ink'}`}>{value}</div>
                <div className={`text-xs mt-0.5 ${dark ? 'text-white/60' : 'text-neutral-500'}`}>{label}</div>
              </div>
            ))}
          </div>

          <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 mt-4 shadow-card">
            <div className="font-display font-extrabold text-sm text-ink flex items-center gap-2">
              <Wallet className="w-4 h-4 text-brand" /> Revenus réels — admin_revenue_stats()
              <button onClick={() => void loadDashboard()} className="ml-auto text-xs font-bold text-brand flex items-center gap-1 rounded-full bg-peach border border-peach-border px-2.5 py-1">
                <RefreshCw className="w-3.5 h-3.5" /> Actualiser
              </button>
            </div>
            {revenue.data ? (
              <div className="text-sm text-neutral-700 mt-2.5 space-y-1 tabular-nums">
                {revenueTotal !== null && <p>Total encaissé : <b className="text-ink">{formatPrice(revenueTotal)}</b></p>}
                {revenueMonth !== null && <p>Ce mois-ci : <b className="text-ink">{formatPrice(revenueMonth)}</b></p>}
                {revenueCount !== null && <p>Paiements / activations comptés : <b className="text-ink">{revenueCount}</b></p>}
                {Object.entries(revenue.data)
                  .filter(([k, v]) => typeof v === 'number' && ![revenueTotal, revenueMonth, revenueCount].includes(v as number) || (typeof v === 'number' && !['total_revenue','revenue_total','total','paid_total','amount_total','total_amount','revenue','month_revenue','revenue_month','current_month','this_month_revenue','monthly_revenue','paid_count','payments_count','activations','paid_sessions','transactions'].includes(k)))
                  .map(([k, v]) => <p key={k} className="text-xs text-neutral-500">{k} : <b className="text-neutral-800">{String(v)}</b></p>)}
                <p className="text-[11px] text-neutral-400">Chiffres calculés côté serveur depuis les paiements réellement encaissés (renouvellements inclus, extensions gratuites exclues) — plus d’estimation « validés × {formatPrice(SUBSCRIPTION_PRICE)} ».</p>
              </div>
            ) : (
              <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3 py-2.5 mt-2.5">
                Revenus indisponibles : la fonction admin_revenue_stats() ne répond pas encore
                {revenue.error ? ` (${revenue.error})` : ''}. Aucun chiffre estimé n’est affiché à la place —
                appliquez la migration, puis Actualiser.
              </p>
            )}
          </div>

          {stuckFromState > 0 && (
            <button onClick={() => setTab('coincees')} className="w-full mt-4 bg-red-50 border border-red-200 text-red-800 font-bold text-sm rounded-3xl px-4 py-3.5 shadow-card">
              ⚠️ {stuckFromState} course(s) coincée(s) détectée(s) — ouvrir la file
            </button>
          )}
          {(counts?.pendingSessions ?? 0) > 0 && (
            <button onClick={() => setTab('paiements')} className="w-full mt-3 bg-peach border border-peach-border text-ink font-bold text-sm rounded-3xl px-4 py-3.5 shadow-card">
              ⏳ {counts?.pendingSessions} session(s) de paiement SasPay en attente — vérifier les paiements non rapprochés
            </button>
          )}
          {pendingValidation > 0 && (
            <button onClick={() => setTab('livreurs')} className="w-full mt-3 bg-peach border border-peach-border text-ink font-bold text-sm rounded-3xl px-4 py-3.5 shadow-card">
              ⏳ {pendingValidation} paiement(s) en cours de confirmation par l’opérateur — voir les livreurs
            </button>
          )}
          <p className="text-[11px] text-neutral-400 mt-4 leading-relaxed">
            Modèle : {formatPrice(SUBSCRIPTION_PRICE)} / mois par livreur, 0 % de commission.
            Les compteurs viennent du serveur (total réel) quand ils répondent ; sinon ils sont étiquetés « chargés localement ». Les listes se chargent par pages de {PAGE_SIZE}, plafonds affichés sur chaque liste.
          </p>
        </div>
      )}

      {tab === 'livreurs' && (
        <CouriersAdmin busy={busy} run={run} ok={ok} fail={fail} refreshStore={refreshStore} />
      )}
      {tab === 'coincees' && (
        <DeliveriesAdmin mode="stuck" busy={busy} run={run} ok={ok} fail={fail} refreshStore={refreshStore} />
      )}
      {tab === 'livraisons' && (
        <DeliveriesAdmin mode="all" busy={busy} run={run} ok={ok} fail={fail} refreshStore={refreshStore} />
      )}
      {tab === 'paiements' && (
        <PaymentsAdmin busy={busy} run={run} ok={ok} fail={fail} refreshStore={refreshStore} />
      )}
      {tab === 'support' && <SupportAdmin busy={busy} run={run} ok={ok} fail={fail} refreshStore={refreshStore} />}
      {tab === 'promos' && <PromosAdmin busy={busy} run={run} ok={ok} fail={fail} />}
    </div>
  );
}

function pickNum(o: Row, keys: string[]): number | null {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}
function fmtCount(server: number | null | undefined, fallback: number): string {
  // Compteur de repli toujours étiqueté (M16), jamais présenté comme total serveur.
  return server !== null && server !== undefined
    ? server.toLocaleString('fr-FR')
    : `${fallback.toLocaleString('fr-FR')} (chargés localement, total serveur indisponible)`;
}

interface AdminCtx {
  busy: Record<string, boolean>;
  run: (key: string, fn: () => Promise<void>) => Promise<void>;
  ok: (t: string) => void;
  fail: (t: string) => void;
  refreshStore: () => Promise<void>;
}

// ─── Livreurs : documents, vérification, suspension, abonnement ─────────────

function CouriersAdmin({ busy, run, ok, fail, refreshStore }: AdminCtx) {
  const store = useStore();
  const { state } = store;
  const [page, setPage] = useState(0);
  const search = useDebouncedSearch(() => setPage(0));
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [docs, setDocs] = useState<Record<string, DocsState>>({});
  const [reloadTick, setReloadTick] = useState(0);

  const load = useCallback(async () => {
    if (!supabase) { setLoadError('Configuration serveur manquante.'); return; }
    setLoading(true);
    try {
      let query: Row = supabase.from('couriers')
        .select('id, plate, city, zone, verified, online, suspended, last_seen_at, verification_refused_at, verification_status, verification_method, verification_score, rating_avg, rating_count, created_at, referral_code, cancellations_count, profiles!inner(name)', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);
      let { data, count, error } = search.query
        ? { data: null, count: null, error: new Error('search') }
        : await withServerTimeout(query as PromiseLike<Row>, 20_000);
      if (error && search.query) {
        // Recherche nom OU téléphone réelle via la RPC admin (la recherche
        // directe ne voyait que le nom, jamais le téléphone).
        // Repli : chercher d'abord les profils, puis leurs fiches livreur.
        const rpcRes = await withServerTimeout(supabase.rpc('admin_search_profiles', { p_query: search.query }), 20_000);
        const profs = rpcRes.data; const pErr = rpcRes.error;
        if (pErr) throw pErr;
        const ids = (profs ?? []).map((p: Row) => p.id);
        if (!ids.length) { setRows([]); setTotal(0); setLoadError(''); return; }
        const byId = new Map((profs ?? []).map((p: Row) => [p.id, p]));
        const res = await withServerTimeout(supabase.from('couriers').select('id, plate, city, zone, verified, online, suspended, last_seen_at, verification_refused_at, verification_status, verification_method, verification_score, rating_avg, rating_count, created_at, referral_code, cancellations_count', { count: 'exact' })
          .in('id', ids).order('created_at', { ascending: false })
          .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1), 20_000);
        if (res.error) throw res.error;
        data = (res.data ?? []).map((c: Row) => ({ ...c, profiles: byId.get(c.id) }));
        count = res.count;
        error = null;
      }
      if (error) throw error;
      const couriers = (data ?? []) as Row[];
      // Abonnement courant de chaque livreur de la page.
      const subsByCourier = new Map<string, Row>();
      if (couriers.length) {
        const { data: subs } = await withServerTimeout(supabase.from('subscriptions').select('id, courier_id, amount, status, starts_at, ends_at, payment_method, requested_at, validated_at, created_at')
          .in('courier_id', couriers.map((c) => c.id))
          .order('created_at', { ascending: false }), 20_000).catch(() => ({ data: null }));
        for (const s of (subs ?? []) as Row[]) {
          const cur = subsByCourier.get(s.courier_id);
          const score = (x: Row) => (x.status === 'actif' && x.ends_at && new Date(x.ends_at).getTime() > Date.now() ? 3
            : x.status === 'en_attente_validation' ? 2 : x.status === 'suspendu' ? 1 : 0);
          if (!cur || score(s) > score(cur)) subsByCourier.set(s.courier_id, s);
        }
      }
      // Téléphones de la page via RPC admin (jamais profiles.phone direct).
      if (couriers.length && couriers.some((c) => !c.profiles?.phone)) {
        const { data: profs } = await withServerTimeout(
          supabase.rpc('admin_get_profiles', { p_ids: couriers.map((c) => c.id) }), 20_000,
        ).catch(() => ({ data: null }));
        const byId = new Map(((profs ?? []) as Row[]).map((pr) => [pr.id, pr]));
        for (const c of couriers) {
          const pr = byId.get(c.id);
          if (pr) c.profiles = { ...(c.profiles ?? {}), name: pr.name ?? c.profiles?.name, phone: pr.phone ?? null };
        }
      }
      setRows(couriers.map((c) => ({ ...c, _sub: subsByCourier.get(c.id) ?? null })));
      // Rechargement de liste = dossiers peut-être changés : tout « vu » est invalidé.
      setDocs({});
      setTotal(count ?? couriers.length);
      setLoadError('');
    } catch (e) {
      setLoadError(`Chargement des livreurs impossible : ${errText(e)}`);
      setRows([]);
    } finally { setLoading(false); }
  }, [page, search.query]);

  useEffect(() => { void load(); }, [load, reloadTick]);

  const viewDocs = (c: Row) => run(`docs-${c.id}`, async () => {
    setDocs((d) => ({ ...d, [c.id]: { photo: null, idCard: null, idCardBack: null, viewed: false, loaded: emptyLoaded(), loadFailed: '', fingerprint: '', dossierHash: null, error: '', note: 'Chargement des documents…' } }));
    try {
      const trace = await store.getVerificationTrace(c.id).catch(() => null);
      const traceText = trace
        ? `${trace.method === 'ia' ? '🤖 Vérification IA' : '👤 Décision admin'}${trace.score != null ? ` — score ${trace.score}/100` : ''} : ${trace.reasons}`
        : '';
      const data = await rpc('get_courier_documents', { p_courier: c.id });
      const o = firstRow(data);
      const photo = pickStr(o, ['photo_url', 'photoUrl', 'photo', 'profile_photo_url']);
      const idCard = pickStr(o, ['id_card_url', 'idCardUrl', 'id_card', 'identity_url', 'document_url', 'piece_url']);
      const idCardBack = pickStr(o, ['id_card_back_url', 'idCardBackUrl']);
      const dossierHash = pickStr(o, ['dossier_hash', 'dossierHash']);
      // Pièces stockées dans l'espace privé : lien signé (1 h) au moment de
      // l'affichage. Les anciennes valeurs data URL restent affichables.
      const [photoView, idCardView, idCardBackView] = await Promise.all([
        resolveDocumentUrl(photo),
        resolveDocumentUrl(idCard),
        resolveDocumentUrl(idCardBack),
      ]);
      setDocs((d) => ({
        ...d,
        [c.id]: {
          photo: photoView, idCard: idCardView, idCardBack: idCardBackView,
          viewed: false, loaded: emptyLoaded(), loadFailed: '',
          fingerprint: `${photo ?? ''}|${idCard ?? ''}|${idCardBack ?? ''}|${dossierHash ?? ''}`,
          dossierHash,
          error: '', trace: traceText,
          note: !photo ? 'Aucune photo du livreur dans le dossier : validation impossible, demandez-la au livreur.'
            : !idCard ? 'Aucune pièce d’identité (recto) dans le dossier : validation impossible, demandez-la au livreur.'
            : !idCardBack ? 'Verso de la pièce absent : dossier incomplet, validation impossible tant que le livreur n’a pas ajouté le verso.' : '',
        },
      }));
    } catch (e) {
      // Repli honnête si la RPC n'est pas encore appliquée mais que la fiche
      // chargée contient encore les images (ancien schéma).
      const local = state.couriers.find((x) => x.id === c.id);
      const photo = await resolveDocumentUrl(c.photo_url ?? local?.photoUrl ?? null);
      const idCard = await resolveDocumentUrl(c.id_card_url ?? local?.idCardUrl ?? null);
      const idCardBack = await resolveDocumentUrl(c.id_card_back_url ?? local?.idCardBackUrl ?? null);
      if (photo || idCard) {
        setDocs((d) => ({
          ...d,
          [c.id]: {
            photo, idCard, idCardBack,
            viewed: false, loaded: emptyLoaded(), loadFailed: '',
            fingerprint: `${photo ?? ''}|${idCard ?? ''}|${idCardBack ?? ''}|`,
            dossierHash: null,
            error: '',
            note: `RPC get_courier_documents indisponible (${errText(e)}) — images affichées depuis l’ancienne fiche. Appliquez la migration pour le circuit privé.`,
          },
        }));
      } else {
        setDocs((d) => ({
          ...d,
          [c.id]: { photo: null, idCard: null, idCardBack: null, viewed: false, loaded: emptyLoaded(), loadFailed: '', fingerprint: '', dossierHash: null, error: `Documents inaccessibles : ${errText(e)}`, note: '' },
        }));
      }
    }
  });

  /** Une image vient de se charger (ou d'échouer) : « vu » seulement si les 3 sont chargées. */
  const markDocLoaded = (courierId: string, kind: 'photo' | 'idCard' | 'idCardBack', okLoad: boolean, fingerprint: string) => {
    setDocs((d) => {
      const cur = d[courierId];
      if (!cur || cur.fingerprint !== fingerprint) return d; // dossier changé entre-temps
      const loaded = { ...cur.loaded, [kind]: okLoad };
      const all = loaded.photo && loaded.idCard && loaded.idCardBack;
      return {
        ...d,
        [courierId]: {
          ...cur, loaded, viewed: all,
          loadFailed: okLoad ? cur.loadFailed
            : 'Une image du dossier n’a pas pu se charger : validation impossible tant que les 3 images ne s’affichent pas. Réessayez « Revoir ».',
        },
      };
    });
  };

  const verify = (c: Row, verified: boolean) => run(`verify-${c.id}`, async () => {
    const doc = docs[c.id];
    if (!doc?.viewed) { fail('Attendez le chargement complet des 3 images (photo + pièce recto + verso) : le badge identité ne se pose qu’après contrôle visuel réel.'); return; }
    if (!doc.dossierHash) { fail('Empreinte du dossier vu indisponible : rechargez les documents via « Revoir » avant toute décision, pour ne pas valider un dossier différent de celui affiché.'); return; }
    if (verified && !doc.photo) { fail('Pas de photo du livreur au dossier : validation du badge impossible.'); return; }
    if (verified && !doc.idCard) { fail('Pas de pièce d’identité (recto) au dossier : validation du badge impossible.'); return; }
    if (verified && !doc.idCardBack) { fail('Verso de la pièce absent : dossier incomplet, validation du badge impossible.'); return; }
    const name = c.profiles?.name ?? 'ce livreur';
    if (!window.confirm(verified
      ? `Valider le badge « identité vérifiée » de ${name} ? Vous confirmez avoir contrôlé sa photo et sa pièce d’identité. La plaque reste déclarée, non vérifiée.`
      : `Refuser / retirer le badge « identité vérifiée » de ${name} ? Il ne pourra plus se présenter comme identité vérifiée.`)) return;
    try {
      const code = await rpc('admin_verify_courier', {
        p_courier: c.id, p_verified: verified,
        p_seen_dossier_hash: doc.dossierHash,
      });
      const problem = verifyCodeText(code);
      if (problem) {
        if (String(code) === 'dossier_changed') {
          setDocs((d) => ({ ...d, [c.id]: { ...doc, viewed: false, loaded: emptyLoaded(), note: problem } }));
        }
        fail(problem);
        return;
      }
      setRows((rs) => rs.map((r) => (r.id === c.id ? { ...r, verified, verification_refused_at: verified ? null : new Date().toISOString() } : r)));
      ok(verified ? `Badge « identité vérifiée » accordé à ${name} après contrôle photo/pièce (plaque déclarée, non vérifiée).` : `Badge identité retiré / refusé pour ${name}.`);
      await refreshStore();
    } catch (e) {
      fail(`Vérification impossible : ${errText(e)} (migration admin_verify_courier appliquée ?)`);
    }
  });

  const setSuspension = (c: Row, suspended: boolean) => run(`susp-${c.id}`, async () => {
    const name = c.profiles?.name ?? 'ce livreur';
    if (!window.confirm(suspended
      ? `Suspendre ${name} ? Il ne pourra plus accepter de course, et un paiement d’abonnement ne lèvera PAS la suspension : seul cet écran le pourra.`
      : `Lever la suspension de ${name} ? Il pourra de nouveau accepter des courses si son abonnement est actif.`)) return;
    try {
      const code = await rpc('suspend_courier', { p_courier_id: c.id, p_suspend: suspended });
      const problem = suspendCodeText(code, suspended);
      if (problem) { fail(problem); return; }
      setRows((rs) => rs.map((r) => (r.id === c.id ? { ...r, suspended, online: suspended ? false : r.online } : r)));
      ok(suspended ? `${name} est suspendu (non contournable par paiement).` : `Suspension de ${name} levée.`);
      await refreshStore();
    } catch (e) {
      fail(`${suspended ? 'Suspension' : 'Dé-suspension'} impossible : ${errText(e)}`);
    }
  });


  return (
    <div>
      <SearchBox value={search.input} onChange={search.setInput} placeholder="Rechercher un livreur par nom ou téléphone…" />
      {loadError && <p className="text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-sm font-semibold mb-3">{loadError}</p>}
      {loading && <p className="text-sm text-neutral-500 font-semibold mb-3">Chargement…</p>}
      {!loading && rows.length === 0 && !loadError ? (
        <EmptyState text={search.query ? 'Aucun livreur ne correspond à cette recherche.' : 'Aucun livreur inscrit.'} />
      ) : (
        <div className="space-y-3">
          {rows.map((c) => {
            const sub = c._sub as Row | null;
            const active = Boolean(sub?.status === 'actif' && sub?.ends_at && new Date(sub.ends_at).getTime() > Date.now());
            const suspended = Boolean(c.suspended ?? c.is_suspended ?? (sub?.status === 'suspendu'));
            const name = c.profiles?.name ?? state.couriers.find((x) => x.id === c.id)?.name ?? 'Livreur';
            const phone = c.profiles?.phone ?? state.couriers.find((x) => x.id === c.id)?.phone ?? '';
            const deliveredCount = state.deliveries.filter((d) => d.courierId === c.id && d.status === 'livree').length;
            const cancelPct = Math.round(cancellationRate(c.cancellations_count ?? 0, deliveredCount) * 100);
            const doc = docs[c.id];
            return (
              <div key={c.id} className={`bg-white border rounded-3xl p-4 shadow-card ${suspended ? 'border-red-300' : 'border-neutral-200/80'}`}>
                <div className="flex items-start gap-3">
                  {doc?.photo || c.photo_url ? (
                    <img src={doc?.photo ?? c.photo_url} alt={name} className="w-12 h-12 rounded-full object-cover ring-2 ring-neutral-100" />
                  ) : (
                    <div className="w-12 h-12 rounded-full bg-peach border border-peach-border flex items-center justify-center font-display font-extrabold text-brand text-lg">{name.charAt(0)}</div>
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="font-display font-extrabold text-ink flex flex-wrap items-center gap-1.5">
                      {name}
                      {c.verified ? (
                        <span className="text-[10px] bg-green-100 text-green-700 font-bold px-2 py-0.5 rounded-full flex items-center gap-0.5"><ShieldCheck className="w-3 h-3" /> Vérifié{c.verification_method === 'ia' ? ` par IA${c.verification_score != null ? ` (${c.verification_score}/100)` : ''}` : c.verification_method === 'admin' ? ' par admin' : ''}</span>
                      ) : c.verification_status === 'a_verifier_admin' ? (
                        <span className="text-[10px] bg-peach text-brand-dark border border-peach-border font-bold px-2 py-0.5 rounded-full">🤖 IA : à vérifier par vous{c.verification_score != null ? ` (${c.verification_score}/100)` : ''}</span>
                      ) : c.verification_status === 'a_renvoyer' ? (
                        <span className="text-[10px] bg-amber-100 text-amber-800 font-bold px-2 py-0.5 rounded-full">🤖 IA : documents à renvoyer</span>
                      ) : c.verification_refused_at ? (
                        <span className="text-[10px] bg-red-100 text-red-700 font-bold px-2 py-0.5 rounded-full">Dossier refusé</span>
                      ) : (
                        <span className="text-[10px] bg-amber-100 text-amber-800 font-bold px-2 py-0.5 rounded-full">En attente de validation</span>
                      )}
                      {suspended && <span className="text-[10px] bg-red-600 text-white font-bold px-2 py-0.5 rounded-full">SUSPENDU</span>}
                    </div>
                    <div className="text-xs text-neutral-500 mt-0.5">
                      {phone || 'téléphone non chargé (actualisez)'} — {c.plate || 'plaque non renseignée (dossier incomplet)'}<br />
                      {c.zone}, {c.city} — {suspended
                        ? '⚪ hors ligne (suspendu)'
                        : c.online && c.last_seen_at && Date.now() - new Date(c.last_seen_at).getTime() <= 90000
                          ? `🟢 en ligne (vu ${ageLabel(c.last_seen_at)})`
                          : c.online
                            ? `🟠 marqué en ligne mais vu ${ageLabel(c.last_seen_at)} — position/heartbeat périmés, probablement hors ligne`
                            : `⚪ hors ligne${c.last_seen_at ? ` (vu ${ageLabel(c.last_seen_at)})` : ''}`} · inscrit le {formatDate(c.created_at)}
                    </div>
                    <div className="flex items-center gap-1.5 mt-1">
                      <Stars value={Number(c.rating_avg) || 0} size={12} />
                      <span className="text-[11px] text-neutral-500 tabular-nums">{(Number(c.rating_avg) || 0).toFixed(1)} ({c.rating_count ?? 0} avis)</span>
                    </div>
                    <div className={`text-[11px] mt-1 font-semibold tabular-nums ${cancelPct >= 20 ? 'text-red-600' : 'text-neutral-500'}`}>
                      Annulations : {c.cancellations_count ?? 0} — taux {cancelPct} % ({deliveredCount} livrées, données chargées)
                      {c.referral_code ? ` · Code parrain : ${c.referral_code}` : ''}
                    </div>
                  </div>
                  {phone && (
                    <a href={`tel:${phone}`} className="w-10 h-10 rounded-full bg-brand text-white flex items-center justify-center shrink-0 shadow-sm" aria-label={`Appeler ${name}`}><Phone className="w-4 h-4" /></a>
                  )}
                </div>

                <div className={`mt-3 rounded-2xl px-3.5 py-2.5 text-xs font-semibold ${suspended ? 'bg-red-50 text-red-800' : active ? 'bg-emerald-50 text-emerald-800' : sub?.status === 'en_attente_validation' ? 'bg-peach border border-peach-border text-ink' : 'bg-canvas text-neutral-600'}`}>
                  {suspended
                    ? '⛔ Compte suspendu par l’administration — acceptation bloquée, un paiement ne lève pas la suspension.'
                    : active
                      ? `Abonnement actif jusqu’au ${formatDate(sub?.ends_at ?? null)}`
                      : sub?.status === 'en_attente_validation'
                        ? `⏳ Paiement en cours de confirmation par l’opérateur depuis le ${formatDateTime(sub.requested_at)} via ${sub.payment_method === 'wave' ? 'Wave' : sub.payment_method === 'saspay' ? 'SasPay' : 'MTN Money'} — activation automatique, aucune validation manuelle`
                        : 'Abonnement inactif'}
                </div>

                {/* Documents : photo + pièce, avant toute vérification */}
                <button onClick={() => void viewDocs(c)} disabled={busy[`docs-${c.id}`]}
                  className="mt-3 w-full py-2.5 rounded-full bg-ink disabled:bg-neutral-300 text-white text-xs font-extrabold flex items-center justify-center gap-1.5">
                  <Eye className="w-4 h-4" /> {busy[`docs-${c.id}`] ? 'Chargement…' : doc ? 'Revoir photo + pièce recto/verso' : 'Voir photo + pièce recto/verso'}
                </button>
                {doc && (
                  <div className="mt-2.5 bg-canvas border border-neutral-200/80 rounded-2xl p-3">
                    {doc.error && <p className="text-red-700 text-xs font-semibold">{doc.error}</p>}
                    {doc.note && <p className="text-amber-800 text-xs font-semibold mb-2">{doc.note}</p>}
                    {doc.trace && <p className="text-blue-800 bg-blue-50 border border-blue-200 rounded-xl px-2.5 py-1.5 text-xs font-semibold mb-2">{doc.trace}</p>}
                    {doc.loadFailed && <p className="text-red-700 text-xs font-semibold mb-2">{doc.loadFailed}</p>}
                    {(doc.photo || doc.idCard || doc.idCardBack) && !doc.viewed && !doc.loadFailed && (
                      <p className="text-amber-800 text-xs font-semibold mb-2">Chargement des images en cours… la validation s’activera quand les 3 images seront affichées.</p>
                    )}
                    {(doc.photo || doc.idCard || doc.idCardBack) && (
                      <div className="grid grid-cols-2 gap-2">
                        <figure>
                          {doc.photo
                            ? <a href={doc.photo} target="_blank" rel="noreferrer"><img src={doc.photo} alt={`Photo de ${name}`} onLoad={() => markDocLoaded(c.id, 'photo', true, doc.fingerprint)} onError={() => markDocLoaded(c.id, 'photo', false, doc.fingerprint)} className="w-full h-36 object-cover rounded-2xl border border-neutral-200" /></a>
                            : <div className="w-full h-36 rounded-2xl bg-neutral-200 flex items-center justify-center text-xs font-bold text-neutral-500">Photo absente</div>}
                          <figcaption className="text-[11px] font-bold text-neutral-600 mt-1">Photo du livreur (toucher pour agrandir)</figcaption>
                        </figure>
                        <figure>
                          {doc.idCard
                            ? <a href={doc.idCard} target="_blank" rel="noreferrer"><img src={doc.idCard} alt={`Pièce d’identité de ${name}`} onLoad={() => markDocLoaded(c.id, 'idCard', true, doc.fingerprint)} onError={() => markDocLoaded(c.id, 'idCard', false, doc.fingerprint)} className="w-full h-36 object-cover rounded-2xl border border-neutral-200" /></a>
                            : <div className="w-full h-36 rounded-2xl bg-red-100 flex items-center justify-center text-xs font-bold text-red-700 px-2 text-center">Pièce d’identité absente</div>}
                          <figcaption className="text-[11px] font-bold text-neutral-600 mt-1">Pièce d’identité — RECTO (CNI / permis)</figcaption>
                        </figure>
                        <figure>
                          {doc.idCardBack
                            ? <a href={doc.idCardBack} target="_blank" rel="noreferrer"><img src={doc.idCardBack} alt={`Verso de la pièce d’identité de ${name}`} onLoad={() => markDocLoaded(c.id, 'idCardBack', true, doc.fingerprint)} onError={() => markDocLoaded(c.id, 'idCardBack', false, doc.fingerprint)} className="w-full h-36 object-cover rounded-2xl border border-neutral-200" /></a>
                            : <div className="w-full h-36 rounded-2xl bg-red-100 flex items-center justify-center text-xs font-bold text-red-700 px-2 text-center">Verso absent — dossier incomplet</div>}
                          <figcaption className="text-[11px] font-bold text-neutral-600 mt-1">Pièce d’identité — VERSO</figcaption>
                        </figure>
                      </div>
                    )}
                    <p className="text-[11px] text-neutral-500 mt-2">
                      Contrôlez : visage = photo, nom de la pièce = nom du compte, pièce lisible et en cours de validité.
                      Le badge « identité vérifiée » ne doit être accordé qu’après ce contrôle. Il ne vérifie pas la plaque : plaque déclarée par le livreur, format plausible seulement.
                    </p>
                    <div className="grid grid-cols-2 gap-2 mt-2.5">
                      <button onClick={() => void verify(c, true)}
                        disabled={!doc.viewed || !doc.photo || !doc.idCard || !doc.idCardBack || busy[`verify-${c.id}`] || Boolean(c.verified)}
                        className="py-2.5 rounded-full bg-green-600 disabled:bg-neutral-300 text-white text-xs font-extrabold">
                        {c.verified ? 'Identité déjà vérifiée ✓' : busy[`verify-${c.id}`] ? '…' : '✅ Valider l’identité'}
                      </button>
                      <button onClick={() => void verify(c, false)}
                        disabled={!doc.viewed || busy[`verify-${c.id}`]}
                        className="py-2.5 rounded-full bg-red-50 disabled:opacity-40 text-red-700 border border-red-200 text-xs font-extrabold">
                        {c.verified ? 'Retirer le badge identité' : '❌ Refuser l’identité'}
                      </button>
                    </div>
                  </div>
                )}

                <div className="mt-3">
                  {suspended ? (
                    <button onClick={() => void setSuspension(c, false)} disabled={busy[`susp-${c.id}`]}
                      className="px-4 py-2.5 rounded-full bg-green-600 disabled:bg-neutral-300 text-white text-xs font-extrabold">
                      {busy[`susp-${c.id}`] ? '…' : 'Lever la suspension'}
                    </button>
                  ) : (
                    <button onClick={() => void setSuspension(c, true)} disabled={busy[`susp-${c.id}`]}
                      className="px-4 py-2.5 rounded-full bg-red-50 disabled:opacity-40 text-red-600 text-xs font-extrabold inline-flex items-center justify-center gap-1.5">
                      <Ban className="w-3.5 h-3.5" /> {busy[`susp-${c.id}`] ? '…' : 'Suspendre'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
      <Pager page={page} total={total} onPage={setPage} />
    </div>
  );
}

// ─── Livraisons + file « courses coincées » ─────────────────────────────────

const DELIVERY_COLS =
  'id, client_id, courier_id, city, pickup_label, dropoff_label, parcel_description, price, recipient_name, status, created_at, accepted_at, picked_up_at, delivered_at, code_attempts, code_help_requested_at, delivery_proof_url, client_confirmed, closed_by_admin, admin_close_reason, priority, cancelled_by_courier_id, cancelled_by_courier_at';
const DELIVERY_COLS_EXTRA = `${DELIVERY_COLS}, stuck_flagged_at, restitution_requested_at, restitution_reason, restitution_confirmed_at, restitution_closed_at`;

function DeliveriesAdmin({ mode, busy, run, ok, fail, refreshStore }: AdminCtx & { mode: 'all' | 'stuck' }) {
  const store = useStore();
  const [page, setPage] = useState(0);
  const search = useDebouncedSearch(() => setPage(0));
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const revealTimers = useRef<Record<string, number>>({});
  useEffect(() => () => {
    // Changement d'onglet / démontage : codes masqués immédiatement.
    Object.values(revealTimers.current).forEach((t) => window.clearTimeout(t));
  }, []);
  const [contacts, setContacts] = useState<Record<string, string>>({});
  // Clôture manuelle
  const [closingId, setClosingId] = useState<string | null>(null);
  const [closeReason, setCloseReason] = useState('');
  const [closeVerified, setCloseVerified] = useState(false);
  const [closeError, setCloseError] = useState('');

  const load = useCallback(async () => {
    if (!supabase) { setLoadError('Configuration serveur manquante.'); return; }
    setLoading(true);
    try {
      // Recherche par téléphone réelle : profils (nom/téléphone) via RPC
      // admin, puis courses de ces clients/livreurs.
      let searchProfileIds: string[] | null = null;
      if (search.query) {
        const { data: profs, error: searchErr } = await withServerTimeout(
          supabase.rpc('admin_search_profiles', { p_query: search.query }), 20_000,
        ).catch(() => ({ data: null, error: new Error('timeout') }));
        if (searchErr) throw searchErr;
        searchProfileIds = ((profs ?? []) as Row[]).map((pr) => pr.id);
      }
      const buildQuery = (cols: string) => {
        let q: Row = supabase!.from('deliveries').select(cols, { count: 'exact' });
        if (mode === 'stuck') {
          q = q.in('status', ['acceptee', 'recuperee', 'en_route', 'a_restituer'])
            .order('accepted_at', { ascending: true, nullsFirst: false })
            .range(0, PAGE_SIZE - 1);
        } else {
          q = q.order('created_at', { ascending: false })
            .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);
        }
        if (search.query) {
          const ors = [`pickup_label.ilike.%${search.query}%`, `dropoff_label.ilike.%${search.query}%`, `recipient_name.ilike.%${search.query}%`];
          if (searchProfileIds?.length) {
            ors.push(`client_id.in.(${searchProfileIds.join(',')})`, `courier_id.in.(${searchProfileIds.join(',')})`);
          }
          q = q.or(ors.join(','));
        }
        return q;
      };
      let res = await withServerTimeout(buildQuery(DELIVERY_COLS_EXTRA) as PromiseLike<Row>, 20_000);
      if (res.error) res = await withServerTimeout(buildQuery(DELIVERY_COLS) as PromiseLike<Row>, 20_000); // colonne stuck_* pas encore migrée
      if (res.error && mode === 'stuck') {
        // Statut « restitution » peut ne pas exister encore dans l'enum.
        let q: Row = supabase.from('deliveries').select(DELIVERY_COLS, { count: 'exact' })
          .in('status', ['acceptee', 'recuperee', 'en_route', 'a_restituer'])
          .order('accepted_at', { ascending: true, nullsFirst: false })
          .range(0, PAGE_SIZE - 1);
        res = await withServerTimeout(q as PromiseLike<Row>, 20_000);
      }
      if (res.error) throw res.error;
      let deliveries = (res.data ?? []) as Row[];
      if (mode === 'stuck') deliveries = deliveries.filter((d) => stuckReason(d));
      // Noms/téléphones client + livreur de la page.
      const ids = [...new Set(deliveries.flatMap((d) => [d.client_id, d.courier_id]).filter(Boolean))];
      const byId = new Map<string, Row>();
      if (ids.length) {
        const { data: profs } = await withServerTimeout(supabase.rpc('admin_get_profiles', { p_ids: ids }), 20_000).catch(() => ({ data: null }));
        for (const p of (profs ?? []) as Row[]) byId.set(p.id, p);
      }
      setRows(deliveries.map((d) => ({
        ...d,
        _client: byId.get(d.client_id) ?? null,
        _courier: d.courier_id ? byId.get(d.courier_id) ?? null : null,
      })));
      setTotal(mode === 'stuck' ? (res.count ?? deliveries.length) : res.count ?? deliveries.length);
      setLoadError('');
    } catch (e) {
      setLoadError(`Chargement des livraisons impossible : ${errText(e)}`);
      setRows([]);
    } finally { setLoading(false); }
  }, [mode, page, search.query]);

  useEffect(() => { void load(); }, [load, reloadTick]);

  /** Code masqué par défaut : révélé uniquement via la RPC autorisée
   *  get_my_confirmation_code(p_delivery) — client propriétaire ou admin.
   *  Aucun SELECT direct (refusé par le serveur, même à l'admin). */
  const codeRevealNeeded = (d: Row): boolean =>
    Boolean(stuckReason(d)) || (d.code_attempts ?? 0) >= 5 || Boolean(d.code_help_requested_at)
    || d.status === 'a_restituer' || Boolean(d.restitution_requested_at);
  const revealCode = (d: Row) => run(`code-${d.id}`, async () => {
    if (revealed[d.id]) {
      window.clearTimeout(revealTimers.current[d.id]);
      setRevealed((r) => { const n = { ...r }; delete n[d.id]; return n; });
      return;
    }
    if (!codeRevealNeeded(d)) {
      fail('Code non révélé : il ne se montre que si nécessaire (course coincée, code bloqué/signalé ou restitution). Le destinataire le donne au livreur.');
      return;
    }
    if (d.status === 'livree' || d.status === 'annulee') {
      fail('Course terminée : le code de confirmation reste masqué.');
      return;
    }
    try {
      const data = await rpc('get_my_confirmation_code', { p_delivery: d.id });
      const code = typeof data === 'string' ? data : pickStr(firstRow(data), ['confirmation_code', 'code']);
      if (!code) throw new Error('code non retourné par le serveur');
      setRevealed((r) => ({ ...r, [d.id]: code }));
      window.clearTimeout(revealTimers.current[d.id]);
      revealTimers.current[d.id] = window.setTimeout(() => {
        setRevealed((r) => { const n = { ...r }; delete n[d.id]; return n; });
      }, 30_000); // masquage automatique après 30 s
    } catch (e) {
      fail(`Code inaccessible : ${errText(e)}. Ne le demandez jamais au livreur par message — vérifiez la réception par téléphone et clôturez avec motif si besoin.`);
    }
  });

  const loadContact = (d: Row) => run(`contact-${d.id}`, async () => {
    try {
      const data = await rpc('get_delivery_contact', { p_delivery: d.id });
      const o = firstRow(data);
      const parts = [
        pickStr(o, ['client_name']) && `Client : ${o.client_name}${o.client_phone ? ` — ${o.client_phone}` : ''}`,
        pickStr(o, ['courier_name']) && `Livreur : ${o.courier_name}${o.courier_phone ? ` — ${o.courier_phone}` : ''}`,
        pickStr(o, ['recipient_name']) && `Destinataire : ${o.recipient_name}${o.recipient_phone ? ` — ${o.recipient_phone}` : ''}`,
      ].filter(Boolean);
      const fallbackParts = [
        d._client && `Client : ${d._client.name} — ${d._client.phone}`,
        d._courier && `Livreur : ${d._courier.name} — ${d._courier.phone}`,
        d.recipient_name && `Destinataire : ${d.recipient_name} (téléphone non retourné par le serveur)`,
      ].filter(Boolean).join(' · ');
      setContacts((c) => ({
        ...c,
        [d.id]: parts.length ? parts.join(' · ')
          : fallbackParts || 'Contacts non retournés par le serveur (réponse vide) : réessayez, ou appelez via les informations de la course.',
      }));
    } catch (e) {
      const fallback = [
        d._client && `Client : ${d._client.name} — ${d._client.phone}`,
        d._courier && `Livreur : ${d._courier.name} — ${d._courier.phone}`,
        d.recipient_name && `Destinataire : ${d.recipient_name} (téléphone via le bouton Contacts)`,
      ].filter(Boolean).join(' · ');
      setContacts((c) => ({
        ...c,
        [d.id]: fallback
          ? `${fallback} (RPC get_delivery_contact indisponible : ${errText(e)})`
          : `Contacts inaccessibles : ${errText(e)}`,
      }));
    }
  });

  // Clôture de restitution UNIQUEMENT, via la RPC
  // admin_close_restitution(p_delivery_id, p_reason) du store : motif
  // obligatoire, a_restituer -> annulee. Il n'existe aucune RPC de
  // clôture manuelle « livrée » et le serveur refuse l'UPDATE direct :
  // aucun bouton de ce type n'est donc proposé (rien de faux).
  const isRestitutionCase = (d: Row): boolean =>
    d.status === 'a_restituer' ||
    (Boolean(d.restitution_requested_at) && ['recuperee', 'en_route'].includes(d.status));

  const submitClose = (d: Row) => run(`close-${d.id}`, async () => {
    if (!isRestitutionCase(d)) {
      setCloseError('Cette course n’est pas en restitution : aucune clôture manuelle n’est possible ici.');
      return;
    }
    if (!closeReason.trim()) { setCloseError('Le motif de clôture de la restitution est obligatoire.'); return; }
    if (closeReason.trim().length > 1000) { setCloseError('Motif trop long (1 000 caractères maximum).'); return; }
    if (!closeVerified) { setCloseError('Confirmez d’abord la vérification téléphonique (colis bien rapporté, client joint par téléphone).'); return; }
    setCloseError('');
    try {
      await store.adminCloseRestitution(d.id, closeReason.trim());
      ok('Restitution clôturée, motif enregistré.');
      setClosingId(null); setCloseReason(''); setCloseVerified(false);
      setReloadTick((t) => t + 1);
      await refreshStore();
    } catch (e) {
      setCloseError(errText(e) || 'La clôture de la restitution a échoué. Réessayez.');
    }
  });

  return (
    <div>
      {mode === 'stuck' && (
        <div className="bg-red-50 border border-red-200 rounded-3xl px-4 py-3.5 mb-3.5 text-sm text-red-900 shadow-card">
          <b className="flex items-center gap-1.5 font-display"><AlertTriangle className="w-4 h-4" /> File des courses coincées</b>
          <p className="text-xs mt-1 leading-relaxed">
            Acceptée sans récupération depuis plus de 30 min, récupérée sans départ depuis plus de 1 h,
            en route depuis plus de 3 h, colis à restituer, code bloqué ou signalé.
            Appelez le livreur puis le client ; seule la restitution se clôture ici, après vérification téléphonique et avec motif obligatoire.
            {` (plafond d’examen : ${PAGE_SIZE} courses actives les plus anciennes${total !== null ? ` sur ${total} actives au total côté serveur` : ''} — au-delà, traitez celles-ci puis actualisez)`}
          </p>
        </div>
      )}
      <SearchBox value={search.input} onChange={search.setInput} placeholder="Rechercher : adresse, destinataire, téléphone…" />
      {loadError && <p className="text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2.5 text-sm font-semibold mb-3">{loadError}</p>}
      {loading && <p className="text-sm text-neutral-500 font-semibold mb-3">Chargement…</p>}
      {!loading && rows.length === 0 && !loadError ? (
        <EmptyState text={mode === 'stuck' ? '✅ Aucune course coincée pour le moment.' : search.query ? 'Aucune livraison ne correspond à cette recherche.' : 'Aucune livraison pour le moment.'} />
      ) : (
        <div className="space-y-3">
          {rows.map((d) => {
            const reason = stuckReason(d);
            const code = revealed[d.id];
            return (
              <div key={d.id} className={`bg-white border rounded-3xl p-4 shadow-card ${reason ? 'border-red-300' : 'border-neutral-200/80'}`}>
                <div className="flex items-center justify-between mb-2.5">
                  <span className="font-display font-extrabold text-base text-ink tabular-nums">{formatPrice(d.price)}</span>
                  {['en_attente', 'acceptee', 'recuperee', 'en_route', 'a_restituer', 'livree', 'annulee'].includes(d.status)
                    ? <StatusBadge status={d.status} />
                    : <span className="text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-red-100 text-red-700">{d.status}</span>}
                </div>
                <div className="space-y-1.5">
                  <AddressLine icon="pickup" label={d.pickup_label} />
                  <AddressLine icon="dropoff" label={d.dropoff_label} />
                </div>
                {d.parcel_description && <p className="text-xs text-neutral-500 mt-1.5">📦 {d.parcel_description}</p>}
                <div className="text-xs text-neutral-500 mt-2.5 flex flex-wrap gap-x-3 gap-y-1">
                  <span>📱 Client : {d._client ? `${d._client.name} (${d._client.phone})` : '—'}</span>
                  <span>🏍️ {d._courier ? `${d._courier.name} (${d._courier.phone})` : 'Aucun livreur'}</span>
                  <span>🎯 Destinataire : {d.recipient_name} (téléphone : bouton Contacts)</span>
                  <span>🕐 Créée {formatDateTime(d.created_at)} ({ageLabel(d.created_at)})</span>
                  {d.accepted_at && <span>Acceptée {ageLabel(d.accepted_at)}</span>}
                  {d.picked_up_at && <span>Récupérée {ageLabel(d.picked_up_at)}</span>}
                  {d.priority && <span className="font-bold text-brand-dark">⚡ Prioritaire</span>}
                </div>

                <div className="flex flex-wrap items-center gap-2 mt-3 text-xs font-semibold text-neutral-600">
                  <span>🔑 Code de confirmation : <b className="tracking-widest text-ink tabular-nums">{code ?? '••••••'}</b></span>
                  {codeRevealNeeded(d) || code ? (
                    <button onClick={() => void revealCode(d)} disabled={busy[`code-${d.id}`]}
                      className="px-3 py-1.5 rounded-full bg-canvas border border-neutral-200/80 font-extrabold text-[11px] flex items-center gap-1 disabled:opacity-40">
                      {code ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                      {busy[`code-${d.id}`] ? '…' : code ? 'Masquer' : 'Révéler (admin, 30 s)'}
                    </button>
                  ) : (
                    <span className="text-[11px] text-neutral-400">révélation seulement si coincée / code bloqué / restitution</span>
                  )}
                  <button onClick={() => void loadContact(d)} disabled={busy[`contact-${d.id}`]}
                    className="px-3 py-1.5 rounded-full bg-canvas border border-neutral-200/80 font-extrabold text-[11px] disabled:opacity-40">
                    {busy[`contact-${d.id}`] ? '…' : 'Contacts'}
                  </button>
                </div>
                {contacts[d.id] && <p className="text-xs text-neutral-600 bg-canvas border border-neutral-200/80 rounded-2xl px-3 py-2 mt-2.5">{contacts[d.id]}</p>}

                {reason && (
                  <div className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3 py-2 mt-2.5">
                    ⚠️ {reason}
                    {(d.code_attempts ?? 0) > 0 ? ` · ${d.code_attempts} essai(s) de code incorrect(s).` : ''}
                  </div>
                )}
                {d.delivery_proof_url && (
                  <a href={d.delivery_proof_url} target="_blank" rel="noreferrer" className="block mt-2.5">
                    <img src={d.delivery_proof_url} alt="Photo de preuve de livraison" className="w-full h-32 object-cover rounded-2xl border border-neutral-200" />
                    <span className="text-[11px] font-bold text-neutral-500">Photo de preuve (toucher pour agrandir)</span>
                  </a>
                )}
                {d.closed_by_admin && <div className="text-xs text-neutral-500 mt-2">Clôturée manuellement par l’admin — motif : {d.admin_close_reason ?? '—'}</div>}
                {d.client_confirmed && <div className="text-xs text-green-700 font-semibold mt-2">Réception confirmée par le client lui-même.</div>}

                {(d.code_attempts ?? 0) >= 5 && !['livree', 'annulee'].includes(d.status) && (
                  <button
                    onClick={() => void run(`admin-unlock-${d.id}`, async () => {
                      const reason = window.prompt('Motif du déverrouillage admin du code (obligatoire, tracé) :');
                      if (!reason?.trim()) return;
                      const err = await store.adminUnlockCode(d.id, reason.trim());
                      if (err) fail(err);
                      else { ok('Saisie du code déverrouillée par l’administration.'); setReloadTick((t) => t + 1); await refreshStore(); }
                    })}
                    disabled={busy[`admin-unlock-${d.id}`]}
                    className="mt-3 w-full py-2.5 rounded-full bg-red-600 disabled:bg-neutral-300 text-white text-xs font-extrabold">
                    {busy[`admin-unlock-${d.id}`] ? 'Déverrouillage…' : '🔓 Déverrouiller la saisie du code (admin)'}
                  </button>
                )}
                {isRestitutionCase(d) && (
                  closingId === d.id ? (
                    <div className="mt-3 bg-canvas border border-neutral-200/80 rounded-2xl p-3.5">
                      <div className="text-xs font-bold text-ink">
                        Clôture de la restitution — uniquement après vérification téléphonique
                      </div>
                      <p className="text-xs text-neutral-600 mt-1.5 leading-relaxed">
                        {d.restitution_confirmed_at
                          ? `Le livreur a confirmé avoir rapporté le colis (${ageLabel(d.restitution_confirmed_at)}). Vérifiez auprès du client, puis clôturez avec un motif : la course passera en « annulée » (restitution).`
                          : 'Le livreur n’a pas encore confirmé le retour du colis dans l’application. Ne clôturez qu’après avoir vérifié par téléphone que le colis est bien rapporté et le client joint.'}
                      </p>
                      <textarea value={closeReason} maxLength={1000} onChange={(e) => setCloseReason(e.target.value)} rows={2}
                        placeholder="Motif obligatoire (ex. colis rapporté au client le 14/12 à 15h10, confirmé par téléphone avec le client)"
                        className="mt-2.5 w-full border border-neutral-200 rounded-2xl px-3 py-2 text-sm outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 bg-white" />
                      <label className="flex items-start gap-2 mt-2 text-xs text-neutral-600">
                        <input type="checkbox" checked={closeVerified} onChange={(e) => setCloseVerified(e.target.checked)} className="mt-0.5" />
                        Je confirme avoir vérifié par téléphone que le colis est rapporté et le client joint.
                      </label>
                      {closeError && <p className="text-red-600 text-xs font-semibold mt-2">{closeError}</p>}
                      <div className="grid grid-cols-2 gap-2 mt-2.5">
                        <button onClick={() => setClosingId(null)} className="py-2 rounded-full bg-white border border-neutral-200 text-xs font-extrabold text-neutral-600">Annuler</button>
                        <button onClick={() => void submitClose(d)} disabled={busy[`close-${d.id}`] || !closeReason.trim()}
                          className="py-2 rounded-full bg-red-600 disabled:bg-neutral-300 text-white text-xs font-extrabold">
                          {busy[`close-${d.id}`] ? 'Clôture…' : 'Clôturer la restitution'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button onClick={() => { setClosingId(d.id); setCloseReason(''); setCloseVerified(false); setCloseError(''); }}
                      className="mt-3 w-full py-2.5 rounded-full bg-ink text-white text-xs font-extrabold">
                      Clôturer la restitution
                    </button>
                  )
                )}
                {mode === 'stuck' && reason && !isRestitutionCase(d) && !['livree', 'annulee'].includes(d.status) && (
                  <p className="text-[11px] text-neutral-500 mt-2.5 leading-relaxed">
                    Pas de clôture manuelle « livrée » ici : la course se termine par le code du
                    destinataire, la confirmation du client, l’annulation/libération automatique,
                    ou la restitution si le colis a été récupéré. Appelez le livreur puis le client.
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
      {mode === 'all' && <Pager page={page} total={total} onPage={setPage} />}
    </div>
  );
}

// ─── Paiements SasPay : sessions, non rapprochés, activations ───────────────

const SESSION_STATUS: Record<string, { label: string; cls: string }> = {
  pending: { label: '⏳ En attente', cls: 'bg-amber-100 text-amber-800' },
  paid: { label: '✅ Payée', cls: 'bg-green-100 text-green-700' },
  failed: { label: '❌ Échouée', cls: 'bg-red-100 text-red-700' },
  expired: { label: '⌛ Expirée', cls: 'bg-neutral-200 text-neutral-600' },
  cancelled: { label: 'Annulée', cls: 'bg-neutral-200 text-neutral-600' },
};

function PaymentsAdmin({ busy, run, ok, fail, refreshStore }: AdminCtx) {
  const [filter, setFilter] = useState<'all' | 'pending' | 'failed' | 'paid'>('pending');
  const [page, setPage] = useState(0);
  const search = useDebouncedSearch(() => setPage(0));
  const [sessions, setSessions] = useState<Row[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [events, setEvents] = useState<Row[]>([]);
  const [activations, setActivations] = useState<Row[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const load = useCallback(async () => {
    if (!supabase) { setErrors(['Configuration serveur manquante.']); return; }
    setLoading(true);
    const errs: string[] = [];
    try {
      // Sessions (paginées, filtrables, recherchables)
      let courierIds: string[] | null = null;
      if (search.query) {
        // Recherche nom/téléphone via RPC admin uniquement (jamais profiles.phone direct).
        const { data: profs, error: searchErr } = await withServerTimeout(
          supabase.rpc('admin_search_profiles', { p_query: search.query }), 20_000,
        ).catch(() => ({ data: null, error: new Error('timeout') }));
        if (searchErr) errs.push(`Recherche par nom/téléphone impossible : ${errText(searchErr)}`);
        courierIds = ((profs ?? []) as Row[]).map((pr) => pr.id);
      }
      let q: Row = supabase.from('saspay_sessions').select('session_id, courier_id, amount, status, transaction_reference, checkout_url, created_at, updated_at', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);
      if (filter !== 'all') q = q.eq('status', filter);
      if (search.query) {
        const ors = [`session_id.ilike.%${search.query}%`, `transaction_reference.ilike.%${search.query}%`];
        if (courierIds?.length) ors.push(`courier_id.in.(${courierIds.join(',')})`);
        q = q.or(ors.join(','));
      }
      const sRes = await withServerTimeout(q as PromiseLike<Row>, 20_000).catch((e) => ({ data: null, count: null, error: e }));
      if (sRes.error) { errs.push(`Sessions SasPay inaccessibles : ${errText(sRes.error)}`); setSessions([]); setTotal(null); }
      else { setSessions((sRes.data ?? []) as Row[]); setTotal(sRes.count ?? null); }

      // Événements webhook non rapprochés / en échec : l'argent potentiellement perdu.
      const eRes = await withServerTimeout(supabase.from('saspay_events').select('id, event, transaction_id, transaction_reference, session_id, courier_id, amount, currency, network, outcome, created_at, updated_at')
        .in('outcome', ['unmatched', 'failed', 'received'])
        .order('created_at', { ascending: false }).range(0, PAGE_SIZE - 1), 20_000).catch((e) => ({ data: null, error: e }));
      if (eRes.error) { errs.push(`Événements SasPay inaccessibles : ${errText(eRes.error)}`); setEvents([]); }
      else setEvents((eRes.data ?? []) as Row[]);

      // Activations récentes via SasPay.
      const aRes = await withServerTimeout(supabase.from('subscriptions').select('id, courier_id, amount, status, starts_at, ends_at, payment_method, requested_at, validated_at, created_at')
        .eq('payment_method', 'saspay').not('validated_at', 'is', null)
        .order('validated_at', { ascending: false }).range(0, 49), 20_000).catch((e) => ({ data: null, error: e }));
      if (aRes.error) { errs.push(`Activations inaccessibles : ${errText(aRes.error)}`); setActivations([]); }
      else setActivations((aRes.data ?? []) as Row[]);

      // Noms des livreurs concernés.
      const ids = [...new Set([
        ...((sRes.data ?? []) as Row[]).map((s) => s.courier_id),
        ...((eRes.data ?? []) as Row[]).map((e) => e.courier_id),
        ...((aRes.data ?? []) as Row[]).map((a) => a.courier_id),
      ].filter(Boolean))];
      if (ids.length) {
        const { data: profs } = await withServerTimeout(supabase.rpc('admin_get_profiles', { p_ids: ids }), 20_000).catch(() => ({ data: null }));
        const byId = new Map(((profs ?? []) as Row[]).map((p) => [p.id, p]));
        const attach = (list: Row[]) => list.map((r) => ({ ...r, _courier: byId.get(r.courier_id) ?? null }));
        setSessions((prev) => attach(prev));
        setEvents((prev) => attach(prev));
        setActivations((prev) => attach(prev));
      }
    } catch (e) {
      errs.push(errText(e));
    } finally {
      setErrors(errs);
      setLoading(false);
    }
  }, [filter, page, search.query]);

  useEffect(() => { void load(); }, [load, reloadTick]);

  /** Rattrapage : signature unique admin_reconcile_saspay_session(p_session_id),
   *  code retour exigé et traduit (C-1) — null/autre ≠ succès. */
  const reconcile = (sessionId: string | null, courierId: string | null) => run(`recon-${sessionId ?? courierId}`, async () => {
    if (!sessionId) {
      fail('Réconciliation impossible sans identifiant de session SasPay : vérifiez la transaction dans le tableau de bord SasPay avec sa référence. L’activation reste automatique après paiement confirmé.');
      return;
    }
    try {
      const code = String(await rpc('admin_reconcile_saspay_session', { p_session_id: sessionId }));
      if (code === 'activated') {
        ok('Paiement réconcilié : abonnement activé côté serveur.');
      } else if (code === 'already_activated') {
        ok('Déjà activé : cette session avait déjà activé l’abonnement, rien à rattraper.');
      } else if (code === 'not_paid_no_activation') {
        fail('Session non payée côté serveur : aucune activation n’a été faite. Si le livreur a été débité, vérifiez la référence dans le tableau de bord SasPay.');
        return;
      } else if (code === 'not_admin') {
        fail('Réconciliation réservée à l’administration : reconnectez-vous avec le compte admin.');
        return;
      } else if (code === 'not_found') {
        fail('Session SasPay introuvable côté serveur : vérifiez la référence dans le tableau de bord SasPay.');
        return;
      } else {
        fail(`Réconciliation non confirmée par le serveur (${code === 'activation_failed' ? 'activation refusée' : 'réponse inattendue'}) : aucun abonnement n’a été activé par cette tentative.`);
        return;
      }
      setTimeout(() => setReloadTick((t) => t + 1), 1500);
      await refreshStore();
    } catch (e) {
      fail(`Réconciliation indisponible (${errText(e)}). Vérifiez dans le tableau de bord SasPay que la transaction est bien encaissée (référence ci-dessus) : l’activation est automatique après paiement SasPay, aucune validation manuelle n’existe.`);
    }
  });

  const stalePending = sessions.filter((s) => s.status === 'pending'
    && Date.now() - new Date(s.created_at).getTime() > 3600000).length;

  return (
    <div>
      <div className="bg-peach border border-peach-border rounded-3xl px-4 py-3.5 mb-3.5 text-sm text-ink shadow-card">
        <b className="font-display">Paiements SasPay — surveillance anti-perte</b>
        <p className="text-xs text-neutral-700 mt-1 leading-relaxed">
          Un paiement encaissé mais non rapproché = un livreur débité sans abonnement.
          Surveillez les sessions <b>en attente anciennes</b> et les événements <b>« unmatched »</b> ci-dessous :
          ce sont eux qu’il faut rattraper en priorité.
          {stalePending > 0 ? ` ⚠️ ${stalePending} session(s) en attente depuis plus d’1 h sur cette page.` : ''}
        </p>
        <button onClick={() => setReloadTick((t) => t + 1)} className="mt-2.5 text-xs font-extrabold text-brand flex items-center gap-1 rounded-full bg-white border border-peach-border px-3 py-1">
          <RefreshCw className="w-3.5 h-3.5" /> Actualiser
        </button>
      </div>

      {errors.map((e) => (
        <p key={e} className="text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2.5 text-sm font-semibold mb-2">{e}</p>
      ))}
      {loading && <p className="text-sm text-neutral-500 font-semibold mb-3">Chargement…</p>}

      {/* Événements non rapprochés */}
      <h3 className="font-display font-extrabold text-ink mb-2">🚨 Paiements non rapprochés / événements en échec ({events.length} affichés, plafond {PAGE_SIZE} plus récents)</h3>
      {events.length === 0 && errors.length > 0 ? (
        <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3.5 py-2.5 mb-4">Événements non chargés (voir erreur ci-dessus) : impossible de dire s’il y en a. Actualisez.</p>
      ) : events.length === 0 ? (
        <p className="text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-2xl px-3.5 py-2.5 mb-4">✅ Aucun événement « unmatched », « failed » ou bloqué en « received » parmi les {PAGE_SIZE} plus récents.</p>
      ) : (
        <div className="space-y-2.5 mb-5">
          {events.map((e) => (
            <div key={e.id} className="bg-white border border-red-300 rounded-3xl p-4 shadow-card">
              <div className="flex items-center justify-between gap-2">
                <span className="font-display font-extrabold text-sm text-ink">{e.event ?? 'Événement SasPay'}</span>
                <span className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full ${e.outcome === 'unmatched' ? 'bg-red-600 text-white' : 'bg-amber-100 text-amber-800'}`}>{e.outcome}</span>
              </div>
              <div className="text-xs text-neutral-500 mt-1.5 space-y-0.5 tabular-nums">
                <p>Montant : <b className="text-ink">{e.amount !== null && e.amount !== undefined ? formatPrice(Number(e.amount)) : '—'}</b>{e.network ? ` · réseau ${e.network}` : ''} · {formatDateTime(e.created_at)} ({ageLabel(e.created_at)})</p>
                {e.transaction_reference && <p className="break-all">Référence transaction : {e.transaction_reference}</p>}
                {e.session_id && <p className="break-all">Session : {e.session_id}</p>}
                <p>Livreur : {e._courier ? `${e._courier.name} (${e._courier.phone})` : 'non identifié — c’est le problème à résoudre'}</p>
              </div>
              <button onClick={() => void reconcile(e.session_id ?? null, e.courier_id ?? null)}
                disabled={busy[`recon-${e.session_id ?? e.courier_id}`]}
                className="mt-3 w-full py-2.5 rounded-full bg-ink disabled:bg-neutral-300 text-white text-xs font-extrabold">
                {busy[`recon-${e.session_id ?? e.courier_id}`] ? 'Réconciliation…' : '🔧 Tenter la réconciliation'}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Sessions */}
      <h3 className="font-display font-extrabold text-ink mb-2">Sessions de paiement</h3>
      <div className="flex gap-1 p-1 bg-white border border-neutral-200/80 rounded-full mb-3.5 shadow-card">
        {([['pending', 'En attente'], ['failed', 'Échouées'], ['paid', 'Payées'], ['all', 'Toutes']] as const).map(([k, label]) => (
          <button key={k} onClick={() => { setFilter(k); setPage(0); }}
            className={`flex-1 py-2 rounded-full font-bold text-[11px] transition-colors ${filter === k ? 'bg-ink text-white shadow-sm' : 'text-neutral-500'}`}>{label}</button>
        ))}
      </div>
      <SearchBox value={search.input} onChange={search.setInput} placeholder="Rechercher : nom, téléphone, session, référence…" />
      {sessions.length === 0 && !loading && errors.length > 0 ? (
        <EmptyState text="Sessions non chargées (voir erreur ci-dessus) : impossible de dire s’il y en a. Actualisez." />
      ) : sessions.length === 0 && !loading ? (
        <EmptyState text="Aucune session dans ce filtre." />
      ) : (
        <div className="space-y-2.5">
          {sessions.map((s) => {
            const st = SESSION_STATUS[s.status] ?? { label: s.status, cls: 'bg-neutral-200 text-neutral-600' };
            const old = s.status === 'pending' && Date.now() - new Date(s.created_at).getTime() > 3600000;
            return (
              <div key={s.session_id} className={`bg-white border rounded-3xl p-4 shadow-card ${old ? 'border-amber-400' : 'border-neutral-200/80'}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-display font-extrabold text-sm text-ink">
                    {s._courier ? `${s._courier.name} (${s._courier.phone})` : 'Livreur inconnu'}
                  </span>
                  <span className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full ${st.cls}`}>{st.label}</span>
                </div>
                <div className="text-xs text-neutral-500 mt-1.5 space-y-0.5 tabular-nums">
                  <p>{formatPrice(Number(s.amount ?? SUBSCRIPTION_PRICE))} · créée le {formatDateTime(s.created_at)} ({ageLabel(s.created_at)}){old ? ' ⚠️ ancienne' : ''}</p>
                  {s.paid_at && <p>Payée le {formatDateTime(s.paid_at)}</p>}
                  <p className="break-all">Session : {s.session_id}</p>
                  {s.transaction_reference && <p className="break-all">Référence : {s.transaction_reference}</p>}
                </div>
                {(s.status === 'pending' || s.status === 'failed') && (
                  <button onClick={() => void reconcile(s.session_id, s.courier_id)}
                    disabled={busy[`recon-${s.session_id}`]}
                    className="mt-3 w-full py-2.5 rounded-full bg-ink disabled:bg-neutral-300 text-white text-xs font-extrabold">
                    {busy[`recon-${s.session_id}`] ? 'Réconciliation…' : '🔧 Réconcilier / rattraper ce paiement'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      <Pager page={page} total={total} onPage={setPage} />

      {/* Activations */}
      <h3 className="font-display font-extrabold text-ink mt-6 mb-2">✅ Activations SasPay récentes ({activations.length} affichées, plafond 50 plus récentes)</h3>
      {activations.length === 0 && errors.length > 0 ? (
        <EmptyState text="Activations non chargées (voir erreur ci-dessus). Actualisez." />
      ) : activations.length === 0 ? (
        <EmptyState text="Aucune activation SasPay enregistrée pour le moment." />
      ) : (
        <div className="space-y-2">
          {activations.map((a) => (
            <div key={a.id} className="bg-white border border-neutral-200/80 rounded-2xl px-4 py-3 shadow-card text-sm tabular-nums">
              <span className="font-bold text-ink">{a._courier ? `${a._courier.name} (${a._courier.phone})` : 'Livreur'}</span>
              <span className="text-neutral-500"> — activé le {formatDateTime(a.validated_at)}, jusqu’au {formatDate(a.ends_at)} · {formatPrice(a.amount ?? SUBSCRIPTION_PRICE)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Support : signalements + demandes entreprise ───────────────────────────

function SupportAdmin({ busy, run, ok, fail, refreshStore }: AdminCtx) {
  const store = useStore();
  const { state } = store;
  const [filter, setFilter] = useState<'tous' | ReportStatus>('tous');
  const nextStatus = (s: ReportStatus): ReportStatus => (s === 'nouveau' ? 'en_cours' : 'resolu');
  const reports = state.supportReports.filter((r) => filter === 'tous' || r.status === filter);
  const storeLoadError = store.loadError;
  const business = state.businessRequests.filter((b) => filter === 'tous' || b.status === filter);

  const setReport = (id: string, status: ReportStatus) => run(`rep-${id}`, async () => {
    try {
      const applied = await store.adminSetReportStatus(id, status);
      if (applied === false) throw new Error('mise à jour refusée par le serveur');
      // Vérifier que le changement est bien visible après rechargement.
      await refreshStore();
      ok(status === 'resolu' ? 'Signalement marqué comme résolu.' : 'Signalement marqué « en cours de traitement ».');
    } catch (e) { fail(`Mise à jour du signalement impossible : ${errText(e)}`); }
  });
  const setBusiness = (id: string, status: ReportStatus) => run(`biz-${id}`, async () => {
    try {
      const applied = await store.adminSetBusinessStatus(id, status);
      if (applied === false) throw new Error('mise à jour refusée par le serveur');
      await refreshStore();
      ok(status === 'resolu' ? 'Demande entreprise marquée comme traitée.' : 'Demande entreprise marquée « en cours de traitement ».');
    } catch (e) { fail(`Mise à jour de la demande impossible : ${errText(e)}`); }
  });

  return (
    <div>
      <div className="flex gap-1 p-1 bg-white border border-neutral-200/80 rounded-full mb-4 shadow-card">
        {([['tous', 'Tous'], ['nouveau', 'Nouveaux'], ['en_cours', 'En cours'], ['resolu', 'Résolus']] as const).map(([k, label]) => (
          <button key={k} onClick={() => setFilter(k)}
            className={`flex-1 py-2 rounded-full font-bold text-[11px] transition-colors ${filter === k ? 'bg-ink text-white shadow-sm' : 'text-neutral-500'}`}>{label}</button>
        ))}
      </div>

      <h3 className="font-display font-extrabold text-ink flex items-center gap-2 mb-3">
        <LifeBuoy className="w-5 h-5 text-brand" /> Signalements des utilisateurs ({reports.length} affichés, plafond 200 plus récents chargés)
      </h3>
      {reports.length === 0 && storeLoadError ? <EmptyState text="Signalements non chargés (erreur de chargement) : impossible de dire s’il y en a. Actualisez." />
        : reports.length === 0 ? <EmptyState text="Aucun signalement dans ce filtre." /> : (
        <div className="space-y-3">
          {reports.map((r) => {
            const delivery = r.deliveryId ? state.deliveries.find((d) => d.id === r.deliveryId) : undefined;
            const reporter = state.profiles.find((p) => p.id === r.reporterId);
            return (
              <div key={r.id} className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-display font-extrabold text-sm text-ink">{REPORT_CATEGORY_LABELS[r.category] ?? 'Signalement'}</span>
                  <StatusPill status={r.status} />
                </div>
                <p className="text-sm text-neutral-700 mt-1.5 leading-relaxed">{r.message}</p>
                <div className="text-xs text-neutral-500 mt-2 flex flex-wrap gap-x-3 gap-y-1">
                  <span>👤 {r.reporterName}{reporter ? ` — ${reporter.phone}` : ''}</span>
                  <span>🕐 {formatDateTime(r.createdAt)}</span>
                  {delivery && <span>📦 {delivery.pickupLabel} → {delivery.dropoffLabel} ({formatPrice(delivery.price)})</span>}
                </div>
                <div className="flex gap-2 mt-3">
                  {reporter?.phone && (
                    <>
                      <a href={`tel:${reporter.phone}`} className="flex-1 py-2.5 rounded-full bg-green-50 text-green-700 text-xs font-extrabold text-center">📞 Appeler</a>
                      <a href={`https://wa.me/${reporter.phone.replace(/\D/g, '')}`} target="_blank" rel="noreferrer" className="flex-1 py-2.5 rounded-full bg-green-600 text-white text-xs font-extrabold text-center">💬 WhatsApp</a>
                    </>
                  )}
                  {r.status !== 'resolu' && (
                    <button onClick={() => void setReport(r.id, nextStatus(r.status))} disabled={busy[`rep-${r.id}`]}
                      className="flex-[2] py-2.5 rounded-full bg-ink disabled:bg-neutral-300 text-white text-xs font-extrabold">
                      {busy[`rep-${r.id}`] ? '…' : r.status === 'nouveau' ? 'Marquer « en cours »' : 'Marquer comme résolu'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <h3 className="font-display font-extrabold text-ink mt-7 mb-3">🏢 Demandes SOUTRAMOTOR Entreprise ({business.length} affichées, plafond 200 plus récents chargés)</h3>
      {business.length === 0 && storeLoadError ? <EmptyState text="Demandes non chargées (erreur de chargement). Actualisez." />
        : business.length === 0 ? <EmptyState text="Aucune demande entreprise dans ce filtre." /> : (
        <div className="space-y-3">
          {business.map((b) => (
            <div key={b.id} className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
              <div className="flex items-center justify-between gap-2">
                <span className="font-display font-extrabold text-sm text-ink">{b.companyName}</span>
                <StatusPill status={b.status} />
              </div>
              <div className="text-xs text-neutral-500 mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
                <span>📞 {b.phone}</span>
                {b.estimatedVolume && <span>📦 Volume : {b.estimatedVolume}</span>}
                <span>🕐 {formatDateTime(b.createdAt)}</span>
                {b.requesterName && <span>👤 {b.requesterName}</span>}
              </div>
              {b.message && <p className="text-sm text-neutral-700 mt-1.5 leading-relaxed">{b.message}</p>}
              <div className="flex gap-2 mt-3">
                <a href={`tel:${b.phone}`} className="flex-1 py-2.5 rounded-full bg-green-50 text-green-700 text-xs font-extrabold text-center">📞 Appeler</a>
                <a href={`https://wa.me/${b.phone.replace(/\D/g, '').replace(/^0/, '225')}`} target="_blank" rel="noreferrer" className="flex-1 py-2.5 rounded-full bg-green-600 text-white text-xs font-extrabold text-center">💬 WhatsApp</a>
                {b.status !== 'resolu' && (
                  <button onClick={() => void setBusiness(b.id, nextStatus(b.status))} disabled={busy[`biz-${b.id}`]}
                    className="flex-[2] py-2.5 rounded-full bg-ink disabled:bg-neutral-300 text-white text-xs font-extrabold">
                    {busy[`biz-${b.id}`] ? '…' : b.status === 'nouveau' ? 'Marquer « en cours »' : 'Marquer comme traitée'}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Codes promo d'abonnement ───────────────────────────────────────────────

function PromosAdmin({ busy, run, ok, fail }: Omit<AdminCtx, 'refreshStore'>) {
  const store = useStore();
  const { state } = store;
  const [code, setCode] = useState('');
  const [days, setDays] = useState('7');
  const [maxUses, setMaxUses] = useState('');
  const [expires, setExpires] = useState('');
  const [error, setError] = useState('');
  const [created, setCreated] = useState(false);

  const submit = () => run('promo-create', async () => {
    setError(''); setCreated(false);
    if (code.trim().length < 8 || code.trim().length > 40) return setError('Le code promo doit faire entre 8 et 40 caractères (ex. BIENVENUE7).');
    if (!/^\d+$/.test(days.trim())) return setError('Le nombre de jours offerts doit être un entier (ex. 7, pas 7,5).');
    const daysNum = parseInt(days, 10);
    if (daysNum < 1 || daysNum > 365) return setError('Le nombre de jours offerts doit être entre 1 et 365.');
    if (maxUses.trim() && !/^\d+$/.test(maxUses.trim())) {
      return setError('Le nombre maximum d’utilisations doit être un entier (ou laissez vide pour illimité).');
    }
    const maxUsesNum = maxUses.trim() ? parseInt(maxUses, 10) : null;
    if (maxUsesNum !== null && (maxUsesNum < 1 || maxUsesNum > 100_000)) {
      return setError('Le nombre maximum d’utilisations doit être entre 1 et 100 000 (ou laissez vide pour illimité).');
    }
    if (expires && new Date(`${expires}T23:59:59`).getTime() <= Date.now()) {
      return setError('La date d’expiration doit être dans le futur.');
    }
    try {
      const err = await store.adminCreatePromoCode({
        code: code.trim(), days: daysNum, maxUses: maxUsesNum,
        expiresAt: expires ? new Date(`${expires}T23:59:59`).toISOString() : null,
      });
      if (err) return setError(err);
      setCreated(true); setCode(''); setMaxUses(''); setExpires('');
      ok('Code promo créé.');
    } catch (e) { setError(errText(e)); }
  });

  const toggle = (id: string, active: boolean) => run(`promo-${id}`, async () => {
    try {
      const applied = await store.adminTogglePromoCode(id, active);
      if (applied === false) throw new Error('mise à jour refusée par le serveur');
      ok(active ? 'Code promo réactivé.' : 'Code promo désactivé.');
    } catch (e) { fail(`Changement du code promo impossible : ${errText(e)}`); }
  });

  const inputCls = 'w-full border border-neutral-200 rounded-2xl px-3.5 py-2.5 outline-none font-medium text-ink placeholder:font-normal focus:border-brand focus:ring-2 focus:ring-brand/15 text-sm bg-canvas';

  return (
    <div>
      <h3 className="font-display font-extrabold text-ink flex items-center gap-2 mb-3">
        <Ticket className="w-5 h-5 text-brand" /> Créer un code promo
      </h3>
      <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card space-y-3">
        <input value={code} maxLength={40} onChange={(e) => setCode(e.target.value.toUpperCase())}
          placeholder="Code 8 à 40 caractères (ex. BIENVENUE7, FETE2026)" className={`${inputCls} uppercase font-bold`} />
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide">Jours offerts (entier 1–365)</label>
            <input value={days} onChange={(e) => setDays(e.target.value)} inputMode="numeric" className={`${inputCls} mt-1 tabular-nums`} />
          </div>
          <div>
            <label className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide">Utilisations max (entier, vide = illimité)</label>
            <input value={maxUses} onChange={(e) => setMaxUses(e.target.value)} inputMode="numeric" placeholder="Illimité" className={`${inputCls} mt-1 tabular-nums`} />
          </div>
        </div>
        <div>
          <label className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide">Date d’expiration future (optionnel)</label>
          <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} className={`${inputCls} mt-1`} />
        </div>
        {error && <p className="text-red-600 text-sm font-semibold">{error}</p>}
        {created && <p className="text-green-700 text-sm font-semibold">✅ Code créé : les livreurs peuvent l’utiliser dans leur onglet Abonnement.</p>}
        <button onClick={() => void submit()} disabled={busy['promo-create']}
          className="w-full bg-brand disabled:bg-neutral-300 text-white font-display font-extrabold py-3 rounded-full shadow-sm">
          {busy['promo-create'] ? 'Création…' : 'Créer le code promo'}
        </button>
      </div>

      <h3 className="font-display font-extrabold text-ink mt-6 mb-3">Codes existants ({state.promoCodes.length} affichés, plafond 200 plus récents chargés)</h3>
      {state.promoCodes.length === 0 && store.loadError ? <EmptyState text="Codes non chargés (erreur de chargement). Actualisez." />
        : state.promoCodes.length === 0 ? <EmptyState text="Aucun code promo créé pour le moment." /> : (
        <div className="space-y-2.5">
          {state.promoCodes.map((p) => {
            const expired = p.expiresAt !== null && new Date(p.expiresAt).getTime() < Date.now();
            const exhausted = p.maxUses !== null && p.usesCount >= p.maxUses;
            return (
              <div key={p.id} className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-display font-extrabold tracking-wider text-ink">{p.code}</span>
                  <span className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full ${!p.active ? 'bg-neutral-200 text-neutral-600' : expired || exhausted ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'}`}>
                    {!p.active ? 'Désactivé' : expired ? 'Expiré' : exhausted ? 'Épuisé' : 'Actif'}
                  </span>
                </div>
                <div className="text-xs text-neutral-500 mt-1.5 flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
                  <span>🎁 +{p.days} jour(s) d’abonnement</span>
                  <span>Utilisé {p.usesCount}{p.maxUses !== null ? ` / ${p.maxUses}` : ''} fois</span>
                  <span>Créé le {formatDate(p.createdAt)}</span>
                  {p.expiresAt && <span>Expire le {formatDate(p.expiresAt)}</span>}
                </div>
                {!p.active && (expired || exhausted) ? (
                  <p className="mt-3 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3 py-2">
                    {expired ? 'Code expiré : réactivation impossible, créez un nouveau code avec une date future.'
                      : 'Code épuisé (utilisations max atteintes) : réactivation impossible, créez un nouveau code.'}
                  </p>
                ) : (
                  <button onClick={() => void toggle(p.id, !p.active)} disabled={busy[`promo-${p.id}`]}
                    className={`mt-3 w-full py-2.5 rounded-full text-xs font-extrabold disabled:opacity-40 ${p.active ? 'bg-red-50 text-red-600' : 'bg-green-600 text-white'}`}>
                    {busy[`promo-${p.id}`] ? '…' : p.active ? 'Désactiver ce code' : 'Réactiver ce code'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

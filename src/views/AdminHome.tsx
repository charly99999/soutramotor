import { useMemo, useState } from 'react';
import { BadgeCheck, Ban, Bike, CheckCircle2, ClipboardList, LifeBuoy, ShieldCheck, Ticket, Users, Wallet } from 'lucide-react';
import { useStore, cancellationRate, formatPrice, formatDate, formatDateTime, isSubscriptionActive, isToday, subscriptionOf } from '../store';
import type { ReportStatus } from '../types';
import { SUBSCRIPTION_PRICE } from '../types';
import { AddressLine, EmptyState, Stars, StatusBadge } from '../components/ui';

type Tab = 'dashboard' | 'livreurs' | 'livraisons' | 'support' | 'promos';

const REPORT_CATEGORY_LABELS: Record<string, string> = {
  retard: 'Livraison en retard',
  code: 'Problème de code',
  colis: 'Colis perdu / abîmé',
  comportement: 'Comportement',
  paiement: 'Paiement / prix',
  autre: 'Autre',
};

function StatusPill({ status }: { status: ReportStatus }) {
  return (
    <span
      className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
        status === 'resolu'
          ? 'bg-green-100 text-green-700'
          : status === 'en_cours'
            ? 'bg-blue-100 text-blue-700'
            : 'bg-amber-100 text-amber-800'
      }`}
    >
      {status === 'resolu' ? 'Résolu' : status === 'en_cours' ? 'En cours' : 'Nouveau'}
    </span>
  );
}

export default function AdminHome() {
  const store = useStore();
  const { state } = store;
  const [tab, setTab] = useState<Tab>('dashboard');
  // Clôture manuelle d'une livraison bloquée (motif obligatoire)
  const [closingId, setClosingId] = useState<string | null>(null);
  const [closeReason, setCloseReason] = useState('');
  const [closeVerified, setCloseVerified] = useState(false);
  const [closeError, setCloseError] = useState('');
  const [closing, setClosing] = useState(false);

  const submitClose = async (id: string) => {
    if (!closeReason.trim()) return setCloseError('Le motif de clôture est obligatoire.');
    if (!closeVerified) return setCloseError('Confirmez d’abord la vérification téléphonique.');
    setClosing(true);
    setCloseError('');
    try {
      await store.adminCloseDelivery(id, closeReason);
      setClosingId(null);
      setCloseReason('');
      setCloseVerified(false);
    } catch {
      setCloseError('La clôture manuelle a échoué. Réessayez.');
    } finally {
      setClosing(false);
    }
  };

  const stats = useMemo(() => {
    const activeSubs = state.subscriptions.filter((s) => isSubscriptionActive(s)).length;
    // Revenus : abonnements validés × 2 000 F (v1 : estimé à partir des validations)
    const validated = state.subscriptions.filter((s) => s.validatedAt).length;
    const revenue = validated * SUBSCRIPTION_PRICE;
    const today = state.deliveries.filter((d) => isToday(d.deliveredAt)).length;
    const pendingPayments = state.subscriptions.filter((s) => s.status === 'en_attente_validation').length;
    return {
      couriers: state.couriers.length,
      clients: state.profiles.filter((p) => p.role === 'client').length,
      activeSubs, revenue, today,
      total: state.deliveries.length,
      pendingPayments,
      newReports: state.supportReports.filter((r) => r.status === 'nouveau').length,
      newBusiness: state.businessRequests.filter((r) => r.status === 'nouveau').length,
      deliveredTotal: state.deliveries.filter((d) => d.status === 'livree').length,
    };
  }, [state]);

  return (
    <div>
      <div className="flex flex-wrap gap-1 p-1 bg-neutral-100 rounded-2xl mb-4">
        {(
          [
            { key: 'dashboard', label: 'Tableau de bord' },
            { key: 'livreurs', label: `Livreurs${stats.pendingPayments ? ` (${stats.pendingPayments} ⏳)` : ''}` },
            { key: 'livraisons', label: 'Livraisons' },
            { key: 'support', label: `Support${stats.newReports + stats.newBusiness ? ` (${stats.newReports + stats.newBusiness})` : ''}` },
            { key: 'promos', label: 'Codes promo' },
          ] as { key: Tab; label: string }[]
        ).map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`flex-1 min-w-[30%] py-2 rounded-xl font-bold text-[11px] ${tab === t.key ? 'bg-neutral-900 text-white shadow' : 'text-neutral-500'}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'dashboard' && (
        <div>
          <div className="grid grid-cols-2 gap-3">
            {[
              { icon: Bike, label: 'Livreurs inscrits', value: String(stats.couriers), dark: false },
              { icon: Users, label: 'Clients inscrits', value: String(stats.clients), dark: false },
              { icon: BadgeCheck, label: 'Abonnements actifs', value: String(stats.activeSubs), dark: true },
              { icon: Wallet, label: 'Revenus abonnements', value: formatPrice(stats.revenue), dark: true },
              { icon: ClipboardList, label: 'Livraisons du jour', value: String(stats.today), dark: false },
              { icon: CheckCircle2, label: 'Livraisons au total', value: `${stats.deliveredTotal} / ${stats.total}`, dark: false },
            ].map(({ icon: Icon, label, value, dark }) => (
              <div key={label} className={`rounded-2xl p-4 ${dark ? 'bg-neutral-950' : 'bg-white border border-neutral-200 shadow-sm'}`}>
                <Icon className={`w-5 h-5 ${dark ? 'text-brand' : 'text-brand'}`} />
                <div className={`font-black text-xl mt-2 ${dark ? 'text-white' : 'text-neutral-900'}`}>{value}</div>
                <div className={`text-xs ${dark ? 'text-neutral-400' : 'text-neutral-500'}`}>{label}</div>
              </div>
            ))}
          </div>
          {stats.pendingPayments > 0 && (
            <button
              onClick={() => setTab('livreurs')}
              className="w-full mt-4 bg-amber-50 border border-amber-300 text-amber-800 font-bold text-sm rounded-2xl py-3"
            >
              ⏳ {stats.pendingPayments} paiement(s) d'abonnement en attente de validation — voir les livreurs
            </button>
          )}
          <p className="text-[11px] text-neutral-400 mt-4 leading-relaxed">
            Modèle économique : {formatPrice(SUBSCRIPTION_PRICE)} / mois par livreur, 0 % de commission sur les livraisons.
            Les revenus correspondent aux abonnements validés dans le système (paiements Wave / MTN Money confirmés par l'admin).
          </p>
        </div>
      )}

      {tab === 'livreurs' && (
        <div className="space-y-3">
          {state.couriers.length === 0 ? (
            <EmptyState text="Aucun livreur inscrit." />
          ) : (
            state.couriers.map((c) => {
              const sub = subscriptionOf(state, c.id);
              const active = isSubscriptionActive(sub);
              const deliveredCount = state.deliveries.filter(
                (d) => d.courierId === c.id && d.status === 'livree',
              ).length;
              const cancelPct = Math.round(cancellationRate(c.cancellationsCount, deliveredCount) * 100);
              return (
                <div key={c.id} className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
                  <div className="flex items-start gap-3">
                    {c.photoUrl ? (
                      <img src={c.photoUrl} alt={c.name} className="w-12 h-12 rounded-full object-cover" />
                    ) : (
                      <div className="w-12 h-12 rounded-full bg-brand-light flex items-center justify-center font-black text-brand text-lg">
                        {c.name.charAt(0)}
                      </div>
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="font-black text-neutral-900 flex items-center gap-1.5">
                        {c.name}
                        {c.verified ? (
                          <span className="text-[10px] bg-green-100 text-green-700 font-bold px-1.5 py-0.5 rounded-full flex items-center gap-0.5">
                            <ShieldCheck className="w-3 h-3" /> Vérifié
                          </span>
                        ) : (
                          <span className="text-[10px] bg-neutral-100 text-neutral-500 font-bold px-1.5 py-0.5 rounded-full">Non vérifié</span>
                        )}
                      </div>
                      <div className="text-xs text-neutral-500">
                        {c.phone} — {c.plate}<br />{c.zone}, {c.city} — {c.online ? '🟢 en ligne' : '⚪ hors ligne'}
                      </div>
                      <div className="flex items-center gap-1.5 mt-1">
                        <Stars value={c.ratingAvg} size={12} />
                        <span className="text-[11px] text-neutral-500">{c.ratingAvg.toFixed(1)} ({c.ratingCount} avis)</span>
                      </div>
                      <div className={`text-[11px] mt-1 font-semibold ${cancelPct >= 20 ? 'text-red-600' : 'text-neutral-500'}`}>
                        Annulations : {c.cancellationsCount} — taux {cancelPct} % ({deliveredCount} livrées)
                        {c.referralCode ? ` · Code parrain : ${c.referralCode}` : ''}
                      </div>
                    </div>
                  </div>

                  <div className={`mt-3 rounded-xl px-3 py-2 text-xs font-semibold ${active ? 'bg-green-50 text-green-800' : sub?.status === 'en_attente_validation' ? 'bg-amber-50 text-amber-800' : 'bg-neutral-50 text-neutral-600'}`}>
                    {active
                      ? `Abonnement actif jusqu'au ${formatDate(sub?.endsAt ?? null)}`
                      : sub?.status === 'en_attente_validation'
                        ? `⏳ Paiement déclaré le ${formatDateTime(sub.requestedAt)} via ${sub.paymentMethod === 'wave' ? 'Wave' : 'MTN Money'} — à valider`
                        : sub?.status === 'suspendu'
                          ? 'Compte suspendu'
                          : 'Abonnement inactif'}
                    {c.idCardUrl ? ' — pièce d’identité fournie' : ' — pièce d’identité non fournie'}
                  </div>

                  <div className="grid grid-cols-3 gap-2 mt-3">
                    {!c.verified && (
                      <button
                        onClick={() => store.verifyCourier(c.id)}
                        className="py-2 rounded-xl bg-neutral-900 text-white text-xs font-black"
                      >
                        Vérifier le profil
                      </button>
                    )}
                    {sub?.status === 'en_attente_validation' || !active ? (
                      <button
                        onClick={() => store.validateSubscription(c.id)}
                        className="py-2 rounded-xl bg-green-600 text-white text-xs font-black"
                      >
                        Valider +30 jours
                      </button>
                    ) : (
                      <button
                        onClick={() => store.validateSubscription(c.id)}
                        className="py-2 rounded-xl bg-green-100 text-green-800 text-xs font-black"
                      >
                        Prolonger +30 j
                      </button>
                    )}
                    {sub?.status !== 'suspendu' && (
                      <button
                        onClick={() => store.suspendCourier(c.id)}
                        className="py-2 rounded-xl bg-red-50 text-red-600 text-xs font-black flex items-center justify-center gap-1"
                      >
                        <Ban className="w-3.5 h-3.5" /> Suspendre
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {tab === 'livraisons' && (
        <div className="space-y-3">
          {state.deliveries.length === 0 ? (
            <EmptyState text="Aucune livraison pour le moment." />
          ) : (
            [...state.deliveries]
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
              .map((d) => {
                const courier = state.couriers.find((c) => c.id === d.courierId);
                return (
                  <div key={d.id} className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
                    <div className="flex items-center justify-between mb-2">
                      <span className="font-black text-neutral-900">{formatPrice(d.price)}</span>
                      <StatusBadge status={d.status} />
                    </div>
                    <div className="space-y-1.5">
                      <AddressLine icon="pickup" label={d.pickupLabel} />
                      <AddressLine icon="dropoff" label={d.dropoffLabel} />
                    </div>
                    <div className="text-xs text-neutral-500 mt-2.5 flex flex-wrap gap-x-3 gap-y-1">
                      <span>📱 Client : {d.clientName}</span>
                      <span>🏍️ {courier ? courier.name : 'Aucun livreur'}</span>
                      <span>🕐 {formatDateTime(d.createdAt)}</span>
                      <span>🔑 Code : {d.confirmationCode}</span>
                    </div>
                    {(d.codeAttempts >= 3 || (d.codeHelpRequestedAt && d.status !== 'livree' && d.status !== 'annulee')) && (
                      <div className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-2 mt-2.5">
                        {d.codeAttempts >= 3 ? `⚠️ ${d.codeAttempts} essais de code incorrects. ` : ''}
                        {d.codeHelpRequestedAt && d.status !== 'livree' && d.status !== 'annulee'
                          ? '🆘 Le livreur a signalé un problème de code.'
                          : ''}
                      </div>
                    )}
                    {d.closedByAdmin && (
                      <div className="text-xs text-neutral-500 mt-2">
                        Clôturée manuellement par l'admin — motif : {d.adminCloseReason ?? '—'}
                      </div>
                    )}
                    {d.clientConfirmed && (
                      <div className="text-xs text-green-700 font-semibold mt-2">
                        Réception confirmée par le client lui-même.
                      </div>
                    )}
                    {!['livree', 'annulee'].includes(d.status) &&
                      (closingId === d.id ? (
                        <div className="mt-3 bg-neutral-50 border border-neutral-200 rounded-xl p-3">
                          <div className="text-xs font-bold text-neutral-700">
                            Clôture manuelle — à n'utiliser qu'après vérification téléphonique
                          </div>
                          <textarea
                            value={closeReason}
                            onChange={(e) => setCloseReason(e.target.value)}
                            placeholder="Motif obligatoire (ex. code perdu, réception confirmée par téléphone avec le client)"
                            rows={2}
                            className="mt-2 w-full border-2 border-neutral-200 rounded-lg px-2.5 py-2 text-sm outline-none focus:border-brand bg-white"
                          />
                          <label className="flex items-start gap-2 mt-2 text-xs text-neutral-600">
                            <input
                              type="checkbox"
                              checked={closeVerified}
                              onChange={(e) => setCloseVerified(e.target.checked)}
                              className="mt-0.5"
                            />
                            Je confirme avoir vérifié la réception par téléphone (client ou destinataire).
                          </label>
                          {closeError && <p className="text-red-600 text-xs font-medium mt-2">{closeError}</p>}
                          <div className="grid grid-cols-2 gap-2 mt-2.5">
                            <button
                              onClick={() => setClosingId(null)}
                              className="py-2 rounded-lg bg-white border border-neutral-300 text-xs font-black text-neutral-600"
                            >
                              Annuler
                            </button>
                            <button
                              onClick={() => void submitClose(d.id)}
                              disabled={closing}
                              className="py-2 rounded-lg bg-green-600 disabled:bg-neutral-300 text-white text-xs font-black"
                            >
                              {closing ? 'Clôture…' : 'Confirmer la clôture'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          onClick={() => {
                            setClosingId(d.id);
                            setCloseReason('');
                            setCloseVerified(false);
                            setCloseError('');
                          }}
                          className="mt-3 w-full py-2 rounded-xl bg-neutral-900 text-white text-xs font-black"
                        >
                          Clôturer manuellement
                        </button>
                      ))}
                  </div>
                );
              })
          )}
        </div>
      )}

      {tab === 'support' && <SupportAdmin />}
      {tab === 'promos' && <PromosAdmin />}
    </div>
  );
}

// ─── Support : signalements + demandes entreprise (lot V4) ───────────────────

function SupportAdmin() {
  const store = useStore();
  const { state } = store;

  const nextStatus = (s: ReportStatus): ReportStatus =>
    s === 'nouveau' ? 'en_cours' : 'resolu';

  return (
    <div>
      <h3 className="font-black text-neutral-900 flex items-center gap-2 mb-3">
        <LifeBuoy className="w-5 h-5 text-brand" /> Signalements des utilisateurs
      </h3>
      {state.supportReports.length === 0 ? (
        <EmptyState text="Aucun signalement pour le moment." />
      ) : (
        <div className="space-y-3">
          {state.supportReports.map((r) => {
            const delivery = r.deliveryId
              ? state.deliveries.find((d) => d.id === r.deliveryId)
              : undefined;
            const reporter = state.profiles.find((p) => p.id === r.reporterId);
            return (
              <div key={r.id} className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-black text-sm text-neutral-900">
                    {REPORT_CATEGORY_LABELS[r.category] ?? 'Signalement'}
                  </span>
                  <StatusPill status={r.status} />
                </div>
                <p className="text-sm text-neutral-700 mt-1.5 leading-relaxed">{r.message}</p>
                <div className="text-xs text-neutral-500 mt-2 flex flex-wrap gap-x-3 gap-y-1">
                  <span>👤 {r.reporterName}{reporter ? ` — ${reporter.phone}` : ''}</span>
                  <span>🕐 {formatDateTime(r.createdAt)}</span>
                  {delivery && (
                    <span>📦 {delivery.pickupLabel} → {delivery.dropoffLabel} ({formatPrice(delivery.price)})</span>
                  )}
                </div>
                {r.status !== 'resolu' && (
                  <button
                    onClick={() => void store.adminSetReportStatus(r.id, nextStatus(r.status))}
                    className="mt-3 w-full py-2 rounded-xl bg-neutral-900 text-white text-xs font-black"
                  >
                    {r.status === 'nouveau' ? 'Marquer « en cours de traitement »' : 'Marquer comme résolu'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <h3 className="font-black text-neutral-900 mt-7 mb-3">🏢 Demandes SOUTRAMOTOR Entreprise</h3>
      {state.businessRequests.length === 0 ? (
        <EmptyState text="Aucune demande entreprise pour le moment." />
      ) : (
        <div className="space-y-3">
          {state.businessRequests.map((b) => (
            <div key={b.id} className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-black text-sm text-neutral-900">{b.companyName}</span>
                <StatusPill status={b.status} />
              </div>
              <div className="text-xs text-neutral-500 mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
                <span>📞 {b.phone}</span>
                {b.estimatedVolume && <span>📦 Volume : {b.estimatedVolume}</span>}
                <span>🕐 {formatDateTime(b.createdAt)}</span>
                {b.requesterName && <span>👤 {b.requesterName}</span>}
              </div>
              {b.message && <p className="text-sm text-neutral-700 mt-1.5 leading-relaxed">{b.message}</p>}
              {b.status !== 'resolu' && (
                <button
                  onClick={() => void store.adminSetBusinessStatus(b.id, nextStatus(b.status))}
                  className="mt-3 w-full py-2 rounded-xl bg-neutral-900 text-white text-xs font-black"
                >
                  {b.status === 'nouveau' ? 'Marquer « en cours de traitement »' : 'Marquer comme traitée'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Codes promo d'abonnement (lot V4) ───────────────────────────────────────

function PromosAdmin() {
  const store = useStore();
  const { state } = store;
  const [code, setCode] = useState('');
  const [days, setDays] = useState('7');
  const [maxUses, setMaxUses] = useState('');
  const [expires, setExpires] = useState('');
  const [error, setError] = useState('');
  const [created, setCreated] = useState(false);
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    setError('');
    setCreated(false);
    const daysNum = parseInt(days, 10);
    if (!code.trim()) return setError('Le code est obligatoire (ex. BIENVENUE7).');
    if (!Number.isFinite(daysNum) || daysNum <= 0) return setError('Le nombre de jours offerts doit être un nombre positif.');
    const maxUsesNum = maxUses.trim() ? parseInt(maxUses, 10) : null;
    if (maxUsesNum !== null && (!Number.isFinite(maxUsesNum) || maxUsesNum <= 0)) {
      return setError('Le nombre maximum d’utilisations doit être positif (ou laissez vide pour illimité).');
    }
    setSaving(true);
    const err = await store.adminCreatePromoCode({
      code: code.trim(),
      days: daysNum,
      maxUses: maxUsesNum,
      expiresAt: expires ? new Date(`${expires}T23:59:59`).toISOString() : null,
    });
    setSaving(false);
    if (err) return setError(err);
    setCreated(true);
    setCode('');
    setMaxUses('');
    setExpires('');
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm bg-white';

  return (
    <div>
      <h3 className="font-black text-neutral-900 flex items-center gap-2 mb-3">
        <Ticket className="w-5 h-5 text-brand" /> Créer un code promo
      </h3>
      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm space-y-3">
        <input
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase())}
          placeholder="Code (ex. BIENVENUE7, FÊTE30)"
          className={`${inputCls} uppercase font-bold`}
        />
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide">Jours offerts</label>
            <input value={days} onChange={(e) => setDays(e.target.value)} inputMode="numeric" className={`${inputCls} mt-1`} />
          </div>
          <div>
            <label className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide">Utilisations max (vide = illimité)</label>
            <input value={maxUses} onChange={(e) => setMaxUses(e.target.value)} inputMode="numeric" placeholder="Illimité" className={`${inputCls} mt-1`} />
          </div>
        </div>
        <div>
          <label className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide">Date d’expiration (optionnel)</label>
          <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} className={`${inputCls} mt-1`} />
        </div>
        {error && <p className="text-red-600 text-sm font-medium">{error}</p>}
        {created && <p className="text-green-700 text-sm font-semibold">✅ Code créé : les livreurs peuvent l’utiliser dans leur onglet Abonnement.</p>}
        <button
          onClick={() => void submit()}
          disabled={saving}
          className="w-full bg-brand disabled:bg-neutral-300 text-white font-black py-3 rounded-xl"
        >
          {saving ? 'Création…' : 'Créer le code promo'}
        </button>
      </div>

      <h3 className="font-black text-neutral-900 mt-6 mb-3">Codes existants</h3>
      {state.promoCodes.length === 0 ? (
        <EmptyState text="Aucun code promo créé pour le moment." />
      ) : (
        <div className="space-y-2.5">
          {state.promoCodes.map((p) => {
            const expired = p.expiresAt !== null && new Date(p.expiresAt).getTime() < Date.now();
            const exhausted = p.maxUses !== null && p.usesCount >= p.maxUses;
            return (
              <div key={p.id} className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-black tracking-wider text-neutral-900">{p.code}</span>
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                      !p.active
                        ? 'bg-neutral-200 text-neutral-600'
                        : expired
                          ? 'bg-red-100 text-red-700'
                          : exhausted
                            ? 'bg-red-100 text-red-700'
                            : 'bg-green-100 text-green-700'
                    }`}
                  >
                    {!p.active ? 'Désactivé' : expired ? 'Expiré' : exhausted ? 'Épuisé' : 'Actif'}
                  </span>
                </div>
                <div className="text-xs text-neutral-500 mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
                  <span>🎁 +{p.days} jour(s) d’abonnement</span>
                  <span>Utilisé {p.usesCount}{p.maxUses !== null ? ` / ${p.maxUses}` : ''} fois</span>
                  <span>Créé le {formatDate(p.createdAt)}</span>
                  {p.expiresAt && <span>Expire le {formatDate(p.expiresAt)}</span>}
                </div>
                <button
                  onClick={() => void store.adminTogglePromoCode(p.id, !p.active)}
                  className={`mt-3 w-full py-2 rounded-xl text-xs font-black ${p.active ? 'bg-red-50 text-red-600' : 'bg-green-600 text-white'}`}
                >
                  {p.active ? 'Désactiver ce code' : 'Réactiver ce code'}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

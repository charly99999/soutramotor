import { useMemo, useState } from 'react';
import {
  ArrowLeft, Briefcase, Building2, ChevronRight, Clock, HelpCircle, Home,
  KeyRound, LifeBuoy, LogOut, MapPin, Plus, Settings, ShieldCheck, Star, Trash2,
} from 'lucide-react';
import { useStore, formatPrice, formatDate, formatDateTime } from '../store';
import type { AddressLabel, Delivery } from '../types';
import { STATUS_LABELS, SUPPORT_WHATSAPP_INTL } from '../types';
import { geocodeAddress } from '../lib/geo';
import { AddressLine, EmptyState, Stars, StatusBadge } from '../components/ui';

// ─── Profil client complet (lot V4) ──────────────────────────────────────────
// Esprit « écran compte » des grandes applications de VTC/livraison, design
// SOUTRAMOTOR : Historique, Mes adresses, Assistance, Entreprise,
// Paramètres, Sécurité.

type Section = 'menu' | 'historique' | 'adresses' | 'assistance' | 'entreprise' | 'parametres' | 'securite';

const NOTIF_KEY = 'soutramotor.notifications';

const REPORT_CATEGORIES = [
  { value: 'retard', label: 'Livraison en retard' },
  { value: 'code', label: 'Problème avec le code de confirmation' },
  { value: 'colis', label: 'Colis perdu ou abîmé' },
  { value: 'comportement', label: 'Comportement du livreur' },
  { value: 'paiement', label: 'Question de paiement / prix' },
  { value: 'autre', label: 'Autre problème' },
];

const FAQ: { q: string; a: string }[] = [
  {
    q: 'Comment fonctionne SOUTRAMOTOR ?',
    a: 'Vous créez une demande de livraison (point de retrait, destination, colis) : le prix est calculé automatiquement selon la distance. Un livreur abonné accepte votre demande, récupère le colis et vous le suivez en temps réel sur la carte jusqu’à la remise.',
  },
  {
    q: 'À quoi sert le code de confirmation à 4 chiffres ?',
    a: 'C’est la preuve de livraison. Quand vous publiez une demande, l’application génère un code : communiquez-le au destinataire. Le livreur doit le saisir à la remise pour clôturer la course. Sans ce code (ou votre confirmation de réception), la livraison n’est pas considérée comme terminée.',
  },
  {
    q: 'Le destinataire a perdu le code, que faire ?',
    a: 'Le code reste visible en permanence dans le détail de votre livraison. Si le livreur est bloqué, vous pouvez aussi clôturer vous-même la course avec le bouton « Confirmer la réception » dans le détail de la livraison.',
  },
  {
    q: 'Comment partager le suivi avec le destinataire ?',
    a: 'Dans le détail d’une livraison en cours, touchez « Partager le suivi » : le destinataire reçoit un lien WhatsApp qui affiche, sans compte, le statut de la livraison et la position du livreur en direct.',
  },
  {
    q: 'Que se passe-t-il si un livreur annule ma course ?',
    a: 'Votre demande repart automatiquement en attente avec le badge « Livraison prioritaire » : elle est proposée en premier aux livreurs. L’annulation est comptée dans le profil du livreur et suivie par notre équipe.',
  },
  {
    q: 'Combien coûte une livraison ?',
    a: 'Le prix est fixé par l’application : 600 F de prise en charge + 90 F par kilomètre (distance routière), minimum 800 F. Il est affiché avant la publication et ne change plus ensuite. 100 % du prix revient au livreur : SOUTRAMOTOR ne prend aucune commission.',
  },
  {
    q: 'Comment devenir livreur ?',
    a: 'Créez un compte avec le rôle « Livreur », complétez votre profil (moto, ville, zone, photo, pièce d’identité), puis activez l’abonnement de 2 000 F/mois dans l’onglet Abonnement. Vous pourrez alors accepter les demandes des clients, sans aucune commission sur vos courses.',
  },
  {
    q: 'Un problème avec une livraison ?',
    a: 'Utilisez « Signaler un problème » ci-dessous ou dans le détail de la livraison : notre équipe reçoit votre message et peut vous recontacter. Pour une urgence, le bouton WhatsApp du support est le plus rapide.',
  },
];

export default function ClientProfile({ openDelivery }: { openDelivery: (d: Delivery) => void }) {
  const { state, currentProfile, logout } = useStore();
  const [section, setSection] = useState<Section>('menu');

  if (!currentProfile) return null;

  if (section !== 'menu') {
    return (
      <div>
        <button
          onClick={() => setSection('menu')}
          className="flex items-center gap-1 font-bold text-sm text-neutral-600 mb-3"
        >
          <ArrowLeft className="w-4 h-4" /> Mon profil
        </button>
        {section === 'historique' && <HistorySection openDelivery={openDelivery} />}
        {section === 'adresses' && <AddressesSection />}
        {section === 'assistance' && <SupportSection />}
        {section === 'entreprise' && <BusinessSection />}
        {section === 'parametres' && <SettingsSection onLogout={logout} />}
        {section === 'securite' && <SecuritySection />}
      </div>
    );
  }

  const items: { key: Section; icon: typeof Clock; label: string; sub: string }[] = [
    { key: 'historique', icon: Clock, label: 'Historique', sub: 'Vos livraisons passées et vos notes' },
    { key: 'adresses', icon: MapPin, label: 'Mes adresses', sub: 'Maison, Bureau… en un toucher' },
    { key: 'assistance', icon: LifeBuoy, label: 'Assistance', sub: 'Questions fréquentes et support WhatsApp' },
    { key: 'entreprise', icon: Building2, label: 'SOUTRAMOTOR Entreprise', sub: 'Livraisons régulières pour votre activité' },
    { key: 'parametres', icon: Settings, label: 'Paramètres', sub: 'Nom, notifications, déconnexion' },
    { key: 'securite', icon: ShieldCheck, label: 'Sécurité', sub: 'Code de confirmation et suivi partagé' },
  ];

  return (
    <div>
      <div className="bg-neutral-950 rounded-3xl p-5 flex items-center gap-4">
        <div className="w-14 h-14 rounded-full bg-brand flex items-center justify-center text-white font-black text-2xl shrink-0">
          {currentProfile.name.charAt(0).toUpperCase()}
        </div>
        <div className="min-w-0">
          <div className="text-white font-black text-lg truncate">{currentProfile.name}</div>
          <div className="text-neutral-400 text-sm">{currentProfile.phone}</div>
          <div className="text-neutral-500 text-xs mt-0.5">
            Client SOUTRAMOTOR depuis le {formatDate(currentProfile.createdAt)}
          </div>
        </div>
      </div>

      <div className="bg-white border border-neutral-200 rounded-3xl mt-4 overflow-hidden shadow-sm">
        {items.map(({ key, icon: Icon, label, sub }, i) => (
          <button
            key={key}
            onClick={() => setSection(key)}
            className={`w-full flex items-center gap-3 px-4 py-3.5 text-left hover:bg-neutral-50 transition ${i > 0 ? 'border-t border-neutral-100' : ''}`}
          >
            <span className="bg-brand-light rounded-full p-2.5 shrink-0">
              <Icon className="w-5 h-5 text-brand-dark" />
            </span>
            <span className="flex-1 min-w-0">
              <span className="block font-bold text-neutral-900 text-sm">{label}</span>
              <span className="block text-xs text-neutral-500 truncate">{sub}</span>
            </span>
            <ChevronRight className="w-4 h-4 text-neutral-300 shrink-0" />
          </button>
        ))}
      </div>

      <p className="text-center text-[11px] text-neutral-400 mt-4">
        SOUTRAMOTOR — 0 % de commission, prix calculés automatiquement.
      </p>
    </div>
  );
}

// ─── Historique ──────────────────────────────────────────────────────────────

function HistorySection({ openDelivery }: { openDelivery: (d: Delivery) => void }) {
  const { state, currentProfile } = useStore();
  const past = useMemo(
    () =>
      state.deliveries
        .filter((d) => d.clientId === currentProfile?.id && ['livree', 'annulee'].includes(d.status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [state.deliveries, currentProfile?.id],
  );

  if (past.length === 0) {
    return <EmptyState text="Aucune livraison terminée pour le moment. Votre historique apparaîtra ici." />;
  }

  return (
    <div className="space-y-3">
      {past.map((d) => {
        const courier = state.couriers.find((c) => c.id === d.courierId);
        const rating = state.ratings.find((r) => r.deliveryId === d.id);
        return (
          <button
            key={d.id}
            onClick={() => openDelivery(d)}
            className="w-full text-left bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm hover:border-brand transition"
          >
            <div className="flex items-center justify-between mb-2">
              <span className="font-black text-neutral-900">{formatPrice(d.price)}</span>
              <StatusBadge status={d.status} />
            </div>
            <div className="space-y-1.5">
              <AddressLine icon="pickup" label={d.pickupLabel} />
              <AddressLine icon="dropoff" label={d.dropoffLabel} />
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2.5 text-xs text-neutral-500">
              <span>{formatDateTime(d.createdAt)}</span>
              {courier && <span>🏍️ {courier.name}</span>}
              {d.priority && <span className="font-bold text-brand-dark">⚡ Prioritaire</span>}
            </div>
            {rating && (
              <div className="flex items-center gap-2 mt-2">
                <Stars value={rating.stars} size={13} />
                <span className="text-xs text-neutral-500">Votre note{rating.comment ? ` — « ${rating.comment} »` : ''}</span>
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
}

// ─── Mes adresses ────────────────────────────────────────────────────────────

function AddressesSection() {
  const store = useStore();
  const { state } = store;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [label, setLabel] = useState<AddressLabel>('Maison');
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const resetForm = () => {
    setLabel('Maison');
    setText('');
    setEditingId(null);
    setShowForm(false);
    setError('');
  };

  const startEdit = (id: string) => {
    const a = state.addresses.find((x) => x.id === id);
    if (!a) return;
    setEditingId(id);
    setLabel(a.label);
    setText(a.addressText);
    setShowForm(true);
    setError('');
  };

  const save = async () => {
    if (!text.trim()) return setError('L’adresse est obligatoire (quartier, repère…).');
    setSaving(true);
    setError('');
    // Point GPS optionnel : on géocode l'adresse saisie (dictionnaire
    // d'Abidjan + OpenStreetMap) pour pouvoir poser le point en un toucher.
    const point = await geocodeAddress(text.trim(), 'Abidjan');
    if (editingId) {
      await store.updateAddress(editingId, { label, addressText: text, point });
    } else {
      await store.addAddress({ label, addressText: text, point });
    }
    setSaving(false);
    resetForm();
  };

  const labelIcon = (l: AddressLabel) =>
    l === 'Maison' ? <Home className="w-4 h-4" /> : l === 'Bureau' ? <Briefcase className="w-4 h-4" /> : <MapPin className="w-4 h-4" />;

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm';

  return (
    <div>
      <p className="text-sm text-neutral-500 mb-3">
        Enregistrez vos lieux habituels : dans le formulaire de commande, un toucher suffit pour
        remplir le retrait ou la destination.
      </p>

      {state.addresses.length === 0 && !showForm ? (
        <EmptyState text="Aucune adresse enregistrée pour le moment." />
      ) : (
        <div className="space-y-2.5">
          {state.addresses.map((a) => (
            <div key={a.id} className="bg-white border border-neutral-200 rounded-2xl p-3.5 shadow-sm flex items-start gap-3">
              <span className="bg-brand-light rounded-full p-2 text-brand-dark shrink-0">{labelIcon(a.label)}</span>
              <div className="flex-1 min-w-0">
                <div className="font-bold text-sm text-neutral-900">{a.label}</div>
                <div className="text-sm text-neutral-600 leading-snug">{a.addressText}</div>
                <div className="text-[11px] text-neutral-400 mt-0.5">
                  {a.point ? '📍 Point GPS enregistré — pose automatique sur la carte' : 'Le point sera placé par la recherche d’adresse'}
                </div>
              </div>
              <div className="flex flex-col gap-1 shrink-0">
                <button onClick={() => startEdit(a.id)} className="text-xs font-bold text-brand px-2 py-1">
                  Modifier
                </button>
                <button
                  onClick={() => void store.deleteAddress(a.id)}
                  className="text-xs font-bold text-red-500 px-2 py-1 flex items-center gap-1"
                >
                  <Trash2 className="w-3.5 h-3.5" /> Supprimer
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {showForm ? (
        <div className="bg-white border-2 border-brand/40 rounded-2xl p-4 mt-4">
          <div className="grid grid-cols-3 gap-2">
            {(['Maison', 'Bureau', 'Autre'] as AddressLabel[]).map((l) => (
              <button
                key={l}
                onClick={() => setLabel(l)}
                className={`py-2 rounded-xl text-sm font-bold border-2 flex items-center justify-center gap-1.5 ${label === l ? 'border-brand bg-brand text-white' : 'border-neutral-200 text-neutral-600'}`}
              >
                {labelIcon(l)} {l}
              </button>
            ))}
          </div>
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Adresse complète (ex. Angré 8e tranche, près de la pharmacie)"
            className={`${inputCls} mt-3`}
          />
          <p className="text-[11px] text-neutral-400 mt-1.5">
            L’application essaiera de placer le point GPS automatiquement à partir de cette adresse.
          </p>
          {error && <p className="text-red-600 text-sm font-medium mt-2">{error}</p>}
          <div className="grid grid-cols-2 gap-2 mt-3">
            <button onClick={resetForm} className="py-2.5 rounded-xl border-2 border-neutral-200 font-bold text-sm text-neutral-600">
              Annuler
            </button>
            <button
              onClick={() => void save()}
              disabled={saving}
              className="py-2.5 rounded-xl bg-brand disabled:bg-neutral-300 text-white font-black text-sm"
            >
              {saving ? 'Enregistrement…' : editingId ? 'Enregistrer' : 'Ajouter'}
            </button>
          </div>
        </div>
      ) : (
        <button
          onClick={() => { resetForm(); setShowForm(true); }}
          className="w-full mt-4 py-3 rounded-2xl border-2 border-dashed border-neutral-300 text-neutral-600 font-bold text-sm flex items-center justify-center gap-2"
        >
          <Plus className="w-4 h-4" /> Ajouter une adresse
        </button>
      )}
    </div>
  );
}

// ─── Assistance ──────────────────────────────────────────────────────────────

export function SupportSection({ deliveryId }: { deliveryId?: string }) {
  const store = useStore();
  const { state, currentProfile } = store;
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const [category, setCategory] = useState('autre');
  const [message, setMessage] = useState('');
  const [linkedDelivery, setLinkedDelivery] = useState<string>(deliveryId ?? '');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');

  const myDeliveries = useMemo(
    () =>
      state.deliveries
        .filter((d) => d.clientId === currentProfile?.id || d.courierId === currentProfile?.id)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 20),
    [state.deliveries, currentProfile?.id],
  );

  const whatsappText = encodeURIComponent(
    `Bonjour SOUTRAMOTOR, je suis ${currentProfile?.name ?? ''} (${currentProfile?.phone ?? ''}). J’ai besoin d’aide : `,
  );

  const submit = async () => {
    if (!message.trim()) return setError('Décrivez votre problème en quelques mots.');
    setSending(true);
    setError('');
    const ok = await store.submitSupportReport({
      deliveryId: linkedDelivery || null,
      category,
      message,
    });
    setSending(false);
    if (ok) {
      setSent(true);
      setMessage('');
    } else {
      setError('L’envoi a échoué (problème de connexion). Réessayez ou utilisez WhatsApp.');
    }
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm bg-white';

  return (
    <div>
      <a
        href={`https://wa.me/${SUPPORT_WHATSAPP_INTL}?text=${whatsappText}`}
        target="_blank"
        rel="noreferrer"
        className="w-full bg-green-600 hover:bg-green-700 text-white font-black py-3.5 rounded-2xl flex items-center justify-center gap-2 transition"
      >
        💬 Contacter le support sur WhatsApp
      </a>
      <p className="text-[11px] text-neutral-400 text-center mt-1.5">
        Réponse la plus rapide pour les urgences (course en cours).
      </p>

      {/* FAQ */}
      <h3 className="font-black text-neutral-900 mt-6 mb-2 flex items-center gap-2">
        <HelpCircle className="w-5 h-5 text-brand" /> Questions fréquentes
      </h3>
      <div className="space-y-2">
        {FAQ.map((item, i) => (
          <div key={item.q} className="bg-white border border-neutral-200 rounded-2xl overflow-hidden">
            <button
              onClick={() => setOpenFaq(openFaq === i ? null : i)}
              className="w-full flex items-center justify-between gap-2 px-4 py-3 text-left"
            >
              <span className="font-bold text-sm text-neutral-900">{item.q}</span>
              <ChevronRight className={`w-4 h-4 text-neutral-400 shrink-0 transition-transform ${openFaq === i ? 'rotate-90' : ''}`} />
            </button>
            {openFaq === i && (
              <p className="px-4 pb-3.5 text-sm text-neutral-600 leading-relaxed">{item.a}</p>
            )}
          </div>
        ))}
      </div>

      {/* Signaler un problème */}
      <h3 className="font-black text-neutral-900 mt-6 mb-2">Signaler un problème</h3>
      {sent ? (
        <div className="bg-green-50 border border-green-200 rounded-2xl p-4 text-sm text-green-800">
          ✅ <b>Signalement envoyé.</b> Notre équipe le voit dans son tableau de bord et peut vous
          recontacter. Vous pouvez suivre son statut ci-dessous.
        </div>
      ) : (
        <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm space-y-3">
          <select value={category} onChange={(e) => setCategory(e.target.value)} className={inputCls}>
            {REPORT_CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>{c.label}</option>
            ))}
          </select>
          {myDeliveries.length > 0 && (
            <select value={linkedDelivery} onChange={(e) => setLinkedDelivery(e.target.value)} className={inputCls}>
              <option value="">Livraison concernée (optionnel)</option>
              {myDeliveries.map((d) => (
                <option key={d.id} value={d.id}>
                  {formatDate(d.createdAt)} — {d.pickupLabel} → {d.dropoffLabel} ({STATUS_LABELS[d.status]})
                </option>
              ))}
            </select>
          )}
          <textarea
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            rows={3}
            placeholder="Décrivez le problème (que s’est-il passé ?)"
            className={inputCls}
          />
          {error && <p className="text-red-600 text-sm font-medium">{error}</p>}
          <button
            onClick={() => void submit()}
            disabled={sending}
            className="w-full bg-neutral-900 disabled:bg-neutral-300 text-white font-black py-3 rounded-xl"
          >
            {sending ? 'Envoi…' : 'Envoyer le signalement'}
          </button>
        </div>
      )}

      {/* Mes signalements */}
      {state.supportReports.length > 0 && (
        <div className="mt-5">
          <h4 className="font-bold text-sm text-neutral-700 mb-2">Mes signalements</h4>
          <div className="space-y-2">
            {state.supportReports.map((r) => (
              <div key={r.id} className="bg-neutral-50 border border-neutral-200 rounded-xl px-3.5 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-neutral-700">
                    {REPORT_CATEGORIES.find((c) => c.value === r.category)?.label ?? 'Signalement'}
                  </span>
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                      r.status === 'resolu'
                        ? 'bg-green-100 text-green-700'
                        : r.status === 'en_cours'
                          ? 'bg-blue-100 text-blue-700'
                          : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {r.status === 'resolu' ? 'Résolu' : r.status === 'en_cours' ? 'En cours de traitement' : 'Reçu'}
                  </span>
                </div>
                <p className="text-sm text-neutral-600 mt-1 leading-snug">{r.message}</p>
                <p className="text-[11px] text-neutral-400 mt-1">{formatDateTime(r.createdAt)}</p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── SOUTRAMOTOR Entreprise ──────────────────────────────────────────────────

function BusinessSection() {
  const store = useStore();
  const { state, currentProfile } = store;
  const [company, setCompany] = useState('');
  const [phone, setPhone] = useState(currentProfile?.phone ?? '');
  const [volume, setVolume] = useState('');
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');

  const myRequests = state.businessRequests.filter((b) => b.profileId === currentProfile?.id);

  const submit = async () => {
    if (!company.trim()) return setError('Le nom de votre entreprise est obligatoire.');
    if (!phone.trim()) return setError('Un téléphone de contact est obligatoire.');
    setSending(true);
    setError('');
    const ok = await store.submitBusinessRequest({
      companyName: company, phone, estimatedVolume: volume, message,
    });
    setSending(false);
    if (ok) {
      setSent(true);
      setCompany('');
      setVolume('');
      setMessage('');
    } else {
      setError('L’envoi a échoué (problème de connexion). Réessayez.');
    }
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm bg-white';

  return (
    <div>
      <div className="bg-neutral-950 rounded-3xl p-5">
        <div className="flex items-center gap-2 text-brand font-black">
          <Building2 className="w-5 h-5" /> SOUTRAMOTOR ENTREPRISE
        </div>
        <p className="text-neutral-300 text-sm mt-2 leading-relaxed">
          Boutiques, restaurants, pharmacies, e-commerce : confiez vos livraisons quotidiennes à
          notre réseau de livreurs moto vérifiés, partout à Abidjan et en Côte d’Ivoire.
        </p>
        <ul className="text-sm text-neutral-300 mt-3 space-y-1.5">
          <li>✅ Demandes traitées en <b className="text-white">priorité</b> par les livreurs</li>
          <li>✅ Prix calculés automatiquement selon la distance — sans commission cachée</li>
          <li>✅ Suivi en direct partageable avec vos propres clients</li>
          <li>✅ Un interlocuteur dédié pour organiser vos tournées</li>
        </ul>
      </div>

      <h3 className="font-black text-neutral-900 mt-5 mb-2">Demander l’ouverture d’un compte entreprise</h3>
      {sent && (
        <div className="bg-green-50 border border-green-200 rounded-2xl p-4 text-sm text-green-800 mb-3">
          ✅ <b>Demande envoyée.</b> Notre équipe vous recontactera au numéro indiqué pour mettre en
          place votre compte entreprise.
        </div>
      )}
      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm space-y-3">
        <input value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Nom de l’entreprise / de la boutique" className={inputCls} />
        <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="Téléphone de contact (WhatsApp)" inputMode="tel" className={inputCls} />
        <select value={volume} onChange={(e) => setVolume(e.target.value)} className={inputCls}>
          <option value="">Volume estimé de livraisons</option>
          <option value="1-5 / jour">1 à 5 livraisons / jour</option>
          <option value="6-20 / jour">6 à 20 livraisons / jour</option>
          <option value="21-50 / jour">21 à 50 livraisons / jour</option>
          <option value="50+ / jour">Plus de 50 livraisons / jour</option>
          <option value="Ponctuel">Ponctuel / irrégulier</option>
        </select>
        <textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          rows={2}
          placeholder="Votre activité, vos quartiers de livraison… (optionnel)"
          className={inputCls}
        />
        {error && <p className="text-red-600 text-sm font-medium">{error}</p>}
        <button
          onClick={() => void submit()}
          disabled={sending}
          className="w-full bg-brand disabled:bg-neutral-300 text-white font-black py-3 rounded-xl"
        >
          {sending ? 'Envoi…' : 'Envoyer ma demande'}
        </button>
      </div>

      {myRequests.length > 0 && (
        <div className="mt-4 space-y-2">
          {myRequests.map((b) => (
            <div key={b.id} className="bg-neutral-50 border border-neutral-200 rounded-xl px-3.5 py-2.5 text-sm">
              <span className="font-bold text-neutral-800">{b.companyName}</span>
              <span className="text-neutral-500"> — demande du {formatDate(b.createdAt)} · </span>
              <span className="font-semibold text-neutral-600">
                {b.status === 'resolu' ? 'traitée ✅' : b.status === 'en_cours' ? 'en cours de traitement' : 'reçue'}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Paramètres ──────────────────────────────────────────────────────────────

function SettingsSection({ onLogout }: { onLogout: () => void }) {
  const store = useStore();
  const { currentProfile } = store;
  const [name, setName] = useState(currentProfile?.name ?? '');
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notif, setNotif] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(NOTIF_KEY) !== 'off';
    } catch {
      return true;
    }
  });

  const toggleNotif = (value: boolean) => {
    setNotif(value);
    try {
      window.localStorage.setItem(NOTIF_KEY, value ? 'on' : 'off');
    } catch {
      /* stockage indisponible : préférence non conservée */
    }
  };

  const saveName = async () => {
    setSaving(true);
    const ok = await store.updateMyName(name);
    setSaving(false);
    setSaved(ok);
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm bg-white';

  return (
    <div className="space-y-4">
      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
        <div className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Nom affiché</div>
        <input value={name} onChange={(e) => { setName(e.target.value); setSaved(false); }} className={`${inputCls} mt-2`} />
        <button
          onClick={() => void saveName()}
          disabled={saving || !name.trim() || name.trim() === currentProfile?.name}
          className="w-full mt-3 bg-neutral-900 disabled:bg-neutral-300 text-white font-black py-2.5 rounded-xl text-sm"
        >
          {saving ? 'Enregistrement…' : saved ? '✅ Nom mis à jour' : 'Enregistrer'}
        </button>
        <p className="text-[11px] text-neutral-400 mt-2">
          Votre numéro de téléphone ({currentProfile?.phone}) est votre identifiant de connexion : il ne peut pas être modifié ici.
        </p>
      </div>

      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm flex items-center gap-3">
        <div className="flex-1">
          <div className="font-bold text-sm text-neutral-900">Notifications dans l’application</div>
          <div className="text-xs text-neutral-500 mt-0.5">
            Alertes affichées dans l’application (course acceptée, livreur en route, livraison terminée).
          </div>
        </div>
        <button
          onClick={() => toggleNotif(!notif)}
          className={`w-12 h-7 rounded-full p-1 transition shrink-0 ${notif ? 'bg-green-500' : 'bg-neutral-300'}`}
          aria-label="Activer ou couper les notifications"
        >
          <span className={`block w-5 h-5 bg-white rounded-full shadow transition-transform ${notif ? 'translate-x-5' : ''}`} />
        </button>
      </div>

      <button
        onClick={onLogout}
        className="w-full py-3.5 rounded-2xl border-2 border-red-200 text-red-600 font-black text-sm flex items-center justify-center gap-2"
      >
        <LogOut className="w-4 h-4" /> Se déconnecter
      </button>
    </div>
  );
}

// ─── Sécurité ────────────────────────────────────────────────────────────────

function SecuritySection() {
  return (
    <div className="space-y-3">
      <div className="bg-neutral-950 rounded-2xl p-4">
        <div className="flex items-center gap-1.5 text-neutral-400 text-xs font-bold uppercase tracking-widest">
          <KeyRound className="w-4 h-4" /> Le code de confirmation
        </div>
        <p className="text-neutral-300 text-sm mt-2 leading-relaxed">
          Chaque livraison génère un <b className="text-white">code à 4 chiffres</b>, visible dans le
          détail de la livraison. Communiquez-le uniquement au destinataire du colis : le livreur
          doit le saisir à la remise, et c’est ce code — vérifié par nos serveurs — qui clôture la
          course et déclenche son paiement.
        </p>
        <ul className="text-sm text-neutral-300 mt-3 space-y-1.5">
          <li>🔒 Après 5 codes incorrects, la saisie se bloque et vous êtes alerté.</li>
          <li>🆘 Le livreur peut signaler un « problème de code » : vous en êtes informé en direct.</li>
          <li>✅ Filet de sécurité : vous pouvez confirmer la réception vous-même dans le détail.</li>
          <li>⚠️ SOUTRAMOTOR ne vous demandera jamais ce code par téléphone ou par message.</li>
        </ul>
      </div>

      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
        <div className="font-black text-neutral-900 flex items-center gap-2">
          <Star className="w-4 h-4 text-brand" /> Le lien de suivi partagé
        </div>
        <p className="text-sm text-neutral-600 mt-1.5 leading-relaxed">
          Le bouton « Partager le suivi » (détail d’une livraison) envoie au destinataire un lien
          personnel et unique. Il affiche uniquement le statut de la livraison, les adresses et la
          position du livreur en direct — <b>jamais</b> votre code de confirmation, vos coordonnées
          complètes ni vos autres livraisons. Ne partagez ce lien qu’avec les personnes concernées
          par la livraison.
        </p>
      </div>

      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
        <div className="font-black text-neutral-900">Votre compte</div>
        <p className="text-sm text-neutral-600 mt-1.5 leading-relaxed">
          Votre compte est protégé par votre numéro de téléphone et votre mot de passe. Ne les
          partagez avec personne. Mot de passe oublié ? Contactez le support via la section
          Assistance : l’administration peut le réinitialiser après vérification.
        </p>
      </div>
    </div>
  );
}

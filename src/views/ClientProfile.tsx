import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft, Bell, Bike, Briefcase, Building2, ChevronRight, Clock, FileText,
  HelpCircle, Home, KeyRound, LifeBuoy, LogOut, Mail, MapPin, Plus, Settings,
  ShieldCheck, Star, Trash2,
} from 'lucide-react';
import { useStore, formatPrice, formatDate, formatDateTime } from '../store';
import { enablePushNotifications, unregisterPushToken } from '../lib/push';
import type { AddressLabel, Delivery } from '../types';
import AssistantChat from '../components/AssistantChat';
import { STATUS_LABELS, SUPPORT_WHATSAPP_INTL } from '../types';
import { geocodeAddressDetailed } from '../lib/geo';
import { GeminiDisclosure, fileToDataUrl } from './CourierHome';
import { frenchServerError, supabase, syntheticEmail } from '../lib/supabase';
import { CITIES } from '../data';
import { AddressLine, EmptyState, Stars, StatusBadge } from '../components/ui';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRow = Record<string, any>;
function errText(e: unknown): string {
  if (!e) return 'Erreur inconnue.';
  if (typeof e === 'string') return frenchServerError(e, e);
  const o = e as AnyRow;
  return frenchServerError(o.message ?? o.error_description ?? o.details ?? e);
}

// ─── Profil client complet (lot V4) ──────────────────────────────────────────
// Esprit « écran compte » des grandes applications de VTC/livraison, design
// SOUTRAMOTOR : Historique, Mes adresses, Assistance, Entreprise,
// Paramètres, Sécurité.

type Section = 'menu' | 'historique' | 'adresses' | 'assistance' | 'entreprise' | 'parametres' | 'securite' | 'livreur' | 'legal';

const NOTIF_KEY = 'soutramotor.notifications';

// ─── Notifications RÉELLES (audit 2026-12-14) ────────────────────────────────
// Avant : un interrupteur décoratif dans localStorage, lu par rien.
// Maintenant : Notification API du navigateur. Honnêteté du libellé : ces
// alertes ne fonctionnent que lorsque l'application est OUVERTE (pas de
// notifications push serveur pour le moment) et si l'utilisateur a accordé
// la permission du navigateur.
export function notificationsSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}
export function notificationsEnabled(): boolean {
  if (!notificationsSupported() || Notification.permission !== 'granted') return false;
  try { return window.localStorage.getItem(NOTIF_KEY) === 'on'; } catch { return false; }
}
function showBrowserNotification(title: string, body: string, tag = 'soutramotor') {
  if (!notificationsEnabled()) return;
  try {
    const n = new Notification(title, { body, icon: '/icons/icon-192.png', tag });
    n.onclick = () => { window.focus(); n.close(); };
  } catch { /* navigateur qui refuse malgré la permission : on n'insiste pas */ }
}

/** Surveille les changements de statut de MES livraisons et notifie. */
/** Exporté pour pouvoir être monté aussi au niveau App (toute l’app ouverte). */
export function useDeliveryNotifications() {
  const { state, currentProfile } = useStore();
  type Snapshot = {
    status: string;
    restitutionRequestedAt: string | null;
    restitutionConfirmedAt: string | null;
    codeHelpRequestedAt: string | null;
    codeAttempts: number;
  };
  const prevRef = useRef<Map<string, Snapshot> | null>(null);
  useEffect(() => {
    if (!currentProfile) return;
    const mine = state.deliveries.filter(
      (d) => d.clientId === currentProfile.id || d.courierId === currentProfile.id,
    );
    const prev = prevRef.current;
    if (prev) {
      for (const d of mine) {
        const before = prev.get(d.id);
        if (!before) continue;
        const isClient = d.clientId === currentProfile.id;
        let statusNotified = false;
        if (before.status !== d.status) {
          const messages: Record<string, [string, string]> = {
            acceptee: ['🏍️ Livreur trouvé !', `Votre livraison vers ${d.dropoffLabel} a été acceptée.`],
            recuperee: ['📦 Colis récupéré', 'Le livreur a récupéré votre colis.'],
            en_route: ['🚀 Livreur en route', `Direction ${d.dropoffLabel}. Suivez-le sur la carte.`],
            livree: ['✅ Livraison terminée', 'Votre colis a été remis. Merci !'],
            annulee: ['⚠️ Livraison annulée', 'Votre demande a été annulée ou relancée — ouvrez l’application pour voir.'],
            expiree: ['⌛ Demande expirée', 'Aucun livreur n’a accepté à temps : ouvrez la livraison pour la relancer si vous le souhaitez.'],
            a_restituer: ['↩️ Restitution enregistrée', 'La restitution du colis est enregistrée dans l’application. Ouvrez la livraison pour suivre la suite.'],
          };
          const m = messages[d.status];
          if (m) {
            showBrowserNotification(m[0], m[1], `soutramotor-${d.id}-status-${d.status}`);
            statusNotified = true;
          }
        }
        // Restitution/code : événements distincts du statut, notifiés une
        // seule fois quand leur horodatage/compteur change. Application
        // ouverte uniquement (aucune promesse push application fermée).
        if (isClient && !statusNotified && d.restitutionRequestedAt
          && before.restitutionRequestedAt !== d.restitutionRequestedAt) {
          showBrowserNotification(
            '↩️ Restitution demandée',
            'La demande de restitution est enregistrée dans l’application. Ouvrez la livraison pour voir le motif et la suite.',
            `soutramotor-${d.id}-restitution-requested`,
          );
        }
        if (isClient && d.restitutionConfirmedAt
          && before.restitutionConfirmedAt !== d.restitutionConfirmedAt) {
          showBrowserNotification(
            '↩️ Colis rapporté',
            'Le livreur a confirmé dans l’application avoir rapporté le colis. Ouvrez la livraison pour vérifier.',
            `soutramotor-${d.id}-restitution-confirmed`,
          );
        }
        if (isClient && d.codeHelpRequestedAt
          && before.codeHelpRequestedAt !== d.codeHelpRequestedAt) {
          showBrowserNotification(
            '🔑 Problème de code signalé',
            'Le livreur a enregistré un problème de code dans l’application. Ouvrez la livraison : votre code à 6 chiffres y est visible.',
            `soutramotor-${d.id}-code-help-${d.codeHelpRequestedAt}`,
          );
        }
        if (isClient && before.codeAttempts < 5 && d.codeAttempts >= 5) {
          showBrowserNotification(
            '🔒 Code bloqué',
            'La saisie du code est bloquée après 5 codes incorrects. Ouvrez la livraison pour la déverrouiller si le destinataire est bien là.',
            `soutramotor-${d.id}-code-blocked`,
          );
        }
      }
    }
    prevRef.current = new Map(mine.map((d) => [d.id, {
      status: d.status,
      restitutionRequestedAt: d.restitutionRequestedAt,
      restitutionConfirmedAt: d.restitutionConfirmedAt,
      codeHelpRequestedAt: d.codeHelpRequestedAt,
      codeAttempts: d.codeAttempts,
    }]));
  }, [state.deliveries, currentProfile]);
}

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
    a: 'Vous créez une demande de livraison (point de retrait, destination, colis) : le prix final est calculé automatiquement et affiché avant confirmation. Un livreur abonné accepte votre demande, récupère le colis et vous suivez sa position sur la carte quand il partage son GPS (si le GPS s’arrête, l’application le dit au lieu d’inventer une position).',
  },
  {
    q: 'À quoi sert le code de confirmation à 6 chiffres ?',
    a: 'C’est la preuve de livraison. Quand vous publiez une demande, l’application génère un code : communiquez-le au destinataire. Le livreur doit le saisir à la remise pour clôturer la course. Sans ce code (ou votre confirmation de réception), la livraison n’est pas considérée comme terminée.',
  },
  {
    q: 'Le destinataire a perdu le code, que faire ?',
    a: 'Le code reste visible dans le détail de votre livraison tant qu’elle n’est pas terminée (il est masqué après la livraison). Si la saisie est bloquée après 5 codes incorrects, vous pouvez la déverrouiller depuis le détail. Une fois le colis récupéré par le livreur, vous pouvez aussi confirmer la réception vous-même si le colis est arrivé.',
  },
  {
    q: 'Comment partager le suivi avec le destinataire ?',
    a: 'Dans le détail d’une livraison en cours, touchez « Partager le suivi » : le destinataire reçoit un lien WhatsApp qui affiche, sans compte, le statut de la livraison et la position du livreur quand il partage son GPS.',
  },
  {
    q: 'Que se passe-t-il si un livreur annule ma course ?',
    a: 'Votre demande repart automatiquement en attente avec le badge « Livraison prioritaire » : elle est proposée en premier aux livreurs. L’annulation est comptée dans le profil du livreur et suivie par notre équipe.',
  },
  {
    q: 'Combien coûte une livraison ?',
    a: 'Le prix est fixé par l’application selon la distance, minimum 800 F en standard (1 200 F en urgent). Le prix final est affiché avant la publication : c’est celui qui sera enregistré, il ne change plus ensuite. 100 % du prix revient au livreur : SOUTRAMOTOR ne prend aucune commission.',
  },
  {
    q: 'Comment devenir livreur ?',
    a: 'Avec ce même compte : ouvrez « Devenir livreur » dans votre profil et complétez votre dossier (plaque, ville, zone, photo, pièce d’identité recto + verso). La vérification est automatique dès l’envoi ; aucun paiement n’est demandé avant validation. Une fois le badge « identité vérifiée » accordé, activez l’abonnement de 2 000 F/mois pour accepter des courses, sans aucune commission.',
  },
  {
    q: 'Un problème avec une livraison ?',
    a: 'Utilisez « Signaler un problème » ci-dessous ou dans le détail de la livraison : notre équipe reçoit votre message et peut vous recontacter. Pour une urgence, le bouton WhatsApp du support est le plus rapide.',
  },
  {
    q: 'Mot de passe oublié, que faire ?',
    a: 'Si vous avez enregistré un e-mail de récupération (Profil → Sécurité), il servira à prouver que le compte est à vous. Sinon, contactez le support sur WhatsApp depuis le numéro du compte : l’administration vérifie votre identité avant toute réinitialisation. Ne créez pas un deuxième compte avec un autre numéro sans nous prévenir.',
  },
  {
    q: 'Les notifications fonctionnent-elles application fermée ?',
    a: 'Oui, si vous les avez activées dans Profil → Paramètres et autorisées sur votre téléphone : livreur trouvé, colis récupéré, livré. Sans autorisation, les alertes ne s’affichent qu’application ouverte. Un arrêt forcé de l’application bloque les notifications jusqu’à sa réouverture (limite Android).',
  },
];

export default function ClientProfile({ openDelivery }: { openDelivery: (d: Delivery) => void }) {
  const { state, currentProfile, logout } = useStore();
  const [section, setSection] = useState<Section>('menu');
  // Notifications montées une seule fois au niveau App (avant : doublées
  // ici, chaque changement de statut alertait deux fois).
  void state;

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
        {section === 'livreur' && <BecomeCourierSection />}
        {section === 'legal' && <LegalSection />}
      </div>
    );
  }

  const items: { key: Section; icon: typeof Clock; label: string; sub: string }[] = [
    { key: 'historique', icon: Clock, label: 'Historique', sub: 'Vos livraisons passées et vos notes' },
    { key: 'adresses', icon: MapPin, label: 'Mes adresses', sub: 'Maison, Bureau… en un toucher' },
    { key: 'assistance', icon: LifeBuoy, label: 'Assistance', sub: 'Questions fréquentes et support WhatsApp' },
    { key: 'entreprise', icon: Building2, label: 'SOUTRAMOTOR Entreprise', sub: 'Livraisons régulières pour votre activité' },
    { key: 'parametres', icon: Settings, label: 'Paramètres', sub: 'Nom, notifications (app ouverte), déconnexion' },
    { key: 'securite', icon: ShieldCheck, label: 'Sécurité', sub: 'Mot de passe, e-mail de récupération, code' },
    ...(currentProfile.role === 'client'
      ? [{ key: 'livreur' as Section, icon: Bike, label: 'Devenir livreur', sub: 'Avec ce même compte — 0 % de commission' }]
      : []),
    { key: 'legal', icon: FileText, label: 'Conditions et confidentialité', sub: 'CGU, données personnelles, pièces d’identité' },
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

const HISTORY_PAGE = 20;

function HistorySection({ openDelivery }: { openDelivery: (d: Delivery) => void }) {
  const store = useStore();
  const { state, currentProfile } = store;
  const [visible, setVisible] = useState(HISTORY_PAGE);
  const [loadingMore, setLoadingMore] = useState(false);
  const hasMore = Boolean((store as AnyRow).hasMoreDeliveries);
  const showMore = async () => {
    if (visible < past.length) { setVisible((v) => v + HISTORY_PAGE); return; }
    const loadMore = (store as AnyRow).loadMoreDeliveries;
    if (typeof loadMore === 'function') {
      setLoadingMore(true);
      try {
        await loadMore(HISTORY_PAGE);
        setVisible((v) => v + HISTORY_PAGE);
      } finally { setLoadingMore(false); }
    }
  };
  const past = useMemo(
    () =>
      state.deliveries
        .filter((d) => d.clientId === currentProfile?.id && ['livree', 'annulee'].includes(d.status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [state.deliveries, currentProfile?.id],
  );

  if (past.length === 0) {
    if (store.loadError) {
      return <EmptyState text={`Historique non chargé : ${store.loadError} Impossible de dire s’il est vide — actualisez ou réessayez plus tard.`} />;
    }
    return <EmptyState text="Aucune livraison terminée pour le moment. Votre historique apparaîtra ici." />;
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-neutral-500">
        {past.length} livraison(s) terminée(s) chargée(s), de la plus récente à la plus ancienne.
        L’application charge vos livraisons récentes : si une très ancienne livraison n’apparaît pas,
        demandez-la au support WhatsApp.
      </p>
      {past.slice(0, visible).map((d) => {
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
      {(visible < past.length || hasMore) && (
        <button onClick={() => void showMore()} disabled={loadingMore}
          className="w-full py-3 rounded-2xl border-2 border-neutral-200 font-black text-sm text-neutral-700 bg-white disabled:opacity-50">
          {loadingMore ? 'Chargement…' : visible < past.length
            ? `Afficher plus (${past.length - visible} restante(s) chargée(s))`
            : 'Charger les livraisons plus anciennes'}
        </button>
      )}
    </div>
  );
}

// ─── Mes adresses favorites ──────────────────────────────────────────────────

function AddressesSection() {
  const store = useStore();
  const { state } = store;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [label, setLabel] = useState<AddressLabel>('Maison');
  const [city, setCity] = useState('');
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const resetForm = () => {
    setLabel('Maison');
    setCity('');
    setText('');
    setNote('');
    setEditingId(null);
    setShowForm(false);
    setError('');
  };

  const startEdit = (id: string) => {
    const a = state.addresses.find((x) => x.id === id);
    if (!a) return;
    setEditingId(id);
    setLabel(a.label);
    setCity(a.city ?? '');
    setText(a.addressText);
    setNote(a.city ? '' : 'Ancienne adresse sans ville : choisissez sa ville pour pouvoir la réutiliser.');
    setShowForm(true);
    setError('');
  };

  const save = async () => {
    if (!city) return setError('Choisissez la ville de cette adresse : elle est obligatoire pour placer le point au bon endroit.');
    if (text.trim().length < 3) return setError('L’adresse est obligatoire (quartier, repère…), 3 caractères minimum.');
    if (text.trim().length > 200) return setError('Adresse trop longue (200 caractères maximum).');
    setSaving(true);
    setError('');
    setNote('');
    try {
      // Géocodage DANS la ville choisie (jamais Abidjan forcé). Si seul le
      // centre d’un quartier est reconnu, le libellé enregistré le dit.
      const geo = await geocodeAddressDetailed(text.trim(), city);
      const addressText = geo?.kind === 'area_center' ? geo.label : text.trim();
      if (addressText.length > 200) {
        setError('Adresse trop longue une fois le centre de quartier précisé (200 caractères maximum) : raccourcissez-la.');
        return;
      }
      const point = geo?.point ?? null;
      const applied = editingId
        ? await store.updateAddress(editingId, { label, city, addressText, point })
        : await store.addAddress({ label, city, addressText, point });
      if (applied === false) throw new Error('enregistrement refusé par le serveur');
      const savedNote = geo?.kind === 'area_center'
        ? `Adresse enregistrée à ${city}. Point placé au CENTRE de ${geo.areaName ?? 'ce quartier'} (approximatif) : le libellé le précise, et vous pourrez glisser le marqueur lors de la commande.`
        : geo
          ? `Adresse enregistrée à ${city}, point GPS placé.`
          : `Adresse enregistrée à ${city} sans point GPS précis : lors de la commande, placez le marqueur sur la carte.`;
      resetForm();
      setNote(savedNote);
    } catch (e) {
      setError(`Enregistrement impossible : ${errText(e)}. Vérifiez la ville, l’adresse et votre connexion, puis réessayez.`);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm('Supprimer cette adresse favorite ?')) return;
    try {
      const applied = await store.deleteAddress(id);
      if (applied === false) throw new Error('suppression refusée par le serveur');
    } catch (e) {
      setError(`Suppression impossible : ${errText(e)}`);
    }
  };

  const labelIcon = (l: AddressLabel) =>
    l === 'Maison' ? <Home className="w-4 h-4" /> : l === 'Bureau' ? <Briefcase className="w-4 h-4" /> : <MapPin className="w-4 h-4" />;

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm';

  return (
    <div>
      <p className="text-sm text-neutral-500 mb-3">
        ⭐ Vos adresses favorites : enregistrez vos lieux habituels (Maison, Bureau…), puis dans le
        formulaire de commande, un toucher suffit pour remplir le retrait ou la destination.
      </p>
      {error && !showForm && <p className="text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-sm font-semibold mb-3">{error}</p>}
      {note && !showForm && <p className="text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 text-sm font-semibold mb-3">{note}</p>}
      {store.loadError && state.addresses.length === 0 && (
        <p className="text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-sm font-semibold mb-3">
          Adresses non chargées : {store.loadError} Impossible de dire s’il n’y en a aucune — actualisez.
        </p>
      )}

      {state.addresses.length === 0 && !showForm && !store.loadError ? (
        <EmptyState text="Aucune adresse enregistrée pour le moment." />
      ) : (
        <div className="space-y-2.5">
          {state.addresses.map((a) => (
            <div key={a.id} className="bg-white border border-neutral-200 rounded-2xl p-3.5 shadow-sm flex items-start gap-3">
              <span className="bg-brand-light rounded-full p-2 text-brand-dark shrink-0">{labelIcon(a.label)}</span>
              <div className="flex-1 min-w-0">
                <div className="font-bold text-sm text-neutral-900">{a.label} · {a.city ?? 'ville à préciser'}</div>
                <div className="text-sm text-neutral-600 leading-snug">{a.addressText}</div>
                <div className="text-[11px] text-neutral-400 mt-0.5">
                  {!a.city
                    ? '⚠️ Ancienne adresse sans ville : touchez Modifier et choisissez sa ville avant de la réutiliser.'
                    : a.point ? '📍 Point GPS enregistré — pose automatique sur la carte' : 'Sans point GPS précis : placez le marqueur lors de la commande'}
                </div>
              </div>
              <div className="flex flex-col gap-1 shrink-0">
                <button onClick={() => startEdit(a.id)} className="text-xs font-bold text-brand px-2 py-1">
                  Modifier
                </button>
                <button
                  onClick={() => void remove(a.id)}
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
          <select value={city} onChange={(e) => setCity(e.target.value)} className={`${inputCls} mt-3`} aria-label="Ville de l’adresse (obligatoire)">
            <option value="">Ville de l’adresse (obligatoire)</option>
            {CITIES.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
          </select>
          <input
            value={text}
            maxLength={200}
            onChange={(e) => setText(e.target.value)}
            placeholder="Adresse complète (ex. Angré 8e tranche, près de la pharmacie)"
            className={`${inputCls} mt-3`}
          />
          <p className="text-[11px] text-neutral-400 mt-1.5">
            Adresse : 200 caractères maximum ({text.length}/200). Le point GPS sera cherché dans la ville choisie ;
            si seul le centre du quartier est reconnu, ce sera écrit dans le libellé.
          </p>
          {note && <p className="text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 text-sm font-semibold mt-2">{note}</p>}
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
  // Mes signalements rechargés directement : le suivi ne doit pas rester vide
  // si le chargement principal ne les a pas inclus (audit 2026-12-14).
  const [fetchedReports, setFetchedReports] = useState<AnyRow[]>([]);
  const [reportsError, setReportsError] = useState('');
  useEffect(() => {
    if (!supabase || !currentProfile) return;
    let cancelled = false;
    supabase.from('support_reports').select('id, reporter_id, delivery_id, category, message, status, created_at')
      .eq('reporter_id', currentProfile.id)
      .order('created_at', { ascending: false }).range(0, 49)
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) setReportsError(frenchServerError(error, 'Vos signalements n’ont pas pu être chargés.'));
        else if (data) { setFetchedReports(data as AnyRow[]); setReportsError(''); }
      });
    return () => { cancelled = true; };
  }, [currentProfile?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const myReports = useMemo(() => {
    const byId = new Map<string, AnyRow>();
    for (const r of fetchedReports) {
      byId.set(r.id, { id: r.id, category: r.category, message: r.message, status: r.status, createdAt: r.created_at });
    }
    for (const r of state.supportReports) {
      if (r.reporterId === currentProfile?.id) byId.set(r.id, r as unknown as AnyRow);
    }
    return [...byId.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }, [fetchedReports, state.supportReports, currentProfile?.id]);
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
    if (message.trim().length < 5) return setError('Décrivez votre problème en quelques mots (5 caractères minimum).');
    if (message.trim().length > 1000) return setError('Message trop long (1 000 caractères maximum).');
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
      setError('L’envoi a échoué : vérifiez le message (5 à 1 000 caractères), votre connexion, puis réessayez ou utilisez WhatsApp.');
    }
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm bg-white';

  return (
    <div>
      {/* Assistant : dialogue guidé qui prépare le rapport pour WhatsApp */}
      <div className="mb-4">
        <AssistantChat deliveryId={deliveryId} />
      </div>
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
            maxLength={1000}
            onChange={(e) => setMessage(e.target.value)}
            rows={3}
            placeholder="Décrivez le problème (que s’est-il passé ?)"
            className={inputCls}
          />
          <p className="text-[11px] text-neutral-400">Message : 1 000 caractères maximum ({message.length}/1000).</p>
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
      {(reportsError || store.loadError) && myReports.length === 0 && (
        <p className="text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-sm font-semibold mt-5">
          Signalements non chargés : {reportsError || store.loadError} Impossible de dire s’il n’y en a aucun — actualisez.
        </p>
      )}
      {myReports.length > 0 && (
        <div className="mt-5">
          <h4 className="font-bold text-sm text-neutral-700 mb-2">Mes signalements et leur suivi ({myReports.length} affichés, plafond 50 plus récents)</h4>
          <div className="space-y-2">
            {myReports.map((r) => (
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

  // Mes demandes rechargées directement (audit : le suivi restait toujours
  // vide côté client car elles n'étaient pas chargées).
  const [fetched, setFetched] = useState<AnyRow[]>([]);
  const [fetchError, setFetchError] = useState('');
  const [fetchTick, setFetchTick] = useState(0);
  useEffect(() => {
    if (!supabase || !currentProfile) return;
    let cancelled = false;
    supabase.from('business_requests').select('id, profile_id, company_name, phone, estimated_volume, message, status, created_at')
      .eq('profile_id', currentProfile.id)
      .order('created_at', { ascending: false }).range(0, 49)
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) setFetchError(frenchServerError(error, 'Vos demandes entreprise n’ont pas pu être chargées.'));
        else if (data) { setFetched(data as AnyRow[]); setFetchError(''); }
      });
    return () => { cancelled = true; };
  }, [currentProfile?.id, fetchTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const myRequests = useMemo(() => {
    const byId = new Map<string, AnyRow>();
    for (const b of fetched) {
      byId.set(b.id, { id: b.id, companyName: b.company_name, status: b.status, createdAt: b.created_at });
    }
    for (const b of state.businessRequests) {
      if (b.profileId === currentProfile?.id) byId.set(b.id, b as unknown as AnyRow);
    }
    return [...byId.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }, [fetched, state.businessRequests, currentProfile?.id]);

  const submit = async () => {
    if (company.trim().length < 2) return setError('Le nom de votre entreprise est obligatoire (2 caractères minimum).');
    if (company.trim().length > 120) return setError('Nom d’entreprise trop long (120 caractères maximum).');
    if (!phone.trim()) return setError('Un téléphone de contact est obligatoire.');
    if (message.trim().length > 1000) return setError('Message trop long (1 000 caractères maximum).');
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
      setFetchTick((t) => t + 1);
    } else {
      setError('L’envoi a échoué : vérifiez le téléphone ivoirien, les longueurs (entreprise 120, message 1 000 maximum) et votre connexion, puis réessayez.');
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
          notre réseau de livreurs moto dans les villes couvertes (Abidjan, Bouaké, Yamoussoukro,
          San Pedro, Korhogo, Daloa).
        </p>
        <ul className="text-sm text-neutral-300 mt-3 space-y-1.5">
          <li>✅ Prix calculés automatiquement selon la distance — sans commission cachée</li>
          <li>✅ Suivi en direct partageable avec vos propres clients</li>
          <li>✅ Notre équipe vous recontacte pour organiser vos tournées régulières</li>
        </ul>
        <p className="text-xs text-neutral-400 mt-3 leading-relaxed">
          Honnêtement : le compte entreprise se met en place avec notre équipe après votre demande —
          il n’y a pas encore de file « prioritaire » automatique dans l’application.
        </p>
      </div>

      <h3 className="font-black text-neutral-900 mt-5 mb-2">Demander l’ouverture d’un compte entreprise</h3>
      {sent && (
        <div className="bg-green-50 border border-green-200 rounded-2xl p-4 text-sm text-green-800 mb-3">
          ✅ <b>Demande envoyée.</b> Notre équipe vous recontactera au numéro indiqué pour mettre en
          place votre compte entreprise.
        </div>
      )}
      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm space-y-3">
        <input value={company} maxLength={120} onChange={(e) => setCompany(e.target.value)} placeholder="Nom de l’entreprise / de la boutique (120 caractères max)" className={inputCls} />
        <input value={phone} maxLength={20} onChange={(e) => setPhone(e.target.value)} placeholder="Téléphone de contact ivoirien (WhatsApp)" inputMode="tel" className={inputCls} />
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
          maxLength={1000}
          onChange={(e) => setMessage(e.target.value)}
          rows={2}
          placeholder="Votre activité, vos quartiers de livraison… (optionnel, 1 000 caractères max)"
          className={inputCls}
        />
        <p className="text-[11px] text-neutral-400">Entreprise : 120 caractères max · message : {message.length}/1000.</p>
        {error && <p className="text-red-600 text-sm font-medium">{error}</p>}
        <button
          onClick={() => void submit()}
          disabled={sending}
          className="w-full bg-brand disabled:bg-neutral-300 text-white font-black py-3 rounded-xl"
        >
          {sending ? 'Envoi…' : 'Envoyer ma demande'}
        </button>
      </div>

      {(fetchError || store.loadError) && myRequests.length === 0 && (
        <p className="text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-sm font-semibold mt-4">
          Demandes entreprise non chargées : {fetchError || store.loadError} Impossible de dire s’il n’y en a aucune — actualisez.
        </p>
      )}
      {myRequests.length > 0 && (
        <div className="mt-4 space-y-2">
          <h4 className="font-bold text-sm text-neutral-700">Mes demandes ({myRequests.length} affichées, plafond 50 plus récentes)</h4>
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
  const [nameError, setNameError] = useState('');
  // Notifications réelles : permission navigateur + préférence locale.
  const supported = notificationsSupported();
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(
    supported ? Notification.permission : 'unsupported',
  );
  const [notif, setNotif] = useState<boolean>(() => notificationsEnabled());
  const [notifMsg, setNotifMsg] = useState('');

  const toggleNotif = async () => {
    setNotifMsg('');
    if (!supported) {
      setNotifMsg('Les notifications ne sont pas disponibles dans ce navigateur. Sur iPhone/iPad, installez d’abord l’application sur l’écran d’accueil, puis rouvrez-la depuis son icône.');
      return;
    }
    if (notif) {
      void unregisterPushToken();
      setNotif(false);
      try { window.localStorage.setItem(NOTIF_KEY, 'off'); } catch { /* préférence non conservée */ }
      setNotifMsg('Notifications coupées pour cet appareil.');
      return;
    }
    let perm = Notification.permission;
    if (perm === 'default') {
      try { perm = await Notification.requestPermission(); } catch { /* refus navigateur */ }
      setPermission(perm);
    }
    if (perm !== 'granted') {
      setNotif(false);
      setNotifMsg('Permission refusée par le navigateur : les notifications restent coupées. Pour les autoriser, ouvrez les réglages du navigateur pour ce site (icône cadenas / « aA »), puis revenez ici.');
      return;
    }
    try { window.localStorage.setItem(NOTIF_KEY, 'on'); } catch { /* préférence non conservée */ }
    setNotif(true);
    // Enregistrement push serveur (FCM) : message honnête selon le
    // résultat réel (configuré ou pas encore).
    const push = await enablePushNotifications();
    setNotifMsg(push.registered
      ? '✅ Notifications activées sur cet appareil, même application fermée : acceptation, départ, livraison.'
      : `✅ Notifications activées application ouverte. ${push.message ?? ''}`);
    try {
      new Notification('🐘 SOUTRAMOTOR', {
        body: 'Notifications activées : acceptation, départ, livraison, restitution et problème de code.',
        icon: '/icons/icon-192.png',
      });
    } catch { /* notification de test refusée malgré la permission */ }
  };

  const saveName = async () => {
    if (name.trim().length < 2) { setNameError('Nom trop court (2 caractères minimum).'); return; }
    if (name.trim().length > 80) { setNameError('Nom trop long (80 caractères maximum).'); return; }
    setSaving(true);
    setNameError('');
    try {
      const ok = await store.updateMyName(name);
      setSaved(ok);
      if (!ok) setNameError('Le nom n’a pas pu être enregistré (2 à 80 caractères). Vérifiez votre connexion et réessayez.');
    } catch (e) {
      setNameError(`Le nom n’a pas pu être enregistré : ${errText(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm bg-white';

  return (
    <div className="space-y-4">
      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
        <div className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Nom affiché</div>
        <input value={name} maxLength={80} onChange={(e) => { setName(e.target.value); setSaved(false); }} placeholder="Nom affiché (80 caractères maximum)" className={`${inputCls} mt-2`} />
        <button
          onClick={() => void saveName()}
          disabled={saving || !name.trim() || name.trim() === currentProfile?.name}
          className="w-full mt-3 bg-neutral-900 disabled:bg-neutral-300 text-white font-black py-2.5 rounded-xl text-sm"
        >
          {saving ? 'Enregistrement…' : saved ? '✅ Nom mis à jour' : 'Enregistrer'}
        </button>
        {nameError && <p className="text-red-600 text-sm font-semibold mt-2">{nameError}</p>}
        <p className="text-[11px] text-neutral-400 mt-2">
          Votre numéro de téléphone ({currentProfile?.phone}) est votre identifiant de connexion : il ne peut pas être modifié ici.
          Pour le mot de passe et l’e-mail de récupération, allez dans Profil → Sécurité.
        </p>
      </div>

      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="flex-1">
            <div className="font-bold text-sm text-neutral-900 flex items-center gap-1.5">
              <Bell className="w-4 h-4 text-brand" /> Notifications quand l’application est ouverte
            </div>
            <div className="text-xs text-neutral-500 mt-0.5 leading-relaxed">
              Alerte du navigateur quand un livreur accepte votre course, récupère le colis,
              part en livraison, la termine, ou quand une restitution / un problème de code est enregistré.
              <b> Application fermée, aucune alerte n’est envoyée</b> pour
              le moment — gardez l’application ouverte pendant votre livraison.
              {permission === 'denied' && ' Permission actuellement refusée dans ce navigateur.'}
              {permission === 'unsupported' && ' Non disponible dans ce navigateur.'}
            </div>
          </div>
          <button
            onClick={() => void toggleNotif()}
            className={`w-12 h-7 rounded-full p-1 transition shrink-0 ${notif ? 'bg-green-500' : 'bg-neutral-300'}`}
            aria-label="Activer ou couper les notifications quand l’application est ouverte"
            aria-pressed={notif}
          >
            <span className={`block w-5 h-5 bg-white rounded-full shadow transition-transform ${notif ? 'translate-x-5' : ''}`} />
          </button>
        </div>
        {notifMsg && <p className="text-xs font-semibold text-neutral-700 bg-neutral-50 border border-neutral-200 rounded-xl px-3 py-2 mt-3">{notifMsg}</p>}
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
  const store = useStore();
  const { currentProfile } = store;
  const profileAny = (currentProfile ?? {}) as AnyRow;
  const savedRecoveryEmail = String(profileAny.recoveryEmail ?? profileAny.recovery_email ?? '').trim();
  const [email, setEmail] = useState<string>(savedRecoveryEmail);
  const [emailMsg, setEmailMsg] = useState('');
  const [emailBusy, setEmailBusy] = useState(false);
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [pwMsg, setPwMsg] = useState('');
  const [pwBusy, setPwBusy] = useState(false);

  const whatsappText = encodeURIComponent(
    `Bonjour SOUTRAMOTOR, je suis ${currentProfile?.name ?? ''} (${currentProfile?.phone ?? ''}). J’ai besoin d’aide pour mon compte : `,
  );

  /** E-mail de récupération : store si prévu, sinon RPC, sinon message honnête. */
  const saveEmail = async () => {
    const value = email.trim().toLowerCase();
    if (value.length > 120) {
      setEmailMsg('Adresse e-mail trop longue (120 caractères maximum).');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) {
      setEmailMsg('Adresse e-mail invalide : vérifiez-la (ex. nom@exemple.com).');
      return;
    }
    setEmailBusy(true);
    setEmailMsg('');
    try {
      const fn = (store as AnyRow).setRecoveryEmail;
      if (typeof fn === 'function') {
        const res = await fn(value);
        if (typeof res === 'string' && res) throw new Error(res);
        if (res === false) throw new Error('enregistrement refusé par le serveur');
      } else if (supabase) {
        const { error } = await supabase.rpc('set_recovery_email', { p_email: value });
        if (error) throw error;
      } else {
        throw new Error('configuration serveur manquante');
      }
      setEmailMsg('✅ E-mail de récupération enregistré dans votre profil. Attention : aucun lien automatique ne peut y être envoyé (votre compte est identifié par votre téléphone) — il servira de preuve d’identité auprès du support. Votre connexion par téléphone ne change pas.');
    } catch (e) {
      setEmailMsg(`Enregistrement impossible pour le moment : ${errText(e)}. Votre e-mail n’est pas encore sauvegardé — réessayez plus tard ou transmettez-le au support WhatsApp.`);
    } finally {
      setEmailBusy(false);
    }
  };

  /** Changement de mot de passe connecté, mot de passe actuel vérifié. */
  const changePassword = async () => {
    setPwMsg('');
    if (!currentPw) return setPwMsg('Saisissez votre mot de passe actuel.');
    if (newPw.length < 8) return setPwMsg('Le nouveau mot de passe doit contenir au moins 8 caractères.');
    if (newPw !== confirmPw) return setPwMsg('La confirmation ne correspond pas au nouveau mot de passe.');
    if (newPw === currentPw) return setPwMsg('Le nouveau mot de passe doit être différent de l’actuel.');
    setPwBusy(true);
    try {
      const fn = (store as AnyRow).changePassword;
      if (typeof fn === 'function') {
        // Le store ne prend que le NOUVEAU mot de passe : on vérifie
        // d'abord l'actuel par une reconnexion, sinon n'importe qui avec
        // le téléphone déverrouillé pourrait le changer.
        if (!supabase || !currentProfile) throw new Error('configuration serveur manquante');
        const authEmail = syntheticEmail(currentProfile.phone);
        if (!authEmail) throw new Error('numéro du compte illisible');
        const { error: signErr } = await supabase.auth.signInWithPassword({
          email: authEmail, password: currentPw,
        });
        if (signErr) throw new Error('mot de passe actuel incorrect');
        const res = await fn(newPw);
        if (typeof res === 'string' && res) throw new Error(res);
        if (res === false) throw new Error('changement refusé par le serveur');
      } else {
        if (!supabase || !currentProfile) throw new Error('configuration serveur manquante');
        const authEmail = syntheticEmail(currentProfile.phone);
        if (!authEmail) throw new Error('numéro du compte illisible');
        // Vérifier le mot de passe actuel avant de le changer.
        const { error: signErr } = await supabase.auth.signInWithPassword({
          email: authEmail, password: currentPw,
        });
        if (signErr) throw new Error('mot de passe actuel incorrect');
        const { error } = await supabase.auth.updateUser({ password: newPw });
        if (error) throw error;
      }
      setCurrentPw(''); setNewPw(''); setConfirmPw('');
      setPwMsg('✅ Mot de passe changé. Utilisez le nouveau à votre prochaine connexion.');
    } catch (e) {
      setPwMsg(`Changement impossible : ${errText(e)}. Votre mot de passe actuel reste valable.`);
    } finally {
      setPwBusy(false);
    }
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm bg-white';

  return (
    <div className="space-y-3">
      {/* E-mail de récupération */}
      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
        <div className="font-black text-neutral-900 flex items-center gap-2">
          <Mail className="w-4 h-4 text-brand" /> E-mail de récupération
        </div>
        <p className="text-sm text-neutral-600 mt-1.5 leading-relaxed">
          Votre connexion se fait par numéro de téléphone. Ajoutez un e-mail que vous consultez
          vraiment : en cas de mot de passe perdu, le lien de réinitialisation y sera envoyé.
        </p>
        {savedRecoveryEmail ? (
          <p className="text-sm font-semibold text-green-800 bg-green-50 border border-green-200 rounded-xl px-3 py-2 mt-2">
            ✅ E-mail de récupération déjà enregistré : {savedRecoveryEmail}
          </p>
        ) : (
          <p className="text-sm font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 mt-2">
            ⚠️ Aucun e-mail de récupération enregistré pour le moment. Enregistrez-en un ici : sans lui,
            prouver que le compte est à vous sera plus difficile.
          </p>
        )}
        <input value={email} maxLength={120} onChange={(e) => setEmail(e.target.value)} type="email" inputMode="email"
          autoComplete="email" placeholder="votre@email.com (120 caractères maximum)" className={`${inputCls} mt-3`} />
        {emailMsg && <p className="text-sm font-semibold text-neutral-700 bg-neutral-50 border border-neutral-200 rounded-xl px-3 py-2 mt-2">{emailMsg}</p>}
        <button onClick={() => void saveEmail()} disabled={emailBusy || !email.trim()}
          className="w-full mt-3 bg-neutral-900 disabled:bg-neutral-300 text-white font-black py-2.5 rounded-xl text-sm">
          {emailBusy ? 'Enregistrement…' : 'Enregistrer l’e-mail de récupération'}
        </button>
      </div>

      {/* Changement de mot de passe */}
      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
        <div className="font-black text-neutral-900 flex items-center gap-2">
          <KeyRound className="w-4 h-4 text-brand" /> Changer mon mot de passe
        </div>
        <div className="space-y-2.5 mt-3">
          <input value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} type="password"
            autoComplete="current-password" placeholder="Mot de passe actuel" className={inputCls} />
          <input value={newPw} onChange={(e) => setNewPw(e.target.value)} type="password"
            autoComplete="new-password" placeholder="Nouveau mot de passe (8 caractères minimum)" className={inputCls} />
          <input value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} type="password"
            autoComplete="new-password" placeholder="Confirmez le nouveau mot de passe" className={inputCls} />
        </div>
        {pwMsg && <p className="text-sm font-semibold text-neutral-700 bg-neutral-50 border border-neutral-200 rounded-xl px-3 py-2 mt-2">{pwMsg}</p>}
        <button onClick={() => void changePassword()} disabled={pwBusy}
          className="w-full mt-3 bg-brand disabled:bg-neutral-300 text-white font-black py-2.5 rounded-xl text-sm">
          {pwBusy ? 'Changement…' : 'Changer le mot de passe'}
        </button>
        <p className="text-[11px] text-neutral-400 mt-2 leading-relaxed">
          Mot de passe oublié et impossible de vous connecter ? Contactez le support sur WhatsApp
          depuis le numéro du compte : l’administration vérifie votre identité (e-mail de récupération,
          pièce d’identité si livreur) avant toute réinitialisation.
        </p>
        <a href={`https://wa.me/${SUPPORT_WHATSAPP_INTL}?text=${whatsappText}`} target="_blank" rel="noreferrer"
          className="w-full mt-2 bg-green-600 text-white font-black py-2.5 rounded-xl text-sm flex items-center justify-center gap-2">
          💬 Support WhatsApp — aide compte
        </a>
      </div>

      <div className="bg-neutral-950 rounded-2xl p-4">
        <div className="flex items-center gap-1.5 text-neutral-400 text-xs font-bold uppercase tracking-widest">
          <KeyRound className="w-4 h-4" /> Le code de confirmation
        </div>
        <p className="text-neutral-300 text-sm mt-2 leading-relaxed">
          Chaque livraison génère un <b className="text-white">code à 6 chiffres</b>, visible dans le
          détail de la livraison. Communiquez-le uniquement au destinataire du colis : le livreur
          doit le saisir à la remise, et c’est ce code — vérifié par nos serveurs — qui clôture la course.
        </p>
        <ul className="text-sm text-neutral-300 mt-3 space-y-1.5">
          <li>🔒 Après 5 codes incorrects, la saisie se bloque ; le blocage est enregistré dans l’application (notification seulement si elle est ouverte et autorisée).</li>
          <li>🆘 Le livreur peut signaler un « problème de code » : c’est enregistré dans l’application (notification seulement si elle est ouverte et autorisée).</li>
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
          position du livreur quand il partage son GPS — <b>jamais</b> votre code de confirmation ni vos autres
          livraisons. Ne partagez ce lien qu’avec les personnes concernées par la livraison.
        </p>
      </div>
    </div>
  );
}

// ─── Devenir livreur avec le même compte ────────────────────────────────────

function BecomeCourierSection() {
  const store = useStore();
  const { currentProfile } = store;
  const [plate, setPlate] = useState('');
  const [city, setCity] = useState(CITIES[0]?.name ?? 'Abidjan');
  const [zone, setZone] = useState('');
  const [photo, setPhoto] = useState<string | null>(null);
  const [idCard, setIdCard] = useState<string | null>(null);
  const [idCardBack, setIdCardBack] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [msgKind, setMsgKind] = useState<'success' | 'warning' | 'error'>('error');
  const [done, setDone] = useState(false);

  const pick = async (file: File | undefined, setter: (v: string) => void, label: string) => {
    if (!file) return;
    // Même compression qu’à l’inscription livreur (1600 px, JPEG 0,85,
    // 8 Mo max avant compression) : plus d’envoi brut qui échouait.
    fileToDataUrl(file, (url) => { setter(url); setMsg(''); }, (m) => {
      setMsgKind('error');
      setMsg(`${label} : ${m}`);
    });
  };

  const submit = async () => {
    setMsg('');
    setMsgKind('error');
    if (plate.trim().length < 4 || plate.trim().length > 20) return setMsg('La plaque de la moto est obligatoire (4 à 20 caractères).');
    if (!city) return setMsg('Choisissez votre ville d’activité.');
    if (!zone.trim() || zone.trim().length > 80) return setMsg('Votre zone / quartier d’activité est obligatoire (80 caractères maximum).');
    if (!photo) return setMsg('Votre photo est obligatoire (visage bien visible).');
    if (!idCard) return setMsg('La photo du RECTO de votre pièce d’identité (CNI ou permis) est obligatoire.');
    if (!idCardBack) return setMsg('La photo du VERSO de votre pièce d’identité est obligatoire : retournez votre pièce.');
    setBusy(true);
    try {
      const result = await store.registerCourier({
        name: currentProfile?.name ?? '', phone: currentProfile?.phone ?? '',
        plate: plate.trim().toUpperCase(), city, zone: zone.trim(),
        photoUrl: photo, idCardUrl: idCard, idCardBackUrl: idCardBack,
      });
      if (result.status === 'error') {
        setDone(false);
        setMsgKind('error');
        setMsg(result.message ?? 'Votre dossier n’a pas pu être enregistré. Réessayez, ou demandez de l’aide au support WhatsApp.');
        return;
      }
      // Succès ou avertissement : le dossier EST enregistré. Un message
      // IA/avertissement n’est jamais présenté comme un échec.
      setDone(true);
      setMsgKind(result.status);
      setMsg(
        '✅ Dossier livreur enregistré sur ce même compte, avec le même numéro. '
        + 'La vérification automatique IA est lancée dès l’envoi (administration en cas de doute) : '
        + 'dès que le badge « identité vérifiée » est accordé, activez l’abonnement de 2 000 F/mois dans l’espace livreur. '
        + 'Aucun paiement n’est demandé avant validation.'
        + (result.message ? ` ${result.message}` : ''),
      );
    } catch (e) {
      setDone(false);
      setMsgKind('error');
      setMsg(`Enregistrement impossible : ${errText(e)}. Réessayez, ou demandez de l’aide au support WhatsApp en précisant votre numéro de compte.`);
    } finally {
      setBusy(false);
    }
  };

  const inputCls =
    'w-full border-2 border-neutral-200 rounded-xl px-3 py-2.5 outline-none font-medium text-neutral-900 placeholder:font-normal focus:border-brand text-sm bg-white';
  const whatsappText = encodeURIComponent(
    `Bonjour SOUTRAMOTOR, je suis ${currentProfile?.name ?? ''} (${currentProfile?.phone ?? ''}), client, et je veux devenir livreur avec ce même compte.`,
  );

  return (
    <div className="space-y-3">
      <div className="bg-neutral-950 rounded-3xl p-5">
        <div className="flex items-center gap-2 text-brand font-black"><Bike className="w-5 h-5" /> DEVENIR LIVREUR</div>
        <p className="text-neutral-300 text-sm mt-2 leading-relaxed">
          Avec <b className="text-white">ce même compte et ce même numéro</b> ({currentProfile?.phone}) :
          pas besoin de créer un deuxième compte. Abonnement 2 000 F/mois, <b className="text-white">0 % de
          commission</b> — le prix de chaque course est pour vous.
        </p>
        <ul className="text-sm text-neutral-300 mt-3 space-y-1.5">
          <li>1️⃣ Complétez le dossier ci-dessous (plaque, ville, zone, photo, pièce d’identité).</li>
          <li>2️⃣ Vérification automatique IA dès l’envoi (administration en cas de doute) : le badge « identité vérifiée » vient après ce contrôle, pas avant.</li>
          <li>3️⃣ Activez l’abonnement, passez en ligne, acceptez des courses.</li>
        </ul>
      </div>

      <div className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm space-y-3">
        <input value={plate} maxLength={20} onChange={(e) => setPlate(e.target.value.toUpperCase())}
          placeholder="Plaque de la moto (ex. 1234 AB 01, 20 caractères max)" className={`${inputCls} uppercase`} />
        <select value={city} onChange={(e) => setCity(e.target.value)} className={inputCls}>
          {CITIES.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
        </select>
        <input value={zone} maxLength={80} onChange={(e) => setZone(e.target.value)}
          placeholder="Zone / quartier d’activité (ex. Yopougon, Cocody…, 80 caractères max)" className={inputCls} />
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide">Ma photo *</span>
            {photo && <img src={photo} alt="Ma photo" className="w-full h-28 object-cover rounded-xl border border-neutral-200 mt-1" />}
            <input type="file" accept="image/*" className="mt-1.5 w-full text-xs"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; void pick(f, setPhoto, 'Photo'); }} />
          </label>
          <label className="block">
            <span className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide">Pièce RECTO *</span>
            {idCard && <img src={idCard} alt="Ma pièce d’identité" className="w-full h-28 object-cover rounded-xl border border-neutral-200 mt-1" />}
            <input type="file" accept="image/*" className="mt-1.5 w-full text-xs"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; void pick(f, setIdCard, 'Pièce recto'); }} />
          </label>
          <label className="block col-span-2">
            <span className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide">Pièce VERSO * (retournez votre pièce)</span>
            {idCardBack && <img src={idCardBack} alt="Verso de ma pièce d’identité" className="w-full h-28 object-cover rounded-xl border border-neutral-200 mt-1" />}
            <input type="file" accept="image/*" className="mt-1.5 w-full text-xs"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; void pick(f, setIdCardBack, 'Pièce verso'); }} />
          </label>
        </div>
        <p className="text-[11px] text-neutral-400 leading-relaxed">
          Photo et pièce d’identité obligatoires : aucun livreur n’est anonyme sur SOUTRAMOTOR.
          Elles servent au contrôle automatique IA, puis à l’administration en cas de doute — pas aux
          clients ni aux autres livreurs. Voir « Conditions et confidentialité ».
        </p>
        <GeminiDisclosure />
        {msg && <p className={`text-sm font-semibold rounded-xl px-3 py-2 border ${msgKind === 'error' ? 'text-red-700 bg-red-50 border-red-200' : msgKind === 'warning' ? 'text-amber-800 bg-amber-50 border-amber-200' : 'text-green-800 bg-green-50 border-green-200'}`}>{msg}</p>}
        <button onClick={() => void submit()} disabled={busy || done}
          className="w-full bg-brand disabled:bg-neutral-300 text-white font-black py-3 rounded-xl text-sm">
          {busy ? 'Envoi du dossier…' : done ? 'Dossier envoyé ✅' : 'Envoyer mon dossier livreur'}
        </button>
        <a href={`https://wa.me/${SUPPORT_WHATSAPP_INTL}?text=${whatsappText}`} target="_blank" rel="noreferrer"
          className="w-full bg-green-600 text-white font-black py-2.5 rounded-xl text-sm flex items-center justify-center gap-2">
          💬 Aide WhatsApp — devenir livreur
        </a>
      </div>
    </div>
  );
}

// ─── Conditions d’utilisation et confidentialité ────────────────────────────

function LegalSection() {
  const whatsappText = encodeURIComponent('Bonjour SOUTRAMOTOR, question sur les conditions / mes données personnelles : ');
  const blocks: { title: string; body: string[] }[] = [
    {
      title: '1. Le service',
      body: [
        'SOUTRAMOTOR met en relation des clients qui veulent envoyer un colis et des livreurs moto indépendants, dans les villes couvertes par l’application (Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo, Daloa). SOUTRAMOTOR fournit l’application de mise en relation, le calcul du prix, le suivi et le code de confirmation ; la livraison elle-même est réalisée par le livreur.',
        'Le prix d’une livraison est calculé automatiquement selon la distance (600 F de prise en charge + 90 F/km, minimum 800 F) et affiché avant la publication. 100 % du prix revient au livreur : SOUTRAMOTOR ne prélève aucune commission sur les courses. Les livreurs paient un abonnement de 2 000 F/mois pour utiliser l’application.',
      ],
    },
    {
      title: '2. Votre compte',
      body: [
        'Votre compte est identifié par votre numéro de téléphone et protégé par votre mot de passe. Vous êtes responsable de la confidentialité de votre mot de passe et de l’exactitude des informations fournies (nom, numéro, adresses, destinataire). Un seul compte par personne ; le même compte peut servir de client puis de livreur.',
        'SOUTRAMOTOR peut suspendre un compte en cas de fraude, de colis détourné, de comportement dangereux ou d’abus répétés. Un livreur suspendu ne peut plus accepter de course, même en payant un abonnement, jusqu’à décision de l’administration.',
      ],
    },
    {
      title: '3. Livraisons et code de confirmation',
      body: [
        'Chaque livraison génère un code de confirmation à 6 chiffres, à communiquer uniquement au destinataire. La saisie du code par le livreur à la remise, ou la confirmation de réception par le client, clôture la course. Ne transportez pas de produits interdits par la loi, dangereux, ou dont la valeur n’a pas été déclarée au livreur ; déclarez honnêtement le contenu du colis.',
        'En cas de problème (retard, colis perdu ou abîmé, code bloqué), signalez-le dans l’application ou au support WhatsApp le plus tôt possible, avec la livraison concernée.',
      ],
    },
    {
      title: '4. Livreurs : documents et vérification',
      body: [
        'Pour accepter des courses, un livreur doit fournir une photo et une pièce d’identité (CNI ou permis de conduire), une plaque de moto, une ville et une zone d’activité, et avoir un abonnement actif. Le badge « identité vérifiée » concerne uniquement l’identité : un contrôle automatique par intelligence artificielle compare la photo et la pièce (visage, nom, lisibilité) et peut valider le dossier ; en cas de doute, l’administration tranche. La plaque est déclarée par le livreur (format plausible seulement), elle n’est pas vérifiée par le badge. Le badge peut être retiré si les informations deviennent fausses ou périmées.',
        'Le livreur est responsable de sa conduite, de son véhicule, de ses assurances et du respect du code de la route.',
      ],
    },
    {
      title: '5. Données personnelles collectées',
      body: [
        'Nous collectons : nom, numéro de téléphone, e-mail de récupération si vous l’ajoutez, adresses de retrait et de destination, informations sur le colis et le destinataire, historique des livraisons et des notes, messages de support. Pour les livreurs, en plus : plaque, ville, zone, photo, pièce d’identité et position GPS pendant l’activité.',
        'Ces données servent uniquement à faire fonctionner le service : créer les courses, mettre client et livreur en relation, suivre la livraison, sécuriser la remise par code, gérer les abonnements et le support, prévenir la fraude.',
      ],
    },
    {
      title: '6. Qui voit quoi',
      body: [
        'Le client et le livreur d’une course voient les informations nécessaires à cette course (nom, téléphone de contact, adresses, position du livreur pendant la livraison). Le lien de suivi partagé affiche le statut, les adresses et la position, sans le code de confirmation.',
        'La photo et la pièce d’identité des livreurs sont réservées au contrôle d’identité : elles ne sont pas montrées aux clients ni aux autres livreurs. Pour la vérification automatique, elles sont transmises de façon sécurisée à notre prestataire d’intelligence artificielle (Google Gemini), uniquement pour comparer la photo et la pièce ; l’administration peut aussi les consulter en cas de doute ou de litige. Nous ne vendons pas vos données personnelles.',
      ],
    },
    {
      title: '7. Position GPS',
      body: [
        'La position du livreur est partagée lorsqu’il est en ligne / en course, pour proposer les demandes proches et permettre le suivi. Si le GPS ne transmet plus, l’application cesse d’afficher une position « en direct » plutôt que d’inventer une heure d’arrivée.',
      ],
    },
    {
      title: '8. Paiements',
      body: [
        'L’abonnement livreur se paie en ligne (Mobile Money via notre prestataire de paiement). L’activation est automatique après confirmation du paiement par le prestataire. En cas de paiement débité sans activation, contactez le support avec la référence de la transaction : nous rapprochons le paiement et activons ou remboursons selon le cas.',
        'Le prix de la course est payé au livreur selon les modalités convenues entre le client et le livreur ; SOUTRAMOTOR ne détient pas cet argent.',
      ],
    },
    {
      title: '9. Vos droits',
      body: [
        'Vous pouvez demander l’accès, la correction ou la suppression de vos données personnelles, et la fermeture de votre compte, via le support WhatsApp. Certaines informations peuvent être conservées le temps nécessaire aux obligations légales, comptables et à la résolution des litiges en cours.',
      ],
    },
    {
      title: '10. Contact',
      body: [
        'Support SOUTRAMOTOR : bouton WhatsApp dans Profil → Assistance, ou signalement dans l’application. Décrivez le problème et la livraison concernée pour une réponse rapide.',
      ],
    },
  ];
  return (
    <div className="space-y-3">
      <div className="bg-neutral-950 rounded-3xl p-5">
        <div className="flex items-center gap-2 text-brand font-black"><FileText className="w-5 h-5" /> CONDITIONS ET CONFIDENTIALITÉ</div>
        <p className="text-neutral-300 text-sm mt-2 leading-relaxed">
          En utilisant SOUTRAMOTOR, vous acceptez les conditions ci-dessous. Elles sont écrites
          simplement, sans piège : ce que nous faisons, ce que nous collectons, qui voit quoi.
        </p>
      </div>
      {blocks.map((b) => (
        <div key={b.title} className="bg-white border border-neutral-200 rounded-2xl p-4 shadow-sm">
          <h3 className="font-black text-sm text-neutral-900">{b.title}</h3>
          {b.body.map((paragraph, i) => (
            <p key={i} className="text-sm text-neutral-600 leading-relaxed mt-1.5">{paragraph}</p>
          ))}
        </div>
      ))}
      <a href={`https://wa.me/${SUPPORT_WHATSAPP_INTL}?text=${whatsappText}`} target="_blank" rel="noreferrer"
        className="w-full bg-green-600 text-white font-black py-3 rounded-2xl text-sm flex items-center justify-center gap-2">
        💬 Question sur mes données — WhatsApp
      </a>
      <p className="text-[11px] text-neutral-400 text-center">
        SOUTRAMOTOR — livraison moto en Côte d’Ivoire, 0 % de commission.
      </p>
    </div>
  );
}

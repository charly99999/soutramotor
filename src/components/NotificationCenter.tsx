// ─── SOUTRAMOTOR — Centre de notifications (cloche) ───────────────────
// Affiche les dernières notifications envoyées à cette personne
// (livraisons, offres, encouragements). Lecture seule : une fonction
// serveur ne renvoie que les notifications de l'utilisateur connecté.
import { useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import { requireSupabase } from '../lib/supabase';

type NotifRow = {
  id: string;
  kind: string;
  title: string;
  body: string;
  created_at: string;
  sent_at: string | null;
  delivery_id: string | null;
};

const SEEN_KEY = 'soutra-notifications-seen';

export function markNotificationsSeen() {
  try { window.localStorage.setItem(SEEN_KEY, String(Date.now())); } catch { /* rien */ }
  try { window.dispatchEvent(new CustomEvent('soutra:notifications-seen')); } catch { /* rien */ }
}

function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hm = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = d.getTime();
  if (t >= startOfToday) return 'Aujourd\u2019hui ' + hm;
  if (t >= startOfToday - 86400000) return 'Hier ' + hm;
  return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });
}

/** Nombre de notifications reçues depuis la dernière ouverture de la cloche. */
export function useUnreadNotifications(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let alive = true;
    let seenAt = 0;
    try { seenAt = Number(window.localStorage.getItem(SEEN_KEY) || 0) || 0; } catch { /* rien */ }
    const load = async () => {
      try {
        const { data, error } = await requireSupabase().rpc('get_my_notifications', { p_limit: 20 });
        if (!alive || error || !Array.isArray(data)) return;
        const n = (data as NotifRow[]).filter((r) => {
          const t = new Date(r.created_at).getTime();
          return Number.isFinite(t) && t > seenAt;
        }).length;
        setCount(n);
      } catch { /* silencieux */ }
    };
    void load();
    const timer = window.setInterval(() => void load(), 60000);
    const onSeen = () => { seenAt = Date.now(); setCount(0); };
    window.addEventListener('soutra:notifications-seen', onSeen);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener('soutra:notifications-seen', onSeen);
    };
  }, []);
  return count;
}

export default function NotificationCenter({ title = 'Mes notifications' }: { title?: string }) {
  const [rows, setRows] = useState<NotifRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const { data, error } = await requireSupabase().rpc('get_my_notifications', { p_limit: 30 });
        if (!alive) return;
        if (!error && Array.isArray(data)) setRows(data as NotifRow[]);
      } catch { /* liste vide */ }
      if (alive) setLoading(false);
      markNotificationsSeen();
    })();
    return () => { alive = false; };
  }, []);

  const open = (r: NotifRow) => {
    if (r.delivery_id) {
      window.dispatchEvent(new CustomEvent('soutra:open-delivery', { detail: r.delivery_id }));
    }
  };

  return (
    <div className="bg-white border border-neutral-200/80 rounded-3xl p-4 shadow-card">
      <div className="font-bold text-sm text-ink flex items-center gap-1.5">
        <Bell className="w-4 h-4 text-brand" /> {title}
      </div>
      {loading ? (
        <p className="text-xs text-neutral-500 mt-2">Chargement…</p>
      ) : rows.length === 0 ? (
        <p className="text-xs text-neutral-500 mt-2 leading-relaxed">
          Aucune notification pour l’instant. Tu recevras ici les nouvelles de tes livraisons et les bons plans SOUTRAMOTOR.
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-neutral-100">
          {rows.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                onClick={() => open(r)}
                className={'w-full text-left py-2.5 flex items-start gap-2.5 ' + (r.delivery_id ? 'hover:bg-canvas rounded-xl px-1' : 'cursor-default')}
              >
                <span className="flex-1 min-w-0">
                  <span className="block text-[13px] font-bold text-ink leading-snug">{r.title}</span>
                  <span className="block text-xs text-neutral-600 leading-snug mt-0.5">{r.body}</span>
                  <span className="block text-[10px] text-neutral-400 mt-1">{formatWhen(r.created_at)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

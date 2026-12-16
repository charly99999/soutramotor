import { ArrowRight, Bell, Check, Home, MapPin, Package, Search, Truck } from 'lucide-react';
import type { Delivery } from '../types';
import { formatPrice } from '../store';
import { StatusBadge } from '../components/ui';

type Props = {
  mine: Delivery[];
  name: string;
  activeCount: number;
  onNew: () => void;
  onOpen: (d: Delivery) => void;
  onSeeAll: () => void;
};

function stepOf(status: string) {
  if (status === 'livree') return 3;
  if (['acceptee', 'recuperee', 'en_route'].includes(status)) return 2;
  return 1;
}

function dateShort(iso: string) {
  const d = new Date(iso);
  return d.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' });
}

export default function ClientDashboard({ mine, name, activeCount, onNew, onOpen, onSeeAll }: Props) {
  const active = mine.find((d) => !['livree', 'annulee'].includes(d.status)) ?? null;
  const recent = mine.slice(0, 3);
  const step = active ? stepOf(active.status) : 1;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <div className="s-avatar">{(name || 'S').trim().charAt(0).toUpperCase()}</div>
        <div className="min-w-0 flex-1">
          <p className="text-[12px] text-neutral-500 leading-none">Bonjour,</p>
          <p className="text-[17px] font-black text-neutral-900 leading-tight truncate">{(name || 'Bienvenue').split(' ')[0]} 👋</p>
        </div>
        <button onClick={onSeeAll} className="relative w-11 h-11 rounded-full bg-white border border-neutral-200 flex items-center justify-center">
          <Bell className="w-5 h-5 text-neutral-800" />
          {activeCount > 0 && (
            <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-brand text-white text-[10px] font-black flex items-center justify-center">{activeCount}</span>
          )}
        </button>
      </div>

      <button onClick={onNew} className="s-search">
        <Search className="w-4 h-4" />
        <span className="flex-1">Où livrer aujourd’hui ?</span>
      </button>

      {active ? (
        <button onClick={() => onOpen(active)} className="s-card-cream w-full text-left">
          <div className="flex items-center gap-3">
            <div className="s-tile bg-white"><Package className="w-5 h-5" /></div>
            <div className="min-w-0 flex-1">
              <p className="text-[15px] font-black text-neutral-900">Course #{active.id.slice(0, 6).toUpperCase()}</p>
              <p className="text-[12px] text-neutral-500 truncate">{active.parcelDescription || 'Colis'} · {formatPrice(active.price)}</p>
            </div>
            <StatusBadge status={active.status} />
          </div>
          <div className="mt-4 flex items-center">
            <div className="flex flex-col items-center gap-1">
              <span className="s-dot done"><Check className="w-3 h-3" /></span>
              <span className="text-[10px] text-neutral-500 font-bold">Demandée</span>
            </div>
            <span className={'s-line ' + (step >= 2 ? 'done' : '')} />
            <div className="flex flex-col items-center gap-1">
              <span className={'s-dot ' + (step >= 2 ? 'done' : '')}><Truck className="w-3 h-3" /></span>
              <span className="text-[10px] text-neutral-500 font-bold">En route</span>
            </div>
            <span className={'s-line ' + (step >= 3 ? 'done' : '')} />
            <div className="flex flex-col items-center gap-1">
              <span className={'s-dot ' + (step >= 3 ? 'done' : '')}><Home className="w-3 h-3" /></span>
              <span className="text-[10px] text-neutral-500 font-bold">Livrée</span>
            </div>
          </div>
          <div className="mt-4 flex items-center gap-2 text-[11px] text-neutral-500">
            <span className="flex items-center gap-1 truncate"><MapPin className="w-3 h-3" />{active.pickupLabel || 'Départ'}</span>
            <ArrowRight className="w-3.5 h-3.5 shrink-0" />
            <span className="flex items-center gap-1 truncate"><MapPin className="w-3 h-3" />{active.dropoffLabel || 'Arrivée'}</span>
          </div>
        </button>
      ) : (
        <div className="s-card-cream">
          <p className="text-[12px] text-neutral-600">Aucune course en cours</p>
          <p className="text-[21px] font-black text-neutral-900 leading-tight mt-1">Votre colis, livré vite.</p>
          <button onClick={onNew} className="mt-3 w-full bg-brand text-white font-black py-3 rounded-full text-sm flex items-center justify-center gap-2">
            <Package className="w-4 h-4" /> Envoyer un colis
          </button>
        </div>
      )}

      <div className="flex items-center justify-between pt-1">
        <p className="text-[15px] font-black text-neutral-900">Dernières livraisons</p>
        <button onClick={onSeeAll} className="text-[12px] font-bold text-brand">Voir tout</button>
      </div>

      <div className="space-y-2.5">
        {recent.length === 0 ? (
          <div className="s-card text-[13px] text-neutral-500">Ta première course apparaîtra ici.</div>
        ) : recent.map((d) => (
          <button key={d.id} onClick={() => onOpen(d)} className="s-card w-full text-left flex items-center gap-3">
            <div className="s-tile"><Truck className="w-5 h-5" /></div>
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-black text-neutral-900 truncate">#{d.id.slice(0, 6).toUpperCase()}</p>
              <p className="text-[12px] text-neutral-500 truncate">{d.dropoffLabel || 'Destination'}</p>
            </div>
            <div className="text-right shrink-0">
              <p className="text-[13px] font-black text-neutral-900">{formatPrice(d.price)}</p>
              <p className="text-[11px] text-neutral-400">{dateShort(d.createdAt)}</p>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}

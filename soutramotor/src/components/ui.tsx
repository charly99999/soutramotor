import { Bike, MapPin, Package, Star } from 'lucide-react';
import type { DeliveryStatus } from '../types';
import { STATUS_LABELS } from '../types';

export function Logo({ light = false }: { light?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <div className="bg-brand rounded-xl p-2">
        <Bike className="w-6 h-6 text-white" strokeWidth={2.4} />
      </div>
      <div className="leading-none">
        <div className={`font-black text-xl tracking-tight ${light ? 'text-white' : 'text-neutral-900'}`}>
          SOUTRA<span className="text-brand">MOTOR</span>
        </div>
        <div className={`text-[10px] font-semibold tracking-widest ${light ? 'text-neutral-300' : 'text-neutral-500'}`}>
          LIVRAISON MOTO — CÔTE D'IVOIRE
        </div>
      </div>
    </div>
  );
}

export function StatusBadge({ status }: { status: DeliveryStatus }) {
  const colors: Record<DeliveryStatus, string> = {
    en_attente: 'bg-amber-100 text-amber-800',
    acceptee: 'bg-blue-100 text-blue-800',
    recuperee: 'bg-indigo-100 text-indigo-800',
    en_route: 'bg-brand-light text-brand-dark',
    livree: 'bg-green-100 text-green-800',
    annulee: 'bg-neutral-200 text-neutral-600',
  };
  return (
    <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${colors[status]}`}>
      {STATUS_LABELS[status]}
    </span>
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

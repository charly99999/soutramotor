import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import type { LatLng } from '../types';

// ─── Carte OpenStreetMap via Leaflet ──────────────────────────────────────────
// Règles d’honnêteté :
// - un marqueur livreur n’est dessiné que si l’appelant fournit une position
//   GPS réelle (jamais un point de repli inventé ici) ;
// - une position ancienne est dessinée en gris et son âge est dans l’infobulle ;
// - si les tuiles de la carte ne chargent pas, un message le dit au lieu de
//   laisser un fond vide sans explication.

export interface MapMarker {
  id: string;
  pos: LatLng;
  kind: 'pickup' | 'dropoff' | 'courier' | 'me';
  label?: string;
  draggable?: boolean;
  /** Âge lisible de la position (ex. « il y a 5 min »), pour les positions GPS. */
  ageLabel?: string;
  /** Position périmée : marqueur gris, pas présenté comme « en direct ». */
  stale?: boolean;
}

interface Props {
  center: LatLng;
  zoom?: number;
  markers: MapMarker[];
  route?: [LatLng, LatLng] | null; // ligne droite retrait → destination (pas un itinéraire routier)
  onClick?: (pos: LatLng) => void;
  onMarkerDragEnd?: (id: string, pos: LatLng) => void;
  /** Point vers lequel recentrer la carte (géocodage, géolocalisation…).
   *  Le recentrage a lieu à chaque changement de `nonce`. */
  focus?: { pos: LatLng; nonce: number } | null;
  height?: number;
  fitRoute?: boolean;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function iconFor(kind: MapMarker['kind'], stale?: boolean): L.DivIcon {
  const styles: Record<MapMarker['kind'], { bg: string; emoji: string }> = {
    pickup: { bg: '#111111', emoji: '📦' },
    dropoff: { bg: '#FF6B00', emoji: '📍' },
    courier: { bg: '#FF6B00', emoji: '🏍️' },
    me: { bg: '#2563eb', emoji: '🔵' },
  };
  const s = styles[kind];
  const bg = stale ? '#737373' : s.bg;
  return L.divIcon({
    className: 'soutra-marker',
    html: `<div style="width:34px;height:34px;border-radius:50% 50% 50% 4px;background:${bg};border:2px ${stale ? 'dashed' : 'solid'} #fff;box-shadow:0 2px 6px rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;font-size:16px;transform:rotate(-45deg);opacity:${stale ? '0.75' : '1'}"><span style="transform:rotate(45deg)">${s.emoji}</span></div>`,
    iconSize: [34, 34],
    iconAnchor: [17, 32],
  });
}

export default function MapView({ center, zoom = 13, markers, route, onClick, onMarkerDragEnd, focus, height = 260, fitRoute }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerRef = useRef<L.LayerGroup | null>(null);
  const clickRef = useRef(onClick);
  clickRef.current = onClick;
  const dragRef = useRef(onMarkerDragEnd);
  dragRef.current = onMarkerDragEnd;
  const firstRender = useRef(true);
  const lastFocusNonce = useRef(0);
  const [tilesFailed, setTilesFailed] = useState(false);
  const [tilesLoaded, setTilesLoaded] = useState(false);

  // Initialisation unique de la carte
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const map = L.map(containerRef.current, { zoomControl: false }).setView([center.lat, center.lng], zoom);
    const tiles = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap',
      maxZoom: 19,
    });
    let errors = 0;
    tiles.on('tileerror', () => {
      errors += 1;
      // Quelques erreurs isolées sont normales ; un échec massif = carte KO.
      if (errors >= 4) setTilesFailed(true);
    });
    tiles.on('load', () => { setTilesLoaded(true); setTilesFailed(false); });
    tiles.addTo(map);
    // Si aucune tuile n’est arrivée après 12 s, on le dit honnêtement.
    const tileTimeout = window.setTimeout(() => {
      setTilesLoaded((loaded) => {
        if (!loaded) setTilesFailed(true);
        return loaded;
      });
    }, 12_000);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    layerRef.current = L.layerGroup().addTo(map);
    map.on('click', (e: L.LeafletMouseEvent) => {
      clickRef.current?.({ lat: e.latlng.lat, lng: e.latlng.lng });
    });
    mapRef.current = map;
    const t = setTimeout(() => map.invalidateSize(), 60);
    return () => {
      clearTimeout(t);
      window.clearTimeout(tileTimeout);
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Centre / zoom : seulement si le centre bouge VRAIMENT (changement de
  // ville), pas à chaque nouvelle position GPS — la carte ne doit pas se
  // recentrer toute seule pendant que l'utilisateur la regarde.
  const lastCenterRef = useRef<{ lat: number; lng: number } | null>(null);
  useEffect(() => {
    if (!mapRef.current || fitRoute) return;
    const prev = lastCenterRef.current;
    lastCenterRef.current = { lat: center.lat, lng: center.lng };
    if (!prev) return;
    const movedKm = Math.hypot(center.lat - prev.lat, center.lng - prev.lng) * 111;
    if (movedKm > 5) {
      mapRef.current.setView([center.lat, center.lng], zoom, { animate: true });
    }
  }, [center.lat, center.lng, zoom, fitRoute]);

  // Marqueurs + ligne retrait → destination
  useEffect(() => {
    const group = layerRef.current;
    const map = mapRef.current;
    if (!group || !map) return;
    group.clearLayers();
    markers.forEach((m) => {
      if (!Number.isFinite(m.pos.lat) || !Number.isFinite(m.pos.lng)) return;
      const marker = L.marker([m.pos.lat, m.pos.lng], {
        icon: iconFor(m.kind, m.stale),
        draggable: !!m.draggable,
      });
      const popup = [m.label, m.ageLabel ? `Position ${m.ageLabel}` : '', m.stale ? 'Position ancienne, pas en direct.' : '']
        .filter(Boolean)
        .join(' — ');
      if (popup) marker.bindPopup(escapeHtml(popup));
      if (m.draggable) {
        marker.on('dragend', () => {
          const ll = marker.getLatLng();
          dragRef.current?.(m.id, { lat: ll.lat, lng: ll.lng });
        });
      }
      marker.addTo(group);
    });
    if (route) {
      L.polyline(
        [
          [route[0].lat, route[0].lng],
          [route[1].lat, route[1].lng],
        ],
        { color: '#FF6B00', weight: 4, dashArray: '8 8', opacity: 0.9 },
      ).addTo(group);
      if (fitRoute && firstRender.current) {
        map.fitBounds(
          L.latLngBounds([route[0].lat, route[0].lng], [route[1].lat, route[1].lng]),
          { padding: [40, 40] },
        );
      }
    }
    firstRender.current = false;
  }, [markers, route, fitRoute]);

  // Recentrage demandé par le parent (point géocodé ou position GPS)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focus) return;
    if (focus.nonce === lastFocusNonce.current) return;
    lastFocusNonce.current = focus.nonce;
    map.flyTo([focus.pos.lat, focus.pos.lng], Math.max(map.getZoom(), 14), { duration: 0.7 });
  }, [focus]);

  return (
    <div className="relative" style={{ height, width: '100%' }}>
      <div
        ref={containerRef}
        style={{ height: '100%', width: '100%' }}
        className="rounded-2xl overflow-hidden border border-neutral-200 z-0 bg-neutral-100"
      />
      {tilesFailed && !tilesLoaded && (
        <div className="absolute inset-x-3 bottom-3 z-[500] bg-white/95 border border-amber-300 rounded-xl px-3 py-2 text-[11px] font-semibold text-amber-800 shadow">
          La carte n’a pas pu charger (connexion faible ou service de cartes indisponible).
          Les adresses et les boutons de cette page restent utilisables ; réessaie quand ta connexion revient.
        </div>
      )}
    </div>
  );
}

export type GeolocationStatus = 'idle' | 'searching' | 'active' | 'denied' | 'unavailable' | 'error';

/**
 * Partage de position du livreur. L’état est HONNÊTE : « active » seulement
 * après une première position GPS réelle reçue ; un refus d’autorisation est
 * remonté (« denied ») au lieu d’être avalé en silence.
 */
export function useGeolocation(onPosition: (lat: number, lng: number) => void) {
  const watchId = useRef<number | null>(null);
  const cbRef = useRef(onPosition);
  cbRef.current = onPosition;
  const [status, setStatus] = useState<GeolocationStatus>('idle');
  const [lastPositionAt, setLastPositionAt] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState('');

  const start = (): boolean => {
    if (!('geolocation' in navigator)) {
      setStatus('unavailable');
      setErrorMessage('La géolocalisation n’est pas disponible sur cet appareil ou ce navigateur.');
      return false;
    }
    if (watchId.current !== null) return status === 'active';
    setStatus('searching');
    setErrorMessage('');
    watchId.current = navigator.geolocation.watchPosition(
      (pos) => {
        setStatus('active');
        setLastPositionAt(Date.now());
        setErrorMessage('');
        cbRef.current(pos.coords.latitude, pos.coords.longitude);
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          setStatus('denied');
          setErrorMessage('Tu as refusé le partage de position : active la localisation pour SOUTRAMOTOR dans les réglages de ton téléphone, puis réessaie.');
          if (watchId.current !== null) {
            navigator.geolocation.clearWatch(watchId.current);
            watchId.current = null;
          }
        } else {
          setStatus('error');
          setErrorMessage('Position GPS introuvable pour le moment : sors à l’air libre ou vérifie que la localisation du téléphone est activée.');
        }
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
    );
    return true;
  };

  const stop = () => {
    if (watchId.current !== null) {
      navigator.geolocation.clearWatch(watchId.current);
      watchId.current = null;
    }
    setStatus('idle');
  };

  useEffect(() => () => {
    if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current);
  }, []);

  return {
    start,
    stop,
    /** Vrai seulement si une position réelle a été reçue et le suivi tourne. */
    active: status === 'active',
    status,
    lastPositionAt,
    errorMessage,
  };
}

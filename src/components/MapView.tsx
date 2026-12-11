import { useEffect, useRef } from 'react';
import L from 'leaflet';
import type { LatLng } from '../types';

// ─── Carte OpenStreetMap via Leaflet ──────────────────────────────────────────
// Couverture : toute la Côte d'Ivoire (tuiles OSM). En production, la position
// du livreur sera mise à jour en temps réel via Supabase Realtime
// (table courier_positions) — voir README.

export interface MapMarker {
  id: string;
  pos: LatLng;
  kind: 'pickup' | 'dropoff' | 'courier' | 'me';
  label?: string;
  draggable?: boolean;
}

interface Props {
  center: LatLng;
  zoom?: number;
  markers: MapMarker[];
  route?: [LatLng, LatLng] | null; // ligne retrait → destination
  onClick?: (pos: LatLng) => void;
  onMarkerDragEnd?: (id: string, pos: LatLng) => void;
  /** Point vers lequel recentrer la carte (géocodage, géolocalisation…).
   *  Le recentrage a lieu à chaque changement de `nonce`. */
  focus?: { pos: LatLng; nonce: number } | null;
  height?: number;
  fitRoute?: boolean;
}

function iconFor(kind: MapMarker['kind']): L.DivIcon {
  const styles: Record<MapMarker['kind'], { bg: string; emoji: string }> = {
    pickup: { bg: '#111111', emoji: '📦' },
    dropoff: { bg: '#FF6B00', emoji: '📍' },
    courier: { bg: '#FF6B00', emoji: '🏍️' },
    me: { bg: '#2563eb', emoji: '🔵' },
  };
  const s = styles[kind];
  return L.divIcon({
    className: 'soutra-marker',
    html: `<div style="width:34px;height:34px;border-radius:50% 50% 50% 4px;background:${s.bg};border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;font-size:16px;transform:rotate(-45deg)"><span style="transform:rotate(45deg)">${s.emoji}</span></div>`,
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

  // Initialisation unique de la carte
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const map = L.map(containerRef.current, { zoomControl: false }).setView([center.lat, center.lng], zoom);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap',
      maxZoom: 19,
    }).addTo(map);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    layerRef.current = L.layerGroup().addTo(map);
    map.on('click', (e: L.LeafletMouseEvent) => {
      clickRef.current?.({ lat: e.latlng.lat, lng: e.latlng.lng });
    });
    mapRef.current = map;
    const t = setTimeout(() => map.invalidateSize(), 60);
    return () => {
      clearTimeout(t);
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Centre / zoom (changement de ville)
  useEffect(() => {
    if (mapRef.current && !fitRoute) {
      mapRef.current.setView([center.lat, center.lng], zoom, { animate: true });
    }
  }, [center.lat, center.lng, zoom, fitRoute]);

  // Marqueurs + itinéraire
  useEffect(() => {
    const group = layerRef.current;
    const map = mapRef.current;
    if (!group || !map) return;
    group.clearLayers();
    markers.forEach((m) => {
      const marker = L.marker([m.pos.lat, m.pos.lng], {
        icon: iconFor(m.kind),
        draggable: !!m.draggable,
      });
      if (m.label) marker.bindPopup(m.label);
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
    <div
      ref={containerRef}
      style={{ height, width: '100%' }}
      className="rounded-2xl overflow-hidden border border-neutral-200 z-0"
    />
  );
}

/** Bouton « Partager ma position » : utilise l'API Geolocation du navigateur.
 *  watchPosition suit le livreur en continu ; la position est écrite dans
 *  l'état local (en production : table courier_positions + Realtime). */
export function useGeolocation(onPosition: (lat: number, lng: number) => void) {
  const watchId = useRef<number | null>(null);
  const cbRef = useRef(onPosition);
  cbRef.current = onPosition;

  const start = (): boolean => {
    if (!('geolocation' in navigator)) return false;
    if (watchId.current !== null) return true;
    watchId.current = navigator.geolocation.watchPosition(
      (pos) => cbRef.current(pos.coords.latitude, pos.coords.longitude),
      () => undefined,
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
    );
    return true;
  };

  const stop = () => {
    if (watchId.current !== null) {
      navigator.geolocation.clearWatch(watchId.current);
      watchId.current = null;
    }
  };

  useEffect(() => stop, []);
  return { start, stop, active: watchId.current !== null };
}

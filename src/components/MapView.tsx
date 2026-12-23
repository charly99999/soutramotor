import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import type { LatLng } from '../types';
import { geolocationUnsupported, watchPositionWithFallback } from '../lib/geolocation';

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
  /** Photo de profil du livreur (data URL) pour un marqueur personnalisé. */
  avatarUrl?: string | null;
}

interface Props {
  center: LatLng;
  zoom?: number;
  markers: MapMarker[];
  route?: [LatLng, LatLng] | null; // ligne droite retrait → destination (pas un itinéraire routier)
  /** Tracé routier réel (liste de points) : l'itinéraire suivi par le livreur. */
  path?: LatLng[] | null;
  onClick?: (pos: LatLng) => void;
  onMarkerDragEnd?: (id: string, pos: LatLng) => void;
  /** Point vers lequel recentrer la carte (géocodage, géolocalisation…).
   *  Le recentrage a lieu à chaque changement de `nonce`. */
  focus?: { pos: LatLng; nonce: number } | null;
  height?: number;
  fitRoute?: boolean;
  /** "dark" : fond de carte sombre, comme les applications de VTC. */
  theme?: 'light' | 'dark';
  /** Carte pleine largeur (sans bord ni coins arrondis), comme un ecran de navigation. */
  bleed?: boolean;
}

function validPoint(pos: LatLng | null | undefined): pos is LatLng {
  return Boolean(pos)
    && Number.isFinite(pos!.lat) && Number.isFinite(pos!.lng)
    && Math.abs(pos!.lat) <= 90 && Math.abs(pos!.lng) <= 180
    && !(pos!.lat === 0 && pos!.lng === 0);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function iconFor(kind: MapMarker['kind'], stale?: boolean, avatarUrl?: string | null): L.DivIcon {
  void avatarUrl;
  // Livreur : la moto orange SOUTRAMOTOR vue du dessus (comme la maquette).
  if (kind === 'courier') {
    const motoSize = 58;
    return L.divIcon({
      className: 'soutra-marker soutra-marker-courier' + (stale ? ' is-stale' : ''),
      html: '<div style="width:' + motoSize + 'px;height:' + motoSize + 'px;display:flex;align-items:center;justify-content:center;filter:' + (stale ? 'grayscale(1) opacity(.55)' : 'drop-shadow(0 4px 7px rgba(0,0,0,.35))') + ';"><img src="/markers/moto-soutramotor.png" alt="Livreur SOUTRAMOTOR" width="' + motoSize + '" height="' + motoSize + '" style="width:' + motoSize + 'px;height:' + motoSize + 'px;object-fit:contain;display:block;pointer-events:none;" /></div>',
      iconSize: [motoSize, motoSize],
      iconAnchor: [motoSize / 2, motoSize / 2],
    });
  }
  const styles: Record<MapMarker['kind'], { bg: string; emoji: string }> = {
    pickup: { bg: '#111111', emoji: '📦' },
    dropoff: { bg: '#FF6B00', emoji: '📍' },
    courier: { bg: '#FF6B00', emoji: '🏍️' },
    me: { bg: '#2563eb', emoji: '🔵' },
  };
  const s = styles[kind];
  const bg = stale ? '#737373' : s.bg;
  const inner = `<span style="transform:rotate(45deg)">${s.emoji}</span>`;
  return L.divIcon({
    className: `soutra-marker soutra-marker-${kind}`,
    html: `<div style="width:40px;height:40px;border-radius:50% 50% 50% 5px;background:${bg};border:2.5px ${stale ? 'dashed' : 'solid'} #fff;box-shadow:0 5px 12px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font-size:18px;transform:rotate(-45deg);opacity:${stale ? '0.75' : '1'}">${inner}</div>`,
    iconSize: [40, 40],
    iconAnchor: [20, 38],
  });
}

export default function MapView({ center, zoom = 13, markers, route, path, onClick, onMarkerDragEnd, focus, height = 260, fitRoute, theme = 'light', bleed = false }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerRef = useRef<L.LayerGroup | null>(null);
  const markerRefs = useRef<Map<string, L.Marker>>(new Map());
  const routeRef = useRef<L.Polyline | null>(null);
  const pathRef = useRef<L.Polyline | null>(null);
  const pathCasingRef = useRef<L.Polyline | null>(null);
  const clickRef = useRef(onClick);
  clickRef.current = onClick;
  const dragRef = useRef(onMarkerDragEnd);
  dragRef.current = onMarkerDragEnd;
  const lastFocusNonce = useRef(0);
  const lastFitKey = useRef('');
  const [tilesFailed, setTilesFailed] = useState(false);
  const [tilesLoaded, setTilesLoaded] = useState(false);
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && !navigator.onLine);

  // Initialisation unique de la carte
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const initialCenter = validPoint(center) ? center : { lat: 5.3599, lng: -4.0083 };
    const map = L.map(containerRef.current, { zoomControl: false }).setView([initialCenter.lat, initialCenter.lng], zoom);
    // Trois fournisseurs de tuiles en secours : si le premier ne répond
    // pas (réseau mobile ivoirien, coupure), la carte bascule d'elle-même
    // au lieu de rester grise. Couverture : toute la Côte d'Ivoire, rues
    // d'Abidjan incluses, jusqu'au zoom 20 (niveau rue).
    const PROVIDERS: { url: string; attribution: string }[] = theme === 'dark'
      ? [
          { url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', attribution: '\u00A9 OpenStreetMap, \u00A9 CARTO' },
          { url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '\u00A9 OpenStreetMap' },
        ]
      : [
          // Google Maps (rues, avenues, quartiers et lieux comme sur la capture) en premier.
          { url: 'https://mt1.google.com/vt/lyrs=m&hl=fr&gl=CI&x={x}&y={y}&z={z}', attribution: '\u00A9 Google' },
          // Si Google ne repond pas : OpenStreetMap, puis Esri, puis CARTO.
          { url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '\u00A9 OpenStreetMap' },
          { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', attribution: '\u00A9 Esri, HERE, Garmin, \u00A9 OpenStreetMap contributors' },
          { url: 'https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', attribution: '\u00A9 OpenStreetMap, \u00A9 CARTO' },
        ];
    let providerIndex = 0;
    let tileErrors = 0;
    let anyTileLoaded = false;
    let tiles: ReturnType<typeof L.tileLayer> | null = null;
    const mountTiles = (index: number) => {
      if (tiles) { map.removeLayer(tiles); tiles = null; }
      const p = PROVIDERS[index];
      const layer = L.tileLayer(p.url, {
        attribution: p.attribution,
        maxZoom: 20,
        minZoom: 3,
      });
      tileErrors = 0;
      layer.on('tileerror', () => {
        tileErrors += 1;
        // Quelques erreurs isolées sont normales ; un échec massif = on
        // change de fournisseur, et seulement après le dernier on alerte.
        if (tileErrors >= 4 && providerIndex < PROVIDERS.length - 1) {
          providerIndex += 1;
          mountTiles(providerIndex);
        } else if (tileErrors >= 4) {
          setTilesFailed(true);
        }
      });
      layer.on('tileload', () => { anyTileLoaded = true; setTilesLoaded(true); setTilesFailed(false); });
      layer.addTo(map);
      tiles = layer;
    };
    mountTiles(0);
    // Si aucune tuile n’est arrivée après 12 s, on le dit honnêtement.
    const tileTimeout = window.setTimeout(() => {
      if (anyTileLoaded) return;
      if (providerIndex < PROVIDERS.length - 1) {
        // Rien recu en 12 s : on bascule tout de suite sur la source suivante.
        providerIndex += 1;
        mountTiles(providerIndex);
      } else {
        setTilesFailed(true);
      }
    }, 12_000);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    layerRef.current = L.layerGroup().addTo(map);
    map.on('click', (e: L.LeafletMouseEvent) => {
      clickRef.current?.({ lat: e.latlng.lat, lng: e.latlng.lng });
    });
    mapRef.current = map;
    const t = setTimeout(() => map.invalidateSize(), 60);
    // M17 : conteneur redimensionné (onglet, rotation, clavier mobile…) →
    // Leaflet doit recalculer, sinon tuiles grises / marqueurs décalés.
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && containerRef.current) {
      resizeObserver = new ResizeObserver(() => map.invalidateSize());
      resizeObserver.observe(containerRef.current);
    }
    const onOnline = () => { setOffline(false); map.invalidateSize(); };
    const onOffline = () => setOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      clearTimeout(t);
      window.clearTimeout(tileTimeout);
      resizeObserver?.disconnect();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      markerRefs.current.clear();
      routeRef.current = null;
      pathRef.current = null;
      pathCasingRef.current = null;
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
    if (!mapRef.current || fitRoute || !validPoint(center)) return;
    const prev = lastCenterRef.current;
    lastCenterRef.current = { lat: center.lat, lng: center.lng };
    if (!prev) return;
    const movedKm = Math.hypot(center.lat - prev.lat, center.lng - prev.lng) * 111;
    if (movedKm > 5) {
      mapRef.current.setView([center.lat, center.lng], zoom, { animate: true });
    }
  }, [center.lat, center.lng, zoom, fitRoute]);

  // Marqueurs stables (diff par id) + ligne retrait → destination :
  // on met à jour position/icône/popup sans tout effacer à chaque rendu,
  // pour ne pas perdre un glisser en cours ni faire clignoter la carte.
  useEffect(() => {
    const group = layerRef.current;
    const map = mapRef.current;
    if (!group || !map) return;
    const seen = new Set<string>();
    markers.forEach((m) => {
      if (!validPoint(m.pos)) return;
      seen.add(m.id);
      const popup = [m.label, m.ageLabel ? `Position ${m.ageLabel}` : '', m.stale ? 'Position ancienne, pas en direct.' : '']
        .filter(Boolean)
        .join(' — ');
      let marker = markerRefs.current.get(m.id);
      if (!marker) {
        marker = L.marker([m.pos.lat, m.pos.lng], {
          icon: iconFor(m.kind, m.stale, m.avatarUrl),
          draggable: !!m.draggable,
        });
        marker.on('dragend', () => {
          const ll = marker!.getLatLng();
          if (validPoint({ lat: ll.lat, lng: ll.lng })) {
            dragRef.current?.(m.id, { lat: ll.lat, lng: ll.lng });
          }
        });
        marker.addTo(group);
        markerRefs.current.set(m.id, marker);
      } else {
        marker.setLatLng([m.pos.lat, m.pos.lng]);
        marker.setIcon(iconFor(m.kind, m.stale, m.avatarUrl));
        if (m.draggable) marker.dragging?.enable();
        else marker.dragging?.disable();
      }
      if (popup) {
        if (marker.getPopup()) marker.setPopupContent(escapeHtml(popup));
        else marker.bindPopup(escapeHtml(popup));
      } else if (marker.getPopup()) {
        marker.unbindPopup();
      }
    });
    for (const [id, marker] of [...markerRefs.current.entries()]) {
      if (!seen.has(id)) {
        group.removeLayer(marker);
        markerRefs.current.delete(id);
      }
    }
    const validRoute = route && validPoint(route[0]) && validPoint(route[1]) ? route : null;
    if (validRoute) {
      const latLngs: L.LatLngExpression[] = [
        [validRoute[0].lat, validRoute[0].lng],
        [validRoute[1].lat, validRoute[1].lng],
      ];
      if (routeRef.current) routeRef.current.setLatLngs(latLngs);
      else {
        routeRef.current = L.polyline(latLngs, {
          color: '#FFB27A', weight: 3, dashArray: '6 8', opacity: 0.95,
        }).addTo(group);
      }
    } else if (routeRef.current) {
      group.removeLayer(routeRef.current);
      routeRef.current = null;
    }
    // Itinéraire routier réel du livreur (tracé continu, pas la ligne droite)
    const validPath = Array.isArray(path) ? path.filter(validPoint) : [];
    if (validPath.length >= 2) {
      const pathLatLngs = validPath.map((p) => [p.lat, p.lng] as L.LatLngExpression);
      if (pathCasingRef.current) pathCasingRef.current.setLatLngs(pathLatLngs);
      else pathCasingRef.current = L.polyline(pathLatLngs, { color: '#FFFFFF', weight: 9, opacity: 0.95, lineJoin: 'round' }).addTo(group);
      if (pathRef.current) pathRef.current.setLatLngs(pathLatLngs);
      else pathRef.current = L.polyline(pathLatLngs, { color: '#FF6B00', weight: 5, opacity: 0.95, lineJoin: 'round' }).addTo(group);
    } else {
      if (pathRef.current) { group.removeLayer(pathRef.current); pathRef.current = null; }
      if (pathCasingRef.current) { group.removeLayer(pathCasingRef.current); pathCasingRef.current = null; }
    }
    // Cadrage automatique sur le trajet réel : retrait, destination, itinéraire du livreur et positions GPS.
    if (fitRoute) {
      const pts: LatLng[] = [];
      if (validRoute) pts.push(validRoute[0], validRoute[1]);
      validPath.forEach((p) => pts.push(p));
      markers.forEach((mk) => { if (validPoint(mk.pos)) pts.push(mk.pos); });
      if (pts.length >= 1) {
        const lastPath = validPath.length ? validPath[validPath.length - 1] : null;
        const key = [
          validRoute ? `${validRoute[0].lat.toFixed(3)},${validRoute[0].lng.toFixed(3)}>${validRoute[1].lat.toFixed(3)},${validRoute[1].lng.toFixed(3)}` : '',
          validPath.length,
          lastPath ? `${lastPath.lat.toFixed(3)},${lastPath.lng.toFixed(3)}` : '',
          markers.map((mk) => `${mk.pos.lat.toFixed(3)},${mk.pos.lng.toFixed(3)}`).join(';'),
        ].join('|');
        if (key !== lastFitKey.current) {
          lastFitKey.current = key;
          const bounds = L.latLngBounds(pts.map((p) => [p.lat, p.lng] as L.LatLngExpression));
          if (bounds.getNorthEast().equals(bounds.getSouthWest())) {
            map.setView([pts[0].lat, pts[0].lng], Math.max(map.getZoom(), 15), { animate: true });
          } else {
            map.fitBounds(bounds, { padding: [54, 54], maxZoom: 17, animate: true });
          }
        }
      }
    }
  }, [markers, route, path, fitRoute]);

  // Recentrage demandé par le parent (point géocodé ou position GPS)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focus || !validPoint(focus.pos)) return;
    if (focus.nonce === lastFocusNonce.current) return;
    lastFocusNonce.current = focus.nonce;
    map.flyTo([focus.pos.lat, focus.pos.lng], Math.max(map.getZoom(), 14), { duration: 0.7 });
  }, [focus]);

  return (
    <div className="relative" style={{ height, width: '100%' }}>
      <div
        ref={containerRef}
        style={{ height: '100%', width: '100%' }}
        className={(bleed ? '' : 'rounded-3xl border border-neutral-200/80 shadow-card ') + 'overflow-hidden z-0 bg-canvas'}
      />
      {(offline || (tilesFailed && !tilesLoaded)) && (
        <div className="absolute inset-x-3 bottom-3 z-[500] bg-white/95 border border-peach-border rounded-2xl px-3.5 py-2.5 text-[11px] font-semibold text-amber-900 shadow-lg">
          {offline
            ? 'Hors ligne : le fond de carte peut ne pas charger. Les marqueurs déjà placés, les adresses et les boutons restent utilisables.'
            : 'La carte n’a pas pu charger (connexion faible ou service de cartes indisponible). Les marqueurs, les adresses et les boutons de cette page restent utilisables ; réessaie quand ta connexion revient.'}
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
  const stopWatchRef = useRef<(() => void) | null>(null);
  const cbRef = useRef(onPosition);
  cbRef.current = onPosition;
  const [status, setStatus] = useState<GeolocationStatus>('idle');
  const [lastPositionAt, setLastPositionAt] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState('');

  const start = (): boolean => {
    const unsupported = geolocationUnsupported('courier');
    if (unsupported) {
      setStatus('unavailable');
      setErrorMessage(unsupported.message);
      return false;
    }
    if (stopWatchRef.current !== null) return status === 'active';
    setStatus('searching');
    setErrorMessage('');
    // GPS précis puis repli approximatif (Wi-Fi/réseau) si indisponible ou
    // trop lent ; messages vrais par cause (refus / introuvable / délai).
    stopWatchRef.current = watchPositionWithFallback({
      audience: 'courier',
      onFix: (fix) => {
        if (fix.at - Date.now() > 5_000) {
          setStatus('error');
          setErrorMessage('Heure GPS incohérente (horloge de l’appareil décalée) : règle l’heure automatique, position non utilisée.');
          return;
        }
        setStatus('active');
        setLastPositionAt(fix.at);
        setErrorMessage('');
        cbRef.current(fix.lat, fix.lng);
      },
      onFallback: () => {
        setStatus('searching');
        setErrorMessage('');
      },
      onFailure: (failure) => {
        if (failure.kind === 'denied') {
          stopWatchRef.current = null; // suivi arrêté : un réessai pourra repartir
          setStatus('denied');
        } else {
          setStatus('unavailable');
        }
        setErrorMessage(failure.message);
      },
    });
    return true;
  };

  const stop = () => {
    stopWatchRef.current?.();
    stopWatchRef.current = null;
    setStatus('idle');
  };

  useEffect(() => () => {
    stopWatchRef.current?.();
    stopWatchRef.current = null;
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

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Camera, Check, ChevronRight, Image as ImageIcon, RefreshCw, X } from 'lucide-react';

// ─── Choix de la source d'une photo : appareil photo ou galerie ───────────────
// Sur Android, un simple champ « fichier image » ouvre la galerie et ne propose
// pas toujours l'appareil photo. Ici, l'utilisateur choisit explicitement :
// « Prendre une photo » ouvre la caméra (aperçu intégré, marché sur tous les
// téléphones), « Galerie » ouvre le sélecteur d'images du téléphone.

export type PhotoFacing = 'user' | 'environment';

/** Transforme une photo prise par la caméra (data URL JPEG) en fichier. */
export function dataUrlToFile(dataUrl: string, filename = 'photo.jpg'): File {
  const parts = dataUrl.split(',');
  const head = parts[0] || '';
  const body = parts[1] || '';
  const mime = /data:([^;]+);/i.exec(head)?.[1] ?? 'image/jpeg';
  const bin = atob(body);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], filename, { type: mime });
}

function CameraCapture({
  facing,
  title,
  hint,
  onUnavailable,
  onCapture,
  onClose,
  onFallback,
  onGallery,
}: {
  facing: PhotoFacing;
  title: string;
  hint?: string;
  onUnavailable?: () => void;
  onCapture: (file: File) => void;
  onClose: () => void;
  onFallback: () => void;
  onGallery: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [ready, setReady] = useState(false);
  const [shot, setShot] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [attempt, setAttempt] = useState(0);
  const triedFallback = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setReady(false);
    setError('');
    const start = async () => {
      try {
        const md = navigator.mediaDevices;
        if (!md || typeof md.getUserMedia !== 'function') throw new Error('unsupported');
        const stream = await md.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: facing }, width: { ideal: 1600 }, height: { ideal: 1200 } },
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        const v = videoRef.current;
        if (v) {
          v.srcObject = stream;
          try { await v.play(); } catch { /* lecture automatique refusée : l'aperçu reste affiché */ }
        }
        if (!cancelled) setReady(true);
      } catch {
        if (!cancelled) {
          setError("L'appareil photo intégré n'est pas disponible ici.");
          if (!triedFallback.current) {
            triedFallback.current = true;
            onUnavailable?.();
          }
        }
      }
    };
    void start();
    return () => {
      cancelled = true;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, [facing, attempt]);

  const shoot = () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth || !v.videoHeight) return;
    const max = 1600;
    const ratio = Math.min(1, max / Math.max(v.videoWidth, v.videoHeight));
    const w = Math.round(v.videoWidth * ratio);
    const h = Math.round(v.videoHeight * ratio);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (facing === 'user') {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(v, 0, 0, w, h);
    setShot(canvas.toDataURL('image/jpeg', 0.92));
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  };

  const retake = () => {
    setShot('');
    setAttempt((a) => a + 1);
  };

  const confirm = () => {
    if (!shot) return;
    try {
      onCapture(dataUrlToFile(shot, facing === 'user' ? 'profil.jpg' : 'document.jpg'));
    } catch {
      setError('La photo n’a pas pu être enregistrée. Reprends-la.');
    }
  };

  return (
    <div className="fixed inset-0 z-[1000] bg-black text-white flex flex-col" role="dialog" aria-modal="true">
      <div className="flex items-center justify-between gap-3 px-4 pt-4 pb-2 shrink-0">
        <div className="min-w-0">
          <p className="font-display font-extrabold text-base leading-tight truncate">{title}</p>
          {hint && <p className="text-[11px] text-white/70 mt-0.5 truncate">{hint}</p>}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="w-10 h-10 rounded-full bg-white/15 flex items-center justify-center shrink-0"
          aria-label="Fermer l’appareil photo"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      <div className="relative flex-1 min-h-0 bg-black overflow-hidden">
        {shot ? (
          <img src={shot} alt="Photo prise" className="absolute inset-0 w-full h-full object-contain" />
        ) : (
          <>
            <video
              ref={videoRef}
              className={`absolute inset-0 w-full h-full object-cover ${facing === 'user' ? '-scale-x-100' : ''}`}
              playsInline
              muted
              autoPlay
            />
            {ready && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <div
                  className={
                    facing === 'user'
                      ? 'w-56 h-56 rounded-full border-2 border-white/80 shadow-[0_0_0_999px_rgba(0,0,0,0.28)]'
                      : 'w-[84%] h-[48%] rounded-2xl border-2 border-white/80 shadow-[0_0_0_999px_rgba(0,0,0,0.28)]'
                  }
                />
              </div>
            )}
            {!ready && !error && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/80">
                <RefreshCw className="w-7 h-7 animate-spin" />
                <span className="text-xs font-semibold">Ouverture de l’appareil photo…</span>
              </div>
            )}
          </>
        )}

        {error && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center bg-black">
            <Camera className="w-9 h-9 text-white/70" />
            <p className="text-sm font-semibold">{error}</p>
            <p className="text-xs text-white/70 leading-relaxed">
              Utilise l’appareil photo du téléphone ou choisis une photo déjà enregistrée.
            </p>
            <div className="w-full max-w-xs flex flex-col gap-2 mt-2">
              <button type="button" onClick={() => setAttempt((a) => a + 1)} className="w-full bg-white text-ink font-bold text-sm py-3 rounded-full">
                Réessayer
              </button>
              <button type="button" onClick={onFallback} className="w-full bg-brand text-white font-bold text-sm py-3 rounded-full">
                Ouvrir l’appareil photo du téléphone
              </button>
              <button type="button" onClick={onGallery} className="w-full bg-white/15 text-white font-bold text-sm py-3 rounded-full">
                Choisir dans la galerie
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="shrink-0 px-5 pt-4 pb-7 flex items-center justify-center gap-4">
        {shot ? (
          <>
            <button
              type="button"
              onClick={retake}
              className="flex-1 max-w-[180px] inline-flex items-center justify-center gap-2 bg-white/15 text-white font-bold text-sm py-3.5 rounded-full"
            >
              <RefreshCw className="w-4 h-4" /> Reprendre
            </button>
            <button
              type="button"
              onClick={confirm}
              className="flex-1 max-w-[220px] inline-flex items-center justify-center gap-2 bg-brand text-white font-bold text-sm py-3.5 rounded-full shadow-lg"
            >
              <Check className="w-4 h-4" /> Utiliser cette photo
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={shoot}
            disabled={!ready}
            className="w-[84px] h-[84px] rounded-full border-4 border-white flex items-center justify-center disabled:opacity-30 active:scale-95 transition"
            aria-label="Prendre la photo"
          >
            <span className="w-[64px] h-[64px] rounded-full bg-white" />
          </button>
        )}
      </div>
    </div>
  );
}

export default function PhotoPicker({
  facing = 'environment',
  title = 'Ajouter une photo',
  hint,
  onPhoto,
  children,
}: {
  /** 'user' = caméra avant (visage, profil), 'environment' = caméra arrière (documents, moto). */
  facing?: PhotoFacing;
  title?: string;
  hint?: string;
  /** Reçoit la photo choisie (fichier image). */
  onPhoto: (file: File) => void;
  /** Variante bouton personnalisé : children(open) ouvre le choix caméra / galerie. */
  children?: (open: () => void) => ReactNode;
}) {
  const [sheet, setSheet] = useState(false);
  const [camera, setCamera] = useState(false);
  const galleryRef = useRef<HTMLInputElement | null>(null);
  const captureRef = useRef<HTMLInputElement | null>(null);

  const deliver = (file: File | null | undefined) => {
    if (!file) return;
    setSheet(false);
    onPhoto(file);
  };

  const openGallery = () => {
    setSheet(false);
    setCamera(false);
    galleryRef.current?.click();
  };

  const triggerNativeCamera = () => {
    try {
      captureRef.current?.click();
    } catch {
      /* le bouton « Ouvrir l’appareil photo du téléphone » reste disponible */
    }
  };

  // Ouvre l’appareil photo du téléphone SANS fermer l’écran au préalable :
  // l’appel reste ainsi dans le geste de l’utilisateur et n’est pas bloqué.
  const openNativeCamera = () => {
    setSheet(false);
    triggerNativeCamera();
  };

  const openCamera = () => {
    setSheet(false);
    let canUseApi = false;
    try {
      canUseApi = typeof navigator !== 'undefined' && !!navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function';
    } catch {
      canUseApi = false;
    }
    if (canUseApi) setCamera(true);
    else triggerNativeCamera();
  };

  return (
    <>
      {children ? (
        children(() => setSheet(true))
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={openCamera}
            className="flex-1 min-w-[120px] inline-flex items-center justify-center gap-1.5 bg-brand hover:bg-brand-dark text-white font-bold text-[13px] px-3 py-3 rounded-full transition shadow-sm active:scale-[0.99]"
          >
            <Camera className="w-4 h-4 shrink-0" /> Prendre une photo
          </button>
          <button
            type="button"
            onClick={openGallery}
            className="flex-1 min-w-[120px] inline-flex items-center justify-center gap-1.5 bg-white border border-neutral-300 text-ink font-bold text-[13px] px-3 py-3 rounded-full transition active:scale-[0.99]"
          >
            <ImageIcon className="w-4 h-4 shrink-0 text-brand" /> Galerie
          </button>
        </div>
      )}

      {sheet && (
        <div
          className="fixed inset-0 z-[990] flex items-end sm:items-center justify-center bg-black/55"
          onClick={() => setSheet(false)}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="w-full max-w-md bg-white rounded-t-3xl sm:rounded-3xl p-4 pb-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mx-auto w-10 h-1.5 rounded-full bg-neutral-200 mb-3" />
            <p className="font-display font-extrabold text-ink text-lg leading-tight">{title}</p>
            {hint && <p className="text-xs text-neutral-500 mt-0.5">{hint}</p>}
            <div className="mt-4 space-y-2">
              <button
                type="button"
                onClick={openCamera}
                className="w-full flex items-center gap-3 bg-brand text-white rounded-2xl px-4 py-3.5 font-bold text-sm text-left"
              >
                <span className="w-10 h-10 rounded-full bg-white/20 flex items-center justify-center shrink-0">
                  <Camera className="w-5 h-5" />
                </span>
                <span className="flex-1">Prendre une photo</span>
                <ChevronRight className="w-5 h-5 opacity-80 shrink-0" />
              </button>
              <button
                type="button"
                onClick={openGallery}
                className="w-full flex items-center gap-3 bg-canvas border border-neutral-200 text-ink rounded-2xl px-4 py-3.5 font-bold text-sm text-left"
              >
                <span className="w-10 h-10 rounded-full bg-peach border border-peach-border flex items-center justify-center shrink-0">
                  <ImageIcon className="w-5 h-5 text-brand" />
                </span>
                <span className="flex-1">Choisir dans la galerie</span>
                <ChevronRight className="w-5 h-5 text-neutral-400 shrink-0" />
              </button>
            </div>
            <button type="button" onClick={() => setSheet(false)} className="w-full mt-3 py-3 rounded-full text-sm font-bold text-neutral-500">
              Annuler
            </button>
          </div>
        </div>
      )}

      {camera && (
        <CameraCapture
          facing={facing}
          title={title}
          hint={hint}
          onUnavailable={openNativeCamera}
          onCapture={(file) => { setCamera(false); onPhoto(file); }}
          onClose={() => setCamera(false)}
          onFallback={openNativeCamera}
          onGallery={openGallery}
        />
      )}

      <input
        ref={galleryRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => { const f = e.target.files?.[0] ?? null; e.target.value = ''; deliver(f); }}
      />
      <input
        ref={captureRef}
        type="file"
        accept="image/*"
        capture={facing}
        className="hidden"
        onChange={(e) => { const f = e.target.files?.[0] ?? null; e.target.value = ''; if (f) setCamera(false); deliver(f); }}
      />
    </>
  );
}

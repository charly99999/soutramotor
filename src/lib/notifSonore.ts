// ─── Sonnerie de course SOUTRAMOTOR ────────────────────────────────────────
// Objectif : quand une course arrive, le téléphone SONNE comme Yango / inDrive,
// c'est-à-dire fort et en boucle, jusqu'à ce que le livreur accepte, refuse,
// ou que l'offre expire.
//
// Deux causes rendaient l'ancien bip inaudible :
//   1. un seul bip de 0,2 s à faible volume — impossible à entendre sur une moto ;
//   2. un AudioContext créé dans une tâche de fond : Chrome le démarre en pause,
//      donc silence total. Ici le contexte est créé puis réveillé dès le premier
//      toucher de l'écran (une seule fois), et réveillé à chaque sonnerie.
//
// Aucune dépendance, aucun fichier audio : tout est généré par le téléphone,
// donc ça fonctionne aussi sans internet.

type AnyWindow = Window & {
  webkitAudioContext?: typeof AudioContext;
};

let ctx: AudioContext | null = null;
let timerSonnerie: number | null = null;
let timerVibration: number | null = null;
let wakeLock: { release: () => Promise<void> } | null = null;
let reveilInstalle = false;

/** Crée (ou réveille) le moteur audio. À appeler sur un toucher de l'écran. */
export function reveillerAudio(): void {
  try {
    if (!ctx) {
      const Ctx = window.AudioContext || (window as AnyWindow).webkitAudioContext;
      if (!Ctx) return;
      ctx = new Ctx();
    }
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
  } catch {
    /* audio indisponible : la vibration et l'écran prennent le relais */
  }
}

/** Installe le réveil audio au premier toucher (à appeler une fois au démarrage). */
export function installerReveilAudio(): void {
  if (reveilInstalle) return;
  reveilInstalle = true;
  const reveil = () => reveillerAudio();
  window.addEventListener('pointerdown', reveil, { passive: true });
  window.addEventListener('touchstart', reveil, { passive: true });
  window.addEventListener('keydown', reveil);
}

/** Un coup de sonnerie : trois « sonnettes » montantes, bien audibles. */
function coupDeSonnerie(): void {
  if (!ctx) return;
  const now = ctx.currentTime;
  const motif = [
    { t: 0, f: 1046 },
    { t: 0.22, f: 1318 },
    { t: 0.44, f: 1046 },
    { t: 0.66, f: 1568 },
  ];
  for (const note of motif) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.setValueAtTime(note.f, now + note.t);
    gain.gain.setValueAtTime(0.0001, now + note.t);
    gain.gain.exponentialRampToValueAtTime(0.5, now + note.t + 0.015);
    gain.gain.setValueAtTime(0.5, now + note.t + 0.16);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + note.t + 0.2);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now + note.t);
    osc.stop(now + note.t + 0.22);
  }
}

/** Démarre la sonnerie en boucle (sans effet si elle tourne déjà). */
export function demarrerSonnerieOffre(): void {
  reveillerAudio();
  try {
    navigator.vibrate?.([600, 250, 600, 250, 600]);
  } catch {
    /* vibration non supportée */
  }
  if (timerVibration === null) {
    timerVibration = window.setInterval(() => {
      try {
        navigator.vibrate?.([600, 250, 600, 250, 600]);
      } catch {
        /* ignoré */
      }
    }, 2000);
  }
  // Garde l'écran allumé : sans ça le téléphone se verrouille et le livreur
  // ne voit plus l'offre.
  const nav = navigator as Navigator & {
    wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
  };
  if (!wakeLock && nav.wakeLock) {
    void nav.wakeLock
      .request('screen')
      .then((lock) => {
        wakeLock = lock;
      })
      .catch(() => undefined);
  }
  if (timerSonnerie !== null) return;
  const boucle = () => {
    coupDeSonnerie();
  };
  boucle();
  timerSonnerie = window.setInterval(boucle, 2000);
}

/** Arrête tout : sonnerie, vibration, écran maintenu allumé. */
export function arreterSonnerieOffre(): void {
  if (timerSonnerie !== null) {
    window.clearInterval(timerSonnerie);
    timerSonnerie = null;
  }
  if (timerVibration !== null) {
    window.clearInterval(timerVibration);
    timerVibration = null;
  }
  try {
    navigator.vibrate?.(0);
  } catch {
    /* ignoré */
  }
  if (wakeLock) {
    void wakeLock.release().catch(() => undefined);
    wakeLock = null;
  }
}

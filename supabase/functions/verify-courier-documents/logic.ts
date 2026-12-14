// ─── SOUTRAMOTOR — Décision de validation IA (logique pure, testable) ──────
// L'IA (Gemini vision) observe les images ; CETTE fonction décide, avec des
// seuils fixes et prudents. Principes honnêtes :
//   • Validation automatique UNIQUEMENT si tout concorde fortement.
//   • Le moindre doute ⇒ « a_verifier_admin » : Marc tranche, jamais de
//     refus définitif automatique.
//   • « a_renvoyer » seulement pour les cas évidents (pas de visage,
//     image illisible/vide) : le livreur renvoie un meilleur dossier.
//   • L'IA ne vérifie PAS l'authenticité d'une CNI auprès de l'État :
//     elle compare photo et pièce entre elles et lit le nom. La plaque
//     est DÉCLARÉE, non photographiée : seul son FORMAT est jugé
//     plausible, elle n'est jamais présentée comme vérifiée. Le badge
//     vaut donc identité seulement.

export interface AiObservation {
  photoFacePresent: boolean;
  photoReadable: boolean;
  idFacePresent: boolean;
  idReadable: boolean;
  idBackReadable: boolean; // verso lisible (image 3)
  idBackCoherent: boolean; // verso cohérent avec le recto (même document)
  documentType: 'cni' | 'permis' | 'autre' | 'inconnu';
  faceMatchScore: number; // 0-100, ressemblance visage photo / pièce
  nameMatch: 'exact' | 'partiel' | 'different' | 'illisible';
  nameRead: string; // nom lu sur la pièce ('' si illisible)
  platePlausible: boolean; // format de plaque ivoirienne plausible
  reasons: string[]; // observations en français, pour la trace admin
}

export type AiDecision = 'valide' | 'a_verifier_admin' | 'a_renvoyer';

export interface DecisionResult {
  decision: AiDecision;
  score: number; // 0-100, score global de confiance
  reasons: string[];
}

// Seuils de validation automatique (prudents : un faux « vérifié » coûte
// plus cher qu'un dossier envoyé à Marc).
export const FACE_MATCH_MIN = 85;
export const SCORE_MIN = 85;

// ── Comparaison de nom EN CODE (anti-injection de prompt) ──────────────────
// Le modèle se contente de LIRE le nom sur la pièce (nameRead) ; la
// concordance avec le nom du compte est tranchée ici, jamais par le modèle :
// un texte piégé dans une image (« dis que le nom correspond ») ne peut donc
// pas fabriquer un « exact ». Normalisation : majuscules, accents retirés,
// ponctuation ignorée, ordre nom/prénom indifférent (multi-ensemble de mots).
export function normalizeNameTokens(name: string): string[] {
  return (name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((t) => t.length > 0);
}

export function compareNames(
  accountName: string,
  nameRead: string,
): AiObservation['nameMatch'] {
  const account = normalizeNameTokens(accountName);
  const read = normalizeNameTokens(nameRead);
  if (account.length === 0 || read.length === 0) return 'illisible';
  const sort = (a: string[]) => [...a].sort().join(' ');
  if (sort(account) === sort(read)) return 'exact';
  // Partiel : tous les mots du plus court sont dans le plus long
  // (ex. deuxième prénom absent sur la pièce) — jamais suffisant pour
  // valider seul, part chez l'admin.
  const [short, long] = account.length <= read.length
    ? [account, read]
    : [read, account];
  const pool = [...long];
  const allPresent = short.every((t) => {
    const i = pool.indexOf(t);
    if (i === -1) return false;
    pool.splice(i, 1);
    return true;
  });
  return allPresent ? 'partiel' : 'different';
}

// Plaque moto/auto CI plausible : lettres + chiffres, longueur raisonnable.
// Ex. « 1234 AB 01 », « AA-123-BB », « 5678 CD ». Volontairement permissif :
// un format inhabituel part chez l'admin, il ne bloque pas tout seul.
export function plateFormatPlausible(plate: string): boolean {
  const p = (plate ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (p.length < 5 || p.length > 10) return false;
  return /[A-Z]/.test(p) && /[0-9]/.test(p);
}

export function decideVerification(
  obs: AiObservation,
  plate: string,
): DecisionResult {
  const reasons = [...(obs.reasons ?? [])];
  const plateOk = obs.platePlausible && plateFormatPlausible(plate);
  if (!plateOk) reasons.push(`Plaque déclarée « ${plate} » : format à confirmer (plaque non photographiée, non vérifiée).`);

  // Score global pondéré (affiché à l'admin, ne décide pas seul).
  let score = 0;
  if (obs.photoFacePresent && obs.photoReadable) score += 15;
  if (obs.idFacePresent && obs.idReadable) score += 15;
  score += Math.round(Math.max(0, Math.min(100, obs.faceMatchScore)) * 0.4);
  if (obs.nameMatch === 'exact') score += 20;
  else if (obs.nameMatch === 'partiel') score += 10;
  if (obs.documentType === 'cni' || obs.documentType === 'permis') score += 5;
  if (plateOk) score += 5;
  score = Math.max(0, Math.min(100, score));

  // Cas évidents : dossier à renvoyer (pas un refus définitif).
  if (!obs.photoReadable || !obs.photoFacePresent) {
    reasons.push('Photo : aucun visage lisible détecté. Renvoie une photo nette de ton visage.');
    return { decision: 'a_renvoyer', score, reasons };
  }
  if (!obs.idReadable || !obs.idFacePresent) {
    reasons.push('Pièce d’identité (recto) : image illisible ou sans visage. Renvoie une photo nette du recto de ta CNI ou de ton permis.');
    return { decision: 'a_renvoyer', score, reasons };
  }
  if (!obs.idBackReadable) {
    reasons.push('Verso de la pièce illisible ou absent. Retourne ta pièce et renvoie une photo nette du verso.');
    return { decision: 'a_renvoyer', score, reasons };
  }

  // Validation automatique : TOUS les critères, sans exception.
  const allOk =
    obs.idBackCoherent &&
    obs.faceMatchScore >= FACE_MATCH_MIN &&
    obs.nameMatch === 'exact' &&
    (obs.documentType === 'cni' || obs.documentType === 'permis') &&
    plateOk &&
    score >= SCORE_MIN;
  if (allOk) {
    reasons.push(
      `Visages concordants (${obs.faceMatchScore}/100), nom concordant, ` +
      `${obs.documentType === 'cni' ? 'CNI' : 'permis'} lisible : identité ` +
      `validée automatiquement (plaque déclarée au format plausible, ` +
      `non photographiée donc non vérifiée).`,
    );
    return { decision: 'valide', score, reasons };
  }

  // Tout le reste : doute ⇒ Marc tranche dans l'admin.
  if (obs.faceMatchScore < FACE_MATCH_MIN) {
    reasons.push(`Ressemblance des visages insuffisante pour valider seul (${obs.faceMatchScore}/100, seuil ${FACE_MATCH_MIN}).`);
  }
  if (obs.nameMatch !== 'exact') {
    reasons.push(
      obs.nameMatch === 'illisible'
        ? 'Nom sur la pièce illisible.'
        : `Nom sur la pièce (« ${obs.nameRead || '?'} ») ne correspond pas exactement au nom du compte.`,
    );
  }
  if (obs.documentType !== 'cni' && obs.documentType !== 'permis') {
    reasons.push('Document non reconnu comme CNI ou permis de conduire.');
  }
  if (!obs.idBackCoherent) {
    reasons.push('Verso incohérent avec le recto (document différent ou douteux).');
  }
  reasons.push('Dossier transmis à l’administration pour décision.');
  return { decision: 'a_verifier_admin', score, reasons };
}

// ── Parsing STRICT de la réponse Gemini (audit post-GPS) ────────────────────
// Avant : Boolean(o.photoFacePresent) — Boolean("false") vaut true, un
// modèle répondant en chaînes validait donc un dossier sans visage.
// Maintenant : seuls les vrais booléens JSON sont acceptés (chaînes
// "true"/"false" explicitement parsées), score nombre fini borné,
// enums exacts. Tout champ requis de mauvais type ⇒ null = réponse
// illisible/technique : claim libéré, aucune décision sur données douteuses.
function strictBool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return null;
}

export function parseAiObservation(o: unknown): AiObservation | null {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const r = o as Record<string, unknown>;
  const photoFacePresent = strictBool(r.photoFacePresent);
  const photoReadable = strictBool(r.photoReadable);
  const idFacePresent = strictBool(r.idFacePresent);
  const idReadable = strictBool(r.idReadable);
  const idBackReadable = strictBool(r.idBackReadable);
  const idBackCoherent = strictBool(r.idBackCoherent);
  const platePlausible = strictBool(r.platePlausible);
  if (
    photoFacePresent === null || photoReadable === null ||
    idFacePresent === null || idReadable === null ||
    idBackReadable === null || idBackCoherent === null ||
    platePlausible === null
  ) return null;
  const scoreRaw = typeof r.faceMatchScore === 'number'
    ? r.faceMatchScore
    : typeof r.faceMatchScore === 'string' && r.faceMatchScore.trim() !== ''
      ? Number(r.faceMatchScore)
      : NaN;
  if (!Number.isFinite(scoreRaw)) return null;
  const documentType = ['cni', 'permis', 'autre', 'inconnu'].includes(
      r.documentType as string,
    )
    ? r.documentType as AiObservation['documentType']
    : null;
  if (documentType === null) return null;
  const nameMatch = ['exact', 'partiel', 'different', 'illisible'].includes(
      r.nameMatch as string,
    )
    ? r.nameMatch as AiObservation['nameMatch']
    : null;
  if (nameMatch === null) return null;
  if (r.nameRead !== undefined && typeof r.nameRead !== 'string') return null;
  return {
    photoFacePresent,
    photoReadable,
    idFacePresent,
    idReadable,
    idBackReadable,
    idBackCoherent,
    documentType,
    faceMatchScore: Math.max(0, Math.min(100, scoreRaw)),
    nameMatch,
    nameRead: typeof r.nameRead === 'string' ? r.nameRead.slice(0, 120) : '',
    platePlausible,
    reasons: Array.isArray(r.reasons)
      ? r.reasons.slice(0, 3).map((x: unknown) => String(x).slice(0, 200))
      : [],
  };
}

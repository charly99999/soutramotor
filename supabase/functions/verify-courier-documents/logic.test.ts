// Tests logique de décision IA (mocks d'observations Gemini).
// Lancer : deno test supabase/functions/verify-courier-documents/logic.test.ts
import { compareNames, decideVerification, plateFormatPlausible, type AiObservation } from './logic.ts';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}
const parfait: AiObservation = {
  photoFacePresent: true, photoReadable: true,
  idFacePresent: true, idReadable: true,
  idBackReadable: true, idBackCoherent: true,
  documentType: 'cni', faceMatchScore: 96,
  nameMatch: 'exact', nameRead: 'KONAN MARC', platePlausible: true,
  reasons: [],
};

Deno.test('dossier parfait ⇒ valide automatique', () => {
  const r = decideVerification(parfait, '1234 AB 01');
  assert(r.decision === 'valide', r.decision);
  assert(r.score >= 85, String(r.score));
});
Deno.test('visages différents (40) ⇒ admin, jamais refus auto', () => {
  const r = decideVerification({ ...parfait, faceMatchScore: 40 }, '1234 AB 01');
  assert(r.decision === 'a_verifier_admin', r.decision);
});
Deno.test('nom différent ⇒ admin', () => {
  const r = decideVerification(
    { ...parfait, nameMatch: 'different', nameRead: 'AUTRE PERSONNE' }, '1234 AB 01');
  assert(r.decision === 'a_verifier_admin', r.decision);
});
Deno.test('nom partiel ⇒ admin (prudence)', () => {
  const r = decideVerification({ ...parfait, nameMatch: 'partiel' }, '1234 AB 01');
  assert(r.decision === 'a_verifier_admin', r.decision);
});
Deno.test('pas de visage photo ⇒ a_renvoyer', () => {
  const r = decideVerification({ ...parfait, photoFacePresent: false }, '1234 AB 01');
  assert(r.decision === 'a_renvoyer', r.decision);
});
Deno.test('pièce illisible ⇒ a_renvoyer', () => {
  const r = decideVerification({ ...parfait, idReadable: false }, '1234 AB 01');
  assert(r.decision === 'a_renvoyer', r.decision);
});
Deno.test('document autre (carte quelconque) ⇒ admin', () => {
  const r = decideVerification({ ...parfait, documentType: 'autre' }, '1234 AB 01');
  assert(r.decision === 'a_verifier_admin', r.decision);
});
Deno.test('plaque implausible ⇒ admin même si tout le reste parfait', () => {
  const r = decideVerification({ ...parfait, platePlausible: false }, '???');
  assert(r.decision === 'a_verifier_admin', r.decision);
});
Deno.test('seuil visage : 84 admin, 85+nom exact+score peut valider', () => {
  assert(decideVerification({ ...parfait, faceMatchScore: 84 }, '1234 AB 01')
    .decision === 'a_verifier_admin', '84');
  assert(decideVerification({ ...parfait, faceMatchScore: 92 }, '1234 AB 01')
    .decision === 'valide', '92');
});
Deno.test('formats plaque', () => {
  assert(plateFormatPlausible('1234 AB 01'), 'ci1');
  assert(plateFormatPlausible('AA-123-BB'), 'ci2');
  assert(!plateFormatPlausible('ABC'), 'court');
  assert(!plateFormatPlausible('123456'), 'sans lettre');
  assert(!plateFormatPlausible(''), 'vide');
});

Deno.test('verso illisible ⇒ a_renvoyer', () => {
  const r = decideVerification({ ...parfait, idBackReadable: false }, '1234 AB 01');
  assert(r.decision === 'a_renvoyer', r.decision);
});
Deno.test('verso incohérent ⇒ admin, jamais valide auto', () => {
  const r = decideVerification({ ...parfait, idBackCoherent: false }, '1234 AB 01');
  assert(r.decision === 'a_verifier_admin', r.decision);
});

Deno.test('nom comparé en code : accents/ordre indifférents, injection sans effet', () => {
  assert(compareNames('Konan Marc', 'MARC KONAN') === 'exact', 'ordre');
  assert(compareNames('Aïcha Traoré', 'TRAORE AICHA') === 'exact', 'accents');
  assert(compareNames('Konan Marc Arnaud', 'KONAN MARC') === 'partiel', 'partiel');
  assert(compareNames('Konan Marc', 'AUTRE PERSONNE') === 'different', 'different');
  assert(compareNames('Konan Marc', '') === 'illisible', 'vide');
  assert(compareNames('', 'KONAN MARC') === 'illisible', 'compte vide');
});

Deno.test('plaque honnête : format seulement, jamais « vérifiée »', () => {
  const r = decideVerification(parfait, '1234 AB 01');
  const text = r.reasons.join(' ');
  assert(text.includes('non photographiée'), text);
  assert(!/plaque (?:plausible|vérifiée) : validé/.test(text), text);
});

import { parseAiObservation } from './logic.ts';
Deno.test('parsing strict : Boolean("false") ne valide plus rien', () => {
  const base = { ...parfait, reasons: [] };
  assert(parseAiObservation(base)?.photoFacePresent === true, 'booléen vrai');
  assert(parseAiObservation({ ...base, photoFacePresent: 'false' })
    ?.photoFacePresent === false, 'chaîne false parsée false');
  assert(parseAiObservation({ ...base, photoFacePresent: 'oui' }) === null,
    'type invalide = réponse illisible');
  assert(parseAiObservation({ ...base, faceMatchScore: 'abc' }) === null,
    'score non numérique rejeté');
  assert(parseAiObservation({ ...base, documentType: 'passeport' }) === null,
    'enum inconnu rejeté');
  assert(parseAiObservation(null) === null, 'null rejeté');
});

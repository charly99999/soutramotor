// ─── SOUTRAMOTOR — Edge Function « verify-courier-documents » ──────────────
// Validation AUTOMATIQUE du dossier livreur par IA (Marc, 14 déc. 2026).
//
// Flux : le livreur connecté appelle cette fonction après l'envoi de son
// dossier (photo visage + pièce CNI/permis + plaque). La fonction :
//   1. identifie le livreur par son JWT (aucun id client accepté) ;
//   2. lit SON dossier en base (service_role, images jamais publiques) ;
//   3. envoie photo + pièce à Gemini vision (clé GEMINI_API_KEY en secret
//      Supabase — jamais dans le code ni dans l'app) ;
//   4. décide avec des seuils prudents (logic.ts) et enregistre la décision
//      + trace via la RPC ai_record_verification (serveur uniquement).
//
// Décisions : « valide » (badge automatique) / « a_verifier_admin »
// (doute : Marc tranche, jamais de refus définitif auto) / « a_renvoyer »
// (cas évidents : pas de visage, illisible — le livreur renvoie mieux).
// Sans clé Gemini ou en cas d'erreur/quota : repli honnête
// « a_verifier_admin » avec la raison écrite — jamais de validation aveugle.
//
// Limite honnête : l'IA compare les images entre elles et lit le nom ;
// elle ne peut pas vérifier l'authenticité d'une CNI auprès de l'État.
// Marc peut toujours révoquer/suspendre dans l'admin.
//
// Secrets requis : GEMINI_API_KEY (gratuit sur aistudio.google.com/apikey),
// optionnel GEMINI_MODEL (défaut gemini-2.5-flash).
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { decideVerification, type AiObservation } from './logic.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const MAX_ATTEMPTS_24H = 5; // protège le quota gratuit Gemini
const MAX_IMAGE_BYTES = 4_000_000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// Image stockée en data URL (format actuel de l'app) ou URL https du
// projet Supabase uniquement (anti-SSRF : aucune URL arbitraire fetchée).
async function imageToInline(
  value: string,
  supabaseUrl: string,
): Promise<{ mimeType: string; data: string } | null> {
  if (!value) return null;
  const m = value.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (m) {
    if (m[2].length > MAX_IMAGE_BYTES * 1.4) return null;
    return { mimeType: m[1], data: m[2] };
  }
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.origin !== new URL(supabaseUrl).origin) return null;
    const res = await fetch(u);
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) return null;
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) {
      bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    }
    return {
      mimeType: res.headers.get('content-type') ?? 'image/jpeg',
      data: btoa(bin),
    };
  } catch {
    return null;
  }
}

const PROMPT = (name: string, plate: string) => `
Tu contrôles le dossier d'un livreur moto en Côte d'Ivoire pour SOUTRAMOTOR.
Image 1 : photo du visage du livreur. Image 2 : RECTO de sa pièce
 d'identité (CNI ivoirienne ou permis de conduire). Image 3 : VERSO
de la même pièce.
Nom déclaré sur le compte : « ${name} ». Plaque déclarée : « ${plate} ».

Réponds UNIQUEMENT en JSON avec exactement ces champs :
{
  "photoFacePresent": boolean,   // un visage humain visible sur l'image 1
  "photoReadable": boolean,      // image 1 nette, pas floue/noire/vide
  "idFacePresent": boolean,      // photo d'identité avec visage sur l'image 2
  "idReadable": boolean,         // recto lisible (texte et visage)
  "idBackReadable": boolean,     // verso lisible (image 3 nette, texte visible)
  "idBackCoherent": boolean,     // verso cohérent avec le recto : même type de document, éléments compatibles (numéro, mentions) ; doute = false
  "documentType": "cni" | "permis" | "autre" | "inconnu",
  "faceMatchScore": number,      // 0-100 : probabilité que les deux visages soient la même personne. Sois prudent : en cas de doute, note bas.
  "nameMatch": "exact" | "partiel" | "different" | "illisible", // nom lu sur la pièce vs nom du compte (ordre nom/prénom indifférent, accents indifférents)
  "nameRead": string,            // nom complet lu sur la pièce, "" si illisible
  "platePlausible": boolean,     // la plaque déclarée a un format ivoirien plausible
  "reasons": string[]            // 1 à 3 observations courtes en français
}
Ne devine jamais : ce que tu ne vois pas clairement est "illisible"/false,
et un doute sur les visages donne un score bas.`;

async function askGemini(
  apiKey: string,
  model: string,
  name: string,
  plate: string,
  photo: { mimeType: string; data: string },
  idCard: { mimeType: string; data: string },
  idCardBack: { mimeType: string; data: string },
): Promise<AiObservation> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: PROMPT(name, plate) },
            { inlineData: photo },
            { inlineData: idCard },
            { inlineData: idCardBack },
          ],
        }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0 },
      }),
    },
  );
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
  const body = await res.json();
  const text = body?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('Gemini : réponse vide');
  const o = JSON.parse(text);
  return {
    photoFacePresent: Boolean(o.photoFacePresent),
    photoReadable: Boolean(o.photoReadable),
    idFacePresent: Boolean(o.idFacePresent),
    idReadable: Boolean(o.idReadable),
    idBackReadable: Boolean(o.idBackReadable),
    idBackCoherent: Boolean(o.idBackCoherent),
    documentType: ['cni', 'permis', 'autre', 'inconnu'].includes(o.documentType)
      ? o.documentType : 'inconnu',
    faceMatchScore: Math.max(0, Math.min(100, Number(o.faceMatchScore) || 0)),
    nameMatch: ['exact', 'partiel', 'different', 'illisible'].includes(o.nameMatch)
      ? o.nameMatch : 'illisible',
    nameRead: String(o.nameRead ?? '').slice(0, 120),
    platePlausible: Boolean(o.platePlausible),
    reasons: Array.isArray(o.reasons)
      ? o.reasons.slice(0, 3).map((r: unknown) => String(r).slice(0, 200))
      : [],
  };
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Méthode non autorisée.' }, 405);

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceKey) {
      return json({ error: 'Configuration serveur incomplète.' }, 500);
    }
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!token) return json({ error: 'Connexion requise.' }, 401);

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false },
    });
    const { data: userData, error: userErr } = await admin.auth.getUser(token);
    const uid = userData?.user?.id;
    if (userErr || !uid) return json({ error: 'Session invalide.' }, 401);

    const { data: courier } = await admin.from('couriers')
      .select('id, plate, photo_url, id_card_url, id_card_back_url, verified, suspended, verification_status, verification_method')
      .eq('id', uid).maybeSingle();
    if (!courier) return json({ error: 'Profil livreur introuvable.' }, 404);
    if (courier.suspended) {
      return json({ decision: 'a_verifier_admin', message: 'Compte suspendu : contacte l’administration.' });
    }
    if (courier.verified) {
      return json({ decision: 'valide', message: 'Dossier déjà validé.' });
    }
    if (!courier.photo_url || !courier.id_card_url || !courier.id_card_back_url || !courier.plate) {
      return json({
        decision: 'a_renvoyer',
        message: 'Dossier incomplet : photo, pièce d’identité recto ET verso et plaque sont obligatoires.',
      });
    }

    const { data: attempts } = await admin.rpc('ai_verification_attempts_today', {
      p_courier: uid,
    });
    if (typeof attempts === 'number' && attempts >= MAX_ATTEMPTS_24H) {
      return json({
        decision: 'a_verifier_admin',
        message: 'Vérification automatique déjà tentée plusieurs fois aujourd’hui : ton dossier part en vérification par l’administration.',
      });
    }

    const { data: profile } = await admin.from('profiles')
      .select('name').eq('id', uid).maybeSingle();
    const name = profile?.name ?? '';

    // Repli honnête : pas de clé ou IA indisponible ⇒ admin, jamais aveugle.
    const recordFallback = async (reason: string) => {
      await admin.rpc('ai_record_verification', {
        p_courier: uid, p_decision: 'a_verifier_admin', p_score: null,
        p_reasons: reason, p_details: { fallback: true },
      });
      return json({
        decision: 'a_verifier_admin',
        message: 'Vérification automatique indisponible pour le moment : ton dossier est transmis à l’administration SOUTRAMOTOR.',
      });
    };

    const apiKey = Deno.env.get('GEMINI_API_KEY');
    if (!apiKey) {
      return await recordFallback(
        'Vérification automatique non configurée (clé Gemini absente) : dossier à vérifier par l’administration.',
      );
    }
    const photo = await imageToInline(courier.photo_url, supabaseUrl);
    const idCard = await imageToInline(courier.id_card_url, supabaseUrl);
    const idCardBack = await imageToInline(courier.id_card_back_url, supabaseUrl);
    if (!photo || !idCard || !idCardBack) {
      await admin.rpc('ai_record_verification', {
        p_courier: uid, p_decision: 'a_renvoyer', p_score: 0,
        p_reasons: 'Image illisible ou format non accepté : renvoie une photo nette (JPG/PNG).',
        p_details: { unreadable_image: true },
      });
      return json({
        decision: 'a_renvoyer',
        message: 'Tes images sont illisibles : renvoie une photo nette de ton visage et de ta pièce recto et verso.',
      });
    }

    let obs: AiObservation;
    try {
      obs = await askGemini(
        apiKey, Deno.env.get('GEMINI_MODEL') ?? 'gemini-2.5-flash',
        name, courier.plate, photo, idCard, idCardBack,
      );
    } catch (e) {
      return await recordFallback(
        `Vérification automatique en échec (${e instanceof Error ? e.message : 'erreur'}) : dossier à vérifier par l’administration.`,
      );
    }

    const result = decideVerification(obs, courier.plate);
    const { error: rpcErr } = await admin.rpc('ai_record_verification', {
      p_courier: uid,
      p_decision: result.decision,
      p_score: result.score,
      p_reasons: result.reasons.join(' '),
      p_details: { ...obs, plate: courier.plate },
    });
    if (rpcErr) return json({ error: 'Enregistrement de la vérification impossible.' }, 500);

    const messages = {
      valide: '✅ Dossier validé automatiquement : tu peux maintenant payer ton abonnement et travailler.',
      a_verifier_admin: 'Ton dossier est en cours de vérification par l’administration SOUTRAMOTOR. Tu pourras payer dès validation — aucun argent ne t’est demandé avant.',
      a_renvoyer: 'Tes documents ne sont pas lisibles : renvoie une photo nette de ton visage et de ta pièce d’identité recto et verso, puis relance la vérification.',
    } as const;
    return json({
      decision: result.decision,
      score: result.score,
      message: messages[result.decision],
    });
  } catch {
    return json({ error: 'Erreur serveur pendant la vérification.' }, 500);
  }
});

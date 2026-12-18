import { requireSupabase } from './supabase';

/**
 * Documents livreur (photo + CNIE recto/verso) : les images sont stockées
 * dans l'espace privé « courier-docs », jamais en base. La base ne reçoit
 * qu'un lien signé court, lisible par l'admin, le livreur et la vérification.
 * Les anciennes valeurs (data URL base64) restent lisibles telles quelles.
 */
export const COURIER_DOCS_BUCKET = 'courier-docs';

export type CourierDocKind = 'photo' | 'cnie-recto' | 'cnie-verso' | 'vehicule';

export function isStoredPath(value: string | null | undefined): boolean {
  return Boolean(value) && !/^(data:|https?:|blob:)/i.test(String(value));
}

function shortHash(input: string): string {
  let h = 5381;
  for (let i = 0; i < input.length; i += 1) {
    h = ((h << 5) + h + input.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

/**
 * Envoie une image (data URL) dans l'espace privé et renvoie le lien signé
 * à enregistrer en base. En cas d'échec, renvoie la valeur d'origine :
 * l'inscription n'est jamais bloquée par le stockage.
 */
export async function uploadCourierDocument(
  dataUrl: string | null | undefined,
  kind: CourierDocKind,
): Promise<string | null> {
  if (!dataUrl) return null;
  if (!dataUrl.startsWith('data:')) return dataUrl;
  try {
    const sb = requireSupabase();
    const { data: auth } = await sb.auth.getUser();
    const uid = auth?.user?.id;
    if (!uid) return dataUrl;
    const match = dataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return dataUrl;
    const mime = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
    const base64 = match[2];
    if (base64.length > 12_000_000) return dataUrl;
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    // Nom stable pour un contenu identique (évite une fausse « pièce
    // modifiée » quand le livreur renvoie le même dossier), mais différent
    // dès que l'image change : l'empreinte du dossier reste fiable.
    const path = uid + '/' + kind + '-' + shortHash(base64) + '.' + ext;
    const { error } = await sb.storage.from(COURIER_DOCS_BUCKET).upload(path, bytes, {
      contentType: mime,
      upsert: true,
      cacheControl: '3600',
    });
    if (error) return dataUrl;
    const { data: url, error: urlError } = await sb.rpc('soutra_doc_url', { p_path: path });
    if (urlError || typeof url !== 'string' || !url) return dataUrl;
    return url;
  } catch {
    return dataUrl;
  }
}

/** Transforme un ancien chemin de stockage en lien signé temporaire. */
export async function resolveDocumentUrl(value: string | null | undefined): Promise<string | null> {
  if (!value) return null;
  if (!isStoredPath(value)) return value;
  try {
    const sb = requireSupabase();
    const { data, error } = await sb.rpc('soutra_doc_url', { p_path: value });
    if (error || typeof data !== 'string' || !data) return null;
    return data;
  } catch {
    return null;
  }
}

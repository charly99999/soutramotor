// Entretien SOUTRAMOTOR : deplace les images restees en base (data URL) vers
// l'espace prive "courier-docs" : pieces livreur (photo, CNIE recto/verso,
// vehicule) et photo de preuve de livraison. La photo de colis (parcel_photo_url)
// est volontairement laissee telle quelle : sa regle en base n'accepte que ce format.
// Appel reserve : en-tete x-migrate-key = reglage docs_migrate_key. Idempotent.
// Aucun import externe : uniquement fetch vers l'API du projet.

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, x-migrate-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json' } });
}

function shortHash(input) {
  let h = 5381;
  for (let i = 0; i < input.length; i += 1) h = ((h << 5) + h + input.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

const COURIER_FIELDS = [
  ['photo_url', 'photo'],
  ['id_card_url', 'cnie-recto'],
  ['id_card_back_url', 'cnie-verso'],
  ['vehicle_photo_url', 'vehicule'],
];
const DELIVERY_FIELDS = [
  ['delivery_proof_url', 'preuve'],
];

async function migrateValue(base, authHeaders, val, folder, kind) {
  try {
    const match = val.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
    if (!match) return null;
    let mime = match[1].toLowerCase();
    if (mime === 'image/jpg') mime = 'image/jpeg';
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) return null;
    const b64 = match[2].replace(/\s+/g, '');
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    const path = folder + '/' + kind + '-' + shortHash(b64) + '.' + ext;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const encPath = path.split('/').map(encodeURIComponent).join('/');
    const up = await fetch(base + '/storage/v1/object/courier-docs/' + encPath, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': mime, 'x-upsert': 'true', 'cache-control': '3600' },
      body: bytes,
    });
    if (!up.ok) return null;
    const linkRes = await fetch(base + '/rest/v1/rpc/soutra_doc_url', {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_path: path }),
    });
    let link = null;
    try { link = await linkRes.json(); } catch { link = null; }
    if (!linkRes.ok || typeof link !== 'string' || !link) return null;
    return link;
  } catch {
    return null;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);

  const base = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/$/, '');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!base || !key) return json({ error: 'config' }, 500);
  const authHeaders = { apikey: key, Authorization: 'Bearer ' + key };

  const settingRes = await fetch(base + '/rest/v1/app_settings?key=eq.docs_migrate_key&select=value', { headers: authHeaders });
  const settings = await settingRes.json();
  const expected = Array.isArray(settings) && settings[0] && typeof settings[0].value === 'string' ? settings[0].value : '';
  const provided = req.headers.get('x-migrate-key') ?? '';
  if (!expected || provided.length < 16 || provided !== expected) return json({ error: 'forbidden' }, 403);

  let migrated = 0;
  let failed = 0;

  const rowsRes = await fetch(base + '/rest/v1/couriers?select=id,photo_url,id_card_url,id_card_back_url,vehicle_photo_url', { headers: authHeaders });
  if (!rowsRes.ok) return json({ error: 'read' }, 500);
  const rows = await rowsRes.json();
  for (const row of rows) {
    for (const [col, kind] of COURIER_FIELDS) {
      const val = row[col];
      if (typeof val !== 'string' || !val.startsWith('data:')) continue;
      const link = await migrateValue(base, authHeaders, val, row.id, kind);
      if (!link) { failed += 1; continue; }
      const upd = await fetch(base + '/rest/v1/couriers?id=eq.' + encodeURIComponent(row.id), {
        method: 'PATCH',
        headers: { ...authHeaders, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ [col]: link }),
      });
      if (!upd.ok) { failed += 1; continue; }
      migrated += 1;
    }
  }

  const delRes = await fetch(base + '/rest/v1/deliveries?select=id,delivery_proof_url', { headers: authHeaders });
  if (delRes.ok) {
    const deliveries = await delRes.json();
    for (const row of deliveries) {
      for (const [col, kind] of DELIVERY_FIELDS) {
        const val = row[col];
        if (typeof val !== 'string' || !val.startsWith('data:')) continue;
        const link = await migrateValue(base, authHeaders, val, 'livraisons/' + row.id, kind);
        if (!link) { failed += 1; continue; }
        const upd = await fetch(base + '/rest/v1/deliveries?id=eq.' + encodeURIComponent(row.id), {
          method: 'PATCH',
          headers: { ...authHeaders, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify({ [col]: link }),
        });
        if (!upd.ok) { failed += 1; continue; }
        migrated += 1;
      }
    }
  }

  return json({ ok: failed === 0, couriers: rows.length, migrated, failed });
});

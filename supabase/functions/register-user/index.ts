// ─── SOUTRAMOTOR — Edge Function « register-user » ────────────────────────────
// Inscription par numéro de téléphone + mot de passe, sans SMS et sans e-mail
// réel : chaque compte Supabase Auth est créé avec un e-mail synthétique
//   phone{10 chiffres}@soutramotor.app
// (même modèle éprouvé que l'application Afrique Business).
//
// La création passe par l'API Admin (clé service_role) car le signUp public
// peut refuser ces e-mails internes. La fonction valide les données, crée
// l'utilisateur CONFIRMÉ, puis sa ligne `profiles` (et une ligne `couriers`
// de départ si livreur, complétée ensuite par le formulaire d'inscription
// livreur dans l'app). Le client se connecte ensuite avec
// signInWithPassword(e-mail synthétique, mot de passe).
//
// Déploiement : voir DEPLOIEMENT.md (les secrets SUPABASE_URL et
// SUPABASE_SERVICE_ROLE_KEY sont fournis automatiquement par Supabase
// dans l'environnement des Edge Functions).
import { createClient } from 'jsr:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Méthode non autorisée.' }, 405);

  try {
    const payload = (await req.json().catch(() => ({}))) as {
      phone?: unknown;
      password?: unknown;
      name?: unknown;
      role?: unknown;
      recovery_email?: unknown;
    };

    // ── Validation ──────────────────────────────────────────────────────────
    const digits = String(payload.phone ?? '').replace(/\D/g, '');
    const national =
      digits.startsWith('225') && digits.length === 13 ? digits.slice(3) : digits;
    if (!/^\d{10}$/.test(national)) {
      return json(
        { error: 'Numéro invalide : entrez un numéro ivoirien à 10 chiffres (ex. 0707070707).' },
        400,
      );
    }
    if (typeof payload.password !== 'string' || payload.password.length < 6) {
      return json({ error: 'Mot de passe trop court : 6 caractères minimum.' }, 400);
    }
    if (payload.password.length > 128) {
      return json({ error: 'Mot de passe trop long : 128 caractères maximum.' }, 400);
    }
    if (typeof payload.name !== 'string' || !payload.name.trim()) {
      return json({ error: 'Le nom est obligatoire.' }, 400);
    }
    if (payload.name.trim().length > 120) {
      return json({ error: 'Nom trop long : 120 caractères maximum.' }, 400);
    }
    // E-mail de récupération optionnel (mot de passe oublié) : validé ici,
    // stocké dans profiles.recovery_email (illisible en SELECT direct).
    let recoveryEmail: string | null = null;
    if (payload.recovery_email !== undefined && payload.recovery_email !== null
        && String(payload.recovery_email).trim() !== '') {
      const candidate = String(payload.recovery_email).trim().toLowerCase();
      if (candidate.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(candidate)) {
        return json({ error: 'E-mail de récupération invalide.' }, 400);
      }
      recoveryEmail = candidate;
    }
    if (payload.role !== 'client' && payload.role !== 'courier') {
      return json({ error: 'Rôle invalide : « client » ou « courier » attendu.' }, 400);
    }

    const phoneIntl = `+225${national}`;
    const email = `phone${national}@soutramotor.app`;
    const name = payload.name.trim();
    const role = payload.role;

    // ── Client Admin (service_role) ─────────────────────────────────────────
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceKey) {
      return json({ error: 'Configuration serveur incomplète (secrets manquants).' }, 500);
    }
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // ── Création du compte Auth (confirmé d'office) ─────────────────────────
    const { data: created, error: createError } = await admin.auth.admin.createUser({
      email,
      password: payload.password,
      email_confirm: true,
      user_metadata: { name, role, phone: phoneIntl },
    });
    if (createError || !created?.user) {
      const msg = createError?.message ?? '';
      if (/already|exists|registered/i.test(msg)) {
        return json(
          {
            error:
              'Un compte existe déjà avec ce numéro. Connectez-vous — ou contactez l’administration SOUTRAMOTOR si vous avez oublié votre mot de passe.',
          },
          409,
        );
      }
      return json({ error: 'La création du compte a échoué. Réessayez.' }, 400);
    }
    const userId = created.user.id;

    // ── Ligne profiles ──────────────────────────────────────────────────────
    const { error: profileError } = await admin
      .from('profiles')
      .insert({ id: userId, phone: phoneIntl, name, role, recovery_email: recoveryEmail });
    if (profileError) {
      // Rollback : pas de compte Auth orphelin sans profil.
      await admin.auth.admin.deleteUser(userId).catch(() => undefined);
      return json({ error: 'La création du profil a échoué. Réessayez.' }, 500);
    }

    // ── Ligne couriers de départ (livreur) ──────────────────────────────────
    // Plaque vide = profil livreur pas encore complété ; le formulaire
    // d'inscription livreur de l'app la remplira (upsert sur le même id).
    // L'insert est VÉRIFIÉ : sans ligne couriers, le livreur serait bloqué
    // partout (saspay-create-checkout le rejetterait en 403 « Compte
    // livreur introuvable ») — en cas d'échec, rollback complet et erreur
    // explicite, comme pour la ligne profiles ci-dessus.
    if (role === 'courier') {
      const { error: courierError } = await admin
        .from('couriers')
        .insert({
          id: userId, plate: '', city: 'Abidjan', zone: '',
          verified: false, online: false, suspended: false,
          rating_avg: 0, rating_count: 0,
        });
      if (courierError) {
        console.error('register-user: insertion couriers échouée', courierError);
        await admin
          .from('profiles')
          .delete()
          .eq('id', userId)
          .then(undefined, () => undefined);
        await admin.auth.admin.deleteUser(userId).catch(() => undefined);
        return json({ error: 'La création du profil livreur a échoué. Réessayez.' }, 500);
      }
    }

    return json({ success: true, user_id: userId });
  } catch {
    return json({ error: 'Erreur serveur. Réessayez dans un instant.' }, 500);
  }
});

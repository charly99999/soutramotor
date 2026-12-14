-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration rang 15 : correctifs bloquants audit final
-- (14 déc. 2026, soir)
-- ═══════════════════════════════════════════════════════════════════════════
-- Applicable UNIQUEMENT après la chaîne canonique 1 → 14
-- (migration_audit_final_2026-12-14.sql en dernier). Voir
-- supabase/ORDRE_MIGRATIONS.md. Idempotente : réapplicable telle quelle
-- tant qu'aucun rang supérieur n'est enregistré (déploiement en chunks
-- interrompu = réappliquer CE fichier depuis le début, jamais un ancien).
-- Le rang 15 n'est enregistré qu'en TOUTE FIN de fichier, après
-- vérification des prérequis (§0) et succès de toutes les sections.
--
-- ─── C2 : création de course cassée en écriture directe ───────────────────
-- Le rang 14 a révoqué soutra_strip_accents(text) à authenticated
-- (migration_audit_final_2026-12-14.sql:209-211) alors que des triggers
-- NON security definer l'appellent indirectement en écriture directe de
-- l'app : deliveries_city_canonical → soutra_canonical_city →
-- soutra_normalize_city → soutra_strip_accents (idem
-- protect_courier_columns, couriers_insert_guard). Un trigger
-- security invoker s'exécute avec les droits de l'appelant : l'INSERT
-- direct dans deliveries (création de course par le client) échouait
-- donc en « permission denied for function soutra_strip_accents ».
-- Correctif §1 : grant execute à authenticated sur les helpers PURS
-- (aucun accès table, aucune donnée : strip_accents, normalize_name,
-- et réaffirmation des autres helpers purs déjà accordés). Accorder un
-- helper pur n'ouvre rien : il ne lit ni n'écrit quoi que ce soit.
--
-- ─── C1 : drapeau de confiance GUC qui survit à la RPC ────────────────────
-- Avant ce fichier, soutra_is_trusted() croyait le GUC de transaction
-- « soutra.trusted » posé par les RPC (set_config(..., true)) et jamais
-- remis à false. Dans une même transaction regroupant une fonction et
-- une mutation — cas réel : une requête GraphQL pg_graphql avec p. ex.
-- courierHeartbeat + update profiles, ou tout client SQL multi-
-- instructions — le drapeau restait actif après le retour de la RPC et
-- les triggers de protection étaient neutralisés pour l'écriture
-- directe suivante : update profiles set is_admin = true accepté,
-- prix/code de livraison modifiables, etc. (prouvé par sondes en rôle
-- authenticated).
--
-- Mécanisme retenu (§2) — non posable par l'appelant, compatible
-- PostgREST et pg_graphql, sans réécrire les ~35 RPC qui posent encore
-- le GUC (leurs set_config deviennent simplement sans effet) :
--   • soutra_is_trusted() (SECURITY INVOKER, impératif) ne lit PLUS le
--     GUC. Elle vaut vrai ssi l'écriture ne vient pas directement d'un
--     rôle API : current_user hors ('anon','authenticated') — c'est le
--     cas dans toute RPC/trigger SECURITY DEFINER (current_user =
--     propriétaire, postgres), en service_role, en SQL Editor et en
--     pg_cron — ou si l'appelant est admin. En écriture directe
--     PostgREST/GraphQL, current_user vaut toujours 'authenticated'
--     (ou 'anon'), même juste après une RPC dans la même transaction :
--     les triggers protect_* s'appliquent donc toujours.
--   • Les helpers d'éligibilité (courier_can_accept, dossier complet,
--     abonnement utilisable, en ligne, refus non levé, can_take) ne
--     doivent PAS hériter de cette confiance : appelés directement par
--     un authenticated, ils sont SECURITY DEFINER, donc current_user y
--     vaut postgres. Leur garde (soutra_helper_allowed, §3) est donc
--     explicite et sans GUC ni current_user : soi-même, admin,
--     service_role, ou absence de JWT (SQL Editor / pg_cron).
--   • Le dispatch, seul appelant interne légitime « pour les autres »
--     déclenché par un authenticated non-admin, passe par des variantes
--     internes *_internal (§3) révoquées à anon ET authenticated :
--     seul le propriétaire (fonctions SECURITY DEFINER) et
--     service_role peuvent les exécuter. Même transaction ou non, un
--     appelant API ne peut pas les atteindre.
--   • Remettre le GUC à false en fin de chaque RPC a été écarté :
--     ~35 RPC à réécrire, retours anticipés et appels imbriqués
--     (une RPC interne remettant à false casserait l'appelante), et le
--     drapeau resterait posable par quiconque peut appeler set_config.
--     Ici, le drapeau ne sert plus à rien : le poser ne donne rien.
--
-- ─── pg_graphql ───────────────────────────────────────────────────────────
-- L'app n'utilise que PostgREST (aucun appel GraphQL dans src/ ni dans
-- les Edge Functions). §5 tente de désactiver pg_graphql en SQL, de
-- façon sûre et idempotente : revoke des droits d'exécution de
-- graphql.resolve / graphql_public.graphql à anon/authenticated si ces
-- objets existent, sans DROP EXTENSION (sur Supabase, pg_graphql est
-- géré par la plateforme : DROP EXTENSION peut échouer ou être
-- réinstallé, et casserait tout client GraphQL éventuel ; la révocation
-- des droits ferme l'endpoint pour les rôles API sans toucher à
-- l'extension). Défense en profondeur seulement : même si GraphQL
-- restait ouvert, §2 ferme la faille C1. À confirmer côté Dashboard
-- (Database → Extensions / API Settings) après déploiement.
--
-- ─── CONTRAT ──────────────────────────────────────────────────────────────
-- Aucun changement de signature RPC ni de retour pour l'app : mêmes
-- noms, mêmes arguments, mêmes grants publics. Nouvelles fonctions
-- internes *_internal : non appelables par l'app, ne pas les utiliser
-- côté client. Aucune republication d'app ni redéploiement d'Edge
-- Function requis par ce fichier.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══ §0. Prérequis : vérifier AVANT tout, enregistrer le rang 15 à la fin ═
do $$
declare
  v_max_rank integer;
  v_missing text;
begin
  if to_regclass('public.schema_migrations') is null then
    raise exception
      'Prérequis rang 15 absent : registre public.schema_migrations introuvable. Appliquer la chaîne 1 à 14 (voir supabase/ORDRE_MIGRATIONS.md, procédure de réparation du registre) avant ce fichier.';
  end if;
  select coalesce(max(rank), 0) into v_max_rank
    from public.schema_migrations;
  if v_max_rank > 15 then
    raise exception
      'Migration migration_rang15_2026-12-14.sql (rang 15) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
      v_max_rank;
  end if;
  -- Les 14 rangs précédents doivent être enregistrés sous leur nom exact.
  select string_agg(expected.name, ', ') into v_missing
    from (values
      ('schema.sql', 1),
      ('migration_v4.sql', 2),
      ('migration_securite.sql', 3),
      ('migration_saspay.sql', 4),
      ('migration_expiration_15min.sql', 5),
      ('migration_corrections_2026-12-14.sql', 6),
      ('migration_validation_avant_paiement.sql', 7),
      ('migration_validation_ia.sql', 8),
      ('migration_dispatch_yango.sql', 9),
      ('migration_piece_recto_verso.sql', 10),
      ('migration_reparation_privileges.sql', 11),
      ('migration_sans_validation_manuelle_abonnement.sql', 12),
      ('migration_corrections_finales_2026-12-14.sql', 13),
      ('migration_audit_final_2026-12-14.sql', 14)
    ) as expected(name, rank)
   where not exists (
     select 1 from public.schema_migrations m
      where m.name = expected.name and m.rank >= expected.rank);
  if v_missing is not null then
    raise exception
      'Prérequis rang 15 incomplets : migrations non enregistrées (%) — appliquer la chaîne 1 à 14 dans l''ordre, ou suivre la procédure de réparation du registre dans supabase/ORDRE_MIGRATIONS.md. Rang 15 NON enregistré.',
      v_missing;
  end if;
  if exists (select 1 from public.schema_migrations
              where rank = 15
                and name <> 'migration_rang15_2026-12-14.sql') then
    raise exception
      'Registre incohérent : un autre fichier occupe déjà le rang 15. Voir la procédure de réparation dans supabase/ORDRE_MIGRATIONS.md.';
  end if;
  -- Objets indispensables des rangs précédents (le registre seul ne
  -- suffit pas : un registre réparé à la main sans les objets doit
  -- échouer ici).
  if to_regclass('public.deliveries') is null
     or to_regclass('public.couriers') is null
     or to_regclass('public.profiles') is null
     or to_regclass('public.subscriptions') is null
     or to_regprocedure('public.soutra_strip_accents(text)') is null
     or to_regprocedure('public.soutra_normalize_name(text)') is null
     or to_regprocedure('public.soutra_is_trusted()') is null
     or to_regprocedure('public.soutra_helper_allowed(uuid)') is null
     or to_regprocedure('public.courier_heartbeat()') is null
     or to_regprocedure('public.soutra_dispatch_pending_deliveries()') is null
     or to_regprocedure('public.courier_can_take_delivery(uuid,uuid)') is null
     or to_regprocedure('public.courier_can_accept(uuid)') is null then
    raise exception
      'Prérequis rang 15 incomplets : objets des migrations 1 à 14 absents (tables/helpers/RPC). Appliquer la chaîne complète dans l''ordre. Rang 15 NON enregistré.';
  end if;
  -- Le mécanisme §2 repose sur current_user = propriétaire dans les
  -- fonctions SECURITY DEFINER. Si une RPC de confiance appartenait à
  -- anon/authenticated, la confiance d'écriture serait fausse dans les
  -- deux sens : refuser plutôt que déployer un mécanisme cassé.
  if exists (
    select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      join pg_roles r on r.oid = p.proowner
     where n.nspname = 'public'
       and p.prosecdef
       and r.rolname in ('anon', 'authenticated')) then
    raise exception
      'Prérequis rang 15 : une fonction SECURITY DEFINER de public appartient à anon/authenticated. Le mécanisme de confiance du rang 15 (current_user) exige un propriétaire serveur (postgres). Corriger le propriétaire avant ce fichier. Rang 15 NON enregistré.';
  end if;
end;
$$;

-- ═══ §1. C2 : helpers purs exécutables par authenticated ══════════════════
-- Fonctions pures (immutable, aucun accès table) appelées, directement
-- ou en chaîne, par des triggers security invoker en écriture directe :
--   deliveries_city_canonical → canonical_city → normalize_city →
--     strip_accents
--   protect_courier_columns / couriers_insert_guard → canonical_city,
--     normalize_plate (→ strip_accents via canonical_city)
--   deliveries_insert_guard → haversine_km, price_floor
--   courier_positions_guard → haversine_km
--   profiles_name_change_guard (security definer, mais normalize_name
--     reste pur : accordé aussi, par cohérence et pour tout futur
--     trigger invoker)
-- anon reste sans accès : aucune écriture directe anon n'est légitime.
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
-- Réaffirmations idempotentes (déjà accordés au rang 14, sauf
-- haversine/leg_minutes accordés plus tôt dans la chaîne) : la chaîne
-- complète des helpers purs doit tenir en un seul endroit lisible.
grant execute on function public.soutra_normalize_city(text)
  to authenticated, service_role;
grant execute on function public.soutra_canonical_city(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_plate(text)
  to authenticated, service_role;
grant execute on function public.soutra_price_floor(double precision, text)
  to authenticated, service_role;
grant execute on function public.soutra_haversine_km(
    double precision, double precision, double precision, double precision)
  to authenticated, service_role;
grant execute on function public.soutra_leg_minutes(
    double precision, double precision, double precision, double precision)
  to authenticated, service_role;

-- ═══ §2. C1 : confiance d'écriture non posable par l'appelant ═════════════
-- SECURITY INVOKER impératif : en security definer, current_user
-- vaudrait toujours le propriétaire et la fonction rendrait toujours
-- vrai. Ne jamais repasser cette fonction en security definer.
-- Le GUC soutra.trusted n'est plus lu : les set_config des RPC
-- existantes deviennent sans effet (inutile de les retirer, et les
-- retirer exigerait de réécrire ~35 RPC sans gain).
create or replace function public.soutra_is_trusted()
returns boolean
language sql stable security invoker set search_path = public
as $$
  select current_user not in ('anon', 'authenticated')
      or coalesce(auth.role(), '') = 'service_role'
      or (auth.uid() is null and coalesce(auth.role(), '') = '')
      or public.is_admin();
$$;
revoke all on function public.soutra_is_trusted() from public, anon;
grant execute on function public.soutra_is_trusted()
  to authenticated, service_role;

-- ═══ §3. Helpers d'éligibilité : garde explicite + variantes internes ════
-- Garde des helpers publics : soi-même / admin / service_role / sans
-- JWT. Ni GUC (survivrait à la RPC dans la transaction), ni
-- current_user (vaut postgres dans ces fonctions security definer,
-- y compris quand un authenticated les appelle directement pour un
-- autre livreur).
create or replace function public.soutra_helper_allowed(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select p_courier is not null
     and (p_courier = auth.uid()
          or coalesce(auth.role(), '') = 'service_role'
          or (auth.uid() is null and coalesce(auth.role(), '') = '')
          or public.is_admin());
$$;
revoke all on function public.soutra_helper_allowed(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_helper_allowed(uuid)
  to service_role;

-- Refus admin non levé : même garde explicite (avant : soutra_is_trusted,
-- qui rendrait maintenant vrai dans cette fonction security definer).
-- Appelants vérifiés : soi-même (submit/update dossier, set_online,
-- trigger protect_courier_columns en écriture directe du livreur),
-- admin (admin_verify_courier, get_courier_documents), service_role
-- (ai_claim/ai_record, register-user), trigger profiles_name_change
-- (soi/admin/service_role selon l'écriture du nom).
create or replace function public.soutra_has_unlifted_refusal(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and (exists (
           select 1 from public.courier_refused_dossiers r
            where r.courier_id = p_courier and r.lifted_at is null)
      or exists (
           select 1 from public.couriers c
            where c.id = p_courier
              and (c.verification_status = 'refuse'
                   or c.verification_refused_at is not null)));
$$;
revoke all on function public.soutra_has_unlifted_refusal(uuid)
  from public, anon;
grant execute on function public.soutra_has_unlifted_refusal(uuid)
  to authenticated, service_role;

-- Variantes internes sans garde d'appelant, révoquées aux rôles API :
-- seul le propriétaire (dispatch et wrappers security definer) et
-- service_role les exécutent. Corps repris du rang 14, garde retirée.
create or replace function public.soutra_courier_dossier_complete_internal(
  p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.couriers c
    where c.id = p_courier
      and coalesce(trim(c.photo_url), '') <> ''
      and coalesce(trim(c.id_card_url), '') <> ''
      and coalesce(trim(c.id_card_back_url), '') <> ''
      and length(coalesce(public.soutra_normalize_plate(c.plate), '')) >= 3
  );
$$;
revoke all on function public.soutra_courier_dossier_complete_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_courier_dossier_complete_internal(uuid)
  to service_role;

create or replace function public.soutra_has_usable_subscription_internal(
  p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.subscriptions s
     where s.courier_id = p_courier
       and s.status = 'actif'
       and s.ends_at is not null
       and s.ends_at + make_interval(days => coalesce(s.deferred_days, 0))
             > now()
       and s.frozen_since is null
       and s.suspension_frozen_since is null
  );
$$;
revoke all on function public.soutra_has_usable_subscription_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_has_usable_subscription_internal(uuid)
  to service_role;

create or replace function public.soutra_courier_can_accept_internal(
  p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1
      from public.couriers c
     where c.id = p_courier
       and c.verified
       and not c.suspended
       and c.online
       and c.last_seen_at is not null
       and c.last_seen_at > now() - interval '2 minutes'
       and public.soutra_courier_dossier_complete_internal(c.id)
       and public.soutra_has_usable_subscription_internal(c.id)
  );
$$;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_courier_can_accept_internal(uuid)
  to service_role;

create or replace function public.soutra_courier_is_online_internal(
  p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.couriers c
    where c.id = p_courier
      and c.online
      and not c.suspended
      and c.last_seen_at is not null
      and c.last_seen_at > now() - interval '2 minutes'
  );
$$;
revoke all on function public.soutra_courier_is_online_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_courier_is_online_internal(uuid)
  to service_role;

-- Wrappers publics : mêmes signatures et grants qu'au rang 14.
create or replace function public.courier_dossier_complete(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and public.soutra_courier_dossier_complete_internal(p_courier);
$$;
revoke all on function public.courier_dossier_complete(uuid)
  from public, anon;
grant execute on function public.courier_dossier_complete(uuid)
  to authenticated, service_role;

create or replace function public.soutra_has_usable_subscription(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and public.soutra_has_usable_subscription_internal(p_courier);
$$;
revoke all on function public.soutra_has_usable_subscription(uuid)
  from public, anon;
grant execute on function public.soutra_has_usable_subscription(uuid)
  to authenticated, service_role;

create or replace function public.courier_can_accept(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and public.soutra_courier_can_accept_internal(p_courier);
$$;
revoke all on function public.courier_can_accept(uuid) from public, anon;
grant execute on function public.courier_can_accept(uuid)
  to authenticated, service_role;

create or replace function public.courier_is_online(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and public.soutra_courier_is_online_internal(p_courier);
$$;
revoke all on function public.courier_is_online(uuid) from public, anon;
grant execute on function public.courier_is_online(uuid)
  to authenticated, service_role;

-- can_take : corps rang 14 repris tel quel en variante interne (garde
-- retirée, can_accept interne), wrapper public avec la garde.
create or replace function public.soutra_courier_can_take_delivery_internal(
  p_courier uuid, p_delivery uuid)
returns text
language plpgsql stable security definer set search_path = public
as $$
declare
  v_new           public.deliveries%rowtype;
  v_active        public.deliveries%rowtype;
  v_city          text;
  v_active_count  integer;
  v_active_urgent boolean;
  v_start_lat     double precision;
  v_start_lng     double precision;
  v_direct_a      double precision;
  v_direct_n      double precision;
  v_ratio         double precision;
begin
  -- Variante INTERNE (rang 15) : aucun contrôle d'appelant ici, elle
  -- n'est exécutable ni par anon ni par authenticated (voir grants
  -- ci-dessous). Le contrôle soi/admin/serveur vit dans le wrapper
  -- public courier_can_take_delivery ; le dispatch (SECURITY DEFINER,
  -- propriétaire postgres) est l'autre appelant légitime.
  select * into v_new from public.deliveries where id = p_delivery;
  if not found then return 'not_eligible'; end if;
  if p_courier is null
     or p_courier = v_new.client_id
     or not public.soutra_courier_can_accept_internal(p_courier) then
    return 'not_eligible';
  end if;
  select city into v_city from public.couriers where id = p_courier;
  -- Comparaison de ville normalisée (accents/casse/espaces neutralisés).
  if public.soutra_normalize_city(v_city)
       is distinct from public.soutra_normalize_city(v_new.city) then
    return 'not_eligible';
  end if;

  -- Colis en restitution : aucune nouvelle course avant clôture admin.
  if exists (select 1 from public.deliveries
              where courier_id = p_courier
                and status::text = 'a_restituer'
                and id <> p_delivery) then
    return 'restitution_in_progress';
  end if;

  select count(*), coalesce(bool_or(speed = 'urgent'), false)
    into v_active_count, v_active_urgent
    from public.deliveries
   where courier_id = p_courier
     and status in ('acceptee', 'recuperee', 'en_route')
     and id <> p_delivery;

  -- Urgent = solo, dans les deux sens.
  if v_new.speed = 'urgent' or v_active_urgent then
    if v_active_count > 0 then return 'urgent_solo'; end if;
    return 'ok';
  end if;
  if v_active_count >= 2 then return 'max_courses'; end if;
  if v_active_count = 0 then return 'ok'; end if;

  -- 1 active standard + 1 nouvelle standard : critère de détour.
  select * into v_active
    from public.deliveries
   where courier_id = p_courier
     and status in ('acceptee', 'recuperee', 'en_route')
     and id <> p_delivery;

  -- Départ : position GPS fraîche (< 5 min), sinon retrait de l'active.
  select lat, lng into v_start_lat, v_start_lng
    from public.courier_positions
   where courier_id = p_courier
     and updated_at > now() - interval '5 minutes';
  if not found then
    v_start_lat := v_active.pickup_lat;
    v_start_lng := v_active.pickup_lng;
  end if;

  -- Trajets directs depuis le même départ (points restants, dans l'ordre).
  if v_active.status = 'acceptee' then
    v_direct_a := public.soutra_leg_minutes(
                    v_start_lat, v_start_lng,
                    v_active.pickup_lat, v_active.pickup_lng)
                + public.soutra_leg_minutes(
                    v_active.pickup_lat, v_active.pickup_lng,
                    v_active.dropoff_lat, v_active.dropoff_lng);
  else
    -- Colis déjà récupéré : il ne reste que la livraison.
    v_direct_a := public.soutra_leg_minutes(
                    v_start_lat, v_start_lng,
                    v_active.dropoff_lat, v_active.dropoff_lng);
  end if;
  v_direct_n := public.soutra_leg_minutes(
                  v_start_lat, v_start_lng,
                  v_new.pickup_lat, v_new.pickup_lng)
              + public.soutra_leg_minutes(
                  v_new.pickup_lat, v_new.pickup_lng,
                  v_new.dropoff_lat, v_new.dropoff_lng);

  -- Énumération de tous les ordres de points restants, retrait avant
  -- livraison par course. Pour chaque ordre : retard d'arrivée de chaque
  -- course vs son direct ; on garde le meilleur pire-retard normalisé
  -- retard / max(15 min, 30 % du direct). ≤ 1 = compatible.
  with recursive stops as (
    select 1 as idx, 'A'::text as course, 'pickup'::text as kind,
           v_active.pickup_lat as lat, v_active.pickup_lng as lng
     where v_active.status = 'acceptee'
    union all
    select 2, 'A', 'dropoff', v_active.dropoff_lat, v_active.dropoff_lng
    union all
    select 3, 'N', 'pickup', v_new.pickup_lat, v_new.pickup_lng
    union all
    select 4, 'N', 'dropoff', v_new.dropoff_lat, v_new.dropoff_lng
  ),
  paths as (
    select array[s.idx] as path, s.lat, s.lng,
           public.soutra_leg_minutes(v_start_lat, v_start_lng, s.lat, s.lng)
             as minutes,
           case when s.course = 'A' and s.kind = 'dropoff'
                then public.soutra_leg_minutes(
                       v_start_lat, v_start_lng, s.lat, s.lng) end as arr_a,
           case when s.course = 'N' and s.kind = 'dropoff'
                then public.soutra_leg_minutes(
                       v_start_lat, v_start_lng, s.lat, s.lng) end as arr_n
      from stops s
     where s.kind = 'pickup'
        or not exists (select 1 from stops p
                        where p.course = s.course and p.kind = 'pickup')
    union all
    select p.path || s.idx, s.lat, s.lng,
           p.minutes + public.soutra_leg_minutes(p.lat, p.lng, s.lat, s.lng),
           case when s.course = 'A' and s.kind = 'dropoff'
                then p.minutes
                     + public.soutra_leg_minutes(p.lat, p.lng, s.lat, s.lng)
                else p.arr_a end,
           case when s.course = 'N' and s.kind = 'dropoff'
                then p.minutes
                     + public.soutra_leg_minutes(p.lat, p.lng, s.lat, s.lng)
                else p.arr_n end
      from paths p
      join stops s on not (s.idx = any (p.path))
       and (s.kind = 'pickup'
            or not exists (select 1 from stops pk
                            where pk.course = s.course
                              and pk.kind = 'pickup'
                              and not (pk.idx = any (p.path))))
  )
  select min(greatest(
           (arr_a - v_direct_a) / greatest(15.0, 0.3 * v_direct_a),
           (arr_n - v_direct_n) / greatest(15.0, 0.3 * v_direct_n)))
    into v_ratio
    from paths
   where cardinality(path) = (select count(*) from stops);

  if v_ratio is not null and v_ratio <= 1 then
    return 'ok';
  end if;
  return 'detour_too_big';
end;
$$;

revoke all on function public.soutra_courier_can_take_delivery_internal(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_courier_can_take_delivery_internal(uuid, uuid)
  to service_role;

create or replace function public.courier_can_take_delivery(
  p_courier uuid, p_delivery uuid)
returns text
language plpgsql stable security definer set search_path = public
as $$
begin
  if not public.soutra_helper_allowed(p_courier) then
    return 'not_eligible';
  end if;
  return public.soutra_courier_can_take_delivery_internal(
    p_courier, p_delivery);
end;
$$;
revoke all on function public.courier_can_take_delivery(uuid, uuid)
  from public, anon;
grant execute on function public.courier_can_take_delivery(uuid, uuid)
  to authenticated, service_role;

-- ═══ §4. Dispatch : variantes internes, plus de GUC ═══════════════════════
-- Corps rang 14 repris tel quel, à trois changements près : suppression
-- du set_config('soutra.trusted', ...) et appels aux variantes
-- internes can_accept / can_take (le dispatch évalue les AUTRES
-- livreurs, ce que la garde publique refuse à juste titre à
-- l'authenticated qui déclenche le dispatch). Les écritures du
-- dispatch (offres, dispatch_wave/open) restent de confiance via
-- current_user = propriétaire dans cette fonction security definer.
create or replace function public.soutra_dispatch_pending_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  d        public.deliveries%rowtype;
  v_wave   integer;
  v_size   integer;
  v_made   integer;
  v_total  integer := 0;
begin
  for d in
    select *
      from public.deliveries
     where status = 'en_attente'
       and not dispatch_open
       and coalesce(pending_deadline_at,
                    coalesce(pending_since, created_at)
                      + interval '15 minutes') > now()
     order by priority desc, coalesce(pending_since, created_at)
     for update skip locked
  loop
    update public.delivery_offers
       set status = 'expired', responded_at = now()
     where delivery_id = d.id
       and status = 'offered'
       and expires_at <= now();

    if exists (select 1 from public.delivery_offers
                where delivery_id = d.id
                  and status = 'offered'
                  and expires_at > now()) then
      continue;
    end if;

    v_wave := d.dispatch_wave + 1;
    v_size := case v_wave when 1 then 3 when 2 then 5 when 3 then 10
                          else 0 end;

    if v_size = 0 then
      -- Vagues 1 à 3 épuisées : ouverture à tous les éligibles.
      update public.deliveries set dispatch_open = true where id = d.id;
      continue;
    end if;

    insert into public.delivery_offers
      (delivery_id, courier_id, wave, distance_km, expires_at)
    select d.id, c.id, v_wave,
           case when cp.updated_at > now() - interval '5 minutes'
                then public.soutra_haversine_km(
                       cp.lat, cp.lng, d.pickup_lat, d.pickup_lng)
           end,
           now() + interval '30 seconds'
      from public.couriers c
      left join public.courier_positions cp on cp.courier_id = c.id
     where public.soutra_normalize_city(c.city)
             = public.soutra_normalize_city(d.city)
       and c.id <> d.client_id
       and public.soutra_courier_can_accept_internal(c.id)
       and public.soutra_courier_can_take_delivery_internal(c.id, d.id) = 'ok'
       and (select count(*) from public.delivery_offers oa
             where oa.courier_id = c.id
               and oa.status = 'offered'
               and oa.expires_at > now()) < 5
       and not exists (select 1 from public.delivery_offers o
                        where o.delivery_id = d.id
                          and o.courier_id = c.id)
     order by coalesce(cp.updated_at > now() - interval '5 minutes', false)
                desc,
              case when cp.updated_at > now() - interval '5 minutes'
                   then public.soutra_haversine_km(
                          cp.lat, cp.lng, d.pickup_lat, d.pickup_lng)
              end asc nulls last,
              c.last_seen_at desc nulls last,
              c.id
     limit v_size
    on conflict (delivery_id, courier_id) do nothing;
    get diagnostics v_made = row_count;

    if v_made = 0 and v_wave >= 3 then
      -- Dernière vague épuisée sans offre : ouverture seulement ici.
      update public.deliveries
         set dispatch_wave = v_wave, dispatch_open = true
       where id = d.id;
    else
      -- Vague offerte, ou vague vide mais pas la dernière : on avance
      -- sans ouvrir (le prochain dispatch tentera la vague suivante).
      update public.deliveries set dispatch_wave = v_wave where id = d.id;
      v_total := v_total + v_made;
    end if;
  end loop;

  return v_total;
end;
$$;

revoke all on function public.soutra_dispatch_pending_deliveries()
  from public, anon, authenticated;
grant execute on function public.soutra_dispatch_pending_deliveries()
  to service_role;

-- ═══ §5. pg_graphql : fermeture pour les rôles API si présent ═════════════
-- L'app n'utilise pas GraphQL (PostgREST uniquement). On révoque
-- l'exécution des points d'entrée pg_graphql à anon/authenticated
-- quand ils existent, sans DROP EXTENSION : sur Supabase l'extension
-- est gérée par la plateforme (drop susceptible d'échouer, d'être
-- réinstallé, ou de casser un client GraphQL inconnu), alors que la
-- révocation ferme l'endpoint /graphql/v1 pour les rôles API et est
-- réversible par un grant. service_role conserve l'accès (serveur).
-- Défense en profondeur : §2 ferme C1 même si GraphQL reste ouvert.
-- Après déploiement, confirmer dans le Dashboard (Database →
-- Extensions : pg_graphql ; API Settings) et, si l'extension y est
-- désactivable proprement, la désactiver aussi là.
-- Tolérant aux droits : sur Supabase, les objets graphql peuvent
-- appartenir à supabase_admin et le rôle du SQL Editor peut ne pas
-- pouvoir révoquer dessus. Un refus ici ne doit pas bloquer le
-- correctif C1/C2 (défense en profondeur seulement) : notice
-- explicite, et la fermeture se fait alors au Dashboard.
do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where (n.nspname = 'graphql' and p.proname = 'resolve')
        or (n.nspname = 'graphql_public' and p.proname = 'graphql')
  loop
    begin
      execute format(
        'revoke all on function %s from public, anon, authenticated', r.sig);
    exception when insufficient_privilege then
      raise notice
        'Rang 15 §5 : revoke sur % refusé (droits insuffisants, objet probablement supabase_admin). Fermer pg_graphql au Dashboard (Database → Extensions / API Settings). C1 reste fermé par §2.',
        r.sig;
    end;
  end loop;
  -- Schémas GraphQL : retirer aussi l'usage aux rôles API si présents.
  if exists (select 1 from pg_namespace where nspname = 'graphql') then
    begin
      execute 'revoke all on schema graphql from public, anon, authenticated';
    exception when insufficient_privilege then
      raise notice
        'Rang 15 §5 : revoke sur le schéma graphql refusé (droits insuffisants). Fermer pg_graphql au Dashboard. C1 reste fermé par §2.';
    end;
  end if;
  if exists (select 1 from pg_namespace where nspname = 'graphql_public') then
    begin
      execute 'revoke all on schema graphql_public from public, anon, authenticated';
    exception when insufficient_privilege then
      raise notice
        'Rang 15 §5 : revoke sur le schéma graphql_public refusé (droits insuffisants). Fermer pg_graphql au Dashboard. C1 reste fermé par §2.';
    end;
  end if;
end;
$$;

-- ═══ §6. Enregistrement du rang 15 (en toute fin) ═════════════════════════
insert into public.schema_migrations (name, rank)
values ('migration_rang15_2026-12-14.sql', 15)
on conflict (name) do update
  set rank = greatest(public.schema_migrations.rank, excluded.rank);

notify pgrst, 'reload schema';

-- Contrôles (lecture seule). Attendus :
--   rang_15_enregistre=true,
--   strip_accents_auth=true, normalize_name_auth=true,
--   strip_accents_anon=false,
--   is_trusted_invoker=true (security invoker impératif),
--   internal_can_accept_auth=false, internal_can_take_auth=false,
--   can_accept_auth=true, dispatch_auth=false,
--   pg_graphql_present = informatif (true si l'extension est là ;
--   l'endpoint doit alors être fermé aux rôles API par §5, à
--   confirmer au Dashboard).
select
  exists (select 1 from public.schema_migrations
           where name = 'migration_rang15_2026-12-14.sql'
             and rank = 15) as rang_15_enregistre,
  has_function_privilege('authenticated',
    'public.soutra_strip_accents(text)', 'execute') as strip_accents_auth,
  has_function_privilege('authenticated',
    'public.soutra_normalize_name(text)', 'execute') as normalize_name_auth,
  has_function_privilege('anon',
    'public.soutra_strip_accents(text)', 'execute') as strip_accents_anon,
  exists (select 1 from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and p.proname = 'soutra_is_trusted'
            and not p.prosecdef) as is_trusted_invoker,
  has_function_privilege('authenticated',
    'public.soutra_courier_can_accept_internal(uuid)', 'execute')
    as internal_can_accept_auth,
  has_function_privilege('authenticated',
    'public.soutra_courier_can_take_delivery_internal(uuid,uuid)', 'execute')
    as internal_can_take_auth,
  has_function_privilege('authenticated',
    'public.courier_can_accept(uuid)', 'execute') as can_accept_auth,
  has_function_privilege('authenticated',
    'public.soutra_dispatch_pending_deliveries()', 'execute')
    as dispatch_auth,
  exists (select 1 from pg_extension
           where extname = 'pg_graphql') as pg_graphql_present;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin rang 15. Étapes suivantes (hors SQL) :
--   1. Aucune republication d'app ni redéploiement d'Edge Function :
--      contrat inchangé. Vérifier immédiatement, avec un compte
--      client réel : création de course (C2) ; avec un compte livreur :
--      heartbeat + en ligne + offre dispatch + acceptation.
--   2. Dashboard Supabase : confirmer pg_graphql fermé/désactivé
--      (Database → Extensions, API Settings) ; l'app n'en a pas besoin.
--   3. Parcours réel de bout en bout inchangé : inscription -> IA auto
--      -> paiement -> en ligne -> commande -> offre -> livraison code
--      6 chiffres.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration rang 18 : privilèges résiduels des rôles API
-- (15 déc. 2026 — suite de l'audit de confirmation du rang 17)
-- ═══════════════════════════════════════════════════════════════════════════
-- Applicable UNIQUEMENT après la chaîne canonique 1 → 17
-- (migration_rang17_2026-12-15.sql en dernier). Voir
-- supabase/ORDRE_MIGRATIONS.md. Idempotente à sa place dans la chaîne :
-- réapplicable telle quelle tant qu'aucun rang supérieur n'est enregistré.
-- Le rang 18 n'est enregistré qu'en TOUTE FIN de fichier, après
-- vérification des prérequis (§0).
--
-- ERREUR PROUVÉE (simulation fidèle Supabase, default privileges du
-- projet : GRANT ALL sur tables/fonctions/séquences à anon,
-- authenticated, service_role pour tout nouvel objet public) :
-- après la chaîne 1 → 17, authenticated conserve TRUNCATE (et
-- REFERENCES / TRIGGER / MAINTAIN) sur les tables créées sans
-- révocation explicite de ces privilèges — subscriptions,
-- saspay_sessions, saspay_events, couriers, deliveries, profiles,
-- promo_codes, ratings, saved_addresses, support_reports… La RLS ne
-- s'applique PAS à TRUNCATE : un compte connecté quelconque pouvait
-- vider ces tables entières via SQL direct (PostgREST n'expose pas
-- TRUNCATE, mais le privilège reste exploitable par tout canal SQL
-- du rôle, et REFERENCES/TRIGGER permettent de poser FK/triggers
-- parasites sur les tables métier). Même famille de résidus :
--   · séquences public : ALL à anon/authenticated par défaut ;
--   · fonctions à retour trigger (gardes d'insertion/protection,
--     refresh_courier_rating) exécutables par public/anon/
--     authenticated (défaut PostgreSQL EXECUTE à PUBLIC + default
--     privileges Supabase) — un trigger n'a pas besoin que l'appelant
--     puisse exécuter sa fonction directement ;
--   · helpers purs soutra_city_center / soutra_point_in_city /
--     soutra_price_cap accordés à authenticated au rang 16 sans
--     révocation de public/anon : anon les exécutait encore.
-- La simulation historique ne le voyait pas : elle ne posait pas les
-- default privileges Supabase avant la chaîne (corrigé dans
-- supabase/tests/simulation-chaine-sql.mjs, bootstrap fidèle).
--
-- CORRECTIF (aucun changement de contrat app, aucune republication) :
--   §1 TRUNCATE / REFERENCES / TRIGGER (+ MAINTAIN si PostgreSQL ≥ 17)
--      révoqués sur TOUTES les tables public, à public/anon/
--      authenticated. SELECT/INSERT/UPDATE/DELETE (table et colonne)
--      inchangés : la RLS et les privilèges par colonne continuent de
--      gouverner les droits légitimes de l'app.
--   §2 ALL révoqué sur toutes les séquences public à public/anon/
--      authenticated (aucune séquence métier : PK uuid partout ;
--      service_role conserve ses droits pour les Edge Functions).
--   §3 Default privileges futurs du schéma public, pour chaque rôle
--      créateur modifiable (rôle courant, postgres, supabase_admin si
--      membre/superuser) : anon/public ne reçoivent plus rien sur les
--      futures tables/séquences/fonctions ; authenticated ne reçoit
--      plus TRUNCATE/REFERENCES/TRIGGER/MAINTAIN ni les séquences,
--      mais conserve SELECT/INSERT/UPDATE/DELETE sur les futures
--      tables et EXECUTE sur les futures fonctions (patron RLS/RPC de
--      l'app : chaque future migration reste responsable de révoquer
--      ses fonctions trigger/sensibles, comme au §4). Pour les
--      fonctions, révocation aussi au niveau global du rôle créateur :
--      l'EXECUTE à PUBLIC intégré à PostgreSQL survit à la seule
--      révocation limitée au schéma (prouvé en simulation).
--   §4 EXECUTE révoqué à public/anon/authenticated sur toutes les
--      fonctions public à retour trigger (refresh_courier_rating
--      incluse, réaffirmée explicitement). Les triggers continuent de
--      se déclencher : PostgreSQL ne conditionne pas l'exécution d'un
--      trigger au privilège EXECUTE de l'appelant (prouvé en
--      simulation par le parcours complet authenticated).
--   §5 Helpers purs de la garde d'insertion fermés à public/anon,
--      authenticated conservé : deliveries_insert_guard est security
--      invoker, le client qui crée une course exécute ces helpers en
--      son nom — les révoquer à authenticated casserait la création
--      de course (leçon C2 du rang 15).
-- service_role n'est touché nulle part : les Edge Functions gardent
-- exactement leurs droits actuels.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══ §0. Prérequis : vérifier AVANT tout, enregistrer le rang 18 à la fin ═
do $$
declare
  v_max_rank integer;
  v_missing text;
begin
  if to_regclass('public.schema_migrations') is null then
    raise exception
      'Prérequis rang 18 absent : registre public.schema_migrations introuvable. Appliquer la chaîne 1 à 17 (voir supabase/ORDRE_MIGRATIONS.md) avant ce fichier.';
  end if;
  select coalesce(max(rank), 0) into v_max_rank
    from public.schema_migrations;
  if v_max_rank > 18 then
    raise exception
      'Migration migration_rang18_2026-12-15.sql (rang 18) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
      v_max_rank;
  end if;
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
      ('migration_audit_final_2026-12-14.sql', 14),
      ('migration_rang15_2026-12-14.sql', 15),
      ('migration_rang16_2026-12-14.sql', 16),
      ('migration_rang17_2026-12-15.sql', 17)
    ) as expected(name, rank)
   where not exists (
     select 1 from public.schema_migrations m
      where m.name = expected.name and m.rank >= expected.rank);
  if v_missing is not null then
    raise exception
      'Prérequis rang 18 incomplets : migrations non enregistrées (%) — appliquer la chaîne 1 à 17 dans l''ordre. Rang 18 NON enregistré.',
      v_missing;
  end if;
  if exists (select 1 from public.schema_migrations
              where rank = 18
                and name <> 'migration_rang18_2026-12-15.sql') then
    raise exception
      'Registre incohérent : un autre fichier occupe déjà le rang 18. Voir supabase/ORDRE_MIGRATIONS.md.';
  end if;
  if to_regclass('public.deliveries') is null
     or to_regclass('public.subscriptions') is null
     or to_regclass('public.couriers') is null
     or to_regclass('public.profiles') is null
     or to_regclass('public.saspay_sessions') is null
     or to_regprocedure('public.soutra_city_center(text)') is null
     or to_regprocedure(
          'public.soutra_point_in_city(text,double precision,double precision)')
        is null
     or to_regprocedure('public.soutra_price_cap(double precision,text)')
        is null
     or to_regprocedure('public.refresh_courier_rating()') is null
     or to_regprocedure('public.deliveries_insert_guard()') is null then
    raise exception
      'Prérequis rang 18 incomplets : objets des migrations 1 à 17 absents. Appliquer la chaîne complète dans l''ordre. Rang 18 NON enregistré.';
  end if;
end;
$$;

-- ═══ §1. Tables : TRUNCATE / REFERENCES / TRIGGER (+ MAINTAIN ≥ PG17) ══════
-- Révocation table par table via ALL TABLES : couvre aussi toute table
-- créée hors chaîne dans public. Ne touche ni SELECT/INSERT/UPDATE/
-- DELETE, ni les privilèges par colonne (code, jeton, téléphones,
-- pièces restent illisibles en direct, rangs 6/11).
revoke truncate, references, trigger on all tables in schema public
  from public, anon, authenticated;

-- MAINTAIN n'existe qu'à partir de PostgreSQL 17 : SQL dynamique pour
-- rester applicable sur les versions antérieures.
do $$
begin
  if current_setting('server_version_num')::integer >= 170000 then
    execute 'revoke maintain on all tables in schema public '
         || 'from public, anon, authenticated';
  end if;
end;
$$;

-- ═══ §2. Séquences : rien pour les rôles API ═══════════════════════════════
-- Aucune séquence métier (PK uuid) : nextval/currval/setval directs
-- n'ont aucun usage légitime côté app. Une future table à clé serial
-- devra accorder USAGE explicitement dans sa migration.
revoke all on all sequences in schema public
  from public, anon, authenticated;

-- ═══ §3. Default privileges futurs (schéma public) ═════════════════════════
-- Sans ceci, la prochaine table/fonction créée hériterait à nouveau du
-- GRANT ALL Supabase à anon/authenticated et rouvrirait le trou.
-- Appliqué à chaque rôle créateur que la session peut modifier : rôle
-- courant (SQL Editor Supabase = postgres), postgres, supabase_admin
-- (seulement si membre ou superuser — sinon ignoré silencieusement,
-- les contrôles finaux montrent ce qui resterait).
do $$
declare
  v_role text;
  v_pg17 boolean :=
    current_setting('server_version_num')::integer >= 170000;
begin
  for v_role in
    select distinct r.rolname
      from pg_roles r
     where r.rolname in ('postgres', 'supabase_admin', current_user)
       and (r.rolname = current_user
            or pg_has_role(current_user, r.oid, 'member')
            or exists (select 1 from pg_roles me
                        where me.rolname = current_user and me.rolsuper))
  loop
    -- Futures tables : anon/public rien du tout ; authenticated garde
    -- le patron RLS (select/insert/update/delete) sans les privilèges
    -- destructeurs/structurels du §1.
    execute format(
      'alter default privileges for role %I in schema public '
      'revoke all on tables from public, anon', v_role);
    execute format(
      'alter default privileges for role %I in schema public '
      'revoke truncate, references, trigger on tables from authenticated',
      v_role);
    if v_pg17 then
      execute format(
        'alter default privileges for role %I in schema public '
        'revoke maintain on tables from public, anon, authenticated',
        v_role);
    end if;
    -- Futures séquences : rien pour les rôles API (voir §2).
    execute format(
      'alter default privileges for role %I in schema public '
      'revoke all on sequences from public, anon, authenticated', v_role);
    -- Futures fonctions : plus d'EXECUTE public/anon (le défaut
    -- PostgreSQL EXECUTE à PUBLIC rendrait la révocation anon seule
    -- inopérante). authenticated/service_role conservés : patron RPC,
    -- chaque migration révoque ses fonctions sensibles/trigger (§4).
    execute format(
      'alter default privileges for role %I in schema public '
      'revoke execute on functions from public, anon', v_role);
    -- Indispensable en plus, SANS schéma : l'EXECUTE à PUBLIC intégré
    -- à PostgreSQL est fusionné à la création de la fonction, la
    -- révocation limitée au schéma public ne le retire pas (prouvé en
    -- simulation : fonction future encore exécutable par anon via
    -- PUBLIC malgré l'entrée public nettoyée). Cette révocation
    -- globale ne retire que le défaut PUBLIC/anon du rôle créateur ;
    -- les grants explicites (authenticated/service_role ci-dessus,
    -- extensions…) restent intacts.
    execute format(
      'alter default privileges for role %I '
      'revoke execute on functions from public, anon', v_role);
  end loop;
end;
$$;

-- ═══ §4. Fonctions à retour trigger : EXECUTE fermé aux rôles API ══════════
-- Gardes d'insertion/protection, refresh_courier_rating… : personne
-- n'appelle légitimement une fonction trigger en RPC. Boucle dynamique
-- pour couvrir toutes les fonctions trigger présentes, y compris
-- créées hors chaîne. service_role non touché.
do $$
declare
  v_fn record;
begin
  for v_fn in
    select p.oid::regprocedure::text as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.prorettype = 'pg_catalog.trigger'::regtype
  loop
    execute format(
      'revoke execute on function %s from public, anon, authenticated',
      v_fn.sig);
  end loop;
end;
$$;

-- Réaffirmation explicite (nommée dans l'audit) : notation livreur
-- recalculée par trigger sur ratings, jamais appelable en direct.
revoke execute on function public.refresh_courier_rating()
  from public, anon, authenticated;

-- ═══ §5. Helpers purs : anon fermé, authenticated conservé ═════════════════
-- deliveries_insert_guard (security invoker) appelle city_center /
-- point_in_city / price_cap au nom du client qui insère : authenticated
-- DOIT garder EXECUTE (sinon création de course cassée, leçon C2).
-- anon n'insère rien légitimement : fermé, ainsi que public (sans quoi
-- anon passerait par PUBLIC). Même traitement réaffirmé pour les
-- autres helpers purs de la garde (déjà fermés à anon, idempotent).
revoke execute on function public.soutra_city_center(text)
  from public, anon;
revoke execute on function
  public.soutra_point_in_city(text, double precision, double precision)
  from public, anon;
revoke execute on function
  public.soutra_price_cap(double precision, text) from public, anon;
revoke execute on function
  public.soutra_price_floor(double precision, text) from public, anon;
revoke execute on function public.soutra_haversine_km(
  double precision, double precision, double precision, double precision)
  from public, anon;
revoke execute on function public.soutra_strip_accents(text)
  from public, anon;
revoke execute on function public.soutra_normalize_name(text)
  from public, anon;

grant execute on function public.soutra_city_center(text)
  to authenticated, service_role;
grant execute on function
  public.soutra_point_in_city(text, double precision, double precision)
  to authenticated, service_role;
grant execute on function
  public.soutra_price_cap(double precision, text)
  to authenticated, service_role;
grant execute on function
  public.soutra_price_floor(double precision, text)
  to authenticated, service_role;
grant execute on function public.soutra_haversine_km(
  double precision, double precision, double precision, double precision)
  to authenticated, service_role;
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;

-- Réaffirmations rang 15 (contrat, comme au rang 17) : variantes
-- internes d'éligibilité fermées aux rôles API.
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
revoke all on function public.soutra_courier_can_take_delivery_internal(
  uuid, uuid) from public, anon, authenticated;

-- ═══ Enregistrement du rang 18 (toute fin, après succès de tout) ══════════
insert into public.schema_migrations (name, rank)
values ('migration_rang18_2026-12-15.sql', 18)
on conflict (name) do update set rank = excluded.rank;

-- ═══ §6. Contrôles finaux (à lire après application) ═══════════════════════
-- Tous les compteurs doivent valoir 0, sauf rang_18_enregistre = true
-- et helpers_authenticated = 3 (city_center/point_in_city/price_cap
-- conservés pour la garde d'insertion invoker).
-- defauts_anon_restants > 0 signifierait un rôle créateur non
-- modifiable par la session (ex. supabase_admin hors membership) dont
-- les futurs objets garderaient le GRANT ALL à anon : à traiter au
-- Dashboard / par le propriétaire du rôle, pas en rejouant ce fichier.
select
  exists (select 1 from public.schema_migrations
           where name = 'migration_rang18_2026-12-15.sql'
             and rank = 18) as rang_18_enregistre,
  (select count(*)
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     cross join lateral aclexplode(c.relacl) a
    where n.nspname = 'public' and c.relkind in ('r', 'p')
      and a.grantee in (0,
            (select oid from pg_roles where rolname = 'anon'),
            (select oid from pg_roles where rolname = 'authenticated'))
      and a.privilege_type in
            ('TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'))
    as tables_privileges_destructeurs_restants,
  (select count(*)
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     cross join lateral aclexplode(c.relacl) a
    where n.nspname = 'public' and c.relkind = 'S'
      and a.grantee in (0,
            (select oid from pg_roles where rolname = 'anon'),
            (select oid from pg_roles where rolname = 'authenticated')))
    as sequences_privileges_api_restants,
  (select count(*)
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.prorettype = 'pg_catalog.trigger'::regtype
      and (has_function_privilege('anon', p.oid, 'execute')
           or has_function_privilege('authenticated', p.oid, 'execute')
           or has_function_privilege('public', p.oid, 'execute')))
    as fonctions_trigger_executables_api,
  (select count(*)
     from (values
       ('public.soutra_city_center(text)'),
       ('public.soutra_point_in_city(text,double precision,double precision)'),
       ('public.soutra_price_cap(double precision,text)')) h(sig)
    where has_function_privilege('anon', h.sig, 'execute')
       or has_function_privilege('public', h.sig, 'execute'))
    as helpers_anon_restants,
  (select count(*)
     from (values
       ('public.soutra_city_center(text)'),
       ('public.soutra_point_in_city(text,double precision,double precision)'),
       ('public.soutra_price_cap(double precision,text)')) h(sig)
    where has_function_privilege('authenticated', h.sig, 'execute'))
    as helpers_authenticated,
  (select count(*)
     from pg_default_acl d
     cross join lateral aclexplode(d.defaclacl) a
    where d.defaclnamespace = 'public'::regnamespace
      and a.grantee = (select oid from pg_roles where rolname = 'anon'))
    as defauts_anon_restants;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin rang 18. Aucune republication d'app, aucun redéploiement d'Edge
-- Function : seuls des privilèges jamais légitimes côté API sont
-- retirés. Après application : lire les contrôles finaux (compteurs à
-- 0, helpers_authenticated = 3), puis parcours réel livreur test
-- (dossier → validation → abonnement → en ligne → commande → offre →
-- livraison code 6 chiffres) — c'est lui qui prouve que les triggers
-- et la garde d'insertion invoker fonctionnent toujours.
-- ═══════════════════════════════════════════════════════════════════════════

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

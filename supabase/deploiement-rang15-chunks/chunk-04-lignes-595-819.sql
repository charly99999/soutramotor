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

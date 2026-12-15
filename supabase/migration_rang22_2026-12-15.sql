-- ════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration rang 22 : présence livreur / GPS frais / dispatch
-- (15 déc. 2026 — intégration PR#1 branche fix/courier-presence-guard)
-- ════════════════════════════════════════════════════════════════════════
-- Applicable UNIQUEMENT après la chaîne canonique 1 → 21 (rang 20 push FCM
-- et rang 21 mot de passe oublié inclus, intacts). Idempotente à sa place.
-- Le rang 22 ne s'enregistre qu'en TOUTE FIN de fichier.
--
-- ORIGINE : les 8 migrations horodatées de la PR#1
-- (supabase/migrations/20261215064709 → 20261215070443) sont consolidées
-- ici en UN seul rang, dans leur ÉTAT FINAL uniquement — les versions
-- intermédiaires contradictoires ne sont pas rejouées :
--   • courier_set_online : la version « gps_required » (065054) a été
--     remplacée par la PR elle-même (065937, intention en ligne compatible
--     ancien client) ; c'est l'éligibilité dispatch qui exige le GPS frais.
--     L'app rang 22 publie quand même son fix AVANT de passer en ligne et
--     sait afficher 'gps_required' si le serveur le renvoie un jour.
--   • dispatch_pending_deliveries : la révocation totale à authenticated
--     (065211) a été remplacée par la version scopée + throttle (070443) ;
--     seul cet état final est appliqué.
--   • get_my_offers : seule la version « livreur disponible » (065228).
--   • courier_presence_guard : seule la version throttle UPDATE (065738),
--     avec UNE adaptation : le GUC soutra.trusted n'est pas lu (rang 15,
--     faille C1 — confiance non posable par l'appelant).
--
-- CE QUE FAIT CE FICHIER :
--   §1 garde de présence GPS : drapeau `verified` canonique (et non
--      verification_status='verifie', qui rejetait les livreurs
--      valide_admin/valide_ia et jetait leurs positions en silence),
--      dossier complet + abonnement utilisable (mêmes helpers internes
--      que le dispatch), throttle 5 s sur la seule phase UPDATE (un
--      upsert PostgREST déclenche INSERT+UPDATE : un seul créneau).
--   §2 éligibilité dispatch : position GPS serveur fraîche (< 2 min)
--      exigée en plus de online + heartbeat frais.
--   §3 courier_set_online : intention en ligne (compatibilité), le
--      dispatch §2/§6 reste le juge de la disponibilité réelle.
--   §4 get_dispatch_status : contrôle propriétaire/participant AVANT
--      tout déclenchement du dispatch (avant : dispatch d'abord, contrôle
--      ensuite — un étranger pouvait faire tourner le dispatch global).
--      get_my_offers : seuls les livreurs réellement disponibles (§2)
--      déclenchent un poll de dispatch.
--      subscription_active_for_courier : garde soutra_helper_allowed
--      (soi/admin/service_role) — lecture seule, aucune activation.
--   §5 search_path durci (pg_catalog) des fonctions plancher de prix :
--      formules, seuils et arrondis INCHANGÉS (800/1 200 F, 600+90/km).
--   §6 dispatch : offres des livreurs devenus inéligibles (GPS périmé,
--      hors ligne, suspendu, non vérifié, sans abonnement) supersédées
--      avant comptage (top-up immédiat) ; RPC publique scopée : client
--      avec demande en attente ou livreur éligible, throttle 5 s/utilisateur.
--
-- CE QUE CE FICHIER NE TOUCHE PAS : paiements SasPay/MTN Money/Wave,
-- activation d'abonnement (automatique sur paiement confirmé uniquement),
-- tarifs/plancher (valeurs), push FCM rang 20 (le trigger
-- trg_push_on_offer sur delivery_offers continue de remplir la file à
-- chaque offre créée par §6), mot de passe oublié rang 21, RLS.
-- Fonctions présentes en production mais absentes de la chaîne du dépôt
-- (divergence connue, cf. rang 19) : courier_presence_guard,
-- subscription_active_for_courier, soutra_price_floor(5 args),
-- enforce_delivery_price_floor — CREATE OR REPLACE les aligne ; sur base
-- neuve elles sont créées (le trigger de présence n'est créé que s'il
-- n'existe pas déjà, pour ne jamais doubler le throttle en production).
-- ════════════════════════════════════════════════════════════════════════

-- ═══ §0. Prérequis : vérifier AVANT tout, enregistrer le rang 22 à la fin ══
do $$
declare v_max integer; v_missing text;
begin
  if to_regclass('public.schema_migrations') is null then
    raise exception 'Prérequis rang 22 absent : registre schema_migrations introuvable (chaîne 1→21 requise).';
  end if;
  select coalesce(max(rank),0) into v_max from public.schema_migrations;
  if v_max > 22 then
    raise exception 'Rang 22 déjà dépassé (rang % appliqué) : réapplication interdite.', v_max;
  end if;
  select string_agg(e.name, ', ') into v_missing
    from (values ('migration_rang19_2026-12-15.sql',19),
                 ('migration_rang20_2026-12-15.sql',20),
                 ('migration_rang21_2026-12-15.sql',21)) as e(name,rank)
   where not exists (select 1 from public.schema_migrations m
                      where m.name=e.name and m.rank>=e.rank);
  if v_missing is not null then
    raise exception 'Prérequis rang 22 absents : %', v_missing;
  end if;
end $$;

-- ═══ §1. Garde de présence GPS (PR#1 064709 + 065738, état final) ═════════
-- `verified` est le drapeau d'éligibilité canonique du dispatch ;
-- verification_status contient des libellés de workflow (valide_admin,
-- valide_ia) : exiger le littéral 'verifie' rejetait des livreurs valides
-- (en ligne à l'écran, positions jetées en silence côté serveur).
CREATE OR REPLACE FUNCTION public.courier_presence_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid();
  c record;
begin
  if v_uid is not null and not public.is_admin() then
    new.courier_id := v_uid;
  end if;

  if new.updated_at is null or new.updated_at > now() then
    new.updated_at := now();
  end if;

  -- Confiance NON posable par l'appelant (rang 15, C1) : le GUC
  -- soutra.trusted n'est volontairement PAS lu ici (adaptation PR#1) —
  -- une RPC le posant dans la même transaction neutraliserait ce garde.
  if v_uid is null
     or coalesce(auth.role(), '') = 'service_role'
     or public.is_admin() then
    return new;
  end if;

  select * into c
    from public.couriers
   where id = new.courier_id;

  if not found
     or not coalesce(c.verified, false)
     or coalesce(c.suspended, true)
     or not public.soutra_courier_dossier_complete_internal(c.id)
     or not public.soutra_has_usable_subscription_internal(c.id) then
    update public.couriers
       set online = false
     where id = new.courier_id;
    return null;
  end if;

  if tg_op = 'UPDATE'
     and not public.soutra_throttle('courier_position', 5) then
    return null;
  end if;

  return new;
end;
$function$;

-- Trigger créé seulement s'il n'existe pas déjà (production : le trigger
-- historique pointe déjà sur cette fonction — en créer un second
-- doublerait le throttle et jetterait les upserts). Base neuve : créé ici.
do $$
begin
  if not exists (
    select 1
      from pg_trigger t
      join pg_proc p on p.oid = t.tgfoid
     where t.tgrelid = 'public.courier_positions'::regclass
       and not t.tgisinternal
       and p.proname = 'courier_presence_guard'
  ) then
    create trigger courier_presence_guard_trg
      before insert or update on public.courier_positions
      for each row execute function public.courier_presence_guard();
  end if;
end $$;

-- ═══ §2. Éligibilité : GPS serveur frais (< 2 min) exigé (PR#1 065054) ════
CREATE OR REPLACE FUNCTION public.soutra_courier_can_accept_internal(p_courier uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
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
       and exists (
         select 1
           from public.courier_positions cp
          where cp.courier_id = c.id
            and cp.updated_at > now() - interval '2 minutes'
            and cp.updated_at <= now()
       )
  );
$function$;

CREATE OR REPLACE FUNCTION public.soutra_courier_is_online_internal(p_courier uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  select exists (
    select 1
      from public.couriers c
     where c.id = p_courier
       and c.online
       and not c.suspended
       and c.last_seen_at is not null
       and c.last_seen_at > now() - interval '2 minutes'
       and exists (
         select 1
           from public.courier_positions cp
          where cp.courier_id = c.id
            and cp.updated_at > now() - interval '2 minutes'
            and cp.updated_at <= now()
       )
  );
$function$;

revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_courier_can_accept_internal(uuid)
  to service_role;
revoke all on function public.soutra_courier_is_online_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_courier_is_online_internal(uuid)
  to service_role;

-- ═══ §3. Passage en ligne : intention compatible (PR#1 065937, final) ═════
-- Le drapeau online = intention du livreur ; la disponibilité dispatch
-- est jugée séparément par §2 (GPS frais). Corps identique au rang 16,
-- réaffirmé pour que l'état final de la PR soit explicite dans la chaîne.
CREATE OR REPLACE FUNCTION public.courier_set_online(p_online boolean)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
  c public.couriers%rowtype;
begin
  select * into c from public.couriers where id = auth.uid() for update;
  if not found then return 'not_courier'; end if;
  perform set_config('soutra.trusted', 'true', true);

  if not coalesce(p_online, false) then
    update public.couriers set online = false, last_seen_at = now()
     where id = auth.uid();
    update public.delivery_offers
       set status = 'superseded', responded_at = now()
     where courier_id = auth.uid()
       and status = 'offered' and expires_at > now();
    perform public.soutra_dispatch_pending_deliveries();
    return 'ok';
  end if;

  if c.suspended then
    update public.couriers set online = false where id = auth.uid();
    return 'suspended';
  end if;
  if not public.courier_dossier_complete(auth.uid()) then
    update public.couriers set online = false where id = auth.uid();
    return 'incomplete_dossier';
  end if;
  if not c.verified
     or public.soutra_has_unlifted_refusal(auth.uid()) then
    update public.couriers set online = false where id = auth.uid();
    return 'not_verified';
  end if;
  perform public.soutra_apply_deferred_credit(auth.uid());
  if not public.soutra_has_usable_subscription(auth.uid()) then
    update public.couriers set online = false where id = auth.uid();
    return 'no_active_subscription';
  end if;

  update public.couriers set online = true, last_seen_at = now()
   where id = auth.uid();
  return 'ok';
end;
$function$;

revoke all on function public.courier_set_online(boolean)
  from public, anon;
grant execute on function public.courier_set_online(boolean)
  to authenticated;

-- ═══ §4. Statut dispatch / offres / abonnement scopés (PR#1 065211+065228) ═
CREATE OR REPLACE FUNCTION public.get_dispatch_status(p_delivery uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
  d public.deliveries%rowtype;
begin
  if auth.uid() is null then
    return null;
  end if;

  select * into d
    from public.deliveries
   where id = p_delivery;
  if not found then
    return null;
  end if;

  if not (
    d.client_id = auth.uid()
    or coalesce(d.courier_id = auth.uid(), false)
    or public.is_admin()
    or exists (
      select 1
        from public.delivery_offers o
       where o.delivery_id = p_delivery
         and o.courier_id = auth.uid()
    )
  ) then
    return null;
  end if;

  perform public.dispatch_pending_deliveries();

  select * into d
    from public.deliveries
   where id = p_delivery;
  if not found then
    return null;
  end if;

  return jsonb_build_object(
    'wave', d.dispatch_wave,
    'offered_count', (
      select count(distinct courier_id)
        from public.delivery_offers
       where delivery_id = p_delivery
    ),
    'active_offers', (
      select count(*)
        from public.delivery_offers
       where delivery_id = p_delivery
         and status = 'offered'
         and expires_at > now()
    ),
    'dispatch_open', d.dispatch_open
  );
end;
$function$;

revoke all on function public.get_dispatch_status(uuid) from public, anon;
grant execute on function public.get_dispatch_status(uuid)
  to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_my_offers()
RETURNS TABLE(
  delivery_id uuid,
  wave integer,
  offered_at timestamp with time zone,
  expires_at timestamp with time zone,
  distance_km double precision
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
begin
  if auth.uid() is null
     or not public.soutra_courier_can_accept_internal(auth.uid()) then
    return;
  end if;

  perform public.dispatch_pending_deliveries();

  return query
    select o.delivery_id, o.wave, o.offered_at, o.expires_at, o.distance_km
      from public.delivery_offers o
      join public.deliveries d on d.id = o.delivery_id
     where o.courier_id = auth.uid()
       and o.status = 'offered'
       and o.expires_at > now()
       and d.status = 'en_attente'
     order by o.expires_at;
end;
$function$;

revoke all on function public.get_my_offers() from public, anon;
grant execute on function public.get_my_offers()
  to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.subscription_active_for_courier(p_courier uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  select public.soutra_helper_allowed(p_courier)
     and exists (
       select 1
         from public.subscriptions s
         join public.couriers c on c.id = s.courier_id
        where s.courier_id = p_courier
          and s.status = 'actif'
          and s.ends_at is not null
          and s.ends_at > now()
          and s.suspension_frozen_since is null
          and not coalesce(c.suspended, false)
     );
$function$;

-- ═══ §5. Plancher de prix : search_path durci, valeurs inchangées (070050) ═
CREATE OR REPLACE FUNCTION public.soutra_price_floor(
  p_haversine_km double precision,
  p_speed text
)
RETURNS integer
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO 'pg_catalog'
AS $function$
declare
  v_standard integer;
begin
  v_standard := greatest(800,
    ceil((600 + 90 * greatest(coalesce(p_haversine_km, 0), 0))
         / 50.0)::integer * 50);
  if p_speed = 'urgent' then
    return greatest(1200, ceil(v_standard * 1.5 / 50.0)::integer * 50);
  end if;
  return v_standard;
end;
$function$;

CREATE OR REPLACE FUNCTION public.soutra_price_floor(
  p_pickup_lat double precision,
  p_pickup_lng double precision,
  p_drop_lat double precision,
  p_drop_lng double precision,
  p_urgent boolean
)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog'
AS $function$
  with d as (
    select 6371 * 2 * asin(least(1, sqrt(
             power(sin(radians(p_drop_lat - p_pickup_lat) / 2), 2)
             + cos(radians(p_pickup_lat)) * cos(radians(p_drop_lat))
               * power(sin(radians(p_drop_lng - p_pickup_lng) / 2), 2)
           ))) as km
  ), s as (
    select greatest(800, ceil((600 + 90 * km) / 50.0) * 50)::integer
             as standard
    from d
  )
  select case when coalesce(p_urgent, false)
              then greatest(1200, ceil(standard * 1.5 / 50.0) * 50)::integer
              else standard end
  from s;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_delivery_price_floor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog'
AS $function$
declare
  lat1 double precision := radians(new.pickup_lat);
  lat2 double precision := radians(new.dropoff_lat);
  dlat double precision := radians(new.dropoff_lat - new.pickup_lat);
  dlng double precision := radians(new.dropoff_lng - new.pickup_lng);
  a double precision;
  km double precision;
  floor_price integer;
begin
  if new.pickup_lat is null or new.pickup_lng is null
     or new.dropoff_lat is null or new.dropoff_lng is null then
    if new.price < 800 then
      raise exception 'Prix inférieur au minimum de 800 F';
    end if;
    return new;
  end if;
  a := sin(dlat / 2) ^ 2 + cos(lat1) * cos(lat2) * sin(dlng / 2) ^ 2;
  km := 6371 * 2 * asin(least(1, sqrt(a)));
  floor_price := (ceil((600 + 90 * km * 0.9) / 50.0) * 50)::integer;
  if floor_price < 800 then
    floor_price := 800;
  end if;
  if new.price < floor_price then
    raise exception 'Prix % F inférieur au plancher autorisé % F pour cette distance', new.price, floor_price;
  end if;
  return new;
end;
$function$;

revoke all on function public.soutra_price_floor(double precision, text)
  from public, anon;
grant execute on function public.soutra_price_floor(double precision, text)
  to authenticated, service_role;

-- ═══ §6. Dispatch scopé + expiration GPS périmé (PR#1 070443, final) ══════
CREATE OR REPLACE FUNCTION public.soutra_dispatch_pending_deliveries()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  d        public.deliveries%rowtype;
  v_wave   integer;
  v_size   integer;
  v_active integer;
  v_made   integer;
  v_total  integer := 0;
  v_age    interval;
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
    -- Hors ligne / GPS périmé / suspendu / non vérifié : l'offre ne
    -- bloque plus la vague, le top-up ci-dessous remplace le livreur.
    update public.delivery_offers o
       set status = 'superseded', responded_at = now()
      from public.couriers c
     where o.delivery_id = d.id
       and o.courier_id = c.id
       and o.status = 'offered'
       and o.expires_at > now()
       and not public.soutra_courier_can_accept_internal(c.id);

    select count(*) into v_active
      from public.delivery_offers
     where delivery_id = d.id and status = 'offered'
       and expires_at > now();
    v_age := now() - coalesce(d.pending_since, d.created_at);

    if d.dispatch_wave <= 0 then
      v_wave := 1;
    elsif v_active = 0
          and exists (select 1 from public.delivery_offers
                       where delivery_id = d.id
                         and wave = d.dispatch_wave) then
      -- Vague réellement offerte et terminée (refus/expirations) :
      -- avancer, ou ouvrir après la vague 3.
      if d.dispatch_wave >= 3 then
        update public.deliveries set dispatch_open = true where id = d.id;
        continue;
      end if;
      v_wave := d.dispatch_wave + 1;
    else
      -- Vague en cours (top-up) ou vague vide jamais offerte (réessai
      -- de la même vague, jamais brûlée par les polls).
      v_wave := d.dispatch_wave;
    end if;
    v_size := case v_wave when 1 then 3 when 2 then 5 when 3 then 10
                          else 10 end;
    if v_active >= v_size then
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
       -- Ville déclarée ≠ position réelle : GPS frais hors rayon ville
       -- = inéligible pour cette ville (pas d'offre fantôme).
       and (cp.updated_at is null
            or cp.updated_at <= now() - interval '5 minutes'
            or public.soutra_point_in_city(d.city, cp.lat, cp.lng)
            or not exists (select 1 from public.soutra_city_center(d.city)))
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
     limit v_size - v_active
    on conflict (delivery_id, courier_id) do nothing;
    get diagnostics v_made = row_count;

    if v_made > 0 then
      update public.deliveries
         set dispatch_wave = v_wave, dispatch_wave_at = now()
       where id = d.id;
      v_total := v_total + v_made;
    elsif v_active = 0 and v_age > interval '120 seconds' then
      -- Personne d'éligible après 120 s : ouverture à tous les
      -- éligibles de la ville (accept_delivery revérifie tout).
      update public.deliveries
         set dispatch_wave = v_wave, dispatch_open = true
       where id = d.id;
    else
      -- Vague vide pas encore ouverte : mémoriser la vague tentée sans
      -- l'avancer ; le prochain dispatch réessaiera la même vague.
      update public.deliveries
         set dispatch_wave = v_wave,
             dispatch_wave_at = coalesce(dispatch_wave_at, now())
       where id = d.id;
    end if;
  end loop;

  return v_total;
end;
$function$;

CREATE OR REPLACE FUNCTION public.dispatch_pending_deliveries()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is not null and not public.is_admin() then
    if not exists (
      select 1
        from public.deliveries d
       where d.client_id = v_uid
         and d.status = 'en_attente'
         and coalesce(d.pending_deadline_at,
                      coalesce(d.pending_since, d.created_at)
                        + interval '15 minutes') > now()
    ) and not public.soutra_courier_can_accept_internal(v_uid) then
      return 0;
    end if;

    if not public.soutra_throttle('dispatch_pending_deliveries_user', 5) then
      return 0;
    end if;
  end if;

  return public.soutra_dispatch_pending_deliveries();
end;
$function$;

REVOKE ALL ON FUNCTION public.dispatch_pending_deliveries()
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dispatch_pending_deliveries()
  TO authenticated, service_role;

revoke all on function public.soutra_dispatch_pending_deliveries()
  from public, anon, authenticated;
grant execute on function public.soutra_dispatch_pending_deliveries()
  to service_role;

-- Réaffirmations rang 15 (contrat, comme aux rangs 17 à 21)
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
revoke all on function public.soutra_courier_can_take_delivery_internal(
  uuid, uuid) from public, anon, authenticated;

insert into public.schema_migrations (name, rank)
values ('migration_rang22_2026-12-15.sql', 22)
on conflict (name) do update set rank = excluded.rank;
notify pgrst, 'reload schema';
select
  exists (select 1 from public.schema_migrations
           where rank=22 and name='migration_rang22_2026-12-15.sql')
    as rang_22_enregistre,
  has_function_privilege('anon',
    'public.dispatch_pending_deliveries()','execute') as dispatch_anon,
  has_function_privilege('authenticated',
    'public.dispatch_pending_deliveries()','execute') as dispatch_authenticated,
  has_function_privilege('authenticated',
    'public.soutra_dispatch_pending_deliveries()','execute')
    as dispatch_interne_authenticated,
  has_function_privilege('authenticated',
    'public.soutra_courier_can_accept_internal(uuid)','execute')
    as can_accept_interne_authenticated,
  (select count(*) from pg_trigger t
     join pg_proc p on p.oid = t.tgfoid
    where t.tgrelid = 'public.courier_positions'::regclass
      and not t.tgisinternal
      and p.proname = 'courier_presence_guard')
    as triggers_presence_guard,
  public.soutra_price_floor(10::double precision, 'standard')
    as plancher_10km_standard,
  public.soutra_price_floor(10::double precision, 'urgent')
    as plancher_10km_urgent;

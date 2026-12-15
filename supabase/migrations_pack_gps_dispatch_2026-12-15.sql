-- SOUTRAMOTOR — Correctifs GPS / dispatch (PR #1), a executer APRES les rangs 1 a 22.
-- Ordre identique a la PR d'origine ; chaque bloc est idempotent autant que possible.
-- Ne touche a aucun paiement.


-- ===== 20261215064709_fix_courier_presence_guard_verified_flag_and_subscription.sql =====
-- Fix GPS presence guard: use the canonical verified flag and the same
-- subscription eligibility rule as dispatch / courier_set_online.
--
-- Before this migration, a valid admin-verified courier with
-- verification_status='valide_admin' was rejected because the guard required
-- verification_status='verifie'. The active courier could therefore appear
-- online in the UI while GPS upserts were silently discarded.
--
-- Safe rollback: restore the previous courier_presence_guard() definition
-- from the migration history entry immediately before this migration.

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

  -- Trusted context (SQL direct, service_role, cron): no user guard.
  if v_uid is null
     or coalesce(current_setting('soutra.trusted', true), '') = 'true'
     or public.is_admin() then
    return new;
  end if;

  select * into c
    from public.couriers
   where id = new.courier_id;

  -- verified is the authoritative eligibility flag used by dispatch.
  -- verification_status contains workflow labels such as valide_admin
  -- and valide_ia; requiring the literal 'verifie' rejects valid couriers.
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

  if not public.soutra_throttle('courier_position', 5) then
    return null;
  end if;

  return new;
end;
$function$;

-- ===== 20261215065054_require_fresh_gps_for_courier_availability.sql =====
-- Require a fresh server-side GPS fix before a courier can become
-- dispatch-eligible. This prevents stale/no-location couriers from being
-- treated as currently available, even if they keep a heartbeat alive.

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

  if not exists (
    select 1
      from public.courier_positions cp
     where cp.courier_id = auth.uid()
       and cp.updated_at > now() - interval '2 minutes'
       and cp.updated_at <= now()
  ) then
    update public.couriers set online = false where id = auth.uid();
    return 'gps_required';
  end if;

  update public.couriers set online = true, last_seen_at = now()
   where id = auth.uid();
  return 'ok';
end;
$function$;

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

-- ===== 20261215065211_restrict_dispatch_triggers_and_subscription_status_lookup.sql =====
-- Tighten access to global dispatch helpers and avoid side effects
-- before checking whether the caller owns or participates in a delivery.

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
     or not exists (
       select 1 from public.couriers c where c.id = auth.uid()
     ) then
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

REVOKE ALL ON FUNCTION public.dispatch_pending_deliveries()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dispatch_pending_deliveries()
  TO service_role;

-- ===== 20261215065228_require_available_courier_for_offer_poll.sql =====
-- Only currently available couriers may trigger a dispatch poll.
-- "Available" includes verified, online, fresh heartbeat, fresh GPS,
-- complete dossier, active subscription and not suspended.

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

-- ===== 20261215065738_fix_gps_upsert_throttle_double_execution.sql =====
-- PostgREST upsert invokes both BEFORE INSERT and BEFORE UPDATE
-- triggers when a courier_positions row already exists. Throttle only the
-- UPDATE phase so one upsert consumes one rate-limit slot.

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

  if v_uid is null
     or coalesce(current_setting('soutra.trusted', true), '') = 'true'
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

-- ===== 20261215065937_keep_online_intent_compatible_while_gating_dispatch_on_fresh_gps.sql =====
-- Preserve compatibility with the currently deployed client, which calls
-- courier_set_online(true) before its first courier_heartbeat / GPS upsert.
-- The online flag is the courier's intent; server dispatch availability is
-- independently gated by a fresh GPS fix in the internal eligibility checks.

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

-- ===== 20261215070050_harden_search_path_price_floor_functions.sql =====
-- Harden the function search_path without changing any pricing formula,
-- thresholds, rounding, or delivery price values. All called functions in
-- these bodies are PostgreSQL built-ins, so pg_catalog is sufficient.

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

-- ===== 20261215070443_scope_dispatch_rpc_and_expire_offers_for_stale_gps.sql =====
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

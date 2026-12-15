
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

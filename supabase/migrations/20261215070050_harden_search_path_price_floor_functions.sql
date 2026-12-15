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

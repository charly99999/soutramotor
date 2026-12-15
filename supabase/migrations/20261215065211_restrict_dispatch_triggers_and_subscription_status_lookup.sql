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

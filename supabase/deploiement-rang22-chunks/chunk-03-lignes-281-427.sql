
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

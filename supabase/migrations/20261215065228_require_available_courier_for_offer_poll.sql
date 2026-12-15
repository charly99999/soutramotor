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

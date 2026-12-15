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

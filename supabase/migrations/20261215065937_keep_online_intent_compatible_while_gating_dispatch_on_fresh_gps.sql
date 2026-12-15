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

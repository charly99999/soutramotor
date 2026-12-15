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

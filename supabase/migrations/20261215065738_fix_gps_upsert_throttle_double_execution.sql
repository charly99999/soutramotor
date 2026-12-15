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


-- Trigger créé seulement s'il n'existe pas déjà (production : le trigger
-- historique pointe déjà sur cette fonction — en créer un second
-- doublerait le throttle et jetterait les upserts). Base neuve : créé ici.
do $$
begin
  if not exists (
    select 1
      from pg_trigger t
      join pg_proc p on p.oid = t.tgfoid
     where t.tgrelid = 'public.courier_positions'::regclass
       and not t.tgisinternal
       and p.proname = 'courier_presence_guard'
  ) then
    create trigger courier_presence_guard_trg
      before insert or update on public.courier_positions
      for each row execute function public.courier_presence_guard();
  end if;
end $$;

-- ═══ §2. Éligibilité : GPS serveur frais (< 2 min) exigé (PR#1 065054) ════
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

revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_courier_can_accept_internal(uuid)
  to service_role;
revoke all on function public.soutra_courier_is_online_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_courier_is_online_internal(uuid)
  to service_role;

-- ═══ §3. Passage en ligne : intention compatible (PR#1 065937, final) ═════
-- Le drapeau online = intention du livreur ; la disponibilité dispatch
-- est jugée séparément par §2 (GPS frais). Corps identique au rang 16,
-- réaffirmé pour que l'état final de la PR soit explicite dans la chaîne.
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

revoke all on function public.courier_set_online(boolean)
  from public, anon;
grant execute on function public.courier_set_online(boolean)
  to authenticated;

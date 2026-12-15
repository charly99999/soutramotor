
CREATE OR REPLACE FUNCTION public.dispatch_pending_deliveries()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is not null and not public.is_admin() then
    if not exists (
      select 1
        from public.deliveries d
       where d.client_id = v_uid
         and d.status = 'en_attente'
         and coalesce(d.pending_deadline_at,
                      coalesce(d.pending_since, d.created_at)
                        + interval '15 minutes') > now()
    ) and not public.soutra_courier_can_accept_internal(v_uid) then
      return 0;
    end if;

    if not public.soutra_throttle('dispatch_pending_deliveries_user', 5) then
      return 0;
    end if;
  end if;

  return public.soutra_dispatch_pending_deliveries();
end;
$function$;

REVOKE ALL ON FUNCTION public.dispatch_pending_deliveries()
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dispatch_pending_deliveries()
  TO authenticated, service_role;

revoke all on function public.soutra_dispatch_pending_deliveries()
  from public, anon, authenticated;
grant execute on function public.soutra_dispatch_pending_deliveries()
  to service_role;

-- Réaffirmations rang 15 (contrat, comme aux rangs 17 à 21)
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
revoke all on function public.soutra_courier_can_take_delivery_internal(
  uuid, uuid) from public, anon, authenticated;

insert into public.schema_migrations (name, rank)
values ('migration_rang22_2026-12-15.sql', 22)
on conflict (name) do update set rank = excluded.rank;
notify pgrst, 'reload schema';
select
  exists (select 1 from public.schema_migrations
           where rank=22 and name='migration_rang22_2026-12-15.sql')
    as rang_22_enregistre,
  has_function_privilege('anon',
    'public.dispatch_pending_deliveries()','execute') as dispatch_anon,
  has_function_privilege('authenticated',
    'public.dispatch_pending_deliveries()','execute') as dispatch_authenticated,
  has_function_privilege('authenticated',
    'public.soutra_dispatch_pending_deliveries()','execute')
    as dispatch_interne_authenticated,
  has_function_privilege('authenticated',
    'public.soutra_courier_can_accept_internal(uuid)','execute')
    as can_accept_interne_authenticated,
  (select count(*) from pg_trigger t
     join pg_proc p on p.oid = t.tgfoid
    where t.tgrelid = 'public.courier_positions'::regclass
      and not t.tgisinternal
      and p.proname = 'courier_presence_guard')
    as triggers_presence_guard,
  public.soutra_price_floor(10::double precision, 'standard')
    as plancher_10km_standard,
  public.soutra_price_floor(10::double precision, 'urgent')
    as plancher_10km_urgent;

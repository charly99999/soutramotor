  end if;
  return 'ok';
end;
$$;
revoke all on function public.complete_push_notification(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.complete_push_notification(uuid, text, text)
  to service_role;

-- Jeton mort (UNREGISTERED / invalid) : désactivé immédiatement pour ne
-- plus jamais lui envoyer ; échec transitoire : compteur, coupure à 5.
create or replace function public.report_push_token_result(
  p_token text,
  p_ok boolean,
  p_invalid boolean default false,
  p_error text default null)
returns text
language plpgsql security definer set search_path = public
as $$
begin
  if p_ok then
    update public.device_push_tokens
       set failure_count = 0, last_error = null, last_seen_at = now(),
           updated_at = now()
     where token = p_token;
  elsif p_invalid then
    update public.device_push_tokens
       set enabled = false, failure_count = failure_count + 1,
           last_error = left(coalesce(p_error, 'invalid_token'), 500),
           updated_at = now()
     where token = p_token;
  else
    update public.device_push_tokens
       set failure_count = failure_count + 1,
           enabled = failure_count + 1 < 5,
           last_error = left(coalesce(p_error, 'send_failed'), 500),
           updated_at = now()
     where token = p_token;
  end if;
  return 'ok';
end;
$$;
revoke all on function public.report_push_token_result(text, boolean, boolean, text)
  from public, anon, authenticated;
grant execute on function public.report_push_token_result(text, boolean, boolean, text)
  to service_role;

-- Compteurs HONNÊTES pour l'écran client : « livreurs alertés » seulement
-- quand FCM a accepté au moins un envoi (sent). Réservé au client
-- propriétaire de la course (ou admin).
create or replace function public.get_delivery_push_status(p_delivery uuid)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_client uuid;
  v_is_admin boolean;
  v_sent integer;
  v_pending integer;
  v_failed integer;
begin
  if v_uid is null then return null; end if;
  select client_id into v_client from public.deliveries where id = p_delivery;
  if v_client is null then return null; end if;
  select coalesce(is_admin, false) into v_is_admin
    from public.profiles where id = v_uid;
  if v_client <> v_uid and not coalesce(v_is_admin, false) then
    return null;
  end if;
  select
    count(*) filter (where status = 'sent'),
    count(*) filter (where status in ('pending', 'sending')),
    count(*) filter (where status in ('failed', 'skipped'))
    into v_sent, v_pending, v_failed
    from public.push_notifications
   where delivery_id = p_delivery and kind = 'new_offer';
  return jsonb_build_object(
    'offers_alerted', coalesce(v_sent, 0),
    'offers_pending', coalesce(v_pending, 0),
    'offers_failed', coalesce(v_failed, 0));
end;
$$;
revoke all on function public.get_delivery_push_status(uuid) from public, anon;
grant execute on function public.get_delivery_push_status(uuid)
  to authenticated, service_role;

-- Purge bornée (appelée par l'Edge Function au plus 1 fois/heure) :
-- file terminale > 30 jours supprimée, jetons désactivés > 90 jours.
create or replace function public.purge_push_notifications()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  v_n integer;
begin
  delete from public.push_notifications
   where status in ('sent', 'failed', 'skipped')
     and created_at < now() - interval '30 days';
  get diagnostics v_n = row_count;
  delete from public.device_push_tokens
   where not enabled and updated_at < now() - interval '90 days';
  return v_n;
end;
$$;
revoke all on function public.purge_push_notifications()
  from public, anon, authenticated;
grant execute on function public.purge_push_notifications() to service_role;

-- ═══ §6. Réaffirmations rang 15 (contrat, comme aux rangs 17 à 19) ══════
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
revoke all on function public.soutra_courier_can_take_delivery_internal(
  uuid, uuid) from public, anon, authenticated;

-- ═══ §7. Enregistrement du rang + contrôles finaux ════════════════════════
insert into public.schema_migrations (name, rank)
values ('migration_rang20_2026-12-15.sql', 20)
on conflict (name) do update set rank = excluded.rank;

notify pgrst, 'reload schema';

select
  exists (select 1 from public.schema_migrations
           where rank = 20
             and name = 'migration_rang20_2026-12-15.sql')
    as rang_20_enregistre,
  to_regclass('public.device_push_tokens') is not null
    as table_jetons_presente,
  to_regclass('public.push_notifications') is not null
    as table_file_presente,
  has_table_privilege('authenticated', 'public.device_push_tokens', 'select')
    as jetons_lisibles_direct,
  has_table_privilege('authenticated', 'public.push_notifications', 'select')
    as file_lisible_direct,
  has_function_privilege('authenticated',
    'public.register_push_token(text,text,text,text)', 'execute')
    as register_auth,
  has_function_privilege('authenticated',
    'public.claim_push_batch(integer,uuid)', 'execute')
    as claim_auth,
  has_function_privilege('service_role',
    'public.claim_push_batch(integer,uuid)', 'execute')
    as claim_service,
  (select count(*) from pg_trigger
    where tgname in ('trg_push_on_offer', 'trg_push_on_delivery_status')
      and not tgisinternal) as declencheurs_push;

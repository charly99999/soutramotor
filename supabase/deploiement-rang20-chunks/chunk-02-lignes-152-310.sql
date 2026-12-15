grant select, insert, update, delete
  on table public.push_notifications to service_role;

-- ═══ §3. RPC app connectée : enregistrer / retirer / état de SON jeton ════
-- L'identité vient de auth.uid() : impossible d'enregistrer un jeton pour
-- quelqu'un d'autre. Un même jeton réenregistré par un autre compte (télé-
-- phone revendu, déconnexion oubliée) est réassigné au compte courant :
-- l'ancien compte ne reçoit plus rien sur cet appareil.
create or replace function public.register_push_token(
  p_platform text,
  p_token text,
  p_device_label text default null,
  p_app_version text default null)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then return 'not_authenticated'; end if;
  if p_platform not in ('android', 'web', 'ios') then return 'bad_platform'; end if;
  if p_token is null or char_length(trim(p_token)) < 20
     or char_length(p_token) > 4096 then
    return 'bad_token';
  end if;
  if not exists (select 1 from public.profiles where id = v_uid) then
    return 'no_profile';
  end if;
  -- Plafond anti-abus : 10 appareils actifs par compte.
  if (select count(*) from public.device_push_tokens
       where user_id = v_uid and enabled and token <> trim(p_token)) >= 10 then
    return 'too_many_devices';
  end if;
  insert into public.device_push_tokens
    (user_id, platform, token, enabled, device_label, app_version,
     failure_count, last_error, last_seen_at, updated_at)
  values
    (v_uid, p_platform, trim(p_token), true,
     nullif(left(coalesce(p_device_label, ''), 120), ''),
     nullif(left(coalesce(p_app_version, ''), 40), ''),
     0, null, now(), now())
  on conflict (token) do update set
    user_id = excluded.user_id,
    platform = excluded.platform,
    enabled = true,
    device_label = excluded.device_label,
    app_version = excluded.app_version,
    failure_count = 0,
    last_error = null,
    last_seen_at = now(),
    updated_at = now();
  return 'ok';
end;
$$;
revoke all on function public.register_push_token(text, text, text, text)
  from public, anon;
grant execute on function public.register_push_token(text, text, text, text)
  to authenticated, service_role;

create or replace function public.unregister_push_token(p_token text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then return 'not_authenticated'; end if;
  delete from public.device_push_tokens
   where user_id = v_uid and token = trim(coalesce(p_token, ''));
  return 'ok';
end;
$$;
revoke all on function public.unregister_push_token(text) from public, anon;
grant execute on function public.unregister_push_token(text)
  to authenticated, service_role;

-- État honnête pour l'interface : combien d'appareils actifs pour MOI.
create or replace function public.get_push_device_status()
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_count integer;
begin
  if v_uid is null then return jsonb_build_object('devices', 0); end if;
  select count(*) into v_count
    from public.device_push_tokens
   where user_id = v_uid and enabled;
  return jsonb_build_object('devices', v_count);
end;
$$;
revoke all on function public.get_push_device_status() from public, anon;
grant execute on function public.get_push_device_status()
  to authenticated, service_role;

-- ═══ §4. Mise en file + déclencheurs ══════════════════════════════════════
create or replace function public.soutra_enqueue_push(
  p_recipient uuid,
  p_delivery uuid,
  p_kind text,
  p_title text,
  p_body text,
  p_data jsonb,
  p_dedupe text)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_inserted integer;
begin
  if p_recipient is null then return false; end if;
  insert into public.push_notifications
    (dedupe_key, recipient_user_id, delivery_id, kind, title, body, data)
  values
    (p_dedupe, p_recipient, p_delivery, p_kind, p_title, p_body,
     coalesce(p_data, '{}'::jsonb))
  on conflict (dedupe_key) do nothing;
  get diagnostics v_inserted = row_count;
  return v_inserted > 0;
end;
$$;
revoke all on function public.soutra_enqueue_push(uuid, uuid, text, text, text, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.soutra_enqueue_push(uuid, uuid, text, text, text, jsonb, text)
  to service_role;

-- Offre de dispatch créée → alerte au livreur offert. Contenu minimal :
-- prix et ville, jamais adresse/téléphone/code (confidentialité + écran
-- verrouillé). L'offre expire en 30 s : l'Edge Function pose un TTL court.
create or replace function public.soutra_push_on_offer()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_price integer;
  v_city text;
  v_speed text;
begin
  if new.status <> 'offered' then return new; end if;
  select price, city, coalesce(speed, 'standard')
    into v_price, v_city, v_speed
    from public.deliveries where id = new.delivery_id;
  if v_price is null then return new; end if;
  perform public.soutra_enqueue_push(
    new.courier_id,
    new.delivery_id,
    'new_offer',
    '🚨 NOUVELLE COURSE SOUTRAMOTOR',
    'Une livraison est disponible près de toi à ' || v_city ||
      '. Prix : ' || v_price || ' FCFA (100 % pour toi). ' ||
      'Ouvre SOUTRAMOTOR pour accepter — 30 secondes.',
    jsonb_build_object(
      'type', 'new_offer',
      'delivery_id', new.delivery_id::text,
      'offer_id', new.id::text,
      'speed', v_speed,
      'url', '/?delivery=' || new.delivery_id::text),
    'offer:' || new.id::text);

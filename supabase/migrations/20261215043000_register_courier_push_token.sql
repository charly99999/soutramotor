-- Enregistrement/rotation du jeton de l'appareil depuis la session authentifiée.
-- Le compte est déduit de auth.uid(); aucun user_id fourni par le client.
create or replace function public.register_device_push_token(
  p_token text,
  p_platform text default 'android'
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_role text;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'Authentification requise.' using errcode = '42501';
  end if;

  if p_platform is distinct from 'android' then
    raise exception 'Plateforme non autorisée.' using errcode = '22023';
  end if;

  if p_token is null or length(p_token) < 50 or length(p_token) > 4096 or p_token ~ '\s' then
    raise exception 'Jeton appareil invalide.' using errcode = '22023';
  end if;

  select role::text into v_role
  from public.profiles
  where id = v_user_id;

  if v_role is distinct from 'courier' then
    raise exception 'Seuls les livreurs peuvent enregistrer un jeton de réception.' using errcode = '42501';
  end if;

  insert into public.device_push_tokens(user_id, token, platform, updated_at)
  values (v_user_id, p_token, p_platform, now())
  on conflict (token) do update
    set user_id = excluded.user_id,
        platform = excluded.platform,
        updated_at = now();
end;
$$;

revoke all on function public.register_device_push_token(text, text) from public, anon, authenticated;
grant execute on function public.register_device_push_token(text, text) to authenticated;

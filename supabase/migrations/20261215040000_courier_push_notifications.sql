-- SOUTRAMOTOR: notifications FCM ciblées sur les offres de dispatch.
create table if not exists public.device_push_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  token text not null unique,
  platform text not null check (platform in ('android')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.device_push_tokens enable row level security;
revoke all on public.device_push_tokens from anon;
grant select, insert, update, delete on public.device_push_tokens to authenticated, service_role;
drop policy if exists device_push_tokens_select_own on public.device_push_tokens;
create policy device_push_tokens_select_own on public.device_push_tokens for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists device_push_tokens_insert_own on public.device_push_tokens;
create policy device_push_tokens_insert_own on public.device_push_tokens for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists device_push_tokens_update_own on public.device_push_tokens;
create policy device_push_tokens_update_own on public.device_push_tokens for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists device_push_tokens_delete_own on public.device_push_tokens;
create policy device_push_tokens_delete_own on public.device_push_tokens for delete to authenticated using ((select auth.uid()) = user_id);
alter table public.delivery_offers add column if not exists push_sent_at timestamptz;

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'soutramotor_fcm_hook_secret') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'soutramotor_fcm_hook_secret', 'Authentification interne du déclencheur FCM des offres livreur', null);
  end if;
end
$$;

create or replace function public.get_fcm_webhook_secret()
returns text language sql security definer set search_path = ''
as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'soutramotor_fcm_hook_secret' limit 1
$$;
revoke all on function public.get_fcm_webhook_secret() from public, anon, authenticated;
grant execute on function public.get_fcm_webhook_secret() to service_role;

create or replace function public.trigger_courier_offer_push()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare v_secret text;
begin
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'soutramotor_fcm_hook_secret' limit 1;
  if v_secret is null then
    raise warning 'SOUTRAMOTOR FCM: secret Vault absent, notification non déclenchée.';
    return new;
  end if;
  perform net.http_post(
    url := 'https://qvnhtxsyyjlzgujxhwap.supabase.co/functions/v1/send-courier-push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-soutra-hook-secret', v_secret),
    body := jsonb_build_object('offer_id', new.id),
    timeout_milliseconds := 5000
  );
  return new;
end;
$$;
drop trigger if exists delivery_offer_push_after_insert on public.delivery_offers;
create trigger delivery_offer_push_after_insert after insert on public.delivery_offers
for each row when (new.status = 'offered') execute function public.trigger_courier_offer_push();

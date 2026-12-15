-- If a courier's FCM token arrives just after dispatch, deliver any still-live
-- offers that were not sent because no device was registered yet.
create or replace function public.trigger_pending_offers_push_for_device()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_secret text;
  v_offer record;
begin
  select decrypted_secret into v_secret
  from vault.decrypted_secrets
  where name = 'soutramotor_fcm_hook_secret'
  limit 1;

  if v_secret is null then
    raise warning 'SOUTRAMOTOR FCM: secret Vault absent, relance non déclenchée.';
    return new;
  end if;

  for v_offer in
    select id
    from public.delivery_offers
    where courier_id = new.user_id
      and status = 'offered'
      and expires_at > now()
      and push_sent_at is null
  loop
    perform net.http_post(
      url := 'https://qvnhtxsyyjlzgujxhwap.supabase.co/functions/v1/send-courier-push',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-soutra-hook-secret', v_secret
      ),
      body := jsonb_build_object('offer_id', v_offer.id),
      timeout_milliseconds := 5000
    );
  end loop;

  return new;
end;
$$;

revoke all on function public.trigger_pending_offers_push_for_device() from public, anon, authenticated;
drop trigger if exists device_push_token_pending_offers on public.device_push_tokens;
create trigger device_push_token_pending_offers
  after insert or update on public.device_push_tokens
  for each row
  execute function public.trigger_pending_offers_push_for_device();

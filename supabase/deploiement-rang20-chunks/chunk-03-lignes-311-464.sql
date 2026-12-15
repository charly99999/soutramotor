  return new;
end;
$$;
revoke all on function public.soutra_push_on_offer()
  from public, anon, authenticated;
drop trigger if exists trg_push_on_offer on public.delivery_offers;
create trigger trg_push_on_offer
  after insert on public.delivery_offers
  for each row execute function public.soutra_push_on_offer();

-- Changement de statut → client prévenu à chaque étape réelle ; livreur
-- prévenu si la course est annulée/restituée. Déduplication par
-- (course, statut, livreur) : une réassignation après annulation livreur
-- renotifie légitimement, un rejeu du même statut non.
create or replace function public.soutra_push_on_delivery_status()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_title text;
  v_body text;
  v_kind text;
begin
  if new.status is not distinct from old.status then return new; end if;
  v_kind := 'delivery_' || new.status::text;
  case new.status
    when 'acceptee' then
      v_title := '🏍️ Livreur trouvé !';
      v_body := 'Un livreur a accepté ta demande et se rend au point de retrait.';
    when 'recuperee' then
      v_title := '📦 Colis récupéré';
      v_body := 'Ton colis est entre les mains du livreur.';
    when 'en_route' then
      v_title := '🛣️ Livraison en route';
      v_body := 'Le livreur est en route vers la destination.';
    when 'livree' then
      v_title := '✅ Livraison terminée';
      v_body := 'Ton colis a été livré. Merci d''utiliser SOUTRAMOTOR !';
    when 'annulee' then
      v_title := '❌ Demande annulée';
      v_body := 'Ta demande de livraison a été annulée. Tu peux en créer une nouvelle.';
    when 'a_restituer' then
      v_title := '↩️ Restitution en cours';
      v_body := 'Le livreur rapporte ton colis : suis la restitution dans l''application.';
    else
      return new;
  end case;
  perform public.soutra_enqueue_push(
    new.client_id, new.id, v_kind, v_title, v_body,
    jsonb_build_object('type', v_kind, 'delivery_id', new.id::text,
                       'url', '/?delivery=' || new.id::text),
    'delivery:' || new.id::text || ':' || new.status::text || ':' ||
      coalesce(new.courier_id::text, 'none'));
  -- Livreur assigné prévenu d'une annulation/restitution (pas de ses
  -- propres avancements : il vient de les faire).
  if new.status in ('annulee', 'a_restituer')
     and new.courier_id is not null
     and new.courier_id <> new.client_id then
    perform public.soutra_enqueue_push(
      new.courier_id, new.id, v_kind || '_courier',
      case new.status when 'annulee' then '❌ Course annulée'
                      else '↩️ Restitution demandée' end,
      case new.status when 'annulee'
        then 'Cette course a été annulée : ne te déplace plus.'
        else 'Rapporte le colis selon les instructions dans l''application.' end,
      jsonb_build_object('type', v_kind, 'delivery_id', new.id::text,
                         'url', '/?delivery=' || new.id::text),
      'delivery:' || new.id::text || ':' || new.status::text ||
        ':courier:' || new.courier_id::text);
  end if;
  return new;
end;
$$;
revoke all on function public.soutra_push_on_delivery_status()
  from public, anon, authenticated;
drop trigger if exists trg_push_on_delivery_status on public.deliveries;
create trigger trg_push_on_delivery_status
  after update of status on public.deliveries
  for each row execute function public.soutra_push_on_delivery_status();

-- ═══ §5. RPC service_role pour l'Edge Function send-push ══════════════════
-- Claim atomique : deux exécutions simultanées ne prennent jamais la même
-- ligne (SKIP LOCKED). Périmètre optionnel : une course (déclenchement par
-- l'app du client/livreur concerné, vérifié dans l'Edge Function) ou tout
-- (webhook base de données / cron avec secret). Les offres expirées et
-- les notifications trop vieilles sont closes en 'skipped', jamais
-- envoyées en retard comme si elles étaient fraîches.
create or replace function public.claim_push_batch(
  p_limit integer default 50,
  p_delivery uuid default null)
returns setof public.push_notifications
language plpgsql security definer set search_path = public
as $$
begin
  update public.push_notifications n
     set status = 'skipped', last_error = 'expired_before_send',
         updated_at = now()
   where n.status = 'pending'
     and n.created_at < now() - interval '10 minutes';
  update public.push_notifications n
     set status = 'pending', next_attempt_at = now(), updated_at = now()
   where n.status = 'sending'
     and n.claimed_at < now() - interval '2 minutes'
     and n.attempts < 5;
  return query
  update public.push_notifications n
     set status = 'sending', claimed_at = now(),
         attempts = n.attempts + 1, updated_at = now()
   where n.id in (
     select id from public.push_notifications
      where status = 'pending'
        and next_attempt_at <= now()
        and (p_delivery is null or delivery_id = p_delivery)
      order by created_at
      limit greatest(1, least(coalesce(p_limit, 50), 200))
      for update skip locked)
  returning n.*;
end;
$$;
revoke all on function public.claim_push_batch(integer, uuid)
  from public, anon, authenticated;
grant execute on function public.claim_push_batch(integer, uuid)
  to service_role;

create or replace function public.complete_push_notification(
  p_id uuid,
  p_outcome text,
  p_error text default null)
returns text
language plpgsql security definer set search_path = public
as $$
begin
  if p_outcome = 'sent' then
    update public.push_notifications
       set status = 'sent', sent_at = now(), last_error = null,
           updated_at = now()
     where id = p_id;
  elsif p_outcome = 'skipped' then
    update public.push_notifications
       set status = 'skipped', last_error = left(coalesce(p_error, 'skipped'), 500),
           updated_at = now()
     where id = p_id;
  elsif p_outcome = 'retry' then
    update public.push_notifications
       set status = case when attempts >= 5 then 'failed' else 'pending' end,
           next_attempt_at = now() + (interval '20 seconds' * greatest(1, attempts)),
           last_error = left(coalesce(p_error, 'retry'), 500),
           updated_at = now()
     where id = p_id;
  else
    update public.push_notifications
       set status = 'failed', last_error = left(coalesce(p_error, 'failed'), 500),
           updated_at = now()
     where id = p_id;

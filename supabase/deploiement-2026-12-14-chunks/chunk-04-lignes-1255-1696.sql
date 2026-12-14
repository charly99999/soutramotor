revoke all on function public.courier_can_take_delivery(uuid, uuid)
  from public, anon;
grant execute on function public.courier_can_take_delivery(uuid, uuid)
  to authenticated, service_role;
-- Dispatch interne (logique complète). Priorité d'abord, échéance absolue,
-- maximum 5 offres actives simultanées par livreur.
create or replace function public.soutra_dispatch_pending_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  d        public.deliveries%rowtype;
  v_wave   integer;
  v_size   integer;
  v_made   integer;
  v_total  integer := 0;
begin
  perform set_config('soutra.trusted', 'true', true);

  for d in
    select *
      from public.deliveries
     where status = 'en_attente'
       and not dispatch_open
       and coalesce(pending_deadline_at,
                    coalesce(pending_since, created_at)
                      + interval '15 minutes') > now()
     order by priority desc, coalesce(pending_since, created_at)
     for update skip locked
  loop
    update public.delivery_offers
       set status = 'expired', responded_at = now()
     where delivery_id = d.id
       and status = 'offered'
       and expires_at <= now();

    if exists (select 1 from public.delivery_offers
                where delivery_id = d.id
                  and status = 'offered'
                  and expires_at > now()) then
      continue;
    end if;

    v_wave := d.dispatch_wave + 1;
    v_size := case v_wave when 1 then 3 when 2 then 5 when 3 then 10
                          else 0 end;

    if v_size = 0 then
      update public.deliveries set dispatch_open = true where id = d.id;
      continue;
    end if;

    insert into public.delivery_offers
      (delivery_id, courier_id, wave, distance_km, expires_at)
    select d.id, c.id, v_wave,
           case when cp.updated_at > now() - interval '5 minutes'
                then public.soutra_haversine_km(
                       cp.lat, cp.lng, d.pickup_lat, d.pickup_lng)
           end,
           now() + interval '30 seconds'
      from public.couriers c
      left join public.courier_positions cp on cp.courier_id = c.id
     where c.city = d.city
       and c.id <> d.client_id
       and public.courier_can_accept(c.id)
       and public.courier_can_take_delivery(c.id, d.id) = 'ok'
       and (select count(*) from public.delivery_offers oa
             where oa.courier_id = c.id
               and oa.status = 'offered'
               and oa.expires_at > now()) < 5
       and not exists (select 1 from public.delivery_offers o
                        where o.delivery_id = d.id
                          and o.courier_id = c.id)
     order by coalesce(cp.updated_at > now() - interval '5 minutes', false)
                desc,
              case when cp.updated_at > now() - interval '5 minutes'
                   then public.soutra_haversine_km(
                          cp.lat, cp.lng, d.pickup_lat, d.pickup_lng)
              end asc nulls last,
              c.last_seen_at desc nulls last,
              c.id
     limit v_size
    on conflict (delivery_id, courier_id) do nothing;
    get diagnostics v_made = row_count;

    if v_made = 0 then
      update public.deliveries set dispatch_open = true where id = d.id;
    else
      update public.deliveries set dispatch_wave = v_wave where id = d.id;
      v_total := v_total + v_made;
    end if;
  end loop;

  return v_total;
end;
$$;
revoke all on function public.soutra_dispatch_pending_deliveries()
  from public, anon, authenticated;
grant execute on function public.soutra_dispatch_pending_deliveries()
  to service_role;

-- Dispatch public : freiné à 1 appel / 2 s / utilisateur (anti-DoS/coût).
create or replace function public.dispatch_pending_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
begin
  if not public.soutra_throttle('dispatch_pending_deliveries', 2) then
    return 0;
  end if;
  return public.soutra_dispatch_pending_deliveries();
end;
$$;
revoke all on function public.dispatch_pending_deliveries() from public, anon;
grant execute on function public.dispatch_pending_deliveries()
  to authenticated, service_role;

-- Refus d'offre : remplacement immédiat (dispatch interne non freiné).
create or replace function public.refuse_offer(p_delivery uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_made integer;
begin
  update public.delivery_offers o
     set status = 'refused', responded_at = now()
   where o.delivery_id = p_delivery
     and o.courier_id = auth.uid()
     and o.status = 'offered'
     and o.expires_at > now()
     and exists (select 1 from public.deliveries d
                  where d.id = p_delivery and d.status = 'en_attente');
  get diagnostics v_made = row_count;
  if v_made = 0 then
    return 'not_offered';
  end if;
  perform public.soutra_dispatch_pending_deliveries();
  return 'ok';
end;
$$;
revoke all on function public.refuse_offer(uuid) from public, anon;
grant execute on function public.refuse_offer(uuid) to authenticated;

-- Acceptation : échéance absolue respectée, garde multi-courses à jour.
create or replace function public.accept_delivery(p_delivery uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d       public.deliveries%rowtype;
  v_city  text;
  v_guard text;
begin
  if auth.uid() is null then return 'not_eligible'; end if;

  select * into d from public.deliveries
   where id = p_delivery for update;
  if not found then return 'not_found'; end if;
  if d.status <> 'en_attente' then return 'already_taken'; end if;
  if coalesce(d.pending_deadline_at,
              coalesce(d.pending_since, d.created_at)
                + interval '15 minutes') <= now() then
    return 'expired';
  end if;
  if d.client_id = auth.uid() then return 'own_delivery'; end if;

  select city into v_city from public.couriers
   where id = auth.uid() for update;
  if not found then return 'not_eligible'; end if;
  if not public.courier_can_accept(auth.uid())
     or v_city is distinct from d.city then
    return 'not_eligible';
  end if;

  if not d.dispatch_open and not public.has_active_offer(p_delivery) then
    return 'not_offered';
  end if;

  v_guard := public.courier_can_take_delivery(auth.uid(), p_delivery);
  if v_guard <> 'ok' then return v_guard; end if;

  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set courier_id = auth.uid(),
         status = 'acceptee',
         accepted_at = now()
   where id = p_delivery;

  update public.delivery_offers
     set status = 'accepted', responded_at = now()
   where delivery_id = p_delivery
     and courier_id = auth.uid()
     and status = 'offered'
     and expires_at > now();
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery
     and courier_id <> auth.uid()
     and status = 'offered'
     and expires_at > now();
  update public.delivery_offers
     set status = 'expired', responded_at = now()
   where delivery_id = p_delivery
     and status = 'offered'
     and expires_at <= now();

  return 'ok';
end;
$$;
revoke all on function public.accept_delivery(uuid) from public, anon;
grant execute on function public.accept_delivery(uuid) to authenticated;

-- Expiration définitive à l'échéance (pending_deadline_at, bornée).
create or replace function public.expire_stale_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  v_count integer;
begin
  if not public.soutra_throttle('expire_stale_deliveries', 30) then
    return 0;
  end if;
  perform set_config('soutra.trusted', 'true', true);
  with expired as (
    update public.deliveries
       set status = 'annulee',
           status_since = now(),
           admin_close_reason =
             'Expiration automatique : aucun livreur n’a accepté dans les 15 minutes.'
     where status = 'en_attente'
       and courier_id is null
       and coalesce(pending_deadline_at,
                    coalesce(pending_since, created_at)
                      + interval '15 minutes') < now()
    returning id
  ),
  superseded as (
    update public.delivery_offers o
       set status = 'superseded', responded_at = now()
      from expired e
     where o.delivery_id = e.id
       and o.status in ('offered', 'accepted')
    returning o.id
  )
  select count(*) into v_count from expired;
  return v_count;
end;
$$;
revoke all on function public.expire_stale_deliveries() from public, anon;
grant execute on function public.expire_stale_deliveries()
  to authenticated, service_role;

-- Libération des courses coincées, boucle bornée :
--   acceptee > 30 min : retour en attente prioritaire (release_count + 1,
--     échéance bornée création + 2 h) ; au 4e blocage ou échéance dépassée,
--     annulation DÉFINITIVE. Plus de boucle infinie.
--   recuperee / en_route / a_restituer > 3 h : marquée coincée une fois +
--     alerte support (colis en main : l'admin tranche, pas de réassignation).
create or replace function public.release_stuck_deliveries()
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_released integer := 0;
  v_flagged integer := 0;
  v_cancelled integer := 0;
  r record;
  v_deadline timestamptz;
begin
  if not public.soutra_throttle('release_stuck_deliveries', 30) then
    return jsonb_build_object('released', 0, 'flagged', 0,
                              'cancelled', 0, 'throttled', true);
  end if;
  perform set_config('soutra.trusted', 'true', true);

  for r in
    select id, courier_id, client_id, created_at, release_count
      from public.deliveries
     where status = 'acceptee'
       and coalesce(status_since, accepted_at, created_at)
           < now() - interval '30 minutes'
     for update skip locked
  loop
    v_deadline := least(now() + interval '15 minutes',
                        r.created_at + interval '2 hours');
    if r.release_count >= 3 or v_deadline <= now() then
      update public.deliveries
         set status = 'annulee', status_since = now(),
             admin_close_reason =
               'Annulée définitivement : course acceptée puis abandonnée plusieurs fois sans récupération.',
             closed_by_admin = false,
             cancelled_by_courier_id = r.courier_id,
             cancelled_by_courier_at = now()
       where id = r.id;
      insert into public.support_reports
        (reporter_id, delivery_id, category, message, status)
      values
        (r.client_id, r.id, 'course_coincee',
         'Course annulée définitivement après libérations répétées (livraison '
           || r.id::text || '). Prévenir le client.',
         'nouveau');
      v_cancelled := v_cancelled + 1;
    else
      update public.deliveries
         set status = 'en_attente',
             courier_id = null,
             accepted_at = null,
             priority = true,
             dispatch_wave = 0,
             dispatch_open = false,
             pending_since = now(),
             pending_deadline_at = v_deadline,
             release_count = release_count + 1,
             status_since = now(),
             stuck_flagged_at = null,
             restitution_requested_at = null,
             restitution_reason = null,
             cancelled_by_courier_id = r.courier_id,
             cancelled_by_courier_at = now(),
             code_attempts = 0,
             code_help_requested_at = null
       where id = r.id;
      v_released := v_released + 1;
    end if;
    update public.delivery_offers
       set status = 'superseded', responded_at = now()
     where delivery_id = r.id
       and status in ('offered', 'accepted');
    if r.courier_id is not null then
      update public.couriers
         set cancellations_count = cancellations_count + 1
       where id = r.courier_id;
    end if;
  end loop;

  for r in
    select id, client_id, courier_id, status::text as status_text
      from public.deliveries
     where (status in ('recuperee', 'en_route')
            or status::text = 'a_restituer')
       and stuck_flagged_at is null
       and coalesce(restitution_requested_at, status_since,
                    picked_up_at, created_at)
           < now() - interval '3 hours'
     for update skip locked
  loop
    update public.deliveries
       set stuck_flagged_at = now()
     where id = r.id;
    insert into public.support_reports
      (reporter_id, delivery_id, category, message, status)
    values
      (r.client_id, r.id, 'course_coincee',
       'Course coincée automatiquement détectée : statut ' || r.status_text
         || ' depuis plus de 3 heures (livraison ' || r.id::text || ').',
       'nouveau');
    v_flagged := v_flagged + 1;
  end loop;

  return jsonb_build_object('released', v_released, 'flagged', v_flagged,
                            'cancelled', v_cancelled);
end;
$$;
revoke all on function public.release_stuck_deliveries() from public, anon;
grant execute on function public.release_stuck_deliveries()
  to authenticated, service_role;

-- Annulation livreur avant récupération : même boucle bornée.
-- Retourne aussi 'cancelled_definitively' quand le plafond est atteint.
create or replace function public.courier_cancel_delivery(p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
  v_deadline timestamptz;
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if d.status in ('recuperee', 'en_route')
     or d.status::text = 'a_restituer' then
    return 'restitution_required';
  end if;
  if d.status <> 'acceptee' then return 'bad_status'; end if;

  perform set_config('soutra.trusted', 'true', true);
  v_deadline := least(now() + interval '15 minutes',
                      d.created_at + interval '2 hours');
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery_id
     and status in ('offered', 'accepted');
  update public.couriers
     set cancellations_count = cancellations_count + 1
   where id = auth.uid();

  if d.release_count >= 3 or v_deadline <= now() then
    update public.deliveries
       set status = 'annulee', status_since = now(),
           admin_close_reason =
             'Annulée définitivement : course acceptée puis annulée plusieurs fois sans récupération.',
           closed_by_admin = false,
           cancelled_by_courier_id = auth.uid(),
           cancelled_by_courier_at = now()
     where id = p_delivery_id;
    insert into public.support_reports
      (reporter_id, delivery_id, category, message, status)
    values
      (d.client_id, p_delivery_id, 'course_coincee',
       'Course annulée définitivement après annulations répétées (livraison '
         || p_delivery_id::text || '). Prévenir le client.',
       'nouveau');
    return 'cancelled_definitively';
  end if;

  update public.deliveries
     set status = 'en_attente',
         courier_id = null,
         accepted_at = null,
         picked_up_at = null,
         priority = true,
         dispatch_wave = 0,
         dispatch_open = false,
         pending_since = now(),
         pending_deadline_at = v_deadline,
         release_count = release_count + 1,
         status_since = now(),
         stuck_flagged_at = null,
         restitution_requested_at = null,
         restitution_reason = null,
         cancelled_by_courier_id = auth.uid(),
         cancelled_by_courier_at = now(),
         code_attempts = 0,
         code_help_requested_at = null
   where id = p_delivery_id;
  return 'ok';
end;
$$;

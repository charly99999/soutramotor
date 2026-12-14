  v_deadline := least(now() + interval '15 minutes',
                      d.created_at + interval '2 hours');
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
    update public.delivery_offers
       set status = 'superseded', responded_at = now()
     where delivery_id = p_delivery_id
       and status in ('offered', 'accepted');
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
  -- Ré-offre réelle immédiate : offres des autres effacées, annulant
  -- exclu définitivement de cette demande, dispatch relancé dans la
  -- même transaction.
  perform public.soutra_requeue_delivery(p_delivery_id, auth.uid());
  perform public.soutra_dispatch_pending_deliveries();
  return 'ok';
end;
$$;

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
  if not public.soutra_throttle_global('release_stuck_deliveries', 15) then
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
    if r.release_count >= 3 or v_deadline <= now() then
      update public.delivery_offers
         set status = 'superseded', responded_at = now()
       where delivery_id = r.id
         and status in ('offered', 'accepted');
    else
      perform public.soutra_requeue_delivery(r.id, r.courier_id);
    end if;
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

  if v_released > 0 then
    perform public.soutra_dispatch_pending_deliveries();
  end if;
  return jsonb_build_object('released', v_released, 'flagged', v_flagged,
                            'cancelled', v_cancelled);
end;
$$;

create or replace function public.expire_stale_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  v_count integer;
begin
  if not public.soutra_throttle_global('expire_stale_deliveries', 15) then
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

create or replace function public.courier_set_online(p_online boolean)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
begin
  select * into c from public.couriers where id = auth.uid() for update;
  if not found then return 'not_courier'; end if;
  perform set_config('soutra.trusted', 'true', true);
  if not coalesce(p_online, false) then
    update public.couriers set online = false, last_seen_at = now()
     where id = auth.uid();
    -- Ses offres actives ne bloquent plus les vagues : supersédées et
    -- remplacées immédiatement par le top-up du dispatch.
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
$$;

create or replace function public.suspend_courier(
  p_courier_id uuid, p_suspend boolean)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  r record;
  v_status text := 'a_restituer';
  v_deadline timestamptz;
begin
  if not public.is_admin() then return 'not_admin'; end if;
  select * into c from public.couriers where id = p_courier_id for update;
  if not found then return 'not_found'; end if;
  perform set_config('soutra.trusted', 'true', true);

  if coalesce(p_suspend, false) then
    if c.suspended then return 'already_suspended'; end if;
    update public.couriers
       set suspended = true, suspended_at = now(), online = false
     where id = p_courier_id;

    -- Offres en cours retirées.
    update public.delivery_offers o
       set status = 'superseded', responded_at = now()
      from public.deliveries d
     where o.delivery_id = d.id
       and o.courier_id = p_courier_id
       and o.status = 'offered'
       and d.status = 'en_attente';

    -- Courses acceptées, colis pas encore récupéré : retour en attente
    -- prioritaire, borné par l'échéance absolue (création + 2 h).
    for r in
      select id, client_id, created_at from public.deliveries
       where courier_id = p_courier_id and status = 'acceptee'
       for update
    loop
      v_deadline := least(now() + interval '15 minutes',
                          r.created_at + interval '2 hours');
      if v_deadline <= now() then
        update public.deliveries
           set status = 'annulee', status_since = now(),
               admin_close_reason =
                 'Annulée : livreur suspendu et délai de recherche dépassé.',
               closed_by_admin = true
         where id = r.id;
      else
        update public.deliveries
           set status = 'en_attente', courier_id = null, accepted_at = null,
               priority = true, dispatch_wave = 0, dispatch_open = false,
               pending_since = now(), pending_deadline_at = v_deadline,
               status_since = now(), code_attempts = 0,
               code_help_requested_at = null
         where id = r.id;
      end if;
      if v_deadline <= now() then
        update public.delivery_offers
           set status = 'superseded', responded_at = now()
         where delivery_id = r.id and status in ('offered', 'accepted');
      else
        perform public.soutra_requeue_delivery(r.id, p_courier_id);
      end if;
      insert into public.support_reports
        (reporter_id, delivery_id, category, message, status)
      values
        (auth.uid(), r.id, 'suspension_course',
         'Livreur suspendu pendant la course (livraison ' || r.id::text
           || ') : demande remise en recherche prioritaire ou annulée si '
           || 'délai dépassé. Prévenir le client.',
         'nouveau');
    end loop;

    -- Colis en main : restitution forcée + alerte.
    for r in
      select id from public.deliveries
       where courier_id = p_courier_id
         and status in ('recuperee', 'en_route')
       for update
    loop
      update public.deliveries
         set status = v_status::public.delivery_status,
             restitution_requested_at = coalesce(restitution_requested_at, now()),
             restitution_reason =

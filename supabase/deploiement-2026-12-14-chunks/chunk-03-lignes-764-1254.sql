revoke all on function public.client_confirm_delivery(uuid) from public, anon;
grant execute on function public.client_confirm_delivery(uuid) to authenticated;

-- C3 — Déverrouillage du code : nom et argument canoniques pour l'app.
create or replace function public.unlock_confirmation_code(p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.client_id is distinct from auth.uid() and not public.is_admin() then
    return 'not_owner';
  end if;
  if d.status in ('livree', 'annulee') then return 'already_closed'; end if;
  if d.code_attempts < 5 then return 'not_locked'; end if;
  if d.code_unlocks >= 3 then return 'unlock_limit'; end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set code_attempts = 0, code_unlocks = code_unlocks + 1
   where id = p_delivery_id;
  return 'ok';
end;
$$;
revoke all on function public.unlock_confirmation_code(uuid) from public, anon;
grant execute on function public.unlock_confirmation_code(uuid) to authenticated;

-- Alias historique (ancien argument p_delivery) : même comportement.
create or replace function public.client_unlock_code(p_delivery uuid)
returns text
language sql security definer set search_path = public
as $$ select public.unlock_confirmation_code(p_delivery); $$;
revoke all on function public.client_unlock_code(uuid) from public, anon;
grant execute on function public.client_unlock_code(uuid) to authenticated;

-- ═══ §4. C3 — Restitution complète : demande → a_restituer → clôture ══════

create or replace function public.request_restitution(
  p_delivery_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
  v_reason text := trim(coalesce(p_reason, ''));
  v_status text := 'a_restituer';
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if d.status::text = 'a_restituer' then return 'already_requested'; end if;
  if d.status not in ('recuperee', 'en_route') then return 'bad_status'; end if;
  -- Ancienne course (restitution demandée avant cette migration, statut
  -- jamais posé) : la bascule en a_restituer se fait ici, motif conservé
  -- ou complété par celui fourni.
  if v_reason = '' and d.restitution_requested_at is null then
    return 'reason_required';
  end if;
  if length(v_reason) > 1000 then
    return 'reason_required';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set status = v_status::public.delivery_status,
         restitution_requested_at = coalesce(restitution_requested_at, now()),
         restitution_reason = case when v_reason <> '' then v_reason
                                   else restitution_reason end,
         restitution_confirmed_at = null,
         status_since = now()
   where id = p_delivery_id;
  insert into public.support_reports
    (reporter_id, delivery_id, category, message, status)
  values
    (auth.uid(), p_delivery_id, 'restitution',
     'Le livreur détient le colis et demande une restitution (livraison '
       || p_delivery_id::text || '). Motif : '
       || coalesce(nullif(v_reason, ''), '(déjà signalé)')
       || '. Contacter le livreur et le client.',
     'nouveau');
  return 'ok';
end;
$$;
revoke all on function public.request_restitution(uuid, text) from public, anon;
grant execute on function public.request_restitution(uuid, text)
  to authenticated;

-- Alias historique 1 argument (ancien client) : motif générique explicite.
create or replace function public.request_restitution(p_delivery_id uuid)
returns text
language sql security definer set search_path = public
as $$
  select public.request_restitution(
    p_delivery_id, 'Restitution demandée par le livreur (motif à préciser).');
$$;
revoke all on function public.request_restitution(uuid) from public, anon;
grant execute on function public.request_restitution(uuid) to authenticated;

-- Le livreur confirme avoir rapporté le colis. Ne clôture pas la course :
-- l'admin vérifie puis clôture (admin_close_restitution).
create or replace function public.courier_confirm_restitution(
  p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if not (d.status::text = 'a_restituer'
          or (d.status in ('recuperee', 'en_route')
              and d.restitution_requested_at is not null)) then
    return 'bad_status';
  end if;
  if d.restitution_confirmed_at is not null then
    return 'already_confirmed';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set restitution_confirmed_at = now()
   where id = p_delivery_id;
  insert into public.support_reports
    (reporter_id, delivery_id, category, message, status)
  values
    (auth.uid(), p_delivery_id, 'restitution',
     'Le livreur confirme avoir rapporté le colis (livraison '
       || p_delivery_id::text || '). Vérifier et clôturer la restitution.',
     'nouveau');
  return 'ok';
end;
$$;
revoke all on function public.courier_confirm_restitution(uuid)
  from public, anon;
grant execute on function public.courier_confirm_restitution(uuid)
  to authenticated;

-- Fin de parcours admin : clôture de la restitution, motif obligatoire.
create or replace function public.admin_close_restitution(
  p_delivery_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
  v_reason text := trim(coalesce(p_reason, ''));
begin
  if not public.is_admin() then return 'not_admin'; end if;
  if v_reason = '' or length(v_reason) > 1000 then
    return 'reason_required';
  end if;
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if not (d.status::text = 'a_restituer'
          or (d.status in ('recuperee', 'en_route')
              and d.restitution_requested_at is not null)) then
    return 'bad_status';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set status = 'annulee',
         closed_by_admin = true,
         admin_close_reason = 'Restitution clôturée par l''administration : '
                              || v_reason,
         restitution_closed_at = now(),
         restitution_closed_by = auth.uid(),
         status_since = now()
   where id = p_delivery_id;
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery_id and status = 'offered';
  return 'ok';
end;
$$;
revoke all on function public.admin_close_restitution(uuid, text)
  from public, anon;
grant execute on function public.admin_close_restitution(uuid, text)
  to authenticated;

-- ═══ §5. Suspension : pendant course + jours payés gelés ══════════════════
-- Suspendre : hors ligne, offres retirées, course acceptee (colis pas encore
-- récupéré) remise en attente prioritaire, course recuperee/en_route en
-- restitution forcée (a_restituer) + alerte support, jours d'abonnement
-- gelés (suspension_frozen_since). Lever la suspension décale ends_at de
-- toute la durée du gel : aucun jour payé ne s'écoule pendant la suspension.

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
      update public.delivery_offers
         set status = 'superseded', responded_at = now()
       where delivery_id = r.id and status in ('offered', 'accepted');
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
               'Suspension du livreur pendant la course — restitution forcée par l''administration.',
             restitution_confirmed_at = null,
             status_since = now()
       where id = r.id;
      insert into public.support_reports
        (reporter_id, delivery_id, category, message, status)
      values
        (auth.uid(), r.id, 'suspension_course',
         'Livreur suspendu avec le colis en main (livraison ' || r.id::text
           || ') : restitution forcée. Contacter le livreur et le client.',
         'nouveau');
    end loop;

    -- Gel des jours payés.
    update public.subscriptions
       set suspension_frozen_since = coalesce(suspension_frozen_since, now()),
           status = 'suspendu'
     where courier_id = p_courier_id
       and status in ('actif', 'suspendu')
       and ends_at is not null and ends_at > now();
    return 'ok';
  end if;

  -- Lever la suspension : dégel, ends_at décalé de la durée du gel.
  if not c.suspended then return 'not_suspended'; end if;
  update public.couriers
     set suspended = false, suspended_at = null
   where id = p_courier_id;
  update public.subscriptions
     set ends_at = case when suspension_frozen_since is not null
                        then ends_at + (now() - suspension_frozen_since)
                        else ends_at end,
         suspension_frozen_since = null,
         status = case when ends_at is not null
                         and (case when suspension_frozen_since is not null
                                   then ends_at + (now() - suspension_frozen_since)
                                   else ends_at end) > now()
                       then 'actif'::subscription_status
                       else status end
   where courier_id = p_courier_id
     and status = 'suspendu';
  return 'ok';
end;
$$;
revoke all on function public.suspend_courier(uuid, boolean) from public, anon;
grant execute on function public.suspend_courier(uuid, boolean)
  to authenticated;

-- Alias historique (anciens arguments p_courier / p_suspended).
create or replace function public.admin_set_suspension(
  p_courier uuid, p_suspended boolean)
returns text
language sql security definer set search_path = public
as $$ select public.suspend_courier(p_courier, p_suspended); $$;
revoke all on function public.admin_set_suspension(uuid, boolean)
  from public, anon;
grant execute on function public.admin_set_suspension(uuid, boolean)
  to authenticated;

-- ═══ §6. Dispatch / expiration / courses coincées (boucle bornée) ═════════
-- Boucle fermée : chaque retour en attente incrémente release_count
-- (max 3 retours, ensuite annulation définitive) et pending_deadline_at
-- est borné par création + 2 h. Plus de pending_since redémarré à l'infini.
-- Fonctions globales freinées par utilisateur (throttle) : dispatch 2 s,
-- expiration/libération 30 s ; cron et admin jamais freinés.

-- Garde multi-courses : a_restituer bloque toute nouvelle acceptation.
-- Retourne aussi 'restitution_in_progress' (nouveau, à afficher tel quel).
create or replace function public.courier_can_take_delivery(
  p_courier uuid, p_delivery uuid)
returns text
language plpgsql stable security definer set search_path = public
as $$
declare
  v_new           public.deliveries%rowtype;
  v_active        public.deliveries%rowtype;
  v_city          text;
  v_active_count  integer;
  v_active_urgent boolean;
  v_start_lat     double precision;
  v_start_lng     double precision;
  v_direct_a      double precision;
  v_direct_n      double precision;
  v_ratio         double precision;
begin
  select * into v_new from public.deliveries where id = p_delivery;
  if not found then return 'not_eligible'; end if;
  if p_courier is null
     or p_courier = v_new.client_id
     or not public.courier_can_accept(p_courier) then
    return 'not_eligible';
  end if;
  select city into v_city from public.couriers where id = p_courier;
  if v_city is distinct from v_new.city then
    return 'not_eligible';
  end if;

  -- Colis en restitution : aucune nouvelle course avant clôture admin.
  if exists (select 1 from public.deliveries
              where courier_id = p_courier
                and status::text = 'a_restituer'
                and id <> p_delivery) then
    return 'restitution_in_progress';
  end if;

  select count(*), coalesce(bool_or(speed = 'urgent'), false)
    into v_active_count, v_active_urgent
    from public.deliveries
   where courier_id = p_courier
     and status in ('acceptee', 'recuperee', 'en_route')
     and id <> p_delivery;

  -- Urgent = solo, dans les deux sens.
  if v_new.speed = 'urgent' or v_active_urgent then
    if v_active_count > 0 then return 'urgent_solo'; end if;
    return 'ok';
  end if;
  if v_active_count >= 2 then return 'max_courses'; end if;
  if v_active_count = 0 then return 'ok'; end if;

  -- 1 active standard + 1 nouvelle standard : critère de détour.
  select * into v_active
    from public.deliveries
   where courier_id = p_courier
     and status in ('acceptee', 'recuperee', 'en_route')
     and id <> p_delivery;

  -- Départ : position GPS fraîche (< 5 min), sinon retrait de l'active.
  select lat, lng into v_start_lat, v_start_lng
    from public.courier_positions
   where courier_id = p_courier
     and updated_at > now() - interval '5 minutes';
  if not found then
    v_start_lat := v_active.pickup_lat;
    v_start_lng := v_active.pickup_lng;
  end if;

  -- Trajets directs depuis le même départ (points restants, dans l'ordre).
  if v_active.status = 'acceptee' then
    v_direct_a := public.soutra_leg_minutes(
                    v_start_lat, v_start_lng,
                    v_active.pickup_lat, v_active.pickup_lng)
                + public.soutra_leg_minutes(
                    v_active.pickup_lat, v_active.pickup_lng,
                    v_active.dropoff_lat, v_active.dropoff_lng);
  else
    -- Colis déjà récupéré : il ne reste que la livraison.
    v_direct_a := public.soutra_leg_minutes(
                    v_start_lat, v_start_lng,
                    v_active.dropoff_lat, v_active.dropoff_lng);
  end if;
  v_direct_n := public.soutra_leg_minutes(
                  v_start_lat, v_start_lng,
                  v_new.pickup_lat, v_new.pickup_lng)
              + public.soutra_leg_minutes(
                  v_new.pickup_lat, v_new.pickup_lng,
                  v_new.dropoff_lat, v_new.dropoff_lng);

  -- Énumération de tous les ordres de points restants, retrait avant
  -- livraison par course. Pour chaque ordre : retard d'arrivée de chaque
  -- course vs son direct ; on garde le meilleur pire-retard normalisé
  -- retard / max(15 min, 30 % du direct). ≤ 1 = compatible.
  with recursive stops as (
    select 1 as idx, 'A'::text as course, 'pickup'::text as kind,
           v_active.pickup_lat as lat, v_active.pickup_lng as lng
     where v_active.status = 'acceptee'
    union all
    select 2, 'A', 'dropoff', v_active.dropoff_lat, v_active.dropoff_lng
    union all
    select 3, 'N', 'pickup', v_new.pickup_lat, v_new.pickup_lng
    union all
    select 4, 'N', 'dropoff', v_new.dropoff_lat, v_new.dropoff_lng
  ),
  paths as (
    select array[s.idx] as path, s.lat, s.lng,
           public.soutra_leg_minutes(v_start_lat, v_start_lng, s.lat, s.lng)
             as minutes,
           case when s.course = 'A' and s.kind = 'dropoff'
                then public.soutra_leg_minutes(
                       v_start_lat, v_start_lng, s.lat, s.lng) end as arr_a,
           case when s.course = 'N' and s.kind = 'dropoff'
                then public.soutra_leg_minutes(
                       v_start_lat, v_start_lng, s.lat, s.lng) end as arr_n
      from stops s
     where s.kind = 'pickup'
        or not exists (select 1 from stops p
                        where p.course = s.course and p.kind = 'pickup')
    union all
    select p.path || s.idx, s.lat, s.lng,
           p.minutes + public.soutra_leg_minutes(p.lat, p.lng, s.lat, s.lng),
           case when s.course = 'A' and s.kind = 'dropoff'
                then p.minutes
                     + public.soutra_leg_minutes(p.lat, p.lng, s.lat, s.lng)
                else p.arr_a end,
           case when s.course = 'N' and s.kind = 'dropoff'
                then p.minutes
                     + public.soutra_leg_minutes(p.lat, p.lng, s.lat, s.lng)
                else p.arr_n end
      from paths p
      join stops s on not (s.idx = any (p.path))
       and (s.kind = 'pickup'
            or not exists (select 1 from stops pk
                            where pk.course = s.course
                              and pk.kind = 'pickup'
                              and not (pk.idx = any (p.path))))
  )
  select min(greatest(
           (arr_a - v_direct_a) / greatest(15.0, 0.3 * v_direct_a),
           (arr_n - v_direct_n) / greatest(15.0, 0.3 * v_direct_n)))
    into v_ratio
    from paths
   where cardinality(path) = (select count(*) from stops);

  if v_ratio is not null and v_ratio <= 1 then
    return 'ok';
  end if;
  return 'detour_too_big';
end;
$$;

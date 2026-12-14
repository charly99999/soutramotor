-- ═══ §6. Dispatch, acceptation, annulation, GPS, promo, inscription ═══════

-- Ville canonique à l'écriture des demandes (avant deliveries_insert_guard :
-- les triggers BEFORE s'exécutent par ordre alphabétique de nom).
create or replace function public.deliveries_city_canonical()
returns trigger
language plpgsql set search_path = public
as $$
begin
  new.city := coalesce(public.soutra_canonical_city(new.city), new.city);
  return new;
end;
$$;
revoke all on function public.deliveries_city_canonical()
  from public, anon, authenticated;
drop trigger if exists aaa_deliveries_city_canonical on public.deliveries;
create trigger aaa_deliveries_city_canonical
  before insert or update of city on public.deliveries
  for each row execute function public.deliveries_city_canonical();

-- Garde multi-courses (reprise rang 13) + helper limité soi/serveur
-- + comparaison de ville normalisée.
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
  if not public.soutra_helper_allowed(p_courier) then
    return 'not_eligible';
  end if;
  select * into v_new from public.deliveries where id = p_delivery;
  if not found then return 'not_eligible'; end if;
  if p_courier is null
     or p_courier = v_new.client_id
     or not public.courier_can_accept(p_courier) then
    return 'not_eligible';
  end if;
  select city into v_city from public.couriers where id = p_courier;
  -- Comparaison de ville normalisée (accents/casse/espaces neutralisés).
  if public.soutra_normalize_city(v_city)
       is distinct from public.soutra_normalize_city(v_new.city) then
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
revoke all on function public.courier_can_take_delivery(uuid, uuid)
  from public, anon;
grant execute on function public.courier_can_take_delivery(uuid, uuid)
  to authenticated, service_role;
-- Dispatch interne (logique complète). Priorité d'abord, échéance absolue,
-- maximum 5 offres actives simultanées par livreur.

-- Dispatch par vagues : la liste ne s'ouvre (dispatch_open) qu'après
-- épuisement des 3 vagues (3, puis 5, puis 10). Une vague sans aucun
-- livreur éligible avance la vague, elle n'ouvre pas la liste.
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
      -- Vagues 1 à 3 épuisées : ouverture à tous les éligibles.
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
     where public.soutra_normalize_city(c.city)
             = public.soutra_normalize_city(d.city)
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

    if v_made = 0 and v_wave >= 3 then
      -- Dernière vague épuisée sans offre : ouverture seulement ici.
      update public.deliveries
         set dispatch_wave = v_wave, dispatch_open = true
       where id = d.id;
    else
      -- Vague offerte, ou vague vide mais pas la dernière : on avance
      -- sans ouvrir (le prochain dispatch tentera la vague suivante).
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

-- Acceptation : verrou couriers AVANT deliveries (ordre canonique,
-- comme la suspension), ville normalisée.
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

  select city into v_city from public.couriers
   where id = auth.uid() for update;
  if not found then return 'not_eligible'; end if;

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
  if not public.courier_can_accept(auth.uid())
     or public.soutra_normalize_city(v_city)
          is distinct from public.soutra_normalize_city(d.city) then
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

-- Annulation client : les offres offered ET accepted sont remplacées.
create or replace function public.client_cancel_delivery(p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.client_id is distinct from auth.uid() then return 'not_owner'; end if;
  if d.status = 'acceptee'
     and coalesce(d.status_since, d.accepted_at, d.created_at)
         >= now() - interval '30 minutes' then
    return 'too_early';
  end if;
  if d.status not in ('en_attente', 'acceptee') then
    return 'bad_status';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set status = 'annulee',
         status_since = now(),
         admin_close_reason = 'Annulée par le client.',
         closed_by_admin = false
   where id = p_delivery_id;
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery_id
     and status in ('offered', 'accepted');
  return 'ok';
end;
$$;
revoke all on function public.client_cancel_delivery(uuid)
  from public, anon;
grant execute on function public.client_cancel_delivery(uuid)
  to authenticated;

-- GPS : horodatage serveur borné, fix périmé ignoré, saut impossible
-- ignoré (glitch) sans verrouiller le livreur durablement.
--   • updated_at futur ramené à maintenant (âge honnête) ;
--   • fix plus vieux que le dernier connu : ignoré (on garde le récent) ;
--   • saut > 500 m impliquant > 200 km/h sur moins de 60 s : ignoré,
--     ancienne position conservée ; après 60 s, accepté (déplacement
--     réel ou réouverture de l'app, la fraîcheur reste honnête).

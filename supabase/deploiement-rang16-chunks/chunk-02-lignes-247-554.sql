  from public, anon, authenticated;
grant execute on function public.soutra_throttle_global(text, integer)
  to service_role;

-- ═══ §4. Dispatch : vagues non brûlées, top-up, ville/GPS cohérents ═══════
-- Avant : une vague sans offre avançait quand même (3 polls de 5 s
-- brûlaient les vagues puis ouvraient), un refus n'était pas remplacé
-- avant expiration des autres offres, un livreur hors ligne gardait son
-- offre active jusqu'à expiration, et un livreur physiquement dans une
-- autre ville recevait les offres de sa ville déclarée.
-- Maintenant :
--  • offres expirées/hors-ligne/inéligibles supersédées avant comptage ;
--  • top-up de la vague courante jusqu'à sa taille (3/5/10) avec les
--    prochains éligibles jamais offerts (refus, expiration partielle,
--    offline : remplacement immédiat) ;
--  • vague vide (personne d'éligible) : on ne brûle pas la vague, on
--    réessaie ; ouverture à tous seulement après 120 s en attente sans
--    offre possible, ou vagues 1→3 réellement offertes et épuisées ;
--  • position GPS fraîche (< 5 min) à plus de 55 km du centre de la
--    ville déclarée = pas d'offre pour cette ville.
create or replace function public.soutra_dispatch_pending_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  d        public.deliveries%rowtype;
  v_wave   integer;
  v_size   integer;
  v_active integer;
  v_made   integer;
  v_total  integer := 0;
  v_age    interval;
begin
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
    -- Hors ligne / GPS périmé / suspendu / non vérifié : l'offre ne
    -- bloque plus la vague, le top-up ci-dessous remplace le livreur.
    update public.delivery_offers o
       set status = 'superseded', responded_at = now()
      from public.couriers c
     where o.delivery_id = d.id
       and o.courier_id = c.id
       and o.status = 'offered'
       and o.expires_at > now()
       and (not c.online or c.suspended or not c.verified
            or c.last_seen_at is null
            or c.last_seen_at < now() - interval '2 minutes');

    select count(*) into v_active
      from public.delivery_offers
     where delivery_id = d.id and status = 'offered'
       and expires_at > now();
    v_age := now() - coalesce(d.pending_since, d.created_at);

    if d.dispatch_wave <= 0 then
      v_wave := 1;
    elsif v_active = 0
          and exists (select 1 from public.delivery_offers
                       where delivery_id = d.id
                         and wave = d.dispatch_wave) then
      -- Vague réellement offerte et terminée (refus/expirations) :
      -- avancer, ou ouvrir après la vague 3.
      if d.dispatch_wave >= 3 then
        update public.deliveries set dispatch_open = true where id = d.id;
        continue;
      end if;
      v_wave := d.dispatch_wave + 1;
    else
      -- Vague en cours (top-up) ou vague vide jamais offerte (réessai
      -- de la même vague, jamais brûlée par les polls).
      v_wave := d.dispatch_wave;
    end if;
    v_size := case v_wave when 1 then 3 when 2 then 5 when 3 then 10
                          else 10 end;
    if v_active >= v_size then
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
       and public.soutra_courier_can_accept_internal(c.id)
       and public.soutra_courier_can_take_delivery_internal(c.id, d.id) = 'ok'
       -- Ville déclarée ≠ position réelle : GPS frais hors rayon ville
       -- = inéligible pour cette ville (pas d'offre fantôme).
       and (cp.updated_at is null
            or cp.updated_at <= now() - interval '5 minutes'
            or public.soutra_point_in_city(d.city, cp.lat, cp.lng)
            or not exists (select 1 from public.soutra_city_center(d.city)))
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
     limit v_size - v_active
    on conflict (delivery_id, courier_id) do nothing;
    get diagnostics v_made = row_count;

    if v_made > 0 then
      update public.deliveries
         set dispatch_wave = v_wave, dispatch_wave_at = now()
       where id = d.id;
      v_total := v_total + v_made;
    elsif v_active = 0 and v_age > interval '120 seconds' then
      -- Personne d'éligible après 120 s : ouverture à tous les
      -- éligibles de la ville (accept_delivery revérifie tout).
      update public.deliveries
         set dispatch_wave = v_wave, dispatch_open = true
       where id = d.id;
    else
      -- Vague vide pas encore ouverte : mémoriser la vague tentée sans
      -- l'avancer ; le prochain dispatch réessaiera la même vague.
      update public.deliveries
         set dispatch_wave = v_wave,
             dispatch_wave_at = coalesce(dispatch_wave_at, now())
       where id = d.id;
    end if;
  end loop;

  return v_total;
end;
$$;

-- Dispatch public (polling livreur) : throttle global 2 s. Les appels
-- internes (refus, annulation, création, libération) passent par la
-- fonction interne ci-dessus, jamais freinés.
create or replace function public.dispatch_pending_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
begin
  if not public.soutra_throttle_global('dispatch_pending_deliveries', 2) then
    return 0;
  end if;
  return public.soutra_dispatch_pending_deliveries();
end;
$$;

-- ═══ §5. Requeue réelle + exclusion définitive de l'annulant ══════════════
-- Avant : après annulation livreur, les anciennes lignes d'offres
-- excluaient à vie tous les livreurs déjà offerts (pool épuisé, aucune
-- ré-offre), et le même livreur pouvait ré-accepter en dispatch ouvert
-- puis ré-annuler jusqu'à tuer définitivement la demande du client.
-- Maintenant : les offres des autres sont effacées (ré-offre possible),
-- l'annulant garde une ligne marqueur 'refused' définitive pour cette
-- demande, et accept_delivery le refuse explicitement.
create or replace function public.soutra_requeue_delivery(
  p_delivery uuid, p_exclude_courier uuid)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  delete from public.delivery_offers
   where delivery_id = p_delivery
     and (p_exclude_courier is null or courier_id <> p_exclude_courier);
  if p_exclude_courier is not null then
    insert into public.delivery_offers
      (delivery_id, courier_id, wave, status, expires_at, responded_at)
    values (p_delivery, p_exclude_courier, 0, 'refused', now(), now())
    on conflict (delivery_id, courier_id)
    do update set status = 'refused', responded_at = now(),
                  expires_at = now();
  end if;
  update public.deliveries
     set dispatch_wave = 0, dispatch_open = false,
         dispatch_wave_at = null, pickup_confirmed_at = null
   where id = p_delivery;
end;
$$;
revoke all on function public.soutra_requeue_delivery(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_requeue_delivery(uuid, uuid)
  to service_role;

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
  -- Refus/annulation antérieur sur CETTE demande : exclusion définitive,
  -- y compris en dispatch ouvert (boucle accepter→annuler fermée).
  if d.cancelled_by_courier_id = auth.uid()
     or exists (select 1 from public.delivery_offers o
                 where o.delivery_id = p_delivery
                   and o.courier_id = auth.uid()
                   and o.status = 'refused') then
    return 'previously_cancelled';
  end if;
  if not d.dispatch_open and not public.has_active_offer(p_delivery) then
    return 'not_offered';
  end if;
  -- Position GPS fraîche hors de la ville de la course : pas d'acceptation
  -- fantôme depuis une autre ville.
  if exists (select 1 from public.courier_positions cp
              where cp.courier_id = auth.uid()
                and cp.updated_at > now() - interval '5 minutes'
                and exists (select 1 from public.soutra_city_center(d.city))
                and not public.soutra_point_in_city(d.city, cp.lat, cp.lng)) then
    return 'not_eligible';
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

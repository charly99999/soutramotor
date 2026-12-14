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

    perform public.soutra_dispatch_pending_deliveries();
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

-- ═══ §6. Avancement avec preuve, confirmations, code, contacts ════════════
-- Avant : UPDATE direct acceptee → recuperee sans aucune preuve (client
-- piégé : plus d'annulation, restitution seulement), et confirmation de
-- réception possible dès recuperee. Maintenant advance_delivery exige
-- une preuve de récupération : GPS frais (≤ 2 min) du livreur à
-- ≤ 750 m du retrait, OU confirmation explicite du client
-- (client_confirm_pickup). recuperee → en_route reste libre.
create or replace function public.advance_delivery(p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
  v_proof boolean;
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if d.status = 'recuperee' then
    update public.deliveries
       set status = 'en_route', status_since = now()
     where id = p_delivery_id;
    return 'ok';
  end if;
  if d.status <> 'acceptee' then return 'bad_status'; end if;
  v_proof := d.pickup_confirmed_at is not null
    or exists (select 1 from public.courier_positions cp
                where cp.courier_id = auth.uid()
                  and cp.updated_at > now() - interval '2 minutes'
                  and public.soutra_haversine_km(
                        cp.lat, cp.lng, d.pickup_lat, d.pickup_lng) <= 0.75);
  if not v_proof then return 'pickup_proof_required'; end if;
  update public.deliveries
     set status = 'recuperee', picked_up_at = now(), status_since = now()
   where id = p_delivery_id;
  return 'ok';
end;
$$;

create or replace function public.client_confirm_pickup(p_delivery_id uuid)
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
  if d.pickup_confirmed_at is not null then return 'already_confirmed'; end if;
  if d.status <> 'acceptee' then return 'bad_status'; end if;
  update public.deliveries set pickup_confirmed_at = now()
   where id = p_delivery_id;
  return 'ok';
end;
$$;

-- Confirmation de réception : en_route uniquement (plus recuperee).
create or replace function public.client_confirm_delivery(p_delivery_id uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  n int;
begin
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
    set status = 'livree', delivered_at = now(), client_confirmed = true,
        status_since = now()
    where id = p_delivery_id
      and client_id = auth.uid()
      and status = 'en_route';
  get diagnostics n = row_count;
  return n > 0;
end;
$$;

-- Restitution : le client qui a récupéré son colis clôture lui-même,
-- sans attendre l'admin (avant : aucune issue côté client).
create or replace function public.client_confirm_restitution(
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
  if d.client_id is distinct from auth.uid() then return 'not_owner'; end if;
  if not (d.status::text = 'a_restituer'
          or (d.restitution_requested_at is not null
              and d.status in ('recuperee', 'en_route'))) then
    return 'bad_status';
  end if;
  update public.deliveries
     set status = 'annulee', status_since = now(),
         restitution_closed_at = now(),
         restitution_closed_by = auth.uid(),
         closed_by_admin = false,
         admin_close_reason =
           'Restitution confirmée par le client : colis récupéré.'
   where id = p_delivery_id;
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery_id
     and status in ('offered', 'accepted');
  return 'ok';
end;
$$;

-- Code : impasse après 20 échecs (5 essais × (1 + 3 déverrouillages
-- client)) fermée par un déverrouillage ADMIN avec motif obligatoire,
-- tracé dans support_reports. La limite client reste inchangée.
create or replace function public.admin_unlock_confirmation_code(
  p_delivery_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  if not public.is_admin() then return 'not_admin'; end if;
  if length(trim(coalesce(p_reason, ''))) < 3 then
    return 'reason_required';
  end if;
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.status in ('livree', 'annulee') then return 'already_closed'; end if;
  if d.code_attempts < 5 then return 'not_locked'; end if;
  update public.deliveries
     set code_attempts = 0, code_unlocks = code_unlocks + 1,
         code_help_requested_at = null
   where id = p_delivery_id;
  insert into public.support_reports
    (reporter_id, delivery_id, category, message, status)
  values
    (auth.uid(), p_delivery_id, 'code_deverrouillage_admin',
     'Déverrouillage admin de la saisie du code (livraison '
       || p_delivery_id::text || ') : ' || left(trim(p_reason), 900),
     'nouveau');
  return 'ok';
end;
$$;

revoke all on function public.advance_delivery(uuid) from public, anon;
revoke all on function public.client_confirm_pickup(uuid) from public, anon;
revoke all on function public.client_confirm_restitution(uuid)
  from public, anon;
revoke all on function public.admin_unlock_confirmation_code(uuid, text)
  from public, anon;
grant execute on function public.advance_delivery(uuid) to authenticated;
grant execute on function public.client_confirm_pickup(uuid)
  to authenticated;
grant execute on function public.client_confirm_restitution(uuid)
  to authenticated;
grant execute on function public.admin_unlock_confirmation_code(uuid, text)
  to authenticated;

-- Contacts fenêtrés (voir §6).
create or replace function public.get_delivery_contact(p_delivery uuid)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
  v_client_name text;  v_client_phone text;
  v_courier_name text; v_courier_phone text; v_plate text;
begin
  select * into d from public.deliveries where id = p_delivery;
  if not found then return null; end if;
  if not (d.client_id = auth.uid()
          or coalesce(d.courier_id = auth.uid(), false)
          or public.is_admin()) then
    return null;
  end if;
  -- Fenêtre de contact : les téléphones ne restent pas accessibles des
  -- mois après la clôture. Course active/en attente, ou fermée depuis
  -- moins de 24 h (litige immédiat) ; admin toujours.
  if not public.is_admin()
     and d.status in ('livree', 'annulee')
     and coalesce(d.delivered_at, d.status_since, d.created_at)
         < now() - interval '24 hours' then
    return null;
  end if;
  select p.name, p.phone into v_client_name, v_client_phone
    from public.profiles p where p.id = d.client_id;
  if d.courier_id is not null then
    select p.name, p.phone into v_courier_name, v_courier_phone
      from public.profiles p where p.id = d.courier_id;
    select c.plate into v_plate from public.couriers c where c.id = d.courier_id;
  end if;
  return jsonb_build_object(
    'recipient_name',  d.recipient_name,
    'recipient_phone', d.recipient_phone,
    'client_name',     v_client_name,
    'client_phone',    v_client_phone,
    'courier_name',    v_courier_name,
    'courier_phone',   v_courier_phone,
    'courier_plate',   v_plate
  );
end;
$$;

-- §7. Création de course : ville/points/distance/prix encadrés.
create or replace function public.deliveries_insert_guard()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_km double precision;
  v_floor integer;
  v_pending integer;
  v_code text;
  v_try integer;
begin
  if auth.uid() is not null
     and not public.soutra_is_trusted()
     and new.client_id is distinct from auth.uid() then
    raise exception 'Création pour un autre client interdite';
  end if;
  if new.pickup_lat is null or new.pickup_lng is null
     or new.dropoff_lat is null or new.dropoff_lng is null
     or new.pickup_lat not between -90 and 90
     or new.dropoff_lat not between -90 and 90
     or new.pickup_lng not between -180 and 180
     or new.dropoff_lng not between -180 and 180 then
    raise exception 'Coordonnées invalides';
  end if;
  if length(trim(coalesce(new.city, ''))) not between 1 and 80
     or length(trim(coalesce(new.pickup_label, ''))) not between 1 and 300
     or length(trim(coalesce(new.dropoff_label, ''))) not between 1 and 300
     or length(trim(coalesce(new.parcel_description, ''))) not between 1 and 1000
     or length(trim(coalesce(new.recipient_name, ''))) not between 1 and 120
     or length(trim(coalesce(new.recipient_phone, ''))) not between 8 and 30 then
    raise exception 'Informations de livraison invalides ou trop longues';
  end if;
  if new.idempotency_key is not null then
    new.idempotency_key := nullif(trim(new.idempotency_key), '');
    if new.idempotency_key is not null
       and length(new.idempotency_key) > 100 then
      raise exception 'Clé d''idempotence trop longue';
    end if;
  end if;

  new.speed := coalesce(nullif(trim(lower(coalesce(new.speed, ''))), ''),
                        'standard');
  if new.speed not in ('standard', 'urgent') then
    raise exception 'Vitesse invalide (standard ou urgent)';
  end if;

  -- Ville et coordonnées cohérentes (aligné app : rayon 55 km,
  -- distance max 60 km). Avant, une API directe créait des points
  -- hors ville/pays qu'aucun livreur ne pouvait servir.
  if not exists (select 1 from public.soutra_city_center(new.city)) then
    raise exception 'Ville non couverte par SOUTRAMOTOR : %', new.city;
  end if;
  if not public.soutra_point_in_city(new.city, new.pickup_lat, new.pickup_lng)
     or not public.soutra_point_in_city(
          new.city, new.dropoff_lat, new.dropoff_lng) then
    raise exception 'Point hors de la ville choisie (%). Vérifie les adresses.', new.city;
  end if;
  v_km := public.soutra_haversine_km(new.pickup_lat, new.pickup_lng,

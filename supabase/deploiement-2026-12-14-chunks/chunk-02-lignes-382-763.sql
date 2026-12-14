
-- Abonnement réellement utilisable : actif, non expiré, jours non gelés
-- (ni gel validation, ni gel suspension).
create or replace function public.soutra_has_usable_subscription(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.subscriptions s
     where s.courier_id = p_courier
       and s.status = 'actif'
       and s.ends_at is not null and s.ends_at > now()
       and s.frozen_since is null
       and s.suspension_frozen_since is null
  );
$$;
revoke all on function public.soutra_has_usable_subscription(uuid)
  from public, anon;
grant execute on function public.soutra_has_usable_subscription(uuid)
  to authenticated, service_role;

create or replace function public.courier_can_accept(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1
      from public.couriers c
     where c.id = p_courier
       and c.verified
       and not c.suspended
       and c.online
       and c.last_seen_at is not null
       and c.last_seen_at > now() - interval '2 minutes'
       and public.courier_dossier_complete(c.id)
       and public.soutra_has_usable_subscription(c.id)
  );
$$;
revoke all on function public.courier_can_accept(uuid) from public, anon;
grant execute on function public.courier_can_accept(uuid)
  to authenticated, service_role;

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
  -- Hors ligne : TOUJOURS possible, même suspendu / non vérifié / sans abo.
  if not coalesce(p_online, false) then
    update public.couriers set online = false, last_seen_at = now()
     where id = auth.uid();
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
     or c.verification_status = 'refuse'
     or c.verification_refused_at is not null then
    update public.couriers set online = false where id = auth.uid();
    return 'not_verified';
  end if;
  if not public.soutra_has_usable_subscription(auth.uid()) then
    update public.couriers set online = false where id = auth.uid();
    return 'no_active_subscription';
  end if;
  update public.couriers set online = true, last_seen_at = now()
   where id = auth.uid();
  return 'ok';
end;
$$;
revoke all on function public.courier_set_online(boolean) from public, anon;
grant execute on function public.courier_set_online(boolean) to authenticated;

-- ═══ §3. C2 + C10 — Création de course : code serveur, prix affiché=stocké ═

-- Plancher haversine × 1,0 (anciennement × 1,25 : supprimé, voir en-tête).
create or replace function public.soutra_price_floor(
  p_haversine_km double precision, p_speed text)
returns integer
language plpgsql immutable set search_path = public
as $$
declare
  v_standard integer;
begin
  v_standard := greatest(800,
    ceil((600 + 90 * greatest(coalesce(p_haversine_km, 0), 0))
         / 50.0)::integer * 50);
  if p_speed = 'urgent' then
    return greatest(1200, ceil(v_standard * 1.5 / 50.0)::integer * 50);
  end if;
  return v_standard;
end;
$$;
revoke all on function public.soutra_price_floor(double precision, text)
  from public, anon;
grant execute on function public.soutra_price_floor(double precision, text)
  to authenticated, service_role;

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

  v_km := public.soutra_haversine_km(new.pickup_lat, new.pickup_lng,
                                     new.dropoff_lat, new.dropoff_lng);
  if v_km < 0.2 then
    raise exception 'Le départ et l''arrivée sont trop proches (moins de 200 m)';
  end if;

  -- Prix : accepté tel quel si >= plancher haversine × 1,0, sinon REJET
  -- explicite. Jamais de majoration silencieuse : affiché = stocké.
  v_floor := public.soutra_price_floor(v_km, new.speed);
  if new.price is null or new.price < v_floor then
    raise exception
      'Prix inférieur au minimum pour cette distance (% F minimum). Actualise le devis.',
      v_floor;
  end if;
  if new.price > 500000 then
    raise exception 'Prix supérieur au maximum autorisé (500 000 F)';
  end if;

  -- État initial imposé, quoi que le client envoie.
  new.status := 'en_attente';
  new.courier_id := null;
  new.priority := false;
  new.dispatch_wave := 0;
  new.dispatch_open := false;
  new.code_attempts := 0;
  new.code_unlocks := 0;
  new.client_confirmed := false;
  new.closed_by_admin := false;
  new.admin_close_reason := null;
  new.accepted_at := null;
  new.picked_up_at := null;
  new.delivered_at := null;
  new.code_help_requested_at := null;
  new.delivery_proof_url := null;
  new.cancelled_by_courier_id := null;
  new.cancelled_by_courier_at := null;
  new.stuck_flagged_at := null;
  new.restitution_requested_at := null;
  new.restitution_reason := null;
  new.restitution_confirmed_at := null;
  new.restitution_closed_at := null;
  new.restitution_closed_by := null;
  new.release_count := 0;
  new.created_at := now();
  new.pending_since := now();
  new.status_since := now();
  new.pending_deadline_at := now() + interval '15 minutes';

  -- Code de confirmation : TOUJOURS généré par le serveur (6 chiffres),
  -- jamais celui du client (un code imposé type 000000 est écrasé).
  -- Les codes faibles évidents sont régénérés.
  for v_try in 1..20 loop
    v_code := lpad(
      ((('x' || substr(encode(gen_random_bytes(3), 'hex'), 1, 6))::bit(24)::integer)
        % 1000000)::text, 6, '0');
    exit when v_code not in ('000000','111111','222222','333333','444444',
                             '555555','666666','777777','888888','999999',
                             '123456','654321','012345','543210');
  end loop;
  new.confirmation_code := v_code;
  new.tracking_token := encode(gen_random_bytes(16), 'hex');

  perform pg_advisory_xact_lock(hashtext('soutra_pending_' || new.client_id::text));
  select count(*) into v_pending
    from public.deliveries
   where client_id = new.client_id and status = 'en_attente';
  if v_pending >= 5 then
    raise exception 'Trop de demandes en attente (5 maximum). Annule ou attends la prise en charge.';
  end if;
  return new;
end;
$$;
drop trigger if exists deliveries_insert_guard on public.deliveries;
create trigger deliveries_insert_guard
  before insert on public.deliveries
  for each row execute function public.deliveries_insert_guard();

-- Mises à jour directes : transitions fermées, champs sensibles figés.
-- a_restituer n'est atteignable que par RPC de confiance.
create or replace function public.protect_delivery_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if new.status is distinct from old.status then
    new.status_since := now();
    new.stuck_flagged_at := null;
    if new.status = 'acceptee' then
      new.accepted_at := coalesce(new.accepted_at, now());
    elsif new.status = 'recuperee' then
      new.picked_up_at := coalesce(new.picked_up_at, now());
    elsif new.status = 'livree' then
      new.delivered_at := coalesce(new.delivered_at, now());
    end if;
  end if;

  if public.soutra_is_trusted() then
    return new;
  end if;

  if new.status is distinct from old.status then
    if old.status = 'en_attente' and new.status = 'annulee'
       and old.client_id = auth.uid() then
      null;
    elsif old.status = 'acceptee' and new.status = 'recuperee'
          and old.courier_id = auth.uid() then
      null;
    elsif old.status = 'recuperee' and new.status = 'en_route'
          and old.courier_id = auth.uid() then
      null;
    else
      raise exception 'Transition de statut non autorisée (% → %)',
        old.status, new.status;
    end if;
  end if;
  if new.courier_id is distinct from old.courier_id then
    raise exception 'Changement de livreur non autorisé';
  end if;
  if new.courier_id is not null and new.courier_id = new.client_id then
    raise exception 'Auto-acceptation interdite';
  end if;

  new.client_id               := old.client_id;
  new.city                    := old.city;
  new.pickup_label            := old.pickup_label;
  new.pickup_lat              := old.pickup_lat;
  new.pickup_lng              := old.pickup_lng;
  new.dropoff_label           := old.dropoff_label;
  new.dropoff_lat             := old.dropoff_lat;
  new.dropoff_lng             := old.dropoff_lng;
  new.parcel_description      := old.parcel_description;
  new.price                   := old.price;
  new.speed                   := old.speed;
  new.dispatch_wave           := old.dispatch_wave;
  new.dispatch_open           := old.dispatch_open;
  new.recipient_name          := old.recipient_name;
  new.recipient_phone         := old.recipient_phone;
  new.confirmation_code       := old.confirmation_code;
  new.tracking_token          := old.tracking_token;
  new.created_at              := old.created_at;
  new.pending_since           := old.pending_since;
  new.pending_deadline_at     := old.pending_deadline_at;
  new.release_count           := old.release_count;
  new.code_attempts           := old.code_attempts;
  new.code_unlocks            := old.code_unlocks;
  new.client_confirmed        := old.client_confirmed;
  new.closed_by_admin         := old.closed_by_admin;
  new.admin_close_reason      := old.admin_close_reason;
  new.priority                := old.priority;
  new.cancelled_by_courier_id := old.cancelled_by_courier_id;
  new.cancelled_by_courier_at := old.cancelled_by_courier_at;
  new.restitution_requested_at := old.restitution_requested_at;
  new.restitution_reason      := old.restitution_reason;
  new.restitution_confirmed_at := old.restitution_confirmed_at;
  new.restitution_closed_at   := old.restitution_closed_at;
  new.restitution_closed_by   := old.restitution_closed_by;
  new.idempotency_key         := old.idempotency_key;
  if new.status = old.status then
    new.status_since := old.status_since;
    new.accepted_at := old.accepted_at;
    new.picked_up_at := old.picked_up_at;
    new.delivered_at := old.delivered_at;
    new.stuck_flagged_at := old.stuck_flagged_at;
  end if;
  return new;
end;
$$;
drop trigger if exists deliveries_protect on public.deliveries;
create trigger deliveries_protect
  before update on public.deliveries
  for each row execute function public.protect_delivery_columns();

-- Validation par code (inchangée, sûre) : verrou de ligne, 5 essais max,
-- seulement en_route. Un code a_restituer ne peut pas clôturer en livree.
create or replace function public.complete_delivery(
  p_delivery_id uuid, p_code text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  perform set_config('soutra.trusted', 'true', true);
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if d.status in ('livree', 'annulee') then return 'already_closed'; end if;
  if d.status <> 'en_route' then return 'not_in_transit'; end if;
  if d.code_attempts >= 5 then return 'locked'; end if;

  if d.confirmation_code = trim(coalesce(p_code, '')) then
    update public.deliveries
       set status = 'livree', delivered_at = now(), status_since = now()
     where id = p_delivery_id;
    return 'ok';
  end if;

  update public.deliveries
     set code_attempts = code_attempts + 1
   where id = p_delivery_id;
  if d.code_attempts + 1 >= 5 then return 'locked'; end if;
  return 'wrong_code';
end;
$$;
revoke all on function public.complete_delivery(uuid, text) from public, anon;
grant execute on function public.complete_delivery(uuid, text) to authenticated;

-- C13 — Le client ne confirme la réception qu'après récupération du colis.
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
      and status in ('recuperee', 'en_route');
  get diagnostics n = row_count;
  return n > 0;
end;
$$;

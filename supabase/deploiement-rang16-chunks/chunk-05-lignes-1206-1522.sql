                                     new.dropoff_lat, new.dropoff_lng);
  if v_km > 60 then
    raise exception 'Distance trop grande (% km) : 60 km maximum dans une même ville.', round(v_km);
  end if;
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
  -- Prix officiel : affiché = stocké (jamais majoré en silence), mais
  -- multiple de 50 et plafond plausible haversine × 2,2 (voir §2).
  if new.price % 50 <> 0 then
    raise exception 'Prix invalide : le prix est toujours un multiple de 50 F. Actualise le devis.';
  end if;
  if new.price > public.soutra_price_cap(v_km, new.speed) then
    raise exception
      'Prix supérieur au maximum pour cette distance (% F maximum). Actualise le devis.',
      public.soutra_price_cap(v_km, new.speed);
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
  new.pickup_confirmed_at := null;
  new.dispatch_wave_at := null;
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

-- §8. Transitions directes fermées, preuve photo bornée.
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
    -- acceptee → recuperee et recuperee → en_route : RPC
    -- advance_delivery uniquement (preuve de récupération, §6).
    -- L'UPDATE direct est fermé.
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
  new.pickup_confirmed_at     := old.pickup_confirmed_at;
  new.dispatch_wave_at        := old.dispatch_wave_at;
  -- Preuve photo bornée : data URL image ou URL https, taille app
  -- (3 000 000 caractères) + marge, jamais un blob arbitraire.
  if new.delivery_proof_url is distinct from old.delivery_proof_url
     and new.delivery_proof_url is not null then
    if length(new.delivery_proof_url) > 3200000
       or not (new.delivery_proof_url like 'data:image/%'
               or new.delivery_proof_url like 'https://%') then
      raise exception 'Photo de preuve invalide ou trop lourde';
    end if;
    if auth.uid() is distinct from old.courier_id
       and not public.is_admin() then
      raise exception 'Photo de preuve réservée au livreur de la course';
    end if;
  end if;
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

-- Adresses favorites bornées : longueurs, coordonnées valides ensemble,
-- 20 adresses maximum par utilisateur, propriétaire forcé.
create or replace function public.saved_addresses_guard()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_count integer;
begin
  if not public.soutra_is_trusted() and auth.uid() is not null then
    new.client_id := auth.uid();
  end if;
  if length(trim(coalesce(new.address_text, ''))) not between 1 and 400
     or length(trim(coalesce(new.label, ''))) not between 1 and 30 then
    raise exception 'Adresse favorite invalide ou trop longue';
  end if;
  if (new.lat is null) <> (new.lng is null)
     or (new.lat is not null
         and (new.lat not between -90 and 90
              or new.lng not between -180 and 180)) then
    raise exception 'Coordonnées d''adresse favorite invalides';
  end if;
  if tg_op = 'INSERT' then
    perform pg_advisory_xact_lock(
      hashtext('soutra_saved_addresses_' || new.client_id::text));
    select count(*) into v_count
      from public.saved_addresses where client_id = new.client_id;
    if v_count >= 20 then
      raise exception 'Adresses favorites : 20 maximum. Supprime une adresse avant d''en ajouter une autre.';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists saved_addresses_guard on public.saved_addresses;
create trigger saved_addresses_guard
  before insert or update on public.saved_addresses
  for each row execute function public.saved_addresses_guard();

-- §9. Promo illimitée bornée par expiration obligatoire.
alter table public.promo_codes alter column max_uses drop not null;
create or replace function public.promo_codes_guard()
returns trigger
language plpgsql set search_path = public
as $$
begin
  -- max_uses null = illimité, borné par l'expiration obligatoire
  -- ci-dessous (l'UI admin le propose ; avant, le SQL le rejetait).
  if new.max_uses is not null and new.max_uses <= 0 then
    raise exception 'Code promo : nombre d''utilisations maximum invalide';
  end if;
  if new.expires_at is null then
    raise exception 'Code promo : date d''expiration obligatoire';
  end if;
  if tg_op = 'INSERT' and new.expires_at <= now() then
    raise exception 'Code promo : expiration déjà passée';
  end if;
  if new.days is null or new.days < 1 or new.days > 366 then
    raise exception 'Code promo : jours entre 1 et 366';
  end if;
  new.code := upper(trim(coalesce(new.code, '')));
  if length(new.code) > 64 then
    raise exception 'Code promo : code de 64 caractères maximum';
  end if;
  if length(new.code) < 8
     and (tg_op = 'INSERT'
          or upper(trim(coalesce(old.code, ''))) is distinct from new.code) then
    raise exception 'Code promo : code de 8 caractères minimum';
  end if;
  return new;
end;
$$;

create or replace function public.redeem_promo_code(p_code text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_promo public.promo_codes%rowtype;
  v_inserted integer;
  v_attempts integer;
begin
  if v_me is null then return 'not_courier'; end if;
  if not exists (select 1 from public.couriers where id = v_me) then
    return 'not_courier';
  end if;
  perform pg_advisory_xact_lock(hashtext('soutra_promo_' || v_me::text));
  select count(*) into v_attempts
    from public.promo_attempts
   where courier_id = v_me
     and attempted_at > now() - interval '1 hour';
  if v_attempts >= 10 then
    return 'rate_limited';
  end if;
  insert into public.promo_attempts (courier_id, success)
  values (v_me, false);
  if exists (select 1 from public.couriers
              where id = v_me and suspended) then
    return 'suspended';
  end if;
  if p_code is null or length(trim(p_code)) < 8
     or length(p_code) > 64 then
    return 'invalid';
  end if;
  select * into v_promo
    from public.promo_codes
   where upper(code) = upper(trim(p_code))
   for update;
  if not found then return 'invalid'; end if;
  if exists (select 1 from public.promo_redemptions
              where promo_code_id = v_promo.id and courier_id = v_me) then
    return 'already_used';
  end if;
  if not v_promo.active
     or v_promo.expires_at is null
     or v_promo.expires_at <= now()
     or (v_promo.max_uses is not null
         and v_promo.uses_count >= v_promo.max_uses)
     or v_promo.days <= 0 or v_promo.days > 366 then
    return 'invalid';
  end if;
  insert into public.promo_redemptions (promo_code_id, courier_id, days_added)
  values (v_promo.id, v_me, v_promo.days)
  on conflict (promo_code_id, courier_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then return 'already_used'; end if;

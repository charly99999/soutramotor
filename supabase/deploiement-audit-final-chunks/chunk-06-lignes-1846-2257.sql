create or replace function public.submit_courier_dossier(
  p_plate text, p_city text, p_zone text,
  p_photo_url text, p_id_card_url text, p_id_card_back_url text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text;
  c public.couriers%rowtype;
  v_identity_changed boolean := false;
  v_refused boolean := false;
  v_code text;
  v_try integer;
begin
  if v_me is null then return 'not_courier'; end if;
  select role::text into v_role from public.profiles where id = v_me;
  if not found then return 'not_courier'; end if;
  if length(coalesce(public.soutra_normalize_plate(p_plate), '')) < 4 then
    return 'invalid_plate';
  end if;
  if coalesce(trim(p_photo_url), '') = ''
     or coalesce(trim(p_id_card_url), '') = ''
     or coalesce(trim(p_id_card_back_url), '') = '' then
    return 'incomplete_dossier';
  end if;
  if length(p_photo_url) > 12000000
     or length(p_id_card_url) > 12000000
     or length(p_id_card_back_url) > 12000000 then
    return 'incomplete_dossier';
  end if;

  perform set_config('soutra.trusted', 'true', true);
  if v_role = 'client' then
    update public.profiles set role = 'courier' where id = v_me;
  end if;
  select * into c from public.couriers where id = v_me for update;
  if not found then
    insert into public.couriers
      (id, plate, city, zone, photo_url, id_card_url, id_card_back_url,
       verified, online, suspended, rating_avg, rating_count,
       verification_status)
    values
      (v_me, public.soutra_normalize_plate(p_plate),
       coalesce(public.soutra_canonical_city(p_city), 'Abidjan'),
       coalesce(p_zone, ''), p_photo_url, p_id_card_url,
       p_id_card_back_url, false, false, false, 0, 0, 'en_attente');
  else
    v_refused := public.soutra_has_unlifted_refusal(v_me);
    -- Changement d'identité réel : plaque normalisée différente ou
    -- image différente. Un simple format de plaque ne change rien.
    v_identity_changed :=
      public.soutra_normalize_plate(p_plate)
        is distinct from public.soutra_normalize_plate(c.plate)
      or p_photo_url is distinct from coalesce(c.photo_url, '')
      or p_id_card_url is distinct from coalesce(c.id_card_url, '')
      or p_id_card_back_url is distinct from
           coalesce(c.id_card_back_url, '');
    update public.couriers set
      plate = public.soutra_normalize_plate(p_plate),
      city = coalesce(public.soutra_canonical_city(p_city), city),
      zone = coalesce(p_zone, zone),
      photo_url = p_photo_url,
      id_card_url = p_id_card_url,
      id_card_back_url = p_id_card_back_url,
      verified = case when v_identity_changed or v_refused
                      then false else verified end,
      -- Refus admin non levé : conservé tel quel, nouveau dossier ou non.
      verification_status = case
        when v_refused then 'refuse'
        when v_identity_changed then 'en_attente'
        else verification_status end,
      verification_method = case
        when v_refused then 'admin'
        when v_identity_changed then null
        else verification_method end,
      verification_score = case when v_identity_changed
                                then null else verification_score end,
      verification_refused_at = case
        when v_refused then coalesce(verification_refused_at, now())
        when v_identity_changed then null
        else verification_refused_at end,
      refused_dossier_hash = case
        when v_refused then refused_dossier_hash
        when v_identity_changed then null
        else refused_dossier_hash end,
      online = case when v_identity_changed or v_refused
                    then false else online end
    where id = v_me;
    if v_identity_changed or v_refused then
      update public.subscriptions
         set frozen_since = coalesce(frozen_since, now())
       where courier_id = v_me
         and status in ('actif', 'suspendu')
         and ends_at is not null
         and ends_at + make_interval(
               days => coalesce(deferred_days, 0)) > now();
    end if;
  end if;
  update public.couriers
     set dossier_hash = public.soutra_dossier_hash(v_me)
   where id = v_me;

  -- Code parrain aléatoire (jamais dérivé de l'identifiant).
  if not exists (select 1 from public.couriers
                  where id = v_me
                    and coalesce(referral_code, '') <> '') then
    for v_try in 1..10 loop
      v_code := 'SOUTRA-' || upper(substr(
        replace(gen_random_uuid()::text, '-', ''), 1, 10));
      begin
        update public.couriers set referral_code = v_code where id = v_me;
        exit;
      exception when unique_violation then
        if v_try = 10 then raise; end if;
      end;
    end loop;
  end if;

  if v_refused then return 'admin_refused'; end if;
  return case when v_identity_changed
              then 'revalidation_required' else 'ok' end;
end;
$$;
revoke all on function public.submit_courier_dossier(
  text, text, text, text, text, text) from public, anon;
grant execute on function public.submit_courier_dossier(
  text, text, text, text, text, text) to authenticated;

create or replace function public.update_courier_profile(
  p_plate text, p_city text, p_zone text, p_photo_url text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  v_plate text;
  v_photo text;
  v_identity_changed boolean;
  v_refused boolean;
begin
  select * into c from public.couriers where id = auth.uid() for update;
  if not found then return 'not_courier'; end if;
  v_plate := coalesce(public.soutra_normalize_plate(p_plate),
                      public.soutra_normalize_plate(c.plate));
  v_photo := coalesce(nullif(p_photo_url, ''), c.photo_url);
  v_refused := public.soutra_has_unlifted_refusal(auth.uid());
  v_identity_changed :=
    v_plate is distinct from public.soutra_normalize_plate(c.plate)
    or v_photo is distinct from c.photo_url;
  perform set_config('soutra.trusted', 'true', true);
  update public.couriers set
    plate = coalesce(v_plate, plate),
    city = coalesce(public.soutra_canonical_city(p_city), city),
    zone = coalesce(p_zone, zone),
    photo_url = v_photo,
    verified = case when v_identity_changed or v_refused
                    then false else verified end,
    verification_status = case
      when v_refused then 'refuse'
      when v_identity_changed then 'en_attente'
      else verification_status end,
    verification_method = case
      when v_refused then 'admin'
      when v_identity_changed then null
      else verification_method end,
    verification_score = case when v_identity_changed
                              then null else verification_score end,
    verification_refused_at = case
      when v_refused then coalesce(verification_refused_at, now())
      when v_identity_changed then null
      else verification_refused_at end,
    refused_dossier_hash = case
      when v_refused then refused_dossier_hash
      when v_identity_changed then null
      else refused_dossier_hash end,
    online = case when v_identity_changed or v_refused
                  then false else online end
  where id = auth.uid();
  if v_identity_changed then
    update public.couriers
       set dossier_hash = public.soutra_dossier_hash(auth.uid())
     where id = auth.uid();
    update public.subscriptions
       set frozen_since = coalesce(frozen_since, now())
     where courier_id = auth.uid()
       and status in ('actif', 'suspendu')
       and ends_at is not null
       and ends_at + make_interval(days => coalesce(deferred_days, 0))
             > now();
  end if;
  if v_refused and v_identity_changed then return 'admin_refused'; end if;
  return case when v_identity_changed
              then 'revalidation_required' else 'ok' end;
end;
$$;
revoke all on function public.update_courier_profile(text, text, text, text)
  from public, anon;
grant execute on function public.update_courier_profile(text, text, text, text)
  to authenticated;

-- Écriture directe couriers : identité changée = revalidation, refus
-- admin conservé, ville/plaque canoniques, champs serveur gelés.
create or replace function public.protect_courier_columns()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_identity_changed boolean;
  v_refused boolean;
begin
  -- Canonicalisation d'écriture, même pour les chemins de confiance.
  new.city := coalesce(public.soutra_canonical_city(new.city), new.city);
  if coalesce(trim(new.plate), '') <> '' then
    new.plate := coalesce(public.soutra_normalize_plate(new.plate),
                          new.plate);
  end if;
  if public.soutra_is_trusted() then
    return new;
  end if;
  v_refused := public.soutra_has_unlifted_refusal(old.id);
  v_identity_changed :=
    public.soutra_normalize_plate(new.plate)
      is distinct from public.soutra_normalize_plate(old.plate)
    or new.photo_url is distinct from old.photo_url
    or new.id_card_url is distinct from old.id_card_url
    or new.id_card_back_url is distinct from old.id_card_back_url;
  if v_identity_changed or v_refused then
    new.verified := false;
    new.online := false;
    if v_refused then
      new.verification_status := 'refuse';
      new.verification_method := 'admin';
      new.verification_refused_at :=
        coalesce(old.verification_refused_at, now());
      new.refused_dossier_hash := old.refused_dossier_hash;
    else
      new.verification_status := 'en_attente';
      new.verification_method := null;
      new.verification_refused_at := null;
      new.refused_dossier_hash := null;
    end if;
    if v_identity_changed then
      new.verification_score := null;
      new.verification_checked_at := old.verification_checked_at;
      new.dossier_hash := null;
    else
      new.verification_score := old.verification_score;
      new.verification_checked_at := old.verification_checked_at;
      new.dossier_hash := old.dossier_hash;
    end if;
  else
    new.verified := old.verified;
    new.verification_status := old.verification_status;
    new.verification_method := old.verification_method;
    new.verification_score := old.verification_score;
    new.verification_checked_at := old.verification_checked_at;
    new.verification_refused_at := old.verification_refused_at;
    new.refused_dossier_hash := old.refused_dossier_hash;
    new.dossier_hash := old.dossier_hash;
    new.online := old.online;
  end if;
  new.rating_avg          := old.rating_avg;
  new.rating_count        := old.rating_count;
  new.suspended           := old.suspended;
  new.suspended_at        := old.suspended_at;
  new.last_seen_at        := old.last_seen_at;
  new.cancellations_count := old.cancellations_count;
  if old.referral_code is not null then
    new.referral_code := old.referral_code;
  end if;
  return new;
end;
$$;
drop trigger if exists couriers_protect on public.couriers;
create trigger couriers_protect
  before update on public.couriers
  for each row execute function public.protect_courier_columns();

create or replace function public.couriers_insert_guard()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_role text;
  v_is_admin boolean;
begin
  select role::text, is_admin into v_role, v_is_admin
    from public.profiles where id = new.id;
  if not found then
    raise exception 'Profil introuvable pour ce livreur';
  end if;
  if v_role <> 'courier' and not coalesce(v_is_admin, false) then
    raise exception 'Seul un compte livreur peut créer un profil livreur';
  end if;
  new.city := coalesce(public.soutra_canonical_city(new.city), 'Abidjan');
  if coalesce(trim(new.plate), '') <> '' then
    new.plate := coalesce(public.soutra_normalize_plate(new.plate),
                          new.plate);
  end if;
  new.verified := false;
  new.rating_avg := 0;
  new.rating_count := 0;
  new.online := false;
  new.suspended := false;
  new.suspended_at := null;
  new.cancellations_count := 0;
  new.last_seen_at := null;
  new.verification_status := 'en_attente';
  new.verification_method := null;
  new.verification_score := null;
  new.verification_checked_at := null;
  new.verification_refused_at := null;
  new.dossier_hash := null;
  new.refused_dossier_hash := null;
  if new.referral_code is null or new.referral_code = '' then
    -- Aléatoire, jamais dérivé de l'identifiant (48 bits, collision
    -- négligeable ; l'index unique reste le filet).
    new.referral_code := 'SOUTRA-' || upper(substr(
      replace(gen_random_uuid()::text, '-', ''), 1, 12));
  end if;
  return new;
end;
$$;
drop trigger if exists couriers_insert_guard on public.couriers;
create trigger couriers_insert_guard
  before insert on public.couriers
  for each row execute function public.couriers_insert_guard();

-- Abonnements : gels et crédit différé figés en écriture directe.
create or replace function public.protect_subscription_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.soutra_is_trusted() then
    return new;
  end if;
  new.courier_id     := old.courier_id;
  new.amount         := old.amount;
  new.status         := old.status;
  new.starts_at      := old.starts_at;
  new.ends_at        := old.ends_at;
  new.validated_at   := old.validated_at;
  new.payment_method := old.payment_method;
  new.created_at     := old.created_at;
  new.frozen_since   := old.frozen_since;
  new.suspension_frozen_since := old.suspension_frozen_since;
  new.deferred_days  := old.deferred_days;
  return new;
end;
$$;
drop trigger if exists subscriptions_protect on public.subscriptions;
create trigger subscriptions_protect
  before update on public.subscriptions
  for each row execute function public.protect_subscription_columns();

-- Nom modifié après validation ou refus : revalidation obligatoire,
-- badge retiré, hors ligne, jours payés gelés. Un changement d'accent,
-- de casse ou d'ordre nom/prénom (même nom normalisé) ne déclenche rien.
create or replace function public.profiles_name_change_guard()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  v_refused boolean;
begin
  if public.soutra_normalize_name(old.name)
       is not distinct from public.soutra_normalize_name(new.name) then
    return new;
  end if;
  select * into c from public.couriers where id = new.id for update;
  if not found then return new; end if;
  v_refused := public.soutra_has_unlifted_refusal(new.id);
  if not c.verified and not v_refused then
    -- Pas encore validé ni refusé : l'empreinte change, l'IA/admin
    -- verront le nouveau nom ; rien à retirer.
    perform set_config('soutra.trusted', 'true', true);
    update public.couriers
       set dossier_hash = public.soutra_dossier_hash(new.id)
     where id = new.id;
    return new;
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.couriers
     set verified = false,
         online = false,
         verification_status = case when v_refused then 'refuse'
                                    else 'en_attente' end,
         verification_method = case when v_refused then 'admin'
                                    else null end,
         verification_score = null,
         dossier_hash = public.soutra_dossier_hash(new.id)
   where id = new.id;
  update public.subscriptions
     set frozen_since = coalesce(frozen_since, now())
   where courier_id = new.id
     and status in ('actif', 'suspendu')
     and ends_at is not null
     and ends_at + make_interval(days => coalesce(deferred_days, 0))
           > now();
  return new;
end;
$$;
revoke all on function public.profiles_name_change_guard()
  from public, anon, authenticated;
drop trigger if exists profiles_name_change on public.profiles;
create trigger profiles_name_change
  after update of name on public.profiles
  for each row execute function public.profiles_name_change_guard();


revoke all on function public.ai_verification_attempts_today(uuid)
  from public, anon, authenticated;
grant execute on function public.ai_verification_attempts_today(uuid)
  to service_role;

-- Décision admin : trace + empreinte du dossier refusé/validé.
create or replace function public.admin_verify_courier(
  p_courier uuid, p_verified boolean)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_hash text;
begin
  if not public.is_admin() then return 'not_admin'; end if;
  if not exists (select 1 from public.couriers where id = p_courier) then
    return 'not_found';
  end if;
  if p_verified and not public.courier_dossier_complete(p_courier) then
    return 'incomplete_dossier';
  end if;
  v_hash := public.soutra_dossier_hash(p_courier);
  perform set_config('soutra.trusted', 'true', true);
  insert into public.courier_verifications
    (courier_id, method, decision, reasons, dossier_hash)
  values (p_courier, 'admin',
          case when p_verified then 'valide' else 'refuse' end,
          case when p_verified
               then 'Validé par l''administration après contrôle des documents.'
               else 'Refusé/révoqué par l''administration.' end,
          v_hash);
  if p_verified then
    update public.couriers
       set verified = true, verification_refused_at = null,
           refused_dossier_hash = null, dossier_hash = v_hash,
           verification_status = 'valide_admin', verification_method = 'admin',
           verification_checked_at = now()
     where id = p_courier;
    -- Dégel validation uniquement (le gel suspension, s'il existe, demeure).
    update public.subscriptions
       set ends_at = ends_at + (now() - frozen_since), frozen_since = null
     where courier_id = p_courier
       and frozen_since is not null and ends_at is not null;
  else
    update public.couriers
       set verified = false, verification_refused_at = now(), online = false,
           refused_dossier_hash = v_hash, dossier_hash = v_hash,
           verification_status = 'refuse', verification_method = 'admin',
           verification_checked_at = now()
     where id = p_courier;
    update public.subscriptions
       set frozen_since = coalesce(frozen_since, now())
     where courier_id = p_courier
       and status in ('actif', 'suspendu')
       and ends_at is not null and ends_at > now();
  end if;
  return 'ok';
end;
$$;
revoke all on function public.admin_verify_courier(uuid, boolean)
  from public, anon;
grant execute on function public.admin_verify_courier(uuid, boolean)
  to authenticated;

-- Enregistrement du dossier : empreinte recalculée, refus levé seulement
-- si l'identité a réellement changé (nouveau dossier différent).
create or replace function public.submit_courier_dossier(
  p_plate text, p_city text, p_zone text,
  p_photo_url text, p_id_card_url text, p_id_card_back_url text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text;
  v_is_admin boolean;
  c public.couriers%rowtype;
  v_identity_changed boolean := false;
  v_code text;
  v_try integer;
begin
  if v_me is null then return 'not_courier'; end if;
  select role::text, is_admin into v_role, v_is_admin
    from public.profiles where id = v_me;
  if not found then return 'not_courier'; end if;
  -- Devenir livreur avec le même compte (audit C15) : un client peut
  -- soumettre un dossier complet ; le rôle bascule seulement si le
  -- dossier est complet (contrôles ci-dessous), jamais à vide.
  if length(trim(coalesce(p_plate, ''))) < 4 then return 'invalid_plate'; end if;
  if coalesce(trim(p_photo_url), '') = ''
     or coalesce(trim(p_id_card_url), '') = ''
     or coalesce(trim(p_id_card_back_url), '') = '' then
    return 'incomplete_dossier';
  end if;
  -- Bornes de taille (data URL compressée côté app ~ < 1 Mo ; 8 Mo max brut).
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
      (v_me, upper(trim(p_plate)), coalesce(nullif(trim(p_city), ''), 'Abidjan'),
       coalesce(p_zone, ''), p_photo_url, p_id_card_url, p_id_card_back_url,
       false, false, false, 0, 0, 'en_attente');
    update public.couriers
       set dossier_hash = public.soutra_dossier_hash(v_me)
     where id = v_me;
  else
    v_identity_changed :=
      upper(trim(p_plate)) is distinct from c.plate
      or p_photo_url is distinct from coalesce(c.photo_url, '')
      or p_id_card_url is distinct from coalesce(c.id_card_url, '')
      or p_id_card_back_url is distinct from coalesce(c.id_card_back_url, '');
    update public.couriers set
      plate = upper(trim(p_plate)),
      city = coalesce(nullif(trim(p_city), ''), city),
      zone = coalesce(p_zone, zone),
      photo_url = p_photo_url,
      id_card_url = p_id_card_url,
      id_card_back_url = p_id_card_back_url,
      verified = case when v_identity_changed then false else verified end,
      verification_status = case when v_identity_changed
                                 then 'en_attente' else verification_status end,
      verification_method = case when v_identity_changed
                                 then null else verification_method end,
      verification_score = case when v_identity_changed
                                then null else verification_score end,
      verification_refused_at = case when v_identity_changed
                                     then null else verification_refused_at end,
      refused_dossier_hash = case when v_identity_changed
                                  then null else refused_dossier_hash end,
      online = case when v_identity_changed then false else online end
    where id = v_me;
    -- Empreinte du dossier actuel (refus admin / anti-rejeu IA).
    update public.couriers
       set dossier_hash = public.soutra_dossier_hash(v_me)
     where id = v_me;
    if v_identity_changed then
      update public.subscriptions
         set frozen_since = coalesce(frozen_since, now())
       where courier_id = v_me
         and status in ('actif', 'suspendu')
         and ends_at is not null and ends_at > now();
    end if;
  end if;

  -- Code parrain : généré côté serveur si absent (unique, réessais bornés).
  if not exists (select 1 from public.couriers
                  where id = v_me and coalesce(referral_code, '') <> '') then
    for v_try in 1..5 loop
      v_code := 'SOUTRA-' || upper(substr(
        replace(gen_random_uuid()::text, '-', ''), 1, 8));
      begin
        update public.couriers set referral_code = v_code where id = v_me;
        exit;
      exception when unique_violation then
        if v_try = 5 then raise; end if;
      end;
    end loop;
  end if;

  return case when v_identity_changed then 'revalidation_required' else 'ok' end;
end;
$$;
revoke all on function public.submit_courier_dossier(text, text, text, text, text, text)
  from public, anon;
grant execute on function public.submit_courier_dossier(text, text, text, text, text, text)
  to authenticated;

create or replace function public.update_courier_profile(
  p_plate text, p_city text, p_zone text, p_photo_url text)
returns text language plpgsql security definer set search_path = public as $$
declare c public.couriers%rowtype; v_identity_changed boolean;
begin
  select * into c from public.couriers where id = auth.uid() for update;
  if not found then return 'not_courier'; end if;
  v_identity_changed := coalesce(p_plate,'') is distinct from c.plate
    or coalesce(p_photo_url,'') is distinct from coalesce(c.photo_url,'');
  perform set_config('soutra.trusted', 'true', true);
  update public.couriers set
    plate = coalesce(nullif(trim(p_plate),''), plate),
    city = coalesce(nullif(trim(p_city),''), city),
    zone = coalesce(p_zone, zone),
    photo_url = coalesce(p_photo_url, photo_url),
    verified = case when v_identity_changed then false else verified end,
    verification_refused_at = case when v_identity_changed then null
                                   else verification_refused_at end,
    refused_dossier_hash = case when v_identity_changed then null
                                else refused_dossier_hash end,
    verification_status = case when v_identity_changed then 'en_attente'
                               else verification_status end,
    verification_method = case when v_identity_changed then null
                               else verification_method end,
    verification_score = case when v_identity_changed then null
                              else verification_score end,
    online = case when v_identity_changed then false else online end
  where id = auth.uid();
  if v_identity_changed then
    update public.couriers
       set dossier_hash = public.soutra_dossier_hash(auth.uid())
     where id = auth.uid();
    update public.subscriptions
       set frozen_since = coalesce(frozen_since, now())
     where courier_id = auth.uid()
       and status in ('actif','suspendu')
       and ends_at is not null and ends_at > now();
  end if;
  return case when v_identity_changed then 'revalidation_required' else 'ok' end;
end; $$;
revoke all on function public.update_courier_profile(text,text,text,text)
  from public, anon;
grant execute on function public.update_courier_profile(text,text,text,text)
  to authenticated;
-- Protections livreur : identité changée = revalidation + empreintes
-- réinitialisées ; online/verified/suspended/empreintes gelés en direct.
create or replace function public.protect_courier_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.soutra_is_trusted() then
    return new;
  end if;
  if new.plate is distinct from old.plate
     or new.photo_url is distinct from old.photo_url
     or new.id_card_url is distinct from old.id_card_url
     or new.id_card_back_url is distinct from old.id_card_back_url then
    new.verified := false;
    new.verification_status := 'en_attente';
    new.verification_method := null;
    new.verification_score := null;
    new.verification_checked_at := old.verification_checked_at;
    new.verification_refused_at := null;
    new.refused_dossier_hash := null;
    new.dossier_hash := null;
    new.online := false;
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
    new.referral_code :=
      'SOUTRA-' || upper(substr(replace(new.id::text, '-', ''), 1, 8));
  end if;
  return new;
end;
$$;
drop trigger if exists couriers_insert_guard on public.couriers;
create trigger couriers_insert_guard
  before insert on public.couriers
  for each row execute function public.couriers_insert_guard();

-- Abonnements : gels figés en écriture directe.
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
  return new;
end;
$$;
drop trigger if exists subscriptions_protect on public.subscriptions;
create trigger subscriptions_protect
  before update on public.subscriptions
  for each row execute function public.protect_subscription_columns();

-- ═══ §8. C8 — SasPay : 1 session pending par livreur, rattrapage réel ═════
-- Deux onglets ne peuvent plus créer deux sessions payables : index unique
-- partiel. Les doublons pending existants sont expirés (on garde la plus
-- récente). Le rattrapage admin active réellement, mais UNIQUEMENT sur
-- preuve de paiement déjà vérifiée en base (session 'paid' posée par le
-- webhook/Edge en service_role après contrôle SasPay) : aucune validation
-- manuelle gratuite.

update public.saspay_sessions s
   set status = 'expired', updated_at = now()
 where s.status = 'pending'
   and exists (select 1 from public.saspay_sessions s2
                where s2.courier_id = s.courier_id
                  and s2.status = 'pending'
                  and (s2.created_at > s.created_at
                       or (s2.created_at = s.created_at
                           and s2.session_id > s.session_id)));

create unique index if not exists idx_saspay_sessions_one_pending_per_courier
  on public.saspay_sessions (courier_id)
  where status = 'pending';

-- Expirer les sessions pending périmées d'un livreur (Edge, avant création
-- d'une nouvelle session, après vérification SasPay qu'elle n'est pas payée).
create or replace function public.saspay_expire_stale_pending(
  p_courier uuid, p_max_age_minutes integer default 30)
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  n int;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  update public.saspay_sessions
     set status = 'expired', updated_at = now()
   where courier_id = p_courier
     and status = 'pending'
     and created_at < now()
           - make_interval(mins => greatest(coalesce(p_max_age_minutes, 30), 1));
  get diagnostics n = row_count;
  return n;
end;
$$;

-- ═══ §4. Abonnement : crédit différé, état unique, SasPay ═════════════════
-- Plafond now + 400 jours = plafond d'AFFICHAGE de ends_at, jamais une
-- perte : tout jour au-delà part en deferred_days, converti en ends_at
-- au fil du temps. ends_at ne raccourcit JAMAIS.

-- Convertit le crédit différé en ends_at, en jours entiers, sans jamais
-- dépasser le plafond ni raccourcir. Verrouille la ligne abonnement
-- courante (l'appelant a déjà verrouillé couriers, ou est service_role).
create or replace function public.soutra_apply_deferred_credit(p_courier uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_row public.subscriptions%rowtype;
  v_move integer;
begin
  perform set_config('soutra.trusted', 'true', true);
  select * into v_row
    from public.subscriptions
   where courier_id = p_courier
     and coalesce(deferred_days, 0) > 0
     and ends_at is not null
   order by ends_at + make_interval(days => coalesce(deferred_days, 0)) desc,
            created_at desc
   limit 1
   for update;
  if not found then return; end if;
  -- Fin effective déjà passée : les jours différés ont couru en
  -- calendrier, ils sont consommés (pas de résurrection).
  if v_row.ends_at + make_interval(days => v_row.deferred_days) <= now() then
    update public.subscriptions set deferred_days = 0 where id = v_row.id;
    return;
  end if;
  v_move := least(v_row.deferred_days,
    floor(extract(epoch from
      (now() + interval '400 days') - v_row.ends_at) / 86400)::integer);
  if v_move > 0 then
    update public.subscriptions
       set ends_at = ends_at + make_interval(days => v_move),
           deferred_days = deferred_days - v_move
     where id = v_row.id;
  end if;
end;
$$;
revoke all on function public.soutra_apply_deferred_credit(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_apply_deferred_credit(uuid)
  to service_role;

-- Moteur unique de crédit de jours (paiement, promo, parrainage).
-- Verrous : couriers puis subscriptions (ordre canonique).
-- Gels : un gel devenu sans objet (validé / plus suspendu) est dégelé
-- avec décalage de ends_at AVANT le crédit ; un gel actif reste, les
-- jours crédités s'ajoutent à ends_at et seront décalés au dégel.
create or replace function public.soutra_credit_subscription_days(
  p_courier uuid, p_days integer, p_payment_method text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_suspended boolean;
  v_verified boolean;
  v_row public.subscriptions%rowtype;
  v_cap timestamptz := now() + interval '400 days';
  v_base timestamptz;
  v_desired timestamptz;
  v_new_end timestamptz;
  v_deferred integer;
  v_frozen boolean;
begin
  if p_days is null or p_days <= 0 or p_days > 366 then
    raise exception 'Nombre de jours invalide';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  select suspended, verified into v_suspended, v_verified
    from public.couriers where id = p_courier for update;
  if not found then
    raise exception 'Livreur introuvable';
  end if;

  perform public.soutra_apply_deferred_credit(p_courier);

  select * into v_row
    from public.subscriptions
   where courier_id = p_courier
   order by (status in ('actif', 'suspendu')
             and ends_at is not null
             and ends_at + make_interval(
                   days => coalesce(deferred_days, 0)) > now()) desc,
            ends_at + make_interval(
              days => coalesce(deferred_days, 0)) desc nulls last,
            created_at desc
   limit 1
   for update;

  if not found then
    v_desired := now() + make_interval(days => p_days);
    v_new_end := least(v_desired, v_cap);
    v_deferred := greatest(0,
      ceil(extract(epoch from v_desired - v_new_end) / 86400)::integer);
    insert into public.subscriptions
      (courier_id, amount, status, starts_at, ends_at, validated_at,
       payment_method, frozen_since, suspension_frozen_since, deferred_days)
    values
      (p_courier, 2000,
       case when v_suspended then 'suspendu'::subscription_status
            else 'actif'::subscription_status end,
       now(), v_new_end, now(),
       nullif(p_payment_method, '')::public.payment_method,
       case when v_verified then null else now() end,
       case when v_suspended then now() else null end,
       v_deferred);
    return jsonb_build_object(
      'ends_at', v_new_end,
      'effective_ends_at', v_new_end + make_interval(days => v_deferred),
      'deferred_days', v_deferred,
      'suspended', v_suspended, 'verified', v_verified);
  end if;

  -- Dégels devenus sans objet, avec décalage (aucun jour perdu).
  if v_verified and v_row.frozen_since is not null then
    v_row.ends_at := coalesce(v_row.ends_at, now())
                     + (now() - v_row.frozen_since);
    v_row.frozen_since := null;
  end if;
  if not v_suspended and v_row.suspension_frozen_since is not null then
    v_row.ends_at := coalesce(v_row.ends_at, now())
                     + (now() - v_row.suspension_frozen_since);
    v_row.suspension_frozen_since := null;
  end if;
  if not v_verified and v_row.frozen_since is null
     and v_row.ends_at is not null and v_row.ends_at > now() then
    v_row.frozen_since := now();
  end if;
  if v_suspended and v_row.suspension_frozen_since is null
     and v_row.ends_at is not null and v_row.ends_at > now() then
    v_row.suspension_frozen_since := now();
  end if;

  v_frozen := v_row.frozen_since is not null
              or v_row.suspension_frozen_since is not null;
  -- Base : gelé => ends_at tel quel (le décalage viendra au dégel) ;
  -- sinon jamais avant maintenant ni avant la fin effective actuelle.
  v_base := case when v_frozen
                 then coalesce(v_row.ends_at, now())
                 else greatest(now(), coalesce(v_row.ends_at, now()))
            end;
  v_desired := v_base
    + make_interval(days => coalesce(v_row.deferred_days, 0) + p_days);
  -- Jamais raccourcir : ends_at actuel est un plancher dur.
  v_new_end := greatest(coalesce(v_row.ends_at, v_desired),
                        least(v_desired, v_cap));
  v_deferred := greatest(0,
    ceil(extract(epoch from v_desired - v_new_end) / 86400)::integer);

  update public.subscriptions
     set ends_at = v_new_end,
         deferred_days = v_deferred,
         starts_at = coalesce(starts_at, now()),
         status = case when v_suspended
                       then 'suspendu'::subscription_status
                       else 'actif'::subscription_status end,
         validated_at = now(),
         payment_method = coalesce(
           nullif(p_payment_method, '')::public.payment_method,
           payment_method),
         frozen_since = v_row.frozen_since,
         suspension_frozen_since = v_row.suspension_frozen_since
   where id = v_row.id;

  return jsonb_build_object(
    'ends_at', v_new_end,
    'effective_ends_at', v_new_end + make_interval(days => v_deferred),
    'deferred_days', v_deferred,
    'suspended', v_suspended, 'verified', v_verified);
end;
$$;
revoke all on function public.soutra_credit_subscription_days(
  uuid, integer, text) from public, anon, authenticated;
grant execute on function public.soutra_credit_subscription_days(
  uuid, integer, text) to service_role;

-- Dégel validation (IA ou admin valide) : décalage de ends_at, statut
-- remis à 'actif' si applicable (non suspendu, fin effective future).
-- Ne touche jamais au gel suspension.
create or replace function public.soutra_unfreeze_validation(p_courier uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_suspended boolean;
begin
  perform set_config('soutra.trusted', 'true', true);
  select suspended into v_suspended
    from public.couriers where id = p_courier;
  update public.subscriptions s
     set ends_at = case when s.frozen_since is not null
                              and s.ends_at is not null
                        then s.ends_at + (now() - s.frozen_since)
                        else s.ends_at end,
         frozen_since = null,
         status = case
           when coalesce(v_suspended, false)
             then 'suspendu'::subscription_status
           when (case when s.frozen_since is not null
                            and s.ends_at is not null
                      then s.ends_at + (now() - s.frozen_since)
                      else s.ends_at end)
                + make_interval(days => coalesce(s.deferred_days, 0))
                > now()
             then 'actif'::subscription_status
           else s.status end
   where s.courier_id = p_courier
     and (s.frozen_since is not null
          or s.status in ('en_attente_validation', 'inactif', 'suspendu'));
  perform public.soutra_apply_deferred_credit(p_courier);
end;
$$;
revoke all on function public.soutra_unfreeze_validation(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_unfreeze_validation(uuid)
  to service_role;

-- SOURCE UNIQUE de l'état d'abonnement pour l'app (soi uniquement).
create or replace function public.get_my_subscription_state()
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  s public.subscriptions%rowtype;
  v_effective timestamptz;
  v_status text;
begin
  select * into c from public.couriers where id = auth.uid() for update;
  if not found then
    return jsonb_build_object('found', false, 'usable', false,
                              'status', 'none', 'deferred_days', 0);
  end if;
  perform public.soutra_apply_deferred_credit(auth.uid());
  select * into s
    from public.subscriptions
   where courier_id = auth.uid()
   order by (status in ('actif', 'suspendu')
             and ends_at is not null
             and ends_at + make_interval(
                   days => coalesce(deferred_days, 0)) > now()) desc,
            ends_at + make_interval(
              days => coalesce(deferred_days, 0)) desc nulls last,
            created_at desc
   limit 1
   for update;
  if not found then
    return jsonb_build_object(
      'found', true, 'courier_id', c.id, 'status', 'none',
      'usable', false, 'ends_at', null, 'effective_ends_at', null,
      'deferred_days', 0, 'frozen_since', null,
      'suspension_frozen_since', null, 'frozen', false,
      'freeze_reason', null, 'days_remaining', 0,
      'verified', c.verified, 'suspended', c.suspended,
      'online', c.online);
  end if;
  v_effective := case when s.ends_at is null then null
                      else s.ends_at + make_interval(
                             days => coalesce(s.deferred_days, 0)) end;
  -- Réparation de statut : dégelé + fin effective future + non suspendu
  -- => 'actif' ; suspendu => 'suspendu'. L'état affiché est l'état réel.
  v_status := s.status::text;
  perform set_config('soutra.trusted', 'true', true);
  if c.suspended and v_effective is not null and v_effective > now()
     and v_status = 'actif' then
    update public.subscriptions set status = 'suspendu' where id = s.id;
    v_status := 'suspendu';
  elsif not c.suspended
        and s.frozen_since is null
        and s.suspension_frozen_since is null
        and v_effective is not null and v_effective > now()
        and v_status <> 'actif' then
    update public.subscriptions set status = 'actif' where id = s.id;
    v_status := 'actif';
  end if;
  return jsonb_build_object(
    'found', true,
    'courier_id', c.id,
    'status', v_status,
    'usable', v_status = 'actif'
              and v_effective is not null and v_effective > now()
              and s.frozen_since is null
              and s.suspension_frozen_since is null
              and not c.suspended,
    'ends_at', s.ends_at,
    'effective_ends_at', v_effective,
    'deferred_days', coalesce(s.deferred_days, 0),
    'frozen_since', s.frozen_since,
    'suspension_frozen_since', s.suspension_frozen_since,
    'frozen', s.frozen_since is not null
              or s.suspension_frozen_since is not null,
    'freeze_reason', case
      when s.suspension_frozen_since is not null then 'suspension'
      when s.frozen_since is not null then 'validation'
      else null end,
    'days_remaining', case
      when v_effective is null or v_effective <= now() then 0
      else ceil(extract(epoch from v_effective - now()) / 86400)::integer
      end,
    'verified', c.verified,
    'suspended', c.suspended,
    'online', c.online);
end;
$$;
revoke all on function public.get_my_subscription_state()
  from public, anon;
grant execute on function public.get_my_subscription_state()
  to authenticated;

-- Passage en ligne : applique le crédit différé avant de juger.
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
revoke all on function public.courier_set_online(boolean)
  from public, anon;
grant execute on function public.courier_set_online(boolean)
  to authenticated;

-- Extension promo/parrainage via le moteur unique (jamais raccourcie).
create or replace function public.extend_subscription_days(
  p_courier uuid, p_days integer)
returns timestamptz
language plpgsql security definer set search_path = public
as $$
declare
  v_result jsonb;
begin
  v_result := public.soutra_credit_subscription_days(
                p_courier, p_days, null);
  return (v_result ->> 'ends_at')::timestamptz;
end;
$$;
revoke all on function public.extend_subscription_days(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.extend_subscription_days(uuid, integer)
  to service_role;

-- Activation atomique service_role (idempotente par référence).
create or replace function public.activate_subscription_atomic(
  p_courier uuid, p_days integer, p_payment_ref text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role'
                          or current_user in ('postgres', 'supabase_admin',
                                               'service_role');
  v_inserted integer;
  v_existing_courier uuid;
  v_existing_end timestamptz;
  v_credit jsonb;
begin
  if not v_is_service then
    raise exception 'Activation réservée au paiement SasPay automatique';
  end if;
  if p_days is null or p_days <= 0 or p_days > 366 then
    raise exception 'Nombre de jours invalide';
  end if;
  if p_payment_ref is null or length(trim(p_payment_ref)) = 0
     or length(p_payment_ref) > 200 then
    raise exception 'Référence de paiement invalide';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  -- Verrou couriers avant payment_activations/subscriptions (ordre canonique).
  perform 1 from public.couriers where id = p_courier for update;
  if not found then
    raise exception 'Livreur introuvable';
  end if;
  insert into public.payment_activations
    (courier_id, payment_ref, days, amount, source)
  values (p_courier, trim(p_payment_ref), p_days, 2000, 'saspay')
  on conflict (payment_ref) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    select courier_id, ends_at into v_existing_courier, v_existing_end
      from public.payment_activations
     where payment_ref = trim(p_payment_ref);
    if v_existing_courier is distinct from p_courier then
      return jsonb_build_object('activated', false,
                                'reason', 'payment_ref_conflict');
    end if;
    return jsonb_build_object('activated', false, 'duplicate', true,
                              'ends_at', v_existing_end);
  end if;
  v_credit := public.soutra_credit_subscription_days(
                p_courier, p_days, 'saspay');
  update public.payment_activations
     set ends_at = (v_credit ->> 'ends_at')::timestamptz,
         deferred_days = coalesce((v_credit ->> 'deferred_days')::integer, 0)
   where payment_ref = trim(p_payment_ref);
  return jsonb_build_object(
    'activated', true, 'duplicate', false,
    'suspended', coalesce((v_credit ->> 'suspended')::boolean, false),
    'ends_at', v_credit ->> 'ends_at',
    'effective_ends_at', v_credit ->> 'effective_ends_at',
    'deferred_days', coalesce((v_credit ->> 'deferred_days')::integer, 0));
end;
$$;
revoke all on function public.activate_subscription_atomic(uuid, integer, text)
  from public, anon, authenticated;
grant execute on function public.activate_subscription_atomic(uuid, integer, text)
  to service_role;

-- ─── SasPay : preuve exacte, sessions terminales, verrou checkout ─────────

-- Activation depuis une session payée prouvée. Montant session exigé :
-- 2 000 F exactement, devise XOF, 30 jours. Idempotente par référence.

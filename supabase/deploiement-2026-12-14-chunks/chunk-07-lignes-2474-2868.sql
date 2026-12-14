revoke all on function public.saspay_expire_stale_pending(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.saspay_expire_stale_pending(uuid, integer)
  to service_role;

-- Activation interne depuis une session payée prouvée. Idempotente par
-- référence de paiement. Respecte gel validation + gel suspension.
-- Jamais appelable directement par un utilisateur (revoke authenticated) :
-- seuls le webhook (saspay_mark_session_paid) et le rattrapage admin sur
-- session déjà 'paid' y accèdent, via leurs fonctions security definer.
create or replace function public.soutra_activate_paid_session(
  p_session_id text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  s public.saspay_sessions%rowtype;
  v_ref text;
  v_days integer;
  v_suspended boolean;
  v_verified boolean;
  v_row public.subscriptions%rowtype;
  v_base timestamptz;
  v_new_end timestamptz;
  v_cap timestamptz := now() + interval '400 days';
  v_inserted integer;
  v_existing_courier uuid;
  v_existing_end timestamptz;
begin
  select * into s from public.saspay_sessions
   where session_id = p_session_id for update;
  if not found then
    return jsonb_build_object('activated', false, 'reason', 'not_found');
  end if;
  if s.status <> 'paid' then
    return jsonb_build_object('activated', false,
                              'reason', 'not_paid_no_activation');
  end if;
  if s.amount is null or s.amount < 2000
     or upper(coalesce(s.currency, '')) <> 'XOF' then
    return jsonb_build_object('activated', false,
                              'reason', 'invalid_amount_or_currency');
  end if;
  v_ref := coalesce(nullif(trim(s.transaction_reference), ''),
                    nullif(trim(s.transaction_id), ''),
                    s.session_id);
  v_days := least(366, floor(s.amount / 2000)::integer * 30);

  perform set_config('soutra.trusted', 'true', true);
  select suspended, verified into v_suspended, v_verified
    from public.couriers where id = s.courier_id for update;
  if not found then
    return jsonb_build_object('activated', false, 'reason', 'courier_not_found');
  end if;

  insert into public.payment_activations
    (courier_id, payment_ref, days, amount, source)
  values (s.courier_id, v_ref, v_days, s.amount::integer, 'saspay')
  on conflict (payment_ref) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    select courier_id, ends_at into v_existing_courier, v_existing_end
      from public.payment_activations where payment_ref = v_ref;
    if v_existing_courier is distinct from s.courier_id then
      return jsonb_build_object('activated', false,
                                'reason', 'payment_ref_conflict');
    end if;
    return jsonb_build_object('activated', false, 'duplicate', true,
                              'ends_at', v_existing_end);
  end if;

  select * into v_row
    from public.subscriptions
   where courier_id = s.courier_id
   order by (status in ('actif', 'suspendu')
             and ends_at is not null and ends_at > now()) desc,
            ends_at desc nulls last,
            created_at desc
   limit 1
   for update;
  if not found then
    v_new_end := least(now() + make_interval(days => v_days), v_cap);
    insert into public.subscriptions
      (courier_id, amount, status, starts_at, ends_at, validated_at,
       payment_method, frozen_since, suspension_frozen_since)
    values
      (s.courier_id, 2000,
       case when v_suspended then 'suspendu'::subscription_status
            else 'actif'::subscription_status end,
       now(), v_new_end, now(), 'saspay'::payment_method,
       case when v_verified then null else now() end,
       case when v_suspended then now() else null end);
  else
    v_base := case when v_row.frozen_since is not null
                     or v_row.suspension_frozen_since is not null
                   then least(coalesce(v_row.ends_at, now()), v_cap)
                   else greatest(now(),
                                 least(coalesce(v_row.ends_at, now()), v_cap))
              end;
    v_new_end := least(v_base + make_interval(days => v_days), v_cap);
    update public.subscriptions
       set ends_at = v_new_end,
           starts_at = coalesce(starts_at, now()),
           status = case when v_suspended then 'suspendu'::subscription_status
                         else 'actif'::subscription_status end,
           validated_at = now(),
           payment_method = 'saspay'::payment_method,
           frozen_since = case when v_verified then null
                               else coalesce(frozen_since, now()) end,
           suspension_frozen_since =
             case when v_suspended
                  then coalesce(suspension_frozen_since, now())
                  else null end
     where id = v_row.id;
  end if;

  update public.payment_activations
     set ends_at = v_new_end
   where payment_ref = v_ref;

  return jsonb_build_object('activated', true, 'duplicate', false,
                            'suspended', v_suspended, 'days', v_days,
                            'ends_at', v_new_end);
end;
$$;
revoke all on function public.soutra_activate_paid_session(text)
  from public, anon, authenticated;
grant execute on function public.soutra_activate_paid_session(text)
  to service_role;

-- Webhook / réconciliation Edge : après vérification SasPay (signature,
-- montant, devise, statut session côté API), marquer payée + activer,
-- atomiquement. C'est la SEULE porte d'entrée d'une preuve de paiement.
create or replace function public.saspay_mark_session_paid(
  p_session_id text, p_transaction_reference text,
  p_amount numeric, p_currency text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  s public.saspay_sessions%rowtype;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  if p_amount is null or p_amount < 2000
     or upper(coalesce(p_currency, '')) <> 'XOF' then
    return jsonb_build_object('activated', false,
                              'reason', 'invalid_amount_or_currency');
  end if;
  select * into s from public.saspay_sessions
   where session_id = p_session_id for update;
  if not found then
    return jsonb_build_object('activated', false, 'reason', 'not_found');
  end if;
  if s.status = 'paid'
     and coalesce(s.transaction_reference, '') is distinct from
         coalesce(nullif(trim(p_transaction_reference), ''),
                  s.transaction_reference) then
    return jsonb_build_object('activated', false,
                              'reason', 'already_paid_other_reference');
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.saspay_sessions
     set status = 'paid',
         transaction_reference =
           coalesce(nullif(trim(p_transaction_reference), ''),
                    transaction_reference),
         amount = p_amount,
         currency = upper(p_currency),
         paid_at = coalesce(paid_at, now()),
         updated_at = now()
   where session_id = p_session_id;
  return public.soutra_activate_paid_session(p_session_id);
end;
$$;
revoke all on function public.saspay_mark_session_paid(
  text, text, numeric, text) from public, anon, authenticated;
grant execute on function public.saspay_mark_session_paid(
  text, text, numeric, text) to service_role;

-- Rattrapage admin RÉEL : active si et seulement si la session est déjà
-- 'paid' en base (preuve SasPay vérifiée par le serveur). Sinon refus
-- explicite, aucune activation gratuite.
create or replace function public.admin_reconcile_saspay_session(
  p_session_id text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  s public.saspay_sessions%rowtype;
  v_result jsonb;
begin
  if not public.is_admin() then return 'not_admin'; end if;
  select * into s from public.saspay_sessions
   where session_id = p_session_id;
  if not found then return 'not_found'; end if;
  if s.status <> 'paid' then
    return 'not_paid_no_activation';
  end if;
  v_result := public.soutra_activate_paid_session(p_session_id);
  if coalesce((v_result ->> 'activated')::boolean, false) then
    return 'activated';
  end if;
  if coalesce((v_result ->> 'duplicate')::boolean, false) then
    return 'already_activated';
  end if;
  return coalesce(v_result ->> 'reason', 'activation_failed');
end;
$$;
revoke all on function public.admin_reconcile_saspay_session(text)
  from public, anon;
grant execute on function public.admin_reconcile_saspay_session(text)
  to authenticated;

-- Extension de jours (promo/parrainage) : gels validation + suspension.
create or replace function public.extend_subscription_days(
  p_courier uuid, p_days integer)
returns timestamptz
language plpgsql security definer set search_path = public
as $$
declare
  v_suspended boolean;
  v_verified boolean;
  v_row public.subscriptions%rowtype;
  v_base timestamptz;
  v_new_end timestamptz;
  v_cap timestamptz := now() + interval '400 days';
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
  select * into v_row
    from public.subscriptions
   where courier_id = p_courier
   order by (status in ('actif', 'suspendu')
             and ends_at is not null and ends_at > now()) desc,
            ends_at desc nulls last,
            created_at desc
   limit 1
   for update;
  if not found then
    v_new_end := least(now() + make_interval(days => p_days), v_cap);
    insert into public.subscriptions
      (courier_id, amount, status, starts_at, ends_at, validated_at,
       frozen_since, suspension_frozen_since)
    values
      (p_courier, 2000,
       case when v_suspended then 'suspendu'::subscription_status
            else 'actif'::subscription_status end,
       now(), v_new_end, now(),
       case when v_verified then null else now() end,
       case when v_suspended then now() else null end);
    return v_new_end;
  end if;
  v_base := case when v_row.frozen_since is not null
                   or v_row.suspension_frozen_since is not null
                 then least(coalesce(v_row.ends_at, now()), v_cap)
                 else greatest(now(),
                               least(coalesce(v_row.ends_at, now()), v_cap))
            end;
  v_new_end := least(v_base + make_interval(days => p_days), v_cap);
  update public.subscriptions
     set ends_at = v_new_end,
         starts_at = coalesce(starts_at, now()),
         status = case when v_suspended then 'suspendu'::subscription_status
                       else 'actif'::subscription_status end,
         validated_at = now(),
         frozen_since = case when v_verified then null
                             else coalesce(frozen_since, now()) end,
         suspension_frozen_since =
           case when v_suspended
                then coalesce(suspension_frozen_since, now())
                else null end
   where id = v_row.id;
  return v_new_end;
end;
$$;
revoke all on function public.extend_subscription_days(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.extend_subscription_days(uuid, integer)
  to service_role;

-- Activation SasPay automatique : service_role uniquement, gels respectés.
-- (Révoquée à authenticated ici et réaffirmée en fin de fichier.)
create or replace function public.activate_subscription_atomic(
  p_courier uuid, p_days integer, p_payment_ref text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role'
                          or current_user in ('postgres', 'supabase_admin',
                                               'service_role');
  v_suspended boolean;
  v_verified boolean;
  v_row public.subscriptions%rowtype;
  v_base timestamptz;
  v_new_end timestamptz;
  v_cap timestamptz := now() + interval '400 days';
  v_inserted integer;
  v_existing_end timestamptz;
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

  select suspended, verified into v_suspended, v_verified
    from public.couriers where id = p_courier for update;
  if not found then
    raise exception 'Livreur introuvable';
  end if;

  insert into public.payment_activations
    (courier_id, payment_ref, days, amount, source)
  values (p_courier, trim(p_payment_ref), p_days, 2000, 'saspay')
  on conflict (payment_ref) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    select ends_at into v_existing_end
      from public.payment_activations
     where payment_ref = trim(p_payment_ref);
    return jsonb_build_object('activated', false, 'duplicate', true,
                              'suspended', v_suspended,
                              'ends_at', v_existing_end);
  end if;

  select * into v_row
    from public.subscriptions
   where courier_id = p_courier
   order by (status in ('actif', 'suspendu')
             and ends_at is not null and ends_at > now()) desc,
            ends_at desc nulls last,
            created_at desc
   limit 1
   for update;
  if not found then
    v_new_end := least(now() + make_interval(days => p_days), v_cap);
    insert into public.subscriptions
      (courier_id, amount, status, starts_at, ends_at, validated_at,
       payment_method, frozen_since, suspension_frozen_since)
    values
      (p_courier, 2000,
       case when v_suspended then 'suspendu'::subscription_status
            else 'actif'::subscription_status end,
       now(), v_new_end, now(), 'saspay'::payment_method,
       case when v_verified then null else now() end,
       case when v_suspended then now() else null end);
  else
    v_base := case when v_row.frozen_since is not null
                     or v_row.suspension_frozen_since is not null
                   then least(coalesce(v_row.ends_at, now()), v_cap)
                   else greatest(now(),
                                 least(coalesce(v_row.ends_at, now()), v_cap))
              end;
    v_new_end := least(v_base + make_interval(days => p_days), v_cap);
    update public.subscriptions
       set ends_at = v_new_end,
           starts_at = coalesce(starts_at, now()),
           status = case when v_suspended then 'suspendu'::subscription_status
                         else 'actif'::subscription_status end,
           validated_at = now(),
           payment_method = 'saspay'::payment_method,
           frozen_since = case when v_verified then null
                               else coalesce(frozen_since, now()) end,
           suspension_frozen_since =
             case when v_suspended
                  then coalesce(suspension_frozen_since, now())
                  else null end
     where id = v_row.id;
  end if;

  update public.payment_activations
     set ends_at = v_new_end
   where payment_ref = trim(p_payment_ref);

  return jsonb_build_object('activated', true, 'duplicate', false,
                            'suspended', v_suspended, 'ends_at', v_new_end);
end;
$$;

create or replace function public.soutra_activate_paid_session(
  p_session_id text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  s public.saspay_sessions%rowtype;
  v_ref text;
  v_inserted integer;
  v_existing_courier uuid;
  v_existing_end timestamptz;
  v_credit jsonb;
begin
  select * into s from public.saspay_sessions
   where session_id = p_session_id for update;
  if not found then
    return jsonb_build_object('activated', false, 'reason', 'not_found');
  end if;
  if s.status in ('refunded', 'chargeback', 'reversed') then
    return jsonb_build_object('activated', false,
                              'reason', 'session_refunded_no_activation');
  end if;
  if s.status <> 'paid' then
    return jsonb_build_object('activated', false,
                              'reason', 'not_paid_no_activation');
  end if;
  if s.amount is distinct from 2000::numeric
     or upper(coalesce(s.currency, '')) <> 'XOF' then
    return jsonb_build_object('activated', false,
                              'reason', 'invalid_amount_or_currency');
  end if;
  v_ref := coalesce(nullif(trim(s.transaction_reference), ''),
                    nullif(trim(s.transaction_id), ''),
                    s.session_id);
  perform set_config('soutra.trusted', 'true', true);
  perform 1 from public.couriers where id = s.courier_id for update;
  if not found then
    return jsonb_build_object('activated', false,
                              'reason', 'courier_not_found');
  end if;
  insert into public.payment_activations
    (courier_id, payment_ref, days, amount, source)
  values (s.courier_id, v_ref, 30, 2000, 'saspay')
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
  v_credit := public.soutra_credit_subscription_days(
                s.courier_id, 30, 'saspay');
  update public.payment_activations
     set ends_at = (v_credit ->> 'ends_at')::timestamptz,
         deferred_days = coalesce((v_credit ->> 'deferred_days')::integer, 0)
   where payment_ref = v_ref;
  return jsonb_build_object(
    'activated', true, 'duplicate', false, 'days', 30,
    'suspended', coalesce((v_credit ->> 'suspended')::boolean, false),
    'ends_at', v_credit ->> 'ends_at',
    'effective_ends_at', v_credit ->> 'effective_ends_at',
    'deferred_days', coalesce((v_credit ->> 'deferred_days')::integer, 0));
end;
$$;
revoke all on function public.soutra_activate_paid_session(text)
  from public, anon, authenticated;
grant execute on function public.soutra_activate_paid_session(text)
  to service_role;

-- SEULE porte d'entrée d'une preuve de paiement (webhook signé ou
-- re-vérification SasPay PAID par le checkout). Exigences strictes :
-- montant événement = montant session = 2 000, devise événement =
-- devise session = XOF, référence non vide. La preuve stockée
-- (amount/currency) n'est JAMAIS écrasée. Session expired/cancelled
-- acceptée (paiement signé prouvé, trace terminale conservée) ;
-- refunded/chargeback/reversed et creating/failed refusées.
create or replace function public.saspay_mark_session_paid(
  p_session_id text, p_transaction_reference text,
  p_amount numeric, p_currency text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  s public.saspay_sessions%rowtype;
  v_ref text := nullif(trim(coalesce(p_transaction_reference, '')), '');
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  if v_ref is null or length(v_ref) > 200 then
    return jsonb_build_object('activated', false,
                              'reason', 'missing_reference');
  end if;
  select * into s from public.saspay_sessions
   where session_id = p_session_id for update;
  if not found then
    return jsonb_build_object('activated', false, 'reason', 'not_found');
  end if;
  if s.status in ('refunded', 'chargeback', 'reversed') then
    return jsonb_build_object('activated', false,
                              'reason', 'session_refunded_no_activation');
  end if;
  if s.status not in ('pending', 'expired', 'cancelled', 'paid') then
    return jsonb_build_object('activated', false,
                              'reason', 'session_not_payable');
  end if;
  if p_amount is distinct from s.amount
     or s.amount is distinct from 2000::numeric
     or upper(coalesce(p_currency, '')) is distinct from
        upper(coalesce(s.currency, ''))
     or upper(coalesce(s.currency, '')) <> 'XOF' then
    return jsonb_build_object('activated', false,
                              'reason', 'amount_or_currency_mismatch');
  end if;
  if s.transaction_reference is not null
     and trim(s.transaction_reference) <> ''
     and trim(s.transaction_reference) is distinct from v_ref then
    return jsonb_build_object('activated', false,
                              'reason', 'already_paid_other_reference');
  end if;
  perform set_config('soutra.trusted', 'true', true);
  -- amount/currency volontairement NON mis à jour : preuve d'origine.
  update public.saspay_sessions
     set status = 'paid',
         transaction_reference = coalesce(
           nullif(trim(transaction_reference), ''), v_ref),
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

-- Rattrapage admin : active uniquement sur session déjà 'paid' prouvée.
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
  if s.status in ('refunded', 'chargeback', 'reversed') then
    return 'session_refunded_no_activation';
  end if;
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

-- Marquer une session terminale UNIQUEMENT sur statut SasPay vérifié
-- (FAILED/EXPIRED/CANCELLED/NOT_FOUND relu chez SasPay par l'Edge).
-- Trace durable : terminal_status/verified_at/source. Une session
-- payée ou remboursée ne peut jamais être marquée terminale.
create or replace function public.saspay_mark_session_terminal(
  p_session_id text, p_saspay_status text, p_source text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  s public.saspay_sessions%rowtype;
  v_status text := upper(trim(coalesce(p_saspay_status, '')));
  v_local text;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  v_local := case v_status
    when 'FAILED' then 'failed'
    when 'EXPIRED' then 'expired'
    when 'CANCELLED' then 'cancelled'
    when 'NOT_FOUND' then 'expired'
    else null end;
  if v_local is null then
    return jsonb_build_object('marked', false,
                              'reason', 'not_a_terminal_status');
  end if;
  select * into s from public.saspay_sessions
   where session_id = p_session_id for update;
  if not found then
    return jsonb_build_object('marked', false, 'reason', 'not_found');
  end if;
  if s.status in ('paid', 'refunded', 'chargeback', 'reversed') then
    return jsonb_build_object('marked', false,
                              'reason', 'session_already_settled',
                              'status', s.status);
  end if;
  if s.status in ('failed', 'expired', 'cancelled') then
    return jsonb_build_object('marked', false, 'duplicate', true,
                              'status', s.status);
  end if;
  if s.status <> 'pending' then
    return jsonb_build_object('marked', false,
                              'reason', 'session_not_pending',
                              'status', s.status);
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.saspay_sessions
     set status = v_local,
         terminal_status = lower(v_status),
         terminal_verified_at = now(),
         terminal_source = left(coalesce(p_source, 'saspay_status'), 80),
         updated_at = now()
   where session_id = p_session_id;
  return jsonb_build_object('marked', true, 'status', v_local);
end;
$$;
revoke all on function public.saspay_mark_session_terminal(text, text, text)
  from public, anon, authenticated;
grant execute on function public.saspay_mark_session_terminal(text, text, text)
  to service_role;

-- DÉPRÉCIÉE : n'expire plus rien. Expirer une session payable sans
-- statut terminal SasPay vérifié peut perdre un paiement encaissé ;
-- passer par saspay_mark_session_terminal après relecture SasPay.
-- Conservée en no-op pour ne pas casser un ancien déploiement Edge
-- pendant la fenêtre de bascule.
create or replace function public.saspay_expire_stale_pending(
  p_courier uuid, p_max_age_minutes integer default 30)
returns integer
language plpgsql security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  return 0;
end;
$$;
revoke all on function public.saspay_expire_stale_pending(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.saspay_expire_stale_pending(uuid, integer)
  to service_role;

-- Nettoyage : seuls les verrous 'creating' périmés (> 1 jour) partent.
-- Sessions pending : jamais expirées ici. Sessions terminales/payées :
-- trace durable, jamais supprimées.
create or replace function public.cleanup_saspay_sessions()
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_deleted integer;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  delete from public.saspay_sessions
   where status = 'creating'
     and created_at < now() - interval '1 day';
  get diagnostics v_deleted = row_count;
  return jsonb_build_object('expired', 0, 'deleted', v_deleted,
                            'terminal_sessions_kept', true);
end;
$$;
revoke all on function public.cleanup_saspay_sessions()
  from public, anon, authenticated;
grant execute on function public.cleanup_saspay_sessions()
  to service_role;

-- Verrou checkout atomique : un seul 'creating' par livreur, posé en
-- base (visible de tous les isolates), index unique partiel en filet.
-- Refuse aussi si une session pending existe déjà à cet instant.
create or replace function public.saspay_claim_checkout(p_courier uuid)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_existing public.saspay_sessions%rowtype;
  v_lock_id text;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  perform pg_advisory_xact_lock(
    hashtext('soutra_checkout_claim_' || p_courier::text));
  select * into v_existing
    from public.saspay_sessions
   where courier_id = p_courier and status = 'pending'
   order by created_at desc
   limit 1;
  if found then
    return jsonb_build_object('claimed', false,
                              'reason', 'pending_exists',
                              'session_id', v_existing.session_id);
  end if;
  select * into v_existing
    from public.saspay_sessions
   where courier_id = p_courier and status = 'creating'
     and created_at >= now() - interval '2 minutes'
   order by created_at desc
   limit 1;
  if found then
    return jsonb_build_object('claimed', false,
                              'reason', 'creating_in_progress',
                              'session_id', v_existing.session_id);
  end if;
  delete from public.saspay_sessions
   where courier_id = p_courier and status = 'creating'
     and created_at < now() - interval '2 minutes';
  v_lock_id := 'creating-' || p_courier::text || '-'
               || gen_random_uuid()::text;
  begin
    insert into public.saspay_sessions
      (session_id, courier_id, amount, currency, status, checkout_url)
    values (v_lock_id, p_courier, 2000, 'XOF', 'creating', null);
  exception when unique_violation then
    return jsonb_build_object('claimed', false,
                              'reason', 'creating_in_progress');
  end;
  return jsonb_build_object('claimed', true, 'lock_id', v_lock_id);
end;
$$;
revoke all on function public.saspay_claim_checkout(uuid)
  from public, anon, authenticated;
grant execute on function public.saspay_claim_checkout(uuid)
  to service_role;

create or replace function public.saspay_release_checkout_claim(
  p_lock_id text)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  n integer;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  delete from public.saspay_sessions
   where session_id = p_lock_id and status = 'creating';
  get diagnostics n = row_count;
  return n > 0;
end;
$$;
revoke all on function public.saspay_release_checkout_claim(text)
  from public, anon, authenticated;
grant execute on function public.saspay_release_checkout_claim(text)
  to service_role;


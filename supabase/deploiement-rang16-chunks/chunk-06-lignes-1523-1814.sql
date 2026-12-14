  update public.promo_codes
     set uses_count = uses_count + 1
   where id = v_promo.id;
  perform public.extend_subscription_days(v_me, v_promo.days);
  update public.promo_attempts
     set success = true
   where id = (select id from public.promo_attempts
                where courier_id = v_me
                order by attempted_at desc limit 1);
  return 'ok';
end;
$$;

create or replace function public.register_rate_limit_hit(
  p_ip text, p_phone text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_ip_hash text := encode(sha256(convert_to(
    'ip:' || coalesce(nullif(trim(p_ip), ''), 'unknown'), 'UTF8')), 'hex');
  v_phone_hash text := encode(sha256(convert_to(
    'phone:' || coalesce(nullif(trim(p_phone), ''), 'unknown'), 'UTF8')),
    'hex');
  v_ip_count integer;
  v_phone_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  -- Ordre de verrou fixe (ip puis phone) : pas de deadlock entre appels.
  perform pg_advisory_xact_lock(hashtext('soutra_register_ip_' || v_ip_hash));
  perform pg_advisory_xact_lock(
    hashtext('soutra_register_phone_' || v_phone_hash));
  select count(*) into v_ip_count
    from public.register_attempts
   where kind = 'ip' and key_hash = v_ip_hash
     and attempted_at > now() - interval '1 hour';
  -- CGNAT mobile CI : des centaines d'utilisateurs partagent une IP.
  -- 30/h bloquait des inscriptions légitimes ; le quota téléphone
  -- (5/h) reste la garde principale, l'IP ne borne que l'abus massif.
  -- IP inconnue : aucun bucket commun (sinon tous les inconnus se
  -- bloquent entre eux), seul le quota téléphone s'applique.
  if coalesce(nullif(trim(p_ip), ''), 'unknown') <> 'unknown'
     and v_ip_count >= 300 then
    return jsonb_build_object('allowed', false, 'reason', 'ip');
  end if;
  select count(*) into v_phone_count
    from public.register_attempts
   where kind = 'phone' and key_hash = v_phone_hash
     and attempted_at > now() - interval '1 hour';
  if v_phone_count >= 5 then
    return jsonb_build_object('allowed', false, 'reason', 'phone');
  end if;
  if coalesce(nullif(trim(p_ip), ''), 'unknown') <> 'unknown' then
    insert into public.register_attempts (kind, key_hash)
    values ('ip', v_ip_hash);
  end if;
  insert into public.register_attempts (kind, key_hash)
  values ('phone', v_phone_hash);
  -- Purge opportuniste bornée (rétention 2 h, ~1 appel sur 100).
  if random() < 0.01 then
    delete from public.register_attempts
     where attempted_at < now() - interval '2 hours';
  end if;
  return jsonb_build_object('allowed', true, 'reason', null);
end;
$$;

-- ═══ §10. Annuaire fermé ══════════════════════════════════════════════════
-- Avant : tout compte authentifié listait profils et fiches de TOUS les
-- livreurs vérifiés (nom, plaque, zone, ville, note, code parrain,
-- annulations, en ligne). Maintenant : soi, admin, vis-à-vis d'une
-- course uniquement. La carte des collègues et les noms clients des
-- demandes non assignées se réduisent d'autant (vie privée d'abord ;
-- l'offre reste affichable sans nom client, les contacts passent par
-- get_delivery_contact).
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated
  using (
    id = auth.uid()
    or public.is_admin()
    or exists (select 1 from public.deliveries d
                where (d.client_id = profiles.id and d.courier_id = auth.uid())
                   or (d.courier_id = profiles.id and d.client_id = auth.uid()))
  );

drop policy if exists couriers_select on public.couriers;
create policy couriers_select on public.couriers
  for select to authenticated
  using (
    id = auth.uid()
    or public.is_admin()
    or exists (select 1 from public.deliveries d
                where d.courier_id = couriers.id and d.client_id = auth.uid())
  );

-- ═══ §11. SasPay : remboursement atomique, journal, checkout borné ═════════
-- Remboursement : avant, claim puis écritures séparées session →
-- abonnement → livreur ; un échec après le retrait rendait le claim
-- réclamable et le rejeu retirait les jours une deuxième fois.
-- Maintenant une seule transaction : clé d'idempotence insérée, jours
-- retirés (crédit différé d'abord), session refunded, livreur hors
-- ligne si désactivé. Conflit de clé = doublon, aucun second retrait.
create table if not exists public.saspay_refunds (
  refund_key   text primary key,
  session_id   text,
  courier_id   uuid not null references public.couriers (id) on delete cascade,
  days_removed integer not null,
  deactivated  boolean not null default false,
  created_at   timestamptz not null default now()
);
alter table public.saspay_refunds enable row level security;
revoke all on table public.saspay_refunds from public, anon, authenticated;
grant select, insert, update, delete on table public.saspay_refunds
  to service_role;

create or replace function public.saspay_apply_refund(
  p_refund_key text, p_session_id text, p_courier uuid, p_days integer)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_days integer := least(366, greatest(1, coalesce(p_days, 30)));
  v_inserted integer;
  v_sub record;
  v_deferred integer;
  v_from_deferred integer;
  v_remaining integer;
  v_new_ends timestamptz;
  v_new_deferred integer;
  v_still_active boolean;
  v_deactivated boolean := false;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  insert into public.saspay_refunds
    (refund_key, session_id, courier_id, days_removed)
  values (p_refund_key, p_session_id, p_courier, v_days)
  on conflict (refund_key) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    return jsonb_build_object('applied', false, 'duplicate', true,
                              'deactivated', false);
  end if;
  if p_session_id is not null then
    update public.saspay_sessions
       set status = 'refunded', updated_at = now()
     where session_id = p_session_id;
  end if;
  select * into v_sub
    from public.subscriptions
   where courier_id = p_courier
     and status in ('actif', 'suspendu')
     and ends_at is not null
     and ends_at + make_interval(days => coalesce(deferred_days, 0)) > now()
   order by ends_at + make_interval(days => coalesce(deferred_days, 0)) desc
   limit 1
   for update;
  if found then
    v_deferred := greatest(0, coalesce(v_sub.deferred_days, 0));
    v_from_deferred := least(v_deferred, v_days);
    v_remaining := v_days - v_from_deferred;
    v_new_ends := greatest(now(),
      v_sub.ends_at - make_interval(days => v_remaining));
    v_new_deferred := v_deferred - v_from_deferred;
    v_still_active :=
      v_new_ends + make_interval(days => v_new_deferred)
        > now() + interval '60 seconds';
    update public.subscriptions
       set ends_at = v_new_ends,
           deferred_days = v_new_deferred,
           status = case when v_still_active then status
                         else 'inactif'::subscription_status end,
           frozen_since = case when v_still_active then frozen_since
                               else null end,
           suspension_frozen_since =
             case when v_still_active then suspension_frozen_since
                  else null end
     where id = v_sub.id;
    v_deactivated := not v_still_active;
  end if;
  if v_deactivated then
    update public.couriers set online = false where id = p_courier;
    update public.saspay_refunds set deactivated = true
     where refund_key = p_refund_key;
  end if;
  return jsonb_build_object('applied', true, 'duplicate', false,
                            'deactivated', v_deactivated);
end;
$$;
revoke all on function public.saspay_apply_refund(text, text, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.saspay_apply_refund(text, text, uuid, integer)
  to service_role;

-- Journal webhook : l'outcome final remplace l'outcome initial
-- (unmatched/failed → processed/refunded) sans écraser la preuve brute
-- du premier événement. Avant, l'upsert ignoreDuplicates figeait le
-- journal sur le premier outcome.
create or replace function public.saspay_journal_event(
  p_event text, p_transaction_id text, p_transaction_reference text,
  p_session_id text, p_courier uuid, p_amount numeric, p_currency text,
  p_network text, p_outcome text, p_raw jsonb)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  if p_transaction_reference is null or trim(p_transaction_reference) = '' then
    insert into public.saspay_events
      (event, transaction_id, transaction_reference, session_id,
       courier_id, amount, currency, network, outcome, raw, updated_at)
    values
      (p_event, p_transaction_id, null, p_session_id, p_courier,
       p_amount, p_currency, p_network, p_outcome, p_raw, now());
    return;
  end if;
  insert into public.saspay_events
    (event, transaction_id, transaction_reference, session_id,
     courier_id, amount, currency, network, outcome, raw, updated_at)
  values
    (p_event, p_transaction_id, p_transaction_reference, p_session_id,
     p_courier, p_amount, p_currency, p_network, p_outcome, p_raw, now())
  on conflict (transaction_reference) do update
    set outcome = excluded.outcome,
        session_id = coalesce(excluded.session_id, saspay_events.session_id),
        courier_id = coalesce(excluded.courier_id, saspay_events.courier_id),
        transaction_id = coalesce(excluded.transaction_id,
                                  saspay_events.transaction_id),
        updated_at = now();
end;
$$;
revoke all on function public.saspay_journal_event(
  text, text, text, text, uuid, numeric, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.saspay_journal_event(
  text, text, text, text, uuid, numeric, text, text, text, jsonb)
  to service_role;

-- Checkout : sessions paid non activées BORNÉES côté SQL (avant, tout
-- l'historique paid du livreur était lu et comparé en mémoire).
create or replace function public.saspay_unactivated_paid_sessions(
  p_courier uuid)
returns table (
  session_id text, transaction_reference text, transaction_id text,
  amount numeric, currency text)
language plpgsql stable security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  return query
    select s.session_id, s.transaction_reference, s.transaction_id,
           s.amount, s.currency
      from public.saspay_sessions s
     where s.courier_id = p_courier
       and s.status = 'paid'
       and not exists (
         select 1 from public.payment_activations a
          where a.courier_id = p_courier
            and a.payment_ref in (s.transaction_reference,
                                  s.transaction_id, s.session_id))
     order by s.paid_at desc nulls last
     limit 20;
end;
$$;
revoke all on function public.saspay_unactivated_paid_sessions(uuid)
  from public, anon, authenticated;
grant execute on function public.saspay_unactivated_paid_sessions(uuid)
  to service_role;

-- Réaffirmations rang 15 (contrat) : helpers purs accordés, variantes
-- internes d'éligibilité fermées aux rôles API.
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
revoke all on function public.soutra_courier_can_take_delivery_internal(
  uuid, uuid) from public, anon, authenticated;


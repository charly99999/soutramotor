create or replace function public.courier_positions_guard()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_km double precision;
  v_seconds double precision;
begin
  if new.lat is null or new.lng is null
     or new.lat not between -90 and 90
     or new.lng not between -180 and 180 then
    raise exception 'Position GPS invalide';
  end if;
  if tg_op = 'UPDATE' and new.courier_id is distinct from old.courier_id then
    raise exception 'Changement de livreur interdit sur une position';
  end if;
  if new.updated_at is null or new.updated_at > now() then
    new.updated_at := now();
  end if;
  if tg_op = 'UPDATE' then
    if new.updated_at < old.updated_at then
      -- Fix périmé renvoyé par l'app : on garde le plus récent.
      new.lat := old.lat;
      new.lng := old.lng;
      new.updated_at := old.updated_at;
      return new;
    end if;
    v_km := public.soutra_haversine_km(old.lat, old.lng,
                                       new.lat, new.lng);
    v_seconds := extract(epoch from new.updated_at - old.updated_at);
    if v_km > 0.5 and v_seconds < 60
       and v_km / greatest(v_seconds, 1) > 0.0556 then
      -- > 200 km/h : glitch GPS, position précédente conservée.
      new.lat := old.lat;
      new.lng := old.lng;
      new.updated_at := old.updated_at;
      return new;
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists courier_positions_guard on public.courier_positions;
create trigger courier_positions_guard
  before insert or update on public.courier_positions
  for each row execute function public.courier_positions_guard();

-- Promo : 8 caractères minimum à la création (les codes existants plus
-- courts restent utilisables jusqu'à expiration seulement si déjà en
-- base — redeem les refuse, voir ci-dessous ; les modifier vers un code
-- court est interdit, les incréments d'usage restent possibles).
create or replace function public.promo_codes_guard()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if new.max_uses is null or new.max_uses <= 0 then
    raise exception 'Code promo : nombre d''utilisations maximum obligatoire';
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
drop trigger if exists promo_codes_guard on public.promo_codes;
create trigger promo_codes_guard
  before insert or update on public.promo_codes
  for each row execute function public.promo_codes_guard();

-- Retours promo mappés : 'already_used' et 'suspended' distingués (état
-- propre à l'utilisateur, aucun oracle) ; inexistant/expiré/épuisé/
-- inactif/trop court restent 'invalid' générique anti-brute-force.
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
     or v_promo.max_uses is null
     or v_promo.uses_count >= v_promo.max_uses
     or v_promo.days <= 0 or v_promo.days > 366 then
    return 'invalid';
  end if;
  insert into public.promo_redemptions (promo_code_id, courier_id, days_added)
  values (v_promo.id, v_me, v_promo.days)
  on conflict (promo_code_id, courier_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then return 'already_used'; end if;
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
revoke all on function public.redeem_promo_code(text) from public, anon;
grant execute on function public.redeem_promo_code(text) to authenticated;

-- Rate-limit inscription durable : 30/h par IP, 5/h par numéro,
-- fenêtre glissante 1 h, compteurs en base (tous isolates confondus).
-- À appeler par register-user APRÈS validation syntaxique complète :
-- les requêtes mal formées ne brûlent pas le quota d'un numéro.
-- Seules les tentatives autorisées sont comptées (un attaquant ne peut
-- pas prolonger indéfiniment le blocage d'un numéro en insistant).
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
  if v_ip_count >= 30 then
    return jsonb_build_object('allowed', false, 'reason', 'ip');
  end if;
  select count(*) into v_phone_count
    from public.register_attempts
   where kind = 'phone' and key_hash = v_phone_hash
     and attempted_at > now() - interval '1 hour';
  if v_phone_count >= 5 then
    return jsonb_build_object('allowed', false, 'reason', 'phone');
  end if;
  insert into public.register_attempts (kind, key_hash)
  values ('ip', v_ip_hash), ('phone', v_phone_hash);
  -- Purge opportuniste bornée (rétention 2 h, ~1 appel sur 100).
  if random() < 0.01 then
    delete from public.register_attempts
     where attempted_at < now() - interval '2 hours';
  end if;
  return jsonb_build_object('allowed', true, 'reason', null);
end;
$$;
revoke all on function public.register_rate_limit_hit(text, text)
  from public, anon, authenticated;
grant execute on function public.register_rate_limit_hit(text, text)
  to service_role;

-- ═══ §7. Enregistrement du rang 14 (seulement maintenant) + contrôles ═════

-- Activation manuelle : toujours fermée, réaffirmé.
revoke all on function public.activate_subscription_atomic(uuid, integer, text)
  from public, anon, authenticated;
grant execute on function public.activate_subscription_atomic(uuid, integer, text)
  to service_role;
revoke insert, update, delete on table public.subscriptions
  from authenticated;

insert into public.schema_migrations (name, rank)
values ('migration_audit_final_2026-12-14.sql', 14)
on conflict (name) do update
  set rank = greatest(public.schema_migrations.rank, excluded.rank);

notify pgrst, 'reload schema';

-- Contrôles (lecture seule). Attendus :
--   rang_14_enregistre=true, plancher_standard_10km=1500,
--   plancher_urgent_10km=2250, plancher_standard_court=800,
--   plancher_urgent_court=1200, ai_record_5_args_present=false,
--   activation_auth=false, activation_service=true,
--   verrou_creating_unique=true, colonne_deferred_days=true,
--   sessions_pending_doublons=0, refus_non_leves = nombre de dossiers
--   actuellement bloqués admin (informatif).
select
  exists (select 1 from public.schema_migrations
           where name = 'migration_audit_final_2026-12-14.sql'
             and rank = 14) as rang_14_enregistre,
  public.soutra_price_floor(10, 'standard') as plancher_standard_10km,
  public.soutra_price_floor(10, 'urgent')   as plancher_urgent_10km,
  public.soutra_price_floor(0.2, 'standard') as plancher_standard_court,
  public.soutra_price_floor(0.2, 'urgent')   as plancher_urgent_court,
  to_regprocedure(
    'public.ai_record_verification(uuid,text,integer,text,jsonb)')
    is not null as ai_record_5_args_present,
  has_function_privilege('authenticated',
    'public.activate_subscription_atomic(uuid,integer,text)', 'execute')
    as activation_auth,
  has_function_privilege('service_role',
    'public.activate_subscription_atomic(uuid,integer,text)', 'execute')
    as activation_service,
  has_function_privilege('authenticated',
    'public.get_my_subscription_state()', 'execute')
    as etat_abonnement_rpc,
  has_function_privilege('authenticated',
    'public.saspay_claim_checkout(uuid)', 'execute')
    as claim_checkout_auth,
  exists (select 1 from pg_indexes
           where schemaname = 'public'
             and indexname =
               'idx_saspay_sessions_one_creating_per_courier')
    as verrou_creating_unique,
  exists (select 1 from information_schema.columns
           where table_schema = 'public'
             and table_name = 'subscriptions'
             and column_name = 'deferred_days')
    as colonne_deferred_days,
  has_column_privilege('authenticated', 'public.subscriptions',
    'suspension_frozen_since', 'select') as gel_suspension_lisible,
  has_column_privilege('authenticated', 'public.subscriptions',
    'deferred_days', 'select') as differe_lisible,
  (select count(*) from (
     select courier_id from public.saspay_sessions
      where status = 'pending'
      group by courier_id having count(*) > 1) dup)
    as sessions_pending_doublons,
  (select count(*) from public.courier_refused_dossiers
    where lifted_at is null) as refus_non_leves,
  (select count(*) from public.subscriptions
    where coalesce(deferred_days, 0) > 0) as abonnements_avec_differe;

-- Signatures du contrat rang 14 (1 ligne par fonction attendue).
select p.proname,
       pg_get_function_identity_arguments(p.oid) as arguments
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('get_my_subscription_state', 'admin_verify_courier',
                     'ai_claim_verification', 'ai_record_verification',
                     'saspay_mark_session_paid',
                     'saspay_mark_session_terminal',
                     'saspay_claim_checkout',
                     'saspay_release_checkout_claim',
                     'register_rate_limit_hit', 'redeem_promo_code',
                     'submit_courier_dossier', 'update_courier_profile')
 order by p.proname, arguments;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin rang 14. Étapes suivantes (hors SQL, même fenêtre) :
--   1. Redéployer les 4 Edge Functions (checkout : PAID re-vérifié =>
--      saspay_mark_session_paid avant recent_payment, toutes les pending
--      examinées, verrou claim RPC ; webhook : montant exact 2 000,
--      sessions expired/cancelled acceptées sur paiement signé ;
--      verify : refus admin seul habilité à lever, plaque honnête ;
--      register : rate-limit durable après validation).
--   2. Republier l'app sur le contrat (get_my_subscription_state,
--      admin_verify_courier avec empreinte vue, retours promo/dossier).
--   3. Parcours réel : inscription -> IA auto -> paiement -> en ligne
--      -> commande -> offre -> livraison code 6 chiffres ; dossier
--      refusé -> nouveau dossier -> IA bloquée -> validation admin.
-- ═══════════════════════════════════════════════════════════════════════════

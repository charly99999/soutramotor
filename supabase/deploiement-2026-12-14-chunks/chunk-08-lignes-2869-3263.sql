revoke all on function public.activate_subscription_atomic(uuid, integer, text)
  from public, anon, authenticated;
grant execute on function public.activate_subscription_atomic(uuid, integer, text)
  to service_role;

-- ═══ §9. Promo : anti-brute-force, plafond et expiration obligatoires ═════

-- Existing illimités/sans expiration : bornés honnêtement avant contraintes.
update public.promo_codes
   set max_uses = greatest(coalesce(uses_count, 0), 1)
 where max_uses is null;
update public.promo_codes
   set max_uses = uses_count
 where uses_count > max_uses;
update public.promo_codes
   set expires_at = now() + interval '30 days'
 where expires_at is null;
update public.promo_codes
   set days = least(greatest(days, 1), 366)
 where days < 1 or days > 366;

alter table public.promo_codes
  alter column max_uses set not null,
  alter column expires_at set not null;
do $$ begin
  alter table public.promo_codes
    add constraint promo_codes_max_uses_chk check (max_uses > 0);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.promo_codes
    add constraint promo_codes_days_chk check (days between 1 and 366);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.promo_codes
    add constraint promo_codes_uses_le_max_chk
    check (uses_count <= max_uses);
exception when duplicate_object then null; end $$;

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
  if length(trim(coalesce(new.code, ''))) not between 3 and 64 then
    raise exception 'Code promo : code entre 3 et 64 caractères';
  end if;
  new.code := upper(trim(new.code));
  return new;
end;
$$;
drop trigger if exists promo_codes_guard on public.promo_codes;
create trigger promo_codes_guard
  before insert or update on public.promo_codes
  for each row execute function public.promo_codes_guard();

create table if not exists public.promo_attempts (
  id           uuid primary key default gen_random_uuid(),
  courier_id   uuid not null references public.couriers (id) on delete cascade,
  success      boolean not null default false,
  attempted_at timestamptz not null default now()
);
create index if not exists idx_promo_attempts_courier
  on public.promo_attempts (courier_id, attempted_at desc);
alter table public.promo_attempts enable row level security;
revoke all on table public.promo_attempts from public, anon, authenticated;
grant select, insert, update, delete on table public.promo_attempts
  to service_role;

-- 10 essais / heure / utilisateur, réponse générique 'invalid' sinon.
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
    return 'invalid';
  end if;
  if p_code is null or length(trim(p_code)) = 0 or length(p_code) > 64 then
    return 'invalid';
  end if;
  select * into v_promo
    from public.promo_codes
   where upper(code) = upper(trim(p_code))
   for update;
  if not found then return 'invalid'; end if;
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
  if v_inserted = 0 then return 'invalid'; end if;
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

-- ═══ §10. C9 — GPS : updated_at borné serveur, âge honnête ════════════════
-- Un updated_at futur est ramené à maintenant ; un updated_at passé est
-- conservé tel quel (l'âge affiché reste vrai). Le serveur ne rafraîchit
-- jamais un horodatage à la place du client. Reste côté app : ne pas
-- renvoyer un ancien fix avec l'heure actuelle (voir rapport).

create or replace function public.courier_positions_guard()
returns trigger
language plpgsql set search_path = public
as $$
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
  return new;
end;
$$;
drop trigger if exists courier_positions_guard on public.courier_positions;
create trigger courier_positions_guard
  before insert or update on public.courier_positions
  for each row execute function public.courier_positions_guard();

-- Lecture position : soi, admin, client d'une course active (restitution
-- incluse : le client doit voir le colis revenir).
drop policy if exists positions_select on public.courier_positions;
create policy positions_select on public.courier_positions
  for select to authenticated
  using (
    courier_id = auth.uid()
    or public.is_admin()
    or exists (
      select 1 from public.deliveries d
       where d.courier_id = courier_positions.courier_id
         and d.client_id = auth.uid()
         and (d.status in ('acceptee', 'recuperee', 'en_route')
              or d.status::text = 'a_restituer'))
  );

-- Suivi public : statut a_restituer exposé tel quel, position fraîche
-- seulement, lien expirant 24 h après clôture.
create or replace function public.get_public_tracking(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
  v_first_name text;
  v_lat double precision;
  v_lng double precision;
  v_updated timestamptz;
begin
  if p_token is null or length(trim(p_token)) < 16 then
    return jsonb_build_object('found', false);
  end if;
  select * into d from public.deliveries where tracking_token = p_token;
  if not found then
    return jsonb_build_object('found', false);
  end if;
  if d.status in ('livree', 'annulee')
     and coalesce(d.delivered_at, d.restitution_closed_at,
                  d.status_since, d.created_at)
         < now() - interval '24 hours' then
    return jsonb_build_object('found', false);
  end if;
  if d.courier_id is not null then
    select split_part(p.name, ' ', 1) into v_first_name
      from public.profiles p where p.id = d.courier_id;
    if d.status in ('acceptee', 'recuperee', 'en_route')
       or d.status::text = 'a_restituer' then
      select cp.lat, cp.lng, cp.updated_at into v_lat, v_lng, v_updated
        from public.courier_positions cp
       where cp.courier_id = d.courier_id
         and cp.updated_at > now() - interval '5 minutes'
         and cp.updated_at <= now();
    end if;
  end if;
  return jsonb_build_object(
    'found', true,
    'status', d.status::text,
    'city', d.city,
    'pickup_label', d.pickup_label,
    'dropoff_label', d.dropoff_label,
    'pickup_lat', d.pickup_lat,
    'pickup_lng', d.pickup_lng,
    'dropoff_lat', d.dropoff_lat,
    'dropoff_lng', d.dropoff_lng,
    'priority', d.priority,
    'courier_first_name', v_first_name,
    'courier_lat', v_lat,
    'courier_lng', v_lng,
    'position_updated_at', v_updated,
    'created_at', d.created_at,
    'accepted_at', d.accepted_at,
    'picked_up_at', d.picked_up_at,
    'delivered_at', d.delivered_at
  );
end;
$$;
revoke all on function public.get_public_tracking(text) from public;
grant execute on function public.get_public_tracking(text)
  to anon, authenticated;

-- ═══ §11. C11 — Notation : garde security definer, colonnes explicites ════

create or replace function public.ratings_insert_guard()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_status public.delivery_status;
  v_client uuid;
  v_courier uuid;
begin
  if new.stars is null or new.stars not between 1 and 5 then
    raise exception 'Note invalide';
  end if;
  new.comment := left(trim(coalesce(new.comment, '')), 1000);
  if public.is_admin() then return new; end if;
  select status, client_id, courier_id
    into v_status, v_client, v_courier
    from public.deliveries where id = new.delivery_id;
  if not found
     or v_status <> 'livree'
     or v_client is distinct from auth.uid()
     or new.client_id is distinct from auth.uid()
     or v_courier is distinct from new.courier_id
     or new.courier_id = new.client_id then
    raise exception 'Notation non autorisée';
  end if;
  return new;
end;
$$;
revoke all on function public.ratings_insert_guard()
  from public, anon, authenticated;
drop trigger if exists ratings_insert_guard on public.ratings;
create trigger ratings_insert_guard
  before insert on public.ratings
  for each row execute function public.ratings_insert_guard();

-- ═══ §12. Verrouillage : registre d'ordre + activation manuelle fermée ════

-- Réaffirmation du registre déjà rempli au §0 (mêmes valeurs ; le rang
-- ne baisse jamais, cf. trigger schema_migrations_guard).
insert into public.schema_migrations (name, rank) values
  ('schema.sql', 1),
  ('migration_v4.sql', 2),
  ('migration_securite.sql', 3),
  ('migration_saspay.sql', 4),
  ('migration_expiration_15min.sql', 5),
  ('migration_corrections_2026-12-14.sql', 6),
  ('migration_validation_avant_paiement.sql', 7),
  ('migration_validation_ia.sql', 8),
  ('migration_dispatch_yango.sql', 9),
  ('migration_piece_recto_verso.sql', 10),
  ('migration_reparation_privileges.sql', 11),
  ('migration_sans_validation_manuelle_abonnement.sql', 12),
  ('migration_corrections_finales_2026-12-14.sql', 13)
on conflict (name) do update
  set rank = greatest(public.schema_migrations.rank, excluded.rank);

-- Activation manuelle : JAMAIS rouverte. Réaffirmé à chaque application,
-- même si un fichier antérieur réappliqué par erreur l'avait rouverte
-- (la garde d'ordre en tête des anciennes migrations bloque ce cas).
revoke all on function public.activate_subscription_atomic(uuid, integer, text)
  from public, anon, authenticated;
grant execute on function public.activate_subscription_atomic(uuid, integer, text)
  to service_role;
revoke insert, update, delete on table public.subscriptions from authenticated;
revoke all on table public.subscriptions from public, anon;
drop policy if exists subs_insert on public.subscriptions;
drop policy if exists subs_update_courier on public.subscriptions;
drop policy if exists subs_admin_all on public.subscriptions;

notify pgrst, 'reload schema';

-- ═══ §13. Vérifications finales (lecture seule) ═══════════════════════════
-- Attendus : a_restituer_present=true, activation_auth=false,
-- activation_service=true, promo_sans_plafond=0, promo_sans_expiration=0,
-- sessions_pending_doublons=0, positions_futures=0,
-- plancher_standard_10km=1500, plancher_urgent_10km=2250,
-- plancher_standard_court=800, plancher_urgent_court=1200.

select
  exists (select 1 from pg_enum e
           join pg_type t on t.oid = e.enumtypid
          where t.typname = 'delivery_status'
            and e.enumlabel = 'a_restituer') as a_restituer_present,
  has_function_privilege('authenticated',
    'public.activate_subscription_atomic(uuid,integer,text)', 'execute')
    as activation_auth,
  has_function_privilege('service_role',
    'public.activate_subscription_atomic(uuid,integer,text)', 'execute')
    as activation_service,
  has_function_privilege('authenticated',
    'public.request_restitution(uuid,text)', 'execute') as restitution_rpc,
  has_function_privilege('authenticated',
    'public.unlock_confirmation_code(uuid)', 'execute') as unlock_rpc,
  has_function_privilege('authenticated',
    'public.suspend_courier(uuid,boolean)', 'execute') as suspend_rpc,
  has_function_privilege('authenticated',
    'public.courier_set_online(boolean)', 'execute') as set_online_rpc,
  has_function_privilege('authenticated',
    'public.ai_claim_verification(uuid)', 'execute') as ai_claim_auth,
  (select count(*) from public.promo_codes where max_uses is null)
    as promo_sans_plafond,
  (select count(*) from public.promo_codes where expires_at is null)
    as promo_sans_expiration,
  (select count(*) from (
     select courier_id from public.saspay_sessions
      where status = 'pending'
      group by courier_id having count(*) > 1) dup)
    as sessions_pending_doublons,
  (select count(*) from public.courier_positions where updated_at > now())
    as positions_futures,
  public.soutra_price_floor(10, 'standard') as plancher_standard_10km,
  public.soutra_price_floor(10, 'urgent')   as plancher_urgent_10km,
  public.soutra_price_floor(0.2, 'standard') as plancher_standard_court,
  public.soutra_price_floor(0.2, 'urgent')   as plancher_urgent_court,
  (select count(*) from public.deliveries
    where status::text = 'a_restituer') as courses_a_restituer,
  (select count(*) from public.schema_migrations) as migrations_enregistrees;

-- Signatures RPC du contrat (1 ligne par fonction attendue).
select p.proname,
       pg_get_function_identity_arguments(p.oid) as arguments
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('courier_set_online', 'complete_delivery',
                     'request_restitution', 'courier_confirm_restitution',
                     'admin_close_restitution', 'unlock_confirmation_code',
                     'client_unlock_code', 'suspend_courier',
                     'admin_set_suspension', 'client_confirm_delivery',
                     'redeem_promo_code', 'admin_reconcile_saspay_session',
                     'ai_claim_verification',
                     'ai_release_verification_claim',
                     'ai_record_verification', 'saspay_mark_session_paid',
                     'saspay_expire_stale_pending',
                     'activate_subscription_atomic')
 order by p.proname, arguments;

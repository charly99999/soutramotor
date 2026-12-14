-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ne jamais réappliquer ce fichier (rang 2) après une migration de rang
-- supérieur : cela régresserait silencieusement les protections récentes
-- (activation manuelle rouverte, code/téléphone relisibles, index 1-course
-- recréé...). Voir supabase/ORDRE_MIGRATIONS.md.
do $$
declare
  v_max_rank integer;
begin
  if to_regclass('public.schema_migrations') is not null then
    execute 'select coalesce(max(rank), 0) from public.schema_migrations'
      into v_max_rank;
    if v_max_rank > 2 then
      raise exception
        'Migration migration_v4.sql (rang 2) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration « Lot V4 — Application niveau PRO »
-- ═══════════════════════════════════════════════════════════════════════════
-- À exécuter MANUELLEMENT, une seule fois, dans :
--   Supabase Dashboard → SQL Editor → New query → coller → Run.
-- APRÈS schema.sql et migration_paystack.sql. Le script est idempotent
-- autant que possible (IF NOT EXISTS / OR REPLACE / DROP POLICY IF EXISTS).
--
-- Contenu :
--   1. Livraisons : lien de suivi public (tracking_token), drapeau
--      « prioritaire » et trace d'annulation par un livreur.
--   2. Livreurs : code parrain unique + compteur d'annulations.
--   3. Profils : l'utilisateur peut modifier SON nom (rôle / is_admin /
--      téléphone restent protégés par trigger).
--   4. Nouvelles tables : saved_addresses (adresses favorites client),
--      support_reports (signalements), business_requests (compte
--      entreprise), referrals (parrainage), promo_codes + promo_redemptions.
--   5. RPC : get_public_tracking (page publique /suivi/<token>, anonyme),
--      courier_cancel_delivery (garantie anti-annulation),
--      register_referral + apply_referral_bonus (+7 jours au parrain),
--      redeem_promo_code (codes promo d'abonnement),
--      extend_subscription_days (aide interne partagée).
--
-- Ordre de mise en ligne complet : voir DEPLOIEMENT.md, « Étape 10 — Lot V4 ».
-- ═══════════════════════════════════════════════════════════════════════════

create extension if not exists "pgcrypto";

-- ═══ 1. Livraisons : suivi public, priorité, annulation livreur ════════════

alter table public.deliveries
  add column if not exists tracking_token text,
  add column if not exists priority boolean not null default false,
  add column if not exists cancelled_by_courier_id uuid
    references public.couriers (id) on delete set null,
  add column if not exists cancelled_by_courier_at timestamptz;

-- Jetons pour les livraisons existantes (128 bits, non devinables).
update public.deliveries
  set tracking_token = encode(gen_random_bytes(16), 'hex')
  where tracking_token is null or tracking_token = '';

alter table public.deliveries
  alter column tracking_token set default encode(gen_random_bytes(16), 'hex'),
  alter column tracking_token set not null;

create unique index if not exists idx_deliveries_tracking_token
  on public.deliveries (tracking_token);

create index if not exists idx_deliveries_priority
  on public.deliveries (city, status, priority)
  where status = 'en_attente';

-- Garde à l'insertion : un client ne peut pas se déclarer « prioritaire »
-- lui-même, et chaque livraison reçoit un jeton de suivi.
create or replace function public.deliveries_insert_guard()
returns trigger
language plpgsql set search_path = public
as $$
begin
  new.priority := false;
  if new.tracking_token is null or new.tracking_token = '' then
    new.tracking_token := encode(gen_random_bytes(16), 'hex');
  end if;
  return new;
end;
$$;

drop trigger if exists deliveries_insert_guard on public.deliveries;
create trigger deliveries_insert_guard
  before insert on public.deliveries
  for each row execute function public.deliveries_insert_guard();

-- Protection des colonnes sensibles (remplace la version de schema.sql) :
-- le jeton, la priorité et la trace d'annulation ne sont modifiables que
-- par l'admin ou les fonctions de confiance (drapeau « soutra.trusted »).
create or replace function public.protect_delivery_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.is_admin() or current_setting('soutra.trusted', true) = 'true' then
    return new;
  end if;
  new.confirmation_code       := old.confirmation_code;
  new.price                   := old.price;
  new.client_id               := old.client_id;
  new.code_attempts           := old.code_attempts;
  new.admin_close_reason      := old.admin_close_reason;
  new.closed_by_admin         := old.closed_by_admin;
  new.client_confirmed        := old.client_confirmed;
  new.tracking_token          := old.tracking_token;
  new.priority                := old.priority;
  new.cancelled_by_courier_id := old.cancelled_by_courier_id;
  new.cancelled_by_courier_at := old.cancelled_by_courier_at;
  return new;
end;
$$;

-- ═══ 2. Livreurs : code parrain + compteur d'annulations ═══════════════════

alter table public.couriers
  add column if not exists referral_code text,
  add column if not exists cancellations_count integer not null default 0;

-- Codes parrain pour les livreurs déjà inscrits (uniques car dérivés de l'id).
update public.couriers
  set referral_code = 'SOUTRA-' || upper(substr(replace(id::text, '-', ''), 1, 8))
  where referral_code is null or referral_code = '';

create unique index if not exists idx_couriers_referral_code
  on public.couriers (referral_code);

-- Protection (remplace la version de schema.sql) : le compteur
-- d'annulations n'est modifiable que par les fonctions de confiance /
-- l'admin ; le code parrain, une fois posé, ne change plus.
create or replace function public.protect_courier_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.is_admin() or current_setting('soutra.trusted', true) = 'true' then
    return new;
  end if;
  new.verified            := old.verified;
  new.rating_avg          := old.rating_avg;
  new.rating_count        := old.rating_count;
  new.cancellations_count := old.cancellations_count;
  if old.referral_code is not null then
    new.referral_code := old.referral_code;
  end if;
  return new;
end;
$$;

-- ═══ 3. Profils : modification de son propre nom ═══════════════════════════

drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
  for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

create or replace function public.protect_profile_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.is_admin() or current_setting('soutra.trusted', true) = 'true' then
    return new;
  end if;
  new.role     := old.role;
  new.is_admin := old.is_admin;
  new.phone    := old.phone;
  return new;
end;
$$;

drop trigger if exists profiles_protect on public.profiles;
create trigger profiles_protect
  before update on public.profiles
  for each row execute function public.protect_profile_columns();

-- ═══ 4. Nouvelles tables ═══════════════════════════════════════════════════

-- Adresses favorites du client (Maison / Bureau / Autre)
create table if not exists public.saved_addresses (
  id           uuid primary key default gen_random_uuid(),
  client_id    uuid not null references public.profiles (id) on delete cascade,
  label        text not null check (label in ('Maison', 'Bureau', 'Autre')),
  address_text text not null,
  lat          double precision,
  lng          double precision,
  created_at   timestamptz not null default now()
);

create index if not exists idx_saved_addresses_client
  on public.saved_addresses (client_id, created_at desc);

-- Signalements / demandes d'assistance (visibles par l'admin)
create table if not exists public.support_reports (
  id          uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references public.profiles (id) on delete cascade,
  delivery_id uuid references public.deliveries (id) on delete set null,
  category    text not null default 'autre',
  message     text not null,
  status      text not null default 'nouveau'
              check (status in ('nouveau', 'en_cours', 'resolu')),
  created_at  timestamptz not null default now()
);

create index if not exists idx_support_reports_reporter
  on public.support_reports (reporter_id, created_at desc);
create index if not exists idx_support_reports_status
  on public.support_reports (status, created_at desc);

-- Demandes « SOUTRAMOTOR Entreprise » (vitrine + formulaire, pas de
-- facturation automatique dans ce lot)
create table if not exists public.business_requests (
  id               uuid primary key default gen_random_uuid(),
  profile_id       uuid references public.profiles (id) on delete set null,
  company_name     text not null,
  phone            text not null,
  estimated_volume text not null default '',
  message          text not null default '',
  status           text not null default 'nouveau'
                   check (status in ('nouveau', 'en_cours', 'resolu')),
  created_at       timestamptz not null default now()
);

create index if not exists idx_business_requests_status
  on public.business_requests (status, created_at desc);

-- Parrainage livreur : un filleul par ligne (unique), bonus +7 jours
-- appliqué une seule fois quand le filleul active son premier abonnement.
create table if not exists public.referrals (
  id                  uuid primary key default gen_random_uuid(),
  referrer_courier_id uuid not null references public.couriers (id) on delete cascade,
  referred_courier_id uuid not null unique references public.couriers (id) on delete cascade,
  referral_code_used  text not null,
  bonus_applied       boolean not null default false,
  bonus_applied_at    timestamptz,
  created_at          timestamptz not null default now(),
  check (referrer_courier_id <> referred_courier_id)
);

create index if not exists idx_referrals_referrer
  on public.referrals (referrer_courier_id, created_at desc);

-- Codes promo d'abonnement (créés par l'admin) + utilisations
create table if not exists public.promo_codes (
  id         uuid primary key default gen_random_uuid(),
  code       text not null unique,
  days       integer not null check (days > 0),
  max_uses   integer check (max_uses is null or max_uses > 0),  -- null = illimité
  uses_count integer not null default 0,
  active     boolean not null default true,
  expires_at timestamptz,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.promo_redemptions (
  id            uuid primary key default gen_random_uuid(),
  promo_code_id uuid not null references public.promo_codes (id) on delete cascade,
  courier_id    uuid not null references public.couriers (id) on delete cascade,
  days_added    integer not null,
  created_at    timestamptz not null default now(),
  unique (promo_code_id, courier_id)  -- un même code : une fois par livreur
);

-- ─── Droits de base + RLS sur les nouvelles tables ──────────────────────────

grant select, insert, update, delete on
  public.saved_addresses, public.support_reports, public.business_requests,
  public.referrals, public.promo_codes, public.promo_redemptions
to authenticated, service_role;

alter table public.saved_addresses   enable row level security;
alter table public.support_reports   enable row level security;
alter table public.business_requests enable row level security;
alter table public.referrals         enable row level security;
alter table public.promo_codes       enable row level security;
alter table public.promo_redemptions enable row level security;

-- saved_addresses : le client gère les siennes ; l'admin peut les lire.
drop policy if exists addresses_owner_all on public.saved_addresses;
create policy addresses_owner_all on public.saved_addresses
  for all to authenticated
  using (client_id = auth.uid()) with check (client_id = auth.uid());

drop policy if exists addresses_admin_select on public.saved_addresses;
create policy addresses_admin_select on public.saved_addresses
  for select to authenticated
  using (public.is_admin());

-- support_reports : chacun crée / voit les siens ; l'admin voit et traite tout.
drop policy if exists reports_insert_own on public.support_reports;
create policy reports_insert_own on public.support_reports
  for insert to authenticated
  with check (reporter_id = auth.uid());

drop policy if exists reports_select_own on public.support_reports;
create policy reports_select_own on public.support_reports
  for select to authenticated
  using (reporter_id = auth.uid() or public.is_admin());

drop policy if exists reports_admin_all on public.support_reports;
create policy reports_admin_all on public.support_reports
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- business_requests : dépôt par un utilisateur connecté ; lecture soi/admin.
drop policy if exists business_insert_own on public.business_requests;
create policy business_insert_own on public.business_requests
  for insert to authenticated
  with check (profile_id = auth.uid());

drop policy if exists business_select_own on public.business_requests;
create policy business_select_own on public.business_requests
  for select to authenticated
  using (profile_id = auth.uid() or public.is_admin());

drop policy if exists business_admin_all on public.business_requests;
create policy business_admin_all on public.business_requests
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- referrals : lecture par le parrain, le filleul et l'admin. L'écriture
-- passe uniquement par register_referral() / apply_referral_bonus().
drop policy if exists referrals_select on public.referrals;
create policy referrals_select on public.referrals
  for select to authenticated
  using (
    referrer_courier_id = auth.uid()
    or referred_courier_id = auth.uid()
    or public.is_admin()
  );

-- promo_codes : seul l'admin les voit et les gère (les livreurs ne peuvent
-- pas énumérer les codes ; l'utilisation passe par redeem_promo_code()).
drop policy if exists promo_codes_admin_all on public.promo_codes;
create policy promo_codes_admin_all on public.promo_codes
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- promo_redemptions : le livreur voit ses utilisations ; l'admin voit tout.
drop policy if exists promo_redemptions_select on public.promo_redemptions;
create policy promo_redemptions_select on public.promo_redemptions
  for select to authenticated
  using (courier_id = auth.uid() or public.is_admin());

-- ═══ 5. RPC ════════════════════════════════════════════════════════════════

-- ── 5.1 Suivi public partageable ────────────────────────────────────────────
-- Lecture ANONYME strictement limitée à la livraison portant ce jeton :
-- statut, adresses (ville + libellés saisis), points de retrait/livraison
-- pour la carte, prénom du livreur et sa position GPS. Aucune autre donnée
-- (ni téléphone, ni code de confirmation, ni prix) n'est exposée.
create or replace function public.get_public_tracking(p_token text)
returns jsonb
language plpgsql security definer set search_path = public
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
  select * into d from public.deliveries where tracking_token = trim(p_token);
  if not found then
    return jsonb_build_object('found', false);
  end if;
  if d.courier_id is not null then
    select split_part(p.name, ' ', 1) into v_first_name
      from public.profiles p where p.id = d.courier_id;
    select cp.lat, cp.lng, cp.updated_at into v_lat, v_lng, v_updated
      from public.courier_positions cp where cp.courier_id = d.courier_id;
  end if;
  return jsonb_build_object(
    'found', true,
    'status', d.status,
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

grant execute on function public.get_public_tracking(text) to anon, authenticated;

-- ── 5.2 Aide interne : prolonger un abonnement de N jours ──────────────────
-- Même logique que validateSubscription() / le webhook Paystack : la base
-- est max(fin actuelle si encore valide, maintenant). Crée la ligne si le
-- livreur n'en a aucune. Réservée aux fonctions de confiance : aucun accès
-- direct pour anon / authenticated.
create or replace function public.extend_subscription_days(p_courier uuid, p_days integer)
returns timestamptz
language plpgsql security definer set search_path = public
as $$
declare
  v_row public.subscriptions%rowtype;
  v_base timestamptz;
  v_new_end timestamptz;
begin
  if p_days is null or p_days <= 0 then
    raise exception 'Nombre de jours invalide';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  select * into v_row
    from public.subscriptions
    where courier_id = p_courier
    order by (status = 'actif' and ends_at is not null and ends_at > now()) desc,
             ends_at desc nulls last,
             created_at desc
    limit 1;
  if not found then
    v_new_end := now() + make_interval(days => p_days);
    insert into public.subscriptions
      (courier_id, amount, status, starts_at, ends_at, validated_at)
    values
      (p_courier, 2000, 'actif', now(), v_new_end, now());
    return v_new_end;
  end if;
  v_base := greatest(coalesce(v_row.ends_at, now()), now());
  v_new_end := v_base + make_interval(days => p_days);
  update public.subscriptions
    set ends_at = v_new_end,
        starts_at = coalesce(starts_at, now()),
        status = case
                   when status in ('inactif', 'en_attente_validation')
                     then 'actif'::subscription_status
                   else status
                 end,
        validated_at = now()
    where id = v_row.id;
  return v_new_end;
end;
$$;

revoke execute on function public.extend_subscription_days(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.extend_subscription_days(uuid, integer)
  to service_role;

-- ── 5.3 Parrainage : enregistrer un filleul ────────────────────────────────
-- Retourne : 'ok' | 'code_not_found' | 'self_referral' |
--            'already_registered' | 'not_courier'
create or replace function public.register_referral(p_code text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_referrer uuid;
  v_inserted integer;
begin
  if v_me is null then return 'not_courier'; end if;
  if not exists (select 1 from public.couriers where id = v_me) then
    return 'not_courier';
  end if;
  if p_code is null or length(trim(p_code)) = 0 then
    return 'code_not_found';
  end if;
  select id into v_referrer
    from public.couriers
    where upper(referral_code) = upper(trim(p_code));
  if not found then return 'code_not_found'; end if;
  if v_referrer = v_me then return 'self_referral'; end if;
  insert into public.referrals (referrer_courier_id, referred_courier_id, referral_code_used)
  values (v_referrer, v_me, upper(trim(p_code)))
  on conflict (referred_courier_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then return 'already_registered'; end if;
  return 'ok';
end;
$$;

grant execute on function public.register_referral(text) to authenticated;

-- ── 5.4 Parrainage : appliquer le bonus +7 jours au parrain ────────────────
-- À appeler quand le filleul active son abonnement (validation manuelle
-- admin OU webhook Paystack). Idempotent : bonus_applied garantit une
-- seule application par filleul. Retourne true si un bonus a été appliqué.
create or replace function public.apply_referral_bonus(p_referred uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_ref public.referrals%rowtype;
begin
  select * into v_ref
    from public.referrals
    where referred_courier_id = p_referred
      and not bonus_applied
    order by created_at
    limit 1;
  if not found then return false; end if;
  perform public.extend_subscription_days(v_ref.referrer_courier_id, 7);
  update public.referrals
    set bonus_applied = true, bonus_applied_at = now()
    where id = v_ref.id;
  return true;
end;
$$;

grant execute on function public.apply_referral_bonus(uuid)
  to authenticated, service_role;

-- ── 5.5 Codes promo : utiliser un code ──────────────────────────────────────
-- Retourne : 'ok' | 'not_found' | 'inactive' | 'expired' | 'exhausted' |
--            'already_used' | 'not_courier'
create or replace function public.redeem_promo_code(p_code text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_promo public.promo_codes%rowtype;
begin
  if v_me is null then return 'not_courier'; end if;
  if not exists (select 1 from public.couriers where id = v_me) then
    return 'not_courier';
  end if;
  if p_code is null or length(trim(p_code)) = 0 then
    return 'not_found';
  end if;
  select * into v_promo
    from public.promo_codes
    where upper(code) = upper(trim(p_code));
  if not found then return 'not_found'; end if;
  if not v_promo.active then return 'inactive'; end if;
  if v_promo.expires_at is not null and v_promo.expires_at < now() then
    return 'expired';
  end if;
  if v_promo.max_uses is not null and v_promo.uses_count >= v_promo.max_uses then
    return 'exhausted';
  end if;
  if exists (
    select 1 from public.promo_redemptions
    where promo_code_id = v_promo.id and courier_id = v_me
  ) then
    return 'already_used';
  end if;
  perform public.extend_subscription_days(v_me, v_promo.days);
  insert into public.promo_redemptions (promo_code_id, courier_id, days_added)
  values (v_promo.id, v_me, v_promo.days);
  update public.promo_codes
    set uses_count = uses_count + 1
    where id = v_promo.id;
  return 'ok';
end;
$$;

grant execute on function public.redeem_promo_code(text) to authenticated;

-- ── 5.6 Garantie anti-annulation : le livreur annule une course acceptée ───
-- La demande repart automatiquement « en attente » ET prioritaire pour le
-- client ; l'annulation est comptée chez le livreur (cancellations_count)
-- et tracée sur la livraison. Le compteur d'essais de code est remis à zéro
-- pour le prochain livreur.
-- Retourne : 'ok' | 'not_found' | 'not_assigned' | 'bad_status'
create or replace function public.courier_cancel_delivery(p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  select * into d from public.deliveries where id = p_delivery_id;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if d.status not in ('acceptee', 'recuperee') then return 'bad_status'; end if;

  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
    set status = 'en_attente',
        courier_id = null,
        accepted_at = null,
        picked_up_at = null,
        priority = true,
        cancelled_by_courier_id = auth.uid(),
        cancelled_by_courier_at = now(),
        code_attempts = 0,
        code_help_requested_at = null
    where id = p_delivery_id;
  update public.couriers
    set cancellations_count = cancellations_count + 1
    where id = auth.uid();
  return 'ok';
end;
$$;

grant execute on function public.courier_cancel_delivery(uuid) to authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin de la migration V4. Étapes suivantes (voir DEPLOIEMENT.md, étape 10) :
--   1. Redéployer l'Edge Function « paystack-webhook » (bonus parrainage).
--   2. Republier l'application dans AI Studio (nouveau code V4).
-- ═══════════════════════════════════════════════════════════════════════════

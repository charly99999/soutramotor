-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ne jamais réappliquer ce fichier (rang 1) après une migration de rang
-- supérieur : il réécrirait les RPC de base, rouvrirait l'acceptation
-- directe des courses, les policies d'abonnement (activation manuelle) et
-- les grants de table (code de confirmation / téléphones relisibles en
-- direct), en écrasant les corrections finales. Voir
-- supabase/ORDRE_MIGRATIONS.md. Base neuve uniquement ; réapplication
-- tolérée seulement tant qu'aucune migration ultérieure n'est passée
-- (registre absent ou rang max = 1, et aucun objet postérieur présent).
do $$
declare
  v_max_rank integer;
  v_marker   text;
begin
  if to_regclass('public.schema_migrations') is not null then
    execute 'select coalesce(max(rank), 0) from public.schema_migrations'
      into v_max_rank;
    if v_max_rank > 1 then
      raise exception
        'Migration schema.sql (rang 1) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
  -- Filet sans registre (registre pas encore créé avant le rang 13, ou
  -- supprimé par erreur) : tout objet créé par une migration ultérieure
  -- prouve que la chaîne a dépassé le rang 1. Dans l'ordre canonique, le
  -- rang 2 (promo_codes) est toujours passé avant les suivants ; les
  -- autres marqueurs couvrent les états partiels/manuels.
  v_marker := case
    when to_regclass('public.promo_codes') is not null
      then 'public.promo_codes (rang 2)'
    when to_regclass('public.saspay_sessions') is not null
      then 'public.saspay_sessions (rang 4)'
    when to_regclass('public.soutra_migrations_applied') is not null
      then 'public.soutra_migrations_applied (rang 6)'
    when to_regclass('public.courier_verifications') is not null
      then 'public.courier_verifications (rang 8)'
    when to_regclass('public.delivery_offers') is not null
      then 'public.delivery_offers (rang 9)'
    when to_regclass('public.soutra_function_throttle') is not null
      then 'public.soutra_function_throttle (rang 13)'
    when to_regclass('public.ai_verification_claims') is not null
      then 'public.ai_verification_claims (rang 13)'
    when to_regprocedure(
           'public.activate_subscription_atomic(uuid, integer, text)')
         is not null
      then 'public.activate_subscription_atomic (rang 6+)'
  end;
  if v_marker is not null then
    raise exception
      'Migration schema.sql (rang 1) déjà dépassée (% présent) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
      v_marker;
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Schéma de PRODUCTION (Supabase / PostgreSQL)
-- ═══════════════════════════════════════════════════════════════════════════
-- Architecture : l'application est hébergée et publiée dans AI Studio
-- (côté visible, comme Afrique Business) ; Supabase est le moteur invisible
-- derrière : comptes, base de données et temps réel. Voir DEPLOIEMENT.md.
--
-- Modèle économique : AUCUNE commission sur les livraisons.
-- Les livreurs moto paient un abonnement de 2 000 FCFA / mois.
-- 100 % du prix de chaque livraison revient au livreur.
--
-- Authentification : numéro de téléphone + mot de passe, SANS SMS.
-- Chaque compte Supabase Auth utilise un e-mail synthétique
--   phone{10 chiffres}@soutramotor.app
-- créé par l'Edge Function « register-user » (API Admin). La connexion se
-- fait par signInWithPassword avec cet e-mail synthétique.
--
-- Sécurité du code de confirmation (vérifié CÔTÉ SERVEUR) :
--   • La colonne deliveries.confirmation_code n'est jamais lue par le
--     livreur dans l'app (elle n'est pas sélectionnée pour son rôle) et la
--     complétion passe par la fonction RPC complete_delivery() qui compare
--     le code en base, compte les échecs et verrouille après 5 tentatives.
--   • Filets de sécurité : client_confirm_delivery() (le client clôture sa
--     propre livraison), bouton « Problème avec le code » du livreur
--     (code_help_requested_at), photo de preuve (delivery_proof_url) et
--     clôture manuelle admin avec motif (closed_by_admin/admin_close_reason).
--
-- À exécuter dans : Supabase Dashboard → SQL Editor → New query → Run.
-- Le script est idempotent autant que possible (IF NOT EXISTS / OR REPLACE).
-- ═══════════════════════════════════════════════════════════════════════════

create extension if not exists "pgcrypto";

-- ─── Types énumérés ──────────────────────────────────────────────────────────

do $$ begin
  create type app_role as enum ('client', 'courier', 'admin');
exception when duplicate_object then null; end $$;

do $$ begin
  create type delivery_status as enum
    ('en_attente', 'acceptee', 'recuperee', 'en_route', 'livree', 'annulee',
     'a_restituer');
exception when duplicate_object then null; end $$;

do $$ begin
  create type subscription_status as enum
    ('inactif', 'en_attente_validation', 'actif', 'suspendu');
exception when duplicate_object then null; end $$;

do $$ begin
  create type payment_method as enum ('wave', 'orange_money');
exception when duplicate_object then null; end $$;

-- ─── Tables ──────────────────────────────────────────────────────────────────

-- Profils (1 ligne par compte Auth ; id = auth.users.id)
create table if not exists public.profiles (
  id         uuid primary key references auth.users (id) on delete cascade,
  phone      text not null unique,            -- format international +225XXXXXXXXXX
  name       text not null,
  role       app_role not null default 'client',
  is_admin   boolean not null default false,  -- Marc : voir « Devenir admin » plus bas
  created_at timestamptz not null default now()
);

-- Livreurs (1 ligne par profil livreur ; id = profiles.id)
create table if not exists public.couriers (
  id           uuid primary key references public.profiles (id) on delete cascade,
  plate        text not null default '',      -- vide = inscription livreur non complétée
  city         text not null default 'Abidjan',
  zone         text not null default '',
  photo_url    text,                          -- photo du livreur (data URL ou Storage)
  id_card_url  text,                          -- pièce d'identité (data URL ou Storage)
  verified     boolean not null default false,
  online       boolean not null default false,
  rating_avg   numeric not null default 0,
  rating_count integer not null default 0,
  created_at   timestamptz not null default now()
);

-- Dernière position GPS connue de chaque livreur (mise à jour ~toutes les 10 s)
create table if not exists public.courier_positions (
  courier_id uuid primary key references public.couriers (id) on delete cascade,
  lat        double precision not null,
  lng        double precision not null,
  updated_at timestamptz not null default now()
);

-- Abonnements (historique ; l'app retient la ligne « courante » par livreur)
create table if not exists public.subscriptions (
  id             uuid primary key default gen_random_uuid(),
  courier_id     uuid not null references public.couriers (id) on delete cascade,
  amount         integer not null default 2000,
  status         subscription_status not null default 'inactif',
  starts_at      timestamptz,
  ends_at        timestamptz,
  payment_method payment_method,
  requested_at   timestamptz,
  validated_at   timestamptz,
  created_at     timestamptz not null default now()
);

-- Livraisons
create table if not exists public.deliveries (
  id                    uuid primary key default gen_random_uuid(),
  client_id             uuid not null references public.profiles (id) on delete cascade,
  courier_id            uuid references public.couriers (id) on delete set null,
  city                  text not null,
  pickup_label          text not null,
  pickup_lat            double precision not null,
  pickup_lng            double precision not null,
  dropoff_label         text not null,
  dropoff_lat           double precision not null,
  dropoff_lng           double precision not null,
  parcel_description    text not null,
  price                 integer not null check (price >= 0),  -- FCFA, 100 % livreur
  recipient_name        text not null,
  recipient_phone       text not null,
  confirmation_code     text not null,          -- code à 6 chiffres, généré serveur (vérifié par RPC)
  restitution_reason    text,                   -- motif si statut a_restituer
  status                delivery_status not null default 'en_attente',
  created_at            timestamptz not null default now(),
  accepted_at           timestamptz,
  picked_up_at          timestamptz,
  delivered_at          timestamptz,
  -- Filets de sécurité autour du code
  code_attempts         integer not null default 0,  -- échecs de saisie (blocage à 5)
  code_help_requested_at timestamptz,                -- « Problème avec le code » (livreur)
  delivery_proof_url    text,                        -- photo du colis remis (preuve)
  client_confirmed      boolean not null default false, -- réception confirmée par le client
  closed_by_admin       boolean not null default false, -- clôture manuelle admin
  admin_close_reason    text                             -- motif obligatoire de clôture admin
);

-- Notes clients (après livraison)
create table if not exists public.ratings (
  id         uuid primary key default gen_random_uuid(),
  delivery_id uuid not null unique references public.deliveries (id) on delete cascade,
  courier_id uuid not null references public.couriers (id) on delete cascade,
  client_id  uuid not null references public.profiles (id) on delete cascade,
  stars      integer not null check (stars between 1 and 5),
  comment    text not null default '',
  created_at timestamptz not null default now()
);

-- ─── Index ───────────────────────────────────────────────────────────────────

create index if not exists idx_deliveries_client   on public.deliveries (client_id, created_at desc);
create index if not exists idx_deliveries_courier  on public.deliveries (courier_id, created_at desc);
create index if not exists idx_deliveries_pending  on public.deliveries (city, status) where status = 'en_attente';
create index if not exists idx_subscriptions_courier on public.subscriptions (courier_id, created_at desc);
create index if not exists idx_ratings_courier     on public.ratings (courier_id);

-- ─── Droits de base (la RLS ci-dessous filtre ensuite ligne par ligne) ──────

grant select, insert, update, delete on
  public.profiles, public.couriers, public.courier_positions,
  public.subscriptions, public.deliveries, public.ratings
to authenticated, service_role;

-- ─── Fonctions utilitaires ───────────────────────────────────────────────────

-- L'utilisateur connecté est-il admin ? (security definer : pas de récursion RLS)
create or replace function public.is_admin()
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.profiles where id = auth.uid() and is_admin
  );
$$;

-- Ville du livreur connecté (null si ce n'est pas un livreur)
create or replace function public.my_courier_city()
returns text
language sql stable security definer set search_path = public
as $$
  select city from public.couriers where id = auth.uid();
$$;

-- Un livreur peut-il accepter des courses ? (abonnement actif et non expiré)
-- Règle métier centrale, appliquée dans l'app ET dans les politiques RLS.
create or replace function public.courier_can_accept(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1
    from public.subscriptions s
    where s.courier_id = p_courier
      and s.status = 'actif'
      and s.ends_at is not null
      and s.ends_at > now()
  );
$$;

-- ─── RPC : valider une livraison avec le code (côté serveur) ─────────────────
-- Retourne : 'ok' | 'wrong_code' | 'locked' | 'already_closed' |
--            'not_in_transit' | 'not_assigned' | 'not_found'
-- Après 5 échecs, la saisie est verrouillée : la livraison ne peut plus être
-- clôturée que par le client (client_confirm_delivery) ou par l'admin.
create or replace function public.complete_delivery(p_delivery_id uuid, p_code text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  perform set_config('soutra.trusted', 'true', true);
  select * into d from public.deliveries where id = p_delivery_id;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if d.status in ('livree', 'annulee') then return 'already_closed'; end if;
  if d.status <> 'en_route' then return 'not_in_transit'; end if;
  if d.code_attempts >= 5 then return 'locked'; end if;

  if d.confirmation_code = p_code then
    update public.deliveries
      set status = 'livree', delivered_at = now()
      where id = p_delivery_id;
    return 'ok';
  end if;

  update public.deliveries
    set code_attempts = code_attempts + 1
    where id = p_delivery_id;
  if d.code_attempts + 1 >= 5 then return 'locked'; end if;
  return 'wrong_code';
end;
$$;

grant execute on function public.complete_delivery(uuid, text) to authenticated;

-- ─── RPC : le client confirme lui-même la réception (contournement) ─────────
create or replace function public.client_confirm_delivery(p_delivery_id uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  n int;
begin
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
    set status = 'livree', delivered_at = now(), client_confirmed = true
    where id = p_delivery_id
      and client_id = auth.uid()
      and status in ('acceptee', 'recuperee', 'en_route');
  get diagnostics n = row_count;
  return n > 0;
end;
$$;

grant execute on function public.client_confirm_delivery(uuid) to authenticated;

-- ─── Triggers de protection ──────────────────────────────────────────────────
-- Les fonctions de confiance (RPC ci-dessus, recalcul des notes) posent le
-- drapeau de session « soutra.trusted » ; les autres mises à jour ne peuvent
-- pas toucher aux champs sensibles.

create or replace function public.protect_delivery_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.is_admin() or current_setting('soutra.trusted', true) = 'true' then
    return new;
  end if;
  new.confirmation_code  := old.confirmation_code;
  new.price              := old.price;
  new.client_id          := old.client_id;
  new.code_attempts      := old.code_attempts;
  new.admin_close_reason := old.admin_close_reason;
  new.closed_by_admin    := old.closed_by_admin;
  new.client_confirmed   := old.client_confirmed;
  return new;
end;
$$;

drop trigger if exists deliveries_protect on public.deliveries;
create trigger deliveries_protect
  before update on public.deliveries
  for each row execute function public.protect_delivery_columns();

create or replace function public.protect_courier_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.is_admin() or current_setting('soutra.trusted', true) = 'true' then
    return new;
  end if;
  new.verified     := old.verified;
  new.rating_avg   := old.rating_avg;
  new.rating_count := old.rating_count;
  return new;
end;
$$;

drop trigger if exists couriers_protect on public.couriers;
create trigger couriers_protect
  before update on public.couriers
  for each row execute function public.protect_courier_columns();

-- Recalcul de la note moyenne du livreur après chaque notation
create or replace function public.refresh_courier_rating()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  perform set_config('soutra.trusted', 'true', true);
  update public.couriers c
    set rating_count = (select count(*) from public.ratings r where r.courier_id = new.courier_id),
        rating_avg   = coalesce((select avg(r.stars) from public.ratings r where r.courier_id = new.courier_id), 0)
    where c.id = new.courier_id;
  return new;
end;
$$;

drop trigger if exists ratings_refresh on public.ratings;
create trigger ratings_refresh
  after insert on public.ratings
  for each row execute function public.refresh_courier_rating();

-- ═══════════════════════════════════════════════════════════════════════════
-- RLS — Row Level Security ACTIVÉE sur toutes les tables
-- ═══════════════════════════════════════════════════════════════════════════

alter table public.profiles          enable row level security;
alter table public.couriers          enable row level security;
alter table public.courier_positions enable row level security;
alter table public.subscriptions     enable row level security;
alter table public.deliveries        enable row level security;
alter table public.ratings           enable row level security;

-- ── profiles : son propre profil + profils des livreurs (publics) + admin ───
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated
  using (id = auth.uid() or role = 'courier' or public.is_admin());

drop policy if exists profiles_admin_all on public.profiles;
create policy profiles_admin_all on public.profiles
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
-- (Aucune insertion/mise à jour directe pour les utilisateurs : les profils
--  sont créés par l'Edge Function register-user en service_role.)

-- ── couriers : lecture publique des livreurs vérifiés, le livreur gère sa ligne
drop policy if exists couriers_select on public.couriers;
create policy couriers_select on public.couriers
  for select to authenticated
  using (verified or id = auth.uid() or public.is_admin());

drop policy if exists couriers_insert on public.couriers;
create policy couriers_insert on public.couriers
  for insert to authenticated
  with check (id = auth.uid());

drop policy if exists couriers_update on public.couriers;
create policy couriers_update on public.couriers
  for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists couriers_admin_all on public.couriers;
create policy couriers_admin_all on public.couriers
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ── courier_positions : écriture par le livreur lui-même ; lecture par le
--    client d'une course active, l'admin, et pour les livreurs en ligne ─────
drop policy if exists positions_select on public.courier_positions;
create policy positions_select on public.courier_positions
  for select to authenticated
  using (
    courier_id = auth.uid()
    or public.is_admin()
    or exists (
      select 1 from public.couriers c
      where c.id = courier_positions.courier_id and c.online
    )
    or exists (
      select 1 from public.deliveries d
      where d.courier_id = courier_positions.courier_id
        and d.client_id = auth.uid()
        and d.status in ('acceptee', 'recuperee', 'en_route')
    )
  );

drop policy if exists positions_insert on public.courier_positions;
create policy positions_insert on public.courier_positions
  for insert to authenticated
  with check (courier_id = auth.uid());

drop policy if exists positions_update on public.courier_positions;
create policy positions_update on public.courier_positions
  for update to authenticated
  using (courier_id = auth.uid()) with check (courier_id = auth.uid());

drop policy if exists positions_admin_all on public.courier_positions;
create policy positions_admin_all on public.courier_positions
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ── subscriptions : le livreur crée/voit les siennes SANS pouvoir s'activer
--    lui-même (statut limité à inactif / en_attente_validation) ; admin tout ─
drop policy if exists subs_select on public.subscriptions;
create policy subs_select on public.subscriptions
  for select to authenticated
  using (courier_id = auth.uid() or public.is_admin());

drop policy if exists subs_insert on public.subscriptions;
create policy subs_insert on public.subscriptions
  for insert to authenticated
  with check (courier_id = auth.uid() and status in ('inactif', 'en_attente_validation'));

drop policy if exists subs_update_courier on public.subscriptions;
create policy subs_update_courier on public.subscriptions
  for update to authenticated
  using (courier_id = auth.uid())
  with check (courier_id = auth.uid() and status in ('inactif', 'en_attente_validation'));

drop policy if exists subs_admin_all on public.subscriptions;
create policy subs_admin_all on public.subscriptions
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ── deliveries ───────────────────────────────────────────────────────────────
-- Lecture : le client voit les siennes ; le livreur voit les siennes et les
-- demandes 'en_attente' de SA ville s'il est abonné actif ; l'admin voit tout.
drop policy if exists deliveries_select on public.deliveries;
create policy deliveries_select on public.deliveries
  for select to authenticated
  using (
    client_id = auth.uid()
    or courier_id = auth.uid()
    or public.is_admin()
    or (
      status = 'en_attente'
      and city = public.my_courier_city()
      and public.courier_can_accept(auth.uid())
    )
  );

-- Création : par le client, pour lui-même, sans livreur, statut initial imposé.
drop policy if exists deliveries_insert on public.deliveries;
create policy deliveries_insert on public.deliveries
  for insert to authenticated
  with check (client_id = auth.uid() and courier_id is null and status = 'en_attente');

-- Le client ne peut qu'annuler sa demande encore en attente.
drop policy if exists deliveries_update_client_cancel on public.deliveries;
create policy deliveries_update_client_cancel on public.deliveries
  for update to authenticated
  using (client_id = auth.uid() and status = 'en_attente')
  with check (client_id = auth.uid() and status = 'annulee');

-- Acceptation : un abonné actif de la ville prend une demande en attente
-- (la requête de l'app ajoute eq(status,'en_attente') : un seul gagnant).
drop policy if exists deliveries_update_courier_accept on public.deliveries;
create policy deliveries_update_courier_accept on public.deliveries
  for update to authenticated
  using (
    status = 'en_attente'
    and city = public.my_courier_city()
    and public.courier_can_accept(auth.uid())
  )
  with check (courier_id = auth.uid() and status = 'acceptee');

-- Déroulement : seul le livreur assigné fait avancer SA course
-- (acceptee → recuperee → en_route). Le passage à 'livree' est impossible
-- ici : il passe par complete_delivery() (code), client_confirm_delivery()
-- (client) ou la clôture admin — jamais par une mise à jour directe.
drop policy if exists deliveries_update_courier_run on public.deliveries;
create policy deliveries_update_courier_run on public.deliveries
  for update to authenticated
  using (courier_id = auth.uid() and status in ('acceptee', 'recuperee', 'en_route'))
  with check (courier_id = auth.uid() and status in ('acceptee', 'recuperee', 'en_route'));

drop policy if exists deliveries_admin_all on public.deliveries;
create policy deliveries_admin_all on public.deliveries
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ── ratings : le client note SA livraison livrée ; lecture client/livreur/admin
drop policy if exists ratings_select on public.ratings;
create policy ratings_select on public.ratings
  for select to authenticated
  using (client_id = auth.uid() or courier_id = auth.uid() or public.is_admin());

drop policy if exists ratings_insert on public.ratings;
create policy ratings_insert on public.ratings
  for insert to authenticated
  with check (
    client_id = auth.uid()
    and exists (
      select 1 from public.deliveries d
      where d.id = delivery_id
        and d.client_id = auth.uid()
        and d.courier_id = ratings.courier_id
        and d.status = 'livree'
    )
  );

drop policy if exists ratings_admin_all on public.ratings;
create policy ratings_admin_all on public.ratings
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ═══════════════════════════════════════════════════════════════════════════
-- Temps réel (Supabase Realtime respecte la RLS : chaque utilisateur ne
-- reçoit que les lignes qu'il a le droit de lire)
-- ═══════════════════════════════════════════════════════════════════════════

do $$ begin
  alter publication supabase_realtime add table public.deliveries;
exception when duplicate_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.courier_positions;
exception when duplicate_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.subscriptions;
exception when duplicate_object then null; end $$;

-- ═══════════════════════════════════════════════════════════════════════════
-- Devenir admin (Marc) — à exécuter UNE FOIS, après sa propre inscription
-- dans l'application avec son numéro :
--
--   update public.profiles
--     set is_admin = true, role = 'admin'
--     where phone = '+225XXXXXXXXXX';   -- ← le numéro de Marc au format +225
--
-- L'admin se connecte ensuite comme tout le monde (numéro + mot de passe)
-- et arrive directement sur l'écran d'administration.
--
-- Notes :
-- • Mot de passe oublié : aucun e-mail réel n'existe derrière les comptes ;
--   la réinitialisation se fait dans Supabase Dashboard → Authentication →
--   Users → (l'utilisateur) → réinitialiser le mot de passe.
-- • Photos / pièces d'identité / preuves : stockées pour l'instant en
--   data URL dans les colonnes text (photo_url, id_card_url,
--   delivery_proof_url). Évolution prévue : bucket Supabase Storage
--   « courier-docs » avec les mêmes règles d'accès.
-- ═══════════════════════════════════════════════════════════════════════════

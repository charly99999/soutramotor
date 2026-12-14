-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ce fichier (rang 13) reste réapplicable tel quel tant qu'aucune
-- migration de rang supérieur n'est enregistrée : c'est son idempotence,
-- elle réaffirme les RPC finales, 'a_restituer' et la fermeture de
-- l'activation manuelle d'abonnement. Après un futur rang 14+, il devient
-- un ancien fichier comme les autres : réapplication interdite, elle
-- régresserait les correctifs plus récents. Voir
-- supabase/ORDRE_MIGRATIONS.md.
do $$
declare
  v_max_rank integer;
begin
  if to_regclass('public.schema_migrations') is not null then
    execute 'select coalesce(max(rank), 0) from public.schema_migrations'
      into v_max_rank;
    if v_max_rank > 13 then
      raise exception
        'Migration migration_corrections_finales_2026-12-14.sql (rang 13) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Corrections finales (audit complet n°2, 14 déc. 2026)
-- ═══════════════════════════════════════════════════════════════════════════
-- UN SEUL fichier consolidé, IDEMPOTENT, applicable :
--   (a) en production actuelle (chaîne complète déjà appliquée, valeur
--       d'enum 'a_restituer' déjà ajoutée à la main le 14/12), et
--   (b) après la chaîne canonique complète sur base fraîche :
--       schema.sql → migration_v4.sql → migration_securite.sql →
--       migration_saspay.sql → migration_expiration_15min.sql →
--       migration_corrections_2026-12-14.sql →
--       migration_validation_avant_paiement.sql →
--       migration_validation_ia.sql → migration_dispatch_yango.sql →
--       migration_piece_recto_verso.sql →
--       migration_reparation_privileges.sql →
--       migration_sans_validation_manuelle_abonnement.sql → CE FICHIER.
-- Voir supabase/ORDRE_MIGRATIONS.md. Ne JAMAIS réappliquer un fichier
-- antérieur après celui-ci : schema.sql et les anciennes migrations
-- portent une garde d'ordre en tête qui lève une exception si une
-- migration de rang supérieur est déjà enregistrée dans
-- public.schema_migrations. Le registre est rempli dès le §0 ci-dessous
-- (pas seulement au §12) : même pendant un déploiement en chunks ou après
-- une interruption, les gardes des rangs 1 à 12 bloquent déjà.
--
-- ─── CONTRAT RPC POUR L'APP CORRIGÉE (noms + arguments EXACTS) ───────────
-- PostgREST : appeler avec ces noms d'arguments, pas d'autres.
--   courier_set_online(p_online boolean) -> text
--     'ok' | 'not_courier' | 'suspended' | 'incomplete_dossier'
--          | 'not_verified' | 'no_active_subscription'
--     Hors ligne (false) : toujours 'ok' pour un livreur existant.
--     En ligne (true) : seulement si vérifié + dossier complet
--     (photo+recto+verso+plaque) + abonnement actif non gelé + non suspendu.
--   complete_delivery(p_delivery_id uuid, p_code text) -> text   (inchangée)
--     Code = 6 chiffres, TOUJOURS généré par le serveur à la création.
--     L'app ne génère plus aucun code ; elle lit le code via
--     get_my_confirmation_code(p_delivery uuid) et le livreur saisit 6 chiffres.
--   request_restitution(p_delivery_id uuid, p_reason text) -> text
--     'ok' | 'already_requested' | 'reason_required' | 'not_found'
--          | 'not_assigned' | 'bad_status'
--     recuperee/en_route -> a_restituer, motif stocké (restitution_reason).
--   courier_confirm_restitution(p_delivery_id uuid) -> text
--     'ok' | 'already_confirmed' | 'not_found' | 'not_assigned' | 'bad_status'
--     Le livreur confirme avoir rapporté le colis (ne clôture pas).
--   admin_close_restitution(p_delivery_id uuid, p_reason text) -> text
--     'ok' | 'not_admin' | 'reason_required' | 'not_found' | 'bad_status'
--     Fin de parcours admin : a_restituer -> annulee, motif obligatoire.
--   unlock_confirmation_code(p_delivery_id uuid) -> text
--     'ok' | 'not_found' | 'not_owner' | 'not_locked' | 'unlock_limit'
--     (ancien nom client_unlock_code(p_delivery uuid) conservé en alias)
--   suspend_courier(p_courier_id uuid, p_suspend boolean) -> text
--     'ok' | 'already_suspended' | 'not_suspended' | 'not_admin' | 'not_found'
--     (ancien nom admin_set_suspension(p_courier uuid, p_suspended boolean)
--      conservé en alias)
--   client_confirm_delivery(p_delivery_id uuid) -> boolean
--     Seulement depuis recuperee / en_route (jamais acceptee).
--   redeem_promo_code(p_code text) -> text
--     'ok' | 'invalid' | 'not_courier' | 'rate_limited'  (10 essais/heure max)
--   admin_reconcile_saspay_session(p_session_id text) -> text
--     Active RÉELLEMENT, mais uniquement si la session est 'paid' en base
--     (preuve SasPay vérifiée par le webhook/Edge en service_role).
--     Aucune activation manuelle gratuite, même pour l'admin.
-- ─── CONTRAT EDGE FUNCTIONS (service_role uniquement) ─────────────────────
--   ai_claim_verification(p_courier uuid) -> jsonb
--     Réservation ATOMIQUE d'un essai IA (max 5/24 h, 1 en cours à la fois,
--     anti-rejeu même dossier, refus admin respecté).
--     {claimed:true, claim_id, dossier_hash, attempts_remaining}
--     ou {claimed:false, reason:'admin_refused_same_dossier'|
--         'same_dossier_already_checked'|'already_in_progress'|
--         'quota_exceeded'|'suspended'|'already_verified'|'not_found'}
--     À appeler AVANT l'appel Gemini. Si Gemini échoue techniquement
--     (timeout/429/5xx), appeler ai_release_verification_claim pour ne pas
--     brûler l'essai.
--   ai_release_verification_claim(p_claim_id uuid, p_reason text) -> text
--   ai_record_verification(p_courier uuid, p_decision text, p_score integer,
--       p_reasons text, p_details jsonb, p_claim_id uuid,
--       p_dossier_hash text) -> text
--     'ok' | 'ok_refusal_kept' | 'admin_refused' | 'dossier_changed' |
--     'same_dossier_already_checked' | 'duplicate_claim' | 'suspended' |
--     'already_admin_verified' | 'incomplete_dossier' | 'not_found'
--     (ancienne signature 5 arguments conservée, mêmes gardes internes)
--   saspay_mark_session_paid(p_session_id text,
--       p_transaction_reference text, p_amount numeric,
--       p_currency text) -> jsonb
--     À appeler par le webhook/réconciliation APRÈS vérification SasPay :
--     marque la session payée ET active l'abonnement, atomiquement.
--   saspay_expire_stale_pending(p_courier uuid,
--       p_max_age_minutes integer default 30) -> integer
--     À appeler avant de créer une session checkout (après avoir vérifié
--     côté SasPay que l'ancienne session n'est pas payée).
--   activate_subscription_atomic(p_courier uuid, p_days integer,
--       p_payment_ref text) : service_role UNIQUEMENT (révoquée à
--       authenticated en fin de ce fichier, réaffirmé à chaque application).
--
-- ─── PRIX : affiché = stocké (C10) ────────────────────────────────────────
-- L'app affiche le prix calculé sur la distance routière OSRM, avec la
-- formule standard = max(800, plafond50(600 + 90 × km)),
-- urgent = max(1200, plafond50(standard × 1,5)), et elle doit afficher
-- au minimum le plancher haversine × 1,0 (même formule, km = haversine
-- retrait→livraison). Le serveur accepte le prix de l'app TEL QUEL s'il
-- est >= ce plancher × 1,0, et le stocke sans le modifier : affiché =
-- stocké, toujours. En dessous du plancher : REJET explicite (jamais de
-- majoration silencieuse). Anti-falsification : la route réelle est
-- toujours >= la distance haversine, donc aucun prix légitime ne peut
-- être sous le plancher × 1,0 ; un client trafiqué ne peut pas descendre
-- sous le prix de la distance à vol d'oiseau. L'ancien facteur × 1,25
-- (qui majorait les trajets « droits » au-delà du devis) est supprimé.
--
-- Note enum : 'a_restituer' est ajouté ici s'il manque. Pour rester
-- applicable dans la même transaction que l'ajout, ce fichier ne compare
-- jamais le statut à ce littéral en type enum : comparaisons en ::text et
-- affectations via variable text castée. Les anciennes courses avec
-- restitution_requested_at posé mais statut recuperee/en_route basculent
-- en a_restituer au prochain appel request_restitution, et
-- admin_close_restitution / courier_confirm_restitution les acceptent.
-- ═══════════════════════════════════════════════════════════════════════════

create extension if not exists "pgcrypto";
select set_config('soutra.trusted', 'true', false);

-- ═══ §0. Registre des migrations + enum + colonnes ════════════════════════

create table if not exists public.schema_migrations (
  name       text primary key,
  rank       integer not null,
  applied_at timestamptz not null default now()
);
alter table public.schema_migrations enable row level security;
revoke all on table public.schema_migrations from public, anon, authenticated;
-- Lecture seule pour service_role : le registre ne s'écrit que par le
-- rôle qui applique les migrations (SQL Editor). Aucune clé applicative
-- ne doit pouvoir effacer ou baisser un rang pour rouvrir une garde.
grant select on table public.schema_migrations to service_role;
revoke insert, update, delete on table public.schema_migrations
  from service_role;

-- Intégrité du registre : suppression interdite, rang jamais baissé,
-- nom jamais renommé — sinon les gardes d'ordre des anciens fichiers
-- (rangs 1 à 12) repasseraient et régresseraient silencieusement
-- (activation manuelle rouverte, RPC finales écrasées). L'insertion
-- d'un nouveau rang (future migration en fin de chaîne) reste libre,
-- ainsi que la hausse d'un rang (réparation). Lever cette protection
-- exige un DROP TRIGGER explicite du propriétaire : jamais un accident.
create or replace function public.schema_migrations_guard()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    raise exception
      'Registre des migrations : suppression de % interdite (garde d''ordre, voir supabase/ORDRE_MIGRATIONS.md)',
      old.name;
  end if;
  if new.name is distinct from old.name or new.rank < old.rank then
    raise exception
      'Registre des migrations : % ne peut pas être renommée ni baisser de rang (% -> %) (garde d''ordre, voir supabase/ORDRE_MIGRATIONS.md)',
      old.name, old.rank, new.rank;
  end if;
  return new;
end;
$$;
revoke all on function public.schema_migrations_guard()
  from public, anon, authenticated;
drop trigger if exists schema_migrations_guard
  on public.schema_migrations;
create trigger schema_migrations_guard
  before update or delete on public.schema_migrations
  for each row execute function public.schema_migrations_guard();

-- Enregistrement IMMÉDIAT des rangs 1 à 13, dès le §0 — pas seulement au
-- §12. Prérequis de ce fichier : la chaîne 1 à 12 est déjà appliquée,
-- ces rangs sont donc un fait, pas une promesse. Le rang 13 posé ici
-- ferme la fenêtre d'un déploiement en chunks (ou interrompu avant le
-- §12) : réappliquer un ancien fichier entre deux chunks lève déjà
-- l'exception de sa garde d'ordre au lieu de régresser un état partiel,
-- et réappliquer CE fichier pour terminer reste autorisé (rang max = 13,
-- garde de tête ci-dessus). on conflict : le rang ne baisse jamais.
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

alter type public.delivery_status add value if not exists 'a_restituer';

alter table public.deliveries
  add column if not exists restitution_reason text,
  add column if not exists restitution_confirmed_at timestamptz,
  add column if not exists restitution_closed_at timestamptz,
  add column if not exists restitution_closed_by uuid
    references public.profiles (id) on delete set null,
  add column if not exists release_count integer not null default 0,
  add column if not exists pending_deadline_at timestamptz;

alter table public.couriers
  add column if not exists suspended_at timestamptz,
  add column if not exists dossier_hash text,
  add column if not exists refused_dossier_hash text;

alter table public.subscriptions
  add column if not exists suspension_frozen_since timestamptz;

alter table public.courier_verifications
  add column if not exists dossier_hash text,
  add column if not exists claim_id uuid;

-- Nouvelles colonnes lisibles par l'app (modèle de grants par colonne :
-- sans grant explicite elles seraient illisibles pour authenticated).
grant select (restitution_reason, restitution_confirmed_at,
              restitution_closed_at, release_count, pending_deadline_at)
  on table public.deliveries to authenticated;
revoke all on table public.deliveries from public, anon;
revoke all on table public.couriers from public, anon;

-- Backfills idempotents (ne touchent que les NULL / incohérences).
update public.deliveries
   set pending_deadline_at =
         coalesce(pending_since, created_at) + interval '15 minutes'
 where status = 'en_attente' and pending_deadline_at is null;

-- Positions GPS dans le futur : ramenées à maintenant (âge honnête, C9).
update public.courier_positions
   set updated_at = now()
 where updated_at > now();

-- Livreurs déjà suspendus avant cette migration : le gel des jours payés
-- démarre honnêtement à l'application de ce fichier (la date réelle de
-- suspension passée n'est pas connue en base, on ne l'invente pas).
update public.couriers
   set suspended_at = now()
 where suspended and suspended_at is null;
update public.subscriptions s
   set suspension_frozen_since = now(),
       status = 'suspendu'
  from public.couriers c
 where c.id = s.courier_id and c.suspended
   and s.status = 'actif'
   and s.ends_at is not null and s.ends_at > now()
   and s.suspension_frozen_since is null;

-- ═══ §1. Helpers internes : throttle + empreinte dossier ══════════════════

create table if not exists public.soutra_function_throttle (
  function_name text not null,
  actor_id      uuid not null,
  last_run_at   timestamptz not null default now(),
  primary key (function_name, actor_id)
);
alter table public.soutra_function_throttle enable row level security;
revoke all on table public.soutra_function_throttle
  from public, anon, authenticated;
grant select, insert, update, delete on table public.soutra_function_throttle
  to service_role;

-- Vrai si l'appel peut passer (et enregistre l'appel), faux si le même
-- utilisateur a déjà déclenché la fonction il y a moins de N secondes.
-- Cron / service_role / SQL direct (auth.uid() null) et admin : jamais freinés.
create or replace function public.soutra_throttle(
  p_function text, p_min_interval_seconds integer)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_last timestamptz;
begin
  if v_actor is null or public.is_admin() then
    return true;
  end if;
  perform pg_advisory_xact_lock(
    hashtext('soutra_throttle_' || p_function || '_' || v_actor::text));
  select last_run_at into v_last
    from public.soutra_function_throttle
   where function_name = p_function and actor_id = v_actor;
  if v_last is not null
     and v_last > now() - make_interval(secs => p_min_interval_seconds) then
    return false;
  end if;
  insert into public.soutra_function_throttle (function_name, actor_id, last_run_at)
  values (p_function, v_actor, now())
  on conflict (function_name, actor_id)
  do update set last_run_at = excluded.last_run_at;
  return true;
end;
$$;
revoke all on function public.soutra_throttle(text, integer)
  from public, anon, authenticated;
grant execute on function public.soutra_throttle(text, integer)
  to service_role;

-- Empreinte du dossier livreur (photo + recto + verso + plaque + nom).
-- Sert à distinguer « même dossier refusé par l'admin » (IA bloquée) de
-- « nouveau dossier différent » (IA autorisée à re-contrôler), et à
-- détecter un dossier modifié pendant l'appel Gemini.
create or replace function public.soutra_dossier_hash(p_courier uuid)
returns text
language sql stable security definer set search_path = public
as $$
  select encode(sha256(convert_to(
           coalesce(c.photo_url, '') || '|' ||
           coalesce(c.id_card_url, '') || '|' ||
           coalesce(c.id_card_back_url, '') || '|' ||
           upper(trim(coalesce(c.plate, ''))) || '|' ||
           lower(trim(coalesce(p.name, ''))),
           'UTF8')), 'hex')
    from public.couriers c
    join public.profiles p on p.id = c.id
   where c.id = p_courier;
$$;
revoke all on function public.soutra_dossier_hash(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_dossier_hash(uuid) to service_role;

-- Backfill des empreintes (une seule fois par ligne : WHERE ... IS NULL).
update public.couriers c
   set dossier_hash = public.soutra_dossier_hash(c.id)
 where c.dossier_hash is null
   and coalesce(trim(c.photo_url), '') <> ''
   and coalesce(trim(c.id_card_url), '') <> '';
-- Dossiers refusés avant cette migration : le dossier actuel EST le dossier
-- refusé (tout changement d'identité effaçait déjà le refus), donc son
-- empreinte devient l'empreinte refusée. L'IA ne pourra pas le revalider.
update public.couriers
   set refused_dossier_hash = dossier_hash
 where refused_dossier_hash is null
   and dossier_hash is not null
   and (verification_status = 'refuse' or verification_refused_at is not null);

-- ═══ §2. C1 — Passage en ligne côté serveur, éligibilité stricte ══════════
-- L'app DOIT appeler courier_set_online ; l'UPDATE direct de online reste
-- gelé par protect_courier_columns (§7). Hors ligne toujours possible.

create or replace function public.courier_dossier_complete(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.couriers c
    where c.id = p_courier
      and coalesce(trim(c.photo_url), '') <> ''
      and coalesce(trim(c.id_card_url), '') <> ''
      and coalesce(trim(c.id_card_back_url), '') <> ''
      and length(trim(coalesce(c.plate, ''))) >= 3
  );
$$;
revoke all on function public.courier_dossier_complete(uuid) from public, anon;
grant execute on function public.courier_dossier_complete(uuid)
  to authenticated, service_role;

-- Abonnement réellement utilisable : actif, non expiré, jours non gelés
-- (ni gel validation, ni gel suspension).
create or replace function public.soutra_has_usable_subscription(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.subscriptions s
     where s.courier_id = p_courier
       and s.status = 'actif'
       and s.ends_at is not null and s.ends_at > now()
       and s.frozen_since is null
       and s.suspension_frozen_since is null
  );
$$;
revoke all on function public.soutra_has_usable_subscription(uuid)
  from public, anon;
grant execute on function public.soutra_has_usable_subscription(uuid)
  to authenticated, service_role;

create or replace function public.courier_can_accept(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1
      from public.couriers c
     where c.id = p_courier
       and c.verified
       and not c.suspended
       and c.online
       and c.last_seen_at is not null
       and c.last_seen_at > now() - interval '2 minutes'
       and public.courier_dossier_complete(c.id)
       and public.soutra_has_usable_subscription(c.id)
  );
$$;
revoke all on function public.courier_can_accept(uuid) from public, anon;
grant execute on function public.courier_can_accept(uuid)
  to authenticated, service_role;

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
  -- Hors ligne : TOUJOURS possible, même suspendu / non vérifié / sans abo.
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
     or c.verification_status = 'refuse'
     or c.verification_refused_at is not null then
    update public.couriers set online = false where id = auth.uid();
    return 'not_verified';
  end if;
  if not public.soutra_has_usable_subscription(auth.uid()) then
    update public.couriers set online = false where id = auth.uid();
    return 'no_active_subscription';
  end if;
  update public.couriers set online = true, last_seen_at = now()
   where id = auth.uid();
  return 'ok';
end;
$$;
revoke all on function public.courier_set_online(boolean) from public, anon;
grant execute on function public.courier_set_online(boolean) to authenticated;

-- ═══ §3. C2 + C10 — Création de course : code serveur, prix affiché=stocké ═

-- Plancher haversine × 1,0 (anciennement × 1,25 : supprimé, voir en-tête).
create or replace function public.soutra_price_floor(
  p_haversine_km double precision, p_speed text)
returns integer
language plpgsql immutable set search_path = public
as $$
declare
  v_standard integer;
begin
  v_standard := greatest(800,
    ceil((600 + 90 * greatest(coalesce(p_haversine_km, 0), 0))
         / 50.0)::integer * 50);
  if p_speed = 'urgent' then
    return greatest(1200, ceil(v_standard * 1.5 / 50.0)::integer * 50);
  end if;
  return v_standard;
end;
$$;
revoke all on function public.soutra_price_floor(double precision, text)
  from public, anon;
grant execute on function public.soutra_price_floor(double precision, text)
  to authenticated, service_role;

create or replace function public.deliveries_insert_guard()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_km double precision;
  v_floor integer;
  v_pending integer;
  v_code text;
  v_try integer;
begin
  if auth.uid() is not null
     and not public.soutra_is_trusted()
     and new.client_id is distinct from auth.uid() then
    raise exception 'Création pour un autre client interdite';
  end if;
  if new.pickup_lat is null or new.pickup_lng is null
     or new.dropoff_lat is null or new.dropoff_lng is null
     or new.pickup_lat not between -90 and 90
     or new.dropoff_lat not between -90 and 90
     or new.pickup_lng not between -180 and 180
     or new.dropoff_lng not between -180 and 180 then
    raise exception 'Coordonnées invalides';
  end if;
  if length(trim(coalesce(new.city, ''))) not between 1 and 80
     or length(trim(coalesce(new.pickup_label, ''))) not between 1 and 300
     or length(trim(coalesce(new.dropoff_label, ''))) not between 1 and 300
     or length(trim(coalesce(new.parcel_description, ''))) not between 1 and 1000
     or length(trim(coalesce(new.recipient_name, ''))) not between 1 and 120
     or length(trim(coalesce(new.recipient_phone, ''))) not between 8 and 30 then
    raise exception 'Informations de livraison invalides ou trop longues';
  end if;
  if new.idempotency_key is not null then
    new.idempotency_key := nullif(trim(new.idempotency_key), '');
    if new.idempotency_key is not null
       and length(new.idempotency_key) > 100 then
      raise exception 'Clé d''idempotence trop longue';
    end if;
  end if;

  new.speed := coalesce(nullif(trim(lower(coalesce(new.speed, ''))), ''),
                        'standard');
  if new.speed not in ('standard', 'urgent') then
    raise exception 'Vitesse invalide (standard ou urgent)';
  end if;

  v_km := public.soutra_haversine_km(new.pickup_lat, new.pickup_lng,
                                     new.dropoff_lat, new.dropoff_lng);
  if v_km < 0.2 then
    raise exception 'Le départ et l''arrivée sont trop proches (moins de 200 m)';
  end if;

  -- Prix : accepté tel quel si >= plancher haversine × 1,0, sinon REJET
  -- explicite. Jamais de majoration silencieuse : affiché = stocké.
  v_floor := public.soutra_price_floor(v_km, new.speed);
  if new.price is null or new.price < v_floor then
    raise exception
      'Prix inférieur au minimum pour cette distance (% F minimum). Actualise le devis.',
      v_floor;
  end if;
  if new.price > 500000 then
    raise exception 'Prix supérieur au maximum autorisé (500 000 F)';
  end if;

  -- État initial imposé, quoi que le client envoie.
  new.status := 'en_attente';
  new.courier_id := null;
  new.priority := false;
  new.dispatch_wave := 0;
  new.dispatch_open := false;
  new.code_attempts := 0;
  new.code_unlocks := 0;
  new.client_confirmed := false;
  new.closed_by_admin := false;
  new.admin_close_reason := null;
  new.accepted_at := null;
  new.picked_up_at := null;
  new.delivered_at := null;
  new.code_help_requested_at := null;
  new.delivery_proof_url := null;
  new.cancelled_by_courier_id := null;
  new.cancelled_by_courier_at := null;
  new.stuck_flagged_at := null;
  new.restitution_requested_at := null;
  new.restitution_reason := null;
  new.restitution_confirmed_at := null;
  new.restitution_closed_at := null;
  new.restitution_closed_by := null;
  new.release_count := 0;
  new.created_at := now();
  new.pending_since := now();
  new.status_since := now();
  new.pending_deadline_at := now() + interval '15 minutes';

  -- Code de confirmation : TOUJOURS généré par le serveur (6 chiffres),
  -- jamais celui du client (un code imposé type 000000 est écrasé).
  -- Les codes faibles évidents sont régénérés.
  for v_try in 1..20 loop
    v_code := lpad(
      ((('x' || substr(encode(gen_random_bytes(3), 'hex'), 1, 6))::bit(24)::integer)
        % 1000000)::text, 6, '0');
    exit when v_code not in ('000000','111111','222222','333333','444444',
                             '555555','666666','777777','888888','999999',
                             '123456','654321','012345','543210');
  end loop;
  new.confirmation_code := v_code;
  new.tracking_token := encode(gen_random_bytes(16), 'hex');

  perform pg_advisory_xact_lock(hashtext('soutra_pending_' || new.client_id::text));
  select count(*) into v_pending
    from public.deliveries
   where client_id = new.client_id and status = 'en_attente';
  if v_pending >= 5 then
    raise exception 'Trop de demandes en attente (5 maximum). Annule ou attends la prise en charge.';
  end if;
  return new;
end;
$$;
drop trigger if exists deliveries_insert_guard on public.deliveries;
create trigger deliveries_insert_guard
  before insert on public.deliveries
  for each row execute function public.deliveries_insert_guard();

-- Mises à jour directes : transitions fermées, champs sensibles figés.
-- a_restituer n'est atteignable que par RPC de confiance.
create or replace function public.protect_delivery_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if new.status is distinct from old.status then
    new.status_since := now();
    new.stuck_flagged_at := null;
    if new.status = 'acceptee' then
      new.accepted_at := coalesce(new.accepted_at, now());
    elsif new.status = 'recuperee' then
      new.picked_up_at := coalesce(new.picked_up_at, now());
    elsif new.status = 'livree' then
      new.delivered_at := coalesce(new.delivered_at, now());
    end if;
  end if;

  if public.soutra_is_trusted() then
    return new;
  end if;

  if new.status is distinct from old.status then
    if old.status = 'en_attente' and new.status = 'annulee'
       and old.client_id = auth.uid() then
      null;
    elsif old.status = 'acceptee' and new.status = 'recuperee'
          and old.courier_id = auth.uid() then
      null;
    elsif old.status = 'recuperee' and new.status = 'en_route'
          and old.courier_id = auth.uid() then
      null;
    else
      raise exception 'Transition de statut non autorisée (% → %)',
        old.status, new.status;
    end if;
  end if;
  if new.courier_id is distinct from old.courier_id then
    raise exception 'Changement de livreur non autorisé';
  end if;
  if new.courier_id is not null and new.courier_id = new.client_id then
    raise exception 'Auto-acceptation interdite';
  end if;

  new.client_id               := old.client_id;
  new.city                    := old.city;
  new.pickup_label            := old.pickup_label;
  new.pickup_lat              := old.pickup_lat;
  new.pickup_lng              := old.pickup_lng;
  new.dropoff_label           := old.dropoff_label;
  new.dropoff_lat             := old.dropoff_lat;
  new.dropoff_lng             := old.dropoff_lng;
  new.parcel_description      := old.parcel_description;
  new.price                   := old.price;
  new.speed                   := old.speed;
  new.dispatch_wave           := old.dispatch_wave;
  new.dispatch_open           := old.dispatch_open;
  new.recipient_name          := old.recipient_name;
  new.recipient_phone         := old.recipient_phone;
  new.confirmation_code       := old.confirmation_code;
  new.tracking_token          := old.tracking_token;
  new.created_at              := old.created_at;
  new.pending_since           := old.pending_since;
  new.pending_deadline_at     := old.pending_deadline_at;
  new.release_count           := old.release_count;
  new.code_attempts           := old.code_attempts;
  new.code_unlocks            := old.code_unlocks;
  new.client_confirmed        := old.client_confirmed;
  new.closed_by_admin         := old.closed_by_admin;
  new.admin_close_reason      := old.admin_close_reason;
  new.priority                := old.priority;
  new.cancelled_by_courier_id := old.cancelled_by_courier_id;
  new.cancelled_by_courier_at := old.cancelled_by_courier_at;
  new.restitution_requested_at := old.restitution_requested_at;
  new.restitution_reason      := old.restitution_reason;
  new.restitution_confirmed_at := old.restitution_confirmed_at;
  new.restitution_closed_at   := old.restitution_closed_at;
  new.restitution_closed_by   := old.restitution_closed_by;
  new.idempotency_key         := old.idempotency_key;
  if new.status = old.status then
    new.status_since := old.status_since;
    new.accepted_at := old.accepted_at;
    new.picked_up_at := old.picked_up_at;
    new.delivered_at := old.delivered_at;
    new.stuck_flagged_at := old.stuck_flagged_at;
  end if;
  return new;
end;
$$;
drop trigger if exists deliveries_protect on public.deliveries;
create trigger deliveries_protect
  before update on public.deliveries
  for each row execute function public.protect_delivery_columns();

-- Validation par code (inchangée, sûre) : verrou de ligne, 5 essais max,
-- seulement en_route. Un code a_restituer ne peut pas clôturer en livree.
create or replace function public.complete_delivery(
  p_delivery_id uuid, p_code text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  perform set_config('soutra.trusted', 'true', true);
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if d.status in ('livree', 'annulee') then return 'already_closed'; end if;
  if d.status <> 'en_route' then return 'not_in_transit'; end if;
  if d.code_attempts >= 5 then return 'locked'; end if;

  if d.confirmation_code = trim(coalesce(p_code, '')) then
    update public.deliveries
       set status = 'livree', delivered_at = now(), status_since = now()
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
revoke all on function public.complete_delivery(uuid, text) from public, anon;
grant execute on function public.complete_delivery(uuid, text) to authenticated;

-- C13 — Le client ne confirme la réception qu'après récupération du colis.
create or replace function public.client_confirm_delivery(p_delivery_id uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  n int;
begin
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
    set status = 'livree', delivered_at = now(), client_confirmed = true,
        status_since = now()
    where id = p_delivery_id
      and client_id = auth.uid()
      and status in ('recuperee', 'en_route');
  get diagnostics n = row_count;
  return n > 0;
end;
$$;
revoke all on function public.client_confirm_delivery(uuid) from public, anon;
grant execute on function public.client_confirm_delivery(uuid) to authenticated;

-- C3 — Déverrouillage du code : nom et argument canoniques pour l'app.
create or replace function public.unlock_confirmation_code(p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.client_id is distinct from auth.uid() and not public.is_admin() then
    return 'not_owner';
  end if;
  if d.status in ('livree', 'annulee') then return 'already_closed'; end if;
  if d.code_attempts < 5 then return 'not_locked'; end if;
  if d.code_unlocks >= 3 then return 'unlock_limit'; end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set code_attempts = 0, code_unlocks = code_unlocks + 1
   where id = p_delivery_id;
  return 'ok';
end;
$$;
revoke all on function public.unlock_confirmation_code(uuid) from public, anon;
grant execute on function public.unlock_confirmation_code(uuid) to authenticated;

-- Alias historique (ancien argument p_delivery) : même comportement.
create or replace function public.client_unlock_code(p_delivery uuid)
returns text
language sql security definer set search_path = public
as $$ select public.unlock_confirmation_code(p_delivery); $$;
revoke all on function public.client_unlock_code(uuid) from public, anon;
grant execute on function public.client_unlock_code(uuid) to authenticated;

-- ═══ §4. C3 — Restitution complète : demande → a_restituer → clôture ══════

create or replace function public.request_restitution(
  p_delivery_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
  v_reason text := trim(coalesce(p_reason, ''));
  v_status text := 'a_restituer';
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if d.status::text = 'a_restituer' then return 'already_requested'; end if;
  if d.status not in ('recuperee', 'en_route') then return 'bad_status'; end if;
  -- Ancienne course (restitution demandée avant cette migration, statut
  -- jamais posé) : la bascule en a_restituer se fait ici, motif conservé
  -- ou complété par celui fourni.
  if v_reason = '' and d.restitution_requested_at is null then
    return 'reason_required';
  end if;
  if length(v_reason) > 1000 then
    return 'reason_required';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set status = v_status::public.delivery_status,
         restitution_requested_at = coalesce(restitution_requested_at, now()),
         restitution_reason = case when v_reason <> '' then v_reason
                                   else restitution_reason end,
         restitution_confirmed_at = null,
         status_since = now()
   where id = p_delivery_id;
  insert into public.support_reports
    (reporter_id, delivery_id, category, message, status)
  values
    (auth.uid(), p_delivery_id, 'restitution',
     'Le livreur détient le colis et demande une restitution (livraison '
       || p_delivery_id::text || '). Motif : '
       || coalesce(nullif(v_reason, ''), '(déjà signalé)')
       || '. Contacter le livreur et le client.',
     'nouveau');
  return 'ok';
end;
$$;
revoke all on function public.request_restitution(uuid, text) from public, anon;
grant execute on function public.request_restitution(uuid, text)
  to authenticated;

-- Alias historique 1 argument (ancien client) : motif générique explicite.
create or replace function public.request_restitution(p_delivery_id uuid)
returns text
language sql security definer set search_path = public
as $$
  select public.request_restitution(
    p_delivery_id, 'Restitution demandée par le livreur (motif à préciser).');
$$;
revoke all on function public.request_restitution(uuid) from public, anon;
grant execute on function public.request_restitution(uuid) to authenticated;

-- Le livreur confirme avoir rapporté le colis. Ne clôture pas la course :
-- l'admin vérifie puis clôture (admin_close_restitution).
create or replace function public.courier_confirm_restitution(
  p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if not (d.status::text = 'a_restituer'
          or (d.status in ('recuperee', 'en_route')
              and d.restitution_requested_at is not null)) then
    return 'bad_status';
  end if;
  if d.restitution_confirmed_at is not null then
    return 'already_confirmed';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set restitution_confirmed_at = now()
   where id = p_delivery_id;
  insert into public.support_reports
    (reporter_id, delivery_id, category, message, status)
  values
    (auth.uid(), p_delivery_id, 'restitution',
     'Le livreur confirme avoir rapporté le colis (livraison '
       || p_delivery_id::text || '). Vérifier et clôturer la restitution.',
     'nouveau');
  return 'ok';
end;
$$;
revoke all on function public.courier_confirm_restitution(uuid)
  from public, anon;
grant execute on function public.courier_confirm_restitution(uuid)
  to authenticated;

-- Fin de parcours admin : clôture de la restitution, motif obligatoire.
create or replace function public.admin_close_restitution(
  p_delivery_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
  v_reason text := trim(coalesce(p_reason, ''));
begin
  if not public.is_admin() then return 'not_admin'; end if;
  if v_reason = '' or length(v_reason) > 1000 then
    return 'reason_required';
  end if;
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if not (d.status::text = 'a_restituer'
          or (d.status in ('recuperee', 'en_route')
              and d.restitution_requested_at is not null)) then
    return 'bad_status';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set status = 'annulee',
         closed_by_admin = true,
         admin_close_reason = 'Restitution clôturée par l''administration : '
                              || v_reason,
         restitution_closed_at = now(),
         restitution_closed_by = auth.uid(),
         status_since = now()
   where id = p_delivery_id;
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery_id and status = 'offered';
  return 'ok';
end;
$$;
revoke all on function public.admin_close_restitution(uuid, text)
  from public, anon;
grant execute on function public.admin_close_restitution(uuid, text)
  to authenticated;

-- ═══ §5. Suspension : pendant course + jours payés gelés ══════════════════
-- Suspendre : hors ligne, offres retirées, course acceptee (colis pas encore
-- récupéré) remise en attente prioritaire, course recuperee/en_route en
-- restitution forcée (a_restituer) + alerte support, jours d'abonnement
-- gelés (suspension_frozen_since). Lever la suspension décale ends_at de
-- toute la durée du gel : aucun jour payé ne s'écoule pendant la suspension.

create or replace function public.suspend_courier(
  p_courier_id uuid, p_suspend boolean)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  r record;
  v_status text := 'a_restituer';
  v_deadline timestamptz;
begin
  if not public.is_admin() then return 'not_admin'; end if;
  select * into c from public.couriers where id = p_courier_id for update;
  if not found then return 'not_found'; end if;
  perform set_config('soutra.trusted', 'true', true);

  if coalesce(p_suspend, false) then
    if c.suspended then return 'already_suspended'; end if;
    update public.couriers
       set suspended = true, suspended_at = now(), online = false
     where id = p_courier_id;

    -- Offres en cours retirées.
    update public.delivery_offers o
       set status = 'superseded', responded_at = now()
      from public.deliveries d
     where o.delivery_id = d.id
       and o.courier_id = p_courier_id
       and o.status = 'offered'
       and d.status = 'en_attente';

    -- Courses acceptées, colis pas encore récupéré : retour en attente
    -- prioritaire, borné par l'échéance absolue (création + 2 h).
    for r in
      select id, client_id, created_at from public.deliveries
       where courier_id = p_courier_id and status = 'acceptee'
       for update
    loop
      v_deadline := least(now() + interval '15 minutes',
                          r.created_at + interval '2 hours');
      if v_deadline <= now() then
        update public.deliveries
           set status = 'annulee', status_since = now(),
               admin_close_reason =
                 'Annulée : livreur suspendu et délai de recherche dépassé.',
               closed_by_admin = true
         where id = r.id;
      else
        update public.deliveries
           set status = 'en_attente', courier_id = null, accepted_at = null,
               priority = true, dispatch_wave = 0, dispatch_open = false,
               pending_since = now(), pending_deadline_at = v_deadline,
               status_since = now(), code_attempts = 0,
               code_help_requested_at = null
         where id = r.id;
      end if;
      update public.delivery_offers
         set status = 'superseded', responded_at = now()
       where delivery_id = r.id and status in ('offered', 'accepted');
      insert into public.support_reports
        (reporter_id, delivery_id, category, message, status)
      values
        (auth.uid(), r.id, 'suspension_course',
         'Livreur suspendu pendant la course (livraison ' || r.id::text
           || ') : demande remise en recherche prioritaire ou annulée si '
           || 'délai dépassé. Prévenir le client.',
         'nouveau');
    end loop;

    -- Colis en main : restitution forcée + alerte.
    for r in
      select id from public.deliveries
       where courier_id = p_courier_id
         and status in ('recuperee', 'en_route')
       for update
    loop
      update public.deliveries
         set status = v_status::public.delivery_status,
             restitution_requested_at = coalesce(restitution_requested_at, now()),
             restitution_reason =
               'Suspension du livreur pendant la course — restitution forcée par l''administration.',
             restitution_confirmed_at = null,
             status_since = now()
       where id = r.id;
      insert into public.support_reports
        (reporter_id, delivery_id, category, message, status)
      values
        (auth.uid(), r.id, 'suspension_course',
         'Livreur suspendu avec le colis en main (livraison ' || r.id::text
           || ') : restitution forcée. Contacter le livreur et le client.',
         'nouveau');
    end loop;

    -- Gel des jours payés.
    update public.subscriptions
       set suspension_frozen_since = coalesce(suspension_frozen_since, now()),
           status = 'suspendu'
     where courier_id = p_courier_id
       and status in ('actif', 'suspendu')
       and ends_at is not null and ends_at > now();
    return 'ok';
  end if;

  -- Lever la suspension : dégel, ends_at décalé de la durée du gel.
  if not c.suspended then return 'not_suspended'; end if;
  update public.couriers
     set suspended = false, suspended_at = null
   where id = p_courier_id;
  update public.subscriptions
     set ends_at = case when suspension_frozen_since is not null
                        then ends_at + (now() - suspension_frozen_since)
                        else ends_at end,
         suspension_frozen_since = null,
         status = case when ends_at is not null
                         and (case when suspension_frozen_since is not null
                                   then ends_at + (now() - suspension_frozen_since)
                                   else ends_at end) > now()
                       then 'actif'::subscription_status
                       else status end
   where courier_id = p_courier_id
     and status = 'suspendu';
  return 'ok';
end;
$$;
revoke all on function public.suspend_courier(uuid, boolean) from public, anon;
grant execute on function public.suspend_courier(uuid, boolean)
  to authenticated;

-- Alias historique (anciens arguments p_courier / p_suspended).
create or replace function public.admin_set_suspension(
  p_courier uuid, p_suspended boolean)
returns text
language sql security definer set search_path = public
as $$ select public.suspend_courier(p_courier, p_suspended); $$;
revoke all on function public.admin_set_suspension(uuid, boolean)
  from public, anon;
grant execute on function public.admin_set_suspension(uuid, boolean)
  to authenticated;

-- ═══ §6. Dispatch / expiration / courses coincées (boucle bornée) ═════════
-- Boucle fermée : chaque retour en attente incrémente release_count
-- (max 3 retours, ensuite annulation définitive) et pending_deadline_at
-- est borné par création + 2 h. Plus de pending_since redémarré à l'infini.
-- Fonctions globales freinées par utilisateur (throttle) : dispatch 2 s,
-- expiration/libération 30 s ; cron et admin jamais freinés.

-- Garde multi-courses : a_restituer bloque toute nouvelle acceptation.
-- Retourne aussi 'restitution_in_progress' (nouveau, à afficher tel quel).
create or replace function public.courier_can_take_delivery(
  p_courier uuid, p_delivery uuid)
returns text
language plpgsql stable security definer set search_path = public
as $$
declare
  v_new           public.deliveries%rowtype;
  v_active        public.deliveries%rowtype;
  v_city          text;
  v_active_count  integer;
  v_active_urgent boolean;
  v_start_lat     double precision;
  v_start_lng     double precision;
  v_direct_a      double precision;
  v_direct_n      double precision;
  v_ratio         double precision;
begin
  select * into v_new from public.deliveries where id = p_delivery;
  if not found then return 'not_eligible'; end if;
  if p_courier is null
     or p_courier = v_new.client_id
     or not public.courier_can_accept(p_courier) then
    return 'not_eligible';
  end if;
  select city into v_city from public.couriers where id = p_courier;
  if v_city is distinct from v_new.city then
    return 'not_eligible';
  end if;

  -- Colis en restitution : aucune nouvelle course avant clôture admin.
  if exists (select 1 from public.deliveries
              where courier_id = p_courier
                and status::text = 'a_restituer'
                and id <> p_delivery) then
    return 'restitution_in_progress';
  end if;

  select count(*), coalesce(bool_or(speed = 'urgent'), false)
    into v_active_count, v_active_urgent
    from public.deliveries
   where courier_id = p_courier
     and status in ('acceptee', 'recuperee', 'en_route')
     and id <> p_delivery;

  -- Urgent = solo, dans les deux sens.
  if v_new.speed = 'urgent' or v_active_urgent then
    if v_active_count > 0 then return 'urgent_solo'; end if;
    return 'ok';
  end if;
  if v_active_count >= 2 then return 'max_courses'; end if;
  if v_active_count = 0 then return 'ok'; end if;

  -- 1 active standard + 1 nouvelle standard : critère de détour.
  select * into v_active
    from public.deliveries
   where courier_id = p_courier
     and status in ('acceptee', 'recuperee', 'en_route')
     and id <> p_delivery;

  -- Départ : position GPS fraîche (< 5 min), sinon retrait de l'active.
  select lat, lng into v_start_lat, v_start_lng
    from public.courier_positions
   where courier_id = p_courier
     and updated_at > now() - interval '5 minutes';
  if not found then
    v_start_lat := v_active.pickup_lat;
    v_start_lng := v_active.pickup_lng;
  end if;

  -- Trajets directs depuis le même départ (points restants, dans l'ordre).
  if v_active.status = 'acceptee' then
    v_direct_a := public.soutra_leg_minutes(
                    v_start_lat, v_start_lng,
                    v_active.pickup_lat, v_active.pickup_lng)
                + public.soutra_leg_minutes(
                    v_active.pickup_lat, v_active.pickup_lng,
                    v_active.dropoff_lat, v_active.dropoff_lng);
  else
    -- Colis déjà récupéré : il ne reste que la livraison.
    v_direct_a := public.soutra_leg_minutes(
                    v_start_lat, v_start_lng,
                    v_active.dropoff_lat, v_active.dropoff_lng);
  end if;
  v_direct_n := public.soutra_leg_minutes(
                  v_start_lat, v_start_lng,
                  v_new.pickup_lat, v_new.pickup_lng)
              + public.soutra_leg_minutes(
                  v_new.pickup_lat, v_new.pickup_lng,
                  v_new.dropoff_lat, v_new.dropoff_lng);

  -- Énumération de tous les ordres de points restants, retrait avant
  -- livraison par course. Pour chaque ordre : retard d'arrivée de chaque
  -- course vs son direct ; on garde le meilleur pire-retard normalisé
  -- retard / max(15 min, 30 % du direct). ≤ 1 = compatible.
  with recursive stops as (
    select 1 as idx, 'A'::text as course, 'pickup'::text as kind,
           v_active.pickup_lat as lat, v_active.pickup_lng as lng
     where v_active.status = 'acceptee'
    union all
    select 2, 'A', 'dropoff', v_active.dropoff_lat, v_active.dropoff_lng
    union all
    select 3, 'N', 'pickup', v_new.pickup_lat, v_new.pickup_lng
    union all
    select 4, 'N', 'dropoff', v_new.dropoff_lat, v_new.dropoff_lng
  ),
  paths as (
    select array[s.idx] as path, s.lat, s.lng,
           public.soutra_leg_minutes(v_start_lat, v_start_lng, s.lat, s.lng)
             as minutes,
           case when s.course = 'A' and s.kind = 'dropoff'
                then public.soutra_leg_minutes(
                       v_start_lat, v_start_lng, s.lat, s.lng) end as arr_a,
           case when s.course = 'N' and s.kind = 'dropoff'
                then public.soutra_leg_minutes(
                       v_start_lat, v_start_lng, s.lat, s.lng) end as arr_n
      from stops s
     where s.kind = 'pickup'
        or not exists (select 1 from stops p
                        where p.course = s.course and p.kind = 'pickup')
    union all
    select p.path || s.idx, s.lat, s.lng,
           p.minutes + public.soutra_leg_minutes(p.lat, p.lng, s.lat, s.lng),
           case when s.course = 'A' and s.kind = 'dropoff'
                then p.minutes
                     + public.soutra_leg_minutes(p.lat, p.lng, s.lat, s.lng)
                else p.arr_a end,
           case when s.course = 'N' and s.kind = 'dropoff'
                then p.minutes
                     + public.soutra_leg_minutes(p.lat, p.lng, s.lat, s.lng)
                else p.arr_n end
      from paths p
      join stops s on not (s.idx = any (p.path))
       and (s.kind = 'pickup'
            or not exists (select 1 from stops pk
                            where pk.course = s.course
                              and pk.kind = 'pickup'
                              and not (pk.idx = any (p.path))))
  )
  select min(greatest(
           (arr_a - v_direct_a) / greatest(15.0, 0.3 * v_direct_a),
           (arr_n - v_direct_n) / greatest(15.0, 0.3 * v_direct_n)))
    into v_ratio
    from paths
   where cardinality(path) = (select count(*) from stops);

  if v_ratio is not null and v_ratio <= 1 then
    return 'ok';
  end if;
  return 'detour_too_big';
end;
$$;
revoke all on function public.courier_can_take_delivery(uuid, uuid)
  from public, anon;
grant execute on function public.courier_can_take_delivery(uuid, uuid)
  to authenticated, service_role;
-- Dispatch interne (logique complète). Priorité d'abord, échéance absolue,
-- maximum 5 offres actives simultanées par livreur.
create or replace function public.soutra_dispatch_pending_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  d        public.deliveries%rowtype;
  v_wave   integer;
  v_size   integer;
  v_made   integer;
  v_total  integer := 0;
begin
  perform set_config('soutra.trusted', 'true', true);

  for d in
    select *
      from public.deliveries
     where status = 'en_attente'
       and not dispatch_open
       and coalesce(pending_deadline_at,
                    coalesce(pending_since, created_at)
                      + interval '15 minutes') > now()
     order by priority desc, coalesce(pending_since, created_at)
     for update skip locked
  loop
    update public.delivery_offers
       set status = 'expired', responded_at = now()
     where delivery_id = d.id
       and status = 'offered'
       and expires_at <= now();

    if exists (select 1 from public.delivery_offers
                where delivery_id = d.id
                  and status = 'offered'
                  and expires_at > now()) then
      continue;
    end if;

    v_wave := d.dispatch_wave + 1;
    v_size := case v_wave when 1 then 3 when 2 then 5 when 3 then 10
                          else 0 end;

    if v_size = 0 then
      update public.deliveries set dispatch_open = true where id = d.id;
      continue;
    end if;

    insert into public.delivery_offers
      (delivery_id, courier_id, wave, distance_km, expires_at)
    select d.id, c.id, v_wave,
           case when cp.updated_at > now() - interval '5 minutes'
                then public.soutra_haversine_km(
                       cp.lat, cp.lng, d.pickup_lat, d.pickup_lng)
           end,
           now() + interval '30 seconds'
      from public.couriers c
      left join public.courier_positions cp on cp.courier_id = c.id
     where c.city = d.city
       and c.id <> d.client_id
       and public.courier_can_accept(c.id)
       and public.courier_can_take_delivery(c.id, d.id) = 'ok'
       and (select count(*) from public.delivery_offers oa
             where oa.courier_id = c.id
               and oa.status = 'offered'
               and oa.expires_at > now()) < 5
       and not exists (select 1 from public.delivery_offers o
                        where o.delivery_id = d.id
                          and o.courier_id = c.id)
     order by coalesce(cp.updated_at > now() - interval '5 minutes', false)
                desc,
              case when cp.updated_at > now() - interval '5 minutes'
                   then public.soutra_haversine_km(
                          cp.lat, cp.lng, d.pickup_lat, d.pickup_lng)
              end asc nulls last,
              c.last_seen_at desc nulls last,
              c.id
     limit v_size
    on conflict (delivery_id, courier_id) do nothing;
    get diagnostics v_made = row_count;

    if v_made = 0 then
      update public.deliveries set dispatch_open = true where id = d.id;
    else
      update public.deliveries set dispatch_wave = v_wave where id = d.id;
      v_total := v_total + v_made;
    end if;
  end loop;

  return v_total;
end;
$$;
revoke all on function public.soutra_dispatch_pending_deliveries()
  from public, anon, authenticated;
grant execute on function public.soutra_dispatch_pending_deliveries()
  to service_role;

-- Dispatch public : freiné à 1 appel / 2 s / utilisateur (anti-DoS/coût).
create or replace function public.dispatch_pending_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
begin
  if not public.soutra_throttle('dispatch_pending_deliveries', 2) then
    return 0;
  end if;
  return public.soutra_dispatch_pending_deliveries();
end;
$$;
revoke all on function public.dispatch_pending_deliveries() from public, anon;
grant execute on function public.dispatch_pending_deliveries()
  to authenticated, service_role;

-- Refus d'offre : remplacement immédiat (dispatch interne non freiné).
create or replace function public.refuse_offer(p_delivery uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_made integer;
begin
  update public.delivery_offers o
     set status = 'refused', responded_at = now()
   where o.delivery_id = p_delivery
     and o.courier_id = auth.uid()
     and o.status = 'offered'
     and o.expires_at > now()
     and exists (select 1 from public.deliveries d
                  where d.id = p_delivery and d.status = 'en_attente');
  get diagnostics v_made = row_count;
  if v_made = 0 then
    return 'not_offered';
  end if;
  perform public.soutra_dispatch_pending_deliveries();
  return 'ok';
end;
$$;
revoke all on function public.refuse_offer(uuid) from public, anon;
grant execute on function public.refuse_offer(uuid) to authenticated;

-- Acceptation : échéance absolue respectée, garde multi-courses à jour.
create or replace function public.accept_delivery(p_delivery uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d       public.deliveries%rowtype;
  v_city  text;
  v_guard text;
begin
  if auth.uid() is null then return 'not_eligible'; end if;

  select * into d from public.deliveries
   where id = p_delivery for update;
  if not found then return 'not_found'; end if;
  if d.status <> 'en_attente' then return 'already_taken'; end if;
  if coalesce(d.pending_deadline_at,
              coalesce(d.pending_since, d.created_at)
                + interval '15 minutes') <= now() then
    return 'expired';
  end if;
  if d.client_id = auth.uid() then return 'own_delivery'; end if;

  select city into v_city from public.couriers
   where id = auth.uid() for update;
  if not found then return 'not_eligible'; end if;
  if not public.courier_can_accept(auth.uid())
     or v_city is distinct from d.city then
    return 'not_eligible';
  end if;

  if not d.dispatch_open and not public.has_active_offer(p_delivery) then
    return 'not_offered';
  end if;

  v_guard := public.courier_can_take_delivery(auth.uid(), p_delivery);
  if v_guard <> 'ok' then return v_guard; end if;

  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set courier_id = auth.uid(),
         status = 'acceptee',
         accepted_at = now()
   where id = p_delivery;

  update public.delivery_offers
     set status = 'accepted', responded_at = now()
   where delivery_id = p_delivery
     and courier_id = auth.uid()
     and status = 'offered'
     and expires_at > now();
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery
     and courier_id <> auth.uid()
     and status = 'offered'
     and expires_at > now();
  update public.delivery_offers
     set status = 'expired', responded_at = now()
   where delivery_id = p_delivery
     and status = 'offered'
     and expires_at <= now();

  return 'ok';
end;
$$;
revoke all on function public.accept_delivery(uuid) from public, anon;
grant execute on function public.accept_delivery(uuid) to authenticated;

-- Expiration définitive à l'échéance (pending_deadline_at, bornée).
create or replace function public.expire_stale_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  v_count integer;
begin
  if not public.soutra_throttle('expire_stale_deliveries', 30) then
    return 0;
  end if;
  perform set_config('soutra.trusted', 'true', true);
  with expired as (
    update public.deliveries
       set status = 'annulee',
           status_since = now(),
           admin_close_reason =
             'Expiration automatique : aucun livreur n’a accepté dans les 15 minutes.'
     where status = 'en_attente'
       and courier_id is null
       and coalesce(pending_deadline_at,
                    coalesce(pending_since, created_at)
                      + interval '15 minutes') < now()
    returning id
  ),
  superseded as (
    update public.delivery_offers o
       set status = 'superseded', responded_at = now()
      from expired e
     where o.delivery_id = e.id
       and o.status in ('offered', 'accepted')
    returning o.id
  )
  select count(*) into v_count from expired;
  return v_count;
end;
$$;
revoke all on function public.expire_stale_deliveries() from public, anon;
grant execute on function public.expire_stale_deliveries()
  to authenticated, service_role;

-- Libération des courses coincées, boucle bornée :
--   acceptee > 30 min : retour en attente prioritaire (release_count + 1,
--     échéance bornée création + 2 h) ; au 4e blocage ou échéance dépassée,
--     annulation DÉFINITIVE. Plus de boucle infinie.
--   recuperee / en_route / a_restituer > 3 h : marquée coincée une fois +
--     alerte support (colis en main : l'admin tranche, pas de réassignation).
create or replace function public.release_stuck_deliveries()
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_released integer := 0;
  v_flagged integer := 0;
  v_cancelled integer := 0;
  r record;
  v_deadline timestamptz;
begin
  if not public.soutra_throttle('release_stuck_deliveries', 30) then
    return jsonb_build_object('released', 0, 'flagged', 0,
                              'cancelled', 0, 'throttled', true);
  end if;
  perform set_config('soutra.trusted', 'true', true);

  for r in
    select id, courier_id, client_id, created_at, release_count
      from public.deliveries
     where status = 'acceptee'
       and coalesce(status_since, accepted_at, created_at)
           < now() - interval '30 minutes'
     for update skip locked
  loop
    v_deadline := least(now() + interval '15 minutes',
                        r.created_at + interval '2 hours');
    if r.release_count >= 3 or v_deadline <= now() then
      update public.deliveries
         set status = 'annulee', status_since = now(),
             admin_close_reason =
               'Annulée définitivement : course acceptée puis abandonnée plusieurs fois sans récupération.',
             closed_by_admin = false,
             cancelled_by_courier_id = r.courier_id,
             cancelled_by_courier_at = now()
       where id = r.id;
      insert into public.support_reports
        (reporter_id, delivery_id, category, message, status)
      values
        (r.client_id, r.id, 'course_coincee',
         'Course annulée définitivement après libérations répétées (livraison '
           || r.id::text || '). Prévenir le client.',
         'nouveau');
      v_cancelled := v_cancelled + 1;
    else
      update public.deliveries
         set status = 'en_attente',
             courier_id = null,
             accepted_at = null,
             priority = true,
             dispatch_wave = 0,
             dispatch_open = false,
             pending_since = now(),
             pending_deadline_at = v_deadline,
             release_count = release_count + 1,
             status_since = now(),
             stuck_flagged_at = null,
             restitution_requested_at = null,
             restitution_reason = null,
             cancelled_by_courier_id = r.courier_id,
             cancelled_by_courier_at = now(),
             code_attempts = 0,
             code_help_requested_at = null
       where id = r.id;
      v_released := v_released + 1;
    end if;
    update public.delivery_offers
       set status = 'superseded', responded_at = now()
     where delivery_id = r.id
       and status in ('offered', 'accepted');
    if r.courier_id is not null then
      update public.couriers
         set cancellations_count = cancellations_count + 1
       where id = r.courier_id;
    end if;
  end loop;

  for r in
    select id, client_id, courier_id, status::text as status_text
      from public.deliveries
     where (status in ('recuperee', 'en_route')
            or status::text = 'a_restituer')
       and stuck_flagged_at is null
       and coalesce(restitution_requested_at, status_since,
                    picked_up_at, created_at)
           < now() - interval '3 hours'
     for update skip locked
  loop
    update public.deliveries
       set stuck_flagged_at = now()
     where id = r.id;
    insert into public.support_reports
      (reporter_id, delivery_id, category, message, status)
    values
      (r.client_id, r.id, 'course_coincee',
       'Course coincée automatiquement détectée : statut ' || r.status_text
         || ' depuis plus de 3 heures (livraison ' || r.id::text || ').',
       'nouveau');
    v_flagged := v_flagged + 1;
  end loop;

  return jsonb_build_object('released', v_released, 'flagged', v_flagged,
                            'cancelled', v_cancelled);
end;
$$;
revoke all on function public.release_stuck_deliveries() from public, anon;
grant execute on function public.release_stuck_deliveries()
  to authenticated, service_role;

-- Annulation livreur avant récupération : même boucle bornée.
-- Retourne aussi 'cancelled_definitively' quand le plafond est atteint.
create or replace function public.courier_cancel_delivery(p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
  v_deadline timestamptz;
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if d.status in ('recuperee', 'en_route')
     or d.status::text = 'a_restituer' then
    return 'restitution_required';
  end if;
  if d.status <> 'acceptee' then return 'bad_status'; end if;

  perform set_config('soutra.trusted', 'true', true);
  v_deadline := least(now() + interval '15 minutes',
                      d.created_at + interval '2 hours');
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery_id
     and status in ('offered', 'accepted');
  update public.couriers
     set cancellations_count = cancellations_count + 1
   where id = auth.uid();

  if d.release_count >= 3 or v_deadline <= now() then
    update public.deliveries
       set status = 'annulee', status_since = now(),
           admin_close_reason =
             'Annulée définitivement : course acceptée puis annulée plusieurs fois sans récupération.',
           closed_by_admin = false,
           cancelled_by_courier_id = auth.uid(),
           cancelled_by_courier_at = now()
     where id = p_delivery_id;
    insert into public.support_reports
      (reporter_id, delivery_id, category, message, status)
    values
      (d.client_id, p_delivery_id, 'course_coincee',
       'Course annulée définitivement après annulations répétées (livraison '
         || p_delivery_id::text || '). Prévenir le client.',
       'nouveau');
    return 'cancelled_definitively';
  end if;

  update public.deliveries
     set status = 'en_attente',
         courier_id = null,
         accepted_at = null,
         picked_up_at = null,
         priority = true,
         dispatch_wave = 0,
         dispatch_open = false,
         pending_since = now(),
         pending_deadline_at = v_deadline,
         release_count = release_count + 1,
         status_since = now(),
         stuck_flagged_at = null,
         restitution_requested_at = null,
         restitution_reason = null,
         cancelled_by_courier_id = auth.uid(),
         cancelled_by_courier_at = now(),
         code_attempts = 0,
         code_help_requested_at = null
   where id = p_delivery_id;
  return 'ok';
end;
$$;
revoke all on function public.courier_cancel_delivery(uuid) from public, anon;
grant execute on function public.courier_cancel_delivery(uuid) to authenticated;

-- Annulation client : en attente à tout moment ; acceptee seulement si
-- coincée > 30 min, SANS pénaliser le compteur du livreur (la libération
-- automatique s'en charge ; l'annulation client n'est pas une faute livreur
-- supplémentaire).
create or replace function public.client_cancel_delivery(p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.client_id is distinct from auth.uid() then return 'not_owner'; end if;
  if d.status = 'acceptee'
     and coalesce(d.status_since, d.accepted_at, d.created_at)
         >= now() - interval '30 minutes' then
    return 'too_early';
  end if;
  if d.status not in ('en_attente', 'acceptee') then
    return 'bad_status';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set status = 'annulee',
         status_since = now(),
         admin_close_reason = 'Annulée par le client.',
         closed_by_admin = false
   where id = p_delivery_id;
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery_id and status = 'offered';
  return 'ok';
end;
$$;
revoke all on function public.client_cancel_delivery(uuid) from public, anon;
grant execute on function public.client_cancel_delivery(uuid) to authenticated;

-- ═══ §7. C6 + C7 — Validation IA : refus admin protégé, réservation atomique ═
-- Règles :
--   • Un refus admin (statut 'refuse' ou verification_refused_at) ne peut
--     JAMAIS être annulé par l'IA sur le MÊME dossier (même empreinte).
--     Seul un dossier différent (empreinte changée) peut être re-contrôlé,
--     et seule une décision 'valide' sur ce nouveau dossier lève le refus.
--   • Anti-rejeu : un même dossier déjà contrôlé par l'IA (décision
--     enregistrée) ne peut pas être resoumis pour un nouveau tirage.
--   • Réservation atomique AVANT l'appel Gemini : verrou ligne livreur,
--     quota 5/24 h compté sur les réservations, 1 contrôle en cours max.
--     Les échecs techniques Gemini libèrent la réservation (pas d'essai brûlé).

create table if not exists public.ai_verification_claims (
  id           uuid primary key default gen_random_uuid(),
  courier_id   uuid not null references public.couriers (id) on delete cascade,
  dossier_hash text not null,
  outcome      text not null default 'claimed'
               check (outcome in ('claimed', 'completed', 'released_technical',
                                  'dossier_changed')),
  release_reason text,
  claimed_at   timestamptz not null default now(),
  expires_at   timestamptz not null default now() + interval '10 minutes',
  completed_at timestamptz
);
create index if not exists idx_ai_claims_courier
  on public.ai_verification_claims (courier_id, claimed_at desc);
alter table public.ai_verification_claims enable row level security;
revoke all on table public.ai_verification_claims
  from public, anon, authenticated;
grant select, insert, update, delete on table public.ai_verification_claims
  to service_role;

create or replace function public.ai_claim_verification(p_courier uuid)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  v_hash text;
  v_used integer;
  v_claim uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  -- Verrou ligne livreur : les réservations concurrentes sont sérialisées,
  -- le quota ne peut plus être contourné par des requêtes simultanées.
  select * into c from public.couriers where id = p_courier for update;
  if not found then
    return jsonb_build_object('claimed', false, 'reason', 'not_found');
  end if;
  if c.suspended then
    return jsonb_build_object('claimed', false, 'reason', 'suspended');
  end if;
  if c.verified then
    return jsonb_build_object('claimed', false, 'reason', 'already_verified');
  end if;

  v_hash := public.soutra_dossier_hash(p_courier);

  -- Refus admin sur ce dossier précis : jamais de re-contrôle IA.
  if (c.verification_status = 'refuse'
      or c.verification_refused_at is not null)
     and (c.refused_dossier_hash is null
          or c.refused_dossier_hash = v_hash) then
    return jsonb_build_object('claimed', false,
                              'reason', 'admin_refused_same_dossier');
  end if;

  -- Anti-rejeu : ce dossier exact a déjà reçu une décision IA.
  if exists (select 1 from public.courier_verifications v
              where v.courier_id = p_courier
                and v.method = 'ia'
                and v.dossier_hash = v_hash) then
    return jsonb_build_object('claimed', false,
                              'reason', 'same_dossier_already_checked');
  end if;

  -- Un contrôle déjà en cours (réservation non expirée) : pas de doublon.
  if exists (select 1 from public.ai_verification_claims a
              where a.courier_id = p_courier
                and a.outcome = 'claimed'
                and a.expires_at > now()) then
    return jsonb_build_object('claimed', false,
                              'reason', 'already_in_progress');
  end if;

  -- Quota 5 / 24 h, compté sur les réservations non libérées pour raison
  -- technique (les décisions enregistrées sans réservation, ancien chemin,
  -- comptent aussi).
  select count(*) into v_used
    from public.ai_verification_claims a
   where a.courier_id = p_courier
     and a.claimed_at > now() - interval '24 hours'
     and a.outcome in ('claimed', 'completed', 'dossier_changed');
  v_used := v_used + (
    select count(*) from public.courier_verifications v
     where v.courier_id = p_courier
       and v.method = 'ia'
       and v.claim_id is null
       and v.created_at > now() - interval '24 hours');
  if v_used >= 5 then
    return jsonb_build_object('claimed', false, 'reason', 'quota_exceeded',
                              'attempts_remaining', 0);
  end if;

  insert into public.ai_verification_claims (courier_id, dossier_hash)
  values (p_courier, v_hash)
  returning id into v_claim;

  return jsonb_build_object(
    'claimed', true,
    'claim_id', v_claim,
    'dossier_hash', v_hash,
    'attempts_remaining', 5 - v_used - 1);
end;
$$;
revoke all on function public.ai_claim_verification(uuid)
  from public, anon, authenticated;
grant execute on function public.ai_claim_verification(uuid) to service_role;

-- Échec technique Gemini (timeout, 429, 5xx, modèle indisponible) :
-- libère la réservation, l'essai n'est pas brûlé.
create or replace function public.ai_release_verification_claim(
  p_claim_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  n int;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  update public.ai_verification_claims
     set outcome = 'released_technical',
         release_reason = left(coalesce(p_reason, ''), 500),
         completed_at = now()
   where id = p_claim_id and outcome = 'claimed';
  get diagnostics n = row_count;
  if n = 0 then return 'not_claimed'; end if;
  return 'ok';
end;
$$;
revoke all on function public.ai_release_verification_claim(uuid, text)
  from public, anon, authenticated;
grant execute on function public.ai_release_verification_claim(uuid, text)
  to service_role;

create or replace function public.ai_record_verification(
  p_courier uuid, p_decision text, p_score integer,
  p_reasons text, p_details jsonb, p_claim_id uuid, p_dossier_hash text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  v_hash text;
  v_claim public.ai_verification_claims%rowtype;
  v_refused boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  if p_decision not in ('valide', 'a_verifier_admin', 'a_renvoyer') then
    raise exception 'Décision IA invalide';
  end if;
  select * into c from public.couriers where id = p_courier for update;
  if not found then return 'not_found'; end if;
  if c.suspended then return 'suspended'; end if;

  v_hash := public.soutra_dossier_hash(p_courier);

  -- Dossier modifié pendant l'appel Gemini : la décision portait sur
  -- l'ancien dossier, elle ne s'applique pas au nouveau.
  if p_dossier_hash is not null and p_dossier_hash <> v_hash then
    if p_claim_id is not null then
      update public.ai_verification_claims
         set outcome = 'dossier_changed', completed_at = now()
       where id = p_claim_id and courier_id = p_courier
         and outcome = 'claimed';
    end if;
    return 'dossier_changed';
  end if;

  -- Réservation : doit exister, appartenir au livreur, ne pas être déjà
  -- consommée (anti double-enregistrement).
  if p_claim_id is not null then
    select * into v_claim from public.ai_verification_claims
     where id = p_claim_id for update;
    if not found or v_claim.courier_id is distinct from p_courier then
      return 'duplicate_claim';
    end if;
    if v_claim.outcome <> 'claimed' then
      return 'duplicate_claim';
    end if;
    if v_claim.dossier_hash <> v_hash then
      update public.ai_verification_claims
         set outcome = 'dossier_changed', completed_at = now()
       where id = p_claim_id;
      return 'dossier_changed';
    end if;
  end if;

  -- Un dossier déjà validé par Marc n'est jamais dévalidé par l'IA.
  if c.verified and c.verification_method = 'admin'
     and p_decision <> 'valide' then
    return 'already_admin_verified';
  end if;

  -- C6 — Refus admin : jamais annulé par l'IA sur le même dossier.
  v_refused := c.verification_status = 'refuse'
               or c.verification_refused_at is not null;
  if v_refused
     and (c.refused_dossier_hash is null
          or c.refused_dossier_hash = v_hash) then
    if p_claim_id is not null then
      update public.ai_verification_claims
         set outcome = 'completed', completed_at = now()
       where id = p_claim_id;
    end if;
    return 'admin_refused';
  end if;

  -- Anti-rejeu même dossier (ancien chemin sans réservation inclus).
  if exists (select 1 from public.courier_verifications v
              where v.courier_id = p_courier
                and v.method = 'ia'
                and v.dossier_hash = v_hash
                and (p_claim_id is null
                     or v.claim_id is distinct from p_claim_id)) then
    if p_claim_id is not null then
      update public.ai_verification_claims
         set outcome = 'completed', completed_at = now()
       where id = p_claim_id;
    end if;
    return 'same_dossier_already_checked';
  end if;

  if p_decision = 'valide'
     and not public.courier_dossier_complete(p_courier) then
    return 'incomplete_dossier';
  end if;

  perform set_config('soutra.trusted', 'true', true);
  insert into public.courier_verifications
    (courier_id, method, decision, score, reasons, details,
     dossier_hash, claim_id)
  values (p_courier, 'ia', p_decision, p_score,
          coalesce(p_reasons, ''), coalesce(p_details, '{}'::jsonb),
          v_hash, p_claim_id);
  if p_claim_id is not null then
    update public.ai_verification_claims
       set outcome = 'completed', completed_at = now()
     where id = p_claim_id;
  end if;

  if p_decision = 'valide' then
    -- Nouveau dossier différent validé : le refus admin est levé.
    update public.couriers
       set verified = true, verification_refused_at = null,
           refused_dossier_hash = null, dossier_hash = v_hash,
           verification_status = 'valide_ia', verification_method = 'ia',
           verification_score = p_score, verification_checked_at = now()
     where id = p_courier;
    -- Dégel validation uniquement (jamais le gel suspension).
    update public.subscriptions
       set ends_at = ends_at + (now() - frozen_since), frozen_since = null
     where courier_id = p_courier
       and frozen_since is not null and ends_at is not null;
    return 'ok';
  end if;

  if v_refused then
    -- Nouveau dossier non validé par l'IA : le refus admin reste en place,
    -- seul Marc (ou une validation IA d'un dossier encore différent) le lève.
    update public.couriers
       set verified = false, online = false, dossier_hash = v_hash,
           verification_score = p_score, verification_checked_at = now()
     where id = p_courier;
    return 'ok_refusal_kept';
  end if;

  update public.couriers
     set verified = false, online = false, dossier_hash = v_hash,
         verification_status = p_decision, verification_method = 'ia',
         verification_score = p_score, verification_checked_at = now()
   where id = p_courier;
  update public.subscriptions
     set frozen_since = coalesce(frozen_since, now())
   where courier_id = p_courier
     and status in ('actif', 'suspendu')
     and ends_at is not null and ends_at > now();
  return 'ok';
end;
$$;
revoke all on function public.ai_record_verification(
  uuid, text, integer, text, jsonb, uuid, text)
  from public, anon, authenticated;
grant execute on function public.ai_record_verification(
  uuid, text, integer, text, jsonb, uuid, text) to service_role;

-- Ancienne signature 5 arguments : mêmes gardes (refus, anti-rejeu, hash).
create or replace function public.ai_record_verification(
  p_courier uuid, p_decision text, p_score integer,
  p_reasons text, p_details jsonb)
returns text
language plpgsql security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  return public.ai_record_verification(
    p_courier, p_decision, p_score, p_reasons, p_details, null, null);
end;
$$;
revoke all on function public.ai_record_verification(
  uuid, text, integer, text, jsonb) from public, anon, authenticated;
grant execute on function public.ai_record_verification(
  uuid, text, integer, text, jsonb) to service_role;

-- Essais IA 24 h : réservations comptées + anciennes traces sans réservation.
create or replace function public.ai_verification_attempts_today(p_courier uuid)
returns integer
language sql stable security definer set search_path = public
as $$
  select (
    (select count(*) from public.ai_verification_claims a
      where a.courier_id = p_courier
        and a.claimed_at > now() - interval '24 hours'
        and a.outcome in ('claimed', 'completed', 'dossier_changed'))
    +
    (select count(*) from public.courier_verifications v
      where v.courier_id = p_courier
        and v.method = 'ia'
        and v.claim_id is null
        and v.created_at > now() - interval '24 hours')
  )::integer;
$$;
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

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin. Étapes suivantes (hors SQL) : republier l'app sur le contrat RPC
-- ci-dessus (code 6 chiffres lu via get_my_confirmation_code, courier_set_
-- online, restitution/déverrouillage/suspension aux nouveaux noms, prix
-- affiché >= plancher haversine) et redéployer les Edge Functions
-- (ai_claim_verification avant Gemini, saspay_mark_session_paid après
-- vérification SasPay, expiration des sessions pending avant checkout).
-- ═══════════════════════════════════════════════════════════════════════════

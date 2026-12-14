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

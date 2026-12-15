-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration rang 19 : réconciliation des colonnes
-- (15 déc. 2026 — erreur production 00h27-00h34, commande client refusée)
-- ═══════════════════════════════════════════════════════════════════════════
-- Applicable UNIQUEMENT après la chaîne canonique 1 → 18
-- (migration_rang18_2026-12-15.sql en dernier). Voir
-- supabase/ORDRE_MIGRATIONS.md. Idempotente à sa place dans la chaîne :
-- réapplicable telle quelle tant qu'aucun rang supérieur n'est enregistré.
-- Le rang 19 ne s'enregistre qu'en TOUTE FIN de fichier, après
-- vérification des prérequis (§0).
--
-- ERREUR PRODUCTION (logs 15 déc. 00h27-00h34, INSERT deliveries) :
--   record "new" has no field "cancelled_at"
-- Un trigger présent en production référence new.cancelled_at, alors
-- que la colonne deliveries.cancelled_at n'existe ni en production ni
-- dans la chaîne 1 → 18 du dépôt (vérifié par recherche exhaustive :
-- aucune occurrence de cancelled_at dans supabase/*.sql, src/ ni les
-- Edge Functions ; le dépôt ne connaît que cancelled_by_courier_at,
-- rang 2). La production a donc divergé du dépôt (fonction/trigger
-- créé hors chaîne, ou définition transcrite différemment lors d'un
-- déploiement manuel). En PL/pgSQL, new.<champ> n'est résolu qu'à
-- l'exécution : chaque création de course échoue, sans que les tests
-- sur base reconstruite depuis le dépôt puissent le voir.
--
-- INVENTAIRE (fait avant ce fichier, chaîne 1 → 18) :
--   · 26 tables, 247 colonnes au schéma final de la chaîne ;
--   · 16 triggers finaux : toutes leurs références new./old. existent
--     dans le schéma de la chaîne (0 manquante) ;
--   · toutes les listes INSERT/UPDATE des fonctions finales, toutes
--     les colonnes écrites/filtrées par l'app (src/) et les Edge
--     Functions existent dans le schéma de la chaîne (0 manquante) ;
--   · 61 colonnes *_at (timestamptz) au schéma final, cancelled_at
--     absent partout.
-- Conclusion : le dépôt est cohérent, c'est la production qui a un
-- objet de plus (le trigger qui cite cancelled_at) et potentiellement
-- des colonnes de moins (déploiement en morceaux interrompu ou
-- transcrit). Corriger seulement cancelled_at laisserait le prochain
-- écart casser la prochaine écriture.
--
-- CORRECTIF (§1) : réconciliation complète et idempotente — pour
-- chacune des 26 tables, ADD COLUMN IF NOT EXISTS de chacune des
-- 247 colonnes du schéma final, plus deliveries.cancelled_at
-- (timestamptz, nullable : un trigger qui le pose à l'annulation et
-- le lit à l'insertion fonctionne dans les deux cas). Sur une base
-- conforme à la chaîne, chaque ajout est un no-op. Sur la production
-- divergente, toute colonne manquante est restaurée avec son type et
-- son défaut de la chaîne.
-- Assainissement volontaire des définitions restaurées : ni PRIMARY
-- KEY, ni UNIQUE, ni REFERENCES, ni CHECK, et NOT NULL seulement
-- quand un défaut remplit les lignes existantes — ajouter une
-- colonne manquante sur une table déjà peuplée ne doit jamais faire
-- échouer la réparation (une colonne restaurée sans sa contrainte
-- vaut mieux qu'une commande client toujours refusée ; les gardes
-- trigger/RPC continuent d'imposer les règles métier). Si une colonne
-- restaurée devait retrouver contrainte/index d'origine, ce sera une
-- migration ultérieure, après constat en production.
-- ALTER TABLE IF EXISTS : une table absente est sautée (le contrôle
-- final §4 compte alors ses colonnes comme manquantes, visible).
--
-- §2 : privilèges SELECT par colonne réparés comme au rang 11
-- (deliveries/couriers/profiles/subscriptions, sensibles exclues) —
-- une colonne restaurée par §1 n'aurait sinon aucun grant SELECT pour
-- authenticated et l'app échouerait en permission denied à la lecture.
-- Les colonnes sensibles (confirmation_code, tracking_token,
-- recipient_phone, photo_url, id_card_url, id_card_back_url, phone,
-- recovery_email) restent illisibles en direct.
-- §3 : réaffirmations rang 15 (helpers purs accordés à authenticated,
-- variantes internes révoquées), comme aux rangs 17 et 18.
-- Aucun changement de contrat app : aucune republication d'app ni
-- redéploiement d'Edge Function. service_role non touché.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══ §0. Prérequis : vérifier AVANT tout, enregistrer le rang 19 à la fin ═
do $$
declare
  v_max_rank integer;
  v_missing text;
begin
  if to_regclass('public.schema_migrations') is null then
    raise exception
      'Prérequis rang 19 absent : registre public.schema_migrations introuvable. Appliquer la chaîne 1 à 18 (voir supabase/ORDRE_MIGRATIONS.md) avant ce fichier.';
  end if;
  select coalesce(max(rank), 0) into v_max_rank
    from public.schema_migrations;
  if v_max_rank > 19 then
    raise exception
      'Migration migration_rang19_2026-12-15.sql (rang 19) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
      v_max_rank;
  end if;
  select string_agg(expected.name, ', ') into v_missing
    from (values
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
      ('migration_corrections_finales_2026-12-14.sql', 13),
      ('migration_audit_final_2026-12-14.sql', 14),
      ('migration_rang15_2026-12-14.sql', 15),
      ('migration_rang16_2026-12-14.sql', 16),
      ('migration_rang17_2026-12-15.sql', 17),
      ('migration_rang18_2026-12-15.sql', 18)
    ) as expected(name, rank)
   where not exists (
     select 1 from public.schema_migrations m
      where m.name = expected.name and m.rank >= expected.rank);
  if v_missing is not null then
    raise exception
      'Prérequis rang 19 incomplets : migrations non enregistrées (%) — appliquer la chaîne 1 à 18 dans l''ordre (rang 18 d''abord). Rang 19 NON enregistré.',
      v_missing;
  end if;
  if exists (select 1 from public.schema_migrations
              where rank = 19
                and name <> 'migration_rang19_2026-12-15.sql') then
    raise exception
      'Registre incohérent : un autre fichier occupe déjà le rang 19. Voir la procédure de réparation dans supabase/ORDRE_MIGRATIONS.md.';
  end if;
  if to_regclass('public.deliveries') is null
     or to_regclass('public.couriers') is null
     or to_regclass('public.profiles') is null
     or to_regclass('public.subscriptions') is null then
    raise exception
      'Prérequis rang 19 incomplets : tables métier des migrations 1 à 18 absentes. Appliquer la chaîne complète dans l''ordre. Rang 19 NON enregistré.';
  end if;
end;
$$;

-- ═══ §1. Réconciliation des colonnes (247 du schéma final + cancelled_at) ═
-- Généré depuis le schéma final de la chaîne 1 → 18 (CREATE TABLE +
-- ADD COLUMN, dans l'ordre d'apparition), définitions assainies
-- (voir en-tête). No-op complet sur une base conforme.
-- ai_verification_claims (8 colonnes)
alter table if exists public.ai_verification_claims
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists courier_id uuid,
  add column if not exists dossier_hash text,
  add column if not exists outcome text default 'claimed' not null,
  add column if not exists release_reason text,
  add column if not exists claimed_at timestamptz default now() not null,
  add column if not exists expires_at timestamptz default now() + interval '10 minutes' not null,
  add column if not exists completed_at timestamptz;

-- business_requests (8 colonnes)
alter table if exists public.business_requests
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists profile_id uuid,
  add column if not exists company_name text,
  add column if not exists phone text,
  add column if not exists estimated_volume text default '' not null,
  add column if not exists message text default '' not null,
  add column if not exists status text default 'nouveau' not null,
  add column if not exists created_at timestamptz default now() not null;

-- courier_positions (4 colonnes)
alter table if exists public.courier_positions
  add column if not exists courier_id uuid,
  add column if not exists lat double precision,
  add column if not exists lng double precision,
  add column if not exists updated_at timestamptz default now() not null;

-- courier_refused_dossiers (9 colonnes)
alter table if exists public.courier_refused_dossiers
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists courier_id uuid,
  add column if not exists dossier_hash text,
  add column if not exists plate_normalized text,
  add column if not exists name_normalized text,
  add column if not exists refused_at timestamptz default now() not null,
  add column if not exists refused_by uuid,
  add column if not exists lifted_at timestamptz,
  add column if not exists lifted_by uuid;

-- courier_verifications (10 colonnes)
alter table if exists public.courier_verifications
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists courier_id uuid,
  add column if not exists method text,
  add column if not exists decision text,
  add column if not exists score integer,
  add column if not exists reasons text default '' not null,
  add column if not exists details jsonb default '{}'::jsonb not null,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists dossier_hash text,
  add column if not exists claim_id uuid;

-- couriers (24 colonnes)
alter table if exists public.couriers
  add column if not exists id uuid,
  add column if not exists plate text default '' not null,
  add column if not exists city text default 'Abidjan' not null,
  add column if not exists zone text default '' not null,
  add column if not exists photo_url text,
  add column if not exists id_card_url text,
  add column if not exists verified boolean default false not null,
  add column if not exists online boolean default false not null,
  add column if not exists rating_avg numeric default 0 not null,
  add column if not exists rating_count integer default 0 not null,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists referral_code text,
  add column if not exists cancellations_count integer default 0 not null,
  add column if not exists suspended boolean default false not null,
  add column if not exists last_seen_at timestamptz,
  add column if not exists verification_refused_at timestamptz,
  add column if not exists verification_status text default 'en_attente' not null,
  add column if not exists verification_method text,
  add column if not exists verification_score integer,
  add column if not exists verification_checked_at timestamptz,
  add column if not exists id_card_back_url text,
  add column if not exists suspended_at timestamptz,
  add column if not exists dossier_hash text,
  add column if not exists refused_dossier_hash text;

-- deliveries (48 colonnes)
alter table if exists public.deliveries
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists client_id uuid,
  add column if not exists courier_id uuid,
  add column if not exists city text,
  add column if not exists pickup_label text,
  add column if not exists pickup_lat double precision,
  add column if not exists pickup_lng double precision,
  add column if not exists dropoff_label text,
  add column if not exists dropoff_lat double precision,
  add column if not exists dropoff_lng double precision,
  add column if not exists parcel_description text,
  add column if not exists price integer,
  add column if not exists recipient_name text,
  add column if not exists recipient_phone text,
  add column if not exists confirmation_code text,
  add column if not exists restitution_reason text,
  add column if not exists status delivery_status default 'en_attente' not null,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists accepted_at timestamptz,
  add column if not exists picked_up_at timestamptz,
  add column if not exists delivered_at timestamptz,
  add column if not exists code_attempts integer default 0 not null,
  add column if not exists code_help_requested_at timestamptz,
  add column if not exists delivery_proof_url text,
  add column if not exists client_confirmed boolean default false not null,
  add column if not exists closed_by_admin boolean default false not null,
  add column if not exists admin_close_reason text,
  add column if not exists tracking_token text,
  add column if not exists priority boolean default false not null,
  add column if not exists cancelled_by_courier_id uuid,
  add column if not exists cancelled_by_courier_at timestamptz,
  add column if not exists pending_since timestamptz,
  add column if not exists status_since timestamptz,
  add column if not exists stuck_flagged_at timestamptz,
  add column if not exists restitution_requested_at timestamptz,
  add column if not exists idempotency_key text,
  add column if not exists code_unlocks integer default 0 not null,
  add column if not exists speed text default 'standard' not null,
  add column if not exists dispatch_wave integer default 0 not null,
  add column if not exists dispatch_open boolean default false not null,
  add column if not exists restitution_confirmed_at timestamptz,
  add column if not exists restitution_closed_at timestamptz,
  add column if not exists restitution_closed_by uuid,
  add column if not exists release_count integer default 0 not null,
  add column if not exists pending_deadline_at timestamptz,
  add column if not exists pickup_confirmed_at timestamptz,
  add column if not exists dispatch_wave_at timestamptz,
  add column if not exists cancelled_at timestamptz;


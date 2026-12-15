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

-- delivery_offers (9 colonnes)
alter table if exists public.delivery_offers
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists delivery_id uuid,
  add column if not exists courier_id uuid,
  add column if not exists wave integer,
  add column if not exists status text default 'offered' not null,
  add column if not exists distance_km double precision,
  add column if not exists offered_at timestamptz default now() not null,
  add column if not exists expires_at timestamptz,
  add column if not exists responded_at timestamptz;

-- payment_activations (9 colonnes)
alter table if exists public.payment_activations
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists courier_id uuid,
  add column if not exists payment_ref text,
  add column if not exists days integer,
  add column if not exists amount integer default 2000 not null,
  add column if not exists source text default 'saspay' not null,
  add column if not exists ends_at timestamptz,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists deferred_days integer default 0 not null;

-- profiles (7 colonnes)
alter table if exists public.profiles
  add column if not exists id uuid,
  add column if not exists phone text,
  add column if not exists name text,
  add column if not exists role app_role default 'client' not null,
  add column if not exists is_admin boolean default false not null,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists recovery_email text;

-- promo_attempts (4 colonnes)
alter table if exists public.promo_attempts
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists courier_id uuid,
  add column if not exists success boolean default false not null,
  add column if not exists attempted_at timestamptz default now() not null;

-- promo_codes (9 colonnes)
alter table if exists public.promo_codes
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists code text,
  add column if not exists days integer,
  add column if not exists max_uses integer,
  add column if not exists uses_count integer default 0 not null,
  add column if not exists active boolean default true not null,
  add column if not exists expires_at timestamptz,
  add column if not exists created_by uuid,
  add column if not exists created_at timestamptz default now() not null;

-- promo_redemptions (5 colonnes)
alter table if exists public.promo_redemptions
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists promo_code_id uuid,
  add column if not exists courier_id uuid,
  add column if not exists days_added integer,
  add column if not exists created_at timestamptz default now() not null;

-- ratings (7 colonnes)
alter table if exists public.ratings
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists delivery_id uuid,
  add column if not exists courier_id uuid,
  add column if not exists client_id uuid,
  add column if not exists stars integer,
  add column if not exists comment text default '' not null,
  add column if not exists created_at timestamptz default now() not null;

-- referrals (7 colonnes)
alter table if exists public.referrals
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists referrer_courier_id uuid,
  add column if not exists referred_courier_id uuid,
  add column if not exists referral_code_used text,
  add column if not exists bonus_applied boolean default false not null,
  add column if not exists bonus_applied_at timestamptz,
  add column if not exists created_at timestamptz default now() not null;

-- register_attempts (4 colonnes)
alter table if exists public.register_attempts
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists kind text,
  add column if not exists key_hash text,
  add column if not exists attempted_at timestamptz default now() not null;

-- saspay_events (13 colonnes)
alter table if exists public.saspay_events
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists event text,
  add column if not exists transaction_id text,
  add column if not exists transaction_reference text,
  add column if not exists session_id text,
  add column if not exists courier_id uuid,
  add column if not exists amount numeric,
  add column if not exists currency text,
  add column if not exists network text,
  add column if not exists outcome text default 'received' not null,
  add column if not exists raw jsonb,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists updated_at timestamptz default now() not null;

-- saspay_events_processed (7 colonnes)
alter table if exists public.saspay_events_processed
  add column if not exists event_id text,
  add column if not exists event text default '' not null,
  add column if not exists transaction_reference text,
  add column if not exists outcome text default 'processing' not null,
  add column if not exists claimed_at timestamptz default now() not null,
  add column if not exists processed_at timestamptz,
  add column if not exists updated_at timestamptz default now() not null;

-- saspay_refunds (6 colonnes)
alter table if exists public.saspay_refunds
  add column if not exists refund_key text,
  add column if not exists session_id text,
  add column if not exists courier_id uuid,
  add column if not exists days_removed integer,
  add column if not exists deactivated boolean default false not null,
  add column if not exists created_at timestamptz default now() not null;

-- saspay_sessions (15 colonnes)
alter table if exists public.saspay_sessions
  add column if not exists session_id text,
  add column if not exists courier_id uuid,
  add column if not exists amount numeric default 2000 not null,
  add column if not exists currency text default 'XOF' not null,
  add column if not exists status text default 'pending' not null,
  add column if not exists transaction_id text,
  add column if not exists transaction_reference text,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists updated_at timestamptz default now() not null,
  add column if not exists paid_at timestamptz,
  add column if not exists checkout_url text,
  add column if not exists terminal_status text,
  add column if not exists terminal_verified_at timestamptz,
  add column if not exists terminal_source text,
  add column if not exists reconcile_checked_at timestamptz;

-- saved_addresses (7 colonnes)
alter table if exists public.saved_addresses
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists client_id uuid,
  add column if not exists label text,
  add column if not exists address_text text,
  add column if not exists lat double precision,
  add column if not exists lng double precision,
  add column if not exists created_at timestamptz default now() not null;

-- schema_migrations (3 colonnes)
alter table if exists public.schema_migrations
  add column if not exists name text,
  add column if not exists rank integer,
  add column if not exists applied_at timestamptz default now() not null;

-- soutra_function_throttle (3 colonnes)
alter table if exists public.soutra_function_throttle
  add column if not exists function_name text,
  add column if not exists actor_id uuid,
  add column if not exists last_run_at timestamptz default now() not null;

-- soutra_migrations_applied (2 colonnes)
alter table if exists public.soutra_migrations_applied
  add column if not exists name text,
  add column if not exists applied_at timestamptz default now() not null;

-- subscriptions (13 colonnes)
alter table if exists public.subscriptions
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists courier_id uuid,
  add column if not exists amount integer default 2000 not null,
  add column if not exists status subscription_status default 'inactif' not null,
  add column if not exists starts_at timestamptz,
  add column if not exists ends_at timestamptz,
  add column if not exists payment_method payment_method,
  add column if not exists requested_at timestamptz,
  add column if not exists validated_at timestamptz,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists frozen_since timestamptz,
  add column if not exists suspension_frozen_since timestamptz,
  add column if not exists deferred_days integer default 0 not null;

-- support_reports (7 colonnes)
alter table if exists public.support_reports
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists reporter_id uuid,
  add column if not exists delivery_id uuid,
  add column if not exists category text default 'autre' not null,
  add column if not exists message text,
  add column if not exists status text default 'nouveau' not null,
  add column if not exists created_at timestamptz default now() not null;

-- ═══ §2. Privilèges SELECT par colonne (réparation type rang 11) ══════════
-- Une colonne restaurée au §1 naît sans grant SELECT colonne pour
-- authenticated sur ces 4 tables (le SELECT y est accordé colonne par
-- colonne depuis les rangs 6/11) : sans ce paragraphe, l'app lirait
-- « permission denied » sur la colonne restaurée. Même logique
-- dynamique qu'au rang 11 : tout est re-granté sauf les sensibles,
-- qui restent illisibles en direct (code, jeton, téléphones, pièces).
do $$
declare
  t record;
  cols text;
begin
  for t in
    select * from (values
      ('deliveries', array['confirmation_code', 'tracking_token', 'recipient_phone']),
      ('couriers',   array['photo_url', 'id_card_url', 'id_card_back_url']),
      ('profiles',   array['phone', 'recovery_email']),
      ('subscriptions', array[]::text[])
    ) as v(tbl, sensitive)
  loop
    if to_regclass('public.' || t.tbl) is null then
      continue;
    end if;
    select string_agg(quote_ident(column_name), ', ' order by ordinal_position)
      into cols
      from information_schema.columns
     where table_schema = 'public'
       and table_name = t.tbl
       and not (column_name = any (t.sensitive));
    execute format('revoke select on table public.%I from authenticated', t.tbl);
    execute format('grant select (%s) on table public.%I to authenticated', cols, t.tbl);
    execute format('revoke all on table public.%I from public, anon', t.tbl);
  end loop;
end;
$$;

-- ═══ §3. Réaffirmations rang 15 (contrat, comme aux rangs 17 et 18) ═══════
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
revoke all on function public.soutra_courier_can_take_delivery_internal(
  uuid, uuid) from public, anon, authenticated;

-- Rafraîchir le cache schéma PostgREST (colonnes restaurées).
notify pgrst, 'reload schema';

-- ═══ Enregistrement du rang 19 (toute fin, après succès de tout) ══════════
insert into public.schema_migrations (name, rank)
values ('migration_rang19_2026-12-15.sql', 19)
on conflict (name) do update set rank = excluded.rank;

-- ═══ §4. Contrôles finaux (à lire après application) ═══════════════════════
-- Attendu : rang_19_enregistre = true, cancelled_at_presente = true,
-- colonnes_manquantes_restantes = 0 (sur les 248 colonnes attendues,
-- cancelled_at incluse ; > 0 = table absente ou colonne non restaurée,
-- à traiter avant de déclarer la commande client réparée),
-- cancelled_at_lisible_authenticated = true, et les trois sensibles
-- toujours à false.
select
  exists (select 1 from public.schema_migrations
           where name = 'migration_rang19_2026-12-15.sql'
             and rank = 19) as rang_19_enregistre,
  exists (select 1 from information_schema.columns
           where table_schema = 'public'
             and table_name = 'deliveries'
             and column_name = 'cancelled_at'
             and data_type = 'timestamp with time zone')
    as cancelled_at_presente,
  (select count(*)
     from (values
      ('ai_verification_claims','id'), ('ai_verification_claims','courier_id'), ('ai_verification_claims','dossier_hash'), ('ai_verification_claims','outcome'),
      ('ai_verification_claims','release_reason'), ('ai_verification_claims','claimed_at'), ('ai_verification_claims','expires_at'), ('ai_verification_claims','completed_at'),
      ('business_requests','id'), ('business_requests','profile_id'), ('business_requests','company_name'), ('business_requests','phone'),
      ('business_requests','estimated_volume'), ('business_requests','message'), ('business_requests','status'), ('business_requests','created_at'),
      ('courier_positions','courier_id'), ('courier_positions','lat'), ('courier_positions','lng'), ('courier_positions','updated_at'),
      ('courier_refused_dossiers','id'), ('courier_refused_dossiers','courier_id'), ('courier_refused_dossiers','dossier_hash'), ('courier_refused_dossiers','plate_normalized'),
      ('courier_refused_dossiers','name_normalized'), ('courier_refused_dossiers','refused_at'), ('courier_refused_dossiers','refused_by'), ('courier_refused_dossiers','lifted_at'),
      ('courier_refused_dossiers','lifted_by'), ('courier_verifications','id'), ('courier_verifications','courier_id'), ('courier_verifications','method'),
      ('courier_verifications','decision'), ('courier_verifications','score'), ('courier_verifications','reasons'), ('courier_verifications','details'),
      ('courier_verifications','created_at'), ('courier_verifications','dossier_hash'), ('courier_verifications','claim_id'), ('couriers','id'),
      ('couriers','plate'), ('couriers','city'), ('couriers','zone'), ('couriers','photo_url'),
      ('couriers','id_card_url'), ('couriers','verified'), ('couriers','online'), ('couriers','rating_avg'),
      ('couriers','rating_count'), ('couriers','created_at'), ('couriers','referral_code'), ('couriers','cancellations_count'),
      ('couriers','suspended'), ('couriers','last_seen_at'), ('couriers','verification_refused_at'), ('couriers','verification_status'),
      ('couriers','verification_method'), ('couriers','verification_score'), ('couriers','verification_checked_at'), ('couriers','id_card_back_url'),
      ('couriers','suspended_at'), ('couriers','dossier_hash'), ('couriers','refused_dossier_hash'), ('deliveries','id'),
      ('deliveries','client_id'), ('deliveries','courier_id'), ('deliveries','city'), ('deliveries','pickup_label'),
      ('deliveries','pickup_lat'), ('deliveries','pickup_lng'), ('deliveries','dropoff_label'), ('deliveries','dropoff_lat'),
      ('deliveries','dropoff_lng'), ('deliveries','parcel_description'), ('deliveries','price'), ('deliveries','recipient_name'),
      ('deliveries','recipient_phone'), ('deliveries','confirmation_code'), ('deliveries','restitution_reason'), ('deliveries','status'),
      ('deliveries','created_at'), ('deliveries','accepted_at'), ('deliveries','picked_up_at'), ('deliveries','delivered_at'),
      ('deliveries','code_attempts'), ('deliveries','code_help_requested_at'), ('deliveries','delivery_proof_url'), ('deliveries','client_confirmed'),
      ('deliveries','closed_by_admin'), ('deliveries','admin_close_reason'), ('deliveries','tracking_token'), ('deliveries','priority'),
      ('deliveries','cancelled_by_courier_id'), ('deliveries','cancelled_by_courier_at'), ('deliveries','pending_since'), ('deliveries','status_since'),
      ('deliveries','stuck_flagged_at'), ('deliveries','restitution_requested_at'), ('deliveries','idempotency_key'), ('deliveries','code_unlocks'),
      ('deliveries','speed'), ('deliveries','dispatch_wave'), ('deliveries','dispatch_open'), ('deliveries','restitution_confirmed_at'),
      ('deliveries','restitution_closed_at'), ('deliveries','restitution_closed_by'), ('deliveries','release_count'), ('deliveries','pending_deadline_at'),
      ('deliveries','pickup_confirmed_at'), ('deliveries','dispatch_wave_at'), ('deliveries','cancelled_at'), ('delivery_offers','id'),
      ('delivery_offers','delivery_id'), ('delivery_offers','courier_id'), ('delivery_offers','wave'), ('delivery_offers','status'),
      ('delivery_offers','distance_km'), ('delivery_offers','offered_at'), ('delivery_offers','expires_at'), ('delivery_offers','responded_at'),
      ('payment_activations','id'), ('payment_activations','courier_id'), ('payment_activations','payment_ref'), ('payment_activations','days'),
      ('payment_activations','amount'), ('payment_activations','source'), ('payment_activations','ends_at'), ('payment_activations','created_at'),
      ('payment_activations','deferred_days'), ('profiles','id'), ('profiles','phone'), ('profiles','name'),
      ('profiles','role'), ('profiles','is_admin'), ('profiles','created_at'), ('profiles','recovery_email'),
      ('promo_attempts','id'), ('promo_attempts','courier_id'), ('promo_attempts','success'), ('promo_attempts','attempted_at'),
      ('promo_codes','id'), ('promo_codes','code'), ('promo_codes','days'), ('promo_codes','max_uses'),
      ('promo_codes','uses_count'), ('promo_codes','active'), ('promo_codes','expires_at'), ('promo_codes','created_by'),
      ('promo_codes','created_at'), ('promo_redemptions','id'), ('promo_redemptions','promo_code_id'), ('promo_redemptions','courier_id'),
      ('promo_redemptions','days_added'), ('promo_redemptions','created_at'), ('ratings','id'), ('ratings','delivery_id'),
      ('ratings','courier_id'), ('ratings','client_id'), ('ratings','stars'), ('ratings','comment'),
      ('ratings','created_at'), ('referrals','id'), ('referrals','referrer_courier_id'), ('referrals','referred_courier_id'),
      ('referrals','referral_code_used'), ('referrals','bonus_applied'), ('referrals','bonus_applied_at'), ('referrals','created_at'),
      ('register_attempts','id'), ('register_attempts','kind'), ('register_attempts','key_hash'), ('register_attempts','attempted_at'),
      ('saspay_events','id'), ('saspay_events','event'), ('saspay_events','transaction_id'), ('saspay_events','transaction_reference'),
      ('saspay_events','session_id'), ('saspay_events','courier_id'), ('saspay_events','amount'), ('saspay_events','currency'),
      ('saspay_events','network'), ('saspay_events','outcome'), ('saspay_events','raw'), ('saspay_events','created_at'),
      ('saspay_events','updated_at'), ('saspay_events_processed','event_id'), ('saspay_events_processed','event'), ('saspay_events_processed','transaction_reference'),
      ('saspay_events_processed','outcome'), ('saspay_events_processed','claimed_at'), ('saspay_events_processed','processed_at'), ('saspay_events_processed','updated_at'),
      ('saspay_refunds','refund_key'), ('saspay_refunds','session_id'), ('saspay_refunds','courier_id'), ('saspay_refunds','days_removed'),
      ('saspay_refunds','deactivated'), ('saspay_refunds','created_at'), ('saspay_sessions','session_id'), ('saspay_sessions','courier_id'),
      ('saspay_sessions','amount'), ('saspay_sessions','currency'), ('saspay_sessions','status'), ('saspay_sessions','transaction_id'),
      ('saspay_sessions','transaction_reference'), ('saspay_sessions','created_at'), ('saspay_sessions','updated_at'), ('saspay_sessions','paid_at'),
      ('saspay_sessions','checkout_url'), ('saspay_sessions','terminal_status'), ('saspay_sessions','terminal_verified_at'), ('saspay_sessions','terminal_source'),
      ('saspay_sessions','reconcile_checked_at'), ('saved_addresses','id'), ('saved_addresses','client_id'), ('saved_addresses','label'),
      ('saved_addresses','address_text'), ('saved_addresses','lat'), ('saved_addresses','lng'), ('saved_addresses','created_at'),
      ('schema_migrations','name'), ('schema_migrations','rank'), ('schema_migrations','applied_at'), ('soutra_function_throttle','function_name'),
      ('soutra_function_throttle','actor_id'), ('soutra_function_throttle','last_run_at'), ('soutra_migrations_applied','name'), ('soutra_migrations_applied','applied_at'),
      ('subscriptions','id'), ('subscriptions','courier_id'), ('subscriptions','amount'), ('subscriptions','status'),
      ('subscriptions','starts_at'), ('subscriptions','ends_at'), ('subscriptions','payment_method'), ('subscriptions','requested_at'),
      ('subscriptions','validated_at'), ('subscriptions','created_at'), ('subscriptions','frozen_since'), ('subscriptions','suspension_frozen_since'),
      ('subscriptions','deferred_days'), ('support_reports','id'), ('support_reports','reporter_id'), ('support_reports','delivery_id'),
      ('support_reports','category'), ('support_reports','message'), ('support_reports','status'), ('support_reports','created_at')
     ) as expected(tbl, col)
    where not exists (
      select 1 from information_schema.columns c
       where c.table_schema = 'public'
         and c.table_name = expected.tbl
         and c.column_name = expected.col))
    as colonnes_manquantes_restantes,
  has_column_privilege('authenticated', 'public.deliveries',
    'cancelled_at', 'select') as cancelled_at_lisible_authenticated,
  has_column_privilege('authenticated', 'public.deliveries',
    'confirmation_code', 'select') as code_lisible_direct,
  has_column_privilege('authenticated', 'public.deliveries',
    'recipient_phone', 'select') as tel_destinataire_lisible_direct,
  has_column_privilege('authenticated', 'public.couriers',
    'photo_url', 'select') as photo_lisible_direct;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin rang 19. Aucune republication d'app, aucun redéploiement d'Edge
-- Function. Après application : lire les contrôles finaux
-- (colonnes_manquantes_restantes = 0), puis créer une vraie demande
-- client depuis l'app — c'est elle qui prouve que le trigger de
-- production qui cite cancelled_at ne bloque plus l'insertion.
-- ═══════════════════════════════════════════════════════════════════════════

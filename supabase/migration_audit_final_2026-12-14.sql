-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration rang 14 : audit final (14 déc. 2026)
-- ═══════════════════════════════════════════════════════════════════════════
-- Applicable UNIQUEMENT après la chaîne canonique 1 → 13
-- (migration_corrections_finales_2026-12-14.sql en dernier). Voir
-- supabase/ORDRE_MIGRATIONS.md. Idempotente : réapplicable telle quelle
-- tant qu'aucun rang supérieur n'est enregistré (déploiement en chunks
-- interrompu = réappliquer CE fichier depuis le début, jamais un ancien).
-- Le rang 14 n'est enregistré qu'en TOUTE FIN de fichier, après vérification
-- des prérequis (§0) et succès de toutes les sections : un déploiement
-- interrompu ne laisse jamais un rang 14 mensonger dans le registre.
--
-- Règles de Marc réaffirmées par ce fichier :
--   • Validation IA automatique, sans bouton (claim avant Gemini).
--   • Paiement 100 % automatique, aucune validation manuelle
--     d'abonnement : seul un paiement SasPay prouvé active.
--   • Code de confirmation à 6 chiffres, généré par le serveur.
--   • Refus admin NON contournable : seule l'administration peut le
--     lever (voir §5 — pas d'empreinte perceptuelle fiable en SQL/Edge
--     sans décodeur d'image, donc blocage admin explicite et honnête
--     plutôt qu'un contournement par recompression / changement de pixel
--     / format de plaque).
--   • Aucun jour payé perdu : plafond d'affichage now + 400 jours, mais
--     l'excédent part en crédit différé explicite (deferred_days),
--     jamais raccourci, jamais effacé (voir §4).
--   • Messages vrais : « recent_payment » seulement après activation
--     confirmée, badge = identité seulement (la plaque est déclarée,
--     non photographiée, donc NON vérifiée — format plausible seulement).
--
-- ─── CONTRAT RPC / EDGE (nouveautés et changements) ────────────────────────
--   get_my_subscription_state() -> jsonb   [authenticated, soi uniquement]
--     SOURCE UNIQUE de l'état d'abonnement pour l'app :
--     {found, courier_id, status, usable, ends_at, effective_ends_at,
--      deferred_days, frozen_since, suspension_frozen_since, frozen,
--      freeze_reason ('validation'|'suspension'|null), days_remaining,
--      verified, suspended, online}. Applique le crédit différé et
--     répare le statut (dégel => 'actif' si applicable) avant de répondre.
--   admin_verify_courier(p_courier uuid, p_verified boolean,
--       p_seen_dossier_hash text default null) -> text
--     'ok' | 'not_admin' | 'not_found' | 'incomplete_dossier'
--          | 'dossier_changed'
--     Verrou FOR UPDATE ; si p_seen_dossier_hash est fourni (empreinte
--     lue via get_courier_documents au moment où l'admin a VU le dossier)
--     et diffère de l'empreinte actuelle, refus 'dossier_changed' :
--     l'admin ne valide/refuse jamais un dossier qu'il n'a pas vu.
--     L'ancienne signature 2 arguments est supprimée ; l'appel avec les
--     2 arguments nommés reste valide (3e paramètre par défaut).
--   ai_claim_verification : nouvelle raison de refus
--     'admin_refused_admin_only' (refus admin non levé, quel que soit le
--     nouveau dossier). ai_record_verification : signature 5 arguments
--     SUPPRIMÉE, seule la signature 7 arguments avec claim existe.
--   saspay_mark_session_paid : montant événement = montant session =
--     2 000 F EXACTEMENT, devise session = devise événement = XOF,
--     référence obligatoire ; la preuve (amount/currency de la session)
--     n'est jamais écrasée. Sessions 'expired'/'cancelled' acceptées si
--     le paiement signé est prouvé ; 'refunded'/'chargeback'/'reversed'
--     refusées ('session_refunded_no_activation'), 'creating'/'failed'
--     refusées ('session_not_payable').
--   saspay_claim_checkout(p_courier uuid) -> jsonb        [service_role]
--     {claimed:true, lock_id} | {claimed:false,
--      reason:'creating_in_progress'|'pending_exists', session_id}
--     Verrou « creating » atomique (index unique partiel + RPC).
--   saspay_release_checkout_claim(p_lock_id text) -> boolean [service_role]
--   saspay_mark_session_terminal(p_session_id text,
--       p_saspay_status text, p_source text) -> jsonb     [service_role]
--     Seule voie pour marquer une session failed/expired/cancelled/
--     not_found : exige le statut terminal VÉRIFIÉ chez SasPay et laisse
--     une trace durable (terminal_status/terminal_verified_at/source).
--   saspay_expire_stale_pending : DÉPRÉCIÉE, ne fait plus rien (retourne
--     0). On n'expire JAMAIS une session payable sans statut terminal
--     SasPay vérifié. cleanup_saspay_sessions ne supprime plus que les
--     verrous 'creating' périmés ; sessions terminales conservées.
--   register_rate_limit_hit(p_ip text, p_phone text) -> jsonb
--     [service_role] {allowed:boolean, reason:'ip'|'phone'|null}
--     Rate-limit inscription DURABLE en base (30/h/IP, 5/h/numéro),
--     à appeler APRÈS validation syntaxique complète.
--   redeem_promo_code : codes de 8 caractères minimum à la création ;
--     retours 'ok' | 'invalid' | 'already_used' | 'suspended'
--     | 'not_courier' | 'rate_limited'.
--   submit_courier_dossier / update_courier_profile : retour
--     'admin_refused' si un refus admin non levé bloque le dossier
--     (le dossier est enregistré, l'IA ne le re-contrôlera pas).
--
-- ─── ORDRE DES VERROUS (anti-deadlock) ─────────────────────────────────────
-- Ordre canonique quand plusieurs lignes sont verrouillées :
--   1. saspay_sessions (paiement uniquement)
--   2. couriers
--   3. subscriptions
--   4. deliveries, puis delivery_offers
-- Les chemins dossier/IA/admin suivent couriers -> subscriptions ;
-- l'acceptation verrouille couriers AVANT deliveries (comme la
-- suspension). Reste un risque résiduel connu : le dispatch tient une
-- ligne deliveries (SKIP LOCKED) et insère des offres (clé étrangère
-- vers couriers) pendant qu'une acceptation tient couriers et attend
-- deliveries. PostgreSQL détecte le deadlock et annule UNE des deux
-- transactions (SQLSTATE 40P01) : l'appelant (app/Edge) doit réessayer
-- une fois — aucune donnée n'est corrompue, les deux opérations sont
-- idempotentes à la réémission. Ne jamais réessayer en boucle serrée.
--
-- ─── PRIX ──────────────────────────────────────────────────────────────────
-- soutra_price_floor réaffirmée en ×1,0 : standard 10 km = 1 500 F
-- (600 + 90×10), urgent 10 km = 2 250 F, minimums 800 / 1 200 F.
-- Si la production affiche 1 750 F à 10 km, c'est l'ancienne fonction
-- (facteur majorant) encore en place : cette migration la remplace et
-- le SELECT de contrôle final doit afficher 1500 / 2250 / 800 / 1200.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══ §0. Prérequis : vérifier AVANT tout, enregistrer le rang 14 à la fin ═
do $$
declare
  v_max_rank integer;
  v_missing text;
begin
  if to_regclass('public.schema_migrations') is null then
    raise exception
      'Prérequis rang 14 absent : registre public.schema_migrations introuvable. Appliquer la chaîne 1 à 13 (voir supabase/ORDRE_MIGRATIONS.md, procédure de réparation du registre) avant ce fichier.';
  end if;
  select coalesce(max(rank), 0) into v_max_rank
    from public.schema_migrations;
  if v_max_rank > 14 then
    raise exception
      'Migration migration_audit_final_2026-12-14.sql (rang 14) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
      v_max_rank;
  end if;
  -- Les 13 rangs précédents doivent être enregistrés sous leur nom exact.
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
      ('migration_corrections_finales_2026-12-14.sql', 13)
    ) as expected(name, rank)
   where not exists (
     select 1 from public.schema_migrations m
      where m.name = expected.name and m.rank >= expected.rank);
  if v_missing is not null then
    raise exception
      'Prérequis rang 14 incomplets : migrations non enregistrées (%) — appliquer la chaîne 1 à 13 dans l''ordre, ou suivre la procédure de réparation du registre dans supabase/ORDRE_MIGRATIONS.md. Rang 14 NON enregistré.',
      v_missing;
  end if;
  if exists (select 1 from public.schema_migrations
              where rank = 14
                and name <> 'migration_audit_final_2026-12-14.sql') then
    raise exception
      'Registre incohérent : un autre fichier occupe déjà le rang 14. Voir la procédure de réparation dans supabase/ORDRE_MIGRATIONS.md.';
  end if;
  -- Objets indispensables des rangs précédents (le registre seul ne suffit
  -- pas : un registre réparé à la main sans les objets doit échouer ici).
  if to_regclass('public.saspay_sessions') is null
     or to_regclass('public.couriers') is null
     or to_regclass('public.subscriptions') is null
     or to_regclass('public.deliveries') is null
     or to_regclass('public.delivery_offers') is null
     or to_regclass('public.courier_verifications') is null
     or to_regclass('public.payment_activations') is null
     or not exists (select 1 from information_schema.columns
                     where table_schema = 'public'
                       and table_name = 'couriers'
                       and column_name = 'id_card_back_url')
     or not exists (select 1 from information_schema.columns
                     where table_schema = 'public'
                       and table_name = 'subscriptions'
                       and column_name = 'suspension_frozen_since')
     or to_regprocedure('public.ai_claim_verification(uuid)') is null
     or to_regprocedure('public.saspay_mark_session_paid(text,text,numeric,text)') is null
     or not exists (select 1 from pg_enum e
                      join pg_type t on t.oid = e.enumtypid
                     where t.typname = 'delivery_status'
                       and e.enumlabel = 'a_restituer')
     or not exists (select 1 from pg_enum e
                      join pg_type t on t.oid = e.enumtypid
                     where t.typname = 'payment_method'
                       and e.enumlabel = 'saspay') then
    raise exception
      'Prérequis rang 14 incomplets : objets des migrations 1 à 13 absents (tables/colonnes/RPC/enums). Appliquer la chaîne complète dans l''ordre. Rang 14 NON enregistré.';
  end if;
end;
$$;

create extension if not exists "pgcrypto";
select set_config('soutra.trusted', 'true', false);

-- Enum payment_method aligné sur les réseaux réellement proposés
-- (MTN Money en plus de Wave / Orange Money / SasPay). Valeur ajoutée
-- ici, volontairement NON utilisée dans ce fichier : une valeur d'enum
-- fraîchement ajoutée n'est utilisable qu'après commit de la transaction.
alter type public.payment_method add value if not exists 'mtn_money';

-- ═══ §1. Normalisations canoniques (ville, plaque, nom) + prix ════════════

-- Retire les accents courants (français) sans extension unaccent.
create or replace function public.soutra_strip_accents(p_text text)
returns text
language sql immutable set search_path = public
as $$
  select translate(coalesce(p_text, ''),
    'àáâãäåçèéêëìíîïñòóôõöùúûüýÿæœÀÁÂÃÄÅÇÈÉÊËÌÍÎÏÑÒÓÔÕÖÙÚÛÜÝÆŒ',
    'aaaaaaceeeeiiiinooooouuuuyyaeoeAAAAAACEEEEIIIINOOOOOUUUUYAEOE');
$$;
revoke all on function public.soutra_strip_accents(text)
  from public, anon, authenticated;
grant execute on function public.soutra_strip_accents(text) to service_role;

-- Clé de comparaison d'une ville : minuscules, sans accents, ponctuation
-- et espaces multiples neutralisés. « Bouaké », « BOUAKE », « bouake »
-- donnent la même clé.
create or replace function public.soutra_normalize_city(p_city text)
returns text
language sql immutable set search_path = public
as $$
  select nullif(trim(regexp_replace(
           regexp_replace(
             lower(public.soutra_strip_accents(coalesce(p_city, ''))),
             '[^a-z0-9]+', ' ', 'g'),
           '\s+', ' ', 'g')), '');
$$;
revoke all on function public.soutra_normalize_city(text)
  from public, anon;
grant execute on function public.soutra_normalize_city(text)
  to authenticated, service_role;

-- Forme canonique STOCKÉE d'une ville : connue => orthographe officielle,
-- sinon titre propre dérivé de la clé. L'écriture passe toujours par ici
-- (triggers §6 + RPC dossier), la comparaison par soutra_normalize_city.
create or replace function public.soutra_canonical_city(p_city text)
returns text
language sql immutable set search_path = public
as $$
  select case public.soutra_normalize_city(p_city)
    when 'abidjan' then 'Abidjan'
    when 'bouake' then 'Bouaké'
    when 'yamoussoukro' then 'Yamoussoukro'
    when 'san pedro' then 'San-Pédro'
    when 'korhogo' then 'Korhogo'
    when 'daloa' then 'Daloa'
    when 'man' then 'Man'
    when 'gagnoa' then 'Gagnoa'
    when 'abengourou' then 'Abengourou'
    when 'divo' then 'Divo'
    when 'grand bassam' then 'Grand-Bassam'
    when 'bingerville' then 'Bingerville'
    when 'anyama' then 'Anyama'
    when 'songon' then 'Songon'
    when 'dabou' then 'Dabou'
    when 'tiassale' then 'Tiassalé'
    when 'agnibilekrou' then 'Agnibilékrou'
    when 'bondoukou' then 'Bondoukou'
    when 'odienne' then 'Odienné'
    when 'ferkessedougou' then 'Ferkessédougou'
    when 'seguela' then 'Séguéla'
    when 'toumodi' then 'Toumodi'
    when 'issia' then 'Issia'
    when 'soubre' then 'Soubré'
    when 'sassandra' then 'Sassandra'
    when 'boundiali' then 'Boundiali'
    when 'katiola' then 'Katiola'
    when 'dabakala' then 'Dabakala'
    when 'bouna' then 'Bouna'
    when 'adzope' then 'Adzopé'
    when 'akoue' then 'Akoué'
    else nullif(initcap(coalesce(public.soutra_normalize_city(p_city), '')), '')
  end;
$$;
revoke all on function public.soutra_canonical_city(text)
  from public, anon;
grant execute on function public.soutra_canonical_city(text)
  to authenticated, service_role;

-- Plaque normalisée : majuscules alphanumériques seulement.
-- « 1234 AB 01 », « 1234-ab-01 », « 1234AB01 » = même plaque. Un simple
-- changement de format n'est donc ni un nouveau dossier, ni un
-- contournement de refus, ni une revalidation.
create or replace function public.soutra_normalize_plate(p_plate text)
returns text
language sql immutable set search_path = public
as $$
  select nullif(regexp_replace(upper(coalesce(p_plate, '')),
                               '[^A-Z0-9]', '', 'g'), '');
$$;
revoke all on function public.soutra_normalize_plate(text)
  from public, anon;
grant execute on function public.soutra_normalize_plate(text)
  to authenticated, service_role;

-- Nom normalisé : sans accents, majuscules, mots triés (ordre
-- nom/prénom indifférent), ponctuation ignorée.
create or replace function public.soutra_normalize_name(p_name text)
returns text
language sql immutable set search_path = public
as $$
  select nullif((
    select string_agg(token, ' ' order by token)
      from unnest(regexp_split_to_array(
             trim(regexp_replace(
               upper(public.soutra_strip_accents(coalesce(p_name, ''))),
               '[^A-Z0-9]+', ' ', 'g')), '\s+')) as token
     where token <> ''
  ), '');
$$;
revoke all on function public.soutra_normalize_name(text)
  from public, anon, authenticated;
grant execute on function public.soutra_normalize_name(text)
  to service_role;

-- Plancher prix réaffirmé ×1,0 (voir en-tête) : affiché = stocké.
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

-- ═══ §2. Colonnes et tables nouvelles ═════════════════════════════════════

-- Crédit différé : jours payés au-delà du plafond d'affichage
-- now + 400 jours. Jamais perdus : convertis en ends_at au fil du temps
-- (soutra_apply_deferred_credit) et visibles dans l'état d'abonnement.
alter table public.subscriptions
  add column if not exists deferred_days integer not null default 0;
do $$ begin
  alter table public.subscriptions
    add constraint subscriptions_deferred_days_chk
    check (deferred_days >= 0);
exception when duplicate_object then null; end $$;

alter table public.payment_activations
  add column if not exists deferred_days integer not null default 0;

-- Trace durable des sessions terminales SasPay : statut terminal
-- VÉRIFIÉ chez SasPay, quand, et par quelle voie. Conservée même si la
-- session est ensuite payée (paiement signé prouvé après expiration).
alter table public.saspay_sessions
  add column if not exists terminal_status text,
  add column if not exists terminal_verified_at timestamptz,
  add column if not exists terminal_source text;

-- Historique des dossiers refusés par l'admin. Un refus non levé
-- (lifted_at null) bloque TOUT re-contrôle IA, quel que soit le nouveau
-- dossier : recompression, pixel modifié, format de plaque ou nom
-- retouché ne contournent rien. Seule une validation admin lève.
create table if not exists public.courier_refused_dossiers (
  id               uuid primary key default gen_random_uuid(),
  courier_id       uuid not null references public.couriers (id)
                     on delete cascade,
  dossier_hash     text,
  plate_normalized text,
  name_normalized  text,
  refused_at       timestamptz not null default now(),
  refused_by       uuid references public.profiles (id) on delete set null,
  lifted_at        timestamptz,
  lifted_by        uuid references public.profiles (id) on delete set null
);
create index if not exists idx_refused_dossiers_courier
  on public.courier_refused_dossiers (courier_id, refused_at desc);
create unique index if not exists idx_refused_dossiers_unlifted_hash
  on public.courier_refused_dossiers (courier_id, dossier_hash)
  where lifted_at is null and dossier_hash is not null;
alter table public.courier_refused_dossiers enable row level security;
revoke all on table public.courier_refused_dossiers
  from public, anon, authenticated;
grant select, insert, update, delete
  on public.courier_refused_dossiers to service_role;

-- Rate-limit inscription durable (register-user). Clés hachées :
-- ni IP ni numéro en clair dans cette table.
create table if not exists public.register_attempts (
  id           uuid primary key default gen_random_uuid(),
  kind         text not null check (kind in ('ip', 'phone')),
  key_hash     text not null,
  attempted_at timestamptz not null default now()
);
create index if not exists idx_register_attempts_key
  on public.register_attempts (kind, key_hash, attempted_at desc);
alter table public.register_attempts enable row level security;
revoke all on table public.register_attempts
  from public, anon, authenticated;
grant select, insert, update, delete
  on public.register_attempts to service_role;

-- Verrou checkout « creating » atomique : au plus UN par livreur.
-- Les verrous doublons éventuels sont nettoyés (on garde le plus récent :
-- ce sont des verrous éphémères de 2 minutes, pas des sessions payables).
delete from public.saspay_sessions s
 where s.status = 'creating'
   and exists (select 1 from public.saspay_sessions s2
                where s2.courier_id = s.courier_id
                  and s2.status = 'creating'
                  and (s2.created_at > s.created_at
                       or (s2.created_at = s.created_at
                           and s2.session_id > s.session_id)));
create unique index if not exists idx_saspay_sessions_one_creating_per_courier
  on public.saspay_sessions (courier_id)
  where status = 'creating';
-- Rappel rang 13 (déjà posé, réaffirmé sans effet si présent) :
create unique index if not exists idx_saspay_sessions_one_pending_per_courier
  on public.saspay_sessions (courier_id)
  where status = 'pending';

-- Grants colonnes gel/différé : l'app doit pouvoir LIRE l'état réel
-- (la source unique reste get_my_subscription_state, §4).
grant select (frozen_since, suspension_frozen_since, deferred_days)
  on table public.subscriptions to authenticated;
revoke all on table public.subscriptions from public, anon;

-- ─── Empreinte dossier v2 : plaque et nom normalisés ──────────────────────
-- Les images restent hachées telles quelles (toute modification =
-- nouveau dossier pour l'anti-rejeu), mais un simple changement de
-- format de plaque ou d'accent/ordre du nom ne crée plus un « nouveau »
-- dossier. NB : les empreintes rang 13 ne correspondent plus ; un
-- dossier déjà contrôlé par l'IA peut être re-contrôlé une fois après
-- cette migration (quota 5/24 h toujours actif), sauf refus admin non
-- levé, qui bloque dans tous les cas via l'historique ci-dessus.
create or replace function public.soutra_dossier_hash(p_courier uuid)
returns text
language sql stable security definer set search_path = public
as $$
  select encode(sha256(convert_to(
           coalesce(c.photo_url, '') || '|' ||
           coalesce(c.id_card_url, '') || '|' ||
           coalesce(c.id_card_back_url, '') || '|' ||
           coalesce(public.soutra_normalize_plate(c.plate), '') || '|' ||
           coalesce(public.soutra_normalize_name(p.name), ''),
           'UTF8')), 'hex')
    from public.couriers c
    join public.profiles p on p.id = c.id
   where c.id = p_courier;
$$;
revoke all on function public.soutra_dossier_hash(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_dossier_hash(uuid) to service_role;

-- Un refus admin non levé bloque-t-il ce livreur ? (historique, ou état
-- legacy refuse/refused_at sans ligne d'historique)
create or replace function public.soutra_has_unlifted_refusal(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  -- Soi-même / admin / serveur uniquement (appelée aussi depuis le
  -- trigger protect_courier_columns en écriture directe du livreur).
  select (p_courier = auth.uid() or public.soutra_is_trusted())
     and (exists (
           select 1 from public.courier_refused_dossiers r
            where r.courier_id = p_courier and r.lifted_at is null)
      or exists (
           select 1 from public.couriers c
            where c.id = p_courier
              and (c.verification_status = 'refuse'
                   or c.verification_refused_at is not null)));
$$;
revoke all on function public.soutra_has_unlifted_refusal(uuid)
  from public, anon;
grant execute on function public.soutra_has_unlifted_refusal(uuid)
  to authenticated, service_role;

-- Backfill historique des refus (idempotent) :
-- (a) refus admin tracés dans courier_verifications, sans validation
--     (IA ou admin) postérieure qui les aurait levés avant ce rang ;
insert into public.courier_refused_dossiers
  (courier_id, dossier_hash, plate_normalized, name_normalized, refused_at)
select v.courier_id, v.dossier_hash,
       public.soutra_normalize_plate(c.plate),
       public.soutra_normalize_name(p.name),
       v.created_at
  from public.courier_verifications v
  join public.couriers c on c.id = v.courier_id
  join public.profiles p on p.id = v.courier_id
 where v.method = 'admin' and v.decision = 'refuse'
   and not exists (
     select 1 from public.courier_verifications v2
      where v2.courier_id = v.courier_id
        and v2.decision = 'valide'
        and v2.created_at > v.created_at)
   and not exists (
     select 1 from public.courier_refused_dossiers r
      where r.courier_id = v.courier_id
        and r.lifted_at is null
        and r.dossier_hash is not distinct from v.dossier_hash);
-- (b) état refusé actuel sans trace (dossier refusé avant les empreintes).
insert into public.courier_refused_dossiers
  (courier_id, dossier_hash, plate_normalized, name_normalized, refused_at)
select c.id, coalesce(c.refused_dossier_hash, c.dossier_hash),
       public.soutra_normalize_plate(c.plate),
       public.soutra_normalize_name(p.name),
       coalesce(c.verification_refused_at, now())
  from public.couriers c
  join public.profiles p on p.id = c.id
 where (c.verification_status = 'refuse'
        or c.verification_refused_at is not null)
   and not exists (
     select 1 from public.courier_refused_dossiers r
      where r.courier_id = c.id and r.lifted_at is null);

-- Backfill villes canoniques (écriture) : livreurs et demandes.
update public.couriers
   set city = public.soutra_canonical_city(city)
 where public.soutra_canonical_city(city) is not null
   and city is distinct from public.soutra_canonical_city(city);
update public.deliveries
   set city = public.soutra_canonical_city(city)
 where public.soutra_canonical_city(city) is not null
   and city is distinct from public.soutra_canonical_city(city);

-- Codes parrain dérivés de l'identifiant (prévisibles) : remplacés par
-- des codes aléatoires. Les anciens codes dérivés cessent de fonctionner,
-- c'est voulu (n'importe qui pouvait les calculer depuis l'id).
do $$
declare
  r record;
  v_try integer;
begin
  for r in
    select id from public.couriers
     where referral_code =
       'SOUTRA-' || upper(substr(replace(id::text, '-', ''), 1, 8))
  loop
    for v_try in 1..10 loop
      begin
        update public.couriers
           set referral_code = 'SOUTRA-' || upper(substr(
                 replace(gen_random_uuid()::text, '-', ''), 1, 10))
         where id = r.id;
        exit;
      exception when unique_violation then
        if v_try = 10 then raise; end if;
      end;
    end loop;
  end loop;
end;
$$;

-- ═══ §3. Helpers d'éligibilité : soi-même / admin / serveur uniquement ════
-- Un utilisateur authentifié ne peut plus interroger l'éligibilité, le
-- dossier ou la présence d'un AUTRE livreur. Les chemins internes de
-- confiance (dispatch, qui pose soutra.trusted) et service_role restent
-- autorisés ; l'admin aussi.

-- Appelant de confiance, version corrigée : NE PAS se fier à
-- current_user, qui vaut le propriétaire (postgres) dans toute fonction
-- SECURITY DEFINER — l'ancienne version rendait donc « de confiance »
-- n'importe quel appel passant par une RPC, y compris les helpers
-- d'éligibilité interrogés pour un autre livreur. La confiance repose
-- sur : le drapeau posé par nos RPC, le rôle JWT service_role, l'admin,
-- ou l'absence totale de JWT (SQL Editor / pg_cron, jamais PostgREST
-- qui pose toujours un rôle anon/authenticated/service_role).
create or replace function public.soutra_is_trusted()
returns boolean
language sql stable set search_path = public
as $$
  select coalesce(current_setting('soutra.trusted', true), '') = 'true'
      or coalesce(auth.role(), '') = 'service_role'
      or (auth.uid() is null and coalesce(auth.role(), '') = '')
      or public.is_admin();
$$;
revoke all on function public.soutra_is_trusted() from public, anon;
grant execute on function public.soutra_is_trusted()
  to authenticated, service_role;

create or replace function public.soutra_helper_allowed(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select p_courier is not null
     and (p_courier = auth.uid()
          or public.soutra_is_trusted());
$$;
revoke all on function public.soutra_helper_allowed(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_helper_allowed(uuid)
  to service_role;

create or replace function public.courier_dossier_complete(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and exists (
    select 1 from public.couriers c
    where c.id = p_courier
      and coalesce(trim(c.photo_url), '') <> ''
      and coalesce(trim(c.id_card_url), '') <> ''
      and coalesce(trim(c.id_card_back_url), '') <> ''
      and length(coalesce(public.soutra_normalize_plate(c.plate), '')) >= 3
  );
$$;
revoke all on function public.courier_dossier_complete(uuid)
  from public, anon;
grant execute on function public.courier_dossier_complete(uuid)
  to authenticated, service_role;

-- Abonnement réellement utilisable : actif, fin EFFECTIVE (ends_at +
-- crédit différé) future, aucun gel (validation ni suspension).
create or replace function public.soutra_has_usable_subscription(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and exists (
    select 1 from public.subscriptions s
     where s.courier_id = p_courier
       and s.status = 'actif'
       and s.ends_at is not null
       and s.ends_at + make_interval(days => coalesce(s.deferred_days, 0))
             > now()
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
  select public.soutra_helper_allowed(p_courier)
     and exists (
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

create or replace function public.courier_is_online(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and exists (
    select 1 from public.couriers c
    where c.id = p_courier
      and c.online
      and not c.suspended
      and c.last_seen_at is not null
      and c.last_seen_at > now() - interval '2 minutes'
  );
$$;
revoke all on function public.courier_is_online(uuid) from public, anon;
grant execute on function public.courier_is_online(uuid)
  to authenticated, service_role;

-- Ville du livreur connecté, forme canonique.
create or replace function public.my_courier_city()
returns text
language sql stable security definer set search_path = public
as $$
  select public.soutra_canonical_city(city)
    from public.couriers where id = auth.uid();
$$;
revoke all on function public.my_courier_city() from public, anon;
grant execute on function public.my_courier_city()
  to authenticated, service_role;

-- ═══ §4. Abonnement : crédit différé, état unique, SasPay ═════════════════
-- Plafond now + 400 jours = plafond d'AFFICHAGE de ends_at, jamais une
-- perte : tout jour au-delà part en deferred_days, converti en ends_at
-- au fil du temps. ends_at ne raccourcit JAMAIS.

-- Convertit le crédit différé en ends_at, en jours entiers, sans jamais
-- dépasser le plafond ni raccourcir. Verrouille la ligne abonnement
-- courante (l'appelant a déjà verrouillé couriers, ou est service_role).
create or replace function public.soutra_apply_deferred_credit(p_courier uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_row public.subscriptions%rowtype;
  v_move integer;
begin
  perform set_config('soutra.trusted', 'true', true);
  select * into v_row
    from public.subscriptions
   where courier_id = p_courier
     and coalesce(deferred_days, 0) > 0
     and ends_at is not null
   order by ends_at + make_interval(days => coalesce(deferred_days, 0)) desc,
            created_at desc
   limit 1
   for update;
  if not found then return; end if;
  -- Fin effective déjà passée : les jours différés ont couru en
  -- calendrier, ils sont consommés (pas de résurrection).
  if v_row.ends_at + make_interval(days => v_row.deferred_days) <= now() then
    update public.subscriptions set deferred_days = 0 where id = v_row.id;
    return;
  end if;
  v_move := least(v_row.deferred_days,
    floor(extract(epoch from
      (now() + interval '400 days') - v_row.ends_at) / 86400)::integer);
  if v_move > 0 then
    update public.subscriptions
       set ends_at = ends_at + make_interval(days => v_move),
           deferred_days = deferred_days - v_move
     where id = v_row.id;
  end if;
end;
$$;
revoke all on function public.soutra_apply_deferred_credit(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_apply_deferred_credit(uuid)
  to service_role;

-- Moteur unique de crédit de jours (paiement, promo, parrainage).
-- Verrous : couriers puis subscriptions (ordre canonique).
-- Gels : un gel devenu sans objet (validé / plus suspendu) est dégelé
-- avec décalage de ends_at AVANT le crédit ; un gel actif reste, les
-- jours crédités s'ajoutent à ends_at et seront décalés au dégel.
create or replace function public.soutra_credit_subscription_days(
  p_courier uuid, p_days integer, p_payment_method text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_suspended boolean;
  v_verified boolean;
  v_row public.subscriptions%rowtype;
  v_cap timestamptz := now() + interval '400 days';
  v_base timestamptz;
  v_desired timestamptz;
  v_new_end timestamptz;
  v_deferred integer;
  v_frozen boolean;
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

  perform public.soutra_apply_deferred_credit(p_courier);

  select * into v_row
    from public.subscriptions
   where courier_id = p_courier
   order by (status in ('actif', 'suspendu')
             and ends_at is not null
             and ends_at + make_interval(
                   days => coalesce(deferred_days, 0)) > now()) desc,
            ends_at + make_interval(
              days => coalesce(deferred_days, 0)) desc nulls last,
            created_at desc
   limit 1
   for update;

  if not found then
    v_desired := now() + make_interval(days => p_days);
    v_new_end := least(v_desired, v_cap);
    v_deferred := greatest(0,
      ceil(extract(epoch from v_desired - v_new_end) / 86400)::integer);
    insert into public.subscriptions
      (courier_id, amount, status, starts_at, ends_at, validated_at,
       payment_method, frozen_since, suspension_frozen_since, deferred_days)
    values
      (p_courier, 2000,
       case when v_suspended then 'suspendu'::subscription_status
            else 'actif'::subscription_status end,
       now(), v_new_end, now(),
       nullif(p_payment_method, '')::public.payment_method,
       case when v_verified then null else now() end,
       case when v_suspended then now() else null end,
       v_deferred);
    return jsonb_build_object(
      'ends_at', v_new_end,
      'effective_ends_at', v_new_end + make_interval(days => v_deferred),
      'deferred_days', v_deferred,
      'suspended', v_suspended, 'verified', v_verified);
  end if;

  -- Dégels devenus sans objet, avec décalage (aucun jour perdu).
  if v_verified and v_row.frozen_since is not null then
    v_row.ends_at := coalesce(v_row.ends_at, now())
                     + (now() - v_row.frozen_since);
    v_row.frozen_since := null;
  end if;
  if not v_suspended and v_row.suspension_frozen_since is not null then
    v_row.ends_at := coalesce(v_row.ends_at, now())
                     + (now() - v_row.suspension_frozen_since);
    v_row.suspension_frozen_since := null;
  end if;
  if not v_verified and v_row.frozen_since is null
     and v_row.ends_at is not null and v_row.ends_at > now() then
    v_row.frozen_since := now();
  end if;
  if v_suspended and v_row.suspension_frozen_since is null
     and v_row.ends_at is not null and v_row.ends_at > now() then
    v_row.suspension_frozen_since := now();
  end if;

  v_frozen := v_row.frozen_since is not null
              or v_row.suspension_frozen_since is not null;
  -- Base : gelé => ends_at tel quel (le décalage viendra au dégel) ;
  -- sinon jamais avant maintenant ni avant la fin effective actuelle.
  v_base := case when v_frozen
                 then coalesce(v_row.ends_at, now())
                 else greatest(now(), coalesce(v_row.ends_at, now()))
            end;
  v_desired := v_base
    + make_interval(days => coalesce(v_row.deferred_days, 0) + p_days);
  -- Jamais raccourcir : ends_at actuel est un plancher dur.
  v_new_end := greatest(coalesce(v_row.ends_at, v_desired),
                        least(v_desired, v_cap));
  v_deferred := greatest(0,
    ceil(extract(epoch from v_desired - v_new_end) / 86400)::integer);

  update public.subscriptions
     set ends_at = v_new_end,
         deferred_days = v_deferred,
         starts_at = coalesce(starts_at, now()),
         status = case when v_suspended
                       then 'suspendu'::subscription_status
                       else 'actif'::subscription_status end,
         validated_at = now(),
         payment_method = coalesce(
           nullif(p_payment_method, '')::public.payment_method,
           payment_method),
         frozen_since = v_row.frozen_since,
         suspension_frozen_since = v_row.suspension_frozen_since
   where id = v_row.id;

  return jsonb_build_object(
    'ends_at', v_new_end,
    'effective_ends_at', v_new_end + make_interval(days => v_deferred),
    'deferred_days', v_deferred,
    'suspended', v_suspended, 'verified', v_verified);
end;
$$;
revoke all on function public.soutra_credit_subscription_days(
  uuid, integer, text) from public, anon, authenticated;
grant execute on function public.soutra_credit_subscription_days(
  uuid, integer, text) to service_role;

-- Dégel validation (IA ou admin valide) : décalage de ends_at, statut
-- remis à 'actif' si applicable (non suspendu, fin effective future).
-- Ne touche jamais au gel suspension.
create or replace function public.soutra_unfreeze_validation(p_courier uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_suspended boolean;
begin
  perform set_config('soutra.trusted', 'true', true);
  select suspended into v_suspended
    from public.couriers where id = p_courier;
  update public.subscriptions s
     set ends_at = case when s.frozen_since is not null
                              and s.ends_at is not null
                        then s.ends_at + (now() - s.frozen_since)
                        else s.ends_at end,
         frozen_since = null,
         status = case
           when coalesce(v_suspended, false)
             then 'suspendu'::subscription_status
           when (case when s.frozen_since is not null
                            and s.ends_at is not null
                      then s.ends_at + (now() - s.frozen_since)
                      else s.ends_at end)
                + make_interval(days => coalesce(s.deferred_days, 0))
                > now()
             then 'actif'::subscription_status
           else s.status end
   where s.courier_id = p_courier
     and (s.frozen_since is not null
          or s.status in ('en_attente_validation', 'inactif', 'suspendu'));
  perform public.soutra_apply_deferred_credit(p_courier);
end;
$$;
revoke all on function public.soutra_unfreeze_validation(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_unfreeze_validation(uuid)
  to service_role;

-- SOURCE UNIQUE de l'état d'abonnement pour l'app (soi uniquement).
create or replace function public.get_my_subscription_state()
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  s public.subscriptions%rowtype;
  v_effective timestamptz;
  v_status text;
begin
  select * into c from public.couriers where id = auth.uid() for update;
  if not found then
    return jsonb_build_object('found', false, 'usable', false,
                              'status', 'none', 'deferred_days', 0);
  end if;
  perform public.soutra_apply_deferred_credit(auth.uid());
  select * into s
    from public.subscriptions
   where courier_id = auth.uid()
   order by (status in ('actif', 'suspendu')
             and ends_at is not null
             and ends_at + make_interval(
                   days => coalesce(deferred_days, 0)) > now()) desc,
            ends_at + make_interval(
              days => coalesce(deferred_days, 0)) desc nulls last,
            created_at desc
   limit 1
   for update;
  if not found then
    return jsonb_build_object(
      'found', true, 'courier_id', c.id, 'status', 'none',
      'usable', false, 'ends_at', null, 'effective_ends_at', null,
      'deferred_days', 0, 'frozen_since', null,
      'suspension_frozen_since', null, 'frozen', false,
      'freeze_reason', null, 'days_remaining', 0,
      'verified', c.verified, 'suspended', c.suspended,
      'online', c.online);
  end if;
  v_effective := case when s.ends_at is null then null
                      else s.ends_at + make_interval(
                             days => coalesce(s.deferred_days, 0)) end;
  -- Réparation de statut : dégelé + fin effective future + non suspendu
  -- => 'actif' ; suspendu => 'suspendu'. L'état affiché est l'état réel.
  v_status := s.status::text;
  perform set_config('soutra.trusted', 'true', true);
  if c.suspended and v_effective is not null and v_effective > now()
     and v_status = 'actif' then
    update public.subscriptions set status = 'suspendu' where id = s.id;
    v_status := 'suspendu';
  elsif not c.suspended
        and s.frozen_since is null
        and s.suspension_frozen_since is null
        and v_effective is not null and v_effective > now()
        and v_status <> 'actif' then
    update public.subscriptions set status = 'actif' where id = s.id;
    v_status := 'actif';
  end if;
  return jsonb_build_object(
    'found', true,
    'courier_id', c.id,
    'status', v_status,
    'usable', v_status = 'actif'
              and v_effective is not null and v_effective > now()
              and s.frozen_since is null
              and s.suspension_frozen_since is null
              and not c.suspended,
    'ends_at', s.ends_at,
    'effective_ends_at', v_effective,
    'deferred_days', coalesce(s.deferred_days, 0),
    'frozen_since', s.frozen_since,
    'suspension_frozen_since', s.suspension_frozen_since,
    'frozen', s.frozen_since is not null
              or s.suspension_frozen_since is not null,
    'freeze_reason', case
      when s.suspension_frozen_since is not null then 'suspension'
      when s.frozen_since is not null then 'validation'
      else null end,
    'days_remaining', case
      when v_effective is null or v_effective <= now() then 0
      else ceil(extract(epoch from v_effective - now()) / 86400)::integer
      end,
    'verified', c.verified,
    'suspended', c.suspended,
    'online', c.online);
end;
$$;
revoke all on function public.get_my_subscription_state()
  from public, anon;
grant execute on function public.get_my_subscription_state()
  to authenticated;

-- Passage en ligne : applique le crédit différé avant de juger.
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
     or public.soutra_has_unlifted_refusal(auth.uid()) then
    update public.couriers set online = false where id = auth.uid();
    return 'not_verified';
  end if;
  perform public.soutra_apply_deferred_credit(auth.uid());
  if not public.soutra_has_usable_subscription(auth.uid()) then
    update public.couriers set online = false where id = auth.uid();
    return 'no_active_subscription';
  end if;
  update public.couriers set online = true, last_seen_at = now()
   where id = auth.uid();
  return 'ok';
end;
$$;
revoke all on function public.courier_set_online(boolean)
  from public, anon;
grant execute on function public.courier_set_online(boolean)
  to authenticated;

-- Extension promo/parrainage via le moteur unique (jamais raccourcie).
create or replace function public.extend_subscription_days(
  p_courier uuid, p_days integer)
returns timestamptz
language plpgsql security definer set search_path = public
as $$
declare
  v_result jsonb;
begin
  v_result := public.soutra_credit_subscription_days(
                p_courier, p_days, null);
  return (v_result ->> 'ends_at')::timestamptz;
end;
$$;
revoke all on function public.extend_subscription_days(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.extend_subscription_days(uuid, integer)
  to service_role;

-- Activation atomique service_role (idempotente par référence).
create or replace function public.activate_subscription_atomic(
  p_courier uuid, p_days integer, p_payment_ref text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role'
                          or current_user in ('postgres', 'supabase_admin',
                                               'service_role');
  v_inserted integer;
  v_existing_courier uuid;
  v_existing_end timestamptz;
  v_credit jsonb;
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
  -- Verrou couriers avant payment_activations/subscriptions (ordre canonique).
  perform 1 from public.couriers where id = p_courier for update;
  if not found then
    raise exception 'Livreur introuvable';
  end if;
  insert into public.payment_activations
    (courier_id, payment_ref, days, amount, source)
  values (p_courier, trim(p_payment_ref), p_days, 2000, 'saspay')
  on conflict (payment_ref) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    select courier_id, ends_at into v_existing_courier, v_existing_end
      from public.payment_activations
     where payment_ref = trim(p_payment_ref);
    if v_existing_courier is distinct from p_courier then
      return jsonb_build_object('activated', false,
                                'reason', 'payment_ref_conflict');
    end if;
    return jsonb_build_object('activated', false, 'duplicate', true,
                              'ends_at', v_existing_end);
  end if;
  v_credit := public.soutra_credit_subscription_days(
                p_courier, p_days, 'saspay');
  update public.payment_activations
     set ends_at = (v_credit ->> 'ends_at')::timestamptz,
         deferred_days = coalesce((v_credit ->> 'deferred_days')::integer, 0)
   where payment_ref = trim(p_payment_ref);
  return jsonb_build_object(
    'activated', true, 'duplicate', false,
    'suspended', coalesce((v_credit ->> 'suspended')::boolean, false),
    'ends_at', v_credit ->> 'ends_at',
    'effective_ends_at', v_credit ->> 'effective_ends_at',
    'deferred_days', coalesce((v_credit ->> 'deferred_days')::integer, 0));
end;
$$;
revoke all on function public.activate_subscription_atomic(uuid, integer, text)
  from public, anon, authenticated;
grant execute on function public.activate_subscription_atomic(uuid, integer, text)
  to service_role;

-- ─── SasPay : preuve exacte, sessions terminales, verrou checkout ─────────

-- Activation depuis une session payée prouvée. Montant session exigé :
-- 2 000 F exactement, devise XOF, 30 jours. Idempotente par référence.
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

-- ═══ §5. Validation IA + refus admin non contournable ═════════════════════
-- Choix assumé et honnête : sans décodeur d'image fiable en SQL/Edge,
-- une empreinte perceptuelle prouvant un « dossier substantiellement
-- différent » n'est pas faisable proprement. Donc : un refus admin non
-- levé bloque tout re-contrôle IA, quel que soit le nouveau dossier
-- (recompression, pixel, format de plaque, nom retouché). Le livreur
-- peut renvoyer un nouveau dossier ; seule l'administration, après
-- l'avoir vu, lève le refus en validant. Message Edge aligné.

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
  select * into c from public.couriers where id = p_courier for update;
  if not found then
    return jsonb_build_object('claimed', false, 'reason', 'not_found');
  end if;
  if c.suspended then
    return jsonb_build_object('claimed', false, 'reason', 'suspended');
  end if;
  if c.verified then
    return jsonb_build_object('claimed', false,
                              'reason', 'already_verified');
  end if;
  -- Refus admin non levé : blocage total, nouveau dossier ou non.
  if public.soutra_has_unlifted_refusal(p_courier) then
    return jsonb_build_object('claimed', false,
                              'reason', 'admin_refused_admin_only');
  end if;
  if not public.courier_dossier_complete(p_courier) then
    return jsonb_build_object('claimed', false,
                              'reason', 'incomplete_dossier');
  end if;

  v_hash := public.soutra_dossier_hash(p_courier);

  if exists (select 1 from public.courier_verifications v
              where v.courier_id = p_courier
                and v.method = 'ia'
                and v.dossier_hash = v_hash) then
    return jsonb_build_object('claimed', false,
                              'reason', 'same_dossier_already_checked');
  end if;
  if exists (select 1 from public.ai_verification_claims a
              where a.courier_id = p_courier
                and a.outcome = 'claimed'
                and a.expires_at > now()) then
    return jsonb_build_object('claimed', false,
                              'reason', 'already_in_progress');
  end if;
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
    return jsonb_build_object('claimed', false,
                              'reason', 'quota_exceeded',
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
grant execute on function public.ai_claim_verification(uuid)
  to service_role;

-- Enregistrement décision IA : claim OBLIGATOIRE (ancienne signature
-- 5 arguments supprimée plus bas). Refus admin : jamais levé ici.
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
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  if p_decision not in ('valide', 'a_verifier_admin', 'a_renvoyer') then
    raise exception 'Décision IA invalide';
  end if;
  if p_claim_id is null or p_dossier_hash is null then
    return 'duplicate_claim';
  end if;
  select * into c from public.couriers where id = p_courier for update;
  if not found then return 'not_found'; end if;
  if c.suspended then return 'suspended'; end if;

  v_hash := public.soutra_dossier_hash(p_courier);
  if p_dossier_hash <> v_hash then
    update public.ai_verification_claims
       set outcome = 'dossier_changed', completed_at = now()
     where id = p_claim_id and courier_id = p_courier
       and outcome = 'claimed';
    return 'dossier_changed';
  end if;

  select * into v_claim from public.ai_verification_claims
   where id = p_claim_id for update;
  if not found or v_claim.courier_id is distinct from p_courier
     or v_claim.outcome <> 'claimed' then
    return 'duplicate_claim';
  end if;
  if v_claim.dossier_hash <> v_hash then
    update public.ai_verification_claims
       set outcome = 'dossier_changed', completed_at = now()
     where id = p_claim_id;
    return 'dossier_changed';
  end if;

  if c.verified and c.verification_method = 'admin'
     and p_decision <> 'valide' then
    return 'already_admin_verified';
  end if;

  -- Refus admin posé entre le claim et la décision : il tient, quelle
  -- que soit la décision IA. Aucune trace IA enregistrée (pas d'anti-
  -- rejeu brûlé), claim consommé.
  if public.soutra_has_unlifted_refusal(p_courier) then
    update public.ai_verification_claims
       set outcome = 'completed', completed_at = now()
     where id = p_claim_id;
    return 'admin_refused';
  end if;

  if exists (select 1 from public.courier_verifications v
              where v.courier_id = p_courier
                and v.method = 'ia'
                and v.dossier_hash = v_hash
                and v.claim_id is distinct from p_claim_id) then
    update public.ai_verification_claims
       set outcome = 'completed', completed_at = now()
     where id = p_claim_id;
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
  update public.ai_verification_claims
     set outcome = 'completed', completed_at = now()
   where id = p_claim_id;

  if p_decision = 'valide' then
    -- Badge = identité seulement : photo/pièce/nom concordants.
    -- La plaque est déclarée, non photographiée : format seulement.
    update public.couriers
       set verified = true, verification_refused_at = null,
           refused_dossier_hash = null, dossier_hash = v_hash,
           verification_status = 'valide_ia', verification_method = 'ia',
           verification_score = p_score, verification_checked_at = now()
     where id = p_courier;
    perform public.soutra_unfreeze_validation(p_courier);
    return 'ok';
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
     and ends_at is not null
     and ends_at + make_interval(days => coalesce(deferred_days, 0))
           > now();
  return 'ok';
end;
$$;
revoke all on function public.ai_record_verification(
  uuid, text, integer, text, jsonb, uuid, text)
  from public, anon, authenticated;
grant execute on function public.ai_record_verification(
  uuid, text, integer, text, jsonb, uuid, text) to service_role;

-- Ancienne signature sans claim : supprimée, pas de contournement.
drop function if exists public.ai_record_verification(
  uuid, text, integer, text, jsonb);

-- Décision admin : verrou, empreinte vue optionnelle, historique refus.
-- Valider lève les refus non levés et dégèle (statut actif si applicable).
-- Refuser inscrit le dossier dans l'historique des refus.
drop function if exists public.admin_verify_courier(uuid, boolean);
create or replace function public.admin_verify_courier(
  p_courier uuid, p_verified boolean,
  p_seen_dossier_hash text default null)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  v_hash text;
  v_name text;
begin
  if not public.is_admin() then return 'not_admin'; end if;
  select * into c from public.couriers where id = p_courier for update;
  if not found then return 'not_found'; end if;
  if p_verified and not public.courier_dossier_complete(p_courier) then
    return 'incomplete_dossier';
  end if;
  v_hash := public.soutra_dossier_hash(p_courier);
  -- L'admin ne tranche que sur le dossier qu'il a réellement vu.
  if p_seen_dossier_hash is not null
     and nullif(trim(p_seen_dossier_hash), '') is not null
     and trim(p_seen_dossier_hash) is distinct from v_hash then
    return 'dossier_changed';
  end if;
  select name into v_name from public.profiles where id = p_courier;
  perform set_config('soutra.trusted', 'true', true);
  insert into public.courier_verifications
    (courier_id, method, decision, reasons, dossier_hash)
  values (p_courier, 'admin',
          case when p_verified then 'valide' else 'refuse' end,
          case when p_verified
               then 'Identité validée par l''administration après contrôle photo et pièce. Plaque déclarée non photographiée : format seulement, non vérifiée.'
               else 'Refusé/révoqué par l''administration. Seule l''administration peut lever ce refus après examen d''un nouveau dossier.' end,
          v_hash);
  if p_verified then
    update public.courier_refused_dossiers
       set lifted_at = now(), lifted_by = auth.uid()
     where courier_id = p_courier and lifted_at is null;
    update public.couriers
       set verified = true, verification_refused_at = null,
           refused_dossier_hash = null, dossier_hash = v_hash,
           verification_status = 'valide_admin',
           verification_method = 'admin',
           verification_checked_at = now()
     where id = p_courier;
    perform public.soutra_unfreeze_validation(p_courier);
  else
    insert into public.courier_refused_dossiers
      (courier_id, dossier_hash, plate_normalized, name_normalized,
       refused_by)
    values (p_courier, v_hash,
            public.soutra_normalize_plate(c.plate),
            public.soutra_normalize_name(v_name),
            auth.uid())
    on conflict (courier_id, dossier_hash)
      where lifted_at is null and dossier_hash is not null
      do nothing;
    update public.couriers
       set verified = false, verification_refused_at = now(),
           online = false, refused_dossier_hash = v_hash,
           dossier_hash = v_hash, verification_status = 'refuse',
           verification_method = 'admin',
           verification_checked_at = now()
     where id = p_courier;
    update public.subscriptions
       set frozen_since = coalesce(frozen_since, now())
     where courier_id = p_courier
       and status in ('actif', 'suspendu')
       and ends_at is not null
       and ends_at + make_interval(days => coalesce(deferred_days, 0))
             > now();
  end if;
  return 'ok';
end;
$$;
revoke all on function public.admin_verify_courier(uuid, boolean, text)
  from public, anon;
grant execute on function public.admin_verify_courier(uuid, boolean, text)
  to authenticated;

-- Documents d'un livreur : lui-même ou l'admin. Inclut le verso et
-- l'empreinte du dossier vu (à repasser à admin_verify_courier).
create or replace function public.get_courier_documents(p_courier uuid)
returns jsonb
language sql stable security definer set search_path = public
as $$
  select jsonb_build_object(
           'photo_url', c.photo_url,
           'id_card_url', c.id_card_url,
           'id_card_back_url', c.id_card_back_url,
           'plate', c.plate,
           'plate_normalized', public.soutra_normalize_plate(c.plate),
           'city', c.city,
           'verified', c.verified,
           'suspended', c.suspended,
           'verification_status', c.verification_status,
           'verification_method', c.verification_method,
           'verification_refused_at', c.verification_refused_at,
           'admin_refused_unlifted',
             public.soutra_has_unlifted_refusal(c.id),
           'dossier_hash', public.soutra_dossier_hash(c.id))
    from public.couriers c
   where c.id = p_courier
     and (c.id = auth.uid() or public.is_admin());
$$;
revoke all on function public.get_courier_documents(uuid)
  from public, anon;
grant execute on function public.get_courier_documents(uuid)
  to authenticated;

-- ─── Dossier livreur : identité, refus conservé, ville canonique ──────────

create or replace function public.submit_courier_dossier(
  p_plate text, p_city text, p_zone text,
  p_photo_url text, p_id_card_url text, p_id_card_back_url text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text;
  c public.couriers%rowtype;
  v_identity_changed boolean := false;
  v_refused boolean := false;
  v_code text;
  v_try integer;
begin
  if v_me is null then return 'not_courier'; end if;
  select role::text into v_role from public.profiles where id = v_me;
  if not found then return 'not_courier'; end if;
  if length(coalesce(public.soutra_normalize_plate(p_plate), '')) < 4 then
    return 'invalid_plate';
  end if;
  if coalesce(trim(p_photo_url), '') = ''
     or coalesce(trim(p_id_card_url), '') = ''
     or coalesce(trim(p_id_card_back_url), '') = '' then
    return 'incomplete_dossier';
  end if;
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
      (v_me, public.soutra_normalize_plate(p_plate),
       coalesce(public.soutra_canonical_city(p_city), 'Abidjan'),
       coalesce(p_zone, ''), p_photo_url, p_id_card_url,
       p_id_card_back_url, false, false, false, 0, 0, 'en_attente');
  else
    v_refused := public.soutra_has_unlifted_refusal(v_me);
    -- Changement d'identité réel : plaque normalisée différente ou
    -- image différente. Un simple format de plaque ne change rien.
    v_identity_changed :=
      public.soutra_normalize_plate(p_plate)
        is distinct from public.soutra_normalize_plate(c.plate)
      or p_photo_url is distinct from coalesce(c.photo_url, '')
      or p_id_card_url is distinct from coalesce(c.id_card_url, '')
      or p_id_card_back_url is distinct from
           coalesce(c.id_card_back_url, '');
    update public.couriers set
      plate = public.soutra_normalize_plate(p_plate),
      city = coalesce(public.soutra_canonical_city(p_city), city),
      zone = coalesce(p_zone, zone),
      photo_url = p_photo_url,
      id_card_url = p_id_card_url,
      id_card_back_url = p_id_card_back_url,
      verified = case when v_identity_changed or v_refused
                      then false else verified end,
      -- Refus admin non levé : conservé tel quel, nouveau dossier ou non.
      verification_status = case
        when v_refused then 'refuse'
        when v_identity_changed then 'en_attente'
        else verification_status end,
      verification_method = case
        when v_refused then 'admin'
        when v_identity_changed then null
        else verification_method end,
      verification_score = case when v_identity_changed
                                then null else verification_score end,
      verification_refused_at = case
        when v_refused then coalesce(verification_refused_at, now())
        when v_identity_changed then null
        else verification_refused_at end,
      refused_dossier_hash = case
        when v_refused then refused_dossier_hash
        when v_identity_changed then null
        else refused_dossier_hash end,
      online = case when v_identity_changed or v_refused
                    then false else online end
    where id = v_me;
    if v_identity_changed or v_refused then
      update public.subscriptions
         set frozen_since = coalesce(frozen_since, now())
       where courier_id = v_me
         and status in ('actif', 'suspendu')
         and ends_at is not null
         and ends_at + make_interval(
               days => coalesce(deferred_days, 0)) > now();
    end if;
  end if;
  update public.couriers
     set dossier_hash = public.soutra_dossier_hash(v_me)
   where id = v_me;

  -- Code parrain aléatoire (jamais dérivé de l'identifiant).
  if not exists (select 1 from public.couriers
                  where id = v_me
                    and coalesce(referral_code, '') <> '') then
    for v_try in 1..10 loop
      v_code := 'SOUTRA-' || upper(substr(
        replace(gen_random_uuid()::text, '-', ''), 1, 10));
      begin
        update public.couriers set referral_code = v_code where id = v_me;
        exit;
      exception when unique_violation then
        if v_try = 10 then raise; end if;
      end;
    end loop;
  end if;

  if v_refused then return 'admin_refused'; end if;
  return case when v_identity_changed
              then 'revalidation_required' else 'ok' end;
end;
$$;
revoke all on function public.submit_courier_dossier(
  text, text, text, text, text, text) from public, anon;
grant execute on function public.submit_courier_dossier(
  text, text, text, text, text, text) to authenticated;

create or replace function public.update_courier_profile(
  p_plate text, p_city text, p_zone text, p_photo_url text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  v_plate text;
  v_photo text;
  v_identity_changed boolean;
  v_refused boolean;
begin
  select * into c from public.couriers where id = auth.uid() for update;
  if not found then return 'not_courier'; end if;
  v_plate := coalesce(public.soutra_normalize_plate(p_plate),
                      public.soutra_normalize_plate(c.plate));
  v_photo := coalesce(nullif(p_photo_url, ''), c.photo_url);
  v_refused := public.soutra_has_unlifted_refusal(auth.uid());
  v_identity_changed :=
    v_plate is distinct from public.soutra_normalize_plate(c.plate)
    or v_photo is distinct from c.photo_url;
  perform set_config('soutra.trusted', 'true', true);
  update public.couriers set
    plate = coalesce(v_plate, plate),
    city = coalesce(public.soutra_canonical_city(p_city), city),
    zone = coalesce(p_zone, zone),
    photo_url = v_photo,
    verified = case when v_identity_changed or v_refused
                    then false else verified end,
    verification_status = case
      when v_refused then 'refuse'
      when v_identity_changed then 'en_attente'
      else verification_status end,
    verification_method = case
      when v_refused then 'admin'
      when v_identity_changed then null
      else verification_method end,
    verification_score = case when v_identity_changed
                              then null else verification_score end,
    verification_refused_at = case
      when v_refused then coalesce(verification_refused_at, now())
      when v_identity_changed then null
      else verification_refused_at end,
    refused_dossier_hash = case
      when v_refused then refused_dossier_hash
      when v_identity_changed then null
      else refused_dossier_hash end,
    online = case when v_identity_changed or v_refused
                  then false else online end
  where id = auth.uid();
  if v_identity_changed then
    update public.couriers
       set dossier_hash = public.soutra_dossier_hash(auth.uid())
     where id = auth.uid();
    update public.subscriptions
       set frozen_since = coalesce(frozen_since, now())
     where courier_id = auth.uid()
       and status in ('actif', 'suspendu')
       and ends_at is not null
       and ends_at + make_interval(days => coalesce(deferred_days, 0))
             > now();
  end if;
  if v_refused and v_identity_changed then return 'admin_refused'; end if;
  return case when v_identity_changed
              then 'revalidation_required' else 'ok' end;
end;
$$;
revoke all on function public.update_courier_profile(text, text, text, text)
  from public, anon;
grant execute on function public.update_courier_profile(text, text, text, text)
  to authenticated;

-- Écriture directe couriers : identité changée = revalidation, refus
-- admin conservé, ville/plaque canoniques, champs serveur gelés.
create or replace function public.protect_courier_columns()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_identity_changed boolean;
  v_refused boolean;
begin
  -- Canonicalisation d'écriture, même pour les chemins de confiance.
  new.city := coalesce(public.soutra_canonical_city(new.city), new.city);
  if coalesce(trim(new.plate), '') <> '' then
    new.plate := coalesce(public.soutra_normalize_plate(new.plate),
                          new.plate);
  end if;
  if public.soutra_is_trusted() then
    return new;
  end if;
  v_refused := public.soutra_has_unlifted_refusal(old.id);
  v_identity_changed :=
    public.soutra_normalize_plate(new.plate)
      is distinct from public.soutra_normalize_plate(old.plate)
    or new.photo_url is distinct from old.photo_url
    or new.id_card_url is distinct from old.id_card_url
    or new.id_card_back_url is distinct from old.id_card_back_url;
  if v_identity_changed or v_refused then
    new.verified := false;
    new.online := false;
    if v_refused then
      new.verification_status := 'refuse';
      new.verification_method := 'admin';
      new.verification_refused_at :=
        coalesce(old.verification_refused_at, now());
      new.refused_dossier_hash := old.refused_dossier_hash;
    else
      new.verification_status := 'en_attente';
      new.verification_method := null;
      new.verification_refused_at := null;
      new.refused_dossier_hash := null;
    end if;
    if v_identity_changed then
      new.verification_score := null;
      new.verification_checked_at := old.verification_checked_at;
      new.dossier_hash := null;
    else
      new.verification_score := old.verification_score;
      new.verification_checked_at := old.verification_checked_at;
      new.dossier_hash := old.dossier_hash;
    end if;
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
  new.city := coalesce(public.soutra_canonical_city(new.city), 'Abidjan');
  if coalesce(trim(new.plate), '') <> '' then
    new.plate := coalesce(public.soutra_normalize_plate(new.plate),
                          new.plate);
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
    -- Aléatoire, jamais dérivé de l'identifiant (48 bits, collision
    -- négligeable ; l'index unique reste le filet).
    new.referral_code := 'SOUTRA-' || upper(substr(
      replace(gen_random_uuid()::text, '-', ''), 1, 12));
  end if;
  return new;
end;
$$;
drop trigger if exists couriers_insert_guard on public.couriers;
create trigger couriers_insert_guard
  before insert on public.couriers
  for each row execute function public.couriers_insert_guard();

-- Abonnements : gels et crédit différé figés en écriture directe.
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
  new.deferred_days  := old.deferred_days;
  return new;
end;
$$;
drop trigger if exists subscriptions_protect on public.subscriptions;
create trigger subscriptions_protect
  before update on public.subscriptions
  for each row execute function public.protect_subscription_columns();

-- Nom modifié après validation ou refus : revalidation obligatoire,
-- badge retiré, hors ligne, jours payés gelés. Un changement d'accent,
-- de casse ou d'ordre nom/prénom (même nom normalisé) ne déclenche rien.
create or replace function public.profiles_name_change_guard()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  v_refused boolean;
begin
  if public.soutra_normalize_name(old.name)
       is not distinct from public.soutra_normalize_name(new.name) then
    return new;
  end if;
  select * into c from public.couriers where id = new.id for update;
  if not found then return new; end if;
  v_refused := public.soutra_has_unlifted_refusal(new.id);
  if not c.verified and not v_refused then
    -- Pas encore validé ni refusé : l'empreinte change, l'IA/admin
    -- verront le nouveau nom ; rien à retirer.
    perform set_config('soutra.trusted', 'true', true);
    update public.couriers
       set dossier_hash = public.soutra_dossier_hash(new.id)
     where id = new.id;
    return new;
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.couriers
     set verified = false,
         online = false,
         verification_status = case when v_refused then 'refuse'
                                    else 'en_attente' end,
         verification_method = case when v_refused then 'admin'
                                    else null end,
         verification_score = null,
         dossier_hash = public.soutra_dossier_hash(new.id)
   where id = new.id;
  update public.subscriptions
     set frozen_since = coalesce(frozen_since, now())
   where courier_id = new.id
     and status in ('actif', 'suspendu')
     and ends_at is not null
     and ends_at + make_interval(days => coalesce(deferred_days, 0))
           > now();
  return new;
end;
$$;
revoke all on function public.profiles_name_change_guard()
  from public, anon, authenticated;
drop trigger if exists profiles_name_change on public.profiles;
create trigger profiles_name_change
  after update of name on public.profiles
  for each row execute function public.profiles_name_change_guard();

-- ═══ §6. Dispatch, acceptation, annulation, GPS, promo, inscription ═══════

-- Ville canonique à l'écriture des demandes (avant deliveries_insert_guard :
-- les triggers BEFORE s'exécutent par ordre alphabétique de nom).
create or replace function public.deliveries_city_canonical()
returns trigger
language plpgsql set search_path = public
as $$
begin
  new.city := coalesce(public.soutra_canonical_city(new.city), new.city);
  return new;
end;
$$;
revoke all on function public.deliveries_city_canonical()
  from public, anon, authenticated;
drop trigger if exists aaa_deliveries_city_canonical on public.deliveries;
create trigger aaa_deliveries_city_canonical
  before insert or update of city on public.deliveries
  for each row execute function public.deliveries_city_canonical();

-- Garde multi-courses (reprise rang 13) + helper limité soi/serveur
-- + comparaison de ville normalisée.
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
  if not public.soutra_helper_allowed(p_courier) then
    return 'not_eligible';
  end if;
  select * into v_new from public.deliveries where id = p_delivery;
  if not found then return 'not_eligible'; end if;
  if p_courier is null
     or p_courier = v_new.client_id
     or not public.courier_can_accept(p_courier) then
    return 'not_eligible';
  end if;
  select city into v_city from public.couriers where id = p_courier;
  -- Comparaison de ville normalisée (accents/casse/espaces neutralisés).
  if public.soutra_normalize_city(v_city)
       is distinct from public.soutra_normalize_city(v_new.city) then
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

-- Dispatch par vagues : la liste ne s'ouvre (dispatch_open) qu'après
-- épuisement des 3 vagues (3, puis 5, puis 10). Une vague sans aucun
-- livreur éligible avance la vague, elle n'ouvre pas la liste.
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
      -- Vagues 1 à 3 épuisées : ouverture à tous les éligibles.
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
     where public.soutra_normalize_city(c.city)
             = public.soutra_normalize_city(d.city)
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

    if v_made = 0 and v_wave >= 3 then
      -- Dernière vague épuisée sans offre : ouverture seulement ici.
      update public.deliveries
         set dispatch_wave = v_wave, dispatch_open = true
       where id = d.id;
    else
      -- Vague offerte, ou vague vide mais pas la dernière : on avance
      -- sans ouvrir (le prochain dispatch tentera la vague suivante).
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

-- Acceptation : verrou couriers AVANT deliveries (ordre canonique,
-- comme la suspension), ville normalisée.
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

  select city into v_city from public.couriers
   where id = auth.uid() for update;
  if not found then return 'not_eligible'; end if;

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
  if not public.courier_can_accept(auth.uid())
     or public.soutra_normalize_city(v_city)
          is distinct from public.soutra_normalize_city(d.city) then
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

-- Annulation client : les offres offered ET accepted sont remplacées.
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
   where delivery_id = p_delivery_id
     and status in ('offered', 'accepted');
  return 'ok';
end;
$$;
revoke all on function public.client_cancel_delivery(uuid)
  from public, anon;
grant execute on function public.client_cancel_delivery(uuid)
  to authenticated;

-- GPS : horodatage serveur borné, fix périmé ignoré, saut impossible
-- ignoré (glitch) sans verrouiller le livreur durablement.
--   • updated_at futur ramené à maintenant (âge honnête) ;
--   • fix plus vieux que le dernier connu : ignoré (on garde le récent) ;
--   • saut > 500 m impliquant > 200 km/h sur moins de 60 s : ignoré,
--     ancienne position conservée ; après 60 s, accepté (déplacement
--     réel ou réouverture de l'app, la fraîcheur reste honnête).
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

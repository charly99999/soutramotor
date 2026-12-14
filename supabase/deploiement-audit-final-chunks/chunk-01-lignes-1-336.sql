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


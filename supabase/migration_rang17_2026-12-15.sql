-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration rang 17 : création de course réparée
-- (15 déc. 2026, nuit — symptôme réel : « Le serveur est en cours de
-- mise à jour » à l'envoi d'une demande 21,1 km / 2 550 F / Standard)
-- ═══════════════════════════════════════════════════════════════════════════
-- Applicable UNIQUEMENT après la chaîne canonique 1 → 16
-- (migration_rang16_2026-12-14.sql en dernier). Voir
-- supabase/ORDRE_MIGRATIONS.md. Idempotente à sa place dans la chaîne :
-- réapplicable telle quelle tant qu'aucun rang supérieur n'est enregistré.
-- Le rang 17 n'est enregistré qu'en TOUTE FIN de fichier, après
-- vérification des prérequis (§0).
--
-- CAUSE EXACTE (prouvée en simulation PGlite, chaîne 1 → 16, rôle
-- authenticated réel, insert identique à celui de l'app) :
-- deliveries_insert_guard() est en `set search_path = public` et
-- générait le code de confirmation + le jeton de suivi avec
-- gen_random_bytes (extension pgcrypto). Sur Supabase, pgcrypto est
-- pré-installé dans le schéma `extensions` : les
-- `create extension if not exists pgcrypto` de la chaîne sont donc
-- no-op, l'extension ne déménage pas dans public, et à l'exécution le
-- search_path figé de la fonction ne voit pas `extensions` ->
--   ERROR 42883: function gen_random_bytes(integer) does not exist
-- que l'app traduit en « Le serveur est en cours de mise à jour ».
-- La simulation historique ne le voyait pas : PGlite installe pgcrypto
-- dans public. Le bug date du rang 6 (14 déc.) : avant, la garde v4
-- n'appelait gen_random_bytes que si le jeton était absent (le défaut
-- de colonne le remplissait) ; depuis, le code serveur est généré à
-- chaque insertion, donc TOUTE création de course échouait en prod.
--
-- CORRECTIF (aucun changement de contrat app, aucune republication) :
--   §1 deliveries_insert_guard redéfinie à l'identique du rang 16, sauf
--      l'aléa : gen_random_uuid (pg_catalog, PostgreSQL 13+, résolu
--      quel que soit le search_path) au lieu de gen_random_bytes.
--      Code 6 chiffres et jeton 32 hexadécimaux : formats inchangés.
--      Les deux triggers d'insertion sont réaffirmés.
--   §2 Défaut de colonne tracking_token aligné (plus aucune dépendance
--      pgcrypto sur le chemin de création).
--   §3 Contrôle final : il ne doit rester AUCUNE fonction public dont
--      le corps appelle gen_random_bytes.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══ §0. Prérequis : vérifier AVANT tout, enregistrer le rang 17 à la fin ═
do $$
declare
  v_max_rank integer;
  v_missing text;
begin
  if to_regclass('public.schema_migrations') is null then
    raise exception
      'Prérequis rang 17 absent : registre public.schema_migrations introuvable. Appliquer la chaîne 1 à 16 (voir supabase/ORDRE_MIGRATIONS.md) avant ce fichier.';
  end if;
  select coalesce(max(rank), 0) into v_max_rank
    from public.schema_migrations;
  if v_max_rank > 17 then
    raise exception
      'Migration migration_rang17_2026-12-15.sql (rang 17) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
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
      ('migration_rang16_2026-12-14.sql', 16)
    ) as expected(name, rank)
   where not exists (
     select 1 from public.schema_migrations m
      where m.name = expected.name and m.rank >= expected.rank);
  if v_missing is not null then
    raise exception
      'Prérequis rang 17 incomplets : migrations non enregistrées (%) — appliquer la chaîne 1 à 16 dans l''ordre. Rang 17 NON enregistré.',
      v_missing;
  end if;
  if exists (select 1 from public.schema_migrations
              where rank = 17
                and name <> 'migration_rang17_2026-12-15.sql') then
    raise exception
      'Registre incohérent : un autre fichier occupe déjà le rang 17. Voir supabase/ORDRE_MIGRATIONS.md.';
  end if;
  if to_regclass('public.deliveries') is null
     or to_regprocedure('public.soutra_is_trusted()') is null
     or to_regprocedure('public.soutra_city_center(text)') is null
     or to_regprocedure('public.soutra_point_in_city(text,double precision,double precision)') is null
     or to_regprocedure('public.soutra_price_cap(double precision,text)') is null
     or to_regprocedure('public.deliveries_city_canonical()') is null then
    raise exception
      'Prérequis rang 17 incomplets : objets des migrations 1 à 16 absents. Appliquer la chaîne complète dans l''ordre. Rang 17 NON enregistré.';
  end if;
end;
$$;

-- ═══ §1. Garde d'insertion : aléa pg_catalog, zéro pgcrypto ════════════════
-- Corps identique au rang 16 §7, sauf la génération du code et du jeton
-- (voir en-tête). Ne pas réintroduire gen_random_bytes ici, même
-- « qualifié » par un schéma : le schéma d'installation de pgcrypto
-- varie selon les projets (public ou extensions), gen_random_uuid non.
-- §7. Création de course : ville/points/distance/prix encadrés.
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

  -- Ville et coordonnées cohérentes (aligné app : rayon 55 km,
  -- distance max 60 km). Avant, une API directe créait des points
  -- hors ville/pays qu'aucun livreur ne pouvait servir.
  if not exists (select 1 from public.soutra_city_center(new.city)) then
    raise exception 'Ville non couverte par SOUTRAMOTOR : %', new.city;
  end if;
  if not public.soutra_point_in_city(new.city, new.pickup_lat, new.pickup_lng)
     or not public.soutra_point_in_city(
          new.city, new.dropoff_lat, new.dropoff_lng) then
    raise exception 'Point hors de la ville choisie (%). Vérifie les adresses.', new.city;
  end if;
  v_km := public.soutra_haversine_km(new.pickup_lat, new.pickup_lng,
                                     new.dropoff_lat, new.dropoff_lng);
  if v_km > 60 then
    raise exception 'Distance trop grande (% km) : 60 km maximum dans une même ville.', round(v_km);
  end if;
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
  -- Prix officiel : affiché = stocké (jamais majoré en silence), mais
  -- multiple de 50 et plafond plausible haversine × 2,2 (voir §2).
  if new.price % 50 <> 0 then
    raise exception 'Prix invalide : le prix est toujours un multiple de 50 F. Actualise le devis.';
  end if;
  if new.price > public.soutra_price_cap(v_km, new.speed) then
    raise exception
      'Prix supérieur au maximum pour cette distance (% F maximum). Actualise le devis.',
      public.soutra_price_cap(v_km, new.speed);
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
  new.pickup_confirmed_at := null;
  new.dispatch_wave_at := null;
  new.created_at := now();
  new.pending_since := now();
  new.status_since := now();
  new.pending_deadline_at := now() + interval '15 minutes';

  -- Code de confirmation : TOUJOURS généré par le serveur (6 chiffres),
  -- jamais celui du client (un code imposé type 000000 est écrasé).
  -- Les codes faibles évidents sont régénérés.
  for v_try in 1..20 loop
    -- Rang 17 : aléa gen_random_uuid (pg_catalog), jamais pgcrypto
    -- (hors search_path sur Supabase, voir en-tête du fichier).
    v_code := lpad(
      ((('x' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6))
          ::bit(24)::integer)
        % 1000000)::text, 6, '0');
    exit when v_code not in ('000000','111111','222222','333333','444444',
                             '555555','666666','777777','888888','999999',
                             '123456','654321','012345','543210');
  end loop;
  new.confirmation_code := v_code;
  -- Jeton : 32 hexadécimaux (122 bits d'aléa uuid v4), même format
  -- que l'ancien jeton pgcrypto de 16 octets.
  new.tracking_token := replace(gen_random_uuid()::text, '-', '');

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

-- Triggers d'insertion réaffirmés (au cas où l'un aurait été retiré en
-- production) : ville canonique d'abord (ordre alphabétique aaa_…),
-- puis la garde complète.
drop trigger if exists aaa_deliveries_city_canonical on public.deliveries;
create trigger aaa_deliveries_city_canonical
  before insert or update of city on public.deliveries
  for each row execute function public.deliveries_city_canonical();
drop trigger if exists deliveries_insert_guard on public.deliveries;
create trigger deliveries_insert_guard
  before insert on public.deliveries
  for each row execute function public.deliveries_insert_guard();

-- ═══ §2. Défaut tracking_token sans pgcrypto ═══════════════════════════════
-- L'ancien défaut (encode + gen_random_bytes 16 octets) était lié par
-- OID au schéma d'installation de pgcrypto : il fonctionnait, mais
-- gardait une dépendance invisible sur le chemin de création. Même
-- format : 32 hexadécimaux.
alter table public.deliveries
  alter column tracking_token
  set default replace(gen_random_uuid()::text, '-', '');

-- Réaffirmations rang 15 (contrat) : helpers purs accordés, variantes
-- internes d'éligibilité fermées aux rôles API.
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
revoke all on function public.soutra_courier_can_take_delivery_internal(
  uuid, uuid) from public, anon, authenticated;

-- ═══ Enregistrement du rang 17 (toute fin, après succès de tout) ══════════
insert into public.schema_migrations (name, rank)
values ('migration_rang17_2026-12-15.sql', 17)
on conflict (name) do update set rank = excluded.rank;

-- ═══ §3. Contrôles finaux (à lire après application) ═══════════════════════
-- rang_17_enregistre = true, garde_sans_pgcrypto = true,
-- defaut_sans_pgcrypto = true, fonctions_restantes_gen_random_bytes = 0.
-- pgcrypto_schema est informatif : 'extensions' confirme la cause.
select
  exists (select 1 from public.schema_migrations
           where name = 'migration_rang17_2026-12-15.sql'
             and rank = 17) as rang_17_enregistre,
  (select position('gen_random_bytes(' in prosrc) = 0
     from pg_proc
    where pronamespace = 'public'::regnamespace
      and proname = 'deliveries_insert_guard') as garde_sans_pgcrypto,
  (select position('gen_random_bytes' in
             pg_get_expr(adbin, adrelid)) = 0
     from pg_attrdef
    where adrelid = 'public.deliveries'::regclass
      and adnum = (select attnum from pg_attribute
                    where attrelid = 'public.deliveries'::regclass
                      and attname = 'tracking_token'))
    as defaut_sans_pgcrypto,
  (select count(*) from pg_proc
    where pronamespace = 'public'::regnamespace
      and prosrc like '%gen_random_bytes(%')
    as fonctions_restantes_gen_random_bytes,
  (select extnamespace::regnamespace::text from pg_extension
    where extname = 'pgcrypto') as pgcrypto_schema;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin rang 17. Aucune republication d'app, aucun redéploiement d'Edge
-- Function : le contrat est inchangé, seule la génération interne du
-- code/jeton change de source d'aléa. Après application : créer une
-- vraie demande depuis l'app (client) et vérifier code 6 chiffres +
-- offre dispatch — c'est le test qui échouait le 15 déc. à 00h03.
-- ═══════════════════════════════════════════════════════════════════════════

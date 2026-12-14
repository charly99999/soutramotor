-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration rang 16 : corrections audit post-GPS
-- (14 déc. 2026, soir)
-- ═══════════════════════════════════════════════════════════════════════════
-- Applicable UNIQUEMENT après la chaîne canonique 1 → 15
-- (migration_rang15_2026-12-14.sql en dernier). Voir
-- supabase/ORDRE_MIGRATIONS.md. Idempotente à sa place dans la chaîne :
-- réapplicable telle quelle tant qu'aucun rang supérieur n'est enregistré
-- (déploiement en chunks interrompu = réappliquer CE fichier depuis le
-- début, jamais un ancien). Le rang 16 n'est enregistré qu'en TOUTE FIN
-- de fichier, après vérification des prérequis (§0).
--
-- Fenêtre de déploiement : appliquer ce fichier, redéployer les 4 Edge
-- Functions, republier l'app et publier l'APK 1.3 dans la MÊME fenêtre.
-- L'app corrigée appelle de nouvelles RPC (advance_delivery,
-- client_confirm_pickup, client_confirm_restitution,
-- admin_unlock_confirmation_code) : sans ce fichier, l'avancement de
-- course échouera proprement avec un message, mais ne fonctionnera pas.
--
-- Contenu (audit post-GPS) :
--  §1 Colonnes : pickup_confirmed_at (preuve de récupération par le
--     client), dispatch_wave_at, reconcile_checked_at (rotation du scan
--     webhook), contrainte speed.
--  §2 Helpers purs : centre des 6 villes, rayon ville, plafond prix.
--  §3 Throttle GLOBAL de maintenance/dispatch + purge.
--  §4 Dispatch : vague vide non brûlée, top-up après refus/expiration/
--     offline, ouverture seulement après 120 s sans offre possible,
--     cohérence ville déclarée / GPS frais du livreur.
--  §5 Requeue : ré-offre réelle après annulation/libération/suspension,
--     livreur annulant/refusant définitivement exclu de la demande
--     (accept_delivery refuse 'previously_cancelled').
--  §6 Avancement avec preuve de récupération (GPS ≤ 750 m frais ou
--     confirmation client) ; confirmation réception seulement en_route ;
--     restitution confirmable par le client ; déverrouillage code admin
--     au-delà de la limite client ; contacts fenêtrés à 24 h après clôture.
--  §7 Création de course : ville connue, points ≤ 55 km du centre,
--     distance ≤ 60 km, prix multiple de 50 entre plancher et plafond
--     plausibles (affiché = stocké, jamais majoré en silence).
--  §8 Écritures directes bornées : preuve photo, adresses favorites.
--  §9 Promo illimitée (max_uses null) bornée par expiration obligatoire ;
--     quota inscription IP relevé (CGNAT mobile CI), IP inconnue sans
--     bucket commun bloquant.
--  §10 Annuaire fermé : profils/livreurs vérifiés plus listables par tout
--     compte authentifié (soi, admin, vis-à-vis d'une course seulement).
--  §11 SasPay : remboursement atomique idempotent (saspay_apply_refund),
--     journal webhook à outcome final (saspay_journal_event), sessions
--     paid non activées bornées (saspay_unactivated_paid_sessions).
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══ §0. Prérequis : vérifier AVANT tout, enregistrer le rang 16 à la fin ═
do $$
declare
  v_max_rank integer;
  v_missing text;
begin
  if to_regclass('public.schema_migrations') is null then
    raise exception
      'Prérequis rang 16 absent : registre public.schema_migrations introuvable. Appliquer la chaîne 1 à 15 (voir supabase/ORDRE_MIGRATIONS.md) avant ce fichier.';
  end if;
  select coalesce(max(rank), 0) into v_max_rank
    from public.schema_migrations;
  if v_max_rank > 16 then
    raise exception
      'Migration migration_rang16_2026-12-14.sql (rang 16) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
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
      ('migration_rang15_2026-12-14.sql', 15)
    ) as expected(name, rank)
   where not exists (
     select 1 from public.schema_migrations m
      where m.name = expected.name and m.rank >= expected.rank);
  if v_missing is not null then
    raise exception
      'Prérequis rang 16 incomplets : migrations non enregistrées (%) — appliquer la chaîne 1 à 15 dans l''ordre. Rang 16 NON enregistré.',
      v_missing;
  end if;
  if exists (select 1 from public.schema_migrations
              where rank = 16
                and name <> 'migration_rang16_2026-12-14.sql') then
    raise exception
      'Registre incohérent : un autre fichier occupe déjà le rang 16. Voir supabase/ORDRE_MIGRATIONS.md.';
  end if;
  if to_regclass('public.deliveries') is null
     or to_regclass('public.couriers') is null
     or to_regclass('public.delivery_offers') is null
     or to_regclass('public.saspay_sessions') is null
     or to_regclass('public.subscriptions') is null
     or to_regprocedure('public.soutra_dispatch_pending_deliveries()') is null
     or to_regprocedure('public.soutra_courier_can_take_delivery_internal(uuid,uuid)') is null
     or to_regprocedure('public.soutra_price_floor(double precision,text)') is null
     or to_regprocedure('public.soutra_haversine_km(double precision,double precision,double precision,double precision)') is null then
    raise exception
      'Prérequis rang 16 incomplets : objets des migrations 1 à 15 absents. Appliquer la chaîne complète dans l''ordre. Rang 16 NON enregistré.';
  end if;
end;
$$;

-- ═══ §1. Colonnes nouvelles ═══════════════════════════════════════════════
alter table public.deliveries
  add column if not exists pickup_confirmed_at timestamptz;
alter table public.deliveries
  add column if not exists dispatch_wave_at timestamptz;
alter table public.saspay_sessions
  add column if not exists reconcile_checked_at timestamptz;

-- L'app lit pickup_confirmed_at (bouton « le livreur a récupéré ») :
-- grant colonne explicite, comme le reste du contrat (rang 11).
grant select (pickup_confirmed_at) on public.deliveries to authenticated;

-- speed : la garde d'insertion normalise déjà, la contrainte ferme les
-- écritures directes/anciennes valeurs hors standard/urgent.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'deliveries_speed_chk'
       and conrelid = 'public.deliveries'::regclass) then
    alter table public.deliveries
      add constraint deliveries_speed_chk
      check (speed is null or speed in ('standard', 'urgent'))
      not valid;
    alter table public.deliveries validate constraint deliveries_speed_chk;
  end if;
exception
  when others then
    -- Données anciennes hors standard/urgent : ne pas bloquer tout le
    -- rang 16 pour ce mineur ; la garde d'insertion reste la barrière.
    raise notice 'deliveries_speed_chk non posée (%) : vérifier les anciennes valeurs de speed', sqlerrm;
end;
$$;

-- ═══ §2. Helpers purs : villes, rayon, plafond prix ═══════════════════════
-- Centres = src/data.ts (6 villes de l'app). Une ville hors de cette liste
-- n'a pas de centre connu : la garde de création la refuse (l'app ne
-- propose que ces 6 villes ; les dossiers livreurs d'autres villes
-- canoniques ne sont pas touchés).
create or replace function public.soutra_city_center(p_city text)
returns table (lat double precision, lng double precision)
language sql immutable set search_path = public
as $$
  select case public.soutra_normalize_city(p_city)
    when 'abidjan' then 5.3599 when 'bouake' then 7.6906
    when 'yamoussoukro' then 6.8276 when 'san pedro' then 4.7485
    when 'korhogo' then 9.4580 when 'daloa' then 6.8774
  end,
  case public.soutra_normalize_city(p_city)
    when 'abidjan' then -4.0083 when 'bouake' then -5.0300
    when 'yamoussoukro' then -5.2893 when 'san pedro' then -6.6363
    when 'korhogo' then -5.6296 when 'daloa' then -6.4503
  end
  where public.soutra_normalize_city(p_city) in
    ('abidjan', 'bouake', 'yamoussoukro', 'san pedro', 'korhogo', 'daloa');
$$;

create or replace function public.soutra_point_in_city(
  p_city text, p_lat double precision, p_lng double precision)
returns boolean
language sql stable set search_path = public
as $$
  select exists (
    select 1 from public.soutra_city_center(p_city) c
     where public.soutra_haversine_km(p_lat, p_lng, c.lat, c.lng) <= 55);
$$;

-- Plafond prix plausible : le prix officiel reste celui affiché par
-- l'app (distance routière OSRM, repli haversine × 1,35) et stocké tel
-- quel (affiché = stocké). Le serveur ne recalcule pas le tarif ; il
-- rejette seulement l'invraisemblable : multiple de 50 obligatoire,
-- plancher haversine × 1,0 (rang 14), plafond = formule sur haversine
-- × 2,2 (route très sinueuse + marge), ajusté urgent. Un prix API
-- direct à 500 000 F pour 2 km est donc refusé, sans changer le tarif
-- produit d'un seul franc.
create or replace function public.soutra_price_cap(
  p_haversine_km double precision, p_speed text)
returns integer
language sql immutable set search_path = public
as $$
  select public.soutra_price_floor(
    greatest(coalesce(p_haversine_km, 0), 0) * 2.2, p_speed);
$$;

grant execute on function public.soutra_city_center(text)
  to authenticated, service_role;
grant execute on function public.soutra_point_in_city(
  text, double precision, double precision) to authenticated, service_role;
grant execute on function public.soutra_price_cap(double precision, text)
  to authenticated, service_role;

-- ═══ §3. Throttle global de maintenance + purge ═══════════════════════════
-- soutra_throttle est PAR utilisateur : N comptes pouvaient déclencher
-- N scans de maintenance, et la table n'était jamais purgée. Les
-- fonctions de maintenance et le dispatch public passent par un
-- throttle GLOBAL (une seule ligne, acteur sentinelle), purge
-- opportuniste des lignes de plus de 30 jours. Les appels internes
-- critiques (refus, annulation, création) appellent directement la
-- fonction interne de dispatch, jamais freinés ici.
create or replace function public.soutra_throttle_global(
  p_function text, p_min_interval_seconds integer)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_sentinel constant uuid := '00000000-0000-0000-0000-000000000000';
  v_last timestamptz;
begin
  if auth.uid() is null or public.is_admin() then
    return true;
  end if;
  perform pg_advisory_xact_lock(
    hashtext('soutra_throttle_global_' || p_function));
  select last_run_at into v_last
    from public.soutra_function_throttle
   where function_name = p_function and actor_id = v_sentinel;
  if v_last is not null
     and v_last > now() - make_interval(secs => p_min_interval_seconds) then
    return false;
  end if;
  insert into public.soutra_function_throttle
    (function_name, actor_id, last_run_at)
  values (p_function, v_sentinel, now())
  on conflict (function_name, actor_id)
  do update set last_run_at = excluded.last_run_at;
  if random() < 0.01 then
    delete from public.soutra_function_throttle
     where last_run_at < now() - interval '30 days';
  end if;
  return true;
end;
$$;
revoke all on function public.soutra_throttle_global(text, integer)

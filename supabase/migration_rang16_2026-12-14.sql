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
  from public, anon, authenticated;
grant execute on function public.soutra_throttle_global(text, integer)
  to service_role;

-- ═══ §4. Dispatch : vagues non brûlées, top-up, ville/GPS cohérents ═══════
-- Avant : une vague sans offre avançait quand même (3 polls de 5 s
-- brûlaient les vagues puis ouvraient), un refus n'était pas remplacé
-- avant expiration des autres offres, un livreur hors ligne gardait son
-- offre active jusqu'à expiration, et un livreur physiquement dans une
-- autre ville recevait les offres de sa ville déclarée.
-- Maintenant :
--  • offres expirées/hors-ligne/inéligibles supersédées avant comptage ;
--  • top-up de la vague courante jusqu'à sa taille (3/5/10) avec les
--    prochains éligibles jamais offerts (refus, expiration partielle,
--    offline : remplacement immédiat) ;
--  • vague vide (personne d'éligible) : on ne brûle pas la vague, on
--    réessaie ; ouverture à tous seulement après 120 s en attente sans
--    offre possible, ou vagues 1→3 réellement offertes et épuisées ;
--  • position GPS fraîche (< 5 min) à plus de 55 km du centre de la
--    ville déclarée = pas d'offre pour cette ville.
create or replace function public.soutra_dispatch_pending_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  d        public.deliveries%rowtype;
  v_wave   integer;
  v_size   integer;
  v_active integer;
  v_made   integer;
  v_total  integer := 0;
  v_age    interval;
begin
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
    -- Hors ligne / GPS périmé / suspendu / non vérifié : l'offre ne
    -- bloque plus la vague, le top-up ci-dessous remplace le livreur.
    update public.delivery_offers o
       set status = 'superseded', responded_at = now()
      from public.couriers c
     where o.delivery_id = d.id
       and o.courier_id = c.id
       and o.status = 'offered'
       and o.expires_at > now()
       and (not c.online or c.suspended or not c.verified
            or c.last_seen_at is null
            or c.last_seen_at < now() - interval '2 minutes');

    select count(*) into v_active
      from public.delivery_offers
     where delivery_id = d.id and status = 'offered'
       and expires_at > now();
    v_age := now() - coalesce(d.pending_since, d.created_at);

    if d.dispatch_wave <= 0 then
      v_wave := 1;
    elsif v_active = 0
          and exists (select 1 from public.delivery_offers
                       where delivery_id = d.id
                         and wave = d.dispatch_wave) then
      -- Vague réellement offerte et terminée (refus/expirations) :
      -- avancer, ou ouvrir après la vague 3.
      if d.dispatch_wave >= 3 then
        update public.deliveries set dispatch_open = true where id = d.id;
        continue;
      end if;
      v_wave := d.dispatch_wave + 1;
    else
      -- Vague en cours (top-up) ou vague vide jamais offerte (réessai
      -- de la même vague, jamais brûlée par les polls).
      v_wave := d.dispatch_wave;
    end if;
    v_size := case v_wave when 1 then 3 when 2 then 5 when 3 then 10
                          else 10 end;
    if v_active >= v_size then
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
       and public.soutra_courier_can_accept_internal(c.id)
       and public.soutra_courier_can_take_delivery_internal(c.id, d.id) = 'ok'
       -- Ville déclarée ≠ position réelle : GPS frais hors rayon ville
       -- = inéligible pour cette ville (pas d'offre fantôme).
       and (cp.updated_at is null
            or cp.updated_at <= now() - interval '5 minutes'
            or public.soutra_point_in_city(d.city, cp.lat, cp.lng)
            or not exists (select 1 from public.soutra_city_center(d.city)))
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
     limit v_size - v_active
    on conflict (delivery_id, courier_id) do nothing;
    get diagnostics v_made = row_count;

    if v_made > 0 then
      update public.deliveries
         set dispatch_wave = v_wave, dispatch_wave_at = now()
       where id = d.id;
      v_total := v_total + v_made;
    elsif v_active = 0 and v_age > interval '120 seconds' then
      -- Personne d'éligible après 120 s : ouverture à tous les
      -- éligibles de la ville (accept_delivery revérifie tout).
      update public.deliveries
         set dispatch_wave = v_wave, dispatch_open = true
       where id = d.id;
    else
      -- Vague vide pas encore ouverte : mémoriser la vague tentée sans
      -- l'avancer ; le prochain dispatch réessaiera la même vague.
      update public.deliveries
         set dispatch_wave = v_wave,
             dispatch_wave_at = coalesce(dispatch_wave_at, now())
       where id = d.id;
    end if;
  end loop;

  return v_total;
end;
$$;

-- Dispatch public (polling livreur) : throttle global 2 s. Les appels
-- internes (refus, annulation, création, libération) passent par la
-- fonction interne ci-dessus, jamais freinés.
create or replace function public.dispatch_pending_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
begin
  if not public.soutra_throttle_global('dispatch_pending_deliveries', 2) then
    return 0;
  end if;
  return public.soutra_dispatch_pending_deliveries();
end;
$$;

-- ═══ §5. Requeue réelle + exclusion définitive de l'annulant ══════════════
-- Avant : après annulation livreur, les anciennes lignes d'offres
-- excluaient à vie tous les livreurs déjà offerts (pool épuisé, aucune
-- ré-offre), et le même livreur pouvait ré-accepter en dispatch ouvert
-- puis ré-annuler jusqu'à tuer définitivement la demande du client.
-- Maintenant : les offres des autres sont effacées (ré-offre possible),
-- l'annulant garde une ligne marqueur 'refused' définitive pour cette
-- demande, et accept_delivery le refuse explicitement.
create or replace function public.soutra_requeue_delivery(
  p_delivery uuid, p_exclude_courier uuid)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  delete from public.delivery_offers
   where delivery_id = p_delivery
     and (p_exclude_courier is null or courier_id <> p_exclude_courier);
  if p_exclude_courier is not null then
    insert into public.delivery_offers
      (delivery_id, courier_id, wave, status, expires_at, responded_at)
    values (p_delivery, p_exclude_courier, 0, 'refused', now(), now())
    on conflict (delivery_id, courier_id)
    do update set status = 'refused', responded_at = now(),
                  expires_at = now();
  end if;
  update public.deliveries
     set dispatch_wave = 0, dispatch_open = false,
         dispatch_wave_at = null, pickup_confirmed_at = null
   where id = p_delivery;
end;
$$;
revoke all on function public.soutra_requeue_delivery(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_requeue_delivery(uuid, uuid)
  to service_role;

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
  -- Refus/annulation antérieur sur CETTE demande : exclusion définitive,
  -- y compris en dispatch ouvert (boucle accepter→annuler fermée).
  if d.cancelled_by_courier_id = auth.uid()
     or exists (select 1 from public.delivery_offers o
                 where o.delivery_id = p_delivery
                   and o.courier_id = auth.uid()
                   and o.status = 'refused') then
    return 'previously_cancelled';
  end if;
  if not d.dispatch_open and not public.has_active_offer(p_delivery) then
    return 'not_offered';
  end if;
  -- Position GPS fraîche hors de la ville de la course : pas d'acceptation
  -- fantôme depuis une autre ville.
  if exists (select 1 from public.courier_positions cp
              where cp.courier_id = auth.uid()
                and cp.updated_at > now() - interval '5 minutes'
                and exists (select 1 from public.soutra_city_center(d.city))
                and not public.soutra_point_in_city(d.city, cp.lat, cp.lng)) then
    return 'not_eligible';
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
    update public.delivery_offers
       set status = 'superseded', responded_at = now()
     where delivery_id = p_delivery_id
       and status in ('offered', 'accepted');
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
  -- Ré-offre réelle immédiate : offres des autres effacées, annulant
  -- exclu définitivement de cette demande, dispatch relancé dans la
  -- même transaction.
  perform public.soutra_requeue_delivery(p_delivery_id, auth.uid());
  perform public.soutra_dispatch_pending_deliveries();
  return 'ok';
end;
$$;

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
  if not public.soutra_throttle_global('release_stuck_deliveries', 15) then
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
    if r.release_count >= 3 or v_deadline <= now() then
      update public.delivery_offers
         set status = 'superseded', responded_at = now()
       where delivery_id = r.id
         and status in ('offered', 'accepted');
    else
      perform public.soutra_requeue_delivery(r.id, r.courier_id);
    end if;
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

  if v_released > 0 then
    perform public.soutra_dispatch_pending_deliveries();
  end if;
  return jsonb_build_object('released', v_released, 'flagged', v_flagged,
                            'cancelled', v_cancelled);
end;
$$;

create or replace function public.expire_stale_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  v_count integer;
begin
  if not public.soutra_throttle_global('expire_stale_deliveries', 15) then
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
    -- Ses offres actives ne bloquent plus les vagues : supersédées et
    -- remplacées immédiatement par le top-up du dispatch.
    update public.delivery_offers
       set status = 'superseded', responded_at = now()
     where courier_id = auth.uid()
       and status = 'offered' and expires_at > now();
    perform public.soutra_dispatch_pending_deliveries();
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
      if v_deadline <= now() then
        update public.delivery_offers
           set status = 'superseded', responded_at = now()
         where delivery_id = r.id and status in ('offered', 'accepted');
      else
        perform public.soutra_requeue_delivery(r.id, p_courier_id);
      end if;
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

    perform public.soutra_dispatch_pending_deliveries();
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

-- ═══ §6. Avancement avec preuve, confirmations, code, contacts ════════════
-- Avant : UPDATE direct acceptee → recuperee sans aucune preuve (client
-- piégé : plus d'annulation, restitution seulement), et confirmation de
-- réception possible dès recuperee. Maintenant advance_delivery exige
-- une preuve de récupération : GPS frais (≤ 2 min) du livreur à
-- ≤ 750 m du retrait, OU confirmation explicite du client
-- (client_confirm_pickup). recuperee → en_route reste libre.
create or replace function public.advance_delivery(p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
  v_proof boolean;
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.courier_id is distinct from auth.uid() then return 'not_assigned'; end if;
  if d.status = 'recuperee' then
    update public.deliveries
       set status = 'en_route', status_since = now()
     where id = p_delivery_id;
    return 'ok';
  end if;
  if d.status <> 'acceptee' then return 'bad_status'; end if;
  v_proof := d.pickup_confirmed_at is not null
    or exists (select 1 from public.courier_positions cp
                where cp.courier_id = auth.uid()
                  and cp.updated_at > now() - interval '2 minutes'
                  and public.soutra_haversine_km(
                        cp.lat, cp.lng, d.pickup_lat, d.pickup_lng) <= 0.75);
  if not v_proof then return 'pickup_proof_required'; end if;
  update public.deliveries
     set status = 'recuperee', picked_up_at = now(), status_since = now()
   where id = p_delivery_id;
  return 'ok';
end;
$$;

create or replace function public.client_confirm_pickup(p_delivery_id uuid)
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
  if d.pickup_confirmed_at is not null then return 'already_confirmed'; end if;
  if d.status <> 'acceptee' then return 'bad_status'; end if;
  update public.deliveries set pickup_confirmed_at = now()
   where id = p_delivery_id;
  return 'ok';
end;
$$;

-- Confirmation de réception : en_route uniquement (plus recuperee).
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
      and status = 'en_route';
  get diagnostics n = row_count;
  return n > 0;
end;
$$;

-- Restitution : le client qui a récupéré son colis clôture lui-même,
-- sans attendre l'admin (avant : aucune issue côté client).
create or replace function public.client_confirm_restitution(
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
  if d.client_id is distinct from auth.uid() then return 'not_owner'; end if;
  if not (d.status::text = 'a_restituer'
          or (d.restitution_requested_at is not null
              and d.status in ('recuperee', 'en_route'))) then
    return 'bad_status';
  end if;
  update public.deliveries
     set status = 'annulee', status_since = now(),
         restitution_closed_at = now(),
         restitution_closed_by = auth.uid(),
         closed_by_admin = false,
         admin_close_reason =
           'Restitution confirmée par le client : colis récupéré.'
   where id = p_delivery_id;
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery_id
     and status in ('offered', 'accepted');
  return 'ok';
end;
$$;

-- Code : impasse après 20 échecs (5 essais × (1 + 3 déverrouillages
-- client)) fermée par un déverrouillage ADMIN avec motif obligatoire,
-- tracé dans support_reports. La limite client reste inchangée.
create or replace function public.admin_unlock_confirmation_code(
  p_delivery_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  if not public.is_admin() then return 'not_admin'; end if;
  if length(trim(coalesce(p_reason, ''))) < 3 then
    return 'reason_required';
  end if;
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.status in ('livree', 'annulee') then return 'already_closed'; end if;
  if d.code_attempts < 5 then return 'not_locked'; end if;
  update public.deliveries
     set code_attempts = 0, code_unlocks = code_unlocks + 1,
         code_help_requested_at = null
   where id = p_delivery_id;
  insert into public.support_reports
    (reporter_id, delivery_id, category, message, status)
  values
    (auth.uid(), p_delivery_id, 'code_deverrouillage_admin',
     'Déverrouillage admin de la saisie du code (livraison '
       || p_delivery_id::text || ') : ' || left(trim(p_reason), 900),
     'nouveau');
  return 'ok';
end;
$$;

revoke all on function public.advance_delivery(uuid) from public, anon;
revoke all on function public.client_confirm_pickup(uuid) from public, anon;
revoke all on function public.client_confirm_restitution(uuid)
  from public, anon;
revoke all on function public.admin_unlock_confirmation_code(uuid, text)
  from public, anon;
grant execute on function public.advance_delivery(uuid) to authenticated;
grant execute on function public.client_confirm_pickup(uuid)
  to authenticated;
grant execute on function public.client_confirm_restitution(uuid)
  to authenticated;
grant execute on function public.admin_unlock_confirmation_code(uuid, text)
  to authenticated;

-- Contacts fenêtrés (voir §6).
create or replace function public.get_delivery_contact(p_delivery uuid)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
  v_client_name text;  v_client_phone text;
  v_courier_name text; v_courier_phone text; v_plate text;
begin
  select * into d from public.deliveries where id = p_delivery;
  if not found then return null; end if;
  if not (d.client_id = auth.uid()
          or coalesce(d.courier_id = auth.uid(), false)
          or public.is_admin()) then
    return null;
  end if;
  -- Fenêtre de contact : les téléphones ne restent pas accessibles des
  -- mois après la clôture. Course active/en attente, ou fermée depuis
  -- moins de 24 h (litige immédiat) ; admin toujours.
  if not public.is_admin()
     and d.status in ('livree', 'annulee')
     and coalesce(d.delivered_at, d.status_since, d.created_at)
         < now() - interval '24 hours' then
    return null;
  end if;
  select p.name, p.phone into v_client_name, v_client_phone
    from public.profiles p where p.id = d.client_id;
  if d.courier_id is not null then
    select p.name, p.phone into v_courier_name, v_courier_phone
      from public.profiles p where p.id = d.courier_id;
    select c.plate into v_plate from public.couriers c where c.id = d.courier_id;
  end if;
  return jsonb_build_object(
    'recipient_name',  d.recipient_name,
    'recipient_phone', d.recipient_phone,
    'client_name',     v_client_name,
    'client_phone',    v_client_phone,
    'courier_name',    v_courier_name,
    'courier_phone',   v_courier_phone,
    'courier_plate',   v_plate
  );
end;
$$;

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

-- §8. Transitions directes fermées, preuve photo bornée.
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
    -- acceptee → recuperee et recuperee → en_route : RPC
    -- advance_delivery uniquement (preuve de récupération, §6).
    -- L'UPDATE direct est fermé.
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
  new.pickup_confirmed_at     := old.pickup_confirmed_at;
  new.dispatch_wave_at        := old.dispatch_wave_at;
  -- Preuve photo bornée : data URL image ou URL https, taille app
  -- (3 000 000 caractères) + marge, jamais un blob arbitraire.
  if new.delivery_proof_url is distinct from old.delivery_proof_url
     and new.delivery_proof_url is not null then
    if length(new.delivery_proof_url) > 3200000
       or not (new.delivery_proof_url like 'data:image/%'
               or new.delivery_proof_url like 'https://%') then
      raise exception 'Photo de preuve invalide ou trop lourde';
    end if;
    if auth.uid() is distinct from old.courier_id
       and not public.is_admin() then
      raise exception 'Photo de preuve réservée au livreur de la course';
    end if;
  end if;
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

-- Adresses favorites bornées : longueurs, coordonnées valides ensemble,
-- 20 adresses maximum par utilisateur, propriétaire forcé.
create or replace function public.saved_addresses_guard()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_count integer;
begin
  if not public.soutra_is_trusted() and auth.uid() is not null then
    new.client_id := auth.uid();
  end if;
  if length(trim(coalesce(new.address_text, ''))) not between 1 and 400
     or length(trim(coalesce(new.label, ''))) not between 1 and 30 then
    raise exception 'Adresse favorite invalide ou trop longue';
  end if;
  if (new.lat is null) <> (new.lng is null)
     or (new.lat is not null
         and (new.lat not between -90 and 90
              or new.lng not between -180 and 180)) then
    raise exception 'Coordonnées d''adresse favorite invalides';
  end if;
  if tg_op = 'INSERT' then
    perform pg_advisory_xact_lock(
      hashtext('soutra_saved_addresses_' || new.client_id::text));
    select count(*) into v_count
      from public.saved_addresses where client_id = new.client_id;
    if v_count >= 20 then
      raise exception 'Adresses favorites : 20 maximum. Supprime une adresse avant d''en ajouter une autre.';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists saved_addresses_guard on public.saved_addresses;
create trigger saved_addresses_guard
  before insert or update on public.saved_addresses
  for each row execute function public.saved_addresses_guard();

-- §9. Promo illimitée bornée par expiration obligatoire.
alter table public.promo_codes alter column max_uses drop not null;
create or replace function public.promo_codes_guard()
returns trigger
language plpgsql set search_path = public
as $$
begin
  -- max_uses null = illimité, borné par l'expiration obligatoire
  -- ci-dessous (l'UI admin le propose ; avant, le SQL le rejetait).
  if new.max_uses is not null and new.max_uses <= 0 then
    raise exception 'Code promo : nombre d''utilisations maximum invalide';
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
     or (v_promo.max_uses is not null
         and v_promo.uses_count >= v_promo.max_uses)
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
  -- CGNAT mobile CI : des centaines d'utilisateurs partagent une IP.
  -- 30/h bloquait des inscriptions légitimes ; le quota téléphone
  -- (5/h) reste la garde principale, l'IP ne borne que l'abus massif.
  -- IP inconnue : aucun bucket commun (sinon tous les inconnus se
  -- bloquent entre eux), seul le quota téléphone s'applique.
  if coalesce(nullif(trim(p_ip), ''), 'unknown') <> 'unknown'
     and v_ip_count >= 300 then
    return jsonb_build_object('allowed', false, 'reason', 'ip');
  end if;
  select count(*) into v_phone_count
    from public.register_attempts
   where kind = 'phone' and key_hash = v_phone_hash
     and attempted_at > now() - interval '1 hour';
  if v_phone_count >= 5 then
    return jsonb_build_object('allowed', false, 'reason', 'phone');
  end if;
  if coalesce(nullif(trim(p_ip), ''), 'unknown') <> 'unknown' then
    insert into public.register_attempts (kind, key_hash)
    values ('ip', v_ip_hash);
  end if;
  insert into public.register_attempts (kind, key_hash)
  values ('phone', v_phone_hash);
  -- Purge opportuniste bornée (rétention 2 h, ~1 appel sur 100).
  if random() < 0.01 then
    delete from public.register_attempts
     where attempted_at < now() - interval '2 hours';
  end if;
  return jsonb_build_object('allowed', true, 'reason', null);
end;
$$;

-- ═══ §10. Annuaire fermé ══════════════════════════════════════════════════
-- Avant : tout compte authentifié listait profils et fiches de TOUS les
-- livreurs vérifiés (nom, plaque, zone, ville, note, code parrain,
-- annulations, en ligne). Maintenant : soi, admin, vis-à-vis d'une
-- course uniquement. La carte des collègues et les noms clients des
-- demandes non assignées se réduisent d'autant (vie privée d'abord ;
-- l'offre reste affichable sans nom client, les contacts passent par
-- get_delivery_contact).
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated
  using (
    id = auth.uid()
    or public.is_admin()
    or exists (select 1 from public.deliveries d
                where (d.client_id = profiles.id and d.courier_id = auth.uid())
                   or (d.courier_id = profiles.id and d.client_id = auth.uid()))
  );

drop policy if exists couriers_select on public.couriers;
create policy couriers_select on public.couriers
  for select to authenticated
  using (
    id = auth.uid()
    or public.is_admin()
    or exists (select 1 from public.deliveries d
                where d.courier_id = couriers.id and d.client_id = auth.uid())
  );

-- ═══ §11. SasPay : remboursement atomique, journal, checkout borné ═════════
-- Remboursement : avant, claim puis écritures séparées session →
-- abonnement → livreur ; un échec après le retrait rendait le claim
-- réclamable et le rejeu retirait les jours une deuxième fois.
-- Maintenant une seule transaction : clé d'idempotence insérée, jours
-- retirés (crédit différé d'abord), session refunded, livreur hors
-- ligne si désactivé. Conflit de clé = doublon, aucun second retrait.
create table if not exists public.saspay_refunds (
  refund_key   text primary key,
  session_id   text,
  courier_id   uuid not null references public.couriers (id) on delete cascade,
  days_removed integer not null,
  deactivated  boolean not null default false,
  created_at   timestamptz not null default now()
);
alter table public.saspay_refunds enable row level security;
revoke all on table public.saspay_refunds from public, anon, authenticated;
grant select, insert, update, delete on table public.saspay_refunds
  to service_role;

create or replace function public.saspay_apply_refund(
  p_refund_key text, p_session_id text, p_courier uuid, p_days integer)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_days integer := least(366, greatest(1, coalesce(p_days, 30)));
  v_inserted integer;
  v_sub record;
  v_deferred integer;
  v_from_deferred integer;
  v_remaining integer;
  v_new_ends timestamptz;
  v_new_deferred integer;
  v_still_active boolean;
  v_deactivated boolean := false;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  insert into public.saspay_refunds
    (refund_key, session_id, courier_id, days_removed)
  values (p_refund_key, p_session_id, p_courier, v_days)
  on conflict (refund_key) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    return jsonb_build_object('applied', false, 'duplicate', true,
                              'deactivated', false);
  end if;
  if p_session_id is not null then
    update public.saspay_sessions
       set status = 'refunded', updated_at = now()
     where session_id = p_session_id;
  end if;
  select * into v_sub
    from public.subscriptions
   where courier_id = p_courier
     and status in ('actif', 'suspendu')
     and ends_at is not null
     and ends_at + make_interval(days => coalesce(deferred_days, 0)) > now()
   order by ends_at + make_interval(days => coalesce(deferred_days, 0)) desc
   limit 1
   for update;
  if found then
    v_deferred := greatest(0, coalesce(v_sub.deferred_days, 0));
    v_from_deferred := least(v_deferred, v_days);
    v_remaining := v_days - v_from_deferred;
    v_new_ends := greatest(now(),
      v_sub.ends_at - make_interval(days => v_remaining));
    v_new_deferred := v_deferred - v_from_deferred;
    v_still_active :=
      v_new_ends + make_interval(days => v_new_deferred)
        > now() + interval '60 seconds';
    update public.subscriptions
       set ends_at = v_new_ends,
           deferred_days = v_new_deferred,
           status = case when v_still_active then status
                         else 'inactif'::subscription_status end,
           frozen_since = case when v_still_active then frozen_since
                               else null end,
           suspension_frozen_since =
             case when v_still_active then suspension_frozen_since
                  else null end
     where id = v_sub.id;
    v_deactivated := not v_still_active;
  end if;
  if v_deactivated then
    update public.couriers set online = false where id = p_courier;
    update public.saspay_refunds set deactivated = true
     where refund_key = p_refund_key;
  end if;
  return jsonb_build_object('applied', true, 'duplicate', false,
                            'deactivated', v_deactivated);
end;
$$;
revoke all on function public.saspay_apply_refund(text, text, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.saspay_apply_refund(text, text, uuid, integer)
  to service_role;

-- Journal webhook : l'outcome final remplace l'outcome initial
-- (unmatched/failed → processed/refunded) sans écraser la preuve brute
-- du premier événement. Avant, l'upsert ignoreDuplicates figeait le
-- journal sur le premier outcome.
create or replace function public.saspay_journal_event(
  p_event text, p_transaction_id text, p_transaction_reference text,
  p_session_id text, p_courier uuid, p_amount numeric, p_currency text,
  p_network text, p_outcome text, p_raw jsonb)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  if p_transaction_reference is null or trim(p_transaction_reference) = '' then
    insert into public.saspay_events
      (event, transaction_id, transaction_reference, session_id,
       courier_id, amount, currency, network, outcome, raw, updated_at)
    values
      (p_event, p_transaction_id, null, p_session_id, p_courier,
       p_amount, p_currency, p_network, p_outcome, p_raw, now());
    return;
  end if;
  insert into public.saspay_events
    (event, transaction_id, transaction_reference, session_id,
     courier_id, amount, currency, network, outcome, raw, updated_at)
  values
    (p_event, p_transaction_id, p_transaction_reference, p_session_id,
     p_courier, p_amount, p_currency, p_network, p_outcome, p_raw, now())
  on conflict (transaction_reference) do update
    set outcome = excluded.outcome,
        session_id = coalesce(excluded.session_id, saspay_events.session_id),
        courier_id = coalesce(excluded.courier_id, saspay_events.courier_id),
        transaction_id = coalesce(excluded.transaction_id,
                                  saspay_events.transaction_id),
        updated_at = now();
end;
$$;
revoke all on function public.saspay_journal_event(
  text, text, text, text, uuid, numeric, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.saspay_journal_event(
  text, text, text, text, uuid, numeric, text, text, text, jsonb)
  to service_role;

-- Checkout : sessions paid non activées BORNÉES côté SQL (avant, tout
-- l'historique paid du livreur était lu et comparé en mémoire).
create or replace function public.saspay_unactivated_paid_sessions(
  p_courier uuid)
returns table (
  session_id text, transaction_reference text, transaction_id text,
  amount numeric, currency text)
language plpgsql stable security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  return query
    select s.session_id, s.transaction_reference, s.transaction_id,
           s.amount, s.currency
      from public.saspay_sessions s
     where s.courier_id = p_courier
       and s.status = 'paid'
       and not exists (
         select 1 from public.payment_activations a
          where a.courier_id = p_courier
            and a.payment_ref in (s.transaction_reference,
                                  s.transaction_id, s.session_id))
     order by s.paid_at desc nulls last
     limit 20;
end;
$$;
revoke all on function public.saspay_unactivated_paid_sessions(uuid)
  from public, anon, authenticated;
grant execute on function public.saspay_unactivated_paid_sessions(uuid)
  to service_role;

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

-- ═══ Enregistrement du rang 16 (toute fin, après succès de tout) ══════════
insert into public.schema_migrations (name, rank)
values ('migration_rang16_2026-12-14.sql', 16)
on conflict (name) do update set rank = excluded.rank;

select
  exists (select 1 from public.schema_migrations
           where name = 'migration_rang16_2026-12-14.sql'
             and rank = 16) as rang_16_enregistre,
  to_regprocedure('public.advance_delivery(uuid)') is not null
    as advance_delivery_presente,
  to_regprocedure('public.client_confirm_pickup(uuid)') is not null
    as client_confirm_pickup_presente,
  to_regprocedure('public.client_confirm_restitution(uuid)') is not null
    as client_confirm_restitution_presente,
  to_regprocedure('public.admin_unlock_confirmation_code(uuid,text)')
    is not null as admin_unlock_presente,
  to_regprocedure('public.saspay_apply_refund(text,text,uuid,integer)')
    is not null as saspay_apply_refund_presente,
  has_function_privilege('authenticated',
    'public.advance_delivery(uuid)', 'execute') as advance_auth,
  has_function_privilege('authenticated',
    'public.soutra_requeue_delivery(uuid,uuid)', 'execute')
    as requeue_interne_fermee,
  has_function_privilege('authenticated',
    'public.saspay_apply_refund(text,text,uuid,integer)', 'execute')
    as refund_ferme_auth;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin rang 16. Étapes suivantes (hors SQL), MÊME fenêtre :
--   1. Redéployer les 4 Edge Functions (CORS ai.studio, Gemini strict,
--      remboursement atomique, réconciliation rotative, journal final,
--      checkout borné, hosts/API base validés).
--   2. Republier l'app (advance via RPC, offres globales, GPS perdu
--      visible, confirmations pickup/restitution, admin refus/déverrouillage).
--   3. Générer et publier l'APK 1.3 (versionCode 4) : intents geo:/
--      ACTION_SEND sur l'origine ai.studio, session conservée.
--   4. Test réel bout en bout : inscription → IA auto → paiement →
--      en ligne → commande → offre → récupération prouvée → code 6 chiffres.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ne jamais réappliquer ce fichier (rang 9) après une migration de rang
-- supérieur : cela régresserait silencieusement les protections récentes
-- (activation manuelle rouverte, code/téléphone relisibles, index 1-course
-- recréé...). Voir supabase/ORDRE_MIGRATIONS.md.
do $$
declare
  v_max_rank integer;
begin
  if to_regclass('public.schema_migrations') is not null then
    execute 'select coalesce(max(rank), 0) from public.schema_migrations'
      into v_max_rank;
    if v_max_rank > 9 then
      raise exception
        'Migration migration_dispatch_yango.sql (rang 9) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration « Dispatch comme Yango, en mieux »
-- ═══════════════════════════════════════════════════════════════════════════
-- À appliquer dans Supabase Dashboard → SQL Editor, APRÈS, dans cet ordre :
--   schema.sql → migration_v4.sql → migration_securite.sql →
--   migration_saspay.sql → migration_expiration_15min.sql →
--   migration_corrections_2026-12-14.sql → migration_validation_*.sql →
--   CE FICHIER (migration_dispatch_yango.sql)
-- Idempotente : ré-exécutable sans dommage.
-- ⚠️ Republier l'app EN MÊME TEMPS : après cette migration, une demande en
-- attente n'est plus visible/acceptable par tous les livreurs de la ville,
-- seulement par les livreurs OFFERTS (vagues) ou, en liste ouverte
-- (dispatch_open), par tout livreur éligible. L'acceptation directe par
-- UPDATE est fermée : seule la RPC accept_delivery accepte.
--
-- RÈGLES DU DISPATCH
--   • Vitesses : 'standard' / 'urgent' (deliveries.speed, défaut standard).
--   • Prix (100 % livreur, 0 % commission, les deux vitesses) :
--       standard = max(800,  plafond50(600 + 90 × km_route_estimée))
--       urgent   = max(1200, plafond50(standard × 1,5))
--     Plancher serveur recalculé à l'insertion depuis les coordonnées :
--     km_route_estimée = haversine(retrait, livraison) × 1,25. Le prix
--     fourni par l'app (distance OSRM) est conservé s'il est au-dessus du
--     plancher, borné à 500 000 F comme avant.
--   • Offres par vagues aux livreurs éligibles (courier_can_accept vrai,
--     même ville que la demande, jamais le client lui-même, et compatible
--     multi-courses) : vague 1 = 3 livreurs, vague 2 = 5 suivants,
--     vague 3 = 10 suivants, ensuite dispatch_open = true (liste de
--     secours : tout livreur éligible peut accepter). Si plus aucun
--     livreur éligible jamais offert (y compris zéro au départ), la
--     demande passe directement en liste ouverte.
--   • Tri des livreurs : position GPS fraîche (< 5 min) d'abord, par
--     distance haversine au retrait croissante ; puis sans position
--     fraîche, par last_seen_at décroissant. distance_km de l'offre =
--     distance haversine si position fraîche, sinon NULL (jamais inventée).
--   • Une offre expire après 30 secondes. Refuser ou laisser expirer est
--     GRATUIT : aucune pénalité, aucun compteur punitif, jamais.
--   • Multi-courses : 2 courses actives maximum (acceptee/recuperee/
--     en_route), standard uniquement des deux côtés. Urgent = SOLO : si
--     la nouvelle course OU une course active est urgente, il faut
--     0 course active. Avec 1 active standard + 1 nouvelle standard, le
--     détour estimé doit passer : pour CHAQUE course, retard d'arrivée
--     estimé ≤ 15 min OU ≤ 30 % de son trajet direct (estimation honnête :
--     haversine × 1,25 à 25 km/h, tous les ordres de points restants
--     énumérés en respectant retrait avant livraison, départ = position
--     fraîche du livreur sinon retrait de la course active ; on retient
--     l'ordre qui minimise le pire retard normalisé
--     retard / max(15 min, 30 % du direct)).
--   • L'ancien index « 1 course active max » est retiré ; le garde
--     courier_can_take_delivery + le verrou ligne livreur dans
--     accept_delivery sérialisent le multi-courses.
--   • Expiration 15 min, validation avant paiement et validation IA sont
--     inchangées. Annulation livreur / libération course coincée :
--     dispatch remis à zéro (vague 0, liste fermée, offres superseded)
--     quand la course repart en attente.
-- ═══════════════════════════════════════════════════════════════════════════

create extension if not exists "pgcrypto";

-- Session de migration = session de confiance pour les triggers de
-- protection (même convention que migration_corrections_2026-12-14).
select set_config('soutra.trusted', 'true', false);

-- ═══ §1. Colonnes dispatch + table des offres ═════════════════════════════

alter table public.deliveries
  add column if not exists speed text not null default 'standard'
    check (speed in ('standard', 'urgent')),
  add column if not exists dispatch_wave integer not null default 0,
  add column if not exists dispatch_open boolean not null default false;

-- Si les colonnes existaient déjà sans contrainte (application partielle),
-- poser la contrainte de vitesse si elle manque.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.deliveries'::regclass
       and conname = 'deliveries_speed_check'
  ) then
    alter table public.deliveries
      add constraint deliveries_speed_check
      check (speed in ('standard', 'urgent'));
  end if;
end;
$$;

-- Modèle de grants existant : SELECT table révoqué pour authenticated,
-- SELECT re-granté colonne par colonne (hors colonnes sensibles). Les
-- nouvelles colonnes ne sont donc PAS lisibles tant qu'on ne les grante
-- pas explicitement. INSERT/UPDATE restent au niveau table (RLS + triggers
-- de garde font le tri) : le client peut envoyer speed à la création,
-- dispatch_wave/dispatch_open sont forcés par le garde d'insertion et
-- figés ensuite pour les utilisateurs ordinaires.
grant select (speed, dispatch_wave, dispatch_open)
  on table public.deliveries to authenticated;
revoke all on table public.deliveries from public, anon;

-- Offres de dispatch : une ligne par (demande, livreur) — un livreur ne
-- reçoit jamais deux fois la même demande (unique), même après un reset
-- dispatch : il retrouve l'accès via la liste ouverte (dispatch_open).
create table if not exists public.delivery_offers (
  id          uuid primary key default gen_random_uuid(),
  delivery_id uuid not null references public.deliveries (id) on delete cascade,
  courier_id  uuid not null references public.couriers (id) on delete cascade,
  wave        integer not null,
  status      text not null default 'offered'
              check (status in ('offered', 'accepted', 'refused',
                                'expired', 'superseded')),
  distance_km double precision,
  offered_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  responded_at timestamptz,
  unique (delivery_id, courier_id)
);

create index if not exists idx_delivery_offers_delivery_status
  on public.delivery_offers (delivery_id, status, expires_at);
create index if not exists idx_delivery_offers_courier_status
  on public.delivery_offers (courier_id, status, expires_at);

-- Accès RPC uniquement : RLS activée, aucun grant direct.
alter table public.delivery_offers enable row level security;
revoke all on table public.delivery_offers from public, anon, authenticated;
grant select, insert, update, delete
  on table public.delivery_offers to service_role;

-- Multi-courses : l'ancien index « 1 course active max par livreur »
-- disparaît (remplacé par le garde courier_can_take_delivery, max 2).
drop index if exists public.idx_deliveries_one_active_per_courier;

-- ═══ §2. Helpers distance / prix / offre active ═══════════════════════════

-- Distance haversine en km (même formule que l'app et le garde insertion).
create or replace function public.soutra_haversine_km(
  p_lat1 double precision, p_lng1 double precision,
  p_lat2 double precision, p_lng2 double precision)
returns double precision
language sql immutable set search_path = public
as $$
  select case
    when p_lat1 is null or p_lng1 is null or p_lat2 is null or p_lng2 is null
      then null
    else 6371 * 2 * asin(least(1, sqrt(greatest(0,
        power(sin(radians(p_lat2 - p_lat1) / 2), 2)
        + cos(radians(p_lat1)) * cos(radians(p_lat2))
          * power(sin(radians(p_lng2 - p_lng1) / 2), 2)
      ))))
  end;
$$;
revoke all on function public.soutra_haversine_km(
  double precision, double precision, double precision, double precision)
  from public, anon;
grant execute on function public.soutra_haversine_km(
  double precision, double precision, double precision, double precision)
  to authenticated, service_role;

-- Durée estimée d'un trajet direct, en minutes : haversine × 1,25
-- (route estimée) à 25 km/h (moto en ville, estimation prudente).
create or replace function public.soutra_leg_minutes(
  p_lat1 double precision, p_lng1 double precision,
  p_lat2 double precision, p_lng2 double precision)
returns double precision
language sql immutable set search_path = public
as $$
  select public.soutra_haversine_km(p_lat1, p_lng1, p_lat2, p_lng2)
         * 1.25 / 25.0 * 60.0;
$$;
revoke all on function public.soutra_leg_minutes(
  double precision, double precision, double precision, double precision)
  from public, anon;
grant execute on function public.soutra_leg_minutes(
  double precision, double precision, double precision, double precision)
  to authenticated, service_role;

-- Plancher de prix serveur depuis la distance HAVERSINE retrait→livraison :
--   standard = max(800,  plafond50(600 + 90 × haversine × 1,25))
--   urgent   = max(1200, plafond50(standard × 1,5))
create or replace function public.soutra_price_floor(
  p_haversine_km double precision, p_speed text)
returns integer
language plpgsql immutable set search_path = public
as $$
declare
  v_standard integer;
begin
  v_standard := greatest(800,
    ceil((600 + 90 * greatest(coalesce(p_haversine_km, 0), 0) * 1.25)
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

-- Le livreur connecté a-t-il une offre ACTIVE sur cette demande ?
-- SECURITY DEFINER indispensable : authenticated n'a aucun grant direct sur
-- delivery_offers, une sous-requête dans la politique RLS échouerait.
create or replace function public.has_active_offer(p_delivery uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.delivery_offers o
     where o.delivery_id = p_delivery
       and o.courier_id = auth.uid()
       and o.status = 'offered'
       and o.expires_at > now()
  );
$$;
revoke all on function public.has_active_offer(uuid) from public, anon;
grant execute on function public.has_active_offer(uuid)
  to authenticated, service_role;

-- ═══ §3. Garde multi-courses ══════════════════════════════════════════════
-- Retourne : 'ok' | 'urgent_solo' | 'max_courses' | 'detour_too_big'
--            | 'not_eligible'
-- (not_eligible : demande introuvable, courier_can_accept faux, ville
-- différente, ou le livreur est le client de la demande.)
-- L'urgent est tranché avant le max : avec une course urgente en jeu et
-- au moins une course active, la réponse est toujours 'urgent_solo'.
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

-- ═══ §4. Dispatch par vagues ══════════════════════════════════════════════
-- Pour chaque demande en attente non expirée (pending_since > now-15 min)
-- pas encore en liste ouverte : expire les offres dépassées, et si aucune
-- offre active ne reste, crée la vague suivante (3, puis 5, puis 10
-- livreurs éligibles jamais offerts) ou passe en liste ouverte
-- (dispatch_open) après la vague 3 ou s'il ne reste aucun éligible jamais
-- offert. Retourne le nombre d'offres créées.
-- Verrou ligne par demande (skip locked) : pas de doublon en concurrence,
-- un dispatch concurrent saute simplement les demandes déjà traitées.
create or replace function public.dispatch_pending_deliveries()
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
       and coalesce(pending_since, created_at) > now() - interval '15 minutes'
     order by coalesce(pending_since, created_at)
     for update skip locked
  loop
    -- Offres dépassées : expirées, gratuitement, sans pénalité.
    update public.delivery_offers
       set status = 'expired', responded_at = now()
     where delivery_id = d.id
       and status = 'offered'
       and expires_at <= now();

    -- Une vague est encore en cours : on la laisse vivre ses 30 s.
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
      -- Vagues 1-3 épuisées : liste de secours ouverte à tout éligible.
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
      -- Plus aucun éligible jamais offert (ou zéro dès le départ) :
      -- liste ouverte immédiate, la vague n'avance pas.
      update public.deliveries set dispatch_open = true where id = d.id;
    else
      update public.deliveries set dispatch_wave = v_wave where id = d.id;
      v_total := v_total + v_made;
    end if;
  end loop;

  return v_total;
end;
$$;
revoke all on function public.dispatch_pending_deliveries() from public, anon;
grant execute on function public.dispatch_pending_deliveries()
  to authenticated, service_role;

-- Mes offres actives. Déclenche d'abord un dispatch : quand un livreur
-- regarde, les vagues avancent (offres expirées → vague suivante) sans
-- attendre le cron.
create or replace function public.get_my_offers()
returns table (delivery_id uuid, wave integer, offered_at timestamptz,
               expires_at timestamptz, distance_km double precision)
language plpgsql security definer set search_path = public
as $$
begin
  perform public.dispatch_pending_deliveries();
  return query
    select o.delivery_id, o.wave, o.offered_at, o.expires_at, o.distance_km
      from public.delivery_offers o
      join public.deliveries d on d.id = o.delivery_id
     where o.courier_id = auth.uid()
       and o.status = 'offered'
       and o.expires_at > now()
       and d.status = 'en_attente'
     order by o.expires_at;
end;
$$;
revoke all on function public.get_my_offers() from public, anon;
grant execute on function public.get_my_offers()
  to authenticated, service_role;

-- Refus d'une offre : GRATUIT, aucune pénalité, aucun compteur.
-- Retourne 'ok' si une offre active a été refusée, sinon 'not_offered'.
-- Après un refus, relance le dispatch : si c'était la dernière offre
-- active, la vague suivante part immédiatement.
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
  perform public.dispatch_pending_deliveries();
  return 'ok';
end;
$$;
revoke all on function public.refuse_offer(uuid) from public, anon;
grant execute on function public.refuse_offer(uuid) to authenticated;

-- Acceptation : UNIQUEMENT par cette RPC (politique d'UPDATE direct
-- supprimée au §7). Verrouille la ligne demande PUIS la ligne livreur :
-- deux acceptations simultanées du même livreur sont sérialisées, le
-- garde multi-courses voit toujours l'état réel.
-- Retourne : 'ok' | 'not_found' | 'already_taken' | 'expired'
--   | 'own_delivery' | 'not_eligible' | 'not_offered'
--   | 'urgent_solo' | 'max_courses' | 'detour_too_big'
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
  if coalesce(d.pending_since, d.created_at)
       <= now() - interval '15 minutes' then
    return 'expired';
  end if;
  if d.client_id = auth.uid() then return 'own_delivery'; end if;

  -- Verrou livreur (sérialise le multi-courses de CE livreur).
  select city into v_city from public.couriers
   where id = auth.uid() for update;
  if not found then return 'not_eligible'; end if;
  if not public.courier_can_accept(auth.uid())
     or v_city is distinct from d.city then
    return 'not_eligible';
  end if;

  -- Il faut une offre active pour moi, sauf liste ouverte.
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

  -- Mon offre active devient acceptée ; les autres offres actives sont
  -- superseded, celles déjà dépassées sont marquées expirées (honnête).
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

-- État du dispatch pour l'écran client (« on cherche un livreur… ») :
-- {wave, offered_count, active_offers, dispatch_open}. offered_count est
-- le vrai nombre de livreurs distincts ayant reçu une offre. Réservé au
-- client propriétaire, à l'admin, au livreur offert ou assigné ; sinon
-- NULL. Déclenche d'abord un dispatch pour un état à jour.
create or replace function public.get_dispatch_status(p_delivery uuid)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  perform public.dispatch_pending_deliveries();

  select * into d from public.deliveries where id = p_delivery;
  if not found then return null; end if;
  -- coalesce indispensable : courier_id NULL rendrait le NOT(...) NULL,
  -- donc faux en plpgsql, et un étranger passerait.
  if not (d.client_id = auth.uid()
          or coalesce(d.courier_id = auth.uid(), false)
          or public.is_admin()
          or exists (select 1 from public.delivery_offers o
                      where o.delivery_id = p_delivery
                        and o.courier_id = auth.uid())) then
    return null;
  end if;

  return jsonb_build_object(
    'wave', d.dispatch_wave,
    'offered_count', (select count(distinct courier_id)
                        from public.delivery_offers
                       where delivery_id = p_delivery),
    'active_offers', (select count(*)
                        from public.delivery_offers
                       where delivery_id = p_delivery
                         and status = 'offered'
                         and expires_at > now()),
    'dispatch_open', d.dispatch_open);
end;
$$;
revoke all on function public.get_dispatch_status(uuid) from public, anon;
grant execute on function public.get_dispatch_status(uuid)
  to authenticated, service_role;

-- ═══ §5. Gardes insertion / mise à jour (repris des corrections 14 déc.) ══

-- À l'insertion, le serveur impose TOUT ce qui compte (inchangé), plus :
-- speed validée (défaut 'standard', rejet si autre valeur), plancher de
-- prix selon la vitesse, dispatch_wave = 0 et dispatch_open = false quoi
-- que le client envoie.
create or replace function public.deliveries_insert_guard()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_km double precision;
  v_floor integer;
  v_pending integer;
begin
  -- Bornes de saisie (rejet explicite plutôt que troncature silencieuse).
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

  -- Vitesse : défaut standard, seules 'standard' / 'urgent' sont admises.
  new.speed := coalesce(nullif(trim(lower(coalesce(new.speed, ''))), ''),
                        'standard');
  if new.speed not in ('standard', 'urgent') then
    raise exception 'Vitesse invalide (standard ou urgent)';
  end if;

  -- Distance haversine (km), majorée × 1,25 pour approcher la route.
  -- Plancher selon la vitesse : standard max(800, plafond50(600+90×km)) ;
  -- urgent max(1200, plafond50(standard × 1,5)).
  v_km := public.soutra_haversine_km(new.pickup_lat, new.pickup_lng,
                                     new.dropoff_lat, new.dropoff_lng);
  if v_km < 0.2 then
    raise exception 'Le départ et l''arrivée sont trop proches (moins de 200 m)';
  end if;
  v_floor := public.soutra_price_floor(v_km, new.speed);
  new.price := least(500000, greatest(coalesce(new.price, 0), v_floor));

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
  new.created_at := now();
  new.pending_since := now();
  new.status_since := now();
  if new.confirmation_code is null
     or new.confirmation_code !~ '^[0-9]{6}$' then
    new.confirmation_code := lpad(
      ((('x' || substr(encode(gen_random_bytes(3), 'hex'), 1, 6))::bit(24)::integer)
        % 1000000)::text, 6, '0');
  end if;
  new.tracking_token := encode(gen_random_bytes(16), 'hex');

  -- Anti-spam : 5 demandes en attente max par client (verrou consultatif
  -- par client pour tenir en concurrence).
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

-- Mises à jour : transitions de statut fermées pour les utilisateurs
-- ordinaires, champs sensibles figés (adresses, destinataire, prix, code,
-- et désormais speed / dispatch_wave / dispatch_open), status_since tenu
-- par le serveur. CHANGEMENT dispatch : l'acceptation directe
-- (en_attente → acceptee en UPDATE) n'est plus une transition autorisée,
-- même si une politique la rouvrait par erreur : seule la RPC
-- accept_delivery (appel de confiance) accepte. Le livreur assigné ne
-- peut que : acceptee → recuperee → en_route, joindre la photo de preuve
-- et demander de l'aide sur le code. Le client ne peut en direct
-- qu'annuler une demande en attente.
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

  -- Transitions autorisées en écriture directe (acceptation exclue).
  if new.status is distinct from old.status then
    if old.status = 'en_attente' and new.status = 'annulee'
       and old.client_id = auth.uid() then
      null;  -- annulation client d'une demande en attente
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
  -- Le livreur ne change jamais en écriture directe (RPC uniquement).
  if new.courier_id is distinct from old.courier_id then
    raise exception 'Changement de livreur non autorisé';
  end if;
  if new.courier_id is not null and new.courier_id = new.client_id then
    raise exception 'Auto-acceptation interdite';
  end if;

  -- Champs figés pour les utilisateurs ordinaires.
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
  new.code_attempts           := old.code_attempts;
  new.code_unlocks            := old.code_unlocks;
  new.client_confirmed        := old.client_confirmed;
  new.closed_by_admin         := old.closed_by_admin;
  new.admin_close_reason      := old.admin_close_reason;
  new.priority                := old.priority;
  new.cancelled_by_courier_id := old.cancelled_by_courier_id;
  new.cancelled_by_courier_at := old.cancelled_by_courier_at;
  new.restitution_requested_at := old.restitution_requested_at;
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

-- ═══ §6. Expiration / courses coincées / annulation livreur ═══════════════
-- Reprises à l'identique des corrections du 14 déc., + reset dispatch
-- (dispatch_wave = 0, dispatch_open = false, offres superseded) quand la
-- course repart en attente, et offres superseded à l'expiration.

-- Expiration 15 min sur pending_since (inchangée) + offres superseded.
create or replace function public.expire_stale_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  v_count integer;
begin
  perform set_config('soutra.trusted', 'true', true);
  with expired as (
    update public.deliveries
       set status = 'annulee',
           status_since = now(),
           admin_close_reason =
             'Expiration automatique : aucun livreur n’a accepté dans les 15 minutes.'
     where status = 'en_attente'
       and courier_id is null
       and coalesce(pending_since, created_at) < now() - interval '15 minutes'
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

-- Libération des courses coincées (inchangée) + reset dispatch sur les
-- courses remises en attente.
create or replace function public.release_stuck_deliveries()
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_released integer := 0;
  v_flagged integer := 0;
  r record;
begin
  perform set_config('soutra.trusted', 'true', true);

  for r in
    select id, courier_id
      from public.deliveries
     where status = 'acceptee'
       and coalesce(status_since, accepted_at, created_at)
           < now() - interval '30 minutes'
     for update skip locked
  loop
    update public.deliveries
       set status = 'en_attente',
           courier_id = null,
           accepted_at = null,
           priority = true,
           dispatch_wave = 0,
           dispatch_open = false,
           pending_since = now(),
           status_since = now(),
           stuck_flagged_at = null,
           restitution_requested_at = null,
           cancelled_by_courier_id = r.courier_id,
           cancelled_by_courier_at = now(),
           code_attempts = 0,
           code_help_requested_at = null
     where id = r.id;
    update public.delivery_offers
       set status = 'superseded', responded_at = now()
     where delivery_id = r.id
       and status in ('offered', 'accepted');
    if r.courier_id is not null then
      update public.couriers
         set cancellations_count = cancellations_count + 1
       where id = r.courier_id;
    end if;
    v_released := v_released + 1;
  end loop;

  for r in
    select id, client_id, courier_id, status
      from public.deliveries
     where status in ('recuperee', 'en_route')
       and stuck_flagged_at is null
       and coalesce(status_since, picked_up_at, created_at)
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
       'Course coincée automatiquement détectée : statut ' || r.status
         || ' depuis plus de 3 heures (livraison ' || r.id::text || ').',
       'nouveau');
    v_flagged := v_flagged + 1;
  end loop;

  return jsonb_build_object('released', v_released, 'flagged', v_flagged);
end;
$$;
revoke all on function public.release_stuck_deliveries() from public, anon;
grant execute on function public.release_stuck_deliveries()
  to authenticated, service_role;

-- Annulation par le livreur avant récupération (inchangée) + reset
-- dispatch : la demande repart en vague 1 pour les livreurs jamais
-- offerts, puis liste ouverte (les déjà offerts, dont l'annulant, ne
-- reçoivent pas de nouvelle offre — unique (delivery_id, courier_id) —
-- mais peuvent accepter une fois la liste ouverte).
-- Retourne : 'ok' | 'not_found' | 'not_assigned' | 'restitution_required'
--            | 'bad_status'
create or replace function public.courier_cancel_delivery(p_delivery_id uuid)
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
  if d.status in ('recuperee', 'en_route') then
    return 'restitution_required';
  end if;
  if d.status <> 'acceptee' then return 'bad_status'; end if;

  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set status = 'en_attente',
         courier_id = null,
         accepted_at = null,
         picked_up_at = null,
         priority = true,
         dispatch_wave = 0,
         dispatch_open = false,
         pending_since = now(),
         status_since = now(),
         stuck_flagged_at = null,
         restitution_requested_at = null,
         cancelled_by_courier_id = auth.uid(),
         cancelled_by_courier_at = now(),
         code_attempts = 0,
         code_help_requested_at = null
   where id = p_delivery_id;
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery_id
     and status in ('offered', 'accepted');
  update public.couriers
     set cancellations_count = cancellations_count + 1
   where id = auth.uid();
  return 'ok';
end;
$$;
revoke all on function public.courier_cancel_delivery(uuid) from public, anon;
grant execute on function public.courier_cancel_delivery(uuid) to authenticated;

-- ═══ §7. Politiques RLS livraisons ════════════════════════════════════════

-- Lecture : client propriétaire, livreur assigné, admin, OU demande en
-- attente offerte activement à ce livreur / en liste ouverte, pour un
-- livreur éligible de la même ville (jamais sa propre demande). Fini la
-- vitrine « toutes les demandes de la ville pour tous les livreurs ».
drop policy if exists deliveries_select on public.deliveries;
create policy deliveries_select on public.deliveries
  for select to authenticated
  using (
    client_id = auth.uid()
    or courier_id = auth.uid()
    or public.is_admin()
    or (status = 'en_attente'
        and client_id <> auth.uid()
        and city = public.my_courier_city()
        and public.courier_can_accept(auth.uid())
        and (dispatch_open or public.has_active_offer(id)))
  );

-- Acceptation directe fermée : seule la RPC accept_delivery accepte.
drop policy if exists deliveries_update_courier_accept on public.deliveries;

-- ═══ §8. pg_cron : dispatch chaque minute ═════════════════════════════════
-- Même style défensif que les migrations existantes : si pg_cron est
-- absent, le dispatch avance via get_my_offers / refuse_offer /
-- get_dispatch_status (chaque appel relance dispatch_pending_deliveries).
-- Les offres vivant 30 s, le cron à la minute est un filet ; le chemin
-- normal est l'appel app (le livreur qui regarde fait avancer les vagues).
do $$
begin
  create extension if not exists pg_cron;
  perform cron.unschedule(jobid)
    from cron.job
   where jobname = 'soutramotor-dispatch';
  perform cron.schedule(
    'soutramotor-dispatch', '* * * * *',
    'select public.dispatch_pending_deliveries()');
exception
  when others then
    raise notice 'pg_cron indisponible (%) : dispatch via les appels RPC de l''app uniquement.', sqlerrm;
end;
$$;

-- Premier dispatch immédiat pour les demandes déjà en attente.
select public.dispatch_pending_deliveries() as offres_creees_maintenant;

-- ═══ §9. Vérifications finales (lecture seule) ═════════════════════════════

-- 1. Nouvelles colonnes lisibles par authenticated (true attendu),
--    colonnes sensibles toujours illisibles (false attendu).
select
  has_column_privilege('authenticated', 'public.deliveries', 'speed', 'select')          as speed_lisible,
  has_column_privilege('authenticated', 'public.deliveries', 'dispatch_wave', 'select')  as vague_lisible,
  has_column_privilege('authenticated', 'public.deliveries', 'dispatch_open', 'select')  as liste_ouverte_lisible,
  has_column_privilege('authenticated', 'public.deliveries', 'confirmation_code', 'select') as code_lisible,
  has_column_privilege('authenticated', 'public.deliveries', 'recipient_phone', 'select')   as tel_destinataire_lisible;

-- 2. delivery_offers : RLS active, aucun accès direct authenticated/anon
--    (false attendu partout sauf rls_active).
select
  (select relrowsecurity from pg_class
    where oid = 'public.delivery_offers'::regclass)              as rls_active,
  has_table_privilege('authenticated', 'public.delivery_offers', 'select') as offres_select_direct,
  has_table_privilege('authenticated', 'public.delivery_offers', 'insert') as offres_insert_direct,
  has_table_privilege('authenticated', 'public.delivery_offers', 'update') as offres_update_direct,
  has_table_privilege('anon', 'public.delivery_offers', 'select')          as offres_select_anon;

-- 3. Acceptation directe fermée (0 ligne attendue) et index 1-course
--    retiré (0 attendu).
select count(*) as politiques_acceptation_directe
  from pg_policies
 where schemaname = 'public' and tablename = 'deliveries'
   and policyname = 'deliveries_update_courier_accept';
select count(*) as index_une_course_active
  from pg_indexes
 where schemaname = 'public'
   and indexname = 'idx_deliveries_one_active_per_courier';

-- 4. RPC dispatch : exécutables par authenticated (true), pas par anon
--    (false).
select
  has_function_privilege('authenticated', 'public.dispatch_pending_deliveries()', 'execute')        as dispatch_auth,
  has_function_privilege('anon', 'public.dispatch_pending_deliveries()', 'execute')                 as dispatch_anon,
  has_function_privilege('authenticated', 'public.get_my_offers()', 'execute')                      as offres_auth,
  has_function_privilege('anon', 'public.get_my_offers()', 'execute')                               as offres_anon,
  has_function_privilege('authenticated', 'public.refuse_offer(uuid)', 'execute')                   as refus_auth,
  has_function_privilege('anon', 'public.refuse_offer(uuid)', 'execute')                            as refus_anon,
  has_function_privilege('authenticated', 'public.accept_delivery(uuid)', 'execute')                 as acceptation_auth,
  has_function_privilege('anon', 'public.accept_delivery(uuid)', 'execute')                          as acceptation_anon,
  has_function_privilege('authenticated', 'public.get_dispatch_status(uuid)', 'execute')            as statut_auth,
  has_function_privilege('anon', 'public.get_dispatch_status(uuid)', 'execute')                     as statut_anon,
  has_function_privilege('authenticated', 'public.courier_can_take_delivery(uuid, uuid)', 'execute') as garde_auth,
  has_function_privilege('anon', 'public.courier_can_take_delivery(uuid, uuid)', 'execute')          as garde_anon;

-- 5. Planchers de prix (haversine km → F) : 0,2 km → 800 / 1200 ;
--    10 km → 1750 / 2650.
select
  public.soutra_price_floor(0.2, 'standard') as plancher_standard_court,
  public.soutra_price_floor(0.2, 'urgent')   as plancher_urgent_court,
  public.soutra_price_floor(10, 'standard')  as plancher_standard_10km,
  public.soutra_price_floor(10, 'urgent')    as plancher_urgent_10km;

-- 6. État du dispatch : demandes en attente, en liste ouverte, offres
--    actives, demandes urgentes en attente.
select
  (select count(*) from public.deliveries
    where status = 'en_attente')                                  as demandes_en_attente,
  (select count(*) from public.deliveries
    where status = 'en_attente' and dispatch_open)                as demandes_liste_ouverte,
  (select count(*) from public.deliveries
    where status = 'en_attente' and speed = 'urgent')             as demandes_urgentes,
  (select count(*) from public.delivery_offers
    where status = 'offered' and expires_at > now())              as offres_actives;

-- 7. Job pg_cron dispatch (1 ligne attendue si pg_cron est disponible).
do $$
declare
  r record;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    for r in execute
      'select jobname, schedule, active from cron.job
        where jobname = ''soutramotor-dispatch'''
    loop
      raise notice 'pg_cron : % | % | actif=%', r.jobname, r.schedule, r.active;
    end loop;
  else
    raise notice 'pg_cron absent : dispatch via l''app uniquement.';
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin. Étapes suivantes :
--   1. Republier l'app AVEC le dispatch (offres get_my_offers, refus
--      refuse_offer, acceptation accept_delivery, statut client
--      get_dispatch_status, choix standard/urgent à la commande) EN MÊME
--      TEMPS que cette migration.
--   2. Vérifier les SELECT de contrôle ci-dessus dans le SQL Editor.
-- ═══════════════════════════════════════════════════════════════════════════

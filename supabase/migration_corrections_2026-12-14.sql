-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ne jamais réappliquer ce fichier (rang 6) après une migration de rang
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
    if v_max_rank > 6 then
      raise exception
        'Migration migration_corrections_2026-12-14.sql (rang 6) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration « Corrections complètes » (audit du 14 déc. 2026)
-- Ordre de Marc : « corrige tout ».
-- ═══════════════════════════════════════════════════════════════════════════
-- À appliquer dans Supabase Dashboard → SQL Editor, APRÈS, dans cet ordre :
--   1. schema.sql
--   2. migration_v4.sql
--   3. migration_securite.sql
--   4. migration_saspay.sql
--   5. migration_expiration_15min.sql
--   6. CE FICHIER (migration_corrections_2026-12-14.sql)
-- Puis redéployer les Edge Functions saspay-webhook, saspay-create-checkout
-- et register-user, et republier l'app (elle doit utiliser les RPC ci-dessous
-- et des SELECT à colonnes explicites : les colonnes sensibles ne sont plus
-- lisibles en direct, même par l'admin — voir §2).
--
-- Idempotente : ré-exécutable sans dommage. Le reset du badge « vérifié »
-- (§3) ne se fait qu'UNE fois (marqueur soutra_migrations_applied), pour ne
-- pas dé-vérifier les livreurs revalidés par l'admin si on relance le fichier.
--
-- Contenu :
--   §1 Colonnes + tables nouvelles (suspension, heartbeat, courses coincées,
--      idempotence, journal d'événements SasPay, activations de paiement).
--   §2 Privilèges par colonne : code de confirmation, jeton de suivi,
--      téléphone destinataire, pièces d'identité, téléphone profil et
--      e-mail de récupération illisibles en SELECT direct (authenticated).
--      Accès uniquement par RPC contrôlées.
--   §3 Badge « vérifié » honnête : reset unique, vérification admin seule,
--      dossier complet exigé, perte du badge si plaque/photo/pièce change.
--   §4 Abonnement gratuit fermé : plus d'écriture directe sur subscriptions,
--      parrainage/promo durcis, suspension sur couriers.
--   §5 SasPay : activation atomique idempotente par référence de paiement,
--      plafond anti-2099, claim d'événement atomique.
--   §6 Courses coincées : délais serveur par statut, 1 course active max
--      par livreur, restitution après récupération, annulation client.
--   §7 Garde d'insertion des livraisons : prix plancher serveur, code
--      6 chiffres et jeton générés serveur, anti-spam, anti auto-acceptation.
--   §8 Vie privée : positions GPS, profils, heartbeat / en-ligne effectif.
--   §9 Notes, signalements, demandes entreprise, revenus admin réels.
--   §10 pg_cron (expiration 15 min sur pending_since + courses coincées).
--   §11 Vérifications finales (SELECT en lecture seule).
-- ═══════════════════════════════════════════════════════════════════════════

create extension if not exists "pgcrypto";

-- Session de migration = session de confiance pour les triggers de
-- protection (nettoyages ci-dessous). Ne vaut que pour cette session SQL.
select set_config('soutra.trusted', 'true', false);

-- ─── Helpers internes ───────────────────────────────────────────────────────

-- Appelant de confiance : admin, fonction RPC ayant posé le drapeau,
-- service_role (Edge Functions), ou session SQL directe (postgres /
-- supabase_admin — SQL Editor, pg_cron). Un utilisateur authentifié qui
-- écrit en direct via PostgREST n'est JAMAIS de confiance.
-- NB : ne pas déclarer cette fonction SECURITY DEFINER, sinon current_user
-- vaudrait toujours le propriétaire et tout le monde serait « de confiance ».
create or replace function public.soutra_is_trusted()
returns boolean
language sql stable set search_path = public
as $$
  select coalesce(current_setting('soutra.trusted', true), '') = 'true'
      or coalesce(auth.role(), '') = 'service_role'
      or current_user in ('postgres', 'supabase_admin', 'service_role')
      or public.is_admin();
$$;
revoke all on function public.soutra_is_trusted() from public, anon;
grant execute on function public.soutra_is_trusted() to authenticated, service_role;

-- Dossier livreur complet : photo + pièce d'identité + plaque présentes.
create or replace function public.courier_dossier_complete(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.couriers c
    where c.id = p_courier
      and coalesce(trim(c.photo_url), '') <> ''
      and coalesce(trim(c.id_card_url), '') <> ''
      and length(trim(coalesce(c.plate, ''))) >= 3
  );
$$;
revoke all on function public.courier_dossier_complete(uuid) from public, anon;
grant execute on function public.courier_dossier_complete(uuid)
  to authenticated, service_role;

-- ═══ §1. Colonnes et tables nouvelles ══════════════════════════════════════

-- Livreurs : suspension (drapeau serveur, pas seulement une ligne
-- d'abonnement) + heartbeat.
alter table public.couriers
  add column if not exists suspended boolean not null default false,
  add column if not exists last_seen_at timestamptz;

-- Profils : e-mail de récupération (mot de passe oublié — la procédure
-- d'envoi vit côté app / Edge Function, rien d'autre en SQL).
alter table public.profiles
  add column if not exists recovery_email text;

-- Livraisons : suivi des délais par statut, courses coincées, restitution,
-- idempotence de création, déverrouillages du code par le client.
alter table public.deliveries
  add column if not exists pending_since timestamptz,
  add column if not exists status_since timestamptz,
  add column if not exists stuck_flagged_at timestamptz,
  add column if not exists restitution_requested_at timestamptz,
  add column if not exists idempotency_key text,
  add column if not exists code_unlocks integer not null default 0;

-- Sessions SasPay : URL de checkout conservée pour réutiliser une session
-- pending récente au lieu d'en créer une nouvelle à chaque clic.
alter table public.saspay_sessions
  add column if not exists checkout_url text;

-- Marqueurs de migrations à effet unique (reset « vérifié »).
create table if not exists public.soutra_migrations_applied (
  name       text primary key,
  applied_at timestamptz not null default now()
);
alter table public.soutra_migrations_applied enable row level security;
revoke all on table public.soutra_migrations_applied from public, anon, authenticated;
grant select, insert, update, delete
  on public.soutra_migrations_applied to service_role;

-- Claim atomique des événements SasPay : une ligne par événement
-- (event_id = référence de transaction). L'insertion concurrente du même
-- événement échoue sur la clé primaire = un seul traitement gagne.
create table if not exists public.saspay_events_processed (
  event_id              text primary key,
  event                 text not null default '',
  transaction_reference text,
  outcome               text not null default 'processing',
                        -- processing → processed | failed | unmatched
  claimed_at            timestamptz not null default now(),
  processed_at          timestamptz,
  updated_at            timestamptz not null default now()
);
alter table public.saspay_events_processed enable row level security;
revoke all on table public.saspay_events_processed from public, anon, authenticated;
grant select, insert, update, delete
  on public.saspay_events_processed to service_role;
grant select on public.saspay_events_processed to authenticated;
drop policy if exists saspay_events_processed_admin_select
  on public.saspay_events_processed;
create policy saspay_events_processed_admin_select
  on public.saspay_events_processed
  for select to authenticated
  using (public.is_admin());

-- Activations de paiement réelles : une ligne par paiement encaissé,
-- payment_ref UNIQUE = idempotence dure (même référence → jamais deux
-- activations ; deux paiements distincts → deux lignes, deux activations).
-- C'est aussi la source des revenus admin (fini « validated × 2 000 »).
create table if not exists public.payment_activations (
  id          uuid primary key default gen_random_uuid(),
  courier_id  uuid not null references public.couriers (id) on delete cascade,
  payment_ref text not null unique,
  days        integer not null check (days > 0),
  amount      integer not null default 2000,
  source      text not null default 'saspay',  -- 'saspay' | 'admin_manual'
  ends_at     timestamptz,                     -- fin d'abonnement résultante
  created_at  timestamptz not null default now()
);
create index if not exists idx_payment_activations_courier
  on public.payment_activations (courier_id, created_at desc);
create index if not exists idx_payment_activations_created
  on public.payment_activations (created_at desc);
alter table public.payment_activations enable row level security;
revoke all on table public.payment_activations from public, anon, authenticated;
grant select, insert, update, delete on public.payment_activations to service_role;
grant select on public.payment_activations to authenticated;
drop policy if exists payment_activations_admin_select
  on public.payment_activations;
create policy payment_activations_admin_select on public.payment_activations
  for select to authenticated
  using (public.is_admin());

-- ─── Backfills (idempotents : ne touchent que les NULL) ────────────────────

update public.deliveries
   set pending_since = coalesce(pending_since, created_at),
       status_since  = coalesce(status_since,
                                case status
                                  when 'acceptee'  then accepted_at
                                  when 'recuperee' then picked_up_at
                                  when 'en_route'  then picked_up_at
                                  when 'livree'    then delivered_at
                                  else null
                                end,
                                created_at)
 where pending_since is null or status_since is null;

alter table public.deliveries
  alter column pending_since set default now(),
  alter column status_since set default now();

-- Plafond anti-2099 sur l'existant : aucune fin d'abonnement au-delà de
-- maintenant + 400 jours (ferme les lignes trafiquées déjà en base).
update public.subscriptions
   set ends_at = now() + interval '400 days'
 where ends_at is not null
   and ends_at > now() + interval '400 days';

-- ─── Index ──────────────────────────────────────────────────────────────────

-- Idempotence de création : une même clé par client = une seule demande.
create unique index if not exists idx_deliveries_idempotency
  on public.deliveries (client_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists idx_deliveries_pending_since
  on public.deliveries (pending_since) where status = 'en_attente';
create index if not exists idx_deliveries_status_since
  on public.deliveries (status, status_since)
  where status in ('acceptee', 'recuperee', 'en_route');

-- 1 course active max par livreur. Nettoyage préalable des doublons en
-- « acceptee » (colis pas encore récupéré : retour en attente prioritaire,
-- on garde la plus ancienne). Les doublons « recuperee / en_route »
-- (colis en main) ne sont PAS touchés : si l'index ne peut pas être créé,
-- la migration continue et le SELECT de vérification finale les montre —
-- à trancher à la main avant de relancer ce fichier.
with ranked as (
  select id,
         row_number() over (partition by courier_id
                            order by coalesce(accepted_at, created_at), created_at) as rn
    from public.deliveries
   where courier_id is not null
     and status in ('acceptee', 'recuperee', 'en_route')
)
update public.deliveries d
   set status = 'en_attente',
       courier_id = null,
       accepted_at = null,
       priority = true,
       pending_since = now(),
       status_since = now(),
       code_attempts = 0
  from ranked r
 where d.id = r.id and r.rn > 1 and d.status = 'acceptee';

do $$
begin
  create unique index if not exists idx_deliveries_one_active_per_courier
    on public.deliveries (courier_id)
    where courier_id is not null
      and status in ('acceptee', 'recuperee', 'en_route');
exception
  when others then
    raise notice 'Index 1-course-active NON créé (%). Doublons recuperee/en_route à régler à la main, puis relancer ce fichier.', sqlerrm;
end;
$$;

-- ═══ §2. Privilèges par colonne (code, jeton, téléphones, pièces) ══════════
-- PostgreSQL : un REVOKE SELECT (colonne) est SANS EFFET tant que le rôle
-- détient le SELECT au niveau table. On révoque donc le SELECT table, puis
-- on re-grante le SELECT colonne par colonne, hors colonnes sensibles.
-- Conséquence assumée : « select * » / returning * échoue pour authenticated
-- sur ces tables (y compris l'admin) — l'app doit nommer ses colonnes et
-- passer par les RPC ci-dessous pour les données sensibles.
-- service_role conserve l'accès complet (Edge Functions).

do $$
declare
  t record;
  cols text;
begin
  for t in
    select * from (values
      ('deliveries', array['confirmation_code', 'tracking_token', 'recipient_phone']),
      ('couriers',   array['id_card_url', 'photo_url']),
      ('profiles',   array['phone', 'recovery_email'])
    ) as v(tbl, sensitive)
  loop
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

-- Code de confirmation : client propriétaire ou admin, personne d'autre.
create or replace function public.get_my_confirmation_code(p_delivery uuid)
returns text
language sql stable security definer set search_path = public
as $$
  select d.confirmation_code
    from public.deliveries d
   where d.id = p_delivery
     and (d.client_id = auth.uid() or public.is_admin());
$$;
revoke all on function public.get_my_confirmation_code(uuid) from public, anon;
grant execute on function public.get_my_confirmation_code(uuid) to authenticated;

-- Contacts d'une course : client propriétaire, livreur ASSIGNÉ ou admin.
-- Le livreur assigné obtient le destinataire + le client ; le client obtient
-- le livreur (nom, téléphone, plaque) même s'il n'est pas encore vérifié.
-- Un livreur qui regarde une demande en attente n'obtient RIEN.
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
revoke all on function public.get_delivery_contact(uuid) from public, anon;
grant execute on function public.get_delivery_contact(uuid) to authenticated;

-- Suivi public : limité, sans code ni téléphones, position seulement pendant
-- la course et si elle est fraîche (< 5 min), et le lien EXPIRE 24 h après
-- livraison / annulation (fini le suivi éternel du livreur).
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
  select * into d from public.deliveries where tracking_token = trim(p_token);
  if not found then
    return jsonb_build_object('found', false);
  end if;
  if d.status in ('livree', 'annulee')
     and coalesce(d.delivered_at, d.status_since, d.created_at)
         < now() - interval '24 hours' then
    return jsonb_build_object('found', false);
  end if;
  if d.courier_id is not null then
    select split_part(p.name, ' ', 1) into v_first_name
      from public.profiles p where p.id = d.courier_id;
    if d.status in ('acceptee', 'recuperee', 'en_route') then
      select cp.lat, cp.lng, cp.updated_at into v_lat, v_lng, v_updated
        from public.courier_positions cp
       where cp.courier_id = d.courier_id
         and cp.updated_at > now() - interval '5 minutes';
    end if;
  end if;
  return jsonb_build_object(
    'found', true,
    'status', d.status,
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
grant execute on function public.get_public_tracking(text) to anon, authenticated;

-- Documents d'un livreur : lui-même ou l'admin (qui peut enfin VOIR la pièce
-- avant de vérifier). Jamais les collègues.
create or replace function public.get_courier_documents(p_courier uuid)
returns jsonb
language sql stable security definer set search_path = public
as $$
  select jsonb_build_object(
           'photo_url', c.photo_url,
           'id_card_url', c.id_card_url,
           'plate', c.plate,
           'verified', c.verified,
           'suspended', c.suspended)
    from public.couriers c
   where c.id = p_courier
     and (c.id = auth.uid() or public.is_admin());
$$;
revoke all on function public.get_courier_documents(uuid) from public, anon;
grant execute on function public.get_courier_documents(uuid) to authenticated;

-- Mon profil complet (téléphone + e-mail de récupération inclus) : moi seul.
create or replace function public.get_my_profile()
returns jsonb
language sql stable security definer set search_path = public
as $$
  select jsonb_build_object(
           'id', p.id, 'phone', p.phone, 'name', p.name, 'role', p.role,
           'is_admin', p.is_admin, 'recovery_email', p.recovery_email,
           'created_at', p.created_at)
    from public.profiles p
   where p.id = auth.uid();
$$;
revoke all on function public.get_my_profile() from public, anon;
grant execute on function public.get_my_profile() to authenticated;

-- ═══ §3. Badge « vérifié » honnête + suspension + en-ligne effectif ════════

-- Reset UNIQUE du badge : jusqu'ici « verified » était posé par le paiement,
-- sans contrôle des pièces. Tous les livreurs non-admin repassent non
-- vérifiés ; l'admin revalide après visualisation (admin_verify_courier).
-- Conséquence : tant que l'admin n'a pas revalidé, un livreur ne peut plus
-- accepter de course (courier_can_accept exige verified) — à faire vite.
do $$
begin
  if not exists (select 1 from public.soutra_migrations_applied
                  where name = 'corrections_2026-12-14_verified_reset') then
    update public.couriers c
       set verified = false
     where c.verified
       and not exists (select 1 from public.profiles p
                        where p.id = c.id and p.is_admin);
    insert into public.soutra_migrations_applied (name)
    values ('corrections_2026-12-14_verified_reset');
    raise notice 'Badge verified remis à false pour les livreurs non-admin (une seule fois).';
  end if;
end;
$$;

-- Vérification par l'admin seul, dossier complet exigé.
-- Retourne : 'ok' | 'not_admin' | 'not_found' | 'incomplete_dossier'
create or replace function public.admin_verify_courier(
  p_courier uuid, p_verified boolean)
returns text
language plpgsql security definer set search_path = public
as $$
begin
  if not public.is_admin() then return 'not_admin'; end if;
  if not exists (select 1 from public.couriers where id = p_courier) then
    return 'not_found';
  end if;
  if p_verified and not public.courier_dossier_complete(p_courier) then
    return 'incomplete_dossier';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.couriers set verified = p_verified where id = p_courier;
  return 'ok';
end;
$$;
revoke all on function public.admin_verify_courier(uuid, boolean) from public, anon;
grant execute on function public.admin_verify_courier(uuid, boolean) to authenticated;

-- Suspension par l'admin seul. Suspendre met hors ligne et passe
-- l'abonnement actif en « suspendu » ; lever la suspension réactive
-- l'abonnement s'il n'est pas expiré (les jours payés pendant la suspension
-- sont conservés, voir activate_subscription_atomic).
-- Retourne : 'ok' | 'not_admin' | 'not_found'
create or replace function public.admin_set_suspension(
  p_courier uuid, p_suspended boolean)
returns text
language plpgsql security definer set search_path = public
as $$
begin
  if not public.is_admin() then return 'not_admin'; end if;
  if not exists (select 1 from public.couriers where id = p_courier) then
    return 'not_found';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.couriers
     set suspended = p_suspended,
         online = case when p_suspended then false else online end
   where id = p_courier;
  if p_suspended then
    update public.subscriptions
       set status = 'suspendu'
     where courier_id = p_courier and status = 'actif';
  else
    update public.subscriptions
       set status = 'actif'
     where courier_id = p_courier and status = 'suspendu'
       and ends_at is not null and ends_at > now();
  end if;
  return 'ok';
end;
$$;
revoke all on function public.admin_set_suspension(uuid, boolean) from public, anon;
grant execute on function public.admin_set_suspension(uuid, boolean) to authenticated;

-- En-ligne EFFECTIF : en ligne ET heartbeat récent (< 2 min) ET non suspendu.
-- Fini les livreurs fantômes « EN LIGNE » après fermeture de l'app.
create or replace function public.courier_is_online(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.couriers c
    where c.id = p_courier
      and c.online
      and not c.suspended
      and c.last_seen_at is not null
      and c.last_seen_at > now() - interval '2 minutes'
  );
$$;
revoke all on function public.courier_is_online(uuid) from public, anon;
grant execute on function public.courier_is_online(uuid) to authenticated, service_role;

-- Heartbeat : le livreur signale qu'il est là (à appeler ~toutes les 30 s
-- quand il est en ligne). Retourne l'horodatage serveur.
create or replace function public.courier_heartbeat()
returns timestamptz
language plpgsql security definer set search_path = public
as $$
declare
  v_now timestamptz := now();
  n int;
begin
  perform set_config('soutra.trusted', 'true', true);
  update public.couriers set last_seen_at = v_now where id = auth.uid();
  get diagnostics n = row_count;
  if n = 0 then return null; end if;
  return v_now;
end;
$$;
revoke all on function public.courier_heartbeat() from public, anon;
grant execute on function public.courier_heartbeat() to authenticated;

-- Règle métier centrale, durcie : vérifié + dossier complet + en ligne
-- effectif (heartbeat) + non suspendu + abonnement actif non expiré.
-- ⚠️ Un livreur qui n'envoie pas de heartbeat (ancienne version de l'app)
-- ne voit plus les demandes et ne peut plus accepter : republier l'app
-- AVEC le heartbeat en même temps que cette migration.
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
       and exists (
             select 1 from public.subscriptions s
              where s.courier_id = c.id
                and s.status = 'actif'
                and s.ends_at is not null
                and s.ends_at > now())
  );
$$;
revoke all on function public.courier_can_accept(uuid) from public, anon;
grant execute on function public.courier_can_accept(uuid) to authenticated, service_role;

revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated, service_role;
revoke all on function public.my_courier_city() from public, anon;
grant execute on function public.my_courier_city() to authenticated, service_role;

-- Passer en ligne / hors ligne côté serveur : dossier + vérifié +
-- abonnement vérifiés ici, pas seulement dans l'interface.
-- Retourne : 'ok' | 'not_courier' | 'suspended' | 'incomplete_dossier' |
--            'not_verified' | 'no_active_subscription'
create or replace function public.courier_set_online(p_online boolean)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
begin
  select * into c from public.couriers where id = auth.uid();
  if not found then return 'not_courier'; end if;
  perform set_config('soutra.trusted', 'true', true);
  if not p_online then
    update public.couriers set online = false, last_seen_at = now()
     where id = auth.uid();
    return 'ok';
  end if;
  if c.suspended then return 'suspended'; end if;
  if not public.courier_dossier_complete(auth.uid()) then
    return 'incomplete_dossier';
  end if;
  if not c.verified then return 'not_verified'; end if;
  if not exists (select 1 from public.subscriptions s
                  where s.courier_id = auth.uid()
                    and s.status = 'actif'
                    and s.ends_at is not null and s.ends_at > now()) then
    return 'no_active_subscription';
  end if;
  update public.couriers set online = true, last_seen_at = now()
   where id = auth.uid();
  return 'ok';
end;
$$;
revoke all on function public.courier_set_online(boolean) from public, anon;
grant execute on function public.courier_set_online(boolean) to authenticated;

-- ═══ §4/§5. Abonnement gratuit fermé + activation SasPay atomique ══════════

-- Plus aucune écriture directe sur subscriptions par les utilisateurs
-- (l'admin passe par activate_subscription_atomic / admin_set_suspension).
-- Ferme l'insert trafiqué « ends_at = 2099 » et le « J'ai payé » manuel.
revoke insert, update, delete on table public.subscriptions from authenticated;
drop policy if exists subs_insert on public.subscriptions;
drop policy if exists subs_update_courier on public.subscriptions;
drop policy if exists subs_admin_all on public.subscriptions;
-- Lecture conservée : soi + admin (subs_select de schema.sql).
revoke all on table public.subscriptions from public, anon;

-- Défense en profondeur sur les tables écrites uniquement par RPC.
revoke insert, update, delete on table public.referrals from authenticated;
revoke insert, update, delete on table public.promo_redemptions from authenticated;

-- Aide interne : prolonger de N jours, sous verrou de la ligne livreur
-- (sérialise promo / parrainage / paiement concurrents : plus de jours
-- perdus ni doublés), base = greatest(now, fin actuelle), plafond
-- now + 400 jours. Pendant une suspension, les jours sont conservés mais
-- le statut reste « suspendu ». Ne touche JAMAIS à verified.
create or replace function public.extend_subscription_days(
  p_courier uuid, p_days integer)
returns timestamptz
language plpgsql security definer set search_path = public
as $$
declare
  v_suspended boolean;
  v_row public.subscriptions%rowtype;
  v_base timestamptz;
  v_new_end timestamptz;
  v_cap timestamptz := now() + interval '400 days';
begin
  if p_days is null or p_days <= 0 or p_days > 366 then
    raise exception 'Nombre de jours invalide';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  select suspended into v_suspended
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
      (courier_id, amount, status, starts_at, ends_at, validated_at)
    values
      (p_courier, 2000,
       case when v_suspended then 'suspendu'::subscription_status
            else 'actif'::subscription_status end,
       now(), v_new_end, now());
    return v_new_end;
  end if;
  v_base := greatest(now(), least(coalesce(v_row.ends_at, now()), v_cap));
  v_new_end := least(v_base + make_interval(days => p_days), v_cap);
  update public.subscriptions
     set ends_at = v_new_end,
         starts_at = coalesce(starts_at, now()),
         status = case when v_suspended then 'suspendu'::subscription_status
                       else 'actif'::subscription_status end,
         validated_at = now()
   where id = v_row.id;
  return v_new_end;
end;
$$;
revoke all on function public.extend_subscription_days(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.extend_subscription_days(uuid, integer)
  to service_role;

-- Activation après paiement, atomique et idempotente par référence :
--   • même payment_ref rejouée → aucune prolongation supplémentaire ;
--   • deux paiements distincts → deux activations légitimes ;
--   • livreur suspendu → paiement enregistré, jours conservés, statut
--     reste « suspendu » (payer ne lève jamais une suspension) ;
--   • ne touche jamais à verified (le badge = contrôle admin des pièces).
-- Appelable par service_role (webhook) ou par l'admin (activation manuelle,
-- enregistrée en source 'admin_manual', montant 0 : hors revenus SasPay).
-- Retourne jsonb {activated, duplicate, suspended, ends_at}.
create or replace function public.activate_subscription_atomic(
  p_courier uuid, p_days integer, p_payment_ref text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role'
                          or current_user in ('postgres', 'supabase_admin', 'service_role');
  v_suspended boolean;
  v_row public.subscriptions%rowtype;
  v_base timestamptz;
  v_new_end timestamptz;
  v_cap timestamptz := now() + interval '400 days';
  v_inserted integer;
  v_existing_end timestamptz;
begin
  if not v_is_service and not public.is_admin() then
    raise exception 'Activation réservée au serveur ou à l''admin';
  end if;
  if p_days is null or p_days <= 0 or p_days > 366 then
    raise exception 'Nombre de jours invalide';
  end if;
  if p_payment_ref is null or length(trim(p_payment_ref)) = 0
     or length(p_payment_ref) > 200 then
    raise exception 'Référence de paiement invalide';
  end if;
  perform set_config('soutra.trusted', 'true', true);

  -- Verrou livreur : sérialise les activations concurrentes du même livreur.
  select suspended into v_suspended
    from public.couriers where id = p_courier for update;
  if not found then
    raise exception 'Livreur introuvable';
  end if;

  -- Claim de la référence : si elle existe déjà, ce paiement a déjà activé.
  insert into public.payment_activations
    (courier_id, payment_ref, days, amount, source)
  values
    (p_courier, trim(p_payment_ref), p_days,
     case when v_is_service then 2000 else 0 end,
     case when v_is_service then 'saspay' else 'admin_manual' end)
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
       payment_method)
    values
      (p_courier, 2000,
       case when v_suspended then 'suspendu'::subscription_status
            else 'actif'::subscription_status end,
       now(), v_new_end, now(),
       case when v_is_service then 'saspay'::payment_method else null end);
  else
    v_base := greatest(now(), least(coalesce(v_row.ends_at, now()), v_cap));
    v_new_end := least(v_base + make_interval(days => p_days), v_cap);
    update public.subscriptions
       set ends_at = v_new_end,
           starts_at = coalesce(starts_at, now()),
           status = case when v_suspended then 'suspendu'::subscription_status
                         else 'actif'::subscription_status end,
           validated_at = now(),
           payment_method = case when v_is_service
                                 then 'saspay'::payment_method
                                 else payment_method end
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
  from public, anon;
grant execute on function public.activate_subscription_atomic(uuid, integer, text)
  to authenticated, service_role;

-- Claim atomique d'un événement SasPay AVANT traitement (webhook).
-- Retourne 'claimed' (à traiter) ou 'duplicate' (déjà traité / en cours
-- récent). Un événement en échec, non rapproché, ou « processing » depuis
-- plus de 10 minutes (crash) peut être réclamé à nouveau.
create or replace function public.claim_saspay_event(
  p_event_id text, p_event text, p_transaction_reference text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_inserted integer;
  v_updated integer;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  insert into public.saspay_events_processed
    (event_id, event, transaction_reference, outcome)
  values (p_event_id, coalesce(p_event, ''), p_transaction_reference, 'processing')
  on conflict (event_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 1 then return 'claimed'; end if;
  update public.saspay_events_processed
     set outcome = 'processing', claimed_at = now(), updated_at = now(),
         event = coalesce(p_event, event)
   where event_id = p_event_id
     and (outcome in ('failed', 'unmatched')
          or (outcome = 'processing'
              and claimed_at < now() - interval '10 minutes'));
  get diagnostics v_updated = row_count;
  if v_updated = 1 then return 'claimed'; end if;
  return 'duplicate';
end;
$$;
revoke all on function public.claim_saspay_event(text, text, text)
  from public, anon, authenticated;
grant execute on function public.claim_saspay_event(text, text, text)
  to service_role;

create or replace function public.complete_saspay_event(
  p_event_id text, p_outcome text)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  update public.saspay_events_processed
     set outcome = p_outcome,
         processed_at = case when p_outcome = 'processed' then now()
                             else processed_at end,
         updated_at = now()
   where event_id = p_event_id;
end;
$$;
revoke all on function public.complete_saspay_event(text, text)
  from public, anon, authenticated;
grant execute on function public.complete_saspay_event(text, text)
  to service_role;

-- Nettoyage des sessions SasPay : pending de plus de 30 jours → expired ;
-- failed / expired / cancelled de plus de 30 jours → supprimées.
-- (Appelée par le webhook à chaque événement ; sans elle, les sessions
-- abandonnées s'accumulent et noient la réconciliation.)
create or replace function public.cleanup_saspay_sessions()
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_expired integer;
  v_deleted integer;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  update public.saspay_sessions
     set status = 'expired', updated_at = now()
   where status = 'pending'
     and created_at < now() - interval '30 days';
  get diagnostics v_expired = row_count;
  delete from public.saspay_sessions
   where status in ('failed', 'expired', 'cancelled')
     and created_at < now() - interval '30 days';
  get diagnostics v_deleted = row_count;
  return jsonb_build_object('expired', v_expired, 'deleted', v_deleted);
end;
$$;
revoke all on function public.cleanup_saspay_sessions()
  from public, anon, authenticated;
grant execute on function public.cleanup_saspay_sessions() to service_role;

-- ─── Parrainage durci ───────────────────────────────────────────────────────
-- Bonus +7 jours au parrain, UNIQUEMENT si le filleul a réellement payé
-- (abonnement SasPay validé et encore valide, ou activation de paiement
-- enregistrée), jamais pendant une suspension (parrain ou filleul),
-- idempotent (referrals.referred unique + bonus_applied sous verrou).
-- Appelants : service_role (webhook), admin, ou le filleul lui-même.
-- L'anonyme ne peut plus rien déclencher (EXECUTE révoqué à public/anon).
create or replace function public.apply_referral_bonus(p_referred uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_ref public.referrals%rowtype;
  v_paid boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role')
     and not public.is_admin()
     and auth.uid() is distinct from p_referred then
    return false;
  end if;
  select * into v_ref
    from public.referrals
   where referred_courier_id = p_referred
     and not bonus_applied
   order by created_at
   limit 1
   for update;
  if not found then return false; end if;

  if exists (select 1 from public.couriers c
              where c.id in (v_ref.referrer_courier_id, p_referred)
                and c.suspended) then
    return false;
  end if;

  v_paid := exists (
      select 1 from public.payment_activations pa
       where pa.courier_id = p_referred and pa.source = 'saspay')
    or exists (
      select 1 from public.subscriptions s
       where s.courier_id = p_referred
         and s.payment_method = 'saspay'
         and s.validated_at is not null
         and s.ends_at is not null and s.ends_at > now());
  if not v_paid then return false; end if;

  perform public.extend_subscription_days(v_ref.referrer_courier_id, 7);
  update public.referrals
     set bonus_applied = true, bonus_applied_at = now()
   where id = v_ref.id;
  return true;
end;
$$;
revoke all on function public.apply_referral_bonus(uuid) from public, anon;
grant execute on function public.apply_referral_bonus(uuid)
  to authenticated, service_role;

revoke all on function public.register_referral(text) from public, anon;
grant execute on function public.register_referral(text) to authenticated;

-- ─── Code promo durci ───────────────────────────────────────────────────────
-- Claim atomique (verrou sur la ligne du code : le plafond d'usages ne peut
-- plus être dépassé en concurrence), pas pendant une suspension, et réponse
-- générique : 'ok' | 'invalid' | 'not_courier' (plus d'oracle de brute-force
-- distinguant inexistant / expiré / épuisé / déjà utilisé).
create or replace function public.redeem_promo_code(p_code text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_promo public.promo_codes%rowtype;
  v_inserted integer;
begin
  if v_me is null then return 'not_courier'; end if;
  if not exists (select 1 from public.couriers where id = v_me) then
    return 'not_courier';
  end if;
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
     or (v_promo.expires_at is not null and v_promo.expires_at < now())
     or (v_promo.max_uses is not null and v_promo.uses_count >= v_promo.max_uses)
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
  return 'ok';
end;
$$;
revoke all on function public.redeem_promo_code(text) from public, anon;
grant execute on function public.redeem_promo_code(text) to authenticated;

-- ═══ §6. Courses coincées, annulations, expiration, code ══════════════════

-- Expiration 15 min : basée sur pending_since (redémarré à chaque retour en
-- attente / relance), plus sur created_at — une demande relancée après
-- annulation livreur n'est plus périmée à la naissance.
create or replace function public.expire_stale_deliveries()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  v_count integer;
begin
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set status = 'annulee',
         status_since = now(),
         admin_close_reason =
           'Expiration automatique : aucun livreur n’a accepté dans les 15 minutes.'
   where status = 'en_attente'
     and courier_id is null
     and coalesce(pending_since, created_at) < now() - interval '15 minutes';
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.expire_stale_deliveries() from public, anon;
grant execute on function public.expire_stale_deliveries()
  to authenticated, service_role;

-- Libération des courses coincées (pg_cron chaque minute + filet app) :
--   • acceptee depuis > 30 min sans récupération → retour en attente
--     prioritaire, pending_since redémarré, annulation comptée au livreur ;
--   • recuperee / en_route depuis > 3 h → marquée coincée UNE fois +
--     signalement support automatique (le colis est en main : pas de
--     réassignation sauvage, l'admin tranche).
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
           pending_since = now(),
           status_since = now(),
           stuck_flagged_at = null,
           restitution_requested_at = null,
           cancelled_by_courier_id = r.courier_id,
           cancelled_by_courier_at = now(),
           code_attempts = 0,
           code_help_requested_at = null
     where id = r.id;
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

-- Annulation par le livreur : UNIQUEMENT avant récupération. Après
-- récupération, le colis est dans ses mains : annuler remettrait la demande
-- en attente comme si le colis était encore au retrait → interdit, il doit
-- passer par request_restitution.
-- Retourne : 'ok' | 'not_found' | 'not_assigned' | 'restitution_required' |
--            'bad_status'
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
         pending_since = now(),
         status_since = now(),
         stuck_flagged_at = null,
         restitution_requested_at = null,
         cancelled_by_courier_id = auth.uid(),
         cancelled_by_courier_at = now(),
         code_attempts = 0,
         code_help_requested_at = null
   where id = p_delivery_id;
  update public.couriers
     set cancellations_count = cancellations_count + 1
   where id = auth.uid();
  return 'ok';
end;
$$;
revoke all on function public.courier_cancel_delivery(uuid) from public, anon;
grant execute on function public.courier_cancel_delivery(uuid) to authenticated;

-- Restitution : le livreur qui détient le colis signale qu'il ne peut pas
-- livrer. Pose restitution_requested_at + alerte support (admin + trace).
-- Retourne : 'ok' | 'already_requested' | 'not_found' | 'not_assigned' |
--            'bad_status'
create or replace function public.request_restitution(p_delivery_id uuid)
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
  if d.status not in ('recuperee', 'en_route') then return 'bad_status'; end if;
  if d.restitution_requested_at is not null then
    return 'already_requested';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set restitution_requested_at = now()
   where id = p_delivery_id;
  insert into public.support_reports
    (reporter_id, delivery_id, category, message, status)
  values
    (auth.uid(), p_delivery_id, 'restitution',
     'Le livreur détient le colis et demande une restitution (livraison '
       || p_delivery_id::text || '). Contacter le livreur et le client.',
     'nouveau');
  return 'ok';
end;
$$;
revoke all on function public.request_restitution(uuid) from public, anon;
grant execute on function public.request_restitution(uuid) to authenticated;

-- Annulation par le client : en attente à tout moment ; acceptée seulement
-- si elle est coincée depuis plus de 30 min (même seuil que la libération
-- automatique). Retourne : 'ok' | 'not_found' | 'not_owner' | 'too_early' |
-- 'bad_status'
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
  if d.status = 'acceptee' and d.courier_id is not null then
    update public.couriers
       set cancellations_count = cancellations_count + 1
     where id = d.courier_id;
  end if;
  return 'ok';
end;
$$;
revoke all on function public.client_cancel_delivery(uuid) from public, anon;
grant execute on function public.client_cancel_delivery(uuid) to authenticated;

-- Validation par code : verrou de ligne (les tentatives parallèles ne
-- peuvent plus dépasser 5), code 6 chiffres pour les nouvelles courses
-- (les anciens codes 4 chiffres en cours restent acceptés tels quels).
-- Retourne : 'ok' | 'wrong_code' | 'locked' | 'already_closed' |
--            'not_in_transit' | 'not_assigned' | 'not_found'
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

revoke all on function public.client_confirm_delivery(uuid) from public, anon;
grant execute on function public.client_confirm_delivery(uuid) to authenticated;

-- Déverrouillage du code par le client propriétaire (issue au verrouillage
-- après 5 échecs, sans passer par l'admin) : remet les tentatives à zéro,
-- 3 déverrouillages maximum par course.
-- Retourne : 'ok' | 'not_found' | 'not_owner' | 'not_locked' | 'unlock_limit'
create or replace function public.client_unlock_code(p_delivery uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  select * into d from public.deliveries
   where id = p_delivery for update;
  if not found then return 'not_found'; end if;
  if d.client_id is distinct from auth.uid() and not public.is_admin() then
    return 'not_owner';
  end if;
  if d.code_attempts < 5 then return 'not_locked'; end if;
  if d.code_unlocks >= 3 then return 'unlock_limit'; end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set code_attempts = 0, code_unlocks = code_unlocks + 1
   where id = p_delivery;
  return 'ok';
end;
$$;
revoke all on function public.client_unlock_code(uuid) from public, anon;
grant execute on function public.client_unlock_code(uuid) to authenticated;

-- ═══ §7. Garde d'insertion des livraisons + protection des mises à jour ════

-- À l'insertion, le serveur impose TOUT ce qui compte :
--   statut en_attente, aucun livreur, compteurs à zéro, code 6 chiffres et
--   jeton de suivi générés serveur (toujours pour le jeton ; pour le code,
--   un code client valide à 6 chiffres est conservé — l'app l'affiche au
--   client — sinon génération serveur), prix plancher recalculé depuis les
--   coordonnées (haversine × 1,25 ≈ route, formule 600 + 90/km, plafond au
--   50 F, minimum 800 F ; prix final = greatest(fourni, plancher), borné à
--   500 000 F), départ = arrivée (< 200 m) rejeté, longueurs bornées,
--   anti-spam 5 demandes en attente max par client.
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

  -- Distance haversine (km), majorée × 1,25 pour approcher la route.
  v_km := 6371 * 2 * asin(least(1, sqrt(
      power(sin(radians(new.dropoff_lat - new.pickup_lat) / 2), 2)
      + cos(radians(new.pickup_lat)) * cos(radians(new.dropoff_lat))
        * power(sin(radians(new.dropoff_lng - new.pickup_lng) / 2), 2)
    )));
  if v_km < 0.2 then
    raise exception 'Le départ et l''arrivée sont trop proches (moins de 200 m)';
  end if;
  v_floor := greatest(800,
                      ceil((600 + 90 * v_km * 1.25) / 50.0)::integer * 50);
  new.price := least(500000, greatest(coalesce(new.price, 0), v_floor));

  -- État initial imposé, quoi que le client envoie.
  new.status := 'en_attente';
  new.courier_id := null;
  new.priority := false;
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
-- ordinaires, champs sensibles figés (adresses, destinataire, prix, code…),
-- auto-acceptation interdite, status_since tenu par le serveur.
-- Le livreur assigné ne peut que : acceptee → recuperee → en_route,
-- joindre la photo de preuve et demander de l'aide sur le code.
-- Le client ne peut en direct qu'annuler une demande en attente.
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

  -- Transitions autorisées en écriture directe.
  if new.status is distinct from old.status then
    if old.status = 'en_attente' and new.status = 'acceptee' then
      -- Acceptation : soi-même, jamais sa propre demande, et seulement si
      -- on a le droit d'accepter (vérifié, en ligne, abonné…).
      if new.courier_id is distinct from auth.uid()
         or old.client_id = auth.uid()
         or not public.courier_can_accept(auth.uid()) then
        raise exception 'Acceptation non autorisée';
      end if;
    elsif old.status = 'en_attente' and new.status = 'annulee'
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
  -- Le livreur ne change que par l'acceptation ci-dessus.
  if new.courier_id is distinct from old.courier_id
     and not (old.status = 'en_attente' and new.status = 'acceptee'
              and new.courier_id = auth.uid()) then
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

-- ─── Livreurs : garde insertion + mise à jour ───────────────────────────────
-- Insertion : rôle courier requis (admin toléré pour son propre compte),
-- verified / rating / online / suspended toujours imposés à zéro — même un
-- client trafiqué ne peut plus se fabriquer un livreur « vérifié ».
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
  new.cancellations_count := 0;
  new.last_seen_at := null;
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

-- Mise à jour : verified / rating / online / suspended / compteurs ne sont
-- modifiables que par l'admin ou les RPC de confiance (courier_set_online,
-- heartbeat, admin_verify_courier, admin_set_suspension). Changer plaque,
-- photo ou pièce après vérification fait retomber le badge : re-contrôle.
create or replace function public.protect_courier_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.soutra_is_trusted() then
    return new;
  end if;
  if old.verified
     and (new.plate is distinct from old.plate
          or new.photo_url is distinct from old.photo_url
          or new.id_card_url is distinct from old.id_card_url) then
    new.verified := false;
  else
    new.verified := old.verified;
  end if;
  new.rating_avg          := old.rating_avg;
  new.rating_count        := old.rating_count;
  new.online              := old.online;
  new.suspended           := old.suspended;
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

-- ─── Profils / abonnements : protections mises à jour ───────────────────────
create or replace function public.protect_profile_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.soutra_is_trusted() then
    return new;
  end if;
  new.role     := old.role;
  new.is_admin := old.is_admin;
  new.phone    := old.phone;
  new.id       := old.id;
  if length(trim(coalesce(new.name, ''))) not between 1 and 120 then
    raise exception 'Nom invalide';
  end if;
  new.name := trim(new.name);
  if new.recovery_email is not null then
    new.recovery_email := nullif(lower(trim(new.recovery_email)), '');
    if new.recovery_email is not null
       and (length(new.recovery_email) > 254
            or new.recovery_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') then
      raise exception 'E-mail de récupération invalide';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists profiles_protect on public.profiles;
create trigger profiles_protect
  before update on public.profiles
  for each row execute function public.protect_profile_columns();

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
  return new;
end;
$$;
drop trigger if exists subscriptions_protect on public.subscriptions;
create trigger subscriptions_protect
  before update on public.subscriptions
  for each row execute function public.protect_subscription_columns();

-- ─── §9. Notes, signalements, demandes entreprise ───────────────────────────

-- Notation : livraison livrée, client propriétaire, livreur de la course,
-- jamais soi-même (fini l'auto-notation en boucle).
create or replace function public.ratings_insert_guard()
returns trigger
language plpgsql set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  if public.is_admin() then return new; end if;
  select * into d from public.deliveries where id = new.delivery_id;
  if not found
     or d.status <> 'livree'
     or d.client_id is distinct from auth.uid()
     or new.client_id is distinct from auth.uid()
     or d.courier_id is distinct from new.courier_id
     or new.courier_id = new.client_id then
    raise exception 'Notation non autorisée';
  end if;
  if new.stars not between 1 and 5 then
    raise exception 'Note invalide';
  end if;
  new.comment := left(trim(coalesce(new.comment, '')), 1000);
  return new;
end;
$$;
drop trigger if exists ratings_insert_guard on public.ratings;
create trigger ratings_insert_guard
  before insert on public.ratings
  for each row execute function public.ratings_insert_guard();

-- Signalements : statut « nouveau » imposé, longueurs bornées,
-- 5 par heure et par utilisateur (les signalements automatiques des RPC
-- de confiance ne sont pas comptés dans le quota de l'utilisateur).
create or replace function public.support_insert_guard()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_recent integer;
begin
  if not public.soutra_is_trusted() then
    new.reporter_id := auth.uid();
  end if;
  if not public.is_admin() then
    new.status := 'nouveau';
  end if;
  if length(trim(coalesce(new.message, ''))) not between 1 and 2000
     or length(trim(coalesce(new.category, ''))) not between 1 and 50 then
    raise exception 'Signalement invalide ou trop long';
  end if;
  if not public.soutra_is_trusted() then
    perform pg_advisory_xact_lock(
      hashtext('soutra_support_' || new.reporter_id::text));
    select count(*) into v_recent
      from public.support_reports
     where reporter_id = new.reporter_id
       and created_at > now() - interval '1 hour';
    if v_recent >= 5 then
      raise exception 'Trop de signalements (5 par heure maximum)';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists support_insert_guard on public.support_reports;
create trigger support_insert_guard
  before insert on public.support_reports
  for each row execute function public.support_insert_guard();

create or replace function public.business_insert_guard()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_recent integer;
begin
  if not public.soutra_is_trusted() then
    new.profile_id := auth.uid();
  end if;
  if not public.is_admin() then
    new.status := 'nouveau';
  end if;
  if length(trim(coalesce(new.company_name, ''))) not between 1 and 200
     or length(trim(coalesce(new.phone, ''))) not between 8 and 30
     or length(coalesce(new.estimated_volume, '')) > 100
     or length(coalesce(new.message, '')) > 2000 then
    raise exception 'Demande entreprise invalide ou trop longue';
  end if;
  if not public.soutra_is_trusted() and new.profile_id is not null then
    perform pg_advisory_xact_lock(
      hashtext('soutra_business_' || new.profile_id::text));
    select count(*) into v_recent
      from public.business_requests
     where profile_id = new.profile_id
       and created_at > now() - interval '1 hour';
    if v_recent >= 5 then
      raise exception 'Trop de demandes (5 par heure maximum)';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists business_insert_guard on public.business_requests;
create trigger business_insert_guard
  before insert on public.business_requests
  for each row execute function public.business_insert_guard();

-- Revenus admin RÉELS : activations de paiement SasPay encaissées
-- (renouvellements comptés, extensions gratuites exclues).
create or replace function public.admin_revenue_stats()
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  v jsonb;
begin
  if not public.is_admin() then
    raise exception 'Réservé à l''admin';
  end if;
  select jsonb_build_object(
    'total_amount', coalesce(sum(amount), 0),
    'total_activations', count(*),
    'last_30d_amount', coalesce(sum(amount) filter
      (where created_at > now() - interval '30 days'), 0),
    'last_30d_activations', count(*) filter
      (where created_at > now() - interval '30 days'),
    'today_amount', coalesce(sum(amount) filter
      (where created_at >= date_trunc('day', now())), 0),
    'today_activations', count(*) filter
      (where created_at >= date_trunc('day', now())),
    'unmatched_events', (select count(*) from public.saspay_events_processed
                          where outcome = 'unmatched'),
    'pending_sessions', (select count(*) from public.saspay_sessions
                          where status = 'pending')
  ) into v
  from public.payment_activations
  where source = 'saspay';
  return v;
end;
$$;
revoke all on function public.admin_revenue_stats() from public, anon;
grant execute on function public.admin_revenue_stats() to authenticated;

-- ═══ §8. RLS vie privée ════════════════════════════════════════════════════
-- (En plus des privilèges par colonne du §2 : la RLS filtre les lignes,
-- les privilèges filtrent les colonnes. Les deux ensemble ferment l'accès.)

-- Profils : soi, admin, livreurs vérifiés (nom/rôle seulement — le téléphone
-- est révoqué au §2), et le vis-à-vis d'une de mes courses (le livreur
-- assigné voit le nom de son client, le client celui de son livreur).
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated
  using (
    id = auth.uid()
    or public.is_admin()
    or exists (select 1 from public.couriers c
                where c.id = profiles.id and c.verified and not c.suspended)
    or exists (select 1 from public.deliveries d
                where (d.client_id = profiles.id and d.courier_id = auth.uid())
                   or (d.courier_id = profiles.id and d.client_id = auth.uid()))
  );

-- Livreurs : soi, admin, livreurs vérifiés non suspendus, et le client
-- d'une course de ce livreur (même non vérifié : il doit voir plaque/note
-- de celui qui transporte son colis ; photo/pièce restent révoquées au §2).
drop policy if exists couriers_select on public.couriers;
create policy couriers_select on public.couriers
  for select to authenticated
  using (
    id = auth.uid()
    or public.is_admin()
    or (verified and not suspended)
    or exists (select 1 from public.deliveries d
                where d.courier_id = couriers.id and d.client_id = auth.uid())
  );

-- Positions GPS : soi, admin, et le client d'une course ACTIVE de ce
-- livreur. Fini le GPS de tous les livreurs en ligne pour tout compte.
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
         and d.status in ('acceptee', 'recuperee', 'en_route'))
  );

-- Livraisons : mêmes règles qu'avant, mais courier_can_accept est désormais
-- strict (vérifié + dossier + en ligne effectif + abonné + non suspendu) et
-- l'auto-acceptation est aussi fermée dans la politique.
drop policy if exists deliveries_select on public.deliveries;
create policy deliveries_select on public.deliveries
  for select to authenticated
  using (
    client_id = auth.uid()
    or courier_id = auth.uid()
    or public.is_admin()
    or (status = 'en_attente'
        and city = public.my_courier_city()
        and public.courier_can_accept(auth.uid()))
  );

drop policy if exists deliveries_insert on public.deliveries;
create policy deliveries_insert on public.deliveries
  for insert to authenticated
  with check (client_id = auth.uid() and courier_id is null
              and status = 'en_attente');

drop policy if exists deliveries_update_client_cancel on public.deliveries;
create policy deliveries_update_client_cancel on public.deliveries
  for update to authenticated
  using (client_id = auth.uid() and status = 'en_attente')
  with check (client_id = auth.uid() and status = 'annulee');

drop policy if exists deliveries_update_courier_accept on public.deliveries;
create policy deliveries_update_courier_accept on public.deliveries
  for update to authenticated
  using (
    status = 'en_attente'
    and client_id <> auth.uid()
    and city = public.my_courier_city()
    and public.courier_can_accept(auth.uid())
  )
  with check (courier_id = auth.uid() and status = 'acceptee'
              and client_id <> auth.uid());

drop policy if exists deliveries_update_courier_run on public.deliveries;
create policy deliveries_update_courier_run on public.deliveries
  for update to authenticated
  using (courier_id = auth.uid()
         and status in ('acceptee', 'recuperee', 'en_route'))
  with check (courier_id = auth.uid()
              and status in ('acceptee', 'recuperee', 'en_route'));

-- Aucun accès anonyme direct aux tables (le suivi public passe par RPC).
revoke all on table
  public.courier_positions, public.ratings, public.saved_addresses,
  public.support_reports, public.business_requests, public.referrals,
  public.promo_codes, public.promo_redemptions,
  public.saspay_sessions, public.saspay_events
from public, anon;

-- ═══ §10. pg_cron : expiration + courses coincées, chaque minute ═══════════
do $$
begin
  create extension if not exists pg_cron;
  perform cron.unschedule(jobid)
    from cron.job
   where jobname in ('soutramotor-expire-stale-deliveries',
                     'soutramotor-release-stuck-deliveries');
  perform cron.schedule(
    'soutramotor-expire-stale-deliveries', '* * * * *',
    'select public.expire_stale_deliveries()');
  perform cron.schedule(
    'soutramotor-release-stuck-deliveries', '* * * * *',
    'select public.release_stuck_deliveries()');
exception
  when others then
    raise notice 'pg_cron indisponible (%) : expiration et libération via les appels RPC de l''app uniquement.', sqlerrm;
end;
$$;

-- Nettoyage immédiat à l'application de la migration.
select public.expire_stale_deliveries() as demandes_expirees_maintenant;
select public.release_stuck_deliveries() as courses_coincees_traitees;

-- ═══ §11. Vérifications finales (lecture seule) ═════════════════════════════

-- 1. Colonnes sensibles ILLISIBLES par authenticated (false attendu partout),
--    colonnes normales lisibles (true attendu).
select
  has_column_privilege('authenticated', 'public.deliveries', 'confirmation_code', 'select') as code_lisible,
  has_column_privilege('authenticated', 'public.deliveries', 'tracking_token', 'select')    as jeton_lisible,
  has_column_privilege('authenticated', 'public.deliveries', 'recipient_phone', 'select')   as tel_destinataire_lisible,
  has_column_privilege('authenticated', 'public.couriers', 'id_card_url', 'select')         as piece_lisible,
  has_column_privilege('authenticated', 'public.couriers', 'photo_url', 'select')           as photo_lisible,
  has_column_privilege('authenticated', 'public.profiles', 'phone', 'select')               as tel_profil_lisible,
  has_column_privilege('authenticated', 'public.profiles', 'recovery_email', 'select')      as email_recup_lisible,
  has_column_privilege('authenticated', 'public.deliveries', 'status', 'select')            as statut_lisible,
  has_table_privilege('authenticated', 'public.subscriptions', 'insert')                    as abo_insert_direct,
  has_table_privilege('authenticated', 'public.subscriptions', 'update')                    as abo_update_direct;

-- 2. Fonctions sensibles non exécutables par anon (false attendu), suivi
--    public exécutable par anon (true attendu).
select
  has_function_privilege('anon', 'public.apply_referral_bonus(uuid)', 'execute')            as parrainage_anon,
  has_function_privilege('anon', 'public.redeem_promo_code(text)', 'execute')               as promo_anon,
  has_function_privilege('anon', 'public.complete_delivery(uuid, text)', 'execute')         as code_anon,
  has_function_privilege('authenticated', 'public.extend_subscription_days(uuid, integer)', 'execute') as extension_directe,
  has_function_privilege('anon', 'public.get_public_tracking(text)', 'execute')             as suivi_public_anon;

-- 3. État métier : livreurs vérifiés (0 attendu juste après le reset, hors
--    admin), suspendus, abonnements au-delà du plafond (0 attendu),
--    doublons de course active (0 attendu), sessions SasPay en attente.
select
  (select count(*) from public.couriers c
    where c.verified
      and not exists (select 1 from public.profiles p
                       where p.id = c.id and p.is_admin)) as livreurs_verifies_non_admin,
  (select count(*) from public.couriers where suspended)  as livreurs_suspendus,
  (select count(*) from public.subscriptions
    where ends_at > now() + interval '400 days')          as abonnements_au_dela_plafond,
  (select count(*) from (
     select courier_id from public.deliveries
      where courier_id is not null
        and status in ('acceptee', 'recuperee', 'en_route')
      group by courier_id having count(*) > 1) dup)       as livreurs_multi_courses_actives,
  (select count(*) from public.saspay_sessions
    where status = 'pending')                             as sessions_saspay_pending,
  (select count(*) from public.deliveries
    where status = 'en_attente'
      and coalesce(pending_since, created_at)
          < now() - interval '15 minutes')                as demandes_perimees_restantes;

-- 4. RLS active sur toutes les tables (true attendu partout).
select relname, relrowsecurity as rls_active
  from pg_class
 where relnamespace = 'public'::regnamespace
   and relkind = 'r'
   and relname in ('profiles', 'couriers', 'courier_positions',
                   'subscriptions', 'deliveries', 'ratings',
                   'saved_addresses', 'support_reports', 'business_requests',
                   'referrals', 'promo_codes', 'promo_redemptions',
                   'saspay_sessions', 'saspay_events',
                   'saspay_events_processed', 'payment_activations',
                   'soutra_migrations_applied')
 order by relname;

-- 5. Jobs pg_cron (2 lignes attendues si pg_cron est disponible).
do $$
declare
  r record;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    for r in execute
      'select jobname, schedule, active from cron.job
        where jobname like ''soutramotor-%'' order by jobname'
    loop
      raise notice 'pg_cron : % | % | actif=%', r.jobname, r.schedule, r.active;
    end loop;
  else
    raise notice 'pg_cron absent : expiration/libération via l''app uniquement.';
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin. Étapes suivantes :
--   1. Redéployer saspay-webhook, saspay-create-checkout, register-user.
--   2. Republier l'app (colonnes explicites, RPC, heartbeat) EN MÊME TEMPS :
--      sans heartbeat, plus aucun livreur ne peut accepter ; sans colonnes
--      explicites, les « select * » échoueront sur les colonnes révoquées.
--   3. L'admin revalide les livreurs (admin_verify_courier) après avoir vu
--      leurs pièces (get_courier_documents) — sinon aucun ne peut travailler.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══ §12. RPC d'intégration app (ajoutées à l'intégration) ════════════════
create or replace function public.get_my_tracking_token(p_delivery uuid)
returns text language sql stable security definer set search_path = public as $$
  select d.tracking_token from public.deliveries d
   where d.id = p_delivery and (d.client_id = auth.uid() or public.is_admin());
$$;
revoke all on function public.get_my_tracking_token(uuid) from public, anon;
grant execute on function public.get_my_tracking_token(uuid) to authenticated;

create or replace function public.set_recovery_email(p_email text)
returns text language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return 'not_authenticated'; end if;
  if p_email is null or p_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then return 'invalid_email'; end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.profiles set recovery_email = lower(trim(p_email)) where id = auth.uid();
  return 'ok';
end; $$;
revoke all on function public.set_recovery_email(text) from public, anon;
grant execute on function public.set_recovery_email(text) to authenticated;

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
    online = case when v_identity_changed then false else online end
  where id = auth.uid();
  return case when v_identity_changed then 'revalidation_required' else 'ok' end;
end; $$;
revoke all on function public.update_courier_profile(text,text,text,text) from public, anon;
grant execute on function public.update_courier_profile(text,text,text,text) to authenticated;

create or replace function public.admin_get_profiles(p_ids uuid[])
returns table (id uuid, name text, phone text)
language sql stable security definer set search_path = public as $$
  select p.id, p.name, p.phone from public.profiles p
   where public.is_admin() and p.id = any (p_ids);
$$;
revoke all on function public.admin_get_profiles(uuid[]) from public, anon;
grant execute on function public.admin_get_profiles(uuid[]) to authenticated;

create or replace function public.admin_search_profiles(p_query text)
returns table (id uuid, name text, phone text)
language sql stable security definer set search_path = public as $$
  select p.id, p.name, p.phone from public.profiles p
   where public.is_admin()
     and (p.name ilike '%' || p_query || '%' or p.phone ilike '%' || p_query || '%')
   limit 100;
$$;
revoke all on function public.admin_search_profiles(text) from public, anon;
grant execute on function public.admin_search_profiles(text) to authenticated;

-- Réconciliation admin : dit la vérité, n'active rien sans preuve SasPay.
create or replace function public.admin_reconcile_saspay_session(p_session_id text)
returns text language plpgsql security definer set search_path = public as $$
declare v_paid boolean;
begin
  if not public.is_admin() then return 'not_admin'; end if;
  select exists (select 1 from public.saspay_sessions s
                  where s.session_id = p_session_id and s.status = 'paid')
    into v_paid;
  if v_paid then return 'already_paid_check_activations'; end if;
  return 'not_paid_verify_in_saspay_before_manual_activation';
end; $$;
revoke all on function public.admin_reconcile_saspay_session(text) from public, anon;
grant execute on function public.admin_reconcile_saspay_session(text) to authenticated;

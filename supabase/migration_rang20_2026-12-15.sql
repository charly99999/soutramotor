-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration rang 20 : notifications push FCM
-- (15 déc. 2026 — mission Marc : alertes de courses niveau Yango)
-- ═══════════════════════════════════════════════════════════════════════════
-- Applicable UNIQUEMENT après la chaîne canonique 1 → 19. Idempotente à
-- sa place. Le rang 20 ne s'enregistre qu'en TOUTE FIN de fichier.
--
-- CE QUE FAIT CE FICHIER (et rien d'autre) :
--   §1 table device_push_tokens : jetons FCM des appareils (Android
--      Capacitor + Web Push Firebase/VAPID), RLS activée, AUCUN accès
--      direct pour anon/authenticated (RPC uniquement, jetons jamais
--      relisibles par un autre utilisateur, ni par soi-même en direct).
--   §2 table push_notifications : file d'envoi (outbox) dédupliquée par
--      dedupe_key unique — une offre = au plus une notification par
--      livreur, un changement de statut = au plus une notification par
--      destinataire. Accès service_role uniquement.
--   §3 RPC register/unregister/get_push_device_status pour l'app
--      connectée (auth.uid() imposé côté serveur, jamais un user_id
--      fourni par le client).
--   §4 déclencheurs : insertion d'une offre de dispatch → notification
--      au livreur offert (prix + ville seulement, aucune adresse, aucun
--      téléphone dans le contenu) ; changement de statut d'une course →
--      notification au client (acceptée/récupérée/en route/livrée/
--      annulée/restitution) et au livreur si annulation.
--   §5 RPC service_role pour l'Edge Function send-push : claim atomique
--      d'un lot (FOR UPDATE SKIP LOCKED), complétion, invalidation des
--      jetons morts, compteurs honnêtes pour l'écran client
--      (get_delivery_push_status : « alertés » seulement si sent > 0).
--
-- CE QUE CE FICHIER NE TOUCHE PAS : paiements SasPay/MTN/Wave, tarifs,
-- commissions, abonnements, dispatch (vagues/30 s/acceptation atomique
-- inchangés), RLS existantes. Aucun secret ici : les identifiants
-- Firebase vivent dans les secrets Supabase de l'Edge Function
-- send-push (voir PUSH_NOTIFICATIONS.md). Sans configuration Firebase,
-- les notifications restent en file puis expirent proprement
-- (skipped/failed tracés) : rien n'est annoncé comme envoyé à tort.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══ §0. Prérequis : vérifier AVANT tout, enregistrer le rang 20 à la fin ═
do $$
declare
  v_max_rank integer;
  v_missing text;
begin
  if to_regclass('public.schema_migrations') is null then
    raise exception
      'Prérequis rang 20 absent : registre public.schema_migrations introuvable. Appliquer la chaîne 1 à 19 (voir supabase/ORDRE_MIGRATIONS.md) avant ce fichier.';
  end if;
  select coalesce(max(rank), 0) into v_max_rank
    from public.schema_migrations;
  if v_max_rank > 20 then
    raise exception
      'Migration migration_rang20_2026-12-15.sql (rang 20) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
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
      ('migration_rang18_2026-12-15.sql', 18),
      ('migration_rang19_2026-12-15.sql', 19)
    ) as expected(name, rank)
   where not exists (
     select 1 from public.schema_migrations m
      where m.name = expected.name and m.rank >= expected.rank);
  if v_missing is not null then
    raise exception
      'Prérequis rang 20 incomplets : migrations non enregistrées (%) — appliquer la chaîne 1 à 19 dans l''ordre. Rang 20 NON enregistré.',
      v_missing;
  end if;
  if exists (select 1 from public.schema_migrations
              where rank = 20
                and name <> 'migration_rang20_2026-12-15.sql') then
    raise exception
      'Registre incohérent : un autre fichier occupe déjà le rang 20. Voir supabase/ORDRE_MIGRATIONS.md.';
  end if;
  if to_regclass('public.deliveries') is null
     or to_regclass('public.delivery_offers') is null
     or to_regclass('public.profiles') is null
     or to_regclass('public.couriers') is null then
    raise exception
      'Prérequis rang 20 incomplets : tables deliveries/delivery_offers/profiles/couriers absentes. Rang 20 NON enregistré.';
  end if;
end;
$$;

-- ═══ §1. Jetons d'appareils (FCM Android + Web Push Firebase) ═════════════
create table if not exists public.device_push_tokens (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles (id) on delete cascade,
  platform      text not null check (platform in ('android', 'web', 'ios')),
  token         text not null check (char_length(token) between 20 and 4096),
  enabled       boolean not null default true,
  device_label  text,
  app_version   text,
  failure_count integer not null default 0,
  last_error    text,
  last_seen_at  timestamptz not null default now(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (token)
);
create index if not exists idx_device_push_tokens_user
  on public.device_push_tokens (user_id) where enabled;
alter table public.device_push_tokens enable row level security;
revoke all on table public.device_push_tokens from public, anon, authenticated;
grant select, insert, update, delete
  on table public.device_push_tokens to service_role;

-- ═══ §2. File d'envoi dédupliquée (outbox) ════════════════════════════════
create table if not exists public.push_notifications (
  id                uuid primary key default gen_random_uuid(),
  dedupe_key        text not null unique,
  recipient_user_id uuid not null references public.profiles (id) on delete cascade,
  delivery_id       uuid references public.deliveries (id) on delete cascade,
  kind              text not null,
  title             text not null,
  body              text not null,
  data              jsonb not null default '{}'::jsonb,
  status            text not null default 'pending'
                    check (status in ('pending', 'sending', 'sent', 'failed', 'skipped')),
  attempts          integer not null default 0,
  next_attempt_at   timestamptz not null default now(),
  claimed_at        timestamptz,
  sent_at           timestamptz,
  last_error        text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists idx_push_notifications_pending
  on public.push_notifications (next_attempt_at, created_at)
  where status = 'pending';
create index if not exists idx_push_notifications_delivery
  on public.push_notifications (delivery_id, kind, status);
alter table public.push_notifications enable row level security;
revoke all on table public.push_notifications from public, anon, authenticated;
grant select, insert, update, delete
  on table public.push_notifications to service_role;

-- ═══ §3. RPC app connectée : enregistrer / retirer / état de SON jeton ════
-- L'identité vient de auth.uid() : impossible d'enregistrer un jeton pour
-- quelqu'un d'autre. Un même jeton réenregistré par un autre compte (télé-
-- phone revendu, déconnexion oubliée) est réassigné au compte courant :
-- l'ancien compte ne reçoit plus rien sur cet appareil.
create or replace function public.register_push_token(
  p_platform text,
  p_token text,
  p_device_label text default null,
  p_app_version text default null)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then return 'not_authenticated'; end if;
  if p_platform not in ('android', 'web', 'ios') then return 'bad_platform'; end if;
  if p_token is null or char_length(trim(p_token)) < 20
     or char_length(p_token) > 4096 then
    return 'bad_token';
  end if;
  if not exists (select 1 from public.profiles where id = v_uid) then
    return 'no_profile';
  end if;
  -- Plafond anti-abus : 10 appareils actifs par compte.
  if (select count(*) from public.device_push_tokens
       where user_id = v_uid and enabled and token <> trim(p_token)) >= 10 then
    return 'too_many_devices';
  end if;
  insert into public.device_push_tokens
    (user_id, platform, token, enabled, device_label, app_version,
     failure_count, last_error, last_seen_at, updated_at)
  values
    (v_uid, p_platform, trim(p_token), true,
     nullif(left(coalesce(p_device_label, ''), 120), ''),
     nullif(left(coalesce(p_app_version, ''), 40), ''),
     0, null, now(), now())
  on conflict (token) do update set
    user_id = excluded.user_id,
    platform = excluded.platform,
    enabled = true,
    device_label = excluded.device_label,
    app_version = excluded.app_version,
    failure_count = 0,
    last_error = null,
    last_seen_at = now(),
    updated_at = now();
  return 'ok';
end;
$$;
revoke all on function public.register_push_token(text, text, text, text)
  from public, anon;
grant execute on function public.register_push_token(text, text, text, text)
  to authenticated, service_role;

create or replace function public.unregister_push_token(p_token text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then return 'not_authenticated'; end if;
  delete from public.device_push_tokens
   where user_id = v_uid and token = trim(coalesce(p_token, ''));
  return 'ok';
end;
$$;
revoke all on function public.unregister_push_token(text) from public, anon;
grant execute on function public.unregister_push_token(text)
  to authenticated, service_role;

-- État honnête pour l'interface : combien d'appareils actifs pour MOI.
create or replace function public.get_push_device_status()
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_count integer;
begin
  if v_uid is null then return jsonb_build_object('devices', 0); end if;
  select count(*) into v_count
    from public.device_push_tokens
   where user_id = v_uid and enabled;
  return jsonb_build_object('devices', v_count);
end;
$$;
revoke all on function public.get_push_device_status() from public, anon;
grant execute on function public.get_push_device_status()
  to authenticated, service_role;

-- ═══ §4. Mise en file + déclencheurs ══════════════════════════════════════
create or replace function public.soutra_enqueue_push(
  p_recipient uuid,
  p_delivery uuid,
  p_kind text,
  p_title text,
  p_body text,
  p_data jsonb,
  p_dedupe text)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_inserted integer;
begin
  if p_recipient is null then return false; end if;
  insert into public.push_notifications
    (dedupe_key, recipient_user_id, delivery_id, kind, title, body, data)
  values
    (p_dedupe, p_recipient, p_delivery, p_kind, p_title, p_body,
     coalesce(p_data, '{}'::jsonb))
  on conflict (dedupe_key) do nothing;
  get diagnostics v_inserted = row_count;
  return v_inserted > 0;
end;
$$;
revoke all on function public.soutra_enqueue_push(uuid, uuid, text, text, text, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.soutra_enqueue_push(uuid, uuid, text, text, text, jsonb, text)
  to service_role;

-- Offre de dispatch créée → alerte au livreur offert. Contenu minimal :
-- prix et ville, jamais adresse/téléphone/code (confidentialité + écran
-- verrouillé). L'offre expire en 30 s : l'Edge Function pose un TTL court.
create or replace function public.soutra_push_on_offer()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_price integer;
  v_city text;
  v_speed text;
begin
  if new.status <> 'offered' then return new; end if;
  select price, city, coalesce(speed, 'standard')
    into v_price, v_city, v_speed
    from public.deliveries where id = new.delivery_id;
  if v_price is null then return new; end if;
  perform public.soutra_enqueue_push(
    new.courier_id,
    new.delivery_id,
    'new_offer',
    '🚨 NOUVELLE COURSE SOUTRAMOTOR',
    'Une livraison est disponible près de toi à ' || v_city ||
      '. Prix : ' || v_price || ' FCFA (100 % pour toi). ' ||
      'Ouvre SOUTRAMOTOR pour accepter — 30 secondes.',
    jsonb_build_object(
      'type', 'new_offer',
      'delivery_id', new.delivery_id::text,
      'offer_id', new.id::text,
      'speed', v_speed,
      'url', '/?delivery=' || new.delivery_id::text),
    'offer:' || new.id::text);
  return new;
end;
$$;
revoke all on function public.soutra_push_on_offer()
  from public, anon, authenticated;
drop trigger if exists trg_push_on_offer on public.delivery_offers;
create trigger trg_push_on_offer
  after insert on public.delivery_offers
  for each row execute function public.soutra_push_on_offer();

-- Changement de statut → client prévenu à chaque étape réelle ; livreur
-- prévenu si la course est annulée/restituée. Déduplication par
-- (course, statut, livreur) : une réassignation après annulation livreur
-- renotifie légitimement, un rejeu du même statut non.
create or replace function public.soutra_push_on_delivery_status()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_title text;
  v_body text;
  v_kind text;
begin
  if new.status is not distinct from old.status then return new; end if;
  v_kind := 'delivery_' || new.status::text;
  case new.status
    when 'acceptee' then
      v_title := '🏍️ Livreur trouvé !';
      v_body := 'Un livreur a accepté ta demande et se rend au point de retrait.';
    when 'recuperee' then
      v_title := '📦 Colis récupéré';
      v_body := 'Ton colis est entre les mains du livreur.';
    when 'en_route' then
      v_title := '🛣️ Livraison en route';
      v_body := 'Le livreur est en route vers la destination.';
    when 'livree' then
      v_title := '✅ Livraison terminée';
      v_body := 'Ton colis a été livré. Merci d''utiliser SOUTRAMOTOR !';
    when 'annulee' then
      v_title := '❌ Demande annulée';
      v_body := 'Ta demande de livraison a été annulée. Tu peux en créer une nouvelle.';
    when 'a_restituer' then
      v_title := '↩️ Restitution en cours';
      v_body := 'Le livreur rapporte ton colis : suis la restitution dans l''application.';
    else
      return new;
  end case;
  perform public.soutra_enqueue_push(
    new.client_id, new.id, v_kind, v_title, v_body,
    jsonb_build_object('type', v_kind, 'delivery_id', new.id::text,
                       'url', '/?delivery=' || new.id::text),
    'delivery:' || new.id::text || ':' || new.status::text || ':' ||
      coalesce(new.courier_id::text, 'none'));
  -- Livreur assigné prévenu d'une annulation/restitution (pas de ses
  -- propres avancements : il vient de les faire).
  if new.status in ('annulee', 'a_restituer')
     and new.courier_id is not null
     and new.courier_id <> new.client_id then
    perform public.soutra_enqueue_push(
      new.courier_id, new.id, v_kind || '_courier',
      case new.status when 'annulee' then '❌ Course annulée'
                      else '↩️ Restitution demandée' end,
      case new.status when 'annulee'
        then 'Cette course a été annulée : ne te déplace plus.'
        else 'Rapporte le colis selon les instructions dans l''application.' end,
      jsonb_build_object('type', v_kind, 'delivery_id', new.id::text,
                         'url', '/?delivery=' || new.id::text),
      'delivery:' || new.id::text || ':' || new.status::text ||
        ':courier:' || new.courier_id::text);
  end if;
  return new;
end;
$$;
revoke all on function public.soutra_push_on_delivery_status()
  from public, anon, authenticated;
drop trigger if exists trg_push_on_delivery_status on public.deliveries;
create trigger trg_push_on_delivery_status
  after update of status on public.deliveries
  for each row execute function public.soutra_push_on_delivery_status();

-- ═══ §5. RPC service_role pour l'Edge Function send-push ══════════════════
-- Claim atomique : deux exécutions simultanées ne prennent jamais la même
-- ligne (SKIP LOCKED). Périmètre optionnel : une course (déclenchement par
-- l'app du client/livreur concerné, vérifié dans l'Edge Function) ou tout
-- (webhook base de données / cron avec secret). Les offres expirées et
-- les notifications trop vieilles sont closes en 'skipped', jamais
-- envoyées en retard comme si elles étaient fraîches.
create or replace function public.claim_push_batch(
  p_limit integer default 50,
  p_delivery uuid default null)
returns setof public.push_notifications
language plpgsql security definer set search_path = public
as $$
begin
  update public.push_notifications n
     set status = 'skipped', last_error = 'expired_before_send',
         updated_at = now()
   where n.status = 'pending'
     and n.created_at < now() - interval '10 minutes';
  update public.push_notifications n
     set status = 'pending', next_attempt_at = now(), updated_at = now()
   where n.status = 'sending'
     and n.claimed_at < now() - interval '2 minutes'
     and n.attempts < 5;
  return query
  update public.push_notifications n
     set status = 'sending', claimed_at = now(),
         attempts = n.attempts + 1, updated_at = now()
   where n.id in (
     select id from public.push_notifications
      where status = 'pending'
        and next_attempt_at <= now()
        and (p_delivery is null or delivery_id = p_delivery)
      order by created_at
      limit greatest(1, least(coalesce(p_limit, 50), 200))
      for update skip locked)
  returning n.*;
end;
$$;
revoke all on function public.claim_push_batch(integer, uuid)
  from public, anon, authenticated;
grant execute on function public.claim_push_batch(integer, uuid)
  to service_role;

create or replace function public.complete_push_notification(
  p_id uuid,
  p_outcome text,
  p_error text default null)
returns text
language plpgsql security definer set search_path = public
as $$
begin
  if p_outcome = 'sent' then
    update public.push_notifications
       set status = 'sent', sent_at = now(), last_error = null,
           updated_at = now()
     where id = p_id;
  elsif p_outcome = 'skipped' then
    update public.push_notifications
       set status = 'skipped', last_error = left(coalesce(p_error, 'skipped'), 500),
           updated_at = now()
     where id = p_id;
  elsif p_outcome = 'retry' then
    update public.push_notifications
       set status = case when attempts >= 5 then 'failed' else 'pending' end,
           next_attempt_at = now() + (interval '20 seconds' * greatest(1, attempts)),
           last_error = left(coalesce(p_error, 'retry'), 500),
           updated_at = now()
     where id = p_id;
  else
    update public.push_notifications
       set status = 'failed', last_error = left(coalesce(p_error, 'failed'), 500),
           updated_at = now()
     where id = p_id;
  end if;
  return 'ok';
end;
$$;
revoke all on function public.complete_push_notification(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.complete_push_notification(uuid, text, text)
  to service_role;

-- Jeton mort (UNREGISTERED / invalid) : désactivé immédiatement pour ne
-- plus jamais lui envoyer ; échec transitoire : compteur, coupure à 5.
create or replace function public.report_push_token_result(
  p_token text,
  p_ok boolean,
  p_invalid boolean default false,
  p_error text default null)
returns text
language plpgsql security definer set search_path = public
as $$
begin
  if p_ok then
    update public.device_push_tokens
       set failure_count = 0, last_error = null, last_seen_at = now(),
           updated_at = now()
     where token = p_token;
  elsif p_invalid then
    update public.device_push_tokens
       set enabled = false, failure_count = failure_count + 1,
           last_error = left(coalesce(p_error, 'invalid_token'), 500),
           updated_at = now()
     where token = p_token;
  else
    update public.device_push_tokens
       set failure_count = failure_count + 1,
           enabled = failure_count + 1 < 5,
           last_error = left(coalesce(p_error, 'send_failed'), 500),
           updated_at = now()
     where token = p_token;
  end if;
  return 'ok';
end;
$$;
revoke all on function public.report_push_token_result(text, boolean, boolean, text)
  from public, anon, authenticated;
grant execute on function public.report_push_token_result(text, boolean, boolean, text)
  to service_role;

-- Compteurs HONNÊTES pour l'écran client : « livreurs alertés » seulement
-- quand FCM a accepté au moins un envoi (sent). Réservé au client
-- propriétaire de la course (ou admin).
create or replace function public.get_delivery_push_status(p_delivery uuid)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_client uuid;
  v_is_admin boolean;
  v_sent integer;
  v_pending integer;
  v_failed integer;
begin
  if v_uid is null then return null; end if;
  select client_id into v_client from public.deliveries where id = p_delivery;
  if v_client is null then return null; end if;
  select coalesce(is_admin, false) into v_is_admin
    from public.profiles where id = v_uid;
  if v_client <> v_uid and not coalesce(v_is_admin, false) then
    return null;
  end if;
  select
    count(*) filter (where status = 'sent'),
    count(*) filter (where status in ('pending', 'sending')),
    count(*) filter (where status in ('failed', 'skipped'))
    into v_sent, v_pending, v_failed
    from public.push_notifications
   where delivery_id = p_delivery and kind = 'new_offer';
  return jsonb_build_object(
    'offers_alerted', coalesce(v_sent, 0),
    'offers_pending', coalesce(v_pending, 0),
    'offers_failed', coalesce(v_failed, 0));
end;
$$;
revoke all on function public.get_delivery_push_status(uuid) from public, anon;
grant execute on function public.get_delivery_push_status(uuid)
  to authenticated, service_role;

-- Purge bornée (appelée par l'Edge Function au plus 1 fois/heure) :
-- file terminale > 30 jours supprimée, jetons désactivés > 90 jours.
create or replace function public.purge_push_notifications()
returns integer
language plpgsql security definer set search_path = public
as $$
declare
  v_n integer;
begin
  delete from public.push_notifications
   where status in ('sent', 'failed', 'skipped')
     and created_at < now() - interval '30 days';
  get diagnostics v_n = row_count;
  delete from public.device_push_tokens
   where not enabled and updated_at < now() - interval '90 days';
  return v_n;
end;
$$;
revoke all on function public.purge_push_notifications()
  from public, anon, authenticated;
grant execute on function public.purge_push_notifications() to service_role;

-- ═══ §6. Réaffirmations rang 15 (contrat, comme aux rangs 17 à 19) ══════
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
revoke all on function public.soutra_courier_can_take_delivery_internal(
  uuid, uuid) from public, anon, authenticated;

-- ═══ §7. Enregistrement du rang + contrôles finaux ════════════════════════
insert into public.schema_migrations (name, rank)
values ('migration_rang20_2026-12-15.sql', 20)
on conflict (name) do update set rank = excluded.rank;

notify pgrst, 'reload schema';

select
  exists (select 1 from public.schema_migrations
           where rank = 20
             and name = 'migration_rang20_2026-12-15.sql')
    as rang_20_enregistre,
  to_regclass('public.device_push_tokens') is not null
    as table_jetons_presente,
  to_regclass('public.push_notifications') is not null
    as table_file_presente,
  has_table_privilege('authenticated', 'public.device_push_tokens', 'select')
    as jetons_lisibles_direct,
  has_table_privilege('authenticated', 'public.push_notifications', 'select')
    as file_lisible_direct,
  has_function_privilege('authenticated',
    'public.register_push_token(text,text,text,text)', 'execute')
    as register_auth,
  has_function_privilege('authenticated',
    'public.claim_push_batch(integer,uuid)', 'execute')
    as claim_auth,
  has_function_privilege('service_role',
    'public.claim_push_batch(integer,uuid)', 'execute')
    as claim_service,
  (select count(*) from pg_trigger
    where tgname in ('trg_push_on_offer', 'trg_push_on_delivery_status')
      and not tgisinternal) as declencheurs_push;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin rang 20. Même fenêtre : déployer l'Edge Function send-push
-- (verify_jwt = true, voir supabase/config.toml), poser les secrets
-- Firebase (PUSH_NOTIFICATIONS.md), republier l'app, reconstruire l'APK
-- avec google-services.json. Sans secrets Firebase, la file se remplit
-- puis expire en 'skipped' tracé : aucune fausse alerte annoncée.
-- ═══════════════════════════════════════════════════════════════════════════

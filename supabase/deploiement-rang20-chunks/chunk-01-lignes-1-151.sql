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

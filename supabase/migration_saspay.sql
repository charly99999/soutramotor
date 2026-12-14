-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ne jamais réappliquer ce fichier (rang 4) après une migration de rang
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
    if v_max_rank > 4 then
      raise exception
        'Migration migration_saspay.sql (rang 4) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration « Paiement en ligne SasPay » (abonnements)
-- ═══════════════════════════════════════════════════════════════════════════
-- À exécuter MANUELLEMENT, une seule fois, AVANT de déployer les Edge
-- Functions « saspay-create-checkout » et « saspay-webhook » :
--   Supabase Dashboard → SQL Editor → New query → coller → Run.
--
-- Contenu :
--   1. Nouvelle valeur « saspay » dans l'enum payment_method : les
--      abonnements activés par un paiement SasPay sont marqués ainsi
--      (le réseau exact — Orange Money, MTN, Wave, Moov… — est conservé
--      dans saspay_events, colonne network + payload brut).
--   2. Table saspay_sessions : les sessions de checkout créées par
--      « saspay-create-checkout », AVANT le départ du livreur vers la
--      page de paiement. C'est elle qui fait le lien session → livreur :
--      le webhook SasPay « transaction.success » ne contient NI les
--      metadata de la session NI l'id de la session (voir la doc
--      officielle, format de l'enveloppe) — la fonction webhook
--      réconcilie donc la transaction reçue avec les sessions en attente
--      via l'endpoint de statut de session de l'API SasPay.
--   3. Table saspay_events : journal des webhooks SasPay reçus, avec
--      contrainte d'UNICITÉ sur la référence de transaction = mécanisme
--      d'idempotence (un même paiement ne peut pas activer deux fois
--      +30 jours, même si SasPay renvoie l'événement).
--
-- Note : « ALTER TYPE ... ADD VALUE » ne peut pas être exécuté à
-- l'intérieur d'un bloc de transaction sur certaines versions de
-- PostgreSQL. Si l'éditeur SQL signale une erreur de transaction,
-- exécutez la ligne 1 séparément, puis le reste.
-- ═══════════════════════════════════════════════════════════════════════════

-- 1. Enum : valeur « saspay » ───────────────────────────────────────────────
alter type public.payment_method add value if not exists 'saspay';

-- 2. Sessions de checkout SasPay ────────────────────────────────────────────
create table if not exists public.saspay_sessions (
  session_id            text primary key,           -- id SasPay de la session (uuid)
  courier_id            uuid not null references public.couriers (id) on delete cascade,
  amount                numeric not null default 2000,  -- montant demandé (FCFA)
  currency              text not null default 'XOF',
  status                text not null default 'pending',
                        -- pending → paid | failed | expired | cancelled
  transaction_id        text,                        -- id SasPay de la transaction payante
  transaction_reference text unique,                 -- référence SasPay (unicité = 2e verrou d'idempotence)
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  paid_at               timestamptz
);

create index if not exists idx_saspay_sessions_pending
  on public.saspay_sessions (status, created_at desc);
create index if not exists idx_saspay_sessions_courier
  on public.saspay_sessions (courier_id, created_at desc);

-- 3. Journal des webhooks SasPay ────────────────────────────────────────────
create table if not exists public.saspay_events (
  id                    uuid primary key default gen_random_uuid(),
  event                 text not null,               -- 'transaction.success', 'transaction.failed', …
  transaction_id        text,
  transaction_reference text unique,                 -- NULL accepté plusieurs fois (events sans transaction)
  session_id            text references public.saspay_sessions (session_id) on delete set null,
  courier_id            uuid references public.couriers (id) on delete set null,
  amount                numeric,                     -- montant SasPay (chaîne décimale « 2000.00 » → numeric)
  currency              text,
  network               text,                        -- code réseau SasPay (ex. 'orange_ci', 'mtn_ci', …)
  outcome               text not null default 'received',
                        -- received → processed | failed | ignored | invalid | unmatched | duplicate
  raw                   jsonb,                       -- payload complet de l'événement
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

create index if not exists idx_saspay_events_courier
  on public.saspay_events (courier_id, created_at desc);

-- Droits : seul le service_role (Edge Functions) lit/écrit ; l'admin peut
-- lire pour le support / la réconciliation. La RLS bloque tout le reste.
grant select, insert, update, delete on public.saspay_sessions to service_role;
grant select, insert, update, delete on public.saspay_events to service_role;
grant select on public.saspay_sessions to authenticated;
grant select on public.saspay_events to authenticated;

alter table public.saspay_sessions enable row level security;
alter table public.saspay_events enable row level security;

drop policy if exists saspay_sessions_admin_select on public.saspay_sessions;
create policy saspay_sessions_admin_select on public.saspay_sessions
  for select to authenticated
  using (public.is_admin());

drop policy if exists saspay_events_admin_select on public.saspay_events;
create policy saspay_events_admin_select on public.saspay_events
  for select to authenticated
  using (public.is_admin());

-- 4. Nouveau tarif : abonnement 2 000 FCFA (décision de Marc, 2 déc. 2026) ──
-- Aligne la base existante (tarif précédent : 1 500 F) : valeur par défaut
-- des nouveaux abonnements + fonction d'extension (codes promo / parrainage)
-- qui crée la ligne d'abonnement avec le nouveau montant.
alter table public.subscriptions alter column amount set default 2000;

create or replace function public.extend_subscription_days(p_courier uuid, p_days integer)
returns timestamptz
language plpgsql security definer set search_path = public
as $$
declare
  v_row public.subscriptions%rowtype;
  v_base timestamptz;
  v_new_end timestamptz;
begin
  if p_days is null or p_days <= 0 then
    raise exception 'Nombre de jours invalide';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  select * into v_row
    from public.subscriptions
    where courier_id = p_courier
    order by (status = 'actif' and ends_at is not null and ends_at > now()) desc,
             ends_at desc nulls last,
             created_at desc
    limit 1;
  if not found then
    v_new_end := now() + make_interval(days => p_days);
    insert into public.subscriptions
      (courier_id, amount, status, starts_at, ends_at, validated_at)
    values
      (p_courier, 2000, 'actif', now(), v_new_end, now());
    return v_new_end;
  end if;
  v_base := greatest(coalesce(v_row.ends_at, now()), now());
  v_new_end := v_base + make_interval(days => p_days);
  update public.subscriptions
    set ends_at = v_new_end,
        starts_at = coalesce(starts_at, now()),
        status = case
                   when status in ('inactif', 'en_attente_validation')
                     then 'actif'::subscription_status
                   else status
                 end,
        validated_at = now()
    where id = v_row.id;
  return v_new_end;
end;
$$;

revoke execute on function public.extend_subscription_days(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.extend_subscription_days(uuid, integer)
  to service_role;

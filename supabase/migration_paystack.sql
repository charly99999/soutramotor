-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration « Paiement en ligne Paystack » (abonnements)
-- ═══════════════════════════════════════════════════════════════════════════
-- À exécuter MANUELLEMENT, une seule fois, AVANT de déployer les Edge
-- Functions « paystack-init » et « paystack-webhook » :
--   Supabase Dashboard → SQL Editor → New query → coller → Run.
--
-- Contenu :
--   1. Nouvelle valeur « paystack » dans l'enum payment_method : les
--      abonnements activés par un paiement Paystack sont marqués ainsi
--      (le détail du canal — mobile_money / card — et du réseau est
--      conservé dans payment_events, colonne channel + payload brut).
--   2. Table payment_events : journal des événements de paiement, avec
--      contrainte d'UNICITÉ sur la référence Paystack = mécanisme
--      d'idempotence du webhook (un même paiement ne peut pas activer
--      deux fois +30 jours).
--
-- Note : « ALTER TYPE ... ADD VALUE » ne peut pas être exécuté à
-- l'intérieur d'un bloc de transaction sur certaines versions de
-- PostgreSQL. Si l'éditeur SQL signale une erreur de transaction,
-- exécutez la ligne 1 séparément, puis le reste.
-- ═══════════════════════════════════════════════════════════════════════════

-- 1. Enum : valeur « paystack » ──────────────────────────────────────────────
alter type public.payment_method add value if not exists 'paystack';

-- 2. Journal des paiements ──────────────────────────────────────────────────
create table if not exists public.payment_events (
  id               uuid primary key default gen_random_uuid(),
  provider         text not null default 'paystack',
  reference        text not null unique,          -- référence Paystack (idempotence)
  courier_id       uuid references public.couriers (id) on delete set null,
  amount_subunits  integer not null,              -- montant Paystack : XOF × 100 (150000 = 1 500 F)
  currency         text not null default 'XOF',
  channel          text,                          -- 'mobile_money', 'card', …
  event            text not null default 'charge.success',
  outcome          text not null default 'received',
                   -- received → processed | failed | invalid | duplicate
  raw              jsonb,                         -- payload complet de l'événement
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists idx_payment_events_courier
  on public.payment_events (courier_id, created_at desc);

-- Droits : seul le service_role (Edge Functions) écrit ; l'admin peut lire
-- pour le support / la réconciliation. La RLS bloque tout le reste.
grant select, insert, update, delete on public.payment_events to service_role;
grant select on public.payment_events to authenticated;

alter table public.payment_events enable row level security;

drop policy if exists payment_events_admin_select on public.payment_events;
create policy payment_events_admin_select on public.payment_events
  for select to authenticated
  using (public.is_admin());

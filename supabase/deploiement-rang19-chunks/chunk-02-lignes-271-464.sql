-- delivery_offers (9 colonnes)
alter table if exists public.delivery_offers
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists delivery_id uuid,
  add column if not exists courier_id uuid,
  add column if not exists wave integer,
  add column if not exists status text default 'offered' not null,
  add column if not exists distance_km double precision,
  add column if not exists offered_at timestamptz default now() not null,
  add column if not exists expires_at timestamptz,
  add column if not exists responded_at timestamptz;

-- payment_activations (9 colonnes)
alter table if exists public.payment_activations
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists courier_id uuid,
  add column if not exists payment_ref text,
  add column if not exists days integer,
  add column if not exists amount integer default 2000 not null,
  add column if not exists source text default 'saspay' not null,
  add column if not exists ends_at timestamptz,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists deferred_days integer default 0 not null;

-- profiles (7 colonnes)
alter table if exists public.profiles
  add column if not exists id uuid,
  add column if not exists phone text,
  add column if not exists name text,
  add column if not exists role app_role default 'client' not null,
  add column if not exists is_admin boolean default false not null,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists recovery_email text;

-- promo_attempts (4 colonnes)
alter table if exists public.promo_attempts
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists courier_id uuid,
  add column if not exists success boolean default false not null,
  add column if not exists attempted_at timestamptz default now() not null;

-- promo_codes (9 colonnes)
alter table if exists public.promo_codes
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists code text,
  add column if not exists days integer,
  add column if not exists max_uses integer,
  add column if not exists uses_count integer default 0 not null,
  add column if not exists active boolean default true not null,
  add column if not exists expires_at timestamptz,
  add column if not exists created_by uuid,
  add column if not exists created_at timestamptz default now() not null;

-- promo_redemptions (5 colonnes)
alter table if exists public.promo_redemptions
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists promo_code_id uuid,
  add column if not exists courier_id uuid,
  add column if not exists days_added integer,
  add column if not exists created_at timestamptz default now() not null;

-- ratings (7 colonnes)
alter table if exists public.ratings
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists delivery_id uuid,
  add column if not exists courier_id uuid,
  add column if not exists client_id uuid,
  add column if not exists stars integer,
  add column if not exists comment text default '' not null,
  add column if not exists created_at timestamptz default now() not null;

-- referrals (7 colonnes)
alter table if exists public.referrals
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists referrer_courier_id uuid,
  add column if not exists referred_courier_id uuid,
  add column if not exists referral_code_used text,
  add column if not exists bonus_applied boolean default false not null,
  add column if not exists bonus_applied_at timestamptz,
  add column if not exists created_at timestamptz default now() not null;

-- register_attempts (4 colonnes)
alter table if exists public.register_attempts
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists kind text,
  add column if not exists key_hash text,
  add column if not exists attempted_at timestamptz default now() not null;

-- saspay_events (13 colonnes)
alter table if exists public.saspay_events
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists event text,
  add column if not exists transaction_id text,
  add column if not exists transaction_reference text,
  add column if not exists session_id text,
  add column if not exists courier_id uuid,
  add column if not exists amount numeric,
  add column if not exists currency text,
  add column if not exists network text,
  add column if not exists outcome text default 'received' not null,
  add column if not exists raw jsonb,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists updated_at timestamptz default now() not null;

-- saspay_events_processed (7 colonnes)
alter table if exists public.saspay_events_processed
  add column if not exists event_id text,
  add column if not exists event text default '' not null,
  add column if not exists transaction_reference text,
  add column if not exists outcome text default 'processing' not null,
  add column if not exists claimed_at timestamptz default now() not null,
  add column if not exists processed_at timestamptz,
  add column if not exists updated_at timestamptz default now() not null;

-- saspay_refunds (6 colonnes)
alter table if exists public.saspay_refunds
  add column if not exists refund_key text,
  add column if not exists session_id text,
  add column if not exists courier_id uuid,
  add column if not exists days_removed integer,
  add column if not exists deactivated boolean default false not null,
  add column if not exists created_at timestamptz default now() not null;

-- saspay_sessions (15 colonnes)
alter table if exists public.saspay_sessions
  add column if not exists session_id text,
  add column if not exists courier_id uuid,
  add column if not exists amount numeric default 2000 not null,
  add column if not exists currency text default 'XOF' not null,
  add column if not exists status text default 'pending' not null,
  add column if not exists transaction_id text,
  add column if not exists transaction_reference text,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists updated_at timestamptz default now() not null,
  add column if not exists paid_at timestamptz,
  add column if not exists checkout_url text,
  add column if not exists terminal_status text,
  add column if not exists terminal_verified_at timestamptz,
  add column if not exists terminal_source text,
  add column if not exists reconcile_checked_at timestamptz;

-- saved_addresses (7 colonnes)
alter table if exists public.saved_addresses
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists client_id uuid,
  add column if not exists label text,
  add column if not exists address_text text,
  add column if not exists lat double precision,
  add column if not exists lng double precision,
  add column if not exists created_at timestamptz default now() not null;

-- schema_migrations (3 colonnes)
alter table if exists public.schema_migrations
  add column if not exists name text,
  add column if not exists rank integer,
  add column if not exists applied_at timestamptz default now() not null;

-- soutra_function_throttle (3 colonnes)
alter table if exists public.soutra_function_throttle
  add column if not exists function_name text,
  add column if not exists actor_id uuid,
  add column if not exists last_run_at timestamptz default now() not null;

-- soutra_migrations_applied (2 colonnes)
alter table if exists public.soutra_migrations_applied
  add column if not exists name text,
  add column if not exists applied_at timestamptz default now() not null;

-- subscriptions (13 colonnes)
alter table if exists public.subscriptions
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists courier_id uuid,
  add column if not exists amount integer default 2000 not null,
  add column if not exists status subscription_status default 'inactif' not null,
  add column if not exists starts_at timestamptz,
  add column if not exists ends_at timestamptz,
  add column if not exists payment_method payment_method,
  add column if not exists requested_at timestamptz,
  add column if not exists validated_at timestamptz,
  add column if not exists created_at timestamptz default now() not null,
  add column if not exists frozen_since timestamptz,
  add column if not exists suspension_frozen_since timestamptz,
  add column if not exists deferred_days integer default 0 not null;

-- support_reports (7 colonnes)
alter table if exists public.support_reports
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists reporter_id uuid,
  add column if not exists delivery_id uuid,
  add column if not exists category text default 'autre' not null,
  add column if not exists message text,
  add column if not exists status text default 'nouveau' not null,
  add column if not exists created_at timestamptz default now() not null;


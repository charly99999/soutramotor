-- SOUTRAMOTOR — Migration rang 21 : mot de passe oublié réel (15 déc. 2026)
-- Applicable uniquement après chaîne 1→20. Idempotente à sa place.
-- Table de rate-limit durable pour l'Edge Function password-reset :
-- empreintes SHA-256 (jamais téléphone/IP en clair), accès service_role seul.
-- Ne touche NI paiements SasPay/MTN/Wave, NI tarifs, NI dispatch, NI RLS existantes.
do $$
declare v_max integer; v_missing text;
begin
  if to_regclass('public.schema_migrations') is null then
    raise exception 'Prérequis rang 21 absent : registre schema_migrations introuvable (chaîne 1→20 requise).';
  end if;
  select coalesce(max(rank),0) into v_max from public.schema_migrations;
  if v_max > 21 then
    raise exception 'Rang 21 déjà dépassé (rang % appliqué) : réapplication interdite.', v_max;
  end if;
  select string_agg(e.name, ', ') into v_missing
    from (values ('migration_rang19_2026-12-15.sql',19),
                 ('migration_rang20_2026-12-15.sql',20)) as e(name,rank)
   where not exists (select 1 from public.schema_migrations m
                      where m.name=e.name and m.rank>=e.rank);
  if v_missing is not null then
    raise exception 'Prérequis rang 21 absents : %', v_missing;
  end if;
end $$;

create table if not exists public.password_reset_attempts (
  id bigint generated always as identity primary key,
  phone_hash text not null check (phone_hash ~ '^[0-9a-f]{64}$'),
  ip_hash text not null check (ip_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now()
);
create index if not exists password_reset_attempts_phone_idx
  on public.password_reset_attempts (phone_hash, created_at desc);
create index if not exists password_reset_attempts_ip_idx
  on public.password_reset_attempts (ip_hash, created_at desc);
alter table public.password_reset_attempts enable row level security;
revoke all on table public.password_reset_attempts from public, anon, authenticated;
grant all on table public.password_reset_attempts to service_role;

-- Enregistre une tentative et dit si elle est autorisée :
-- max 3 / numéro / heure et 10 / IP / heure (fenêtre glissante).
create or replace function public.password_reset_rate_limit_hit(
  p_phone_hash text, p_ip_hash text)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare v_phone integer; v_ip integer;
begin
  if p_phone_hash !~ '^[0-9a-f]{64}$' or p_ip_hash !~ '^[0-9a-f]{64}$' then
    return false;
  end if;
  delete from public.password_reset_attempts
   where created_at < now() - interval '7 days';
  select count(*) into v_phone from public.password_reset_attempts
   where phone_hash = p_phone_hash and created_at > now() - interval '1 hour';
  select count(*) into v_ip from public.password_reset_attempts
   where ip_hash = p_ip_hash and created_at > now() - interval '1 hour';
  if v_phone >= 3 or v_ip >= 10 then return false; end if;
  insert into public.password_reset_attempts (phone_hash, ip_hash)
  values (p_phone_hash, p_ip_hash);
  return true;
end $$;
revoke all on function public.password_reset_rate_limit_hit(text,text)
  from public, anon, authenticated;
grant execute on function public.password_reset_rate_limit_hit(text,text)
  to service_role;

-- Réaffirmations rang 15 (contrat, comme aux rangs 17 à 20)
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
revoke all on function public.soutra_courier_can_take_delivery_internal(
  uuid, uuid) from public, anon, authenticated;

insert into public.schema_migrations (name, rank)
values ('migration_rang21_2026-12-15.sql', 21)
on conflict (name) do update set rank = excluded.rank;
notify pgrst, 'reload schema';
select
  exists (select 1 from public.schema_migrations
           where rank=21 and name='migration_rang21_2026-12-15.sql')
    as rang_21_enregistre,
  to_regclass('public.password_reset_attempts') is not null as table_presente,
  has_table_privilege('authenticated','public.password_reset_attempts','select')
    as lisible_authenticated,
  has_function_privilege('anon',
    'public.password_reset_rate_limit_hit(text,text)','execute') as rpc_anon,
  has_function_privilege('service_role',
    'public.password_reset_rate_limit_hit(text,text)','execute') as rpc_service;

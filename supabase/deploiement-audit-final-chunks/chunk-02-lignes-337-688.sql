-- ═══ §2. Colonnes et tables nouvelles ═════════════════════════════════════

-- Crédit différé : jours payés au-delà du plafond d'affichage
-- now + 400 jours. Jamais perdus : convertis en ends_at au fil du temps
-- (soutra_apply_deferred_credit) et visibles dans l'état d'abonnement.
alter table public.subscriptions
  add column if not exists deferred_days integer not null default 0;
do $$ begin
  alter table public.subscriptions
    add constraint subscriptions_deferred_days_chk
    check (deferred_days >= 0);
exception when duplicate_object then null; end $$;

alter table public.payment_activations
  add column if not exists deferred_days integer not null default 0;

-- Trace durable des sessions terminales SasPay : statut terminal
-- VÉRIFIÉ chez SasPay, quand, et par quelle voie. Conservée même si la
-- session est ensuite payée (paiement signé prouvé après expiration).
alter table public.saspay_sessions
  add column if not exists terminal_status text,
  add column if not exists terminal_verified_at timestamptz,
  add column if not exists terminal_source text;

-- Historique des dossiers refusés par l'admin. Un refus non levé
-- (lifted_at null) bloque TOUT re-contrôle IA, quel que soit le nouveau
-- dossier : recompression, pixel modifié, format de plaque ou nom
-- retouché ne contournent rien. Seule une validation admin lève.
create table if not exists public.courier_refused_dossiers (
  id               uuid primary key default gen_random_uuid(),
  courier_id       uuid not null references public.couriers (id)
                     on delete cascade,
  dossier_hash     text,
  plate_normalized text,
  name_normalized  text,
  refused_at       timestamptz not null default now(),
  refused_by       uuid references public.profiles (id) on delete set null,
  lifted_at        timestamptz,
  lifted_by        uuid references public.profiles (id) on delete set null
);
create index if not exists idx_refused_dossiers_courier
  on public.courier_refused_dossiers (courier_id, refused_at desc);
create unique index if not exists idx_refused_dossiers_unlifted_hash
  on public.courier_refused_dossiers (courier_id, dossier_hash)
  where lifted_at is null and dossier_hash is not null;
alter table public.courier_refused_dossiers enable row level security;
revoke all on table public.courier_refused_dossiers
  from public, anon, authenticated;
grant select, insert, update, delete
  on public.courier_refused_dossiers to service_role;

-- Rate-limit inscription durable (register-user). Clés hachées :
-- ni IP ni numéro en clair dans cette table.
create table if not exists public.register_attempts (
  id           uuid primary key default gen_random_uuid(),
  kind         text not null check (kind in ('ip', 'phone')),
  key_hash     text not null,
  attempted_at timestamptz not null default now()
);
create index if not exists idx_register_attempts_key
  on public.register_attempts (kind, key_hash, attempted_at desc);
alter table public.register_attempts enable row level security;
revoke all on table public.register_attempts
  from public, anon, authenticated;
grant select, insert, update, delete
  on public.register_attempts to service_role;

-- Verrou checkout « creating » atomique : au plus UN par livreur.
-- Les verrous doublons éventuels sont nettoyés (on garde le plus récent :
-- ce sont des verrous éphémères de 2 minutes, pas des sessions payables).
delete from public.saspay_sessions s
 where s.status = 'creating'
   and exists (select 1 from public.saspay_sessions s2
                where s2.courier_id = s.courier_id
                  and s2.status = 'creating'
                  and (s2.created_at > s.created_at
                       or (s2.created_at = s.created_at
                           and s2.session_id > s.session_id)));
create unique index if not exists idx_saspay_sessions_one_creating_per_courier
  on public.saspay_sessions (courier_id)
  where status = 'creating';
-- Rappel rang 13 (déjà posé, réaffirmé sans effet si présent) :
create unique index if not exists idx_saspay_sessions_one_pending_per_courier
  on public.saspay_sessions (courier_id)
  where status = 'pending';

-- Grants colonnes gel/différé : l'app doit pouvoir LIRE l'état réel
-- (la source unique reste get_my_subscription_state, §4).
grant select (frozen_since, suspension_frozen_since, deferred_days)
  on table public.subscriptions to authenticated;
revoke all on table public.subscriptions from public, anon;

-- ─── Empreinte dossier v2 : plaque et nom normalisés ──────────────────────
-- Les images restent hachées telles quelles (toute modification =
-- nouveau dossier pour l'anti-rejeu), mais un simple changement de
-- format de plaque ou d'accent/ordre du nom ne crée plus un « nouveau »
-- dossier. NB : les empreintes rang 13 ne correspondent plus ; un
-- dossier déjà contrôlé par l'IA peut être re-contrôlé une fois après
-- cette migration (quota 5/24 h toujours actif), sauf refus admin non
-- levé, qui bloque dans tous les cas via l'historique ci-dessus.
create or replace function public.soutra_dossier_hash(p_courier uuid)
returns text
language sql stable security definer set search_path = public
as $$
  select encode(sha256(convert_to(
           coalesce(c.photo_url, '') || '|' ||
           coalesce(c.id_card_url, '') || '|' ||
           coalesce(c.id_card_back_url, '') || '|' ||
           coalesce(public.soutra_normalize_plate(c.plate), '') || '|' ||
           coalesce(public.soutra_normalize_name(p.name), ''),
           'UTF8')), 'hex')
    from public.couriers c
    join public.profiles p on p.id = c.id
   where c.id = p_courier;
$$;
revoke all on function public.soutra_dossier_hash(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_dossier_hash(uuid) to service_role;

-- Un refus admin non levé bloque-t-il ce livreur ? (historique, ou état
-- legacy refuse/refused_at sans ligne d'historique)
create or replace function public.soutra_has_unlifted_refusal(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  -- Soi-même / admin / serveur uniquement (appelée aussi depuis le
  -- trigger protect_courier_columns en écriture directe du livreur).
  select (p_courier = auth.uid() or public.soutra_is_trusted())
     and (exists (
           select 1 from public.courier_refused_dossiers r
            where r.courier_id = p_courier and r.lifted_at is null)
      or exists (
           select 1 from public.couriers c
            where c.id = p_courier
              and (c.verification_status = 'refuse'
                   or c.verification_refused_at is not null)));
$$;
revoke all on function public.soutra_has_unlifted_refusal(uuid)
  from public, anon;
grant execute on function public.soutra_has_unlifted_refusal(uuid)
  to authenticated, service_role;

-- Backfill historique des refus (idempotent) :
-- (a) refus admin tracés dans courier_verifications, sans validation
--     (IA ou admin) postérieure qui les aurait levés avant ce rang ;
insert into public.courier_refused_dossiers
  (courier_id, dossier_hash, plate_normalized, name_normalized, refused_at)
select v.courier_id, v.dossier_hash,
       public.soutra_normalize_plate(c.plate),
       public.soutra_normalize_name(p.name),
       v.created_at
  from public.courier_verifications v
  join public.couriers c on c.id = v.courier_id
  join public.profiles p on p.id = v.courier_id
 where v.method = 'admin' and v.decision = 'refuse'
   and not exists (
     select 1 from public.courier_verifications v2
      where v2.courier_id = v.courier_id
        and v2.decision = 'valide'
        and v2.created_at > v.created_at)
   and not exists (
     select 1 from public.courier_refused_dossiers r
      where r.courier_id = v.courier_id
        and r.lifted_at is null
        and r.dossier_hash is not distinct from v.dossier_hash);
-- (b) état refusé actuel sans trace (dossier refusé avant les empreintes).
insert into public.courier_refused_dossiers
  (courier_id, dossier_hash, plate_normalized, name_normalized, refused_at)
select c.id, coalesce(c.refused_dossier_hash, c.dossier_hash),
       public.soutra_normalize_plate(c.plate),
       public.soutra_normalize_name(p.name),
       coalesce(c.verification_refused_at, now())
  from public.couriers c
  join public.profiles p on p.id = c.id
 where (c.verification_status = 'refuse'
        or c.verification_refused_at is not null)
   and not exists (
     select 1 from public.courier_refused_dossiers r
      where r.courier_id = c.id and r.lifted_at is null);

-- Backfill villes canoniques (écriture) : livreurs et demandes.
update public.couriers
   set city = public.soutra_canonical_city(city)
 where public.soutra_canonical_city(city) is not null
   and city is distinct from public.soutra_canonical_city(city);
update public.deliveries
   set city = public.soutra_canonical_city(city)
 where public.soutra_canonical_city(city) is not null
   and city is distinct from public.soutra_canonical_city(city);

-- Codes parrain dérivés de l'identifiant (prévisibles) : remplacés par
-- des codes aléatoires. Les anciens codes dérivés cessent de fonctionner,
-- c'est voulu (n'importe qui pouvait les calculer depuis l'id).
do $$
declare
  r record;
  v_try integer;
begin
  for r in
    select id from public.couriers
     where referral_code =
       'SOUTRA-' || upper(substr(replace(id::text, '-', ''), 1, 8))
  loop
    for v_try in 1..10 loop
      begin
        update public.couriers
           set referral_code = 'SOUTRA-' || upper(substr(
                 replace(gen_random_uuid()::text, '-', ''), 1, 10))
         where id = r.id;
        exit;
      exception when unique_violation then
        if v_try = 10 then raise; end if;
      end;
    end loop;
  end loop;
end;
$$;

-- ═══ §3. Helpers d'éligibilité : soi-même / admin / serveur uniquement ════
-- Un utilisateur authentifié ne peut plus interroger l'éligibilité, le
-- dossier ou la présence d'un AUTRE livreur. Les chemins internes de
-- confiance (dispatch, qui pose soutra.trusted) et service_role restent
-- autorisés ; l'admin aussi.

-- Appelant de confiance, version corrigée : NE PAS se fier à
-- current_user, qui vaut le propriétaire (postgres) dans toute fonction
-- SECURITY DEFINER — l'ancienne version rendait donc « de confiance »
-- n'importe quel appel passant par une RPC, y compris les helpers
-- d'éligibilité interrogés pour un autre livreur. La confiance repose
-- sur : le drapeau posé par nos RPC, le rôle JWT service_role, l'admin,
-- ou l'absence totale de JWT (SQL Editor / pg_cron, jamais PostgREST
-- qui pose toujours un rôle anon/authenticated/service_role).
create or replace function public.soutra_is_trusted()
returns boolean
language sql stable set search_path = public
as $$
  select coalesce(current_setting('soutra.trusted', true), '') = 'true'
      or coalesce(auth.role(), '') = 'service_role'
      or (auth.uid() is null and coalesce(auth.role(), '') = '')
      or public.is_admin();
$$;
revoke all on function public.soutra_is_trusted() from public, anon;
grant execute on function public.soutra_is_trusted()
  to authenticated, service_role;

create or replace function public.soutra_helper_allowed(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select p_courier is not null
     and (p_courier = auth.uid()
          or public.soutra_is_trusted());
$$;
revoke all on function public.soutra_helper_allowed(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_helper_allowed(uuid)
  to service_role;

create or replace function public.courier_dossier_complete(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and exists (
    select 1 from public.couriers c
    where c.id = p_courier
      and coalesce(trim(c.photo_url), '') <> ''
      and coalesce(trim(c.id_card_url), '') <> ''
      and coalesce(trim(c.id_card_back_url), '') <> ''
      and length(coalesce(public.soutra_normalize_plate(c.plate), '')) >= 3
  );
$$;
revoke all on function public.courier_dossier_complete(uuid)
  from public, anon;
grant execute on function public.courier_dossier_complete(uuid)
  to authenticated, service_role;

-- Abonnement réellement utilisable : actif, fin EFFECTIVE (ends_at +
-- crédit différé) future, aucun gel (validation ni suspension).
create or replace function public.soutra_has_usable_subscription(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and exists (
    select 1 from public.subscriptions s
     where s.courier_id = p_courier
       and s.status = 'actif'
       and s.ends_at is not null
       and s.ends_at + make_interval(days => coalesce(s.deferred_days, 0))
             > now()
       and s.frozen_since is null
       and s.suspension_frozen_since is null
  );
$$;
revoke all on function public.soutra_has_usable_subscription(uuid)
  from public, anon;
grant execute on function public.soutra_has_usable_subscription(uuid)
  to authenticated, service_role;

create or replace function public.courier_can_accept(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and exists (
    select 1
      from public.couriers c
     where c.id = p_courier
       and c.verified
       and not c.suspended
       and c.online
       and c.last_seen_at is not null
       and c.last_seen_at > now() - interval '2 minutes'
       and public.courier_dossier_complete(c.id)
       and public.soutra_has_usable_subscription(c.id)
  );
$$;
revoke all on function public.courier_can_accept(uuid) from public, anon;
grant execute on function public.courier_can_accept(uuid)
  to authenticated, service_role;

create or replace function public.courier_is_online(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and exists (
    select 1 from public.couriers c
    where c.id = p_courier
      and c.online
      and not c.suspended
      and c.last_seen_at is not null
      and c.last_seen_at > now() - interval '2 minutes'
  );
$$;
revoke all on function public.courier_is_online(uuid) from public, anon;
grant execute on function public.courier_is_online(uuid)
  to authenticated, service_role;

-- Ville du livreur connecté, forme canonique.
create or replace function public.my_courier_city()
returns text
language sql stable security definer set search_path = public
as $$
  select public.soutra_canonical_city(city)
    from public.couriers where id = auth.uid();
$$;
revoke all on function public.my_courier_city() from public, anon;
grant execute on function public.my_courier_city()
  to authenticated, service_role;


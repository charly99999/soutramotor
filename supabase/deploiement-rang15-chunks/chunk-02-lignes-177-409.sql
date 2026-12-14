-- ═══ §1. C2 : helpers purs exécutables par authenticated ══════════════════
-- Fonctions pures (immutable, aucun accès table) appelées, directement
-- ou en chaîne, par des triggers security invoker en écriture directe :
--   deliveries_city_canonical → canonical_city → normalize_city →
--     strip_accents
--   protect_courier_columns / couriers_insert_guard → canonical_city,
--     normalize_plate (→ strip_accents via canonical_city)
--   deliveries_insert_guard → haversine_km, price_floor
--   courier_positions_guard → haversine_km
--   profiles_name_change_guard (security definer, mais normalize_name
--     reste pur : accordé aussi, par cohérence et pour tout futur
--     trigger invoker)
-- anon reste sans accès : aucune écriture directe anon n'est légitime.
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
-- Réaffirmations idempotentes (déjà accordés au rang 14, sauf
-- haversine/leg_minutes accordés plus tôt dans la chaîne) : la chaîne
-- complète des helpers purs doit tenir en un seul endroit lisible.
grant execute on function public.soutra_normalize_city(text)
  to authenticated, service_role;
grant execute on function public.soutra_canonical_city(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_plate(text)
  to authenticated, service_role;
grant execute on function public.soutra_price_floor(double precision, text)
  to authenticated, service_role;
grant execute on function public.soutra_haversine_km(
    double precision, double precision, double precision, double precision)
  to authenticated, service_role;
grant execute on function public.soutra_leg_minutes(
    double precision, double precision, double precision, double precision)
  to authenticated, service_role;

-- ═══ §2. C1 : confiance d'écriture non posable par l'appelant ═════════════
-- SECURITY INVOKER impératif : en security definer, current_user
-- vaudrait toujours le propriétaire et la fonction rendrait toujours
-- vrai. Ne jamais repasser cette fonction en security definer.
-- Le GUC soutra.trusted n'est plus lu : les set_config des RPC
-- existantes deviennent sans effet (inutile de les retirer, et les
-- retirer exigerait de réécrire ~35 RPC sans gain).
create or replace function public.soutra_is_trusted()
returns boolean
language sql stable security invoker set search_path = public
as $$
  select current_user not in ('anon', 'authenticated')
      or coalesce(auth.role(), '') = 'service_role'
      or (auth.uid() is null and coalesce(auth.role(), '') = '')
      or public.is_admin();
$$;
revoke all on function public.soutra_is_trusted() from public, anon;
grant execute on function public.soutra_is_trusted()
  to authenticated, service_role;

-- ═══ §3. Helpers d'éligibilité : garde explicite + variantes internes ════
-- Garde des helpers publics : soi-même / admin / service_role / sans
-- JWT. Ni GUC (survivrait à la RPC dans la transaction), ni
-- current_user (vaut postgres dans ces fonctions security definer,
-- y compris quand un authenticated les appelle directement pour un
-- autre livreur).
create or replace function public.soutra_helper_allowed(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select p_courier is not null
     and (p_courier = auth.uid()
          or coalesce(auth.role(), '') = 'service_role'
          or (auth.uid() is null and coalesce(auth.role(), '') = '')
          or public.is_admin());
$$;
revoke all on function public.soutra_helper_allowed(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_helper_allowed(uuid)
  to service_role;

-- Refus admin non levé : même garde explicite (avant : soutra_is_trusted,
-- qui rendrait maintenant vrai dans cette fonction security definer).
-- Appelants vérifiés : soi-même (submit/update dossier, set_online,
-- trigger protect_courier_columns en écriture directe du livreur),
-- admin (admin_verify_courier, get_courier_documents), service_role
-- (ai_claim/ai_record, register-user), trigger profiles_name_change
-- (soi/admin/service_role selon l'écriture du nom).
create or replace function public.soutra_has_unlifted_refusal(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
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

-- Variantes internes sans garde d'appelant, révoquées aux rôles API :
-- seul le propriétaire (dispatch et wrappers security definer) et
-- service_role les exécutent. Corps repris du rang 14, garde retirée.
create or replace function public.soutra_courier_dossier_complete_internal(
  p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.couriers c
    where c.id = p_courier
      and coalesce(trim(c.photo_url), '') <> ''
      and coalesce(trim(c.id_card_url), '') <> ''
      and coalesce(trim(c.id_card_back_url), '') <> ''
      and length(coalesce(public.soutra_normalize_plate(c.plate), '')) >= 3
  );
$$;
revoke all on function public.soutra_courier_dossier_complete_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_courier_dossier_complete_internal(uuid)
  to service_role;

create or replace function public.soutra_has_usable_subscription_internal(
  p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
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
revoke all on function public.soutra_has_usable_subscription_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_has_usable_subscription_internal(uuid)
  to service_role;

create or replace function public.soutra_courier_can_accept_internal(
  p_courier uuid)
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
       and public.soutra_courier_dossier_complete_internal(c.id)
       and public.soutra_has_usable_subscription_internal(c.id)
  );
$$;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_courier_can_accept_internal(uuid)
  to service_role;

create or replace function public.soutra_courier_is_online_internal(
  p_courier uuid)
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
revoke all on function public.soutra_courier_is_online_internal(uuid)
  from public, anon, authenticated;
grant execute on function public.soutra_courier_is_online_internal(uuid)
  to service_role;

-- Wrappers publics : mêmes signatures et grants qu'au rang 14.
create or replace function public.courier_dossier_complete(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and public.soutra_courier_dossier_complete_internal(p_courier);
$$;
revoke all on function public.courier_dossier_complete(uuid)
  from public, anon;
grant execute on function public.courier_dossier_complete(uuid)
  to authenticated, service_role;

create or replace function public.soutra_has_usable_subscription(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and public.soutra_has_usable_subscription_internal(p_courier);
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
     and public.soutra_courier_can_accept_internal(p_courier);
$$;
revoke all on function public.courier_can_accept(uuid) from public, anon;
grant execute on function public.courier_can_accept(uuid)
  to authenticated, service_role;

create or replace function public.courier_is_online(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.soutra_helper_allowed(p_courier)
     and public.soutra_courier_is_online_internal(p_courier);
$$;
revoke all on function public.courier_is_online(uuid) from public, anon;
grant execute on function public.courier_is_online(uuid)
  to authenticated, service_role;

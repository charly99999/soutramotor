-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ne jamais réappliquer ce fichier (rang 7) après une migration de rang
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
    if v_max_rank > 7 then
      raise exception
        'Migration migration_validation_avant_paiement.sql (rang 7) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Validation du dossier AVANT paiement (Marc, 14 déc. 2026)
-- « Mais s'il a payé son argent et je refuse » → on inverse l'ordre :
-- le livreur ne peut payer qu'APRÈS validation admin de son dossier.
-- Si l'admin refuse, aucun argent n'a été pris, rien à rembourser.
-- À appliquer APRÈS migration_corrections_2026-12-14.sql, puis redéployer
-- l'Edge Function saspay-create-checkout (garde serveur not_verified).
-- Idempotente.
--
-- 1. couriers.verification_refused_at : refus explicite (null = en attente).
-- 2. subscriptions.frozen_since : jours déjà payés GELÉS tant que le
--    livreur n'est pas vérifié ; à la validation, ends_at est décalé de
--    toute la durée du gel — le décompte ne court qu'après validation.
-- 3. admin_verify_courier : validation = dégel ; refus = refused_at posé
--    + gel des jours éventuellement déjà payés (cas existants).
-- 4. extend/activate : un paiement/promo arrivé pendant la non-vérification
--    (session créée avant ce garde-fou) est enregistré mais gelé.
-- 5. update_courier_profile : changement d'identité = retour en attente
--    (refus effacé) + gel des jours payés.
-- ═══════════════════════════════════════════════════════════════════════════

select set_config('soutra.trusted', 'true', false);

alter table public.couriers
  add column if not exists verification_refused_at timestamptz;
alter table public.subscriptions
  add column if not exists frozen_since timestamptz;

-- Privilèges par colonne (migration corrections §2) : la nouvelle colonne
-- doit être lisible par l'app ; frozen_since reste interne serveur.
grant select (verification_refused_at) on table public.couriers to authenticated;
revoke all on table public.couriers from public, anon;

-- Gel immédiat des jours déjà payés par des livreurs non vérifiés
-- (existants, badge remis à zéro par la migration corrections).
update public.subscriptions s
   set frozen_since = now()
  from public.couriers c
 where c.id = s.courier_id
   and not c.verified
   and s.status in ('actif', 'suspendu')
   and s.ends_at is not null and s.ends_at > now()
   and s.frozen_since is null;

-- Vérification admin : validation = dégel des jours payés ;
-- refus = marqueur explicite + gel (aucun jour perdu, aucun remboursement
-- à gérer puisque le paiement est désormais impossible avant validation).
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
  if p_verified then
    update public.couriers
       set verified = true, verification_refused_at = null
     where id = p_courier;
    -- Dégel : la fin d'abonnement recule de toute la durée d'attente.
    update public.subscriptions
       set ends_at = ends_at + (now() - frozen_since),
           frozen_since = null
     where courier_id = p_courier
       and frozen_since is not null
       and ends_at is not null;
  else
    update public.couriers
       set verified = false, verification_refused_at = now(), online = false
     where id = p_courier;
    update public.subscriptions
       set frozen_since = coalesce(frozen_since, now())
     where courier_id = p_courier
       and status in ('actif', 'suspendu')
       and ends_at is not null and ends_at > now();
  end if;
  return 'ok';
end;
$$;
revoke all on function public.admin_verify_courier(uuid, boolean) from public, anon;
grant execute on function public.admin_verify_courier(uuid, boolean) to authenticated;

create or replace function public.extend_subscription_days(
  p_courier uuid, p_days integer)
returns timestamptz
language plpgsql security definer set search_path = public
as $$
declare
  v_suspended boolean;
  v_verified boolean;
  v_row public.subscriptions%rowtype;
  v_base timestamptz;
  v_new_end timestamptz;
  v_cap timestamptz := now() + interval '400 days';
begin
  if p_days is null or p_days <= 0 or p_days > 366 then
    raise exception 'Nombre de jours invalide';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  select suspended, verified into v_suspended, v_verified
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
      (courier_id, amount, status, starts_at, ends_at, validated_at, frozen_since)
    values
      (p_courier, 2000,
       case when v_suspended then 'suspendu'::subscription_status
            else 'actif'::subscription_status end,
       now(), v_new_end, now(),
       case when v_verified then null else now() end);
    return v_new_end;
  end if;
  -- Gelé (non vérifié) : la base reste l'ancienne fin, les jours restants
  -- ne fondent pas pendant l'attente de validation.
  v_base := case when v_row.frozen_since is not null
                 then least(coalesce(v_row.ends_at, now()), v_cap)
                 else greatest(now(), least(coalesce(v_row.ends_at, now()), v_cap)) end;
  v_new_end := least(v_base + make_interval(days => p_days), v_cap);
  update public.subscriptions
     set ends_at = v_new_end,
         starts_at = coalesce(starts_at, now()),
         status = case when v_suspended then 'suspendu'::subscription_status
                       else 'actif'::subscription_status end,
         validated_at = now(),
         frozen_since = case when v_verified then null
                             else coalesce(frozen_since, now()) end
   where id = v_row.id;
  return v_new_end;
end;
$$;
revoke all on function public.extend_subscription_days(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.extend_subscription_days(uuid, integer)
  to service_role;

create or replace function public.activate_subscription_atomic(
  p_courier uuid, p_days integer, p_payment_ref text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role'
                          or current_user in ('postgres', 'supabase_admin', 'service_role');
  v_suspended boolean;
  v_verified boolean;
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
  select suspended, verified into v_suspended, v_verified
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
       payment_method, frozen_since)
    values
      (p_courier, 2000,
       case when v_suspended then 'suspendu'::subscription_status
            else 'actif'::subscription_status end,
       now(), v_new_end, now(),
       case when v_is_service then 'saspay'::payment_method else null end,
       case when v_verified then null else now() end);
  else
    v_base := case when v_row.frozen_since is not null
                   then least(coalesce(v_row.ends_at, now()), v_cap)
                   else greatest(now(), least(coalesce(v_row.ends_at, now()), v_cap)) end;
    v_new_end := least(v_base + make_interval(days => p_days), v_cap);
    update public.subscriptions
       set ends_at = v_new_end,
           starts_at = coalesce(starts_at, now()),
           status = case when v_suspended then 'suspendu'::subscription_status
                         else 'actif'::subscription_status end,
           validated_at = now(),
           payment_method = case when v_is_service
                                 then 'saspay'::payment_method
                                 else payment_method end,
           frozen_since = case when v_verified then null
                               else coalesce(frozen_since, now()) end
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
    verification_refused_at = case when v_identity_changed then null
                                   else verification_refused_at end,
    online = case when v_identity_changed then false else online end
  where id = auth.uid();
  if v_identity_changed then
    update public.subscriptions
       set frozen_since = coalesce(frozen_since, now())
     where courier_id = auth.uid()
       and status in ('actif', 'suspendu')
       and ends_at is not null and ends_at > now();
  end if;
  return case when v_identity_changed then 'revalidation_required' else 'ok' end;
end; $$;
revoke all on function public.update_courier_profile(text,text,text,text) from public, anon;
grant execute on function public.update_courier_profile(text,text,text,text) to authenticated;

-- Vérifications finales (lecture seule)
select
  (select count(*) from public.couriers
    where not verified and verification_refused_at is not null) as dossiers_refuses,
  (select count(*) from public.subscriptions s
     join public.couriers c on c.id = s.courier_id
    where not c.verified and s.status = 'actif'
      and s.ends_at > now() and s.frozen_since is null) as payes_non_verifies_non_geles,
  (select count(*) from public.subscriptions
    where frozen_since is not null) as abonnements_geles;

-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ne jamais réappliquer ce fichier (rang 12) après une migration de rang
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
    if v_max_rank > 12 then
      raise exception
        'Migration migration_sans_validation_manuelle_abonnement.sql (rang 12) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
end;
$$;

-- SOUTRAMOTOR — Aucune validation manuelle d'abonnement (Marc, 14 déc. 2026)
-- Règle : paiement SasPay confirmé = abonnement activé automatiquement
-- (webhook service_role). L'admin ne valide que l'IDENTITÉ (badge) et
-- la suspension. Ferme le chemin admin_manual de
-- activate_subscription_atomic et réaffirme l'interdiction d'écriture
-- directe sur subscriptions. Ne touche ni au webhook ni à SasPay.
-- Idempotente.

select set_config('soutra.trusted', 'true', false);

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
  -- Marc 14 déc. : AUCUNE validation manuelle d'abonnement.
  -- Paiement SasPay confirmé (webhook, service_role) = activation
  -- automatique. Même l'admin ne peut pas offrir 30 jours.
  if not v_is_service then
    raise exception 'Activation réservée au paiement SasPay automatique';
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
     2000,
     'saspay')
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
       'saspay'::payment_method,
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
           payment_method = 'saspay'::payment_method,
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
  from public, anon, authenticated;
grant execute on function public.activate_subscription_atomic(uuid, integer, text)
  to service_role;

-- Écriture directe abonnements : fermée pour tous les utilisateurs,
-- admin inclus (lecture soi/admin conservée par subs_select).
revoke insert, update, delete on table public.subscriptions from authenticated;
drop policy if exists subs_insert on public.subscriptions;
drop policy if exists subs_update_courier on public.subscriptions;
drop policy if exists subs_admin_all on public.subscriptions;
revoke all on table public.subscriptions from public, anon;

notify pgrst, 'reload schema';

-- Contrôle : tout doit être false sauf activation_service.
select
  has_function_privilege('authenticated', 'public.activate_subscription_atomic(uuid,integer,text)', 'execute') as activation_admin_possible,
  has_function_privilege('service_role', 'public.activate_subscription_atomic(uuid,integer,text)', 'execute') as activation_service,
  has_table_privilege('authenticated', 'public.subscriptions', 'insert') as insert_direct,
  has_table_privilege('authenticated', 'public.subscriptions', 'update') as update_direct,
  has_table_privilege('authenticated', 'public.subscriptions', 'delete') as delete_direct;

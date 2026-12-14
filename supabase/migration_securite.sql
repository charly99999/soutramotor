-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ne jamais réappliquer ce fichier (rang 3) après une migration de rang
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
    if v_max_rank > 3 then
      raise exception
        'Migration migration_securite.sql (rang 3) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration « Durcissement sécurité » (audit du 2 déc. 2026)
-- ═══════════════════════════════════════════════════════════════════════════
-- ⚠️ PRÉPARÉE À L'AVANCE — à exécuter au moment du déploiement, dans :
--   Supabase Dashboard → SQL Editor → New query → coller → Run.
-- Elle ne change aucune donnée métier ; elle referme deux failles relevées
-- par l'audit RLS et ajoute un verrou de défense en profondeur.
--
-- Constat de l'audit (détail dans SASPAY_INTEGRATION.md, section Sécurité) :
-- la RLS est activée sur TOUTES les tables et les politiques de schema.sql
-- + migration_v4.sql limitent déjà chaque utilisateur à ses données.
-- Restent deux points :
--
--   F1. apply_referral_bonus(uuid) est exécutable par n'importe quel
--       utilisateur authentifié, sans garde interne : un livreur peut
--       déclencher le bonus de parrainage (+7 jours pour le parrain)
--       alors que le filleul n'a JAMAIS payé. → garde interne ci-dessous :
--       seuls l'admin (depuis l'app) et le service_role (webhooks) peuvent
--       déclencher le bonus.
--
--   F2. subscriptions n'a pas de trigger de protection des colonnes
--       sensibles (contrairement à deliveries / couriers / profiles) :
--       les politiques RLS empêchent déjà un livreur de s'activer
--       lui-même, mais rien ne gèle ends_at / starts_at / validated_at /
--       amount dans ses mises à jour. → trigger ci-dessous, qui laisse
--       passer l'admin, les fonctions de confiance (drapeau
--       « soutra.trusted ») et le service_role (webhooks).
--
--   F3. Les triggers existants (protect_courier_columns, etc.) ne
--       laissent passer que l'admin et le drapeau de confiance : les
--       mises à jour légitimes faites par les Edge Functions en
--       service_role (ex. marquer un livreur « vérifié » après paiement)
--       sont silencieusement neutralisées. → ajout du même passe-droit
--       service_role aux trois triggers existants. Le service_role est
--       par conception l'accès serveur de confiance (il contourne déjà
--       la RLS) ; les triggers restent pleinement efficaces contre les
--       utilisateurs authentifiés.
-- ═══════════════════════════════════════════════════════════════════════════

-- ── F1. Garde interne sur apply_referral_bonus ─────────────────────────────
create or replace function public.apply_referral_bonus(p_referred uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_ref public.referrals%rowtype;
begin
  -- Seuls l'admin (session utilisateur admin) et le service_role
  -- (auth.uid() null : webhooks, tâches serveur) peuvent déclencher.
  if auth.uid() is not null and not public.is_admin() then
    return false;
  end if;
  select * into v_ref
    from public.referrals
    where referred_courier_id = p_referred
      and not bonus_applied
    order by created_at
    limit 1;
  if not found then return false; end if;
  perform public.extend_subscription_days(v_ref.referrer_courier_id, 7);
  update public.referrals
    set bonus_applied = true, bonus_applied_at = now()
    where id = v_ref.id;
  return true;
end;
$$;

grant execute on function public.apply_referral_bonus(uuid)
  to authenticated, service_role;

-- ── F2. Trigger de protection des colonnes d'abonnement ────────────────────
create or replace function public.protect_subscription_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.is_admin()
     or current_setting('soutra.trusted', true) = 'true'
     or coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  -- Pour un utilisateur ordinaire : le propriétaire, le montant et toutes
  -- les dates de validité sont figés (seuls statut — déjà borné par la
  -- RLS —, payment_method et requested_at restent modifiables : c'est le
  -- flux manuel « J'ai payé »).
  new.courier_id   := old.courier_id;
  new.amount       := old.amount;
  new.starts_at    := old.starts_at;
  new.ends_at      := old.ends_at;
  new.validated_at := old.validated_at;
  new.created_at   := old.created_at;
  return new;
end;
$$;

drop trigger if exists subscriptions_protect on public.subscriptions;
create trigger subscriptions_protect
  before update on public.subscriptions
  for each row execute function public.protect_subscription_columns();

-- ── F3. Passe-droit service_role dans les triggers existants ───────────────
create or replace function public.protect_courier_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.is_admin()
     or current_setting('soutra.trusted', true) = 'true'
     or coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  new.verified            := old.verified;
  new.rating_avg          := old.rating_avg;
  new.rating_count        := old.rating_count;
  new.cancellations_count := old.cancellations_count;
  if old.referral_code is not null then
    new.referral_code := old.referral_code;
  end if;
  return new;
end;
$$;

create or replace function public.protect_delivery_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.is_admin()
     or current_setting('soutra.trusted', true) = 'true'
     or coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  new.confirmation_code       := old.confirmation_code;
  new.price                   := old.price;
  new.client_id               := old.client_id;
  new.code_attempts           := old.code_attempts;
  new.admin_close_reason      := old.admin_close_reason;
  new.closed_by_admin         := old.closed_by_admin;
  new.client_confirmed        := old.client_confirmed;
  new.tracking_token          := old.tracking_token;
  new.priority                := old.priority;
  new.cancelled_by_courier_id := old.cancelled_by_courier_id;
  new.cancelled_by_courier_at := old.cancelled_by_courier_at;
  return new;
end;
$$;

create or replace function public.protect_profile_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.is_admin()
     or current_setting('soutra.trusted', true) = 'true'
     or coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  new.role     := old.role;
  new.is_admin := old.is_admin;
  new.phone    := old.phone;
  return new;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- POINTS D'ATTENTION VIE PRIVÉE — OPTIONNELS, NE PAS APPLIQUER SANS TESTER
-- L'APPLICATION (ils peuvent casser des écrans qui lisent ces données) :
--
-- V1. profiles_select expose le profil (dont le NUMÉRO DE TÉLÉPHONE) de
--     tous les livreurs à tout utilisateur connecté. L'app ne charge les
--     profils que par identifiants précis (personnes liées à une
--     livraison) ; restreindre la lecture aux profils liés à SES
--     livraisons + soi + admin réduirait l'exposition :
--
--     drop policy if exists profiles_select on public.profiles;
--     create policy profiles_select on public.profiles
--       for select to authenticated
--       using (
--         id = auth.uid()
--         or public.is_admin()
--         or exists (select 1 from public.deliveries d
--                    where (d.client_id = profiles.id and d.courier_id = auth.uid())
--                       or (d.courier_id = profiles.id and d.client_id = auth.uid()))
--       );
--     ⚠️ Vérifier d'abord l'écran livreur (liste des livreurs de la ville)
--     et l'écran client (nom du livreur) après application.
--
-- V2. positions_select expose la position GPS de tout livreur EN LIGNE à
--     tout utilisateur connecté. Restriction possible : soi, admin, et le
--     client d'une course active uniquement (retirer la branche
--     « couriers online » de la politique positions_select de schema.sql).
--     ⚠️ Vérifier d'abord si un écran client affiche les livreurs proches
--     sur la carte ; si oui, garder la politique actuelle.
-- ═══════════════════════════════════════════════════════════════════════════

-- ── Vérification après application (lecture seule) ─────────────────────────
-- État de la RLS par table (relsec = true attendu partout) :
--   select relname, relrowsecurity from pg_class
--   where relname in ('profiles','couriers','courier_positions',
--     'subscriptions','deliveries','ratings','saved_addresses',
--     'support_reports','business_requests','referrals','promo_codes',
--     'promo_redemptions','payment_events','saspay_sessions','saspay_events')
--   order by relname;

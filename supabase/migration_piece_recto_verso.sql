-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ne jamais réappliquer ce fichier (rang 10) après une migration de rang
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
    if v_max_rank > 10 then
      raise exception
        'Migration migration_piece_recto_verso.sql (rang 10) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Pièce d'identité RECTO + VERSO + correctif inscription
-- 14 déc. 2026 (demande Marc : recto ET verso obligatoires)
--
-- À appliquer APRÈS migration_dispatch_yango.sql, AVANT de republier l'app
-- (même fenêtre). Idempotente.
--
-- Correctif inscription : l'app faisait un UPSERT (INSERT ... ON CONFLICT
-- DO UPDATE SET photo_url = EXCLUDED.photo_url). PostgreSQL exige le
-- SELECT sur les colonnes lues via EXCLUDED ; or photo_url/id_card_url
-- sont illisibles en direct (corrections §2) → « permission denied »,
-- masqué en « problème de connexion ». La RPC submit_courier_dossier
-- (security definer) enregistre le dossier sans exposer les documents.
-- ═══════════════════════════════════════════════════════════════════════════

select set_config('soutra.trusted', 'true', false);

-- ── 1. Colonne verso, mêmes protections que le recto ────────────────────────
alter table public.couriers
  add column if not exists id_card_back_url text;

-- Illisible en direct (comme photo_url / id_card_url) : RPC documents only.
revoke select (id_card_back_url) on table public.couriers from authenticated;
revoke all on table public.couriers from public, anon;

-- ── 2. Dossier complet = photo + recto + verso + plaque ─────────────────────
-- Les livreurs existants sans verso repassent « dossier à compléter »
-- honnêtement (courier_can_accept / passage en ligne exigent ce dossier).
create or replace function public.courier_dossier_complete(p_courier uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.couriers c
    where c.id = p_courier
      and coalesce(trim(c.photo_url), '') <> ''
      and coalesce(trim(c.id_card_url), '') <> ''
      and coalesce(trim(c.id_card_back_url), '') <> ''
      and length(trim(coalesce(c.plate, ''))) >= 3
  );
$$;
revoke all on function public.courier_dossier_complete(uuid) from public, anon;
grant execute on function public.courier_dossier_complete(uuid)
  to authenticated, service_role;

-- ── 3. Documents : photo + recto + verso (soi-même ou admin) ────────────────
create or replace function public.get_courier_documents(p_courier uuid)
returns jsonb
language sql stable security definer set search_path = public
as $$
  select jsonb_build_object(
           'photo_url', c.photo_url,
           'id_card_url', c.id_card_url,
           'id_card_back_url', c.id_card_back_url,
           'plate', c.plate,
           'verified', c.verified,
           'suspended', c.suspended)
    from public.couriers c
   where c.id = p_courier
     and (c.id = auth.uid() or public.is_admin());
$$;
revoke all on function public.get_courier_documents(uuid) from public, anon;
grant execute on function public.get_courier_documents(uuid) to authenticated;

-- ── 4. Changement d'identité (plaque/photo/recto/verso) = revalidation ─────
create or replace function public.protect_courier_columns()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if public.soutra_is_trusted() then
    return new;
  end if;
  if new.plate is distinct from old.plate
     or new.photo_url is distinct from old.photo_url
     or new.id_card_url is distinct from old.id_card_url
     or new.id_card_back_url is distinct from old.id_card_back_url then
    new.verified := false;
    new.verification_status := 'en_attente';
    new.verification_method := null;
    new.verification_score := null;
    new.verification_checked_at := old.verification_checked_at;
    new.verification_refused_at := null;
  else
    new.verified := old.verified;
    new.verification_status := old.verification_status;
    new.verification_method := old.verification_method;
    new.verification_score := old.verification_score;
    new.verification_checked_at := old.verification_checked_at;
    new.verification_refused_at := old.verification_refused_at;
  end if;
  new.rating_avg          := old.rating_avg;
  new.rating_count        := old.rating_count;
  new.online              := old.online;
  new.suspended           := old.suspended;
  new.last_seen_at        := old.last_seen_at;
  new.cancellations_count := old.cancellations_count;
  if old.referral_code is not null then
    new.referral_code := old.referral_code;
  end if;
  return new;
end;
$$;
drop trigger if exists couriers_protect on public.couriers;
create trigger couriers_protect
  before update on public.couriers
  for each row execute function public.protect_courier_columns();

-- ── 5. Enregistrement du dossier par RPC (correctif inscription) ────────────
-- Retourne : 'ok' | 'revalidation_required' | 'not_courier' |
--            'incomplete_dossier' | 'invalid_plate'
create or replace function public.submit_courier_dossier(
  p_plate text, p_city text, p_zone text,
  p_photo_url text, p_id_card_url text, p_id_card_back_url text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_role text;
  v_is_admin boolean;
  c public.couriers%rowtype;
  v_identity_changed boolean := false;
  v_code text;
  v_try integer;
begin
  if v_me is null then return 'not_courier'; end if;
  select role::text, is_admin into v_role, v_is_admin
    from public.profiles where id = v_me;
  if not found or (v_role <> 'courier' and not coalesce(v_is_admin, false)) then
    return 'not_courier';
  end if;
  if length(trim(coalesce(p_plate, ''))) < 4 then return 'invalid_plate'; end if;
  if coalesce(trim(p_photo_url), '') = ''
     or coalesce(trim(p_id_card_url), '') = ''
     or coalesce(trim(p_id_card_back_url), '') = '' then
    return 'incomplete_dossier';
  end if;
  -- Bornes de taille (data URL compressée côté app ~ < 1 Mo ; 8 Mo max brut).
  if length(p_photo_url) > 12000000
     or length(p_id_card_url) > 12000000
     or length(p_id_card_back_url) > 12000000 then
    return 'incomplete_dossier';
  end if;

  perform set_config('soutra.trusted', 'true', true);
  select * into c from public.couriers where id = v_me for update;
  if not found then
    insert into public.couriers
      (id, plate, city, zone, photo_url, id_card_url, id_card_back_url,
       verified, online, suspended, rating_avg, rating_count,
       verification_status)
    values
      (v_me, upper(trim(p_plate)), coalesce(nullif(trim(p_city), ''), 'Abidjan'),
       coalesce(p_zone, ''), p_photo_url, p_id_card_url, p_id_card_back_url,
       false, false, false, 0, 0, 'en_attente');
  else
    v_identity_changed :=
      upper(trim(p_plate)) is distinct from c.plate
      or p_photo_url is distinct from coalesce(c.photo_url, '')
      or p_id_card_url is distinct from coalesce(c.id_card_url, '')
      or p_id_card_back_url is distinct from coalesce(c.id_card_back_url, '');
    update public.couriers set
      plate = upper(trim(p_plate)),
      city = coalesce(nullif(trim(p_city), ''), city),
      zone = coalesce(p_zone, zone),
      photo_url = p_photo_url,
      id_card_url = p_id_card_url,
      id_card_back_url = p_id_card_back_url,
      verified = case when v_identity_changed then false else verified end,
      verification_status = case when v_identity_changed
                                 then 'en_attente' else verification_status end,
      verification_method = case when v_identity_changed
                                 then null else verification_method end,
      verification_score = case when v_identity_changed
                                then null else verification_score end,
      verification_refused_at = case when v_identity_changed
                                     then null else verification_refused_at end,
      online = case when v_identity_changed then false else online end
    where id = v_me;
    if v_identity_changed then
      update public.subscriptions
         set frozen_since = coalesce(frozen_since, now())
       where courier_id = v_me
         and status in ('actif', 'suspendu')
         and ends_at is not null and ends_at > now();
    end if;
  end if;

  -- Code parrain : généré côté serveur si absent (unique, réessais bornés).
  if not exists (select 1 from public.couriers
                  where id = v_me and coalesce(referral_code, '') <> '') then
    for v_try in 1..5 loop
      v_code := 'SOUTRA-' || upper(substr(
        replace(gen_random_uuid()::text, '-', ''), 1, 8));
      begin
        update public.couriers set referral_code = v_code where id = v_me;
        exit;
      exception when unique_violation then
        if v_try = 5 then raise; end if;
      end;
    end loop;
  end if;

  return case when v_identity_changed then 'revalidation_required' else 'ok' end;
end;
$$;
revoke all on function public.submit_courier_dossier(text, text, text, text, text, text)
  from public, anon;
grant execute on function public.submit_courier_dossier(text, text, text, text, text, text)
  to authenticated;

-- ── 6. Vérifications (lecture seule) ────────────────────────────────────────
select
  has_column_privilege('authenticated', 'public.couriers', 'id_card_back_url', 'select')
    as verso_lisible_direct,
  has_function_privilege('authenticated',
    'public.submit_courier_dossier(text,text,text,text,text,text)', 'execute')
    as rpc_dossier_ok,
  (select count(*) from public.couriers
    where coalesce(trim(photo_url), '') <> ''
      and coalesce(trim(id_card_url), '') <> ''
      and coalesce(trim(id_card_back_url), '') = '')
    as dossiers_sans_verso;

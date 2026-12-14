-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ne jamais réappliquer ce fichier (rang 8) après une migration de rang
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
    if v_max_rank > 8 then
      raise exception
        'Migration migration_validation_ia.sql (rang 8) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Validation AUTOMATIQUE par IA des dossiers livreurs
-- (Marc, 14 déc. 2026 : « l'IA doit s'occuper de ça, vérifier honnêtement
-- et valider »)
--
-- À appliquer APRÈS migration_corrections_2026-12-14.sql ET
-- migration_validation_avant_paiement.sql. Idempotente.
--
-- Principe honnête :
--   • L'IA (Gemini vision, Edge Function verify-courier-documents) contrôle
--     photo + pièce + plaque. Score élevé + tous critères OK ⇒ verified=true
--     automatiquement, avec trace (méthode, score, raisons, date).
--   • Doute / illisible / non-concordance ⇒ statut « a_verifier_admin » :
--     PAS de refus définitif automatique, Marc tranche dans l'admin.
--   • Cas évidents seulement (pas de visage, image vide/illisible) ⇒
--     statut « a_renvoyer » : le livreur renvoie un meilleur dossier.
--   • L'IA ne peut PAS vérifier l'authenticité d'une CNI auprès de l'État :
--     elle compare les images entre elles, rien de plus. Marc peut toujours
--     révoquer (admin_verify_courier false) ou suspendre.
--   • Paiement toujours bloqué tant que non vérifié (migration précédente).
-- ═══════════════════════════════════════════════════════════════════════════

select set_config('soutra.trusted', 'true', false);

-- ── 1. Colonnes de statut sur couriers ─────────────────────────────────────
alter table public.couriers
  add column if not exists verification_status text not null default 'en_attente',
  add column if not exists verification_method text,
  add column if not exists verification_score integer,
  add column if not exists verification_checked_at timestamptz;

do $$ begin
  alter table public.couriers
    add constraint couriers_verification_status_chk
    check (verification_status in
      ('en_attente','valide_ia','valide_admin','a_verifier_admin','a_renvoyer','refuse'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.couriers
    add constraint couriers_verification_method_chk
    check (verification_method is null or verification_method in ('ia','admin'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.couriers
    add constraint couriers_verification_score_chk
    check (verification_score is null
           or (verification_score >= 0 and verification_score <= 100));
exception when duplicate_object then null; end $$;

-- État initial cohérent pour les existants (une seule fois par ligne :
-- on ne touche que les lignes encore au défaut sans trace).
update public.couriers
   set verification_status = case
         when verified then 'valide_admin'
         when verification_refused_at is not null then 'refuse'
         else 'en_attente' end,
       verification_method = case when verified then 'admin' else verification_method end
 where verification_checked_at is null
   and verification_status = 'en_attente';

-- Privilèges par colonne (corrections §2) : statut/méthode/score lisibles
-- par l'app ; les RAISONS détaillées vivent dans courier_verifications
-- (soi/admin uniquement, voir §2).
grant select (verification_status, verification_method,
              verification_score, verification_checked_at)
  on table public.couriers to authenticated;
revoke all on table public.couriers from public, anon;

-- ── 2. Trace des vérifications (jamais publique) ───────────────────────────
create table if not exists public.courier_verifications (
  id uuid primary key default gen_random_uuid(),
  courier_id uuid not null references public.couriers(id) on delete cascade,
  method text not null check (method in ('ia','admin')),
  decision text not null check (decision in
    ('valide','a_verifier_admin','a_renvoyer','refuse')),
  score integer check (score is null or (score >= 0 and score <= 100)),
  reasons text not null default '',
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists courier_verifications_courier_idx
  on public.courier_verifications (courier_id, created_at desc);

alter table public.courier_verifications enable row level security;
revoke all on table public.courier_verifications from public, anon, authenticated;
-- Lecture soi/admin via RPC uniquement (get_verification_trace) :
-- aucune policy directe, donc aucun accès table pour les utilisateurs.

-- ── 3. Enregistrement d'une décision IA — SERVEUR UNIQUEMENT ───────────────
-- Appelée par l'Edge Function verify-courier-documents (service_role).
-- p_decision : 'valide' | 'a_verifier_admin' | 'a_renvoyer'
-- (jamais 'refuse' : l'IA ne refuse pas définitivement, seul Marc refuse).
create or replace function public.ai_record_verification(
  p_courier uuid, p_decision text, p_score integer,
  p_reasons text, p_details jsonb)
returns text
language plpgsql security definer set search_path = public
as $$
declare c public.couriers%rowtype;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  if p_decision not in ('valide','a_verifier_admin','a_renvoyer') then
    raise exception 'Décision IA invalide';
  end if;
  select * into c from public.couriers where id = p_courier for update;
  if not found then return 'not_found'; end if;
  if c.suspended then return 'suspended'; end if;
  -- Un dossier déjà validé par Marc n'est jamais dévalidé par l'IA.
  if c.verified and c.verification_method = 'admin'
     and p_decision <> 'valide' then
    return 'already_admin_verified';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  insert into public.courier_verifications
    (courier_id, method, decision, score, reasons, details)
  values (p_courier, 'ia', p_decision, p_score,
          coalesce(p_reasons, ''), coalesce(p_details, '{}'::jsonb));
  if p_decision = 'valide' then
    if not public.courier_dossier_complete(p_courier) then
      return 'incomplete_dossier';
    end if;
    update public.couriers
       set verified = true, verification_refused_at = null,
           verification_status = 'valide_ia', verification_method = 'ia',
           verification_score = p_score, verification_checked_at = now()
     where id = p_courier;
    -- Dégel des jours éventuellement déjà payés (comme validation admin).
    update public.subscriptions
       set ends_at = ends_at + (now() - frozen_since), frozen_since = null
     where courier_id = p_courier
       and frozen_since is not null and ends_at is not null;
  else
    update public.couriers
       set verified = false, online = false,
           verification_status = p_decision, verification_method = 'ia',
           verification_score = p_score, verification_checked_at = now()
     where id = p_courier;
    update public.subscriptions
       set frozen_since = coalesce(frozen_since, now())
     where courier_id = p_courier
       and status in ('actif','suspendu')
       and ends_at is not null and ends_at > now();
  end if;
  return 'ok';
end;
$$;
revoke all on function public.ai_record_verification(uuid,text,integer,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.ai_record_verification(uuid,text,integer,text,jsonb)
  to service_role;

-- Nombre de contrôles IA des dernières 24 h (anti-abus quota gratuit).
create or replace function public.ai_verification_attempts_today(p_courier uuid)
returns integer
language sql stable security definer set search_path = public
as $$
  select count(*)::integer from public.courier_verifications
   where courier_id = p_courier and method = 'ia'
     and created_at > now() - interval '24 hours';
$$;
revoke all on function public.ai_verification_attempts_today(uuid)
  from public, anon, authenticated;
grant execute on function public.ai_verification_attempts_today(uuid)
  to service_role;

-- ── 4. Décision admin : trace + statut (Marc peut toujours révoquer) ───────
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
  insert into public.courier_verifications
    (courier_id, method, decision, reasons)
  values (p_courier, 'admin',
          case when p_verified then 'valide' else 'refuse' end,
          case when p_verified then 'Validé par l''administration après contrôle des documents.'
               else 'Refusé/révoqué par l''administration.' end);
  if p_verified then
    update public.couriers
       set verified = true, verification_refused_at = null,
           verification_status = 'valide_admin', verification_method = 'admin',
           verification_checked_at = now()
     where id = p_courier;
    update public.subscriptions
       set ends_at = ends_at + (now() - frozen_since), frozen_since = null
     where courier_id = p_courier
       and frozen_since is not null and ends_at is not null;
  else
    update public.couriers
       set verified = false, verification_refused_at = now(), online = false,
           verification_status = 'refuse', verification_method = 'admin',
           verification_checked_at = now()
     where id = p_courier;
    update public.subscriptions
       set frozen_since = coalesce(frozen_since, now())
     where courier_id = p_courier
       and status in ('actif','suspendu')
       and ends_at is not null and ends_at > now();
  end if;
  return 'ok';
end;
$$;
revoke all on function public.admin_verify_courier(uuid, boolean) from public, anon;
grant execute on function public.admin_verify_courier(uuid, boolean) to authenticated;

-- ── 5. Changement d'identité : retour en attente (l'IA re-contrôlera) ──────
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
    verification_status = case when v_identity_changed then 'en_attente'
                               else verification_status end,
    verification_method = case when v_identity_changed then null
                               else verification_method end,
    verification_score = case when v_identity_changed then null
                              else verification_score end,
    online = case when v_identity_changed then false else online end
  where id = auth.uid();
  if v_identity_changed then
    update public.subscriptions
       set frozen_since = coalesce(frozen_since, now())
     where courier_id = auth.uid()
       and status in ('actif','suspendu')
       and ends_at is not null and ends_at > now();
  end if;
  return case when v_identity_changed then 'revalidation_required' else 'ok' end;
end; $$;
revoke all on function public.update_courier_profile(text,text,text,text)
  from public, anon;
grant execute on function public.update_courier_profile(text,text,text,text)
  to authenticated;

-- ── 6. Trace lisible par le livreur lui-même et par l'admin ────────────────
create or replace function public.get_verification_trace(p_courier uuid)
returns table (method text, decision text, score integer,
               reasons text, created_at timestamptz)
language plpgsql stable security definer set search_path = public
as $$
begin
  if auth.uid() is distinct from p_courier and not public.is_admin() then
    return;
  end if;
  return query
    select v.method, v.decision, v.score, v.reasons, v.created_at
      from public.courier_verifications v
     where v.courier_id = p_courier
     order by v.created_at desc
     limit 10;
end;
$$;
revoke all on function public.get_verification_trace(uuid) from public, anon;
grant execute on function public.get_verification_trace(uuid) to authenticated;

-- Vérifications finales (lecture seule)
select
  (select count(*) from public.couriers
    where verification_status = 'a_verifier_admin') as a_verifier_par_admin,
  (select count(*) from public.couriers
    where verification_status = 'valide_ia') as valides_par_ia,
  (select count(*) from public.courier_verifications) as traces;

-- ── 7. Protections colonnes : statut IA non falsifiable par le livreur ─────
-- (étend protect_courier_columns / couriers_insert_guard des corrections)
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
     or new.id_card_url is distinct from old.id_card_url then
    -- Identité changée : badge et statut repartent en attente, l'IA
    -- re-contrôlera le nouveau dossier (jamais d'auto-validation héritée).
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

create or replace function public.couriers_insert_guard()
returns trigger
language plpgsql set search_path = public
as $$
declare
  v_role text;
  v_is_admin boolean;
begin
  select role::text, is_admin into v_role, v_is_admin
    from public.profiles where id = new.id;
  if not found then
    raise exception 'Profil introuvable pour ce livreur';
  end if;
  if v_role <> 'courier' and not coalesce(v_is_admin, false) then
    raise exception 'Seul un compte livreur peut créer un profil livreur';
  end if;
  new.verified := false;
  new.rating_avg := 0;
  new.rating_count := 0;
  new.online := false;
  new.suspended := false;
  new.cancellations_count := 0;
  new.last_seen_at := null;
  new.verification_status := 'en_attente';
  new.verification_method := null;
  new.verification_score := null;
  new.verification_checked_at := null;
  new.verification_refused_at := null;
  if new.referral_code is null or new.referral_code = '' then
    new.referral_code :=
      'SOUTRA-' || upper(substr(replace(new.id::text, '-', ''), 1, 8));
  end if;
  return new;
end;
$$;
drop trigger if exists couriers_insert_guard on public.couriers;
create trigger couriers_insert_guard
  before insert on public.couriers
  for each row execute function public.couriers_insert_guard();

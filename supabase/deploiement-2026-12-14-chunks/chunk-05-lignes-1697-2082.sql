revoke all on function public.courier_cancel_delivery(uuid) from public, anon;
grant execute on function public.courier_cancel_delivery(uuid) to authenticated;

-- Annulation client : en attente à tout moment ; acceptee seulement si
-- coincée > 30 min, SANS pénaliser le compteur du livreur (la libération
-- automatique s'en charge ; l'annulation client n'est pas une faute livreur
-- supplémentaire).
create or replace function public.client_cancel_delivery(p_delivery_id uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  d public.deliveries%rowtype;
begin
  select * into d from public.deliveries
   where id = p_delivery_id for update;
  if not found then return 'not_found'; end if;
  if d.client_id is distinct from auth.uid() then return 'not_owner'; end if;
  if d.status = 'acceptee'
     and coalesce(d.status_since, d.accepted_at, d.created_at)
         >= now() - interval '30 minutes' then
    return 'too_early';
  end if;
  if d.status not in ('en_attente', 'acceptee') then
    return 'bad_status';
  end if;
  perform set_config('soutra.trusted', 'true', true);
  update public.deliveries
     set status = 'annulee',
         status_since = now(),
         admin_close_reason = 'Annulée par le client.',
         closed_by_admin = false
   where id = p_delivery_id;
  update public.delivery_offers
     set status = 'superseded', responded_at = now()
   where delivery_id = p_delivery_id and status = 'offered';
  return 'ok';
end;
$$;
revoke all on function public.client_cancel_delivery(uuid) from public, anon;
grant execute on function public.client_cancel_delivery(uuid) to authenticated;

-- ═══ §7. C6 + C7 — Validation IA : refus admin protégé, réservation atomique ═
-- Règles :
--   • Un refus admin (statut 'refuse' ou verification_refused_at) ne peut
--     JAMAIS être annulé par l'IA sur le MÊME dossier (même empreinte).
--     Seul un dossier différent (empreinte changée) peut être re-contrôlé,
--     et seule une décision 'valide' sur ce nouveau dossier lève le refus.
--   • Anti-rejeu : un même dossier déjà contrôlé par l'IA (décision
--     enregistrée) ne peut pas être resoumis pour un nouveau tirage.
--   • Réservation atomique AVANT l'appel Gemini : verrou ligne livreur,
--     quota 5/24 h compté sur les réservations, 1 contrôle en cours max.
--     Les échecs techniques Gemini libèrent la réservation (pas d'essai brûlé).

create table if not exists public.ai_verification_claims (
  id           uuid primary key default gen_random_uuid(),
  courier_id   uuid not null references public.couriers (id) on delete cascade,
  dossier_hash text not null,
  outcome      text not null default 'claimed'
               check (outcome in ('claimed', 'completed', 'released_technical',
                                  'dossier_changed')),
  release_reason text,
  claimed_at   timestamptz not null default now(),
  expires_at   timestamptz not null default now() + interval '10 minutes',
  completed_at timestamptz
);
create index if not exists idx_ai_claims_courier
  on public.ai_verification_claims (courier_id, claimed_at desc);
alter table public.ai_verification_claims enable row level security;
revoke all on table public.ai_verification_claims
  from public, anon, authenticated;
grant select, insert, update, delete on table public.ai_verification_claims
  to service_role;

create or replace function public.ai_claim_verification(p_courier uuid)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  v_hash text;
  v_used integer;
  v_claim uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  -- Verrou ligne livreur : les réservations concurrentes sont sérialisées,
  -- le quota ne peut plus être contourné par des requêtes simultanées.
  select * into c from public.couriers where id = p_courier for update;
  if not found then
    return jsonb_build_object('claimed', false, 'reason', 'not_found');
  end if;
  if c.suspended then
    return jsonb_build_object('claimed', false, 'reason', 'suspended');
  end if;
  if c.verified then
    return jsonb_build_object('claimed', false, 'reason', 'already_verified');
  end if;

  v_hash := public.soutra_dossier_hash(p_courier);

  -- Refus admin sur ce dossier précis : jamais de re-contrôle IA.
  if (c.verification_status = 'refuse'
      or c.verification_refused_at is not null)
     and (c.refused_dossier_hash is null
          or c.refused_dossier_hash = v_hash) then
    return jsonb_build_object('claimed', false,
                              'reason', 'admin_refused_same_dossier');
  end if;

  -- Anti-rejeu : ce dossier exact a déjà reçu une décision IA.
  if exists (select 1 from public.courier_verifications v
              where v.courier_id = p_courier
                and v.method = 'ia'
                and v.dossier_hash = v_hash) then
    return jsonb_build_object('claimed', false,
                              'reason', 'same_dossier_already_checked');
  end if;

  -- Un contrôle déjà en cours (réservation non expirée) : pas de doublon.
  if exists (select 1 from public.ai_verification_claims a
              where a.courier_id = p_courier
                and a.outcome = 'claimed'
                and a.expires_at > now()) then
    return jsonb_build_object('claimed', false,
                              'reason', 'already_in_progress');
  end if;

  -- Quota 5 / 24 h, compté sur les réservations non libérées pour raison
  -- technique (les décisions enregistrées sans réservation, ancien chemin,
  -- comptent aussi).
  select count(*) into v_used
    from public.ai_verification_claims a
   where a.courier_id = p_courier
     and a.claimed_at > now() - interval '24 hours'
     and a.outcome in ('claimed', 'completed', 'dossier_changed');
  v_used := v_used + (
    select count(*) from public.courier_verifications v
     where v.courier_id = p_courier
       and v.method = 'ia'
       and v.claim_id is null
       and v.created_at > now() - interval '24 hours');
  if v_used >= 5 then
    return jsonb_build_object('claimed', false, 'reason', 'quota_exceeded',
                              'attempts_remaining', 0);
  end if;

  insert into public.ai_verification_claims (courier_id, dossier_hash)
  values (p_courier, v_hash)
  returning id into v_claim;

  return jsonb_build_object(
    'claimed', true,
    'claim_id', v_claim,
    'dossier_hash', v_hash,
    'attempts_remaining', 5 - v_used - 1);
end;
$$;
revoke all on function public.ai_claim_verification(uuid)
  from public, anon, authenticated;
grant execute on function public.ai_claim_verification(uuid) to service_role;

-- Échec technique Gemini (timeout, 429, 5xx, modèle indisponible) :
-- libère la réservation, l'essai n'est pas brûlé.
create or replace function public.ai_release_verification_claim(
  p_claim_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  n int;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  update public.ai_verification_claims
     set outcome = 'released_technical',
         release_reason = left(coalesce(p_reason, ''), 500),
         completed_at = now()
   where id = p_claim_id and outcome = 'claimed';
  get diagnostics n = row_count;
  if n = 0 then return 'not_claimed'; end if;
  return 'ok';
end;
$$;
revoke all on function public.ai_release_verification_claim(uuid, text)
  from public, anon, authenticated;
grant execute on function public.ai_release_verification_claim(uuid, text)
  to service_role;

create or replace function public.ai_record_verification(
  p_courier uuid, p_decision text, p_score integer,
  p_reasons text, p_details jsonb, p_claim_id uuid, p_dossier_hash text)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  v_hash text;
  v_claim public.ai_verification_claims%rowtype;
  v_refused boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  if p_decision not in ('valide', 'a_verifier_admin', 'a_renvoyer') then
    raise exception 'Décision IA invalide';
  end if;
  select * into c from public.couriers where id = p_courier for update;
  if not found then return 'not_found'; end if;
  if c.suspended then return 'suspended'; end if;

  v_hash := public.soutra_dossier_hash(p_courier);

  -- Dossier modifié pendant l'appel Gemini : la décision portait sur
  -- l'ancien dossier, elle ne s'applique pas au nouveau.
  if p_dossier_hash is not null and p_dossier_hash <> v_hash then
    if p_claim_id is not null then
      update public.ai_verification_claims
         set outcome = 'dossier_changed', completed_at = now()
       where id = p_claim_id and courier_id = p_courier
         and outcome = 'claimed';
    end if;
    return 'dossier_changed';
  end if;

  -- Réservation : doit exister, appartenir au livreur, ne pas être déjà
  -- consommée (anti double-enregistrement).
  if p_claim_id is not null then
    select * into v_claim from public.ai_verification_claims
     where id = p_claim_id for update;
    if not found or v_claim.courier_id is distinct from p_courier then
      return 'duplicate_claim';
    end if;
    if v_claim.outcome <> 'claimed' then
      return 'duplicate_claim';
    end if;
    if v_claim.dossier_hash <> v_hash then
      update public.ai_verification_claims
         set outcome = 'dossier_changed', completed_at = now()
       where id = p_claim_id;
      return 'dossier_changed';
    end if;
  end if;

  -- Un dossier déjà validé par Marc n'est jamais dévalidé par l'IA.
  if c.verified and c.verification_method = 'admin'
     and p_decision <> 'valide' then
    return 'already_admin_verified';
  end if;

  -- C6 — Refus admin : jamais annulé par l'IA sur le même dossier.
  v_refused := c.verification_status = 'refuse'
               or c.verification_refused_at is not null;
  if v_refused
     and (c.refused_dossier_hash is null
          or c.refused_dossier_hash = v_hash) then
    if p_claim_id is not null then
      update public.ai_verification_claims
         set outcome = 'completed', completed_at = now()
       where id = p_claim_id;
    end if;
    return 'admin_refused';
  end if;

  -- Anti-rejeu même dossier (ancien chemin sans réservation inclus).
  if exists (select 1 from public.courier_verifications v
              where v.courier_id = p_courier
                and v.method = 'ia'
                and v.dossier_hash = v_hash
                and (p_claim_id is null
                     or v.claim_id is distinct from p_claim_id)) then
    if p_claim_id is not null then
      update public.ai_verification_claims
         set outcome = 'completed', completed_at = now()
       where id = p_claim_id;
    end if;
    return 'same_dossier_already_checked';
  end if;

  if p_decision = 'valide'
     and not public.courier_dossier_complete(p_courier) then
    return 'incomplete_dossier';
  end if;

  perform set_config('soutra.trusted', 'true', true);
  insert into public.courier_verifications
    (courier_id, method, decision, score, reasons, details,
     dossier_hash, claim_id)
  values (p_courier, 'ia', p_decision, p_score,
          coalesce(p_reasons, ''), coalesce(p_details, '{}'::jsonb),
          v_hash, p_claim_id);
  if p_claim_id is not null then
    update public.ai_verification_claims
       set outcome = 'completed', completed_at = now()
     where id = p_claim_id;
  end if;

  if p_decision = 'valide' then
    -- Nouveau dossier différent validé : le refus admin est levé.
    update public.couriers
       set verified = true, verification_refused_at = null,
           refused_dossier_hash = null, dossier_hash = v_hash,
           verification_status = 'valide_ia', verification_method = 'ia',
           verification_score = p_score, verification_checked_at = now()
     where id = p_courier;
    -- Dégel validation uniquement (jamais le gel suspension).
    update public.subscriptions
       set ends_at = ends_at + (now() - frozen_since), frozen_since = null
     where courier_id = p_courier
       and frozen_since is not null and ends_at is not null;
    return 'ok';
  end if;

  if v_refused then
    -- Nouveau dossier non validé par l'IA : le refus admin reste en place,
    -- seul Marc (ou une validation IA d'un dossier encore différent) le lève.
    update public.couriers
       set verified = false, online = false, dossier_hash = v_hash,
           verification_score = p_score, verification_checked_at = now()
     where id = p_courier;
    return 'ok_refusal_kept';
  end if;

  update public.couriers
     set verified = false, online = false, dossier_hash = v_hash,
         verification_status = p_decision, verification_method = 'ia',
         verification_score = p_score, verification_checked_at = now()
   where id = p_courier;
  update public.subscriptions
     set frozen_since = coalesce(frozen_since, now())
   where courier_id = p_courier
     and status in ('actif', 'suspendu')
     and ends_at is not null and ends_at > now();
  return 'ok';
end;
$$;
revoke all on function public.ai_record_verification(
  uuid, text, integer, text, jsonb, uuid, text)
  from public, anon, authenticated;
grant execute on function public.ai_record_verification(
  uuid, text, integer, text, jsonb, uuid, text) to service_role;

-- Ancienne signature 5 arguments : mêmes gardes (refus, anti-rejeu, hash).
create or replace function public.ai_record_verification(
  p_courier uuid, p_decision text, p_score integer,
  p_reasons text, p_details jsonb)
returns text
language plpgsql security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  return public.ai_record_verification(
    p_courier, p_decision, p_score, p_reasons, p_details, null, null);
end;
$$;
revoke all on function public.ai_record_verification(
  uuid, text, integer, text, jsonb) from public, anon, authenticated;
grant execute on function public.ai_record_verification(
  uuid, text, integer, text, jsonb) to service_role;

-- Essais IA 24 h : réservations comptées + anciennes traces sans réservation.
create or replace function public.ai_verification_attempts_today(p_courier uuid)
returns integer
language sql stable security definer set search_path = public
as $$
  select (
    (select count(*) from public.ai_verification_claims a
      where a.courier_id = p_courier
        and a.claimed_at > now() - interval '24 hours'
        and a.outcome in ('claimed', 'completed', 'dossier_changed'))
    +
    (select count(*) from public.courier_verifications v
      where v.courier_id = p_courier
        and v.method = 'ia'
        and v.claim_id is null
        and v.created_at > now() - interval '24 hours')
  )::integer;
$$;

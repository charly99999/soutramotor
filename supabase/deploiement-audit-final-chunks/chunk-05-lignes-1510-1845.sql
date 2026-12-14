-- ═══ §5. Validation IA + refus admin non contournable ═════════════════════
-- Choix assumé et honnête : sans décodeur d'image fiable en SQL/Edge,
-- une empreinte perceptuelle prouvant un « dossier substantiellement
-- différent » n'est pas faisable proprement. Donc : un refus admin non
-- levé bloque tout re-contrôle IA, quel que soit le nouveau dossier
-- (recompression, pixel, format de plaque, nom retouché). Le livreur
-- peut renvoyer un nouveau dossier ; seule l'administration, après
-- l'avoir vu, lève le refus en validant. Message Edge aligné.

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
  select * into c from public.couriers where id = p_courier for update;
  if not found then
    return jsonb_build_object('claimed', false, 'reason', 'not_found');
  end if;
  if c.suspended then
    return jsonb_build_object('claimed', false, 'reason', 'suspended');
  end if;
  if c.verified then
    return jsonb_build_object('claimed', false,
                              'reason', 'already_verified');
  end if;
  -- Refus admin non levé : blocage total, nouveau dossier ou non.
  if public.soutra_has_unlifted_refusal(p_courier) then
    return jsonb_build_object('claimed', false,
                              'reason', 'admin_refused_admin_only');
  end if;
  if not public.courier_dossier_complete(p_courier) then
    return jsonb_build_object('claimed', false,
                              'reason', 'incomplete_dossier');
  end if;

  v_hash := public.soutra_dossier_hash(p_courier);

  if exists (select 1 from public.courier_verifications v
              where v.courier_id = p_courier
                and v.method = 'ia'
                and v.dossier_hash = v_hash) then
    return jsonb_build_object('claimed', false,
                              'reason', 'same_dossier_already_checked');
  end if;
  if exists (select 1 from public.ai_verification_claims a
              where a.courier_id = p_courier
                and a.outcome = 'claimed'
                and a.expires_at > now()) then
    return jsonb_build_object('claimed', false,
                              'reason', 'already_in_progress');
  end if;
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
    return jsonb_build_object('claimed', false,
                              'reason', 'quota_exceeded',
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
grant execute on function public.ai_claim_verification(uuid)
  to service_role;

-- Enregistrement décision IA : claim OBLIGATOIRE (ancienne signature
-- 5 arguments supprimée plus bas). Refus admin : jamais levé ici.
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
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and current_user not in ('postgres', 'supabase_admin', 'service_role') then
    raise exception 'Réservé au serveur';
  end if;
  if p_decision not in ('valide', 'a_verifier_admin', 'a_renvoyer') then
    raise exception 'Décision IA invalide';
  end if;
  if p_claim_id is null or p_dossier_hash is null then
    return 'duplicate_claim';
  end if;
  select * into c from public.couriers where id = p_courier for update;
  if not found then return 'not_found'; end if;
  if c.suspended then return 'suspended'; end if;

  v_hash := public.soutra_dossier_hash(p_courier);
  if p_dossier_hash <> v_hash then
    update public.ai_verification_claims
       set outcome = 'dossier_changed', completed_at = now()
     where id = p_claim_id and courier_id = p_courier
       and outcome = 'claimed';
    return 'dossier_changed';
  end if;

  select * into v_claim from public.ai_verification_claims
   where id = p_claim_id for update;
  if not found or v_claim.courier_id is distinct from p_courier
     or v_claim.outcome <> 'claimed' then
    return 'duplicate_claim';
  end if;
  if v_claim.dossier_hash <> v_hash then
    update public.ai_verification_claims
       set outcome = 'dossier_changed', completed_at = now()
     where id = p_claim_id;
    return 'dossier_changed';
  end if;

  if c.verified and c.verification_method = 'admin'
     and p_decision <> 'valide' then
    return 'already_admin_verified';
  end if;

  -- Refus admin posé entre le claim et la décision : il tient, quelle
  -- que soit la décision IA. Aucune trace IA enregistrée (pas d'anti-
  -- rejeu brûlé), claim consommé.
  if public.soutra_has_unlifted_refusal(p_courier) then
    update public.ai_verification_claims
       set outcome = 'completed', completed_at = now()
     where id = p_claim_id;
    return 'admin_refused';
  end if;

  if exists (select 1 from public.courier_verifications v
              where v.courier_id = p_courier
                and v.method = 'ia'
                and v.dossier_hash = v_hash
                and v.claim_id is distinct from p_claim_id) then
    update public.ai_verification_claims
       set outcome = 'completed', completed_at = now()
     where id = p_claim_id;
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
  update public.ai_verification_claims
     set outcome = 'completed', completed_at = now()
   where id = p_claim_id;

  if p_decision = 'valide' then
    -- Badge = identité seulement : photo/pièce/nom concordants.
    -- La plaque est déclarée, non photographiée : format seulement.
    update public.couriers
       set verified = true, verification_refused_at = null,
           refused_dossier_hash = null, dossier_hash = v_hash,
           verification_status = 'valide_ia', verification_method = 'ia',
           verification_score = p_score, verification_checked_at = now()
     where id = p_courier;
    perform public.soutra_unfreeze_validation(p_courier);
    return 'ok';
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
     and ends_at is not null
     and ends_at + make_interval(days => coalesce(deferred_days, 0))
           > now();
  return 'ok';
end;
$$;
revoke all on function public.ai_record_verification(
  uuid, text, integer, text, jsonb, uuid, text)
  from public, anon, authenticated;
grant execute on function public.ai_record_verification(
  uuid, text, integer, text, jsonb, uuid, text) to service_role;

-- Ancienne signature sans claim : supprimée, pas de contournement.
drop function if exists public.ai_record_verification(
  uuid, text, integer, text, jsonb);

-- Décision admin : verrou, empreinte vue optionnelle, historique refus.
-- Valider lève les refus non levés et dégèle (statut actif si applicable).
-- Refuser inscrit le dossier dans l'historique des refus.
drop function if exists public.admin_verify_courier(uuid, boolean);
create or replace function public.admin_verify_courier(
  p_courier uuid, p_verified boolean,
  p_seen_dossier_hash text default null)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  c public.couriers%rowtype;
  v_hash text;
  v_name text;
begin
  if not public.is_admin() then return 'not_admin'; end if;
  select * into c from public.couriers where id = p_courier for update;
  if not found then return 'not_found'; end if;
  if p_verified and not public.courier_dossier_complete(p_courier) then
    return 'incomplete_dossier';
  end if;
  v_hash := public.soutra_dossier_hash(p_courier);
  -- L'admin ne tranche que sur le dossier qu'il a réellement vu.
  if p_seen_dossier_hash is not null
     and nullif(trim(p_seen_dossier_hash), '') is not null
     and trim(p_seen_dossier_hash) is distinct from v_hash then
    return 'dossier_changed';
  end if;
  select name into v_name from public.profiles where id = p_courier;
  perform set_config('soutra.trusted', 'true', true);
  insert into public.courier_verifications
    (courier_id, method, decision, reasons, dossier_hash)
  values (p_courier, 'admin',
          case when p_verified then 'valide' else 'refuse' end,
          case when p_verified
               then 'Identité validée par l''administration après contrôle photo et pièce. Plaque déclarée non photographiée : format seulement, non vérifiée.'
               else 'Refusé/révoqué par l''administration. Seule l''administration peut lever ce refus après examen d''un nouveau dossier.' end,
          v_hash);
  if p_verified then
    update public.courier_refused_dossiers
       set lifted_at = now(), lifted_by = auth.uid()
     where courier_id = p_courier and lifted_at is null;
    update public.couriers
       set verified = true, verification_refused_at = null,
           refused_dossier_hash = null, dossier_hash = v_hash,
           verification_status = 'valide_admin',
           verification_method = 'admin',
           verification_checked_at = now()
     where id = p_courier;
    perform public.soutra_unfreeze_validation(p_courier);
  else
    insert into public.courier_refused_dossiers
      (courier_id, dossier_hash, plate_normalized, name_normalized,
       refused_by)
    values (p_courier, v_hash,
            public.soutra_normalize_plate(c.plate),
            public.soutra_normalize_name(v_name),
            auth.uid())
    on conflict (courier_id, dossier_hash)
      where lifted_at is null and dossier_hash is not null
      do nothing;
    update public.couriers
       set verified = false, verification_refused_at = now(),
           online = false, refused_dossier_hash = v_hash,
           dossier_hash = v_hash, verification_status = 'refuse',
           verification_method = 'admin',
           verification_checked_at = now()
     where id = p_courier;
    update public.subscriptions
       set frozen_since = coalesce(frozen_since, now())
     where courier_id = p_courier
       and status in ('actif', 'suspendu')
       and ends_at is not null
       and ends_at + make_interval(days => coalesce(deferred_days, 0))
             > now();
  end if;
  return 'ok';
end;
$$;
revoke all on function public.admin_verify_courier(uuid, boolean, text)
  from public, anon;
grant execute on function public.admin_verify_courier(uuid, boolean, text)
  to authenticated;

-- Documents d'un livreur : lui-même ou l'admin. Inclut le verso et
-- l'empreinte du dossier vu (à repasser à admin_verify_courier).
create or replace function public.get_courier_documents(p_courier uuid)
returns jsonb
language sql stable security definer set search_path = public
as $$
  select jsonb_build_object(
           'photo_url', c.photo_url,
           'id_card_url', c.id_card_url,
           'id_card_back_url', c.id_card_back_url,
           'plate', c.plate,
           'plate_normalized', public.soutra_normalize_plate(c.plate),
           'city', c.city,
           'verified', c.verified,
           'suspended', c.suspended,
           'verification_status', c.verification_status,
           'verification_method', c.verification_method,
           'verification_refused_at', c.verification_refused_at,
           'admin_refused_unlifted',
             public.soutra_has_unlifted_refusal(c.id),
           'dossier_hash', public.soutra_dossier_hash(c.id))
    from public.couriers c
   where c.id = p_courier
     and (c.id = auth.uid() or public.is_admin());
$$;
revoke all on function public.get_courier_documents(uuid)
  from public, anon;
grant execute on function public.get_courier_documents(uuid)
  to authenticated;

-- ─── Dossier livreur : identité, refus conservé, ville canonique ──────────


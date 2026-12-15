-- ═══ §2. Privilèges SELECT par colonne (réparation type rang 11) ══════════
-- Une colonne restaurée au §1 naît sans grant SELECT colonne pour
-- authenticated sur ces 4 tables (le SELECT y est accordé colonne par
-- colonne depuis les rangs 6/11) : sans ce paragraphe, l'app lirait
-- « permission denied » sur la colonne restaurée. Même logique
-- dynamique qu'au rang 11 : tout est re-granté sauf les sensibles,
-- qui restent illisibles en direct (code, jeton, téléphones, pièces).
do $$
declare
  t record;
  cols text;
begin
  for t in
    select * from (values
      ('deliveries', array['confirmation_code', 'tracking_token', 'recipient_phone']),
      ('couriers',   array['photo_url', 'id_card_url', 'id_card_back_url']),
      ('profiles',   array['phone', 'recovery_email']),
      ('subscriptions', array[]::text[])
    ) as v(tbl, sensitive)
  loop
    if to_regclass('public.' || t.tbl) is null then
      continue;
    end if;
    select string_agg(quote_ident(column_name), ', ' order by ordinal_position)
      into cols
      from information_schema.columns
     where table_schema = 'public'
       and table_name = t.tbl
       and not (column_name = any (t.sensitive));
    execute format('revoke select on table public.%I from authenticated', t.tbl);
    execute format('grant select (%s) on table public.%I to authenticated', cols, t.tbl);
    execute format('revoke all on table public.%I from public, anon', t.tbl);
  end loop;
end;
$$;

-- ═══ §3. Réaffirmations rang 15 (contrat, comme aux rangs 17 et 18) ═══════
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
revoke all on function public.soutra_courier_can_take_delivery_internal(
  uuid, uuid) from public, anon, authenticated;

-- Rafraîchir le cache schéma PostgREST (colonnes restaurées).
notify pgrst, 'reload schema';

-- ═══ Enregistrement du rang 19 (toute fin, après succès de tout) ══════════
insert into public.schema_migrations (name, rank)
values ('migration_rang19_2026-12-15.sql', 19)
on conflict (name) do update set rank = excluded.rank;

-- ═══ §4. Contrôles finaux (à lire après application) ═══════════════════════
-- Attendu : rang_19_enregistre = true, cancelled_at_presente = true,
-- colonnes_manquantes_restantes = 0 (sur les 248 colonnes attendues,
-- cancelled_at incluse ; > 0 = table absente ou colonne non restaurée,
-- à traiter avant de déclarer la commande client réparée),
-- cancelled_at_lisible_authenticated = true, et les trois sensibles
-- toujours à false.
select
  exists (select 1 from public.schema_migrations
           where name = 'migration_rang19_2026-12-15.sql'
             and rank = 19) as rang_19_enregistre,
  exists (select 1 from information_schema.columns
           where table_schema = 'public'
             and table_name = 'deliveries'
             and column_name = 'cancelled_at'
             and data_type = 'timestamp with time zone')
    as cancelled_at_presente,
  (select count(*)
     from (values
      ('ai_verification_claims','id'), ('ai_verification_claims','courier_id'), ('ai_verification_claims','dossier_hash'), ('ai_verification_claims','outcome'),
      ('ai_verification_claims','release_reason'), ('ai_verification_claims','claimed_at'), ('ai_verification_claims','expires_at'), ('ai_verification_claims','completed_at'),
      ('business_requests','id'), ('business_requests','profile_id'), ('business_requests','company_name'), ('business_requests','phone'),
      ('business_requests','estimated_volume'), ('business_requests','message'), ('business_requests','status'), ('business_requests','created_at'),
      ('courier_positions','courier_id'), ('courier_positions','lat'), ('courier_positions','lng'), ('courier_positions','updated_at'),
      ('courier_refused_dossiers','id'), ('courier_refused_dossiers','courier_id'), ('courier_refused_dossiers','dossier_hash'), ('courier_refused_dossiers','plate_normalized'),
      ('courier_refused_dossiers','name_normalized'), ('courier_refused_dossiers','refused_at'), ('courier_refused_dossiers','refused_by'), ('courier_refused_dossiers','lifted_at'),
      ('courier_refused_dossiers','lifted_by'), ('courier_verifications','id'), ('courier_verifications','courier_id'), ('courier_verifications','method'),
      ('courier_verifications','decision'), ('courier_verifications','score'), ('courier_verifications','reasons'), ('courier_verifications','details'),
      ('courier_verifications','created_at'), ('courier_verifications','dossier_hash'), ('courier_verifications','claim_id'), ('couriers','id'),
      ('couriers','plate'), ('couriers','city'), ('couriers','zone'), ('couriers','photo_url'),
      ('couriers','id_card_url'), ('couriers','verified'), ('couriers','online'), ('couriers','rating_avg'),
      ('couriers','rating_count'), ('couriers','created_at'), ('couriers','referral_code'), ('couriers','cancellations_count'),
      ('couriers','suspended'), ('couriers','last_seen_at'), ('couriers','verification_refused_at'), ('couriers','verification_status'),
      ('couriers','verification_method'), ('couriers','verification_score'), ('couriers','verification_checked_at'), ('couriers','id_card_back_url'),
      ('couriers','suspended_at'), ('couriers','dossier_hash'), ('couriers','refused_dossier_hash'), ('deliveries','id'),
      ('deliveries','client_id'), ('deliveries','courier_id'), ('deliveries','city'), ('deliveries','pickup_label'),
      ('deliveries','pickup_lat'), ('deliveries','pickup_lng'), ('deliveries','dropoff_label'), ('deliveries','dropoff_lat'),
      ('deliveries','dropoff_lng'), ('deliveries','parcel_description'), ('deliveries','price'), ('deliveries','recipient_name'),
      ('deliveries','recipient_phone'), ('deliveries','confirmation_code'), ('deliveries','restitution_reason'), ('deliveries','status'),
      ('deliveries','created_at'), ('deliveries','accepted_at'), ('deliveries','picked_up_at'), ('deliveries','delivered_at'),
      ('deliveries','code_attempts'), ('deliveries','code_help_requested_at'), ('deliveries','delivery_proof_url'), ('deliveries','client_confirmed'),
      ('deliveries','closed_by_admin'), ('deliveries','admin_close_reason'), ('deliveries','tracking_token'), ('deliveries','priority'),
      ('deliveries','cancelled_by_courier_id'), ('deliveries','cancelled_by_courier_at'), ('deliveries','pending_since'), ('deliveries','status_since'),
      ('deliveries','stuck_flagged_at'), ('deliveries','restitution_requested_at'), ('deliveries','idempotency_key'), ('deliveries','code_unlocks'),
      ('deliveries','speed'), ('deliveries','dispatch_wave'), ('deliveries','dispatch_open'), ('deliveries','restitution_confirmed_at'),
      ('deliveries','restitution_closed_at'), ('deliveries','restitution_closed_by'), ('deliveries','release_count'), ('deliveries','pending_deadline_at'),
      ('deliveries','pickup_confirmed_at'), ('deliveries','dispatch_wave_at'), ('deliveries','cancelled_at'), ('delivery_offers','id'),
      ('delivery_offers','delivery_id'), ('delivery_offers','courier_id'), ('delivery_offers','wave'), ('delivery_offers','status'),
      ('delivery_offers','distance_km'), ('delivery_offers','offered_at'), ('delivery_offers','expires_at'), ('delivery_offers','responded_at'),
      ('payment_activations','id'), ('payment_activations','courier_id'), ('payment_activations','payment_ref'), ('payment_activations','days'),
      ('payment_activations','amount'), ('payment_activations','source'), ('payment_activations','ends_at'), ('payment_activations','created_at'),
      ('payment_activations','deferred_days'), ('profiles','id'), ('profiles','phone'), ('profiles','name'),
      ('profiles','role'), ('profiles','is_admin'), ('profiles','created_at'), ('profiles','recovery_email'),
      ('promo_attempts','id'), ('promo_attempts','courier_id'), ('promo_attempts','success'), ('promo_attempts','attempted_at'),
      ('promo_codes','id'), ('promo_codes','code'), ('promo_codes','days'), ('promo_codes','max_uses'),
      ('promo_codes','uses_count'), ('promo_codes','active'), ('promo_codes','expires_at'), ('promo_codes','created_by'),
      ('promo_codes','created_at'), ('promo_redemptions','id'), ('promo_redemptions','promo_code_id'), ('promo_redemptions','courier_id'),
      ('promo_redemptions','days_added'), ('promo_redemptions','created_at'), ('ratings','id'), ('ratings','delivery_id'),
      ('ratings','courier_id'), ('ratings','client_id'), ('ratings','stars'), ('ratings','comment'),
      ('ratings','created_at'), ('referrals','id'), ('referrals','referrer_courier_id'), ('referrals','referred_courier_id'),
      ('referrals','referral_code_used'), ('referrals','bonus_applied'), ('referrals','bonus_applied_at'), ('referrals','created_at'),
      ('register_attempts','id'), ('register_attempts','kind'), ('register_attempts','key_hash'), ('register_attempts','attempted_at'),
      ('saspay_events','id'), ('saspay_events','event'), ('saspay_events','transaction_id'), ('saspay_events','transaction_reference'),
      ('saspay_events','session_id'), ('saspay_events','courier_id'), ('saspay_events','amount'), ('saspay_events','currency'),
      ('saspay_events','network'), ('saspay_events','outcome'), ('saspay_events','raw'), ('saspay_events','created_at'),
      ('saspay_events','updated_at'), ('saspay_events_processed','event_id'), ('saspay_events_processed','event'), ('saspay_events_processed','transaction_reference'),
      ('saspay_events_processed','outcome'), ('saspay_events_processed','claimed_at'), ('saspay_events_processed','processed_at'), ('saspay_events_processed','updated_at'),
      ('saspay_refunds','refund_key'), ('saspay_refunds','session_id'), ('saspay_refunds','courier_id'), ('saspay_refunds','days_removed'),
      ('saspay_refunds','deactivated'), ('saspay_refunds','created_at'), ('saspay_sessions','session_id'), ('saspay_sessions','courier_id'),
      ('saspay_sessions','amount'), ('saspay_sessions','currency'), ('saspay_sessions','status'), ('saspay_sessions','transaction_id'),
      ('saspay_sessions','transaction_reference'), ('saspay_sessions','created_at'), ('saspay_sessions','updated_at'), ('saspay_sessions','paid_at'),
      ('saspay_sessions','checkout_url'), ('saspay_sessions','terminal_status'), ('saspay_sessions','terminal_verified_at'), ('saspay_sessions','terminal_source'),
      ('saspay_sessions','reconcile_checked_at'), ('saved_addresses','id'), ('saved_addresses','client_id'), ('saved_addresses','label'),
      ('saved_addresses','address_text'), ('saved_addresses','lat'), ('saved_addresses','lng'), ('saved_addresses','created_at'),
      ('schema_migrations','name'), ('schema_migrations','rank'), ('schema_migrations','applied_at'), ('soutra_function_throttle','function_name'),
      ('soutra_function_throttle','actor_id'), ('soutra_function_throttle','last_run_at'), ('soutra_migrations_applied','name'), ('soutra_migrations_applied','applied_at'),
      ('subscriptions','id'), ('subscriptions','courier_id'), ('subscriptions','amount'), ('subscriptions','status'),
      ('subscriptions','starts_at'), ('subscriptions','ends_at'), ('subscriptions','payment_method'), ('subscriptions','requested_at'),
      ('subscriptions','validated_at'), ('subscriptions','created_at'), ('subscriptions','frozen_since'), ('subscriptions','suspension_frozen_since'),
      ('subscriptions','deferred_days'), ('support_reports','id'), ('support_reports','reporter_id'), ('support_reports','delivery_id'),
      ('support_reports','category'), ('support_reports','message'), ('support_reports','status'), ('support_reports','created_at')
     ) as expected(tbl, col)
    where not exists (
      select 1 from information_schema.columns c
       where c.table_schema = 'public'
         and c.table_name = expected.tbl
         and c.column_name = expected.col))
    as colonnes_manquantes_restantes,
  has_column_privilege('authenticated', 'public.deliveries',
    'cancelled_at', 'select') as cancelled_at_lisible_authenticated,
  has_column_privilege('authenticated', 'public.deliveries',
    'confirmation_code', 'select') as code_lisible_direct,
  has_column_privilege('authenticated', 'public.deliveries',
    'recipient_phone', 'select') as tel_destinataire_lisible_direct,
  has_column_privilege('authenticated', 'public.couriers',
    'photo_url', 'select') as photo_lisible_direct;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin rang 19. Aucune republication d'app, aucun redéploiement d'Edge
-- Function. Après application : lire les contrôles finaux
-- (colonnes_manquantes_restantes = 0), puis créer une vraie demande
-- client depuis l'app — c'est elle qui prouve que le trigger de
-- production qui cite cancelled_at ne bloque plus l'insertion.
-- ═══════════════════════════════════════════════════════════════════════════

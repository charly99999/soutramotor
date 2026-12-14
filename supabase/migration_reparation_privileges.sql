-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Réparation privilèges colonnes (14 déc. 2026, bug Mario)
-- Bandeau permanent « Certaines données n'ont pas pu être chargées » pour un
-- livreur connecté : une requête de chargement refusée (permission denied,
-- sans nom de colonne dans le message PostgreSQL) ne déclenchait jamais le
-- repli legacy de l'app.
-- Cette migration re-grante le SELECT, colonne par colonne, sur TOUTES les
-- colonnes NON sensibles des tables lues par l'app, quelle que soit la
-- migration qui les a ajoutées (corrections §2 ne grantait que les colonnes
-- existantes à ce moment-là). Les colonnes sensibles restent illisibles :
--   deliveries : confirmation_code, tracking_token, recipient_phone
--   couriers   : photo_url, id_card_url, id_card_back_url
--   profiles   : phone, recovery_email
-- Idempotente. À appliquer une fois, puis republier l'app (repli corrigé).
-- ═══════════════════════════════════════════════════════════════════════════

select set_config('soutra.trusted', 'true', false);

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

-- Rafraîchir le cache schéma PostgREST (colonnes dispatch/verso récentes).
notify pgrst, 'reload schema';

-- Contrôles : sensibles toujours illisibles, colonnes app lisibles.
select
  has_column_privilege('authenticated', 'public.couriers', 'verification_status', 'select') as statut_verif_lisible,
  has_column_privilege('authenticated', 'public.couriers', 'photo_url', 'select') as photo_lisible_direct,
  has_column_privilege('authenticated', 'public.couriers', 'id_card_back_url', 'select') as verso_lisible_direct,
  has_column_privilege('authenticated', 'public.deliveries', 'speed', 'select') as speed_lisible,
  has_column_privilege('authenticated', 'public.deliveries', 'confirmation_code', 'select') as code_lisible_direct,
  has_column_privilege('authenticated', 'public.deliveries', 'recipient_phone', 'select') as tel_destinataire_lisible_direct,
  has_column_privilege('authenticated', 'public.subscriptions', 'status', 'select') as abonnement_lisible;

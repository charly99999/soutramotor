-- ═══ Enregistrement du rang 16 (toute fin, après succès de tout) ══════════
insert into public.schema_migrations (name, rank)
values ('migration_rang16_2026-12-14.sql', 16)
on conflict (name) do update set rank = excluded.rank;

select
  exists (select 1 from public.schema_migrations
           where name = 'migration_rang16_2026-12-14.sql'
             and rank = 16) as rang_16_enregistre,
  to_regprocedure('public.advance_delivery(uuid)') is not null
    as advance_delivery_presente,
  to_regprocedure('public.client_confirm_pickup(uuid)') is not null
    as client_confirm_pickup_presente,
  to_regprocedure('public.client_confirm_restitution(uuid)') is not null
    as client_confirm_restitution_presente,
  to_regprocedure('public.admin_unlock_confirmation_code(uuid,text)')
    is not null as admin_unlock_presente,
  to_regprocedure('public.saspay_apply_refund(text,text,uuid,integer)')
    is not null as saspay_apply_refund_presente,
  has_function_privilege('authenticated',
    'public.advance_delivery(uuid)', 'execute') as advance_auth,
  has_function_privilege('authenticated',
    'public.soutra_requeue_delivery(uuid,uuid)', 'execute')
    as requeue_interne_fermee,
  has_function_privilege('authenticated',
    'public.saspay_apply_refund(text,text,uuid,integer)', 'execute')
    as refund_ferme_auth;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin rang 16. Étapes suivantes (hors SQL), MÊME fenêtre :
--   1. Redéployer les 4 Edge Functions (CORS ai.studio, Gemini strict,
--      remboursement atomique, réconciliation rotative, journal final,
--      checkout borné, hosts/API base validés).
--   2. Republier l'app (advance via RPC, offres globales, GPS perdu
--      visible, confirmations pickup/restitution, admin refus/déverrouillage).
--   3. Générer et publier l'APK 1.3 (versionCode 4) : intents geo:/
--      ACTION_SEND sur l'origine ai.studio, session conservée.
--   4. Test réel bout en bout : inscription → IA auto → paiement →
--      en ligne → commande → offre → récupération prouvée → code 6 chiffres.
-- ═══════════════════════════════════════════════════════════════════════════

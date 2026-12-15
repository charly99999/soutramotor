-- ════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration rang 22 : présence livreur / GPS frais / dispatch
-- (15 déc. 2026 — intégration PR#1 branche fix/courier-presence-guard)
-- ════════════════════════════════════════════════════════════════════════
-- Applicable UNIQUEMENT après la chaîne canonique 1 → 21 (rang 20 push FCM
-- et rang 21 mot de passe oublié inclus, intacts). Idempotente à sa place.
-- Le rang 22 ne s'enregistre qu'en TOUTE FIN de fichier.
--
-- ORIGINE : les 8 migrations horodatées de la PR#1
-- (supabase/migrations/20261215064709 → 20261215070443) sont consolidées
-- ici en UN seul rang, dans leur ÉTAT FINAL uniquement — les versions
-- intermédiaires contradictoires ne sont pas rejouées :
--   • courier_set_online : la version « gps_required » (065054) a été
--     remplacée par la PR elle-même (065937, intention en ligne compatible
--     ancien client) ; c'est l'éligibilité dispatch qui exige le GPS frais.
--     L'app rang 22 publie quand même son fix AVANT de passer en ligne et
--     sait afficher 'gps_required' si le serveur le renvoie un jour.
--   • dispatch_pending_deliveries : la révocation totale à authenticated
--     (065211) a été remplacée par la version scopée + throttle (070443) ;
--     seul cet état final est appliqué.
--   • get_my_offers : seule la version « livreur disponible » (065228).
--   • courier_presence_guard : seule la version throttle UPDATE (065738),
--     avec UNE adaptation : le GUC soutra.trusted n'est pas lu (rang 15,
--     faille C1 — confiance non posable par l'appelant).
--
-- CE QUE FAIT CE FICHIER :
--   §1 garde de présence GPS : drapeau `verified` canonique (et non
--      verification_status='verifie', qui rejetait les livreurs
--      valide_admin/valide_ia et jetait leurs positions en silence),
--      dossier complet + abonnement utilisable (mêmes helpers internes
--      que le dispatch), throttle 5 s sur la seule phase UPDATE (un
--      upsert PostgREST déclenche INSERT+UPDATE : un seul créneau).
--   §2 éligibilité dispatch : position GPS serveur fraîche (< 2 min)
--      exigée en plus de online + heartbeat frais.
--   §3 courier_set_online : intention en ligne (compatibilité), le
--      dispatch §2/§6 reste le juge de la disponibilité réelle.
--   §4 get_dispatch_status : contrôle propriétaire/participant AVANT
--      tout déclenchement du dispatch (avant : dispatch d'abord, contrôle
--      ensuite — un étranger pouvait faire tourner le dispatch global).
--      get_my_offers : seuls les livreurs réellement disponibles (§2)
--      déclenchent un poll de dispatch.
--      subscription_active_for_courier : garde soutra_helper_allowed
--      (soi/admin/service_role) — lecture seule, aucune activation.
--   §5 search_path durci (pg_catalog) des fonctions plancher de prix :
--      formules, seuils et arrondis INCHANGÉS (800/1 200 F, 600+90/km).
--   §6 dispatch : offres des livreurs devenus inéligibles (GPS périmé,
--      hors ligne, suspendu, non vérifié, sans abonnement) supersédées
--      avant comptage (top-up immédiat) ; RPC publique scopée : client
--      avec demande en attente ou livreur éligible, throttle 5 s/utilisateur.
--
-- CE QUE CE FICHIER NE TOUCHE PAS : paiements SasPay/MTN Money/Wave,
-- activation d'abonnement (automatique sur paiement confirmé uniquement),
-- tarifs/plancher (valeurs), push FCM rang 20 (le trigger
-- trg_push_on_offer sur delivery_offers continue de remplir la file à
-- chaque offre créée par §6), mot de passe oublié rang 21, RLS.
-- Fonctions présentes en production mais absentes de la chaîne du dépôt
-- (divergence connue, cf. rang 19) : courier_presence_guard,
-- subscription_active_for_courier, soutra_price_floor(5 args),
-- enforce_delivery_price_floor — CREATE OR REPLACE les aligne ; sur base
-- neuve elles sont créées (le trigger de présence n'est créé que s'il
-- n'existe pas déjà, pour ne jamais doubler le throttle en production).
-- ════════════════════════════════════════════════════════════════════════

-- ═══ §0. Prérequis : vérifier AVANT tout, enregistrer le rang 22 à la fin ══
do $$
declare v_max integer; v_missing text;
begin
  if to_regclass('public.schema_migrations') is null then
    raise exception 'Prérequis rang 22 absent : registre schema_migrations introuvable (chaîne 1→21 requise).';
  end if;
  select coalesce(max(rank),0) into v_max from public.schema_migrations;
  if v_max > 22 then
    raise exception 'Rang 22 déjà dépassé (rang % appliqué) : réapplication interdite.', v_max;
  end if;
  select string_agg(e.name, ', ') into v_missing
    from (values ('migration_rang19_2026-12-15.sql',19),
                 ('migration_rang20_2026-12-15.sql',20),
                 ('migration_rang21_2026-12-15.sql',21)) as e(name,rank)
   where not exists (select 1 from public.schema_migrations m
                      where m.name=e.name and m.rank>=e.rank);
  if v_missing is not null then
    raise exception 'Prérequis rang 22 absents : %', v_missing;
  end if;
end $$;

-- ═══ §1. Garde de présence GPS (PR#1 064709 + 065738, état final) ═════════
-- `verified` est le drapeau d'éligibilité canonique du dispatch ;
-- verification_status contient des libellés de workflow (valide_admin,
-- valide_ia) : exiger le littéral 'verifie' rejetait des livreurs valides
-- (en ligne à l'écran, positions jetées en silence côté serveur).
CREATE OR REPLACE FUNCTION public.courier_presence_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid();
  c record;
begin
  if v_uid is not null and not public.is_admin() then
    new.courier_id := v_uid;
  end if;

  if new.updated_at is null or new.updated_at > now() then
    new.updated_at := now();
  end if;

  -- Confiance NON posable par l'appelant (rang 15, C1) : le GUC
  -- soutra.trusted n'est volontairement PAS lu ici (adaptation PR#1) —
  -- une RPC le posant dans la même transaction neutraliserait ce garde.
  if v_uid is null
     or coalesce(auth.role(), '') = 'service_role'
     or public.is_admin() then
    return new;
  end if;

  select * into c
    from public.couriers
   where id = new.courier_id;

  if not found
     or not coalesce(c.verified, false)
     or coalesce(c.suspended, true)
     or not public.soutra_courier_dossier_complete_internal(c.id)
     or not public.soutra_has_usable_subscription_internal(c.id) then
    update public.couriers
       set online = false
     where id = new.courier_id;
    return null;
  end if;

  if tg_op = 'UPDATE'
     and not public.soutra_throttle('courier_position', 5) then
    return null;
  end if;

  return new;
end;
$function$;

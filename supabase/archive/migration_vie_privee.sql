-- ═══════════════════════════════════════════════════════════════════════════
-- ⛔ ARCHIVE — NE PAS APPLIQUER. Fichier HORS CHAÎNE, conservé pour
-- l'historique seulement (déplacé de la racine le 14 déc. 2026, audit
-- complet n°2). Voir supabase/ORDRE_MIGRATIONS.md.
--
-- Anciennes policies vie privée préparées le 2 déc. 2026, AVANT les
-- privilèges par colonne de migration_corrections_2026-12-14.sql (n°6)
-- et le dispatch par vagues de migration_dispatch_yango.sql (n°9), qui
-- ont changé ce que l'app lit et comment. Appliquer ce fichier
-- casserait des lectures actuelles de l'app (profils/positions).
-- Reprendre ce chantier = NOUVELLE migration en fin de chaîne, après
-- décision de Marc et test réel à deux téléphones (1 client + 1
-- livreur), jamais l'application de ce fichier tel quel.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration « vie privée » V1/V2 (PRÉPARÉE le 2026-12-02,
-- suite à l'audit de fiabilité). ⚠️ NE PAS APPLIQUER sans la décision de
-- Marc ET un test réel à deux téléphones (1 client + 1 livreur) juste après.
--
-- Constat (audit §9) — policies actuelles (supabase/schema.sql) :
--   • profiles_select  = soi OU role='courier' OU admin
--     → TOUT utilisateur connecté lit le nom et le TÉLÉPHONE de TOUS les
--       livreurs (énumération commerciale possible), sans aucun lien de
--       livraison.
--   • positions_select = soi OU admin OU « livreur en ligne » (TOUS) OU
--     client d'une course active avec ce livreur
--     → TOUT utilisateur connecté suit en direct la position de TOUS les
--       livreurs en ligne de toutes les villes.
--
-- Inventaire des lectures réelles dans src/ (fait le 2026-12-02) :
--   profiles :
--     – son propre profil (chargement initial, tous rôles) ;
--     – admin : tous les profils (limite 1000) — écrans AdminHome ;
--     – livreur : profils des CLIENTS de ses courses + des demandes
--       « en_attente » de sa ville (store.fetchProfiles) ;
--     – client : profils des LIVREURS assignés à ses livraisons.
--   ⚠️ Réponse à la question clé de l'audit : la liste des demandes côté
--   livreur (CourierHome, onglet « Demandes ») N'affiche NI le nom NI le
--   téléphone du client pour une demande encore « en_attente » sans
--   livreur assigné — uniquement prix, adresses, colis, distance. Le nom
--   et le téléphone du client ne servent qu'APRÈS acceptation (écran
--   détail : expéditeur + bouton « Appeler le client »), et le téléphone
--   du DESTINATAIRE est porté par la ligne deliveries elle-même
--   (recipient_phone), pas par profiles. Restreindre profiles aux
--   personnes liées par une livraison ne casse donc AUCUN écran.
--   (Au passage, la policy actuelle a un trou inverse : un livreur ne peut
--   PAS lire le profil du client de sa propre course acceptée — le nom du
--   client retombe aujourd'hui sur « Client ». La nouvelle policy RÉPARE
--   ce cas.)
--   courier_positions :
--     – livreur : sa position + celles des livreurs EN LIGNE DE SA VILLE
--       (carte d'accueil CourierHome — l'écran filtre déjà ville + en
--       ligne ; les marqueurs affichent « nom — zone ») ;
--     – client : positions des livreurs assignés à ses livraisons ;
--     – suivi PUBLIC (lien partagé) : fonction get_public_tracking,
--       security definer → NON concernée par les policies de la table ;
--     – admin : aucune lecture de positions dans l'app.
--
-- Conséquence assumée (seule dégradation, cosmétique) : après la
-- migration, un livreur ne lit plus le NOM des autres livreurs de sa
-- ville (profiles) → les marqueurs de la carte d'accueil affichent
-- « Livreur — zone » au lieu de « Prénom — zone » (repli déjà prévu dans
-- mapCourier : name ?? 'Livreur' ; la zone vient de la table couriers,
-- toujours lisible). Aucun numéro de téléphone n'est concerné par cet
-- écran. Alternative si Marc veut garder les prénoms entre livreurs :
-- exposer plus tard une vue/RPC « nom + zone des livreurs en ligne de ma
-- ville » SANS téléphone — à ne pas faire en rouvrant profiles.
--
-- Verdict : applicable SANS casse fonctionnelle (détail écran par écran
-- dans le rapport du lot « CORRIGE TOUT » du 2026-12-02).
-- ═══════════════════════════════════════════════════════════════════════════

begin;

-- ── V1. profiles : soi, admin, ou personne liée par une livraison ──────────
-- (client ↔ livreur d'une même livraison, dans les deux sens, quel que
-- soit le statut : l'historique d'une course livrée continue d'afficher
-- le nom et le bouton d'appel, comme aujourd'hui.)
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated
  using (
    id = auth.uid()
    or public.is_admin()
    or exists (
      select 1 from public.deliveries d
      where (d.client_id = profiles.id and d.courier_id = auth.uid())
         or (d.courier_id = profiles.id and d.client_id = auth.uid())
    )
  );

-- ── V2. courier_positions : soi, admin, client d'une course active avec ────
-- ce livreur (inchangé), ou LIVREUR regardant les livreurs EN LIGNE DE SA
-- PROPRE VILLE (seul usage réel : la carte d'accueil livreur, qui filtre
-- déjà exactement ainsi). my_courier_city() est security definer et
-- renvoie null pour un non-livreur → la branche est fermée aux clients.
-- Note : la sous-requête sur couriers reste soumise à couriers_select
-- (livreur vérifié, soi ou admin) — les livreurs affichés sur la carte
-- sont vérifiés en pratique ; un livreur en ligne non vérifié n'y
-- apparaîtrait plus, ce qui est cohérent (il ne peut pas prendre de
-- courses sans abonnement).
drop policy if exists positions_select on public.courier_positions;
create policy positions_select on public.courier_positions
  for select to authenticated
  using (
    courier_id = auth.uid()
    or public.is_admin()
    or exists (
      select 1 from public.deliveries d
      where d.courier_id = courier_positions.courier_id
        and d.client_id = auth.uid()
        and d.status in ('acceptee', 'recuperee', 'en_route')
    )
    or exists (
      select 1 from public.couriers c
      where c.id = courier_positions.courier_id
        and c.online
        and c.city = public.my_courier_city()
    )
  );

commit;

-- ── Vérifications après application (à lancer à la main) ───────────────────
-- select polname, pg_get_expr(polqual, polrelid) from pg_policy
--  where polrelid in ('public.profiles'::regclass, 'public.courier_positions'::regclass)
--    and polname in ('profiles_select', 'positions_select');
-- Test à deux téléphones : (1) le client voit le nom + le bouton d'appel
-- de SON livreur sur une course acceptée/en route, et le suivi bouge ;
-- (2) le livreur voit le nom du client de sa course acceptée ;
-- (3) la carte d'accueil livreur affiche les collègues en ligne de sa
-- ville (« Livreur — zone » accepté) ; (4) le lien de suivi public
-- fonctionne toujours sans connexion.

-- ═══════════════════════════════════════════════════════════════════════════
-- ROLLBACK (décommenter pour revenir EXACTEMENT aux policies de schema.sql)
-- ═══════════════════════════════════════════════════════════════════════════
-- begin;
-- drop policy if exists profiles_select on public.profiles;
-- create policy profiles_select on public.profiles
--   for select to authenticated
--   using (id = auth.uid() or role = 'courier' or public.is_admin());
--
-- drop policy if exists positions_select on public.courier_positions;
-- create policy positions_select on public.courier_positions
--   for select to authenticated
--   using (
--     courier_id = auth.uid()
--     or public.is_admin()
--     or exists (
--       select 1 from public.couriers c
--       where c.id = courier_positions.courier_id and c.online
--     )
--     or exists (
--       select 1 from public.deliveries d
--       where d.courier_id = courier_positions.courier_id
--         and d.client_id = auth.uid()
--         and d.status in ('acceptee', 'recuperee', 'en_route')
--     )
--   );
-- commit;

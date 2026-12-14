# SOUTRAMOTOR — Dispatch « comme Yango, en mieux » : déploiement

Approuvé par Marc le 14 décembre 2026 (« Oui, reconstruis comme Yango, en mieux »),
après recherche sourcée sur Yango Delivery CI
(`~/workspace/research_notes/yango-delivery-fonctionnement-20261214-1306/report.md`).

## Règles implémentées

- **Attribution automatique par vagues** : à la création, la demande est offerte
  d'abord aux livreurs éligibles (vérifié, abonné actif, en ligne avec heartbeat
  < 2 min, même ville, compatible multi-courses) les plus proches du retrait
  (GPS frais < 5 min, tri par distance ; sans GPS frais, tri par dernière
  activité, distance affichée « inconnue », jamais inventée).
  Vague 1 = 3 livreurs, vague 2 = 5 suivants, vague 3 = 10 suivants,
  offre de **30 secondes** chacune, puis **liste ouverte** (secours) à tout
  livreur éligible. Premier qui accepte prend la course (verrou serveur).
- **Refus et expiration d'offre gratuits, toujours** : aucune pénalité, aucun
  point de priorité (différence assumée avec Yango).
- **Écran d'offre complet** : prix net exact (100 % livreur, 0 % commission),
  badge Urgent/Standard, distance au retrait, distance de livraison,
  adresses, durée estimée, description du colis, compte à rebours,
  Accepter / Refuser, bip + vibration à l'arrivée d'une nouvelle offre.
- **Courses multiples** : maximum **2 courses actives**, uniquement
  Standard + Standard même direction (détour estimé ≤ 15 min **ou** ≤ 30 %
  pour chaque course ; estimation haversine × 1,25 à 25 km/h, ordres de
  points énumérés retrait-avant-livraison). **Urgent toujours seul**, jamais
  regroupé, dans les deux sens. Ordre des points numéroté affiché au livreur.
- **Prix** (affichés au client avant confirmation, les deux) :
  Standard = max(800 F, plafond au 50 F de 600 + 90 × km) ;
  Urgent = max(1 200 F, plafond au 50 F de Standard × 1,5).
  Plancher recalculé côté serveur à l'insertion (haversine × 1,25).
- **Client** : choix Standard/Urgent, statut de recherche vrai
  (« X livreur(s) sollicité(s) », vague ou liste ouverte), expiration 15 min
  inchangée, suivi GPS + ETA inchangés, code + photo de preuve inchangés.
- **Annulations** : règles existantes + matrice affichée dans le détail ;
  protocole destinataire absent affiché au livreur (appel, attente 5 min,
  2e appel, photo du lieu, retour via support/restitution).
- Acceptation **uniquement par RPC** `accept_delivery` (acceptation directe
  fermée en RLS et dans le trigger).

## Déploiement (ordre strict, même fenêtre)

Prérequis déjà déployés le 14 déc. : corrections audit, expiration 15 min,
validation avant paiement, validation IA.

1. **SQL** : appliquer `supabase/migration_dispatch_yango.sql` dans le SQL
   Editor Supabase (projet `qvnhtxsyyjlzgujxhwap`). Idempotente.
   Vérifier les 7 SELECT finaux de contrôle.
2. **App immédiatement après** : AI Studio → Code → Upload Zip
   `soutramotor-dispatch-2026-12-14.zip` (fichiers à la racine) → vérifier le
   diff → Save → Publish jusqu'à Ready → sync GitHub
   `charly99999/soutramotor` (Vercel met à jour www.soutramotor.com).
   ⚠️ Ne pas laisser de délai entre 1 et 2 : après la migration, les demandes
   en attente ne sont plus visibles par tous les livreurs de la ville
   (vagues), l'ancienne app ne sait pas afficher les offres.
3. **Vérifier en ligne** : www.soutramotor.com sert le nouveau bundle
   (chercher `accept_delivery` / `get_my_offers` dans le JS), puis test réel :
   un client crée une demande Standard et une Urgent, un livreur en ligne
   reçoit l'offre avec compte à rebours, refuse (gratuit, vague suivante),
   accepte ; vérifier le compteur « livreurs sollicités » côté client.

Aucune Edge Function nouvelle, aucun secret, aucun coût.

## Limites honnêtes

- Offres de 30 s, cron à la minute : l'avancement rapide des vagues repose
  sur les appels de l'app (polling offres 5 s livreur, statut 5 s client) ;
  le cron `soutramotor-dispatch` est un filet.
- Détour et distances estimés (haversine × 1,25), pas d'itinéraire routier
  serveur ; l'ETA affiché reste une estimation étiquetée comme telle.
- Après annulation d'une course acceptée, les livreurs déjà offerts ne
  reçoivent pas de nouvelle offre (unique demande+livreur) ; ils retrouvent
  l'accès par la liste ouverte.
- Son d'alerte navigateur : peut être bloqué avant la première interaction ;
  vibration + écran restent.
- Pas de supplément de pointe, pas de livreur favori, pas de fonds de
  garantie : non promis, non affichés.

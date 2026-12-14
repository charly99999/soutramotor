# AUDIT COMPLET SOUTRAMOTOR — 14 décembre 2026

Ordre de Marc : « parcourir tout l'application et toi même détecté tout ce qui va pas
et tout ce qui n'est pas normal. elle est en ligne donc il y aura des millions
d'utilisateurs ».
Méthode : lecture intégrale du code (src/ ~7 350 lignes, supabase/schema.sql,
migrations v4/sécurité/SasPay/Paystack, Edge Functions), tests locaux.
**Rien déployé, prod non modifiée.** L'expiration 15 min (demande Marc du jour)
est implémentée en parallèle par un autre agent, non auditée ici sauf interactions.

⚠️ **Limite honnête** : impossible de confirmer sans accès prod quelles migrations
sont réellement appliquées (`migration_securite.sql` se dit « préparée »,
`SASPAY_INTEGRATION.md` la dit non appliquée ; `migration_vie_privee.sql` attend
la décision de Marc). Plusieurs failles ci-dessous existent même si tout est appliqué.
Non testables sans prod : Realtime entre téléphones, GPS arrière-plan APK/PWA,
webhook SasPay réel, état des données (courses coincées, sessions pending accumulées).

**Verdict** : le parcours normal fonctionne (prix auto, acceptation atomique,
abonnement expiré bloquant, ETA honnête), mais l'app n'est **pas prête pour un
recrutement massif** tant que les CRITIQUES 1 à 5 ne sont pas corrigés : ce sont
des failles de sécurité/revenu exploitables par n'importe quel compte gratuit.

---

## 🔴 CRITIQUE

### 1. Code de confirmation lisible par les livreurs via l'API — sécurité du code = zéro
RLS filtre les lignes, pas les colonnes : `grant select` toutes colonnes
(schema.sql:155), le livreur abonné lit les demandes en attente de sa ville
(schema.sql:430). L'app ne demande pas `confirmation_code` (store.tsx:295),
mais un `GET /rest/v1/deliveries?select=confirmation_code` avec son token donne
le code de toutes les demandes en attente, avant même d'accepter. Idem
`tracking_token`, téléphone destinataire. Scénario : accepte, garde le colis,
saisit le code lu → « livrée ». La promesse landing « impossible de valider
sans lui » (LandingView.tsx:227) est fausse.
→ Table `delivery_secrets` ou revoke colonne + RPC réservée au client.

### 2. Pièces d'identité de tous les livreurs vérifiés lisibles par tout compte
`couriers_select using (verified or id=auth.uid() or is_admin())`
(schema.sql:349), toutes colonnes dont `id_card_url` en data URL ; l'app fait
`select('*')` sur les livreurs de la ville (store.tsx:530) → les CNI/permis des
collègues arrivent dans chaque navigateur. Un compte client gratuit énumère et
télécharge tout → usurpation d'identité. Inverse de « aucun livreur anonyme ».
→ Documents en table/bucket privé (propriétaire + admin), vue publique limitée,
colonnes explicites partout.

### 3. Abonnement gratuit / à vie — trois chemins
a) **Insertion trafiquée** : RLS insert subscriptions ne borne que propriétaire
+ statut (schema.sql:411), dates libres ; trigger protection = UPDATE seulement.
Insert `ends_at=2099`, puis 1 paiement, 1 promo ou 1 bonus → actif jusqu'en 2099
(webhook/extend prolongent depuis le ends_at futur).
b) **Parrainage anonyme** : `apply_referral_bonus` security definer, EXECUTE
PUBLIC jamais révoqué ; la garde de migration_securite laisse passer l'anon
(auth.uid() null comme service_role). Comptes filleuls jetables (pas de SMS) →
+7 jours à volonté, sans payer.
c) **Création livreur directe** : `couriers_insert` sans contrôle de rôle ni
d'insertion (verified=true, rating=5 possibles) ; un client se fabrique un
compte livreur « vérifié » sans photo/pièce/plaque, paie, accepte des courses.
→ Triggers BEFORE INSERT partout, revoke EXECUTE public/anon, bonus seulement
après paiement réel du filleul, création livreur via fonction serveur.

### 4. Paiement SasPay encaissé mais jamais activé (échelle)
Webhook : scan des **50 dernières sessions pending** seulement
(saspay-webhook:62,266), sessions échouées/abandonnées jamais nettoyées, chaque
clic « Payer » crée une session. Au-delà de 50 abandons récents, un paiement lent
sort de la fenêtre → 200 `unmatched`, SasPay ne réessaie pas, aucun écran admin
ne montre les paiements non rapprochés. Argent débité, abonnement jamais activé.
→ Réconciliation persistante avec retries + écran admin paiements + nettoyage
failed/expired. **Première chose à vérifier en prod : nombre de sessions pending.**

### 5. Badge « vérifié » mensonger
`verified=true` posé par le **paiement** (saspay-webhook:454, store.tsx:1313),
pas par un contrôle : l'admin ne peut même pas voir l'image de la pièce
(AdminHome.tsx:196, juste « fournie/non fournie »). Textes publics « Livreurs
vérifiés », « badge après contrôle des documents » (CourierHome.tsx:117,784) =
faux. Photo quelconque comme pièce + paiement = « vérifié ».
→ Découpler : verified par l'admin après visualisation, ou renommer « Abonné
actif » partout. **Décision Marc.**

### 6. Course acceptée coincée indéfiniment (même famille que la demande fantôme)
Client annule seulement en `en_attente` (DeliveryDetail.tsx:504) ; livreur
annule en `acceptee/recuperee`, plus rien en `en_route` ; aucun délai max par
statut ; un livreur peut accepter N courses simultanées (store.tsx:1031).
Livreur qui disparaît/téléphone mort → client bloqué, seule sortie = admin.
→ 1 course active max, délais serveur par statut, réassignation/annulation
client après délai, file admin « courses coincées ».

### 7. GPS arrêté dès que le livreur ouvre sa course + livreurs fantômes
Watch GPS créé dans CourierHome (CourierHome.tsx:218), arrêté au démontage
(MapView.tsx:171) ; ouvrir le détail remplace l'écran (App.tsx:153) → position
périmée en ~2 min, ETA disparaît, en usage normal. En plus : `setOnline`
optimiste sans vérifier le serveur (store.tsx:993), logout ne remet pas
offline (store.tsx:761), aucun heartbeat → « EN LIGNE » indéfiniment après
fermeture. « GPS partagé ✓ » affiché même si autorisation refusée
(MapView.tsx:156), erreurs watchPosition avalées.
→ GPS global au niveau app, heartbeat + expiration auto, offline à la
déconnexion, ne confirmer qu'après position réelle.

### 8. Annulation après récupération = colis perdu dans le système
Livreur annule en `recuperee` → RPC remet en `en_attente` prioritaire
(migration_v4.sql:559) comme si le colis était encore au retrait. Le 2e livreur
se déplace pour rien, le 1er détient le colis. Aucun état « à restituer ».
→ Interdire ou état restitution + alerte client/admin.
**Interaction expiration 15 min** : la relance ne réinitialise pas created_at →
demande relancée après 15 min immédiatement périmée/invisible. À coordonner :
`pending_since` redémarré à la relance.

### 9. Client et livreur assignés peuvent ne pas se voir / s'appeler
RLS profiles ne donne pas le profil client au livreur assigné (schema.sql:336)
→ « Client — », bouton appeler sans numéro. Inverse : livreur non vérifié
(invisible en RLS couriers, schema.sql:349) peut accepter → client sans nom/
plaque/téléphone/position, marqueur placé au point de retrait (impression
qu'il est déjà là). → Lecture minimale réciproque limitée à la course.

### 10. Suspension contournable
Webhook réactive `actif` sans regarder l'état (saspay-webhook:425) : suspendu
qui paie 2 000 F = réactivé. Suspension ne touche qu'une ligne d'abonnement,
`courier_can_accept` accepte n'importe quelle ligne active. → Drapeau suspension
sur couriers, vérifié partout y compris webhooks.

### 11. Aucun mot de passe oublié, aucune preuve du numéro
Pas d'OTP : on peut inscrire le numéro d'un autre (victime bloquée, faux livreur
avec son numéro). Mot de passe oublié : texte « contactez l'administration »
sans bouton ni numéro (LoginView.tsx:196), reset = dashboard manuel. Aucun
changement de mot de passe connecté. → Minimum : bouton WhatsApp support +
procédure ; à terme OTP. **Décision Marc (SMS = coût).**

### 12. Idempotence webhook : +60 jours pour 1 paiement, ou 30 jours perdus
Événement `received` (en cours parallèle) retraité → double activation ;
deux paiements parallèles lisent le même ends_at → 4 000 F, +30 jours.
→ Activation atomique SQL sous verrou, claim d'événement.

---

## 🟠 IMPORTANT

- **Retour paiement mensonger** : même URL succès/échec/abandon ; « Paiement
  reçu — activation en cours, ne repayez pas » + spinner éternel si refusé
  (CourierHome.tsx:799). → État neutre, expiration 90 s, bouton réessayer.
- **Double paiement non protégé** : pas de réutilisation de session, pas
  d'alerte paiement récent, remboursements ignorés par les webhooks.
- **« En ligne / dossier / vérifié » non exigés côté serveur** : acceptation =
  ville + abonnement seulement (schema.sql:459) ; gates UI contournables par
  API ; ville/plaque/photo modifiables après vérification sans perdre le badge ;
  livreur peut réécrire adresses/destinataire/statuts pendant la course
  (trigger ne fige que prix/code/client).
- **Prix manipulable à l'insertion** : plancher calculé sur coordonnées fournies
  par le client (départ=arrivée + libellés lointains = 800 F) ; `code_attempts`
  négatif insérable (brute-force code), `client_confirmed=true`, code de 1
  caractère, aucun plafond. → Guard d'insertion complet, idéalement prix serveur.
- **Adresse/point/prix désynchronisés** : ancien prix utilisable pendant
  recalcul, libellé modifié garde l'ancien point, géocodage échoué silencieux,
  changement de ville ne réinitialise rien, départ=destination accepté à 800 F,
  géocodage « Riviera »→« Riviera 2 » centre de quartier affiché avec coche
  verte. → Invalider prix à tout changement, bloquer envoi pendant calcul.
- **Double demande** : aucun idempotence ; réponse réseau perdue → réessai =
  2 demandes, 2 livreurs. → Clé d'idempotence unique serveur.
- **Confirmations optimistes fausses** : photo preuve, « client prévenu »,
  confirmation réception, note — affichés réussis même si serveur échoue
  (store.tsx:857,1135,1146 ; DeliveryDetail.tsx:123,490).
- **Verrouillage code = impasse** : 5 échecs → admin seulement ; code jamais
  transmis au destinataire (visible seulement chez l'expéditeur) ; tentatives
  parallèles peuvent dépasser 5 (pas de verrou de ligne, code 4 chiffres).
- **Temps réel fragile** : canal Realtime tombé jamais recréé (store.tsx:638),
  pas de polling secours courses actives, pas de bouton Actualiser, écran figé
  sans avertissement.
- **Double toucher statuts** : « récupéré »→« en route » sans garde ;
  erreurs d'avancement avalées ; boutons pouvant rester bloqués (pas de finally).
- **ETA/carte** : marqueur au retrait par défaut, position ancienne sans âge sur
  carte, ETA figé si livreur immobile, OSRM/Nominatim sans timeout (calcul prix
  bloqué indéfiniment), progression % inventée par statut (60 % en_route sans
  position).
- **Vie privée** : téléphones de tous les livreurs + GPS de tous les livreurs en
  ligne (toutes villes) lisibles par tout compte (schema.sql:336,371) —
  migration_vie_privee prête, à appliquer après test 2 téléphones. **Décision Marc.**
- **Suivi public éternel** : lien de suivi donne GPS + adresses pour toujours,
  même après livraison → suivre le livreur sur ses autres courses.
- **Auto-notation** : livreur crée demande comme client, s'auto-accepte,
  se clôture, 5 étoiles, répétable.
- **Profil livreur figé à vie** : plaque/ville/photo non modifiables, nom/
  téléphone du formulaire ignorés (store.tsx:953), client ne peut pas devenir
  livreur avec le même numéro (FAQ promet l'inverse).
- **Validation quasi nulle** : téléphone = 10 chiffres quelconques, mot de passe
  6 car. sans confirmation, plaque libre, photo 12 Mo sans compression (data URL
  en base, select('*') ville entière = lenteur + coût data), zone non réinitialisée
  au changement de ville.
- **Parrainage/promo** : code parrain erroné avalé en silence, sans seconde
  chance ; promo consommée pendant suspension, plafond d'usages contournable en
  concurrence, réponses distinctes = oracle de brute-force, codes courts.
- **Code mort dangereux** : Paystack + « J'ai payé » manuel encore présents
  (fonctions store + Edge Functions) alors que Marc a ordonné leur suppression ;
  si déployées avec secret valide, canal de paiement parallèle. → Supprimer.
- **Admin pas taillé échelle** : plafonds 1 000 lignes sans pagination/recherche,
  revenus faux (validated×2000, renouvellements comptés 1 fois, extensions
  gratuites comptées encaissées), pas d'onglet paiements SasPay, pas de
  dé-suspension claire, double-clic Valider = +60 j, erreurs avalées, code
  confirmation en clair dans la liste, clôture « livrée » possible sans livreur.
- **Landing/textes au-delà du réel** : « partout en Côte d'Ivoire » vs 6 villes
  sélectionnables ; « livreurs en ligne de ton secteur » vs ville entière non
  filtrée en ligne ; photo preuve présentée systématique (optionnelle) ; « suivi
  minute par minute » sans condition GPS ; notifications décoratives (toggle
  localStorage lu par rien, ClientProfile.tsx:649) ; demandes entreprise jamais
  chargées côté client (suivi toujours vide, promesse priorité sans mécanisme) ;
  « le code déclenche son paiement » faux ; pas de CGU/confidentialité/support
  alors que pièces d'identité collectées.
- **Spam sans bornes** : aucune limite longueur/rate-limit, support/entreprise
  insérables en masse avec status résolu, comptes en masse sans SMS.
- **Limites de chargement** : 300 livraisons client/livreur, 200 livreurs/ville,
  sans pagination → course active ancienne introuvable.

## 🟡 MINEUR
- Bannière « nouvel APK » en boucle : APP_VERSION 1.0.0 vs APK 1.2 → **corrigé
  localement** (voir ci-dessous).
- Domaines mélangés ai.studio vs www.soutramotor.com (parrainage, APK, retours
  paiement) → partiellement corrigé localement.
- og:image WebP (aperçu WhatsApp souvent cassé), pas de canonical/og:locale,
  zoom bloqué, theme-color noir vs orange.
- InstallApp : état installed figé, annuler partage = copie silencieuse, aide
  iPad absente, mascotte WebP hors précache PWA.
- Carte : droite au lieu d'itinéraire, recentrage forcé, tuiles KO sans message,
  suivi public erreur = écran remplacé sans Réessayer.
- Gains livreur = prix des courses terminées, paiement non constaté → renommer
  « montant des courses terminées ».
- Signalement livreur renvoie vers « Profil → Assistance » inexistant côté livreur.
- Tutoiement/vouvoiement mélangés, apostrophes, textes périmés (« l'admin
  validera très vite » depuis activation auto).
- Erreurs réseau confondues (mauvais mot de passe vs réseau), splash session
  sans timeout/réessai, boutons busy sans finally.
- Énumération de comptes (409 explicite), return_url https arbitraire,
  reçu de paiement impossible (email synthétique), historique 300 sans mention.

## ✅ Sain, à garder
Prix auto conforme et testé localement (0-2,2 km→800 F, 5 km→1 050 F,
10 km→1 500 F) ; acceptation atomique ; abonnement expiré bloquant app+RLS cas
nominal ; ETA masqué si position périmée ; RLS partout, anon sans accès tables
(sauf RPC parrainage) ; montant SasPay fixé serveur, signature webhook +
anti-rejeu ; inscription livreur incomplète reprenable ; aucun bouton mort
(105 vérifiés), états vides présents ; clôture admin avec motif+vérification.

## Corrections déjà faites dans le code local (non déployées)
1. `src/lib/version.ts` : APP_VERSION 1.0.0 → **1.2** (aligné version.json/APK,
   fin de la bannière de mise à jour en boucle).
2. `src/components/InstallApp.tsx` : APK_URL → www.soutramotor.com.
3. `supabase/functions/saspay-create-checkout/index.ts` : DEFAULT_RETURN_URL →
   www.soutramotor.com (à redéployer côté Edge Function).
Tests locaux : formule prix vérifiée par script ; `npx tsc --noEmit` OK après
corrections. Le reste exige migrations SQL + redéploiement = feu vert Marc,
et plusieurs fichiers sont en cours d'édition par l'agent expiration.

## Décisions demandées à Marc
1. Badge « vérifié » : vrai contrôle admin des pièces (plus lent) ou renommer
   « Abonné actif » ? (critique 5)
2. Appliquer migration_vie_privee (téléphones/GPS livreurs) après test ? 
3. Mot de passe oublié / OTP SMS : coût SMS accepté ou support WhatsApp d'abord ?
4. Délais courses coincées : ex. acceptée non récupérée 30 min → relance ?
   1 seule course active par livreur ?
5. Landing « partout en Côte d'Ivoire » : ajouter les villes ou corriger le texte ?
6. Priorité de correction proposée : critiques 1+2 (code + pièces) → 3
   (abonnement gratuit) → 4 (paiements perdus) → 6+7 (coincées + GPS) → reste.

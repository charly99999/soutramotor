# SOUTRAMOTOR — Audit complet n°2 (14 décembre 2026, après corrections du jour)

Demandé par Marc à 15h00 : « fait l'audit de l'application complet pour voir
s'il y a pas d'autres problème ». Audit seulement : **rien n'a été corrigé ni
déployé**. Parcours relus comme un vrai utilisateur qui ne maîtrise pas, et
comme un attaquant. Quatre volets : interface/UX, base de données/SQL,
Edge Functions/paiement/IA, logique métier/dispatch/prix/ETA.

## Verdict honnête

**PAS PRÊT pour le recrutement massif.**

La sécurité « argent » est solide : aucun abonnement gratuit trouvé, paiement
SasPay idempotent, validation avant paiement, colonnes sensibles illisibles.
Mais le parcours réel est cassé à plusieurs endroits que les tests isolés
n'ont pas vus, parce qu'ils ne testaient pas les contrats entre l'app et la
base : **un livreur ne peut pas passer en ligne côté serveur, le code de
confirmation ne peut jamais être saisi correctement, la restitution et le
déverrouillage du code échouent systématiquement, et l'écran peut planter
juste après l'inscription livreur.** Tant que le parcours complet n'est pas
prouvé de bout en bout (inscription → IA → paiement → en ligne → commande →
offre → livraison avec code), recruter en masse produirait des livreurs
bloqués et des clients sans réponse.

## Méthode et preuves

- Lecture complète : `src/` (vues, store, lib), `supabase/*.sql` (12 fichiers
  de la chaîne canonique), `supabase/functions/` (4 fonctions).
- Simulation PGlite : chaîne SQL complète appliquée **2 fois sur base vide,
  12/12 OK aux deux passages** ; 37 tests d'attaque/comportement ; 5
  réapplications de migrations hors ordre.
- `node scripts/test-dispatch.mjs` : **19/19 OK**. `tsc --noEmit` : OK.
  Aucun test n'existe pour les contrats app↔SQL : c'est exactement là que
  sont les défauts critiques ci-dessous.
- Limites : la base de production n'a pas été interrogée dans cet audit.
  Deux écarts prod/dépôt connus : `a_restituer` a été ajouté à la main en
  production le 14/12 à 14h15 (absent du dépôt, voir C3) et le secret
  `GEMINI_MODEL=gemini-3.5-flash-lite` posé en production masque le défaut
  du code (voir C5).

---

## 🔴 CRITIQUE — casse le parcours ou l'argent

### C1. Aucun livreur ne peut passer « en ligne » côté serveur
L'app fait un UPDATE direct `online=true` (`src/store.tsx:1839-1847`), mais le
trigger `protect_courier_columns` gèle la colonne en écriture directe
(`supabase/migration_piece_recto_verso.sql:94`). La RPC prévue
`courier_set_online` (`supabase/migration_corrections_2026-12-14.sql:596`)
n'est appelée **nulle part** dans `src/` (0 occurrence vérifiée). L'écran
affiche « en ligne », le serveur reste `online=false`, `courier_can_accept`
est faux : aucune offre, aucune acceptation. Symétriquement, hors-ligne et
déconnexion ne coupent pas le `online` serveur. Prouvé en simulation :
UPDATE de l'app → `online=false` ; la RPC, elle, répond `ok`.

### C2. Code de confirmation : 4 chiffres côté app, 6 côté serveur
L'app génère un code à 4 chiffres (`src/store.tsx:49-51`), l'annonce « à
4 chiffres » (`src/views/ClientHome.tsx:660,1099`) et tronque la saisie
livreur à 4 (`src/views/DeliveryDetail.tsx:1182,1204`). Le garde serveur
remplace tout code non conforme à `^[0-9]{6}$` par un code à 6 chiffres
(`supabase/migration_dispatch_yango.sql:736`) et `complete_delivery` compare
en exact. Chaque saisie du livreur est donc refusée, verrouillage après
5 essais — et le déverrouillage client est lui-même cassé (C3). Pire : si la
récupération du code échoue, le client voit le code local à 4 chiffres,
différent du code serveur (`src/store.tsx:1489-1490`). Un client trafiqué
peut en outre imposer `000000`, conservé tel quel (simulation).

### C3. Restitution, déverrouillage, suspension : signatures RPC incompatibles + `a_restituer` hors chaîne
- Restitution : l'app envoie `{p_delivery_id, p_reason}`
  (`src/store.tsx:1305`, `src/views/DeliveryDetail.tsx:501`), le SQL
  n'accepte que `(p_delivery_id)` (`migration_corrections_2026-12-14.sql:1182`)
  → erreur systématique, motif sans colonne (`restitution_reason` lu en
  `src/store.tsx:122,326`, absent du schéma).
- Déverrouillage : l'app envoie `p_delivery_id` (`src/store.tsx:1552`), le SQL
  attend `p_delivery` (`migration_corrections_2026-12-14.sql:1301`) → impossible.
- Suspension (repli store) : `p_courier_id` vs `p_courier`
  (`src/store.tsx:2180` vs `migration_corrections_2026-12-14.sql:488`) ; le
  chemin admin principal est correct.
- `a_restituer` n'existe dans **aucune migration** : l'enum ne contient que
  6 valeurs (`supabase/schema.sql:41-42`), aucun `ALTER TYPE` dans le dépôt.
  En production il a été ajouté à la main le 14/12 (c'est le bandeau rouge de
  Mario) ; un redéploiement depuis le dépôt recasserait chaque chargement.
  Et même en production, aucun SQL ne pose ce statut : la restitution n'est
  qu'un horodatage, la bannière UI ne s'affiche jamais, la file admin
  « coincées » ne charge pas ce statut (`src/views/AdminHome.tsx:694-696`),
  la clôture manuelle le refuse (`src/store.tsx:2307`) : **aucune fin de
  parcours restitution dans l'app**.

### C4. Crash probable juste après la création du dossier livreur
`src/views/CourierHome.tsx:699` retourne `<CourierRegister />` si
`currentCourier` est absent, puis un `useEffect` est déclaré après ce retour
conditionnel (`:721`). Quand le dossier est créé et que `currentCourier`
apparaît dans le même composant monté, React voit un hook supplémentaire :
écran blanc, sans error boundary (`src/main.tsx`), précisément au moment où
le livreur attend la validation IA.

### C5. Modèle Gemini par défaut = `gemini-2.5-flash`, fermé aux nouveaux projets
`supabase/functions/verify-courier-documents/index.ts:239`
(`Deno.env.get('GEMINI_MODEL') ?? 'gemini-2.5-flash'`), commentaire `:24`,
`VALIDATION_IA_DEPLOIEMENT.md:46`. La production est sauvée par le secret
`GEMINI_MODEL=gemini-3.5-flash-lite` posé le 14/12, mais tout redéploiement
sans ce secret, ou nouveau projet, retombe sur le 404 vécu avec Mario :
l'IA ne valide jamais et chaque échec consomme un des 5 essais/24 h.
Le défaut du code doit être `gemini-3.5-flash-lite`.

### C6. Un dossier refusé par Marc peut être revalidé par l'IA sans changement
`verify-courier-documents/index.ts:176-184` ne bloque que `suspended` et
`verified` ; ni le statut `refuse` ni `verification_refused_at` ne sont
contrôlés, et `ai_record_verification`
(`supabase/migration_validation_ia.sql:93-148`) annule le refus en décision
`valide`. Le livreur relance jusqu'à 5 fois/24 h sur le même dossier
(modèle stochastique) jusqu'au tirage favorable. Même famille : dossier
modifié pendant l'appel Gemini → décision prise sur l'ancien dossier
appliquée au nouveau, aucun hash revérifié.

### C7. Anti-abus IA contournable ; erreurs IA qui brûlent les essais
Compteur lu puis enregistrement plus loin, sans réservation atomique
(`index.ts:189-195`) : 100 requêtes simultanées passent toutes. Multi-comptes
= 5 essais par compte, `register-user` sans frein. Si la RPC compteur échoue,
illimité. `askGemini` sans timeout (`index.ts:100-130`) : un Gemini lent tue
la fonction sans repli enregistré, alors que l'app affiche « transmis à
l'administration ». 429/500/404 comptés dans les 5 essais ; l'auto-retry
(3 tentatives) brûle 3 essais en ~20 s sur une panne quota. La réponse IA
peut aussi annoncer « validé » alors que la base n'a rien validé (retour RPC
non lu, `index.ts:249-268`). Injection de prompt possible via le nom du
compte et le texte des images (`index.ts:75-98`) : le nom lu n'est jamais
comparé en code, aucune détection de pièce réutilisée entre comptes.

### C8. Double paiement SasPay et paiement encaissé non activé
- Deux onglets/appareils simultanés créent deux sessions payables : contrôles
  en lecture, aucun verrou ni unicité par livreur
  (`saspay-create-checkout/index.ts:145-209`). Deux paiements = +60 jours,
  aucun remboursement. Session orpheline si l'insert échoue après création.
- Le contrat checkout↔app est désynchronisé : l'app attend
  `payload.status='recent_payment'` (`src/store.tsx:2128-2144`), la fonction
  répond HTTP 409 `{error, code}` → l'app affiche « paiement momentanément
  indisponible, réessayez » au lieu de « ne paie pas une deuxième fois » :
  exactement ce qui pousse au double paiement.
- Session non retrouvée au webhook → `unmatched` + réponse 200
  (`saspay-webhook/index.ts:391-402`) : SasPay ne réessaiera pas. Si la
  réconciliation échoue transitoirement (API lente, statut pas encore
  visible), argent pris, abonnement jamais activé, et la RPC admin de
  rattrapage est un stub qui n'active rien
  (`migration_corrections_2026-12-14.sql:2095`).
- Réconciliation en O(N) à chaque événement : centaines de sessions pending
  = webhook trop lent, activation retardée. Validation trop rigide
  (`currency==='XOF'`, casse exacte) : variante SasPay = paiement ignoré en 200.

### C9. GPS « en direct » fabriqué à partir d'une position périmée
Le heartbeat renvoie toutes les 30 s le dernier fix connu avec
`updated_at=now`, sans contrôle d'âge (`src/store.tsx:1106-1110,1043-1045`),
et une erreur GPS ne l'efface pas. Une position vieille de plusieurs heures
reste « fraîche » : ETA calculé depuis des coordonnées mortes, tri des
vagues faussé, « GPS partagé ✓ » affiché à tort
(`src/views/CourierHome.tsx:756-759`). En base, `updated_at` fourni par le
client sans borne : un futur rend la position fraîche indéfiniment.

### C10. Prix affiché ≠ prix stocké quand la route est « droite »
L'app prix sur la distance OSRM, le serveur impose un plancher haversine
×1,25 et stocke `greatest(prix_app, plancher)`
(`supabase/migration_dispatch_yango.sql:710`). Facteur routier réel < 1,25 →
le prix final dépasse le devis : haversine 10 km, route 11 km → affiché
1 600 F, stocké 1 750 F (urgent 2 400 → 2 650). L'écran client garde
l'ancien prix jusqu'au refresh (`src/store.tsx:1496`).

### C11. Notation client impossible
`ratings_insert_guard` n'est pas `security definer` et fait `select *` sur
`deliveries` (`migration_corrections_2026-12-14.sql:1670-1678`) : les
colonnes révoquées rendent ce SELECT interdit. Simulation : `permission
denied` sur un insert de note légitime. Les moyennes ne bougeront jamais.

### C12. Relance après expiration : le destinataire devient le client
Le contact n'est chargé que si un livreur est assigné
(`src/views/DeliveryDetail.tsx:154`) ; la relance fait
`recipientPhone || delivery.clientPhone` (`:785`) avec `recipientPhone=null`
→ la nouvelle demande appelle l'expéditeur comme destinataire, le vrai
destinataire ne reçoit ni appel ni code.

### C13. Le client peut clôturer avant la récupération du colis
« Confirmer la réception » affiché dès `acceptee`
(`src/views/DeliveryDetail.tsx:864-875`), `client_confirm_delivery` accepte
ce statut (`supabase/schema.sql:246`, jamais redéfinie) : course « livrée »,
notation ouverte, colis jamais bougé.

### C14. E-mail de récupération qui peut casser la connexion par téléphone
`setRecoveryEmail` change l'e-mail Auth (`src/store.tsx:1350-1359`) alors que
la connexion reconstruit l'e-mail synthétique `phone…@soutramotor.app`
(`src/lib/supabase.ts:75-79`). Après confirmation et déconnexion : « numéro
ou mot de passe incorrect » avec le bon mot de passe.

### C15. Dossier à renvoyer / IA bloquée : impasses sans bouton
- IA `a_renvoyer` (verso flou) : l'app renvoie vers le profil
  (`src/views/CourierHome.tsx:840-848`), mais le profil ne permet de changer
  que plaque/ville/zone/photo (`:1813-1845`) : aucun champ recto/verso.
- Auto-vérification seulement si `en_attente` **et** jamais vérifié
  (`:715-720`) : une première tentative technique qui pose une date bloque
  tout nouvel essai, bandeau « en cours » indéfini, paiement bloqué.
- Repli d'enregistrement du dossier sans verso (`src/store.tsx:1745-1762`)
  mais cache local « complet » et IA lancée sur dossier incomplet.
- « Devenir livreur avec le même compte » promis
  (`src/views/ClientProfile.tsx:1155-1168`) mais le store traduit
  `not_courier` en « contacte le support » (`src/store.tsx:1740`).

### C16. Géocodage qui ignore la ville ; aucune distance maximale
Le dictionnaire d'Abidjan prime sans regarder la ville choisie
(`src/lib/geo.ts:183-186`) : Bouaké + « Angré » = coordonnées d'Abidjan
dispatchées aux livreurs de Bouaké. Aucune cohérence ville↔coordonnées,
aucune distance max : une course inter-villes part aux livreurs de la ville
déclarée et expire sans réponse.

---

## 🟠 MAJEUR

### Interface / parcours
- **Admin identité sans photo** : validation exige recto+verso mais pas la
  photo (`src/views/AdminHome.tsx:478-486`), confirmation affirmant le
  contraire. Admin pas « identité seulement » : code révélable (et cassé,
  voir ci-dessous), clôture manuelle « livrée », réconciliation paiement,
  promos. Ancien statut « en attente de validation manuelle » encore affiché
  sans action possible (`AdminHome.tsx:314-317,586-588`,
  `CourierHome.tsx:878-882`).
- **En ligne sans badge ni abonnement** : `toggleOnline`/`setOnline` ne
  vérifient ni `verified` ni abonnement (`CourierHome.tsx:763-777`,
  `store.tsx:1804-1848`) : le livreur croit travailler, aucune demande.
- **Offre acceptable à l'aveugle** : détails non chargés, carte dit « tu peux
  déjà accepter » avec chrono 30 s (`CourierHome.tsx:443-447`).
- **Deux formulaires Sécurité contradictoires** sur le même écran client,
  l'un change le mot de passe sans mot de passe actuel
  (`src/components/ui.tsx:145-180` vs `ClientProfile.tsx:948-970`).
- **Perte du formulaire** au changement d'onglet/mode (`ClientHome.tsx:84-107`) ;
  adresse et marqueur GPS peuvent diverger silencieusement
  (`ClientHome.tsx:456-475`) ; GPS demandé à l'ouverture sans explication.
- **Admin** : recherches « par téléphone » qui ne cherchent pas le téléphone
  (`AdminHome.tsx:382-390,704-706`) ; destinataire affiché `undefined`
  (`recipient_phone` jamais sélectionné, `:667-669,856`) ; révélation du code
  par SELECT direct refusé même à l'admin (`:749-761`, la bonne RPC
  `get_my_confirmation_code` n'est pas utilisée) ; gains livreur calculés sur
  100 courses présentés comme totaux (`store.tsx:839-842`,
  `CourierHome.tsx:671-695`).
- **Réseau lent/hors ligne** : écrans qui pendent sans timeout ni bouton
  réessayer (`store.tsx:704-720,1137-1144`) ; erreurs serveur brutes en
  anglais montrées à l'utilisateur (`store.tsx:1262-1270,2215-2217`).
- **Landing/FAQ plus fortes que le réel** : « inscris-toi en 2 minutes…
  active ton abonnement » alors que paiement bloqué avant badge
  (`LandingView.tsx:180-181`) ; « suivi en temps réel », preuve photo non
  demandable, « toute la Côte d'Ivoire » vs 6 villes.
- **Inscription livreur** : nom/téléphone modifiables mais jamais envoyés
  (`CourierHome.tsx:124-135`, `store.tsx:1725-1730`) : l'IA compare avec
  l'ancien nom. Simple ouverture du profil peut simuler un changement
  d'identité et retirer le badge (`CourierHome.tsx:1650-1664`).

### Base de données / SQL
- **Réapplication de migration hors ordre = régressions silencieuses**
  (mesuré en simulation) : `schema.sql` après la chaîne rouvre le code et le
  téléphone en lecture et l'acceptation directe ; `migration_v4` rouvre le
  parrainage sans paiement ; `corrections` après dispatch recrée l'index
  1-course et désassignerait la 2ᵉ course active en production ;
  `validation_avant_paiement` après `sans_validation_manuelle` **rouvre
  l'activation manuelle admin** ; `validation_ia` après `piece_recto_verso`
  fait que changer le verso ne réinitialise plus le badge. Aucun manifeste
  d'ordre, chaque fichier se dit « idempotente ».
- **Promo brute-force illimité** : aucun rate-limit (200 essais simulés,
  aucun blocage), `max_uses` nullable, expiration non obligatoire.
  Parrainage : bonus seulement après paiement réel (sain), mais farming par
  second compte possible ; `referral_code` lisible par tout authentifié.
- **Suspension pendant course** : le livreur termine normalement, garde ses
  offres, ni client alerté ni restitution forcée ; les jours payés continuent
  de s'écouler pendant la suspension malgré les commentaires « jours
  conservés ». Expiration d'abonnement pendant course : finir reste possible
  (bien), offres déjà reçues restent affichées puis acceptation échoue.
- **Boucle de courses coincées** : libération à 30 min redémarre
  `pending_since` → acceptation fantôme → libération → attente indéfinie sans
  expiration ; `priority` ignorée par le tri du dispatch ; annulation client
  d'une course coincée pénalise le compteur du livreur, sans bouton UI.
- **Fonctions globales déclenchables par tout authentifié** sans throttle
  (`dispatch_pending_deliveries` etc.), déclenchées avant contrôle
  d'autorisation : vecteur de coût/DoS. Offres simultanées illimitées au même
  livreur ; avancement des vagues dépendant des pollings/cron minute (trou
  ~60 s entre vagues possible). Refus ≠ remplacement immédiat contrairement
  au texte affiché ; « prioritaire/urgent » faux dans l'ordre de traitement.
- **Vie privée avant acceptation** : livreur offert lit nom du destinataire,
  coordonnées exactes, description, prix en direct (téléphone et code restent
  protégés). Le store charge toutes les demandes en attente de la ville et
  les positions des collègues sur le téléphone.
- **Replis pré-migration dangereux** : si `accept_delivery` absente,
  acceptation directe sans vagues/urgent solo/éligibilité
  (`store.tsx:1885-1903`) ; si `speed` absente, urgent livré en standard au
  prix urgent.

### Edge Functions / paiement / IA
- **`register-user` public sans frein** : création massive, squat du numéro
  d'autrui (aucun OTP), énumération des numéros, mot de passe min. 6,
  incohérence `00225…` app vs fonction, rollbacks avalés (compte Auth
  orphelin sans profil, bloqué), `recovery_email` sans preuve et jamais
  envoyé par l'app.
- **Aucun `config.toml`** : verify JWT non épinglé. Un redéploiement par
  défaut du webhook → SasPay reçoit 401, plus aucune activation, en silence.
  CORS `*` sur les 3 fonctions navigateur ; pas de limite de taille de corps
  avant vérification de signature ; journal webhook avec payload complet sans
  purge ; remboursements ignorés sans désactivation.
- **Session pending réutilisée sans recheck** (URL expirée/payée renvoyée
  30 min) ; `checkout_url` non validée avant redirection ; erreurs de
  requêtes garde anti-double-paiement ignorées (échec = garde sautée).

### Logique métier
- **ETA faux en multi-courses** (arrêt intermédiaire ignoré, sous-estimation
  jusqu'au détour autorisé) et sur l'offre (trajet jusqu'au retrait non
  compté : le livreur décide en 30 s sur une durée incomplète).
- **Détour optimiste** : 25 km/h sans coefficient de pointe, aucun temps
  d'arrêt, retard au retrait non critère, compteur reparti à zéro à la
  2ᵉ acceptation, sans GPS départ supposé au retrait de la course active.
- **Seuils « même point » incohérents** : app 50 m, serveur 200 m → prix
  affiché puis envoi refusé « connexion ». Livreur sans GPS frais offert en
  vague 1 et pouvant accepter sans position réelle.

---

## 🟡 MINEUR (sélection)

- Colonnes fantômes lues en optionnel (`stuck_since`, `restitution_at`,
  `needs_restitution`) toujours `undefined` ; `saspay_sessions.id`
  correctement traité en `session_id` (corrigé). Toutes les colonnes
  explicitement sélectionnées existent dans le schéma final.
- Enum `mtn_money` côté app absent de l'enum SQL (affichage seul) ; `speed`
  sans CHECK ; promo > 366 jours créable mais irremboursable.
- Fichiers hors chaîne à la racine (`migration_plancher_prix.sql`,
  `migration_vie_privee.sql`, annulation fantôme) : danger si appliqués.
- Écritures app silencieusement mortes (insert `subscriptions` à
  l'inscription, erreur avalée) ; changement d'identité en UPDATE direct ne
  gèle pas l'abonnement.
- Suivi public restitution faux (retombe à « recherche d'un livreur »),
  point 0,0 si coordonnées absentes ; notifications doublées ; âge GPS
  minimum « il y a 1 min » même à 5 s ; code encore affiché après livraison.
- Deux onglets « Courses » dont un est Gains, « Stats » en anglais ; carte
  qui se recentre toute seule ; preuve photo non compressée jusqu'à 8 Mo en
  3G ; avancement livreur en un toucher sans retour arrière.
- Prix 2 000 F dupliqué en dur (checkout, webhook, RPC, app) ; documents
  livreur acceptés jusqu'à 12 M caractères sans contrôle de type ; envoi
  photo + CNI recto/verso à Google sans mention côté livreur.

---

## ✅ Vérifié sain

- **Aucun abonnement gratuit** : écritures directes refusées, activation
  réservée au service_role SasPay (même l'admin refusé), promo usage
  unique/plafond en concurrence, parrainage conditionné au paiement réel,
  idempotence par référence (rejeu = aucun jour doublé), claim d'événement
  atomique, signature webhook HMAC correcte, montant/devise vérifiés,
  validation avant paiement, retour navigateur jamais cru.
- **Validation IA sans bouton** : aucun « Lancer/Relancer » dans l'interface ;
  déclenchement à l'envoi et à l'ouverture, relances bornées. Seuils prudents
  (visage ≥ 85, nom exact, CNI/permis, verso cohérent) — sous réserve C6/C7.
- **RLS** sur les 19 tables, aucun grant anon, colonnes sensibles illisibles
  en direct, `is_admin` non auto-attribuable, suivi public par jeton expirant.
- **Dispatch** : pas de double prise (verrous), urgent solo des deux sens,
  max 2, refus/expiration gratuits, expiration 15 min, prix plancher serveur,
  formules prix identiques app/SQL (hors C10), 19/19 tests logique.
- Aucun `select('*')` dans l'app ; gardes anti-double-clic dans le store ;
  états vides explicites ; messages GPS refusé honnêtes (sous réserve C9).

## Priorité de correction suggérée (décision Marc)

1. **Parcours livreur** : brancher `courier_set_online` (C1), aligner le code
   à 6 chiffres partout + signatures RPC restitution/déverrouillage (C2/C3),
   corriger le crash hooks (C4), modèle Gemini par défaut (C5).
2. **Restitution complète** : statut dans la chaîne SQL + transitions + fin
   de parcours admin/livreur (C3).
3. **Argent** : verrou anti-double-session, contrat checkout↔app, webhook
   500 si échec transitoire, rattrapage admin réel (C8).
4. **Confiance** : refus admin non contournable par l'IA (C6), GPS périmé
   honnête (C9), prix affiché = prix stocké (C10), notation (C11),
   relance destinataire (C12), confirmation avant récupération (C13),
   e-mail de récupération (C14), impasses dossier (C15).
5. **Verrouillage** : ordre des migrations protégé, `config.toml` verify JWT,
   tests de contrat app↔SQL dans la suite (le trou qui a laissé passer
   C1–C3), puis **test réel de bout en bout avec Marc** avant recrutement.

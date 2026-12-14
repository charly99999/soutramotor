# AUDIT DE FIABILITÉ SOUTRAMOTOR — 2026-12-02

Audit complet réalisé le 2026-12-02 au soir, sur ordre de Marc (« feu vert pour faire ce qu'il y a à faire »), avant le lancement public. Base auditée : le code source de la **v10** en ligne (`~/workspace/soutramotor/`), relu intégralement — application cliente (`src/`, ~5 900 lignes), 5 fonctions Supabase Edge (`supabase/functions/`), et les 5 fichiers SQL (schéma + migrations).

**Limite honnête de cet audit :** c'est une lecture de code. Elle prouve ce que le code fait ; elle ne prouve pas quelles migrations ont été réellement exécutées dans le projet Supabase de production, ni l'état réellement déployé des fonctions et des secrets. Les points marqués « à vérifier en production » doivent être confirmés dans le tableau de bord Supabase.

**Échelle de gravité :** CRITIQUE = peut coûter de l'argent ou casser le service en production · MOYEN = dysfonctionnement réel ou risque conditionnel sérieux · FAIBLE = défaut limité, cosmétique ou fenêtre d'exploitation étroite.

---

## Verdict général

Les fondations sont **saines** : RLS activée et policies présentes sur les **15 tables**, aucun secret dans le code client, tarif d'abonnement de **2 000 F cohérent partout** dans le code actif, signatures de webhooks vérifiées sur le corps brut en comparaison constante des deux côtés (SasPay et Paystack), activation d'abonnement **jamais** déclenchée par le navigateur, acceptation d'une course **réellement atomique**, code de confirmation **vérifié côté serveur par RPC** et jamais transmis au livreur. La classe de bug du 2026-12-02 (lecture d'une réponse d'API au mauvais niveau d'enveloppe) n'a été retrouvée **nulle part ailleurs**.

Il reste **1 problème CRITIQUE** (le prix d'une livraison n'est jamais revérifié côté serveur), une série de problèmes MOYENS connus et bornés (robustesse d'affichage, réconciliation SasPay, fonctions Paystack encore vivantes), et des FAIBLES. Aucun des problèmes MOYENS/FAIBLES n'a été « corrigé » en silence : conformément à la consigne, seuls les micro-défauts de texte évidents ont été corrigés (partie B, §11). Le reste est rapporté ici pour décision.

---

## 1. Inscription / connexion (client + livreur)

**Fonctionnement constaté.** Authentification par téléphone + mot de passe ; e-mail synthétique `phone{numéro}@soutramotor.app` (`src/lib/supabase.ts:62-80`, normalisation +225 exigeant 10 chiffres) ; session persistée avec renouvellement automatique (`src/lib/supabase.ts:28-36`). Inscription via la fonction `register-user` : rôle validé par liste blanche `client|courier` — **aucune auto-attribution admin possible** (`supabase/functions/register-user/index.ts:60-67`) ; téléphone validé et normalisé (`:45-53`) ; suppression du compte Auth en cas d'échec de création du profil (`:105-109`). Le rôle effectif vient toujours du profil en base, `is_admin` prioritaire (`src/store.tsx:126-132`). Un livreur sans plaque est dirigé vers la complétion de profil (`src/store.tsx:476-479`).

**Problèmes :**
- **MOYEN — `register-user` ne vérifie pas l'insertion de la ligne `couriers`.** `supabase/functions/register-user/index.ts:114-118` : l'insert est attendu sans lire son `error`, sans retour arrière, et la fonction répond succès. Si cet insert échoue, le livreur existe mais sans ligne `couriers` : `saspay-create-checkout` le rejettera définitivement en 403 « Compte livreur introuvable » et l'inscription n'aura rien signalé. *Correction recommandée (non appliquée, logique serveur) : déstructurer `error`, supprimer l'utilisateur et répondre 500 comme pour l'insert profil.*
- **MOYEN — `signIn`/`signUp` sans filet.** `src/views/LoginView.tsx:22-32` pose `busy` sans `try/finally`, et `signIn`/`signUp` (`src/store.tsx:636-676`) n'ont pas de `try/catch` : une exception réseau laisse le bouton bloqué sur « Patientez… » sans message, jusqu'au rechargement.
- **FAIBLE — `register-user` est public sans frein** : pas de limite de débit ni de captcha dans la fonction ; la réponse distincte « Un compte existe déjà avec ce numéro » (409) permet de tester l'existence d'un numéro. Mot de passe minimum 6 caractères (`:54-56`) alors que la documentation interne recommande 8 ; le `catch` final ne journalise pas l'erreur (`:121-123`).
- **FAIBLE — Expiration de session peu traitée en cours d'usage** : seul `createDelivery` signale explicitement « Session expirée » (`src/store.tsx:707-708`) ; les autres actions échouent silencieusement. Aucun flux de réinitialisation de mot de passe (renvoi vers l'admin, `src/views/LoginView.tsx:179-183`) — acceptable en v1, à connaître.

## 2. Création de commande classique ET demande express

**Fonctionnement constaté.** Les deux formulaires (`src/views/ClientHome.tsx` : express `:122-411`, détaillé `:424-825`) aboutissent au même `createDelivery` (`src/store.tsx:706-747`) qui insère la demande en `en_attente`, sans livreur, avec code de confirmation et jeton de suivi public. GPS automatique au montage + bouton « Me localiser » ; géocodage par dictionnaire d'Abidjan puis Nominatim. **Prix affiché avant envoi dans les deux parcours**, calculé sur la distance routière OSRM (repli vol d'oiseau × 1,35). Boutons gardés contre le double envoi.

**Problèmes :**
- **🔴 CRITIQUE — Le prix d'une livraison n'est jamais revérifié côté serveur.** La formule `prix = plafond au 50 F de (600 + 90 × km), minimum 800 F` n'existe que dans le navigateur (`src/lib/geo.ts:222-225`), et `createDelivery` insère `price: input.price` tel quel (`src/store.tsx:726`). En base, la seule contrainte est `price >= 0` (`supabase/schema.sql:116`) et la policy d'insertion ne borne pas le prix (`schema.sql:465-468`). Un client modifié — ou un simple appel direct à l'API Supabase avec sa propre session — peut donc publier une livraison à **0 F ou 1 F**, ou à un prix arbitraire. Le trigger `protect_delivery_columns` fige le prix *après* création mais ne le valide pas *à* la création. Même famille : le code de confirmation est généré dans le navigateur par `Math.random()` (espace de 9 000 valeurs, `src/store.tsx:34-36,710,729`), et plusieurs colonnes secondaires (`client_confirmed`, `closed_by_admin`, `code_attempts`) ne sont pas bornées à l'insertion. *Correction recommandée (architecturale, non appliquée) : recalculer/valider le prix côté serveur (RPC de création ou trigger BEFORE INSERT qui recalcule depuis les coordonnées et la distance), et générer le code de confirmation côté serveur.*
- **MOYEN — Fenêtre de prix périmé pendant le recalcul de distance.** Quand les points changent, l'effet de recalcul ne remet pas `distanceKm` à zéro (`src/views/ClientHome.tsx:547-563`, express `:200-211`) et `canSubmit` ignore l'état « calcul en cours » : l'utilisateur peut envoyer avec le prix de l'ancien trajet pendant le recalcul.
- **MOYEN — Express : géocodage échoué silencieux.** Si l'adresse tapée n'est pas reconnue, l'ancien point GPS reste en place sans aucun message (le formulaire détaillé affiche, lui, « Lieu non reconnu ») : on peut envoyer une demande dont le point correspond à l'adresse précédente et le libellé à la nouvelle (`src/views/ClientHome.tsx:177-198,244-250`).

## 3. Acceptation d'une course — atomicité

**Fonctionnement constaté — c'est un point fort.** `acceptDelivery` (`src/store.tsx:929-946`) fait un UPDATE conditionné au statut encore `en_attente` et contrôle l'erreur **et** le nombre de lignes touchées : deux livreurs simultanés → un seul gagnant, le perdant reçoit 0 ligne, se resynchronise et obtient `false`. La RLS renforce : les demandes `en_attente` ne sont visibles qu'aux abonnés actifs de la ville (`courier_can_accept`, `schema.sql:188-200,438-495`). Même patron conditionnel pour l'avancement de course.

**Problèmes :**
- **MOYEN — Bouton « Accepter » sans retour d'échec ni état occupé** (`src/views/CourierHome.tsx:419-424`) : si la course vient d'être prise par un autre, le livreur ne voit **rien** — aucun message « course déjà prise ». Le double tap du même livreur est sans danger pour les données (la garde en base l'absorbe) mais peut déclencher des rafraîchissements concurrents.
- **FAIBLE — La pré-vérification d'abonnement repose sur l'état local** chargé dans l'app (`src/store.tsx:932`) ; le statut « en ligne » n'est pas revérifié à l'acceptation. La protection réelle est la RLS, ce qui est acceptable, mais l'affichage peut être en retard d'un cycle temps réel.

## 4. Suivi GPS temps réel

**Fonctionnement constaté.** Trois canaux Realtime (livraisons, abonnements, positions) avec rechargement débouncé (`src/store.tsx:571-602`) ; émission GPS continue par `watchPosition`, envoi serveur étranglé à ~9 s (`src/store.tsx:903-927`) ; canaux fermés à la déconnexion. La page publique de suivi interroge toutes les 10 s.

**Problèmes :**
- **MOYEN — Aucune gestion des positions périmées.** `courierDisplayPosition` (`src/store.tsx:1301-1304`) ne compare jamais l'âge de la position à l'heure courante : un livreur qui coupe son GPS reste affiché « En direct » indéfiniment avec sa dernière position, y compris sur la page publique (`src/views/PublicTracking.tsx:154,265-269`). Pire, sans position connue, le repli affiche le **point de retrait** comme s'il s'agissait du livreur (`src/store.tsx:1303`), indistinguable d'une vraie position.
- **MOYEN — Erreurs GPS avalées.** Le rappel d'erreur de `watchPosition` est vide (`src/components/MapView.tsx:158`) et l'interface affiche « GPS partagé ✓ » dès la création du suivi, avant tout refus de permission éventuel (`src/views/CourierHome.tsx:253-255`). Les échecs d'envoi de position et de passage « en ligne » ne sont pas lus non plus (`src/store.tsx:893-901,922-925`) : l'état local peut dire « en ligne » alors que l'écriture serveur a échoué.
- **FAIBLE — Aucun secours si un canal temps réel tombe** (pas de rappel de statut sur `.subscribe()`, pas de bascule en interrogation périodique dans l'app connectée).

## 5. Code de confirmation de livraison

**Fonctionnement constaté — point fort.** La vérification est déléguée à la RPC serveur `complete_delivery` (`src/store.tsx:978-1004`) qui renvoie `ok / wrong_code / locked / already_closed` ; le livreur ne reçoit **jamais** le code (la colonne est exclue de sa sélection, `src/store.tsx:287-288`) ; maximum 5 essais côté contrat (`MAX_CODE_ATTEMPTS = 5`, `:301`) ; filets prévus : photo de preuve, signalement « problème avec le code », confirmation par le client, clôture admin avec motif. L'abonnement qui expire **pendant** une course est géré explicitement : le livreur termine sa course mais n'en accepte pas de nouvelle (`src/views/DeliveryDetail.tsx:454-458`).

**Problèmes :**
- **MOYEN — Le verrouillage à 5 échecs repose entièrement sur la RPC** : le client ne peut pas l'empêcher d'appeler la RPC en boucle, il affiche seulement le compteur relu après coup. C'est le bon dessin (la vérité est côté serveur), mais la preuve du verrouillage vit dans `schema.sql`, pas dans le code client audité ici.
- **FAIBLE — Toute erreur RPC est étiquetée « Problème réseau »** (`src/store.tsx:986`), ce qui peut masquer une vraie panne (fonction absente, permission). Les filets `reportCodeProblem`/`setDeliveryProof` affichent un succès sans lire l'erreur de l'appel (`src/store.tsx:1025-1042`).

## 6. Clôture et annulation

**Fonctionnement constaté.** Client : annulation uniquement en `en_attente`, UPDATE conditionné (`src/store.tsx:749-755`). Livreur : annulation d'une course acceptée via la RPC `courier_cancel_delivery` avec résultats traduits (`:1006-1023`), compteur d'annulations et relance prioritaire. Admin : clôture avec motif obligatoire + case de vérification téléphonique (`src/views/AdminHome.tsx:46-61,278-329`).

**Problèmes :**
- **MOYEN — `cancelDelivery` ment à l'interface en cas de course.** Ni l'erreur ni le nombre de lignes de l'UPDATE conditionné ne sont lus, et l'état local passe à « annulée » **inconditionnellement** (`src/store.tsx:749-755`). Si un livreur accepte au même instant, le client voit sa demande « annulée » alors qu'elle est acceptée en base, jusqu'au prochain rafraîchissement. Le bouton n'a ni confirmation ni état occupé (`src/views/DeliveryDetail.tsx:414-415`).
- **MOYEN — `adminCloseDelivery` n'est pas conditionné par le statut** (`src/store.tsx:1264-1272`) : la restriction « livraisons non terminées » n'existe que dans l'affichage. Un double tap après rafraîchissement, ou un appel direct, peut « clôturer » une livraison déjà livrée/annulée en écrasant sa date et son motif.
- **FAIBLE — En `en_route`, le livreur n'a plus de bouton d'annulation** (limité à `acceptee`/`recuperee`, `src/views/DeliveryDetail.tsx:573`) sans explication à l'écran ; seuls le signalement ou l'admin restent.

## 7. Abonnement SasPay (création, retour, garde-fou)

**Fonctionnement constaté — le parcours a fait ses preuves en réel le 2026-12-02.** Côté serveur : livreur déduit du JWT uniquement, montant de 2 000 F fixé en dur, session journalisée **avant** de répondre, échec de journalisation = pas d'URL de paiement (`supabase/functions/saspay-create-checkout/index.ts:69-188`). Webhook : signature HMAC-SHA256 sur le corps brut, tolérance d'horodatage de 5 minutes, comparaison en temps constant, montant et devise revérifiés exactement (2 000 XOF), idempotence par référence unique + second verrou sur la session déjà payée, échec d'activation = HTTP 500 pour que SasPay réessaie (`supabase/functions/saspay-webhook/index.ts:131-424`). Côté app : l'activation n'est **jamais** faite par le client ; au retour `?saspay=retour`, l'écran relit le statut réel 13 fois en ~1 minute et affiche l'avancement (`src/views/CourierHome.tsx:155-176,697-716`). Le garde-fou v8 contre la déclaration manuelle existe toujours dans `requestSubscriptionPayment` (`src/store.tsx:1044-1106`) mais **ne protège plus aucun parcours réel** : depuis la v9, aucune interface n'appelle plus cette fonction (code mort, conservé volontairement).

**Problèmes :**
- **MOYEN — Réconciliation SasPay bornée : un paiement peut rester sans activation automatique.** Si l'événement `transaction.success` n'apporte pas la metadata du livreur, le webhook ne peut rattacher le paiement qu'en interrogeant les **12 sessions en attente les plus récentes des 7 derniers jours** (`saspay-webhook/index.ts:58-59,264-292`). Chaque clic sur « Payer » crée une session en attente et rien n'expire les sessions abandonnées : en volume, la session du payeur peut sortir de cette fenêtre ; le webhook journalise alors `unmatched` et répond **200** — SasPay ne réessaiera jamais, et seul un traitement manuel peut activer un abonnement pourtant payé. *À surveiller dès les premiers volumes ; correctif recommandé (serveur) : expirer les sessions abandonnées et/ou élargir la fenêtre.*
- **MOYEN — Fenêtre étroite de double activation dans les deux webhooks.** Si un traitement meurt **après** la mise à jour de l'abonnement mais **avant** le marquage final de l'événement (dont les erreurs ne sont pas lues, `saspay-webhook/index.ts:408-424`, même schéma `paystack-webhook/index.ts:245-250`), le renvoi du PSP peut rajouter 30 jours une seconde fois. Fenêtre étroite, impact borné (+30 jours), mais réel.
- **MOYEN — Le chemin « metadata » du webhook SasPay fait confiance sans contre-vérification** (`saspay-webhook/index.ts:244-261`) : si `metadata.courier_id` est présent, il est accepté tel quel, sans vérifier que la session désignée appartient à ce livreur ni qu'elle est payée. Borné par la signature (seul SasPay peut émettre l'événement), mais le lien paiement→livreur n'est pas prouvé sur ce chemin, contrairement au chemin de réconciliation.
- **FAIBLE — Détails** : pas de délai maximum sur l'appel SasPay de création (`saspay-create-checkout/index.ts:127`) ; `fetchSessionStatus` ne vérifie pas `envelope.success` (`saspay-webhook/index.ts:110-122`) ; validation `type`/`status` permissive quand les champs sont absents (`:230-231`) ; tout retour sur `/?saspay=retour` (même sans paiement) déclenche le bandeau « Paiement reçu — activation en cours » pendant ~1 minute (`src/views/CourierHome.tsx:157-173`).

## 8. Stats, parrainage, codes promo

**Fonctionnement constaté.** Stats calculées côté client depuis les livraisons chargées ; taux de livraison, répartition, top communes. Parrainage : code généré avec nouvelle tentative sur conflit d'unicité (`src/store.tsx:858-872`), filleul enregistré par RPC `register_referral`, bonus +7 jours par RPC `apply_referral_bonus`. Codes promo : RPC `redeem_promo_code` avec messages distincts par cas d'échec (`src/store.tsx:1154-1176`) ; en base, `extend_subscription_days` est **révoquée** pour les utilisateurs et réservée au service_role (`supabase/migration_v4.sql:437-440`, `migration_saspay.sql:146-149`).

**Problèmes :**
- **MOYEN — Stats calculées sur un historique tronqué à 300 courses** (`src/store.tsx:482-484`) : au-delà, « Gains totaux », « Livraisons terminées » et le taux de livraison sont faux, sans aucune mention. Même type de plafond côté admin (1 000 / 500 lignes).
- **MOYEN — Bonus parrainage : le déclenchement SasPay dépend entièrement du webhook.** Dans le code client, `apply_referral_bonus` n'est appelé qu'après une validation **manuelle** par l'admin (`src/store.tsx:1203-1209`) ; pour un filleul qui paie en ligne, seul l'appel équivalent dans le webhook peut appliquer le bonus. Les deux RPC de parrainage avalent leurs erreurs côté client (`:879-881,1207-1209`) : un échec d'enregistrement du filleul est invisible et le parrainage est perdu sans trace.
- **MOYEN — La garde anti-fraude du bonus dépend d'une migration « préparée à l'avance ».** La version d'origine d'`apply_referral_bonus` (v4) n'avait **aucune garde interne** et était exécutable par tout utilisateur authentifié : n'importe quel livreur pouvait déclencher le +7 jours du parrain sans paiement du filleul (faille documentée « F1 »). La version corrigée existe dans `supabase/migration_securite.sql:41-69`, mais ce fichier se présente lui-même comme « préparé à l'avance — à exécuter au moment du déploiement ». **À vérifier en production : si cette migration n'a pas été appliquée, la faille F1 est toujours ouverte**, et le trigger `subscriptions_protect` (qui fige montant et dates d'abonnement, présent **uniquement** dans ce fichier, `:72-99`) n'existe pas non plus. Même dépendance pour les webhooks : sans le contournement `service_role` ajouté par cette migration aux triggers de protection, leur marquage `verified` des livreurs est silencieusement neutralisé.
- **FAIBLE** : la « semaine » des gains est une fenêtre glissante de 7×24 h (`src/store.tsx:1347-1350`), cohérente avec le libellé, mais l'onglet Stats porte sur tout l'historique *chargé* sans période affichée.

## 9. Panneau admin

**Fonctionnement constaté.** Chargement séparé (profils, livreurs, abonnements, livraisons, signalements, demandes entreprise, promos) ; actions : vérifier un livreur, valider/prolonger +30 jours, suspendre, traiter les signalements, gérer les promos, clôturer une livraison avec motif + confirmation téléphonique. L'autorisation réelle est la RLS (`is_admin()` en base), l'écran n'est qu'un routage.

**Problèmes :**
- **MOYEN — Actions admin sans confirmation ni retour d'erreur.** Vérifier/Valider/Suspendre partent en un clic, jamais désactivés pendant l'appel, et `validateSubscription`, `suspendCourier`, `verifyCourier` (etc.) **ne lisent aucune erreur** (`src/store.tsx:1178-1257`) : un échec réseau est invisible, l'admin croit l'action faite. « Suspendre » sans confirmation est le cas le plus sensible.
- **MOYEN — « Revenus abonnements » du tableau de bord est une estimation présentée comme un chiffre** : (nombre d'abonnements validés) × 2 000 F (`src/views/AdminHome.tsx:65-67,111`), sans mention « estimé » sur la carte ; la note de bas de page parle de paiements « confirmés par l'admin » alors que les activations SasPay automatiques comptent aussi.
- Voir aussi §6 : `adminCloseDelivery` non conditionné par le statut.

## 10. Sécurité (RLS, rôles, secrets)

**Points forts vérifiés :**
- **RLS activée et policies présentes sur les 15 tables** (profils, livreurs, positions, abonnements, livraisons, notes, adresses, signalements, demandes entreprise, parrainages, codes promo et leurs utilisations, événements Paystack, sessions et événements SasPay). Les tables de paiement ne sont lisibles que par l'admin ; les écritures sensibles passent par le service_role ou des RPC contrôlées.
- **Un livreur ne peut pas s'auto-activer** : ses insertions/mises à jour d'abonnement sont bornées aux statuts `inactif`/`en_attente_validation` (`schema.sql:424-434`) ; l'activation réelle passe par les webhooks ou l'admin. Il ne peut pas non plus modifier son `verified` ou sa note en mise à jour (trigger de protection), ni son rôle ou `is_admin` (trigger v4 sur les profils).
- **Aucun vrai secret côté client** : grep complet sur `src/`, `index.html`, `.env` — seule la clé publishable Supabase, publique par conception, protégée par la RLS. Toutes les fonctions serveur lisent leurs secrets par `Deno.env.get`, jamais en dur.
- **Tarif d'abonnement : 2 000 F partout dans le code actif** (client `src/types.ts:194`, fonctions serveur, valeurs par défaut en base). Aucun reste actif de l'ancien tarif de 1 500 F (seuls deux commentaires SQL périmés le mentionnent encore — FAIBLE, documentation trompeuse sans effet).

**Problèmes :**
- **MOYEN — Trou théorique à l'INSERT sur `couriers`.** La policy d'insertion ne contrôle que l'identité (`schema.sql:361-363`) et les triggers de protection ne couvrent que l'UPDATE : un compte sans ligne livreur pourrait s'en insérer une avec `verified=true` et une note forgée. Fenêtre étroite en pratique : `register-user` pré-crée la ligne des livreurs, la clé primaire empêche un doublon, et sans abonnement actif la ligne ne donne accès à aucune course. Le cas restant est un profil « client » qui se crée une ligne livreur « vérifiée » cosmétique.
- **MOYEN — Expositions vie privée assumées mais non corrigées.** Tout utilisateur connecté peut lire le **numéro de téléphone de tous les livreurs** (`profiles_select`, `schema.sql:342-345`) et la **position GPS de tout livreur en ligne** (`positions_select`, `schema.sql:380-395`). La migration sécurité documente ces deux points (V1/V2) comme optionnels et **non appliqués** (SQL en commentaire seulement, `migration_securite.sql:168-203`). À décider avant le lancement public : c'est le point le plus visible vis-à-vis des livreurs.
- **MOYEN — Fonctions Paystack toujours atteignables (conditionnel).** Paystack est abandonné côté produit et aucun bouton ne l'appelle plus, mais `paystack-init` et `paystack-webhook` restent dans le dépôt, `src/store.tsx:1112-1131` conserve `startPaystackSubscription`, et la documentation indique un déploiement du 2026-11-18 **en mode test** sans trace de dé-déploiement ni de révocation du secret. Si la clé **test** est toujours celle déployée, un paiement de test Paystack (sans argent réel) produirait un webhook signé valide → **activation réelle d'abonnement sans paiement réel**. *À vérifier côté Supabase et Paystack ; si Paystack est définitivement abandonné, supprimer/désactiver les deux fonctions et révoquer la clé.*
- **MOYEN — Définitions de triggers divergentes selon l'ordre d'exécution.** `protect_delivery_columns` et `protect_courier_columns` sont définis trois fois (schéma → v4 → sécurité), avec des colonnes protégées différentes à chaque version. Le comportement réel dépend de l'ordre d'application ; ré-exécuter `schema.sql` après les autres régresserait silencieusement les protections récentes.
- **FAIBLE** : policies redondantes par endroits (double maintenance, aucun conflit) ; `business_insert_own` rejette un `profile_id` NULL alors que la colonne est nullable.

## 11. Robustesse générale

**Constaté.** États vides présents presque partout ; `try/catch` corrects sur les parcours critiques (création, code, annulation livreur, promo, clôture admin) ; géocodage et distance avec replis ; gardes anti-double-tap sur la plupart des boutons sensibles (connexion, envois, code, promo, clôture admin).

**Problèmes :**
- **MOYEN — Le chargement initial convertit les erreurs réseau en états vides silencieux.** Dans `loadForUser`, presque aucune requête ne lit son `error` (`src/store.tsx:408-541`) : une panne réseau affiche « Aucune demande en attente » / « Vous n'avez pas encore de livraison » au lieu d'un message d'erreur avec réessai.
- **MOYEN — Succès affichés sans confirmation serveur (optimisme silencieux)** : la note client est marquée « enregistrée » immédiatement alors que `rateDelivery` ignore l'erreur (`src/views/DeliveryDetail.tsx:400-410`, `src/store.tsx:757-765`) ; les adresses favorites referment le formulaire dans tous les cas, même si l'insertion a échoué (`src/store.tsx:788-812`, `src/views/ClientProfile.tsx:223-237`) ; même famille que l'annulation client (§6) et le passage en ligne (§4).
- **MOYEN — Boutons d'avancement de course sans garde anti-double-tap** (« J'ai récupéré le colis », « Je suis en route », `src/views/DeliveryDetail.tsx:461-476`) : les données sont protégées par la garde conditionnelle en base, mais l'utilisateur n'a aucun retour visuel pendant l'appel.
- **FAIBLE — L'horloge du téléphone fait foi pour l'expiration d'abonnement** côté client (`isSubscriptionActive` compare à `Date.now()` local, `src/store.tsx:1290-1293`) ; un téléphone à l'heure fausse voit son abonnement actif/expiré à tort (la RLS reste la protection réelle à l'acceptation).
- **FAIBLE — Résidu d'affichage hérité** : le badge « Paiement en attente de validation — L'admin validera votre abonnement très vite » (`src/views/CourierHome.tsx:295-298`) peut encore apparaître pour d'anciennes lignes restées dans cet état en base ; depuis la v9 plus aucune déclaration manuelle ne peut être créée depuis l'app, et l'admin garde la main sur ces lignes historiques. Texte laissé tel quel volontairement (il décrit un état réel possible), signalé pour décision.

---

## 12. Correctifs appliqués (partie B — textes uniquement)

Micro-défauts de texte évidents, aucun changement de comportement métier :

1. `src/store.tsx` (×2, dans `startPaystackSubscription` et `startSaspaySubscription`) : « Le paiement en ligne est momentanément indisponible. **Utilisez le transfert direct ci-dessous.** » → « …**Réessayez dans un instant.** » — le transfert direct n'existe plus depuis la v9.
2. `src/views/CourierHome.tsx` (encadré vert d'abonnement actif) : « Vous pouvez renouveler à tout moment : **la validation ajoutera 30 jours** » → « …**le renouvellement ajoutera 30 jours automatiquement** ».
3. Même famille, côté fonctions serveur (texte seulement ; prendra effet au prochain redéploiement des fonctions — l'app affiche de toute façon son propre message) : `supabase/functions/saspay-create-checkout/index.ts` (×2) et `supabase/functions/paystack-init/index.ts` (×1) : « …Réessayez ou utilisez le transfert direct. » → « …Réessayez dans un instant. »

Vérifications : `npm run build` passe (TypeScript + Vite ; seul avertissement préexistant : taille de chunk > 500 kB). Archive produite : `soutramotor-v11-audit.zip`, même structure que la v10 (38 fichiers, contenu à la racine, `public/apk/` avec les 3 APK + `version.json`, sommaire vérifié par diff).

**Non corrigés volontairement** (rapportés pour décision, car architecturaux ou incertains) : tout le reste de ce rapport — en priorité le prix serveur (§2), la migration sécurité à confirmer (§8/§10), le sort des fonctions Paystack (§10), la réconciliation SasPay (§7) et les expositions téléphone/GPS (§10).

## 13. Priorités recommandées avant / juste après le lancement

1. **Vérifier en production** que `migration_securite.sql` a bien été appliquée (garde du bonus parrainage + trigger `subscriptions_protect` + contournement service_role des webhooks).
2. **Trancher le sort de Paystack** : confirmer la clé déployée ; si abandon définitif, désactiver `paystack-init`/`paystack-webhook` et révoquer la clé.
3. **Valider le prix côté serveur** (RPC ou trigger de création) — le seul CRITIQUE de cet audit.
4. **Décider des expositions téléphone/GPS** des livreurs envers tout utilisateur connecté.
5. **Surveiller la réconciliation SasPay** dès les premiers volumes (sessions abandonnées qui s'accumulent) ; prévoir l'expiration des sessions non payées.
6. Filet de confort (non bloquant) : messages d'erreur au chargement initial, retour d'échec sur « Accepter », confirmation sur « Suspendre » côté admin, positions GPS périmées signalées au lieu d'« En direct » permanent.

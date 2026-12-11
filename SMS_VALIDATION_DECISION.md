# SOUTRAMOTOR — Validation automatique des abonnements par SMS (décision à prendre)

Préparé le 2026-11-24 à 07:40 (Africa/Abidjan). Ne rien construire sans le GO de Marc.
Paystack est abandonné depuis le 2026-11-23 à 13:12 (« paystack refuse donc on laisse tomber »).

## Le problème, en une phrase
Aujourd'hui, un livreur paie 1 500 F et Marc doit cliquer « valider » à la main dans
l'admin ; quand Marc est occupé, le livreur perd sa journée de travail.

## La solution proposée (version finale, après les questions de Marc)
1. Le livreur appuie « S'abonner » dans SOUTRAMOTOR, choisit MTN ou Wave.
2. L'appli lui montre le numéro de Marc, 0565242349, et le montant 1 500 F.
3. Il paie par transfert normal depuis SON MTN Money ou SON Wave, avec SON code secret.
   L'argent arrive directement chez Marc. Personne ne peut débiter son compte sans son code.
4. Il revient dans SOUTRAMOTOR et recopie le **numéro de transaction** de son reçu
   (bouton « J'ai payé »).
5. **MTN :** le SMS de confirmation MTN arrive sur le téléphone de Marc ; le module
   intégré à SOUTRAMOTOR le lit et le transmet au serveur. Si le numéro de transaction
   correspond à un SMS réellement reçu chez Marc → abonnement activé tout seul, 30 jours.
   **Wave :** Wave n'envoie pas de SMS, seulement une notification dans son appli.
   Donc pas d'activation automatique prouvée pour Wave : le numéro de transaction saisi
   arrive dans la liste admin « paiements à vérifier » et Marc l'attribue en 1 clic.
6. Si le numéro ne correspond à rien : rien ne s'active, le paiement reste visible dans
   la liste admin, l'argent n'est jamais perdu.

## Le point de Marc, réglé
Un livreur peut s'inscrire avec une puce Moov et payer avec le MTN de quelqu'un d'autre :
le système ne regarde PAS le numéro qui a payé, il regarde le numéro de transaction,
unique pour ce paiement-là. Impossible à inventer.

## Ce que Marc doit faire (une seule fois)
- Installer la nouvelle version de l'APK SOUTRAMOTOR (v4) sur SON téléphone, à la place
  de l'ancienne — c'est elle qui contient le lecteur de SMS, intégré DANS SOUTRAMOTOR,
  pas une deuxième application. Le module ne s'active que sur son compte admin.
- Donner la permission de lire les SMS à l'installation ; garder le téléphone allumé
  avec la SIM MTN dedans.

## Ce que la construction change (vérifié dans le code actuel)
- `src/store.tsx` : `requestSubscriptionPayment()` met déjà l'abonnement en
  `en_attente_validation` ; `validateSubscription()` (admin, manuelle) active 30 jours,
  marque le livreur vérifié et donne +7 jours au parrain. La validation automatique
  appellera la même activation, côté serveur, pas depuis le téléphone du livreur.
- `supabase/schema.sql` : la table `subscriptions` n'a PAS encore de colonne pour le
  numéro de transaction — à ajouter. L'enum `payment_method` est ('wave',
  'orange_money') : il faudra y ajouter `mtn_money`, déjà utilisé côté appli.
- Android (Capacitor 8, `MainActivity` simple) : ajouter un plugin natif de lecture
  SMS (permission READ_SMS / RECEIVE_SMS), actif uniquement pour le compte admin.
- Sécurité : un numéro de transaction ne peut activer qu'un seul abonnement ; après
  5 saisies fausses, blocage temporaire (même filet que le code de livraison).

## Ce qui n'est PAS dans cette construction
- Aucun débit automatique du compte du livreur (impossible sans contrat marchand /
  RCCM, comme Paystack, CinetPay, PayDunya).
- Aucune activation automatique Wave (pas de SMS Wave à lire).
- Aucun lancement SOUTRAMOTOR ni publication des vidéos (promo 41 s et recrutement
  56 s) : le lancement attend toujours une nouvelle décision de Marc.

## Décision attendue de Marc : GO ou NON
- GO → construire : migration Supabase + serveur + écran « J'ai payé » + APK v4 avec
  lecteur SMS, puis test avec un vrai paiement de 1 500 F.
- NON → on garde la validation manuelle actuelle, rien ne change.

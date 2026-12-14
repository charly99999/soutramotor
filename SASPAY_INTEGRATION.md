# SOUTRAMOTOR — Intégration SasPay (paiement de l'abonnement)

Objectif : le livreur paie son abonnement de **2 000 F / mois** (nouveau
tarif décidé par Marc le 2 déc. 2026, remplace 1 500 F) directement dans
l'application, avec Mobile Money (Orange Money, MTN MoMo, Wave, Moov), et
son abonnement s'active **automatiquement** dès la confirmation du
paiement — plus aucune validation manuelle.

État : **code construit, RIEN n'est déployé.** Il reste les étapes de la
section « Déploiement » ci-dessous.

---

## 1. Ce qui a été construit

| Élément | Fichier |
|---|---|
| Edge Function « créer la session de paiement » | `supabase/functions/saspay-create-checkout/index.ts` |
| Edge Function « webhook SasPay » (activation auto) | `supabase/functions/saspay-webhook/index.ts` |
| Migration base de données (enum `saspay`, tables de suivi, tarif 2 000 F) | `supabase/migration_saspay.sql` |
| Migration de durcissement sécurité (préparée par l'audit, voir §6) | `supabase/migration_securite.sql` |
| Écran Abonnement : bouton « Payer 2 000 F avec Mobile Money » | `src/views/CourierHome.tsx` |
| Appel à la fonction depuis l'app | `src/store.tsx` → `startSaspaySubscription()` |
| Type de moyen de paiement `saspay` | `src/types.ts` |
| Tarif unique côté app | `SUBSCRIPTION_PRICE = 2000` dans `src/types.ts` |

Le flux manuel existant (transfert Wave / MTN vers le 0565242349 puis
« J'ai payé » → validation admin) est **conservé en secours**, inchangé.

### Déroulement d'un paiement

```
Livreur (écran Abonnement)
  │  clic « Payer 2 000 F avec Mobile Money »
  ▼
App ──► Edge Function saspay-create-checkout (JWT vérifié)
  │       • livreur = utilisateur du JWT (aucun id accepté du client)
  │       • montant fixé côté serveur : 2 000 XOF, en dur
  │       • POST api.saspay.me/api/v1/checkout-sessions/
  │       • session enregistrée dans saspay_sessions (session → livreur)
  ▼
Page de paiement hébergée SasPay (le livreur paie en Mobile Money)
  │       • succès → redirection vers l'app (?saspay=retour)
  ▼
SasPay ──► Edge Function saspay-webhook (signature vérifiée)
  │       • événement transaction.success
  │       • réconciliation transaction ↔ session ↔ livreur
  │       • abonnement prolongé de +30 jours (idempotent)
  ▼
App : l'écran Abonnement relit le statut réel en base (rafraîchissements
au retour + temps réel Supabase) → badge « Abonnement actif jusqu'au … ».
```

### Point technique important (doc SasPay)

L'événement webhook `transaction.success` ne contient **ni les metadata
de la session ni l'id de la session** (enveloppe documentée :
`{ event, data: { id, reference, type, status, amount, fee, charged,
net_amount, fee_charge_mode, currency, country, network, msisdn } }`).
C'est pour cela que `saspay-create-checkout` enregistre chaque session
dans `saspay_sessions` avant de répondre, et que le webhook
**réconcilie** : pour les sessions encore « pending », il interroge
`GET /checkout-sessions/{id}/status/` (qui revérifie l'état réel côté
gateway) et retient la session `PAID` dont la transaction correspond.
Si SasPay fait un jour remonter `metadata.courier_id` dans l'événement,
le webhook le lit aussi (lecture défensive), toujours après vérification
du montant.

Ambiguïté relevée dans la documentation (suivie, pas inventée) : les
exemples officiels montrent `transaction_reference` tantôt au format
UUID (endpoint de statut), tantôt la référence transaction au format
« TXN-… » (détail transaction). La réconciliation compare donc **les
deux** identifiants (transaction_id d'abord, référence ensuite).

---

## 2. Secrets à configurer (noms seulement)

Dans Supabase Dashboard → Edge Functions → Secrets. **Aucun secret dans
le code, le dépôt ou l'application cliente.**

| Secret | Valeur |
|---|---|
| `SASPAY_SECRET_KEY` | La clé API secrète LIVE de Marc (commence par `sk_live_`, portée « Encaissement et décaissement »), créée dans SasPay → Développeur → Clés API |
| `SASPAY_WEBHOOK_SECRET` | Le secret de signature du webhook, affiché par SasPay à la création du webhook (tableau de bord → Webhooks) |
| `SASPAY_API_BASE` | Optionnel. Défaut : `https://api.saspay.me/api/v1` (ne sert qu'à pointer un environnement de test) |

`SUPABASE_URL` et `SUPABASE_SERVICE_ROLE_KEY` sont fournis
automatiquement par Supabase aux Edge Functions.

## 3. URL publique du webhook

À déclarer dans le tableau de bord SasPay (Webhooks → Nouveau) :

```
https://qvnhtxsyyjlzgujxhwap.supabase.co/functions/v1/saspay-webhook
```

Événements à cocher : **`transaction.success`** (indispensable),
`transaction.failed` et `transaction.cancelled` (recommandés : ils
alimentent le journal `saspay_events`, sans jamais rien activer).

## 4. Étapes de déploiement restantes

1. **Base de données** (SQL Editor, dans cet ordre) :
   - exécuter `supabase/migration_saspay.sql` (enum, tables, tarif) ;
   - exécuter `supabase/migration_securite.sql` (durcissement, voir §6).
2. **Secrets** : poser `SASPAY_SECRET_KEY` et `SASPAY_WEBHOOK_SECRET`
   (le second après l'étape 4, quand SasPay l'affiche — puis redéployer
   ou simplement vérifier que la fonction le lit bien).
3. **Déployer les fonctions** :
   - `supabase functions deploy saspay-create-checkout` (JWT vérifié,
     comportement par défaut) ;
   - `supabase functions deploy saspay-webhook --no-verify-jwt`
     (**indispensable** : SasPay n'envoie pas de JWT ; la sécurité est
     la signature, voir §6).
4. **Créer le webhook** dans le tableau de bord SasPay avec l'URL du §3
   et les événements listés ; copier le secret de signature dans
   `SASPAY_WEBHOOK_SECRET`.
5. **Republier l'application** (procédure habituelle AI Studio, voir
   DEPLOIEMENT.md). Aucun nouvel APK n'est nécessaire (l'app installée
   charge la version web).
6. **Supprimer les comptes de test** (voir §6.4) avant l'ouverture au
   public.
7. **Tester** selon le plan du §5.

## 5. Plan de test (de bout en bout, avant lancement)

1. Avec le compte « Livreur Test » : écran Abonnement → « Payer 2 000 F
   avec Mobile Money » → la page SasPay s'ouvre, montant **2 000 XOF**.
2. Payer réellement 2 000 F (petit paiement réel, Orange Money / MTN /
   Wave). Succès affiché, retour automatique dans l'app.
3. Vérifier dans l'app : l'abonnement devient « actif jusqu'au » +30
   jours (quelques secondes ; l'écran relit la base).
4. Vérifier en base : `saspay_sessions` (ligne `paid`, transaction
   renseignée), `saspay_events` (ligne `transaction.success` /
   `processed`), `subscriptions` (`actif`, `payment_method = 'saspay'`).
5. **Idempotence** : depuis le tableau de bord SasPay (Journal des
   webhooks), renvoyer le même événement → l'abonnement ne doit PAS
   gagner 30 jours de plus (`saspay_events` répond `duplicate`).
6. **Échec** : relancer une session et annuler / laisser échouer le
   paiement → aucun abonnement activé, événement journalisé `ignored`.
7. **Renouvellement** : repayer avec un abonnement encore actif → la fin
   doit passer à ancienne fin + 30 jours (pas « aujourd'hui + 30 »).
8. **Signature** : envoyer un faux webhook (sans la bonne signature,
   ex. via l'outil de test SasPay mal configuré ou un curl sans les
   en-têtes) → réponse 401, rien en base.
9. Contrôler le reversement dans le tableau de bord SasPay
   (Transactions) et le solde marchand.

---

## 6. Sécurité — « dur de fer »

### 6.1 Mesures en place (intégration SasPay)

- **Livreur déduit du JWT, jamais du client** : `saspay-create-checkout`
  vérifie le JWT Supabase et ignore tout identifiant envoyé dans la
  requête. Impossible d'activer l'abonnement d'un autre.
- **Montant fixé côté serveur** : 2 000 XOF en dur dans la fonction ;
  la requête de l'app ne contient aucun montant. Le webhook revérifie
  en plus que le montant payé vaut exactement 2 000 XOF et la devise
  XOF, sinon rien n'est activé (journalisé `invalid`).
- **Signature webhook stricte** (doc SasPay) : HMAC-SHA256 du message
  « {timestamp}.{corps brut} » avec le secret du webhook, comparaison en
  temps constant, **et** rejet si le timestamp a plus de 5 minutes
  (anti-rejeu). Corps brut, jamais re-sérialisé.
- **Idempotence double verrou** : référence de transaction UNIQUE dans
  `saspay_events` (un événement déjà `processed` ne prolonge jamais
  deux fois) + session déjà `paid` jamais réactivée. Un événement en
  échec d'activation est retraité au renvoi SasPay (réponse 500
  volontaire pour déclencher les retries : 5 tentatives documentées).
- **Aucun secret côté client** : la clé SasPay et le secret webhook ne
  vivent que dans les secrets des Edge Functions ; le front n'appelle
  que `saspay-create-checkout` avec le JWT de l'utilisateur.
- **Activation uniquement par le webhook signé** : le retour du
  navigateur dans l'app ne change rien en base, il déclenche seulement
  une relecture du statut réel.

### 6.2 Audit RLS Supabase (fait le 2 déc. 2026, code des migrations)

RLS **activée sur toutes les tables** (schema.sql, migration_v4.sql,
migration_paystack.sql, migration_saspay.sql) et l'admin est toujours
vérifié **côté serveur** (`public.is_admin()`, fonction security
definer lisant `profiles.is_admin` — jamais un rôle envoyé par le
client ; `register-user` refuse tout rôle autre que client / courier).

| Table | Chacun ne voit / touche que ses données ? |
|---|---|
| `profiles` | ✅ Soi + profils livreurs (annuaire) + admin. Mise à jour de soi bornée par trigger (rôle, `is_admin`, téléphone figés). ⚠️ voir V1 |
| `couriers` | ✅ Lecture : livreurs vérifiés, soi, admin. Écriture : soi ; trigger fige `verified`, notes, compteur d'annulations, code parrain |
| `courier_positions` | ✅ Écriture : soi uniquement. Lecture : soi, admin, client d'une course active. ⚠️ voir V2 |
| `subscriptions` | ✅ Soi / admin. Un livreur peut créer/déclarer (`inactif`, `en_attente_validation`) mais **ne peut pas passer `actif`** (politiques d'insertion et de mise à jour bornées) → auto-activation impossible |
| `deliveries` | ✅ Client : les siennes (annulation seulement si en attente). Livreur : les siennes + les demandes `en_attente` de sa ville **si abonné actif**. Transitions d'état contraintes politique par politique ; passage à `livree` impossible en direct |
| `ratings` | ✅ Le client note uniquement SA livraison livrée ; lecture par les parties et l'admin |
| `saved_addresses` | ✅ Propriétaire / admin |
| `support_reports` | ✅ Propriétaire / admin |
| `business_requests` | ✅ Propriétaire / admin |
| `referrals` | ✅ Lecture parrain / filleul / admin ; écriture uniquement via RPC contrôlées |
| `promo_codes` | ✅ Admin uniquement (les livreurs ne peuvent pas énumérer les codes) |
| `promo_redemptions` | ✅ Soi / admin |
| `payment_events` (Paystack) | ✅ Écriture service_role ; lecture admin |
| `saspay_sessions`, `saspay_events` | ✅ Écriture service_role ; lecture admin |

RPC : `complete_delivery` (voir §6.3), `client_confirm_delivery` (sa
propre livraison), `register_referral` / `redeem_promo_code` (identité
prise dans `auth.uid()`), `extend_subscription_days` (**révoqué** pour
les utilisateurs, service_role uniquement), `get_public_tracking`
(jeton aléatoire 128 bits, données minimales : ni téléphone, ni code,
ni prix).

### 6.3 Code de confirmation de livraison — vérifié

Le verrouillage existe et il est **côté serveur** (RPC
`complete_delivery`, security definer, schema.sql) :
- le code est comparé en base ; la colonne n'est pas exposée au
  livreur dans l'app ;
- seuls les essais du **livreur assigné** comptent (`not_assigned`
  sinon) et uniquement sur une course `en_route` ;
- chaque échec incrémente `code_attempts` en base ; **à 5 échecs,
  verrouillage définitif** pour cette livraison (`locked`) ;
- déblocages prévus : confirmation par le client
  (`client_confirm_delivery`), photo de preuve, clôture admin avec
  motif obligatoire.

Pas de rate-limiting temporel (délai entre essais) : il n'est pas
nécessaire — 5 essais maximum sur un code à 4 chiffres (5 chances sur
10 000), réservés au seul livreur assigné, puis blocage dur. Le
compteur est remis à zéro uniquement quand un nouveau livreur reprend
la course après annulation (fonction tracée `courier_cancel_delivery`),
ce qui est le comportement voulu.

### 6.4 Correctifs préparés (dans `migration_securite.sql`, NON appliqués)

- **F1 — `apply_referral_bonus` trop ouvert** : exécutable par tout
  utilisateur authentifié, il permettait de déclencher le bonus
  parrainage (+7 jours) sans que le filleul ait payé. Correctif : garde
  interne (admin ou service_role uniquement).
- **F2 — pas de trigger de protection sur `subscriptions`** : les
  politiques RLS suffisent en pratique, mais le correctif ajoute
  `protect_subscription_columns` (montant et dates figés pour les
  utilisateurs ordinaires ; admin, fonctions de confiance et
  service_role passent).
- **F3 — triggers existants trop stricts pour le service_role** : les
  mises à jour légitimes des Edge Functions (ex. marquer un livreur
  `verified` après paiement) étaient silencieusement neutralisées par
  `protect_courier_columns`. Correctif : passe-droit `service_role`
  ajouté aux trois triggers (ils restent pleinement efficaces contre
  les utilisateurs authentifiés).
- **V1 / V2 — vie privée (optionnels, commentés dans la migration)** :
  le téléphone des livreurs est lisible par tout utilisateur connecté
  (`profiles_select`), et la position GPS des livreurs en ligne aussi
  (`positions_select`). Restrictions possibles fournies en commentaire,
  à n'appliquer qu'après avoir testé les écrans qui consomment ces
  données (liste des livreurs de la ville, carte client).

### 6.5 ⚠️ Comptes de test — À SUPPRIMER avant le lancement public

Les comptes de démonstration créés pour les tests ont des mots de
passe connus et publics dans l'historique du projet :

- **« Livreur Test » — 0700000001 / test1234**
- **« Client Test » — 0700000002 / test1234**

**À supprimer (ou, au minimum, changer le mot de passe et retirer le
rôle livreur vérifié) avant toute ouverture au public** : Supabase
Dashboard → Authentication → Users → supprimer les deux utilisateurs
(les lignes `profiles` / `couriers` suivent par cascade). Non supprimés
à ce stade : la suppression est une action de déploiement, à faire au
moment du lancement.

### 6.6 Checklist de durcissement au déploiement

- [ ] Exécuter `migration_saspay.sql` puis `migration_securite.sql`.
- [ ] Secrets posés dans Supabase (jamais dans le code) :
      `SASPAY_SECRET_KEY`, `SASPAY_WEBHOOK_SECRET`.
- [ ] `saspay-webhook` déployée avec `--no-verify-jwt` ;
      `saspay-create-checkout` avec la vérification JWT (défaut).
- [ ] Webhook créé dans SasPay avec l'URL du §3 ; vérifier dans le
      Journal des webhooks SasPay qu'un événement de test arrive et est
      accepté (signature OK).
- [ ] Comptes de test supprimés (§6.5).
- [ ] Recommandé : porter le mot de passe minimum de `register-user`
      de 6 à 8 caractères.
- [ ] Ne PAS activer l'« IP Whitelist » sur la clé API SasPay : les
      adresses IP de sortie des Edge Functions Supabase ne sont pas
      fixes, cela casserait les appels (à confirmer auprès de SasPay
      si l'option devient obligatoire).
- [ ] Si une clé fuit un jour : la révoquer dans SasPay →
      Développeur → Clés API, en générer une nouvelle et mettre à jour
      le secret Supabase (aucun redéploiement de l'app nécessaire).
- [ ] Plan Supabase Pro avant le lancement public (supprime le risque
      de mise en pause du projet gratuit et augmente les connexions
      temps réel).
- [ ] Vérification RLS après migrations : la requête de contrôle en
      fin de `migration_securite.sql` doit renvoyer
      `relrowsecurity = true` pour les 15 tables.

---

## 7. Notes

- Les anciennes fonctions `paystack-init` / `paystack-webhook` restent
  dans le dépôt (fournisseur abandonné) ; leur constante de prix a été
  alignée à 2 000 F par cohérence, mais elles ne sont pas utilisées
  par le nouvel écran (le bouton appelle SasPay).
- Les documents historiques (PAYSTACK_INTEGRATION.md,
  LANCEMENT_APRES_TEST.md, SMS_VALIDATION_DECISION.md) mentionnent
  encore l'ancien tarif de 1 500 F : ce sont des archives des décisions
  passées, volontairement non réécrites.
- Frais SasPay : ils dépendent du `fee_charge_mode` du compte
  (Paramètres → Frais chez SasPay) ; le montant demandé reste 2 000 F
  dans tous les cas, et c'est `amount` (le montant demandé) que le
  webhook compare — jamais `charged` ni `net_amount`.

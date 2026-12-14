# DÉPLOIEMENT — SOUTRAMOTOR en production

## L'architecture (la même qu'Afrique Business, qui fonctionne déjà)

```
┌─────────────────────────────────────────────────────────────┐
│  AI STUDIO — l'application VISIBLE                          │
│  C'est là qu'elle est créée, hébergée et publiée.           │
│  Les utilisateurs ouvrent l'URL AI Studio (ou le domaine    │
│  personnalisé), installent la PWA ou l'APK.                 │
├─────────────────────────────────────────────────────────────┤
│  SUPABASE — le MOTEUR invisible derrière                    │
│  Comptes (téléphone + mot de passe), base de données,       │
│  positions GPS et demandes en TEMPS RÉEL entre téléphones.  │
│  Aucun utilisateur ne voit jamais Supabase.                 │
└─────────────────────────────────────────────────────────────┘
```

**Distribution sans Play Store** : l'application est une **PWA installable**
(icône sur l'écran d'accueil) et un **fichier APK Android** téléchargeable
directement, transférable de téléphone à téléphone par **Xender**.

> Toutes les étapes ci-dessous se font **avec la session de Marc**
> (ses connexions Supabase et AI Studio). Rien n'est déployé sans lui.
> Durée totale estimée : 45–60 minutes, tests compris.

---

## Étape 1 — Créer le projet Supabase (le moteur)

1. Aller sur [supabase.com](https://supabase.com) → **New project**.
2. Nom : `SOUTRAMOTOR` — région : **West EU (Frankfurt)** ou la plus proche
   proposée — mot de passe de base de données : en générer un et le garder
   dans un endroit sûr (il ne sert qu'à l'administration).
3. Attendre la création du projet (~2 minutes).
4. Dans **Project Settings → API**, noter :
   - **Project URL** (`https://xxxx.supabase.co`) → ce sera `VITE_SUPABASE_URL`
   - **Clé anon / publishable** → ce sera `VITE_SUPABASE_ANON_KEY`
   - **Clé service_role** → ne JAMAIS la mettre dans l'application ;
     elle ne sert qu'à l'Edge Function (étape 3), côté serveur.

## Étape 2 — Créer les tables (schéma SQL)

1. Supabase Dashboard → **SQL Editor** → **New query**.
2. Coller tout le contenu de [`supabase/schema.sql`](supabase/schema.sql) → **Run**.
3. Le script crée : les tables (`profiles`, `couriers`, `courier_positions`,
   `subscriptions`, `deliveries`, `ratings`), la **RLS activée avec les
   politiques de sécurité**, les fonctions serveur du code de confirmation
   (`complete_delivery`, `client_confirm_delivery`) et l'activation du
   **temps réel** sur les livraisons, positions et abonnements.
4. Vérification : **Table Editor** doit lister les 6 tables, vides.

## Étape 3 — Déployer l'Edge Function « register-user »

Cette fonction crée les comptes (téléphone + mot de passe, sans SMS) via
l'API Admin de Supabase — c'est elle qui rend l'inscription possible.

**Option A — par le tableau de bord (plus simple) :**
1. Supabase Dashboard → **Edge Functions** → **Deploy a new function** →
   **Via Editor**.
2. Nom exact : `register-user`.
3. Coller le contenu de [`supabase/functions/register-user/index.ts`](supabase/functions/register-user/index.ts) → **Deploy**.
4. Laisser **Verify JWT activé** (la clé anon de l'app suffit à l'appeler).
5. Les secrets `SUPABASE_URL` et `SUPABASE_SERVICE_ROLE_KEY` sont fournis
   automatiquement par Supabase aux Edge Functions : rien à configurer.

**Option B — par la CLI :**
```bash
npm install -g supabase
supabase login
supabase link --project-ref <REF_DU_PROJET>
supabase functions deploy register-user
```

## Étape 4 — Créer l'application dans AI Studio (le côté visible)

Comme pour Afrique Business :

1. Aller sur [aistudio.google.com](https://aistudio.google.com) → **Create new app**.
2. Importer le code du projet `soutramotor/` :
   - soit en connectant le dépôt GitHub du projet,
   - soit en créant l'app puis en y déposant les fichiers du dossier
     (`src/`, `public/`, `index.html`, `package.json`, `vite.config.ts`,
     `tailwind.config.js`, `postcss.config.js`, `tsconfig.json`).
3. AI Studio installe les dépendances (`npm install`) et construit l'app
   avec `npm run build` — le build doit passer sans erreur.

## Étape 5 — Variables d'environnement + publication

1. Dans AI Studio, ouvrir les **paramètres / secrets de l'application** et
   ajouter (voir [`.env.example`](.env.example)) :
   - `VITE_SUPABASE_URL` = l'URL du projet Supabase (étape 1)
   - `VITE_SUPABASE_ANON_KEY` = la clé anon / publishable (étape 1)
2. **Publier** l'application (bouton Deploy / Publish d'AI Studio).
3. Noter l'**URL publique** obtenue (du type `https://soutramotor.ai.studio`,
   ou le domaine personnalisé si on en branche un).
4. Contrôle immédiat : ouvrir l'URL sur un téléphone.
   - Si l'écran **« Configuration serveur manquante »** s'affiche : les
     variables ne sont pas prises en compte → les revérifier puis **republier**.
   - Si l'écran de connexion SOUTRAMOTOR s'affiche : tout est branché. ✅

## Étape 6 — Le compte administrateur de Marc

Le compte admin de production est le **numéro personnel de Marc :
+2250565242349**.

1. Dans l'application publiée, aller sur **Inscription** → rôle **Client**
   (le rôle n'a pas d'importance, c'est le drapeau admin qui compte) →
   numéro **+2250565242349**, nom de Marc, et **mot de passe défini par Marc**
   (il ne figure dans aucun fichier ni aucun document — uniquement connu de lui).
2. Dans Supabase → **SQL Editor**, exécuter :
   ```sql
   update public.profiles
     set is_admin = true, role = 'admin'
     where phone = '+2250565242349';
   ```
3. Se déconnecter puis se reconnecter dans l'app : Marc arrive directement
   sur l'**écran d'administration** (tableau de bord, livreurs, livraisons).

## Étape 7 — Tester le flux complet avec 2 téléphones

Checklist à dérouler dans l'ordre (téléphone A = client, téléphone B = livreur) :

**Comptes et abonnement**
- [ ] B : Inscription en **livreur** → compléter le profil livreur
      (immatriculation, ville, zone, photo, pièce d'identité).
- [ ] A : Inscription en **client**.
- [ ] B : onglet **Abonnement** → envoyer 2 000 F au numéro affiché
      (ou simuler pour le test) → **« J'ai payé »**.
- [ ] Admin (Marc) : onglet **Livreurs** → le paiement est « en attente » →
      **Valider +30 jours** → B voit « Abonnement actif ».

**Course complète**
- [ ] B : **Passer en ligne** + **Partager ma position** (GPS).
- [ ] A : **Nouvelle livraison** → poser les 2 points sur la carte, remplir,
      publier → noter le **code de confirmation à 4 chiffres** affiché.
- [ ] B : la demande apparaît dans **Demandes** → **Accepter** →
      **J'ai récupéré le colis** → **Je suis en route**.
- [ ] A : le livreur avance sur la carte **en temps réel**, barre de progression.
- [ ] B : saisir un **mauvais code** → message « Code incorrect — il vous
      reste X tentatives » (pas de blocage immédiat).
- [ ] B : **« Problème avec le code »** → A reçoit l'alerte dans le détail
      de la course ; B peut appeler le destinataire depuis l'écran.
- [ ] B : joindre la **photo du colis remis** (preuve), puis saisir le
      **bon code** → livraison validée, prix gagné affiché dans **Gains**.
- [ ] A : noter le livreur (étoiles) → la note apparaît chez B et dans l'admin.

**Filets de sécurité du code (à tester aussi)**
- [ ] Nouvelle course : B saisit **5 mauvais codes** → saisie bloquée,
      alerte rouge chez A → A clôture avec **« Confirmer la réception »**.
- [ ] Autre course bloquée : l'**admin** la clôture via **« Clôturer
      manuellement »** (motif obligatoire + case de vérification
      téléphonique) → le motif reste visible dans la liste des livraisons.

## Étape 8 — PWA : vérifier l'installation (sans Play Store)

La PWA est intégrée au build (manifeste + service worker générés par
`vite-plugin-pwa`, icônes dans `public/icons/`).

1. Ouvrir l'URL publique dans **Chrome (Android)**.
2. Dans l'app, l'écran d'accueil et le pied de page affichent le bouton
   **« 📲 Installer / Télécharger l'application »** :
   - si le navigateur propose l'installation → l'invite s'ouvre directement ;
   - sinon → les instructions s'affichent (menu ⋮ → « Installer
     l'application » / « Ajouter à l'écran d'accueil »).
3. Vérifier que l'icône **SOUTRAMOTOR** apparaît sur l'écran d'accueil et
   que l'app s'ouvre en plein écran, sans barre de navigateur.
4. iPhone : Safari → Partager → « Sur l'écran d'accueil » (Apple n'autorise
   pas l'invite automatique).

## Étape 9 — Générer l'APK Android et l'héberger

L'APK est une **coquille mince qui charge l'application hébergée** :
le contenu se met à jour tout seul (voir « Mises à jour » plus bas).

**Option A — PWABuilder (la plus simple, sans Android Studio) :**
1. Aller sur [pwabuilder.com](https://www.pwabuilder.com) → entrer l'**URL
   publique** de l'app (étape 5) → **Start**.
2. **Package For Stores** → **Android** → télécharger le package (APK signé
   + clé de signature). **Garder précieusement le fichier de clé** : c'est
   l'identité de l'app pour toutes les futures mises à jour de l'APK.

**Option B — Capacitor + Android Studio (configuration déjà prête) :**
1. Dans [`capacitor.config.ts`](capacitor.config.ts), remplacer
   `https://VOTRE-APP.ai.studio` par l'**URL publique réelle** (champ
   `server.url`). L'appId est déjà `ci.soutramotor.app`, nom `SOUTRAMOTOR`.
2. ```bash
   npm install
   npm run build
   npx cap add android
   npx cap sync
   npx cap open android
   ```
3. Dans Android Studio : **Build → Generate Signed App Bundle / APK** →
   créer le keystore (mot de passe à conserver !) → générer l'**APK release**.

**Héberger l'APK au même endroit que l'app :**
1. Placer le fichier dans le projet : **`public/apk/soutramotor.apk`**
   (le bouton « Télécharger l'APK Android » de l'app pointe déjà dessus).
2. Créer **`public/apk/version.json`** :
   ```json
   { "latestApkVersion": "1.0.0", "apkUrl": "/apk/soutramotor.apk" }
   ```
3. **Republier** dans AI Studio → l'APK est téléchargeable depuis l'app.
   (Si l'hébergement refuse les gros fichiers binaires : héberger l'APK
   ailleurs — GitHub Release, Drive en lien direct… — et changer l'adresse
   `APK_URL` dans `src/components/InstallApp.tsx`, puis republier.)

**Partage par Xender** : une fois l'APK sur un téléphone, il se transfère
par Xender/Bluetooth/WhatsApp comme n'importe quel fichier. À
l'installation, Android peut demander d'autoriser les « sources
inconnues » pour l'application émettrice : c'est normal hors Play Store.

## Étape 10 — Lot V4 : application niveau « PRO » (profil complet + fonctions uniques)

Le lot V4 ajoute, sans rien changer aux flux existants (commande v3, code de
confirmation, abonnement manuel Wave/MTN, Paystack) :

**Côté client — nouvel onglet « Profil » (esprit Yango, design SOUTRAMOTOR)**
- **Historique** : livraisons passées avec statut, prix, date, livreur et note donnée.
- **Mes adresses** : adresses favorites (Maison / Bureau / Autre, texte + point
  GPS géocodé), CRUD complet, applicables **en un toucher** dans le formulaire
  de commande (retrait et destination).
- **Assistance** : FAQ intégrée, bouton WhatsApp vers le support
  (0565242349, message pré-rempli), et **« Signaler un problème »** (aussi
  disponible dans le détail de chaque livraison) → table `support_reports`.
- **Paramètres** : modification du nom affiché, interrupteur de notifications
  locales (préférence sur l'appareil), déconnexion.
- **Sécurité** : explications sur le code de confirmation et le lien de suivi.

**Fonctions uniques**
- **Suivi public partageable** : chaque livraison a un jeton unique ; le client
  partage par WhatsApp un lien `https://soutramotor.ai.studio/suivi/<token>`
  qui affiche **sans compte** le statut et la position du livreur en direct.
  La page ne lit que la RPC `get_public_tracking` (aucune donnée privée :
  pas de téléphone, pas de code, pas de prix).
- **Garantie anti-annulation** : si un livreur annule une course acceptée
  (bouton « Annuler cette course », avant récupération), la demande repart
  automatiquement **en attente et prioritaire** (badge ⚡ côté client, tri en
  premier côté livreurs) ; l'annulation est comptée (`cancellations_count`)
  et le **taux d'annulation** est visible dans les statistiques du livreur
  et dans l'admin.
- **Parrainage livreur** : chaque livreur a un code parrain (affiché dans son
  onglet Abonnement, partage WhatsApp). Un filleul qui s'inscrit avec ce code
  offre **+7 jours** à son parrain lors de l'activation de son premier
  abonnement — validation manuelle admin **et** webhook Paystack (une seule
  fois par filleul, table `referrals`).
- **Codes promo abonnement** : l'admin crée des codes (jours offerts, nombre
  d'utilisations max, expiration) dans son onglet « Codes promo » ; le livreur
  les utilise dans son onglet Abonnement (RPC `redeem_promo_code`).
- **Compte entreprise** : section « SOUTRAMOTOR Entreprise » du profil client
  (vitrine + formulaire : entreprise, téléphone, volume estimé) → table
  `business_requests`, traitée par l'admin dans l'onglet « Support ».
  Pas de facturation automatique dans ce lot.

**Côté livreur** : onglet Gains enrichi de **statistiques** (livraisons
terminées total + ce mois, gains total + ce mois, note moyenne, taux
d'annulation, badge « Vérifié »).

### Ordre des opérations pour mettre le lot V4 en ligne

1. **Appliquer la migration** : Supabase Dashboard → **SQL Editor** → New
   query → coller tout [`supabase/migration_v4.sql`](supabase/migration_v4.sql)
   → **Run**. (Crée les colonnes/tables/RPC du lot ; les livraisons et
   livreurs existants reçoivent automatiquement leur jeton de suivi et leur
   code parrain.)
2. **Redéployer l'Edge Function « paystack-webhook »** avec le code à jour
   de [`supabase/functions/paystack-webhook/index.ts`](supabase/functions/paystack-webhook/index.ts)
   (toujours **sans vérification JWT**) : c'est elle qui applique le bonus
   parrainage +7 jours après un paiement Paystack. Sans ce redéploiement,
   le parrainage fonctionne quand même pour les validations manuelles admin.
3. **Republier l'application dans AI Studio** (le nouveau code V4) — aucun
   nouvel APK n'est nécessaire : l'APK charge la version web en ligne.
4. **Contrôles rapides après publication** :
   - Client : onglet Profil → ajouter une adresse → elle apparaît en puce
     dans « Nouvelle livraison » ; créer une course → « Partager le suivi »
     → ouvrir le lien dans un navigateur **sans être connecté** : le suivi
     doit s'afficher.
   - Livreur : accepter la course puis « Annuler cette course » → côté
     client, la demande est de nouveau « En attente » avec le badge
     ⚡ Prioritaire ; côté livreur, le taux d'annulation a augmenté.
   - Parrainage : noter le code parrain du livreur A ; inscrire un livreur B
     avec ce code ; valider l'abonnement de B (admin) → l'abonnement de A
     gagne 7 jours.
   - Promo : admin → Codes promo → créer `TEST7` (+7 jours) → livreur B,
     onglet Abonnement → « Utiliser » → la date de fin recule de 7 jours.
   - Support : client → Profil → Assistance → envoyer un signalement →
     il apparaît dans l'admin, onglet « Support ».

## Mises à jour

| Quoi | Comment | APK à régénérer ? |
|---|---|---|
| Écrans, textes, prix, règles métier | Modifier le code → **republier dans AI Studio** (la PWA se met à jour automatiquement, les données viennent de Supabase) | **Non** |
| Schéma / règles de sécurité base de données | Exécuter le SQL complémentaire dans Supabase | Non |
| Icône, nom, permissions natives, coquille | Régénérer l'APK (étape 9), incrémenter `APP_VERSION` dans `src/lib/version.ts` **et** `latestApkVersion` dans `public/apk/version.json`, remplacer `public/apk/soutramotor.apk`, republier | **Oui** — l'app détecte la nouvelle version et propose le téléchargement aux utilisateurs de l'ancien APK |

## Dépannage rapide

| Symptôme | Cause probable → action |
|---|---|
| Écran « Configuration serveur manquante » | Variables `VITE_SUPABASE_*` absentes ou app non republiée après leur ajout → étape 5 |
| « Un compte existe déjà avec ce numéro » à l'inscription | Le numéro a déjà un compte → se connecter ; mot de passe oublié → réinitialisation par l'admin dans Supabase → Authentication → Users |
| Inscription qui échoue sans message clair | Edge Function `register-user` non déployée → étape 3 ; vérifier aussi ses logs (Supabase → Edge Functions → register-user → Logs) |
| Le livreur ne voit aucune demande | Abonnement non actif/validé, mauvaise ville, ou pas encore « en ligne » ; l'admin vérifie l'onglet Livreurs |
| Le client ne voit pas le livreur bouger | Le livreur n'a pas activé « Partager ma position », ou GPS/autorisation de localisation refusée sur son téléphone |
| Code refusé alors qu'il semble bon | Vérifier le code dans le détail de la course côté client ; après 5 échecs la saisie est bloquée → confirmation par le client ou clôture admin (étape 7) |
| Le bouton d'installation n'ouvre pas d'invite | Normal sur iPhone et sur certains navigateurs : suivre les instructions affichées par le bouton |
| L'APK téléchargé ne s'installe pas | Autoriser les « sources inconnues » ; vérifier que le fichier n'a pas été renommé pendant le transfert Xender (il doit finir par `.apk`) |

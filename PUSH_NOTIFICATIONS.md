# SOUTRAMOTOR — Notifications push FCM (15 décembre 2026)

Alertes de nouvelles courses pour les livreurs (sonnerie + vibration +
fenêtre accepter/refuser 30 secondes, même téléphone verrouillé) et
suivi du client, via **Firebase Cloud Messaging (gratuit)** + Web Push
VAPID. Aucun service payant, aucun SMS, aucun frais pour les
utilisateurs. Supabase reste le backend principal.

> ⚠️ **Honnêteté** : le code est complet et testé en simulation, mais
> **aucune notification ne partira tant que la configuration Firebase
> ci-dessous n'est pas faite** (aucune clé n'a été inventée). Et on ne
> déclarera « ça marche » qu'après le test réel sur deux téléphones
> (protocole en fin de document).

## Comment ça marche (architecture)

1. Le dispatch existant (vagues 3/5/10, offre 30 s, acceptation
   atomique) crée une offre dans `delivery_offers` — **inchangé**.
2. Un déclencheur SQL (migration rang 20) met une notification en file
   dans `push_notifications` (dédupliquée : une par offre, une par
   changement de statut). Contenu : ville + prix seulement, jamais
   d'adresse, de téléphone ni de code de confirmation.
3. L'Edge Function `send-push` prend la file (claim atomique
   `FOR UPDATE SKIP LOCKED`), envoie via FCM HTTP v1 aux jetons du
   destinataire (`device_push_tokens`, invisibles en lecture directe),
   et trace le résultat : `sent` / `skipped` / `retry` / `failed`.
   Une offre de plus de 90 secondes n'est jamais sonnée en retard.
4. Déclenchement de l'envoi, deux voies :
   - **immédiate** : l'app du client appelle `send-push` juste après la
     création de la demande (et à chaque acceptation/refus/annulation) ;
   - **filet de sécurité** : un Database Webhook Supabase sur INSERT
     dans `push_notifications` appelle la même fonction (à configurer,
     étape 7 ci-dessous). Sans webhook, les vagues suivantes partent
     quand même dès qu'une app concernée agit ; avec webhook, tout part
     immédiatement même apps fermées.
5. Le client voit « Livreurs proches alertés (N) » **uniquement** si
   FCM a accepté N envois (RPC `get_delivery_push_status`). Jamais de
   faux compteur.
6. Jetons : enregistrés par l'app après autorisation (Android natif via
   Capacitor, Web/PWA via Firebase JS + VAPID), renouvelés
   silencieusement, supprimés à la déconnexion, désactivés si FCM les
   déclare morts. Maximum 10 appareils par compte.

## Configuration Firebase à faire par Marc (une seule fois, gratuit)

### 1. Créer le projet Firebase
- Aller sur https://console.firebase.google.com (compte Google de Marc).
- « Ajouter un projet » → nom `soutramotor` → Google Analytics
  **désactivé** (inutile) → créer. Plan **Spark (gratuit)** suffit :
  FCM est gratuit et illimité.

### 2. Application Android
- Dans le projet : « Ajouter une application » → Android.
- Nom du package : **`ci.soutramotor.app`** (exactement).
- Télécharger **`google-services.json`** et le placer dans
  `android/app/google-services.json` du dépôt (le build l'utilise
  automatiquement ; sans ce fichier l'APK se construit mais ne reçoit
  aucune notification native).
- Reconstruire l'APK (version 1.4, versionCode 5 déjà posés), le
  publier sur le site, puis mettre `public/apk/version.json` à
  `"latestApkVersion": "1.4"` **seulement quand le nouvel APK est en
  ligne** (sinon la bannière propose un APK pas encore disponible).
- Les livreurs doivent installer cette version 1.4 : l'ancien APK ne
  contient pas le plugin de notifications.

### 3. Application Web (PWA)
- « Ajouter une application » → Web (`</>`) → nom `soutramotor-web`.
- Copier l'objet `firebaseConfig` affiché et renseigner, dans les
  variables d'environnement du build (AI Studio / Vercel) :
  - `VITE_FIREBASE_API_KEY`
  - `VITE_FIREBASE_AUTH_DOMAIN`
  - `VITE_FIREBASE_PROJECT_ID`
  - `VITE_FIREBASE_MESSAGING_SENDER_ID`
  - `VITE_FIREBASE_APP_ID`
  (Ces valeurs sont publiques par conception ; la sécurité vient des
  règles serveur, pas de leur secret.)

### 4. Clé VAPID Web Push
- Paramètres du projet → Cloud Messaging → « Certificats push Web » →
  « Générer une paire de clés ».
- Copier la **clé publique** dans `VITE_FIREBASE_VAPID_KEY`.

### 5. Compte de service (clé privée serveur)
- Paramètres du projet → Comptes de service → « Générer une nouvelle
  clé privée » → un fichier JSON se télécharge.
- Mettre **tout le contenu JSON** dans le secret Supabase
  **`FCM_SERVICE_ACCOUNT_JSON`** (Dashboard Supabase → Edge Functions →
  Secrets). Ne jamais le mettre dans le code, le frontend, GitHub ou la
  discussion.

### 6. Secret de déclenchement
- Créer un secret Supabase **`PUSH_DISPATCH_SECRET`** : une longue
  chaîne aléatoire (32 caractères minimum). Elle sert uniquement au
  webhook/cron serveur.

### 7. Déploiement (même fenêtre, dans cet ordre)
1. Appliquer la migration **rang 20**
   (`supabase/migration_rang20_2026-12-15.sql`, ou ses chunks
   `supabase/deploiement-rang20-chunks/` dans l'ordre) dans l'éditeur
   SQL Supabase. Lire les contrôles finaux.
2. Déployer l'Edge Function **`send-push`** (verify_jwt = **true**,
   déjà épinglé dans `supabase/config.toml`).
3. Poser les secrets des étapes 5 et 6.
4. Republier l'app (ZIP racine) avec les variables `VITE_FIREBASE_*`.
5. Database Webhook : Dashboard Supabase → Database → Webhooks →
   « Create a new webhook » :
   - Table : `public.push_notifications`, événement : **INSERT**.
   - Type : HTTP Request, méthode POST, URL :
     `https://qvnhtxsyyjlzgujxhwap.supabase.co/functions/v1/send-push`
   - En-têtes : `Authorization: Bearer <clé service_role>` et
     `x-push-secret: <valeur de PUSH_DISPATCH_SECRET>`.
6. Publier l'APK 1.4 (étape 2) et bumper `version.json`.

Sans les secrets Firebase, l'Edge Function répond
`503 {configured:false}` et ne touche pas à la file : aucune fausse
alerte, les offres continuent d'arriver dans l'app ouverte (polling
5 s) comme avant.

## Test réel obligatoire (deux téléphones)

Ne pas annoncer la fonction avant ce test complet, avec un compte
client et un compte livreur validé + abonné + en ligne (GPS frais) :

1. Livreur : ouvrir l'app 1.4, activer les alertes (bandeau orange),
   passer en ligne. Client : créer une demande proche du livreur.
2. App livreur **ouverte** : fenêtre d'offre plein écran, prix,
   distance, compte à rebours 30 s, vibration.
3. App livreur **en arrière-plan** : notification + sonnerie.
4. Téléphone **verrouillé** : notification visible, toucher ouvre
   directement l'écran d'offre de cette course.
5. App **fermée normalement** (pas forcée) : notification reçue.
6. Répéter en **données mobiles** puis en **Wi-Fi**.
7. Refuser : la course part au livreur suivant (vague suivante),
   aucune pénalité.
8. Laisser expirer (30 s) : idem, et aucune sonnerie en retard.
9. Deux livreurs sollicités : un accepte, l'autre ne peut plus
   accepter la même course (message « déjà prise »).
10. Client : étapes du suivi exactes (enregistrée → recherche →
    alertés (N réel) → livreur trouvé → récupéré → livrée), sans
    jamais renvoyer la demande.
11. Notifications refusées dans les réglages Android : le bandeau
    rouge prévient le livreur, aucune alerte promise.

## Limites honnêtes

- **Arrêt forcé** de l'app par l'utilisateur (Réglages → Forcer
  l'arrêt) : Android bloque toute notification jusqu'à réouverture.
  Aucune application ne peut contourner ça, Yango compris.
- Certains téléphones (économiseurs de batterie agressifs) retardent
  les notifications : le livreur peut devoir autoriser SOUTRAMOTOR en
  « batterie sans restriction ».
- Sans autorisation de notifications, sans APK 1.4 (Android) ou sans
  configuration Firebase Web (PWA), il n'y a pas d'alerte écran
  verrouillé — l'app le dit clairement au lieu de le cacher.
- FCM « accepté » = remis à Google, pas une preuve que le téléphone
  l'a affiché. Le suivi client dit « alertés », pas « vus ».

## Fichiers de la mission

- `supabase/migration_rang20_2026-12-15.sql` (+ chunks) : tables
  `device_push_tokens`, `push_notifications`, RPC jetons/file/
  compteurs, déclencheurs offre + statut. Paiements, tarifs, dispatch
  et RLS existantes intacts.
- `supabase/functions/send-push/` : envoi FCM HTTP v1 (OAuth2 compte de
  service), logique testable (`logic.ts`, `logic.test.ts`).
- `src/lib/push.ts` : autorisation + enregistrement des jetons
  (Capacitor Android / Firebase Web + VAPID), ouverture de la course.
- `src/sw.ts` + `vite.config.ts` : service worker Web Push
  (injectManifest), affichage et clic notification.
- `src/views/CourierHome.tsx` : bandeau d'activation + fenêtre d'offre
  plein écran (réutilise `OfferCard` et l'acceptation atomique).
- `src/views/DeliveryDetail.tsx` : suivi client en étapes réelles.
- `src/store.tsx`, `src/App.tsx` : déclenchement des envois, lien
  direct `?delivery=`, réenregistrement des jetons, retrait à la
  déconnexion.
- Android : permission `POST_NOTIFICATIONS`, canaux
  `soutramotor_courses` (importance max) et `soutramotor_suivi`,
  plugin `@capacitor/push-notifications`, version 1.4 / code 5.

# SOUTRAMOTOR — Ordre canonique des migrations SQL

> ⚠️ **Ce fichier fait foi.** Les migrations de `supabase/` ne s'appliquent
> que dans l'ordre exact ci-dessous, une seule fois chacune sur une base
> donnée. « Idempotente » dans l'en-tête d'un fichier veut dire
> *ré-exécutable à sa place dans la chaîne sans casser les données* — pas
> *réapplicable n'importe quand*. Presque chaque fichier redéfinit des
> fonctions/triggers des fichiers précédents (`CREATE OR REPLACE`) :
> réappliquer un ancien fichier **après** les plus récents réécrase leurs
> correctifs et rouvre silencieusement des failles déjà fermées
> (régressions mesurées en simulation, audit complet n°2 du 14 déc. 2026 —
> voir plus bas). Aucun message d'erreur ne le signalera.

## Ordre canonique (22 fichiers)

| # | Fichier | Rôle | Notes d'ordre |
|---|---------|------|---------------|
| 1 | `schema.sql` | Schéma initial : tables, enums (dont `delivery_status`, 7 valeurs avec `a_restituer`), RLS, RPC de base (code de confirmation, confirmation client…). | Toujours en premier, base neuve uniquement. |
| 2 | `migration_v4.sql` | Suivi public, parrainage, codes promo, adresses favorites, signalements, demandes entreprise. | Son en-tête cite un fichier Paystack **absent du dépôt et abandonné** : ne pas le chercher ni l'appliquer, la chaîne est validée sans lui. |
| 3 | `migration_securite.sql` | Garde du bonus parrainage (paiement réel du filleul), trigger de protection des abonnements, contournement `service_role` pour les webhooks. | Son en-tête « préparée à l'avance » est périmé : elle fait partie de la chaîne. |
| 4 | `migration_saspay.sql` | Valeur d'enum `saspay`, tables `saspay_sessions` / `saspay_events` (idempotence des paiements). | Avant de déployer les Edge Functions SasPay. |
| 5 | `migration_expiration_15min.sql` | Expiration des demandes sans livreur après 15 minutes (+ tentative pg_cron). | Sa fonction d'expiration est redéfinie plus loin dans la chaîne (6, puis 9) : ne jamais la réappliquer après. |
| 6 | `migration_corrections_2026-12-14.sql` | Gros correctif de l'audit du 14 déc. : privilèges par colonne (code, téléphones, pièces illisibles en direct), RPC contact/documents/en-ligne/restitution/déverrouillage, suspension, heartbeat, idempotence SasPay, reset unique du badge vérifié. | Republier l'app qui utilise ces RPC dans la même fenêtre. |
| 7 | `migration_validation_avant_paiement.sql` | Validation du dossier **avant** paiement : refus explicite, gel des jours déjà payés, redéfinition de la validation admin et du profil livreur. | ⚠️ Réappliquée après le n°12, elle **rouvre l'activation manuelle d'abonnement par l'admin** (mesuré). |
| 8 | `migration_validation_ia.sql` | Validation automatique par IA : colonnes de statut de vérification, enregistrement des décisions IA, redéfinition de la validation admin et du profil livreur. | ⚠️ Réappliquée après le n°10, changer le verso de la pièce ne réinitialise plus le badge vérifié (mesuré). |
| 9 | `migration_dispatch_yango.sql` | Dispatch par vagues (offres aux plus proches, urgent solo, max 2 courses), acceptation par RPC uniquement, prix plancher serveur, garde code à 6 chiffres, colonne `speed`. | Republier l'app **en même temps** : après ce fichier, une demande n'est visible/acceptable que par les livreurs offerts. ⚠️ Le n°6 réappliqué après celui-ci recrée l'index « 1 course active » et désassignerait une 2ᵉ course active en production (mesuré). |
| 10 | `migration_piece_recto_verso.sql` | Pièce d'identité recto **et** verso obligatoires, RPC d'enregistrement du dossier, gel de la colonne `online` en écriture directe. | Avant de republier l'app (même fenêtre que le n°9 si les deux sont appliqués ensemble). |
| 11 | `migration_reparation_privileges.sql` | Re-grant du `SELECT`, colonne par colonne, sur toutes les colonnes **non** sensibles des tables lues par l'app (les sensibles restent illisibles : code, jeton de suivi, téléphone destinataire, photo/pièces, téléphone profil). | Après le n°10 (il couvre la colonne verso). Après le n°13, sa garde d'ordre bloque toute réapplication : re-granter après l'ajout d'une colonne = nouvelle migration en fin de chaîne. |
| 12 | `migration_sans_validation_manuelle_abonnement.sql` | Aucune validation manuelle d'abonnement : seul un paiement SasPay confirmé (webhook `service_role`) active. | Ne jamais réappliquer le n°7 après lui (réouverture de l'activation manuelle). |
| 13 | `migration_corrections_finales_2026-12-14.sql` | Corrections finales de l'audit complet n°2 : signatures RPC alignées sur l'app corrigée (restitution avec motif, déverrouillage, suspension, en-ligne), statut `a_restituer` et colonnes de restitution dans la chaîne, registre `schema_migrations`. | Ne jamais réappliquer un fichier antérieur après lui. Réapplication interdite après le n°14 (sa garde d'ordre lève une exception). En production, `a_restituer` existe déjà (ajouté à la main le 14 déc.) : l'`ALTER TYPE ... IF NOT EXISTS` du fichier est sans effet dans ce cas, c'est prévu. |
| 14 | `migration_audit_final_2026-12-14.sql` | Audit final : preuve SasPay exacte (2 000 F = montant session, sessions expired/cancelled acceptées sur paiement signé, refunded refusée, trace terminale durable, verrou checkout atomique), crédit différé au-delà du plafond 400 jours (aucun jour payé perdu), refus admin non contournable (historique, levée admin seule, empreinte vue), nom modifié = revalidation, état d'abonnement source unique `get_my_subscription_state`, ville canonique, rate-limit inscription durable, dispatch ouvert seulement après 3 vagues, promo 8 caractères min, GPS borné, plancher prix ×1,0 réaffirmé (10 km = 1 500 F). | Vérifie les prérequis 1→13 avant tout et n'enregistre le rang 14 qu'en fin de fichier : déploiement en chunks interrompu = réappliquer ce fichier depuis le début (idempotent), jamais un ancien. Redéployer les 4 Edge Functions et republier l'app dans la même fenêtre. Chunks : `supabase/deploiement-audit-final-chunks/` (concaténation identique au fichier, vérifiée par empreinte dans le manifeste du dossier). |

| 15 | `migration_rang15_2026-12-14.sql` | Correctifs bloquants audit final (soir du 14 déc.) : **C2** helpers purs (`soutra_strip_accents`, `soutra_normalize_name`…) accordés à `authenticated` — sans eux, les triggers security invoker de ville canonique faisaient échouer l'insert direct `deliveries` (création de course) en permission denied ; **C1** confiance d'écriture non posable par l'appelant — `soutra_is_trusted()` security invoker sur `current_user` (hors `anon`/`authenticated`), GUC `soutra.trusted` ignoré (il survivait à la RPC dans la même transaction, p. ex. GraphQL fonction + mutation : `is_admin`, prix et code modifiables), garde des helpers d'éligibilité explicite (soi/admin/service_role/sans JWT) et variantes internes `*_internal` révoquées aux rôles API pour le dispatch ; pg_graphql fermé à `anon`/`authenticated` si présent (révocation, pas de DROP EXTENSION). | Toujours en dernier. Vérifie les prérequis 1→14 avant tout et n'enregistre le rang 15 qu'en fin de fichier : déploiement en chunks interrompu = réappliquer ce fichier depuis le début (idempotent), jamais un ancien (réapplication du n°14 après le n°15 refusée par sa garde, mesuré). Contrat RPC inchangé : aucune republication d'app ni redéploiement d'Edge Function. Après application : confirmer pg_graphql fermé/désactivé au Dashboard (Database → Extensions, API Settings) — l'app n'utilise que PostgREST. Chunks : `supabase/deploiement-rang15-chunks/` (concaténation identique au fichier, vérifiée par empreinte dans le manifeste du dossier). |

| 16 | `migration_rang16_2026-12-14.sql` | Audit post-GPS : dispatch (vague vide non brûlée, top-up après refus/offline, ouverture après 120 s, ville/GPS cohérents), requeue réelle + exclusion définitive de l'annulant (`previously_cancelled`), avancement avec preuve de récupération (GPS ≤ 750 m ou confirmation client), confirmation réception seulement `en_route`, restitution confirmable par le client, déverrouillage code admin tracé, contacts fenêtrés 24 h, création encadrée (ville connue, rayon 55 km, distance 60 km, prix multiple de 50 entre plancher et plafond haversine ×2,2, affiché = stocké), preuve photo/adresses bornées, promo illimitée bornée par expiration, quota inscription CGNAT (IP 300/h, inconnue sans bucket), annuaire fermé, remboursement SasPay atomique idempotent, journal webhook à outcome final, checkout paid borné, throttle global. | Vérifie les prérequis 1→15 et n'enregistre le rang 16 qu'en fin de fichier. **Même fenêtre obligatoire** : redéployer les 4 Edge Functions, republier l'app, publier l'APK 1.3 (intents sur l'origine ai.studio). Chunks : `supabase/deploiement-rang16-chunks/` (concaténation identique au fichier, empreinte dans le manifeste). |
| 17 | `migration_rang17_2026-12-15.sql` | **Création de course réparée** (symptôme réel 15 déc. 00h03, « serveur en cours de mise à jour ») : `deliveries_insert_guard` générait code + jeton avec `gen_random_bytes` (pgcrypto) sous `search_path = public`, alors que Supabase pré-installe pgcrypto dans le schéma `extensions` → 42883 à chaque insertion depuis le rang 6. Aléa remplacé par `gen_random_uuid()` (pg_catalog), défaut `tracking_token` aligné, triggers d'insertion réaffirmés, contrôle final zéro `gen_random_bytes` dans les fonctions public. | Toujours en dernier. Vérifie les prérequis 1→16 et n'enregistre le rang 17 qu'en fin de fichier. **Aucune republication d'app ni redéploiement d'Edge Function** (contrat inchangé). Après application : lire les contrôles finaux (`pgcrypto_schema = extensions` confirme la cause) puis créer une vraie demande depuis l'app. Chunks : `supabase/deploiement-rang17-chunks/` (concaténation identique au fichier, empreinte dans le manifeste). |
| 18 | `migration_rang18_2026-12-15.sql` | **Privilèges résiduels des rôles API** (audit de confirmation du rang 17, simulation fidèle avec les default privileges Supabase `GRANT ALL` à anon/authenticated/service_role) : `authenticated` conservait TRUNCATE/REFERENCES/TRIGGER/MAINTAIN sur les tables créées sans révocation explicite (`subscriptions`, `saspay_sessions`, `couriers`, `deliveries`, `profiles`…) — la RLS ne bloque pas TRUNCATE. Révocation de ces privilèges sur toutes les tables public à public/anon/authenticated (MAINTAIN en SQL dynamique si PostgreSQL ≥ 17), ALL révoqué sur les séquences public, default privileges futurs nettoyés par rôle créateur modifiable (anon/public : rien sur futures tables/séquences/fonctions, révocation globale de l'EXECUTE à PUBLIC intégré incluse ; authenticated : patron RLS/RPC conservé sans les privilèges destructeurs), EXECUTE fermé à public/anon/authenticated sur toutes les fonctions à retour trigger (`refresh_courier_rating` incluse), helpers purs `soutra_city_center`/`soutra_point_in_city`/`soutra_price_cap` fermés à anon/public mais conservés à authenticated (garde d'insertion security invoker). `service_role` intact. | Toujours en dernier. Vérifie les prérequis 1→17 et n'enregistre le rang 18 qu'en fin de fichier. **Aucune republication d'app ni redéploiement d'Edge Function** (aucun droit légitime retiré). Après application : lire les contrôles finaux (compteurs à 0, `helpers_authenticated = 3` ; `defauts_anon_restants > 0` = rôle créateur non modifiable par la session, à traiter hors rejouage) puis parcours réel livreur test complet. Chunks : `supabase/deploiement-rang18-chunks/` (concaténation identique au fichier, empreinte dans le manifeste). |
| 19 | `migration_rang19_2026-12-15.sql` | **Réconciliation des colonnes** (erreur production 15 déc. 00h27-00h34 : `record "new" has no field "cancelled_at"` à l'INSERT `deliveries` — un trigger présent en production référence `new.cancelled_at`, colonne absente de la production et de toute la chaîne 1→18, inventaire fait : 26 tables/247 colonnes, 16 triggers finaux et toutes les écritures app/Edge cohérents avec le schéma du dépôt, la production a divergé) : `ADD COLUMN IF NOT EXISTS` des 247 colonnes du schéma final + `deliveries.cancelled_at` (timestamptz), définitions assainies (ni PK/unique/FK/check, NOT NULL seulement avec défaut) pour ne jamais échouer sur table peuplée, privilèges SELECT par colonne réparés type rang 11 (sensibles toujours illisibles), réaffirmations rang 15. No-op sur base conforme. | Toujours en dernier, **après le rang 18 enregistré** (garde §0). Vérifie les prérequis 1→18 et n'enregistre le rang 19 qu'en fin de fichier. **Aucune republication d'app ni redéploiement d'Edge Function.** Après application : lire les contrôles finaux (`colonnes_manquantes_restantes = 0`, `cancelled_at_presente = true`) puis créer une vraie demande client depuis l'app. Chunks : `supabase/deploiement-rang19-chunks/` (concaténation identique au fichier, empreinte dans le manifeste). |
| 20 | `migration_rang20_2026-12-15.sql` | **Notifications push FCM** (mission Marc 15 déc. : alertes de courses niveau Yango) : tables `device_push_tokens` (jetons FCM Android/Web, RLS, aucun accès direct) et `push_notifications` (file d'envoi dédupliquée par `dedupe_key`, service_role seul), RPC app `register_push_token`/`unregister_push_token`/`get_push_device_status` (auth.uid() imposé), déclencheurs offre de dispatch → alerte livreur (prix + ville seulement) et changement de statut → client, RPC service_role `claim_push_batch` (SKIP LOCKED)/`complete_push_notification`/`report_push_token_result`/`purge_push_notifications`, compteurs honnêtes `get_delivery_push_status`. Aucun paiement/tarif/dispatch/RLS existante touché. | Toujours en dernier, après le rang 19 enregistré. **Même fenêtre** : déployer l'Edge Function `send-push` (verify_jwt = true), poser les secrets Firebase (voir `PUSH_NOTIFICATIONS.md`), republier l'app, reconstruire l'APK 1.4 avec `google-services.json`. Sans secrets Firebase : file tracée en `skipped`, aucune fausse alerte. Chunks : `supabase/deploiement-rang20-chunks/` (concaténation identique au fichier, empreinte dans le manifeste). |
| 21 | `migration_rang21_2026-12-15.sql` | **Mot de passe oublié réel** : table `password_reset_attempts` (empreintes SHA-256, service_role seul) + RPC `password_reset_rate_limit_hit` (3/numéro/h, 10/IP/h). L'Edge Function `password-reset` envoie le lien Supabase Auth à l'e-mail de récupération enregistré (Brevo gratuit, secrets serveur). | Après rang 20. **Même fenêtre** : déployer `password-reset` (verify_jwt=false), poser secrets `BREVO_API_KEY` + `RESET_EMAIL_FROM`, autoriser l'URL de redirection `https://www.soutramotor.com/` dans Supabase Auth, republier l'app. Chunks : `supabase/deploiement-rang21-chunks/`. |
| 22 | `migration_rang22_2026-12-15.sql` | **Présence livreur / GPS frais / dispatch scopé** (intégration PR#1 `fix/courier-presence-guard`, 8 migrations horodatées consolidées en état final, intermédiaires contradictoires non rejoués) : garde de présence sur drapeau `verified` canonique (avant : `verification_status='verifie'` rejetait valide_admin/valide_ia, positions jetées en silence) + dossier/abonnement internes + throttle UPDATE seul (upsert = 1 créneau), GUC `soutra.trusted` non lu (rang 15/C1) ; éligibilité dispatch = GPS serveur frais < 2 min en plus de online/heartbeat ; `courier_set_online` = intention compatible (pas de `gps_required` serveur, l'app publie son fix avant et sait l'afficher) ; `get_dispatch_status` contrôle propriétaire/participant AVANT de déclencher le dispatch, `get_my_offers` réservé aux livreurs disponibles, `subscription_active_for_courier` gardé par `soutra_helper_allowed` (lecture seule) ; `search_path=pg_catalog` sur les fonctions plancher de prix (valeurs inchangées, 10 km = 1 500/2 250 F) ; dispatch : offres des inéligibles/GPS périmé supersédées avant comptage, RPC publique scopée (client en attente ou livreur éligible, throttle 5 s). Paiements SasPay/MTN/Wave, activation d'abonnement, push rang 20 et reset rang 21 intacts. | Toujours en dernier, après le rang 21 enregistré. **Même fenêtre** : republier l'app (confirmation honnête du statut dispatch, fix publié avant passage en ligne, plus d'appel client au dispatch global). Aucune Edge Function à redéployer. Après application : lire les contrôles finaux (`rang_22_enregistre=true`, `dispatch_anon=false`, `dispatch_interne_authenticated=false`, `triggers_presence_guard=1`, planchers 1500/2250) puis parcours réel : livreur en ligne → commande client → offre reçue. Chunks : `supabase/deploiement-rang22-chunks/` (concaténation identique au fichier, empreinte dans le manifeste). |

## Hors chaîne — ne jamais appliquer dans un déploiement

- `annulation_commande_fantome_2026-12-12.sql` (dans `supabase/`) :
  correctif de **données** ponctuel, déjà exécuté le 12 déc. 2026
  (annulation de la commande fantôme « Bateau »). Pas une migration.
- `supabase/archive/migration_plancher_prix.sql` : ancien plancher de prix
  par trigger de rejet (2 déc.), **remplacé** par le plancher serveur du
  n°9. L'appliquer ajouterait un second mécanisme contradictoire.
- `supabase/archive/migration_vie_privee.sql` : anciennes policies
  vie privée (2 déc.), préparées avant les privilèges par colonne du n°6
  et le dispatch du n°9. L'appliquer casserait des lectures actuelles de
  l'app. Toute reprise de ce chantier = nouvelle migration en fin de
  chaîne, après test réel à deux téléphones et décision de Marc.
- Tout fichier `.sql` à la racine du dépôt ou non cité ci-dessus :
  interdit d'application. Le test de contrat le signale.

## Régressions mesurées si on réapplique hors ordre

Simulation de l'audit complet n°2 (14 déc. 2026), chaîne complète appliquée
puis un fichier rejoué hors ordre :

- n°1 après la chaîne → code de confirmation et téléphone **relisibles en
  direct**, acceptation directe des courses rouverte.
- n°2 après la chaîne → bonus de parrainage **sans paiement** du filleul
  rouvert.
- n°6 après le n°9 → index « 1 course active » recréé : une 2ᵉ course
  active serait désassignée en production.
- n°7 après le n°12 → **activation manuelle d'abonnement par l'admin
  rouverte** (alors que la règle de Marc est : paiement SasPay confirmé =
  activation automatique, rien d'autre).
- n°8 après le n°10 → changer le verso de la pièce ne réinitialise plus le
  badge vérifié.
- n°14 après le n°15 → **refusé par la garde d'ordre du n°14** (mesuré en
  simulation) ; sans elle, il révoquerait `soutra_strip_accents` à
  `authenticated` (C2 : création de course cassée) et restaurerait la
  confiance GUC `soutra.trusted` (C1 : triggers neutralisables dans la
  même transaction qu'une RPC).

## Procédure de déploiement

### Base neuve (nouveau projet Supabase)

1. Appliquer les fichiers **1 → 22 dans l'ordre**, un par un, dans
   Supabase Dashboard → SQL Editor, en vérifiant le succès de chacun
   avant de passer au suivant. Ne pas coller plusieurs fichiers dans une
   seule exécution.
2. Déployer les Edge Functions (`register-user`, `saspay-create-checkout`,
   `saspay-webhook`, `verify-courier-documents`) et poser les secrets
   (dont `GEMINI_MODEL=gemini-3.5-flash-lite` — le défaut du code doit
   aussi être cette valeur, vérifié par le test de contrat).
3. Republier l'app dans la même fenêtre que les n°9 et n°10.
4. Lancer les tests (voir ci-dessous), puis le parcours réel de bout en
   bout avec un compte test : inscription livreur → validation IA →
   paiement → en ligne → commande → offre → livraison avec code.

### Base existante (production)

1. **Ne jamais rejouer la chaîne entière** « par sécurité », ni un ancien
   fichier « pour être sûr » : c'est exactement ce qui crée les
   régressions ci-dessus.
2. Une correction = un **nouveau fichier** ajouté **en fin de chaîne**
   (n°22, n°23…), jamais inséré au milieu, et on ne modifie pas un fichier
   déjà appliqué en production. Dans le même changement : ajouter le
   fichier à la liste de `scripts/test-contrat-app-sql.mjs` et à ce
   manifeste.
3. Avant d'appliquer : sauvegarde / point de restauration, fenêtre calme,
   test de contrat vert.
4. Appliquer le nouveau fichier seul, vérifier son succès, redéployer les
   Edge Functions concernées et republier l'app si le contrat change
   (RPC, colonnes, statuts) — dans la même fenêtre.
5. Contrôle après coup : parcours livreur test + un paiement test si la
   zone paiement/abonnement est touchée.

### Écart production/dépôt du 14 déc. 2026 — résolu par le n°13

La valeur d'enum `a_restituer`, d'abord ajoutée à la main en production
le 14 déc., est entrée dans la chaîne avec le n°13 : un redéploiement
depuis le dépôt seul ne casse plus les chargements. Le test de contrat
échoue si l'app utilise un statut absent de l'enum SQL — c'est voulu.

## Réparation du registre `schema_migrations`

Les rangs 14 et 15 vérifient leurs prérequis avant tout et refusent de s'enregistrer
si le registre est incomplet ou incohérent. Procédure de réparation,
dans l'ordre, sans jamais supprimer ni baisser un rang (le trigger
`schema_migrations_guard` l'interdit ; le contourner par `DROP TRIGGER`
est un geste de propriétaire réservé à une réparation documentée,
jamais un raccourci de déploiement) :

1. **Diagnostiquer** : `select name, rank, applied_at from
   public.schema_migrations order by rank;` et comparer à l'ordre
   canonique ci-dessus. Vérifier aussi les objets réels (tables
   `saspay_sessions`, `couriers.id_card_back_url`, RPC
   `ai_claim_verification`, enums `a_restituer`/`saspay`) : le registre
   ne doit jamais affirmer ce que la base ne contient pas.
2. **Rang manquant mais objets présents** (migration appliquée avant
   l'existence du registre, ou enregistrement interrompu) : après
   vérification des objets de cette migration, insérer la ligne
   manquante avec son nom et rang exacts, une par une, en commençant
   par le plus petit rang. Ne jamais insérer un rang dont les objets
   sont absents : appliquer d'abord le fichier correspondant, dans
   l'ordre.
3. **Rang 14 ou 15 présent mais déploiement interrompu** : impossible
   par construction (ces rangs ne s'enregistrent qu'en fin de fichier),
   sauf insertion manuelle. Dans ce cas, réappliquer le fichier du rang
   concerné en entier (idempotent ; pour le rang 14,
   `migration_audit_final_2026-12-14.sql`, seulement si le rang 15 n'est
   pas encore appliqué — sinon sa garde refuse, à raison), vérifier ses
   SELECT de contrôle finaux, puis redéployer les Edge Functions si le
   rang 14 est concerné. Ne pas effacer la ligne du registre.
4. **Nom/rang incohérent** (autre fichier au rang 14 ou 15, doublon) :
   arrêter le déploiement, identifier le fichier réellement appliqué
   via les objets présents, et ne corriger le registre qu'après cette
   identification. En cas de doute, repartir de la sauvegarde.
5. Après toute réparation : relancer le test de contrat et la
   simulation de chaîne, puis le parcours réel livreur test.

## Vérification automatique

```bash
node scripts/test-contrat-app-sql.mjs   # contrat app ↔ SQL ↔ fonctions
node scripts/test-dispatch.mjs          # logique dispatch
deno test supabase/functions/verify-courier-documents/logic.test.ts \
          supabase/functions/saspay-create-checkout/logic.test.ts \
          supabase/functions/saspay-webhook/logic.test.ts \
          supabase/functions/register-user/logic.test.ts
npm install --no-save @electric-sql/pglite   # ponctuel, hors app
node supabase/tests/simulation-chaine-sql.mjs  # chaîne 1→19 simulée (pgcrypto dans extensions + default privileges Supabase, fidélité production) + sondes authenticated + parcours complet
```

Le test de contrat vérifie notamment que chaque fichier `supabase/*.sql`
est dans l'ordre ci-dessus, qu'aucun `.sql` ne traîne à la racine, et que
ce manifeste cite les fichiers dans l'ordre canonique. Il doit être
**vert avant tout déploiement** ; rouge = on ne déploie pas, on corrige
le code ou on ajoute la migration manquante en fin de chaîne.

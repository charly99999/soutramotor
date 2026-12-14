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

## Ordre canonique (13 fichiers)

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
| 13 | `migration_corrections_finales_2026-12-14.sql` | Corrections finales de l'audit complet n°2 : signatures RPC alignées sur l'app corrigée (restitution avec motif, déverrouillage, suspension, en-ligne), statut `a_restituer` et colonnes de restitution dans la chaîne, registre `schema_migrations`. | Toujours en dernier. Ne jamais réappliquer un fichier antérieur après lui. En production, `a_restituer` existe déjà (ajouté à la main le 14 déc.) : l'`ALTER TYPE ... IF NOT EXISTS` du fichier est sans effet dans ce cas, c'est prévu. |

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

## Procédure de déploiement

### Base neuve (nouveau projet Supabase)

1. Appliquer les fichiers **1 → 13 dans l'ordre**, un par un, dans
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
   (n°14, n°15…), jamais inséré au milieu, et on ne modifie pas un fichier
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

## Vérification automatique

```bash
node scripts/test-contrat-app-sql.mjs   # contrat app ↔ SQL ↔ fonctions
node scripts/test-dispatch.mjs          # logique dispatch
```

Le test de contrat vérifie notamment que chaque fichier `supabase/*.sql`
est dans l'ordre ci-dessus, qu'aucun `.sql` ne traîne à la racine, et que
ce manifeste cite les fichiers dans l'ordre canonique. Il doit être
**vert avant tout déploiement** ; rouge = on ne déploie pas, on corrige
le code ou on ajoute la migration manquante en fin de chaîne.

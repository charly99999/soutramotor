# SOUTRAMOTOR — Passation à ChatGPT (15 déc. 2026, mise à jour 00h52)

## Le projet
SOUTRAMOTOR : livraison moto Côte d'Ivoire, 0 % commission, livreurs paient 2 000 FCFA/mois et gardent 100 % du prix des courses. Site : https://www.soutramotor.com

## Où toucher (noms exacts)
- **Code** : GitHub `charly99999/soutramotor` (branche main). App React/TypeScript/Vite à la racine (src/), SQL dans supabase/, Edge Functions dans supabase/functions/.
- **Base de données** : Supabase, projet `qvnhtxsyyjlzgujxhwap`. SQL Editor pour les migrations, Logs → Postgres pour les erreurs, Edge Functions pour les 4 fonctions.
- **Hébergement site** : Vercel, projet `soutramotor` (déploie automatiquement depuis GitHub main, racine du repo).
- **Création/publication app** : AI Studio, app `f0c17a03-684b-46d1-be80-7d63326a0c91` (https://soutramotor.ai.studio). Upload Zip avec les fichiers à la RACINE du ZIP (jamais de dossier parent), Save, Publish, puis sync GitHub. Ne jamais synchroniser de fichier .env.
- **Paiement** : SasPay (abonnement 2 000 F, activation 100 % automatique par webhook, aucun bouton manuel).
- **Validation identité IA** : Gemini `gemini-3.5-flash-lite`, Edge Function `verify-courier-documents`, automatique sans bouton, recto+verso obligatoires, jamais de refus définitif automatique.

## Règles de Marc (ne pas enfreindre)
- Validation IA 100 % automatique, AUCUN bouton « lancer la vérification ».
- AUCUN bouton « Valider +30 jours » : l'admin valide l'identité seulement, SasPay active l'abonnement automatiquement.
- Pièce d'identité recto + verso obligatoires. Code de confirmation livraison : 6 chiffres.
- Prix : Standard = plafond 50 F de (600 + 90 × km), minimum 800 F ; Urgent = Standard × 1,5, minimum 1 200 F. Prix affiché = prix enregistré.
- Tout doit être vrai et fonctionnel, rien de décoratif ni inventé. Interfaces en français.

## État au 15 déc. 00h52 (final de la nuit)
- Paiement SasPay réel testé par Marc : activation automatique OK, abonnement actif 30 jours, livreur Mario en ligne GPS OK.
- Migrations SQL : chaîne 1→19 APPLIQUÉE en production (confirmé 00h52). Rang 18 (sécurité privilèges) et rang 19 (réconciliation colonnes, dont `deliveries.cancelled_at` manquante en prod) exécutés ; contrôle final rang 19 : `rang_19_enregistre = true`, `cancelled_at_presente = true`, `colonnes_manquantes_restantes = 0`, code/téléphone destinataire/photo toujours illisibles en direct. Commit GitHub rang 19 : c493a5c, AI Studio et GitHub synchronisés, aucun .env poussé.
- RESTE OUVERT (ne pas déclarer réglé) : `defauts_anon_restants = 12` signalé au rang 18, et la PREUVE par une vraie commande client depuis l'app (le trigger citant `cancelled_at` ne doit plus bloquer l'insertion) — Marc reteste quand il peut, Mario en ligne doit recevoir l'offre. Ne pas recruter massivement avant ce test complet réussi.
- Ordre des migrations : supabase/ORDRE_MIGRATIONS.md. Chunks de déploiement dans supabase/deploiement-rangXX-chunks/.
- Edge Functions (JWT) : verify-courier-documents ON, saspay-webhook OFF, saspay-create-checkout ON, register-user OFF. Modifications rang 18 (webhook/checkout/register) à redéployer si pas fait.
- Dernier bug connu : création de course client échouait (`record "new" has no field "cancelled_at"`) → corrigé par le rang 19 appliqué, à retester en réel : commande client → offre au livreur Mario en ligne → acceptation → livraison code 6 chiffres.
- Tests : simulation chaîne SQL fidèle Supabase (pgcrypto dans schéma `extensions`, default privileges) dans supabase/tests/simulation-chaine-sql.mjs ; contrat app↔SQL scripts/test-contrat-app-sql.mjs ; dispatch scripts/test-dispatch.mjs.

## Pièges connus
- pgcrypto est dans le schéma `extensions` sur Supabase : ne jamais appeler gen_random_bytes sans qualification avec search_path=public (utiliser gen_random_uuid()).
- La production a divergé du dépôt par transcriptions manuelles : toujours vérifier les logs Postgres après un test réel.
- AI Studio crée des .env internes : ne jamais les synchroniser sur GitHub.
- APK Android Capacitor v1.3 à reconstruire pour l'intent geo: (choix d'app localisation WhatsApp).

## Addendum 15 déc. 02h25 (après la passation de 00h52)
- **Dépôt GitHub PUBLIC temporairement** (01h05, ordre de Marc pour que ChatGPT lise) : « après on va le rend privé » — remettre `charly99999/soutramotor` en privé dès que ChatGPT a fini. ChatGPT Codex Connector installé 02h25 avec écriture (code, branches, PR, workflows) sur ce seul dépôt, aucun autre.
- **Webhook SasPay DÉSACTIVÉ** par SasPay après échecs d'envoi (capture de Marc 01h21). Réactivation tentée 01h54–01h59 dans app.saspay.me : « Erreur serveur », statut resté « Désactivé » après 4 clics « Activer », journal sans nouvelle livraison (dernier échec 01h16). Tant qu'il est désactivé, un paiement livreur risque de ne pas activer l'abonnement automatiquement. Marc (01h24) : attendre que ChatGPT finisse, ensuite Muse rebranche ; réessayer ou support SasPay.
- **Notifications push FCM (rang 20) : construites, NON déployées.** Code + migration rang 20 + Edge `send-push` + guide `PUSH_NOTIFICATIONS.md` + ZIP `soutramotor-push-rang20-root.zip` prêts, tests simulation verts. Marc a arrêté le déploiement le 02h05 (« Je veux pas de simulation... laisse tomber chatGPT va faire ») : ne rien déployer sans son nouvel ordre. Firebase gratuit encore à créer (aucune clé inventée), donc aucune notification réelle possible avant configuration + test vrais téléphones. Alerte voulue par Marc (capture 02h05) : orange « NOUVELLE COURSE ! », prix, délai 30 secondes, gros boutons ACCEPTER / REFUSER, avec sonnerie.
- Preuve par vraie commande client toujours en attente (voir état 00h52) ; pas de recrutement massif avant.

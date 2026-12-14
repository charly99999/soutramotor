# SOUTRAMOTOR — Validation automatique par IA : déploiement

Demande Marc (14 déc. 2026) : « l'IA doit s'occuper de ça, vérifier
honnêtement et valider ».

## Ce que l'IA vérifie vraiment

À l'envoi du dossier (et à chaque changement de plaque/photo), l'Edge
Function `verify-courier-documents` envoie photo + pièce à **Gemini vision**
et contrôle : visage présent et lisible sur la photo, visage + texte lisibles
sur la pièce, type de document (CNI/permis), **ressemblance des deux
visages**, **nom lu sur la pièce vs nom du compte**, format de plaque
plausible.

Décision (seuils prudents, `logic.ts`) :

| Cas | Décision |
|---|---|
| Visages ≥ 85/100 **et** nom exact **et** CNI/permis **et** plaque plausible **et** score global ≥ 85 | ✅ **Validé automatiquement** (badge + dégel des jours payés) |
| Doute quelconque (ressemblance faible, nom différent/partiel, document non reconnu, plaque inhabituelle) | 🟠 **À vérifier par l'admin** — Marc tranche dans l'admin, **jamais de refus définitif automatique** |
| Pas de visage / image illisible ou vide | 🟡 **Documents à renvoyer** — message guidé au livreur, il renvoie mieux et relance |
| Clé Gemini absente, quota épuisé, erreur IA | 🟠 Repli honnête **à vérifier par l'admin**, raison écrite dans la trace |

**Limite honnête** : l'IA compare les images entre elles et lit le nom ;
elle ne peut **pas** vérifier l'authenticité d'une CNI auprès de l'État
ivoirien. Une fausse pièce bien faite avec la bonne photo peut passer —
c'est pourquoi Marc voit méthode/score/raisons dans l'admin et peut
toujours **révoquer ou suspendre**. Anti-abus : 5 contrôles IA / 24 h /
livreur. Paiement toujours bloqué tant que non vérifié.

Confidentialité : pièces jamais publiques (lecture serveur uniquement),
envoi à Google Gemini uniquement pour le contrôle, mention ajoutée aux
CGU/confidentialité et à la page de présentation.

## Déploiement (ordre strict, après corrections + validation avant paiement)

1. **SQL** : appliquer `supabase/migration_validation_ia.sql` dans le SQL
   Editor Supabase (après `migration_corrections_2026-12-14.sql` et
   `migration_validation_avant_paiement.sql`). Idempotente.
2. **Clé Gemini gratuite** : créer la clé sur https://aistudio.google.com/apikey
   (compte Google de Marc, palier gratuit), puis la poser en **secret
   Supabase** — jamais dans le code, jamais dans l'app, jamais en clair
   dans un message :
   - Dashboard Supabase → Edge Functions → Secrets → `GEMINI_API_KEY` = la clé
   - ou CLI : `supabase secrets set GEMINI_API_KEY=... --project-ref qvnhtxsyyjlzgujxhwap`
   - optionnel : `GEMINI_MODEL` (défaut **`gemini-3.5-flash-lite`** — ne pas
     remettre `gemini-2.5-flash`, fermé aux nouveaux projets : 404 systématique)
   Sans cette clé, tout fonctionne en repli « vérification par l'admin ».
3. **Edge Function** : déployer `verify-courier-documents`
   (`supabase functions deploy verify-courier-documents --project-ref qvnhtxsyyjlzgujxhwap`,
   ou via le Dashboard : Edge Functions → Deploy new function, coller
   `index.ts` + `logic.ts`). JWT requis : épinglé dans
   `supabase/config.toml` (`verify_jwt = true`, pas de `--no-verify-jwt`).
4. **App** : republier le ZIP (AI Studio Upload Zip + Publish, puis sync
   GitHub → Vercel comme d'habitude).
5. **Test réel** : un dossier test avec vraie photo + vraie pièce →
   badge automatique ou passage admin selon le score ; vérifier la trace
   dans l'admin (méthode IA, score, raisons).

## Protections (audit n°2 du 14 déc. 2026, C5/C6/C7)

- **Modèle par défaut `gemini-3.5-flash-lite`** dans le code : un
  redéploiement sans secret `GEMINI_MODEL` ne retombe plus sur un modèle
  fermé (404). Le secret peut rester, il doit valoir la même chose.
- **Refus admin non contournable** : si Marc a refusé le dossier
  (`verification_status='refuse'` ou `verification_refused_at`), l'IA ne
  relance aucun contrôle sur le même dossier. Le livreur doit renvoyer un
  dossier **changé** (nouvelle photo/pièce : le SQL réinitialise alors le
  statut) ou Marc lève le refus. Le hash du dossier est revérifié après
  l'appel Gemini : un dossier modifié pendant le contrôle ne reçoit
  jamais la décision prise sur l'ancien.
- **Compteur anti-abus par réservation** : la trace de l'essai est
  insérée avant l'appel Gemini puis comptée (5 / 24 h / livreur) ; les
  requêtes simultanées ne passent plus toutes, et un compteur illisible
  bloque prudemment (repli admin, aucun appel). Durcissement SQL futur
  possible : RPC de réservation atomique + alignement de
  `ai_verification_attempts_today` sur `details.count_attempt`.
- **Erreurs Gemini transitoires non comptées** : 429/404/5xx, clé
  invalide (403), timeout 30 s, réseau, réponse illisible ⇒ repli admin
  **enregistré** mais essai **non brûlé** (`count_attempt=false`).
- **« Validé » seulement si prouvé** : le retour de
  `ai_record_verification` est lu et `verified=true` relu en base avant
  d'annoncer le badge au livreur.
- **Anti-injection** : nom/plaque délimités et nettoyés dans le prompt,
  consigne d'ignorer toute instruction dans les images, et concordance du
  nom tranchée **en code** (`compareNames`) à partir du nom lu sur la
  pièce — le modèle ne peut pas fabriquer un « nom exact ».

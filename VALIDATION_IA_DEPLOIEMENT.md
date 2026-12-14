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
   - optionnel : `GEMINI_MODEL` (défaut `gemini-2.5-flash`)
   Sans cette clé, tout fonctionne en repli « vérification par l'admin ».
3. **Edge Function** : déployer `verify-courier-documents`
   (`supabase functions deploy verify-courier-documents --project-ref qvnhtxsyyjlzgujxhwap`,
   ou via le Dashboard : Edge Functions → Deploy new function, coller
   `index.ts` + `logic.ts`). JWT requis (pas de `--no-verify-jwt`).
4. **App** : republier le ZIP (AI Studio Upload Zip + Publish, puis sync
   GitHub → Vercel comme d'habitude).
5. **Test réel** : un dossier test avec vraie photo + vraie pièce →
   badge automatique ou passage admin selon le score ; vérifier la trace
   dans l'admin (méthode IA, score, raisons).

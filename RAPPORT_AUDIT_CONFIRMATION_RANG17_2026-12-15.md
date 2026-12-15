# SOUTRAMOTOR — Audit de confirmation après rang 17 (15 déc. 2026, nuit)

## Verdict
**Utilisable après déploiement du correctif rang 18 + app/Edge de ce ZIP, puis test réel avec Marc.**
Le rang 17 déployé répare bien la commande client. L'audit a trouvé une faille de privilèges
(TRUNCATE) invisible sans fidélité Supabase complète, corrigée en rang 18, plus des
durcissements app/Edge. Rien n'est déployé par cet audit.

## Erreur critique trouvée → corrigée (rang 18)
Simulation fidèle Supabase renforcée (default privileges GRANT ALL à anon/authenticated
posés avant la chaîne) : après 1→17, `authenticated` gardait TRUNCATE/references/trigger
sur une partie des 26 tables (subscriptions, saspay_sessions, couriers, deliveries,
profiles…). RLS ne bloque pas TRUNCATE : un compte connecté pouvait vider ces tables.
Correctif `supabase/migration_rang18_2026-12-15.sql` (388 lignes, idempotente, garde
d'ordre, 2 chunks concaténation sha256 vérifiée) : révocations tables/séquences,
default privileges futurs (schéma + global EXECUTE), fonctions retour-trigger fermées,
helpers purs fermés à anon (authenticated conservé). Matrice finale à zéro partout.

## App/UI/GPS — 12 groupes de défauts corrigés (11 fichiers)
Autocomplete (spinner bloqué, suggestions rouvertes après choix, zéro résultat silencieux),
partage localisation silencieux/périmé, libellés d'adresse périmés sur nouveau point
(6 endroits), changement de ville re-géocodant les anciens libellés, bannière GPS hors
ligne, heartbeat transmis avant passage en ligne, message GPS livreur faux, zoom iOS
champs <16px, overflow horizontal, code 6 chiffres éditable bloqué, re-choix même photo
inerte (13 inputs), test-gps-share réparé. Scan boutons : 0 inerte. UI 360px sans
largeur fixe excessive.

## Edge/paiement/IA — 3 durcissements (4 fichiers)
Payloads JSON non-objets : crash → 400 propre (webhook, register). Références/id
numériques SasPay normalisés (rapprochement qui ratait → retry sans fin). Devise
non-chaîne dans preuve PAID : crash → refus propre + test de régression.
Vérifié conforme : JWT épinglés (verify ON, checkout ON, webhook OFF, register OFF),
IA gemini-3.5-flash-lite auto sans bouton, seuils 85, jamais refus définitif, refus
admin non contournable, validation avant paiement, SasPay exact 2000 idempotent.

## Preuves (relancées sur état final)
- Simulation chaîne 1→18 fidèle Supabase (pgcrypto extensions + default privileges) :
  **167 ok, 0 échec**, dont parcours authenticated complet (dossier recto/verso,
  validation, abonnement SasPay webhook, en ligne GPS, commande, dispatch/offre,
  acceptation, récupération, livraison code 6 chiffres, restitution, expiration 15 min)
  et TRUNCATE réel refusé.
- Contrat app↔SQL : vert (57 RPC, 38 fonctions, 276 colonnes, chaîne 18).
- Dispatch 19/19. GPS/share 13/13. Edge 40/40. tsc 0 erreur. Build OK.

## Déploiement parent, dans l'ordre
1. SQL rang 18 (2 chunks assemblés, une exécution, lire contrôles finaux ; vérifier
   `defauts_anon_restants`).
2. App ZIP racine → Publish → sync GitHub → vérifier bundle www.
3. Edge Functions modifiées (saspay-webhook, saspay-create-checkout + logic,
   register-user) — JWT inchangés.
4. Test réel avec Marc : commande client, offre Mario, livraison code.
Recrutement massif seulement après test réel réussi.

## Limites honnêtes
Audit statique + simulations, pas d'appareil réel. Exposition TRUNCATE réelle en prod
dépend des default privileges du projet (à confirmer, correctif sans risque).
Default privileges supabase_admin modifiés seulement si session membre/superuser.

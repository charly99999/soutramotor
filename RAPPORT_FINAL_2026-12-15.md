# SOUTRAMOTOR — Rapport final mission 15 décembre 2026 (rang 20 + 21)

**Rien n'a été déployé par ce travail** (le parent déploie). Aucun paiement
touché, aucune donnée réelle modifiée, aucun service payant, aucun secret
dans le code/frontend/GitHub, aucune clé inventée.

## Réconciliation des versions
- Branche ChatGPT `feat/fcm-foundation` : **absente de GitHub** au contrôle
  (seul `main` rang 19, commit c493a5c). Son build Vercel aperçu avait échoué ;
  rien à récupérer, le code local rang 20 (push complet) est la référence.
- GitHub `main` = rang 19. Local = rang 20 (push) + rang 21 (mot de passe
  oublié). Écarts GitHub à nettoyer au déploiement : fichiers parasites à la
  racine `migration_plancher_prix.sql`, `migration_vie_privee.sql`,
  `metadata.json`, dossier imbriqué `soutramotor/` (ancien). L'Upload Zip
  n'efface pas ces fichiers : les supprimer dans AI Studio/GitHub.
- Android Capacitor chargeait `soutramotor.ai.studio` : **aligné sur le site
  officiel** `https://www.soutramotor.com/?shell=1.4` (package
  `ci.soutramotor.app` inchangé, version 1.4 / code 5).

## 1. Notifications push — code terminé, NON prouvées sur téléphone
Rang 20 inchangé et revérifié : tables jetons/file dédupliquée, déclencheurs
offre (prix+ville, aucune adresse/téléphone) et statut client, Edge
`send-push` FCM HTTP v1 priorité HIGH TTL 30 s, canaux Android
`soutramotor_courses`/`soutramotor_suivi`, permission POST_NOTIFICATIONS,
fenêtre d'offre plein écran 30 s accepter/refuser atomiques, suivi client
honnête (« alertés N » seulement si FCM a accepté). Alerte demandée par Marc
(orange « NOUVELLE COURSE ! », prix, 30 s, ACCEPTER/REFUSER, sonnerie) =
celle construite. **Manque pour partir en réel** : `google-services.json`
(absent du workspace), variables `VITE_FIREBASE_*` + VAPID, secrets Supabase
`FCM_SERVICE_ACCOUNT_JSON` + `PUSH_DISPATCH_SECRET`, Database Webhook,
APK 1.4 installé chez les livreurs. Détail : `PUSH_NOTIFICATIONS.md`.
Sans configuration : `503 configured:false`, aucune fausse alerte.

## 2. Synchronisation AI Studio / GitHub / Vercel / Android
État réel : GitHub main rang 19 < local rang 21 ; Vercel production sert
main (rang 19) ; AI Studio = dernière publication rang 19 ; Android 1.3
distribué charge le web en ligne. Synchronisation = le déploiement parent
(ZIP final → AI Studio Publish → sync GitHub sans .env → Vercel auto →
vérifier bundle www → migrations rang 20 puis 21 → Edge Functions
`send-push` + `password-reset` → secrets → APK 1.4).

## 3. Connexion / sécurité
Audit : inscription/connexion téléphone, session persistante + refresh,
rôles, RLS + privilèges par colonne (code/téléphones/pièces illisibles),
RPC gardées, Edge JWT épinglés dans `supabase/config.toml` (ajout
`password-reset` verify_jwt=false avec protections internes). Aucun mot de
passe en clair. Restent connus : pas de SMS OTP (décision Marc, squat de
numéro possible, libération admin), `defauts_anon_restants=12` (rôle
créateur Supabase, hors rejouage), webhook SasPay désactivé côté SasPay
(« Erreur serveur », activation automatique à risque tant que non
réactivé — ne pas toucher aux paiements sans Marc).

## 4. Mot de passe oublié — réparé (rang 21), test réel restant
Avant : aucun lien, support WhatsApp seulement (comptes téléphone, e-mail
Auth synthétique inaccessible). Maintenant : écran connexion numéro +
e-mail de récupération → Edge Function `password-reset` vérifie le couple
exact en base, génère le lien Supabase Auth (redirection
`https://www.soutramotor.com/`), l'envoie à l'e-mail de récupération via
Brevo gratuit (secrets `BREVO_API_KEY`, `RESET_EMAIL_FROM`), réponse
générique anti-énumération, rate-limit durable 3/numéro/h + 10/IP/h
(empreintes SHA-256, table service_role seul). Page nouveau mot de passe :
confirmation, 8 caractères min, lien expiré/déjà utilisé expliqué.
Sans secrets Brevo : 503 honnête + repli support affiché. **À faire au
déploiement** : compte Brevo gratuit + expéditeur vérifié, secrets, URL de
redirection autorisée dans Supabase Auth (Authentication → URL
Configuration : Site URL `https://www.soutramotor.com`, Redirect URLs
`https://www.soutramotor.com/**`), puis test réel complet avec un compte
ayant un e-mail de récupération. Non testé en réel ici : ne pas annoncer
« ça marche » avant.

## 5. GPS et dispatch
Inchangés (vagues 3/5/10, offre 30 s, acceptation atomique, éligibilité
vérifié+abonné+en ligne+GPS frais < 2 min, refus gratuit, expiration
15 min). Tests dispatch 19/19. Preuve réelle commande client → offre Mario
toujours à faire après déploiement rang 19 déjà appliqué.

## 6. Sécurité — corrigé / restant
Corrigé : reset sans énumération ni fuite, secrets serveur uniquement,
textes « aucun lien automatique » supprimés partout. Restant : voir §3 +
remettre le dépôt GitHub en privé après ChatGPT, réactiver webhook SasPay.

## 7. Build Android
Version 1.4/code 5 posée, plugin push synchronisé, canaux + permission OK.
APK 1.4 **non construit ici** (pas de Java/Android SDK dans cet
environnement, et `google-services.json` absent : un APK sans lui ne
recevrait aucune notification). Ne pas remplacer l'APK 1.3 distribué par un
APK non signé ; `public/apk/version.json` reste à 1.3 jusqu'à l'APK 1.4 en
ligne, signé avec la clé de production existante.

## 8. Site officiel
https://www.soutramotor.com sert toujours la production rang 19 (non
redéployée par ce travail). Après déploiement parent : vérifier le bundle
www et le parcours réel.

## 9. Paiements
**Aucune modification** : SasPay, MTN Money, Wave, webhooks, tarifs,
commissions, abonnements intacts (aucun fichier paiement touché).

## 10. Blocages / actions Marc ou parent
1. Firebase projet `soutramotor` : app Android `ci.soutramotor.app` →
   `google-services.json` ; app Web → `VITE_FIREBASE_*` ; clé VAPID ;
   compte de service → secret `FCM_SERVICE_ACCOUNT_JSON` ;
   `PUSH_DISPATCH_SECRET`.
2. Brevo gratuit : clé API + expéditeur vérifié → secrets `BREVO_API_KEY`,
   `RESET_EMAIL_FROM` ; URL redirection Supabase Auth (voir §4).
3. Déploiement même fenêtre : ZIP final, migrations rang 20 puis 21
   (chunks + contrôles finaux), Edge `send-push` (JWT on) +
   `password-reset` (JWT off), Database Webhook push, nettoyage fichiers
   parasites GitHub, APK 1.4 signé + `version.json`.
4. Tests réels deux téléphones (push ouverte/arrière-plan/verrouillé/
   fermée, mobile+Wi-Fi, refus/expiration, double acceptation) + test
   mot de passe oublié complet + vraie commande Mario.
5. Réactiver webhook SasPay (support si « Erreur serveur » persiste),
   remettre dépôt GitHub en privé.

## Tests exécutés ici
- `npx tsc --noEmit` OK ; `npm run build` OK (service worker push généré).
- Contrat app↔SQL OK (chaîne 21 fichiers, 29 tables, 60 appels RPC).
- Dispatch 19/19. Logique password-reset OK (Node).
- Simulation SQL chaîne 1→21 fidèle Supabase : **185 ok, 0 échec**
  (dont rang 20 push et rang 21 rate-limit 3/h + table illisible).
- Scan : aucun secret serveur dans le frontend.

# SOUTRAMOTOR — Intégration Paystack (abonnement livreur automatique)

Objectif : le livreur paie son abonnement de **1 500 F** directement dans
l'application via Paystack (MTN MoMo, Wave, Orange Money, carte) et son
abonnement s'active **automatiquement (+30 jours)** dès la confirmation du
paiement — sans validation manuelle de l'admin. Le paiement manuel
(transfert direct vers le 0565242349 + bouton « J'ai payé ») reste en
place comme solution de secours.

> État au 2026-11-18 à 13:33 : **déployé en mode test** — webhook enregistré,
> migration appliquée, secret installé, fonctions paystack-init et
> paystack-webhook en ligne. Restent : republication de l'app avec le bouton
> « Payer maintenant », paiement test de bout en bout, puis passage en live
> après la conformité Paystack (0/4, à remplir par Marc). Mise en ligne
> initialement prévue jeudi 19 matin, **avancée à aujourd'hui (2026-11-18)**
> à la demande de Marc (« on doit faire tout aujourd'hui », 13:16).

---

## 1. Architecture

```
┌────────────┐  1. « Payer maintenant »   ┌──────────────────┐
│  App       │ ─────────────────────────▶ │ Edge Function    │
│  (livreur) │   JWT + { courier_id }     │ paystack-init    │
│            │ ◀───────────────────────── │                  │
│            │   { authorization_url }    └────────┬─────────┘
└─────┬──────┘                                     │ 2. POST /transaction/initialize
      │ 3. redirection navigateur                  ▼   (clé secrète, montant fixé
      ▼                                        ┌──────────────┐    serveur : 150000 XOF)
┌──────────────┐   4. paiement MoMo/Wave/      │  Paystack    │
│ Page hébergée│      Orange/carte, PIN        │              │
│ Paystack     │ ─────────────────────────────▶│              │
└─────┬────────┘                               └──────┬───────┘
      │ 5. retour navigateur (callback_url            │ 6. webhook POST
      │    + ?reference=… — INFORMATIF seulement)     ▼   charge.success (signé)
      ▼                                        ┌──────────────────┐
┌────────────┐   7. temps réel / refresh       │ Edge Function    │
│  App       │ ◀────────────────────────────── │ paystack-webhook │
│  abonnement│   abonnement « actif »          │ → +30 jours      │
│  actif     │                                 └──────────────────┘
└────────────┘
```

Règles de sécurité qui structurent l'ensemble :

- **L'activation ne dépend JAMAIS du retour navigateur** (falsifiable),
  uniquement du webhook `charge.success` dont la signature est vérifiée.
- Le **montant est fixé côté serveur** (paystack-init) et **revérifié côté
  webhook** : 150 000 (voir §3) et devise `XOF`, `metadata.purpose =
  'subscription'`, `metadata.courier_id` = le livreur à activer.
- **paystack-init vérifie le JWT** et refuse tout `courier_id` différent
  de l'utilisateur connecté : un livreur ne paie que pour lui-même.
- **Idempotence** : la référence Paystack est unique dans
  `payment_events` ; un webhook rejoué (Paystack réessaie, l'utilisateur
  recharge…) ne rajoute jamais 30 jours une seconde fois. Un traitement
  en échec est marqué `failed` et **retenté** au prochain envoi Paystack.

## 2. Fichiers

| Fichier | Rôle |
|---|---|
| `supabase/functions/paystack-init/index.ts` | Crée la transaction Paystack (JWT vérifié, montant serveur), renvoie `authorization_url`. |
| `supabase/functions/paystack-webhook/index.ts` | Reçoit les événements, vérifie la signature HMAC-SHA512, active l'abonnement (+30 j). **À déployer avec `--no-verify-jwt`.** |
| `supabase/migration_paystack.sql` | À exécuter une fois : valeur d'enum `payment_method = 'paystack'` + table `payment_events` (journal + idempotence). |
| `src/store.tsx` | `startPaystackSubscription()` (invoke + redirection) et `refreshData()`. |
| `src/views/CourierHome.tsx` | Bouton « Payer maintenant — activation immédiate » au-dessus du transfert direct ; au retour Paystack (`?reference=`), ouverture de l'onglet Abonnement + refresh répétés. |
| `src/types.ts` | `paymentMethod` accepte `'paystack'`. |

Les abonnements payés via Paystack portent `payment_method = 'paystack'`
(choix délibéré : l'enum historique `wave / mtn_money / orange_money`
décrit les transferts directs ; le canal exact du paiement Paystack —
`mobile_money`, `card` — et le payload complet sont conservés dans
`payment_events.channel` / `payment_events.raw` pour le support).

## 3. Point d'attention n° 1 — le montant XOF chez Paystack

Le XOF n'a **pas de sous-unité**, mais la documentation officielle
Paystack (API Reference → « Supported currency ») impose quand même de
**multiplier le montant par 100** : *« While there is no subunit for XOF,
developers must multiply the amount by 100 regardless. »*

- Abonnement 1 500 F → `amount: 150000`, `currency: 'XOF'` à
  l'initialisation.
- Le webhook reçoit `data.amount = 150000` : c'est cette valeur qui est
  comparée (`EXPECTED_AMOUNT = 1500 * 100` dans les deux fonctions).
- Ne jamais « corriger » en 1500 : la transaction serait de 15 F.

## 4. Variables d'environnement / secrets

Côté **Edge Functions** (Supabase → Project Settings → Edge Functions →
Secrets, ou `supabase secrets set`) :

| Secret | Valeur | Obligatoire |
|---|---|---|
| `PAYSTACK_SECRET_KEY` | `sk_test_…` puis `sk_live_…` (Dashboard Paystack → Settings → API Keys & Webhooks) | ✅ |
| `SUPABASE_URL` | Fourni automatiquement par Supabase | auto |
| `SUPABASE_SERVICE_ROLE_KEY` | Fourni automatiquement par Supabase | auto |

⚠️ La clé secrète Paystack ne doit **jamais** apparaître dans le code de
l'app, dans un fichier du dépôt, ni dans un zip AI Studio. Seules les
Edge Functions la lisent. En cas de fuite : régénérer la clé dans le
Dashboard Paystack et mettre à jour le secret.

Aucun secret nouveau côté application (la clé « publishable » Supabase
existante suffit : `functions.invoke` attache le JWT du livreur).

## 5. Mise en service (dans l'ordre)

### Étape 0 — Compte Paystack
1. Créer le compte sur https://dashboard.paystack.com (formule
   **Starter** : pièce d'identité + compte Mobile Money personnel +
   justificatif d'adresse — pas de RCCM).
   ⚠️ La liste officielle Paystack CI demande « CNI ou passeport » ;
   si seul un permis de conduire est disponible, le tenter à
   l'activation — en cas de refus, la CNI (ONECI) débloquera.
2. Dashboard → **Settings → API Keys & Webhooks** : relever la **Secret
   Key de test** (`sk_test_…`).

### Étape 1 — Migration base de données
Supabase Dashboard (projet `qvnhtxsyyjlzgujxhwap`) → SQL Editor →
exécuter **`supabase/migration_paystack.sql`** en entier.
( Si erreur de transaction sur l'`ALTER TYPE`, exécuter sa ligne seule,
puis le reste. )

### Étape 2 — Secret + déploiement des fonctions
```bash
supabase secrets set PAYSTACK_SECRET_KEY=sk_test_XXXXXXXX
supabase functions deploy paystack-init
supabase functions deploy paystack-webhook --no-verify-jwt   # ⚠️ indispensable
```
Le `--no-verify-jwt` est vital : Paystack n'envoie pas de JWT Supabase ;
sans lui, chaque webhook serait rejeté avant même la vérification de
signature (qui, elle, reste obligatoire et stricte).

### Étape 3 — Déclarer le webhook chez Paystack
Dashboard Paystack → **Settings → API Keys & Webhooks** → Webhook URL :
```
https://qvnhtxsyyjlzgujxhwap.supabase.co/functions/v1/paystack-webhook
```

### Étape 4 — Republier l'application
Réimporter le code dans AI Studio et republier (procédure habituelle,
voir DEPLOIEMENT.md) — l'APK n'a pas besoin d'être reconstruit : il
charge la version web en ligne.

### Étape 5 — Test en mode test (clés `sk_test_`)
1. Se connecter comme livreur de test, onglet **Abonnement**.
2. « Payer maintenant — activation immédiate » → page Paystack → payer
   avec le moyen de test proposé par Paystack.
3. Vérifier : retour dans l'app sur l'onglet Abonnement, abonnement
   **actif +30 jours** en quelques secondes ; ligne `subscriptions` avec
   `payment_method = 'paystack'` ; ligne `payment_events` avec
   `outcome = 'processed'`.
4. Contre-tests : rejouer le même webhook depuis le Dashboard Paystack
   (Transactions → resend) → aucun jour supplémentaire ; signature
   falsifiée → 401 (visible dans les logs de la fonction).

### Étape 6 — Passage en production
1. Terminer l'activation du compte Paystack (KYC Starter) pour obtenir
   les clés **live**.
2. `supabase secrets set PAYSTACK_SECRET_KEY=sk_live_XXXXXXXX`
   (la Webhook URL ne change pas).
3. Faire un premier vrai paiement de 1 500 F avec un compte livreur
   réel et contrôler l'activation + le reversement sur le compte Mobile
   Money de Marc (délai de reversement selon Paystack).

## 6. Points d'attention

- **Signature webhook** : HMAC-SHA512 calculée sur le **corps brut** de
  la requête (jamais sur le JSON re-sérialisé), comparée en temps
  constant au header `x-paystack-signature`. Ne pas « parser puis
  re-stringifier » le corps avant la vérification.
- **E-mail synthétique** : Paystack exige un e-mail pour initialiser ;
  celui du compte (`phone…@soutramotor.app`) est utilisé comme simple
  identifiant. Aucun reçu Paystack ne parviendra au livreur par e-mail :
  sa preuve est l'abonnement actif dans l'app (+ le reçu de l'opérateur
  Mobile Money).
- **Retour dans l'APK** : la redirection sort vers le navigateur/WebView
  système puis revient par `callback_url` sur `https://soutramotor.ai.studio/`.
  À tester sur le téléphone réel de Marc lors de l'étape 5 (comportement
  WebView Capacitor) ; le repli reste le site web dans le navigateur.
- **Webhook en échec** : si la base est injoignable, la fonction répond
  500 → Paystack réessaie automatiquement ; l'événement resté `failed`
  (ou `received`) sera retraité, celui en `processed` ignoré.
- **Montants dans `payment_events`** : `amount_subunits` est en
  sous-unités Paystack (150000 = 1 500 F) — ne pas le confondre avec des
  francs lors des rapports.
- **Fallback manuel** : si Paystack est indisponible, l'écran propose
  toujours « Autre moyen : transfert direct » (Wave / MTN Money vers le
  0565242349 + « J'ai payé » → validation admin classique).
- **Frais** : Paystack prélève sa commission sur chaque paiement avant
  reversement (voir grille CI en vigueur dans le Dashboard) ; le prix
  affiché au livreur reste 1 500 F.

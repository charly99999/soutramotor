# SOUTRAMOTOR — Dossier lancement après le test réussi du 24 novembre 2026

Préparé le 2026-11-24 à 12h35 (Africa/Abidjan), après le test à 2 téléphones réussi par Marc à 12h02.
Ne rien publier, ne rien lancer, ne pas construire la validation SMS aujourd'hui — Marc a dit « attend pas aujourd'hui » le 2026-11-24 à 09h43 pour la SMS, et le lancement attend toujours son feu vert.

## Ce qui vient de changer

- **Test à 2 téléphones RÉUSSI le 2026-11-24 à 12h02** (« c'est bon, marche Bien ») : commande client (compte Client Test 0700000002), acceptation livreur (Livreur Test 0700000001), suivi GPS, code de confirmation. Le compte admin ne peut pas commander — il ne voit que le tableau de bord.
- **Associé trouvé le 2026-11-24 à 11h46** : un ami de Marc va s'associer et fera le RCCM. Avec ce RCCM, un prestataire de paiement redevient possible — « soit paystack où un autre ».
- Le blocage « test complet » est donc levé. Il ne reste que 3 choses avant le lancement : (1) RCCM de l'associé, (2) prestataire branché dessus, (3) feu vert de Marc pour publier les vidéos et lancer le recrutement.

## Solidité / capacité — chiffres corrigés et vérifiés

L'assistant avait dit le matin « quelques centaines en même temps ». Voici les limites officielles Supabase, vérifiées le 2026-11-24 :

| | Gratuit (actuel) | Pro (25 $/mois) |
|---|---|---|
| Comptes actifs / mois (Auth) | 50 000 | 100 000 |
| Connexions temps réel simultanées (GPS en direct) | **200** | **500** |
| Base de données | 500 Mo | 8 Go |
| Projet en pause après inactivité | Oui, après 7 jours sans activité | Non + sauvegardes quotidiennes |

Sources : https://supabase.com/docs/guides/realtime/limits (200 gratuit / 500 Pro) et pages tarifs Supabase (Pro 25 $/mois, 50 000 MAU gratuit).

Ce que ça veut dire, franchement :
- **Des milliers d'inscrits : aucun problème** — la limite n'est pas le nombre de comptes, c'est le nombre de personnes connectées *en même temps* avec le GPS en direct.
- **Au démarrage, le gratuit tient** tant que moins de 200 clients + livreurs sont en ligne simultanément. Au-delà, les nouvelles connexions temps réel sont refusées.
- **Passer en Pro avant le lancement officiel est le choix sûr** : 25 $/mois, pas de pause du projet, 500 connexions simultanées, sauvegardes. On peut monter ensuite par paliers (Pro sans plafond de dépenses : 10 000 connexions).
- Rivaliser avec Yango ne se joue pas sur cette base technique — elle peut grandir par paliers. La différence, c'est le nombre de livreurs et le budget pub. L'arme de SOUTRAMOTOR reste le modèle : zéro commission + 1 500 F/mois.

## Prestataire de paiement — le choix à faire avec l'associé

### Option A — Paystack (recommandée en premier)
- **Déjà construit et testé** : intégration Paystack dans `~/workspace/soutramotor/PAYSTACK_INTEGRATION.md` — fonctions `paystack-init` et `paystack-webhook` déployées, paiement test réussi le 2026-11-18 à 19h56, abonnement Livreur Test activé automatiquement jusqu'au 18 décembre 2026. Passer en réel = remplacer la clé `sk_test_…` par `sk_live_…` dans le secret Supabase, rien à reconstruire.
- **Frais en Côte d'Ivoire (grille officielle Paystack)** : Mobile Money (Wave, MTN MoMo, Orange Money) **1,95 % HT** ; cartes locales 3,2 % HT ; cartes internationales 3,8 % HT. Sur 1 500 F : environ **29 F de frais**, soit ~1 471 F nets par abonnement.
- **Point à connaître** : les abonnements récurrents Paystack ne fonctionnent que par carte, pas par Mobile Money. Pour SOUTRAMOTOR ça va : chaque mois, le livreur clique « Payer maintenant » et paie ses 1 500 F — l'activation +30 jours est automatique à chaque paiement, comme le test l'a prouvé.
- **Dossier entreprise à préparer** (guides Paystack CI) : RCCM, documents fiscaux DGI, pièce d'identité du dirigeant, compte bancaire ivoirien **au nom de l'entreprise**. À vérifier sur le tableau de bord Paystack au moment de l'inscription — la liste exacte peut évoluer.
- **Pourquoi l'ancien compte ne suffit pas** : le compte « SOUTRAMOTOR » (Business ID 2114173, Starter) créé le 2026-11-18 n'a jamais été activé pour les transactions réelles et a été abandonné le 2026-11-23, après le refus lié au dossier de Marc seul (sans RCCM, pièce au nom du frère). Avec l'associé, il faut un dossier propre au nom de l'entreprise / de l'associé — à confirmer dans le tableau de bord : nouveau compte entreprise, ou mise à jour de l'ancien.

### Option B — CinetPay (plan B si Paystack refuse encore)
- Agrégateur né à Abidjan : Wave, Orange Money, MTN MoMo, Moov + cartes, en une seule intégration. KYC : immatriculation + pièce du gérant + compte de règlement, délai annoncé 2 à 5 jours ouvrés, reversement J+1 à J+3.
- **Frais : chiffres contradictoires selon les sources** (1,5–2 % d'un côté, 2,9–3,5 % de l'autre) — ne pas décider sur un taux sans la grille écrite de CinetPay.
- **Coût caché : il faudrait construire une nouvelle intégration** (fonctions webhook + écran de paiement), comme on l'a fait pour Paystack. Donc : essayer Paystack d'abord avec le RCCM, garder CinetPay en repli.

### Option C — Validation automatique par SMS (en attente, ne pas construire aujourd'hui)
- Design déjà écrit dans `~/workspace/soutramotor/SMS_VALIDATION_DECISION.md` (module intégré dans l'appli, matching par numéro de transaction unique — le problème du livreur qui paie avec un autre numéro est réglé).
- Marc a reporté la construction le 2026-11-24 à 09h43. Ne pas relancer sans son GO explicite. Elle reste utile si aucun prestataire n'aboutit.

## Checklist RCCM / lancement — qui fait quoi

**Associé (RCCM) :**
- [ ] RCCM de l'entreprise (Guichet Unique CEPICI)
- [ ] Documents fiscaux DGI
- [ ] Pièce d'identité du dirigeant (celui dont le nom sera sur le compte Paystack)
- [ ] Compte bancaire ivoirien au nom de l'entreprise (c'est là que Paystack reversera, jour ouvré suivant)

**Marc + Muse (dès le RCCM prêt) :**
- [ ] Créer / activer le compte Paystack entreprise avec ce dossier
- [ ] Basculer la clé secrète Supabase de `sk_test_…` vers `sk_live_…`
- [ ] Faire un vrai paiement test de 1 500 F avec un compte livreur réel, vérifier activation + reversement
- [ ] Passer Supabase en Pro (25 $/mois) avant le lancement officiel
- [ ] Feu vert de Marc → seulement alors publier les vidéos (marketing 41 s + recrutement livreurs 56 s, déjà prêtes) et lancer le recrutement

## Deux questions à trancher avec l'associé (avant d'ouvrir le compte Paystack)

1. **Au nom de qui est l'entreprise ?** (associé seul, ou Marc + associé ?) — c'est ce nom qui doit figurer partout : RCCM, pièce d'identité, compte bancaire, compte Paystack. Le refus de Paystack venait justement d'un mélange de noms.
2. **Qui reçoit l'argent des abonnements ?** Le reversement Paystack ira sur le compte bancaire de l'entreprise — comment Marc et son associé se partagent-ils ensuite les 1 500 F par livreur ?

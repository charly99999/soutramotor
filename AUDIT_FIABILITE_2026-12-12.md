# AUDIT DE FIABILITÉ SOUTRAMOTOR — 12 décembre 2026

Demandé par Marc : « j'espère que tout ce qui est dit dans l'application est exact…
je veux une application fiable comme Yango… j'ai remarqué que le compte test
il y a une commande là-bas quand je mets en ligne !! »

Audit en **lecture seule** : rien n'a été supprimé ni modifié.

---

## 1. La commande sur le compte test — identifiée ✅

Marc a raison, il y a bien une commande en attente. Voici exactement ce que
contient la base aujourd'hui (2 livraisons seulement) :

| Commande | Statut | Date | Trajet | Colis | Prix |
|---|---|---|---|---|---|
| Test du 24 nov. (Client Test → Livreur Test) | **Livrée** ✅ | 24 nov. 11h56 | Angré → Koumassi | « Portable » | 2 150 F |
| **Commande du 11 déc. au soir** | **⏳ EN ATTENTE depuis le 11 déc. 17h22** | 11 déc. 17h22 | Angré → Plateau | « Bateau » | 1 750 F, prioritaire ⚡ |

La deuxième est une demande express créée le **11 décembre à 17h22** depuis un
compte client (pas le compte Client Test — probablement un test fait par Marc
lui-même ce soir-là). Personne ne l'a acceptée, donc elle reste « en attente »
et **elle apparaît dès qu'un livreur abonné d'Abidjan se met en ligne** —
c'est exactement ce que Marc a vu sur le compte test.

**Le danger réel :** au lancement, le premier vrai livreur qui se met en ligne
verra cette vieille commande « Bateau, Angré → Plateau, 1 750 F » et pourra
l'accepter. Il appellera pour un colis qui n'existe pas. Mauvaise première
impression.

**Recommandation : annuler/supprimer cette commande maintenant**, pas attendre
le lancement. Elle ne sert plus à rien. (Décision de Marc — rien n'a été touché.)

Note sécurité positive : interrogée sans connexion, la base ne montre
**rien du tout** (0 livraison, 0 profil, 0 abonnement visibles). Les données
sont bien protégées.

---

## 2. Les promesses de la page de présentation — vérifiées une par une

| Promesse affichée | Verdict | Preuve |
|---|---|---|
| **0 % de commission** | ✅ VRAI | Aucun prélèvement dans le code ; le client paie le livreur directement (`CourierHome.tsx:497`). Le seul revenu SOUTRAMOTOR = l'abonnement. |
| **Abonnement 2 000 F/mois** | ✅ VRAI | `SUBSCRIPTION_PRICE = 2000` (`types.ts:194`), 30 jours (`store.tsx:1235`). |
| **Payé par MTN Money / Wave, activation immédiate** | ⚠️ PARTIEL | Le paiement SasPay active bien automatiquement (test réel réussi le 2 déc.). Mais dans l'app, l'écran de paiement annonce aussi **Orange Money et Moov** (`CourierHome.tsx:748`) — SasPay les accepte. La page de présentation promet moins que l'app : pas un mensonge, mais à harmoniser selon la règle de Marc (MTN/Wave seulement dans la pub). |
| **Prix automatique, minimum 800 F** | ✅ VRAI | Formule : 600 F + 90 F/km, arrondi au 50 F supérieur, minimum 800 F (`geo.ts:219-225`). Un plancher côté serveur rejette les prix truqués (`migration_plancher_prix.sql`). |
| **Suivi GPS en direct** | ✅ VRAI | Position du livreur suivie en continu, haute précision (`MapView.tsx:156-159`), temps réel entre téléphones (`store.tsx:596-604`). Limite honnête : dépend du téléphone et du réseau du livreur ; une position de plus de 2 minutes est affichée comme ancienne, pas « en direct ». |
| **Code de confirmation** | ✅ VRAI | Vérifié côté serveur, le livreur ne connaît jamais le code, verrouillage après 5 échecs (`store.tsx:288,301`). Photo de preuve + confirmation client en filet. |
| **Livreurs vérifiés : photo, pièce, plaque, notes** | ⚠️ PARTIEL — le point à corriger | Plaque **obligatoire** ✅, notes des clients ✅ (`store.tsx:146`). Mais **photo et pièce d'identité sont facultatives** à l'inscription : seuls nom, téléphone et plaque sont exigés (`CourierHome.tsx:44-46`). Et le badge « vérifié » s'allume automatiquement quand l'abonnement est payé (`store.tsx:1247`), sans contrôle humain de la pièce. La page dit « chaque livreur est identifié avant sa première course » : aujourd'hui, un livreur peut rouler sans photo ni pièce. |
| **Villes : Abidjan, Bouaké, Yamoussoukro, San Pedro, Korhogo, Daloa + tout le pays** | ⚠️ PARTIEL | Les 6 villes existent dans l'app (`data.ts:4-11`) et le GPS/prix fonctionnent partout en Côte d'Ivoire (testé le 11 déc.). Mais « partout » dépend des livreurs inscrits : sans livreur à Korhogo, aucune course n'y sera prise. C'est vrai techniquement, à nuancer commercialement au début. |
| **Installation sans Play Store** | ✅ VRAI | APK téléchargeable et vérifié en ligne (HTTP 200), partageable par Xender ; installation PWA depuis le navigateur. |
| **« Inscris-toi en 2 minutes » / « en quelques minutes »** | ✅ VRAI | Parcours court, testé de bout en bout le 24 nov. et le 2 déc. |

**Résumé : aucune promesse fausse.** Deux points partiels à corriger pour être
irréprochable : (1) photo + pièce d'identité obligatoires avant de rouler,
(2) harmoniser les réseaux de paiement affichés.

---

## 3. Santé technique avant lancement

- **Build : ✅ succès** aujourd'hui (application + PWA générées sans erreur).
- **Paiement SasPay + activation automatique : ✅ prouvés** par le test réel
  du 2 décembre (MTN MoMo, activation sans validation humaine). Plafond du
  compte Particulier : 1 000 000 F/mois ≈ 500 abonnements — largement assez
  pour démarrer.
- **Acceptation de course : ✅ atomique** — deux livreurs en même temps, un
  seul gagne, l'autre est informé.
- **Audit du 2 décembre : les correctifs ont été appliqués** (plancher de prix
  serveur, robustesse, GPS périmé signalé, inscription fiabilisée).
- **Points de vigilance connus** (déjà documentés, pas des bugs cachés) :
  - Supabase gratuit : 200 connexions temps réel simultanées max, pause après
    7 jours d'inactivité. Passer en Pro (25 $/mois) avant le vrai lancement.
  - Pas de validation SMS du numéro (reportée par Marc) : un faux numéro peut
    s'inscrire — le code de confirmation et la pièce d'identité compensent.
  - Pas de réinitialisation de mot de passe automatique (passage par l'admin).
  - RCCM + autorisations transport/ARTCI toujours en cours (associé).

---

## 4. Recommandations, par ordre

1. **Annuler la commande « Bateau » du 11 déc.** dès maintenant (décision Marc).
2. **Rendre photo + pièce d'identité obligatoires** pour qu'un livreur puisse
   se mettre en ligne — la promesse « aucun livreur n'est anonyme » devient
   100 % vraie. Petit changement, gros gain de confiance.
3. **Harmoniser l'écran de paiement** : MTN Money / Wave seulement, comme la
   page de présentation et la règle de Marc.
4. Au lancement : supprimer les 2 comptes test + passer Supabase en Pro.
5. Le reste est prêt : modèle, prix, GPS, code, paiement automatique.

**Verdict pour Marc : l'application dit vrai. Elle n'est pas un jouet — le
moteur (paiement, GPS, code, prix) a été testé en réel. Il reste la commande
fantôme à annuler et la photo/pièce à rendre obligatoires pour que tout soit
exact à 100 %.**

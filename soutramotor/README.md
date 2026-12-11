# SOUTRAMOTOR — Livraison moto en Côte d'Ivoire

Application de mise en relation entre **clients** qui veulent faire livrer un colis et **livreurs moto abonnés**, pour Abidjan et toute la Côte d'Ivoire (Bouaké, Yamoussoukro, San Pedro, Korhogo, Daloa…).

**Architecture de production** (comme Afrique Business) : l'application est **créée, hébergée et publiée dans AI Studio** (côté visible) ; **Supabase** est le moteur invisible derrière (comptes, base de données, temps réel). Procédure complète : **[DEPLOIEMENT.md](DEPLOIEMENT.md)**.

## Le modèle (validé par Marc)

- **Aucune commission** sur les livraisons : le client paie le livreur directement, le livreur garde **100 % du prix**.
- Les livreurs paient un **abonnement de 1 500 FCFA / mois** (Wave / Orange Money vers le **0565242349**, validé par l'admin = +30 jours).
- L'application **apporte les clients aux livreurs** : les demandes des clients apparaissent en temps réel aux livreurs abonnés de leur ville.

## Fonctionnement (production)

| Espace | Fonctionnalités |
|---|---|
| **Accueil / Connexion** | **Inscription et connexion par numéro de téléphone + mot de passe** (comptes Supabase Auth, e-mail synthétique `phone{numéro}@soutramotor.app`, inscription via l'Edge Function `register-user` — aucun SMS). Bouton **« 📲 Installer / Télécharger l'application »** (PWA + APK) et partage WhatsApp / Xender. |
| **Client** | Créer une livraison (points posés sur la carte OpenStreetMap, description, prix proposé, destinataire) ; **code de confirmation à 4 chiffres** visible à tout moment ; suivi du livreur **en temps réel** sur la carte ; bouton **« Confirmer la réception »** (contournement si le code pose problème) ; notation 1–5 étoiles après livraison. |
| **Livreur** | Inscription complète (immatriculation, ville/zone, photo + pièce d'identité) ; badge d'abonnement ; En ligne / Hors ligne ; **position GPS envoyée au serveur toutes les ~10 s** ; demandes de sa ville en temps réel (réservées aux abonnés actifs) ; flux **Accepter → Récupéré → En route → Livré** avec **code vérifié côté serveur** (tentatives autorisées, blocage après 5 échecs, bouton « Problème avec le code », photo de preuve) ; **Mes gains** (jour + semaine, 100 %) ; **Abonnement** (Wave / Orange Money + « J'ai payé »). |
| **Admin** | Compte de Marc (`profiles.is_admin`) ; tableau de bord (livreurs, clients, abonnements actifs, revenus = validations × 1 500 F, livraisons du jour / au total) ; gestion des livreurs (vérifier, **valider = +30 jours**, prolonger, suspendre) ; toutes les livraisons avec **clôture manuelle** (motif obligatoire, après vérification téléphonique) et alertes code (échecs, problème signalé). |
| **Carte / GPS** | Carte **OpenStreetMap via Leaflet**, 6 villes, points au toucher, itinéraire retrait → destination, positions des livreurs en ligne, progression réelle des courses « en route » (position GPS du livreur projetée sur le trajet). |

### Sécurité du code de confirmation

Le code concerne la **livraison** (pas l'inscription) : généré à la création de la course, transmis au destinataire, saisi par le livreur à la remise — et **vérifié côté serveur** (fonction SQL `complete_delivery`). Filets de sécurité : nouvelles tentatives autorisées, **verrouillage après 5 échecs** avec alerte au client, bouton livreur **« Problème avec le code »** (notification temps réel au client + appel du destinataire), **photo de preuve** du colis remis, **confirmation de réception par le client**, **clôture manuelle admin avec motif enregistré**. Erreurs distinctes affichées : code incorrect / saisie bloquée / livraison déjà clôturée / problème réseau (bouton Réessayer).

## Distribution sans Play Store

- **PWA** : manifeste + service worker (vite-plugin-pwa), icônes 192/512 — installation depuis le bouton intégré à l'app.
- **APK Android** : configuration **Capacitor** prête (`capacitor.config.ts`, appId `ci.soutramotor.app`) ; l'APK charge l'app hébergée (les contenus se mettent à jour tout seuls), il est servi depuis `/apk/soutramotor.apk` et **partageable par Xender**. Génération et mises à jour : voir DEPLOIEMENT.md.

## Lancer en local

```bash
npm install
cp .env.example .env   # renseigner VITE_SUPABASE_URL et VITE_SUPABASE_ANON_KEY
npm run dev            # http://localhost:5173
npm run build          # vérification TypeScript + build de production (dist/)
```

Sans les variables d'environnement, l'app affiche l'écran **« Configuration serveur manquante »** — elle ne retombe jamais sur des données de démonstration.

## Structure du projet

```
src/
  types.ts                 Modèle de données (aligné 1:1 sur supabase/schema.sql)
  data.ts                  Villes couvertes et quartiers d'Abidjan
  store.tsx                Couche de données Supabase : auth, CRUD, temps réel, GPS
  lib/
    supabase.ts            Client Supabase (env) + téléphone → e-mail synthétique
    install.ts             Capture de beforeinstallprompt (installation PWA)
    version.ts             Version de la coquille (vérification de nouvel APK)
  components/
    MapView.tsx            Carte Leaflet/OSM + hook useGeolocation (watchPosition)
    ui.tsx                 Logo, badges de statut, étoiles, états vides
    InstallApp.tsx         Bouton d'installation, téléchargement APK, partage, bannière de mise à jour APK
  views/
    LoginView.tsx          Accueil / connexion / inscription (téléphone + mot de passe)
    ClientHome.tsx         Création de livraison (carte) + Mes livraisons
    DeliveryDetail.tsx     Détail + suivi GPS temps réel + code + filets de sécurité + notation
    CourierHome.tsx        Inscription, demandes, courses, gains, abonnement
    AdminHome.tsx          Tableau de bord, livreurs, livraisons, clôture manuelle
supabase/
  schema.sql               Schéma de production : tables, RLS complète, RPC du code,
                           triggers de protection, temps réel, passage admin
  functions/register-user/ Edge Function d'inscription (API Admin, sans SMS)
capacitor.config.ts        Coquille Android (appId ci.soutramotor.app)
public/icons/              Icônes PWA 192/512 (+ maskable, apple-touch)
DEPLOIEMENT.md             Procédure complète de mise en production
```

## Règles métier appliquées par le système

- **Seul un livreur avec un abonnement actif peut accepter une course** — vérifié dans l'app **et** dans les politiques RLS (`courier_can_accept()`), l'acceptation étant protégée contre les courses concurrentes (un seul gagnant).
- Le passage à « livrée » est **impossible par mise à jour directe** : uniquement via le code (serveur), la confirmation du client, ou la clôture admin motivée.
- Un livreur ne peut **jamais s'activer lui-même** un abonnement ni se marquer « vérifié » (politiques RLS + triggers de protection des colonnes sensibles).

## Limites connues (assumées)

- Paiement de l'abonnement **déclaratif** (« J'ai payé ») + validation manuelle par l'admin : pas de vérification automatique Wave / Orange Money pour l'instant.
- Photos, pièces d'identité et preuves stockées en **data URL** dans la base ; migration prévue vers un bucket Supabase Storage.
- **Mot de passe oublié** : pas d'e-mail réel derrière les comptes → réinitialisation par l'admin dans Supabase (Authentication → Users).
- Pas de notifications push pour l'instant (le temps réel fonctionne app ouverte).

## Licence / usage

Projet interne SOUTRAMOTOR — version production.

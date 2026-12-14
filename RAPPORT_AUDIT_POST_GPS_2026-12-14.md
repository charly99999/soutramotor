# SOUTRAMOTOR — Rapport corrections audit post-GPS (14 déc. 2026, soir)

**Rien n'a été déployé.** Migration rang 16 non appliquée, Edge Functions
non redéployées, app non republiée, APK 1.3 non généré (sources bumpées
seulement). Ordre de déploiement en une fenêtre : sauvegarde → rang 16
(chunks `supabase/deploiement-rang16-chunks/`) → 4 Edge Functions → app →
APK 1.3 → test réel bout en bout.

## Critiques

1. **Android intents/origine** : tous les intents réécrits vers
   `https://soutramotor.ai.studio` (origine de la session, `server.url`),
   chemin/query conservés ; `geo:0,0?q=lat,lng` parsé (point dans `q`) ;
   `ACTION_SEND text/plain` ajouté (manifeste + `EXTRA_TEXT` → `?text=`) ;
   bump `versionCode 4` / `versionName 1.3`, `public/apk/version.json` 1.3,
   `?shell=1.3` posé par la coquille et `shellVersion()` côté app (la
   bannière de mise à jour compare la vraie coquille, plus le web chargé).
2. **Requeue annulation livreur** : `soutra_requeue_delivery` efface les
   offres des autres (ré-offre réelle), marqueur `refused` définitif pour
   l'annulant, dispatch relancé dans la même transaction ; appliqué à
   annulation, libération des coincées et suspension.
   `accept_delivery` refuse `previously_cancelled` (refus/annulation
   antérieur, même en dispatch ouvert) — boucle accepter→annuler fermée.
3. **Avancement sans preuve** : RPC `advance_delivery` —
   `acceptee → recuperee` seulement avec GPS frais ≤ 2 min à ≤ 750 m du
   retrait OU `client_confirm_pickup` (bouton client) ; transitions
   directes fermées dans `protect_delivery_columns` ;
   `client_confirm_delivery` seulement `en_route` (SQL + store + UI).

## Majeurs app

Collage texte partagé (lien/`geo:` noyé extrait), `maxLength` champ 2000
(adresse retenue bornée à 200), pin Maps `!3d!4d` prioritaire sur `@`,
dictionnaire quartiers en correspondance exacte au géocodage (libellé
jamais réécrit), course async libellé par génération, point hors ville /
distance > 60 km : erreur immédiate sans prix, libellé réaligné sur le
point touché (formulaire détaillé), `samePlace` tranché par la distance
si les deux points existent, refus admin possible même si une image
manque (validation toujours 3 images vues ; serveur déjà conforme).

## Majeurs dispatch

Vague vide non brûlée (réessai même vague, ouverture après 120 s sans
offre possible ou vagues offertes épuisées), top-up de la vague après
refus/expiration/offline, offres globales visibles hors `CourierHome`
(bandeau + polling 5 s), perte GPS visible (bandeau rouge dès 90 s sans
position fraîche : « tu ne reçois plus d'offres »), ville/coordonnées
cohérentes (création : ville connue, rayon 55 km, distance 60 km ;
livreur : GPS frais hors ville = inéligible), restitution confirmable
par le client (`client_confirm_restitution`) + `restitution_in_progress`
mappé, déverrouillage code admin tracé au-delà de la limite client
(impasse 20 échecs fermée), offline = offres supersédées + remplacement
immédiat.

## Majeurs Edge Functions

Remboursement atomique idempotent (`saspay_apply_refund`, une
transaction, conflit de clé = doublon sans second retrait),
réconciliation webhook en un seul scan rotatif
(`reconcile_checked_at`, sessions anciennes atteignables), parsing
Gemini strict (`parseAiObservation` : `Boolean("false")` ne valide plus
rien, mauvais type = technique/claim libéré), CORS
`https://soutramotor.ai.studio` exact sur les 3 fonctions navigateur,
erreurs RPC `.then(undefined,…)` remplacées par await + contrôle
`error` partout, journal webhook à outcome final
(`saspay_journal_event`, preuve brute conservée), checkout borné
(`saspay_unactivated_paid_sessions`, limite 20) + `normalizeRef`
(référence numérique sans crash), `SASPAY_API_BASE` validée
(HTTPS `*.saspay.me` seulement) et hôtes checkout extra en match exact
(« com » n'ouvre plus tout), quota inscription CGNAT (IP 300/h, IP
inconnue sans bucket commun, téléphone 5/h inchangé).

## SQL moyens

Promo illimitée supportée (`max_uses` null + colonne nullable) bornée
par expiration obligatoire (UI + SQL), prix officiel : affiché = stocké
documenté, serveur rejette multiple de 50 absent / sous plancher /
au-dessus du plafond haversine ×2,2, contacts fenêtrés (24 h après
clôture, admin toujours), écritures directes bornées (preuve photo
format/taille/auteur, adresses favorites longueurs/coords/20 max),
refus d'offre définitif, annuaire fermé (soi/admin/vis-à-vis),
throttle global maintenance/dispatch + purge 30 jours.

## Mineurs

Traités : contrainte `speed`, code masqué après clôture (déjà),
compression preuve (déjà) + borne serveur. Non traités (cosmétique /
risque de régression sans bénéfice prouvé) : onglets/labels anglais,
carte qui se recentre, notifications doublées, prix 2 000 F dupliqué
(constante serveur déjà source unique côté SQL/Edge).

## Tests lancés (résultats)

- `node scripts/test-contrat-app-sql.mjs` : **OK** (16 fichiers, 114
  fonctions finales, 57 appels RPC).
- `node scripts/test-dispatch.mjs` : **19 OK**.
- GPS/shareLocation (nouveau, bundle esbuild) : **13 OK**.
- Edge logique (shim Deno sous Node, deno absent du PATH) : **39 OK**
  (verify, checkout, webhook, register).
- `node supabase/tests/simulation-chaine-sql.mjs` (PGlite, chaîne
  1→16 + réapplication 16 + sondes rang 16) : **97 OK, 0 échec**.
- `npx tsc --noEmit` : **OK**. `npm run build` : **OK** (avertissement
  taille chunk préexistant).

## Limites restantes

APK binaire 1.3 à générer/publier selon `DEPLOIEMENT.md` (le ZIP exclut
les anciens APK, `node_modules`, `dist`, vidéos et `.env`) ; aucun test
réel téléphone/SasPay/Gemini possible ici ; la carte des collègues et
les noms clients des demandes non assignées se réduisent avec
l'annuaire fermé (choix vie privée, offre affichable sans nom).

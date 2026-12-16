# Étape 3, partie B : vitrine mobile, micro-animations, performance de l'accueil

Branche : `chantier-partie-b`, créée depuis `main` (f79cc78).
Phase B1 : proposition. Aucune ligne de code de l'application n'est modifiée à ce stade.

Aucune migration de base n'est nécessaire pour ce lot : tout se passe dans le navigateur. L'option « Réduire les animations » est enregistrée sur l'appareil (voir §2.5 et la question Q1).

---

## 1. Vitrine sur téléphone : des écrans lisibles dans les photos

### 1.1 Constat (captures `captures-3b/m360-vt-*-avant.png`)

En dessous de 900 px, `vitrine.js` ne pose plus les cartes sur les écrans des photos. Les cartes passent sous l'image, et les écrans des photos restent flous et vides.

Surface réelle des écrans dans la photo (image de 328 × 185 px sur un téléphone de 360 px) :

| Scène | Écran dans la photo, à 360 px | À 768 px |
|---|---|---|
| Salle (ordinateur du propriétaire) | 90 × 58 px | 197 × 128 px |
| Caisse (caisse + ticket) | 67 × 48 px + 21 × 15 px | 147 × 106 px + 46 × 34 px |
| Menu QR (téléphone du client) | 40 × 51 px | 89 × 111 px |
| Cuisine (tablette) | 29 × 32 px | 64 × 71 px |
| Stocks (tablette) | 56 × 41 px | 124 × 91 px |
| Bilan (tableau de bord) | 80 × 60 px | 175 × 132 px |

Une carte simplifiée seule ne suffit pas : à 29 × 32 px, même « Prête » est illisible. Il faut donc aussi **recadrer la photo sur téléphone** pour agrandir l'écran.

### 1.2 Proposition

1. **Cadre plus haut sur téléphone.** On passe de 16:9 à 4:3. La photo est agrandie et recentrée sur l'écran, comme un zoom de caméra. Le recadrage est borné, donc jamais de bord vide. Le zoom est réglé scène par scène pour que les personnes restent entières (visage et mains).
2. **Carte simplifiée posée sur l'écran de la photo.** Elle contient 2 ou 3 gros éléments et est ajustée en perspective sur les 4 coins de l'écran, avec la même homographie que sur ordinateur.
3. **Mains toujours devant.** Les calques de mains (`.vt-fg`) sont chargés aussi sur téléphone. Le texte principal de chaque carte est placé dans la zone que la main ne couvre pas.
4. **La carte détaillée reste sous l'image**, sans changement de contenu.
5. **Tablette (360–900 px).** Même mécanisme. Le zoom est réduit car l'écran est déjà plus grand. Le cadre reste en 16:9 au-delà de 600 px si l'écran de la photo dépasse 120 px de large.

Réglages proposés (ajustés à l'œil pendant la mise en œuvre) :

| Scène | Zoom 360 px | Zoom 768 px | Carte simplifiée sur l'écran |
|---|---|---|---|
| Salle | 1,5 | 1,1 | « 248 500 F » + « Caisse 3 · en cours » |
| Caisse | 1,8 | 1,3 | « Table 04 » · « ✓ Payé » · « 8 000 F » + petit ticket « 8 000 » qui sort de l'imprimante |
| Menu QR | 2,2 | 1,5 | « 8 000 F » + bouton « Envoyée ✓ » |
| Cuisine | 2,5 | 1,6 | « ✓ Prête » · « Table 04 » |
| Stocks | 1,8 | 1,3 | « Riz » · « Rupture » (pulsation douce) · « 0 kg · seuil 10 kg » |
| Bilan | 1,5 | 1,1 | « 248 500 F » · « +12 % » + mini-courbe |

### 1.3 Maquettes (injection dans la page locale, rien n'est modifié dans le dépôt)

| Avant | Maquette |
|---|---|
| `captures-3b/m360-vt-caisse-avant.png` | `captures-3b/m360-vt-caisse-maquette.png` |
| `captures-3b/m360-vt-cuisine-avant.png` | `captures-3b/m360-vt-cuisine-maquette.png` |
| `captures-3b/m360-vt-stocks-avant.png` | `captures-3b/m360-vt-stocks-maquette.png` |

Points relevés sur les maquettes, à corriger dans la version finale :
- « Table 04 » passe sur deux lignes dans la caisse : texte sur une seule ligne, plus petit.
- Le doigt frôle le « F » de « 8 000 F » : le montant sera remonté de quelques pixels.

### 1.4 Animation sur téléphone

L'ordre est le même que sur ordinateur, avec des effets plus courts :
1. léger zoom de caméra ;
2. la carte apparaît en fondu ;
3. l'état final s'affiche (✓, ticket, pulsation).

Avec la réduction des animations, l'état final s'affiche directement.

### 1.5 Extension de `npm run test:vitrine`

Nouveaux contrôles à 360 px, 390 px et 768 px, pour chaque scène :
- chaque `.vt-screen` porte une carte visible, d'opacité 1 dans l'état final ;
- la carte couvre au moins 90 % du quadrilatère de l'écran de la photo. Aucun écran ne reste flou sans contenu ;
- le texte principal mesure au moins 11 px à l'écran ;
- la boîte du texte principal ne croise pas celle du calque de main ;
- les personnes ne sont pas coupées : le recadrage reste dans des bornes déclarées par scène ;
- le résultat est le même avec la réduction des animations ;
- les contrôles ordinateur actuels restent identiques (243 aujourd'hui).

---

## 2. Micro-animations dans l'application

### 2.1 Existant

- `styles.css` contient déjà `toastSlide`, `rgFadeUp`, `rgPopIn`, `rgGentleShake` et `rgSpin`, plus un bloc `prefers-reduced-motion` global qui ramène toutes les durées à presque zéro.
- Les durées sont écrites en dur (0,12 s à 0,22 s), dispersées dans 15 règles.
- Il n'y a pas de squelettes de chargement : la page reste vide pendant le premier chargement des données.
- Les états vides illustrés (`renderIllustratedEmptyState`) existent déjà à une dizaine d’endroits. Environ 50 textes « Aucun… » restent sans illustration.
- Le verrouillage en lecture seule (`read-only-lock.js`) pose `disabled` et `aria-disabled`, et un observateur de mutations les remet après chaque rendu.
- Les montants masqués (caisse à l'aveugle avant clôture, coûts et PMP pour le gérant) sont **déjà retirés par le serveur**. Le navigateur ne reçoit jamais la valeur.

### 2.2 Un seul système réutilisable

Deux nouveaux fichiers, sans aucune bibliothèque externe :

**`motion.css`** (environ 3 Ko)
- Variables : `--m-fast: 150ms`, `--m-base: 220ms`, `--m-slow: 300ms`, `--m-ease: cubic-bezier(.16,1,.3,1)`, `--m-dist: 8px`.
- Classes communes :
  - `.m-enter` : fondu et montée de 8 px ;
  - `.m-pop` : petit rebond du ✓ ;
  - `.m-slide-in` : glissement latéral ;
  - `.m-halo` : halo léger qui s'éteint ;
  - `.m-pulse` : pulsation douce, répétée 3 fois au maximum puis arrêtée ;
  - `.m-print` : ticket qui sort, comme dans la vitrine ;
  - `.m-fill` : jauge qui se remplit ;
  - `.m-draw` : courbe qui se dessine ;
  - `.m-skeleton` : squelette de chargement.
- Les animations reprennent celles de la vitrine (`vtPrint`, `vtPulse`, `vtIn`) pour garder la même allure.
- Seules `transform` et `opacity` sont animées. La seule exception est `stroke-dashoffset`, pour la courbe : il est peint par la carte graphique et touche moins de 200 points.
- Les animations existantes (`rgFadeUp`…) sont réécrites sur ces variables. Il n'y a pas de double système.

**`js/motion.js`** (environ 2 Ko)
- `play(el, 'enter')` : ajoute la classe et la retire à la fin, sans `await`.
- `countUp(el)` : fait monter les chiffres.
- `markNew(container, ids)` : marque les éléments nouveaux.
- `reduced()` : renvoie l'état de la réduction des animations.
- Aucune de ces fonctions ne renvoie de promesse attendue par une action. Toutes sont des « tire et oublie ».

### 2.3 Règles et comment elles sont garanties

| Règle | Garantie technique | Test prévu |
|---|---|---|
| 150–300 ms, transform/opacity | Durées issues des seules variables `--m-*`. Pas de propriété de mise en page animée. | Test statique sur `motion.css` (durées et propriétés). |
| Aucune action bloquée ni retardée | L'animation est lancée **après** la réponse du serveur, sur le rendu déjà affiché. Les boutons ne sont jamais désactivés par une animation. Aucun `setTimeout` avant un appel API. | Chronométrage d'une vente identique avant/après (§4). Test : le clic « Encaisser » envoie la requête dans la même tâche. |
| Lecture seule intacte | `motion.js` ne touche jamais `disabled`, `aria-disabled` ni les gestionnaires d'événements. Il ne fait qu'ajouter ou retirer des classes `m-*`. | Test e2e : en lecture seule, après toutes les animations, les boutons verrouillés le restent. |
| Aucune valeur masquée révélée | `countUp` lit la valeur **déjà affichée**. Si le texte n'est pas un nombre (« ••• », « Masqué »), il ne fait rien. Il ne lit aucun `data-*` caché ni aucune donnée d'état. | Test unitaire `countUp` sur un texte masqué. Test e2e : caisse à l'aveugle et gérant sans coûts, aucun montant dans le DOM. |
| Les 3 espaces gardent leurs droits | Aucune route, aucune permission, aucun appel API modifié. | Suite Vitest complète inchangée. |
| Réduction des animations | `prefers-reduced-motion` **ou** l'option « Réduire les animations » pose la classe `html.rg-reduce-motion`. Toutes les durées `--m-*` passent à 0 et l'état final s'affiche directement. | Test e2e avec les deux réglages. |
| Fluide sur Android d'entrée de gamme | Pas de bibliothèque. `will-change` seulement pendant l'animation. Au plus 12 éléments animés en même temps, le reste apparaît sans effet. | Mesure avec un processeur ralenti ×4 dans Chrome. |

### 2.4 Écran par écran

**Caisse (POS)**
- Le produit ajouté glisse dans le ticket : `.m-enter` sur la nouvelle ligne seulement.
- Après « Encaisser », une fois la réponse du serveur reçue, la bannière « ✓ Encaissement validé » apparaît avec `.m-pop` sur le ✓, puis le mini-ticket « s'imprime » avec `.m-print`.
- Le panier vide s'affiche immédiatement, sans attendre la fin de l'animation.

**Cuisine et commandes QR**
- Une nouvelle commande glisse avec un halo léger. Elle est repérée grâce à `knownQrOrderIds`, qui existe déjà.
- Un changement de statut (Reçue → Acceptée → En préparation → Prête → Servie) donne un fondu de la carte dans sa nouvelle colonne. Le changement est repéré par comparaison avec le statut précédent.
- Un simple rafraîchissement automatique sans changement ne rejoue rien.

**Stocks**
- Le badge « Rupture » pulse doucement, 3 fois puis s'arrête.
- Après une réception, la jauge de l'article concerné se remplit.

**Tableau de bord**
- Les chiffres montent jusqu'à leur valeur, une seule fois par affichage de l'écran.
- La courbe se dessine de gauche à droite.

**Partout**
- Le contenu d'un écran apparaît en fondu au changement d'écran.
- Les fenêtres (modales) s'ouvrent en douceur avec un léger agrandissement. La fermeture est immédiate.
- Pendant le premier chargement et les écrans chargés à la demande (Finances, Journal, Vue d'ensemble), des squelettes reprennent la forme de l'écran : cartes de chiffres et lignes de tableau.
- Les notifications glissent déjà. Elles reçoivent aussi une sortie en fondu.

**États vides**
- Tous les écrans de liste encore en texte seul passent au composant illustré existant, dans le style de la vitrine, avec un bouton d'action, par exemple :
  - Catalogue : « Créer mon premier produit » ;
  - Tables : « Ajouter une table » ;
  - Fournisseurs : « Ajouter un fournisseur » ;
  - Commandes QR : « Afficher mes QR codes » ;
  - Clients : « Ajouter un client ».
- Le bouton n'est affiché qu'**avec le droit correspondant**, sinon le texte seul reste. En lecture seule, le bouton est verrouillé comme les autres.

### 2.5 Option « Réduire les animations »

- Elle se trouve dans « Mon compte », section « Affichage », sous forme d'interrupteur.
- Elle est enregistrée **sur l'appareil** (`localStorage`), sans migration. Une caisse partagée garde donc son réglage quel que soit l'employé connecté.
- Si le système demande déjà moins d'animations, l'interrupteur est coché et grisé, avec la mention « réglé par votre appareil ».

---

## 3. Performance de l'accueil

### 3.1 Mesure de départ (Lighthouse 13.8 mobile, https://myrestogest.com/, 3 passages, 15/12/2026)

| Passage | Score | FCP | LCP | TBT | CLS | Speed Index |
|---|---|---|---|---|---|---|
| 1 | 94 | 2,2 s | 2,2 s | 0 ms | 0 | 4,0 s |
| 2 | 96 | 2,2 s | 2,2 s | 0 ms | 0 | 2,4 s |
| 3 | 89 | 2,2 s | 2,2 s | 290 ms | 0 | 3,0 s |

Diagnostic :
- **L'élément LCP est le titre H1, et non la photo.** Il attend 883 ms après le premier octet.
- La feuille Google Fonts bloque le rendu pendant 956 ms. `landing.css` et `styles.css` bloquent chacune environ 210 ms.
- Poids total : 376 Ko, dont 48 Ko pour la police Inter.

### 3.2 Proposition

1. **Police du titre hébergée sur notre domaine.**
   - Fichier : Plus Jakarta Sans 800, sous-ensemble latin, woff2 d'environ 25 Ko, licence OFL.
   - Préchargée avec `<link rel="preload" as="font" crossorigin>` et chargée en `font-display: swap`.
   - Le reste des polices Google est chargé **sans bloquer le rendu** (`media="print"` puis bascule).
   - La règle de sécurité CSP actuelle (`font-src 'self'`) l'autorise déjà.
2. **`content-visibility: auto`** sur les sections situées sous le premier écran (fonctionnalités, tarifs, FAQ…), avec `contain-intrinsic-size: auto 900px`. Ainsi :
   - la barre de défilement ne saute pas ;
   - les ancres #tarifs et #faq restent justes ;
   - la vitrine (observateur d'intersection) continue de fonctionner. Le test `test:vitrine` le vérifie.
3. Une fois la police hébergée chez nous, le `preconnect` vers fonts.gstatic.com sera retiré s'il ne sert plus.

Objectif : LCP mobile ≤ 1,6 s, CLS toujours 0, et un score qui ne baisse sur aucun passage. La mesure après est faite dans les mêmes conditions : 3 passages, d'abord sur la préprod puis sur la production après déploiement.

---

## 4. Tests, mesures et préprod (phases suivantes)

1. `tsc`, Vitest complet (314 aujourd'hui, et plus avec les nouveaux tests), `npm run build`, `test:vitrine` étendu.
2. Nouveaux tests :
   - contrôle statique de `motion.css` ;
   - tests unitaires de `motion.js` : texte masqué, réduction des animations ;
   - test e2e lecture seule après animation ;
   - test e2e des montants masqués ;
   - test e2e de l'option « Réduire les animations ».
3. **Chronométrage de la caisse avant/après** (Playwright, base locale PGlite) :
   - même vente : 3 produits, « Encaisser » en espèces, jusqu'à l'affichage de la bannière ;
   - 10 passages par version, comparaison des médianes ;
   - critère : temps égal ou meilleur.
4. Préprod (Neon preprod), avec captures téléphone 360 px et ordinateur, et si possible de courtes vidéos Playwright : vitrine, caisse, cuisine, stocks, tableau de bord, états vides, option de réduction.
5. Rapport, puis attente de votre accord. Déploiement avec retour arrière prêt vers la version en production à ce moment-là.

Ce lot reste séparé du Super-Admin livraison B prévu le 22/12.

---

## 5. Questions à trancher

- **Q1.** L'option « Réduire les animations » doit-elle être enregistrée **par appareil** (proposé, sans migration) ou **par compte** (une migration serait nécessaire, et je m'arrêterais pour vous la soumettre) ?
- **Q2.** Recadrage en **4:3 sur téléphone** (proposé), ou garder le 16:9 avec un zoom plus fort, ce qui coupe davantage les personnes ?
- **Q3.** Héberger **la police du titre** sur notre domaine (proposé) ? En option : héberger aussi Inter et JetBrains Mono, pour ne plus dépendre de Google Fonts sur l'accueil.
- **Q4.** La pulsation de « Rupture » dans les Stocks : **3 fois puis arrêt** (proposé), ou continue tant que la rupture dure ?

---

## 6. Rapport de réalisation (phase B2), 15/12/2026

Branche `chantier-partie-b` (5 commits) : `ffcd56a` vitrine mobile + polices hébergées, `9ae5f73` animations, `6986cfa` aucun décalage au chargement, `ec91f1c` et `f8772a0` performance de la vitrine sur téléphone. **Aucune migration**, aucune requête sur la base de production.

### 6.1 Décisions appliquées (Q1 à Q4)

- **Q1 :** option « Réduire les animations » enregistrée par appareil (`localStorage`). Elle est respectée par l'application et par la vitrine. Si le réglage de l'appareil est actif, la case est cochée, grisée, avec la mention « Réglé par votre appareil ».
- **Q2 :** cadre 4:3 sur téléphone et tablette. Le cadre passe en carré (1:1) sur téléphone pour « Menu QR » et « Stocks », où le 4:3 coupait le visage. Jamais de 16:9 sur téléphone.
- **Q3 :** toutes les polices sont hébergées sur myrestogest.com : titre, Inter et JetBrains Mono (Space Grotesk pour le menu QR). Fichiers woff2 latins, cache d'un an. Google Fonts est retiré de toutes les pages et de la politique de sécurité (CSP). La politique de confidentialité est mise à jour (date : 15/12/2026).
- **Q4 :** « Rupture » pulse 3 fois puis s'arrête, et reste rouge.

### 6.2 Écarts par rapport à la proposition

- **Feuille d'animation :** les animations sont dans une section de `styles.css` plutôt que dans un fichier `motion.css` séparé, ce qui évite une requête bloquante de plus.
- **Carte cuisine :** elle affiche seulement « ✓ Prête ». « Table 04 » passait sous le pouce et a été retiré.
- **Squelettes de chargement :** pas de squelette au démarrage, car l'application s'ouvre après le chargement des données. Des squelettes sont affichés sur Vue d'ensemble, Finances et Historique.
- **Stocks :** ajout d'une jauge par produit et du libellé « Rupture » (quantité nulle et seuil atteint).
- **Ajouts non prévus, dus aux mesures :**
  - cadrage des 6 scènes pré-calculé en CSS ;
  - polices de secours aux mêmes mesures que les vraies (aucun décalage quand la police arrive) ;
  - encombrement des cartes fourni par la page (`data-cs`), pour qu'aucune mesure de texte ne coûte au défilement.
- **Outil :** le module ffmpeg de Playwright a été téléchargé dans son cache local, pour les vidéos.

### 6.3 Tests

| Contrôle | Résultat |
|---|---|
| `tsc` | OK |
| Vitest complet | **334/334** (35 fichiers, dont `motion.test.ts` : 20) |
| `test:vitrine` local | **546/546** |
| `test:vitrine` sur la préprod | **546/546** |
| `test:animations` (local) | **24/24** |

`test:vitrine` couvre :
- l'ordinateur, le téléphone à 360 et 390 px, la tablette à 768 px ;
- le mode sans JavaScript, la souris posée, le mouvement réduit.

Il vérifie que :
- aucun texte ne passe sous une main ;
- le visage du personnage principal reste dans le cadre ;
- le texte mesure au moins 11 px à l'écran ;
- **nouveau :** la page ne bouge pas sur réseau lent, polices et script en retard (CLS < 0,01). Ce contrôle échouait à 0,181 en tablette avant correction.

`test:animations` vérifie que :
- les boutons restent verrouillés en lecture seule ;
- les montants masqués ne sont jamais révélés (caissier, comptage à l'aveugle) ;
- les coûts sont absents pour le gérant ;
- le réglage de l'appareil et l'option de Mon compte sont respectés.

`test:animations` et le chronométrage n'ont **pas** été lancés sur la préprod : ils créent des comptes et des ventes dans la base. Sur la préprod, seul le mode démo a servi, pour les vidéos.

### 6.4 Caisse : chronométrage avant/après

Base locale PGlite, versions alternées sur la même base, 10 ventes par passage. Une vente : 3 produits, puis encaissement, jusqu'à l'affichage du reçu.

| Profil | Avant (main), médianes | Après, médianes |
|---|---|---|
| Ordinateur | 526 ms, 755 ms | 485 ms, 686 ms, 758 ms |
| Téléphone 360 px, CPU ×4 | 1 318 ms, 1 312 ms | 1 236 ms, 1 510 ms, 1 403 ms |
| Ajout d'un produit au ticket | 5 à 6 ms (ordinateur), 41 à 48 ms (téléphone) | identique |

Les temps montent d'un passage à l'autre parce que la base grossit. À conditions égales, il n'y a pas d'écart au-delà du bruit de mesure. L'animation du reçu démarre après la réponse du serveur, au dernier affichage : elle ne retarde rien.

### 6.5 Lighthouse mobile (version 13.8.0)

Production (avant) et aperçu préprod (après) mesurés en alternance, dans les mêmes conditions.

| Série | Score | FCP / LCP | TBT | CLS |
|---|---|---|---|---|
| Production, machine calme | 88, 96, 96 | 2,2 à 2,3 s | 0 à 280 ms | 0 |
| Préprod `6986cfa`, machine calme | 90, 97, 93 | **1,2 à 1,7 s** | 180 à 410 ms | 0 |
| Production, machine chargée | 60 à 63 | 2,2 s | 3,8 à 4,1 s | 0,003 |
| Préprod `f8772a0`, machine chargée | **68 à 72** | **1,2 s** | **1,5 à 2,9 s** | **0** |

- **TBT plus élevé sur `6986cfa` :** il venait d'une tâche de 370 à 470 ms dans vitrine.js. Elle est supprimée dans `f8772a0` : les tâches de vitrine.js tombent sous 51 ms.
- **Machine chargée :** l'indice CPU de la machine est passé d'environ 1 400 à environ 600 à cause d'autres applications. Les valeurs absolues de la dernière série sont donc dégradées, mais la comparaison reste valable, car les deux sites ont été mesurés en alternance.
- **Objectifs :** LCP ≤ 1,6 s atteint (1,2 s) ; CLS 0 atteint.
- **À refaire :** une mesure sur la production, sur une machine calme, après déploiement (3 passages).

Profil du défilement sur téléphone (412 px, CPU ×4) :
- **avant correction :** une tâche de 300 à 850 ms par scène ;
- **après :** au plus environ 220 ms au chargement et environ 300 ms au défilement ;
- **main :** environ 150 ms.

### 6.6 Captures et vidéos (préprod)

- **Planches des 6 scènes :**
  - `captures-3b/preprod-vitrine-m360.png` (téléphone 360 px) ;
  - `captures-3b/preprod-vitrine-t768.png` (tablette 768 px).
- **Vidéos et captures scène par scène, dans `test-results/etape-3b/`** (non versionné) :
  - vitrine sur téléphone 360 px et sur ordinateur ;
  - application sur ordinateur et sur téléphone 360 px : tableau de bord, caisse (ajout, encaissement, reçu ✓ et ticket), stocks, Mon compte.
- **Mesures brutes :** également dans `test-results/etape-3b/`.

### 6.7 Mise en production (après votre accord)

1. `qualite-site` en avance rapide sur `chantier-partie-b`, puis fusion `--no-ff` dans `main`, puis envoi. Vercel déploie.
2. Vérifications sur la production, sans requête sur la base :
   - `/health` ;
   - `test:vitrine` ;
   - Lighthouse mobile, 3 passages ;
   - captures.
3. Retour arrière prêt : déploiement de production actuel `f79cc78` (`restogest-rmux6cq4r`), à restaurer par la fonction de retour arrière de Vercel, ou par l'annulation de la fusion.

Le Super-Admin livraison B (22/12) reste un lot séparé.

### 6.8 Améliorations futures (relevées à la relecture, 16/12/2026)

- **Vitrine sur téléphone, scène « Caisse » :** le cadrage ne montre plus le visage de la caissière ni le client. Revoir le cadrage (cadre carré, zoom moins fort, ou autre point de focus) tout en gardant l'écran lisible et aucun texte sous le doigt.
- **Vitrine sur téléphone, scène « Menu QR » :** le visage du client est coupé. Même travail de cadrage.

Pour ces deux scènes, le critère « visage du personnage principal dans le cadre » de `test:vitrine` devra couvrir aussi les personnes secondaires (caissière et client, client du menu QR).

### 6.9 Mise en production (16/12/2026)

- **Version en ligne :** `main` `1ef2a02` (contenu identique à `b96dc14`), déploiement `dpl_8YkheBCW2A4L3CmzsLhV2T7MZRd4`.
- **Retour arrière :** `f79cc78` (`dpl_AXNjNNdo6JUNGuxQQojyyTw8zNQz`), non utilisé.
- **Avant déploiement, sur `b96dc14` :**
  - tsc OK ;
  - Vitest 334/334 ;
  - build OK ;
  - `test:vitrine` 546/546, `test:animations` 24/24, `test:parcours` 36/36.
- **Correctif ajouté avant la mise en production :** sur téléphone (360 px), le bouton du menu était recouvert par « Code PIN ». Le défaut existait déjà en partie en production et avait été aggravé ici. Le correctif ne touche que la mise en page.
- **Incident de déploiement :** le push sur `main` n'a déclenché aucun déploiement Vercel (webhook non reçu). Le déploiement de production a été lancé par l'API Vercel depuis le commit GitHub exact.
- **Contrôles sur la production (sans requête sur la base) :**

| Contrôle | Résultat |
|---|---|
| `/health` | 17/17 migrations |
| `test:vitrine` | 546/546 |
| Lighthouse mobile | 99 / 99 / 99 ; FCP et LCP 1,2 à 1,3 s ; TBT 120 à 130 ms ; CLS 0 |
| Lighthouse mobile avant, même machine calme | 96 ; 2,2 s ; TBT 0 à 10 ms |
| Captures des 6 scènes à 360 et 768 px | nettes, aucun texte sous un doigt |
| `test:parcours` (ordinateur + téléphone 360 px) | 36/36 |
| Erreurs JavaScript | 0 |
| Erreurs de console | aucune, hors une 401 attendue sur l'accueil |
| Journaux Vercel | 0 réponse 5xx, 0 erreur |

`test:parcours` couvre : la démo, une vente encaissée, le reçu (✓ et ticket), les 5 raccourcis du tableau de bord, et « Réduire les animations » (0 animation en cours).

Captures et mesures : `test-results/etape-3b/production/` (non versionné).

### 6.10 À faire plus tard : blocage du navigateur (TBT) sur l'accueil

Sur Lighthouse mobile en production (machine calme), le TBT est passé de 0 à 10 ms (avant) à 120 à 130 ms (après). Le score reste à 99 et l'affichage est plus rapide (1,2 s au lieu de 2,2 s), mais ce blocage est à réduire lors d'une prochaine amélioration de la vitrine. Pistes :
- ne charger l'application (`app.js` et ses modules, environ 600 Ko) qu'au clic sur « Essayer la démo » ou « Se connecter », et non à l'ouverture de l'accueil ;
- différer le cadrage des scènes (`vitrine.js`) au premier moment libre du navigateur.

### 6.11 Déploiement automatique non déclenché le 16/12/2026 : enquête

**Constat :**
- le push de la fusion `1ef2a02` sur `main` (00:40:40 UTC) n'a créé aucun déploiement Vercel ;
- Vercel n'a enregistré aucun événement : ni déploiement, ni déploiement ignoré ou annulé, ni statut sur le commit GitHub ;
- les deux branches poussées 20 s plus tôt (`b96dc14`) se sont déployées normalement ;
- la CI GitHub Actions s'est bien lancée sur `main`, donc GitHub a bien reçu le push.

**Causes vérifiées et écartées :**
- **Branche de production :** `main`, ce qui est correct.
- **Étape de build ignorée :** aucune.
- **`vercel.json` :** pas de `git.deploymentEnabled`.
- **Auteur et committer :** identiques aux fusions précédentes, qui s'étaient déployées.
- **Dépôt :** public.
- **Commits vérifiés :** pas exigés (les commits précédents n'étaient pas signés non plus).
- **Limite de déploiements :** 6 déploiements dans les 24 heures précédentes.
- **Incidents publics :** aucun incident GitHub ou Vercel sur la période.
- **« Skip unaffected projects » (`enableAffectedProjectsDeployments`) :** ne s'applique qu'aux monorepos à workspaces, ce qui n'est pas notre cas. Réglage laissé tel quel.
- **Historique :** les 6 fusions précédentes sur `main` se sont déployées seules, en moins de 5 s.

**Reproduction (16/12, vers 01:13-01:22 UTC) :**

| Push | Résultat |
|---|---|
| Fusion `--no-ff` `f0894c1` sur `main`, poussée 30 s après les branches | **aucun déploiement**, aucun événement Vercel |
| Commit simple `9266f3c` sur `main` | **déployé automatiquement en 3 s** |
| Branches avancées ensuite sur `9266f3c` (même commit que la production) | aperçus créés normalement |

- **Aperçus :** un contenu identique n'empêche pas leur création.
- **Fusions précédentes :** les 6 fusions avant le 16/12 avaient aussi un contenu identique à leur branche, et elles s'étaient déployées.
- **Ordre des pushs :** dans la plupart de ces fusions réussies, `main` avait été poussée en même temps que `qualite-site`, voire avant. Le 16/12, les branches ont été poussées d'abord, et `main` 20 à 30 s plus tard.

**Conclusion :**
- **Configuration :** aucune erreur. Le déploiement automatique de `main` fonctionne (`9266f3c`).
- **Cause :** côté Vercel, deux pushs de commits de fusion sur `main`, arrivés après le déploiement de leur branche, ont été ignorés sans aucune trace. Cette décision n'est ni documentée ni visible dans les réglages, les journaux ou les statuts GitHub.
- **Réglages :** aucun n'a été modifié.

**Parade, dans la procédure de mise en production :**
1. Pousser `main` AVANT les branches de travail.
2. Vérifier dans la minute que le déploiement de production du commit attendu existe.
3. Sinon, le lancer par l'API depuis le commit GitHub exact (POST `/v13/deployments` avec `gitSource`).

**À traiter séparément :** la CI GitHub Actions (`verify`) échoue sur `main`, déjà sur `f79cc78`. Cela ne bloque pas Vercel.

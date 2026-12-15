# Chantier « Espaces Propriétaire / Gérant / Employés » : audit et plan

> Branche `chantier-espaces-roles`, créée depuis `qualite-site` (`9f8dc6f`).
> L'audit repose sur le code réel de cette branche et sur des lectures seules de la branche Neon `preprod` (copie de la production au 13/12/2026). Aucune requête n'a été faite sur la branche Neon de production.
> **Statut : plan validé le 13/12/2026.** Les décisions sont listées ci-dessous et priment sur les recommandations du §3 en cas d'écart.

## Décisions validées (13/12/2026)

**Architecture :** validée telle que proposée : couche Organisation, affectations personne × établissement × postes, contrôle d'accès central, établissement actif lié à la session. Le lot 1 est découpé en trois étapes : **1)** fiabilisation des migrations et correction des failles ; **2)** migration 015 et contrôle d'accès central ; **3)** les trois espaces et le centre de contrôle.

| Sujet | Décision |
|---|---|
| Le gérant et les employés | Il **crée, modifie et désactive** des employés. Il **n'attribue ni ne modifie aucun droit** : c'est réservé au propriétaire. Il ne gère pas les autres gérants ni le propriétaire. |
| Le gérant et les salaires | Non. |
| Le gérant et le chiffre d'affaires | Oui : ventes du jour, de la semaine, rapports opérationnels. |
| Le gérant, les prix de revient et les bénéfices | Non par défaut. Le propriétaire peut l'autoriser **individuellement** (`catalog:cost`, `finance:read`). |
| Plusieurs postes par personne | Oui (union des droits, poste principal pour la page d'accueil). |
| PIN sur tablette | Oui, durci : limitation des essais, verrouillage temporaire, journalisation. **Interdit vers les comptes propriétaire et gérant.** |
| Remboursement ou annulation d'une vente encaissée | **Gérant et propriétaire uniquement**, motif obligatoire, inscrit dans l'historique. Le caissier ne rembourse plus. |
| Remise | Jusqu'à **10 %** pour le caissier ; au-delà, validation du gérant. Plafonds réglables par le propriétaire (réglage individuel avec la 015, étape 2 ; validation par le gérant sous forme de demande, lot 2). |
| Caisse | Ouverture par le caissier ; clôture par le caissier ou le gérant. |
| Plusieurs établissements par personne | Oui, au sein de la même organisation. |
| Historique des actions | 5 ans en ligne. Possibilité de conserver **10 ans les pièces comptables** (OHADA), à confirmer avec le comptable : aucune purge automatique des ventes, paiements, remboursements, rapports Z et dépenses. |
| Employés sans e-mail | Oui : connexion par **identifiant ou numéro de téléphone + mot de passe**, compte créé par le propriétaire ou le gérant. |
| Co-propriétaires (associés) | Prévus dans le modèle (`organization_members.org_role = co_owner`), interface dans un lot ultérieur. |
| Accès comptable | Rôle en lecture seule prévu dans le modèle (`viewer`), interface dans un lot ultérieur. |
| « Voir en tant que » | Oui, pour le **propriétaire uniquement**, en **lecture seule**. |
| Migrations | Application automatique conservée, avec toutes les protections du §1.9. |
| Autres questions du §3 | Recommandations acceptées. |
| Q21 (`DATABASE_ADMIN_URL`) | Contrôle au démarrage : les journaux indiquent si l'hôte de la connexion d'administration est **direct** ou **`-pooler`**, sans jamais afficher l'URL ni le mot de passe. Vérification dans les journaux Vercel après déploiement. |

**Priorité :** la faille H1 existe en production ; elle passe en tête de l'étape 1.

---

## Étape 1 : réalisé

> Étape 1 du lot 1 = sous-lots 1a (fiabilité des migrations) et 1b (failles). **Aucune migration de base** n'a été nécessaire : le schéma reste en version 014 (14/14).

### Livré

**1a. Fiabilité des migrations** (commit `9bd8f3e`)
- Comparaison de l'**ensemble** des migrations au démarrage (et pas seulement la dernière), empreintes SHA-256 comprises : une migration manquante ou modifiée après application est détectée et bloque.
- Journal `[MIGRATION]` (application, durée, « Schéma à jour : N/N »).
- `/health` expose `schemaStatus`, `schemaVersion`, `migrationsApplied`, `migrationsExpected`, `pendingMigrations`.
- Manifeste d'empreintes `src/schema/migrations-manifest.json`, son script de mise à jour et son test.
- Q21 : le journal indique si la connexion d'administration passe par un hôte **direct** ou un **pooler**, sans jamais afficher l'URL.

**1b. Failles** (commit `d2920da`, puis `L6` à la clôture)

| Faille | Correction |
|---|---|
| H1 | Factures d'abonnement lisibles uniquement par leur entreprise (et le Super-Admin). |
| H2 | PIN interdit vers un compte propriétaire ou gérant ; limitation des essais par terminal. |
| M1 | Le gérant délégué n'attribue ni ne modifie aucun droit et ne touche pas aux comptes de niveau gérant. |
| M2 | Ventes des autres et tableau de bord fermés au serveur ; prix de revient, PMP et valorisation masqués sans `catalog:cost`, jamais écrasés à l'aveugle. |
| M3 | Paiements, factures et coordonnées de facturation fermés aux employés. |
| M4 | Remise plafonnée à 10 % pour le caissier ; annulation d'une vente encaissée réservée au propriétaire et au gérant, motif obligatoire et tracé. |
| L1 | Jeton sans session en base : 401 ; base injoignable : 503 (plus de repli sur les droits du jeton), sauf démo. |
| L2 | La bascule par PIN révoque la session d'origine. |
| L6 | L'échec de connexion est journalisé sur une entreprise déterministe : celle demandée si le compte y est rattaché, sinon le rattachement le plus ancien. |

**Clôture de l'étape 1**
- **Démo** (commits `b894a90` puis clôture) : réinitialisation réparée (erreur 500) ; catalogue officiel défini en un seul endroit (`DEMO_CATALOG`) : 19 produits = 6 matières premières (non vendables) + **13 produits vendables**. La réinitialisation restaure à chaque fois les 5 catégories, les 19 produits (nom, catégorie, type, unité, prix, suivi de stock, seuil, description, actif) et les 3 recettes officielles (avec leurs quantités), archive tout produit ajouté par un visiteur et supprime les catégories ajoutées vides. Le prix de revient n'est pas réécrit : il est tenu par le PMP.
- **Connexion PostgreSQL** : `sslmode=verify-full` fixé dans le code (`normalizePgSslMode`) : chiffrement et certificat vérifiés, comme avant, sans l'avertissement de dépréciation de `pg` ; une URL sans `sslmode` n'est plus acceptée sans vérification du certificat.
- **Mots de passe** : bouton afficher / masquer (composant unique `js/password-toggle.js`) sur tous les champs mot de passe ; jamais sur les codes PIN.

### Déployé en production
- Étape 1 (1a + 1b) : déploiement `restogest-lyp8na90s` (main `e2c612d`).
- Correction de la démo : déploiement `restogest-8js5lxtmo` (main `8c9a024`).
- Clôture (démo complète, L6, SSL, mots de passe) : déploiement suivant, via `chantier-espaces-roles` → `qualite-site` → `main`.

### Reporté (et où)

| Élément | Raison | Prévu dans |
|---|---|---|
| L3 : poste déduit du nom du rôle (`inferRoleCode`) | Exige une colonne `role_code` explicite, donc une migration. | Étape 2 (migration 015 : `role_code`, `space`, `company_user_roles`). |
| L4 : trous de l'historique (produits, prix, catégories, caisse, tables, remises ; écritures sans auteur via `adminPool`) | Exige de nouveaux déclencheurs et l'enrichissement de `audit_logs`, donc une migration, puis l'écran d'historique. | Étape 2 (migration 015, déclencheurs et auteur) et étape 3 (historique paginé et filtré, export CSV). |
| L5 : RLS active mais non forcée sur 13 tables (QR, factures SaaS, `company_settings`, `user_terms_acceptances`…) | Sans effet aujourd'hui (vérifié sur `preprod`) : le mode forcé ne concerne que le propriétaire des tables, qui contourne de toute façon la RLS ; le rôle applicatif y est bien soumis. Correction = `ALTER TABLE … FORCE ROW LEVEL SECURITY`, donc une migration. | Étape 2 (migration 015), par cohérence. |
| Connexion déterministe au choix de l'entreprise (au-delà de la journalisation L6) | Dépend de l'établissement actif lié à la session. | Étape 2 (sous-lot 1d). |
| Plafond de remise réglable individuellement ; validation par le gérant sous forme de demande | Réglage individuel : migration 015 ; demandes : `approval_requests`. | Étape 2 (réglage) ; lot 2 (demandes). |

## Étape 2 : réalisé

> Plan détaillé, décisions D1 à D5 et précisions validées : [ETAPE-2-PLAN.md](ETAPE-2-PLAN.md). Schéma de base en version **015** (15/15).

### Livré
- **Migration 015** (additive, réversible par `rollback_015_organizations_assignments_audit.sql`) :
  - organisations au-dessus des établissements (`organizations`, `organization_members`, `companies.organization_id`) ;
  - affectations enrichies : postes multiples (`company_user_roles`), droits individuels (`permission_overrides`), plafond de remise individuel (`limits`), suspension datée et motivée, dernier établissement choisi ;
  - rôles explicites (`role_code`, `space`) : corrige L3 ;
  - journal alimenté par des triggers, avec auteur signé non usurpable, session, organisation, navigateur résumé et IP hachée avec le secret interne de la base (aucune nouvelle variable d'environnement) : corrige L4 côté données ;
  - FORCE RLS sur les 16 tables qui ne l'étaient pas (13 existantes et 3 nouvelles) : corrige L5.
- **Serveur :**
  - droits effectifs = union des postes + droits individuels ;
  - **suspension refusée à chaque requête** par `requireAuth`, et sessions révoquées au moment de la suspension ;
  - `PUT /api/staff/:userId/access` réservé au propriétaire : « all » et permissions inconnues refusés, règle M1 conservée ;
  - bascule d'établissement dans la même organisation (`POST /api/auth/switch-establishment`) et connexion déterministe sur le dernier établissement choisi ;
  - requêtes successives au lieu de `Promise.all` sur une même connexion.
- **Interface :** sélecteur d'établissement, affiché seulement quand le compte a plusieurs établissements (jamais en démo).
- **Remise du propriétaire :** la trace `sale.discount_over_cap` est conservée telle quelle (décision du 14/12/2026).

### Vérifications
- Vitest 189/189, `npm run test:vitrine` 243/243 (local, preview, production).
- **Préprod :**
  - reprise des données avec comptages et empreinte des droits identiques avant/après ;
  - rollback testé (schéma identique à l'état 014), puis 015 réappliquée ;
  - parcours navigateur 37/37 ;
  - temps de réponse de `requireAuth` inchangé (médiane 304 → 303 ms).
- **Répétition** sur une copie jetable de la sauvegarde de production : 8 organisations, droits identiques, 46 sessions valides conservées. La copie a été supprimée après la répétition.

### Sauvegarde et déploiement
- **Sauvegarde Neon :** `backup-avant-015-20261214` (`br-lingering-art-be2bihn7`), créée à partir de la production avant la mise en ligne. **À conserver** : suppression uniquement sur accord explicite.
- **Production :** déploiement `restogest-mx6lzduoc` (main `112d639`, via `chantier-espaces-roles` → `qualite-site` → `main`). La migration 015 s'est appliquée en 283 ms et `/health` répond 15/15.
- **Retour arrière possible :**
  - code : `restogest-ojve99ua4` ;
  - base : la sauvegarde, après accord préalable.
- **Préprod :** les 7 comptes de test `qa.etape2.*` et leurs 5 établissements ont été neutralisés (désactivés, sessions révoquées, e-mails anonymisés). Aucune suppression, le journal est intact.

### Reporté à l'étape 3

| Élément | Contenu |
|---|---|
| D1 | Refonte des routes autour d'un `guard()` unique, avec un test « tout est refusé par défaut ». |
| D2 (interface) | Écrans de gestion des postes multiples, des droits individuels et du plafond individuel (aujourd'hui API seule, réservée au propriétaire). |
| D3 | Retrait des écritures applicatives `STAFF_*` doublées par les triggers, après observation du journal en production. |
| D4 | `companies.organization_id` NOT NULL (migration 016), une fois l'ancien code hors service. |
| Auteur du journal générique | **Regroupé avec D4 dans la même migration 016** (une seule migration, une seule sauvegarde ; décision du 14/12/2026). Le trigger `trg_audit_log_change` (migration 007) ne lit que la session signée : il utilisera aussi l'auteur posé par le serveur (`app.actor_user_id`), avec les mêmes règles anti-usurpation que `app_audit_write` ; `register_company_and_owner` attribuera ses lignes au nouveau propriétaire. Aucune donnée modifiée ; les lignes déjà écrites restent « Système » (journal immuable). Constat du 14/12/2026 : les lignes génériques « Création / Modification » de `company_users` et `roles` et celles de l'inscription s'affichent « Système » dans l'historique d'équipe. |

### Corrections du 14/12/2026 (après l'étape 2, sans migration)

- **Lecture seule** (essai ou abonnement échu) : écran verrouillé de façon centrale (`read-only-lock.js`), message au survol, fenêtre « Régulariser mon abonnement » ; seule écriture permise côté serveur : la clôture d'une caisse déjà ouverte, avec son Z. Commandes QR publiques toujours bloquées ; bascule PIN toujours permise.
- **Historique d'équipe** : l'API `/api/staff/activity` renvoie `createdAt`, `actorId`, `actorName`, `actorEmail`, `action`, `module` et `source` (régression d'affichage datant du 08/12/2026) ; libellés des actions de l'étape 2.
- **Abonnement** : la carte de formule nomme la ou les limites dépassées.
- **Fond de caisse** : confirmation (sans blocage) au-delà d'un seuil par devise (1 000 000 XOF/XAF, 15 000 000 GNF…).

## Étape 3 partie A : réalisé

> Plan détaillé, décisions E1 à E8 et écarts validés : [ETAPE-3A-PLAN.md](ETAPE-3A-PLAN.md) (§ 11). Schéma de base en version **016** (16/16). La partie B (vitrine mobile, animations, performance) n'est pas commencée.

### Livré
- **Migration 016** :
  - `companies.organization_id` NOT NULL (D4) ;
  - auteur du journal générique posé par le serveur (`app.actor_user_id`, mêmes règles anti-usurpation), inscription attribuée au nouveau propriétaire ;
  - mot de passe provisoire (`must_change_password`, E2) ;
  - masquage des clés sensibles à l'écriture du journal (E1). Les lignes anciennes restent intactes et sont masquées à la lecture.
- **Serveur :**
  - `guard()` sur toutes les routes, avec un test « tout est refusé par défaut » (D1) ;
  - espaces calculés par le serveur (`/api/auth/me` : espace, menu, page d'accueil) ;
  - historique `/api/audit` : portée E4 pour le gérant, filtres, pagination par curseur, export CSV/Excel ;
  - vue d'ensemble et finances du propriétaire (E7) ;
  - affectations à plusieurs établissements ;
  - sessions et « Déconnecter partout » ;
  - bascule entre organisations du propriétaire (E3) ;
  - plus d'écritures `STAFF_*` doublées (D3).
- **Interface :**
  - trois espaces (Propriétaire, Gérant, Employé) ;
  - barre mobile de 4 entrées + « Plus » ;
  - centre de contrôle (Équipe, Établissements, Historique, Sécurité) ;
  - « Mon compte » et changement de mot de passe obligatoire ;
  - suspension motivée, permise en lecture seule (E5).
- **Corrections du 14/12/2026 (après les captures, sans migration) :**
  - **Comptage à l'aveugle.** Avant la clôture, l'espace employé ne reçoit ni le solde théorique, ni les espèces encaissées, ni le total encaissé, ni les ventes de la session. La pastille de caisse indique seulement « Caisse ouverte » ou « Caisse fermée ».
  - **Abonnement réservé au propriétaire.** La pastille et le raccourci « Licence » sont masqués au gérant et aux employés. En lecture seule, ils voient seulement « Contactez le propriétaire ».
  - **Coûts.** Le gérant ne voit ni PMP, ni coût d'achat, ni valorisation : l'API les masque et les écrans ne les affichent pas.
  - **Coût à la création** (décision du 14/12/2026). Sans le droit `catalog:cost`, un coût envoyé à la création d'un produit est refusé (`COST_NOT_ALLOWED`), et la colonne coût d'un import est ignorée avec un avertissement. Les coûts viennent du propriétaire ou des réceptions d'achats. Le gérant garde le prix unitaire des commandes fournisseurs.

### Vérifications
- tsc, Vitest 247/247, build, `npm run test:vitrine` 243/243.
- **Préprod :**
  - 016 appliquée, avec données et journal inchangés ;
  - auteurs D3 et portée E4 vérifiés ;
  - toutes les organisations actives ont un propriétaire actif ;
  - aucun établissement actif sans organisation.
- **Aperçu Vercel (`restogest-27mgkfp1d`, préprod)**, vérifié avec un jeton de contournement temporaire, révoqué ensuite : 59 contrôles sans échec.
  - connexion des 3 espaces, ordinateur et mobile 360 px ;
  - mot de passe provisoire ;
  - lecture seule ;
  - comptage à l'aveugle ;
  - coûts.
- **Répétition** de la 016 sur une copie jetable de la sauvegarde de production avant le déploiement. La copie a été supprimée.
- **Comptes de test** `qa.etape3.*` et `qa.etape3b.*` : neutralisés sur la préprod (rien supprimé).

### Sauvegarde et déploiement
- **Sauvegarde Neon :** `backup-avant-016-20261214` (`br-withered-butterfly-bennov4l`), copie de la production prise avant la mise en ligne, sans expiration. **À conserver**, comme `backup-avant-015-20261214` : suppression uniquement sur accord explicite.
- **Répétition** sur une copie jetable de cette sauvegarde : la 016 s'applique en 655 ms ; 8 entreprises ; journal de 93 lignes à l'empreinte identique ; aucun établissement sans organisation ; journal toujours protégé ; second passage sans rien à appliquer. La copie a été supprimée.
- **Production :** déploiement `restogest-ldvl1f2md` (main `c74e914`, via `chantier-espaces-roles` → `qualite-site` → `main`). La 016 s'est appliquée en 118 ms et `/health` répond 16/16.
- **Vérifications après la mise en ligne** (HTTP public, et une copie jetable de la production supprimée ensuite ; aucune requête sur la base de production) :
  - journal : 93 lignes identiques à la sauvegarde, modification et suppression refusées ;
  - 8 entreprises, toutes rattachées à une organisation ; aucune organisation active sans propriétaire actif ;
  - vitrine 243/243, menu QR, démo sans verrouillage, connexion, mot de passe oublié : 22/22 ;
  - journaux Vercel : 0 erreur et 0 réponse 5xx.
- **Retour arrière possible :**
  - code : `restogest-d3cwlwg9u`, compatible avec la base en 016 ;
  - base : `backup-avant-016-20261214`, après accord préalable.

### Reporté
- Appareil et dernière activité des sessions : Super-Admin lot 1 (livré, voir ci-dessous).
- Partie B (vitrine mobile, animations, performance) : après validation de la partie A en production.

## Super-Admin lot 1, livraison A : réalisé

> Plan, décisions Q1 à Q8, écarts et compléments : [SUPER-ADMIN-LOT1-PLAN.md](SUPER-ADMIN-LOT1-PLAN.md) (§ 11 et § 12). Procédure d'urgence : [ADMIN-URGENCE.md](ADMIN-URGENCE.md). Schéma de base en version **017** (17/17). Mise en production le 14/12/2026 au soir (heure de Dakar).

### Livré
- **Comptes administrateurs nominatifs** en base, mot de passe en Argon2id uniquement. Rôles `owner`, `support`, `accounting`, `read_only` (seul `owner` est utilisé dans ce lot).
- **Double authentification obligatoire :**
  - TOTP à 6 chiffres, pas de 30 s, marge ±1, anti-rejeu ;
  - secret chiffré en AES-256-GCM avec `ADMIN_TOTP_ENCRYPTION_KEY` ; sans cette clé, toute connexion est refusée ;
  - 10 codes de secours à usage unique, 3 appareils au plus ;
  - procédure d'urgence en ligne de commande (`scripts/admin-urgence-mfa.mts`).
- **Domaine dédié `admin.myrestogest.com` :**
  - l'administration répond 404 sur `myrestogest.com` ;
  - `noindex`, politique de sécurité stricte, `Disallow: /admin` retiré de `robots.txt` ;
  - cookies `__Host-rg_admin` et `__Host-rg_admin_csrf` ;
  - sessions de 30 min d'inactivité et de 8 h au plus ;
  - routes de finances de la plateforme regroupées sous `/api/admin/finance/*` (14 routes).
- **Reconfirmation par code** : un code par action pour les paiements, remboursements, versements, suspensions et la sécurité du compte ; un code valable 5 min pour les réglages.
- **Échecs comptés en base :** alerte à 3 échecs, verrouillage de 15 min à 10, e-mail au verrouillage.
- **Alertes e-mail** (Resend), avec le lien « Ce n'était pas moi ». Les adresses IP n'y figurent que par leurs 2 premiers octets, avec pays et ville.
- **Mot de passe oublié :**
  - lien à usage unique valable 30 min ;
  - un code TOTP ou un code de secours est en plus obligatoire ;
  - la double authentification n'est jamais réinitialisée par ce moyen ;
  - toutes les sessions sont fermées après le changement ;
  - même réponse que l'adresse existe ou non.
- **Changer mon mot de passe** : ancien mot de passe + code.
- **Page Sécurité** : appareils, codes de secours, sessions, « Déconnecter partout », mot de passe.
- **Journal administrateur `admin_audit_log`**, immuable : toute action de la plateforme y est inscrite avec son auteur.
- **Garde unique `adminGuard`**, refus par défaut. Un jeton administrateur n'ouvre aucune route des restaurants. L'exception « facture » est supprimée.
- **Sessions des restaurants** : appareil et dernière activité, affichés dans la fenêtre Sécurité du centre de contrôle.
- **`JWT_SECRET` obligatoire** : plus aucune valeur par défaut dans le code.
- **Comptes séparés** : un compte administrateur et un compte restaurant de même adresse restent totalement indépendants (connexion, mot de passe oublié, sessions, verrouillage, alertes).

### Vérifications
- tsc, Vitest 314/314, build, `npm run test:vitrine` 243/243, en local et sur la production.
- **Préprod** (`restogest-admin-preprod.vercel.app`, jeton de contournement temporaire, révoqué ensuite) :
  - captures de la connexion, de l'enrôlement, des codes de secours, de la reconfirmation, des sessions, du mot de passe oublié et des e-mails ;
  - procédure d'urgence exécutée ;
  - un seul envoi réel d'alerte, reçu par le propriétaire.
- **Défauts trouvés pendant les captures et corrigés :**
  - fenêtre de reconfirmation bloquée après un code faux ;
  - lien de réinitialisation sans effet dans un onglet déjà ouvert ;
  - déconnexion inscrite deux fois au journal.
- **Comptes de test** `qa.admin.20261214@…` et « Test préprod (envoi réel demandé) » : neutralisés sur la préprod (rien supprimé).

### Sauvegarde et déploiement
- **Sauvegarde Neon :** `backup-avant-017-20261214` (`br-hidden-paper-beznraj7`), prise sur la production avant la mise en ligne. **À conserver**, comme les sauvegardes 015 et 016.
- **Répétition** sur une copie jetable de cette sauvegarde :
  - la 017 finale s'applique en 1 s, s'annule et se réapplique ;
  - 8 entreprises, 103 sessions, journal de 93 lignes à l'empreinte identique ;
  - les deux journaux restent protégés.

  La copie a été supprimée.
- **Production :** déploiement `restogest-rmux6cq4r` (main `f79cc78`, via `chantier-espaces-roles` → `qualite-site` → `main`). `/health` répond 17/17.
- **Vérifications après la mise en ligne**, par HTTP public uniquement :
  - administration en 404 sur `myrestogest.com` ;
  - page de connexion sur `admin.myrestogest.com` et routes admin en 401 sans session ;
  - vitrine 243/243.
- **Compte propriétaire** créé et enrôlé par le propriétaire lui-même (codes de secours conservés sur papier, mot de passe changé), alertes reçues.
- **Retour arrière possible :**
  - code : `restogest-ldvl1f2md`, compatible avec la base en 017 ;
  - base : `backup-avant-017-20261214`, après accord préalable.

### Livraison B : prévue le 22/12/2026, sur accord du propriétaire
- Retirer du code l'ancien accès : `config.legacySuperAdmin`, la création de compte à partir de l'identifiant `SUPER_ADMIN_*` et l'alerte qui l'accompagne.
- Supprimer le module mort « Finances MyRestoGest » de l'application restaurant (`saas-admin`).
- Arrêter la lecture d'`admin_security_events` et d'`admin_revoked_tokens` côté code. Les tables sont conservées.
- Le propriétaire retire ensuite `SUPER_ADMIN_EMAIL`, `SUPER_ADMIN_PASSWORD` et `SUPER_ADMIN_NAME` dans Vercel (Production et Preview). Les commandes lui seront fournies.

---

## 0. En bref

**L'existant est une bonne base.** L'isolation entre entreprises est appliquée par la base de données elle-même :
- la RLS (sécurité par ligne de PostgreSQL) filtre chaque table métier ;
- un contexte de session signé est vérifié à chaque requête ;
- les droits de l'application sont abaissés vers le rôle `restogest_app`.

Les autorisations de la phase 5 sont bien vérifiées côté serveur, module par module. Elles reposent sur 26 permissions atomiques et 7 postes prédéfinis.

**Ce qui manque pour ce chantier :**
- **Pas de rôle « Gérant ».** Les postes existants (caissier, serveur, cuisine, stock, comptable, responsable de salle) n'ont aucun niveau intermédiaire entre propriétaire et employé.
- **Permissions trop grossières.** Par exemple, `staff:manage` donne d'un bloc la création des comptes ET l'attribution des droits. `pos:pay` donne d'un bloc l'encaissement, l'annulation et le remboursement.
- **Données financières visibles par des rôles opérationnels :** chiffre d'affaires et prix de revient.
- **Pas de vraie notion d'établissement.** Aujourd'hui, 1 entreprise = 1 établissement. La création d'un « site supplémentaire » existe déjà côté serveur, mais :
  - chaque site est une entreprise séparée, liée par une astuce (`last_payment_ref = 'MULTI-SITE:<id>'`) ;
  - il n'y a ni changement d'établissement, ni vue consolidée ;
  - un employé ne peut pas être rattaché à deux entreprises.
- **Historique des actions partiel :** les ventes, paiements, dépenses, achats et l'équipe sont tracés, mais pas les prix, la caisse, les tables ni les stocks.

**Failles trouvées :** 2 graves, 6 moyennes, 6 faibles ou informatives (§1.8). Elles relèvent toutes de la logique applicative, pas de l'isolation en base.

**Architecture proposée.** On garde « 1 entreprise = 1 établissement » comme unité d'isolation : tout le code et toute la RLS restent valables. On ajoute au-dessus une couche **Organisation** (propriétaire, facturation, vue consolidée) et des **affectations** utilisateur ↔ établissement ↔ postes.

**Point d'audit supplémentaire.** Une migration 015 sera bien appliquée automatiquement. En revanche, le mécanisme ne contrôle que la **dernière** migration et ne laisse aucune trace de son application (§1.9). La correction fait partie du lot 1.

**État de la production (lu sur `preprod`) :** 8 entreprises, 8 utilisateurs, 8 rôles, tous « Propriétaire ». Il n'y a encore aucun employé, aucun PIN, aucun multi-site, et 74 lignes d'historique. Le risque de régression sur des comptes employés réels est donc faible aujourd'hui, ce qui est le bon moment pour faire évoluer le modèle.

---

## 1. Audit de l'existant

### 1.1 Modèle de données actuel

| Table | Rôle | Remarques |
|---|---|---|
| `companies` | Entreprise, et en pratique l'établissement | `is_active`, devise, pays (010), WhatsApp (014). Aucun lien de parenté entre entreprises. |
| `users` | Identité globale | E-mail unique sur toute la plateforme (`uq_users_email_lower`). `is_active` est **global** : il vaut pour toutes les entreprises de l'utilisateur. |
| `user_credentials` | Mot de passe argon2id | Interdit au rôle applicatif. |
| `company_users` | Appartenance utilisateur ↔ entreprise | Clé `(company_id, user_id)`, **un seul** `role_id`, `is_active` propre à l'entreprise, PIN par appartenance (`pin_hash`, tentatives, blocage : 014). |
| `roles` | Jeu de permissions JSON, par entreprise | En pratique, **un rôle par employé**, nommé par exemple « Caissier (ab12cd) » si personnalisé. Pas de code de rôle : le poste est **déduit du nom** (`inferRoleCode`). |
| `user_sessions` | Sessions serveur | Liées à **une** entreprise (`company_id`). Révocation, expiration 24 h (12 h pour une session ouverte par PIN). |
| `audit_logs` | Historique immuable | Déclencheurs sur `sales`, `payments`, `refunds`, `expenses`, `purchases`, `roles`, `company_users`. Immuabilité garantie par un déclencheur. |
| `company_subscriptions` | Abonnement **par entreprise** | Le multi-site hérite de l'abonnement via `last_payment_ref='MULTI-SITE:<racine>'`. |

**Tables métier :** catégories, produits, recettes, stocks, mouvements de stock, achats, fournisseurs, caisse, dépenses, ventes, paiements, remboursements, clients, tables, commandes QR, options. Toutes portent un `company_id`.

**Isolation, en trois couches :**
1. **En base (la plus solide).** `withTenantContext` ouvre une transaction, passe en `restogest_app` (`SET LOCAL ROLE`), puis appelle `set_session_context(token_hash, company_id)`. Cette fonction vérifie que la session est active, que l'utilisateur et l'entreprise sont actifs, que l'appartenance est active, et que la session porte bien sur cette entreprise. Le contexte est ensuite signé (SHA-256 avec un secret en base, l'identifiant de connexion et l'horodatage de la transaction). Les règles RLS filtrent par `app_current_company_id()`, qui revérifie la signature et la session à chaque appel.
   - Vérifié sur `preprod` : `neondb_owner` est bien membre de `restogest_app`, donc l'abaissement de droits a lieu.
   - Les tables QR, `company_settings` et `saas_invoices` ont la RLS active avec des règles, sans être en mode « forcé ». C'est sans effet pour `restogest_app`, qui n'en est pas propriétaire.
2. **Filtres manuels.** Les routeurs `staff`, `subscriptions`, `auth` et `super-admin`, ainsi qu'une partie de `catalog` et `qr-admin`, utilisent `adminPool`, qui **contourne la RLS**. Leur isolation repose uniquement sur des `WHERE company_id = $1` écrits à la main. C'est là que se trouvent les failles (§1.8).
3. **Middlewares.** `requireAuth` recharge en direct le rôle et les permissions depuis la base à chaque requête. `requirePermission` vérifie ensuite les droits.

| Routeur | Requêtes via `adminPool` (sans RLS) | Via `withTenantContext` (RLS) |
|---|---|---|
| cash, customers, inventory, purchases, sales | 0 | 3 à 15 |
| catalog | 6 | 16 |
| qr-admin | 4 | 21 |
| staff | 10 | 0 |
| subscriptions | 21 | 0 |
| auth | 32 | 1 |
| super-admin | 17 | 0 |

### 1.2 Autorisations de la phase 5

**Permissions et postes.**
- **26 permissions** (`src/auth/permissions.ts`) : `dashboard`, `reports`, `tables`, `qr_orders`, `pos` (read / write / pay), `catalog` (read / write / delete), `recipes`, `inventory`, `purchases`, `cash`, `expenses`, `customers`, `staff:manage`, `settings:manage`.
- **7 postes prédéfinis :** owner (`all: true`), cashier, waiter, kitchen, stock_manager, accountant, floor_manager.
- **Il n'y a pas de gérant.**

**Rétrocompatibilité.** `IMPLIED_PERMISSIONS` fait que :
- `cash:read` donne `expenses:read`, et `cash:write` donne `expenses:read` et `expenses:write` ;
- `catalog:read` donne `recipes:read`, et `catalog:write` donne `recipes:read` et `recipes:write`.

Ces correspondances sont appliquées à la vérification, avec un miroir côté interface dans `can()`.

**Personnalisation par employé.** La création ou la modification d'un employé avec des permissions personnalisées crée un rôle dédié. L'effet est immédiat, puisque les permissions sont rechargées à chaque requête.

**Protection du propriétaire (phase 8).** Un acteur sans `all: true` :
- ne peut ni modifier, ni suspendre, ni supprimer, ni changer le mot de passe ou le PIN d'un compte `all: true` ;
- ne peut pas attribuer `all: true`.

**Limites constatées :**
- Un gérant délégué (`staff:manage` sans `all`) **peut s'attribuer à lui-même** toutes les permissions sauf `all`, y compris `settings:manage`, qui donne l'abonnement et les paramètres. Seul le retrait de sa propre `staff:manage` est bloqué (anti-verrouillage).
- `inferRoleCode` déduit le poste du **nom** du rôle (« responsable », « chef »…). Ce poste ne sert qu'à choisir la page d'accueil, mais on ne peut pas construire les trois espaces sur cette heuristique.
- Il n'existe aucune notion de **portée** (« ses propres ventes » ou « toutes les ventes »), ni de **seuil** (remise maximale, montant maximal de remboursement).

### 1.3 Routes API : qui y accède et quel contrôle

Légende : **Auth** = `requireAuth` (session valide, appartenance active, permissions rechargées) ; **Abo** = `requireActiveSubscriptionWriteAccess` (lecture seule si l'abonnement a expiré) ; **RLS** = `withTenantContext`.

**Public (sans session)**
- `POST /api/auth/demo`, `/register`, `/login` (limitation de débit), `/forgot-password`, `/reset-password` : publics par nature, avec jeton à usage unique de 30 minutes.
- `GET /api/subscriptions/plans/public` : public. `POST /api/subscriptions/webhooks/:provider` : signature du fournisseur vérifiée.
- `GET|POST /api/public/qr/menu/:qrToken`, `/menu/:qrToken/orders`, `/menu/:qrToken/service-request`, `/orders/:trackingToken` : jeton QR aléatoire, limitation de débit. ✔
- `GET /health`, `GET /api` : informatifs.

**Authentification (`/api/auth`), Auth seul**
- `/me`, `/accept-terms`, `/logout` ✔
- `/demo/reset` : vérifie que la session est celle de la démo ✔
- `/establishments` (POST, création d'un site) : vérifie `all: true` dans l'entreprise courante, le quota et un abonnement actif ✔. **Aucune interface ne l'utilise.**
- `/terminal-staff` : liste les membres ayant un PIN, à destination de **tout** membre connecté. Acceptable : seuls les noms et rôles sont exposés.
- `/pin-switch` : **tout** membre connecté peut basculer vers **n'importe quel** membre ayant un PIN, **y compris le propriétaire**. Voir la faille H2.

**Équipe (`/api/staff`) : Auth, Abo, `staff:manage`, `adminPool` et filtres manuels**
- `GET /presets`, `GET /`, `GET /activity` (historique limité à 200 lignes) ✔
- `POST /`, `PUT /:userId`, `POST /:userId/status`, `DELETE /:userId`, `POST|DELETE /:userId/pin` : protection du propriétaire ✔, mais **auto-attribution de droits possible** (faille M1).

**Ventes (`/api/sales`) : Auth, Abo, RLS**
- `GET /dashboard-metrics`, `GET /`, `GET /:id`, `GET /:id/receipt` : accessibles avec **l'une** de ces permissions : `dashboard:read`, `pos:read`, `reports:read`, `tables:read`, `cash:read`. Un serveur voit donc le chiffre d'affaires du jour, la tendance sur 30 jours, les meilleurs produits et toutes les ventes de tous les employés (faille M2).
- `POST /`, `PUT /:id`, `POST /:id/items`, `DELETE /:id/items/:itemId` : `pos:write`. La remise (`discountAmount`) est libre, sans plafond.
- `POST /express`, `/:id/payments`, `DELETE /:id/payments/:paymentId`, `/:id/checkout-express`, `/:id/complete`, `/:id/cancel` : `pos:pay` **ou** `cash:write`. `cancel_sale()` rembourse aussi une vente **déjà encaissée** (faille M4).

**Catalogue (`/api/catalog`) : Auth, Abo, RLS (et `adminPool` pour l'import)**
- `GET` : `catalog:read` ou `recipes:read`. **`cost_price` est renvoyé** à tous, cuisine et serveurs compris (faille M2). `GET /products` n'est **ni paginé ni allégé** : les photos y sont incluses en base64 (voir §2.10).
- `POST|PUT` : `catalog:write`. `DELETE` : `catalog:delete`. `/recipes*` : `recipes:read` ou `recipes:write`.
- `/import/preview` et `/import/commit` : `catalog:write`. Modèles CSV et XLSX : lecture.

**Stocks (`/api/inventory`) :** `GET` avec `inventory:read` ou `reports:read`, et `POST /adjustments` avec `inventory:write`, via RLS ✔.

**Achats (`/api/purchases`) :** `GET` avec `purchases:read` ou `reports:read`, écritures avec `purchases:write`, via RLS ✔ (17 routes).

**Caisse (`/api/cash`) :**
- `GET` (sessions, rapport Z) : `cash:read`, `expenses:read` ou `reports:read`.
- Ouverture **et** clôture : `cash:write` (pas de séparation entre les deux).
- `/expenses` : `expenses:read` ou `expenses:write`.

Toutes ces routes passent par la RLS ✔.

**Clients (`/api/customers`) :** `customers:read` ou `customers:write`, via RLS ✔ (liste limitée à 200).

**Tables et QR (`/api/qr`) : Auth, Abo, RLS (et `adminPool` pour 4 requêtes)**
- `/analytics` : `reports:read`, `dashboard:read` ou `qr_orders:read`.
- `/orders*` et `/service-requests*` :
  - en lecture (`GET`) : `qr_orders:read`, `tables:read` ou `pos:read` ;
  - pour l'encaissement (`/pay`) : `pos:pay` ou `cash:write` ;
  - pour le reste : `qr_orders:write`.
- Autres routes :
  - en lecture (`GET`) : `tables:read`, `qr_orders:read` ou `catalog:read` ;
  - `/close-session` : `tables:write`, `pos:write` ou `pos:pay` ;
  - pour le reste : `tables:write` ✔.

**Abonnement (`/api/subscriptions`), après `requireAuth`**
- `PUT /settings` : `settings:manage` ✔ (`PUT /company-settings` et `POST /checkout`, sans écran, supprimées le 13/12/2026 ; paiement par `POST /transactions`, `subscription:manage`).
- `POST /validate-promo`, `GET /current`, `POST /transactions`, `GET /invoices/:id` : **Auth seul**. N'importe quel employé peut créer une transaction d'abonnement, ce qui **abandonne** la transaction en attente du propriétaire portant le même code promo (faille M3). Sur `/invoices/:id`, le contrôle d'accès laisse passer tout rôle `owner`, c'est-à-dire tous les propriétaires de restaurant : **accès aux factures d'autres entreprises** (faille H1).
- `/admin/*` (14 routes) : `ensurePlatformAdminAccess` (Super-Admin, identifiant fixe) ✔.

**Super-Admin (`/api/admin`, 11 routes) :** `requireAuth` et `requireSuperAdmin` partout, cookie séparé, limitation de débit sur la connexion ✔.

**Bilan.** Aucune route métier n'est totalement ouverte : chaque module applique un contrôle au niveau du routeur. Les contrôles insuffisants sont ceux signalés en H1, H2, M1 à M4. Le risque structurel est ailleurs : la règle de chaque route est écrite **à la main dans un filtre par module** (méthode plus motif d'URL). Ajouter une route sans y penser revient à hériter d'une règle par défaut parfois trop large. Par exemple, toute nouvelle route `GET` sous `/api/sales` serait accessible avec `tables:read`.

### 1.4 Authentification et sessions
- **Connexion :**
  - l'e-mail et le mot de passe sont vérifiés, puis l'entreprise est choisie par `SELECT … FROM company_users WHERE user_id = $1` **sans `ORDER BY`**. Un utilisateur rattaché à plusieurs entreprises arrive donc sur l'une d'elles au hasard. Un `companyId` facultatif existe dans le schéma de connexion, mais aucune interface ne s'en sert ;
  - la session est créée en base avec un jeton JWT, dans un cookie HttpOnly plus un jeton CSRF (« double-submit ») ;
  - la page d'accueil après connexion est `defaultRoute`, déduite du poste.
- **Choix de l'établissement :** il n'existe ni route de bascule ni sélecteur.
- **Tablette partagée :** la bascule par PIN à 4 chiffres (`/pin-switch`) est déjà en place.
  - Points forts : PIN haché avec scrypt et sel propre, comparaison en temps constant, blocage de 5 minutes après 5 échecs, historique.
  - Points faibles :
    - n'importe quel membre peut basculer vers le propriétaire ;
    - le blocage se fait par compte visé, sans limite par terminal ni par session ;
    - l'ancienne session n'est pas révoquée.

  Aucun PIN n'est configuré en production à ce jour.
- **Super-Admin :** identifiants pris dans les variables d'environnement, identifiant utilisateur fixe, cookie séparé, révocation persistante ✔.
- **Résilience :** si la relecture des permissions en base échoue, `requireAuth` **reprend les permissions inscrites dans le jeton**. Elles peuvent être périmées (faille L1).

### 1.5 Interface
- **Architecture :** une seule application monopage (`app.js`, 5 900 lignes) avec 12 routes de navigation, filtrées par `ROUTE_PERMISSIONS` et `can()`.
- **Tableau de bord :** il est le même pour tous ceux qui y ont accès. Il n'y a pas d'espace par rôle.
- **Masqué côté interface mais permis côté serveur :**
  - le tableau de bord est masqué sans `dashboard:read`, alors que `/api/sales/dashboard-metrics` répond avec `tables:read` ou `pos:read` ;
  - les prix de revient sont masqués à certains endroits, mais présents dans l'API ;
  - l'abonnement est masqué sans `settings:manage`, alors que `POST /api/subscriptions/transactions` reste ouvert.
- **Inverse, sans risque :** certaines actions sont refusées par le serveur sans que le bouton soit masqué. Résultat : une erreur 403 propre.
- **Absent de l'interface :** aucun sélecteur d'établissement, aucune vue consolidée, aucun écran d'historique global. Seule l'« activité » de l'équipe existe, limitée à 200 lignes.

### 1.6 Ce qui suppose « 1 utilisateur = 1 entreprise = 1 établissement »
1. La connexion choisit une entreprise arbitraire et il n'existe aucune bascule (§1.4).
2. `POST /api/staff` **refuse** (409) de rattacher une adresse déjà présente dans une autre entreprise. Un gérant ne peut donc pas être affecté à deux sites, ni même aux sites du même propriétaire.
3. `users.is_active` est global : suspendre un employé dans une entreprise le suspendrait partout. Le code ne désactive l'utilisateur globalement que s'il n'appartient à aucune autre entreprise : la précaution est déjà en place, mais elle reste fragile.
4. L'abonnement est par entreprise, avec un héritage multi-site via `last_payment_ref` (une astuce, sans clé étrangère) et des quotas comptés par entreprise.
5. Les rôles, le catalogue, les stocks, les fournisseurs et les clients sont propres à chaque entreprise. C'est voulu : chaque site a sa carte. Mais rien ne permet encore de copier ou de partager une carte.
6. La journalisation d'un échec de connexion prend « la première entreprise » au hasard.
7. Côté interface, `state.role` et la session sont uniques, et le stockage local est indexé par entreprise. Ce dernier point est correct.
8. **Point rassurant :** la RLS est fondée sur la session, elle-même liée à une entreprise. Une session ne peut donc jamais atteindre deux entreprises. Le multi-établissements passera par **plusieurs sessions** ou par une **bascule de session**, jamais par un affaiblissement de la RLS.

### 1.7 Données mesurées sur `preprod` (copie de la production, lecture seule)
- 8 entreprises, 8 appartenances, 8 rôles, tous « Propriétaire » (`all: true`).
- 0 utilisateur dans plusieurs entreprises, 0 site lié (`MULTI-SITE`), 0 PIN.
- `audit_logs` : 74 lignes, 88 ko, soit environ 1,2 ko par action.

### 1.8 Failles et incohérences, classées par gravité (état au moment de l'audit ; voir « Étape 1 : réalisé » pour les corrections)

**Graves**
- **H1 : factures SaaS lisibles entre entreprises.** Sur `GET /api/subscriptions/invoices/:id`, l'accès est accordé si `invoice.company_id === req.auth.companyId` **ou** si le rôle est `SUPER_ADMIN`, `OWNER` ou `ADMIN`. Or `req.auth.role` vaut `owner` pour **tout** propriétaire de restaurant. Il suffit donc de connaître l'identifiant d'une facture (un UUID) pour lire celle d'une autre entreprise : montants, références de paiement, données de l'entreprise. *Correction :* accès réservé à l'entreprise de la session plus `subscription:manage`, ou au seul Super-Admin.
- **H2 : prise de contrôle du compte propriétaire par PIN.** Tout membre connecté (un serveur, par exemple) peut appeler `/pin-switch` en visant le propriétaire, si celui-ci a un PIN. Avec 4 chiffres et 5 essais toutes les 5 minutes par compte, sans limite par terminal, on peut tenter environ 1 440 PIN par jour : le code est trouvé en 3,5 jours en moyenne. La faille est latente (aucun PIN en production), mais elle sera critique dès l'arrivée des espaces. *Correction :*
  - interdire la bascule par PIN vers un compte propriétaire, voire vers un gérant (mot de passe exigé) ;
  - limiter les essais par session et par terminal ;
  - révoquer la session précédente ;
  - verrouiller la tablette après inactivité.

**Moyennes**
- **M1 : auto-attribution de droits par un gérant délégué.** Un acteur avec `staff:manage` sans `all` peut, via `PUT /api/staff/:userId`, s'ajouter à lui-même ou à d'autres `settings:manage` (abonnement et paramètres) et toute autre permission sauf `all`. C'est contraire à la règle validée : un gérant n'a accès ni aux accès ni aux paramètres sans autorisation. *Correction :*
  - séparer `staff:write` et `staff:permissions` ;
  - interdire de modifier ses propres droits ;
  - interdire d'accorder une permission qu'on ne possède pas soi-même ;
  - réserver certaines permissions au propriétaire.
- **M2 : données financières exposées aux rôles opérationnels.**
  - `dashboard-metrics` et la liste des ventes répondent avec `tables:read` ou `pos:read` ;
  - `cost_price` est présent dans `GET /api/catalog/products` pour quiconque a `catalog:read`.

  *Correction :* une permission dédiée (`finance:read`), plus un filtrage des champs sensibles à la sortie.
- **M3 : actions d'abonnement ouvertes à tous les membres.** `POST /transactions`, `/validate-promo`, `GET /current` et `/invoices/:id` n'exigent que la connexion. Un employé peut créer une transaction et rendre caduque celle du propriétaire (même code promo, statut passé à `abandoned`). *Correction :* `subscription:manage`.
- **M4 : annulation, remboursement et remise sans garde-fou.** Toute personne ayant `pos:pay` ou `cash:write` peut annuler une vente **déjà encaissée**, ce qui la rembourse. Toute personne ayant `pos:write` peut appliquer une remise illimitée. Il n'y a ni seuil, ni motif obligatoire, ni validation. C'est un risque de fraude classique (encaisser, puis annuler). *Correction :* permissions `sales:refund` et `sales:discount` avec plafond réglable, motif obligatoire, puis demande d'autorisation au lot 2.
- **M5 : mécanisme de migration automatique.** Voir §1.9.
- **M6 : multi-site inutilisable en l'état.** Connexion vers une entreprise au hasard, pas de bascule, employé impossible à rattacher à deux sites, abonnement lié par astuce (§1.6).

**Faibles ou informatives**
- **L1 :** repli sur les permissions du jeton si la base ne répond pas dans `requireAuth`. Pour les routes sans RLS (équipe, abonnement), une permission retirée peut alors rester active jusqu'à l'expiration de la session. *Correction :* refuser l'accès (503) plutôt que de se replier, sauf pour la démo.
- **L2 :** la bascule par PIN ne révoque pas la session précédente. La durée des sessions est fixe, et il n'y a pas de « déconnecter mes autres appareils ».
- **L3 :** le poste est déduit du nom du rôle (`inferRoleCode`). Inadapté pour piloter les espaces : il faut un code de rôle explicite.
- **L4 :** l'historique a des trous.
  - Ne sont pas tracés : les modifications de produits et de prix, les catégories, l'ouverture et la clôture de caisse, les tables, les remises.
  - Les écritures faites via `adminPool` sont tracées par les déclencheurs **sans auteur** (`user_id` nul), car le contexte de session n'est pas initialisé. Le routeur `staff` compense par 6 écritures explicites.
- **L5 :** les tables QR, les factures et `company_settings` ont la RLS active, mais pas en mode forcé. Sans effet aujourd'hui ; à harmoniser par cohérence.
- **L6 :** la journalisation d'un échec de connexion se fait sur « la première » entreprise venue (sans ordre).

### 1.9 Point supplémentaire : la migration 015 sera-t-elle appliquée automatiquement ?

**Le mécanisme réel** (`ensureDatabaseReady`, `src/db/pool.ts`), en mode `postgres` :
1. Au **premier appel** reçu par une instance (`/health` ou toute requête authentifiée), le serveur lit `getLatestMigrationFilename()`, c'est-à-dire le fichier `NNN_*.sql` le plus récent du dossier.
2. Si cinq tables témoins existent **et** que ce fichier est déjà enregistré dans `schema_migrations`, il **s'arrête là** : aucune vérification des empreintes, aucune autre lecture.
3. Sinon, il prend un verrou PostgreSQL (`pg_advisory_lock`), puis lance `applyMigrations`. Cette fonction :
   - vérifie l'empreinte SHA-256 de **toutes** les migrations déjà appliquées (et s'arrête en cas d'écart) ;
   - applique les migrations manquantes dans l'ordre, chacune dans sa propre transaction ;
   - enregistre chaque migration appliquée.
4. En cas d'erreur, le résultat mis en cache est effacé et l'erreur remonte : la requête échoue (`/health` répond 503), et la prochaine requête réessaie.

**Réponse : oui, une 015 sera appliquée automatiquement**, au premier appel après le déploiement. Le nom le plus récent devient `015_…`, absent de `schema_migrations`, donc l'application se déclenche. Le verrou évite qu'elle soit appliquée deux fois quand plusieurs instances Vercel démarrent en même temps.

**Les risques, dont certains passeraient inaperçus :**
1. **Seule la dernière migration est contrôlée.** Si une migration intermédiaire manque alors que la dernière est enregistrée, elle **ne sera jamais appliquée**, sans aucun message. Cela peut arriver avec deux branches qui ajoutent chacune une migration, ou avec un correctif inséré en `014b`.
2. **Pas de journal.** Le démarrage n'écrit **aucune ligne** quand il applique une migration (contrairement à la commande `migrate.ts`). Après un déploiement, seule `schema_migrations.applied_at` en garde la trace, et on ne peut pas la lire sans interroger la base de production.
3. **Les empreintes ne sont vérifiées que lorsqu'une migration est en attente.** Une migration déjà appliquée et modifiée par erreur passe inaperçue jusqu'au jour où l'on ajoute la 015. Ce jour-là, **toute la production tombe** au déploiement (« Somme de contrôle modifiée » à chaque requête), au lieu d'être bloquée avant.
4. **Un échec de migration met tout le site à l'arrêt** dès le déploiement, puisque toutes les requêtes passent par `ensureDatabaseReady`. L'échec est visible, mais c'est une coupure : seul un retour au déploiement précédent la résout. Et seulement si la migration était additive, puisque le schéma a pu commencer à changer.
5. **Durée limite des fonctions Vercel.** Une migration longue (remplissage massif de données) peut dépasser la durée maximale d'exécution. Elle est alors annulée, puis relancée à chaque requête suivante.
6. **Pendant le déploiement, l'ancien code tourne sur le nouveau schéma** pendant quelques instants (instances encore actives). D'où l'obligation de migrations **additives** (« expand / contract »).
7. **Instructions interdites dans une transaction** (`CREATE INDEX CONCURRENTLY`, par exemple) : elles échoueraient. Les écarter des migrations.
8. Le verrou utilise une connexion dite « de session » sur `DATABASE_ADMIN_URL`. Celle-ci doit être une connexion **directe** et non le « pooler » de Neon en mode transaction. C'est le cas en Preview (configuré le 13/12). En Production, la variable est illisible : à vérifier une fois dans le tableau de bord Neon ou Vercel.

**Corrections proposées (lot 1, « fiabilisation des migrations »), à ne pas coder avant validation :**
- `ensureDatabaseReady` compare **l'ensemble** des fichiers du dossier à **l'ensemble** des noms enregistrés, et pas seulement le dernier. S'il manque n'importe quelle migration, on passe sous verrou et on applique.
- Journal explicite : `[MIGRATION] appliquée 015_… en 1,2 s`, `[MIGRATION] aucune migration en attente (15/15)`, `[MIGRATION ERROR] 015_… : <message>`. Ces lignes sont visibles avec `vercel logs`.
- `/health` expose, sans secret, `schemaVersion` (dernière migration appliquée) et `pendingMigrations` (nombre en attente). On pourra ainsi **vérifier la production après déploiement sans requête directe sur la base**.
- **Manifeste d'empreintes** versionné (`src/schema/migrations/checksums.json`) et un test Vitest qui échoue si une migration déjà publiée est modifiée. Le problème est alors détecté **avant** le commit, et non en production.
- Règles écrites dans `docs/` pour toute nouvelle migration : additive, rejouable (`IF NOT EXISTS`), sans `CONCURRENTLY`, remplissages par petits lots, fichier de rollback testé.
- *Option, décision à prendre (Q20) :* appliquer les migrations **pendant le build Vercel** plutôt qu'au premier appel. Un échec ferait échouer le déploiement, sans coupure : l'ancienne version resterait en ligne.

**Comment on testera la 015 sur `preprod` avant la production :**
1. Remettre `preprod` à l'image exacte de la production : `neonctl branches reset preprod --parent`, opération qui ne touche pas la production. Si vous le préférez, on peut aussi créer une branche jetable `preprod-015`.
2. En local, sur `preprod`, avec la configuration vérifiée avant chaque lancement (comme le 13/12) :
   - `npx tsx src/db/migrate.ts` doit afficher « 1 appliquée [015_…], 14 déjà à jour » ;
   - on contrôle ensuite les données : nombres de lignes avant et après, organisations créées, aucune perte.
3. Relancer `migrate.ts` : il doit afficher « 0 appliquée » (rejouable).
4. Tester le **rollback** sur une seconde branche jetable : appliquer le fichier `rollback_015`, vérifier que l'application en 014 fonctionne, réappliquer la 015.
5. **Preview Vercel** (branchée sur `preprod`) : pousser la branche. Le premier appel doit montrer `/health` avec `schemaVersion=015`, des journaux `[MIGRATION]`, puis faire passer les parcours de test par rôle.
6. Remettre `preprod` à zéro depuis la production, puis vérifier une seconde fois que le premier appel de la preview applique bien la 015 automatiquement : c'est la répétition exacte de ce qui se passera en production.
7. Seulement après, et avec votre accord : fusion dans `main`. Contrôle après déploiement : `/health` (`schemaVersion=015`, `pendingMigrations=0`), plus les journaux.

---

## 2. Proposition de conception

### 2.1 Matrice des permissions

**Nouveau catalogue de permissions, rétrocompatible.** Toutes les permissions actuelles sont conservées. Les permissions « historiques » trop larges continuent d'inclure automatiquement leurs nouvelles subdivisions (`IMPLIED_PERMISSIONS`) : aucun rôle existant ne perd ni ne gagne de droit à la migration.

| Domaine | Permissions (nouvelles en **gras**) | L'historique inclut |
|---|---|---|
| Pilotage | `dashboard:read` (opérationnel), `reports:read` (opérationnel), **`finance:read`** (marges, coûts, bénéfices, trésorerie, CA consolidé) | `reports:read` n'inclut **pas** `finance:read` (voir Q9) |
| Ventes | `pos:read`, `pos:write`, `pos:pay`, **`sales:read_all`**, **`sales:discount`**, **`sales:cancel`** (vente non encaissée), **`sales:refund`** (vente encaissée) | `pos:pay` donne `sales:cancel`, `sales:refund`, `sales:discount` ; `pos:read` donne `sales:read_all` (comportement actuel) |
| Caisse | `cash:read`, `cash:write`, **`cash:open`**, **`cash:close`**, `expenses:read`, `expenses:write` | `cash:write` donne `cash:open` et `cash:close` |
| Salle et QR | `tables:read`, `tables:write`, `qr_orders:read`, `qr_orders:write` | — |
| Carte | `catalog:read`, `catalog:write`, `catalog:delete`, `recipes:read`, `recipes:write`, **`catalog:cost`** (voir les prix de revient) | `catalog:write` donne `catalog:cost` |
| Stocks et achats | `inventory:read`, `inventory:write`, `purchases:read`, `purchases:write` | — |
| Clients | `customers:read`, `customers:write` | — |
| Équipe | **`staff:read`**, **`staff:write`** (créer, modifier, désactiver des employés non-propriétaires), **`staff:permissions`** (attribuer des autorisations), **`staff:schedule`** (planning, lot 5), `staff:manage` (historique) | `staff:manage` donne les trois premières |
| Paramètres | **`settings:company`**, **`subscription:manage`**, `settings:manage` (historique) | `settings:manage` donne les deux |
| Contrôle | **`audit:read`** (historique des actions) | `staff:manage` donne `audit:read` |

**Garde-fous serveur valables pour tous, propriétaire excepté :**
- on ne peut accorder qu'une permission que l'on possède soi-même ;
- on ne modifie jamais ses propres droits ;
- `subscription:manage`, `staff:permissions`, `finance:read` et `audit:read` ne sont attribuables que par un propriétaire ;
- rien ne permet d'atteindre `all`.

**Matrice par défaut** (L = lire, C = créer, M = modifier, S = supprimer ou archiver, V = valider ou encaisser ; *r* = réglable par le propriétaire ; — = aucun accès).

| Domaine \ Poste | Propriétaire | Gérant | Resp. de salle | Caissier | Serveur | Cuisinier / Pâtissier | Magasinier | Comptable |
|---|---|---|---|---|---|---|---|---|
| Tableau de bord opérationnel | L | L | L | L *r* | — | — | — | L |
| Finances (marges, bénéfices, trésorerie) | L | — *r* | — | — | — | — | — | L |
| Ventes / POS | LCMV | LCMV | LCMV | LCMV | LCM (ses ventes) | — | — | L |
| Remise | ✔ | ✔ (plafond *r*) | ✔ (plafond *r*) | ✔ (plafond *r*) | — *r* | — | — | — |
| Annuler une vente non encaissée | ✔ | ✔ | ✔ | ✔ | ses commandes *r* | — | — | — |
| Rembourser une vente encaissée | ✔ | ✔ *r* | — *r* | — *r* (demande, lot 2) | — | — | — | — |
| Ouvrir / clôturer la caisse | ✔ / ✔ | ✔ / ✔ | — *r* | ✔ / ✔ *r* | — | — | — | L (rapports Z) |
| Dépenses | LCMV | LC *r* | — | LC *r* | — | — | — | L |
| Tables, QR, commandes | LCMS | LCMS | LCMS | L + encaisser | LCM | L + statut cuisine | — | — |
| Carte et recettes | LCMS | LCM (S *r*) | L | L | L | L (recettes) | LCM | L |
| Prix de revient | L | L *r* | — | — | — | — | L | L |
| Stocks | LCM | LCM | — | — | — | L | LCM | L |
| Achats et fournisseurs | LCMV | LCMV | — | — | — | — | LCMV | L |
| Clients | LCM | LCM | LCM | LCM | L | — | — | L |
| Équipe : voir | ✔ | ✔ | — | — | — | — | — | — |
| Équipe : créer, modifier, désactiver | ✔ | ✔ *r* (hors gérant et propriétaire) | — | — | — | — | — | — |
| Équipe : attribuer des autorisations | ✔ | — *r* | — | — | — | — | — | — |
| Historique des actions | ✔ | — *r* | — | — | — | — | — | ✔ *r* |
| Paramètres de l'établissement | ✔ | — *r* | — | — | — | — | — | — |
| Abonnement et factures | ✔ | — | — | — | — | — | — | — |
| Établissements, vue consolidée | ✔ | ses sites | ses sites | ses sites | ses sites | ses sites | ses sites | *r* |

Le propriétaire peut tout ajuster employé par employé : ajouter ou retirer une permission, plafonner une remise, suspendre un compte. Les postes ne sont que des **modèles de départ**.

### 2.2 Modèle de données cible

```
organizations (1) ──< companies = établissements (N)        [RLS inchangée, par company_id]
      │                      │
      └──< organization_members (user, rôle d'organisation : owner | co_owner | viewer)
                             │
users (1) ──< company_users = affectations (user × établissement : actif, PIN, plafonds, poste principal)
                             └──< company_user_roles (affectation × rôle) ──> roles (postes, par établissement)
```

- **`organizations`** (nouvelle) : `id`, `name`, `primary_owner_user_id`, `billing_company_id` (temporaire), `created_at`. C'est le propriétaire, la future facturation (lot 4) et la vue consolidée.
- **`companies.organization_id`** (nouvelle colonne, nullable, remplie, puis `NOT NULL` dans une migration ultérieure de « contraction »). Un établissement = une ligne `companies`, comme aujourd'hui. **Aucune table métier ne change.**
- **`organization_members`** (nouvelle) : `(organization_id, user_id)`, `org_role` (`owner`, `co_owner`, `viewer` pour le comptable externe), `is_active`. Le propriétaire est membre de l'organisation **et** de chaque établissement, avec le rôle `all`.
- **`roles`** : ajout de `role_code` (`owner`, `manager`, `floor_manager`, `cashier`, `waiter`, `kitchen`, `pastry`, `stock_manager`, `accountant`, `custom`), `space` (`owner`, `manager`, `staff`) et `is_template`. Cela met fin à la déduction par le nom. Les rôles restent par établissement, donc la RLS est inchangée.
- **`company_user_roles`** (nouvelle) : plusieurs postes par affectation (voir Q3). `company_users.role_id` est conservé comme **poste principal** (rétrocompatibilité, page d'accueil).
- **`company_users`** : ajout de `permission_overrides JSONB` (`{"grant": [...], "deny": [...]}`), `limits JSONB` (`{"max_discount_pct": 10, "max_refund_amount": 0}`), `suspended_at`, `suspended_by`, `suspension_reason`.
- **Calcul des droits effectifs :** union des permissions des postes, puis `grant`, puis retrait des `deny`, puis permissions implicites, puis garde-fous. Ce calcul est fait **uniquement côté serveur**, dans un module unique.
- **`audit_logs`** : ajout de `session_id`, `ip_hash`, `user_agent_short`, `source` (`ui`, `pin`, `api`, `system`), plus des index `(company_id, created_at DESC)` et `(company_id, user_id, created_at DESC)`. Nouveaux déclencheurs sur `products` (prix), `categories`, `cash_sessions`, `dining_tables`, et sur les remises (dans `sales`, déjà tracé). L'auteur est renseigné même pour les écritures hors RLS, grâce à un `set_config` local de l'auteur.
- **Remplissage (dans la 015) :**
  - une organisation par entreprise existante (8 en production) ;
  - `organization_members` ← les utilisateurs ayant un rôle `all: true` ;
  - `roles.role_code` ← `inferRoleCode` (une seule fois, pour l'historique), puis `owner` pour `all: true` ;
  - `company_user_roles` ← le `role_id` actuel ;
  - les sites `MULTI-SITE` (0 aujourd'hui) seraient rattachés à l'organisation de leur racine.

  Le remplissage est idempotent (`ON CONFLICT DO NOTHING`).

**Pourquoi pas un `establishment_id` dans chaque table ?** Il faudrait réécrire environ 40 tables, toutes les règles RLS et toutes les requêtes, avec un risque de régression maximal. Le modèle proposé obtient le même résultat fonctionnel (sites séparés, bascule, vue consolidée) en gardant **intacte** l'isolation actuelle, qui est éprouvée.

### 2.3 Stratégie de migration

- **015, additive uniquement :** nouvelles tables et colonnes nullables avec valeur par défaut, remplissage, nouveaux index, nouveaux déclencheurs, fonctions `SECURITY DEFINER` pour la vue consolidée. Aucune suppression, aucun renommage, aucun changement de type.
- **Rétrocompatibilité du code :** le nouveau code lit les nouvelles structures avec repli sur les anciennes (`role_id`, `permissions` JSON). L'ancien code, encore actif quelques instants pendant le déploiement, ignore les nouvelles colonnes.
- **`rollback_015`** : supprime uniquement ce que la 015 a créé (tables, colonnes, déclencheurs, fonctions). Les données préexistantes ne sont pas touchées. Il est testé sur une branche jetable (§1.9).
- **Contraction plus tard (016 ou plus) :** `companies.organization_id NOT NULL`, abandon de l'astuce `MULTI-SITE`, une fois le lot 4 en production et stable.
- **Ordre de déploiement :** `preprod` (local), puis preview `preprod` remise à zéro, puis production avec votre accord, puis contrôle par `/health` (§1.9).

### 2.4 Contrôle d'accès serveur : un mécanisme central

1. **Un seul module** `src/auth/access.ts` :
   - `resolveEffectivePermissions(membership)` ;
   - `can(auth, permission, ctx?)`, avec les garde-fous ;
   - `assertCanGrant(actor, target, perms)` ;
   - `redactForPermissions(rows, auth)`, qui retire `cost_price`, les marges, etc.
2. **Une déclaration de règle par route**, à côté de la route : `guard('sales:refund', { owner: false, limits: 'max_refund_amount' })`. Elle remplace les filtres « méthode + motif d'URL » de chaque module, tout en gardant les mêmes permissions au départ (aucun changement de comportement à iso-fonctionnalité).
3. **Refus par défaut, vérifié par test :** un test parcourt toutes les routes Express montées sous `/api` et **échoue si une route n'a pas de règle déclarée** (ou une mention explicite `public`). Une route oubliée devient impossible.
4. **Établissement actif :** il est **toujours** celui de la session (`user_sessions.company_id`), revérifié par la base (`set_session_context`) dans chaque transaction. Jamais lu dans l'URL, le corps de la requête ou un en-tête.
   - **Bascule :** `POST /api/auth/switch-establishment { companyId }`. Elle vérifie l'affectation active, l'établissement actif et l'organisation. Elle crée une **nouvelle session** pour l'établissement visé, révoque l'ancienne et trace l'opération.
   - **Connexion :** dernier établissement utilisé, sinon le premier par ordre explicite (correction de M6).
5. **Identifiants dans l'URL :** les routes avec RLS sont déjà protégées (un identifiant d'une autre entreprise renvoie « introuvable »). Les routes hors RLS (équipe, abonnement) passent par un utilitaire `scopedQuery(companyId)` obligatoire, et chaque utilisation est couverte par un test « identifiant d'une autre entreprise donne 404 ».
6. **Vue consolidée (propriétaire) :** des fonctions SQL `SECURITY DEFINER` (`org_consolidated_metrics(token_hash, période)`) vérifient que la session appartient à un `owner` ou `co_owner` de l'organisation. Elles ne renvoient que des agrégats par établissement. La RLS des tables métier reste intacte.
7. **Repli fermé :** si la base ne répond pas, `requireAuth` refuse (503) au lieu de reprendre les permissions du jeton (correction de L1).

### 2.5 Navigation et écrans de chaque espace

Après connexion, chacun arrive dans l'espace de son poste principal (`roles.space`) : `owner`, `manager` ou `staff`. Sur ordinateur, menu latéral ; sur tablette, menu latéral repliable ; sur mobile, barre du bas avec 4 entrées maximum plus « Plus ».

- **Espace Propriétaire** :
  - Accueil : vue de l'établissement actif, plus la vue consolidée s'il y en a plusieurs ;
  - Finances : CA, marges, bénéfices, trésorerie, dépenses, rapports Z ;
  - Ventes ;
  - Carte ;
  - Stocks et achats ;
  - Équipe : le centre de contrôle (§2.6) ;
  - Historique des actions ;
  - Paramètres ;
  - Abonnement ;
  - Établissements.
  - En haut : un **sélecteur d'établissement**, affiché seulement s'il y en a plusieurs.
- **Espace Gérant** :
  - Accueil opérationnel : commandes en cours, tables, alertes de stock, caisse du jour ; le CA du jour selon Q9 ; aucune marge ;
  - Commandes et cuisine ;
  - Tables et QR ;
  - Caisse (si autorisé) ;
  - Stocks ;
  - Achats ;
  - Carte ;
  - Équipe (organisation et comptes si autorisé, sans les autorisations) ;
  - Rapports opérationnels.
- **Espace Employé**, par poste :
  - **Serveur** (tablette ou mobile) : plan de salle, prise de commande, commandes QR et appels, « mes ventes » ;
  - **Caissier** : POS plein écran, encaissements, caisse (ouverture et clôture si autorisé), tickets ;
  - **Cuisinier / Pâtissier** : écran cuisine (KDS) plein écran, recettes, stocks en lecture ;
  - **Magasinier** : stocks, alertes, ajustements, réceptions d'achats ;
  - **Responsable de salle** : salle, commandes, encaissement, clients ;
  - **Comptable** (espace propriétaire en lecture seule, voir Q8) : rapports, finances, rapports Z, exports.
- **Commun à tous :** profil, changement de mot de passe, bouton « Changer d'utilisateur » (PIN) sur tablette, indicateur de connexion (déjà en place).
- **Mise en œuvre :** une seule application monopage. `ROUTE_PERMISSIONS` est conservé et complété par `ROUTE_SPACES`. Le menu et la page d'accueil sont générés à partir de l'espace et des permissions **effectives renvoyées par le serveur** (`/me`). L'interface ne recalcule plus les droits implicites : c'est le serveur qui les envoie déjà calculés, ce qui supprime le miroir actuel.

### 2.6 Centre de contrôle du propriétaire

- **Comptes :**
  - liste par établissement et par poste, avec statut (actif, suspendu, jamais connecté), dernière connexion et PIN configuré ou non ;
  - création avec choix du ou des postes, du ou des établissements, de l'identifiant et du mot de passe provisoire.
- **Autorisations :**
  - fiche de chaque employé : permissions héritées des postes, **ajouts** et **retraits** individuels, plafonds (remise, remboursement) ;
  - aperçu « ce que cette personne peut faire ».
- **Suspension et désactivation :**
  - suspension avec motif : révocation immédiate des sessions, PIN bloqué, historique conservé ;
  - désactivation définitive sans suppression : l'historique reste rattaché à la personne.
- **Historique des actions :**
  - filtres par période, personne, type d'action (vente, annulation, remboursement, remise, ouverture et clôture de caisse, modification de stock, de prix, d'autorisation, connexion, bascule par PIN) et établissement ;
  - pour chaque action : qui, quand, depuis quel appareil, valeurs avant et après ;
  - **pagination côté serveur** (50 lignes) et export CSV.
- **Sécurité :**
  - sessions actives par employé, avec « déconnecter partout » ;
  - tentatives de PIN échouées ;
  - alertes simples : remboursements et remises inhabituels (lot 2).

### 2.7 Fonctionnalités des lots ultérieurs : ce qu'on prévoit dès maintenant

| Fonctionnalité | Lot | À prévoir dans le modèle dès la 015 |
|---|---|---|
| Notifications internes | 3 | Rien d'obligatoire. Toutes les clés reposent sur `(company_id, user_id)`, et l'historique a une colonne `action` normalisée (réutilisable comme source d'événements). |
| Tâches gérant vers employés | 3 | Les affectations `company_users` servent de cible. Le futur `tasks(company_id, assignee_user_id, created_by, status, due_at)` sera compatible avec la RLS. |
| Planning, horaires, présences | 5 | La permission `staff:schedule` est réservée dès maintenant. Le PIN par affectation servira au pointage. Une table `shifts` par établissement suivra. |
| Demandes d'autorisation (opérations sensibles) | 2 | `company_users.limits` dès la 015. Les permissions `sales:refund`, `sales:discount` et `cash:close` sont séparées. Future table `approval_requests(company_id, requested_by, action, payload, status, decided_by)`. |
| Multi-établissements complet | 4 | Toute la 015 : organisations, affectations multiples, bascule de session, fonctions consolidées. La facturation par organisation viendra au lot 4. |
| Salaires (si validé) | 5 | Rien dans la 015 : données sensibles, à concevoir avec la Q2. |

### 2.8 Découpage en lots

**Lot 1 (minimal, livrable et testable seul)**

| Sous-lot | Contenu | Fichiers principaux | Complexité |
|---|---|---|---|
| 1a. Fiabilité des migrations | Comparaison de l'ensemble des migrations, journal `[MIGRATION]`, `schemaVersion` et `pendingMigrations` dans `/health`, manifeste d'empreintes et test associé, règles écrites | `src/db/pool.ts`, `src/db/migrate.ts`, `src/app.ts` (`/health`), `src/schema/migrations/checksums.json`, `tests/` | Faible |
| 1b. Correction des failles | H1, H2, M1, M2, M3, M4 (permissions et motif obligatoire ; plafonds simples), L1, L2 | `subscriptions.router.ts`, `auth.router.ts` (PIN), `staff.router.ts`, `sales.router.ts`, `catalog.router.ts`, `auth-middleware.ts` | Moyenne |
| 1c. Modèle multi-établissements (migration 015) | Organisations, membres, `organization_id`, `role_code` et `space`, `company_user_roles`, surcharges et plafonds, enrichissement et index de l'historique, nouveaux déclencheurs, remplissage, `rollback_015` | `src/schema/migrations/015_*.sql`, `rollback_015_*.sql` | Moyenne à élevée |
| 1d. Contrôle d'accès central | `access.ts`, `guard()`, refus par défaut testé, `scopedQuery`, filtrage des champs, bascule d'établissement côté serveur, connexion déterministe, rattachement d'un employé à plusieurs établissements de la même organisation | `src/auth/access.ts` (nouveau), `permissions.ts`, tous les `*.router.ts`, `auth.router.ts`, `staff.router.ts` | Élevée |
| 1e. Trois espaces et leur navigation | Espaces et pages d'accueil, menus par poste, sélecteur d'établissement (s'il y en a plusieurs), `/me` avec les permissions effectives | `src/public/js/app.js`, `staff-ui.js`, `index.html`, `styles.css` | Moyenne à élevée |
| 1f. Centre de contrôle | Comptes, postes multiples, autorisations individuelles, suspension, historique paginé et filtré, export CSV | `staff.router.ts` (et une route d'historique), `staff-ui.js` | Moyenne |

- **Migrations :** une seule, la 015 (plus son rollback).
- **Risques :**
  - régression des autorisations existantes, couverte par les correspondances implicites et des tests d'équivalence ;
  - interface plus lourde (`app.js` fait déjà 5 900 lignes) : extraire les espaces dans des modules ;
  - migration appliquée en production au premier appel, d'où la procédure du §1.9.
- **Tests :** voir §2.9.
- **Charge estimée :** le plus gros lot. Livrable en 3 sous-étapes testables séparément si vous préférez : 1a+1b, puis 1c+1d, puis 1e+1f. C'est ma recommandation.

**Lots suivants (proposition)**
- **Lot 2, opérations sensibles :** demandes d'autorisation (remboursement, remise au-dessus du plafond, clôture de caisse avec écart) validées par le gérant ou le propriétaire, motif obligatoire, alertes simples. Migration 016 (`approval_requests`). Complexité moyenne.
- **Lot 3, communication interne :** notifications dans l'application et tâches du gérant vers les employés (statut, échéance), sans e-mail massif. Migration 017. Complexité moyenne.
- **Lot 4, multi-établissements complet :** création d'un site depuis l'interface, vue consolidée, copie de la carte d'un site à l'autre, **facturation par organisation** (fin de l'astuce `MULTI-SITE`), quotas par organisation, contraction (`organization_id NOT NULL`). Migrations 018 et 019. Complexité élevée. Ce lot touche aux abonnements et aux codes promo, qui exigent des tests de non-régression poussés.
- **Lot 5, planning et présences :** horaires, pointage par PIN, retards et heures. Salaires uniquement si Q2 est validée. Complexité moyenne à élevée.
- **Lot 6, performance et limites Vercel :** liste des produits paginée et sans photos, photos servies à part (cache HTTP), chargement à la demande. Sans migration. Complexité faible à moyenne. **Il peut passer avant le lot 2** : l'urgence est faible aujourd'hui (18 produits en production), mais le risque existe à partir d'environ 60 photos.

### 2.9 Plan de tests

1. **Matrice d'autorisation automatisée (Vitest, PGlite) :**
   - un compte par poste ;
   - pour **chaque route** déclarée, chaque poste tente l'action ; le résultat attendu (200, 403 ou 404) vient d'une table générée depuis la matrice du §2.1 ;
   - test « refus par défaut » : aucune route sous `/api` sans règle.
2. **Escalade de droits :**
   - un gérant tente de s'attribuer `settings:manage` ou `staff:permissions`, d'accorder une permission qu'il n'a pas, de modifier, suspendre ou changer le PIN du propriétaire ;
   - un serveur tente une bascule par PIN vers le propriétaire, puis 10 essais pour vérifier le blocage par terminal.
3. **Isolation :**
   - **entre entreprises :** l'entreprise A essaie chaque identifiant de B (vente, produit, facture, employé, table, transaction) par appel API direct ; attendu : 404 ou 403, jamais de données ;
   - **entre établissements d'une même organisation :** un employé affecté au seul site 1 ne peut ni basculer vers le site 2 ni lire ses données ; le propriétaire peut faire les deux ;
   - **vue consolidée :** refusée pour tout utilisateur qui n'est pas propriétaire de l'organisation.
4. **Migration :** 015 sur une base PGlite contenant une copie des données de type production ; rejouable ; rollback puis réapplication ; nombres de lignes identiques ; organisations créées ; scénario « migration intermédiaire manquante » appliquée (correction 1a) ; manifeste d'empreintes.
5. **Navigateur (Chrome, ordinateur, tablette, mobile) :** un compte distinct par poste. Pour chacun : arrivée dans le bon espace, menu attendu, URL forcée vers un écran interdit (redirection propre et 403 serveur), aucune erreur console.
6. **Non-régression (suite existante, 76 tests, plus parcours navigateur) :** QR Menu et codes, caisse et tickets 58/80 mm, vente express et idempotence, abonnements et essai, codes promo, stocks, commandes, import photos et CSV/XLSX, PWA, démo multi-sessions, diagnostic de connexion, e-mails de réinitialisation.
7. **Preview `preprod` :** la migration au premier appel, puis les points 5 et 6 sur la preview avant toute fusion.

### 2.10 Contraintes Vercel (4,5 Mo par réponse, 4,5 Mo par requête)

- **Liste des produits :** pagination (`?limit=&cursor=`), pas de photo dans la liste (URL d'image à la place), photo servie par `GET /api/catalog/products/:id/image` avec cache. Au POS, chargement par catégorie.
- **Historique des actions, ventes, mouvements :** pagination serveur obligatoire (50 à 200 lignes), filtres en base, export CSV par tranches.
- **Vue consolidée :** agrégats uniquement, jamais les lignes détaillées de plusieurs sites.
- **Import :** environ 3,3 Mo de fichier brut au maximum (base64 dans du JSON). Au-delà, envoi en plusieurs parties (lot 6).

---

## 3. Questions à trancher (avec ma recommandation)

> Questions tranchées le 13/12/2026 : voir « Décisions validées » en tête du document.

1. **Le gérant peut-il créer, modifier ou désactiver des employés ?** *Recommandation :* oui pour les employés hors gérants et propriétaires, activé par défaut (`staff:write`), mais **sans** pouvoir attribuer d'autorisations (`staff:permissions` réservé au propriétaire, activable par lui).
2. **Le gérant peut-il voir les salaires ?** *Recommandation :* non. Il n'existe aujourd'hui aucun module de salaires. S'il est créé (lot 5), il serait réservé au propriétaire.
3. **Une personne peut-elle avoir plusieurs postes ?** *Recommandation :* oui. Ses droits sont l'union de ceux des postes, et le poste principal détermine sa page d'accueil.
4. **Connexion rapide par PIN sur tablette partagée ?** *Recommandation :* oui, elle existe déjà ; à conserver et à durcir : bascule par PIN interdite vers propriétaire et gérant (mot de passe exigé), limite par terminal, verrouillage après X minutes d'inactivité, révocation de la session précédente.
5. **Qui peut annuler une vente, appliquer une remise, ouvrir ou fermer la caisse ?** *Recommandation :*
   - annulation d'une vente **non encaissée** : caissier, responsable de salle, gérant, et le serveur pour ses propres commandes ;
   - **remboursement** d'une vente encaissée : gérant et propriétaire, avec motif obligatoire (caissier sur demande d'autorisation au lot 2) ;
   - **remise** : caissier et responsable de salle jusqu'à 10 % (réglable), au-delà gérant ;
   - **ouverture** de caisse : caissier ;
   - **clôture** : caissier et gérant, avec écart signalé au propriétaire.
6. **Un gérant ou un employé peut-il travailler dans plusieurs établissements ?** *Recommandation :* oui, au sein de la **même organisation** uniquement, avec des affectations et un PIN propres à chaque établissement.
7. **Combien de temps garder l'historique des actions ?** *Recommandation :* 5 ans en ligne (environ 1,2 ko par action, donc quelques dizaines de Mo par établissement), puis archivage. Les ventes, paiements et rapports Z ne sont jamais supprimés tant que le compte existe. Pour les pièces comptables, le droit OHADA impose une conservation de 10 ans : **à confirmer avec votre comptable**.
8. **Le poste « Comptable » est-il conservé, et dans quel espace ?** *Recommandation :* oui, comme un accès « propriétaire en lecture seule » limité aux finances et rapports, possiblement externe (`organization_members.viewer`).
9. **Le gérant voit-il le chiffre d'affaires ?** *Recommandation :* oui pour le CA opérationnel (jour, semaine, par service). Non pour les marges, les bénéfices, la trésorerie cumulée et les coûts, sauf autorisation (`finance:read`).
10. **Le gérant voit-il les prix de revient ?** Il en a besoin pour les achats, mais ils révèlent les marges. *Recommandation :* oui par défaut (`catalog:cost`), retirable par le propriétaire.
11. **Le gérant peut-il modifier les prix de vente ?** *Recommandation :* oui, chaque changement étant tracé dans l'historique (nouveau déclencheur sur `products`).
12. **Plusieurs propriétaires (associés) ?** *Recommandation :* oui, avec un rôle `co_owner` qui a tous les droits sauf retirer le propriétaire principal et gérer la facturation.
13. **Un serveur voit-il seulement ses ventes ?** *Recommandation :* oui pour l'historique. Le plan de salle reste partagé pour le service.
14. **Comment se connectent les employés sans adresse e-mail ?** *Recommandation :* un identifiant interne (par exemple `awa.chezawa`), ou un numéro de téléphone (un module existe déjà, `pin-and-phone.ts`), plus un mot de passe. Puis le PIN sur la tablette de l'établissement.
15. **Suppression d'un employé :** *Recommandation :* jamais de suppression définitive, seulement une désactivation. L'historique reste rattaché à la personne.
16. **Facturation multi-établissements (lot 4) :** *Recommandation :* une facture par organisation, avec un nombre de sites inclus selon la formule. À confirmer avec votre grille tarifaire.
17. **Mode démo :** *Recommandation :* ajouter un « voir en tant que » (propriétaire, gérant, serveur, caissier, cuisine) dans la démo publique, utile pour la vente du produit.
18. **« Voir comme cet employé » pour le propriétaire (aperçu en lecture seule) ?** *Recommandation :* utile, mais à reporter au lot 2.
19. **Découpage du lot 1 :** livraison en 3 sous-étapes (1a+1b, puis 1c+1d, puis 1e+1f) ou en une fois ? *Recommandation :* 3 sous-étapes. Les correctifs de sécurité (1b) arriveraient ainsi vite en production, même avant les espaces.
20. **Moment d'application des migrations :** garder l'application au premier appel (fiabilisée en 1a) ou passer à l'application pendant le build Vercel ? *Recommandation :* garder le premier appel au lot 1, avec les corrections 1a et le test systématique sur `preprod`. Réévaluer l'application au build au lot 4, quand les migrations deviendront plus lourdes.
21. **`DATABASE_ADMIN_URL` en production :** pouvez-vous confirmer, dans le tableau de bord Neon ou Vercel, qu'elle pointe vers l'hôte **direct** (sans `-pooler`) ? Je ne peux pas lire cette variable.

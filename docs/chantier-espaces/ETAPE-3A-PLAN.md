# Étape 3, partie A : les 3 espaces et le centre de contrôle

**Statut : plan validé le 14/12/2026**, avec les décisions E1 à E8 ci-dessous (§ 10). Elles priment sur le reste du document en cas d'écart.

**Références**
- [AUDIT-ET-PLAN.md](AUDIT-ET-PLAN.md) : décisions du 13/12, « Reporté à l'étape 3 », corrections du 14/12.
- [ETAPE-2-PLAN.md](ETAPE-2-PLAN.md).

**Point de départ**
- Production : `restogest-d3cwlwg9u`, main `d86c7d3`, schéma 015 (15/15).

**Lectures faites pour ce plan, toutes sur la branche Neon `preprod` et en lecture seule** (aucune requête sur la production)

| Mesure (preprod) | Valeur |
|---|---|
| Établissements sans organisation | 0 sur 39 |
| Lignes du journal | 583 (560 ko) |
| Lignes génériques sans auteur (« Système ») | 66 `company_users` INSERT, 66 `roles` INSERT, 40 `company_users` UPDATE |
| Écritures `STAFF_*` applicatives | 27 CREATED, 12 PIN_UPDATED, 2 SUSPENDED, 2 ACTIVATED |
| **Lignes du journal contenant une empreinte de PIN (`pin_hash`)** | **31 sur 185 lignes `company_users`** (voir § 0) |

---

## 0. Risque découvert pendant l'audit (hors plan) : empreintes de PIN dans le journal

**Constat**
- Le trigger générique `trg_audit_log_change` (migration 007) recopie la ligne `company_users` entière dans `old_values` / `new_values`.
- Depuis la migration 014, cette ligne contient `pin_hash`, l'empreinte scrypt salée du PIN.
- Chaque création ou modification de PIN, et chaque mise à jour d'un compte qui a un PIN, laisse donc l'empreinte dans le journal immuable. C'est le cas de 31 lignes sur la préprod.
- Volume en production : inconnu, aucune requête n'est faite sur la production. Les 8 comptes mesurés à l'audit n'avaient aucun PIN, mais des PIN ont pu être créés depuis.

**Exposition**
- Aucune API destinée aux restaurants ne renvoie ces valeurs : l'historique d'équipe ne renvoie ni `old_values` ni `new_values`.
- Le journal du Super-Admin (`GET /api/admin/audit-logs`) renvoie `new_values`. Son filtre de clés sensibles ne contient pas `pin_hash` : l'empreinte y est donc visible.
- Un PIN a 4 chiffres. Avec son empreinte, quelqu'un qui lit la base le retrouve en quelques secondes.

**Proposition (décision E1)**
1. **Migration 016** : le trigger générique retire `pin_hash` des lignes `company_users`, comme il retire déjà `password_hash` de `user_credentials`. Les nouvelles lignes ne contiendront plus l'empreinte.
2. **Code** : ajouter `pin_hash` (et tout champ `*_hash`) au filtre du journal Super-Admin. Les nouveaux écrans d'historique fonctionnent par **liste blanche** de champs (§ 4.4).
3. **Lignes déjà écrites** : elles restent, puisque le journal est immuable. On ne désactive pas la protection.
4. **Recommandation aux propriétaires** : changer les PIN existants après le déploiement. Je peux ajouter un message dans l'écran Équipe (« PIN définis avant le JJ/MM : pensez à les renouveler »).

---

## 1. Principes

1. **Le serveur décide, l'interface suit.** L'espace, le menu et la page d'accueil sont calculés côté serveur à partir des droits effectifs et du poste principal, puis renvoyés par `/me`. L'interface ne recalcule plus les droits implicites : le miroir `IMPLIED_PERMISSIONS` d'`app.js` est supprimé. Un écran masqué reste refusé par l'API.
2. **Aucun droit gagné ni perdu au déploiement**, sauf les décisions explicites de ce plan (E4). Le passage des filtres actuels à `guard()` (D1) est prouvé à l'identique, route par route, par un test d'équivalence.
3. **Isolation inchangée.** On ne modifie ni `set_session_context`, ni `app_current_company_id()`, ni `app_current_user_id()`. Une session reste liée à un seul établissement.
4. **Lecture seule centralisée.** Tout nouveau bouton d'écriture est couvert par le verrouillage central du 14/12 (`read-only-lock.js`), grâce à ses sélecteurs génériques. Il n'y a aucun verrouillage écran par écran.
5. **Migration 016 unique, additive et réversible.** Le code actuel (`restogest-d3cwlwg9u`) doit fonctionner sur une base en 016 : c'est le retour arrière sans toucher à la base.

---

## 2. Les trois espaces

### 2.1 Calcul de l'espace (serveur)

L'espace de l'affectation active se calcule sur les **droits effectifs** (union des postes, ajouts et retraits individuels) :

| Condition | Espace |
|---|---|
| `all` | `owner` (Propriétaire) |
| au moins un de `staff:manage`, `settings:manage`, `subscription:manage` | `manager` (Gérant) |
| sinon | `staff` (Employé) |

- C'est la règle `inferRoleSpace` déjà en place, appliquée aux droits effectifs plutôt qu'au seul poste.
- La page d'accueil vient du **poste principal** (`company_user_roles.is_primary` → `roles.role_code`) et non plus du nom du rôle.
- `/api/auth/me` ajoute : `space`, `primaryRoleCode`, `roles: [{code, name, isPrimary}]`, les droits effectifs **déjà développés**, `homeRoute`, `nav` (la liste des écrans autorisés) et `mustChangePassword`.

### 2.2 Écrans par espace

| Écran (route) | Propriétaire | Gérant | Employé |
|---|---|---|---|
| **Vue d'ensemble** (nouvelle, `overview`) : établissements, chiffres consolidés | ✔ | — | — |
| Tableau de bord opérationnel (`dashboard`) | ✔ | ✔ (CA, tickets, alertes ; aucun coût) | selon droits (`dashboard:read`) |
| **Finances** (nouvelle, `finance`) : CA consolidé, dépenses, valorisation des stocks, rapports Z | ✔ | — (sauf `finance:read` accordé individuellement) | — |
| Caisse / POS, Tables et QR, Commandes et cuisine | ✔ | ✔ | selon postes |
| Trésorerie et caisse (`cash`) : ouverture, clôture, dépenses, Z | ✔ | ✔ | caissier |
| Catalogue, Stocks, Achats, Clients | ✔ | ✔ (sans prix de revient ni PMP) | selon postes |
| Équipe (`staff`) | ✔ **centre de contrôle** (§ 3) | ✔ employés uniquement : créer, modifier, désactiver, PIN ; ni droits, ni postes privilégiés | — |
| **Historique des actions** (nouvelle, `audit`) | ✔ | — (E4) | — |
| Abonnement et paramètres (`subscription`) | ✔ | — | — |
| **Mon compte** (nouvelle, `account`) : changer mon mot de passe | ✔ | ✔ | ✔ |

**Page d'accueil**

| Espace | Accueil |
|---|---|
| Propriétaire | Vue d'ensemble |
| Gérant | Tableau de bord |
| Employé, selon le poste principal | caissier → POS ; serveur → Tables ; cuisine → Commandes et cuisine (KDS) ; magasinier → Stocks ; responsable de salle → Tables ; comptable → Trésorerie |

Si le poste principal n'ouvre aucun écran autorisé, l'accueil est le premier écran autorisé.

### 2.3 Navigation

- **Ordinateur** : un menu latéral par espace, avec des groupes « Pilotage », « Service », « Gestion » et « Compte ».
  - Le sélecteur d'établissement de l'étape 2 reste en haut.
  - Un badge d'espace (« Propriétaire », « Gérant », « Caissier »…) s'affiche à côté du nom.
- **Mobile (360 px)** : une barre du bas avec les **4 écrans principaux de l'espace**, plus un bouton « Plus » qui ouvre le reste. Aujourd'hui, la barre a 6 entrées fixes pour tout le monde.
- **Écran interdit forcé par l'URL** (`#finance` pour un employé, par exemple) : redirection vers l'accueil de l'espace avec un message court. Si un appel part quand même, l'API répond 403.

### 2.4 Lecture seule (abonnement échu) dans les trois espaces

**Verrouillage**
- Il est inchangé et central.
- Les nouveaux écrans utilisent les classes et formulaires standards, donc ils sont couverts automatiquement.
- Formulaires ajoutés à la liste des formulaires permis : `change-password-form`, et `staff-suspend-form` si E5 est validé.

**Message selon l'espace**

| Espace | Bandeau et fenêtre |
|---|---|
| Propriétaire | « Régulariser mon abonnement » (inchangé). |
| Gérant ou employé | « L'abonnement de l'établissement a expiré : les saisies sont suspendues. **Contactez le propriétaire** pour le renouveler. » Aucun bouton de paiement, et aucune information de facturation. |

Côté serveur, ces routes restent permises en lecture seule : clôture de caisse (14/12), changement de mot de passe, bascule PIN et, si E5 est validé, **suspension** d'un compte.

### 2.5 Vue d'ensemble et finances du propriétaire (multi-établissements)

**Données**
- Agrégats par établissement de l'organisation de l'établissement actif :
  - CA du jour, de la semaine et du mois ;
  - tickets ;
  - caisse ouverte ou non ;
  - alertes de stock ;
  - statut de l'abonnement.
- Totaux de l'organisation, et en finances : dépenses et valorisation des stocks.

**Accès**
- Calculé côté serveur via `adminPool`.
- La liste des établissements est déduite **uniquement** des affectations actives `all` du propriétaire dans l'organisation (`organization_members.owner`). Elle n'est jamais lue dans la requête.
- Seuls des agrégats sont renvoyés, jamais de lignes détaillées d'un autre établissement.

**Choix sans migration (E7)** : pas de fonction SQL dédiée dans la 016. Ce choix est couvert par des tests d'isolation : organisation B, employé, gérant, établissement d'une autre organisation.

**Plusieurs organisations (E3)**
- La vue liste aussi les autres organisations dont le compte est propriétaire actif, chacune avec ses chiffres.
- La bascule vers un établissement d'une **autre** organisation n'est permise qu'à un **propriétaire actif de l'organisation cible**.
- Tous les autres cas restent refusés, comme à l'étape 2.

---

## 3. Centre de contrôle du propriétaire (écran Équipe)

Il est organisé en quatre onglets : **Comptes**, **Postes et droits**, **Historique** et **Sécurité**.

### 3.1 Comptes

**Liste**
- Par établissement et par poste.
- Statut : actif, suspendu (avec motif et date), mot de passe provisoire en attente, jamais connecté.
- Dernière connexion et PIN défini ou non.

**Création**
- Champs : nom, e-mail, **mot de passe provisoire**, un ou plusieurs postes, poste principal, un ou plusieurs établissements de l'organisation.
- Le compte devra changer son mot de passe à la première connexion (§ 5).

**Autres actions**
- **Modifier** le nom, l'e-mail ou les postes.
- **Réinitialiser le mot de passe** : un nouveau provisoire, avec changement obligatoire et révocation des sessions.
- **Suspendre** avec un motif. La suspension est immédiate : sessions révoquées et refus à chaque requête (étape 2), et le PIN est inutilisable.
- **Réactiver**.

**Plusieurs établissements**

| Action | Route | Contrôles |
|---|---|---|
| Ajouter une affectation | `POST /api/staff/:userId/assignments {companyId, roles[], primaryRole}` | propriétaire uniquement ; l'établissement cible doit être dans l'organisation et le propriétaire doit y être actif ; le poste est recréé dans l'établissement cible à partir du préréglage |
| Retirer une affectation | `DELETE /api/staff/:userId/assignments/:companyId` | désactivation, jamais de suppression |

**Gérant** : mêmes écrans, limités aux employés de l'établissement actif. Il ne voit pas l'onglet « Postes et droits » et ne peut ni attribuer un poste privilégié, ni toucher un gérant ou le propriétaire (règle M1, déjà en place).

### 3.2 Postes et droits

**Fiche d'un employé**
- Postes (plusieurs, un principal).
- Droits hérités des postes, en lecture.
- **Ajouts** et **retraits** individuels, sous forme de cases à trois états : hérité, ajouté, retiré.
- **Plafond de remise individuel** (0 à 100 %, 10 % par défaut).
- Aperçu « Ce que cette personne peut faire », calculé par le serveur.

**Enregistrement** : `PUT /api/staff/:userId/access` (étape 2), inchangé. Ses garde-fous restent actifs :
- « all » refusé ;
- permission inconnue refusée ;
- une même permission ne peut pas être à la fois accordée et retirée ;
- réservé au propriétaire, sinon refus (M1).

L'écran ne propose jamais « all », et les permissions réservées au propriétaire sont signalées.

### 3.3 Historique des actions (bâti sur l'historique corrigé le 14/12)

**API** : nouvelle route `GET /api/audit`, réservée au propriétaire (et à `audit:read` si E4 est validé).

| Élément | Détail |
|---|---|
| Filtres | personne ; type d'action (groupes : ventes, annulations et remboursements, remises, caisse, prix, stocks, équipe et droits, connexions et PIN, abonnement) ; établissement (ceux de l'organisation, comme au § 2.5) ; période (du / au) |
| Pagination | côté serveur, 50 lignes, par curseur (`created_at`, `id`), avec les index de la 015 |
| Ligne affichée | date et heure locale, auteur (nom ; « Système » ou « Inscription » s'il n'y en a pas), libellé français de l'action, module, établissement, source (application, administration, automatique) |
| Détail d'une ligne | valeurs avant / après **par liste blanche** de champs non sensibles : prix, statut, montant, remise, motif, poste, permissions, plafond. Jamais d'empreinte, de jeton, d'IP hachée ni de PIN. |
| Vue par défaut | actions nommées et lignes métier. Les lignes techniques génériques en double (`UPDATE company_users` / `roles`) sont masquées et accessibles par « Afficher le détail technique ». |
| Export | **CSV** (UTF-8 avec BOM, séparateur « ; » pour Excel en français) et **Excel .xlsx** (générateur existant `buildXlsxFromRows`). Mêmes filtres que l'écran, par tranches de 5 000 lignes au plus (limite Vercel de 4,5 Mo). Colonnes : date, établissement, auteur, action, module, référence courte, source. Ni e-mail, ni valeurs brutes. |

### 3.4 Sécurité

- Sessions actives par personne (appareil résumé, dernière activité), avec un bouton « Déconnecter partout ».
- Échecs de PIN récents.

---

## 4. Contrôle d'accès unique (D1)

### 4.1 `guard()`

Un seul point de décision est ajouté dans `src/auth/access.ts` :

```
guard({ any: ['pos:pay', 'cash:write'] })           // au moins une permission
guard({ all: ['staff:manage'], ownerOnly: true })   // propriétaire uniquement
guard.public('menu QR public, jeton aléatoire')     // route publique, raison écrite
guard.authOnly('profil, mot de passe')              // connexion seule
guard.superAdmin()
```

- Chaque route déclare sa règle **à côté de sa définition**.
- `guard()` vérifie, dans l'ordre :
  1. la session ;
  2. le changement de mot de passe obligatoire (§ 5) ;
  3. les droits effectifs ;
  4. l'option `ownerOnly` ;
  5. l'abonnement en lecture seule, sauf les exceptions nommées.
- Les filtres actuels « méthode + motif d'URL » des 8 routeurs sont **remplacés** par ces déclarations, avec exactement les mêmes permissions.

### 4.2 Tests

- **« Tout est refusé par défaut »** : le test parcourt la pile Express de l'application (environ 140 routes sous `/api`, plus `/health` et `/menu-demo`). Il **échoue** si une route n'a ni `guard()`, ni `guard.public()`. Une route oubliée fait donc échouer la suite.
- **Équivalence** : pour chaque route et pour chaque jeu de droits (les 8 préréglages, un compte sans droit, un rôle personnalisé, la démo), l'ancienne règle et la nouvelle donnent la même décision. Les seules différences permises sont celles listées par décision (E4, E5).

---

## 5. Changer mon mot de passe et mot de passe provisoire

| Élément | Détail |
|---|---|
| Page | « Mon compte » → « Changer mon mot de passe ». Accessible à tout utilisateur connecté, dans les 3 espaces, y compris en lecture seule. |
| Route | `POST /api/auth/change-password {currentPassword, newPassword, confirmPassword}`, avec CSRF et limitation des essais (comme la connexion) |
| Règles | mêmes que la réinitialisation : 8 à 128 caractères ; différent de l'actuel ; confirmation identique ; mot de passe actuel vérifié (argon2id) |
| Effets | autres sessions révoquées, session courante conservée ; action `auth.password_changed` au journal, sans aucune valeur |
| Messages d'erreur | sous chaque champ (`form-errors.js`, mécanisme `fields[]` existant) : « Mot de passe actuel incorrect », « 8 caractères au moins », « Les deux mots de passe ne correspondent pas », « Choisissez un mot de passe différent de l'actuel » |
| Mot de passe provisoire | posé lors de la **création** d'un compte par le propriétaire ou le gérant, et lors de la **réinitialisation** par eux. Marqueur `must_change_password = true` (migration 016, E2). |
| Première connexion | `requireAuth` lit le marqueur. Tant qu'il est vrai, toute route renvoie 403 `PASSWORD_CHANGE_REQUIRED`, sauf `/me`, `/change-password`, `/logout` et `/accept-terms`. L'interface affiche uniquement la page de changement, sans menu. La bascule PIN vers un tel compte mène à la même page. Le marqueur tombe au changement. |
| Mot de passe oublié | la réinitialisation par e-mail, choisie par la personne elle-même, efface aussi le marqueur |
| Démo | jamais concernée |

---

## 6. Décisions reportées de l'étape 2

### 6.1 D3 : retrait des écritures applicatives doublées

| Écriture `STAFF_*` | Doublée par un trigger (015) ? | Proposition |
|---|---|---|
| `STAFF_MEMBER_CREATED`, `STAFF_MEMBER_REATTACHED` | oui : `account.created` + `role.assigned` | **retirée** |
| `STAFF_MEMBER_SUSPENDED`, `STAFF_MEMBER_ACTIVATED` | oui : `account.suspended` / `account.reactivated` | **retirée** |
| `STAFF_MEMBER_UPDATED` | en partie : nom et e-mail (table `users`) non couverts | **conservée** |
| `STAFF_MEMBER_REMOVED`, `STAFF_PIN_UPDATED`, `STAFF_PIN_REMOVED` | non | **conservées** |

**Vérification du journal en production avant le retrait**, sans requête sur la base :
- je lis l'historique de la **démo** de production par son API publique (lecture seule) ;
- vous confirmez sur l'écran Historique de votre compte qu'une création et une suspension d'employé donnent bien `account.created` et `account.suspended` avec le bon auteur.

La préprod, qui exécute le même code, fournit en plus la preuve chiffrée : 27 `STAFF_MEMBER_CREATED` d'un côté ; `account.created` attribués avec `source = admin` de l'autre.

### 6.2 Migration 016 unique : `016_org_required_and_audit_author.sql`

| # | Contenu | Réversible par `rollback_016` |
|---|---|---|
| a) D4 | `companies.organization_id` obligatoire. Contrôle préalable bloquant : 0 établissement sans organisation. Contrainte `CHECK … NOT VALID`, puis `VALIDATE`, puis `SET NOT NULL`. Le trigger de compatibilité de la 015 (organisation créée à l'insertion) est **conservé** : l'ancien code continue de créer des établissements valides. | `DROP NOT NULL` + suppression de la contrainte |
| b) Auteur du journal générique | `trg_audit_log_change` est remplacé. Auteur = `app_current_user_id()`, sinon `app.actor_user_id` **ignoré sous `restogest_app`** (règle de `app_audit_write`, étape 2). Il renseigne aussi `source`, `session_id`, `ip_hash`, `user_agent_short` et `organization_id`. | Corps de la 007 restauré à l'identique |
| b) Inscription | `register_company_and_owner` attribue ses lignes au nouveau propriétaire, par une **marque signée** : empreinte HMAC (secret interne `app_security_config.hmac_secret`) de l'identifiant du propriétaire et de l'identifiant de transaction, posée par la fonction elle-même. Les triggers ne l'acceptent que si elle est valide pour la transaction courante. `restogest_app` ne lit pas le secret, donc il ne peut pas la forger. | Corps de la 001 restauré |
| c) PIN (E1) | Le trigger générique retire `pin_hash` des lignes `company_users`. | inclus dans b) |
| d) Mot de passe provisoire (E2) | `user_credentials.must_change_password BOOLEAN NOT NULL DEFAULT false` et `password_changed_at TIMESTAMPTZ NULL`. Les comptes existants restent à `false` : aucune donnée existante modifiée. | `DROP COLUMN` |

**Ce que la 016 ne fait pas**
- Aucune ligne du journal n'est modifiée ; les anciennes lignes « Système » le restent.
- La protection anti-falsification n'est pas touchée.
- Aucune table métier ne change.

**Compatibilité**
- L'ancien code (`restogest-d3cwlwg9u`) sur une base en 016 :
  - le `NOT NULL` est satisfait grâce au trigger de compatibilité ;
  - les nouvelles colonnes sont ignorées ;
  - le trigger remplacé a la même signature.

  **Revenir au code précédent reste donc possible sans toucher à la base.**
- Limite : après un tel retour, les comptes marqués « mot de passe provisoire » ne seraient plus forcés de le changer.

### 6.3 Procédure de la 016 (rien n'est appliqué en production sans votre accord)

1. **PGlite (Vitest)**, dans cet ordre :
   - 001 → 016 sur base vide ;
   - 015 → 016 avec un jeu de données représentatif ;
   - empreinte du schéma, puis `rollback_016`, puis empreinte égale à la 015 ;
   - réapplication de la 016 ;
   - tests d'auteur :
     - signé ;
     - `adminPool` + `app.actor_user_id` ;
     - inscription ;
     - tentative d'usurpation depuis `restogest_app`, qui doit être refusée ;
     - marque d'inscription forgée, qui doit être refusée ;
   - `pin_hash` absent des nouvelles lignes ;
   - journal toujours non modifiable.
2. **Essai à blanc sur une copie de la sauvegarde** `backup-avant-015-20261214` : branche enfant jetable, en 014.
   - Application de 015 puis 016, comme le fera l'enchaînement réel.
   - Comptages, empreinte des droits, rollback, réapplication.
   - La copie jetable est supprimée ensuite. La sauvegarde elle-même n'est jamais touchée.
3. **Préprod** : application par la preview, comptages et empreinte des droits avant / après, rollback puis réapplication, parcours complet.
4. **Avant la production, et avec votre accord** :
   - **nouvelle sauvegarde Neon** de la production, `backup-avant-016-AAAAMMJJ` ;
   - essai à blanc de la 016 sur une copie jetable de cette sauvegarde ;
   - déploiement ;
   - `/health` doit répondre 16/16.

---

## 7. Plan de tests

| Domaine | Tests |
|---|---|
| Non-régression | `tsc`, Vitest **complet**, build, `npm run test:vitrine` |
| D1 | refus par défaut (toutes les routes) ; équivalence ancienne / nouvelle règle pour chaque route × jeu de droits |
| Espaces | `/me` pour chaque préréglage (espace, accueil, `nav`) ; chaque écran hors espace refusé à l'API (403) |
| Isolation | organisation A contre B (vue d'ensemble, historique, export, affectations, bascule) ; employé d'un seul établissement contre le 2ᵉ établissement ; gérant contre vue d'ensemble et finances ; identifiants d'une autre entreprise dans l'URL → 404 |
| Escalade | le gérant tente : `/access`, créer un gérant, s'accorder un droit, modifier, suspendre ou réinitialiser le propriétaire, ajouter une affectation, lire l'historique ; l'employé tente : routes Équipe et export ; un compte au mot de passe provisoire tente d'appeler une route métier (403) |
| Mot de passe | règles, messages par champ, révocation des autres sessions, marqueur, limitation des essais |
| Lecture seule | pour chacun des 3 espaces : 0 bouton d'écriture actif sur chaque écran, message « contactez le propriétaire » pour le gérant et l'employé, exceptions serveur (clôture de caisse, mot de passe, suspension si E5) |
| Migration 016 | § 6.3, étape 1 |
| Historique | filtres, pagination stable, export CSV et XLSX (BOM, séparateur, aucune colonne sensible), liste blanche du détail |

**Préprod, avec captures** de chaque espace sur ordinateur et sur mobile (360 px) :
- propriétaire : vue d'ensemble, finances, centre de contrôle (4 onglets), historique et export ;
- gérant : accueil et équipe ;
- employés : caissier, serveur, cuisine, magasinier ;
- page de changement de mot de passe obligatoire ;
- lecture seule dans les 3 espaces.

Les comptes de test (`qa.etape3.*`) sont neutralisés à la fin, jamais supprimés.

---

## 8. Découpage et livraison

| Phase | Contenu |
|---|---|
| A2 | Serveur : `guard()` + tests D1, 016 + rollback, `/me`, mot de passe, affectations, `/api/audit` + export, D3 |
| A3 | Interface : espaces, navigation, vue d'ensemble, finances, centre de contrôle, mot de passe, message de lecture seule |
| A4 | Tests complets (§ 7) |
| A5 | Préprod : 016, parcours, captures |
| A6 | Rapport, puis **attente de votre accord** |
| A7 | Sauvegarde de la production, essai à blanc, déploiement `chantier-espaces-roles` → `qualite-site` → `main`, vérifications ; retour arrière vers la version en ligne à ce moment-là (aujourd'hui `restogest-d3cwlwg9u`) |

**Risques principaux et parades**

| Risque | Parade |
|---|---|
| Régression d'autorisation (D1) | test d'équivalence exhaustif |
| `app.js` (5 850 lignes) qui grossit | espaces, centre de contrôle et historique dans des modules séparés (`spaces.js`, `control-center.js`, `audit-ui.js`) |
| 016 au premier appel | procédure du § 6.3, transaction unique, retour au code précédent sans toucher à la base |

---

## 9. Décisions à valider

| # | Question | Ma proposition |
|---|---|---|
| **E1** | Empreintes de PIN dans le journal (§ 0) | Retrait de `pin_hash` dans la 016, filtre Super-Admin corrigé, lignes existantes conservées (journal immuable), invitation à renouveler les PIN |
| **E2** | Le mot de passe provisoire exige une colonne : l'ajouter à la 016, au-delà des points a) et b) ? | Oui (`must_change_password`, `password_changed_at`). Comptes existants non marqués. |
| **E3** | Propriétaire de plusieurs organisations | Vue d'ensemble de toutes ses organisations ; bascule vers une autre organisation seulement s'il en est propriétaire actif |
| **E4** | Accès à l'historique | Propriétaire, plus une nouvelle permission `audit:read` attribuable individuellement par lui. Le gérant **perd** l'« activité d'équipe » actuelle (aujourd'hui ouverte par `staff:manage`), conformément à la matrice du 13/12. |
| **E5** | Suspendre un compte pendant la lecture seule | Permis (action de sécurité), comme la clôture de caisse. Création et réactivation restent bloquées. |
| **E6** | Portée de D3 | Retrait de 4 écritures seulement (§ 6.1) ; vérification sur la démo de production et sur votre écran |
| **E7** | Vue consolidée | Agrégats calculés par le serveur (`adminPool` + liste d'établissements déduite de la propriété), sans fonction SQL dans la 016 |
| **E8** | Connexion des employés sans e-mail (décision du 13/12) | **Hors partie A** : elle exige une autre colonne (identifiant) et un autre écran de connexion. À planifier ensuite. |

---

## 10. Décisions validées (14/12/2026)

| # | Décision |
|---|---|
| E1 | **Oui, étendu à toutes les tables suivies par le déclencheur générique** (relevé ci-dessous). La 016 exclut toutes les colonnes sensibles, par une fonction unique `app_audit_redact()` utilisée aussi par les actions nommées de la 015 ; le journal Super-Admin les masque ; les anciennes lignes restent (journal immuable) ; un message invite les propriétaires à renouveler les PIN existants. |
| E2 | Oui : `must_change_password` et `password_changed_at` dans la 016, comptes existants non marqués. |
| E3 | Oui. |
| E4 | **Ajusté.** Le propriétaire voit tout l'historique. Le gérant **garde** l'historique de son ou ses établissements (actions de son équipe), **sans** les actions du propriétaire ni les données financières ou d'abonnement : il ne perd rien par rapport à aujourd'hui. `audit:read` reste attribuable individuellement par le propriétaire. |
| E5 | Oui : la suspension d'un compte **et** « Déconnecter partout » restent possibles en lecture seule. |
| E6 | **Ajusté.** Vérification D3 sur **preprod** (création et suspension d'employé, auteur correct dans l'historique), plus la lecture du journal de la démo de production par son API. |
| E7 | Oui. |
| E8 | Oui, hors partie A. |

### Relevé E1 : colonnes sensibles des tables suivies (preprod, lecture seule, 14/12/2026)

Le déclencheur générique `trg_audit_log_change` est attaché à 7 tables : `company_users`, `expenses`, `payments`, `purchases`, `refunds`, `roles`, `sales` (vérifié dans `pg_trigger`, pas seulement dans les fichiers de migration).

| Table.colonne | Nature | Lignes du journal qui la contiennent non vide (preprod) |
|---|---|---|
| `company_users.pin_hash` | empreinte de PIN | **31** |
| `refunds.gateway_response` | réponse brute du prestataire de paiement (peut contenir des jetons) | 0 (sur 1 ligne `refunds`) |
| `refunds.gateway_transaction_id` | référence du prestataire | 0 (sur 1 ligne `refunds`) |

Aucune autre colonne des 7 tables n'est une empreinte, un jeton, une clé ou un secret. Les tables qui en contiennent (`user_credentials.password_hash`, `user_sessions.token_hash`, `password_reset_tokens.token_hash`, `admin_revoked_tokens.token_hash`, `app_security_config.hmac_secret`, `dining_tables.qr_token`, `qr_orders.tracking_token`) **ne sont pas suivies** par le déclencheur générique ; aucune table d'invitation n'existe.

Hors déclencheur générique : les lignes applicatives `user_terms_acceptances` portent une clé `proofHash` (32 lignes) : empreinte de preuve d'acceptation des CGU, qui n'est pas un secret ; elle est néanmoins masquée à l'affichage (liste blanche) et dans le journal Super-Admin.

**Règle de la 016 (défense en profondeur)** : `app_audit_redact()` retire les colonnes nommées ci-dessus **et** toute clé dont le nom se termine par `_hash`, `_token`, `_secret`, ou contient `password`, `api_key` ou `gateway_response`, quelle que soit la table, y compris pour les tables suivies à l'avenir.

## 11. Écarts et précisions constatés pendant la mise en œuvre (14/12/2026)

| Point | Écart ou précision | Raison |
|---|---|---|
| 016, D4 | `SET NOT NULL` direct au lieu de `CHECK … NOT VALID` puis `VALIDATE` | tables `companies` minuscules (39 lignes en préprod) : verrou de quelques millisecondes ; condition préalable vérifiée dans la migration |
| § 3.4 Sessions | la liste montre l'établissement, l'heure d'ouverture et l'expiration, **sans appareil ni dernière activité** | `user_sessions` n'a pas ces colonnes ; les ajouter élargirait la 016 et imposerait une écriture à chaque requête. À planifier à part si souhaité |
| E4 gérant | « données financières » = lignes paiements, remboursements, dépenses et abonnement exclues ; montants retirés du détail des ventes | l'activité de vente de l'équipe reste visible ; l'écran « Historique d'activité de l'équipe » existant est conservé à l'identique (rien de perdu) |
| E4 portée | le gérant voit l'établissement **actif** de sa session | une session est liée à un seul établissement (étape 2) ; il change d'établissement pour voir l'autre |
| Affectations | un nouvel établissement doit avoir ses CGU acceptées par le propriétaire avant d'y affecter quelqu'un (message clair 409) | règle existante d'acceptation des CGU par établissement |
| Source « admin » | affichée « Application » | désigne une écriture du serveur de l'application, pas du support (les actions du support sont nommées `SUPER_ADMIN_*`) |
| E1 préprod | 98 lignes anciennes portent la clé `pin_hash`, dont 31 avec une empreinte réelle (le relevé du § 10) | les autres ont la valeur nulle ; toutes restent (journal immuable) et sont masquées à la lecture |

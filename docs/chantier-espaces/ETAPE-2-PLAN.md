# Étape 2 — Établissements, affectations, rôles explicites, journal par triggers

Phase A : plan seul. Aucun code ni aucune migration n'est écrit tant que ce plan n'est pas validé.
Référence : `docs/chantier-espaces/AUDIT-ET-PLAN.md` (décisions validées le 13/12/2026).

État de départ mesuré sur la branche Neon **preprod**, en lecture seule :

| Élément | Valeur |
|---|---|
| Migrations | 14/14 (`014_pos_express_photos_pin_and_hardening.sql`) |
| Établissements (`companies`) | 31, tous actifs |
| Comptes (`users`) | 53 |
| Affectations (`company_users`) | 53, toutes actives |
| Rôles | 53 |
| Lignes de journal (`audit_logs`) | 405 |
| Sessions valides | 123 |
| Comptes rattachés à plus d'un établissement | 0 |
| Établissements créés en multi-site (`MULTI-SITE:`) | 0 |
| PIN définis | 7 |

Les volumes de production ne sont pas connus : aucune requête n'est faite sur la production.

---

## 1. Principes qui gouvernent tout le plan

1. **Aucun accès perdu ni gagné.** À la fin de l'étape 2, les droits effectifs de chaque compte dans chaque établissement sont strictement identiques à ceux d'avant. Une requête d'équivalence le prouve, établissement par établissement et compte par compte (§ 5.4).
2. **Les permissions restent la seule source de décision.** Les nouveaux champs `role_code` et `space` décrivent le rôle, mais aucune vérification d'accès ne s'appuie dessus pendant l'étape 2. Le contrôle reste côté serveur et lit les permissions.
3. **L'isolation n'est jamais affaiblie.** On ne modifie ni `set_session_context`, ni `app_current_company_id()`, ni `app_current_user_id()`. Une session reste liée à un seul établissement : changer d'établissement crée une nouvelle session.
4. **La migration 015 est purement additive.** On ajoute des tables, des colonnes nullables ou avec valeur par défaut, des triggers, des politiques RLS et le FORCE. Rien n'est supprimé, renommé ni rendu obligatoire. Le code actuel (`restogest-ojve99ua4`) fonctionne sans changement sur une base qui a reçu la 015.
5. **Chaque changement a son chemin de retour.** Il y en a deux, dans cet ordre :
   - revenir au code précédent, ce qui suffit dans presque tous les cas parce que la 015 est additive ;
   - lancer `rollback_015`, seulement si c'est la migration elle-même qui pose problème.

---

## 2. Schéma proposé

### 2.1 Nouvelle table `organizations`

| Colonne | Type | Contraintes |
|---|---|---|
| `id` | UUID | PK, `gen_random_uuid()` |
| `name` | TEXT | NOT NULL, longueur de 1 à 200 |
| `primary_owner_user_id` | UUID | NULL, FK `users(id)` ON DELETE SET NULL |
| `is_active` | BOOLEAN | NOT NULL DEFAULT true |
| `created_at`, `updated_at` | TIMESTAMPTZ | NOT NULL DEFAULT now() |

- **Index :** `primary_owner_user_id`.
- **RLS :** ENABLE + FORCE.
- **Politique `organizations_select_own` :** SELECT pour `restogest_app` quand `id = public.app_current_organization_id()`.
- **Écritures :** aucune pour `restogest_app`. Les organisations sont créées et modifiées par la migration, par les triggers de compatibilité (SECURITY DEFINER) et par le code serveur via `adminPool`.

**Nouvelle fonction `app_current_organization_id()`.** Elle est STABLE et SECURITY DEFINER, avec `search_path` verrouillé comme les autres. Elle retourne l'`organization_id` de `app_current_company_id()`, ou NULL s'il n'y a pas de contexte signé. Elle s'appuie entièrement sur la vérification existante de la session signée.

### 2.2 `companies` : une colonne ajoutée

- `organization_id UUID NULL REFERENCES organizations(id) ON DELETE RESTRICT`, avec un index.
- La colonne reste nullable pendant l'étape 2. Le passage à NOT NULL se fera dans une migration ultérieure (016, étape 3), une fois que plus aucun code ancien ne pourra tourner.

### 2.3 Nouvelle table `organization_members` (niveau organisation)

| Colonne | Type | Contraintes |
|---|---|---|
| `organization_id` | UUID | FK `organizations` ON DELETE CASCADE |
| `user_id` | UUID | FK `users` ON DELETE CASCADE |
| `org_role` | TEXT | CHECK dans (`owner`, `co_owner`, `viewer`) |
| `is_active` | BOOLEAN | NOT NULL DEFAULT true |
| `created_at` | TIMESTAMPTZ | NOT NULL DEFAULT now() |
| `created_by` | UUID | NULL |

- **PK :** (`organization_id`, `user_id`).
- **Index :** `user_id`.
- **RLS :** ENABLE + FORCE. SELECT seulement, quand `organization_id = app_current_organization_id()`. Aucune écriture pour `restogest_app`.
- `co_owner` et `viewer` sont prévus dans la contrainte mais sans interface dans l'étape 2 (décision du 13/12).

### 2.4 `roles` : rôles explicites (L3)

| Colonne ajoutée | Type | Rôle |
|---|---|---|
| `role_code` | TEXT NULL | CHECK dans (`owner`, `manager`, `cashier`, `waiter`, `kitchen`, `stock_manager`, `accountant`, `floor_manager`, `custom`) |
| `space` | TEXT NULL | CHECK dans (`owner`, `manager`, `staff`) : propriétaire, gérant ou employé |
| `is_template` | BOOLEAN | NOT NULL DEFAULT false (réservé à l'étape 3) |

- Nouvel index UNIQUE (`id`, `company_id`). Il sert de cible à la clé étrangère composite du § 2.5, qui garantit qu'un poste appartient au même établissement que l'affectation.
- Les politiques RLS existantes de `roles` sont inchangées (la table est déjà en FORCE).

**Reprise : règle de calcul de `space`.** Elle ne dépend que des permissions, jamais du nom.

| Condition | `space` |
|---|---|
| `permissions.all = true` | `owner` |
| au moins un de `staff:manage`, `settings:manage`, `subscription:manage` (sans `all`) | `manager` |
| autres cas | `staff` |

**Reprise : règle de calcul de `role_code`.** C'est l'équivalent SQL exact de `inferRoleCode()` (`src/auth/permissions.ts`) :

| Condition | `role_code` |
|---|---|
| `all` | `owner` |
| nom contenant « personnalis » | `custom` |
| « propri », « directeur », « pdg » | `owner` |
| « caiss » | `cashier` |
| « serveur », « waiter » | `waiter` |
| « cuisin », « chef », « kitchen » | `kitchen` |
| « stock », « magasin » | `stock_manager` |
| « comptab », « financ » | `accountant` |
| « salle », « floor », « responsable » | `floor_manager` |
| aucune des conditions précédentes | `custom` |

Ajustement : si `space = manager` et que le nom ne donne pas `owner`, alors `role_code = manager`.

Un test vérifie que la fonction SQL et `inferRoleCode()` donnent le même résultat sur une table de cas. Ces deux colonnes sont **purement descriptives** pendant l'étape 2 (principe 2).

**Nouveau préréglage `manager` (gérant)** dans `ROLE_PRESETS`, conforme aux décisions du 13/12 :

- il inclut `staff:manage`, `sales:refund`, `sales:cancel`, `sales:discount_override`, le tableau de bord et le chiffre d'affaires ;
- il n'inclut pas `finance:read`, `catalog:cost`, `subscription:manage` ni `settings:manage`.

Seul un propriétaire peut l'attribuer : la règle M1 déjà en place dans `staff.router.ts` refuse qu'un compte délégué crée un compte privilégié. Ce préréglage n'est utilisé par aucun compte existant.

### 2.5 Affectations : personne × établissement × postes

L'affectation reste la ligne `company_users` (personne × établissement). On l'enrichit, et les postes passent dans une table de liaison.

**Colonnes ajoutées à `company_users` :**

| Colonne | Type | Rôle |
|---|---|---|
| `permission_overrides` | JSONB | NOT NULL DEFAULT `'{}'`. Forme `{"grant":[…],"deny":[…]}`, validée par CHECK (deux tableaux de chaînes au plus). |
| `limits` | JSONB | NOT NULL DEFAULT `'{}'`. Ex. `{"max_discount_pct": 15}`. CHECK : valeur numérique de 0 à 100 quand elle est présente. Absente = plafond par défaut de 10 %. |
| `suspended_at` | TIMESTAMPTZ | NULL |
| `suspended_by` | UUID | NULL |
| `suspension_reason` | TEXT | NULL, 500 caractères au plus |
| `last_selected_at` | TIMESTAMPTZ | NULL. Dernier établissement choisi, pour une connexion déterministe. |

**Nouvelle table `company_user_roles` (les postes d'une affectation) :**

| Colonne | Type | Contraintes |
|---|---|---|
| `company_id`, `user_id` | UUID | FK composite → `company_users(company_id, user_id)` ON DELETE CASCADE |
| `role_id` | UUID | FK composite (`role_id`, `company_id`) → `roles(id, company_id)` ON DELETE RESTRICT |
| `is_primary` | BOOLEAN | NOT NULL DEFAULT false. Le poste principal détermine la page d'accueil. |
| `created_at` | TIMESTAMPTZ | NOT NULL DEFAULT now() |
| `created_by` | UUID | NULL |

- **PK :** (`company_id`, `user_id`, `role_id`).
- **Index :**
  - UNIQUE partiel (`company_id`, `user_id`) WHERE `is_primary`, soit un seul poste principal ;
  - (`company_id`, `role_id`).
- **RLS :** ENABLE + FORCE. Politiques SELECT, INSERT, UPDATE et DELETE pour `restogest_app` avec `company_id = app_current_company_id()`, sur le même modèle que `company_users`.

**Droits effectifs dans le nouveau code.** On calcule, dans cet ordre :

1. l'union des permissions des postes ;
2. l'ajout de `grant` ;
3. le retrait de `deny` ;
4. l'expansion des permissions impliquées (`IMPLIED_PERMISSIONS`).

Garde-fou : `deny` ne peut pas retirer de droit à un poste `all` (propriétaire). Les overrides ne s'appliquent qu'aux comptes sans `all`.

Après la reprise, chaque affectation a exactement un poste (son `role_id` actuel) et des overrides vides. Le résultat est donc identique à l'ancien calcul (§ 5.4).

**`company_users.role_id` est conservé.** Il désigne le poste principal, reste lu par le code actuel et garde la compatibilité pendant le déploiement. Son retrait éventuel relève d'une étape ultérieure.

**Interface :** aucune dans l'étape 2. Les postes multiples, les overrides et le plafond individuel ne sont modifiables que par l'API, et par un propriétaire seulement (voir le point de décision D2).

### 2.6 `audit_logs` : enrichissement (L4)

**Colonnes ajoutées, toutes nullables :**

| Colonne | Contenu |
|---|---|
| `session_id` | UUID |
| `source` | TEXT, CHECK dans (`app`, `admin`, `trigger`, `system`) |
| `ip_hash` | TEXT : SHA-256 de l'IP avec un sel serveur, jamais l'IP en clair |
| `user_agent_short` | TEXT, 120 caractères au plus |
| `organization_id` | UUID |

**Index ajoutés :**

- (`company_id`, `created_at` DESC) ;
- (`company_id`, `action`, `created_at` DESC) ;
- (`user_id`, `created_at` DESC).

**Inchangé :**

- le trigger anti-falsification `trg_audit_logs_no_tamper` ;
- les triggers génériques `trg_audit_log_change` sur sales, purchases, payments, refunds, expenses, roles et company_users ;
- les écritures applicatives existantes (`STAFF_*`), conservées pendant l'étape 2 (voir R6).

Conservation : 5 ans. Aucune purge n'est écrite dans l'étape 2.

### 2.7 Journal alimenté par triggers : événements couverts

Une nouvelle fonction `trg_audit_semantic()` (SECURITY DEFINER, `search_path` verrouillé) écrit des actions nommées, en plus des lignes génériques existantes.

| Événement | Table et condition | Action écrite |
|---|---|---|
| Création de compte | `company_users` INSERT | `account.created` |
| Suspension / réactivation | `company_users` : `is_active` passe de true à false (ou l'inverse), ou `suspended_at` renseigné ou vidé | `account.suspended` / `account.reactivated` |
| Désactivation globale | `users.is_active` passe de true à false : une ligne par établissement dont le compte est membre | `account.suspended` |
| Changement de poste | `company_users.role_id` modifié ; `company_user_roles` INSERT / DELETE | `role.assigned` / `role.removed` |
| Changement de permissions | `roles.permissions` modifié | `role.permissions_changed`, avec l'ancien et le nouveau jeu |
| Droits individuels | `company_users.permission_overrides` ou `limits` modifié | `access.overrides_changed` / `access.limits_changed` |
| Annulation | `sales.status` passe à `cancelled` | `sale.cancelled`, avec le motif s'il est présent |
| Remboursement | `refunds` INSERT | `sale.refunded` |
| Remise au-delà du plafond | `sales` qui passe à `completed` avec une remise supérieure au plafond applicable | `sale.discount_over_cap`, avec le taux et le plafond |
| Changement de prix | `products.selling_price` ou `cost_price` modifié ; `product_option_values.price_delta` modifié | `product.price_changed` |
| Clôture de caisse | `cash_sessions` qui passe à l'état fermé (et ouverture, à titre informatif) | `cash.closed` / `cash.opened` |
| Changement d'établissement | écrit par le code de l'endpoint de bascule (ce n'est pas un trigger) | `session.switched` |

**Plafond de remise.** Le plafond applicable est `limits.max_discount_pct` de l'auteur, sinon 10. Le trigger se contente d'écrire au journal, il ne bloque rien : le blocage reste dans `sales.router.ts`, comme aujourd'hui.

**Auteur d'une action (`user_id`), dans cet ordre de priorité :**

1. `app_current_user_id()` quand un contexte signé existe ;
2. sinon le GUC non signé `app.actor_user_id`, posé en `set_config(…, true)` (portée de la transaction) par le code serveur qui écrit via `adminPool`. Ce GUC n'est accepté **que si le rôle courant n'est pas `restogest_app`** (contrôle sur `current_user`), de sorte qu'une requête applicative ne peut pas usurper un auteur ;
3. sinon NULL, avec `source = 'system'`.

**Ordre dans la migration :** ces triggers sont créés **après** la reprise des données, pour que la reprise ne produise aucune ligne de journal parasite.

### 2.8 FORCE RLS (L5)

On active le FORCE sur les 13 tables qui ont la RLS sans FORCE :

- company_settings, dining_tables ;
- product_option_groups, product_option_values ;
- qr_menu_settings, qr_order_item_options, qr_order_items, qr_order_status_history, qr_orders ;
- saas_invoices, saas_subscription_transactions ;
- table_service_requests, user_terms_acceptances.

S'y ajoutent les nouvelles tables organizations, organization_members et company_user_roles.

**Garde reprise des migrations 008 et 009.** Le FORCE n'est appliqué que si le propriétaire des tables est superutilisateur ou a BYPASSRLS. Sinon, le FORCE bloquerait les écritures serveur faites via `adminPool`.

- Sur Neon, `neondb_owner` a BYPASSRLS (vérifié sur preprod).
- PGlite tourne en superutilisateur.
- Le FORCE est donc sans effet sur le fonctionnement et constitue une défense en profondeur.

Les tables sans RLS (`user_credentials`, `user_sessions`, `password_reset_tokens`, configuration `saas_*`, `schema_migrations`…) restent hors périmètre. Un test vérifie que `restogest_app` n'a **aucun** privilège dessus.

---

## 3. Migration 015 et rollback

**Fichier :** `src/schema/migrations/015_organizations_assignments_audit.sql`. Elle s'exécute en une seule transaction par le runner existant, avec le verrou consultatif `73910421` et l'empreinte SHA-256.

### 3.1 Ordre des opérations

1. Création de `organizations`, `organization_members` et `company_user_roles`, puis ajout des colonnes et index (§ 2).
2. Création de `app_current_organization_id()`.
3. **Reprise des données** (§ 4), en SQL déterministe sans fonction aléatoire hors `gen_random_uuid()`.
4. **Triggers de compatibilité** pour la période où l'ancien et le nouveau code coexistent :
   - `companies` BEFORE INSERT : si `organization_id` est NULL, on crée l'organisation (nom = nom de l'établissement). Si `last_payment_ref` commence par `MULTI-SITE:<racine>`, on rattache à l'organisation de la racine.
   - `company_users` AFTER INSERT / UPDATE OF `role_id`, `is_active` :
     - on recopie `role_id` dans `company_user_roles` comme poste principal (en remplaçant l'ancien poste principal s'il change) ;
     - si le poste a `all`, on garantit une ligne `organization_members` `owner`.
   - `roles` BEFORE INSERT / UPDATE OF `permissions`, `name` : on calcule `role_code` et `space` s'ils ne sont pas fournis.

   Ainsi, toute écriture de l'ancien code (inscription, `/establishments`, création d'employé, démo) produit des données complètes pour le nouveau.
5. Triggers du journal (§ 2.7) et `GRANT` à `restogest_app` sur les nouvelles tables (SELECT sur organizations et organization_members ; SELECT / INSERT / UPDATE / DELETE sur company_user_roles).
6. Politiques RLS et FORCE avec la garde (§ 2.8).
7. **Contrôles intégrés** : un bloc DO lève une exception, ce qui annule toute la migration, si l'une des conditions suivantes est vraie :
   - un établissement n'a pas d'organisation ;
   - une affectation n'a pas de poste principal ;
   - le nombre de lignes de `company_user_roles` diffère de celui de `company_users` ;
   - les droits effectifs d'une affectation diffèrent.

### 3.2 Script `rollback_015_organizations_assignments_audit.sql`

Il suit la convention des rollbacks 009 à 014 et défait exactement ce qui a été fait, dans l'ordre inverse :

1. Suppression des triggers et fonctions ajoutés : compatibilité, `trg_audit_semantic`, `app_current_organization_id`.
2. `NO FORCE` sur les 13 tables, avec leur liste explicite, pour revenir à l'état mesuré. Les 22 tables déjà en FORCE ne sont pas touchées.
3. Suppression des politiques puis des tables `company_user_roles`, `organization_members` et `organizations`, après suppression de `companies.organization_id`.
4. Suppression des colonnes ajoutées à `company_users`, `roles` et `audit_logs`, et des index ajoutés.
5. `DELETE FROM schema_migrations WHERE filename = '015_…'`.

**Ce qui ne revient pas :** les lignes de journal écrites par les nouveaux triggers sont conservées. On perd seulement leurs colonnes `session_id`, `source`, `ip_hash` et `user_agent_short`. C'est voulu : un journal ne se réécrit pas, et `trg_audit_logs_no_tamper` l'interdit de toute façon.

**Comment le rollback est testé :**

- **en local (PGlite)**, par un test automatique. On applique 001 à 014 et on capture l'empreinte du schéma : tables, colonnes, index, contraintes, politiques, triggers, fonctions et état RLS / FORCE, lus dans `pg_catalog`. Puis on applique 015, puis `rollback_015`. On vérifie que l'empreinte est identique à la capture, puis que 015 se réapplique sans erreur.
- **sur preprod** pendant la phase B : application, rollback, comptages, puis réapplication.

### 3.3 Compatibilité pendant le déploiement

- **Ancien code sur une base en 015 :** il fonctionne, puisque tout est additif et que les triggers de compatibilité complètent les données. Au démarrage, il affiche seulement l'avertissement existant « migration enregistrée en base mais absente de ce déploiement » (`pool.ts:281`). Ce n'est pas une erreur. **Revenir au code `restogest-ojve99ua4` est donc possible sans toucher à la base.**
- **Nouveau code sur une base en 014 :** ce cas n'existe pas, puisque la migration s'applique à la première requête, avant tout traitement. Le code tolère tout de même l'absence des nouvelles colonnes pendant la fenêtre de démarrage, ou alors on s'assure que `ensureDatabaseReady` précède toute route, ce qui est déjà le cas.

---

## 4. Reprise des données existantes

| Règle | Résultat attendu sur preprod |
|---|---|
| Chaque établissement devient une organisation à un seul établissement. Nom de l'organisation = nom de l'établissement. | 31 organisations, 31 établissements rattachés, 0 sans organisation. |
| Exception multi-site : un établissement marqué `MULTI-SITE:<racine>` rejoint l'organisation de sa racine. | 0 cas sur preprod. La règle est testée en local. |
| Propriétaire d'organisation : chaque affectation active dont le poste a `all` → `organization_members` `owner`. `primary_owner_user_id` = le propriétaire le plus ancien (`joined_at`, puis `user_id`). | 31 owners attendus. L'écart est contrôlé et signalé. |
| Chaque affectation reçoit son poste actuel comme poste principal. | 53 lignes `company_user_roles`, toutes `is_primary`. |
| Chaque rôle reçoit `role_code` et `space` (§ 2.4). | 53 rôles classés : 31 `owner`, les autres `staff` ou `manager` selon leurs permissions. |
| Overrides vides, aucun plafond individuel, aucune suspension, `last_selected_at` NULL. | Inchangé fonctionnellement. |
| Rien n'est modifié dans users, sessions, PIN, abonnements ou journal. | 53 / 123 / 7 / 405 identiques avant et après. |

**Démo.** Les établissements de démo (`00000000-0000-4000-8000-000000000001` « Le Palais Gourmand (Démo) », et « Batuta resto (Démo) ») reçoivent chacun leur propre organisation, comme les autres.

**Super-Admin.** Il n'existe pas dans `users` : il a un identifiant de plateforme et un cookie séparé. Il n'est donc pas concerné et ne reçoit aucune affectation. Ses accès passent par `adminPool` et restent inchangés.

**Comptages avant / après en phase B.** On mesure, avant et après :

- les nombres de companies, users, company_users, roles, sessions valides, PIN, audit_logs, ventes et paiements ;
- l'empreinte des permissions par affectation : un hash par (établissement, compte) des droits effectifs, qui doit être identique avant et après.

---

## 5. Changements côté serveur (code de l'étape 2)

### 5.1 Calcul des droits

Un module central `src/auth/access.ts` regroupe :

- `loadEffectiveAccess(companyId, userId)`, qui renvoie les postes, les droits effectifs, le plafond de remise et l'espace ;
- les helpers associés.

`requireAuth` l'utilise à la place de la lecture de `roles.permissions` via `cu.role_id`. C'est toujours une seule requête, avec agrégation des postes.

Le repli de démo (L1) est inchangé. Le plafond de remise de `sales.router.ts` lit la limite individuelle, sinon 10 %.

### 5.2 Bascule d'établissement côté serveur

**Route :** `POST /api/auth/switch-establishment { companyId }`. Elle exige une authentification et une protection CSRF identique aux autres POST.

**Conditions refusées (403) :**

- session de démo ;
- l'établissement cible n'est pas dans la **même organisation** que l'établissement courant ;
- l'établissement cible est inactif ;
- l'affectation n'existe pas, est inactive ou est suspendue ;
- le compte est inactif.

**Si tout est valide :**

- on émet une **nouvelle session**, avec le même mécanisme et la même durée (24 h) que la connexion, et un nouveau cookie ;
- on **révoque l'ancienne** (`revoked_at`) dans la même transaction ;
- on met à jour `last_selected_at` ;
- on écrit `session.switched` dans le journal de l'établissement de départ et dans celui d'arrivée.

L'accès reste vérifié **à chaque requête**, par `set_session_context` et `requireAuth`, comme aujourd'hui : la bascule n'accorde rien de durable.

**Connexion déterministe.** Le choix de l'établissement se fait par :

1. `ORDER BY cu.last_selected_at DESC NULLS LAST, cu.joined_at, cu.company_id` ;
2. en excluant les affectations suspendues.

Aujourd'hui, aucun compte n'a plus d'un établissement, donc rien ne change pour personne.

**`/establishments`** (création d'un établissement multi-site) renseigne explicitement l'`organization_id` de l'organisation courante.

### 5.3 `/api/auth/me` et interface minimale

`/me` ajoute `establishments: [{ id, name }]`, la liste des affectations actives de l'organisation.

Dans l'espace de gestion, un sélecteur apparaît **seulement si cette liste contient plus d'un élément**. Le changement appelle la route de bascule puis recharge la page. Il n'y a rien d'autre côté interface.

### 5.4 Preuve d'équivalence des droits

On écrit une fonction SQL de test et un test Vitest. Pour chaque affectation, on compare :

- les **anciens droits effectifs**, c'est-à-dire `expand(roles.permissions via role_id)` ;
- les **nouveaux droits effectifs**, c'est-à-dire `expand(union des postes) + grant − deny`.

Ils doivent être égaux. La même comparaison tourne en fin de migration (§ 3.1, étape 7) et sur preprod.

### 5.5 Requêtes parallèles sur une même connexion (avertissement pg)

Quatre endroits sont concernés. Dans chacun, `Promise.all` est remplacé par des `await` successifs, et le résultat reste identique :

- `src/modules/sales/payment-calc.ts:218` : `fetchSaleStateWithLock`, 3 requêtes. Ce chemin sert l'encaissement, à 6 endroits ;
- `src/modules/sales/sales.router.ts:468` : GET `/sales/:id`, 2 requêtes ;
- `src/modules/admin/super-admin.router.ts:765` : 4 requêtes ;
- `src/modules/admin/super-admin.router.ts:834` : `/alerts`, 4 requêtes.

**Tests :**

- un test unitaire par endroit, avec un faux client qui compte les requêtes en vol. Le maximum observé doit être 1 ;
- un **détecteur global en mode test** : en `NODE_ENV=test`, `withTenantContext` enveloppe `client.query` et fait échouer le test si deux requêtes se chevauchent. Il couvre ainsi les 531 appels exercés par la suite de tests, pas seulement les quatre connus. Il ne s'active pas en production.

---

## 6. Impact sur les sessions, la démo et /menu-demo

| Sujet | Impact |
|---|---|
| Sessions en cours (123 sur preprod) | **Aucune déconnexion.** Le JWT, `token_hash` et `set_session_context` sont inchangés. Une session ouverte avant la 015 reste valide après, ce qui est testé. Les droits continuent d'être relus à chaque requête et sont identiques (§ 5.4). |
| Connexion | Même écran et même résultat. Le choix d'établissement devient déterministe, sans effet aujourd'hui (aucun compte multi-établissements). |
| Démo, connexion et hydratation | `ensureDemoEnvironment` et `ensureSessionHydrated` insèrent l'établissement, le compte, le rôle et l'affectation : les triggers de compatibilité créent l'organisation, le poste principal et le propriétaire d'organisation. Aucun changement n'est nécessaire dans `demo-seed.ts` ; on ajoute seulement une vérification dans les tests. La bascule est refusée en démo. |
| Démo, réinitialisation | `resetDemoEnvironment` ne supprime que des données métier (ventes, commandes QR, achats, catégories…), jamais l'établissement, les rôles ni les affectations : il n'est pas touché. La réinitialisation produit des lignes de journal génériques comme aujourd'hui, et peut-être `sale.cancelled` si elle annule des ventes. C'est vérifié en phase B ; au besoin, `source = 'system'`. |
| Démarrage à froid en PGlite | La 015 s'applique avec les autres. Les insertions `ON CONFLICT DO NOTHING` passent par les triggers. Ceci est testé. |
| /menu-demo et menu QR public | Ils lisent les tables QR via des fonctions serveur et `adminPool`, qui contourne la RLS. Le FORCE n'y change rien puisque le propriétaire a BYPASSRLS. Ceci est vérifié en phase B : la redirection 302 vers le menu de la table démo, la commande QR de bout en bout et les QR des chevalets. |
| PIN | Inchangés : les colonnes sont conservées, la règle « PIN interdit vers propriétaire ou gérant » existe déjà. |
| Abonnement | Inchangé : il reste par établissement, et l'héritage multi-site passe toujours par `MULTI-SITE:`. |
| Super-Admin | Inchangé. Le journal enrichi lui apparaît avec de nouvelles actions, et les libellés sont ajoutés dans `admin.js`. |

---

## 7. Risques et parades

| # | Risque | Parade |
|---|---|---|
| R1 | Un compte perd ou gagne un droit | Droits effectifs identiques par construction (un poste, overrides vides). Contrôle bloquant dans la migration, test Vitest, empreinte avant / après sur preprod. `role_code` et `space` ne servent à aucune décision. |
| R2 | Fuite entre établissements ou organisations | Fonctions de session inchangées. Nouvelles tables en RLS + FORCE. FK composite poste ↔ établissement. Bascule refusée hors de la même organisation. Tests d'isolation (§ 8.2). |
| R3 | Le FORCE bloque une écriture serveur | Garde « propriétaire superutilisateur ou BYPASSRLS » (vérifié sur preprod). Parcours complet sur preprod. Retour possible par `rollback_015`, qui remet NO FORCE sur les 13 tables. |
| R4 | Échec de migration à la première requête en production | Transaction unique : en cas d'échec, rien n'est appliqué et l'ancien schéma reste. Répétition exacte sur preprod, dont les données sont proches de la production. Sauvegarde par branche Neon avant le déploiement (phase C, avec votre accord). |
| R5 | Fenêtre de coexistence entre ancien et nouveau code | Triggers de compatibilité. Le code ancien reste fonctionnel sur la base en 015 : c'est testé en local en faisant tourner la suite de tests actuelle (`4886a2d`) contre un schéma en 015. |
| R6 | Doublons dans le journal | Les lignes génériques existantes et les `STAFF_*` applicatives coexistent avec les nouvelles actions nommées. C'est acceptable et traçable. Le retrait des écritures applicatives redondantes est proposé pour l'étape 3, une fois les triggers éprouvés. Le compteur d'historique de `staff.router.ts:345` ne sert qu'à décider entre suppression et désactivation, et un historique plus riche ne change pas cette décision. |
| R7 | Usurpation de l'auteur via `app.actor_user_id` | Le GUC est ignoré quand le rôle courant est `restogest_app`. Un test essaie de le poser depuis le rôle applicatif. |
| R8 | Performance de `requireAuth` (agrégation des postes) | Une seule requête avec index (`company_id`, `user_id`). Mesure du temps de réponse sur preprod avant et après. |
| R9 | `trg_audit_log_change` existant et nouvelles colonnes | Les colonnes ajoutées sont nullables, et la fonction existante continue d'insérer sans elles. |
| R10 | Rollback qui casse le code | Ordre imposé : d'abord le code précédent, puis seulement si nécessaire `rollback_015`. Le rollback est testé en local et sur preprod. |
| R11 | Écart entre preprod et production (volumes, comptes multi-établissements, établissements sans propriétaire) | La migration ne suppose rien : elle traite 0, 1 ou plusieurs propriétaires, et les cas `MULTI-SITE`. Ses contrôles bloquants portent sur l'équivalence des droits, pas sur des nombres attendus. |

---

## 8. Plan de tests

### 8.1 Automatiques (Vitest, PGlite)

- **Migration :**
  - 001 → 015 sur base vide ;
  - 001 → 014, puis jeu de données représentatif (tous les préréglages, rôle personnalisé, PIN, multi-site, démo, établissement inactif), puis 015 ;
  - comptages et contrôles.
- **Rollback :** 015 → rollback → empreinte du schéma égale à celle de la 014 → réapplication de la 015.
- **Équivalence des droits :** pour chaque affectation du jeu de données, et pour `role_code` comparé à `inferRoleCode()`.
- **Compatibilité :** écritures « à l'ancienne » (établissement sans organisation, affectation avec seulement `role_id`, rôle sans `role_code`, création multi-site) qui produisent des données complètes.
- **Sessions :** un jeton émis avant la 015 est accepté après ; les droits sont relus à chaque requête.
- **Bascule :**
  - succès dans la même organisation : nouvelle session, ancienne refusée (401) ;
  - refus pour une autre organisation, une affectation absente, inactive ou suspendue, un établissement inactif ou une session de démo ;
  - journal `session.switched`.
- **Connexion :** choix déterministe selon `last_selected_at` ; affectation suspendue exclue.
- **Journal :** pour chaque événement du § 2.7, exactement une ligne nommée, avec le bon auteur, que l'écriture passe par le contexte signé ou par `adminPool` avec `app.actor_user_id`. Aucun journal parasite pendant la reprise. Le journal reste non modifiable.
- **Remise :** une remise sous le plafond n'écrit rien ; au-dessus, on obtient `sale.discount_over_cap` ; un plafond individuel à 15 % est respecté côté serveur et dans le journal.
- **Requêtes parallèles :** concurrence maximale de 1 sur les 4 endroits, et détecteur global actif sur toute la suite.
- **Démo :** connexion, réinitialisation, hydratation à froid ; organisation créée ; /menu-demo en 302.
- **Non-régression :** toute la suite existante (149 tests), `tsc`, build et `npm run test:vitrine`.

### 8.2 Isolation (rôle `restogest_app`, contexte signé de l'établissement A)

- `organizations` ne montre que l'organisation de A ; `organization_members` ne montre que celle-ci.
- `company_user_roles` ne montre que A. Les INSERT, UPDATE et DELETE visant B sont refusés.
- Une FK composite empêche d'affecter un poste de B dans A.
- Sans contexte, on ne voit rien sur les nouvelles tables.
- `relforcerowsecurity = true` sur les 13 tables et les 3 nouvelles, en PGlite.
- `restogest_app` n'a aucun privilège sur `user_credentials`, `user_sessions` ni `password_reset_tokens`.
- `restogest_app` ne peut pas écrire dans `organizations` ni dans `organization_members`.
- Tous les tests d'isolation existants passent.

### 8.3 Preprod (phase B)

- Comptages et empreinte des droits avant la migration.
- Application de la 015, puis comptages et empreinte.
- Rollback, puis comptages et empreinte identiques à la 014.
- Réapplication.
- Parcours navigateur :
  - connexion propriétaire ;
  - démo (connexion et réinitialisation) ;
  - caisse : vente, remise sous et au-dessus du plafond, annulation, remboursement, ouverture et clôture de caisse ;
  - menu QR (/menu-demo et commande) ;
  - employés : création, changement de poste, désactivation, PIN ;
  - abonnement.
- Lecture du journal produit.
- Absence de l'avertissement pg dans les journaux Vercel.

---

## 9. Ce que verront les utilisateurs à la fin de l'étape 2

**Presque rien, comme demandé :**

- aucune déconnexion, aucun écran nouveau, aucun droit changé ;
- le sélecteur d'établissement n'apparaît que pour un compte qui a plus d'un établissement dans son organisation. Sur preprod, cela ne concerne personne aujourd'hui ; un propriétaire qui crée un deuxième établissement le verra ;
- le Super-Admin voit dans les journaux de nouvelles actions nommées (annulations, remboursements, remises hors plafond, changements de prix, clôtures de caisse, changements de droits) ;
- l'avertissement pg disparaît des journaux serveur.

---

## 10. Points de décision à valider

| # | Question | Ma proposition |
|---|---|---|
| D1 | Refonte des routes autour d'un `guard()` unique, avec un test « tout est refusé par défaut » | **Étape 3.** L'étape 2 pose `access.ts`, mais garde les vérifications actuelles route par route, pour limiter le risque. |
| D2 | Postes multiples, droits individuels et plafond de remise individuel : interface ? | **API seule dans l'étape 2**, réservée au propriétaire. L'interface vient à l'étape 3. |
| D3 | Retrait des écritures applicatives `STAFF_*` désormais doublées par les triggers | **Étape 3**, après observation du journal en production. |
| D4 | `companies.organization_id` NOT NULL | Migration 016 à l'étape 3, une fois l'ancien code hors service. |
| D5 | Nom de l'organisation créée | Le nom de l'établissement. Il sera modifiable plus tard. |

Note : le chemin indiqué dans votre message (`docs/chantier-espaces-roles/AUDIT-ET-PLAN.md`) n'existe pas. Le document se trouve dans `docs/chantier-espaces/AUDIT-ET-PLAN.md`, et ce plan est rangé à côté.

---

## 11. Mise en œuvre (phase B) : précisions validées et écarts

Plan validé le 14/12/2026 avec D1 à D5, et quatre précisions :

1. **Suspension immédiate.** Une affectation suspendue (`suspended_at` renseigné ou `is_active = false`) est refusée à chaque requête par `requireAuth`, pas seulement à la connexion et à la bascule. Au moment de la suspension, les sessions de ce compte pour cet établissement sont révoquées, par la route et aussi par un trigger, quel que soit le chemin d'écriture.
2. **Droits individuels.** L'API refuse `all`, refuse toute permission absente de la liste officielle et refuse d'accorder et de retirer la même permission. Seul le propriétaire modifie les droits individuels, les postes multiples et le plafond (`PUT /api/staff/:userId/access`). Un compte délégué est toujours refusé (règle M1), y compris sur lui-même.
3. **Sel de l'IP.** Aucun nouveau secret ni aucune variable d'environnement. L'empreinte est calculée dans la base, par le trigger, avec le secret interne `app_security_config.hmac_secret` : 256 bits aléatoires générés par la migration 001, jamais sortis de la base, et que les rôles applicatifs ne peuvent pas lire. L'IP brute ne vit que le temps de la transaction, dans une variable locale (`set_config(..., true)`).
4. Ce plan est commité avec le code.

**Écarts par rapport au § 2, tous plus restrictifs ou sans effet sur les droits :**

- `company_user_roles` est en **lecture seule** pour `restogest_app`. Toutes les écritures passent par le serveur ou par les triggers.
- Journal des prix : seul le **prix de vente** est journalisé (`products.selling_price` et `product_option_values.price_delta`). Le prix de revient change automatiquement à chaque réception d'achat (PMP) : le journaliser noierait le journal.
- Le FORCE n'est posé que sur les tables qui ne l'avaient pas. La liste est notée dans `migration_015_forced_rls`, pour que `rollback_015` ne retire le FORCE qu'à celles-là. Sur PGlite, la 009 avait déjà forcé les 13 tables, alors que sur Neon elles ne l'étaient pas.
- Un retrait individuel est noté `false` dans les droits effectifs, et `expandImpliedPermissions` ne réintroduit jamais une permission notée `false`. Sans droit individuel, le calcul est strictement identique à celui d'avant.
- Le préréglage « Gérant » apparaît dans la liste des postes proposés au propriétaire lors de la création d'un employé. Un compte délégué ne peut pas l'attribuer, puisqu'il s'agit d'un poste privilégié.
- La garde contre les requêtes parallèles (`src/db/sequential-guard.ts`) est active pour toutes les connexions PGlite en mode test.

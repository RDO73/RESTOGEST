# Super-Admin lot 2 : mon poste de pilotage quotidien (plan)

> Plan rédigé le 16/12/2026 sur la branche `super-admin-lot2` (créée depuis main 98f96bf). **Aucun code écrit.**
> **Plan validé le 16/12/2026.** La livraison B du Super-Admin (22/12) reste un lot séparé.

## Décisions validées (16/12/2026)

| # | Décision |
|---|---|
| Q1 | Onglet « Journaux » **et** lecture de `admin_security_events` retirés dès ce lot. |
| Q2 | Plus de suspension d'un compte employé précis par l'administration. |
| Q3 | Démo publique, plateforme et sites secondaires exclus des compteurs ; les sites secondaires restent visibles dans la fiche du client principal. |
| Q4 | Notes masquables, jamais modifiables ni supprimables. |
| Q5 | Pas de code pour ajouter une note ; l'ajout est journalisé. |
| Q6 | « Offrir des jours » réservé aux abonnements actifs ; deux boutons bien distincts. |
| Q7 | « Prolonger l'essai » : 90 jours au plus par action. **Motif obligatoire** pour « Prolonger l'essai » et pour « Offrir des jours ». |

**Migration 018** : copie jetable de `backup-avant-017-20261214` autorisée d'avance pour l'essai à blanc, puis supprimée (elle seule). Aucune autre copie de la production sans prévenir.

Après la mise en œuvre : tests complets, vérification sur la préprod avec captures (tableau de bord, paiements à valider, fiche client, recherche ; ordinateur et téléphone 360 px), rapport, puis **attente de l'accord avant la production**.

## 0. En bref

- **Premier écran = tableau de bord**, avec dans l'ordre :
  1. la file « Paiements à valider » ;
  2. les revenus du mois en XOF et en GNF, chaque devise séparée (jamais additionnées) ;
  3. les clients par statut ;
  4. les nouveaux inscrits ;
  5. les essais qui expirent dans les 7 jours ;
  6. la répartition Sénégal / Guinée.
- **File « Paiements à valider »** en haut de l'écran.
  - Chaque paiement Wave ou Orange Money en attente montre sa référence, son montant, le client et la formule.
  - Les boutons **Valider** et **Refuser** demandent un code ; le refus demande aussi un motif.
  - Les routes de validation et de refus existent déjà avec la reconfirmation par code : elles sont réutilisées telles quelles.
- **Fiche client complète :**
  - abonnement, quotas utilisés, dernière connexion du propriétaire, paiements, nombre de comptes ;
  - **notes internes** ;
  - **5 actions rapides** : prolonger l'essai, offrir des jours, changer de formule, suspendre, réactiver. Chacune demande un code et est inscrite au journal admin.
- **Recherche** par nom, e-mail, téléphone ou pays, avec des filtres par statut.
- **Téléphone 360 px :** tout l'espace fonctionne au doigt (boutons ≥ 44 px, pas de tableau à faire défiler en largeur).
- **Le Super-Admin ne voit plus aucune donnée interne des restaurants.** L'audit (§ 1.2) a trouvé 3 écarts dans l'existant :
  - le journal des restaurants ;
  - les e-mails de tous les employés ;
  - le nombre de ventes et de caisses ouvertes.

  Je propose de les retirer dans ce lot.
- **Une migration est nécessaire : 018.** Elle ajoute la table des notes internes et ne modifie aucune donnée. Elle suit la même procédure que la 017 (§ 5).
- **Aucun calcul d'abonnement modifié.** Les actions réutilisent la route existante `subscriptions/:id/status`, avec ses règles de prolongation et la propagation multi-sites, derrière des écrans plus simples.

---

## 1. Audit de l'existant (lecture du code, 16/12)

### 1.1 Ce qui existe déjà et sera réutilisé

| Besoin | Existant | Fichier |
|---|---|---|
| Valider / refuser un paiement | `POST /api/admin/finance/transactions/:id/confirm` et `/reject`. Garde `adminGuard`, droit `payments:decide`, **code par action**, journal admin. | `subscriptions.router.ts` |
| Prolonger, changer de formule, changer de statut | `POST /api/admin/finance/subscriptions/:id/status` (`extendDays`, `planCode`, `status`, motif obligatoire), **code par action**. Propage aux sites rattachés (`MULTI-SITE:`). | idem |
| Suspendre / réactiver l'établissement | `POST /api/admin/establishments/:id/status`, **code par action** | `super-admin.router.ts` |
| Liste des établissements | `GET /api/admin/establishments` (statut « effectif » : essai ou actif échu = expiré) | idem |
| Fiche | `GET /api/admin/establishments/:id` | idem |
| Code de reconfirmation, journal | `adminGuard({ confirm: 'action' })`, en-tête `X-Admin-Confirm`, `admin_audit_log` immuable | `src/admin/guard.ts` |
| Fenêtre « Confirmez avec votre code » | `saFetch(..., { confirm })` | `src/admin-ui/admin-core.js` |

### 1.2 Écarts avec la règle « jamais de données internes d'un restaurant »

| # | Écart | Proposition |
|---|---|---|
| E1 | La fiche (`GET establishments/:id`) renvoie les **25 dernières lignes du journal du restaurant** (`audit_logs` : actions, tables, e-mails des employés). | Retiré de la réponse. |
| E2 | La fiche renvoie le **nombre de ventes encaissées** et le **nombre de caisses ouvertes**. | Retirés. Seuls restent les quotas (utilisateurs, tables, produits, sites). |
| E3 | L'onglet « Journaux » (`GET /audit-logs`) lit **le journal de tous les restaurants**, avec les valeurs modifiées (masquées, mais détaillées). | Onglet et route retirés. Le **Journal administrateur** (lot 1, `admin_audit_log`) reste l'unique journal. La lecture de l'ancienne table `admin_security_events` par cette même route disparaît avec elle (**Q1**). |
| E4 | L'onglet « Utilisateurs » (`GET /users`) liste **tous les comptes de tous les restaurants** (nom, e-mail, rôle). | Remplacé par le **nombre de comptes** dans la fiche, plus l'identité du **propriétaire** seule (nom, e-mail, téléphone : c'est le client). La suspension d'un compte précis n'est plus proposée (**Q2**). |
| E5 | Le premier écran affiche le cumul **depuis toujours** sous le titre « Sénégal / Guinée », et le filtre « mois » compte les paiements **créés** dans le mois. | Les « revenus du mois » comptent les paiements **validés** dans le mois (`confirmed_at`). Les remboursements du mois sont affichés à part. |

**Données qui restent visibles :**
- abonnement : formule, statut, échéance, paiements d'abonnement, payeur ;
- usage : comptes, tables, produits et sites, comparés aux quotas ;
- dernière connexion du propriétaire.

**Jamais visibles :** ventes, montants de caisse, clients du restaurant, stocks, produits (seulement leur nombre), journal du restaurant.

---

## 2. Conception

### 2.1 Tableau de bord (premier écran après connexion)

**Nouvelle route `GET /api/admin/dashboard`** (droit `clients:read`). Les montants ne sont renvoyés qu'avec `finance:read`.

| Bloc | Définition |
|---|---|
| Paiements à valider | Transactions `pending`, les plus anciennes en premier, avec la durée d'attente (« depuis 2 h »). Montrées si le droit `payments:decide` est accordé. |
| Revenus du mois | Par devise, **jamais additionnées ni converties** : somme `gross_amount` des transactions `confirmed` dont `confirmed_at` tombe dans le mois en cours (UTC, qui est l'heure de Dakar et de Conakry). Le bloc affiche aussi le nombre de paiements, les remboursements du mois et le mois précédent pour comparaison. |
| Clients par statut | Mêmes règles que la liste actuelle. **Actif** : `active`, échéance non passée. **Essai** : `trial`, non échu. **Expiré** : essai ou actif échu, ou `expired` / `past_due`. **Suspendu** : établissement désactivé **ou** abonnement `suspended` / `cancelled`. Le compteur exclut l'entité plateforme, le tenant de la démo publique et les sites secondaires `MULTI-SITE:` (un client = un établissement principal) : **Q3**. |
| Nouveaux inscrits | Établissements créés depuis 7 jours et depuis 30 jours, mêmes exclusions. |
| Essais qui expirent | Essais non échus dont `trial_ends_at` (à défaut `current_period_end`) tombe dans les 7 prochains jours, du plus proche au plus lointain. Chaque ligne affiche le nom, le pays, « J-3 » et le téléphone du propriétaire, et s'ouvre en un toucher sur la fiche. |
| Répartition par pays | Sénégal / Guinée : nombre de clients par statut, et revenus du mois dans la devise du pays. |

Les requêtes ne lisent que `companies`, `company_subscriptions`, `subscription_plans` et `saas_subscription_transactions`.

### 2.2 File « Paiements à valider »

- **Position :** en haut du tableau de bord, et par un bouton « À valider (n) » toujours présent dans l'en-tête de l'administration.
- **Chaque carte montre :**
  - le moyen (Wave / Orange Money / autre), la **référence** saisie par le client et la référence interne ;
  - le **montant** dans sa devise ;
  - le **client** (lien vers la fiche) et le pays ;
  - la **formule** et la période ;
  - le payeur (nom, téléphone) ;
  - la date d'envoi.
- **Valider :** une fenêtre résume le paiement, puis demande le code. La route existante est réutilisée.
- **Refuser :** le motif est obligatoire (choix rapides : « Référence introuvable », « Montant incorrect », « Doublon », ou texte libre), puis le code est demandé.
  - Aujourd'hui, le motif est facultatif côté serveur : un motif par défaut est mis s'il manque. Il deviendra **obligatoire**, entre 4 et 300 caractères.
- **Après l'action :** la carte disparaît et un message confirme l'action. Une erreur de code laisse la carte en place.

### 2.3 Fiche client complète

**Route `GET /api/admin/establishments/:id`**, revue selon le § 1.2 (droit `clients:read`). Elle affiche :

| Rubrique | Contenu |
|---|---|
| Établissement | nom, type, pays, devise, date d'inscription |
| Propriétaire | nom, e-mail, téléphone, **dernière connexion**, c'est-à-dire la plus récente des dates de session (ouverture ou dernière activité, colonne ajoutée en 017). Une fois la session purgée, c'est la dernière connue. |
| Abonnement | formule, période, statut effectif, **date d'échéance** (fin d'essai ou de période), jours restants |
| Quotas utilisés | **utilisateurs** actifs / max, **tables** / max, **produits** / max, **sites** (établissement + sites rattachés) / max. Les quotas personnalisés (`custom_max_*`) priment sur la formule. |
| Équipe | **nombre de comptes** actifs et inactifs. Aucun nom ni e-mail d'employé. |
| Paiements | historique de l'abonnement (référence, moyen, montant, statut, dates, motif de refus) |
| Notes internes | liste datée, la plus récente en haut, et un champ « Ajouter une note » (§ 2.4) |
| Actions de l'administration | les 10 dernières actions sur ce client, tirées du **journal admin** (et non du journal du restaurant) |

**Actions rapides.** Chacune ouvre une petite fenêtre, demande le **code** et est **inscrite au journal admin**. Pour le restaurant, une ligne « Support MyRestoGest » est aussi écrite dans son journal, comme au lot 1 : c'est déjà le cas pour ces routes.

| Action | Fenêtre | Route (existante) |
|---|---|---|
| Prolonger l'essai | nombre de jours (7 / 14 / 30 ou libre, de 1 à 90), motif | `subscriptions/:id/status` `{ extendDays, reason }`, réservé aux essais |
| Offrir des jours | nombre de jours (1 à 365), motif. Sur un abonnement actif : décale l'échéance. | idem `{ extendDays, reason }` |
| Changer de formule | Essentiel / Pro / Entreprise, avec les quotas de la nouvelle formule affichés. **L'échéance et le prix déjà payé ne changent pas** (aucun calcul d'argent). | idem `{ planCode, reason }` |
| Suspendre | motif obligatoire | `establishments/:id/status` `{ isActive: false, reason }`. Le motif devient obligatoire. |
| Réactiver | motif court | idem `{ isActive: true, reason }` |

- « Prolonger l'essai » et « Offrir des jours » utilisent le même calcul existant : la date repart de la plus tardive entre aujourd'hui et l'échéance. Le journal les distingue par leur action : `client.trial_extended` ou `client.days_offered`.
- **Changement côté serveur :** ces 5 actions passent par des routes fines, par exemple `POST /api/admin/clients/:id/extend-trial`. Chacune n'accepte que ses propres champs et appelle la même fonction que la route existante. Cela évite qu'une fenêtre « Offrir des jours » puisse aussi changer un statut ou des quotas. La route générale reste en place pour l'écran avancé.

### 2.4 Notes internes (migration 018)

**Table `admin_client_notes`**
- Colonnes : `id`, `company_id`, `admin_user_id`, `body` (1 à 2 000 caractères), `created_at`, `hidden_at`, `hidden_by`.
- **Visibles seulement par vous.** Elles demandent un droit nouveau `notes:manage`, accordé au seul rôle `owner`. La table est fermée au rôle applicatif des restaurants, comme toutes les tables `admin_*` (lot 1).
- Elles n'apparaissent dans **aucune** route des restaurants. Un test le vérifie.
- **Pas de modification ni de suppression physique**, comme le journal. Une note peut être **masquée** ; elle reste en base, et le masquage est journalisé (**Q4**).
- **Pas de code demandé pour ajouter une note** : ce n'est ni un abonnement ni de l'argent (**Q5**). L'ajout est journalisé, sans le texte de la note.

### 2.5 Recherche

- **Un seul champ** : nom de l'établissement, nom, e-mail ou téléphone du propriétaire. Ni la casse ni les accents ne comptent.
- **Filtres :** statut (actif, essai, expiré, suspendu, paiement en attente), pays (Sénégal, Guinée) et formule.
- **Côté serveur** (`GET /api/admin/clients?q=&status=&country=&plan=&page=`), 25 résultats par page. Aujourd'hui, le filtrage se fait dans le navigateur sur toute la liste, ce qui ne tiendra pas avec la croissance.
- La recherche par téléphone ignore les espaces et l'indicatif (+221, +224).

### 2.6 Téléphone (360 px)

- **Navigation :** une barre du bas à 4 entrées (Accueil, À valider, Clients, Plus). « Plus » ouvre Journal, Sécurité, Tarifs et Déconnexion. Sur ordinateur, ce sont des onglets en haut.
- **Contenu :** cartes empilées plutôt que tableaux, aucun défilement horizontal, boutons d'au moins 44 px.
- **Fenêtre de code :** le champ s'ouvre avec le clavier numérique (`inputmode="numeric"`, `autocomplete="one-time-code"`).
- **En-tête :** il suit la même règle que le correctif du 16/12, sans aucun texte coupé.

### 2.7 Ce qui ne change pas

- Tarifs, pays, taux, comptes de réception, versements, remboursements : écrans actuels, rangés dans « Plus › Tarifs et paiements ».
- Connexion, double authentification, sessions, journal : lot 1, inchangés.
- « Voir comme le client » (lecture seule) : lot 3.

---

## 3. Maquettes

### Maquette 1 : tableau de bord, ordinateur

```
┌──────────────────────────────────────────────────────────────────────────────────────────┐
│ MyRestoGest Admin   [Accueil] [À valider (3)] [Clients] [Journal] [Tarifs] [Sécurité]  ⎋ │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ ⏳ PAIEMENTS À VALIDER (3)                                                  plus ancien ↑ │
│ ┌──────────────────────────────────────────────────────────────────────────────────────┐ │
│ │ 🌊 Wave · Réf. client 7HG2K9 · RG-TX-81F2   15 000 XOF   Chez Awa (🇸🇳) · Pro mensuel │ │
│ │ Payeur : A. Diop, 77 xxx xx 12 · envoyé il y a 2 h              [Refuser] [Valider ✓]│ │
│ ├──────────────────────────────────────────────────────────────────────────────────────┤ │
│ │ 🟠 Orange Money · Réf. OM-55120 · RG-TX-81F9  250 000 GNF  Le Baobab (🇬🇳) · Essentiel│ │
│ │ Payeur : M. Camara · envoyé il y a 5 h                          [Refuser] [Valider ✓]│ │
│ └──────────────────────────────────────────────────────────────────────────────────────┘ │
│                                                                                          │
│ REVENUS DE DÉCEMBRE                                                                      │
│ ┌──────────────────────┐ ┌──────────────────────┐ ┌──────────────────┐ ┌───────────────┐ │
│ │ 🇸🇳 XOF               │ │ 🇬🇳 GNF               │ │ CLIENTS          │ │ NOUVEAUX      │ │
│ │ 435 000 XOF          │ │ 2 750 000 GNF        │ │ Actifs      42   │ │ 7 j :   5     │ │
│ │ 29 paiements         │ │ 11 paiements         │ │ En essai    17   │ │ 30 j : 21     │ │
│ │ nov. : 390 000       │ │ nov. : 2 500 000     │ │ Expirés      9   │ │               │ │
│ │ remb. : 0            │ │ remb. : 0            │ │ Suspendus    2   │ │               │ │
│ └──────────────────────┘ └──────────────────────┘ └──────────────────┘ └───────────────┘ │
│                                                                                          │
│ ⌛ ESSAIS QUI EXPIRENT (7 jours)                │ PAR PAYS                               │
│ J-1  Café Teranga   🇸🇳  77 xxx xx 40      ›   │ 🇸🇳 Sénégal  51 clients  (34 A · 12 E…) │
│ J-3  Resto Kaloum   🇬🇳  62x xx xx 18      ›   │ 🇬🇳 Guinée   19 clients  ( 8 A ·  5 E…) │
│ J-6  Pâtisserie Ndar 🇸🇳 76 xxx xx 03      ›   │                                        │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

### Maquette 2 : téléphone 360 px, file à valider et fenêtre de code

```
┌────────────────────────────────┐      ┌────────────────────────────────┐
│ ≡  Admin            🔒  ⎋      │      │ Valider ce paiement ?          │
│ Accueil                        │      │                                │
├────────────────────────────────┤      │ Chez Awa · Pro mensuel         │
│ ⏳ À valider (3)               │      │ 15 000 XOF · Wave · 7HG2K9     │
│ ┌────────────────────────────┐ │      │                                │
│ │ 🌊 Wave        15 000 XOF  │ │      │ Code de votre application      │
│ │ Chez Awa 🇸🇳 · Pro mensuel  │ │      │ ┌───┬───┬───┬───┬───┬───┐      │
│ │ Réf. 7HG2K9 · il y a 2 h   │ │      │ │ 4 │ 8 │ 1 │   │   │   │      │
│ │ ┌──────────┐ ┌───────────┐ │ │      │ └───┴───┴───┴───┴───┴───┘      │
│ │ │ Refuser  │ │ Valider ✓ │ │ │      │ ┌────────────────────────────┐ │
│ │ └──────────┘ └───────────┘ │ │      │ │       Confirmer ✓          │ │
│ └────────────────────────────┘ │      │ └────────────────────────────┘ │
│ ┌────────────────────────────┐ │      │          Annuler               │
│ │ 🟠 Orange M.  250 000 GNF  │ │      └────────────────────────────────┘
│ │ Le Baobab 🇬🇳 · Essentiel   │ │
│ │ …                          │ │      (Refuser : motif obligatoire
│ └────────────────────────────┘ │       avant le code — 3 choix rapides
│ Revenus déc. : 435 000 XOF     │       + texte libre)
│                2 750 000 GNF   │
├────────────────────────────────┤
│ 🏠 Accueil ⏳ À valider 👥 ⋯   │
└────────────────────────────────┘
```

### Maquette 3 : fiche client (téléphone ; sur ordinateur, deux colonnes)

```
┌────────────────────────────────┐
│ ‹ Clients                      │
│ Chez Awa                       │
├────────────────────────────────┤
│ 🇸🇳 Sénégal · Restaurant · XOF  │
│ Inscrit le 02/11/2026          │
│ ESSAI PRO · échéance 19/12 (J-3)│
│                                │
│ Propriétaire : Awa Diop        │
│ awa@… · 77 xxx xx 12           │
│ Dernière connexion : hier 21:14│
│                                │
│ QUOTAS                         │
│ Utilisateurs  4 / 10  ▓▓▓▓░░░░ │
│ Tables       12 / 30  ▓▓▓▓░░░░ │
│ Produits     86 / 1000 ▓░░░░░░ │
│ Sites         1 / 1   ▓▓▓▓▓▓▓▓ │
│ Équipe : 4 comptes (1 inactif) │
│                                │
│ ACTIONS (code demandé)         │
│ [Prolonger l'essai] [Offrir j.]│
│ [Changer de formule]           │
│ [Suspendre]                    │
│                                │
│ PAIEMENTS                      │
│ 14/12 Wave 15 000 XOF ⏳ attente│
│ 02/11 —  essai ouvert          │
│                                │
│ NOTES INTERNES (vous seul)     │
│ 15/12 Relancée par WhatsApp,   │
│       rappelle lundi.   [Masquer]│
│ [ Ajouter une note…        ] ➤ │
│                                │
│ ACTIONS DE L'ADMINISTRATION    │
│ 14/12 Essai prolongé +7 j (code)│
└────────────────────────────────┘
```

---

## 4. Sécurité et droits

| Règle | Mise en œuvre |
|---|---|
| Tout ce qui change un abonnement ou de l'argent demande un code. | Valider, refuser, prolonger, offrir, changer de formule, suspendre, réactiver : `confirm: 'action'`, **un code par action** (décision Q2 du lot 1). |
| Tout est journalisé. | `admin_audit_log` : action fine (`client.trial_extended`, `client.days_offered`, `client.plan_changed`, `client.suspended`, `client.reactivated`, `finance.transaction.confirmed` / `rejected`, `client.note_added` / `note_hidden`), avec la valeur avant et après et le motif. Le texte des notes n'est jamais journalisé. |
| Refus par défaut. | Chaque route nouvelle porte `adminGuard`. Le test « toutes les routes `/api/admin` sont gardées » (lot 1) couvre automatiquement les nouvelles routes. |
| Aucune donnée interne. | Test : les réponses de la fiche, du tableau de bord et de la recherche ne contiennent aucune clé de vente, caisse, stock, client final ou journal de restaurant. Contrôle sur une liste de clés interdites et sur les tables lues. |
| Notes visibles par vous seul. | droit `notes:manage` (rôle `owner`) ; aucun accès par le rôle applicatif ; test d'un compte `support` refusé |
| Aucun calcul d'argent nouveau. | Les revenus sont des sommes par devise, sans conversion. Aucun prix, taux ou échéance n'est recalculé : la logique de prolongation existante est réutilisée. Le changement de formule ne touche ni le prix ni l'échéance. |

---

## 5. Migration 018 (additive, réversible)

```sql
CREATE TABLE IF NOT EXISTS public.admin_client_notes (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  admin_user_id UUID NOT NULL REFERENCES public.admin_users(id) ON DELETE RESTRICT,
  body          TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  hidden_at     TIMESTAMPTZ,
  hidden_by     UUID REFERENCES public.admin_users(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_admin_client_notes_company ON public.admin_client_notes(company_id, created_at DESC);
-- Déclencheur : seule la colonne hidden_at / hidden_by peut être remplie une fois ; DELETE refusé.
-- Droits : REVOKE ALL FROM PUBLIC, restogest_app ; FORCE RLS sans politique pour l'applicatif ;
--          accès par la seule connexion d'administration (comme les tables admin_* de la 017).
```

- **Aucune ligne existante modifiée**, aucune colonne ajoutée aux tables des restaurants.
- **Retour arrière :** `rollback_018_admin_client_notes.sql` supprime la table. Les notes saisies entre-temps seraient perdues ; c'est signalé dans le script.
- **Index de recherche :** pas d'index nouveau dans ce lot. La recherche porte sur quelques centaines d'établissements. À revoir au-delà de 5 000.
- **Procédure, identique à la 017 :**
  1. base locale (PGlite) et tests ;
  2. essai à blanc sur une **copie jetable de `backup-avant-017-20261214`**. C'est une copie de la base de production : **je vous l'annoncerai avant de la créer**, et je la supprimerai après l'essai ;
  3. préprod ;
  4. votre accord ;
  5. sauvegarde `backup-avant-018-AAAAMMJJ` ;
  6. production.

---

## 6. Tests

- **Vitest (PGlite) :**
  - chiffres du tableau de bord sur un jeu de données construit : statuts effectifs, exclusions démo, plateforme et multi-sites, revenus du mois **par `confirmed_at`**, devises séparées, remboursements à part ;
  - essais J-7 : bornes J-0, J-7 et J-8, déjà échus exclus ;
  - recherche : nom, e-mail, téléphone avec ou sans indicatif, accents ; filtres ; pagination ;
  - fiche : quotas avec et sans `custom_max_*` ; sites ; nombre de comptes ; dernière connexion ; **aucune clé interdite** ;
  - actions : chacune refusée sans code, refusée avec un code faux, acceptée avec un bon code ; journal écrit (avant, après, motif) ; ligne « Support » dans le journal du restaurant ; champs étrangers refusés (« offrir des jours » ne peut pas changer de statut) ; propagation multi-sites conservée ;
  - refus de paiement sans motif : 400 ;
  - notes : rôle `owner` seulement ; masquage sans suppression ; DELETE et UPDATE du texte refusés par le déclencheur ; invisibles depuis toute route restaurant ;
  - routes retirées (`/audit-logs`, `/users`) : 404.
- **Suite SQL et CI :** migration 018 dans l'ordre, retour arrière, droits de la table.
- **Navigateur, nouveau script `test:admin` :** local ou préprod uniquement. Il crée son compte d'administration de test avec le script existant, qui exige l'accès à la base de préprod.
  - Parcours à 1366 px et à 360 px : tableau de bord ; validation d'un paiement de test avec code ; refus avec motif ; fiche ; prolonger l'essai ; recherche.
  - Contrôles : aucun texte coupé (même contrôle que l'en-tête des restaurants), boutons ≥ 44 px, 0 erreur JS.
- Tous les tests existants restent verts : tsc, Vitest, build, test:vitrine, test:animations, test:parcours.

## 7. Vérification sur la préprod (captures)

- Migration 018 appliquée sur la branche Neon préprod.
- Données de test : établissements de test (Sénégal et Guinée), un essai à J-2, deux paiements Wave / Orange Money en attente. Elles sont créées par l'application, jamais par une requête directe.
- **Captures, à 1366 px et à 360 px :**
  - tableau de bord ;
  - file à valider ;
  - fenêtre de code ;
  - fiche client ;
  - prolongation d'essai ;
  - recherche filtrée ;
  - journal admin montrant les actions.
- Le compte d'administration de test et les données de test seront ensuite **neutralisés, jamais supprimés**.
- **Rapport, puis attente de votre accord avant la production.** Ce lot touche aux abonnements et à l'argent.

## 8. Questions à trancher (avec ma recommandation)

| # | Question | Recommandation |
|---|---|---|
| Q1 | L'onglet « Journaux » (journal de tous les restaurants + ancienne table `admin_security_events`) est retiré dans ce lot. La livraison B prévoyait d'arrêter de lire `admin_security_events` : cela se ferait donc dès ce lot. | **Oui, retrait dans ce lot.** La livraison B garde le reste de son périmètre. |
| Q2 | Suspension d'un **compte employé précis** par l'administration : la retirer, l'onglet « Utilisateurs » listant les employés de tous les restaurants ? | **Oui, la retirer.** Le propriétaire gère son équipe. En cas d'abus, vous suspendez l'établissement. |
| Q3 | Exclure des compteurs le tenant de la démo publique, l'entité plateforme et les sites secondaires (multi-sites) ? | **Oui.** Les sites secondaires restent visibles dans la fiche du client principal. |
| Q4 | Notes internes : masquables, mais jamais modifiables ni supprimables ? | **Oui**, comme le journal. Pour corriger une note, on en écrit une nouvelle. |
| Q5 | Ajouter une note demande-t-il un code ? | **Non** : ce n'est ni un abonnement ni de l'argent. L'ajout est journalisé. |
| Q6 | « Offrir des jours » sur un **essai** : prolonge-t-il l'essai (même effet que « Prolonger l'essai ») ou est-il réservé aux abonnements actifs ? | **Réservé aux abonnements actifs**, avec deux boutons clairement distincts. |
| Q7 | Plafond de « Prolonger l'essai » : 90 jours par action ? | **Oui, 90.** « Offrir des jours » garde son plafond actuel de 365. |

## 9. Hors de ce lot

- « Voir comme le client », en lecture seule (lot 3).
- Relance automatique des essais par e-mail ou WhatsApp. Ce lot affiche le téléphone et un lien « Ouvrir WhatsApp » ; aucun envoi automatique.
- Livraison B du 22/12 :
  - retrait de `legacySuperAdmin` et de l'amorçage `SUPER_ADMIN_*` ;
  - retrait du module `saas-admin` mort ;
  - arrêt de la lecture de `admin_revoked_tokens` (et de `admin_security_events` si Q1 est refusée).

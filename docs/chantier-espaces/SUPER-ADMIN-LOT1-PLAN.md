# Super-Admin lot 1 : sécurité de l'administration (audit et plan)

> Audit et plan rédigés le 14/12/2026, **validés le 14/12/2026** (décisions ci-dessous). La partie B de l'étape 3 vient après ce lot.

## Décisions validées (14/12/2026)

Plan validé. Réponses aux questions du § 9 :

| # | Décision |
|---|---|
| Q1 | Création du compte par **une seule** connexion avec l'ancien identifiant. Dès qu'un compte administrateur existe en base, l'ancien identifiant ne permet plus **aucune** connexion (refus et alerte). Un e-mail d'alerte est envoyé à la création du compte. |
| Q2 | **Un code par action** pour les paiements (valider, refuser), remboursements, versements, suspensions (clients, utilisateurs, statut d'abonnement) et la sécurité du compte. **Un code valable 5 minutes** pour les réglages : formules, prix, pays, taux, comptes de réception, moyens et fournisseurs de paiement, coordonnées du marchand. |
| Q3 | Alerte à 3 échecs, verrouillage de 15 min à 10 échecs, 5 essais par code, **et un e-mail au verrouillage**. |
| Q4 | Alias `restogest-admin-preprod.vercel.app` et `ADMIN_HOSTNAMES` dans l'environnement Preview. |
| Q5 | E-mail rendu dans un fichier, plus **un** envoi réel à l'adresse habituelle du propriétaire. |
| Q6 | Deux premiers octets de l'IP, pays et ville seulement ; jamais l'IP complète. |
| Q7 | 3 appareils au maximum. |
| Q8 | Livraison B une semaine après la A. Elle ne fait que retirer l'ancien accès du code, déjà inutilisable pour se connecter depuis la A (Q1). |

**Obligatoire dans la livraison A** (failles de l'audit) :
- un jeton administrateur n'ouvre plus **aucune** route des restaurants (test dédié) ;
- plus de `JWT_SECRET` ni de compte administrateur par défaut dans le code : **le serveur refuse de démarrer si `JWT_SECRET` manque**, dans tous les environnements (les tests fixent leur propre valeur) ;
- le jeton n'est plus renvoyé dans la réponse de connexion : cookie uniquement ;
- compteur d'échecs de connexion administrateur **en base**, partagé entre les instances Vercel ;
- `Disallow: /admin` retiré de `robots.txt` ;
- `admin_security_events` et `admin_revoked_tokens` intégrées aux migrations (017) ;
- toutes les actions de plateforme journalisées avec leur auteur.

**Précisions de mise en œuvre :**
- **Compte de test sur la préprod.** Le § 7 prévoyait de créer le compte par la bascule, avec les identifiants de l'environnement Preview. Je ne connais pas ce mot de passe et ne dois pas le lire. Le compte de test sera donc créé par un script en ligne de commande, `scripts/admin-creer.mts`. Comme le script d'urgence, il exige l'accès à la base ; il refuse d'agir si un compte existe déjà, sauf ajout explicite confirmé ; il est journalisé. La bascule elle-même est testée en local et dans Vitest.
- **Connexion des restaurants.** Son compteur d'échecs reste en mémoire dans ce lot. Le passage en base, pour les restaurants aussi, est proposé pour un lot suivant.

## 0. En bref

- **Aujourd'hui :**
  - un seul compte administrateur, défini par les variables `SUPER_ADMIN_EMAIL` et `SUPER_ADMIN_PASSWORD` ;
  - aucune double authentification ;
  - une session de 24 h sous forme de jeton signé, sans suivi en base ;
  - l'interface est servie sur le domaine des restaurants.

  Celui qui obtient le mot de passe, ou le secret de signature des jetons, a tout l'accès pendant 24 h, sans alerte.
- **Cible :**
  - comptes administrateurs nominatifs en base ;
  - double authentification TOTP obligatoire, avec 2 appareils possibles et 10 codes de secours ;
  - sessions en base : 30 min d'inactivité, 8 h maximum ;
  - un domaine à part, `admin.myrestogest.com` ;
  - alertes par e-mail ;
  - code TOTP redemandé avant chaque action sensible ;
  - une seule fonction de garde, refus par défaut ;
  - un journal administrateur immuable.
- **Une migration est nécessaire : 017.**
  - Elle ajoute des tables et des colonnes, sans modifier de données existantes.
  - Elle est réversible par un script de retour arrière.
  - Elle suit la même procédure que la 016.
- **Bascule en deux livraisons :**
  - **A** : nouveau système. Votre ancien identifiant ne sert qu'une seule fois, pour créer votre compte nominatif, puis vous enrôlez vous-même votre double authentification.
  - **B** : suppression du code de l'ancien accès ; vous retirez ensuite les variables `SUPER_ADMIN_*`.

---

## 1. Audit de l'existant

### 1.1 Connexion et session

| Élément | État actuel | Où |
|---|---|---|
| Compte | Un seul compte, dans `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_PASSWORD`, comparé au mot de passe en clair (comparaison à temps constant). | `config/env.ts`, `super-admin.router.ts` (`POST /api/admin/auth/login`) |
| Valeurs par défaut dans le code | Si les variables manquent, le code accepte `admin@myrestogest.com` et un mot de passe écrit en dur. De même, `JWT_SECRET` a une valeur par défaut. En production et en preview, les variables existent (j'ai vérifié les noms, jamais les valeurs) : ce n'est donc pas exploitable aujourd'hui, mais rien n'empêche un déploiement sans ces variables. | `config/env.ts` |
| Identité | Identifiant fixe `00000000-…-0001` et rôle `SUPER_ADMIN` lus dans le jeton. Aucune ligne en base. | `guard.ts`, `auth-middleware.ts` |
| Session | Jeton signé (JWT) valable 24 h, sans trace en base. Révocation seulement à la déconnexion, via `admin_revoked_tokens`. Pas de délai d'inactivité. | `jwt.ts`, `auth-middleware.ts` |
| Cookie | `restogest_admin_session` : HttpOnly, SameSite=Strict, Secure en production, chemin `/`, sur **myrestogest.com** (le domaine des restaurants). Le jeton de protection CSRF est partagé avec les restaurants. | `jwt.ts` |
| Jeton dans la réponse | La connexion renvoie aussi le jeton dans le corps de la réponse : du JavaScript peut le lire. | `super-admin.router.ts` |
| Limitation des tentatives | 5 échecs par 15 min, par IP et par e-mail, **gardés en mémoire** : chaque instance serverless de Vercel a son propre compteur, donc la limite réelle est plus haute. | `rate-limit.ts` |
| Double authentification | Aucune. | — |
| Alertes | Aucune. Les événements sont écrits dans `admin_security_events`, une table **créée par le code au premier usage, hors migration**. | `super-admin.router.ts` |

### 1.2 Interface et domaine
- `GET /admin` et `/admin.html` sont servis sur myrestogest.com. La page a la balise `noindex`, mais `robots.txt` affiche `Disallow: /admin`, ce qui révèle son adresse (fichier statique et version générée dans `app.ts`).
- `js/admin.js` est servi à tout le monde sur le domaine principal.
- Domaines du projet Vercel : `myrestogest.com`, `www.myrestogest.com` et `restogest-three.vercel.app` (ces deux derniers redirigent vers le premier).
- DNS chez Namecheap : `www` pointe vers `cd3c9bf2cb5415dd.vercel-dns-017.com`. Aucun enregistrement `admin` aujourd'hui.

### 1.3 Routes d'administration (26)

| Groupe | Routes | Contrôle actuel |
|---|---|---|
| `/api/admin/*` (`super-admin.router.ts`) | login, me, logout ; liste et détail des établissements ; création d'un établissement de démo ; statut d'un établissement ; liste des utilisateurs ; statut d'un utilisateur ; journal ; alertes. **11 routes.** | `requireAuth` + `guard.superAdmin()` |
| `/api/subscriptions/admin/*` (`subscriptions.router.ts`) | vue d'ensemble ; coordonnées du marchand ; valider, refuser ou rembourser une transaction ; statut d'un abonnement ; versements ; formules ; pays ; prix par pays ; taux de change ; comptes de réception ; moyens de paiement par pays ; fournisseurs de paiement. **15 routes.** | `guard.superAdmin()` **et** `ensurePlatformAdminAccess()` (double contrôle, copié dans chaque route) |
| `/api/subscriptions/invoices/:id` | Une branche « administrateur de la plateforme » permet de lire la facture de n'importe quelle entreprise. | `subscription:manage` + test du rôle dans la route |

- **Restaurant et administration mélangés :** un jeton administrateur est aussi accepté par `requireAuth` sur les routes des restaurants, qui lui donnent tous les droits. Plusieurs fonctions acceptent le rôle `SUPER_ADMIN` partout : `hasPermission`, `isActorOwner`, des contrôles dans `staff.router.ts`.

### 1.4 Journal
- Les actions sur un restaurant écrivent dans `audit_logs`, mais avec `user_id` vide : `resolveActorUserId()` renvoie `null` pour l'administrateur, qui n'a pas de ligne en base.
- Les actions sur la plateforme elle-même (formules, prix, taux, comptes de réception, fournisseurs, versements, coordonnées du marchand) **ne sont pas journalisées** : `safeAuditLog()` ignore l'entreprise « plateforme ».
- Les connexions et déconnexions vont dans `admin_security_events`, une table modifiable, sans protection d'immuabilité.

### 1.5 Sessions des restaurants (reporté de l'étape 3A, § 11)
`user_sessions` n'a ni appareil, ni IP, ni date de dernière activité. L'écran Sécurité du centre de contrôle ne peut donc afficher que la date de création.

### 1.6 Failles, classées par gravité

| # | Gravité | Constat |
|---|---|---|
| S1 | Critique | Pas de double authentification : un mot de passe suffit pour tout l'argent et tous les clients. |
| S2 | Haute | Session de 24 h sans délai d'inactivité ni suivi en base, impossible de voir ou de couper les sessions ; le jeton est aussi renvoyé dans la réponse. |
| S3 | Haute | Un jeton administrateur ouvre aussi les routes des restaurants avec tous les droits. |
| S4 | Haute | Limitation des tentatives en mémoire, donc inefficace sur Vercel. |
| S5 | Moyenne | Actions sur la plateforme non journalisées ; actions sur les restaurants sans auteur. |
| S6 | Moyenne | Interface sur le domaine principal, signalée par `robots.txt`, cookie sur le domaine des restaurants, jeton CSRF partagé. |
| S7 | Moyenne | Valeurs par défaut du compte administrateur et de `JWT_SECRET` dans le code. |
| S8 | Faible | Tables `admin_security_events` et `admin_revoked_tokens` créées par le code, hors migrations. |
| S9 | Faible | Aucune alerte, ni en cas de connexion, ni en cas d'échecs répétés. |

---

## 2. Conception

### 2.1 Comptes administrateurs nominatifs (objectif 1)

**Table `admin_users`**
- Champs : e-mail unique (minuscules), nom, hachage du mot de passe, rôle interne, actif, date du dernier changement de mot de passe, verrouillage jusqu'à, double authentification à refaire.
- Hachage **Argon2id** (déjà utilisé pour les restaurants : 64 Mio, 3 passes). Pas de repli `scrypt` pour les administrateurs : sans Argon2, on refuse.

**Rôles internes** (prévus maintenant, seul « propriétaire » est utilisé)

| Droit | Propriétaire | Support | Comptabilité | Lecture seule |
|---|---|---|---|---|
| Voir clients, établissements, utilisateurs, alertes | ✓ | ✓ | ✓ | ✓ |
| Voir transactions, versements, finances | ✓ | — | ✓ | ✓ |
| Valider, refuser ou rembourser un paiement, versements | ✓ | — | ✓ | — |
| Formules, prix, taux, comptes de réception, moyens et fournisseurs de paiement, coordonnées du marchand | ✓ | — | — | — |
| Suspendre ou réactiver un client, statut d'abonnement | ✓ | ✓ | — | — |
| Créer un établissement de démo | ✓ | ✓ | — | — |
| Gérer les comptes administrateurs | ✓ | — | — | — |

- Les droits sont des clés (`clients:read`, `payments:decide`, `pricing:write`…) vérifiées par la garde unique.
- Aucun écran de gestion des administrateurs dans ce lot : cela viendra quand il y aura un deuxième administrateur.
- **Mots de passe :** 12 caractères au moins, comparés à une petite liste de mots de passe interdits. Le changement de mot de passe demande le mot de passe actuel et un code TOTP, puis coupe les autres sessions.

### 2.2 Double authentification obligatoire (objectif 2)

**TOTP**
- Norme RFC 6238 : 6 chiffres, pas de 30 s, une marge de ±1 pas.
- Codé avec `node:crypto`, **sans nouvelle dépendance**. Le QR code d'enrôlement utilise `qrcode`, déjà présent.
- **Anti-rejeu :** un code déjà accepté sur un appareil ne peut pas être réutilisé (on mémorise le dernier pas utilisé).

**Secret chiffré**
- Chiffrement AES-256-GCM, avec une clé dans la variable `ADMIN_TOTP_ENCRYPTION_KEY` (32 octets en base64), que vous ajoutez vous-même.
- Une colonne indique la version de la clé, pour pouvoir la changer plus tard.
- Sans cette clé, en production : la connexion administrateur est refusée (on ne tombe jamais en mode sans double authentification).

**Appareils**
- Table `admin_mfa_factors` : jusqu'à 3 appareils TOTP par administrateur, chacun avec un nom (« iPhone », « Tablette »…).
- Ajouter un deuxième appareil demande un code de l'appareil existant (ou un code de secours).
- Retirer un appareil demande un code ; impossible de retirer le dernier.

**10 codes de secours**
- Table `admin_recovery_codes`. Format `XXXX-XXXX-XX` (environ 50 bits d'aléa).
- Stockés hachés (HMAC-SHA-256, avec une clé dérivée de `ADMIN_TOTP_ENCRYPTION_KEY`), à usage unique.
- Affichés **une seule fois**, avec téléchargement en `.txt`, et une confirmation « je les ai rangés » obligatoire.
- Les régénérer demande un code TOTP et annule les anciens.
- Chaque utilisation déclenche une alerte par e-mail, avec le nombre de codes restants.

**Parcours de connexion**

1. **Étape 1 :** e-mail et mot de passe. En retour, un « défi » valable 5 minutes, dans un cookie HttpOnly, qui ne donne accès à rien d'autre.
2. **Étape 2 :** code TOTP (ou code de secours). La session complète est créée. 5 essais au plus par défi.
3. **Premier enrôlement (compte sans appareil) :** après l'étape 1, la session ne donne accès qu'aux routes d'enrôlement. Le parcours :
   - QR code et clé texte affichés une seule fois ;
   - code de confirmation ;
   - 10 codes de secours ;
   - accès complet.

**Procédure d'urgence** (téléphone ET codes perdus) : voir § 5.

### 2.3 Adresse séparée `admin.myrestogest.com` (objectif 3)

**Aiguillage par nom de domaine**, dans l'application et avant tout le reste :
- Sur `admin.myrestogest.com`, seuls sont servis :
  - l'interface d'administration ;
  - ses fichiers (`/admin.js`, `/admin.css`) ;
  - `/api/admin/*`, avec les 15 routes `subscriptions/admin` regroupées dedans (voir ci-dessous) ;
  - `/health` ;
  - un `robots.txt` qui interdit tout.

  Tout le reste répond 404.
- Sur `myrestogest.com`, toute adresse d'administration répond **404** (et non 403, pour ne rien révéler) : `/admin`, `/admin.html`, `/js/admin.js`, `/api/admin/*`, `/api/subscriptions/admin/*`.

**Regroupement des routes :** les 15 routes `/api/subscriptions/admin/*` passent sous `/api/admin/finance/*`, dans un routeur d'administration unique, et `ensurePlatformAdminAccess()` disparaît. Je mets à jour le client `admin.js` en même temps.

**Indexation**
- En-tête `X-Robots-Tag: noindex, nofollow` sur toutes les réponses du domaine d'administration, et balise `noindex` dans la page.
- Le domaine est absent du sitemap.
- La ligne `Disallow: /admin` est retirée du `robots.txt` principal (fichier statique et version générée), pour ne plus signaler l'adresse.

**Cookie**
- `__Host-rg_admin` : Secure, HttpOnly, SameSite=Strict, Path=/, **sans attribut Domain**. Le préfixe `__Host-` oblige le navigateur à ne l'envoyer qu'à `admin.myrestogest.com`, jamais à `myrestogest.com`.
- Jeton CSRF propre au domaine d'administration (`__Host-rg_admin_csrf`).
- Le jeton n'est plus renvoyé dans le corps de la réponse.

**Session courte**
- Jeton opaque aléatoire (32 octets), dont seul le hachage est stocké, dans la table `admin_sessions`.
- Elle ne dépend plus de `JWT_SECRET`.
- 30 min d'inactivité, 8 h maximum.
- La dernière activité est mise à jour au plus une fois par minute (écritures limitées).

**Séparation stricte :** `requireAuth` des restaurants refuse tout jeton portant le rôle `SUPER_ADMIN`, et les sessions d'administration ne sont lues que par la garde d'administration (corrige S3).

**En-têtes de sécurité du domaine d'administration**
- CSP stricte (`default-src 'self'`, `frame-ancestors 'none'`) ;
- `Referrer-Policy: no-referrer` ;
- HSTS ;
- `Cache-Control: no-store` sur les API.

**DNS** (c'est vous qui le faites chez Namecheap), après l'ajout du domaine au projet Vercel en phase 2 :

| Champ Namecheap (Advanced DNS → Add New Record) | Valeur |
|---|---|
| Type | `CNAME Record` |
| Host | `admin` |
| Value | La valeur affichée par Vercel pour `admin.myrestogest.com`. Je vous la recopierai exactement. Elle devrait être `cd3c9bf2cb5415dd.vercel-dns-017.com.`, la même que pour `www` aujourd'hui. |
| TTL | `Automatic` |

Il n'existe pas d'enregistrement CAA sur le domaine : le certificat HTTPS est émis automatiquement par Vercel, sans autre réglage. Je ne touche pas aux DNS.

**Préprod et preview**
- Le domaine d'administration est lu dans une variable non secrète, `ADMIN_HOSTNAMES`, avec `admin.myrestogest.com` comme valeur par défaut en production.
- Pour la vérification sur la préprod, je propose un alias Vercel gratuit, sans DNS : `restogest-admin-preprod.vercel.app`, attaché au déploiement preview, avec `ADMIN_HOSTNAMES` réglé sur cet alias **dans l'environnement Preview seulement**. Voir la question Q4.
- En local : `admin.localhost`.

### 2.4 Alertes par e-mail (objectif 4)
- Envoyées par **Resend**, déjà configuré (`RESEND_API_KEY`, `MAIL_FROM`), à l'adresse de l'administrateur concerné.
- **Connexion réussie :**
  - heure (Africa/Dakar) ;
  - appareil (navigateur et système, déduits de l'en-tête User-Agent) ;
  - IP approximative (les deux premiers octets, par exemple `41.82.x.x`) ;
  - pays et ville fournis par Vercel (`x-vercel-ip-country`, `x-vercel-ip-city`) ;
  - lien « Ce n'était pas moi », qui mène à la page Sessions.
- **Échecs répétés :** dès 3 échecs de mot de passe ou de code sur un compte en 15 min, un e-mail au plus toutes les 15 min.
- **Verrouillage :** 10 échecs en 15 min verrouillent le compte 15 min, avec une alerte. Les compteurs sont **en base** (`admin_login_attempts`), et non plus en mémoire (corrige S4). La limite par IP est conservée.
- **Autres alertes :**
  - appareil ajouté ou retiré ;
  - code de secours utilisé ;
  - codes régénérés ;
  - mot de passe changé ;
  - « déconnecter partout » ;
  - procédure d'urgence exécutée.
- Un échec d'envoi ne bloque jamais la connexion ; il est journalisé.

### 2.5 Code TOTP redemandé avant les actions sensibles (objectif 5)

**Mécanisme :** la route exige un code TOTP frais dans l'en-tête `X-Admin-Confirm`. Il est vérifié avec l'anti-rejeu, et la réussite est journalisée avec l'action. Recommandation : **un code par action** (question Q2).

**Actions concernées**

| Action | Route actuelle |
|---|---|
| Valider / refuser / rembourser un paiement | `transactions/:id/confirm`, `/reject`, `/refund` |
| Versements | `POST payouts` |
| Formules et prix | `PUT plans/:code`, `PUT country-prices`, `POST countries` |
| Taux de change | `PUT exchange-rates` |
| Comptes de réception | `POST reception-accounts` |
| Moyens et fournisseurs de paiement | `PUT country-payment-methods`, `PUT providers/:code` |
| Coordonnées du marchand (factures) | `PUT merchant-settings` (ajout proposé) |
| Suspension ou réactivation d'un client | `establishments/:id/status`, `users/:id/status` |
| Statut d'un abonnement | `subscriptions/:id/status` (ajout proposé) |
| Sécurité du compte administrateur | ajout ou retrait d'appareil, codes de secours, mot de passe, « déconnecter partout » |

**Interface :** une fenêtre « Confirmez avec votre code » s'ouvre au moment de l'action, puis la requête est rejouée.

### 2.6 Sessions (objectif 6)

**Administration**
- Page « Sessions » : appareil, IP approximative, pays, ouverture, dernière activité, session actuelle signalée.
- « Déconnecter cette session » et « Déconnecter partout » (avec code TOTP, la session courante est conservée).

**Restaurants** (dans la **même migration 017**)
- Colonnes ajoutées à `user_sessions` : `last_seen_at`, `user_agent_short`, `ip_hash`, `device_label`.
- Les deux dernières suivent la règle de l'étape 2 : IP hachée, User-Agent résumé.
- Ces colonnes sont remplies à la connexion. `last_seen_at` est mise à jour par `requireAuth` au plus une fois toutes les 5 minutes, par une seule requête conditionnelle.
- La fenêtre Sécurité du centre de contrôle affiche l'appareil et la dernière activité.

### 2.7 Contrôle d'accès unique (objectif 7)

**Garde `adminGuard`**
- Une seule fonction, `adminGuard({ perm, stepUp })`, posée au niveau du routeur d'administration.
- Contrôles, dans l'ordre :
  1. domaine d'administration ;
  2. session en base valide (pas expirée, pas inactive, pas révoquée) ;
  3. double authentification faite ;
  4. compte actif et non verrouillé ;
  5. droit du rôle ;
  6. code de reconfirmation si l'action est sensible.
- Seules la connexion, le défi TOTP et l'enrôlement sont marqués comme publics ou partiels, explicitement.

**Test « tout est refusé par défaut »** : il parcourt toutes les routes montées sous `/api/admin` et vérifie que :
- chacune porte une règle `adminGuard` ;
- un compte restaurant, même propriétaire, est refusé, avec ou sans cookie ;
- une session au mot de passe seulement (double authentification non faite) est refusée ;
- une session expirée (inactivité ou 8 h) est refusée ;
- toute adresse d'administration sur `myrestogest.com` répond 404 ;
- toute action sensible sans code est refusée ;
- l'ancien jeton `SUPER_ADMIN` est refusé partout, après la livraison B.

### 2.8 Journal administrateur (objectif 8)

**Table `admin_audit_log`**, immuable : modification et suppression refusées par un déclencheur, comme pour `audit_logs`.
- Contenu : administrateur, session, action, type et identifiant de la cible, entreprise concernée s'il y en a une, avant et après, IP hachée, User-Agent résumé, « reconfirmé par code ».
- Les clés sensibles sont masquées avec la même fonction qu'E1 (`app_audit_redact` et `redactAuditValue`). Rien sur le TOTP n'est jamais journalisé : ni secret, ni code, ni code de secours.

**Actions sur un restaurant :** une ligne est aussi écrite dans `audit_logs`, avec la source `admin` et l'auteur « Support MyRestoGest ». Le restaurant voit l'action, sans le nom de l'administrateur.

**Ancien journal :** `admin_security_events` est conservée telle quelle, en lecture, et n'est plus alimentée.

**Écran « Journal » de l'administration :** il lit `admin_audit_log`, avec des filtres.

---

## 3. Migration 017 (additive, réversible)

| # | Contenu |
|---|---|
| 1 | `admin_users`, `admin_mfa_factors`, `admin_recovery_codes`, `admin_sessions`, `admin_login_attempts`, `admin_audit_log` (immuable, avec déclencheur). |
| 2 | `user_sessions` + `last_seen_at`, `user_agent_short`, `ip_hash`, `device_label` (colonnes vides autorisées, aucune réécriture des lignes existantes). |
| 3 | `admin_security_events` et `admin_revoked_tokens` officialisées par `CREATE TABLE IF NOT EXISTS`, identiques à ce que le code crée aujourd'hui. Aucune donnée touchée. |
| 4 | Droits : toutes les tables `admin_*` sont retirées à `PUBLIC` et au rôle applicatif `restogest_app`, avec FORCE RLS et aucune politique pour lui. Seule la connexion d'administration du serveur y accède. |
| 5 | Index : sessions par jeton haché, tentatives par clé et date, journal par date et par administrateur. |

- **Aucune ligne existante modifiée.** La migration ne crée **aucun compte administrateur** : votre compte naît de la bascule (§ 4).
- **Retour arrière :** `rollback_017_admin_security.sql` supprime les nouvelles tables et colonnes. Les tables d'origine sont intactes ; le journal des restaurants n'est pas touché.
- **Procédure**, identique à la 016 :
  1. base locale (PGlite) et tests ;
  2. essai à blanc sur une copie jetable de `backup-avant-016-20261214` ;
  3. préprod ;
  4. votre accord ;
  5. sauvegarde `backup-avant-017-AAAAMMJJ` ;
  6. production.

---

## 4. Bascule et suppression de l'ancien accès

**Livraison A** (017 + nouveau système)
- **Création unique de votre compte :** tant que `admin_users` est vide, une connexion avec les identifiants `SUPER_ADMIN_*` actuels crée **une fois** votre compte nominatif « propriétaire ». Le mot de passe saisi est haché en Argon2id.
- Vous êtes ensuite obligé d'enrôler la double authentification : QR code, code de confirmation, 10 codes de secours. **C'est vous qui le faites. Je ne vois jamais ni le secret ni les codes.**
- Dès qu'un compte existe, les variables `SUPER_ADMIN_*` ne servent plus à rien (refus et alerte si quelqu'un essaie).
- Les anciens jetons `SUPER_ADMIN` sont refusés partout dès cette livraison.
- Un e-mail d'alerte part à la création du compte.

**Livraison B** (quelques jours après, une fois la livraison A validée par vous)
- Suppression du code de l'ancien accès, de `config.superAdmin`, des valeurs par défaut de `config/env.ts` (en production, le serveur refuse de démarrer sans `JWT_SECRET`), de `admin_revoked_tokens` côté code, et de `ensurePlatformAdminAccess`.
- Vous retirez alors `SUPER_ADMIN_EMAIL`, `SUPER_ADMIN_PASSWORD` et `SUPER_ADMIN_NAME` dans Vercel. Je vous donnerai la commande ; je ne touche pas aux secrets.

**Variable à ajouter vous-même avant la livraison A** (Production et Preview, **avec des valeurs différentes**) :
```
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
vercel env add ADMIN_TOTP_ENCRYPTION_KEY production
vercel env add ADMIN_TOTP_ENCRYPTION_KEY preview
```
Gardez une copie de la clé de production dans votre gestionnaire de mots de passe : sans elle, les secrets TOTP ne peuvent plus être déchiffrés, et il faudrait la procédure d'urgence.

---

## 5. Procédure d'urgence (téléphone ET codes de secours perdus)

**Il n'y a aucune route ni aucun bouton dans l'application.** La procédure passe par un script en ligne de commande, `scripts/admin-urgence-mfa.mts`.

**Ce qu'il faut pour le lancer**
- l'accès à la base : l'URL d'administration Neon, obtenue avec votre compte Neon ;
- le code source sur la machine ;
- l'e-mail exact du compte et une phrase de confirmation tapée à la main.

**Ce qu'il fait, dans une seule transaction**
1. Il révoque tous les appareils TOTP et tous les codes de secours du compte.
2. Il coupe toutes ses sessions.
3. Il marque le compte « double authentification à refaire ».
4. Il écrit une ligne dans `admin_audit_log` (`admin.mfa.emergency_reset`), avec le nom de la machine et l'utilisateur système.
5. Il envoie une alerte par e-mail.

**Ce qu'il ne fait pas**
- Il ne change pas le mot de passe et ne crée aucun accès.
- Il ne désactive rien de façon permanente.

À la connexion suivante, il faut le mot de passe, puis un nouvel enrôlement obligatoire.

**Documentation :** `docs/chantier-espaces/ADMIN-URGENCE.md` (pas à pas, prérequis, vérifications après coup). Le script n'est pas déployé sur Vercel : il n'existe que dans le dépôt.

---

## 6. Tests

| Série | Contenu |
|---|---|
| ADM-AUTH | Connexion en 2 étapes, défi expiré, 5 essais par défi, verrouillage à 10 échecs, compteurs en base, mot de passe faible refusé. |
| ADM-TOTP | Codes de référence RFC 6238, marge ±1, anti-rejeu, secret chiffré (absent en clair de la base), clé manquante → refus. |
| ADM-SECOURS | 10 codes, usage unique, régénération qui annule les anciens, jamais renvoyés une seconde fois. |
| ADM-APPAREILS | Ajout d'un 2ᵉ appareil avec code, retrait impossible du dernier. |
| ADM-DOMAINE | 404 de toutes les adresses d'administration sur le domaine principal ; 404 des routes restaurants sur le domaine d'administration ; cookie `__Host-`, SameSite=Strict, sans Domain ; `X-Robots-Tag` ; `robots.txt` des deux domaines ; sitemap. |
| ADM-SESSION | 30 min d'inactivité, 8 h maximum, « déconnecter partout », la session courante conservée. |
| ADM-REAUTH | Chaque action sensible : refus sans code, refus d'un code rejoué, réussite avec un code frais, journal « reconfirmé ». |
| ADM-GARDE | Refus par défaut (§ 2.7), compte restaurant propriétaire refusé partout, ancien jeton refusé. |
| ADM-JOURNAL | Une ligne par action, avec l'administrateur ; masquage E1 ; immuabilité (modification et suppression refusées). |
| ADM-ALERTES | E-mails (envoi simulé en test) : connexion, échecs répétés, code de secours, urgence ; un échec d'envoi ne bloque pas. |
| ADM-BASCULE | Création unique depuis l'ancien identifiant, puis refus de l'ancien identifiant. |
| ADM-URGENCE | Le script réinitialise, journalise, et ne crée aucun accès. |
| SES-RESTO | Appareil et dernière activité des sessions des restaurants, mise à jour limitée à une fois toutes les 5 min. |
| MIG-017 | Application, idempotence, retour arrière, droits (le rôle applicatif ne lit aucune table `admin_*`). |

Avec les tests habituels : tsc, Vitest complet, build, `test:vitrine`.

---

## 7. Vérification sur la préprod et captures (phase 3)

**Compte de test**
- Un compte administrateur de test **propre à la préprod**, `qa.admin.<date>@exemple.invalid`, créé par la bascule sur la préprod avec les identifiants de l'environnement Preview.
- C'est moi qui l'enrôle, avec un secret de test qui ne sert qu'à la préprod. Il sera neutralisé à la fin.

**Où :** sur l'alias d'administration de la préprod (Q4), avec un jeton de contournement Vercel temporaire, révoqué à la fin, comme pour l'étape 3A.

**Captures** (ordinateur et mobile 360 px) :
- connexion ;
- enrôlement TOTP (QR code de test) ;
- codes de secours ;
- demande de code avant une action sensible ;
- sessions ;
- alerte par e-mail (voir Q5) ;
- 404 sur myrestogest.com.

---

## 8. Mise en production (phase 4, après votre accord)

**Copies de la base de production prévues, annoncées dès maintenant** (aucune autre sans vous demander) :
1. sauvegarde `backup-avant-017-AAAAMMJJ`, conservée ;
2. copie jetable de cette sauvegarde pour l'essai à blanc, supprimée juste après.

Je ne prévois **pas** de copie après le déploiement. Les vérifications passent par HTTP public et par les journaux Vercel ; le schéma est vérifié par `/health` (17/17).

**Ordre**
1. Vous ajoutez `ADMIN_TOTP_ENCRYPTION_KEY`.
2. J'ajoute le domaine `admin.myrestogest.com` au projet Vercel et je vous donne la valeur exacte du CNAME.
3. Vous créez l'enregistrement chez Namecheap.
4. Sauvegarde, puis essai à blanc.
5. Déploiement `chantier` → `qualite-site` → `main`.
6. Vérifications.
7. Vous faites la bascule et l'enrôlement vous-même.
8. Livraison B plus tard, après votre accord.

**Retour arrière**
- code : le déploiement actuel `restogest-ldvl1f2md` (compatible avec une base en 017, puisque la migration est additive) ;
- base : la sauvegarde, sur votre accord.

---

## 9. Questions à trancher (avec ma recommandation)

| # | Question | Recommandation |
|---|---|---|
| Q1 | Création de votre compte : connexion unique avec l'ancien identifiant (§ 4), ou script en ligne de commande lancé par vous ? | **Connexion unique**, plus simple, et vous restez seul à saisir le mot de passe. |
| Q2 | Reconfirmation : un code par action, ou un code valable 5 minutes pour une série d'actions ? | **Un code par action** pour les paiements, versements et suspensions. Une fenêtre de 5 min seulement pour les réglages (prix, taux, moyens de paiement), si vous voulez plus de confort. |
| Q3 | Seuils : alerte à 3 échecs, verrouillage 15 min à 10 échecs, 5 essais par défi TOTP ? | Oui. |
| Q4 | Préprod : alias `restogest-admin-preprod.vercel.app` + `ADMIN_HOSTNAMES` dans l'environnement Preview (non secret, posé par moi avec votre accord) ? | Oui. Sinon, un sous-domaine `admin-preprod.myrestogest.com` demanderait un enregistrement DNS de plus de votre part. |
| Q5 | Capture de l'alerte par e-mail : rendu de l'e-mail dans un fichier, ou envoi réel à une adresse que vous me donnez ? | Rendu dans un fichier + **un** envoi réel à l'adresse de votre choix (à me donner). |
| Q6 | Adresses IP dans les alertes et les sessions : deux premiers octets + pays et ville, l'IP complète n'étant jamais stockée (seulement hachée) ? | Oui. |
| Q7 | Nombre maximal d'appareils TOTP : 3 ? | 3. |
| Q8 | Délai entre les livraisons A et B ? | Une semaine d'utilisation normale, puis la livraison B sur votre accord. |

---

## 10. Hors de ce lot
- Écran de gestion des comptes administrateurs (invitations, rôles) : lot suivant, quand un deuxième administrateur sera nécessaire.
- Clés de sécurité matérielles (WebAuthn, passkeys) : possibles plus tard, la table des appareils le prévoit (colonne `type`).
- Partie B de l'étape 3 (vitrine mobile, animations, performance) : après ce lot.

---

## 11. Écarts constatés pendant l'implémentation (phase 2)
- **14 routes, et non 15**, sous `/api/subscriptions/admin/*`. Elles sont toutes passées sous `/api/admin/finance/*`. Les anciennes adresses répondent 404.
- **Avancé dans la livraison A** (prévu en B) : `ensurePlatformAdminAccess`, `guard.superAdmin` et `config.superAdmin` sont supprimés. Il n'y a plus aucune valeur par défaut pour `JWT_SECRET` ni pour l'administrateur, et le serveur refuse de démarrer sans `JWT_SECRET`. Seule la présence du secret est contrôlée, pas sa longueur, pour ne pas bloquer le démarrage en production. L'ancien identifiant reste lu, sous le nom `config.legacySuperAdmin`, pour la création unique du compte et pour l'alerte.
- **Exception « facture » retirée** : `/api/subscriptions/invoices/:id` ne contient plus de branche « administrateur de la plateforme ». Un jeton administrateur n'ouvre aucune route restaurant (test dédié).
- **Mot de passe à la création** : le compte créé une seule fois reprend le mot de passe `SUPER_ADMIN_PASSWORD` actuel, haché en Argon2id. **Recommandation** : changez-le juste après l'enrôlement, depuis « Sécurité → Mot de passe ». L'ancien identifiant est ensuite refusé avec alerte, même si quelqu'un le connaît.
- **Code mort laissé pour la livraison B** : le module « Finances MyRestoGest » de l'application restaurant (`saas-admin` dans `app.js` et `qr-and-saas-ui.js`) est devenu inaccessible, car aucun profil restaurant ne possède `__super_admin_only__`. Il est supprimé en B.
- **Politique de confidentialité** : le paragraphe sur le cookie `restogest_admin_session` est remplacé par celui sur `__Host-rg_admin` et `__Host-rg_admin_csrf`, déposés uniquement sur le domaine d'administration.

## 12. Compléments demandés le 14/12/2026 avant la préprod
- **Mot de passe oublié (administration)** : `POST /api/admin/auth/password/forgot` puis `POST /api/admin/auth/password/reset`.
  - Lien à usage unique, valable 30 min, envoyé par e-mail. Le jeton se trouve dans le fragment `#reinitialiser=…` : il n'est jamais transmis au serveur dans l'adresse ni dans le Referer. Seule son empreinte est stockée, dans `admin_password_resets`, une table ajoutée à la 017.
  - Le nouveau mot de passe n'est accepté qu'avec, **en plus**, un code TOTP valide ou un code de secours. Après 5 codes faux, le lien est annulé. Un compte sans double authentification active est refusé et renvoyé vers la procédure d'urgence.
  - La double authentification n'est jamais réinitialisée par ce moyen. Toutes les sessions administrateur sont fermées. L'action déclenche une alerte e-mail et une entrée au journal.
  - La réponse est identique, en contenu comme en durée (800 ms minimum), que l'adresse existe ou non. Les demandes sont limitées à 3 liens par heure et par compte, et à 10 demandes par heure et par adresse IP ; au-delà, la réponse reste la même mais aucun e-mail ne part.
  - Le lien est construit à partir de `ADMIN_HOSTNAMES`, jamais à partir de l'en-tête Host.
- **Changer mon mot de passe** : déjà présent (ancien mot de passe + code TOTP demandé par reconfirmation). Ses tests sont maintenant dédiés.
- **Comptes séparés, même adresse e-mail** : le compte administrateur (`admin_users`) et le compte restaurant (`users`) n'ont ni table, ni route, ni cookie, ni jeton en commun. Les tests `ADM-SEPARE` vérifient que chacun reste intact quand l'autre se connecte, oublie son mot de passe, ferme ses sessions ou est verrouillé.
- **Migration 017** : la table `admin_password_resets` est ajoutée et le type de tentative `reset_request` est autorisé. La 017 n'étant publiée nulle part, son empreinte a été recalculée. La répétition sur une copie jetable du 14/12 portait sur la version précédente ; celle de la phase 4 portera sur la version finale.

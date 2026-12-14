# Administration : procédure d'urgence (téléphone ET codes de secours perdus)

> Super-Admin lot 1, § 5 du plan (`SUPER-ADMIN-LOT1-PLAN.md`). À n'utiliser que si **les deux** sont perdus :
> - l'application d'authentification (téléphone perdu, volé, réinitialisé) ;
> - **et** les 10 codes de secours.
>
> Si vous avez encore un code de secours, utilisez-le simplement à la connexion (champ « Code »), puis ajoutez un nouvel appareil dans **Sécurité**.

## Ce que fait la procédure

Le script `scripts/admin-urgence-mfa.mts` agit dans **une seule transaction** :
1. il révoque tous les appareils de double authentification du compte ;
2. il révoque tous ses codes de secours encore valables ;
3. il ferme toutes ses sessions d'administration ;
4. il marque le compte « double authentification à refaire » ;
5. il écrit une ligne `admin.mfa.emergency_reset` dans le journal administrateur (immuable), avec le nom de la machine et l'utilisateur système ;
6. il envoie une alerte par e-mail à l'adresse du compte (ou, à défaut, rend l'e-mail dans un fichier).

**Ce qu'il ne fait pas :**
- il ne change pas le mot de passe ;
- il ne crée aucun accès ni aucun compte ;
- il ne désactive rien de façon permanente.

À la connexion suivante : e-mail et mot de passe, puis **nouvel enrôlement obligatoire** (QR code, code de confirmation, 10 nouveaux codes de secours).

Il n'existe **aucune** route ni aucun bouton équivalent dans l'application. Le script n'est pas déployé sur Vercel : il n'existe que dans le dépôt.

## Prérequis

- Le code source du dépôt sur votre machine, avec `npm install` déjà fait.
- L'adresse de connexion de la base de **production**, obtenue avec **votre** compte Neon (console Neon → projet → *Connect*, rôle `neondb_owner`). Ne la collez dans aucun fichier du dépôt.
- L'adresse e-mail exacte du compte administrateur.
- Pour l'alerte par e-mail (facultatif) : `RESEND_API_KEY` dans le terminal. Le fichier `.env` n'est **jamais** lu par ce script.

## Pas à pas

1. Ouvrez un terminal (Git Bash) à la racine du dépôt.
2. Écrivez l'adresse de la base dans un fichier temporaire, hors du dépôt, sans l'afficher :
   ```
   npx neonctl connection-string production --role-name neondb_owner --database-name neondb > "$TEMP/urgence-url.tmp"
   ```
   (ou collez l'adresse copiée depuis la console Neon dans ce fichier).
3. Lancez le script :
   ```
   npx tsx scripts/admin-urgence-mfa.mts --email votre.adresse@exemple.com --url-fichier "$TEMP/urgence-url.tmp"
   ```
4. Le script affiche la base ciblée (hôte seulement, sans identifiants) et demande de taper exactement :
   ```
   REINITIALISER votre.adresse@exemple.com
   ```
   Toute autre saisie annule sans rien modifier.
5. Supprimez le fichier temporaire :
   ```
   rm "$TEMP/urgence-url.tmp"
   ```
6. Ouvrez `https://admin.myrestogest.com`, connectez-vous avec votre mot de passe, puis enrôlez votre nouveau téléphone. **Rangez les 10 nouveaux codes de secours.**

## Vérifications après coup

- Dans **Journal admin** : une ligne `admin.mfa.emergency_reset` (machine, utilisateur système, nombre d'appareils, de codes et de sessions révoqués), puis `admin.mfa.enrolled` à votre nouvel enrôlement.
- Dans **Sécurité** : un seul appareil (le nouveau), 10 codes de secours, une seule session (la vôtre).
- Vous avez reçu l'e-mail « Procédure d'urgence : double authentification réinitialisée ». Si vous ne l'avez pas reçu, le chemin du fichier rendu est indiqué par le script.

## Si le mot de passe est aussi perdu

Ce script ne le change pas. Un nouveau compte peut être créé avec `scripts/admin-creer.mts` (option `--ajout`, phrase de confirmation `AJOUTER <adresse>`), puis l'ancien compte désactivé. Cette opération est journalisée.

## Création d'un compte en ligne de commande (`scripts/admin-creer.mts`)

```
ADMIN_CLI_DATABASE_URL=… npx tsx scripts/admin-creer.mts --email adresse@exemple.com --nom "Prénom Nom" [--role owner] [--ajout]
```
- Refusé si un compte administrateur existe déjà, sauf `--ajout` **et** la phrase `AJOUTER <adresse>`.
- Mot de passe : variable `ADMIN_CLI_PASSWORD` (12 caractères au moins), sinon un mot de passe aléatoire est généré et affiché une seule fois.
- La double authentification est enrôlée à la première connexion.
- Journalisé (`admin.account.created_cli`).

import type { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { describeErrorForLog, isConnectionLossError } from '../db/pg-resilience.js';
import { friendlyBusinessMessage, isRewritableBusinessMessage, rewriteBusinessMessage } from './business-messages.js';

/** Message affiché au restaurateur quand la base ne répond plus (l'écran réessaie tout seul). */
export const DB_CONNECTION_LOST_MESSAGE = 'Connexion perdue, nouvel essai en cours…';

/** Contraintes d'unicité de la base → champ du formulaire concerné et message en français clair. */
const UNIQUE_CONSTRAINT_FIELDS: Record<string, { field: string; message: string }> = {
  uq_users_email_lower: { field: 'email', message: 'Un compte existe déjà avec cette adresse e-mail.' },
  categories_company_id_name_key: { field: 'name', message: 'Une catégorie porte déjà ce nom.' },
  roles_company_id_name_key: { field: 'roleName', message: 'Un rôle porte déjà ce nom dans votre établissement.' },
  products_company_id_sku_key: { field: 'sku', message: 'Ce code article (SKU) est déjà utilisé.' },
  dining_tables_company_id_code_key: { field: 'code', message: 'Ce code de table est déjà utilisé.' },
  uq_recipes_one_active_per_product: { field: 'finishedProductId', message: 'Ce produit a déjà une fiche recette active.' },
  recipe_ingredients_recipe_id_ingredient_id_key: { field: 'ingredientId', message: 'Cet ingrédient figure déjà dans la recette.' },
};

/** Exceptions métier de la base (RAISE EXCEPTION) qui portent sur un champ de formulaire précis. */
const P0001_FIELD_PATTERNS: Array<{ pattern: RegExp; field: string; message?: string }> = [
  { pattern: /e-mail est déjà associé à un compte/i, field: 'email', message: 'Un compte existe déjà avec cette adresse e-mail.' },
  { pattern: /adresse email est obligatoire/i, field: 'email', message: 'Ce champ est obligatoire.' },
  { pattern: /variation de stock ne peut pas être nulle/i, field: 'quantityDelta', message: 'La quantité ne peut pas être nulle.' },
  { pattern: /Type de mouvement manuel non autorisé/i, field: 'movementType' },
  { pattern: /suivi de stock est désactivé/i, field: 'productId' },
  { pattern: /montant de clôture réel doit être positif/i, field: 'actualAmount', message: 'Saisissez un nombre positif ou nul.' },
  { pattern: /Quantité reçue invalide/i, field: 'quantity' },
  { pattern: /Remise supérieure au sous-total/i, field: 'discountAmount', message: 'La remise ne peut pas dépasser le sous-total des articles.' },
  { pattern: /Paiement insuffisant/i, field: 'amount' },
  { pattern: /ne peut être son propre ingrédient/i, field: 'ingredientId', message: 'Un plat ne peut pas être son propre ingrédient.' },
  { pattern: /Cycle de recette interdit/i, field: 'ingredientId' },
];

export function errorHandler(
  err: any,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);

  // Validation d'input Zod
  if (err instanceof ZodError) {
    const firstIssueMsg = err.errors[0]?.message;
    const issues = err.errors.map((e) => ({
      path: e.path.join('.'),
      message: e.message,
    }));
    res.status(400).json({
      success: false,
      error: firstIssueMsg || "Erreur de validation des données d'entrée",
      code: 'VALIDATION_ERROR',
      issues,
      // Une entrée par champ (la première erreur de chaque champ) pour l'affichage sous le champ.
      fields: issues
        .filter((i, idx) => i.path && issues.findIndex((j) => j.path === i.path) === idx)
        .map((i) => ({ field: i.path, message: i.message })),
    });
    return;
  }

  // Corps de requête trop volumineux (body-parser : type 'entity.too.large')
  if (err?.type === 'entity.too.large' || err?.status === 413 || err?.statusCode === 413) {
    const isImport = String(_req?.originalUrl || _req?.url || '').startsWith('/api/catalog/import');
    res.status(413).json({
      success: false,
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: isImport
          ? 'Fichier trop volumineux : la taille maximale autorisée pour l’import catalogue est de 4 Mo.'
          : 'Données envoyées trop volumineuses : réduisez la taille du contenu (photo, fichier) et réessayez.',
      },
    });
    return;
  }

  // Administration indisponible par configuration (clé TOTP absente, Argon2 absent) : refus, jamais de repli.
  if (err?.statusCode === 503 && typeof err?.code === 'string' && err.code.startsWith('ADMIN_')) {
    res.status(503).json({ success: false, code: err.code, error: { code: err.code, message: err.message } });
    return;
  }

  // Erreurs applicatives typées (Quotas d'abonnement, Mode lecture seule, Version CGU/CGV)
  if (typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
    res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code || 'APPLICATION_RULE_ERROR',
        message: err.message || 'Opération refusée.',
        ...(err.resourceType ? { resourceType: err.resourceType } : {}),
        ...(err.planCode ? { planCode: err.planCode } : {}),
        ...(typeof err.currentCount === 'number' ? { currentCount: err.currentCount } : {}),
        ...(typeof err.maxAllowed === 'number' ? { maxAllowed: err.maxAllowed } : {}),
        ...(err.requiresReacceptance ? { requiresReacceptance: true } : {}),
        ...(err.currentRequiredCguVersion ? { currentRequiredCguVersion: err.currentRequiredCguVersion } : {}),
        ...(err.currentRequiredCgvVersion ? { currentRequiredCgvVersion: err.currentRequiredCgvVersion } : {}),
        ...(err.details && typeof err.details === 'object' ? { details: err.details } : {}),
      },
      message: err.message,
      code: err.code || 'APPLICATION_RULE_ERROR',
      ...(Array.isArray(err.fields) && err.fields.length ? { fields: err.fields } : {}),
    });
    return;
  }

  // Connexion à la base perdue en pleine requête (Neon, ECONNRESET…) : 503, l'utilisateur peut réessayer
  if (isConnectionLossError(err)) {
    console.error('[BASE] requête interrompue, connexion perdue :', describeErrorForLog(err));
    res.status(503).json({
      success: false,
      code: 'DB_CONNECTION_LOST',
      error: DB_CONNECTION_LOST_MESSAGE,
    });
    return;
  }

  // Erreurs levées par PostgreSQL
  if (err.code) {
    switch (err.code) {
      case '22P02': // invalid_text_representation (ex: UUID invalide)
        res.status(400).json({
          success: false,
          error: 'Format de paramètre invalide',
          ...(isProd ? {} : { message: err.message }),
        });
        return;

      case '23505': { // unique_violation
        // Contrainte connue → message clair rattaché au champ du formulaire (ajout ; `error` inchangé).
        const conflict = UNIQUE_CONSTRAINT_FIELDS[String(err.constraint || '')];
        res.status(409).json({
          success: false,
          error: "Conflit d'unicité : une ressource avec ces caractéristiques existe déjà",
          code: 'UNIQUE_CONFLICT',
          ...(conflict ? { message: conflict.message, fields: [{ field: conflict.field, message: conflict.message }] } : {}),
          ...(isProd ? {} : { detail: err.detail }),
        });
        return;
      }

      case '23503': // foreign_key_violation
        res.status(400).json({
          success: false,
          error: "Opération refusée : référence associée introuvable ou utilisée",
          ...(isProd ? {} : { detail: err.detail }),
        });
        return;

      case '23514': // check_violation
        res.status(400).json({
          success: false,
          error: 'Valeur non conforme aux règles métier',
          ...(isProd ? {} : { message: err.message }),
        });
        return;

      case '42501': // insufficient_privilege
        res.status(403).json({
          success: false,
          error: 'Accès interdit : privilèges insuffisants',
          ...(isProd ? {} : { message: err.message }),
        });
        return;

      case 'P0001': // raise_exception (nos exceptions métier personnalisées)
        if (/session.*(invalide|révoquée|expirée|introuvable)/i.test(err.message || '')) {
          res.status(401).json({
            success: false,
            code: 'SESSION_EXPIRED',
            error: 'Session invalide, expirée ou révoquée',
          });
          return;
        }
        {
          // Règle métier liée à une saisie précise → rattachée au champ (ajout ; forme historique conservée).
          const raw = String(err.message || '');
          const hit = P0001_FIELD_PATTERNS.find((p) => p.pattern.test(raw));
          const send = (friendly: string | null) => {
            if (res.headersSent) return;
            // Message reformulé (sans identifiant technique, nom du produit à la place) quand il existe.
            const message = hit?.message || friendly || raw;
            res.status(422).json({
              success: false,
              error: 'Règle métier non satisfaite',
              message,
              code: 'BUSINESS_RULE',
              ...(hit ? { fields: [{ field: hit.field, message }] } : {}),
            });
          };
          if (hit?.message || !isRewritableBusinessMessage(raw)) {
            send(null);
          } else {
            friendlyBusinessMessage((_req as any).auth, raw).then(send, () => send(rewriteBusinessMessage(raw)));
          }
        }
        return;
    }
  }

  console.error('[UNHANDLED SERVER ERROR]', describeErrorForLog(err));

  res.status(500).json({
    success: false,
    error: 'Erreur interne du serveur',
    ...(isProd ? {} : { message: err?.message }),
  });
}

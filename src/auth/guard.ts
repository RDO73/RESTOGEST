import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { hasPermission, type PermissionKey } from './permissions.js';
import { checkSubscriptionWriteAccess } from '../modules/subscriptions/subscription-guard.service.js';

/**
 * Étape 3 (D1) — point de décision UNIQUE des accès aux routes.
 * docs/chantier-espaces/ETAPE-3A-PLAN.md § 4.
 *
 * Chaque route déclare sa règle à côté de sa définition :
 *   router.post('/x', guard.perm(['pos:pay', 'cash:write']), handler)
 *   router.get('/y', guard.public('raison'), handler)
 * Le test « tout est refusé par défaut » (tests/etape3-guard-default-deny.test.ts) échoue si une
 * route de l'application n'a pas de règle déclarée.
 *
 * Ordre des contrôles (identique à l'ancien enchaînement routeur → filtre) :
 *  1. session (req.auth posé par requireAuth) ;
 *  2. mot de passe provisoire à changer (E2) ;
 *  3. abonnement en lecture seule (écritures), avec les exceptions nommées ;
 *  4. permissions (au moins une par groupe, tous les groupes) ;
 *  5. réservé au propriétaire (ownerOnly).
 */

export const SUPER_ADMIN_USER_ID = '00000000-0000-0000-0000-000000000001';

/**
 * Lecture seule (abonnement échu) :
 *  - 'block' : écritures refusées (et nouvelles CGU à accepter avant toute écriture) ;
 *  - 'allow' : écriture permise en lecture seule (CGU toujours exigées) ;
 *  - 'not-applicable' : aucun contrôle d'abonnement (authentification, paiement de l'abonnement) ;
 *  - fonction : 'allow' si elle renvoie true pour la requête, 'block' sinon.
 */
export type ReadOnlyPolicy = 'block' | 'allow' | 'not-applicable' | ((req: Request) => boolean);

export interface GuardRule {
  kind: 'public' | 'auth' | 'permission' | 'superAdmin';
  reason?: string;
  anyOf?: PermissionKey[][];
  ownerOnly?: boolean;
  readOnly: ReadOnlyPolicy;
  allowDuringPasswordChange?: boolean;
}

// Paramètres « any » : la déclaration ne change pas le typage des paramètres déduit du chemin de la route.
export type GuardMiddleware = RequestHandler<any, any, any, any> & { __guardRule: GuardRule };

function tag(rule: GuardRule, fn: (req: Request, res: Response, next: NextFunction) => unknown): GuardMiddleware {
  const mw = fn as GuardMiddleware;
  mw.__guardRule = Object.freeze({ ...rule });
  Object.defineProperty(mw, 'name', { value: `guard_${rule.kind}` });
  return mw;
}

export function passwordChangeRequiredResponse(res: Response): void {
  res.status(403).json({
    success: false,
    code: 'PASSWORD_CHANGE_REQUIRED',
    error: {
      code: 'PASSWORD_CHANGE_REQUIRED',
      message: 'Votre mot de passe est provisoire : choisissez votre propre mot de passe pour continuer.',
    },
  });
}

function forbiddenPermission(res: Response, required: PermissionKey[]): void {
  res.status(403).json({
    success: false,
    error: {
      code: 'FORBIDDEN_PERMISSION',
      message: 'Accès refusé : votre rôle ne dispose pas des autorisations nécessaires pour cette action.',
      requiredPermissions: required,
    },
  });
}

function ownerOnlyResponse(res: Response, message?: string): void {
  res.status(403).json({
    success: false,
    error: { code: 'OWNER_PERMISSION_REQUIRED', message: message || 'Action réservée au propriétaire de l’établissement.' },
  });
}

export function isPlatformSuperAdmin(req: Request): boolean {
  return String(req.auth?.role || '').toUpperCase() === 'SUPER_ADMIN' && req.auth?.userId === SUPER_ADMIN_USER_ID;
}

function isOwner(req: Request): boolean {
  return req.auth?.permissions?.all === true || String(req.auth?.role || '').toUpperCase() === 'SUPER_ADMIN';
}

/** Contrôle d'abonnement selon la politique ; renvoie true si la requête peut continuer. */
async function passesReadOnly(policy: ReadOnlyPolicy, req: Request, res: Response): Promise<boolean> {
  if (policy === 'not-applicable') return true;
  const allowed = typeof policy === 'function' ? policy(req) === true : policy === 'allow';
  let passed = false;
  let failure: unknown = null;
  await checkSubscriptionWriteAccess(
    req,
    res,
    (err?: unknown) => {
      if (err) failure = err;
      else passed = true;
    },
    allowed
  );
  if (failure) throw failure;
  return passed;
}

function sessionRule(rule: GuardRule): GuardMiddleware {
  return tag(rule, async (req, res, next) => {
    try {
      if (!req.auth) {
        res.status(401).json({ success: false, code: 'AUTH_REQUIRED', error: 'Authentification requise' });
        return;
      }
      if (req.auth.mustChangePassword === true && !rule.allowDuringPasswordChange) {
        passwordChangeRequiredResponse(res);
        return;
      }
      if (!(await passesReadOnly(rule.readOnly, req, res))) return;
      for (const group of rule.anyOf || []) {
        if (group.length > 0 && !hasPermission(req.auth.permissions, group, req.auth.role)) {
          forbiddenPermission(res, group);
          return;
        }
      }
      if (rule.ownerOnly && !isOwner(req)) {
        ownerOnlyResponse(res, rule.reason);
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  });
}

interface PermOptions {
  /** Groupe supplémentaire exigé (au moins une de ces permissions, en plus du premier groupe). */
  also?: PermissionKey | PermissionKey[];
  ownerOnly?: boolean;
  readOnly?: ReadOnlyPolicy;
}

const asList = (p: PermissionKey | PermissionKey[]): PermissionKey[] => (Array.isArray(p) ? p : [p]);

export const guard = {
  /** Route publique : aucune session ; la raison est obligatoire et relue en revue de code. */
  public(reason: string): GuardMiddleware {
    if (!reason || reason.trim().length < 3) throw new Error('guard.public : raison obligatoire');
    return tag({ kind: 'public', reason, readOnly: 'not-applicable' }, (_req, _res, next) => next());
  },

  /** Session seule (le gestionnaire applique ses propres règles, décrites dans `reason`). */
  auth(reason: string, opts: { readOnly?: ReadOnlyPolicy; allowDuringPasswordChange?: boolean } = {}): GuardMiddleware {
    if (!reason || reason.trim().length < 3) throw new Error('guard.auth : raison obligatoire');
    return sessionRule({
      kind: 'auth',
      reason,
      readOnly: opts.readOnly ?? 'not-applicable',
      allowDuringPasswordChange: opts.allowDuringPasswordChange === true,
    });
  },

  /** Au moins une des permissions (et, si `also`, au moins une de ce second groupe). */
  perm(anyOf: PermissionKey | PermissionKey[], opts: PermOptions = {}): GuardMiddleware {
    const groups = [asList(anyOf)];
    if (opts.also) groups.push(asList(opts.also));
    return sessionRule({
      kind: 'permission',
      anyOf: groups,
      ownerOnly: opts.ownerOnly === true,
      readOnly: opts.readOnly ?? 'block',
    });
  },

  /** Réservé au propriétaire (accès complet) de l'établissement de la session. */
  owner(opts: { readOnly?: ReadOnlyPolicy; message?: string } = {}): GuardMiddleware {
    return sessionRule({ kind: 'permission', anyOf: [], ownerOnly: true, readOnly: opts.readOnly ?? 'block', reason: opts.message });
  },

  /** Super-Admin de la plateforme uniquement (identifiant fixe, cookie séparé). */
  superAdmin(message = 'Accès réservé exclusivement au propriétaire de MyRestoGest.'): GuardMiddleware {
    return tag({ kind: 'superAdmin', readOnly: 'not-applicable' }, (req, res, next) => {
      if (!isPlatformSuperAdmin(req)) {
        res.status(403).json({ success: false, error: { code: 'SUPER_ADMIN_REQUIRED', message } });
        return;
      }
      next();
    });
  },
};

export function getGuardRule(fn: unknown): GuardRule | undefined {
  return (fn as Partial<GuardMiddleware> | null)?.__guardRule;
}

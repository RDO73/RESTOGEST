import type { NextFunction, Request, Response } from 'express';
import type { GuardMiddleware, GuardRule } from '../auth/guard.js';
import { ensureDatabaseReady } from '../db/pool.js';
import { redactAuditValue } from '../audit/redact.js';
import { recordAttempt, loadAdminSession, readAdminCookie, touchAdminSession, type AdminSessionContext } from './accounts.js';
import { ADMIN_CONFIRM_HEADER, ADMIN_LIMITS, adminCookieNames, adminRoleHas, isAdminHost, type AdminPerm } from './config.js';
import { AdminCryptoUnavailableError, timingSafeEqualText } from './crypto.js';
import { writeAdminAudit } from './audit.js';
import { requestOrigin, type RequestOrigin } from './device.js';
import { registerFailure } from './lockout.js';
import { consumeRecoveryCode, verifyAdminTotp } from './mfa.js';
import { sendAdminAlert } from './mailer.js';
import { adminPool } from '../db/pool.js';

/**
 * Super-Admin lot 1 — garde UNIQUE de l'administration (plan § 2.7), posée sur chaque route /api/admin.
 *
 * Contrôles, dans l'ordre :
 *  1. domaine d'administration (sinon 404, rien n'est révélé) ;
 *  2. session en base valide (pas expirée, pas inactive depuis 30 min, pas plus de 8 h, pas révoquée) ;
 *  3. état de la session : double authentification faite (sauf routes de défi et d'enrôlement, marquées) ;
 *  4. compte actif et non verrouillé ;
 *  5. jeton CSRF propre à l'administration pour toute écriture ;
 *  6. droit du rôle interne ;
 *  7. code de reconfirmation (en-tête X-Admin-Confirm) si l'action est sensible :
 *     'action' = un code par action ; 'settings' = un code valable 5 minutes (Q2).
 * Toute écriture passée par la garde est journalisée dans admin_audit_log avec son auteur.
 */

export type AdminAccess = 'public' | 'pending' | 'enroll' | 'any' | 'session';

export interface AdminGuardRule {
  access: AdminAccess;
  /** Raison obligatoire pour 'public', 'pending', 'enroll' et 'any' (relue en revue de code). */
  reason?: string;
  perm?: AdminPerm;
  confirm?: 'action' | 'settings';
  /** Accepte un code de secours à la place du code TOTP (ajout d'appareil). */
  allowRecoveryCode?: boolean;
  /** Nom de l'action dans le journal (sinon « MÉTHODE /chemin »). */
  action?: string;
  /** Cible journalisée : paramètre de route qui l'identifie. */
  targetType?: string;
  targetParam?: string;
}

export interface AdminRequestContext {
  session: AdminSessionContext;
  origin: RequestOrigin;
  stepUp: 'code' | 'window' | null;
  /** Le gestionnaire journalise lui-même (événements de sécurité détaillés) : pas de ligne automatique. */
  skipAutoJournal?: boolean;
  /** Super-Admin lot 2 : précisions ajoutées par le gestionnaire à la ligne automatique (avant / après, motif). */
  journalDetails?: Record<string, unknown>;
  /** Ne pas recopier le corps de la requête dans le journal (texte d'une note interne, par exemple). */
  journalOmitRequest?: boolean;
  /** Entreprise concernée, quand elle n'est pas le paramètre de route (paiement, abonnement). */
  journalCompanyId?: string | null;
}

declare global {
  namespace Express {
    interface Request {
      admin?: AdminRequestContext;
    }
  }
}

export type AdminGuardMiddleware = GuardMiddleware & { __adminGuardRule: AdminGuardRule };

export const SUPER_ADMIN_PLATFORM_ID = '00000000-0000-0000-0000-000000000000';
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function fail(res: Response, status: number, code: string, message: string, extra: Record<string, unknown> = {}): void {
  res.status(status).json({ success: false, code, error: { code, message }, ...extra });
}

export function adminNotFound(res: Response): void {
  res.status(404).json({ success: false, error: 'Ressource API introuvable' });
}

function csrfOk(req: Request): boolean {
  const names = adminCookieNames();
  const header = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '';
  const cookie = readAdminCookie(req, names.csrf) || '';
  return header.length >= 32 && cookie.length >= 32 && timingSafeEqualText(header, cookie);
}

function stateAllowed(access: AdminAccess, state: AdminSessionContext['state']): boolean {
  if (access === 'any') return true;
  if (access === 'pending') return state === 'pending_mfa';
  if (access === 'enroll') return state === 'enroll';
  return state === 'active';
}

/** Vérifie le code de reconfirmation. Renvoie le mode retenu, ou null si la réponse est déjà envoyée. */
async function checkConfirm(rule: AdminGuardRule, req: Request, res: Response, ctx: AdminSessionContext, origin: RequestOrigin): Promise<'code' | 'window' | null | false> {
  if (!rule.confirm) return null;
  if (
    rule.confirm === 'settings' &&
    ctx.settingsConfirmedAt &&
    Date.now() - ctx.settingsConfirmedAt.getTime() < ADMIN_LIMITS.settingsWindowMs
  ) {
    return 'window';
  }
  const raw = req.headers[ADMIN_CONFIRM_HEADER];
  const code = (Array.isArray(raw) ? raw[0] : raw || '').toString().trim();
  if (!code) {
    fail(res, 428, 'ADMIN_CONFIRM_REQUIRED', 'Confirmez cette action avec le code de votre application d’authentification.', {
      confirm: rule.confirm,
      allowRecoveryCode: rule.allowRecoveryCode === true,
    });
    return false;
  }
  const match = await verifyAdminTotp(ctx.admin.id, code);
  let viaRecovery: number | null = null;
  if (!match && rule.allowRecoveryCode) viaRecovery = await consumeRecoveryCode(ctx.admin.id, code);
  if (!match && viaRecovery === null) {
    await registerFailure('mfa', {
      admin: { id: ctx.admin.id, email: ctx.admin.email, fullName: ctx.admin.fullName },
      emailHash: null,
      origin,
      sessionId: ctx.sessionId,
    });
    fail(res, 403, 'ADMIN_CONFIRM_INVALID', 'Code incorrect ou déjà utilisé. Attendez le code suivant et réessayez.', {
      confirm: rule.confirm,
    });
    return false;
  }
  if (viaRecovery !== null) {
    await writeAdminAudit({
      adminUserId: ctx.admin.id,
      sessionId: ctx.sessionId,
      action: 'admin.recovery_code.used',
      details: { remaining: viaRecovery, purpose: rule.action || 'confirmation' },
      ip: origin.ip,
      userAgentShort: origin.userAgentShort,
    });
    await sendAdminAlert('recovery_code_used', ctx.admin.email, {
      adminUserId: ctx.admin.id,
      fullName: ctx.admin.fullName,
      device: origin.deviceLabel,
      ipPrefix: origin.ipPrefix,
      country: origin.country,
      city: origin.city,
      remainingCodes: viaRecovery,
    });
  }
  await recordAttempt({ kind: 'mfa', success: true, adminUserId: ctx.admin.id, ip: origin.ip });
  if (rule.confirm === 'settings') {
    await adminPool.query(`UPDATE public.admin_sessions SET settings_confirmed_at = NOW() WHERE id = $1 RETURNING id`, [ctx.sessionId]);
  }
  return 'code';
}

/** Journalise une écriture passée par la garde, juste avant l'envoi de la réponse (avant le gel Vercel). */
function installAutoJournal(rule: AdminGuardRule, req: Request, res: Response): void {
  if (!MUTATING.has(req.method.toUpperCase())) return;
  const originalJson = res.json.bind(res);
  let written = false;
  res.json = ((body: unknown) => {
    if (written || !req.admin || req.admin.skipAutoJournal) return originalJson(body);
    written = true;
    const ctx = req.admin;
    const routePath = `${req.baseUrl}${(req.route?.path as string) || req.path}`;
    const targetId = rule.targetParam ? String(req.params?.[rule.targetParam] || '') || null : null;
    const redacted = req.body && typeof req.body === 'object' ? redactAuditValue(req.body as Record<string, unknown>) : {};
    const request = ctx.journalOmitRequest
      ? { omitted: true, keys: Object.keys(redacted) }
      : JSON.stringify(redacted).length > 4000
        ? { truncated: true, keys: Object.keys(redacted) }
        : redacted;
    const companyId = ctx.journalCompanyId ? ctx.journalCompanyId :
      typeof (req.body as any)?.companyId === 'string' && /^[0-9a-f-]{36}$/i.test((req.body as any).companyId)
        ? (req.body as any).companyId
        : rule.targetType === 'company' && targetId && /^[0-9a-f-]{36}$/i.test(targetId)
          ? targetId
          : null;
    writeAdminAudit({
      adminUserId: ctx.session.admin.id,
      sessionId: ctx.session.sessionId,
      action: rule.action || `${req.method.toUpperCase()} ${routePath}`,
      targetType: rule.targetType || null,
      targetId,
      companyId,
      success: res.statusCode < 400,
      stepUp: ctx.stepUp,
      details: { status: res.statusCode, route: `${req.method.toUpperCase()} ${routePath}`, request, ...(ctx.journalDetails || {}) },
      ip: ctx.origin.ip,
      userAgentShort: ctx.origin.userAgentShort,
    })
      .catch((err) => console.error('[ADMIN] Journal administrateur : écriture impossible :', err?.message || err))
      .finally(() => originalJson(body));
    return res;
  }) as Response['json'];
}

export function adminGuard(rule: AdminGuardRule): AdminGuardMiddleware {
  if (rule.access !== 'session' && (!rule.reason || rule.reason.trim().length < 3)) {
    throw new Error('adminGuard : raison obligatoire pour une route non complète');
  }
  if (rule.access === 'session' && !rule.perm) throw new Error('adminGuard : droit obligatoire');

  const mw = (async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      // 1. domaine d'administration
      if (!isAdminHost(req)) {
        adminNotFound(res);
        return;
      }
      if (rule.access === 'public') {
        next();
        return;
      }
      await ensureDatabaseReady();
      // 2. session en base
      const names = adminCookieNames();
      const ctx = await loadAdminSession(readAdminCookie(req, names.session));
      if (!ctx) {
        fail(res, 401, 'ADMIN_AUTH_REQUIRED', 'Session d’administration absente ou expirée. Reconnectez-vous.');
        return;
      }
      // 3. état (double authentification)
      if (!stateAllowed(rule.access, ctx.state)) {
        const code = ctx.state === 'enroll' ? 'ADMIN_ENROLL_REQUIRED' : ctx.state === 'pending_mfa' ? 'ADMIN_MFA_REQUIRED' : 'ADMIN_STATE_INVALID';
        fail(res, 403, code, 'Double authentification requise avant d’accéder à cette page.', { state: ctx.state });
        return;
      }
      // 4. compte actif, non verrouillé
      if (!ctx.admin.isActive) {
        fail(res, 403, 'ADMIN_ACCOUNT_DISABLED', 'Compte administrateur désactivé.');
        return;
      }
      if (ctx.admin.lockedUntil && ctx.admin.lockedUntil.getTime() > Date.now()) {
        fail(res, 423, 'ADMIN_ACCOUNT_LOCKED', 'Compte verrouillé pendant 15 minutes après trop d’échecs.');
        return;
      }
      // 5. CSRF propre à l'administration
      if (MUTATING.has(req.method.toUpperCase()) && !csrfOk(req)) {
        fail(res, 403, 'ADMIN_CSRF_INVALID', 'Jeton de sécurité manquant ou invalide. Rechargez la page et réessayez.');
        return;
      }
      // 6. droit du rôle
      if (rule.perm && !adminRoleHas(ctx.admin.role, rule.perm)) {
        fail(res, 403, 'ADMIN_PERMISSION_DENIED', 'Votre rôle d’administration ne permet pas cette action.');
        return;
      }
      const origin = requestOrigin(req);
      // 7. reconfirmation par code
      const stepUp = await checkConfirm(rule, req, res, ctx, origin);
      if (stepUp === false) return;

      await touchAdminSession(ctx).catch(() => undefined);
      req.admin = { session: ctx, origin, stepUp };
      // Compatibilité avec les gestionnaires existants (finances, établissements) : identité de plateforme.
      // Ce contexte n'existe que sous /api/admin ; les routes des restaurants ne le lisent jamais.
      req.auth = {
        userId: ctx.admin.id,
        companyId: SUPER_ADMIN_PLATFORM_ID,
        tenantId: SUPER_ADMIN_PLATFORM_ID,
        role: 'SUPER_ADMIN',
        roleName: 'Administration MyRestoGest',
        permissions: {},
        email: ctx.admin.email,
        fullName: ctx.admin.fullName,
        isDemo: false,
        jti: ctx.sessionId,
        tokenHash: ctx.sessionId,
        auditIp: origin.ip,
        auditUserAgent: origin.userAgentShort,
      };
      if (ctx.state === 'active') installAutoJournal(rule, req, res);
      next();
    } catch (err) {
      if (err instanceof AdminCryptoUnavailableError) {
        fail(res, 503, err.code, err.message);
        return;
      }
      next(err);
    }
  }) as unknown as AdminGuardMiddleware;

  const legacyRule: GuardRule = {
    kind: 'admin',
    reason: rule.reason || `administration : ${rule.perm}${rule.confirm ? ` + code (${rule.confirm})` : ''}`,
    readOnly: 'not-applicable',
  };
  mw.__guardRule = Object.freeze(legacyRule);
  mw.__adminGuardRule = Object.freeze({ ...rule });
  Object.defineProperty(mw, 'name', { value: `adminGuard_${rule.access}` });
  return mw;
}

export function getAdminGuardRule(fn: unknown): AdminGuardRule | undefined {
  return (fn as Partial<AdminGuardMiddleware> | null)?.__adminGuardRule;
}

/** Auteur à inscrire dans le journal d'un restaurant pour une action de l'administration. */
/** L'administrateur nommé figure dans admin_audit_log ; le restaurant voit l'action sans son nom. */
export function adminActorForTenantAudit(): Record<string, unknown> {
  return { source: 'admin', actor: 'Support MyRestoGest' };
}

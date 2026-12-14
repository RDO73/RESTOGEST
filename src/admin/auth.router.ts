import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { config } from '../config/env.js';
import { adminPool, ensureDatabaseReady } from '../db/pool.js';
import { redactAuditValue } from '../audit/redact.js';
import {
  adminPasswordProblem,
  clearAdminCookies,
  confirmedFactorCount,
  countAdmins,
  createAdminSession,
  emailHash,
  findAdminByEmail,
  hashAdminPassword,
  recentIpFailures,
  recordAttempt,
  revokeAdminSession,
  revokeAllAdminSessions,
  rotateAdminSession,
  setAdminCookies,
  verifyAdminPassword,
} from './accounts.js';
import { writeAdminAudit } from './audit.js';
import { ADMIN_LIMITS, adminCookieNames } from './config.js';
import { AdminCryptoUnavailableError, adminCryptoReady, timingSafeEqualText } from './crypto.js';
import { requestOrigin, type RequestOrigin } from './device.js';
import { adminGuard } from './guard.js';
import { isLockedOut, registerFailure } from './lockout.js';
import { completeAdminPasswordReset, requestAdminPasswordReset } from './password-reset.js';
import { sendAdminAlert, type AdminAlertContext } from './mailer.js';
import {
  FactorLimitError,
  confirmFactor,
  consumeRecoveryCode,
  listFactors,
  regenerateRecoveryCodes,
  remainingRecoveryCodes,
  startFactor,
  verifyAdminTotp,
} from './mfa.js';

/**
 * Super-Admin lot 1 — connexion, double authentification et sécurité du compte administrateur.
 * Monté sur /api/admin ; servi uniquement sur le domaine d'administration (adminGuard).
 * Le jeton de session n'est JAMAIS renvoyé dans le corps des réponses : cookie HttpOnly uniquement.
 */
export const adminAuthRouter = Router();

function fail(res: Response, status: number, code: string, message: string, extra: Record<string, unknown> = {}): void {
  res.status(status).json({ success: false, code, error: { code, message }, ...extra });
}

function alertCtx(admin: { id: string; fullName: string }, origin: RequestOrigin, extra: Partial<AdminAlertContext> = {}): AdminAlertContext {
  return {
    adminUserId: admin.id,
    fullName: admin.fullName,
    device: origin.deviceLabel,
    ipPrefix: origin.ipPrefix,
    country: origin.country,
    city: origin.city,
    ...extra,
  };
}

function invalidCredentials(res: Response): void {
  res.status(401).json({
    success: false,
    code: 'INVALID_CREDENTIALS',
    error: { code: 'INVALID_ADMIN_CREDENTIALS', message: 'Identifiants invalides.' },
    fields: [{ field: 'password', message: 'E-mail ou mot de passe incorrect.' }],
  });
}

function lockedResponse(res: Response): void {
  fail(res, 423, 'ADMIN_ACCOUNT_LOCKED', 'Trop d’échecs : connexion bloquée pendant 15 minutes.');
}

function legacyMatches(email: string, password: string): boolean {
  const legacy = config.legacySuperAdmin;
  if (!legacy.email || !legacy.password) return false;
  // les deux comparaisons sont toujours faites (temps constant)
  const e = timingSafeEqualText(email, legacy.email);
  const p = timingSafeEqualText(password, legacy.password);
  return e && p;
}

const loginSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(200),
});

// ---------------------------------------------------------------------------------------------
// Étape 1 : e-mail et mot de passe
// ---------------------------------------------------------------------------------------------
adminAuthRouter.post(
  '/auth/login',
  adminGuard({ access: 'public', reason: 'connexion administrateur, étape 1 (compteurs d’échecs en base)' }),
  async (req, res, next) => {
    try {
      await ensureDatabaseReady();
      const parsed = loginSchema.parse(req.body);
      const email = parsed.email.toLowerCase();
      const origin = requestOrigin(req);

      // Sans clé de chiffrement TOTP, aucune connexion : jamais de mode sans double authentification.
      if (!adminCryptoReady()) throw new AdminCryptoUnavailableError();
      if ((await recentIpFailures(origin.ip)) >= ADMIN_LIMITS.ipMaxFailures) {
        fail(res, 429, 'TOO_MANY_ATTEMPTS', 'Trop de tentatives depuis cette adresse. Réessayez dans 15 minutes.');
        return;
      }
      const eh = await emailHash(email);

      // Création unique du compte (Q1) : uniquement tant qu'aucun compte administrateur n'existe.
      if ((await countAdmins()) === 0) {
        if (legacyMatches(email, parsed.password)) {
          const legacy = config.legacySuperAdmin;
          const passwordHash = await hashAdminPassword(parsed.password);
          const ins = await adminPool.query(
            `INSERT INTO public.admin_users (email, full_name, password_hash, role, created_via)
             SELECT $1, $2, $3, 'owner', 'bootstrap'
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_users)
             RETURNING id, email, full_name`,
            [email, legacy.fullName, passwordHash]
          );
          const created = ins.rows[0];
          if (created) {
            const admin = { id: created.id, email: created.email, fullName: created.full_name };
            await recordAttempt({ kind: 'password', success: true, adminUserId: admin.id, emailHash: eh, ip: origin.ip });
            const { token, sessionId } = await createAdminSession(admin.id, 'enroll', origin);
            await writeAdminAudit({
              adminUserId: admin.id,
              sessionId,
              action: 'admin.account.bootstrap',
              targetType: 'admin_user',
              targetId: admin.id,
              details: { via: 'ancien identifiant (création unique)', role: 'owner' },
              ip: origin.ip,
              userAgentShort: origin.userAgentShort,
            });
            await sendAdminAlert('account_created', admin.email, alertCtx(admin, origin));
            setAdminCookies(res, token);
            res.json({ success: true, data: { state: 'enroll', user: { email: admin.email, fullName: admin.fullName, role: 'owner' } } });
            return;
          }
        }
        await registerFailure('password', { admin: null, emailHash: eh, origin });
        invalidCredentials(res);
        return;
      }

      const row = await findAdminByEmail(email);
      const admin = row ? { id: row.id, email: row.email, fullName: row.full_name, lockedUntil: row.locked_until ? new Date(row.locked_until) : null } : null;
      if (await isLockedOut(admin, eh)) {
        lockedResponse(res);
        return;
      }
      const ok = await verifyAdminPassword(row?.password_hash ?? null, parsed.password);
      if (!ok || !row || row.is_active !== true) {
        await registerFailure('password', { admin, emailHash: eh, origin });
        // Ancien identifiant après la création du compte : refus et alerte (Q1).
        if (legacyMatches(email, parsed.password)) {
          await writeAdminAudit({
            adminUserId: admin?.id || null,
            action: 'admin.legacy_login.refused',
            success: false,
            details: { reason: 'un compte administrateur nominatif existe' },
            ip: origin.ip,
            userAgentShort: origin.userAgentShort,
          });
          const owners = await adminPool.query(`SELECT id, email, full_name FROM public.admin_users WHERE role = 'owner' AND is_active`);
          for (const o of owners.rows) {
            await sendAdminAlert('legacy_login_refused', o.email, alertCtx({ id: o.id, fullName: o.full_name }, origin));
          }
        }
        invalidCredentials(res);
        return;
      }

      await recordAttempt({ kind: 'password', success: true, adminUserId: row.id, emailHash: eh, ip: origin.ip });
      const factors = await confirmedFactorCount(row.id);
      const state = factors === 0 || row.mfa_reset_required ? 'enroll' : 'pending_mfa';
      const { token, sessionId } = await createAdminSession(row.id, state, origin);
      await writeAdminAudit({
        adminUserId: row.id,
        sessionId,
        action: 'admin.login.password_ok',
        details: { next: state },
        ip: origin.ip,
        userAgentShort: origin.userAgentShort,
      });
      setAdminCookies(res, token);
      res.json({ success: true, data: { state } });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// Mot de passe oublié : lien par e-mail (30 min, usage unique) + code TOTP ou code de secours
// ---------------------------------------------------------------------------------------------
const forgotSchema = z.object({ email: z.string().trim().email().max(255) });
const FORGOT_MESSAGE =
  'Si cette adresse correspond à un compte administrateur, un lien valable 30 minutes vient d’y être envoyé. Il vous faudra aussi un code de votre application d’authentification ou un code de secours.';

adminAuthRouter.post(
  '/auth/password/forgot',
  adminGuard({ access: 'public', reason: 'mot de passe oublié : même réponse que l’adresse existe ou non' }),
  async (req, res, next) => {
    const started = Date.now();
    try {
      await ensureDatabaseReady();
      const parsed = forgotSchema.safeParse(req.body);
      if (!parsed.success) {
        fail(res, 400, 'VALIDATION_ERROR', 'Adresse e-mail invalide.', { fields: [{ field: 'email', message: 'Adresse e-mail invalide.' }] });
        return;
      }
      await requestAdminPasswordReset(parsed.data.email, requestOrigin(req));
      // Même durée minimale de réponse que l'adresse existe ou non (pas de déduction par le temps).
      const wait = ADMIN_LIMITS.resetMinResponseMs - (Date.now() - started);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      res.json({ success: true, message: FORGOT_MESSAGE });
    } catch (err) {
      next(err);
    }
  }
);

const resetSchema = z.object({
  token: z.string().trim().min(20).max(200),
  code: z.string().trim().min(6).max(20),
  newPassword: z.string().min(1).max(200),
});

adminAuthRouter.post(
  '/auth/password/reset',
  adminGuard({ access: 'public', reason: 'mot de passe oublié : lien + code TOTP ou code de secours (jamais le lien seul)' }),
  async (req, res, next) => {
    try {
      await ensureDatabaseReady();
      if (!adminCryptoReady()) throw new AdminCryptoUnavailableError();
      const parsed = resetSchema.safeParse(req.body);
      if (!parsed.success) {
        fail(res, 400, 'VALIDATION_ERROR', 'Lien, code ou mot de passe manquant.');
        return;
      }
      const out = await completeAdminPasswordReset(parsed.data, requestOrigin(req));
      if (!out.ok) {
        fail(res, out.status, out.code, out.message, {
          ...(out.extra || {}),
          ...(out.field ? { fields: [{ field: out.field, message: out.message }] } : {}),
        });
        return;
      }
      clearAdminCookies(res);
      res.json({
        success: true,
        message: 'Mot de passe modifié. Toutes vos sessions ont été fermées : reconnectez-vous avec le nouveau mot de passe.',
        data: { sessionsClosed: out.revokedSessions },
      });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// Étape 2 : code TOTP ou code de secours (5 essais par défi)
// ---------------------------------------------------------------------------------------------
const codeSchema = z.object({ code: z.string().trim().min(6).max(20) });

async function countChallengeFailure(req: Request, res: Response): Promise<boolean> {
  const ctx = req.admin!.session;
  const r = await adminPool.query(
    `UPDATE public.admin_sessions SET mfa_attempts = mfa_attempts + 1 WHERE id = $1 RETURNING mfa_attempts`,
    [ctx.sessionId]
  );
  const attempts = Number(r.rows[0]?.mfa_attempts || ADMIN_LIMITS.challengeMaxAttempts);
  if (attempts >= ADMIN_LIMITS.challengeMaxAttempts) {
    await revokeAdminSession(ctx.sessionId, 'mfa_attempts');
    clearAdminCookies(res);
    fail(res, 401, 'ADMIN_CHALLENGE_EXPIRED', 'Trop de codes incorrects : reconnectez-vous avec votre mot de passe.');
    return true;
  }
  fail(res, 401, 'ADMIN_MFA_INVALID', 'Code incorrect ou déjà utilisé.', {
    remainingAttempts: ADMIN_LIMITS.challengeMaxAttempts - attempts,
    fields: [{ field: 'code', message: 'Code incorrect ou déjà utilisé.' }],
  });
  return true;
}

adminAuthRouter.post(
  '/auth/mfa',
  adminGuard({ access: 'pending', reason: 'connexion administrateur, étape 2 : code de double authentification' }),
  async (req, res, next) => {
    try {
      const { code } = codeSchema.parse(req.body);
      const ctx = req.admin!.session;
      const origin = req.admin!.origin;
      const admin = { id: ctx.admin.id, email: ctx.admin.email, fullName: ctx.admin.fullName };
      const match = await verifyAdminTotp(admin.id, code);
      const remaining = match ? null : await consumeRecoveryCode(admin.id, code);
      if (!match && remaining === null) {
        await registerFailure('mfa', { admin, emailHash: null, origin, sessionId: ctx.sessionId });
        await countChallengeFailure(req, res);
        return;
      }
      await recordAttempt({ kind: 'mfa', success: true, adminUserId: admin.id, ip: origin.ip });
      const token = await rotateAdminSession(ctx.sessionId, 'active');
      await adminPool.query(`UPDATE public.admin_users SET last_login_at = NOW() WHERE id = $1 RETURNING id`, [admin.id]);
      await writeAdminAudit({
        adminUserId: admin.id,
        sessionId: ctx.sessionId,
        action: 'admin.login.success',
        details: { method: match ? 'totp' : 'recovery_code', device: match?.label || null, ipPrefix: origin.ipPrefix, country: origin.country },
        ip: origin.ip,
        userAgentShort: origin.userAgentShort,
      });
      if (remaining !== null) {
        await writeAdminAudit({
          adminUserId: admin.id,
          sessionId: ctx.sessionId,
          action: 'admin.recovery_code.used',
          details: { remaining, purpose: 'connexion' },
          ip: origin.ip,
          userAgentShort: origin.userAgentShort,
        });
        await sendAdminAlert('recovery_code_used', admin.email, alertCtx(admin, origin, { remainingCodes: remaining }));
      }
      await sendAdminAlert('login_success', admin.email, alertCtx(admin, origin));
      setAdminCookies(res, token);
      res.json({ success: true, data: { state: 'active', remainingRecoveryCodes: remaining } });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// Premier enrôlement obligatoire (compte sans appareil, ou après la procédure d'urgence)
// ---------------------------------------------------------------------------------------------
const labelSchema = z.object({ label: z.string().trim().min(1).max(60).optional() });

adminAuthRouter.post(
  '/auth/enroll/start',
  adminGuard({ access: 'enroll', reason: 'premier enrôlement : QR code affiché une seule fois' }),
  async (req, res, next) => {
    try {
      const { label } = labelSchema.parse(req.body || {});
      const ctx = req.admin!.session;
      const pending = await startFactor(ctx.admin.id, ctx.admin.email, label || 'Téléphone');
      res.json({ success: true, data: pending });
    } catch (err) {
      if (err instanceof FactorLimitError) {
        fail(res, err.statusCode, err.code, err.message);
        return;
      }
      next(err);
    }
  }
);

const confirmFactorSchema = z.object({ factorId: z.string().uuid(), code: z.string().trim().min(6).max(10) });

adminAuthRouter.post(
  '/auth/enroll/confirm',
  adminGuard({ access: 'enroll', reason: 'premier enrôlement : code de confirmation, puis 10 codes de secours' }),
  async (req, res, next) => {
    try {
      const { factorId, code } = confirmFactorSchema.parse(req.body);
      const ctx = req.admin!.session;
      const origin = req.admin!.origin;
      const admin = { id: ctx.admin.id, email: ctx.admin.email, fullName: ctx.admin.fullName };
      const confirmed = await confirmFactor(admin.id, factorId, code);
      if (!confirmed) {
        await registerFailure('mfa', { admin, emailHash: null, origin, sessionId: ctx.sessionId });
        await countChallengeFailure(req, res);
        return;
      }
      const codes = await regenerateRecoveryCodes(admin.id);
      await adminPool.query(
        `UPDATE public.admin_users SET mfa_reset_required = FALSE, last_login_at = NOW() WHERE id = $1 RETURNING id`,
        [admin.id]
      );
      await recordAttempt({ kind: 'mfa', success: true, adminUserId: admin.id, ip: origin.ip });
      const token = await rotateAdminSession(ctx.sessionId, 'active');
      await writeAdminAudit({
        adminUserId: admin.id,
        sessionId: ctx.sessionId,
        action: 'admin.mfa.enrolled',
        targetType: 'admin_mfa_factor',
        targetId: factorId,
        details: { label: confirmed.label, recoveryCodes: codes.length },
        ip: origin.ip,
        userAgentShort: origin.userAgentShort,
      });
      await sendAdminAlert('factor_added', admin.email, alertCtx(admin, origin, { factorLabel: confirmed.label }));
      setAdminCookies(res, token);
      // Codes affichés UNE seule fois : ils ne sont stockés qu'en empreinte.
      res.json({ success: true, data: { state: 'active', recoveryCodes: codes } });
    } catch (err) {
      next(err);
    }
  }
);

adminAuthRouter.get(
  '/auth/me',
  adminGuard({ access: 'any', reason: 'état de la session (défi, enrôlement ou session complète)' }),
  (req, res) => {
    const ctx = req.admin!.session;
    res.json({
      success: true,
      data: {
        state: ctx.state,
        user: { id: ctx.admin.id, email: ctx.admin.email, fullName: ctx.admin.fullName, role: ctx.admin.role },
        session: { createdAt: ctx.createdAt, expiresAt: ctx.expiresAt, idleMinutes: ADMIN_LIMITS.idleMs / 60000 },
      },
    });
  }
);

adminAuthRouter.post(
  '/auth/logout',
  adminGuard({ access: 'any', reason: 'déconnexion (toujours permise)' }),
  async (req, res, next) => {
    try {
      const ctx = req.admin!.session;
      req.admin!.skipAutoJournal = true; // une seule ligne : admin.logout ci-dessous
      await revokeAdminSession(ctx.sessionId, 'logout');
      await writeAdminAudit({
        adminUserId: ctx.admin.id,
        sessionId: ctx.sessionId,
        action: 'admin.logout',
        ip: req.admin!.origin.ip,
        userAgentShort: req.admin!.origin.userAgentShort,
      });
      clearAdminCookies(res);
      res.json({ success: true, message: 'Session fermée.' });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// Sécurité du compte : appareils, codes de secours, sessions, mot de passe
// ---------------------------------------------------------------------------------------------
adminAuthRouter.get('/security/overview', adminGuard({ access: 'session', perm: 'security:self' }), async (req, res, next) => {
  try {
    const ctx = req.admin!.session;
    const pwd = await adminPool.query(`SELECT password_changed_at, last_login_at FROM public.admin_users WHERE id = $1`, [ctx.admin.id]);
    res.json({
      success: true,
      data: {
        user: { email: ctx.admin.email, fullName: ctx.admin.fullName, role: ctx.admin.role },
        factors: await listFactors(ctx.admin.id),
        maxFactors: ADMIN_LIMITS.maxFactors,
        remainingRecoveryCodes: await remainingRecoveryCodes(ctx.admin.id),
        passwordChangedAt: pwd.rows[0]?.password_changed_at || null,
        lastLoginAt: pwd.rows[0]?.last_login_at || null,
      },
    });
  } catch (err) {
    next(err);
  }
});

adminAuthRouter.post(
  '/security/factors',
  adminGuard({ access: 'session', perm: 'security:self', confirm: 'action', allowRecoveryCode: true, action: 'admin.mfa.factor_start' }),
  async (req, res, next) => {
    try {
      const { label } = labelSchema.parse(req.body || {});
      const ctx = req.admin!.session;
      req.admin!.skipAutoJournal = true;
      const pending = await startFactor(ctx.admin.id, ctx.admin.email, label || 'Téléphone');
      await writeAdminAudit({
        adminUserId: ctx.admin.id,
        sessionId: ctx.sessionId,
        action: 'admin.mfa.factor_start',
        targetType: 'admin_mfa_factor',
        targetId: pending.factorId,
        stepUp: req.admin!.stepUp,
        details: { label: pending.label },
        ip: req.admin!.origin.ip,
        userAgentShort: req.admin!.origin.userAgentShort,
      });
      res.json({ success: true, data: pending });
    } catch (err) {
      if (err instanceof FactorLimitError) {
        fail(res, err.statusCode, err.code, err.message);
        return;
      }
      next(err);
    }
  }
);

adminAuthRouter.post(
  '/security/factors/:factorId/confirm',
  adminGuard({ access: 'session', perm: 'security:self', action: 'admin.mfa.factor_added', targetType: 'admin_mfa_factor', targetParam: 'factorId' }),
  async (req, res, next) => {
    try {
      const factorId = z.string().uuid().parse(req.params.factorId);
      const { code } = codeSchema.parse(req.body);
      const ctx = req.admin!.session;
      const origin = req.admin!.origin;
      const admin = { id: ctx.admin.id, email: ctx.admin.email, fullName: ctx.admin.fullName };
      const confirmed = await confirmFactor(admin.id, factorId, code);
      if (!confirmed) {
        await registerFailure('mfa', { admin, emailHash: null, origin, sessionId: ctx.sessionId });
        fail(res, 400, 'ADMIN_MFA_INVALID', 'Code incorrect : vérifiez l’heure du téléphone et réessayez.', {
          fields: [{ field: 'code', message: 'Code incorrect.' }],
        });
        return;
      }
      await sendAdminAlert('factor_added', admin.email, alertCtx(admin, origin, { factorLabel: confirmed.label }));
      res.json({ success: true, data: { label: confirmed.label } });
    } catch (err) {
      if (err instanceof FactorLimitError) {
        fail(res, err.statusCode, err.code, err.message);
        return;
      }
      next(err);
    }
  }
);

adminAuthRouter.delete(
  '/security/factors/:factorId',
  adminGuard({ access: 'session', perm: 'security:self', confirm: 'action', action: 'admin.mfa.factor_removed', targetType: 'admin_mfa_factor', targetParam: 'factorId' }),
  async (req, res, next) => {
    try {
      const factorId = z.string().uuid().parse(req.params.factorId);
      const ctx = req.admin!.session;
      const origin = req.admin!.origin;
      const factors = await listFactors(ctx.admin.id);
      const target = factors.find((f) => f.id === factorId);
      if (!target) {
        fail(res, 404, 'ADMIN_FACTOR_NOT_FOUND', 'Appareil introuvable.');
        return;
      }
      if (factors.length <= 1) {
        fail(res, 409, 'ADMIN_LAST_FACTOR', 'Impossible de retirer le dernier appareil : ajoutez-en un autre d’abord.');
        return;
      }
      await adminPool.query(
        `UPDATE public.admin_mfa_factors SET revoked_at = NOW() WHERE id = $1 AND admin_user_id = $2 AND revoked_at IS NULL RETURNING id`,
        [factorId, ctx.admin.id]
      );
      await sendAdminAlert('factor_removed', ctx.admin.email, alertCtx({ id: ctx.admin.id, fullName: ctx.admin.fullName }, origin, { factorLabel: target.label }));
      res.json({ success: true, data: { removed: factorId } });
    } catch (err) {
      next(err);
    }
  }
);

adminAuthRouter.post(
  '/security/recovery-codes',
  adminGuard({ access: 'session', perm: 'security:self', confirm: 'action', action: 'admin.recovery_codes.regenerated' }),
  async (req, res, next) => {
    try {
      const ctx = req.admin!.session;
      const codes = await regenerateRecoveryCodes(ctx.admin.id);
      await sendAdminAlert('recovery_codes_regenerated', ctx.admin.email, alertCtx({ id: ctx.admin.id, fullName: ctx.admin.fullName }, req.admin!.origin));
      res.json({ success: true, data: { recoveryCodes: codes } });
    } catch (err) {
      next(err);
    }
  }
);

adminAuthRouter.get('/security/sessions', adminGuard({ access: 'session', perm: 'security:self' }), async (req, res, next) => {
  try {
    const ctx = req.admin!.session;
    const r = await adminPool.query(
      `SELECT id, state, device_label, ip_prefix, country, city, created_at, last_seen_at, expires_at
         FROM public.admin_sessions
        WHERE admin_user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
        ORDER BY last_seen_at DESC
        LIMIT 50`,
      [ctx.admin.id]
    );
    const now = Date.now();
    const sessions = r.rows
      .filter((s) => s.state !== 'active' || now - new Date(s.last_seen_at).getTime() <= ADMIN_LIMITS.idleMs)
      .map((s) => ({
        id: s.id,
        state: s.state,
        device: s.device_label,
        ipPrefix: s.ip_prefix,
        country: s.country,
        city: s.city,
        createdAt: s.created_at,
        lastSeenAt: s.last_seen_at,
        expiresAt: s.expires_at,
        current: s.id === ctx.sessionId,
      }));
    res.json({ success: true, data: sessions });
  } catch (err) {
    next(err);
  }
});

adminAuthRouter.post(
  '/security/sessions/:sessionId/revoke',
  adminGuard({ access: 'session', perm: 'security:self', action: 'admin.session.revoked', targetType: 'admin_session', targetParam: 'sessionId' }),
  async (req, res, next) => {
    try {
      const sessionId = z.string().uuid().parse(req.params.sessionId);
      const ctx = req.admin!.session;
      const r = await adminPool.query(
        `UPDATE public.admin_sessions SET revoked_at = NOW(), revoked_reason = 'revoked_by_admin'
          WHERE id = $1 AND admin_user_id = $2 AND revoked_at IS NULL RETURNING id`,
        [sessionId, ctx.admin.id]
      );
      if (r.rows.length === 0) {
        fail(res, 404, 'ADMIN_SESSION_NOT_FOUND', 'Session introuvable ou déjà fermée.');
        return;
      }
      if (sessionId === ctx.sessionId) clearAdminCookies(res);
      res.json({ success: true, data: { revoked: sessionId, current: sessionId === ctx.sessionId } });
    } catch (err) {
      next(err);
    }
  }
);

adminAuthRouter.post(
  '/security/sessions/revoke-all',
  adminGuard({ access: 'session', perm: 'security:self', confirm: 'action', action: 'admin.sessions.revoked_all' }),
  async (req, res, next) => {
    try {
      const ctx = req.admin!.session;
      const count = await revokeAllAdminSessions(ctx.admin.id, 'revoke_all', ctx.sessionId);
      await sendAdminAlert('sessions_revoked_all', ctx.admin.email, alertCtx({ id: ctx.admin.id, fullName: ctx.admin.fullName }, req.admin!.origin));
      res.json({ success: true, data: { revoked: count } });
    } catch (err) {
      next(err);
    }
  }
);

const passwordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(1).max(200),
});

adminAuthRouter.post(
  '/security/password',
  adminGuard({ access: 'session', perm: 'security:self', confirm: 'action', action: 'admin.password.changed' }),
  async (req, res, next) => {
    try {
      const parsed = passwordSchema.parse(req.body);
      const ctx = req.admin!.session;
      const origin = req.admin!.origin;
      const admin = { id: ctx.admin.id, email: ctx.admin.email, fullName: ctx.admin.fullName };
      const row = await findAdminByEmail(ctx.admin.email);
      if (!row || !(await verifyAdminPassword(row.password_hash, parsed.currentPassword))) {
        await registerFailure('password', { admin, emailHash: null, origin, sessionId: ctx.sessionId });
        fail(res, 400, 'ADMIN_PASSWORD_INVALID', 'Mot de passe actuel incorrect.', {
          fields: [{ field: 'currentPassword', message: 'Mot de passe actuel incorrect.' }],
        });
        return;
      }
      const problem = adminPasswordProblem(parsed.newPassword, ctx.admin.email);
      if (problem || parsed.newPassword === parsed.currentPassword) {
        const message = problem || 'Le nouveau mot de passe doit être différent de l’actuel.';
        fail(res, 400, 'ADMIN_PASSWORD_WEAK', message, { fields: [{ field: 'newPassword', message }] });
        return;
      }
      const hash = await hashAdminPassword(parsed.newPassword);
      await adminPool.query(
        `UPDATE public.admin_users SET password_hash = $2, password_changed_at = NOW() WHERE id = $1 RETURNING id`,
        [admin.id, hash]
      );
      const revoked = await revokeAllAdminSessions(admin.id, 'password_changed', ctx.sessionId);
      await sendAdminAlert('password_changed', admin.email, alertCtx(admin, origin));
      res.json({ success: true, data: { otherSessionsRevoked: revoked } });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// Journal administrateur (lecture)
// ---------------------------------------------------------------------------------------------
adminAuthRouter.get('/journal', adminGuard({ access: 'session', perm: 'journal:read' }), async (req, res, next) => {
  try {
    const limitRaw = Number(req.query.limit || 100);
    const limit = Number.isFinite(limitRaw) ? Math.max(10, Math.min(300, Math.floor(limitRaw))) : 100;
    const action = typeof req.query.action === 'string' && req.query.action.trim() ? req.query.action.trim().slice(0, 100) : null;
    const r = await adminPool.query(
      `SELECT l.id, l.created_at, l.action, l.target_type, l.target_id, l.company_id, l.success, l.step_up,
              l.details, l.user_agent_short, u.email AS admin_email, u.full_name AS admin_name, c.name AS company_name
         FROM public.admin_audit_log l
         LEFT JOIN public.admin_users u ON u.id = l.admin_user_id
         LEFT JOIN public.companies c ON c.id = l.company_id
        WHERE ($2::text IS NULL OR l.action ILIKE '%' || $2::text || '%')
        ORDER BY l.created_at DESC
        LIMIT $1`,
      [limit, action]
    );
    res.json({ success: true, data: r.rows.map((row) => ({ ...row, details: redactAuditValue(row.details) })) });
  } catch (err) {
    next(err);
  }
});

/** Nom du cookie de session (exposé pour les tests et le client). */
export function adminSessionCookieName(): string {
  return adminCookieNames().session;
}

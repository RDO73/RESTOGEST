import { adminPool } from '../db/pool.js';
import {
  adminPasswordProblem,
  confirmedFactorCount,
  emailHash,
  findAdminByEmail,
  hashAdminPassword,
  recordAttempt,
  revokeAllAdminSessions,
  verifyAdminPassword,
} from './accounts.js';
import { writeAdminAudit } from './audit.js';
import { ADMIN_LIMITS, adminPasswordResetUrl } from './config.js';
import { generateSessionSecret, hashSessionSecret } from './crypto.js';
import type { RequestOrigin } from './device.js';
import { isLockedOut, registerFailure } from './lockout.js';
import { sendAdminAlert, type AdminAlertContext } from './mailer.js';
import { consumeRecoveryCode, verifyAdminTotp } from './mfa.js';

/**
 * « Mot de passe oublié » de l'administration (Super-Admin lot 1, demande du 14/12/2026).
 *
 * - Lien à usage unique, valable 30 min, envoyé par e-mail ; seule son empreinte est stockée.
 * - Le lien seul ne suffit JAMAIS : il faut aussi un code TOTP valide ou un code de secours.
 * - La double authentification n'est jamais réinitialisée par ce moyen (procédure d'urgence à part).
 * - Toutes les sessions administrateur sont fermées après le changement ; alerte e-mail et journal.
 * - La réponse à la demande est identique que l'adresse existe ou non (contenu et durée).
 * - Totalement séparé du « mot de passe oublié » des restaurants : autres tables, autre route,
 *   autre domaine. Un compte restaurant de même adresse n'est jamais lu ni modifié ici.
 */

function ctxFor(admin: { id: string; full_name: string }, origin: RequestOrigin, extra: Partial<AdminAlertContext> = {}): AdminAlertContext {
  return {
    adminUserId: admin.id,
    fullName: admin.full_name,
    device: origin.deviceLabel,
    ipPrefix: origin.ipPrefix,
    country: origin.country,
    city: origin.city,
    ...extra,
  };
}

async function countSince(sql: string, params: unknown[]): Promise<number> {
  const r = await adminPool.query(sql, params);
  return Number(r.rows[0]?.n || 0);
}

/** Demande de lien. Ne renvoie rien d'observable : l'appelant répond toujours la même chose. */
export async function requestAdminPasswordReset(rawEmail: string, origin: RequestOrigin): Promise<void> {
  const email = rawEmail.trim().toLowerCase();
  const eh = await emailHash(email);
  const hourSecs = 3600;

  if (origin.ip) {
    const perIp = await countSince(
      `SELECT COUNT(*)::INT AS n FROM public.admin_login_attempts
        WHERE kind = 'reset_request' AND ip_hash = public.app_ip_hash($1)
          AND created_at > NOW() - make_interval(secs => $2::double precision)`,
      [origin.ip, hourSecs]
    );
    if (perIp >= ADMIN_LIMITS.resetPerIpPerHour) {
      await writeAdminAudit({
        adminUserId: null,
        action: 'admin.password.reset_throttled',
        success: false,
        details: { scope: 'ip', ipPrefix: origin.ipPrefix },
        ip: origin.ip,
        userAgentShort: origin.userAgentShort,
      });
      return;
    }
  }

  const row = await findAdminByEmail(email);
  await recordAttempt({ kind: 'reset_request', success: true, adminUserId: row?.id || null, emailHash: eh, ip: origin.ip });

  if (!row || row.is_active !== true) {
    await writeAdminAudit({
      adminUserId: null,
      action: 'admin.password.reset_requested',
      success: false,
      details: { reason: 'adresse inconnue ou compte inactif', ipPrefix: origin.ipPrefix },
      ip: origin.ip,
      userAgentShort: origin.userAgentShort,
    });
    return;
  }

  const perAccount = await countSince(
    `SELECT COUNT(*)::INT AS n FROM public.admin_password_resets
      WHERE admin_user_id = $1 AND created_at > NOW() - make_interval(secs => $2::double precision)`,
    [row.id, hourSecs]
  );
  if (perAccount >= ADMIN_LIMITS.resetPerAccountPerHour) {
    await writeAdminAudit({
      adminUserId: row.id,
      action: 'admin.password.reset_throttled',
      success: false,
      targetType: 'admin_user',
      targetId: row.id,
      details: { scope: 'compte', ipPrefix: origin.ipPrefix },
      ip: origin.ip,
      userAgentShort: origin.userAgentShort,
    });
    return;
  }

  // Un seul lien valable à la fois : les précédents sont annulés.
  await adminPool.query(
    `UPDATE public.admin_password_resets SET revoked_at = NOW()
      WHERE admin_user_id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING id`,
    [row.id]
  );
  const token = generateSessionSecret();
  const ins = await adminPool.query(
    `INSERT INTO public.admin_password_resets (admin_user_id, token_hash, ip_hash, expires_at)
     VALUES ($1, $2, public.app_ip_hash($3), NOW() + make_interval(secs => $4::double precision))
     RETURNING id`,
    [row.id, hashSessionSecret(token), origin.ip, ADMIN_LIMITS.resetLinkMs / 1000]
  );
  await writeAdminAudit({
    adminUserId: row.id,
    action: 'admin.password.reset_requested',
    targetType: 'admin_password_reset',
    targetId: ins.rows[0]?.id || null,
    details: { validMinutes: ADMIN_LIMITS.resetLinkMs / 60000, ipPrefix: origin.ipPrefix, country: origin.country },
    ip: origin.ip,
    userAgentShort: origin.userAgentShort,
  });
  await sendAdminAlert(
    'password_reset_link',
    row.email,
    ctxFor(row, origin, { actionUrl: adminPasswordResetUrl(token), validMinutes: ADMIN_LIMITS.resetLinkMs / 60000 })
  );
}

export type ResetOutcome =
  | { ok: true; revokedSessions: number }
  | { ok: false; status: number; code: string; message: string; field?: string; extra?: Record<string, unknown> };

const INVALID_LINK: ResetOutcome = {
  ok: false,
  status: 400,
  code: 'ADMIN_RESET_LINK_INVALID',
  message: 'Lien invalide, expiré ou déjà utilisé. Refaites une demande depuis « Mot de passe oublié ».',
};

/** Fin de la réinitialisation : lien + code TOTP (ou code de secours) + nouveau mot de passe. */
export async function completeAdminPasswordReset(
  input: { token: string; code: string; newPassword: string },
  origin: RequestOrigin
): Promise<ResetOutcome> {
  const r = await adminPool.query(
    `SELECT pr.id AS reset_id, pr.code_attempts, u.id, u.email, u.full_name, u.password_hash, u.is_active,
            u.mfa_reset_required, u.locked_until
       FROM public.admin_password_resets pr
       JOIN public.admin_users u ON u.id = pr.admin_user_id
      WHERE pr.token_hash = $1 AND pr.used_at IS NULL AND pr.revoked_at IS NULL AND pr.expires_at > NOW()
      LIMIT 1`,
    [hashSessionSecret(input.token)]
  );
  const row = r.rows[0];
  if (!row || row.is_active !== true) return INVALID_LINK;

  const lockedUntil = row.locked_until ? new Date(row.locked_until) : null;
  if (await isLockedOut({ id: row.id, lockedUntil }, null)) {
    return { ok: false, status: 423, code: 'ADMIN_ACCOUNT_LOCKED', message: 'Trop d’échecs : compte bloqué pendant 15 minutes.' };
  }
  // Sans appareil confirmé, aucun code ne peut être vérifié : la procédure d'urgence est la seule voie.
  if (row.mfa_reset_required || (await confirmedFactorCount(row.id)) === 0) {
    return {
      ok: false,
      status: 409,
      code: 'ADMIN_RESET_NEEDS_MFA',
      message: 'Ce compte n’a pas de double authentification active : utilisez la procédure d’urgence.',
    };
  }

  // Le mot de passe est contrôlé AVANT le code, pour ne pas consommer un code de secours pour rien.
  const problem = adminPasswordProblem(input.newPassword, row.email);
  if (problem) return { ok: false, status: 400, code: 'ADMIN_PASSWORD_WEAK', message: problem, field: 'newPassword' };
  if (await verifyAdminPassword(row.password_hash, input.newPassword)) {
    return { ok: false, status: 400, code: 'ADMIN_PASSWORD_WEAK', message: 'Choisissez un mot de passe différent de l’actuel.', field: 'newPassword' };
  }

  const admin = { id: row.id as string, email: row.email as string, fullName: row.full_name as string, lockedUntil };
  const match = await verifyAdminTotp(admin.id, input.code);
  const remaining = match ? null : await consumeRecoveryCode(admin.id, input.code);
  if (!match && remaining === null) {
    await registerFailure('mfa', { admin, emailHash: null, origin });
    const upd = await adminPool.query(
      `UPDATE public.admin_password_resets SET code_attempts = code_attempts + 1 WHERE id = $1 RETURNING code_attempts`,
      [row.reset_id]
    );
    const attempts = Number(upd.rows[0]?.code_attempts || ADMIN_LIMITS.resetMaxCodeAttempts);
    await writeAdminAudit({
      adminUserId: admin.id,
      action: 'admin.password.reset_code_invalid',
      success: false,
      targetType: 'admin_password_reset',
      targetId: row.reset_id,
      details: { attempts },
      ip: origin.ip,
      userAgentShort: origin.userAgentShort,
    });
    if (attempts >= ADMIN_LIMITS.resetMaxCodeAttempts) {
      await adminPool.query(`UPDATE public.admin_password_resets SET revoked_at = NOW() WHERE id = $1 RETURNING id`, [row.reset_id]);
      return { ...INVALID_LINK, message: 'Trop de codes incorrects : ce lien est annulé. Refaites une demande.' } as ResetOutcome;
    }
    return {
      ok: false,
      status: 400,
      code: 'ADMIN_MFA_INVALID',
      message: 'Code incorrect ou déjà utilisé.',
      field: 'code',
      extra: { remainingAttempts: ADMIN_LIMITS.resetMaxCodeAttempts - attempts },
    };
  }

  // Usage unique, même en cas de double envoi simultané.
  const used = await adminPool.query(
    `UPDATE public.admin_password_resets SET used_at = NOW()
      WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW() RETURNING id`,
    [row.reset_id]
  );
  if (used.rows.length === 0) return INVALID_LINK;

  const hash = await hashAdminPassword(input.newPassword);
  await adminPool.query(
    `UPDATE public.admin_users SET password_hash = $2, password_changed_at = NOW() WHERE id = $1 RETURNING id`,
    [admin.id, hash]
  );
  await adminPool.query(
    `UPDATE public.admin_password_resets SET revoked_at = NOW()
      WHERE admin_user_id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING id`,
    [admin.id]
  );
  const revokedSessions = await revokeAllAdminSessions(admin.id, 'password_reset', null);
  await recordAttempt({ kind: 'mfa', success: true, adminUserId: admin.id, ip: origin.ip });
  await writeAdminAudit({
    adminUserId: admin.id,
    action: 'admin.password.reset_completed',
    targetType: 'admin_user',
    targetId: admin.id,
    stepUp: 'code',
    details: { method: match ? 'totp' : 'recovery_code', device: match?.label || null, sessionsClosed: revokedSessions, ipPrefix: origin.ipPrefix },
    ip: origin.ip,
    userAgentShort: origin.userAgentShort,
  });
  if (remaining !== null) {
    await writeAdminAudit({
      adminUserId: admin.id,
      action: 'admin.recovery_code.used',
      details: { remaining, purpose: 'mot de passe oublié' },
      ip: origin.ip,
      userAgentShort: origin.userAgentShort,
    });
    await sendAdminAlert('recovery_code_used', admin.email, ctxFor(row, origin, { remainingCodes: remaining }));
  }
  await sendAdminAlert('password_reset_done', admin.email, ctxFor(row, origin));
  return { ok: true, revokedSessions };
}

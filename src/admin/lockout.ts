import { adminPool } from '../db/pool.js';
import { ADMIN_LIMITS } from './config.js';
import { alertSentRecently, recentFailures, recordAttempt, revokeAllAdminSessions } from './accounts.js';
import { writeAdminAuditSafe } from './audit.js';
import type { RequestOrigin } from './device.js';
import { sendAdminAlert } from './mailer.js';

/**
 * Échecs de connexion ou de code (Q3) : alerte par e-mail à 3 échecs en 15 min (au plus une toutes
 * les 15 min), verrouillage de 15 min à 10 échecs, avec un e-mail. Compteurs en base.
 */
export interface FailureSubject {
  admin: { id: string; email: string; fullName: string } | null;
  emailHash: string | null;
  origin: RequestOrigin;
  sessionId?: string | null;
}

export async function registerFailure(kind: 'password' | 'mfa', s: FailureSubject): Promise<number> {
  const key = { adminUserId: s.admin?.id || null, emailHash: s.emailHash };
  await recordAttempt({ kind, success: false, adminUserId: s.admin?.id, emailHash: s.emailHash, ip: s.origin.ip });
  const failures = await recentFailures(key);
  const alertCtx = {
    adminUserId: s.admin?.id || null,
    fullName: s.admin?.fullName || null,
    device: s.origin.deviceLabel,
    ipPrefix: s.origin.ipPrefix,
    country: s.origin.country,
    city: s.origin.city,
    failures,
  };

  if (s.admin && failures >= ADMIN_LIMITS.alertAfterFailures && !(await alertSentRecently('alert_failures', key))) {
    await recordAttempt({ kind: 'alert_failures', success: false, adminUserId: s.admin.id, emailHash: s.emailHash, ip: s.origin.ip });
    await writeAdminAuditSafe({
      adminUserId: s.admin.id,
      sessionId: s.sessionId || null,
      action: 'admin.login.failures_alert',
      success: false,
      details: { failures, kind },
      ip: s.origin.ip,
      userAgentShort: s.origin.userAgentShort,
    });
    await sendAdminAlert('login_failures', s.admin.email, alertCtx);
  }

  if (failures >= ADMIN_LIMITS.lockAfterFailures && !(await alertSentRecently('alert_lock', key))) {
    await recordAttempt({ kind: 'alert_lock', success: false, adminUserId: s.admin?.id, emailHash: s.emailHash, ip: s.origin.ip });
    if (s.admin) {
      await adminPool.query(
        `UPDATE public.admin_users SET locked_until = NOW() + make_interval(secs => $2::double precision)
          WHERE id = $1 RETURNING id`,
        [s.admin.id, ADMIN_LIMITS.lockMs / 1000]
      );
      // Les défis et enrôlements en cours sont annulés ; les sessions complètes sont refusées pendant le verrouillage.
      await adminPool.query(
        `UPDATE public.admin_sessions SET revoked_at = NOW(), revoked_reason = 'locked'
          WHERE admin_user_id = $1 AND revoked_at IS NULL AND state <> 'active' RETURNING id`,
        [s.admin.id]
      );
      await writeAdminAuditSafe({
        adminUserId: s.admin.id,
        sessionId: s.sessionId || null,
        action: 'admin.account.locked',
        success: false,
        details: { failures, minutes: ADMIN_LIMITS.lockMs / 60000 },
        ip: s.origin.ip,
        userAgentShort: s.origin.userAgentShort,
      });
      await sendAdminAlert('account_locked', s.admin.email, { ...alertCtx, lockedMinutes: ADMIN_LIMITS.lockMs / 60000 });
    }
  }
  return failures;
}

/** Verrouillé : date de verrouillage dans le futur, ou 10 échecs en 15 min (y compris pour une adresse inconnue). */
export async function isLockedOut(admin: { id: string; lockedUntil: Date | null } | null, emailHash: string | null): Promise<boolean> {
  if (admin?.lockedUntil && admin.lockedUntil.getTime() > Date.now()) return true;
  const failures = await recentFailures({ adminUserId: admin?.id || null, emailHash });
  return failures >= ADMIN_LIMITS.lockAfterFailures;
}

export { revokeAllAdminSessions };

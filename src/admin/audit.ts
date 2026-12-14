import type { IDbClient } from '../db/pool.js';
import { adminPool } from '../db/pool.js';
import { redactAuditValue } from '../audit/redact.js';

/**
 * Journal administrateur IMMUABLE (admin_audit_log, migration 017). Les clés sensibles sont masquées
 * ici ET par le déclencheur (app_audit_redact). Rien sur le TOTP n'y est jamais écrit : ni secret,
 * ni code, ni code de secours. L'IP n'est transmise qu'à la base, qui n'en garde qu'une empreinte.
 */
export interface AdminAuditEntry {
  adminUserId: string | null;
  sessionId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  companyId?: string | null;
  success?: boolean;
  stepUp?: 'code' | 'window' | null;
  details?: Record<string, unknown>;
  ip?: string | null;
  userAgentShort?: string | null;
}

export async function writeAdminAudit(entry: AdminAuditEntry, db: Pick<IDbClient, 'query'> = adminPool): Promise<void> {
  const details = redactAuditValue(entry.details || {});
  await db.query(
    `INSERT INTO public.admin_audit_log
       (admin_user_id, session_id, action, target_type, target_id, company_id, success, step_up, details, ip_hash, user_agent_short)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, public.app_ip_hash($10), $11)`,
    [
      entry.adminUserId,
      entry.sessionId || null,
      entry.action.slice(0, 100),
      entry.targetType ? entry.targetType.slice(0, 60) : null,
      entry.targetId ? String(entry.targetId).slice(0, 120) : null,
      entry.companyId || null,
      entry.success !== false,
      entry.stepUp || null,
      JSON.stringify(details),
      entry.ip || null,
      entry.userAgentShort ? entry.userAgentShort.slice(0, 120) : null,
    ]
  );
}

/** Variante qui n'interrompt jamais l'appelant (alertes, événements secondaires). */
export async function writeAdminAuditSafe(entry: AdminAuditEntry): Promise<void> {
  try {
    await writeAdminAudit(entry);
  } catch (err) {
    console.error('[ADMIN] Écriture du journal administrateur impossible :', (err as Error)?.message || err);
  }
}

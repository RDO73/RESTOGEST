import type { Request } from 'express';
import { adminPool } from '../../db/pool.js';
import { auditActorOf, setAuditActor } from '../../db/audit-context.js';
import { describeErrorForLog } from '../../db/pg-resilience.js';

/**
 * Lot C : ligne ajoutée à l'historique par la fonction de journal existante public.app_audit_write
 * (même principe que writeCatalogAudit). Ajout seulement : aucune ligne n'est modifiée ni supprimée.
 * Écrite dans sa propre transaction, elle reste même si l'opération demandée a été refusée.
 * Si l'écriture échoue, l'erreur est journalisée côté serveur et la réponse n'est pas bloquée.
 */
export async function writeAppAudit(
  req: Request,
  action: string,
  table: string,
  recordId: string | null,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  companyIdOverride?: string
): Promise<void> {
  const companyId = companyIdOverride || req.auth?.companyId;
  if (!companyId) return;
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    await setAuditActor(client, auditActorOf(req as any));
    await client.query(
      `SELECT public.app_audit_write($1::UUID, $2::TEXT, $3::TEXT, $4::UUID, $5::jsonb, $6::jsonb)`,
      [companyId, action, table, recordId, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`[JOURNAL] ligne d’historique « ${action} » non écrite :`, describeErrorForLog(err));
  } finally {
    client.release();
  }
}

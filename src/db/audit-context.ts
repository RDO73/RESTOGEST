import type { IDbClient } from './pool.js';

/**
 * Étape 2 (L4) — métadonnées du journal alimenté par triggers (public.app_audit_write).
 *
 * Toutes les variables sont posées avec set_config(..., true) : elles ne vivent que le temps de la
 * transaction courante. L'IP n'est jamais stockée : le trigger n'en garde qu'une empreinte SHA-256
 * salée par le secret interne app_security_config.hmac_secret.
 *
 * `app.actor_user_id` désigne l'auteur des écritures faites par le serveur via adminPool
 * (hors contexte de session signé). Le trigger l'ignore lorsque la transaction s'exécute sous
 * restogest_app : une requête applicative ne peut donc pas se faire passer pour un autre compte.
 */
export interface AuditActor {
  userId?: string | null;
  sessionId?: string | null;
  auditIp?: string | null;
  auditUserAgent?: string | null;
}

/** Auteur d'une requête authentifiée (req.auth renseigné par requireAuth). */
export function auditActorOf(req: { auth?: { userId?: string; sessionId?: string; auditIp?: string | null; auditUserAgent?: string | null } }): AuditActor {
  return {
    userId: req.auth?.userId ?? null,
    sessionId: req.auth?.sessionId ?? null,
    auditIp: req.auth?.auditIp ?? null,
    auditUserAgent: req.auth?.auditUserAgent ?? null,
  };
}

function text(value: string | null | undefined, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/** À appeler après BEGIN, sur un client adminPool, avant les écritures auditées. */
export async function setAuditActor(client: Pick<IDbClient, 'query'>, actor: AuditActor | null | undefined): Promise<void> {
  await client.query(
    `SELECT set_config('app.actor_user_id', $1::TEXT, true),
            set_config('app.audit_session_id', $2::TEXT, true),
            set_config('app.audit_ip', $3::TEXT, true),
            set_config('app.audit_ua', $4::TEXT, true)`,
    [
      text(actor?.userId, 36),
      text(actor?.sessionId, 36),
      text(actor?.auditIp, 64),
      text(actor?.auditUserAgent, 120),
    ]
  );
}

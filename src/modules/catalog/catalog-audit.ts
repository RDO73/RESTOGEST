import type { Request } from 'express';
import { adminPool } from '../../db/pool.js';
import { auditActorOf, setAuditActor } from '../../db/audit-context.js';
import { describeErrorForLog } from '../../db/pg-resilience.js';

/**
 * Lot B : traçage du catalogue (catégories, produits, recettes) dans l'historique.
 *
 * Ajout seulement, par la fonction de journal existante public.app_audit_write (comme les écrans
 * Équipe et Compte) : aucune ligne n'est modifiée ni supprimée, la protection du journal reste entière.
 * L'écriture suit l'opération déjà validée ; si elle échoue, l'opération reste faite et l'erreur est
 * journalisée côté serveur.
 */
export async function writeCatalogAudit(
  req: Request,
  action: string,
  table: 'categories' | 'products' | 'recipes',
  recordId: string | null,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null
): Promise<void> {
  const companyId = req.auth?.companyId;
  if (!companyId) return;
  await writeCatalogAuditAs(companyId, auditActorOf(req as any), action, table, recordId, before, after);
}

/** Même écriture, pour une route sans session (menu QR client : aucun utilisateur, acteur vide). */
export async function writeCatalogAuditAs(
  companyId: string,
  actor: ReturnType<typeof auditActorOf> | null,
  action: string,
  table: 'categories' | 'products' | 'recipes',
  recordId: string | null,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null
): Promise<void> {
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    await setAuditActor(client, actor);
    await client.query(
      `SELECT public.app_audit_write($1::UUID, $2::TEXT, $3::TEXT, $4::UUID, $5::jsonb, $6::jsonb)`,
      [companyId, action, table, recordId, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[JOURNAL] ligne d’historique du catalogue non écrite :', describeErrorForLog(err));
  } finally {
    client.release();
  }
}

/** Champs réellement modifiés (avant / après), ou null s'il n'y a aucun changement. */
export function changedFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: string[]
): { before: Record<string, unknown>; after: Record<string, unknown> } | null {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const k of keys) {
    const x = before[k] ?? null;
    const y = after[k] ?? null;
    if (String(x) !== String(y)) {
      b[k] = x;
      a[k] = y;
    }
  }
  return Object.keys(a).length ? { before: b, after: a } : null;
}

/** Vue d'un produit pour l'historique (sans coût). */
export function productSnapshot(p: any): Record<string, unknown> {
  return {
    name: p.name,
    product_type: p.product_type,
    inventory_tracking: p.inventory_tracking,
    unit: p.unit,
    min_stock_alert: p.min_stock_alert != null ? Number(p.min_stock_alert) : null,
    is_active: p.is_active !== false,
  };
}

/**
 * Lot D (D4) : la dernière portion d'une quantité disponible vient d'être vendue : le produit passe
 * tout seul en « Indisponible ». Une ligne d'historique par produit, après la vente (jamais dedans).
 */
export async function auditQuantityExhausted(
  companyId: string,
  actor: ReturnType<typeof auditActorOf> | null,
  products: Array<{ id: string; name: string }>
): Promise<void> {
  for (const p of products) {
    await writeCatalogAuditAs(companyId, actor, 'catalog.product_availability', 'products', p.id,
      { name: p.name, availability: 'En vente' },
      { name: p.name, availability: 'Indisponible (quantité disponible épuisée)', available_quantity: 0 });
  }
}

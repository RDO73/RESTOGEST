/**
 * Lot D (D4) : « Indisponible » et « Quantité disponible ».
 *
 * - « Indisponible » se pose et se retire à la main (propriétaire ou gérant). Jamais de retour automatique.
 * - « Quantité disponible » est facultative (ex. 15 plats préparés ce matin). Aucun compteur n'est
 *   modifié par les ventes : le reste se calcule à partir des lignes de vente (tickets non annulés) et
 *   des commandes QR encore en attente (non refusées, pas encore devenues un ticket), passées depuis
 *   l'heure de la saisie. Retirer une ligne ou annuler un ticket rend donc la quantité tout seul.
 * - Reste à 0 : le produit est indisponible tant que le restaurateur ne change pas le nombre.
 */
import { createHttpError } from '../sales/payment-calc.js';

type Queryable = { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> };

/** Quantité déjà prise depuis la saisie du nombre (expression SQL sur l'alias produit). */
function usedQuantitySql(p: string): string {
  return `(COALESCE((SELECT SUM(si.quantity) FROM public.sale_items si
                    JOIN public.sales s ON s.company_id = si.company_id AND s.id = si.sale_id
                   WHERE si.company_id = ${p}.company_id AND si.product_id = ${p}.id
                     AND si.created_at >= ${p}.available_quantity_set_at
                     AND s.status <> 'cancelled'), 0)
         + COALESCE((SELECT SUM(qi.quantity) FROM public.qr_order_items qi
                    JOIN public.qr_orders qo ON qo.company_id = qi.company_id AND qo.id = qi.qr_order_id
                   WHERE qi.company_id = ${p}.company_id AND qi.product_id = ${p}.id
                     AND qi.created_at >= ${p}.available_quantity_set_at
                     AND qo.linked_sale_id IS NULL
                     AND qo.status NOT IN ('rejected', 'cancelled')), 0))`;
}

/** Reste disponible (NULL quand aucun nombre n'est saisi). */
export function remainingQuantitySql(p = 'p'): string {
  return `(CASE WHEN ${p}.available_quantity IS NULL THEN NULL
               ELSE GREATEST(0, ${p}.available_quantity - ${usedQuantitySql(p)}) END)`;
}

/** Colonnes de disponibilité à ajouter à un SELECT sur public.products. */
export function availabilityColumnsSql(p = 'p'): string {
  return `${p}.is_unavailable AS is_unavailable_manual,
          ${p}.available_quantity,
          ${remainingQuantitySql(p)} AS available_remaining`;
}

export interface AvailabilityRow {
  is_unavailable_manual?: boolean | null;
  available_quantity?: string | number | null;
  available_remaining?: string | number | null;
}

/** Vrai si le produit ne peut pas être vendu : indisponible à la main, ou quantité disponible épuisée. */
export function isProductUnavailable(row: AvailabilityRow): boolean {
  if (row.is_unavailable_manual === true) return true;
  if (row.available_remaining === null || row.available_remaining === undefined) return false;
  return Number(row.available_remaining) <= 0;
}

/** Champs renvoyés aux écrans (caisse, catalogue). */
export function availabilityFields(row: AvailabilityRow) {
  const hasQty = row.available_quantity !== null && row.available_quantity !== undefined;
  return {
    is_unavailable: isProductUnavailable(row),
    is_unavailable_manual: row.is_unavailable_manual === true,
    available_quantity: hasQty ? Number(row.available_quantity) : null,
    available_remaining: hasQty ? Number(row.available_remaining ?? 0) : null,
  };
}

/** Nombre écrit à la française : 15, 2,5. */
export function formatQuantityFr(value: number): string {
  return Number(value).toLocaleString('fr-FR', { maximumFractionDigits: 3 }).replace(/[\u202f\u00a0]/g, ' ');
}

export function unavailableMessage(name: string): string {
  return `« ${name} » est indisponible. Il revient en vente quand le propriétaire ou le gérant clique sur « Remettre en vente ».`;
}

export function quantityExhaustedMessage(name: string): string {
  return `« ${name} » est indisponible : la quantité disponible est épuisée.`;
}

export function quantityTooHighMessage(name: string, remaining: number): string {
  return `Il ne reste que ${formatQuantityFr(remaining)} « ${name} » : réduisez la quantité.`;
}

/**
 * Vérifie, juste avant d'ajouter `addQuantity` d'un produit, qu'il peut être vendu.
 * Avec une quantité disponible, un verrou par produit (durée de la transaction) empêche deux ventes
 * simultanées de dépasser le nombre. Lève 409 PRODUCT_UNAVAILABLE ou PRODUCT_QUANTITY_EXCEEDED.
 * Renvoie le reste APRÈS l'ajout (null sans nombre saisi).
 */
export async function assertProductSellable(
  client: Queryable,
  companyId: string,
  productId: string,
  addQuantity: number
): Promise<number | null> {
  const flags = await client.query(
    `SELECT name, is_unavailable, available_quantity IS NOT NULL AS has_qty
     FROM public.products WHERE id = $1 AND company_id = $2`,
    [productId, companyId]
  );
  const f = flags.rows[0];
  if (!f) return null;
  if (f.is_unavailable === true) throw createHttpError(409, unavailableMessage(f.name), 'PRODUCT_UNAVAILABLE');
  if (!f.has_qty) return null;
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`product-available-qty:${productId}`]);
  const rem = await client.query(
    `SELECT ${remainingQuantitySql('p')} AS remaining FROM public.products p WHERE p.id = $1 AND p.company_id = $2`,
    [productId, companyId]
  );
  const remaining = Number(rem.rows[0]?.remaining ?? 0);
  if (remaining <= 0) throw createHttpError(409, quantityExhaustedMessage(f.name), 'PRODUCT_UNAVAILABLE');
  if (addQuantity > remaining + 1e-9) {
    throw createHttpError(409, quantityTooHighMessage(f.name, remaining), 'PRODUCT_QUANTITY_EXCEEDED');
  }
  return Math.max(0, Math.round((remaining - addQuantity) * 1000) / 1000);
}

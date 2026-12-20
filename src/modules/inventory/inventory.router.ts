import { guard } from '../../auth/guard.js';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth-middleware.js';
import { withTenantContext } from '../../db/tenant-context.js';
import { canSeeCostData, maskCostFields } from '../../auth/permissions.js';
import { adminPool } from '../../db/pool.js';
import { writeAppAudit } from '../shared/app-audit.js';

export const inventoryRouter = Router();

function parsePagination(rawLimit: unknown, rawOffset: unknown, defaultLimit = 100): { limit: number; offset: number } {
  const parsedLimit = Number.parseInt(String(rawLimit ?? ''), 10);
  const parsedOffset = Number.parseInt(String(rawOffset ?? ''), 10);
  return {
    limit: Math.min(200, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : defaultLimit)),
    offset: Math.max(0, Number.isFinite(parsedOffset) ? parsedOffset : 0),
  };
}

inventoryRouter.use(requireAuth);
// Étape 3 (D1) : chaque route déclare sa règle avec guard() (permissions et lecture seule).

// -------------------------------------------------------------
// 0. LOT C : VENTE SI LE STOCK MANQUE (RÉGLAGE DU PROPRIÉTAIRE)
// -------------------------------------------------------------
// Réglage existant en base (companies.allow_negative_stock, « bloquer » par défaut), jusque-là absent
// de l'écran. Propriétaire seul ; chaque changement est ajouté à l'historique (avant / après).
const STOCK_RULE_LABEL = (allow: boolean) => (allow ? 'Autoriser la vente' : 'Bloquer la vente');

inventoryRouter.put('/stock-rule', guard.owner(), async (req, res, next) => {
  try {
    const { allowNegativeStock } = z.object({ allowNegativeStock: z.boolean() }).strict().parse(req.body);
    const companyId = req.auth!.companyId;
    const client = await adminPool.connect();
    let before: boolean;
    try {
      await client.query('BEGIN');
      const cur = await client.query(`SELECT allow_negative_stock FROM public.companies WHERE id = $1 FOR UPDATE`, [companyId]);
      before = cur.rows[0]?.allow_negative_stock === true;
      if (before !== allowNegativeStock) {
        await client.query(`UPDATE public.companies SET allow_negative_stock = $2, updated_at = NOW() WHERE id = $1`, [companyId, allowNegativeStock]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    if (before !== allowNegativeStock) {
      await writeAppAudit(req, 'settings.stock_rule_changed', 'companies', companyId,
        { stock_rule: STOCK_RULE_LABEL(before) }, { stock_rule: STOCK_RULE_LABEL(allowNegativeStock) });
    }
    res.json({ success: true, data: { allowNegativeStock } });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 1. NIVEAUX DE STOCKS ACTUELS
// -------------------------------------------------------------
inventoryRouter.get('/levels', guard.perm(['inventory:read', 'reports:read']), async (req, res, next) => {
  try {
    const { search, categoryId, lowStockOnly, limit = '100', offset = '0' } = req.query;

    const levels = await withTenantContext(req.auth!, async (client) => {
      let query = `
        SELECT p.id as product_id, p.name as product_name, p.product_type, p.inventory_tracking,
                c.id as category_id, c.name as category_name,
                p.unit, p.cost_price as pmp, p.selling_price, p.min_stock_alert,
                COALESCE(sl.current_quantity, 0) as current_quantity, sl.updated_at,
                (sl.product_id IS NOT NULL) as has_stock_record,
                (COALESCE(sl.current_quantity, 0) <= p.min_stock_alert) as is_low_stock,
                ROUND(COALESCE(sl.current_quantity, 0) * p.cost_price, 2) as stock_valuation
         FROM public.products p
         LEFT JOIN public.stock_levels sl ON sl.product_id = p.id AND sl.company_id = p.company_id
         LEFT JOIN public.categories c ON c.id = p.category_id
         WHERE p.is_active = TRUE
           -- Lot B : un produit suivi en direct apparaît dès sa création (stock 0, lecture seule).
           AND (sl.product_id IS NOT NULL OR p.inventory_tracking = 'direct')
      `;
      const params: any[] = [];

      if (search) {
        params.push(`%${search}%`);
        query += ` AND p.name ILIKE $${params.length}`;
      }

      if (categoryId) {
        params.push(categoryId);
        query += ` AND p.category_id = $${params.length}`;
      }

      if (lowStockOnly === 'true') {
        query += ` AND COALESCE(sl.current_quantity, 0) <= p.min_stock_alert`;
      }

      query += ` ORDER BY (COALESCE(sl.current_quantity, 0) <= p.min_stock_alert) DESC, p.name ASC`;

      const page = parsePagination(limit, offset, 100);
      params.push(page.limit);
      query += ` LIMIT $${params.length}`;

      params.push(page.offset);
      query += ` OFFSET $${params.length}`;

      const result = await client.query(query, params);
      return result.rows;
    });

    res.json({
      success: true,
      data: canSeeCostData(req.auth) ? levels : levels.map((l: any) => maskCostFields(l, ['pmp', 'stock_valuation'])),
    });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 2. ALERTES DE STOCK FAIBLE OU RUPTURE
// -------------------------------------------------------------
inventoryRouter.get('/alerts', guard.perm(['inventory:read', 'reports:read']), async (req, res, next) => {
  try {
    const alerts = await withTenantContext(req.auth!, async (client) => {
      const result = await client.query(
        // Lot C : un produit suivi en direct sans aucun stock enregistré compte aussi (stock 0).
        `SELECT p.id as product_id, p.name as product_name, p.product_type,
                p.unit, p.min_stock_alert, COALESCE(sl.current_quantity, 0) as current_quantity,
                p.cost_price as pmp,
                CASE 
                  WHEN COALESCE(sl.current_quantity, 0) <= 0 THEN 'critical_out_of_stock'
                  ELSE 'low_stock'
                END as alert_level
         FROM public.products p
         LEFT JOIN public.stock_levels sl ON sl.product_id = p.id AND sl.company_id = p.company_id
         WHERE COALESCE(sl.current_quantity, 0) <= p.min_stock_alert
           AND p.inventory_tracking <> 'none'
           AND p.is_active = TRUE
           AND (sl.product_id IS NOT NULL OR p.inventory_tracking = 'direct')
         ORDER BY COALESCE(sl.current_quantity, 0) ASC, p.name ASC`
      );
      return result.rows;
    });

    res.json({
      success: true,
      count: alerts.length,
      data: canSeeCostData(req.auth) ? alerts : alerts.map((a: any) => maskCostFields(a, ['pmp'])),
    });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 3. SYNTHÈSE GLOBALE & VALORISATION DU STOCK
// -------------------------------------------------------------
inventoryRouter.get('/summary', guard.perm(['inventory:read', 'reports:read']), async (req, res, next) => {
  try {
    const summary = await withTenantContext(req.auth!, async (client) => {
      const result = await client.query(
        // Lot B : les produits suivis en direct encore sans mouvement comptent comme « suivis » (stock 0).
        // Lot C : ils comptent aussi dans « Stocks bas » et « Ruptures » (même liste que l'écran Stocks).
        `SELECT
          COUNT(*)::INT as tracked_products_count,
          COALESCE(SUM(COALESCE(sl.current_quantity, 0) * p.cost_price), 0) as total_inventory_valuation,
          COUNT(CASE WHEN COALESCE(sl.current_quantity, 0) <= p.min_stock_alert THEN 1 END)::INT as low_stock_count,
          COUNT(CASE WHEN COALESCE(sl.current_quantity, 0) <= 0 THEN 1 END)::INT as out_of_stock_count
         FROM public.products p
         LEFT JOIN public.stock_levels sl ON sl.product_id = p.id AND sl.company_id = p.company_id
         WHERE p.inventory_tracking <> 'none'
           AND p.is_active = TRUE
           AND (sl.product_id IS NOT NULL OR p.inventory_tracking = 'direct')`
      );
      return result.rows[0];
    });

    res.json({
      success: true,
      data: canSeeCostData(req.auth) ? summary : maskCostFields(summary, ['total_inventory_valuation']),
    });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 4. HISTORIQUE DES MOUVEMENTS DE STOCKS
// -------------------------------------------------------------
inventoryRouter.get('/movements', guard.perm(['inventory:read', 'reports:read']), async (req, res, next) => {
  try {
    const { productId, movementType, startDate, endDate, limit = '100', offset = '0' } = req.query;

    const movements = await withTenantContext(req.auth!, async (client) => {
      let query = `
        SELECT sm.id, sm.product_id, p.name as product_name, p.unit,
               sm.movement_type, sm.quantity_delta, sm.source_type,
               sm.source_id, sm.source_line_id, sm.notes, sm.created_at,
               u.full_name as author_name,
               COALESCE(sa.invoice_number, pu.reference) as source_reference
        FROM public.stock_movements sm
        JOIN public.products p ON p.id = sm.product_id
        LEFT JOIN public.users u ON u.id = sm.user_id
        LEFT JOIN public.sales sa ON sm.source_type = 'sale' AND sa.id = sm.source_id
        LEFT JOIN public.purchases pu ON sm.source_type = 'purchase' AND pu.id = sm.source_id
        WHERE 1=1
      `;
      const params: any[] = [];

      if (productId) {
        params.push(productId);
        query += ` AND sm.product_id = $${params.length}`;
      }

      if (movementType) {
        params.push(movementType);
        query += ` AND sm.movement_type = $${params.length}`;
      }

      if (startDate) {
        params.push(startDate);
        query += ` AND sm.created_at >= $${params.length}`;
      }

      if (endDate) {
        params.push(endDate);
        query += ` AND sm.created_at <= $${params.length}`;
      }

      const page = parsePagination(limit, offset, 100);
      params.push(page.limit);
      query += ` ORDER BY sm.created_at DESC LIMIT $${params.length}`;

      params.push(page.offset);
      query += ` OFFSET $${params.length}`;

      const result = await client.query(query, params);
      return result.rows;
    });

    res.json({ success: true, data: movements });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 5. AJUSTEMENT MANUEL DE STOCK (Procédure SECURITY DEFINER)
// -------------------------------------------------------------
inventoryRouter.post('/adjustments', guard.perm('inventory:write'), async (req, res, next) => {
  try {
    const schema = z
      .object({
        productId: z.string().uuid(),
        movementType: z.enum(['loss', 'adjustment', 'production_in']),
        quantityDelta: z
          .number()
          .refine((val) => val !== 0, {
            message: 'La quantité delta ne peut pas être égale à 0',
          })
          .optional(),
        // Lot D (D2) : inventaire. La personne saisit la quantité comptée ; l'écart avec le stock
        // enregistré est calculé ici, au moment de l'enregistrement (jamais à partir d'un écran ancien).
        countedQuantity: z.number().min(0, { message: 'La quantité comptée ne peut pas être négative' }).optional(),
        notes: z.string().min(2, { message: 'Une justification est requise pour tout ajustement manuel' }),
      })
      .superRefine((d, ctx) => {
        if (d.countedQuantity !== undefined) {
          if (d.movementType !== 'adjustment') {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['countedQuantity'], message: 'La quantité comptée sert seulement à l’inventaire' });
          }
          if (d.quantityDelta !== undefined) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['quantityDelta'], message: 'Donnez la quantité comptée ou la variation, pas les deux' });
          }
        } else if (d.quantityDelta === undefined) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['quantityDelta'], message: 'Indiquez la quantité' });
        }
      });
    const data = schema.parse(req.body);

    const outcome = await withTenantContext(req.auth!, async (client) => {
      let delta = data.quantityDelta as number;
      let previous: number | null = null;
      if (data.countedQuantity !== undefined) {
        const lvl = await client.query(
          `SELECT p.inventory_tracking, COALESCE(sl.current_quantity, 0) AS qty
             FROM public.products p
             LEFT JOIN public.stock_levels sl ON sl.product_id = p.id AND sl.company_id = p.company_id
            WHERE p.id = $1`,
          [data.productId]
        );
        if (lvl.rows.length === 0) {
          const err: any = new Error('Produit introuvable');
          err.statusCode = 404;
          err.code = 'NOT_FOUND';
          throw err;
        }
        previous = Number(lvl.rows[0].qty);
        delta = Math.round((data.countedQuantity - previous) * 1000) / 1000;
        if (delta === 0) return { movement: null, previous, delta: 0 };
      }
      const result = await client.query(
        `SELECT * FROM public.record_stock_adjustment(
          $1::UUID, $2::VARCHAR, $3::NUMERIC, $4::TEXT
        )`,
        [data.productId, data.movementType, delta, data.notes]
      );
      return { movement: result.rows[0], previous, delta };
    });

    if (!outcome.movement) {
      res.status(200).json({
        success: true,
        message: 'Le stock compté est égal au stock enregistré : aucun écart, rien à corriger.',
        data: null,
        inventory: { previousQuantity: outcome.previous, countedQuantity: data.countedQuantity, difference: 0 },
      });
      return;
    }
    res.status(201).json({
      success: true,
      message: 'Mouvement de stock enregistré et niveau mis à jour avec succès',
      data: outcome.movement,
      ...(data.countedQuantity !== undefined
        ? { inventory: { previousQuantity: outcome.previous, countedQuantity: data.countedQuantity, difference: outcome.delta } }
        : {}),
    });
  } catch (error) {
    next(error);
  }
});

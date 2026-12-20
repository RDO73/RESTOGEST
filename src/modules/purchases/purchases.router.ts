import { guard } from '../../auth/guard.js';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth-middleware.js';
import { withTenantContext } from '../../db/tenant-context.js';
import { canSeeCostData, maskCostFields } from '../../auth/permissions.js';
import type { IDbClient } from '../../db/pool.js';
import { ALL_EXPENSE_SOURCES, expenseSourcesFor, readCompanyCountry } from '../shared/expense-sources.js';
import { formatMoneyText } from '../shared/money.js';
import { writeAppAudit } from '../shared/app-audit.js';
import { CASH_CLOSED_MESSAGE, drawerRefusalMessage, lockDrawerAndReadCash } from '../cash/cash.router.js';

export const purchasesRouter = Router();

export const SUPPLIER_REQUIRED_MESSAGE = 'Choisissez le fournisseur, ou « Achat au marché, sans fournisseur ».';

function createHttpError(
  statusCode: number,
  message: string,
  code: string,
  field?: string
): Error & { statusCode: number; code: string; fields?: Array<{ field: string; message: string }> } {
  const err = new Error(message) as Error & { statusCode: number; code: string; fields?: Array<{ field: string; message: string }> };
  err.statusCode = statusCode;
  err.code = code;
  // Champ du formulaire concerné (nom de la propriété du corps JSON), relayé par le gestionnaire d'erreurs.
  if (field) err.fields = [{ field, message }];
  return err;
}

/**
 * Lot C, étape 2 : un achat déjà payé (en partie) ne peut pas voir son total descendre sous ce qui
 * a été payé (sinon le fournisseur devrait de l'argent au restaurant sans que personne le sache).
 */
async function assertTotalCoversPayments(client: IDbClient, purchaseId: string): Promise<void> {
  const r = await client.query(
    `SELECT p.total_amount, COALESCE((SELECT SUM(pp.amount) FROM public.purchase_payments pp WHERE pp.purchase_id = p.id), 0) AS paid,
            c.currency
     FROM public.purchases p JOIN public.companies c ON c.id = p.company_id
     WHERE p.id = $1`,
    [purchaseId]
  );
  const row = r.rows[0];
  if (row && Number(row.total_amount) + 1e-9 < Number(row.paid)) {
    throw createHttpError(
      409,
      `Cet achat a déjà été payé à hauteur de ${formatMoneyText(Number(row.paid), row.currency || 'XOF')} : son total ne peut pas descendre en dessous.`,
      'PURCHASE_TOTAL_BELOW_PAID'
    );
  }
}

/** Lot C, étape 2 : ce qui a été payé et ce qui reste à payer (achats réceptionnés ou déjà payés). */
const PAID_SQL = `COALESCE((SELECT SUM(pp.amount) FROM public.purchase_payments pp WHERE pp.purchase_id = p.id), 0)`;
function withRemaining<T extends Record<string, any>>(row: T): T & { paid_amount: number; remaining_amount: number | null } {
  const paid = Math.round(Number(row.paid_amount || 0) * 100) / 100;
  const total = Number(row.total_amount || 0);
  const showRemaining = row.status === 'received' || paid > 0;
  return {
    ...row,
    paid_amount: paid,
    remaining_amount: showRemaining && row.status !== 'cancelled' ? Math.max(0, Math.round((total - paid) * 100) / 100) : null,
  };
}

function parsePagination(rawLimit: unknown, rawOffset: unknown, defaultLimit = 50): { limit: number; offset: number } {
  const parsedLimit = Number.parseInt(String(rawLimit ?? ''), 10);
  const parsedOffset = Number.parseInt(String(rawOffset ?? ''), 10);
  return {
    limit: Math.min(200, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : defaultLimit)),
    offset: Math.max(0, Number.isFinite(parsedOffset) ? parsedOffset : 0),
  };
}

purchasesRouter.use(requireAuth);
// Étape 3 (D1) : chaque route déclare sa règle avec guard() (permissions et lecture seule).

// -------------------------------------------------------------
// FOURNISSEURS (SUPPLIERS)
// -------------------------------------------------------------
purchasesRouter.get('/suppliers', guard.perm(['purchases:read', 'reports:read']), async (req, res, next) => {
  try {
    const { search, includeInactive, limit = '50', offset = '0' } = req.query;

    const suppliers = await withTenantContext(req.auth!, async (client) => {
      let query = `
        SELECT s.id, s.name, s.email, s.phone, s.address, COALESCE(s.is_active, TRUE) AS is_active, s.created_at,
               COUNT(p.id)::INT as total_orders_count,
               COALESCE(SUM(p.total_amount), 0) as total_spend
        FROM public.suppliers s
        LEFT JOIN public.purchases p ON p.supplier_id = s.id AND p.status = 'received'
        WHERE 1=1
      `;
      const params: any[] = [];

      if (includeInactive !== 'true') {
        query += ` AND COALESCE(s.is_active, TRUE) = TRUE`;
      }

      if (search) {
        params.push(`%${search}%`);
        query += ` AND (s.name ILIKE $${params.length} OR s.email ILIKE $${params.length} OR s.phone ILIKE $${params.length})`;
      }

      query += ` GROUP BY s.id ORDER BY s.name ASC`;

      const page = parsePagination(limit, offset, 50);
      params.push(page.limit);
      query += ` LIMIT $${params.length}`;

      params.push(page.offset);
      query += ` OFFSET $${params.length}`;

      const result = await client.query(query, params);
      return result.rows;
    });

    res.json({ success: true, data: suppliers });
  } catch (error) {
    next(error);
  }
});

purchasesRouter.get('/suppliers/:id', guard.perm(['purchases:read', 'reports:read']), async (req, res, next) => {
  try {
    const supplierId = req.params.id;

    const supplier = await withTenantContext(req.auth!, async (client) => {
      const sRes = await client.query(
        `SELECT * FROM public.suppliers WHERE id = $1`,
        [supplierId]
      );
      if (sRes.rows.length === 0) return null;

      const purchasesRes = await client.query(
        `SELECT id, reference, status, total_amount, purchased_at, received_at
         FROM public.purchases
         WHERE supplier_id = $1
         ORDER BY purchased_at DESC
         LIMIT 20`,
        [supplierId]
      );

      return {
        ...sRes.rows[0],
        recentPurchases: purchasesRes.rows,
      };
    });

    if (!supplier) {
      res.status(404).json({ success: false, error: 'Fournisseur introuvable' });
      return;
    }

    res.json({ success: true, data: supplier });
  } catch (error) {
    next(error);
  }
});

purchasesRouter.post('/suppliers', guard.perm('purchases:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      name: z.string().min(1).max(255),
      email: z.string().email().optional().or(z.literal('')),
      phone: z.string().max(50).optional().or(z.literal('')),
      address: z.string().optional().or(z.literal('')),
    });
    const data = schema.parse(req.body);

    const supplier = await withTenantContext(req.auth!, async (client) => {
      const result = await client.query(
        `INSERT INTO public.suppliers (company_id, name, email, phone, address)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [
          req.auth!.companyId,
          data.name,
          data.email || null,
          data.phone || null,
          data.address || null,
        ]
      );
      return result.rows[0];
    });

    res.status(201).json({ success: true, data: supplier });
  } catch (error) {
    next(error);
  }
});

purchasesRouter.put('/suppliers/:id', guard.perm('purchases:write'), async (req, res, next) => {
  try {
    const supplierId = z.string().uuid().parse(req.params.id);
    const schema = z.object({
      name: z.string().min(1).max(255).optional(),
      email: z.string().email().optional().or(z.literal('')),
      phone: z.string().max(50).optional().or(z.literal('')),
      address: z.string().optional().or(z.literal('')),
      isActive: z.boolean().optional(),
    });
    const data = schema.parse(req.body);

    const updated = await withTenantContext(req.auth!, async (client) => {
      const result = await client.query(
        `UPDATE public.suppliers
         SET name = COALESCE($1, name),
             email = COALESCE($2, email),
             phone = COALESCE($3, phone),
             address = COALESCE($4, address),
             is_active = COALESCE($6, is_active)
         WHERE id = $5
         RETURNING *`,
        [
          data.name,
          data.email,
          data.phone,
          data.address,
          supplierId,
          data.isActive ?? null,
        ]
      );
      return result.rows[0];
    });

    if (!updated) {
      res.status(404).json({ success: false, error: 'Fournisseur introuvable' });
      return;
    }

    res.json({ success: true, data: updated });
  } catch (error) {
    next(error);
  }
});

purchasesRouter.delete('/suppliers/:id', guard.perm('purchases:write'), async (req, res, next) => {
  try {
    const supplierId = z.string().uuid().parse(req.params.id);

    const outcome = await withTenantContext(req.auth!, async (client) => {
      const existing = await client.query(`SELECT id FROM public.suppliers WHERE id = $1`, [supplierId]);
      if (existing.rows.length === 0) {
        return { found: false as const };
      }

      const usageRes = await client.query(
        `SELECT COUNT(*)::INT AS cnt FROM public.purchases WHERE supplier_id = $1`,
        [supplierId]
      );
      const count = Number(usageRes.rows[0]?.cnt || 0);

      if (count > 0) {
        await client.query(`UPDATE public.suppliers SET is_active = FALSE WHERE id = $1`, [supplierId]);
        return { found: true as const, mode: 'deactivated' as const, linkedPurchases: count };
      }

      await client.query(`DELETE FROM public.suppliers WHERE id = $1`, [supplierId]);
      return { found: true as const, mode: 'deleted' as const, linkedPurchases: 0 };
    });

    if (!outcome.found) {
      res.status(404).json({ success: false, error: 'Fournisseur introuvable' });
      return;
    }

    res.json({
      success: true,
      message:
        outcome.mode === 'deactivated'
          ? 'Fournisseur archivé (historique des achats conservé).'
          : 'Fournisseur supprimé avec succès.',
      data: { id: supplierId, ...outcome },
    });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// COMMANDES ET ACHATS FOURNISSEURS
// -------------------------------------------------------------
purchasesRouter.get('/', guard.perm(['purchases:read', 'reports:read']), async (req, res, next) => {
  try {
    const { supplierId, status, startDate, endDate, limit = '50', offset = '0' } = req.query;

    const purchases = await withTenantContext(req.auth!, async (client) => {
      let query = `
        SELECT p.id, p.reference, p.status, p.total_amount, p.purchased_at, p.received_at,
                s.name as supplier_name, s.phone as supplier_phone,
                ${PAID_SQL} AS paid_amount,
                EXISTS (SELECT 1 FROM public.purchase_payments pp WHERE pp.purchase_id = p.id AND pp.source = 'unknown') AS paid_source_unknown,
                COUNT(pi.id)::INT as items_count
         FROM public.purchases p
         LEFT JOIN public.suppliers s ON s.id = p.supplier_id
         LEFT JOIN public.purchase_items pi ON pi.purchase_id = p.id
         WHERE 1=1
      `;
      const params: any[] = [];

      if (supplierId) {
        params.push(supplierId);
        query += ` AND p.supplier_id = $${params.length}`;
      }

      if (status) {
        params.push(status);
        query += ` AND p.status = $${params.length}`;
      }

      if (startDate) {
        params.push(startDate);
        query += ` AND p.purchased_at >= $${params.length}`;
      }

      if (endDate) {
        params.push(endDate);
        query += ` AND p.purchased_at <= $${params.length}`;
      }

      query += ` GROUP BY p.id, s.name, s.phone ORDER BY p.purchased_at DESC`;

      const page = parsePagination(limit, offset, 50);
      params.push(page.limit);
      query += ` LIMIT $${params.length}`;

      params.push(page.offset);
      query += ` OFFSET $${params.length}`;

      const result = await client.query(query, params);
      return result.rows.map(withRemaining);
    });

    res.json({ success: true, data: purchases });
  } catch (error) {
    next(error);
  }
});

purchasesRouter.get('/:id', guard.perm(['purchases:read', 'reports:read']), async (req, res, next) => {
  try {
    const purchaseId = req.params.id;

    const purchase = await withTenantContext(req.auth!, async (client) => {
      const pRes = await client.query(
        `SELECT p.*, s.name as supplier_name, s.phone as supplier_phone, s.email as supplier_email, s.address as supplier_address,
                ${PAID_SQL} AS paid_amount
         FROM public.purchases p
         LEFT JOIN public.suppliers s ON s.id = p.supplier_id
         WHERE p.id = $1`,
        [purchaseId]
      );

      if (pRes.rows.length === 0) return null;

      const itemsRes = await client.query(
        `SELECT pi.*, pr.name as product_name, pr.unit, pr.cost_price as current_product_pmp
         FROM public.purchase_items pi
         JOIN public.products pr ON pr.id = pi.product_id
         WHERE pi.purchase_id = $1
         ORDER BY pr.name ASC`,
        [purchaseId]
      );

      const paymentsRes = await client.query(
        `SELECT pp.id, pp.amount, pp.source, pp.paid_at, u.full_name AS author_name
         FROM public.purchase_payments pp
         LEFT JOIN public.users u ON u.id = pp.user_id
         WHERE pp.purchase_id = $1
         ORDER BY pp.paid_at ASC, pp.created_at ASC`,
        [purchaseId]
      );

      const showPmp = canSeeCostData(req.auth);
      return {
        ...withRemaining(pRes.rows[0]),
        payments: paymentsRes.rows,
        items: showPmp ? itemsRes.rows : itemsRes.rows.map((it: any) => maskCostFields(it, ['current_product_pmp'])),
      };
    });

    if (!purchase) {
      res.status(404).json({ success: false, error: 'Commande d\'achat introuvable' });
      return;
    }

    res.json({ success: true, data: purchase });
  } catch (error) {
    next(error);
  }
});

purchasesRouter.post('/', guard.perm('purchases:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      supplierId: z.string().uuid().optional(),
      // Lot D (D2) : sans fournisseur, seulement par un choix exprès « Achat au marché, sans fournisseur ».
      withoutSupplier: z.boolean().optional(),
      reference: z.string().min(1).max(100),
      notes: z.string().optional(),
    });
    const data = schema.parse(req.body);
    if (!data.supplierId && data.withoutSupplier !== true) {
      throw createHttpError(400, SUPPLIER_REQUIRED_MESSAGE, 'SUPPLIER_REQUIRED', 'supplierId');
    }
    if (data.supplierId && data.withoutSupplier === true) {
      throw createHttpError(400, 'Choisissez un fournisseur ou « Achat au marché, sans fournisseur », pas les deux.', 'SUPPLIER_CONFLICT', 'supplierId');
    }

    const purchase = await withTenantContext(req.auth!, async (client) => {
      if (data.supplierId) {
        const sup = await client.query(`SELECT 1 FROM public.suppliers WHERE id = $1`, [data.supplierId]);
        if (sup.rows.length === 0) throw createHttpError(400, 'Ce fournisseur n’existe plus. Choisissez-en un autre.', 'SUPPLIER_NOT_FOUND', 'supplierId');
      }
      const result = await client.query(
        `INSERT INTO public.purchases (company_id, user_id, supplier_id, reference, notes, status, total_amount)
         VALUES ($1, $2, $3, $4, $5, 'ordered', 0)
         RETURNING *`,
        [req.auth!.companyId, req.auth!.userId, data.supplierId || null, data.reference, data.notes || null]
      );
      return result.rows[0];
    });

    res.status(201).json({ success: true, data: purchase });
  } catch (error) {
    next(error);
  }
});

purchasesRouter.put('/:id', guard.perm('purchases:write'), async (req, res, next) => {
  try {
    const purchaseId = req.params.id;
    const schema = z.object({
      supplierId: z.string().uuid().optional(),
      reference: z.string().min(1).max(100).optional(),
      notes: z.string().optional(),
    });
    const data = schema.parse(req.body);

    const updated = await withTenantContext(req.auth!, async (client) => {
      // Vérifier que la commande n'est pas déjà reçue
      const check = await client.query(`SELECT status FROM public.purchases WHERE id = $1`, [purchaseId]);
      if (check.rows.length === 0) return null;
      if (check.rows[0].status === 'received') {
        throw createHttpError(409, 'Une commande déjà réceptionnée ne peut plus être modifiée', 'PURCHASE_ALREADY_RECEIVED');
      }

      const result = await client.query(
        `UPDATE public.purchases
         SET supplier_id = COALESCE($1, supplier_id),
             reference = COALESCE($2, reference),
             notes = COALESCE($3, notes)
         WHERE id = $4
         RETURNING *`,
        [data.supplierId, data.reference, data.notes, purchaseId]
      );
      return result.rows[0];
    });

    if (!updated) {
      res.status(404).json({ success: false, error: 'Commande d\'achat introuvable' });
      return;
    }

    res.json({ success: true, data: updated });
  } catch (error) {
    next(error);
  }
});

// Ajout d'une ligne d'achat
purchasesRouter.post('/:id/items', guard.perm('purchases:write'), async (req, res, next) => {
  try {
    const purchaseId = req.params.id;
    const schema = z.object({
      productId: z.string().uuid(),
      quantity: z.number().positive({ message: 'La quantité doit être strictement positive' }),
      unitCost: z.number().min(0, { message: 'Le prix unitaire doit être positif ou nul' }),
    });
    const data = schema.parse(req.body);

    const subtotal = Math.round(data.quantity * data.unitCost * 100) / 100;

    const item = await withTenantContext(req.auth!, async (client) => {
      const result = await client.query(
        `INSERT INTO public.purchase_items (company_id, purchase_id, product_id, quantity, unit_cost, subtotal)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [req.auth!.companyId, purchaseId, data.productId, data.quantity, data.unitCost, subtotal]
      );

      // Mettre à jour le montant total de la commande
      await client.query(
        `UPDATE public.purchases
         SET total_amount = (SELECT COALESCE(SUM(subtotal), 0) FROM public.purchase_items WHERE purchase_id = $1)
         WHERE id = $1`,
        [purchaseId]
      );
      await assertTotalCoversPayments(client, purchaseId);

      return result.rows[0];
    });

    res.status(201).json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
});

// Modification d'une ligne d'achat
purchasesRouter.put('/:id/items/:itemId', guard.perm('purchases:write'), async (req, res, next) => {
  try {
    const { id: purchaseId, itemId } = req.params;
    const schema = z.object({
      quantity: z.number().positive(),
      unitCost: z.number().min(0),
    });
    const data = schema.parse(req.body);

    const subtotal = Math.round(data.quantity * data.unitCost * 100) / 100;

    const updatedItem = await withTenantContext(req.auth!, async (client) => {
      const result = await client.query(
        `UPDATE public.purchase_items
         SET quantity = $1, unit_cost = $2, subtotal = $3
         WHERE id = $4 AND purchase_id = $5
         RETURNING *`,
        [data.quantity, data.unitCost, subtotal, itemId, purchaseId]
      );

      if (result.rows.length === 0) return null;

      // Recalcul du total de la commande
      await client.query(
        `UPDATE public.purchases
         SET total_amount = (SELECT COALESCE(SUM(subtotal), 0) FROM public.purchase_items WHERE purchase_id = $1)
         WHERE id = $1`,
        [purchaseId]
      );
      await assertTotalCoversPayments(client, purchaseId);

      return result.rows[0];
    });

    if (!updatedItem) {
      res.status(404).json({ success: false, error: 'Ligne d\'achat introuvable' });
      return;
    }

    res.json({ success: true, data: updatedItem });
  } catch (error) {
    next(error);
  }
});

// Suppression d'une ligne d'achat
purchasesRouter.delete('/:id/items/:itemId', guard.perm('purchases:write'), async (req, res, next) => {
  try {
    const { id: purchaseId, itemId } = req.params;

    const deleted = await withTenantContext(req.auth!, async (client) => {
      const result = await client.query(
        `DELETE FROM public.purchase_items
         WHERE id = $1 AND purchase_id = $2
         RETURNING id`,
        [itemId, purchaseId]
      );

      if (result.rows.length === 0) return false;

      // Recalcul du total de la commande
      await client.query(
        `UPDATE public.purchases
         SET total_amount = (SELECT COALESCE(SUM(subtotal), 0) FROM public.purchase_items WHERE purchase_id = $1)
         WHERE id = $1`,
        [purchaseId]
      );
      await assertTotalCoversPayments(client, purchaseId);

      return true;
    });

    if (!deleted) {
      res.status(404).json({ success: false, error: 'Ligne d\'achat introuvable' });
      return;
    }

    res.json({ success: true, message: 'Ligne d\'achat supprimée' });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// Lot C, étape 2 : paiements d'un achat (acompte puis solde possibles).
// Un paiement « Caisse » sort du tiroir comme une dépense : caisse ouverte exigée, jamais plus que
// les espèces présentes, visible dans le Z. Les autres sources ne touchent pas la caisse.
// -------------------------------------------------------------
purchasesRouter.post('/:id/payments', guard.perm('purchases:write'), async (req, res, next) => {
  try {
    const purchaseId = z.string().uuid().safeParse(req.params.id);
    if (!purchaseId.success) {
      res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Commande d’achat introuvable' } });
      return;
    }
    const schema = z.object({
      amount: z.number().positive({ message: 'Le montant payé doit être strictement positif' }),
      source: z.enum(ALL_EXPENSE_SOURCES),
    });
    const data = schema.parse(req.body);

    let refused: { available: number; currency: string } | null = null;
    let failure: { status: number; code: string; field: string; message: string } | null = null;
    const payment = await withTenantContext(req.auth!, async (client) => {
      const pRes = await client.query(
        `SELECT p.id, p.reference, p.status, p.total_amount, s.name AS supplier_name
         FROM public.purchases p
         LEFT JOIN public.suppliers s ON s.id = p.supplier_id
         WHERE p.id = $1
         FOR UPDATE OF p`,
        [purchaseId.data]
      );
      const purchase = pRes.rows[0];
      if (!purchase) {
        failure = { status: 404, code: 'NOT_FOUND', field: 'amount', message: 'Commande d’achat introuvable' };
        return null;
      }
      if (purchase.status === 'cancelled') {
        failure = { status: 409, code: 'PURCHASE_CANCELLED', field: 'amount', message: 'Cet achat est annulé : il ne se paie plus.' };
        return null;
      }
      const country = await readCompanyCountry(client, req.auth!.companyId);
      if (!expenseSourcesFor(country).includes(data.source)) {
        failure = { status: 400, code: 'INVALID_EXPENSE_SOURCE', field: 'source', message: 'Cette source n’existe pas pour ce pays.' };
        return null;
      }
      const paidRes = await client.query(
        `SELECT COALESCE(SUM(amount), 0) AS paid FROM public.purchase_payments WHERE purchase_id = $1`,
        [purchase.id]
      );
      const remaining = Math.round((Number(purchase.total_amount) - Number(paidRes.rows[0].paid)) * 100) / 100;
      if (remaining <= 0) {
        failure = { status: 409, code: 'PURCHASE_ALREADY_PAID', field: 'amount', message: 'Cet achat est déjà payé en totalité.' };
        return null;
      }
      if (data.amount > remaining + 1e-9) {
        const cur = await client.query(`SELECT currency FROM public.companies WHERE id = $1`, [req.auth!.companyId]);
        failure = {
          status: 400,
          code: 'PAYMENT_EXCEEDS_REMAINING',
          field: 'amount',
          message: `Il reste ${formatMoneyText(remaining, cur.rows[0]?.currency || 'XOF')} à payer sur cet achat : le paiement ne peut pas dépasser ce montant.`,
        };
        return null;
      }

      let expenseId: string | null = null;
      if (data.source === 'cash') {
        const active = await client.query(
          `SELECT id FROM public.cash_sessions WHERE company_id = $1 AND status = 'open' LIMIT 1`,
          [req.auth!.companyId]
        );
        const sessionId = active.rows[0]?.id || null;
        const drawer = sessionId ? await lockDrawerAndReadCash(client, req.auth!.companyId, sessionId) : null;
        if (!sessionId || !drawer) {
          failure = { status: 409, code: 'CASH_SESSION_CLOSED', field: 'source', message: CASH_CLOSED_MESSAGE };
          return null;
        }
        if (data.amount > drawer.available + 1e-9) {
          refused = drawer;
          return null;
        }
        const label = [purchase.reference, purchase.supplier_name].filter(Boolean).join(' · ');
        const exp = await client.query(
          `INSERT INTO public.expenses (company_id, user_id, cash_session_id, category, amount, description, source, expense_date)
           VALUES ($1, $2, $3, 'Achat fournisseur', $4, $5, 'cash', CURRENT_DATE)
           RETURNING id`,
          [req.auth!.companyId, req.auth!.userId, sessionId, data.amount, `Paiement de l’achat ${label}`.trim()]
        );
        expenseId = exp.rows[0].id;
      }

      const ins = await client.query(
        `INSERT INTO public.purchase_payments (company_id, purchase_id, amount, source, expense_id, user_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [req.auth!.companyId, purchase.id, data.amount, data.source, expenseId, req.auth!.userId]
      );
      return { ...ins.rows[0], reference: purchase.reference, remaining_amount: Math.round((remaining - data.amount) * 100) / 100 };
    });

    if (failure) {
      const f = failure as { status: number; code: string; field: string; message: string };
      res.status(f.status).json({ success: false, error: { code: f.code, message: f.message }, fields: [{ field: f.field, message: f.message }] });
      return;
    }
    if (refused) {
      const r = refused as { available: number; currency: string };
      await writeAppAudit(req, 'purchase.payment_refused', 'purchase_payments', null, null, {
        purchase_id: purchaseId.data,
        amount: data.amount,
        source: data.source,
        reason: 'Pas assez d’espèces en caisse',
      });
      const message = drawerRefusalMessage(req.auth, r.available, data.amount, r.currency, 'paiement');
      res.status(400).json({ success: false, error: { code: 'INSUFFICIENT_CASH_IN_DRAWER', message }, fields: [{ field: 'amount', message }] });
      return;
    }

    const p = payment as any;
    await writeAppAudit(req, 'purchase.payment_recorded', 'purchase_payments', p.id, null, {
      purchase_id: p.purchase_id,
      reference: p.reference,
      amount: Number(p.amount),
      source: p.source,
      remaining_amount: p.remaining_amount,
    });
    res.status(201).json({ success: true, message: 'Paiement enregistré', data: p });
  } catch (error) {
    next(error);
  }
});

// Réception officielle d'un achat (calcul PMP & stocks via procédure stockée)
purchasesRouter.post('/:id/receive', guard.perm('purchases:write'), async (req, res, next) => {
  try {
    const purchaseId = req.params.id;

    const receivedPurchase = await withTenantContext(req.auth!, async (client) => {
      await client.query(
        `SELECT public.receive_purchase($1::UUID)`,
        [purchaseId]
      );

      const pRes = await client.query(
        `SELECT * FROM public.purchases WHERE id = $1`,
        [purchaseId]
      );
      return pRes.rows[0];
    });

    res.json({
      success: true,
      message: 'Commande d\'achat réceptionnée : stocks incrémentés et PMP recalculé avec succès',
      data: receivedPurchase,
    });
  } catch (error) {
    next(error);
  }
});

// Annulation d'une commande d'achat (Procédure SECURITY DEFINER)
purchasesRouter.post('/:id/cancel', guard.perm('purchases:write'), async (req, res, next) => {
  try {
    const purchaseId = req.params.id;
    const schema = z.object({
      reason: z.string().min(2, { message: 'Un motif d\'annulation est requis' }).optional(),
    });
    const data = schema.parse(req.body);

    const cancelled = await withTenantContext(req.auth!, async (client) => {
      // Lot C, étape 2 : un achat déjà payé (même en partie) ne s'annule pas.
      const paid = await client.query(`SELECT 1 FROM public.purchase_payments WHERE purchase_id = $1 LIMIT 1`, [purchaseId]);
      if (paid.rows.length > 0) {
        throw createHttpError(409, 'Cet achat a déjà été payé (même en partie) : il ne peut plus être annulé.', 'PURCHASE_HAS_PAYMENTS');
      }
      const result = await client.query(
        `SELECT * FROM public.cancel_purchase($1::UUID, $2::TEXT)`,
        [purchaseId, data.reason || null]
      );
      return result.rows[0];
    });

    res.json({
      success: true,
      message: 'Commande d\'achat annulée avec succès',
      data: cancelled,
    });
  } catch (error) {
    next(error);
  }
});

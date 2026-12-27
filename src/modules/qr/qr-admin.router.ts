import { guard } from '../../auth/guard.js';
import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth-middleware.js';
import { paymentReference } from '../shared/payment-channels.js';
import { createDefaultCompanyTables } from './new-company-setup.js';
import { ensureMenuToken, generateMenuToken, MENU_ORDER_CODE, menuSeatOf } from './menu-link.js';
import { verifyPassword } from '../../auth/password.js';
import { checkLoginRateLimit, recordLoginFailure, resetLoginFailures } from '../../middlewares/rate-limit.js';
import { withTenantContext } from '../../db/tenant-context.js';
import { adminPool, type IDbClient } from '../../db/pool.js';
import { generateTableQrPosterSvg, resolveCustomerQrPublicBaseUrl } from '../../utils/qrcode-svg.js';
import {
  enforceSubscriptionQuota,
  resolveCompanySubscriptionState,
  withCompanyQuotaLock,
} from '../subscriptions/subscription-guard.service.js';
import {
  computeTenderedAndChange,
  createHttpError,
  fetchSaleStateWithLock,
  insertSalePaymentRecord,
  normalizeDbPaymentMethod,
  resolveOpenCashSessionId,
  roundMoney,
} from '../sales/payment-calc.js';

export const qrAdminRouter = Router();

qrAdminRouter.use(requireAuth);
// Étape 3 (D1) : chaque route déclare sa règle avec guard() (permissions et lecture seule).

function generateSecureToken(bytes = 24): string {
  return crypto.randomBytes(bytes).toString('hex');
}


export async function ensureDefaultCompanyTablesAndSettings(
  client: IDbClient,
  companyId: string
): Promise<void> {
  const settingsCheck = await client.query(
    `SELECT 1 FROM public.qr_menu_settings WHERE company_id = $1 LIMIT 1`,
    [companyId]
  );
  const countRes = await client.query(
    `SELECT COUNT(*)::INT AS cnt FROM public.dining_tables WHERE company_id = $1`,
    [companyId]
  );
  const needSettings = settingsCheck.rows.length === 0;
  // Lot D (D3) : les tables par défaut ne sont créées qu'à la toute première ouverture d'un établissement
  // jamais configuré. Un restaurant qui a supprimé toutes ses tables ne les voit plus revenir.
  const needTables = needSettings && Number(countRes.rows[0]?.cnt || 0) === 0;
  if (!needSettings && !needTables) {
    return;
  }

  let subState: Awaited<ReturnType<typeof resolveCompanySubscriptionState>> | null = null;
  try {
    subState = await resolveCompanySubscriptionState(client, companyId);
  } catch {
    subState = null;
  }

  // Ne jamais effectuer d'écriture sur un établissement expiré lors d'une lecture GET
  if (subState?.isReadOnly) {
    return;
  }

  if (needSettings) {
    const compRes = await client.query(
      `SELECT name FROM public.companies WHERE id = $1`,
      [companyId]
    );
    const companyName = compRes.rows[0]?.name || 'Mon Établissement';

    // Migration 022 : le lien du menu (fixe, indépendant des tables) est créé avec les réglages.
    await client.query(
      `INSERT INTO public.qr_menu_settings (company_id, display_name, menu_token, menu_token_changed_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (company_id) DO NOTHING`,
      [companyId, companyName, generateMenuToken()]
    );
  }

  if (needTables) {
    await createDefaultCompanyTables(client, companyId, subState ? subState.quotas.maxTables : null);
  }
}

export async function createLinkedPendingSaleForQrOrder(
  client: IDbClient,
  companyId: string,
  userId: string,
  qrOrderId: string
): Promise<string> {
  const ordRes = await client.query(
    `SELECT * FROM public.qr_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [qrOrderId, companyId]
  );
  if (ordRes.rows.length === 0) {
    throw createHttpError(404, 'Commande QR introuvable', 'ORDER_NOT_FOUND');
  }
  const order = ordRes.rows[0];
  if (order.linked_sale_id) {
    return order.linked_sale_id;
  }

  const cashRes = await client.query(
    `SELECT id FROM public.cash_sessions WHERE company_id = $1 AND status = 'open' ORDER BY opened_at DESC LIMIT 1`,
    [companyId]
  );
  const cashSessionId = cashRes.rows[0]?.id || null;

  // Lien du menu (migration 022) : aucune table, la vente n'occupe aucune table du plan de salle ;
  // en « Sur place », la caisse montre seulement où le client est assis.
  const fromMenuLink = !order.table_id && order.table_code_snapshot === MENU_ORDER_CODE;
  const metaNote = `RG_META:${JSON.stringify({
    serviceMode: order.order_type === 'takeaway' ? 'takeaway' : 'dine_in',
    tableCode: fromMenuLink ? '' : order.table_code_snapshot,
    tableName: fromMenuLink ? menuSeatOf(order.table_name_snapshot) : order.table_name_snapshot,
    tableState: 'occupied',
    customerName: order.customer_name || '',
    customerPhone: order.customer_phone || '',
    qrOrderId: order.id,
    qrOrderNumber: order.order_number,
  })}`;

  const saleRes = await client.query(
    `INSERT INTO public.sales (company_id, user_id, cash_session_id, invoice_number, subtotal, tax_amount, total_amount, status, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)
     RETURNING id`,
    [
      companyId,
      userId,
      cashSessionId,
      order.order_number,
      order.subtotal,
      order.tax_amount,
      order.total_amount,
      metaNote,
    ]
  );
  const saleId = saleRes.rows[0].id;

  const itemsRes = await client.query(
    `SELECT * FROM public.qr_order_items WHERE qr_order_id = $1 AND company_id = $2 ORDER BY created_at ASC`,
    [qrOrderId, companyId]
  );

  for (const item of itemsRes.rows) {
    const optsRes = await client.query(
      `SELECT group_name_snapshot, option_label_snapshot FROM public.qr_order_item_options
       WHERE qr_order_item_id = $1 AND company_id = $2`,
      [item.id, companyId]
    );
    const optSummary = optsRes.rows
      .map((o: any) => `${o.group_name_snapshot}: ${o.option_label_snapshot}`)
      .join(' | ');
    const lineNote = [optSummary, item.custom_message ? `Message: ${item.custom_message}` : '', item.item_note || '']
      .filter(Boolean)
      .join(' — ');

    await client.query(
      `INSERT INTO public.sale_items (company_id, sale_id, product_id, quantity, unit_price, subtotal, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        companyId,
        saleId,
        item.product_id,
        item.quantity,
        item.unit_price,
        item.subtotal,
        lineNote || null,
      ]
    );
  }

  await client.query(
    `UPDATE public.qr_orders SET linked_sale_id = $1 WHERE id = $2 AND company_id = $3`,
    [saleId, qrOrderId, companyId]
  );

  return saleId;
}

// -------------------------------------------------------------
// 1. GESTION DES TABLES ET DES QR CODES
// -------------------------------------------------------------
qrAdminRouter.get('/tables', guard.perm(['tables:read', 'qr_orders:read', 'catalog:read']), async (req, res, next) => {
  try {
    const tables = await withTenantContext(req.auth!, async (client) => {
      await ensureDefaultCompanyTablesAndSettings(client, req.auth!.companyId);

      const result = await client.query(
        `SELECT dt.*,
                COUNT(qo.id) FILTER (
                  WHERE qo.status IN ('received', 'accepted', 'preparing', 'ready')
                    AND qo.closed_at IS NULL
                )::INT AS active_orders_count,
                -- Lot D (D5) : une commande déjà payée (elle-même ou son ticket validé en caisse)
                -- ne compte plus dans le montant en cours ; la table attend seulement d'être libérée.
                COALESCE(SUM(qo.total_amount) FILTER (
                  WHERE qo.status NOT IN ('rejected', 'cancelled')
                    AND qo.closed_at IS NULL
                    AND NOT (qo.payment_status = 'paid' OR COALESCE(ls.status, '') = 'completed')
                ), 0) AS session_amount,
                COUNT(qo.id) FILTER (
                  WHERE qo.status NOT IN ('rejected', 'cancelled')
                    AND qo.closed_at IS NULL
                    AND (qo.payment_status = 'paid' OR COALESCE(ls.status, '') = 'completed')
                )::INT AS paid_open_orders_count,
                COALESCE(SUM(qo.total_amount) FILTER (
                  WHERE qo.status NOT IN ('rejected', 'cancelled')
                    AND qo.closed_at IS NULL
                    AND (qo.payment_status = 'paid' OR COALESCE(ls.status, '') = 'completed')
                ), 0) AS paid_open_amount,
                MAX(qo.created_at) AS last_order_at,
                (
                  SELECT qo2.order_number
                  FROM public.qr_orders qo2
                  WHERE qo2.table_id = dt.id AND qo2.company_id = dt.company_id
                  ORDER BY qo2.created_at DESC
                  LIMIT 1
                ) AS last_order_number,
                (
                  SELECT COUNT(*)::INT
                  FROM public.table_service_requests tsr
                  WHERE tsr.table_id = dt.id
                    AND tsr.company_id = dt.company_id
                    AND tsr.status = 'pending'
                ) AS pending_requests_count
         FROM public.dining_tables dt
         LEFT JOIN public.qr_orders qo ON qo.table_id = dt.id AND qo.company_id = dt.company_id
         LEFT JOIN public.sales ls ON ls.id = qo.linked_sale_id AND ls.company_id = qo.company_id
         WHERE dt.company_id = $1
         GROUP BY dt.id
         ORDER BY dt.table_type ASC, dt.code ASC`,
        [req.auth!.companyId]
      );

      // Migration 022 : la table dont le lien est aussi celui du menu (ancienne table « À emporter »)
      // et la table normale qui servait de QR du menu (cas « Table 01 »), pour les messages à l'écran.
      const menuRes = await client.query(
        `SELECT menu_token, legacy_menu_table_id FROM public.qr_menu_settings WHERE company_id = $1`,
        [req.auth!.companyId]
      );
      const menuToken = menuRes.rows[0]?.menu_token || null;
      const legacyTableId = menuRes.rows[0]?.legacy_menu_table_id || null;

      return result.rows.map((row: any) => ({
        ...row,
        public_menu_path: `/menu/${row.qr_token}`,
        shares_menu_link: Boolean(menuToken) && row.qr_token === menuToken,
        legacy_menu_qr: Boolean(legacyTableId) && row.id === legacyTableId,
      }));
    });

    res.json({ success: true, data: tables });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.post('/tables', guard.perm('tables:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      code: z.string().min(1).max(40),
      name: z.string().min(1).max(120),
      zone: z.string().min(1).max(80).default('Salle intérieure'),
      seats: z.number().int().min(1).max(100).default(4),
      tableType: z.enum(['table', 'takeaway_qr', 'counter']).default('table'),
    });
    const data = schema.parse(req.body);

    const created = await withCompanyQuotaLock(`tables:${req.auth!.companyId}`, async () => {
      await enforceSubscriptionQuota(adminPool, req.auth!.companyId, 'tables');
      return withTenantContext(req.auth!, async (client) => {
        const qrToken = generateSecureToken(24);
        const result = await client.query(
          `INSERT INTO public.dining_tables (company_id, code, name, zone, seats, table_type, qr_token, is_active, current_status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, 'free')
           RETURNING *`,
          [
            req.auth!.companyId,
            data.code.trim().toUpperCase(),
            data.name.trim(),
            data.zone.trim(),
            data.seats,
            data.tableType,
            qrToken,
          ]
        );
        return {
          ...result.rows[0],
          public_menu_path: `/menu/${result.rows[0].qr_token}`,
        };
      });
    });

    res.status(201).json({ success: true, data: created });
  } catch (error) {
    next(error);
  }
});

/**
 * Lot D (D3) : ajouter plusieurs tables d'un coup. Elles suivent la numérotation existante
 * (« Table 7 », « Table 8 »… si « Table 6 » existe), dans la limite de la formule.
 */
qrAdminRouter.post('/tables/batch', guard.perm('tables:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      count: z.number({ invalid_type_error: 'Indiquez un nombre de tables.' }).int().min(1, 'Au moins 1 table.').max(50, '50 tables au plus à la fois.'),
      zone: z.string().trim().min(1).max(80).default('Salle'),
      seats: z.number().int().min(1).max(100).default(4),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw createHttpError(400, issue?.message || 'Données invalides', 'VALIDATION_ERROR', String(issue?.path?.[0] || 'count'));
    }
    const data = parsed.data;

    const created = await withCompanyQuotaLock(`tables:${req.auth!.companyId}`, async () => {
      await enforceSubscriptionQuota(adminPool, req.auth!.companyId, 'tables', { incrementBy: data.count });
      return withTenantContext(req.auth!, async (client) => {
        const existing = await client.query(
          `SELECT code, name FROM public.dining_tables WHERE company_id = $1`,
          [req.auth!.companyId]
        );
        const codes = new Set(existing.rows.map((r: any) => String(r.code).toUpperCase()));
        let last = 0;
        for (const r of existing.rows) {
          const byName = /^table\s+0*(\d+)$/i.exec(String(r.name).trim());
          const byCode = /^T0*(\d+)$/i.exec(String(r.code).trim());
          for (const m of [byName, byCode]) if (m) last = Math.max(last, Number(m[1]));
        }
        const rows: any[] = [];
        let n = last;
        while (rows.length < data.count) {
          n += 1;
          const code = `T${String(n).padStart(2, '0')}`;
          if (codes.has(code)) continue;
          const ins = await client.query(
            `INSERT INTO public.dining_tables (company_id, code, name, zone, seats, table_type, qr_token, is_active, current_status)
             VALUES ($1, $2, $3, $4, $5, 'table', $6, TRUE, 'free')
             RETURNING *`,
            [req.auth!.companyId, code, `Table ${n}`, data.zone, data.seats, generateSecureToken(24)]
          );
          codes.add(code);
          rows.push({ ...ins.rows[0], public_menu_path: `/menu/${ins.rows[0].qr_token}` });
        }
        return rows;
      });
    });

    res.status(201).json({ success: true, data: created, message: `${created.length} ${created.length > 1 ? 'tables ajoutées' : 'table ajoutée'}` });
  } catch (error) {
    next(error);
  }
});

/**
 * Lot D (D3) : supprimer plusieurs tables d'un coup. Une table qui a déjà reçu des commandes est gardée
 * (historique conservé) : elle est seulement listée, pour que le propriétaire la désactive s'il le souhaite.
 */
qrAdminRouter.post('/tables/delete-many', guard.perm('tables:write'), async (req, res, next) => {
  try {
    const schema = z.object({ ids: z.array(z.string().uuid()).min(1, 'Cochez au moins une table.').max(200) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      throw createHttpError(400, parsed.error.issues[0]?.message || 'Données invalides', 'VALIDATION_ERROR', 'ids');
    }
    const ids = Array.from(new Set(parsed.data.ids));
    const result = await withTenantContext(req.auth!, async (client) => {
      const found = await client.query(
        `SELECT dt.id, dt.name,
                (SELECT COUNT(*)::INT FROM public.qr_orders qo WHERE qo.table_id = dt.id AND qo.company_id = dt.company_id) AS orders_count
         FROM public.dining_tables dt
         WHERE dt.company_id = $1 AND dt.id = ANY($2::UUID[])`,
        [req.auth!.companyId, ids]
      );
      const deletable = found.rows.filter((r: any) => Number(r.orders_count) === 0).map((r: any) => r.id);
      const kept = found.rows.filter((r: any) => Number(r.orders_count) > 0).map((r: any) => ({ id: r.id, name: r.name }));
      if (deletable.length > 0) {
        await client.query(
          `DELETE FROM public.dining_tables WHERE company_id = $1 AND id = ANY($2::UUID[])`,
          [req.auth!.companyId, deletable]
        );
      }
      return { deleted: deletable.length, kept, notFound: ids.length - found.rows.length };
    });
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.put('/tables/:id', guard.perm('tables:write'), async (req, res, next) => {
  try {
    const tableId = req.params.id;
    const schema = z.object({
      code: z.string().min(1).max(40).optional(),
      name: z.string().min(1).max(120).optional(),
      zone: z.string().min(1).max(80).optional(),
      seats: z.number().int().min(1).max(100).optional(),
      tableType: z.enum(['table', 'takeaway_qr', 'counter']).optional(),
      isActive: z.boolean().optional(),
      currentStatus: z
        .enum(['free', 'occupied', 'order_pending', 'in_preparation', 'ready', 'bill_requested'])
        .optional(),
    });
    const data = schema.parse(req.body);

    const updated = await withCompanyQuotaLock(`tables:${req.auth!.companyId}`, async () => {
      if (data.isActive === true) {
        const curRes = await adminPool.query(
          `SELECT is_active FROM public.dining_tables WHERE id = $1 AND company_id = $2`,
          [tableId, req.auth!.companyId]
        );
        if (curRes.rows.length > 0 && curRes.rows[0].is_active === false) {
          await enforceSubscriptionQuota(adminPool, req.auth!.companyId, 'tables');
        }
      }
      return withTenantContext(req.auth!, async (client) => {
        const result = await client.query(
          `UPDATE public.dining_tables
           SET code = COALESCE($1, code),
               name = COALESCE($2, name),
               zone = COALESCE($3, zone),
               seats = COALESCE($4, seats),
               table_type = COALESCE($5, table_type),
               is_active = COALESCE($6, is_active),
               current_status = COALESCE($7, current_status),
               updated_at = NOW()
           WHERE id = $8 AND company_id = $9
           RETURNING *`,
          [
            data.code ? data.code.trim().toUpperCase() : null,
            data.name ? data.name.trim() : null,
            data.zone ? data.zone.trim() : null,
            data.seats ?? null,
            data.tableType ?? null,
            typeof data.isActive === 'boolean' ? data.isActive : null,
            data.currentStatus ?? null,
            tableId,
            req.auth!.companyId,
          ]
        );
        return result.rows[0] || null;
      });
    });

    if (!updated) {
      res.status(404).json({ success: false, error: 'Table introuvable' });
      return;
    }

    res.json({
      success: true,
      data: { ...updated, public_menu_path: `/menu/${updated.qr_token}` },
    });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.post('/tables/:id/regenerate-qr', guard.perm('tables:write'), async (req, res, next) => {
  try {
    const tableId = req.params.id;
    const updated = await withTenantContext(req.auth!, async (client) => {
      const newToken = generateSecureToken(24);
      const result = await client.query(
        `UPDATE public.dining_tables
         SET qr_token = $1, updated_at = NOW()
         WHERE id = $2 AND company_id = $3
         RETURNING *`,
        [newToken, tableId, req.auth!.companyId]
      );
      return result.rows[0] || null;
    });

    if (!updated) {
      res.status(404).json({ success: false, error: 'Table introuvable' });
      return;
    }

    res.json({
      success: true,
      message: 'Nouveau QR Code généré (l\'ancien jeton est immédiatement révoqué)',
      data: { ...updated, public_menu_path: `/menu/${updated.qr_token}` },
    });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.post('/tables/:id/close-session', guard.perm(['tables:write', 'pos:write', 'pos:pay']), async (req, res, next) => {
  try {
    const tableId = req.params.id;
    const updated = await withTenantContext(req.auth!, async (client) => {
      const tRes = await client.query(
        `UPDATE public.dining_tables
         SET current_status = 'free', updated_at = NOW()
         WHERE id = $1 AND company_id = $2
         RETURNING *`,
        [tableId, req.auth!.companyId]
      );
      if (tRes.rows.length === 0) return null;

      await client.query(
        `UPDATE public.qr_orders
         SET closed_at = NOW()
         WHERE table_id = $1 AND company_id = $2 AND closed_at IS NULL
           AND (
             status IN ('served', 'rejected', 'cancelled')
             -- Lot D (D5) : une commande payée (elle-même ou son ticket validé en caisse) part avec la table
             OR payment_status = 'paid'
             OR EXISTS (
               SELECT 1 FROM public.sales s
               WHERE s.id = qr_orders.linked_sale_id AND s.company_id = qr_orders.company_id AND s.status = 'completed'
             )
           )`,
        [tableId, req.auth!.companyId]
      );

      await client.query(
        `UPDATE public.table_service_requests
         SET status = 'resolved', resolved_at = NOW()
         WHERE table_id = $1 AND company_id = $2 AND status <> 'resolved'`,
        [tableId, req.auth!.companyId]
      );

      return tRes.rows[0];
    });

    if (!updated) {
      res.status(404).json({ success: false, error: 'Table introuvable' });
      return;
    }

    res.json({
      success: true,
      message: 'Session de table clôturée (l\'historique des commandes est intégralement conservé)',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.delete('/tables/:id', guard.perm('tables:write'), async (req, res, next) => {
  try {
    const tableId = req.params.id;
    const result = await withTenantContext(req.auth!, async (client) => {
      const ordCheck = await client.query(
        `SELECT COUNT(*)::INT AS cnt FROM public.qr_orders WHERE table_id = $1 AND company_id = $2`,
        [tableId, req.auth!.companyId]
      );
      if (Number(ordCheck.rows[0]?.cnt || 0) > 0) {
        return { blocked: true, count: Number(ordCheck.rows[0].cnt) };
      }

      const delRes = await client.query(
        `DELETE FROM public.dining_tables WHERE id = $1 AND company_id = $2 RETURNING id`,
        [tableId, req.auth!.companyId]
      );
      return { blocked: false, deleted: delRes.rows.length > 0 };
    });

    if (result.blocked) {
      res.status(409).json({
        success: false,
        error: {
          code: 'TABLE_HAS_HISTORY',
          message: `Suppression refusée : ${Number(result.count) > 1 ? `${result.count} commandes sont rattachées` : '1 commande est rattachée'} à l'historique de cette table. Désactivez la table pour conserver l'intégrité de l'historique.`,
        },
      });
      return;
    }

    if (!result.deleted) {
      res.status(404).json({ success: false, error: 'Table introuvable' });
      return;
    }

    res.json({ success: true, message: 'Table supprimée avec succès' });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.get('/tables/:id/history', guard.perm(['tables:read', 'qr_orders:read', 'catalog:read']), async (req, res, next) => {
  try {
    const tableId = req.params.id;
    const history = await withTenantContext(req.auth!, async (client) => {
      const ordersRes = await client.query(
        `SELECT qo.*,
                COALESCE(
                  json_agg(
                    json_build_object(
                      'id', qoi.id,
                      'productName', qoi.product_name_snapshot,
                      'quantity', qoi.quantity,
                      'unitPrice', qoi.unit_price,
                      'subtotal', qoi.subtotal,
                      'itemNote', qoi.item_note,
                      'customMessage', qoi.custom_message
                    )
                  ) FILTER (WHERE qoi.id IS NOT NULL),
                  '[]'::json
                ) AS items
         FROM public.qr_orders qo
         LEFT JOIN public.qr_order_items qoi ON qoi.qr_order_id = qo.id AND qoi.company_id = qo.company_id
         WHERE qo.table_id = $1 AND qo.company_id = $2
         GROUP BY qo.id
         ORDER BY qo.created_at DESC
         LIMIT 50`,
        [tableId, req.auth!.companyId]
      );
      return ordersRes.rows;
    });

    res.json({ success: true, data: history });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.get('/tables/:id/qrcode.svg', guard.perm(['tables:read', 'qr_orders:read', 'catalog:read']), async (req, res, next) => {
  try {
    const tableId = req.params.id;
    const publicBaseUrl = resolveCustomerQrPublicBaseUrl(req);

    const svgData = await withTenantContext(req.auth!, async (client) => {
      const tRes = await client.query(
        `SELECT dt.*, c.name AS company_name, qms.display_name, qms.primary_color, qms.footer_note
         FROM public.dining_tables dt
         JOIN public.companies c ON c.id = dt.company_id
         LEFT JOIN public.qr_menu_settings qms ON qms.company_id = dt.company_id
         WHERE dt.id = $1 AND dt.company_id = $2`,
        [tableId, req.auth!.companyId]
      );
      if (tRes.rows.length === 0) return null;
      const row = tRes.rows[0];
      const menuUrl = `${publicBaseUrl}/menu/${row.qr_token}`;
      return generateTableQrPosterSvg({
        companyName: row.display_name || row.company_name,
        tableName: row.name,
        tableCode: row.code,
        zone: row.zone,
        menuUrl,
        primaryColor: row.primary_color || '#ea580c',
        footerText: row.footer_note || 'Scannez pour consulter notre menu et commander',
      });
    });

    if (!svgData) {
      res.status(404).json({ success: false, error: 'Table introuvable' });
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.type('image/svg+xml').send(svgData);
  } catch (error) {
    next(error);
  }
});

// QR Code du Menu Général de l'établissement (affiches, flyers, WhatsApp, Facebook ; comptoir et à emporter).
// Même point QR qu'avant (lien et QR inchangés, les affiches déjà imprimées continuent de marcher) :
// la table « À emporter » active, sinon la première table active.
/**
 * Migration 022 : le QR du menu est le lien du menu du restaurant, fixe et indépendant des tables.
 * Plus aucun repli sur une table : il marche même sans aucune table active.
 */
async function loadGeneralMenuTarget(client: IDbClient, companyId: string, publicBaseUrl: string) {
  await ensureDefaultCompanyTablesAndSettings(client, companyId);
  const sRes = await client.query(
    `SELECT c.name AS company_name, qms.display_name, qms.primary_color, qms.footer_note, qms.menu_token,
            qms.menu_token_changed_at, qms.legacy_menu_table_id
     FROM public.companies c
     LEFT JOIN public.qr_menu_settings qms ON qms.company_id = c.id
     WHERE c.id = $1`,
    [companyId]
  );
  if (sRes.rows.length === 0) return null;
  const row = sRes.rows[0];
  let token: string | null = row.menu_token || null;
  if (!token) {
    // Cas imprévu (réglages sans lien) : on le crée, sauf en lecture seule (aucune écriture sur un GET).
    const sub = await resolveCompanySubscriptionState(client, companyId).catch(() => null);
    if (sub?.isReadOnly) return null;
    token = await ensureMenuToken(client, companyId);
    if (!token) return null;
  }
  let legacyTable: { id: string; name: string; code: string; isActive: boolean } | null = null;
  if (row.legacy_menu_table_id) {
    const lRes = await client.query(
      `SELECT id, name, code, is_active FROM public.dining_tables WHERE id = $1 AND company_id = $2`,
      [row.legacy_menu_table_id, companyId]
    );
    if (lRes.rows[0]) {
      legacyTable = { id: lRes.rows[0].id, name: lRes.rows[0].name, code: lRes.rows[0].code, isActive: lRes.rows[0].is_active !== false };
    }
  }
  return {
    row,
    menuUrl: `${publicBaseUrl}/menu/${token}`,
    companyName: String(row.display_name || row.company_name || ''),
    changedAt: row.menu_token_changed_at || null,
    legacyTable,
  };
}

const GENERAL_MENU_MISSING =
  'Le QR du menu n’est pas encore disponible pour cet établissement. Actualisez la page dans un instant.';

qrAdminRouter.get('/general-menu/qrcode.svg', guard.perm(['tables:read', 'qr_orders:read', 'catalog:read']), async (req, res, next) => {
  try {
    const publicBaseUrl = resolveCustomerQrPublicBaseUrl(req);

    const svgData = await withTenantContext(req.auth!, async (client) => {
      const target = await loadGeneralMenuTarget(client, req.auth!.companyId, publicBaseUrl);
      if (!target) return null;
      const { row, menuUrl } = target;
      // Lot 2 (suite), livraison 2 : « Notre menu » au lieu du nom technique du point QR ; le nom du restaurant reste.
      return generateTableQrPosterSvg({
        companyName: target.companyName,
        tableName: 'Notre menu',
        tableCode: '',
        zone: '',
        menuUrl,
        primaryColor: row.primary_color || '#ea580c',
        footerText: row.footer_note || 'Scannez pour découvrir notre carte complète',
        badgeText: 'Carte Digitale Officielle',
      });
    });

    if (!svgData) {
      res.status(404).json({ success: false, error: GENERAL_MENU_MISSING });
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.type('image/svg+xml').send(svgData);
  } catch (error) {
    next(error);
  }
});

// Adresse du menu (même lien que le QR) pour « Copier le lien » et « Partager sur WhatsApp ».
qrAdminRouter.get('/general-menu/link', guard.perm(['tables:read', 'qr_orders:read', 'catalog:read']), async (req, res, next) => {
  try {
    const publicBaseUrl = resolveCustomerQrPublicBaseUrl(req);
    const target = await withTenantContext(req.auth!, (client) => loadGeneralMenuTarget(client, req.auth!.companyId, publicBaseUrl));
    if (!target) {
      res.status(404).json({ success: false, error: GENERAL_MENU_MISSING });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        url: target.menuUrl,
        companyName: target.companyName,
        changedAt: target.changedAt,
        // Cas « Table 01 » : les affiches du menu imprimées avant changedAt arrivent sur cette table.
        legacyTable: target.legacyTable,
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * « Changer le lien du menu » : propriétaire seul, confirmé par le mot de passe de son compte.
 * Les anciennes affiches et les anciens liens du menu ne marchent plus. Si une table avait le même
 * lien (ancienne table « À emporter »), son QR change aussi, sinon l'ancien lien continuerait de marcher.
 */
qrAdminRouter.post(
  '/general-menu/change-link',
  guard.perm('settings:manage', { ownerOnly: true }),
  checkLoginRateLimit('menu_link'),
  async (req, res, next) => {
    try {
      const auth = req.auth!;
      if (auth.isDemo) {
        res.status(403).json({
          success: false,
          error: { code: 'MENU_LINK_DEMO', message: 'Sur la démonstration, le lien du menu ne peut pas être changé.' },
        });
        return;
      }
      const parsed = z.object({ password: z.string().min(1, 'Saisissez votre mot de passe.').max(200) }).safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'Saisissez votre mot de passe.' },
          fields: [{ field: 'password', message: 'Saisissez votre mot de passe.' }],
        });
        return;
      }
      const credRes = await adminPool.query(`SELECT password_hash FROM public.user_credentials WHERE user_id = $1`, [auth.userId]);
      const hash = credRes.rows[0]?.password_hash;
      if (!hash || !(await verifyPassword(hash, parsed.data.password))) {
        recordLoginFailure(req, 'menu_link');
        res.status(400).json({
          success: false,
          error: { code: 'PASSWORD_INVALID', message: 'Mot de passe incorrect. Le lien du menu n’a pas changé.' },
          fields: [{ field: 'password', message: 'Mot de passe incorrect.' }],
        });
        return;
      }
      resetLoginFailures(req, 'menu_link');

      const publicBaseUrl = resolveCustomerQrPublicBaseUrl(req);
      const result = await withTenantContext(auth, async (client) => {
        await ensureDefaultCompanyTablesAndSettings(client, auth.companyId);
        const cur = await client.query(
          `SELECT menu_token FROM public.qr_menu_settings WHERE company_id = $1 FOR UPDATE`,
          [auth.companyId]
        );
        if (cur.rows.length === 0) return null;
        const oldToken: string | null = cur.rows[0].menu_token || null;
        const newToken = generateMenuToken();
        await client.query(
          `UPDATE public.qr_menu_settings
              SET menu_token = $2, menu_token_changed_at = NOW(), updated_at = NOW()
            WHERE company_id = $1`,
          [auth.companyId, newToken]
        );
        const tablesChanged: Array<{ id: string; name: string }> = [];
        if (oldToken) {
          const same = await client.query(
            `SELECT id, name FROM public.dining_tables WHERE company_id = $1 AND qr_token = $2`,
            [auth.companyId, oldToken]
          );
          for (const t of same.rows) {
            await client.query(
              `UPDATE public.dining_tables SET qr_token = $3, updated_at = NOW() WHERE id = $1 AND company_id = $2`,
              [t.id, auth.companyId, generateSecureToken(24)]
            );
            tablesChanged.push({ id: t.id, name: t.name });
          }
        }
        return { url: `${publicBaseUrl}/menu/${newToken}`, tablesChanged };
      });
      if (!result) {
        res.status(404).json({ success: false, error: GENERAL_MENU_MISSING });
        return;
      }
      // Journal de l'établissement (écrit par le serveur, comme les autres actions sensibles) ; jamais les liens.
      await adminPool.query(
        `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, new_values)
         VALUES ($1, $2, 'QR_MENU_LINK_CHANGED', 'qr_menu_settings', NULL, $3::jsonb)`,
        [auth.companyId, auth.userId, JSON.stringify({ tablesWithNewQr: result.tablesChanged.map((t) => t.name) })]
      );
      res.json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }
);

/** Cas « Table 01 » : le propriétaire a remplacé ses affiches et ne veut plus voir le message. */
qrAdminRouter.post('/general-menu/legacy/dismiss', guard.perm('settings:manage', { ownerOnly: true }), async (req, res, next) => {
  try {
    await withTenantContext(req.auth!, (client) =>
      client.query(
        `UPDATE public.qr_menu_settings SET legacy_menu_table_id = NULL, updated_at = NOW() WHERE company_id = $1`,
        [req.auth!.companyId]
      )
    );
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 2. PARAMÈTRES DU MENU DIGITAL & OPTIONS PRODUITS (MODULES 3 & 9)
// -------------------------------------------------------------
qrAdminRouter.get('/settings', guard.perm(['tables:read', 'qr_orders:read', 'catalog:read']), async (req, res, next) => {
  try {
    const settings = await withTenantContext(req.auth!, async (client) => {
      await ensureDefaultCompanyTablesAndSettings(client, req.auth!.companyId);
      const sRes = await client.query(
        `SELECT * FROM public.qr_menu_settings WHERE company_id = $1`,
        [req.auth!.companyId]
      );
      return sRes.rows[0];
    });

    res.json({ success: true, data: settings });
  } catch (error) {
    next(error);
  }
});

/**
 * Coordonnées exigées du client pour une commande par QR Code (nom, téléphone).
 * Réservé au propriétaire ou à un compte disposant de settings:manage (contrôle dans le middleware ci-dessus).
 */
qrAdminRouter.put('/settings/customer-info', guard.perm('settings:manage'), async (req, res, next) => {
  try {
    const schema = z
      .object({
        requireCustomerName: z.boolean().optional(),
        requireCustomerPhone: z.boolean().optional(),
      })
      .refine((d) => d.requireCustomerName !== undefined || d.requireCustomerPhone !== undefined, {
        message: 'Indiquez au moins un réglage.',
      });
    const data = schema.parse(req.body);

    const updated = await withTenantContext(req.auth!, async (client) => {
      await ensureDefaultCompanyTablesAndSettings(client, req.auth!.companyId);
      const result = await client.query(
        `UPDATE public.qr_menu_settings
         SET require_customer_name = COALESCE($1, require_customer_name),
             require_customer_phone = COALESCE($2, require_customer_phone),
             updated_at = NOW()
         WHERE company_id = $3
         RETURNING require_customer_name, require_customer_phone`,
        [
          typeof data.requireCustomerName === 'boolean' ? data.requireCustomerName : null,
          typeof data.requireCustomerPhone === 'boolean' ? data.requireCustomerPhone : null,
          req.auth!.companyId,
        ]
      );
      return result.rows[0];
    });

    res.json({
      success: true,
      data: {
        requireCustomerName: Boolean(updated?.require_customer_name),
        requireCustomerPhone: Boolean(updated?.require_customer_phone),
      },
    });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.put('/settings', guard.perm('tables:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      displayName: z.string().max(255).optional(),
      tagline: z.string().max(255).optional().nullable(),
      logoUrl: z.string().max(2000).optional().nullable(),
      coverUrl: z.string().max(2000).optional().nullable(),
      primaryColor: z.string().max(20).optional(),
      phone: z.string().max(60).optional().nullable(),
      whatsappPhone: z.string().max(60).optional().nullable(),
      address: z.string().max(500).optional().nullable(),
      openingHours: z.union([z.record(z.any()), z.string().max(500)]).optional(),
      welcomeMessage: z.string().max(1000).optional().nullable(),
      footerNote: z.string().max(500).optional(),
      qrOrderingEnabled: z.boolean().optional(),
      takeawayEnabled: z.boolean().optional(),
      allowTakeawayQr: z.boolean().optional(),
      autoAcceptOrders: z.boolean().optional(),
      callWaiterEnabled: z.boolean().optional(),
      allowCallWaiter: z.boolean().optional(),
      requestBillEnabled: z.boolean().optional(),
      allowRequestBill: z.boolean().optional(),
      productMetadata: z.record(z.any()).optional(),
    });
    const data = schema.parse(req.body);
    const effectiveAllowCallWaiter =
      data.allowCallWaiter !== undefined ? data.allowCallWaiter : data.callWaiterEnabled;
    const effectiveAllowRequestBill =
      data.allowRequestBill !== undefined ? data.allowRequestBill : data.requestBillEnabled;
    const effectiveAllowTakeaway =
      data.allowTakeawayQr !== undefined ? data.allowTakeawayQr : data.takeawayEnabled;

    const updated = await withTenantContext(req.auth!, async (client) => {
      await ensureDefaultCompanyTablesAndSettings(client, req.auth!.companyId);

      let nextOpeningHours: Record<string, any> | null = null;
      if (data.openingHours !== undefined || data.productMetadata !== undefined) {
        const curRes = await client.query(
          `SELECT opening_hours FROM public.qr_menu_settings WHERE company_id = $1`,
          [req.auth!.companyId]
        );
        const existingOh =
          curRes.rows[0]?.opening_hours && typeof curRes.rows[0].opening_hours === 'object'
            ? { ...curRes.rows[0].opening_hours }
            : {};
        if (typeof data.openingHours === 'string') {
          existingOh.label = data.openingHours;
        } else if (data.openingHours && typeof data.openingHours === 'object') {
          Object.assign(existingOh, data.openingHours);
        }
        if (data.productMetadata && typeof data.productMetadata === 'object') {
          existingOh.__productMeta = {
            ...(existingOh.__productMeta || {}),
            ...data.productMetadata,
          };
        }
        nextOpeningHours = existingOh;
      }

      const result = await client.query(
        `UPDATE public.qr_menu_settings
         SET display_name = COALESCE($1, display_name),
             tagline = CASE WHEN $2::BOOLEAN THEN $3 ELSE tagline END,
             logo_url = CASE WHEN $4::BOOLEAN THEN $5 ELSE logo_url END,
             cover_url = CASE WHEN $6::BOOLEAN THEN $7 ELSE cover_url END,
             primary_color = COALESCE($8, primary_color),
             phone = CASE WHEN $9::BOOLEAN THEN $10 ELSE phone END,
             whatsapp_phone = CASE WHEN $11::BOOLEAN THEN $12 ELSE whatsapp_phone END,
             address = CASE WHEN $13::BOOLEAN THEN $14 ELSE address END,
             opening_hours = COALESCE($15::jsonb, opening_hours),
             welcome_message = COALESCE($16, welcome_message),
             footer_note = COALESCE($17, footer_note),
             qr_ordering_enabled = COALESCE($18, qr_ordering_enabled),
             allow_takeaway_qr = COALESCE($19, allow_takeaway_qr),
             auto_accept_orders = COALESCE($20, auto_accept_orders),
             allow_call_waiter = COALESCE($21, allow_call_waiter),
             allow_request_bill = COALESCE($22, allow_request_bill),
             updated_at = NOW()
         WHERE company_id = $23
         RETURNING *`,
        [
          data.displayName ?? null,
          data.tagline !== undefined,
          data.tagline ?? null,
          data.logoUrl !== undefined,
          data.logoUrl ?? null,
          data.coverUrl !== undefined,
          data.coverUrl ?? null,
          data.primaryColor ?? null,
          data.phone !== undefined,
          data.phone ?? null,
          data.whatsappPhone !== undefined,
          data.whatsappPhone ?? null,
          data.address !== undefined,
          data.address ?? null,
          nextOpeningHours ? JSON.stringify(nextOpeningHours) : null,
          data.welcomeMessage ?? null,
          data.footerNote ?? null,
          typeof data.qrOrderingEnabled === 'boolean' ? data.qrOrderingEnabled : null,
          typeof effectiveAllowTakeaway === 'boolean' ? effectiveAllowTakeaway : null,
          typeof data.autoAcceptOrders === 'boolean' ? data.autoAcceptOrders : null,
          typeof effectiveAllowCallWaiter === 'boolean' ? effectiveAllowCallWaiter : null,
          typeof effectiveAllowRequestBill === 'boolean' ? effectiveAllowRequestBill : null,
          req.auth!.companyId,
        ]
      );
      return result.rows[0];
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.get('/options', guard.perm(['tables:read', 'qr_orders:read', 'catalog:read']), async (req, res, next) => {
  try {
    const groups = await withTenantContext(req.auth!, async (client) => {
      const resGroups = await client.query(
        `SELECT pog.*, p.name AS product_name,
                COALESCE(
                  json_agg(
                    json_build_object(
                      'id', pov.id,
                      'label', pov.label,
                      'priceDelta', pov.price_delta,
                      'isAvailable', pov.is_available,
                      'sortOrder', pov.sort_order
                    ) ORDER BY pov.sort_order ASC, pov.created_at ASC
                  ) FILTER (WHERE pov.id IS NOT NULL),
                  '[]'::json
                ) AS values
         FROM public.product_option_groups pog
         LEFT JOIN public.products p ON p.id = pog.product_id AND p.company_id = pog.company_id
         LEFT JOIN public.product_option_values pov ON pov.group_id = pog.id AND pov.company_id = pog.company_id
         WHERE pog.company_id = $1
         GROUP BY pog.id, p.name
         ORDER BY pog.sort_order ASC, pog.created_at ASC`,
        [req.auth!.companyId]
      );
      return resGroups.rows;
    });

    res.json({ success: true, data: groups });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.post('/options/groups', guard.perm('tables:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      productId: z.string().uuid().optional().nullable(),
      name: z.string().min(1).max(120),
      isRequired: z.boolean().default(false),
      selectionType: z.enum(['single', 'multiple']).optional(),
      allowMultiple: z.boolean().default(false),
      minChoices: z.number().int().min(0).default(0),
      maxChoices: z.number().int().min(1).default(1),
      allowCustomText: z.boolean().default(false),
      sortOrder: z.number().int().default(0),
      values: z
        .array(
          z.object({
            label: z.string().min(1).max(120),
            priceDelta: z.number().min(0).default(0),
            isDefault: z.boolean().default(false),
            isAvailable: z.boolean().default(true),
          })
        )
        .optional(),
    });
    const data = schema.parse(req.body);
    const isMultiple = data.selectionType === 'multiple' || Boolean(data.allowMultiple);
    const effectiveSelectionType = isMultiple ? 'multiple' : 'single';
    const effectiveMaxChoices = isMultiple ? Math.max(data.maxChoices, 2) : 1;

    const created = await withTenantContext(req.auth!, async (client) => {
      const gRes = await client.query(
        `INSERT INTO public.product_option_groups
           (company_id, product_id, name, is_required, selection_type, allow_multiple, min_choices, max_choices, allow_custom_text, sort_order, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE)
         RETURNING *`,
        [
          req.auth!.companyId,
          data.productId || null,
          data.name.trim(),
          data.isRequired,
          effectiveSelectionType,
          isMultiple,
          data.isRequired && data.minChoices === 0 ? 1 : data.minChoices,
          effectiveMaxChoices,
          data.allowCustomText,
          data.sortOrder,
        ]
      );
      const group = gRes.rows[0];
      const insertedValues = [];

      for (const [idx, val] of (data.values || []).entries()) {
        const vRes = await client.query(
          `INSERT INTO public.product_option_values (company_id, group_id, label, price_delta, is_default, is_available, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [req.auth!.companyId, group.id, val.label.trim(), val.priceDelta, Boolean(val.isDefault), val.isAvailable, idx]
        );
        insertedValues.push(vRes.rows[0]);
      }

      return { ...group, values: insertedValues };
    });

    res.status(201).json({ success: true, data: created });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.post('/options/groups/:id/values', guard.perm('tables:write'), async (req, res, next) => {
  try {
    const groupId = req.params.id;
    const schema = z.object({
      label: z.string().min(1).max(120),
      priceDelta: z.number().min(0).default(0),
      isAvailable: z.boolean().default(true),
      sortOrder: z.number().int().default(0),
    });
    const data = schema.parse(req.body);

    const created = await withTenantContext(req.auth!, async (client) => {
      const vRes = await client.query(
        `INSERT INTO public.product_option_values (company_id, group_id, label, price_delta, is_available, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [req.auth!.companyId, groupId, data.label.trim(), data.priceDelta, data.isAvailable, data.sortOrder]
      );
      return vRes.rows[0];
    });

    res.status(201).json({ success: true, data: created });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.delete('/options/groups/:id', guard.perm('tables:write'), async (req, res, next) => {
  try {
    const groupId = req.params.id;
    await withTenantContext(req.auth!, async (client) => {
      await client.query(
        `DELETE FROM public.product_option_groups WHERE id = $1 AND company_id = $2`,
        [groupId, req.auth!.companyId]
      );
    });
    res.json({ success: true, message: 'Groupe d\'options supprimé' });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.delete('/options/values/:id', guard.perm('tables:write'), async (req, res, next) => {
  try {
    const valueId = req.params.id;
    await withTenantContext(req.auth!, async (client) => {
      await client.query(
        `DELETE FROM public.product_option_values WHERE id = $1 AND company_id = $2`,
        [valueId, req.auth!.companyId]
      );
    });
    res.json({ success: true, message: 'Option supprimée' });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 3. COMMANDES EN TEMPS RÉEL, ÉCRAN CUISINE (KDS) & CAISSE (MODULES 5 & 7)
// -------------------------------------------------------------
qrAdminRouter.get('/orders', guard.perm(['qr_orders:read', 'tables:read', 'pos:read']), async (req, res, next) => {
  try {
    const { status, tableId, includeClosed = 'true', limit = '60' } = req.query;

    const payload = await withTenantContext(req.auth!, async (client) => {
      let query = `
        SELECT qo.*,
               s.status AS sale_status,
               COALESCE((SELECT SUM(p.amount) FROM public.payments p WHERE p.sale_id = qo.linked_sale_id), 0) AS paid_amount,
               ROUND(EXTRACT(EPOCH FROM (NOW() - qo.created_at)) / 60)::INT AS elapsed_minutes
        FROM public.qr_orders qo
        LEFT JOIN public.sales s ON s.id = qo.linked_sale_id AND s.company_id = qo.company_id
        WHERE qo.company_id = $1
      `;
      const params: any[] = [req.auth!.companyId];

      if (status) {
        params.push(status);
        query += ` AND qo.status = $${params.length}`;
      }
      if (tableId) {
        params.push(tableId);
        query += ` AND qo.table_id = $${params.length}`;
      }
      if (includeClosed === 'false') {
        query += ` AND qo.closed_at IS NULL`;
      }

      const parsedLimit = Number.parseInt(String(limit ?? ''), 10);
      const safeLimit = Math.min(200, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 60));
      params.push(safeLimit);
      query += ` ORDER BY qo.created_at DESC LIMIT $${params.length}`;

      const ordersRes = await client.query(query, params);
      const orders = ordersRes.rows;

      if (orders.length > 0) {
        const orderIds = orders.map((o: any) => o.id);
        const itemsRes = await client.query(
          `SELECT qoi.*,
                  COALESCE(
                    json_agg(
                      json_build_object(
                        'id', qoio.id,
                        'groupName', qoio.group_name_snapshot,
                        'optionLabel', qoio.option_label_snapshot,
                        'priceDelta', qoio.price_delta_snapshot
                      )
                    ) FILTER (WHERE qoio.id IS NOT NULL),
                    '[]'::json
                  ) AS options
           FROM public.qr_order_items qoi
           LEFT JOIN public.qr_order_item_options qoio ON qoio.qr_order_item_id = qoi.id AND qoio.company_id = qoi.company_id
           WHERE qoi.company_id = $1 AND qoi.qr_order_id = ANY($2::UUID[])
           GROUP BY qoi.id
           ORDER BY qoi.created_at ASC`,
          [req.auth!.companyId, orderIds]
        );

        const itemsByOrder = new Map<string, any[]>();
        for (const item of itemsRes.rows) {
          const list = itemsByOrder.get(item.qr_order_id) || [];
          list.push(item);
          itemsByOrder.set(item.qr_order_id, list);
        }

        for (const ord of orders) {
          ord.items = itemsByOrder.get(ord.id) || [];
          ord.paid_amount = parseFloat(ord.paid_amount || 0);
          ord.remaining_amount = Math.max(
            0,
            Math.round((parseFloat(ord.total_amount) - ord.paid_amount) * 100) / 100
          );
        }
      }

      const requestsRes = await client.query(
        `SELECT * FROM public.table_service_requests
         WHERE company_id = $1 AND status <> 'resolved'
         ORDER BY created_at DESC LIMIT 30`,
        [req.auth!.companyId]
      );

      return {
        orders,
        serviceRequests: requestsRes.rows,
      };
    });

    res.json({ success: true, data: payload });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.post('/orders/:id/status', guard.perm('qr_orders:write'), async (req, res, next) => {
  try {
    const orderId = req.params.id;
    const schema = z.object({
      status: z.enum(['accepted', 'preparing', 'ready', 'served', 'rejected', 'cancelled']),
      reason: z.string().max(500).optional(),
    });
    const data = schema.parse(req.body);

    const updated = await withTenantContext(req.auth!, async (client) => {
      const ordRes = await client.query(
        `SELECT * FROM public.qr_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [orderId, req.auth!.companyId]
      );
      if (ordRes.rows.length === 0) return null;
      const order = ordRes.rows[0];

      if (order.status === 'rejected' || order.status === 'cancelled') {
        throw createHttpError(409, `Cette commande est déjà ${order.status === 'rejected' ? 'refusée' : 'annulée'}.`, 'INVALID_ORDER_STATUS');
      }

      let linkedSaleId: string | null = order.linked_sale_id;

      // Si la commande est acceptée/préparée/prête/servie, créer une seule vente pending si pas encore liée
      if (['accepted', 'preparing', 'ready', 'served'].includes(data.status) && !linkedSaleId) {
        linkedSaleId = await createLinkedPendingSaleForQrOrder(
          client,
          req.auth!.companyId,
          req.auth!.userId,
          order.id
        );
      }

      // Si la commande est refusée ou annulée et qu'une vente existait, l'annuler proprement via cancel_sale()
      let nextPaymentStatus = order.payment_status;
      if (['rejected', 'cancelled'].includes(data.status) && linkedSaleId) {
        const sCheck = await client.query(
          `SELECT status FROM public.sales WHERE id = $1 AND company_id = $2`,
          [linkedSaleId, req.auth!.companyId]
        );
        if (sCheck.rows[0]?.status && sCheck.rows[0].status !== 'cancelled') {
          await client.query(`SELECT public.cancel_sale($1::UUID, $2::TEXT)`, [
            linkedSaleId,
            data.reason || (data.status === 'rejected' ? 'Commande QR refusée' : 'Commande QR annulée'),
          ]);
          if (sCheck.rows[0].status === 'completed') {
            nextPaymentStatus = 'refunded';
          }
        }
      }

      const updRes = await client.query(
        `UPDATE public.qr_orders
         SET status = $1::VARCHAR,
             rejection_reason = COALESCE($2, rejection_reason),
             payment_status = $3,
             accepted_at = CASE WHEN $1::VARCHAR IN ('accepted', 'preparing', 'ready', 'served') AND accepted_at IS NULL THEN NOW() ELSE accepted_at END,
             preparing_at = CASE WHEN $1::VARCHAR IN ('preparing', 'ready', 'served') AND preparing_at IS NULL THEN NOW() ELSE preparing_at END,
             ready_at = CASE WHEN $1::VARCHAR IN ('ready', 'served') AND ready_at IS NULL THEN NOW() ELSE ready_at END,
             served_at = CASE WHEN $1::VARCHAR = 'served' AND served_at IS NULL THEN NOW() ELSE served_at END
         WHERE id = $4 AND company_id = $5
         RETURNING *`,
        [data.status, data.reason || null, nextPaymentStatus, order.id, req.auth!.companyId]
      );

      await client.query(
        `INSERT INTO public.qr_order_status_history (company_id, qr_order_id, old_status, new_status, changed_by, note)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          req.auth!.companyId,
          order.id,
          order.status,
          data.status,
          req.auth!.userId,
          data.reason || null,
        ]
      );

      if (order.table_id) {
        const tableStatusMap: Record<string, string> = {
          accepted: 'occupied',
          preparing: 'in_preparation',
          ready: 'ready',
          served: 'occupied',
          rejected: 'free',
          cancelled: 'free',
        };
        const nextTableStatus = tableStatusMap[data.status];
        if (nextTableStatus) {
          await client.query(
            `UPDATE public.dining_tables
             SET current_status = $1, updated_at = NOW()
             WHERE id = $2 AND company_id = $3`,
            [nextTableStatus, order.table_id, req.auth!.companyId]
          );
        }
      }

      return updRes.rows[0];
    });

    if (!updated) {
      res.status(404).json({ success: false, error: 'Commande QR introuvable' });
      return;
    }

    res.json({ success: true, data: updated });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.post('/orders/:id/pay', guard.perm(['pos:pay', 'cash:write']), async (req, res, next) => {
  try {
    const orderId = req.params.id;
    const schema = z.object({
      amount: z.number().positive().optional(),
      paymentMethod: z.enum(['cash', 'card', 'mobile_money', 'wave', 'orange_money', 'free_money', 'mtn_momo', 'transfer', 'check', 'other']),
      reference: z.string().max(100).optional().nullable(),
    });
    const data = schema.parse(req.body);

    const result = await withTenantContext(req.auth!, async (client) => {
      const ordRes = await client.query(
        `SELECT * FROM public.qr_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [orderId, req.auth!.companyId]
      );
      if (ordRes.rows.length === 0) return { notFound: true };
      const order = ordRes.rows[0];

      if (order.payment_status === 'paid') {
        return { alreadyPaid: true };
      }

      if (['rejected', 'cancelled'].includes(order.status)) {
        throw createHttpError(409, "Impossible d'encaisser une commande refusée ou annulée", 'ORDER_NOT_PAYABLE');
      }

      let saleId: string = order.linked_sale_id;
      if (!saleId) {
        saleId = await createLinkedPendingSaleForQrOrder(
          client,
          req.auth!.companyId,
          req.auth!.userId,
          order.id
        );
      }

      const activeCashSessionId = await resolveOpenCashSessionId(client, null);

      await client.query(
        `UPDATE public.sales
         SET cash_session_id = COALESCE(cash_session_id, $1)
         WHERE id = $2 AND company_id = $3 AND status = 'pending'`,
        [activeCashSessionId, saleId, req.auth!.companyId]
      );

      const lockedSale = await fetchSaleStateWithLock(client, saleId);
      if (!lockedSale) {
        throw createHttpError(404, 'Vente liée introuvable', 'LINKED_SALE_NOT_FOUND');
      }

      const norm = normalizeDbPaymentMethod(data.paymentMethod);
      const effectiveRef = paymentReference(norm.inferredReference, data.reference);
      const rawAmount = data.amount ?? lockedSale.totals.remainingDue;
      const split = computeTenderedAndChange({
        paymentMethod: norm.paymentMethod,
        rawAmount,
        remainingDue: lockedSale.totals.remainingDue,
      });

      await insertSalePaymentRecord(client, {
        companyId: req.auth!.companyId,
        saleId,
        cashSessionId: activeCashSessionId,
        paymentMethod: norm.paymentMethod,
        appliedAmount: split.appliedAmount,
        tenderedAmount: split.tenderedAmount,
        changeAmount: split.changeAmount,
        reference: effectiveRef,
      });

      const paidRes = await client.query(
        `SELECT COALESCE(SUM(amount), 0) AS total_paid FROM public.payments WHERE sale_id = $1 AND company_id = $2`,
        [saleId, req.auth!.companyId]
      );
      const totalPaid = roundMoney(paidRes.rows[0]?.total_paid || 0);
      const remainingAfter = Math.max(0, roundMoney(lockedSale.totals.totalDue - totalPaid));

      let paymentStatus = 'partial';
      if (remainingAfter <= 0.01) {
        if (lockedSale.sale.status === 'pending') {
          await client.query(`SELECT public.complete_sale($1::UUID)`, [saleId]);
        }
        paymentStatus = 'paid';
      }

      const nextOrderStatus = order.status === 'received' ? 'accepted' : order.status;
      const paidAtIso = paymentStatus === 'paid' ? new Date().toISOString() : null;
      const updOrd = await client.query(
        `UPDATE public.qr_orders
         SET payment_status = $1,
             payment_method = $2,
             payment_reference = $3,
             paid_at = COALESCE($4::TIMESTAMPTZ, paid_at),
             status = $5,
             accepted_at = COALESCE(accepted_at, NOW())
         WHERE id = $6 AND company_id = $7
         RETURNING *`,
        [paymentStatus, data.paymentMethod, effectiveRef, paidAtIso, nextOrderStatus, order.id, req.auth!.companyId]
      );

      return {
        notFound: false,
        alreadyPaid: false,
        order: updOrd.rows[0],
        saleId,
        totalPaid,
        appliedAmount: split.appliedAmount,
        tenderedAmount: split.tenderedAmount,
        changeAmount: split.changeAmount,
        remainingDue: remainingAfter,
        paymentStatus,
      };
    });

    if (result.notFound) {
      res.status(404).json({ success: false, error: { code: 'ORDER_NOT_FOUND', message: 'Commande QR introuvable' } });
      return;
    }
    if (result.alreadyPaid) {
      res.status(409).json({
        success: false,
        error: { code: 'ALREADY_PAID', message: 'Cette commande QR a déjà été encaissée.' },
      });
      return;
    }

    res.status(200).json({
      success: true,
      message:
        result.paymentStatus === 'paid'
          ? 'Paiement enregistré, vente comptabilisée et stocks déduits atomiquement'
          : 'Acompte enregistré sur la commande',
      data: {
        ...result.order,
        order: result.order,
        saleId: result.saleId,
        totalPaid: result.totalPaid,
        appliedAmount: result.appliedAmount,
        tenderedAmount: result.tenderedAmount,
        changeAmount: result.changeAmount,
        remainingDue: result.remainingDue,
        paymentStatus: result.paymentStatus,
      },
    });
  } catch (error) {
    next(error);
  }
});

qrAdminRouter.post('/service-requests/:id/resolve', guard.perm('qr_orders:write'), async (req, res, next) => {
  try {
    const reqId = req.params.id;
    const updated = await withTenantContext(req.auth!, async (client) => {
      const rRes = await client.query(
        `UPDATE public.table_service_requests
         SET status = 'resolved', resolved_at = NOW()
         WHERE id = $1 AND company_id = $2
         RETURNING *`,
        [reqId, req.auth!.companyId]
      );
      return rRes.rows[0] || null;
    });

    if (!updated) {
      res.status(404).json({ success: false, error: 'Demande introuvable' });
      return;
    }

    res.json({ success: true, data: updated });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 4. STATISTIQUES ET ANALYSES COMMERCIALES DIGITALES (MODULE 10)
// -------------------------------------------------------------
qrAdminRouter.get('/analytics', guard.perm(['reports:read', 'dashboard:read', 'qr_orders:read']), async (req, res, next) => {
  try {
    const { period = 'month', startDate, endDate } = req.query;

    const stats = await withTenantContext(req.auth!, async (client) => {
      let dateFilterSql = `qo.created_at >= NOW() - INTERVAL '30 days'`;
      const params: any[] = [req.auth!.companyId];

      if (period === 'today') {
        dateFilterSql = `qo.created_at >= CURRENT_DATE`;
      } else if (period === 'yesterday') {
        dateFilterSql = `qo.created_at >= CURRENT_DATE - INTERVAL '1 day' AND qo.created_at < CURRENT_DATE`;
      } else if (period === 'week') {
        dateFilterSql = `qo.created_at >= NOW() - INTERVAL '7 days'`;
      } else if (period === 'custom' && startDate && endDate) {
        params.push(startDate, endDate);
        dateFilterSql = `qo.created_at >= $2::TIMESTAMPTZ AND qo.created_at <= $3::TIMESTAMPTZ`;
      }

      const summaryRes = await client.query(
        `SELECT
           COUNT(*)::INT AS total_orders,
           COUNT(*) FILTER (WHERE qo.order_type = 'takeaway')::INT AS takeaway_orders,
           COUNT(*) FILTER (WHERE qo.order_type <> 'takeaway')::INT AS dine_in_orders,
           COALESCE(SUM(qo.total_amount) FILTER (WHERE qo.status NOT IN ('rejected', 'cancelled')), 0) AS total_sold_amount,
           COALESCE((
             SELECT SUM(p.amount)
             FROM public.payments p
             JOIN public.qr_orders qo2 ON qo2.linked_sale_id = p.sale_id AND qo2.company_id = p.company_id
             WHERE qo2.company_id = $1
               AND qo2.status NOT IN ('rejected', 'cancelled')
               AND ${dateFilterSql.replace(/qo\./g, 'qo2.')}
           ), 0) AS total_collected_amount,
           ROUND(AVG(EXTRACT(EPOCH FROM (qo.ready_at - qo.accepted_at)) / 60) FILTER (
             WHERE qo.ready_at IS NOT NULL AND qo.accepted_at IS NOT NULL AND qo.ready_at >= qo.accepted_at
           ), 1) AS avg_prep_minutes
         FROM public.qr_orders qo
         WHERE qo.company_id = $1 AND ${dateFilterSql}`,
        params
      );

      const byStatusRes = await client.query(
        `SELECT qo.status, COUNT(*)::INT AS count, COALESCE(SUM(qo.total_amount), 0) AS amount
         FROM public.qr_orders qo
         WHERE qo.company_id = $1 AND ${dateFilterSql}
         GROUP BY qo.status`,
        params
      );

      const byTableRes = await client.query(
        `SELECT qo.table_code_snapshot AS table_code,
                qo.table_name_snapshot AS table_name,
                COUNT(*)::INT AS orders_count,
                COALESCE(SUM(qo.total_amount) FILTER (WHERE qo.status NOT IN ('rejected', 'cancelled')), 0) AS revenue
         FROM public.qr_orders qo
         WHERE qo.company_id = $1 AND ${dateFilterSql}
         GROUP BY qo.table_code_snapshot, qo.table_name_snapshot
         ORDER BY orders_count DESC, revenue DESC
         LIMIT 15`,
        params
      );

      const topProductsRes = await client.query(
        `SELECT qoi.product_name_snapshot AS product_name,
                SUM(qoi.quantity)::NUMERIC(14,2) AS total_qty,
                SUM(qoi.subtotal)::NUMERIC(14,2) AS total_revenue
         FROM public.qr_order_items qoi
         JOIN public.qr_orders qo ON qo.id = qoi.qr_order_id AND qo.company_id = qoi.company_id
         WHERE qo.company_id = $1
           AND qo.status NOT IN ('rejected', 'cancelled')
           AND ${dateFilterSql}
         GROUP BY qoi.product_name_snapshot
         ORDER BY total_qty DESC, total_revenue DESC
         LIMIT 10`,
        params
      );

      const topCategoriesRes = await client.query(
        `SELECT COALESCE(c.name, 'Autres') AS category_name,
                SUM(qoi.quantity)::NUMERIC(14,2) AS total_qty,
                SUM(qoi.subtotal)::NUMERIC(14,2) AS total_revenue
         FROM public.qr_order_items qoi
         JOIN public.qr_orders qo ON qo.id = qoi.qr_order_id AND qo.company_id = qoi.company_id
         JOIN public.products p ON p.id = qoi.product_id AND p.company_id = qoi.company_id
         LEFT JOIN public.categories c ON c.id = p.category_id AND c.company_id = p.company_id
         WHERE qo.company_id = $1
           AND qo.status NOT IN ('rejected', 'cancelled')
           AND ${dateFilterSql}
         GROUP BY COALESCE(c.name, 'Autres')
         ORDER BY total_revenue DESC`,
        params
      );

      const peakHoursRes = await client.query(
        `SELECT EXTRACT(HOUR FROM qo.created_at)::INT AS hour_of_day,
                COUNT(*)::INT AS orders_count
         FROM public.qr_orders qo
         WHERE qo.company_id = $1
           AND qo.status NOT IN ('rejected', 'cancelled')
           AND ${dateFilterSql}
         GROUP BY EXTRACT(HOUR FROM qo.created_at)::INT
         ORDER BY orders_count DESC`,
        params
      );

      const sumRow = summaryRes.rows[0] || {};
      const sold = parseFloat(sumRow.total_sold_amount || 0);
      const collected = parseFloat(sumRow.total_collected_amount || 0);
      const unpaid = Math.max(0, Math.round((sold - collected) * 100) / 100);
      const totalOrders = Number(sumRow.total_orders || 0);
      const servedOrders = (byStatusRes.rows || [])
        .filter((r: any) => r.status === 'served')
        .reduce((acc: number, r: any) => acc + Number(r.count || 0), 0);
      const cancelledOrRejectedOrders = (byStatusRes.rows || [])
        .filter((r: any) => r.status === 'cancelled' || r.status === 'rejected')
        .reduce((acc: number, r: any) => acc + Number(r.count || 0), 0);
      const activeOrdersForBasket = Math.max(0, totalOrders - cancelledOrRejectedOrders);
      const avgBasket = activeOrdersForBasket > 0 ? Math.round((sold / activeOrdersForBasket) * 100) / 100 : 0;

      return {
        summary: {
          totalOrders,
          takeawayOrders: Number(sumRow.takeaway_orders || 0),
          dineInOrders: Number(sumRow.dine_in_orders || 0),
          totalSoldAmount: sold,
          totalCollectedAmount: collected,
          remainingToPayAmount: unpaid,
          avgPrepMinutes: sumRow.avg_prep_minutes !== null ? parseFloat(sumRow.avg_prep_minutes) : null,
          total_orders: totalOrders,
          served_orders: servedOrders,
          cancelled_or_rejected_orders: cancelledOrRejectedOrders,
          paid_revenue: collected,
          unpaid_active_revenue: unpaid,
          average_basket: avgBasket,
          dine_in_orders: Number(sumRow.dine_in_orders || 0),
          takeaway_orders: Number(sumRow.takeaway_orders || 0),
        },
        byStatus: byStatusRes.rows,
        byTable: byTableRes.rows.map((t: any) => ({
          ...t,
          table_code_snapshot: t.table_code,
          table_name_snapshot: t.table_name,
        })),
        topTables: byTableRes.rows.map((t: any) => ({
          ...t,
          table_code_snapshot: t.table_code,
          table_name_snapshot: t.table_name,
        })),
        topProducts: topProductsRes.rows.map((p: any) => ({
          ...p,
          product_name_snapshot: p.product_name,
        })),
        topCategories: topCategoriesRes.rows,
        peakHours: peakHoursRes.rows,
      };
    });

    res.json({ success: true, data: stats });
  } catch (error) {
    next(error);
  }
});

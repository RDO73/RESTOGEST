import { assertProductSellable } from '../shared/availability.js';
import { auditQuantityExhausted } from '../catalog/catalog-audit.js';
import { auditActorOf } from '../../db/audit-context.js';
import { unitFor } from '../shared/units.js';
import { guard } from '../../auth/guard.js';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth-middleware.js';
import { withTenantContext } from '../../db/tenant-context.js';
import { DEFAULT_MAX_DISCOUNT_PCT, hasPermission, type PermissionKey } from '../../auth/permissions.js';
import {
  buildSaleReceiptPayload,
  computeSaleTotals,
  computeTenderedAndChange,
  createHttpError,
  fetchSaleStateWithLock,
  generateUniqueInvoiceNumber,
  insertSalePaymentRecord,
  normalizeDbPaymentMethod,
  resolveOpenCashSessionId,
  roundMoney,
} from './payment-calc.js';
import { classifyMobileMoney, paymentReference } from '../shared/payment-channels.js';
import { canSeeDrawerAmount, lockDrawerAndReadCash } from '../cash/cash.router.js';
import { writeAppAudit } from '../shared/app-audit.js';
import { formatMoneyText } from '../shared/money.js';

export const salesRouter = Router();

/** Lot C : masque les montants du jour du tableau de bord tant que la caisse est ouverte (hors propriétaire). */
function applyCashBlindToDashboard(m: Record<string, any>, period: string, start: string, end: string, today: string) {
  m.cashBlind = true;
  m.todayRevenue = null;
  m.todayVsYesterdayPct = null;
  m.total7d = null;
  m.total30d = null;
  const hideToday = (series: any[]) =>
    (series || []).map((p) => (p.date === today ? { ...p, revenue: null } : p));
  m.series7d = hideToday(m.series7d);
  m.series30d = hideToday(m.series30d);
  const includesToday =
    period === 'custom' && /^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end)
      ? start <= today && today <= end
      : true;
  if (!includesToday) return;
  m.periodRevenue = null;
  m.averageBasket = null;
  m.refundedOnCompleted = null;
  m.topProducts = (m.topProducts || []).map((tp: any) => ({ ...tp, revenue: null }));
  for (const k of Object.keys(m.serviceBreakdown || {})) m.serviceBreakdown[k] = { ...m.serviceBreakdown[k], revenue: null };
  m.paymentBreakdown = { ...m.paymentBreakdown, especes: null };
}

async function enrichInsufficientStockError(auth: any, error: any): Promise<any> {
  const msg = typeof error?.message === 'string' ? error.message : '';
  const match = msg.match(/Stock insuffisant pour le produit\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (!match || !auth) return error;
  try {
    const prodId = match[1];
    const row = await withTenantContext(auth, async (client) => {
      const r = await client.query(
        `SELECT p.name, p.unit, COALESCE(sl.current_quantity, 0) AS qty
         FROM public.products p
         LEFT JOIN public.stock_levels sl ON sl.product_id = p.id AND sl.company_id = p.company_id
         WHERE p.id = $1`,
        [prodId]
      );
      return r.rows[0] || null;
    });
    if (row?.name) {
      const qtyNum = Number(row.qty || 0);
      const qtyLabel = Number.isInteger(qtyNum) ? String(qtyNum) : qtyNum.toFixed(2);
      return createHttpError(
        422,
        `Stock insuffisant pour « ${row.name} » (disponible : ${qtyLabel} ${unitFor(qtyNum, row.unit)}).`,
        'INSUFFICIENT_STOCK'
      );
    }
  } catch {
    // Fallback to original error if lookup fails
  }
  return error;
}

function parsePagination(rawLimit: unknown, rawOffset: unknown, defaultLimit = 50): { limit: number; offset: number } {
  const parsedLimit = Number.parseInt(String(rawLimit ?? ''), 10);
  const parsedOffset = Number.parseInt(String(rawOffset ?? ''), 10);
  return {
    limit: Math.min(200, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : defaultLimit)),
    offset: Math.max(0, Number.isFinite(parsedOffset) ? parsedOffset : 0),
  };
}

/**
 * Lot 1 / étape 1 (M2) : un compte qui ne fait que prendre des commandes (serveur)
 * ne lit que les ventes en cours et ses propres ventes. Les rôles d'encaissement,
 * de caisse ou de pilotage lisent toutes les ventes de l'établissement.
 */
const READ_ALL_SALES_PERMISSIONS: PermissionKey[] = ['pos:pay', 'cash:read', 'cash:write', 'reports:read', 'dashboard:read'];

function canReadAllSales(auth: any): boolean {
  return hasPermission(auth?.permissions, READ_ALL_SALES_PERMISSIONS, auth?.role);
}

/**
 * Prix d'une ligne de vente. Le prix du catalogue s'applique toujours ; un prix différent
 * (prix libre) n'est accepté que d'un compte disposant de sales:discount_override,
 * sinon la demande est refusée avec une erreur claire plutôt que d'encaisser un autre montant
 * que celui affiché à la caisse.
 */
function resolveLineUnitPrice(auth: any, product: { name: string; selling_price: unknown }, requested: number | undefined): number {
  const cataloguePrice = roundMoney(product.selling_price);
  if (requested === undefined) return cataloguePrice;
  const askedPrice = roundMoney(requested);
  if (Math.abs(askedPrice - cataloguePrice) < 0.005) return cataloguePrice;
  if (hasPermission(auth?.permissions, 'sales:discount_override', auth?.role)) return askedPrice;
  throw createHttpError(
    403,
    `Le prix de « ${product.name} » (${askedPrice}) diffère du prix du catalogue (${cataloguePrice}). Seul un gérant peut modifier un prix ; si le prix vient de changer, actualisez la caisse.`,
    'PRICE_OVERRIDE_NOT_ALLOWED', 'unitPrice'
  );
}

/**
 * Lot 1 / étape 1 (M4) : au-delà de DEFAULT_MAX_DISCOUNT_PCT % du sous-total, une remise
 * ne peut être finalisée que par un compte disposant de sales:discount_override.
 */
function assertDiscountAllowed(auth: any, subtotal: number, discountAmount: number): void {
  const discount = Number(discountAmount || 0);
  if (!(discount > 0)) return;
  if (hasPermission(auth?.permissions, 'sales:discount_override', auth?.role)) return;
  const base = Number(subtotal || 0);
  const ratio = base > 0 ? (discount / base) * 100 : 100;
  // Étape 2 : plafond individuel de l'affectation (fixé par le propriétaire), sinon 10 %.
  const cap =
    typeof auth?.maxDiscountPct === 'number' && Number.isFinite(auth.maxDiscountPct)
      ? auth.maxDiscountPct
      : DEFAULT_MAX_DISCOUNT_PCT;
  if (ratio > cap + 1e-9) {
    throw createHttpError(
      403,
      `Remise de ${ratio.toFixed(1)} % : au-delà de ${cap} %, la validation d'un gérant est requise.`,
      'DISCOUNT_APPROVAL_REQUIRED', 'discountAmount'
    );
  }
}

/**
 * Ticket ouvert (table, ticket en attente) : la remise enregistrée doit déjà respecter le sous-total
 * et le plafond de l'utilisateur, pour qu'aucune addition ne circule avec une remise non autorisée.
 * Appelé après la modification, dans la même transaction : une erreur l'annule.
 */
async function assertOpenSaleDiscountWithinCap(client: any, auth: any, saleId: string): Promise<void> {
  const locked = await fetchSaleStateWithLock(client, saleId);
  if (!locked || locked.sale.status !== 'pending') return;
  const { subtotal, discountAmount } = locked.totals;
  if (!(discountAmount > 0)) return;
  if (discountAmount > subtotal + 1e-9) {
    throw createHttpError(
      400,
      'La remise ne peut pas dépasser le sous-total des articles.',
      'DISCOUNT_EXCEEDS_SUBTOTAL', 'discountAmount'
    );
  }
  assertDiscountAllowed(auth, subtotal, discountAmount);
}

salesRouter.use(requireAuth);
// Étape 3 (D1) : chaque route déclare sa règle avec guard() (permissions et lecture seule).

// -------------------------------------------------------------
// 0. INDICATEURS COMPLETS DU TABLEAU DE BORD (100% OPÉRATIONS RÉELLES VALIDÉES)
// -------------------------------------------------------------
function detectServiceModeFromNotes(notes: string | null | undefined): 'dine_in' | 'takeaway' | 'delivery' {
  if (!notes) return 'dine_in';
  const idx = notes.indexOf('RG_META:');
  if (idx >= 0) {
    try {
      const jsonStr = notes.slice(idx + 'RG_META:'.length).split('\n')[0];
      const parsed = JSON.parse(jsonStr);
      if (parsed?.serviceMode === 'delivery') return 'delivery';
      if (parsed?.serviceMode === 'takeaway') return 'takeaway';
      return 'dine_in';
    } catch {
      // ignore malformed meta
    }
  }
  return 'dine_in';
}

function classifyPaymentChannel(
  method: string,
  reference: string | null | undefined
): 'especes' | 'wave' | 'orangeMoney' | 'freeMoney' | 'mtnMomo' | 'otherMobileMoney' | 'carteBancaire' | 'autres' {
  const m = String(method || '').toLowerCase();
  if (m === 'cash') return 'especes';
  if (m === 'card') return 'carteBancaire';
  if (m === 'mobile_money') return classifyMobileMoney(reference);
  return 'autres';
}

salesRouter.get('/dashboard-metrics', guard.perm(['dashboard:read', 'reports:read']), async (req, res, next) => {
  try {
    const rawPeriod = String(req.query.period || 'all').trim().toLowerCase();
    const rawStart = req.query.startDate ? String(req.query.startDate).trim() : '';
    const rawEnd = req.query.endDate ? String(req.query.endDate).trim() : '';

    const metrics = await withTenantContext(req.auth!, async (client) => {
      const nowRes = await client.query(`SELECT CURRENT_DATE::TEXT AS today_str, (CURRENT_DATE - 1)::TEXT AS yesterday_str`);
      const todayStr: string = nowRes.rows[0].today_str;
      const yesterdayStr: string = nowRes.rows[0].yesterday_str;

      // 1. CA Aujourd'hui vs Veille (uniquement ventes status = 'completed')
      const dayCmpRes = await client.query(
        `SELECT
           COALESCE(SUM(CASE WHEN COALESCE(s.completed_at, s.created_at)::DATE = CURRENT_DATE THEN s.total_amount ELSE 0 END), 0) AS today_revenue,
           COUNT(CASE WHEN COALESCE(s.completed_at, s.created_at)::DATE = CURRENT_DATE THEN 1 END)::INT AS today_tickets,
           COALESCE(SUM(CASE WHEN COALESCE(s.completed_at, s.created_at)::DATE = (CURRENT_DATE - 1) THEN s.total_amount ELSE 0 END), 0) AS yesterday_revenue,
           COUNT(CASE WHEN COALESCE(s.completed_at, s.created_at)::DATE = (CURRENT_DATE - 1) THEN 1 END)::INT AS yesterday_tickets
         FROM public.sales s
         WHERE s.company_id = $1 AND s.status = 'completed'`,
        [req.auth!.companyId]
      );
      const todayRevenue = roundMoney(dayCmpRes.rows[0]?.today_revenue || 0);
      const todayTickets = Number(dayCmpRes.rows[0]?.today_tickets || 0);
      const yesterdayRevenue = roundMoney(dayCmpRes.rows[0]?.yesterday_revenue || 0);
      const yesterdayTickets = Number(dayCmpRes.rows[0]?.yesterday_tickets || 0);
      const todayVsYesterdayPct =
        yesterdayRevenue > 0
          ? Math.round(((todayRevenue - yesterdayRevenue) / yesterdayRevenue) * 1000) / 10
          : todayRevenue > 0
            ? 100
            : 0;

      // 2. Courbe quotidienne sur 30 jours (et extraction des 7 derniers jours)
      const daily30Res = await client.query(
        `SELECT
           gs.day::DATE::TEXT AS day_iso,
           TO_CHAR(gs.day::DATE, 'DD/MM') AS day_label,
           COALESCE(SUM(s.total_amount), 0) AS revenue,
           COUNT(s.id)::INT AS tickets
         FROM generate_series(CURRENT_DATE - INTERVAL '29 days', CURRENT_DATE, INTERVAL '1 day') AS gs(day)
         LEFT JOIN public.sales s
           ON s.company_id = $1
          AND s.status = 'completed'
          AND COALESCE(s.completed_at, s.created_at)::DATE = gs.day::DATE
         GROUP BY gs.day
         ORDER BY gs.day ASC`,
        [req.auth!.companyId]
      );

      const series30d = daily30Res.rows.map((r: any) => ({
        date: r.day_iso,
        label: r.day_label,
        revenue: roundMoney(r.revenue || 0),
        tickets: Number(r.tickets || 0),
      }));
      const series7d = series30d.slice(-7);
      const total7d = roundMoney(series7d.reduce((acc, d) => acc + d.revenue, 0));
      const total30d = roundMoney(series30d.reduce((acc, d) => acc + d.revenue, 0));

      // 3. Filtre de période appliqué aux indicateurs détaillés (Panier moyen, Top 5, Modes service, Paiements nets)
      const dateParams: any[] = [req.auth!.companyId];
      let dateClause = '';
      if (rawPeriod === 'custom' && /^\d{4}-\d{2}-\d{2}$/.test(rawStart) && /^\d{4}-\d{2}-\d{2}$/.test(rawEnd)) {
        dateParams.push(rawStart, rawEnd);
        dateClause = ` AND COALESCE(s.completed_at, s.created_at)::DATE BETWEEN $2::DATE AND $3::DATE`;
      } else if (rawPeriod === 'today') {
        dateClause = ` AND COALESCE(s.completed_at, s.created_at)::DATE = CURRENT_DATE`;
      } else if (rawPeriod === '7d') {
        dateClause = ` AND COALESCE(s.completed_at, s.created_at)::DATE >= (CURRENT_DATE - INTERVAL '6 days')::DATE`;
      } else if (rawPeriod === '30d') {
        dateClause = ` AND COALESCE(s.completed_at, s.created_at)::DATE >= (CURRENT_DATE - INTERVAL '29 days')::DATE`;
      }

      const salesFilteredRes = await client.query(
        `SELECT s.id, s.total_amount, s.notes, s.status
         FROM public.sales s
         WHERE s.company_id = $1${dateClause}`,
        dateParams
      );

      let periodRevenue = 0;
      let periodTickets = 0;
      let cancelledCount = 0;
      const serviceBreakdown = {
        dine_in: { label: 'Sur place', count: 0, revenue: 0 },
        takeaway: { label: 'À emporter', count: 0, revenue: 0 },
        delivery: { label: 'Livraison', count: 0, revenue: 0 },
      };

      for (const s of salesFilteredRes.rows) {
        if (s.status === 'cancelled') {
          cancelledCount++;
          continue;
        }
        if (s.status !== 'completed') {
          // Ne jamais mélanger les ventes en attente (pending) dans le CA ou les encaissements réalisés
          continue;
        }
        const amt = roundMoney(s.total_amount || 0);
        periodRevenue = roundMoney(periodRevenue + amt);
        periodTickets++;
        const mode = detectServiceModeFromNotes(s.notes);
        serviceBreakdown[mode].count++;
        serviceBreakdown[mode].revenue = roundMoney(serviceBreakdown[mode].revenue + amt);
      }

      const averageBasket = periodTickets > 0 ? roundMoney(periodRevenue / periodTickets) : 0;

      // 4. Top 5 des produits les plus vendus sur la période (uniquement ventes completed)
      const topProdRes = await client.query(
        `SELECT
           p.id AS product_id,
           p.name AS product_name,
           p.unit,
           COALESCE(SUM(si.quantity), 0) AS total_qty,
           COALESCE(SUM(si.subtotal), 0) AS total_revenue
         FROM public.sale_items si
         JOIN public.sales s ON s.id = si.sale_id AND s.company_id = si.company_id
         JOIN public.products p ON p.id = si.product_id AND p.company_id = si.company_id
         WHERE s.company_id = $1
           AND s.status = 'completed'${dateClause}
         GROUP BY p.id, p.name, p.unit
         ORDER BY total_revenue DESC, total_qty DESC
         LIMIT 5`,
        dateParams
      );

      const topProducts = topProdRes.rows.map((r: any) => ({
        productId: r.product_id,
        productName: r.product_name,
        unit: r.unit || 'pièce',
        quantitySold: Number(Number(r.total_qty || 0).toFixed(3)),
        revenue: roundMoney(r.total_revenue || 0),
      }));

      // 5. Répartition nette des encaissements réalisés par moyen de paiement (ventes completed uniquement, remboursements déduits)
      const payRes = await client.query(
        `SELECT pay.payment_method, pay.reference, pay.amount
         FROM public.payments pay
         JOIN public.sales s ON s.id = pay.sale_id AND s.company_id = pay.company_id
         WHERE s.company_id = $1
           AND s.status = 'completed'${dateClause}`,
        dateParams
      );

      const refundRes = await client.query(
        `SELECT rf.refund_method, rf.amount
         FROM public.refunds rf
         JOIN public.sales s ON s.id = rf.sale_id AND s.company_id = rf.company_id
         WHERE s.company_id = $1
           AND s.status = 'completed'${dateClause}`,
        dateParams
      );

      const paymentBreakdown = {
        especes: 0,
        wave: 0,
        orangeMoney: 0,
        freeMoney: 0,
        mtnMomo: 0,
        otherMobileMoney: 0,
        carteBancaire: 0,
        autres: 0,
      };
      for (const p of payRes.rows) {
        const ch = classifyPaymentChannel(p.payment_method, p.reference);
        paymentBreakdown[ch] = roundMoney(paymentBreakdown[ch] + roundMoney(p.amount || 0));
      }
      let refundedOnCompleted = 0;
      for (const rf of refundRes.rows) {
        const amt = roundMoney(rf.amount || 0);
        refundedOnCompleted = roundMoney(refundedOnCompleted + amt);
        const ch = classifyPaymentChannel(rf.refund_method, null);
        paymentBreakdown[ch] = Math.max(0, roundMoney(paymentBreakdown[ch] - amt));
      }

      const result: Record<string, any> = {
        todayStr,
        yesterdayStr,
        todayRevenue,
        todayTickets,
        yesterdayRevenue,
        yesterdayTickets,
        todayVsYesterdayPct,
        total7d,
        total30d,
        series7d,
        series30d,
        period: rawPeriod,
        startDate: rawStart || null,
        endDate: rawEnd || null,
        periodRevenue,
        periodTickets,
        averageBasket,
        cancelledCount,
        refundedOnCompleted,
        topProducts,
        serviceBreakdown,
        paymentBreakdown,
      };

      // Lot C : caisse ouverte → seul le propriétaire voit les montants du jour. Pour les autres (gérant…),
      // les espèces du jour et tout total qui permettrait de les retrouver (CA du jour ou de la période,
      // panier moyen, montants par mode de service ou par produit) sont masqués jusqu'à la clôture.
      // Restent visibles : nombres de tickets, quantités vendues, Wave / Orange Money / carte / autres.
      if (!canSeeDrawerAmount(req.auth)) {
        const open = await client.query(`SELECT 1 FROM public.cash_sessions WHERE status = 'open' LIMIT 1`);
        if (open.rows.length > 0) applyCashBlindToDashboard(result, rawPeriod, rawStart, rawEnd, todayStr);
      }
      return result;
    });

    res.json({ success: true, data: metrics });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 1. LISTE DES VENTES AVEC FILTRES AVANCÉS
// -------------------------------------------------------------
salesRouter.get('/', guard.perm(['dashboard:read', 'pos:read', 'reports:read', 'tables:read', 'cash:read']), async (req, res, next) => {
  try {
    const { status, customerId, cashSessionId, startDate, endDate, limit = '50', offset = '0' } = req.query;

    const sales = await withTenantContext(req.auth!, async (client) => {
      let query = `
        SELECT s.id, s.invoice_number, s.status, s.notes, s.subtotal, s.tax_amount,
               s.discount_amount, COALESCE(s.delivery_fee, 0) AS delivery_fee, s.total_amount,
               s.created_at, s.completed_at,
               c.id as customer_id, c.full_name as customer_name, c.phone as customer_phone,
               u.full_name as server_name,
               cs.id as cash_session_id,
               COALESCE((SELECT SUM(amount) FROM public.payments WHERE sale_id = s.id), 0) as paid_amount,
               COALESCE((SELECT SUM(change_amount) FROM public.payments WHERE sale_id = s.id), 0) as change_amount,
               COUNT(si.id)::INT as total_items_count,
               COALESCE(SUM(si.subtotal), 0) as items_subtotal
        FROM public.sales s
        LEFT JOIN public.customers c ON c.id = s.customer_id
        LEFT JOIN public.users u ON u.id = s.user_id
        LEFT JOIN public.cash_sessions cs ON cs.id = s.cash_session_id
        LEFT JOIN public.sale_items si ON si.sale_id = s.id
        WHERE 1=1
      `;
      const params: any[] = [];

      if (!canReadAllSales(req.auth)) {
        params.push(req.auth!.userId);
        query += ` AND (s.status = 'pending' OR s.user_id = $${params.length})`;
      }

      if (status) {
        params.push(status);
        query += ` AND s.status = $${params.length}`;
      }

      if (customerId) {
        params.push(customerId);
        query += ` AND s.customer_id = $${params.length}`;
      }

      if (cashSessionId) {
        params.push(cashSessionId);
        query += ` AND s.cash_session_id = $${params.length}`;
      }

      if (startDate) {
        params.push(startDate);
        query += ` AND s.created_at >= $${params.length}`;
      }

      if (endDate) {
        params.push(endDate);
        query += ` AND s.created_at <= $${params.length}`;
      }

      query += ` GROUP BY s.id, s.notes, c.id, c.full_name, c.phone, u.full_name, cs.id ORDER BY s.created_at DESC`;

      const page = parsePagination(limit, offset, 50);
      params.push(page.limit);
      query += ` LIMIT $${params.length}`;

      params.push(page.offset);
      query += ` OFFSET $${params.length}`;

      const result = await client.query(query, params);
      // Commande en attente : son total n'est enregistré qu'à l'encaissement. Pour l'affichage, on donne
      // le montant de la note en cours (live_total), calculé comme au ticket. Aucune donnée modifiée.
      const hasPending = result.rows.some((r: any) => r.status === 'pending');
      let taxRate = 0;
      if (hasPending) {
        const comp = await client.query(`SELECT default_tax_rate FROM public.companies WHERE id = $1`, [req.auth!.companyId]);
        taxRate = parseFloat(comp.rows[0]?.default_tax_rate || 0);
      }
      return result.rows.map((r: any) => {
        const { items_subtotal, ...row } = r;
        if (row.status !== 'pending') return row;
        const t = computeSaleTotals({
          subtotal: parseFloat(items_subtotal || 0),
          discountAmount: parseFloat(row.discount_amount || 0),
          deliveryFee: parseFloat(row.delivery_fee || 0),
          taxRate,
          paidAmount: parseFloat(row.paid_amount || 0),
        });
        return { ...row, live_total: t.totalDue };
      });
    });

    res.json({ success: true, data: sales });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 2. DÉTAIL D'UNE VENTE
// -------------------------------------------------------------
salesRouter.get('/:id', guard.perm(['dashboard:read', 'pos:read', 'reports:read', 'tables:read', 'cash:read']), async (req, res, next) => {
  try {
    const saleId = req.params.id;
    const sale = await withTenantContext(req.auth!, async (client) => {
      // Requêtes successives : une connexion n'exécute qu'une requête à la fois.
      const saleRes = await client.query(
        `SELECT s.*, c.full_name as customer_name, c.phone as customer_phone, u.full_name as server_name
         FROM public.sales s
         LEFT JOIN public.customers c ON c.id = s.customer_id
         LEFT JOIN public.users u ON u.id = s.user_id
         WHERE s.id = $1`,
        [saleId]
      );
      const compRes = await client.query(`SELECT default_tax_rate FROM public.companies WHERE id = $1`, [req.auth!.companyId]);

      if (saleRes.rows.length === 0) {
        return null;
      }
      if (
        !canReadAllSales(req.auth) &&
        saleRes.rows[0].status !== 'pending' &&
        String(saleRes.rows[0].user_id || '') !== String(req.auth!.userId)
      ) {
        return null;
      }

      const itemsRes = await client.query(
        `SELECT si.*, p.name as product_name, p.unit, p.inventory_tracking
         FROM public.sale_items si
         JOIN public.products p ON p.id = si.product_id
         WHERE si.sale_id = $1
         ORDER BY si.created_at ASC`,
        [saleId]
      );

      const paymentsRes = await client.query(
        `SELECT * FROM public.payments WHERE sale_id = $1 ORDER BY paid_at ASC`,
        [saleId]
      );

      const rawSubtotal = itemsRes.rows.reduce((sum, it) => sum + parseFloat(it.subtotal || 0), 0);
      const paidAmount = paymentsRes.rows.reduce((sum, p) => sum + parseFloat(p.amount || 0), 0);
      const totals = computeSaleTotals({
        subtotal: saleRes.rows[0].status === 'pending' ? rawSubtotal : parseFloat(saleRes.rows[0].subtotal || rawSubtotal),
        discountAmount: parseFloat(saleRes.rows[0].discount_amount || 0),
        deliveryFee: parseFloat(saleRes.rows[0].delivery_fee || 0),
        taxRate: parseFloat(compRes.rows[0]?.default_tax_rate || 0),
        paidAmount,
      });

      return {
        ...saleRes.rows[0],
        delivery_fee: parseFloat(saleRes.rows[0].delivery_fee || 0),
        paidAmount,
        remainingAmount: totals.remainingDue,
        computedTotals: totals,
        items: itemsRes.rows,
        payments: paymentsRes.rows,
      };
    });

    if (!sale) {
      res.status(404).json({ success: false, error: 'Vente introuvable' });
      return;
    }

    res.json({ success: true, data: sale });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 3. CRÉATION D'UNE NOUVELLE VENTE (STATUT DRAFT / PENDING)
// -------------------------------------------------------------
salesRouter.post('/', guard.perm('pos:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      customerId: z.string().uuid().optional(),
      cashSessionId: z.string().uuid().optional(),
      notes: z.string().optional(),
      discountAmount: z.number().min(0).default(0),
      deliveryFee: z.number().min(0).default(0),
    });
    const data = schema.parse(req.body);
    // Ticket encore vide : sans le droit de dépasser le plafond, aucune remise ne peut être posée à ce stade
    // (elle s'enregistre après l'ajout des articles, via PUT /:id, et y est contrôlée).
    assertDiscountAllowed(req.auth, 0, data.discountAmount);

    const sale = await withTenantContext(req.auth!, async (client) => {
      const sessionId = await resolveOpenCashSessionId(client, data.cashSessionId || null);
      const invoiceNumber = generateUniqueInvoiceNumber('FAC');

      const result = await client.query(
        `INSERT INTO public.sales (company_id, user_id, customer_id, cash_session_id, invoice_number, notes, discount_amount, delivery_fee, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
         RETURNING *`,
        [
          req.auth!.companyId,
          req.auth!.userId,
          data.customerId || null,
          sessionId,
          invoiceNumber,
          data.notes || null,
          roundMoney(data.discountAmount),
          roundMoney(data.deliveryFee),
        ]
      );
      return result.rows[0];
    });

    res.status(201).json({ success: true, data: sale });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 3B. VENTE EXPRESS ATOMIQUE (Création + Articles + Paiement(s) + Finalisation)
// -------------------------------------------------------------
const expressPaymentLineSchema = z.object({
  paymentMethod: z.enum(['cash', 'card', 'mobile_money', 'wave', 'orange_money', 'free_money', 'mtn_momo', 'transfer', 'check', 'other']),
  amount: z.number().positive({ message: 'Le montant encaissé doit être supérieur à 0' }),
  tenderedAmount: z.number().positive().optional(),
  reference: z.string().max(120).optional().nullable(),
});

const expressCheckoutBodySchema = z.object({
  customerId: z.string().uuid().optional().nullable(),
  cashSessionId: z.string().uuid().optional().nullable(),
  notes: z.string().optional().nullable(),
  discountAmount: z.number().min(0).optional(),
  deliveryFee: z.number().min(0).optional(),
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        quantity: z.number().positive({ message: 'La quantité doit être strictement positive' }),
        unitPrice: z.number().min(0).optional(),
        notes: z.string().optional().nullable(),
      })
    )
    .min(1, { message: 'Ajoutez au moins un article avant d’encaisser.' }),
  paymentMethod: z
    .enum(['cash', 'card', 'mobile_money', 'wave', 'orange_money', 'free_money', 'mtn_momo', 'transfer', 'check', 'other'])
    .optional(),
  amount: z.number().positive().optional(),
  tenderedAmount: z.number().positive().optional(),
  reference: z.string().max(120).optional().nullable(),
  payments: z.array(expressPaymentLineSchema).optional(),
  // Clé générée par la caisse pour un panier : un nouvel envoi après un délai réseau
  // dépassé ne crée jamais une seconde vente encaissée.
  idempotencyKey: z
    .string()
    .regex(/^[A-Za-z0-9-]{8,80}$/, 'Clé d’idempotence invalide')
    .optional()
    .nullable(),
});

const SALE_META_PREFIX = 'RG_META:';
/** Lot D (D5) : statut d'une vente en français dans les messages (jamais le code anglais). */
const SALE_STATUS_FR: Record<string, string> = { draft: 'brouillon', pending: 'en attente', completed: 'validée', cancelled: 'annulée' };
const saleStatusFr = (s: unknown) => SALE_STATUS_FR[String(s)] || 'inconnu';

/** Ajoute la clé d'idempotence aux métadonnées RG_META de la vente (aucune colonne supplémentaire). */
function attachExpressKeyToNotes(notes: string | null | undefined, key: string): string {
  const raw = notes || '';
  if (raw.startsWith(SALE_META_PREFIX)) {
    try {
      const meta = JSON.parse(raw.slice(SALE_META_PREFIX.length));
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        return `${SALE_META_PREFIX}${JSON.stringify({ ...meta, expressKey: key })}`;
      }
    } catch {
      // notes non JSON : conservées comme note libre ci-dessous
    }
  }
  return `${SALE_META_PREFIX}${JSON.stringify({ freeNote: raw, expressKey: key })}`;
}

async function applyMultiOrSinglePaymentsAndComplete(
  client: any,
  params: {
    auth: any;
    companyId: string;
    saleId: string;
    preferredCashSessionId?: string | null;
    paymentLines: Array<{
      paymentMethod: string;
      amount?: number;
      tenderedAmount?: number;
      reference?: string | null;
    }>;
  }
) {
  const locked = await fetchSaleStateWithLock(client, params.saleId);
  if (!locked) {
    throw createHttpError(404, 'Vente introuvable', 'SALE_NOT_FOUND');
  }
  if (locked.sale.status !== 'pending') {
    throw createHttpError(
      409,
      `Impossible d'encaisser cette vente : elle est ${saleStatusFr(locked.sale.status)}.`,
      'SALE_NOT_PENDING'
    );
  }
  if (locked.totals.subtotal <= 0) {
    throw createHttpError(400, 'Impossible de valider une vente sans articles.', 'EMPTY_SALE');
  }
  if (locked.totals.discountAmount > locked.totals.subtotal) {
    throw createHttpError(
      400,
      'La remise ne peut pas dépasser le sous-total des articles.',
      'DISCOUNT_EXCEEDS_SUBTOTAL', 'discountAmount'
    );
  }
  assertDiscountAllowed(params.auth, locked.totals.subtotal, locked.totals.discountAmount);

  let cashSessionId = await resolveOpenCashSessionId(
    client,
    params.preferredCashSessionId || locked.sale.cash_session_id || null
  );
  if (cashSessionId && locked.sale.cash_session_id !== cashSessionId) {
    await client.query(
      `UPDATE public.sales SET cash_session_id = COALESCE(cash_session_id, $1) WHERE id = $2`,
      [cashSessionId, params.saleId]
    );
  }

  let remaining = locked.totals.remainingDue;
  const insertedPayments: any[] = [];

  if (remaining > 0) {
    if (!params.paymentLines || params.paymentLines.length === 0) {
      throw createHttpError(400, 'Veuillez indiquer le mode et le montant du règlement.', 'PAYMENT_REQUIRED', 'amount');
    }

    // Traiter les modes non-espèces en premier pour calculer exactement le reste espèces + rendu monnaie
    const normalizedLines = params.paymentLines.map((line) => {
      const norm = normalizeDbPaymentMethod(line.paymentMethod);
      const raw = roundMoney(line.tenderedAmount ?? line.amount ?? 0);
      return {
        ...norm,
        rawAmount: raw,
        reference: paymentReference(norm.inferredReference, line.reference),
      };
    });
    const orderedLines = [
      ...normalizedLines.filter((l) => l.paymentMethod !== 'cash'),
      ...normalizedLines.filter((l) => l.paymentMethod === 'cash'),
    ];

    for (const line of orderedLines) {
      const split = computeTenderedAndChange({
        paymentMethod: line.paymentMethod,
        rawAmount: line.rawAmount,
        remainingDue: remaining,
      });
      const payRow = await insertSalePaymentRecord(client, {
        companyId: params.companyId,
        saleId: params.saleId,
        cashSessionId,
        paymentMethod: line.paymentMethod,
        appliedAmount: split.appliedAmount,
        tenderedAmount: split.tenderedAmount,
        changeAmount: split.changeAmount,
        reference: line.reference,
      });
      insertedPayments.push(payRow);
      remaining = Math.max(0, roundMoney(remaining - split.appliedAmount));
    }
  }

  if (remaining > 0.01) {
    throw createHttpError(
      400,
      `Montant encaissé insuffisant : il manque ${remaining.toFixed(0)} pour finaliser le ticket.`,
      'INSUFFICIENT_PAYMENT', 'amount'
    );
  }

  await client.query(`SELECT public.complete_sale($1::UUID)`, [params.saleId]);
  const receipt = await buildSaleReceiptPayload(client, params.companyId, params.saleId);
  return { receipt, insertedPayments };
}

salesRouter.post('/express', guard.perm(['pos:pay', 'cash:write']), async (req, res, next) => {
  try {
    const data = expressCheckoutBodySchema.parse(req.body);
    const paymentLines =
      data.payments && data.payments.length > 0
        ? data.payments
        : data.paymentMethod && (data.tenderedAmount !== undefined || data.amount !== undefined)
          ? [
            {
              paymentMethod: data.paymentMethod,
              amount: data.amount,
              tenderedAmount: data.tenderedAmount,
              reference: data.reference ?? null,
            },
          ]
          : [];

    if (paymentLines.length === 0) {
      res.status(400).json({
        success: false,
        error: {
          code: 'PAYMENT_REQUIRED',
          message: 'Veuillez sélectionner un mode de paiement et saisir le montant encaissé.',
        },
      });
      return;
    }

    const idemKey = data.idempotencyKey || null;
    const exhausted = new Map<string, string>();

    const result = await withTenantContext(req.auth!, async (client) => {
      if (idemKey) {
        // Sérialise les envois concurrents de la même clé, puis rejoue la vente déjà encaissée
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `sale-express:${req.auth!.companyId}:${idemKey}`,
        ]);
        const existingRes = await client.query(
          `SELECT id, status, invoice_number
           FROM public.sales
           WHERE company_id = $1
             AND created_at > NOW() - INTERVAL '2 days'
             AND notes LIKE $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [req.auth!.companyId, `%"expressKey":"${idemKey}"%`]
        );
        if (existingRes.rows.length > 0) {
          const existing = existingRes.rows[0];
          if (existing.status === 'completed') {
            return {
              idempotentReplay: true,
              receipt: await buildSaleReceiptPayload(client, req.auth!.companyId, existing.id),
            };
          }
          throw createHttpError(
            409,
            `Ce panier a déjà été enregistré (vente ${existing.invoice_number}, statut : ${saleStatusFr(existing.status)}). Vérifiez l’historique des ventes avant de réencaisser.`,
            'EXPRESS_ALREADY_PROCESSED'
          );
        }
      }

      const sessionId = await resolveOpenCashSessionId(client, data.cashSessionId || null);
      const invoiceNumber = generateUniqueInvoiceNumber('FAC');

      const saleRes = await client.query(
        `INSERT INTO public.sales (
           company_id, user_id, customer_id, cash_session_id,
           invoice_number, notes, discount_amount, delivery_fee, status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
         RETURNING *`,
        [
          req.auth!.companyId,
          req.auth!.userId,
          data.customerId || null,
          sessionId,
          invoiceNumber,
          idemKey ? attachExpressKeyToNotes(data.notes, idemKey) : data.notes || null,
          roundMoney(data.discountAmount ?? 0),
          roundMoney(data.deliveryFee ?? 0),
        ]
      );
      const sale = saleRes.rows[0];

      // Validation et insertion ordonnée de chaque article vendable
      for (const item of data.items) {
        const prodRes = await client.query(
          `SELECT id, name, selling_price, is_active, product_type
           FROM public.products WHERE id = $1`,
          [item.productId]
        );
        if (prodRes.rows.length === 0) {
          throw createHttpError(404, 'Produit introuvable', 'PRODUCT_NOT_FOUND');
        }
        const prod = prodRes.rows[0];
        if (prod.is_active === false) {
          throw createHttpError(
            409,
            `Le produit « ${prod.name} » est archivé et ne peut plus être vendu.`,
            'PRODUCT_ARCHIVED'
          );
        }
        if (!['finished_good', 'service'].includes(prod.product_type)) {
          throw createHttpError(
            400,
            `« ${prod.name} » est une matière première / semi-fini et ne peut pas être encaissé au comptoir.`,
            'INVALID_POS_PRODUCT_TYPE'
          );
        }
        // Lot D (D4) : « Indisponible » / quantité disponible (verrou par produit, reste recalculé).
        const left = await assertProductSellable(client, req.auth!.companyId, item.productId, item.quantity);
        if (left === 0) exhausted.set(item.productId, prod.name);
        const unitPrice = resolveLineUnitPrice(req.auth, prod, item.unitPrice);
        const subtotal = roundMoney(item.quantity * unitPrice);
        await client.query(
          `INSERT INTO public.sale_items (company_id, sale_id, product_id, quantity, unit_price, subtotal, notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [req.auth!.companyId, sale.id, item.productId, item.quantity, unitPrice, subtotal, item.notes || null]
        );
      }

      const completed = await applyMultiOrSinglePaymentsAndComplete(client, {
        auth: req.auth,
        companyId: req.auth!.companyId,
        saleId: sale.id,
        preferredCashSessionId: sessionId,
        paymentLines,
      });
      return { ...completed, idempotentReplay: false };
    });
    if (exhausted.size > 0) {
      await auditQuantityExhausted(req.auth!.companyId, auditActorOf(req as any), [...exhausted].map(([id, name]) => ({ id, name })));
    }

    res.status(result.idempotentReplay ? 200 : 201).json({
      success: true,
      message: result.idempotentReplay
        ? 'Vente déjà encaissée : aucun doublon créé (reçu existant renvoyé).'
        : 'Vente encaissée et finalisée avec succès.',
      idempotentReplay: result.idempotentReplay,
      data: result.receipt,
    });
  } catch (error) {
    next(await enrichInsufficientStockError(req.auth, error));
  }
});

// -------------------------------------------------------------
// 4. MISE À JOUR D'UNE VENTE EN COURS
// -------------------------------------------------------------
salesRouter.put('/:id', guard.perm('pos:write'), async (req, res, next) => {
  try {
    const saleId = req.params.id;
    const schema = z.object({
      customerId: z.string().uuid().optional().nullable(),
      cashSessionId: z.string().uuid().optional(),
      notes: z.string().optional().nullable(),
      discountAmount: z.number().min(0).optional(),
      deliveryFee: z.number().min(0).optional(),
    });
    const data = schema.parse(req.body);

    const updated = await withTenantContext(req.auth!, async (client) => {
      const sets: string[] = [];
      const values: any[] = [];
      let idx = 1;

      if (data.customerId !== undefined) {
        sets.push(`customer_id = $${idx++}`);
        values.push(data.customerId);
      }
      if (data.cashSessionId !== undefined) {
        sets.push(`cash_session_id = $${idx++}`);
        values.push(data.cashSessionId);
      }
      if (data.notes !== undefined) {
        sets.push(`notes = $${idx++}`);
        values.push(data.notes);
      }
      if (data.discountAmount !== undefined) {
        sets.push(`discount_amount = $${idx++}`);
        values.push(roundMoney(data.discountAmount));
      }
      if (data.deliveryFee !== undefined) {
        sets.push(`delivery_fee = $${idx++}`);
        values.push(roundMoney(data.deliveryFee));
      }

      if (sets.length === 0) {
        const cur = await client.query(`SELECT * FROM public.sales WHERE id = $1`, [saleId]);
        return cur.rows[0] || null;
      }

      values.push(saleId);
      const result = await client.query(
        `UPDATE public.sales SET ${sets.join(', ')} WHERE id = $${idx} RETURNING *`,
        values
      );
      if (result.rows[0] && data.discountAmount !== undefined) {
        await assertOpenSaleDiscountWithinCap(client, req.auth, saleId);
      }
      return result.rows[0] || null;
    });

    if (!updated) {
      res.status(404).json({ success: false, error: 'Vente introuvable' });
      return;
    }

    res.json({ success: true, data: updated });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 5. AJOUT D'UNE LIGNE D'ARTICLE
// -------------------------------------------------------------
salesRouter.post('/:id/items', guard.perm('pos:write'), async (req, res, next) => {
  try {
    const saleId = req.params.id;
    const schema = z.object({
      productId: z.string().uuid(),
      quantity: z.number().positive({ message: 'La quantité doit être strictement positive' }),
      unitPrice: z.number().min(0).optional(),
      notes: z.string().optional(),
    });
    const data = schema.parse(req.body);
    let exhaustedName: string | null = null;

    const item = await withTenantContext(req.auth!, async (client) => {
      const prod = await client.query(
        `SELECT name, selling_price, is_active, product_type
         FROM public.products WHERE id = $1`,
        [data.productId]
      );
      if (prod.rows.length === 0) {
        throw createHttpError(404, 'Produit introuvable', 'PRODUCT_NOT_FOUND');
      }
      if (prod.rows[0].is_active === false) {
        throw createHttpError(
          409,
          'Ce produit est archivé et ne peut plus être ajouté à une nouvelle vente.',
          'PRODUCT_ARCHIVED'
        );
      }
      if (!['finished_good', 'service'].includes(prod.rows[0].product_type)) {
        throw createHttpError(
          400,
          `« ${prod.rows[0].name} » est une matière première / semi-fini et ne peut pas être vendu au comptoir.`,
          'INVALID_POS_PRODUCT_TYPE'
        );
      }
      // Lot D (D4) : « Indisponible » / quantité disponible (verrou par produit, reste recalculé).
      const left = await assertProductSellable(client, req.auth!.companyId, data.productId, data.quantity);
      if (left === 0) exhaustedName = prod.rows[0].name;

      const price = resolveLineUnitPrice(req.auth, prod.rows[0], data.unitPrice);

      const subtotal = roundMoney(data.quantity * price);

      const result = await client.query(
        `INSERT INTO public.sale_items (company_id, sale_id, product_id, quantity, unit_price, subtotal, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          req.auth!.companyId,
          saleId,
          data.productId,
          data.quantity,
          price,
          subtotal,
          data.notes || null,
        ]
      );
      return result.rows[0];
    });
    if (exhaustedName) {
      await auditQuantityExhausted(req.auth!.companyId, auditActorOf(req as any), [{ id: data.productId, name: exhaustedName }]);
    }

    res.status(201).json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 5B. CHANGEMENT DE QUANTITÉ D'UNE LIGNE (prix de la ligne conservé)
// -------------------------------------------------------------
salesRouter.put('/:id/items/:itemId', guard.perm('pos:write'), async (req, res, next) => {
  try {
    const { id: saleId, itemId } = req.params;
    const data = z
      .object({ quantity: z.number().positive({ message: 'La quantité doit être strictement positive' }) })
      .parse(req.body);
    let exhaustedItem: { id: string; name: string } | null = null;

    const item = await withTenantContext(req.auth!, async (client) => {
      const sale = await client.query(`SELECT status FROM public.sales WHERE id = $1 FOR UPDATE`, [saleId]);
      if (sale.rows.length === 0) return null;
      if (sale.rows[0].status !== 'pending') {
        throw createHttpError(409, 'Cette vente n’est plus modifiable.', 'SALE_NOT_PENDING');
      }
      // Lot D (D4) : une quantité augmentée doit tenir dans la quantité disponible du produit.
      const cur = await client.query(
        `SELECT si.product_id, si.quantity, p.name FROM public.sale_items si
         JOIN public.products p ON p.id = si.product_id AND p.company_id = si.company_id
         WHERE si.id = $1 AND si.sale_id = $2`,
        [itemId, saleId]
      );
      if (cur.rows.length === 0) return null;
      const increase = Math.round((data.quantity - Number(cur.rows[0].quantity)) * 1000) / 1000;
      if (increase > 0) {
        const left = await assertProductSellable(client, req.auth!.companyId, cur.rows[0].product_id, increase);
        if (left === 0) exhaustedItem = { id: cur.rows[0].product_id, name: cur.rows[0].name };
      }
      const result = await client.query(
        `UPDATE public.sale_items
         SET quantity = $1, subtotal = ROUND(($1::numeric * unit_price)::numeric, 2)
         WHERE id = $2 AND sale_id = $3
         RETURNING *`,
        [data.quantity, itemId, saleId]
      );
      if (result.rows.length === 0) return null;
      try {
        await assertOpenSaleDiscountWithinCap(client, req.auth, saleId);
      } catch (err: any) {
        if (err?.code === 'DISCOUNT_APPROVAL_REQUIRED' || err?.code === 'DISCOUNT_EXCEEDS_SUBTOTAL') {
          err.message = `Quantité non modifiée : ${err.message.charAt(0).toLowerCase()}${err.message.slice(1)} Réduisez d'abord la remise.`;
          if (Array.isArray(err.fields)) err.fields = err.fields.map((fe: any) => ({ ...fe, message: err.message }));
        }
        throw err;
      }
      return result.rows[0];
    });

    if (!item) {
      res.status(404).json({ success: false, error: 'Ligne d\'article introuvable' });
      return;
    }
    if (exhaustedItem) await auditQuantityExhausted(req.auth!.companyId, auditActorOf(req as any), [exhaustedItem]);
    res.json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 6. SUPPRESSION D'UNE LIGNE D'ARTICLE
// -------------------------------------------------------------
salesRouter.delete('/:id/items/:itemId', guard.perm('pos:write'), async (req, res, next) => {
  try {
    const { id: saleId, itemId } = req.params;

    const deleted = await withTenantContext(req.auth!, async (client) => {
      const result = await client.query(
        `DELETE FROM public.sale_items WHERE id = $1 AND sale_id = $2 RETURNING id`,
        [itemId, saleId]
      );
      if (result.rows.length > 0) {
        // Retirer un article fait monter la part de la remise : elle doit rester dans le plafond.
        try {
          await assertOpenSaleDiscountWithinCap(client, req.auth, saleId);
        } catch (err: any) {
          if (err?.code === 'DISCOUNT_APPROVAL_REQUIRED' || err?.code === 'DISCOUNT_EXCEEDS_SUBTOTAL') {
            err.message = `Impossible de retirer cet article : ${err.message.charAt(0).toLowerCase()}${err.message.slice(1)} Réduisez d'abord la remise.`;
            if (Array.isArray(err.fields)) err.fields = err.fields.map((fe: any) => ({ ...fe, message: err.message }));
          }
          throw err;
        }
      }
      return result.rows.length > 0;
    });

    if (!deleted) {
      res.status(404).json({ success: false, error: 'Ligne d\'article introuvable' });
      return;
    }

    res.json({ success: true, message: 'Article retiré de la vente' });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 7. ENREGISTREMENT D'UN PAIEMENT (Avec calcul automatique du rendu monnaie espèces)
// -------------------------------------------------------------
salesRouter.post('/:id/payments', guard.perm(['pos:pay', 'cash:write']), async (req, res, next) => {
  try {
    const saleId = req.params.id;
    const schema = z.object({
      amount: z.number().positive({ message: 'Le montant du paiement doit être supérieur à 0' }),
      tenderedAmount: z.number().positive().optional(),
      paymentMethod: z.enum(['cash', 'card', 'mobile_money', 'wave', 'orange_money', 'free_money', 'mtn_momo', 'transfer', 'check', 'other']),
      reference: z.string().max(120).optional().nullable(),
      cashSessionId: z.string().uuid().optional().nullable(),
    });
    const data = schema.parse(req.body);

    const payment = await withTenantContext(req.auth!, async (client) => {
      const locked = await fetchSaleStateWithLock(client, saleId);
      if (!locked) {
        throw createHttpError(404, 'Vente introuvable', 'SALE_NOT_FOUND');
      }
      if (locked.sale.status !== 'pending') {
        throw createHttpError(
          409,
          `Impossible d'encaisser un paiement sur une vente ${saleStatusFr(locked.sale.status)}.`,
          'SALE_NOT_PENDING'
        );
      }
      assertDiscountAllowed(req.auth, locked.totals.subtotal, locked.totals.discountAmount);

      const norm = normalizeDbPaymentMethod(data.paymentMethod);
      const split = computeTenderedAndChange({
        paymentMethod: norm.paymentMethod,
        rawAmount: data.tenderedAmount ?? data.amount,
        remainingDue: locked.totals.remainingDue,
      });

      const cashSessionId = await resolveOpenCashSessionId(
        client,
        data.cashSessionId || locked.sale.cash_session_id || null
      );
      if (cashSessionId && locked.sale.cash_session_id !== cashSessionId) {
        await client.query(
          `UPDATE public.sales SET cash_session_id = COALESCE(cash_session_id, $1) WHERE id = $2`,
          [cashSessionId, saleId]
        );
      }

      const inserted = await insertSalePaymentRecord(client, {
        companyId: req.auth!.companyId,
        saleId,
        cashSessionId,
        paymentMethod: norm.paymentMethod,
        appliedAmount: split.appliedAmount,
        tenderedAmount: split.tenderedAmount,
        changeAmount: split.changeAmount,
        reference: paymentReference(norm.inferredReference, data.reference),
      });

      return {
        ...inserted,
        appliedAmount: split.appliedAmount,
        tenderedAmount: split.tenderedAmount,
        changeAmount: split.changeAmount,
        totalDue: locked.totals.totalDue,
        remainingDue: Math.max(0, roundMoney(locked.totals.remainingDue - split.appliedAmount)),
      };
    });

    res.status(201).json({ success: true, data: payment });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 7B. RETRAIT D'UN PAIEMENT SUR UNE VENTE EN ATTENTE (Audité)
// -------------------------------------------------------------
salesRouter.delete('/:id/payments/:paymentId', guard.perm(['pos:pay', 'cash:write']), async (req, res, next) => {
  try {
    const { id: saleId, paymentId } = req.params;

    const result = await withTenantContext(req.auth!, async (client) => {
      await client.query(
        `SELECT public.delete_pending_sale_payment($1::UUID, $2::UUID)`,
        [saleId, paymentId]
      );
      const locked = await fetchSaleStateWithLock(client, saleId);
      return {
        deletedPaymentId: paymentId,
        paidAmount: locked?.totals.paidAmount ?? 0,
        remainingDue: locked?.totals.remainingDue ?? 0,
        totalDue: locked?.totals.totalDue ?? 0,
      };
    });

    res.json({
      success: true,
      message: 'Paiement retiré de la vente en attente et journalisé.',
      data: result,
    });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 7C. ENCAISSEMENT & FINALISATION EXPRESS D'UN TICKET EXISTANT
// -------------------------------------------------------------
salesRouter.post('/:id/checkout-express', guard.perm(['pos:pay', 'cash:write']), async (req, res, next) => {
  try {
    const saleId = req.params.id;
    const schema = z.object({
      customerId: z.string().uuid().optional().nullable(),
      cashSessionId: z.string().uuid().optional().nullable(),
      notes: z.string().optional().nullable(),
      discountAmount: z.number().min(0).optional(),
      deliveryFee: z.number().min(0).optional(),
      paymentMethod: z
        .enum(['cash', 'card', 'mobile_money', 'wave', 'orange_money', 'free_money', 'mtn_momo', 'transfer', 'check', 'other'])
        .optional(),
      amount: z.number().positive().optional(),
      tenderedAmount: z.number().positive().optional(),
      reference: z.string().max(120).optional().nullable(),
      payments: z.array(expressPaymentLineSchema).optional(),
    });
    const data = schema.parse(req.body);

    const paymentLines =
      data.payments && data.payments.length > 0
        ? data.payments
        : data.paymentMethod && (data.tenderedAmount !== undefined || data.amount !== undefined)
          ? [
            {
              paymentMethod: data.paymentMethod,
              amount: data.amount,
              tenderedAmount: data.tenderedAmount,
              reference: data.reference ?? null,
            },
          ]
          : [];

    const result = await withTenantContext(req.auth!, async (client) => {
      // Mettre à jour les éventuelles métadonnées avant l'encaissement atomique
      const sets: string[] = [];
      const values: any[] = [];
      let idx = 1;
      if (data.customerId !== undefined) {
        sets.push(`customer_id = $${idx++}`);
        values.push(data.customerId);
      }
      if (data.notes !== undefined) {
        sets.push(`notes = $${idx++}`);
        values.push(data.notes);
      }
      if (data.discountAmount !== undefined) {
        sets.push(`discount_amount = $${idx++}`);
        values.push(roundMoney(data.discountAmount));
      }
      if (data.deliveryFee !== undefined) {
        sets.push(`delivery_fee = $${idx++}`);
        values.push(roundMoney(data.deliveryFee));
      }
      if (sets.length > 0) {
        values.push(saleId);
        await client.query(`UPDATE public.sales SET ${sets.join(', ')} WHERE id = $${idx} AND status = 'pending'`, values);
      }

      return applyMultiOrSinglePaymentsAndComplete(client, {
        auth: req.auth,
        companyId: req.auth!.companyId,
        saleId,
        preferredCashSessionId: data.cashSessionId ?? null,
        paymentLines,
      });
    });

    res.json({
      success: true,
      message: 'Ticket encaissé et finalisé avec succès.',
      data: result.receipt,
    });
  } catch (error) {
    next(await enrichInsufficientStockError(req.auth, error));
  }
});

// -------------------------------------------------------------
// 8. FINALISATION DE LA VENTE (Procédure SECURITY DEFINER complete_sale)
// -------------------------------------------------------------
salesRouter.post('/:id/complete', guard.perm(['pos:pay', 'cash:write']), async (req, res, next) => {
  try {
    const saleId = req.params.id;

    const completed = await withTenantContext(req.auth!, async (client) => {
      const locked = await fetchSaleStateWithLock(client, saleId);
      if (!locked) {
        throw createHttpError(404, 'Vente introuvable', 'SALE_NOT_FOUND');
      }
      if (locked.sale.status === 'pending') {
        assertDiscountAllowed(req.auth, locked.totals.subtotal, locked.totals.discountAmount);
      }
      await client.query(
        `SELECT public.complete_sale($1::UUID)`,
        [saleId]
      );

      const sRes = await client.query(
        `SELECT * FROM public.sales WHERE id = $1`,
        [saleId]
      );
      return sRes.rows[0];
    });

    res.json({
      success: true,
      message: 'Vente finalisée avec succès : totaux verrouillés et déstockage atomique effectué',
      data: completed,
    });
  } catch (error) {
    next(await enrichInsufficientStockError(req.auth, error));
  }
});

// -------------------------------------------------------------
// 9. ANNULATION D'UNE VENTE (Procédure SECURITY DEFINER cancel_sale)
// -------------------------------------------------------------
salesRouter.post('/:id/cancel', guard.perm(['pos:pay', 'cash:write']), async (req, res, next) => {
  try {
    const saleId = req.params.id;
    const schema = z.object({
      reason: z.string().min(3, { message: 'Un motif d\'annulation de 3 caractères minimum est requis' }),
    });
    const data = schema.parse(req.body);

    let refused: { available: number; currency: string; amount: number; invoice: string } | null = null;
    const cancelled = await withTenantContext(req.auth!, async (client) => {
      // Lot 1 / étape 1 (M4) : une vente non encaissée s'annule avec sales:cancel ;
      // une vente déjà encaissée (remboursement) exige sales:refund (propriétaire / gérant).
      const cur = await client.query(`SELECT status, invoice_number FROM public.sales WHERE id = $1 FOR UPDATE`, [saleId]);
      if (cur.rows.length === 0) {
        throw createHttpError(404, 'Vente introuvable', 'SALE_NOT_FOUND');
      }
      const currentStatus = String(cur.rows[0].status || '');
      if (currentStatus === 'completed') {
        if (!hasPermission(req.auth?.permissions, 'sales:refund', req.auth?.role)) {
          throw createHttpError(
            403,
            'Annuler une vente déjà encaissée est réservé au propriétaire ou au gérant.',
            'SALE_REFUND_FORBIDDEN'
          );
        }
      } else if (!hasPermission(req.auth?.permissions, 'sales:cancel', req.auth?.role)) {
        throw createHttpError(403, 'Vous n’avez pas le droit d’annuler cette vente.', 'SALE_CANCEL_FORBIDDEN');
      }

      // Lot C : vente payée en espèces et caisse fermée → message clair ; l'écran propose
      // « Ouvrir la caisse et rembourser » (le remboursement est alors noté sur la nouvelle caisse).
      if (currentStatus === 'completed') {
        const cashPaid = await client.query(
          `SELECT COUNT(*)::INT AS n, COALESCE(SUM(amount), 0) AS total
           FROM public.payments WHERE sale_id = $1 AND payment_method = 'cash'`,
          [saleId]
        );
        if (Number(cashPaid.rows[0]?.n || 0) > 0) {
          const open = await client.query(`SELECT id FROM public.cash_sessions WHERE status = 'open' LIMIT 1`);
          if (open.rows.length === 0) {
            throw createHttpError(
              409,
              `La caisse est fermée : ouvrez la caisse pour rendre les espèces de la vente ${cur.rows[0].invoice_number}.`,
              'CASH_SESSION_REQUIRED_FOR_REFUND'
            );
          }
          // Lot C : même règle que les dépenses — on ne rend pas plus d'espèces qu'il n'y en a dans la caisse.
          const cashBack = roundMoney(Number(cashPaid.rows[0].total) || 0);
          const drawer = await lockDrawerAndReadCash(client, req.auth!.companyId, open.rows[0].id);
          if (drawer && cashBack > drawer.available + 1e-9) {
            refused = { ...drawer, amount: cashBack, invoice: String(cur.rows[0].invoice_number || '') };
            return null;
          }
        }
      }

      await client.query(
        `SELECT public.cancel_sale($1::UUID, $2::TEXT)`,
        [saleId, data.reason]
      );

      const sRes = await client.query(
        `SELECT * FROM public.sales WHERE id = $1`,
        [saleId]
      );
      return sRes.rows[0];
    });

    if (refused) {
      const r = refused as { available: number; currency: string; amount: number; invoice: string };
      // Historique : qui, quel montant, quand (comme une dépense refusée).
      await writeAppAudit(req, 'cash.refund_refused', 'sales', saleId, null, {
        invoice_number: r.invoice,
        amount: r.amount,
        reason: 'Pas assez d’espèces en caisse',
        cancel_reason: data.reason,
      });
      // Propriétaire seul : les chiffres. Gérant : aucun montant (comptage à l'aveugle).
      const message = canSeeDrawerAmount(req.auth)
        ? `Il y a ${formatMoneyText(Math.max(0, r.available), r.currency)} dans la caisse. Ce remboursement de ${formatMoneyText(r.amount, r.currency)} ne peut pas être payé par la caisse.`
        : 'Il n’y a pas assez d’espèces en caisse pour ce remboursement.';
      res.status(400).json({
        success: false,
        error: { code: 'INSUFFICIENT_CASH_IN_DRAWER', message },
        fields: [{ field: 'reason', message }],
      });
      return;
    }

    res.json({
      success: true,
      message: 'Vente annulée avec succès : stocks réintégrés si la vente était finalisée',
      data: cancelled,
    });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 10. GÉNÉRATION DE TICKET DE CAISSE / REÇU
// -------------------------------------------------------------
salesRouter.get('/:id/receipt', guard.perm(['dashboard:read', 'pos:read', 'reports:read', 'tables:read', 'cash:read']), async (req, res, next) => {
  try {
    const saleId = req.params.id;

    const receipt = await withTenantContext(req.auth!, async (client) => {
      if (!canReadAllSales(req.auth)) {
        const own = await client.query(
          `SELECT 1 FROM public.sales WHERE id = $1 AND (status = 'pending' OR user_id = $2)`,
          [saleId, req.auth!.userId]
        );
        if (own.rows.length === 0) return null;
      }
      return buildSaleReceiptPayload(client, req.auth!.companyId, saleId);
    });

    if (!receipt) {
      res.status(404).json({ success: false, error: 'Vente introuvable' });
      return;
    }

    res.json({ success: true, data: receipt });
  } catch (error) {
    next(error);
  }
});

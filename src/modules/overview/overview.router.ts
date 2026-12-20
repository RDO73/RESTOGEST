import { Router } from 'express';
import { z } from 'zod';
import { guard } from '../../auth/guard.js';
import { isActorOwner, ownerCompaniesInCurrentOrg } from '../../auth/org-scope.js';
import { adminPool, ensureDatabaseReady } from '../../db/pool.js';
import { requireAuth } from '../../middlewares/auth-middleware.js';
import { resolveCompanySubscriptionState } from '../subscriptions/subscription-guard.service.js';

/**
 * Étape 3 (E7) — vue d'ensemble et finances.
 * Agrégats calculés par le serveur (adminPool), sur la liste d'établissements déduite de la propriété
 * (E3) : jamais de paramètre client qui élargirait la portée.
 */
export const overviewRouter = Router();
overviewRouter.use(requireAuth);

const round = (n: unknown) => Math.round(Number(n || 0) * 100) / 100;

async function currentCompany(companyId: string) {
  const r = await adminPool.query(`SELECT id, name, currency FROM public.companies WHERE id = $1`, [companyId]);
  return r.rows[0] as { id: string; name: string; currency: string } | undefined;
}

/** Vue d'ensemble : propriétaire seulement, tous les établissements dont il est propriétaire actif. */
overviewRouter.get('/', guard.owner({ readOnly: 'not-applicable', message: 'La vue d’ensemble est réservée au propriétaire.' }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    let scope = await ownerCompaniesInCurrentOrg(req.auth!.userId, companyId);
    if (!scope.some((c) => c.id === companyId)) {
      const cur = await currentCompany(companyId);
      if (cur) scope = [cur, ...scope];
    }
    const ids = scope.map((c) => c.id);

    const agg = await adminPool.query(
      `SELECT c.id, c.name, c.currency,
         (SELECT COALESCE(SUM(s.total_amount), 0) FROM public.sales s
           WHERE s.company_id = c.id AND s.status = 'completed' AND COALESCE(s.completed_at, s.created_at)::DATE = CURRENT_DATE) AS today_revenue,
         (SELECT COUNT(*)::INT FROM public.sales s
           WHERE s.company_id = c.id AND s.status = 'completed' AND COALESCE(s.completed_at, s.created_at)::DATE = CURRENT_DATE) AS today_tickets,
         (SELECT COALESCE(SUM(s.total_amount), 0) FROM public.sales s
           WHERE s.company_id = c.id AND s.status = 'completed' AND COALESCE(s.completed_at, s.created_at)::DATE = CURRENT_DATE - 1) AS yesterday_revenue,
         (SELECT COALESCE(SUM(s.total_amount), 0) FROM public.sales s
           WHERE s.company_id = c.id AND s.status = 'completed' AND COALESCE(s.completed_at, s.created_at)::DATE > CURRENT_DATE - 30) AS revenue_30d,
         (SELECT COUNT(*)::INT FROM public.sales s
           WHERE s.company_id = c.id AND s.status = 'cancelled' AND s.created_at::DATE = CURRENT_DATE) AS today_cancelled,
         (SELECT COUNT(*)::INT FROM public.cash_sessions cs WHERE cs.company_id = c.id AND cs.status = 'open') AS open_cash_sessions,
         (SELECT COUNT(*)::INT FROM public.company_users cu
           WHERE cu.company_id = c.id AND cu.is_active = TRUE AND cu.suspended_at IS NULL) AS active_staff
       FROM public.companies c
       WHERE c.id = ANY($1::UUID[])
       ORDER BY c.name`,
      [ids]
    );

    const establishments = [];
    for (const r of agg.rows) {
      let subscription: { planName: string; status: string; daysRemaining: number; isReadOnly: boolean } | null = null;
      try {
        const st = await resolveCompanySubscriptionState(adminPool as any, r.id);
        subscription = { planName: st.planName, status: st.status, daysRemaining: st.daysRemaining, isReadOnly: st.isReadOnly };
      } catch {
        subscription = null;
      }
      establishments.push({
        companyId: r.id,
        name: r.name,
        currency: r.currency || 'XOF',
        current: r.id === companyId,
        todayRevenue: round(r.today_revenue),
        todayTickets: Number(r.today_tickets || 0),
        yesterdayRevenue: round(r.yesterday_revenue),
        revenue30d: round(r.revenue_30d),
        todayCancelled: Number(r.today_cancelled || 0),
        openCashSessions: Number(r.open_cash_sessions || 0),
        activeStaff: Number(r.active_staff || 0),
        subscription,
      });
    }

    // Totaux par devise (des établissements peuvent avoir des devises différentes).
    const totals: Record<string, { todayRevenue: number; todayTickets: number; revenue30d: number }> = {};
    for (const e of establishments) {
      const t = (totals[e.currency] ||= { todayRevenue: 0, todayTickets: 0, revenue30d: 0 });
      t.todayRevenue = round(t.todayRevenue + e.todayRevenue);
      t.todayTickets += e.todayTickets;
      t.revenue30d = round(t.revenue30d + e.revenue30d);
    }

    res.json({ success: true, data: { establishments, totalsByCurrency: totals } });
  } catch (error) {
    next(error);
  }
});

const financeQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  companyId: z.union([z.literal('all'), z.string().uuid()]).optional(),
});

/**
 * Finances d'une période : chiffre d'affaires, remboursements, dépenses, achats reçus, solde.
 * finance:read ; l'établissement actif, ou (propriétaire) un autre établissement de son périmètre.
 */
overviewRouter.get('/finance', guard.perm('finance:read', { readOnly: 'not-applicable' }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const parsed = financeQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: 'INVALID_FINANCE_FILTER', message: 'Période invalide.' } });
      return;
    }
    const q = parsed.data;
    const companyId = req.auth!.companyId;
    let targetIds = [companyId];
    if (isActorOwner(req)) {
      const scope = (await ownerCompaniesInCurrentOrg(req.auth!.userId, companyId)).map((c) => c.id);
      if (q.companyId === 'all') targetIds = scope.includes(companyId) ? scope : [companyId, ...scope];
      else if (q.companyId) {
        if (q.companyId !== companyId && !scope.includes(q.companyId)) {
          res.status(403).json({ success: false, error: { code: 'ESTABLISHMENT_ACCESS_DENIED', message: 'Cet établissement ne fait pas partie de votre périmètre.' } });
          return;
        }
        targetIds = [q.companyId];
      }
    } else if (q.companyId && q.companyId !== companyId) {
      // 'all' compris : la vue consolidée est réservée au propriétaire.
      res.status(403).json({ success: false, error: { code: 'ESTABLISHMENT_ACCESS_DENIED', message: 'Seul l’établissement actif est consultable.' } });
      return;
    }
    const to = q.to || new Date().toISOString().slice(0, 10);
    const from = q.from || new Date(Date.parse(to) - 29 * 86400000).toISOString().slice(0, 10);
    if (from > to) {
      res.status(400).json({
        success: false,
        error: { code: 'INVALID_FINANCE_FILTER', message: 'La date de début doit précéder la date de fin.' },
        fields: [{ field: 'from', message: 'La date de début doit précéder la date de fin.' }],
      });
      return;
    }

    const r = await adminPool.query(
      `SELECT c.id, c.name, c.currency,
         (SELECT COALESCE(SUM(s.total_amount), 0) FROM public.sales s
           WHERE s.company_id = c.id AND s.status = 'completed'
             AND COALESCE(s.completed_at, s.created_at)::DATE BETWEEN $2::DATE AND $3::DATE) AS revenue,
         (SELECT COUNT(*)::INT FROM public.sales s
           WHERE s.company_id = c.id AND s.status = 'completed'
             AND COALESCE(s.completed_at, s.created_at)::DATE BETWEEN $2::DATE AND $3::DATE) AS tickets,
         (SELECT COALESCE(SUM(rf.amount), 0) FROM public.refunds rf
           WHERE rf.company_id = c.id AND rf.status IN ('completed', 'recorded_accounting_only')
             AND rf.created_at::DATE BETWEEN $2::DATE AND $3::DATE) AS refunds,
         (SELECT COALESCE(SUM(e.amount), 0) FROM public.expenses e
           WHERE e.company_id = c.id AND e.expense_date BETWEEN $2::DATE AND $3::DATE
             -- Lot C : un achat payé en espèces est déjà compté dans « achats », pas une 2e fois ici.
             AND NOT EXISTS (SELECT 1 FROM public.purchase_payments pp WHERE pp.expense_id = e.id)) AS expenses,
         (SELECT COALESCE(SUM(p.total_amount), 0) FROM public.purchases p
           WHERE p.company_id = c.id AND p.status = 'received'
             AND COALESCE(p.received_at, p.purchased_at)::DATE BETWEEN $2::DATE AND $3::DATE) AS purchases
       FROM public.companies c
       WHERE c.id = ANY($1::UUID[])
       ORDER BY c.name`,
      [targetIds, from, to]
    );
    const rows = r.rows.map((x: any) => {
      const revenue = round(x.revenue);
      const refunds = round(x.refunds);
      const expenses = round(x.expenses);
      const purchases = round(x.purchases);
      return {
        companyId: x.id,
        name: x.name,
        currency: x.currency || 'XOF',
        revenue,
        tickets: Number(x.tickets || 0),
        averageBasket: Number(x.tickets) > 0 ? round(revenue / Number(x.tickets)) : 0,
        refunds,
        expenses,
        purchases,
        balance: round(revenue - refunds - expenses - purchases),
      };
    });
    res.json({ success: true, data: { from, to, establishments: rows } });
  } catch (error) {
    next(error);
  }
});

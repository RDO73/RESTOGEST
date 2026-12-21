import { guard } from '../../auth/guard.js';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth-middleware.js';
import { withTenantContext } from '../../db/tenant-context.js';
import type { IDbClient } from '../../db/pool.js';
import { adminPool } from '../../db/pool.js';

/**
 * Correction A : mention « Clôture automatique de la démo » des caisses clôturées par la
 * réinitialisation, lue dans les lignes ajoutées au journal (aucune colonne ni migration).
 */
async function autoCloseNotes(companyId: string | undefined, sessionIds: string[]): Promise<Map<string, string>> {
  const notes = new Map<string, string>();
  if (!companyId || sessionIds.length === 0) return notes;
  try {
    const r = await adminPool.query(
      `SELECT record_id::TEXT AS id, new_values->>'note' AS note
       FROM public.audit_logs
       WHERE company_id = $1 AND action = 'demo.cash_auto_closed' AND record_id = ANY($2::UUID[])`,
      [companyId, sessionIds]
    );
    for (const row of r.rows as any[]) if (row.note) notes.set(row.id, row.note);
  } catch {
    // Mention facultative : la liste des Z s'affiche même si le journal ne répond pas.
  }
  return notes;
}
import { resolveSpace } from '../../auth/spaces.js';
import { formatMoneyText } from '../shared/money.js';
import { writeAppAudit } from '../shared/app-audit.js';
import { classifyMobileMoney } from '../shared/payment-channels.js';
import { ALL_EXPENSE_SOURCES, canSeeReceipts, decodeReceipt, expenseSourcesFor, readCompanyCountry } from '../shared/expense-sources.js';

export const cashRouter = Router();

/**
 * Lot C : le montant des espèces attendues n'est montré qu'au propriétaire, dans son espace
 * (jamais au gérant, au caissier, ni sur la tablette de l'espace employé).
 */
export function canSeeDrawerAmount(auth: { space?: string; permissions?: any; role?: string } | undefined): boolean {
  if (!auth || auth.permissions?.all !== true) return false;
  if (String(auth.role || '').toUpperCase() === 'SUPER_ADMIN') return false;
  const space = auth.space ?? resolveSpace(auth.permissions);
  return space !== 'staff';
}

/** Seule écriture permise en lecture seule : la clôture d'une caisse déjà ouverte (et son Z). */
export function isCashCloseRequest(req: { method: string; path: string }): boolean {
  return req.method.toUpperCase() === 'POST' && /^\/sessions\/[^/]+\/close\/?$/.test(req.path || '');
}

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

function parsePagination(rawLimit: unknown, rawOffset: unknown, defaultLimit = 50): { limit: number; offset: number } {
  const parsedLimit = Number.parseInt(String(rawLimit ?? ''), 10);
  const parsedOffset = Number.parseInt(String(rawOffset ?? ''), 10);
  return {
    limit: Math.min(200, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : defaultLimit)),
    offset: Math.max(0, Number.isFinite(parsedOffset) ? parsedOffset : 0),
  };
}

cashRouter.use(requireAuth);
// Étape 3 (D1) : chaque route déclare sa règle avec guard() (permissions et lecture seule).


/**
 * Comptage à l'aveugle : avant la clôture, PERSONNE ne reçoit le solde théorique du tiroir (correction
 * après lot B : il fuyait dans le texte WhatsApp / e-mail / export du Z en cours et dans l'en-tête).
 * Seul le propriétaire (dans son espace) reçoit les totaux de la session. Tous les autres — gérant compris
 * (lot C), caissier, espace employé — ne reçoivent pas les totaux qui permettent de le recalculer (espèces
 * encaissées, total encaissé, ventes de la session). Après la clôture, le rapport Z complet est rendu à tous.
 */
export function applyBlindCount<T extends Record<string, any> | null>(
  auth: { space?: string; permissions?: any; role?: string } | undefined,
  session: T
): T {
  if (!session || session.status !== 'open') return session;
  // Comptage à l'aveugle, pour TOUS les rôles : tant que la caisse est ouverte, le solde théorique
  // du tiroir ne quitte jamais le serveur (écran, en-tête, WhatsApp, e-mail, impression, export).
  // Il apparaît sur le rapport Z une fois la caisse clôturée.
  if (canSeeDrawerAmount(auth)) {
    const owner: Record<string, any> = { ...session, expectedHidden: true, expected_closing_amount: null };
    if (owner.metrics) owner.metrics = { ...owner.metrics, theoreticalCashInDrawer: null, pendingCashInDrawer: null };
    // Lot D (D1) : « Reste après dépenses » = ventes de la caisse ouverte moins les dépenses payées par
    // cette caisse (source « Caisse », achats payés en espèces compris ; Wave, Orange Money, MTN MoMo,
    // banque ou poche du gérant n'y sont pas rattachés). Propriétaire seul, jamais aux autres rôles.
    const net = Number(owner.zReport?.netSales);
    const spent = Number(owner.metrics?.totalExpenses);
    if (owner.metrics && Number.isFinite(net) && Number.isFinite(spent)) {
      owner.metrics.remainingAfterExpenses = Math.round((net - spent) * 100) / 100;
    }
    if (owner.zReport) owner.zReport = { ...owner.zReport, expectedCashInDrawer: null };
    return owner as T;
  }
  const copy: Record<string, any> = { ...session, blindCount: true, expectedHidden: true, expected_closing_amount: null };
  if (copy.metrics) {
    copy.metrics = { ...copy.metrics, theoreticalCashInDrawer: null, pendingCashInDrawer: null, cashIn: null };
    delete copy.metrics.remainingAfterExpenses;
  }
  if (copy.zReport) {
    copy.zReport = {
      ...copy.zReport,
      expectedCashInDrawer: null,
      totalCollected: null,
      // Ventes de la session : avec la ventilation hors espèces, elles redonneraient les espèces attendues.
      netSales: null,
      grossSales: null,
      paymentBreakdown: copy.zReport.paymentBreakdown ? { ...copy.zReport.paymentBreakdown, especes: null } : copy.zReport.paymentBreakdown,
    };
  }
  if ('total_collected' in copy) copy.total_collected = null;
  return copy as T;
}

/**
 * Lot C : espèces qui doivent être dans le tiroir, pour plafonner une sortie d'espèces (dépense,
 * remboursement). Verrou de transaction sur la caisse (libéré au COMMIT / ROLLBACK), sans droit
 * d'écriture sur la table des caisses : les sorties d'une même caisse sont contrôlées l'une après
 * l'autre, deux sorties simultanées ne passent pas toutes les deux. Même calcul que le rapport Z.
 * Renvoie null si la caisse n'est pas ouverte.
 */
export async function lockDrawerAndReadCash(
  client: IDbClient,
  companyId: string,
  sessionId: string
): Promise<{ available: number; currency: string } | null> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::TEXT, 0))`, [`cash-drawer:${sessionId}`]);
  const locked = await client.query(
    `SELECT * FROM public.cash_sessions WHERE id = $1 AND company_id = $2 AND status = 'open'`,
    [sessionId, companyId]
  );
  if (locked.rows.length === 0) return null;
  const computed = await buildZReportForSession(client, locked.rows[0]);
  const cur = await client.query(`SELECT currency FROM public.companies WHERE id = $1`, [companyId]);
  return { available: Number(computed.metrics.theoreticalCashInDrawer) || 0, currency: cur.rows[0]?.currency || 'XOF' };
}

/** Lot C : refus d'une sortie de caisse trop forte. Chiffres pour le propriétaire seul. */
export function drawerRefusalMessage(
  auth: Parameters<typeof canSeeDrawerAmount>[0],
  available: number,
  amount: number,
  currency: string,
  what: 'dépense' | 'paiement' = 'dépense'
): string {
  const label = what === 'paiement' ? 'Ce paiement' : 'Cette dépense';
  if (canSeeDrawerAmount(auth)) {
    return `Il y a ${formatMoneyText(Math.max(0, available), currency)} dans la caisse. ${label} de ${formatMoneyText(amount, currency)} ne peut pas être payé${what === 'paiement' ? '' : 'e'} par la caisse.`;
  }
  return what === 'paiement'
    ? 'Il n’y a pas assez d’espèces en caisse pour ce paiement.'
    : 'Il n’y a pas assez d’espèces en caisse pour cette dépense.';
}

/** Lot C, étape 2 : une sortie « Caisse » exige une caisse ouverte. */
export const CASH_CLOSED_MESSAGE = 'La caisse est fermée. Ouvrez la caisse ou choisissez une autre source.';

/** Date du jour (Dakar et Conakry sont à l'heure universelle). */
export function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

async function buildZReportForSession(client: IDbClient, sessionRow: any) {
  const paymentsRes = await client.query(
    `SELECT p.payment_method,
            COALESCE(p.reference, '') AS reference,
            COALESCE(p.amount, 0) AS amount,
            s.status AS sale_status,
            s.completed_at AS sale_completed_at
     FROM public.payments p
     JOIN public.sales s ON s.id = p.sale_id AND s.company_id = p.company_id
     WHERE p.cash_session_id = $1`,
    [sessionRow.id]
  );

  const paymentMap: Record<string, number> = {
    cash: 0,
    card: 0,
    mobile_money: 0,
    transfer: 0,
    check: 0,
    other: 0,
  };

  // Ventilation des paiements mobiles (Wave, Orange Money, Free Money, MTN MoMo, autre).
  const mobile = { wave: 0, orangeMoney: 0, freeMoney: 0, mtnMomo: 0, otherMobileMoney: 0 };
  let pendingPaymentsTotal = 0;
  let pendingCashInDrawer = 0;

  for (const row of paymentsRes.rows) {
    const amt = parseFloat(row.amount || 0);
    const method = String(row.payment_method || 'other');
    const ref = String(row.reference || '').toLowerCase();
    const isFinalizedSale =
      row.sale_status === 'completed' ||
      (row.sale_status === 'cancelled' && row.sale_completed_at !== null);

    if (!isFinalizedSale) {
      pendingPaymentsTotal += amt;
      if (method === 'cash') {
        pendingCashInDrawer += amt;
      }
      continue;
    }

    paymentMap[method] = (paymentMap[method] || 0) + amt;

    if (method === 'mobile_money') {
      mobile[classifyMobileMoney(ref)] += amt;
    }
  }

  const refRes = await client.query(
    `SELECT COALESCE(SUM(amount), 0) as total_cash_refunds
     FROM public.refunds
     WHERE cash_session_id = $1 AND refund_method = 'cash' AND status = 'completed'`,
    [sessionRow.id]
  );
  const totalCashRefunds = parseFloat(refRes.rows[0].total_cash_refunds);

  const expRes = await client.query(
    `SELECT COALESCE(SUM(amount), 0) as total_expenses
     FROM public.expenses
     WHERE cash_session_id = $1`,
    [sessionRow.id]
  );
  const totalExpenses = parseFloat(expRes.rows[0].total_expenses);

  const salesRes = await client.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'completed')::INT AS tickets_count,
       COUNT(*) FILTER (WHERE status = 'cancelled')::INT AS cancelled_count,
       COALESCE(SUM(subtotal) FILTER (WHERE status = 'completed'), 0) AS gross_sales,
       COALESCE(SUM(discount_amount) FILTER (WHERE status = 'completed'), 0) AS total_discounts,
       COALESCE(SUM(COALESCE(delivery_fee, 0)) FILTER (WHERE status = 'completed'), 0) AS total_delivery_fees,
       COALESCE(SUM(tax_amount) FILTER (WHERE status = 'completed'), 0) AS total_tax,
       COALESCE(SUM(total_amount) FILTER (WHERE status = 'completed'), 0) AS net_sales
     FROM public.sales
     WHERE cash_session_id = $1`,
    [sessionRow.id]
  );
  const sStats = salesRes.rows[0] || {};

  const openingAmount = parseFloat(sessionRow.opening_amount || 0);
  const theoreticalCash = openingAmount + paymentMap.cash - totalCashRefunds - totalExpenses;
  const totalCollected =
    paymentMap.cash +
    paymentMap.card +
    paymentMap.mobile_money +
    paymentMap.transfer +
    paymentMap.check +
    paymentMap.other;

  const actualClosingAmount =
    sessionRow.actual_closing_amount !== null && sessionRow.actual_closing_amount !== undefined
      ? parseFloat(sessionRow.actual_closing_amount)
      : null;
  const differenceAmount =
    sessionRow.difference_amount !== null && sessionRow.difference_amount !== undefined
      ? parseFloat(sessionRow.difference_amount)
      : null;

  return {
    openingAmount,
    metrics: {
      cashIn: paymentMap.cash,
      cardIn: paymentMap.card,
      mobileMoneyIn: paymentMap.mobile_money,
      transferIn: paymentMap.transfer,
      checkIn: paymentMap.check,
      cashRefunds: totalCashRefunds,
      totalExpenses,
      pendingPaymentsTotal,
      pendingCashInDrawer,
      theoreticalCashInDrawer: theoreticalCash,
    },
    zReport: {
      sessionId: sessionRow.id,
      status: sessionRow.status,
      openedAt: sessionRow.opened_at,
      closedAt: sessionRow.closed_at || null,
      openingAmount,
      expectedCashInDrawer: theoreticalCash,
      actualClosingAmount,
      differenceAmount,
      ticketsCount: Number(sStats.tickets_count || 0),
      cancelledCount: Number(sStats.cancelled_count || 0),
      grossSales: parseFloat(sStats.gross_sales || 0),
      totalDiscounts: parseFloat(sStats.total_discounts || 0),
      deliveryFees: parseFloat(sStats.total_delivery_fees || 0),
      totalTax: parseFloat(sStats.total_tax || 0),
      netSales: parseFloat(sStats.net_sales || 0),
      totalCollected,
      pendingPaymentsTotal,
      cashRefunds: totalCashRefunds,
      totalExpenses,
      paymentBreakdown: {
        especes: paymentMap.cash,
        wave: mobile.wave,
        orangeMoney: mobile.orangeMoney,
        freeMoney: mobile.freeMoney,
        mtnMomo: mobile.mtnMomo,
        otherMobileMoney: mobile.otherMobileMoney,
        mobileMoneyTotal: paymentMap.mobile_money,
        carteBancaire: paymentMap.card,
        virementChequeAutres: paymentMap.transfer + paymentMap.check + paymentMap.other,
      },
    },
  };
}

// -------------------------------------------------------------
// 1. SESSION ACTIVE AVEC CALCULS EN TEMPS RÉEL
// -------------------------------------------------------------
cashRouter.get('/sessions/current', guard.perm(['cash:read', 'expenses:read', 'reports:read']), async (req, res, next) => {
  try {
    const session = await withTenantContext(req.auth!, async (client) => {
      const sRes = await client.query(
        `SELECT cs.*, u.full_name as opened_by_name
         FROM public.cash_sessions cs
         LEFT JOIN public.users u ON u.id = cs.opened_by
         WHERE cs.company_id = $1 AND cs.status = 'open'
         ORDER BY cs.opened_at DESC LIMIT 1`,
        [req.auth!.companyId]
      );

      if (sRes.rows.length === 0) {
        return null;
      }

      const activeSession = sRes.rows[0];
      const computed = await buildZReportForSession(client, activeSession);

      return {
        ...activeSession,
        ...computed,
      };
    });

    res.json({ success: true, data: applyBlindCount(req.auth, session) });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 1 bis. LOT C : ESPÈCES ATTENDUES DANS LE TIROIR, POUR LE PROPRIÉTAIRE SEUL
// -------------------------------------------------------------
// Un seul endroit (la pastille « Caisse ouverte » de l'en-tête) : le Z en cours, WhatsApp, l'e-mail,
// l'impression et l'export restent masqués pour tous. Refusé au gérant, au caissier et à l'espace
// employé (tablette de caisse partagée), même ouvert par le propriétaire. Consultation non journalisée.
cashRouter.get('/sessions/current/drawer', guard.owner({ readOnly: 'not-applicable' }), async (req, res, next) => {
  try {
    if (!canSeeDrawerAmount(req.auth)) {
      res.status(403).json({
        success: false,
        error: { code: 'OWNER_PERMISSION_REQUIRED', message: 'Montant visible seulement depuis l’espace du propriétaire.' },
      });
      return;
    }
    const drawer = await withTenantContext(req.auth!, async (client) => {
      const sRes = await client.query(
        `SELECT * FROM public.cash_sessions WHERE company_id = $1 AND status = 'open' ORDER BY opened_at DESC LIMIT 1`,
        [req.auth!.companyId]
      );
      if (sRes.rows.length === 0) return null;
      const computed = await buildZReportForSession(client, sRes.rows[0]);
      return {
        sessionId: sRes.rows[0].id,
        openingAmount: computed.openingAmount,
        // Même chiffre que le message de refus d'une dépense ou d'un remboursement (« Il y a … dans la
        // caisse ») : jamais en dessous de 0. Affichage seulement, aucune donnée modifiée.
        expectedCashInDrawer: Math.max(0, Number(computed.metrics.theoreticalCashInDrawer) || 0),
        asOf: new Date().toISOString(),
      };
    });
    res.json({ success: true, data: drawer });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 2. HISTORIQUE DES SESSIONS DE CAISSE
// -------------------------------------------------------------
cashRouter.get('/sessions', guard.perm(['cash:read', 'expenses:read', 'reports:read']), async (req, res, next) => {
  try {
    const { status, startDate, endDate, limit = '50', offset = '0' } = req.query;

    const sessions = await withTenantContext(req.auth!, async (client) => {
      let query = `
        SELECT cs.*,
               u_open.full_name as opened_by_name,
               u_close.full_name as closed_by_name,
               COALESCE((
                 SELECT SUM(p.amount)
                 FROM public.payments p
                 JOIN public.sales s ON s.id = p.sale_id AND s.company_id = p.company_id
                 WHERE p.cash_session_id = cs.id
                   AND (s.status = 'completed' OR (s.status = 'cancelled' AND s.completed_at IS NOT NULL))
               ), 0) as total_collected,
               COALESCE((SELECT SUM(amount) FROM public.expenses WHERE cash_session_id = cs.id), 0) as total_expenses
        FROM public.cash_sessions cs
        LEFT JOIN public.users u_open ON u_open.id = cs.opened_by
        LEFT JOIN public.users u_close ON u_close.id = cs.closed_by
        WHERE 1=1
      `;
      const params: any[] = [];

      if (status) {
        params.push(status);
        query += ` AND cs.status = $${params.length}`;
      }

      if (startDate) {
        params.push(startDate);
        query += ` AND cs.opened_at >= $${params.length}`;
      }

      if (endDate) {
        params.push(endDate);
        query += ` AND cs.opened_at <= $${params.length}`;
      }

      query += ` ORDER BY cs.opened_at DESC`;

      const page = parsePagination(limit, offset, 50);
      params.push(page.limit);
      query += ` LIMIT $${params.length}`;

      params.push(page.offset);
      query += ` OFFSET $${params.length}`;

      const result = await client.query(query, params);
      return result.rows;
    });

    const notes = await autoCloseNotes(req.auth?.companyId, sessions.map((row: any) => row.id));
    res.json({
      success: true,
      data: sessions.map((row: any) => ({ ...applyBlindCount(req.auth, row), auto_close_note: notes.get(row.id) || null })),
    });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 3. DÉTAIL D'UNE SESSION DE CAISSE
// -------------------------------------------------------------
cashRouter.get('/sessions/:id', guard.perm(['cash:read', 'expenses:read', 'reports:read']), async (req, res, next) => {
  try {
    const sessionId = req.params.id;

    const session = await withTenantContext(req.auth!, async (client) => {
      const sRes = await client.query(
        `SELECT cs.*,
                u_open.full_name as opened_by_name,
                u_close.full_name as closed_by_name
         FROM public.cash_sessions cs
         LEFT JOIN public.users u_open ON u_open.id = cs.opened_by
         LEFT JOIN public.users u_close ON u_close.id = cs.closed_by
         WHERE cs.id = $1`,
        [sessionId]
      );

      if (sRes.rows.length === 0) return null;

      const paymentsRes = await client.query(
        `SELECT p.*, s.invoice_number
         FROM public.payments p
         LEFT JOIN public.sales s ON s.id = p.sale_id
         WHERE p.cash_session_id = $1
         ORDER BY p.paid_at ASC`,
        [sessionId]
      );

      const expensesRes = await client.query(
        `SELECT e.*, u.full_name as author_name
         FROM public.expenses e
         LEFT JOIN public.users u ON u.id = e.user_id
         WHERE e.cash_session_id = $1
         ORDER BY e.created_at ASC`,
        [sessionId]
      );

      const computed = await buildZReportForSession(client, sRes.rows[0]);

      return {
        ...sRes.rows[0],
        ...computed,
        payments: paymentsRes.rows,
        expenses: expensesRes.rows,
      };
    });

    if (!session) {
      res.status(404).json({ success: false, error: 'Session de caisse introuvable' });
      return;
    }

    const note = (await autoCloseNotes(req.auth?.companyId, [session.id])).get(session.id) || null;
    res.json({ success: true, data: { ...applyBlindCount(req.auth, session), auto_close_note: note } });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 4. OUVERTURE D'UNE NOUVELLE SESSION DE CAISSE
// -------------------------------------------------------------
cashRouter.post('/sessions/open', guard.perm('cash:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      openingAmount: z.number().min(0, { message: 'Le montant du fond de caisse initial doit être positif ou nul' }).default(0),
    });
    const data = schema.parse(req.body);

    const session = await withTenantContext(req.auth!, async (client) => {
      // Vérifier si une session n'est pas déjà ouverte dans l'entreprise
      const existing = await client.query(
        `SELECT id FROM public.cash_sessions WHERE company_id = $1 AND status = 'open'`,
        [req.auth!.companyId]
      );
      if (existing.rows.length > 0) {
        throw createHttpError(
          409,
          "Une session de caisse est déjà active pour cette entreprise. Clôturez-la avant d'en ouvrir une nouvelle.",
          'CASH_SESSION_ALREADY_OPEN'
        );
      }

      const result = await client.query(
        `INSERT INTO public.cash_sessions (company_id, opened_by, opening_amount, status)
         VALUES ($1, $2, $3, 'open')
         RETURNING *`,
        [req.auth!.companyId, req.auth!.userId, data.openingAmount]
      );
      return result.rows[0];
    });

    res.status(201).json({
      success: true,
      message: 'Session de caisse ouverte avec succès',
      data: session,
    });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 5. CLÔTURE D'UNE SESSION DE CAISSE (Procédure SECURITY DEFINER close_cash_session)
// -------------------------------------------------------------
cashRouter.post('/sessions/:id/close', guard.perm('cash:write', { readOnly: 'allow' }), async (req, res, next) => {
  try {
    const sessionId = req.params.id;
    const schema = z.object({
      actualAmount: z.number().min(0, { message: 'Le montant d\'espèces compté doit être positif ou nul' }),
    });
    const data = schema.parse(req.body);

    const closedSession = await withTenantContext(req.auth!, async (client) => {
      const pendingPayRes = await client.query(
        `SELECT COUNT(p.id)::INT AS cnt,
                STRING_AGG(DISTINCT s.invoice_number, ', ') AS invoices
         FROM public.payments p
         JOIN public.sales s ON s.id = p.sale_id AND s.company_id = p.company_id
         WHERE p.cash_session_id = $1 AND s.status = 'pending'`,
        [sessionId]
      );
      const pendingCount = Number(pendingPayRes.rows[0]?.cnt || 0);
      if (pendingCount > 0) {
        throw createHttpError(
          409,
          `Impossible de clôturer la caisse : ${pendingCount > 1 ? `${pendingCount} paiements restent rattachés` : '1 paiement reste rattaché'} à des tickets en attente non finalisés (${pendingPayRes.rows[0]?.invoices || ''}). Finalisez ou retirez ces paiements avant de clôturer.`,
          'PENDING_SALE_PAYMENTS'
        );
      }

      await client.query(
        `SELECT public.close_cash_session($1::UUID, $2::NUMERIC)`,
        [sessionId, data.actualAmount]
      );

      const sRes = await client.query(
        `SELECT * FROM public.cash_sessions WHERE id = $1`,
        [sessionId]
      );
      const computed = await buildZReportForSession(client, sRes.rows[0]);
      return {
        ...sRes.rows[0],
        ...computed,
      };
    });

    res.json({
      success: true,
      message: "Session de caisse clôturée avec calcul automatique du solde théorique et de l'écart",
      data: closedSession,
    });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 6. LISTE DES DÉPENSES DE CAISSE
// -------------------------------------------------------------
cashRouter.get('/expenses', guard.perm(['expenses:read', 'cash:read', 'reports:read']), async (req, res, next) => {
  try {
    const { cashSessionId, category, startDate, endDate, limit = '50', offset = '0' } = req.query;

    const expenses = await withTenantContext(req.auth!, async (client) => {
      let query = `
        SELECT e.*, u.full_name as author_name, cs.status as cash_session_status,
               EXISTS (SELECT 1 FROM public.expense_receipts er WHERE er.expense_id = e.id) AS has_receipt
        FROM public.expenses e
        LEFT JOIN public.users u ON u.id = e.user_id
        LEFT JOIN public.cash_sessions cs ON cs.id = e.cash_session_id
        WHERE 1=1
      `;
      const params: any[] = [];

      if (cashSessionId) {
        params.push(cashSessionId);
        query += ` AND e.cash_session_id = $${params.length}`;
      }

      if (category) {
        params.push(category);
        query += ` AND e.category = $${params.length}`;
      }

      if (startDate) {
        params.push(startDate);
        query += ` AND e.created_at >= $${params.length}`;
      }

      if (endDate) {
        params.push(endDate);
        query += ` AND e.created_at <= $${params.length}`;
      }

      query += ` ORDER BY e.created_at DESC`;

      const page = parsePagination(limit, offset, 50);
      params.push(page.limit);
      query += ` LIMIT $${params.length}`;

      params.push(page.offset);
      query += ` OFFSET $${params.length}`;

      const result = await client.query(query, params);
      return result.rows;
    });

    res.json({ success: true, data: expenses });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// 7. ENREGISTREMENT D'UNE DÉPENSE SORTIE DE CAISSE
// -------------------------------------------------------------
cashRouter.post('/expenses', guard.perm('expenses:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      cashSessionId: z.string().uuid().optional(),
      category: z.string().trim().min(1, { message: 'Choisissez ou écrivez une catégorie' }).max(100),
      amount: z.number().positive({ message: 'Le montant de la dépense doit être strictement positif' }),
      description: z.string().min(1, { message: 'Une description ou motif de la dépense est requis' }),
      // Lot C, étape 2 : d'où sort l'argent (liste du pays), date, photo du reçu facultative.
      source: z.enum(ALL_EXPENSE_SOURCES).optional().default('cash'),
      expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date invalide' }).optional(),
      receipt: z.object({ mimeType: z.string(), data: z.string() }).nullable().optional(),
    });
    const data = schema.parse(req.body);

    const receipt = decodeReceipt(data.receipt);
    if (receipt && !receipt.ok) {
      res.status(400).json({ success: false, error: { code: 'INVALID_RECEIPT', message: receipt.message }, fields: [{ field: 'receipt', message: receipt.message }] });
      return;
    }
    const today = todayIsoDate();
    if (data.expenseDate && data.expenseDate > today) {
      const message = 'La date de la dépense ne peut pas être dans le futur.';
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message }, fields: [{ field: 'expenseDate', message }] });
      return;
    }

    let refused: { available: number; currency: string; sessionId: string } | null = null;
    let failure: { status: number; code: string; field: string; message: string } | null = null;
    const expense = await withTenantContext(req.auth!, async (client) => {
      const country = await readCompanyCountry(client, req.auth!.companyId);
      if (!expenseSourcesFor(country).includes(data.source)) {
        failure = { status: 400, code: 'INVALID_EXPENSE_SOURCE', field: 'source', message: 'Cette source n’existe pas pour ce pays.' };
        return null;
      }

      let sessionId: string | null = null;
      if (data.source === 'cash') {
        // Déterminer la session de caisse : une sortie « Caisse » exige une caisse ouverte.
        sessionId = data.cashSessionId || null;
        if (!sessionId) {
          const active = await client.query(
            `SELECT id FROM public.cash_sessions WHERE company_id = $1 AND status = 'open' LIMIT 1`,
            [req.auth!.companyId]
          );
          sessionId = active.rows[0]?.id || null;
        }
        if (!sessionId) {
          failure = { status: 409, code: 'CASH_SESSION_CLOSED', field: 'source', message: CASH_CLOSED_MESSAGE };
          return null;
        }
        // Lot C : une dépense payée par la caisse ne peut pas dépasser les espèces du tiroir.
        const drawer = await lockDrawerAndReadCash(client, req.auth!.companyId, sessionId);
        if (!drawer) {
          failure = { status: 409, code: 'CASH_SESSION_CLOSED', field: 'source', message: CASH_CLOSED_MESSAGE };
          return null;
        }
        if (data.amount > drawer.available + 1e-9) {
          refused = { ...drawer, sessionId };
          return null;
        }
      }

      const result = await client.query(
        `INSERT INTO public.expenses (company_id, user_id, cash_session_id, category, amount, description, source, expense_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::DATE)
         RETURNING *`,
        [
          req.auth!.companyId,
          req.auth!.userId,
          sessionId,
          data.category,
          data.amount,
          data.description,
          data.source,
          // L'argent de la caisse sort aujourd'hui : la date choisie ne vaut que pour les autres sources.
          data.source === 'cash' ? today : (data.expenseDate || today),
        ]
      );
      const row = result.rows[0];
      if (receipt && receipt.ok) {
        await client.query(
          `INSERT INTO public.expense_receipts (company_id, expense_id, mime_type, size_bytes, content, created_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [req.auth!.companyId, row.id, receipt.mimeType, receipt.bytes.length, receipt.bytes, req.auth!.userId]
        );
      }
      return { ...row, has_receipt: !!(receipt && receipt.ok) };
    });

    if (failure) {
      const f = failure as { status: number; code: string; field: string; message: string };
      res.status(f.status).json({ success: false, error: { code: f.code, message: f.message }, fields: [{ field: f.field, message: f.message }] });
      return;
    }

    if (refused) {
      const r = refused as { available: number; currency: string; sessionId: string };
      // Historique : qui, quel montant, quand (sans le montant du tiroir, que le gérant peut lire).
      await writeAppAudit(req, 'cash.expense_refused', 'expenses', null, null, {
        amount: data.amount,
        category: data.category,
        description: data.description,
        reason: 'Pas assez d’espèces en caisse',
      });
      // Propriétaire seul : les chiffres. Gérant et caissier : aucun montant (comptage à l'aveugle).
      const message = drawerRefusalMessage(req.auth, r.available, data.amount, r.currency);
      res.status(400).json({
        success: false,
        error: { code: 'INSUFFICIENT_CASH_IN_DRAWER', message },
        fields: [{ field: 'amount', message }],
      });
      return;
    }

    res.status(201).json({
      success: true,
      message: 'Dépense enregistrée avec succès',
      data: expense,
    });
  } catch (error) {
    next(error);
  }
});

// Lot C, étape 2 : photo du reçu, pour le propriétaire et le gérant seulement.
cashRouter.get('/expenses/:id/receipt', guard.perm(['expenses:read', 'cash:read', 'reports:read']), async (req, res, next) => {
  try {
    if (!canSeeReceipts(req.auth)) {
      res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Seuls le propriétaire et le gérant voient la photo du reçu.' } });
      return;
    }
    const parsed = z.string().uuid().safeParse(req.params.id);
    if (!parsed.success) {
      res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Photo introuvable' } });
      return;
    }
    const row = await withTenantContext(req.auth!, async (client) => {
      const r = await client.query(`SELECT mime_type, content FROM public.expense_receipts WHERE expense_id = $1`, [parsed.data]);
      return r.rows[0] || null;
    });
    if (!row) {
      res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Photo introuvable' } });
      return;
    }
    res.setHeader('Content-Type', row.mime_type);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content));
  } catch (error) {
    next(error);
  }
});

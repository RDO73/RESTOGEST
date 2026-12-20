import crypto from 'node:crypto';
import type { IDbClient } from '../../db/pool.js';
import { MOBILE_MONEY_REFERENCE } from '../shared/payment-channels.js';

export type PaymentMethodCode =
  | 'cash'
  | 'card'
  | 'mobile_money'
  | 'transfer'
  | 'check'
  | 'other';

export type UiPaymentMethodCode =
  | PaymentMethodCode
  | 'wave'
  | 'orange_money'
  | 'free_money'
  | 'mtn_momo';

export interface SaleTotalsSummary {
  subtotal: number;
  discountAmount: number;
  deliveryFee: number;
  taxRate: number;
  taxableBase: number;
  taxAmount: number;
  totalDue: number;
  paidAmount: number;
  remainingDue: number;
}

export interface TenderedSplitResult {
  appliedAmount: number;
  tenderedAmount: number;
  changeAmount: number;
}

export function createHttpError(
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
 * Arrondi strict à 2 décimales cohérent avec ROUND(NUMERIC, 2) PostgreSQL.
 */
export function roundMoney(value: unknown): number {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

export function generateUniqueInvoiceNumber(prefix = 'FAC'): string {
  const stamp = Date.now().toString().slice(-6);
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `${prefix}-${stamp}-${rand}`;
}

export function normalizeDbPaymentMethod(rawMethod: string): {
  paymentMethod: PaymentMethodCode;
  inferredReference: string | null;
} {
  const m = String(rawMethod || '').trim().toLowerCase();
  // Moyens mobiles nommés (Wave, Orange Money, Free Money, MTN MoMo) : « mobile_money » + nom en référence.
  if (MOBILE_MONEY_REFERENCE[m]) {
    return { paymentMethod: 'mobile_money', inferredReference: MOBILE_MONEY_REFERENCE[m] };
  }
  if (
    m === 'cash' ||
    m === 'card' ||
    m === 'mobile_money' ||
    m === 'transfer' ||
    m === 'check' ||
    m === 'other'
  ) {
    return { paymentMethod: m, inferredReference: null };
  }
  throw createHttpError(400, `Mode de paiement non reconnu : ${rawMethod}`, 'INVALID_PAYMENT_METHOD', 'paymentMethod');
}

/**
 * Calcule les totaux d'une vente en alignement strict avec public.complete_sale().
 */
export function computeSaleTotals(params: {
  subtotal: number;
  discountAmount: number;
  deliveryFee: number;
  taxRate: number;
  paidAmount: number;
}): SaleTotalsSummary {
  const subtotal = Math.max(0, roundMoney(params.subtotal));
  const discountAmount = Math.max(0, roundMoney(params.discountAmount));
  const deliveryFee = Math.max(0, roundMoney(params.deliveryFee));
  const taxRate = Math.max(0, Number(params.taxRate || 0));
  const taxableBase = Math.max(0, roundMoney(subtotal - discountAmount));
  const taxAmount = roundMoney((taxableBase * taxRate) / 100);
  const totalDue = roundMoney(taxableBase + taxAmount + deliveryFee);
  const paidAmount = Math.max(0, roundMoney(params.paidAmount));
  const remainingDue = Math.max(0, roundMoney(totalDue - paidAmount));

  return {
    subtotal,
    discountAmount,
    deliveryFee,
    taxRate,
    taxableBase,
    taxAmount,
    totalDue,
    paidAmount,
    remainingDue,
  };
}

/**
 * Détermine le montant comptabilisé (appliedAmount) et la monnaie rendue (changeAmount).
 * Pour les espèces : un montant remis >= reste à payer enregistre exactement remainingDue
 * dans payments.amount et stocke tendered_amount / change_amount pour la traçabilité.
 */
export function computeTenderedAndChange(params: {
  paymentMethod: PaymentMethodCode;
  rawAmount: number;
  remainingDue: number;
}): TenderedSplitResult {
  const remaining = roundMoney(params.remainingDue);
  const raw = roundMoney(params.rawAmount);

  if (!Number.isFinite(raw) || raw <= 0) {
    throw createHttpError(
      400,
      'Le montant saisi doit être strictement supérieur à 0.',
      'INVALID_PAYMENT_AMOUNT', 'amount'
    );
  }

  if (remaining <= 0) {
    throw createHttpError(
      409,
      'Ce ticket est déjà intégralement réglé (reste à payer : 0).',
      'SALE_ALREADY_PAID'
    );
  }

  if (params.paymentMethod === 'cash') {
    if (raw > remaining) {
      return {
        appliedAmount: remaining,
        tenderedAmount: raw,
        changeAmount: roundMoney(raw - remaining),
      };
    }
    return {
      appliedAmount: raw,
      tenderedAmount: raw,
      changeAmount: 0,
    };
  }

  // Modes non-espèces (Wave, Orange Money, Carte, Virement...) : pas de rendu monnaie
  if (raw > remaining + 0.01) {
    throw createHttpError(
      400,
      'Le montant saisi dépasse le reste à payer. Le rendu de monnaie est réservé aux paiements en espèces.',
      'OVERPAYMENT_NON_CASH_NOT_ALLOWED', 'amount'
    );
  }

  const snapped = Math.abs(raw - remaining) <= 0.01 ? remaining : raw;
  return {
    appliedAmount: snapped,
    tenderedAmount: snapped,
    changeAmount: 0,
  };
}

/**
 * Recherche une session de caisse ouverte accessible sous RLS.
 */
export async function resolveOpenCashSessionId(
  client: IDbClient,
  preferredSessionId?: string | null
): Promise<string | null> {
  if (preferredSessionId) {
    const specific = await client.query(
      `SELECT id FROM public.cash_sessions WHERE id = $1 AND status = 'open' LIMIT 1`,
      [preferredSessionId]
    );
    if (specific.rows.length > 0) {
      return specific.rows[0].id;
    }
  }

  const openRes = await client.query(
    `SELECT id FROM public.cash_sessions WHERE status = 'open' ORDER BY opened_at DESC LIMIT 1`
  );
  return openRes.rows[0]?.id || null;
}

/**
 * Verrouille la vente FOR UPDATE et recalcule ses totaux réels depuis sale_items et payments.
 */
export async function fetchSaleStateWithLock(client: IDbClient, saleId: string) {
  const saleRes = await client.query(
    `SELECT s.* FROM public.sales s WHERE s.id = $1 FOR UPDATE`,
    [saleId]
  );
  if (saleRes.rows.length === 0) {
    return null;
  }
  const sale = saleRes.rows[0];

  // Une connexion exécute ses requêtes l'une après l'autre : pas de Promise.all sur le même client.
  const compRes = await client.query(
    `SELECT default_tax_rate FROM public.companies WHERE id = $1`,
    [sale.company_id]
  );
  const itemsRes = await client.query(
    `SELECT COALESCE(SUM(subtotal), 0) AS subtotal FROM public.sale_items WHERE sale_id = $1`,
    [sale.id]
  );
  const payRes = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS paid_amount FROM public.payments WHERE sale_id = $1`,
    [sale.id]
  );

  const taxRate = Number(compRes.rows[0]?.default_tax_rate || 0);
  const subtotal = Number(itemsRes.rows[0]?.subtotal || 0);
  const paidAmount = Number(payRes.rows[0]?.paid_amount || 0);

  const totals = computeSaleTotals({
    subtotal,
    discountAmount: Number(sale.discount_amount || 0),
    deliveryFee: Number(sale.delivery_fee || 0),
    taxRate,
    paidAmount,
  });

  return {
    sale,
    totals,
  };
}

/**
 * Insère une ligne dans public.payments après vérification caisse.
 */
export async function insertSalePaymentRecord(
  client: IDbClient,
  params: {
    companyId: string;
    saleId: string;
    cashSessionId: string | null;
    paymentMethod: PaymentMethodCode;
    appliedAmount: number;
    tenderedAmount: number;
    changeAmount: number;
    reference?: string | null;
  }
) {
  if (params.paymentMethod === 'cash' && !params.cashSessionId) {
    throw createHttpError(
      400,
      'Aucune session de caisse ouverte. Veuillez ouvrir votre caisse avant d’encaisser en espèces.',
      'CASH_SESSION_REQUIRED'
    );
  }

  const res = await client.query(
    `INSERT INTO public.payments (
       company_id, sale_id, cash_session_id, payment_method,
       amount, tendered_amount, change_amount, reference
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      params.companyId,
      params.saleId,
      params.cashSessionId,
      params.paymentMethod,
      params.appliedAmount,
      params.tenderedAmount,
      params.changeAmount,
      params.reference || null,
    ]
  );

  return res.rows[0];
}

/**
 * Construit le reçu complet d'une vente (ticket comptoir, livraison, Express).
 */
export async function buildSaleReceiptPayload(
  client: IDbClient,
  companyId: string,
  saleId: string
) {
  const compRes = await client.query(
    `SELECT name, currency, default_tax_rate, whatsapp_phone
     FROM public.companies WHERE id = $1`,
    [companyId]
  );
  const company = compRes.rows[0];
  if (!company) return null;

  const saleRes = await client.query(
    `SELECT s.*, u.full_name as server_name, c.full_name as customer_name, c.phone as customer_phone
     FROM public.sales s
     LEFT JOIN public.users u ON u.id = s.user_id
     LEFT JOIN public.customers c ON c.id = s.customer_id
     WHERE s.id = $1`,
    [saleId]
  );

  if (saleRes.rows.length === 0) return null;
  const sale = saleRes.rows[0];

  const itemsRes = await client.query(
    `SELECT si.*, p.name as product_name, p.unit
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

  const itemsSubtotal = itemsRes.rows.reduce(
    (sum: number, it: any) => sum + parseFloat(it.subtotal || 0),
    0
  );
  const totalPaid = paymentsRes.rows.reduce(
    (sum: number, p: any) => sum + parseFloat(p.amount || 0),
    0
  );
  const totalTendered = paymentsRes.rows.reduce(
    (sum: number, p: any) =>
      sum + parseFloat(p.tendered_amount !== null && p.tendered_amount !== undefined ? p.tendered_amount : p.amount || 0),
    0
  );
  const totalChange = paymentsRes.rows.reduce(
    (sum: number, p: any) => sum + parseFloat(p.change_amount || 0),
    0
  );

  const liveTotals = computeSaleTotals({
    subtotal: sale.status === 'pending' ? itemsSubtotal : parseFloat(sale.subtotal || itemsSubtotal),
    discountAmount: parseFloat(sale.discount_amount || 0),
    deliveryFee: parseFloat(sale.delivery_fee || 0),
    taxRate: parseFloat(company.default_tax_rate || 0),
    paidAmount: totalPaid,
  });

  const finalTotalAmount =
    sale.status === 'pending' ? liveTotals.totalDue : parseFloat(sale.total_amount || liveTotals.totalDue);

  return {
    saleId: sale.id,
    company: {
      name: company.name,
      currency: company.currency,
      taxRate: company.default_tax_rate,
      phone: company.whatsapp_phone || null,
      address: null,
    },
    receiptHeader: {
      invoiceNumber: sale.invoice_number,
      date: sale.completed_at || sale.created_at,
      serverName: sale.server_name,
      customerName: sale.customer_name || 'Client Comptoir',
      customerPhone: sale.customer_phone || null,
      notes: sale.notes || null,
      status: sale.status,
    },
    items: itemsRes.rows.map((it: any) => ({
      productId: it.product_id,
      productName: it.product_name,
      unit: it.unit,
      quantity: parseFloat(it.quantity),
      unitPrice: parseFloat(it.unit_price),
      subtotal: parseFloat(it.subtotal),
      notes: it.notes || null,
    })),
    totals: {
      subtotal: sale.status === 'pending' ? liveTotals.subtotal : parseFloat(sale.subtotal || liveTotals.subtotal),
      discountAmount: parseFloat(sale.discount_amount || 0),
      deliveryFee: parseFloat(sale.delivery_fee || 0),
      taxAmount: sale.status === 'pending' ? liveTotals.taxAmount : parseFloat(sale.tax_amount || liveTotals.taxAmount),
      totalAmount: finalTotalAmount,
      paidAmount: totalPaid,
      tenderedAmount: roundMoney(totalTendered),
      changeAmount: roundMoney(totalChange),
      remainingDue: Math.max(0, roundMoney(finalTotalAmount - totalPaid)),
    },
    payments: paymentsRes.rows.map((p: any) => ({
      id: p.id,
      method: p.payment_method,
      amount: parseFloat(p.amount),
      tenderedAmount:
        p.tendered_amount !== null && p.tendered_amount !== undefined
          ? parseFloat(p.tendered_amount)
          : parseFloat(p.amount),
      changeAmount: parseFloat(p.change_amount || 0),
      reference: p.reference,
      date: p.paid_at,
    })),
  };
}

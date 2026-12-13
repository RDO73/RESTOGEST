import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { OWNER_SUPER_ADMIN_USER_ID, requireAuth, requirePermission } from '../../middlewares/auth-middleware.js';
import { adminPool, type IDbClient } from '../../db/pool.js';
import { config } from '../../config/env.js';
import {
  getCountryByCode,
  resolveCountryPricingMatrix,
  getCountryPaymentContext,
  computeConsolidatedMultiCurrencyFinances,
} from './african-market.service.js';
import { getPaymentProviderAdapter } from './providers/payment-adapters.js';
import {
  getUserTermsAcceptanceStatus,
  resolveCompanySubscriptionState,
} from './subscription-guard.service.js';
import { DEMO_TENANT_ID } from '../../db/demo-seed.js';
import { hasPermission } from '../../auth/permissions.js';

/** Erreurs de paiement d’abonnement liées à un champ du formulaire (ajout de `fields`, sans changer `error`). */
const SUBSCRIPTION_ERROR_FIELDS: Record<string, string> = {
  INVALID_PROMO_CODE: 'promoCode',
  PROMO_ALREADY_USED: 'promoCode',
  MANUAL_REFERENCE_REQUIRED: 'manualReference',
  INVALID_COUNTRY_PAYMENT_METHOD: 'paymentMethod',
};
function subscriptionErrorFields(code?: string, message?: string): { fields?: Array<{ field: string; message: string }> } {
  const field = code ? SUBSCRIPTION_ERROR_FIELDS[code] : undefined;
  return field ? { fields: [{ field, message: message || 'Valeur invalide.' }] } : {};
}

export const subscriptionsRouter = Router();

async function withAdminTransaction<T>(fn: (client: IDbClient) => Promise<T>): Promise<T> {
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    throw err;
  } finally {
    client.release();
  }
}

const DEFAULT_PLANS = [
  {
    code: 'ESSENTIEL',
    name: 'Essentiel POS',
    monthlyPrice: 15000,
    quarterlyPrice: 42000,
    semiannualPrice: 81000,
    yearlyPrice: 150000,
    setupFee: 0,
    trialDays: 14,
    maxUsers: 3,
    maxLocations: 1,
    maxTables: 15,
    maxProducts: 100,
    features: [
      'Caisse tactile POS & Tickets',
      'Menu Digital QR Code (jusqu’à 15 tables)',
      'Suivi des stocks de base',
      'Clôture de caisse Z quotidienne',
      '1 établissement • 3 utilisateurs',
    ],
  },
  {
    code: 'PRO',
    name: 'Pro Cloud Restaurant',
    monthlyPrice: 29000,
    quarterlyPrice: 81000,
    semiannualPrice: 156000,
    yearlyPrice: 290000,
    setupFee: 0,
    trialDays: 14,
    maxUsers: 10,
    maxLocations: 1,
    maxTables: 50,
    maxProducts: 500,
    features: [
      'Plan de salle interactif & Commandes QR illimitées',
      'Écran Cuisine (KDS) temps réel & alertes sonores',
      'Recettes & déstockage anti-coulage automatique',
      'Livraison & Récapitulatif WhatsApp',
      'Rapports Z exportables & Statistiques digitales',
    ],
  },
  {
    code: 'ENTREPRISE',
    name: 'Entreprise Multi-Sites',
    monthlyPrice: 59000,
    quarterlyPrice: 165000,
    semiannualPrice: 318000,
    yearlyPrice: 590000,
    setupFee: 25000,
    trialDays: 14,
    maxUsers: 999,
    maxLocations: 10,
    maxTables: 999,
    maxProducts: 9999,
    features: [
      'Multi-établissements & Utilisateurs illimités',
      'Audit de sécurité complet & Contrôle des écarts',
      'Menu QR multi-zones VIP, Terrasse & À emporter',
      'Support prioritaire 24/7 (Sénégal & Guinée)',
      'Accompagnement déploiement sur site inclus',
    ],
  },
];

export function computeSaasWebhookSignature(payload: string): string {
  const secret = process.env.SAAS_WEBHOOK_SECRET || config.jwt.secret;
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

async function ensureDefaultPlansAndMerchant(client: IDbClient): Promise<void> {
  for (const p of DEFAULT_PLANS) {
    await client.query(
      `INSERT INTO public.subscription_plans (
         code, name, monthly_price, quarterly_price, semiannual_price, yearly_price,
         setup_fee, trial_days, max_users, max_locations, max_tables, max_products,
         currency, features, is_active
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'XOF', $13::jsonb, TRUE)
       ON CONFLICT (name) DO UPDATE
       SET code = COALESCE(public.subscription_plans.code, EXCLUDED.code),
           quarterly_price = CASE WHEN public.subscription_plans.quarterly_price = 0 THEN EXCLUDED.quarterly_price ELSE public.subscription_plans.quarterly_price END,
           semiannual_price = CASE WHEN public.subscription_plans.semiannual_price = 0 THEN EXCLUDED.semiannual_price ELSE public.subscription_plans.semiannual_price END,
           max_users = COALESCE(public.subscription_plans.max_users, EXCLUDED.max_users),
           max_locations = COALESCE(public.subscription_plans.max_locations, EXCLUDED.max_locations),
           max_tables = COALESCE(public.subscription_plans.max_tables, EXCLUDED.max_tables),
           max_products = COALESCE(public.subscription_plans.max_products, EXCLUDED.max_products)`,
      [
        p.code,
        p.name,
        p.monthlyPrice,
        p.quarterlyPrice,
        p.semiannualPrice,
        p.yearlyPrice,
        p.setupFee,
        p.trialDays,
        p.maxUsers,
        p.maxLocations,
        p.maxTables,
        p.maxProducts,
        JSON.stringify(p.features),
      ]
    );
  }

  const merchCount = await client.query(`SELECT COUNT(*)::INT AS cnt FROM public.saas_merchant_settings`);
  if (Number(merchCount.rows[0]?.cnt || 0) === 0) {
    await client.query(
      `INSERT INTO public.saas_merchant_settings (
         legal_name, brand_name, support_email, support_phone, whatsapp_phone,
         address, default_currency, active_provider, wave_merchant_number,
         orange_money_merchant_number, mtn_momo_merchant_number,
         bank_name, bank_account_name, bank_iban
       )
       VALUES (
         'Hadiry Dramé (Fondateur & Exploitant — activité en lancement commercial)', 'MyRestoGest', 'hadirydrame@gmail.com',
         '+221 78 897 93 42', '+221 78 897 93 42',
         'Sénégal & Guinée', 'XOF', 'manual_wave_sn',
         '+221788979342', NULL, NULL,
         NULL, NULL, NULL
       )`
    );
  }
}

function sanitizeMerchantRow(row: any): any {
  if (!row) return null;
  const iban = String(row.bank_iban || '');
  const isFakeIban = /0010\s*2030\s*4050|SN08\s*0010/i.test(iban);
  if (!isFakeIban) return row;
  return {
    ...row,
    bank_iban: null,
    bank_name: null,
    bank_account_name: null,
  };
}

async function resolveEffectivePlanPrice(
  client: any,
  params: {
    companyId: string;
    plan: any;
    billingPeriod: 'monthly' | 'quarterly' | 'semiannual' | 'yearly';
    countryCode?: string | null;
  }
) {
  const compRes = await client.query(
    `SELECT country_code, currency FROM public.companies WHERE id = $1`,
    [params.companyId]
  );
  const settingsRes = await client.query(
    `SELECT currency, country FROM public.company_settings WHERE company_id = $1`,
    [params.companyId]
  );
  const effectiveCountry = (
    params.countryCode ||
    settingsRes.rows[0]?.country ||
    compRes.rows[0]?.country_code ||
    'SN'
  )
    .trim()
    .toUpperCase();

  const pricingMatrix = await resolveCountryPricingMatrix(client, effectiveCountry, [params.plan]);
  const periodPrice = pricingMatrix[params.plan.code]?.[params.billingPeriod];
  let currency = 'XOF';
  let baseSubscriptionPrice = Number(params.plan.monthly_price);
  let setupFee = Number(params.plan.setup_fee || 0);

  if (periodPrice?.hasOfficialLocalPrice && periodPrice.officialLocalPrice !== null) {
    currency = periodPrice.currencyCode;
    baseSubscriptionPrice = periodPrice.officialLocalPrice;
    setupFee = periodPrice.setupFee;
  } else {
    const legacyCurrency = settingsRes.rows[0]?.currency || compRes.rows[0]?.currency || 'XOF';
    const legacy = getPlanPriceForPeriod(params.plan, params.billingPeriod, legacyCurrency);
    currency = legacyCurrency;
    baseSubscriptionPrice = legacy.baseSubscriptionPrice;
    setupFee = legacy.setupFee;
  }

  const subRes = await client.query(
    `SELECT * FROM public.company_subscriptions WHERE company_id = $1`,
    [params.companyId]
  );
  const currentSub = subRes.rows[0] || null;
  const effectiveSetupFee =
    currentSub && currentSub.status === 'active' && currentSub.plan_code === params.plan.code ? 0 : setupFee;

  return {
    effectiveCountry,
    currency,
    baseSubscriptionPrice,
    effectiveSetupFee,
    currentSub,
  };
}

const PROMO_CATALOG: Record<string, { discountRate: number; label: string }> = {
  BIENVENUE10: { discountRate: 0.1, label: 'Offre de bienvenue (-10 % sur le forfait)' },
};

/** Correspondance d'une transaction avec le code promo $2 (inclut l'historique BIENVENUE10 antérieur à la colonne promo_code). */
const PROMO_MATCH_SQL = `(
  UPPER(COALESCE(promo_code, '')) = $2
  OR ($2 = 'BIENVENUE10' AND promo_code IS NULL AND discount_amount > 0)
)`;

async function evaluatePromoCodeForCompany(
  client: any,
  params: {
    companyId: string;
    promoCode?: string | null;
    baseSubscriptionPrice: number;
    setupFee: number;
  }
) {
  const normalized = String(params.promoCode || '').trim().toUpperCase();
  const totalBeforeDiscount = Math.max(0, params.baseSubscriptionPrice + params.setupFee);

  if (!normalized) {
    return {
      valid: true,
      promoCode: null as string | null,
      discountPercent: 0,
      discountAmount: 0,
      totalBeforeDiscount,
      totalAfterDiscount: totalBeforeDiscount,
      label: null as string | null,
    };
  }

  const rule = PROMO_CATALOG[normalized];
  if (!rule) {
    return {
      errorStatus: 400,
      errorCode: 'INVALID_PROMO_CODE',
      errorMessage: `Le code promotionnel « ${normalized} » est invalide ou expiré.`,
    };
  }

  // Seule une transaction CONFIRMÉE consomme le code promo : un paiement resté en attente
  // ou abandonné ne bloque pas une nouvelle tentative (l'ancienne tentative en attente est
  // alors marquée « abandoned » à la création de la nouvelle transaction).
  const usedRes = await client.query(
    `SELECT id, status FROM public.saas_subscription_transactions
     WHERE company_id = $1
       AND status = 'confirmed'
       AND ${PROMO_MATCH_SQL}
     LIMIT 1`,
    [params.companyId, normalized]
  );
  if (usedRes.rows.length > 0) {
    return {
      errorStatus: 409,
      errorCode: 'PROMO_ALREADY_USED',
      errorMessage: `Le code promotionnel « ${normalized} » a déjà été utilisé par votre établissement.`,
    };
  }

  const discountAmount = Math.round(params.baseSubscriptionPrice * rule.discountRate);
  const totalAfterDiscount = Math.max(0, totalBeforeDiscount - discountAmount);
  return {
    valid: true,
    promoCode: normalized,
    discountPercent: Math.round(rule.discountRate * 100),
    discountAmount,
    totalBeforeDiscount,
    totalAfterDiscount,
    label: rule.label,
  };
}

function getPeriodDays(billingPeriod: string): number {
  if (billingPeriod === 'yearly') return 365;
  if (billingPeriod === 'semiannual') return 180;
  if (billingPeriod === 'quarterly') return 90;
  return 30;
}

function getPlanPriceForPeriod(plan: any, billingPeriod: string, currency: string): {
  baseSubscriptionPrice: number;
  setupFee: number;
} {
  const rate = currency === 'GNF' ? 15 : 1;
  let baseXof = Number(plan.monthly_price);
  if (billingPeriod === 'quarterly') {
    baseXof = Number(plan.quarterly_price || Number(plan.monthly_price) * 3);
  } else if (billingPeriod === 'semiannual') {
    baseXof = Number(plan.semiannual_price || Number(plan.monthly_price) * 6);
  } else if (billingPeriod === 'yearly') {
    baseXof = Number(plan.yearly_price);
  }
  const setupXof = Number(plan.setup_fee || 0);
  return {
    baseSubscriptionPrice: Math.round(baseXof * rate),
    setupFee: Math.round(setupXof * rate),
  };
}

function computeProviderFeeRate(method: string): number {
  if (['bank_transfer', 'manual'].includes(method)) return 0;
  if (method === 'wave') return 0.01; // 1% Wave Business
  if (['orange_money', 'mtn_momo'].includes(method)) return 0.015; // 1.5% Mobile Money
  if (['paydunya', 'paytech', 'cinetpay'].includes(method)) return 0.02; // 2% Agrégateur
  if (method === 'card_visa_uba') return 0.025; // 2.5% Carte Visa/Mastercard
  return 0.015;
}

async function confirmSaasTransactionAndActivateSubscription(
  client: IDbClient,
  txRow: any,
  opts: {
    providerTransactionId?: string | null;
    confirmedByUserId?: string | null;
    isWebhook?: boolean;
  } = {}
): Promise<{
  alreadyConfirmed: boolean;
  transaction: any;
  subscription: any;
  invoice: any;
}> {
  if (txRow.status === 'confirmed') {
    const updatedTx = await client.query(
      `UPDATE public.saas_subscription_transactions
       SET webhook_confirmations_count = webhook_confirmations_count + CASE WHEN $2 THEN 1 ELSE 0 END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [txRow.id, Boolean(opts.isWebhook)]
    );
    const subRes = await client.query(
      `SELECT * FROM public.company_subscriptions WHERE company_id = $1`,
      [txRow.company_id]
    );
    const invRes = await client.query(
      `SELECT * FROM public.saas_invoices WHERE transaction_id = $1`,
      [txRow.id]
    );
    return {
      alreadyConfirmed: true,
      transaction: updatedTx.rows[0],
      subscription: subRes.rows[0] || null,
      invoice: invRes.rows[0] || null,
    };
  }

  // Un code promo ne peut être consommé qu'une seule fois : refuser la confirmation manuelle
  // d'une seconde transaction remisée avec le même code (ex. ancienne tentative abandonnée).
  const txPromo = String(txRow.promo_code || '').trim().toUpperCase();
  if (txPromo && !opts.isWebhook) {
    const promoUsed = await client.query(
      `SELECT transaction_ref FROM public.saas_subscription_transactions
       WHERE company_id = $1 AND id <> $3 AND status = 'confirmed' AND ${PROMO_MATCH_SQL}
       LIMIT 1`,
      [txRow.company_id, txPromo, txRow.id]
    );
    if (promoUsed.rows.length > 0) {
      const err: any = new Error(
        `Le code promotionnel « ${txPromo} » a déjà été consommé par la transaction confirmée ${promoUsed.rows[0].transaction_ref}. Cette transaction remisée ne peut pas être confirmée.`
      );
      err.statusCode = 409;
      err.code = 'PROMO_ALREADY_USED';
      throw err;
    }
  }

  const periodDays = getPeriodDays(txRow.billing_period);

  // If subscription is currently active and in the future, extend from current_period_end, else from NOW()
  const existingSubRes = await client.query(
    `SELECT * FROM public.company_subscriptions WHERE company_id = $1 FOR UPDATE`,
    [txRow.company_id]
  );

  const now = new Date();
  let periodStart = now;
  let extensionBase = now;
  if (
    existingSubRes.rows.length > 0 &&
    existingSubRes.rows[0].status === 'active' &&
    existingSubRes.rows[0].plan_code === txRow.plan_code &&
    new Date(existingSubRes.rows[0].current_period_end) > now
  ) {
    extensionBase = new Date(existingSubRes.rows[0].current_period_end);
    periodStart = existingSubRes.rows[0].current_period_start
      ? new Date(existingSubRes.rows[0].current_period_start)
      : now;
  }
  const periodEnd = new Date(extensionBase.getTime() + periodDays * 24 * 3600 * 1000);

  const planRes = await client.query(
    `SELECT id, name FROM public.subscription_plans WHERE code = $1`,
    [txRow.plan_code]
  );
  const planId = planRes.rows[0]?.id || null;
  const planName = planRes.rows[0]?.name || txRow.plan_code;

  const subRes = await client.query(
    `INSERT INTO public.company_subscriptions (
       company_id, plan_id, plan_code, status, billing_period,
       starts_at, ends_at, current_period_start, current_period_end,
       last_payment_method, last_payment_ref, last_payment_amount, updated_at
     )
     VALUES ($1, $2, $3, 'active', $4, $5, $6, $5, $6, $7, $8, $9, NOW())
     ON CONFLICT (company_id) DO UPDATE
     SET plan_id = COALESCE(EXCLUDED.plan_id, public.company_subscriptions.plan_id),
         plan_code = EXCLUDED.plan_code,
         status = 'active',
         billing_period = EXCLUDED.billing_period,
         starts_at = EXCLUDED.starts_at,
         ends_at = EXCLUDED.ends_at,
         current_period_start = EXCLUDED.current_period_start,
         current_period_end = EXCLUDED.current_period_end,
         last_payment_method = EXCLUDED.last_payment_method,
         last_payment_ref = EXCLUDED.last_payment_ref,
         last_payment_amount = EXCLUDED.last_payment_amount,
         updated_at = NOW()
     RETURNING *`,
    [
      txRow.company_id,
      planId,
      txRow.plan_code,
      txRow.billing_period,
      periodStart.toISOString(),
      periodEnd.toISOString(),
      txRow.payment_method,
      txRow.transaction_ref,
      txRow.gross_amount,
    ]
  );
  const subscription = subRes.rows[0];

  // Propager l'activation / renouvellement aux éventuels sites secondaires rattachés en multi-sites
  await client.query(
    `UPDATE public.company_subscriptions
     SET plan_id = COALESCE($2, plan_id),
         plan_code = $3,
         status = 'active',
         billing_period = $4,
         starts_at = $5,
         ends_at = $6,
         current_period_start = $5,
         current_period_end = $6,
         updated_at = NOW()
     WHERE last_payment_ref = $1`,
    [
      `MULTI-SITE:${txRow.company_id}`,
      planId,
      txRow.plan_code,
      txRow.billing_period,
      periodStart.toISOString(),
      periodEnd.toISOString(),
    ]
  );

  const txUpdateRes = await client.query(
    `UPDATE public.saas_subscription_transactions
     SET status = 'confirmed',
         subscription_id = $2,
         provider_transaction_id = COALESCE($3, provider_transaction_id),
         webhook_verified = CASE WHEN $4 THEN TRUE ELSE webhook_verified END,
         webhook_confirmations_count = webhook_confirmations_count + CASE WHEN $4 THEN 1 ELSE 0 END,
         confirmed_by_user_id = COALESCE($5, confirmed_by_user_id),
         period_start = $6,
         period_end = $7,
         confirmed_at = NOW(),
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [
      txRow.id,
      subscription.id,
      opts.providerTransactionId || null,
      Boolean(opts.isWebhook),
      opts.confirmedByUserId || null,
      periodStart.toISOString(),
      periodEnd.toISOString(),
    ]
  );
  const confirmedTx = txUpdateRes.rows[0];

  // Fetch company details for official invoice
  const compRes = await client.query(
    `SELECT name FROM public.companies WHERE id = $1`,
    [txRow.company_id]
  );
  const company = compRes.rows[0] || { name: 'Client MyRestoGest' };

  const invoiceNumber = `FA-RG-${new Date().getFullYear()}-${Date.now().toString().slice(-5)}-${crypto
    .randomBytes(2)
    .toString('hex')
    .toUpperCase()}`;

  const invRes = await client.query(
    `INSERT INTO public.saas_invoices (
       invoice_number, company_id, subscription_id, transaction_id, country_code,
       customer_company_name, customer_email, customer_phone, customer_address,
       plan_code, plan_name, billing_period, period_start, period_end,
       currency, subtotal_amount, setup_fee_amount, discount_amount, tax_amount, total_amount,
       payment_method, payment_reference, status, issued_at, paid_at
     )
     VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9,
       $10, $11, $12, $13, $14,
       $15, $16, $17, $18, $19, $20,
       $21, $22, 'paid', NOW(), NOW()
     )
     ON CONFLICT (transaction_id) DO UPDATE
     SET updated_at = NOW()
     RETURNING *`,
    [
      invoiceNumber,
      txRow.company_id,
      subscription.id,
      confirmedTx.id,
      txRow.country_code || 'SN',
      company.name,
      company.email || null,
      company.phone || null,
      company.address || null,
      txRow.plan_code,
      planName,
      txRow.billing_period,
      periodStart.toISOString(),
      periodEnd.toISOString(),
      txRow.currency,
      txRow.subscription_price_snapshot,
      txRow.setup_fee_snapshot,
      txRow.discount_amount,
      txRow.tax_amount,
      txRow.gross_amount,
      txRow.payment_method,
      txRow.transaction_ref,
    ]
  );

  return {
    alreadyConfirmed: false,
    transaction: confirmedTx,
    subscription,
    invoice: invRes.rows[0],
  };
}

// -------------------------------------------------------------
// 1. ENDPOINT PUBLIC : COMPARATEUR DES OFFRES, PAYS & TARIFS SAAS
// -------------------------------------------------------------
subscriptionsRouter.get('/plans/public', async (req, res, next) => {
  try {
    const requestedCountry = String(req.query.countryCode || 'SN').trim().toUpperCase();
    const client = await adminPool.connect();
    try {
      await ensureDefaultPlansAndMerchant(client);
      const countriesRes = await client.query(
        `SELECT code, name, dial_code, currency_code, currency_symbol,
                decimal_separator, thousands_separator, display_format, commercial_status
         FROM public.saas_countries
         WHERE is_active = TRUE
         ORDER BY sort_order ASC, name ASC`
      );
      const plansRes = await client.query(
        `SELECT code, name, monthly_price, quarterly_price, semiannual_price, yearly_price,
                setup_fee, trial_days, max_users, max_locations, max_tables, max_products,
                currency, features, is_active
         FROM public.subscription_plans
         WHERE is_active = TRUE
         ORDER BY monthly_price ASC`
      );
      const pricingMatrix = await resolveCountryPricingMatrix(client, requestedCountry, plansRes.rows);
      const paymentCtx = await getCountryPaymentContext(client, requestedCountry);

      const merchRes = await client.query(
        `SELECT brand_name, support_email, support_phone, whatsapp_phone,
                default_currency, active_provider, manual_payment_instructions,
                bank_name, bank_account_name, bank_iban
         FROM public.saas_merchant_settings
         ORDER BY created_at ASC LIMIT 1`
      );

      res.json({
        data: {
          countries: countriesRes.rows,
          selectedCountry: paymentCtx.country,
          plans: plansRes.rows.map((p: any) => ({
            ...p,
            pricingByPeriod: pricingMatrix[p.code] || {},
          })),
          pricingMatrix,
          paymentMethods: paymentCtx.paymentMethods,
          receptionAccounts: paymentCtx.receptionAccounts,
          merchant: sanitizeMerchantRow(merchRes.rows[0]),
          supportedPaymentMethods: paymentCtx.paymentMethods.map((m: any) => ({
            code: m.method_code,
            label: m.method_label,
            providerCode: m.provider_code,
            requiresManualVerification: Boolean(m.requires_manual_verification),
            instant: !Boolean(m.requires_manual_verification),
          })),
        },
      });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// 2. WEBHOOK SÉCURISÉ PRESTATAIRES DE PAIEMENT SAAS (SECTION 8 & 12)
// -------------------------------------------------------------
const webhookPayloadSchema = z.object({
  transactionRef: z.string().min(4),
  event: z.enum(['confirmed', 'failed', 'abandoned', 'refunded']),
  providerTransactionId: z.string().optional().nullable(),
  failureReason: z.string().optional().nullable(),
  amount: z.number().optional(),
});

subscriptionsRouter.post('/webhooks/:provider', async (req, res, next) => {
  try {
    const provider = String(req.params.provider || 'gateway').toLowerCase();
    const rawBody = JSON.stringify(req.body || {});
    const fallbackSecret = process.env.SAAS_WEBHOOK_SECRET || config.jwt.secret;
    const adapter = getPaymentProviderAdapter(provider);

    if (!adapter.verifyWebhookSignature(rawBody, req.headers, fallbackSecret)) {
      res.status(401).json({
        error: {
          code: 'INVALID_WEBHOOK_SIGNATURE',
          message: 'Signature HMAC du webhook invalide ou non autorisée.',
        },
      });
      return;
    }

    const parsed = webhookPayloadSchema.parse(req.body);

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      const txRes = await client.query(
        `SELECT * FROM public.saas_subscription_transactions WHERE transaction_ref = $1 FOR UPDATE`,
        [parsed.transactionRef]
      );
      if (txRes.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({
          error: { code: 'TRANSACTION_NOT_FOUND', message: 'Transaction SaaS introuvable.' },
        });
        return;
      }

      const txRow = txRes.rows[0];

      if (parsed.event === 'confirmed') {
        const confirmed = await confirmSaasTransactionAndActivateSubscription(client, txRow, {
          providerTransactionId: parsed.providerTransactionId || `${provider.toUpperCase()}-${Date.now()}`,
          isWebhook: true,
        });
        await client.query('COMMIT');
        res.json({
          data: {
            alreadyConfirmed: confirmed.alreadyConfirmed,
            transaction: confirmed.transaction,
            subscription: confirmed.subscription,
            invoice: confirmed.invoice,
          },
        });
        return;
      }

      // Failed / abandoned / refunded
      if (txRow.status === 'confirmed' && parsed.event !== 'refunded') {
        await client.query('ROLLBACK');
        res.json({
          data: {
            alreadyConfirmed: true,
            message: 'Transaction déjà confirmée, événement d’échec ignoré.',
          },
        });
        return;
      }

      const updatedTxRes = await client.query(
        `UPDATE public.saas_subscription_transactions
         SET status = $2,
             failure_reason = COALESCE($3, failure_reason),
             webhook_verified = TRUE,
             webhook_confirmations_count = webhook_confirmations_count + 1,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [txRow.id, parsed.event, parsed.failureReason || `Paiement ${parsed.event} signalé par ${provider}`]
      );

      await client.query('COMMIT');
      res.json({
        data: {
          alreadyConfirmed: false,
          transaction: updatedTxRes.rows[0],
        },
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Toutes les routes suivantes nécessitent une authentification
subscriptionsRouter.use(requireAuth);

// -------------------------------------------------------------
// 2B. VALIDATION SERVEUR D'UN CODE PROMOTIONNEL AVANT PAIEMENT
// -------------------------------------------------------------
// Faille M3 (audit du 13/12/2026) : seules les personnes chargées de l'abonnement valident un code
// promo ou créent une transaction (un employé ne peut plus rendre caduque la transaction du propriétaire).
subscriptionsRouter.post('/validate-promo', requirePermission('subscription:manage'), async (req, res, next) => {
  try {
    const schema = z.object({
      planCode: z.enum(['ESSENTIEL', 'PRO', 'ENTREPRISE']),
      billingPeriod: z.enum(['monthly', 'quarterly', 'semiannual', 'yearly']).default('monthly'),
      countryCode: z.string().min(2).max(10).optional().nullable(),
      promoCode: z.string().trim().min(2, { message: 'Veuillez saisir un code promotionnel valide.' }).max(40),
    });
    const parsed = schema.parse(req.body);

    const out = await withAdminTransaction(async (client) => {
      await ensureDefaultPlansAndMerchant(client);
      const planRes = await client.query(
        `SELECT * FROM public.subscription_plans WHERE code = $1 AND is_active = TRUE`,
        [parsed.planCode]
      );
      if (planRes.rows.length === 0) {
        return { errorStatus: 404, errorCode: 'PLAN_NOT_FOUND', errorMessage: 'Formule d’abonnement introuvable.' };
      }
      const plan = planRes.rows[0];
      const pricing = await resolveEffectivePlanPrice(client, {
        companyId: req.auth!.companyId,
        plan,
        billingPeriod: parsed.billingPeriod,
        countryCode: parsed.countryCode,
      });
      const promo = await evaluatePromoCodeForCompany(client, {
        companyId: req.auth!.companyId,
        promoCode: parsed.promoCode,
        baseSubscriptionPrice: pricing.baseSubscriptionPrice,
        setupFee: pricing.effectiveSetupFee,
      });
      if ('errorStatus' in promo && promo.errorStatus) {
        return promo;
      }
      return {
        ...promo,
        currency: pricing.currency,
        countryCode: pricing.effectiveCountry,
        planCode: plan.code,
        billingPeriod: parsed.billingPeriod,
        baseSubscriptionPrice: pricing.baseSubscriptionPrice,
        setupFee: pricing.effectiveSetupFee,
      };
    });

    if ('errorStatus' in out && out.errorStatus) {
      res.status(out.errorStatus).json({ error: { code: out.errorCode, message: out.errorMessage }, ...subscriptionErrorFields(out.errorCode, out.errorMessage) });
      return;
    }

    res.json({ success: true, data: out });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// 3. MON ABONNEMENT, HISTORIQUE TRANSACTIONS & FACTURES SAAS
// -------------------------------------------------------------
subscriptionsRouter.get('/current', async (req, res, next) => {
  try {
    const requestedCountry = req.query.countryCode
      ? String(req.query.countryCode).trim().toUpperCase()
      : null;

    const data = await withAdminTransaction(async (client) => {
      await ensureDefaultPlansAndMerchant(client);

      const compRes = await client.query(
        `SELECT country_code, currency FROM public.companies WHERE id = $1`,
        [req.auth!.companyId]
      );
      const companyRow = compRes.rows[0] || { country_code: 'SN', currency: 'XOF' };

      const countriesRes = await client.query(
        `SELECT code, name, dial_code, currency_code, currency_symbol,
                decimal_separator, thousands_separator, display_format, commercial_status
         FROM public.saas_countries
         WHERE is_active = TRUE
         ORDER BY sort_order ASC, name ASC`
      );

      const plansRes = await client.query(
        `SELECT id, code, name, monthly_price, quarterly_price, semiannual_price, yearly_price,
                setup_fee, trial_days, max_users, max_locations, max_tables, max_products,
                currency, features, is_active
         FROM public.subscription_plans
         WHERE is_active = TRUE
         ORDER BY monthly_price ASC`
      );

      const resolvedSub = await resolveCompanySubscriptionState(client, req.auth!.companyId);

      const usageRes = await client.query(
        `SELECT
           (SELECT COUNT(*)::INT
            FROM public.company_users cu
            JOIN public.users u ON u.id = cu.user_id
            WHERE cu.company_id = $1 AND cu.is_active = TRUE AND u.is_active = TRUE) AS active_users,
           (SELECT COUNT(*)::INT
            FROM public.dining_tables dt
            WHERE dt.company_id = $1 AND dt.is_active = TRUE) AS active_tables,
           (SELECT COUNT(*)::INT
            FROM public.products p
            WHERE p.company_id = $1 AND p.is_active = TRUE) AS active_products,
           (SELECT COUNT(DISTINCT cu2.company_id)::INT
            FROM public.company_users cu2
            JOIN public.companies c2 ON c2.id = cu2.company_id
            LEFT JOIN public.roles r2 ON r2.id = cu2.role_id AND r2.company_id = cu2.company_id
            WHERE cu2.user_id = $2
              AND cu2.is_active = TRUE
              AND c2.is_active = TRUE
              AND COALESCE((r2.permissions->>'all')::boolean, FALSE) = TRUE) AS active_locations`,
        [req.auth!.companyId, req.auth!.userId]
      );
      const usageRow = usageRes.rows[0] || {};
      const usage = {
        activeUsers: Number(usageRow.active_users || 1),
        activeTables: Number(usageRow.active_tables || 0),
        activeProducts: Number(usageRow.active_products || 0),
        activeLocations: Math.max(1, Number(usageRow.active_locations || 1)),
        quotas: resolvedSub.quotas,
      };

      const settingsRes = await client.query(
        `SELECT currency, country, whatsapp_phone, updated_at
         FROM public.company_settings
         WHERE company_id = $1`,
        [req.auth!.companyId]
      );

      const effectiveCountry = requestedCountry || settingsRes.rows[0]?.country || companyRow.country_code || 'SN';
      const settings = settingsRes.rows[0] || {
        currency: companyRow.currency || 'XOF',
        country: effectiveCountry,
        whatsapp_phone: null,
      };

      const pricingMatrix = await resolveCountryPricingMatrix(client, effectiveCountry, plansRes.rows);
      const paymentCtx = await getCountryPaymentContext(client, effectiveCountry);

      const transactionsRes = await client.query(
        `SELECT id, transaction_ref, country_code, plan_code, billing_period, currency,
                subscription_price_snapshot, setup_fee_snapshot, discount_amount,
                tax_amount, gross_amount, payment_provider, payment_method,
                payer_phone, manual_reference, status, failure_reason,
                period_start, period_end, created_at, confirmed_at, refunded_at
         FROM public.saas_subscription_transactions
         WHERE company_id = $1
         ORDER BY created_at DESC
         LIMIT 30`,
        [req.auth!.companyId]
      );

      const invoicesRes = await client.query(
        `SELECT id, invoice_number, country_code, plan_code, plan_name, billing_period,
                period_start, period_end, currency, subtotal_amount, setup_fee_amount,
                discount_amount, tax_amount, total_amount, payment_method,
                payment_reference, status, issued_at, paid_at
         FROM public.saas_invoices
         WHERE company_id = $1
         ORDER BY issued_at DESC
         LIMIT 30`,
        [req.auth!.companyId]
      );

      const merchRes = await client.query(
        `SELECT brand_name, support_email, support_phone, whatsapp_phone,
                active_provider, manual_payment_instructions,
                bank_name, bank_account_name, bank_iban
         FROM public.saas_merchant_settings
         ORDER BY created_at ASC LIMIT 1`
      );

      return {
        subscription: resolvedSub.subscription,
        usage,
        countries: countriesRes.rows,
        selectedCountry: paymentCtx.country,
        plans: plansRes.rows.map((p: any) => ({
          ...p,
          pricingByPeriod: pricingMatrix[p.code] || {},
        })),
        pricingMatrix,
        countryPaymentMethods: paymentCtx.paymentMethods,
        countryReceptionAccounts: paymentCtx.receptionAccounts,
        settings,
        transactions: transactionsRes.rows,
        invoices: invoicesRes.rows,
        merchantPaymentInfo: sanitizeMerchantRow(merchRes.rows[0]),
      };
    });

    // Faille M3 : l'état de licence (statut, essai, lecture seule, quotas, devise) reste visible de tous
    // les membres (bandeaux de l'interface) ; l'historique des paiements, les factures et les
    // coordonnées de règlement sont réservés à la gestion de l'abonnement.
    if (!hasPermission(req.auth?.permissions, 'subscription:manage', req.auth?.role)) {
      data.transactions = [];
      data.invoices = [];
      data.merchantPaymentInfo = null;
      data.countryReceptionAccounts = [];
    }

    res.json({ data });
  } catch (err) {
    next(err);
  }
});

const updateSettingsSchema = z.object({
  country: z.string().min(2).max(10),
  currency: z.string().min(2).max(10).optional(),
  whatsappPhone: z.string().max(40).optional().nullable(),
});

subscriptionsRouter.put('/settings', requirePermission('settings:manage'), async (req, res, next) => {
  try {
    const parsed = updateSettingsSchema.parse(req.body);
    const countryCode = parsed.country.trim().toUpperCase();

    const updated = await withAdminTransaction(async (client) => {
      const countryRow = await getCountryByCode(client, countryCode);
      const resolvedCurrency = parsed.currency?.trim().toUpperCase() || countryRow?.currency_code || 'XOF';

      await client.query(
        `UPDATE public.companies SET country_code = $2, currency = $3, updated_at = NOW() WHERE id = $1`,
        [req.auth!.companyId, countryCode, resolvedCurrency]
      );

      const result = await client.query(
        `INSERT INTO public.company_settings (company_id, currency, country, whatsapp_phone, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (company_id) DO UPDATE
         SET currency = EXCLUDED.currency,
             country = EXCLUDED.country,
             whatsapp_phone = EXCLUDED.whatsapp_phone,
             updated_at = NOW()
         RETURNING currency, country, whatsapp_phone, updated_at`,
        [req.auth!.companyId, resolvedCurrency, countryCode, parsed.whatsappPhone || null]
      );

      await client.query(
        `UPDATE public.qr_menu_settings
         SET currency = $2, updated_at = NOW()
         WHERE company_id = $1`,
        [req.auth!.companyId, resolvedCurrency]
      );

      return result.rows[0];
    });
    res.json({ data: updated });
  } catch (err) {
    next(err);
  }
});

const updateCompanySettingsLegacySchema = z
  .object({
    // Paramètres de facturation nécessaires au renouvellement (autorisés en lecture seule)
    currency: z.string().trim().toUpperCase().pipe(z.enum(['XOF', 'GNF', 'EUR', 'USD'])),
    country: z.string().trim().min(2).max(10).optional(),
    whatsappPhone: z.string().max(40).optional().nullable(),
    // Paramètres opérationnels de l'établissement (bloqués en lecture seule et si réacceptation CGU/CGV exigée)
    name: z.string().trim().min(2).max(200).optional(),
    defaultTaxRate: z.number().min(0).max(100).optional(),
    allowNegativeStock: z.boolean().optional(),
  })
  .strict();

subscriptionsRouter.put('/company-settings', requirePermission('settings:manage'), async (req, res, next) => {
  try {
    const parsed = updateCompanySettingsLegacySchema.parse(req.body);
    const companyId = req.auth!.companyId;
    const hasOperationalFields =
      parsed.name !== undefined ||
      parsed.defaultTaxRate !== undefined ||
      parsed.allowNegativeStock !== undefined;

    if (hasOperationalFields && companyId !== DEMO_TENANT_ID) {
      const termsStatus = await getUserTermsAcceptanceStatus(adminPool, companyId, req.auth?.userId);
      if (termsStatus.requiresReacceptance) {
        res.status(403).json({
          success: false,
          error: {
            code: 'TERMS_REACCEPTANCE_REQUIRED',
            message:
              "La modification des paramètres opérationnels de l'établissement (nom, TVA, politique de stock négatif) est bloquée tant que la nouvelle version obligatoire des CGU et CGV n'a pas été acceptée.",
            requiresReacceptance: true,
            currentRequiredCguVersion: termsStatus.currentRequiredCguVersion,
            currentRequiredCgvVersion: termsStatus.currentRequiredCgvVersion,
          },
        });
        return;
      }

      const subState = await resolveCompanySubscriptionState(adminPool, companyId);
      if (subState.isReadOnly) {
        res.status(403).json({
          success: false,
          error: {
            code: 'SUBSCRIPTION_EXPIRED_READ_ONLY',
            message:
              "Votre établissement est en mode lecture seule : seuls les paramètres de facturation (devise, pays) nécessaires à la régularisation de votre abonnement peuvent être modifiés.",
            subscriptionStatus: subState.status,
            isReadOnly: true,
          },
        });
        return;
      }
    }

    const updated = await withAdminTransaction(async (client) => {
      const resolvedCountry = (parsed.country || (parsed.currency === 'GNF' ? 'GN' : 'SN')).toUpperCase();

      const compRes = hasOperationalFields
        ? await client.query(
          `UPDATE public.companies
             SET name = COALESCE($2, name),
                 currency = $3,
                 country_code = $6,
                 default_tax_rate = COALESCE($4, default_tax_rate),
                 allow_negative_stock = COALESCE($5, allow_negative_stock),
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
          [
            companyId,
            parsed.name || null,
            parsed.currency,
            parsed.defaultTaxRate !== undefined ? parsed.defaultTaxRate : null,
            parsed.allowNegativeStock !== undefined ? parsed.allowNegativeStock : null,
            resolvedCountry,
          ]
        )
        : await client.query(
          `UPDATE public.companies
             SET currency = $2,
                 country_code = $3,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
          [companyId, parsed.currency, resolvedCountry]
        );

      await client.query(
        `INSERT INTO public.company_settings (company_id, currency, country, whatsapp_phone, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (company_id) DO UPDATE
         SET currency = EXCLUDED.currency,
             country = EXCLUDED.country,
             whatsapp_phone = COALESCE(EXCLUDED.whatsapp_phone, public.company_settings.whatsapp_phone),
             updated_at = NOW()`,
        [companyId, parsed.currency, resolvedCountry, parsed.whatsappPhone ?? null]
      );

      return compRes.rows[0];
    });
    res.json({ data: updated });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// 4. PARCOURS DE SOUSCRIPTION EN 9 ÉTAPES & TRANSACTIONS SAAS
// -------------------------------------------------------------
const createSaasTransactionSchema = z.object({
  countryCode: z.string().min(2).max(10).optional(),
  planCode: z.enum(['ESSENTIEL', 'PRO', 'ENTREPRISE']),
  billingPeriod: z.enum(['monthly', 'quarterly', 'semiannual', 'yearly']).default('monthly'),
  paymentMethod: z.enum([
    'wave',
    'orange_money',
    'mtn_momo',
    'moov_money',
    'free_money',
    'mpesa',
    'paydunya',
    'paytech',
    'cinetpay',
    'flutterwave',
    'paystack',
    'card_visa_uba',
    'bank_transfer',
    'manual',
  ]),
  providerCode: z.string().max(50).optional().nullable(),
  paymentMode: z.enum(['instant_gateway', 'pending_webhook', 'manual_proof']).optional(),
  payerPhone: z.string().max(40).optional().nullable(),
  payerName: z.string().max(120).optional().nullable(),
  manualReference: z.string().max(120).optional().nullable(),
  manualProofNote: z.string().max(500).optional().nullable(),
  promoCode: z.string().max(40).optional().nullable(),
});

subscriptionsRouter.post('/transactions', requirePermission('subscription:manage'), async (req, res, next) => {
  try {
    const parsed = createSaasTransactionSchema.parse(req.body);

    const result = await withAdminTransaction(async (client) => {
      await ensureDefaultPlansAndMerchant(client);

      const planRes = await client.query(
        `SELECT * FROM public.subscription_plans WHERE code = $1 AND is_active = TRUE`,
        [parsed.planCode]
      );
      if (planRes.rows.length === 0) {
        return { errorStatus: 404, errorCode: 'PLAN_NOT_FOUND', errorMessage: 'Formule d’abonnement introuvable.' };
      }
      const plan = planRes.rows[0];

      const compRes = await client.query(
        `SELECT country_code, currency FROM public.companies WHERE id = $1`,
        [req.auth!.companyId]
      );
      const settingsRes = await client.query(
        `SELECT currency, country FROM public.company_settings WHERE company_id = $1`,
        [req.auth!.companyId]
      );
      const effectiveCountry = (
        parsed.countryCode ||
        settingsRes.rows[0]?.country ||
        compRes.rows[0]?.country_code ||
        'SN'
      )
        .trim()
        .toUpperCase();

      // Vérifier si le moyen de paiement est autorisé pour ce pays (ex: Wave SN +221788979342 interdit hors SN)
      const paymentCtx = await getCountryPaymentContext(client, effectiveCountry);
      if (parsed.providerCode === 'manual_wave_sn' && effectiveCountry !== 'SN') {
        return {
          errorStatus: 400,
          errorCode: 'INVALID_COUNTRY_PAYMENT_METHOD',
          errorMessage: 'Le compte Wave Sénégal (+221 78 897 93 42) est réservé exclusivement aux établissements situés au Sénégal.',
        };
      }

      const matchedCountryMethod = paymentCtx.paymentMethods.find(
        (m: any) =>
          m.method_code === parsed.paymentMethod &&
          (!parsed.providerCode || m.provider_code === parsed.providerCode)
      );

      // Si le pays a des méthodes configurées et que la méthode demandée n'y figure pas (sauf agrégateurs directs / manual)
      if (
        paymentCtx.paymentMethods.length > 0 &&
        !matchedCountryMethod &&
        !['paydunya', 'paytech', 'cinetpay', 'flutterwave', 'paystack', 'manual', 'bank_transfer'].includes(parsed.paymentMethod)
      ) {
        return {
          errorStatus: 400,
          errorCode: 'INVALID_COUNTRY_PAYMENT_METHOD',
          errorMessage: `Le moyen de paiement "${parsed.paymentMethod}" n'est pas activé pour le pays ${effectiveCountry}.`,
        };
      }

      // Résolution du tarif officiel local (ou tarif de référence XOF si aucun tarif local n'est défini)
      const pricing = await resolveEffectivePlanPrice(client, {
        companyId: req.auth!.companyId,
        plan,
        billingPeriod: parsed.billingPeriod,
        countryCode: parsed.countryCode,
      });
      const currency = pricing.currency;
      const baseSubscriptionPrice = pricing.baseSubscriptionPrice;
      const effectiveSetupFee = pricing.effectiveSetupFee;
      const currentSub = pricing.currentSub;

      const promoEval = await evaluatePromoCodeForCompany(client, {
        companyId: req.auth!.companyId,
        promoCode: parsed.promoCode,
        baseSubscriptionPrice,
        setupFee: effectiveSetupFee,
      });
      if ('errorStatus' in promoEval || !('valid' in promoEval)) {
        return promoEval;
      }
      const appliedPromoCode = promoEval.promoCode;
      const discountAmount = promoEval.discountAmount;
      const taxAmount = 0;
      const grossAmount = promoEval.totalAfterDiscount;

      const providerCode =
        parsed.providerCode ||
        matchedCountryMethod?.provider_code ||
        (parsed.paymentMethod === 'wave' && effectiveCountry === 'SN'
          ? 'manual_wave_sn'
          : ['paydunya', 'paytech', 'cinetpay', 'flutterwave', 'paystack', 'bank_transfer'].includes(parsed.paymentMethod)
            ? parsed.paymentMethod
            : 'bank_transfer');

      const adapter = getPaymentProviderAdapter(providerCode);
      const feeRate = computeProviderFeeRate(parsed.paymentMethod);
      const providerFeeAmount = Math.round(grossAmount * feeRate);
      const netExpectedAmount = Math.max(0, grossAmount - providerFeeAmount);

      const requiresManual =
        providerCode === 'manual_wave_sn' ||
        ['bank_transfer', 'manual'].includes(parsed.paymentMethod) ||
        Boolean(matchedCountryMethod?.requires_manual_verification) ||
        !adapter.isConfigured();

      // Sécurité stricte (Exigence 4 & 6) : aucun paiement ne peut s'auto-activer via instant_gateway
      // sans validation effective par le Super-Admin ou un webhook signé vérifié.
      const effectiveMode = requiresManual
        ? parsed.paymentMode === 'pending_webhook'
          ? 'pending_webhook'
          : 'manual_proof'
        : 'pending_webhook';

      if (effectiveMode === 'manual_proof' && (!parsed.manualReference || !parsed.manualReference.trim())) {
        return {
          errorStatus: 400,
          errorCode: 'MANUAL_REFERENCE_REQUIRED',
          errorMessage: 'Veuillez saisir la référence du transfert ou du virement pour vérification.',
        };
      }

      const txRef = `TX-SAAS-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      const initiation = adapter.initiatePayment({
        transactionRef: txRef,
        countryCode: effectiveCountry,
        currency,
        grossAmount,
        methodCode: parsed.paymentMethod,
        payerPhone: parsed.payerPhone,
        manualReference: parsed.manualReference,
      });

      const insTxRes = await client.query(
        `INSERT INTO public.saas_subscription_transactions (
           transaction_ref, company_id, subscription_id, country_code, plan_code, billing_period,
           currency, subscription_price_snapshot, setup_fee_snapshot, discount_amount,
           tax_amount, gross_amount, provider_fee_amount, net_expected_amount,
           payment_provider, payment_method, payer_phone, payer_name,
           manual_reference, manual_proof_note, promo_code, status, created_by_user_id
         )
         VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11, $12, $13, $14,
           $15, $16, $17, $18,
           $19, $20, $21, 'pending', $22
         )
         RETURNING *`,
        [
          txRef,
          req.auth!.companyId,
          currentSub?.id || null,
          effectiveCountry,
          parsed.planCode,
          parsed.billingPeriod,
          currency,
          baseSubscriptionPrice,
          effectiveSetupFee,
          discountAmount,
          taxAmount,
          grossAmount,
          providerFeeAmount,
          netExpectedAmount,
          providerCode,
          parsed.paymentMethod,
          parsed.payerPhone?.trim() || null,
          parsed.payerName?.trim() || null,
          parsed.manualReference?.trim() || null,
          parsed.manualProofNote?.trim() || null,
          appliedPromoCode,
          req.auth!.userId,
        ]
      );
      const txRow = insTxRes.rows[0];

      // Reprise propre : une tentative précédente encore en attente avec le même code promo
      // est marquée « abandoned » (elle ne peut plus réserver le code).
      if (appliedPromoCode) {
        await client.query(
          `UPDATE public.saas_subscription_transactions
           SET status = 'abandoned',
               failure_reason = COALESCE(failure_reason, 'Remplacée par la transaction ' || $3::TEXT),
               updated_at = NOW()
           WHERE company_id = $1
             AND id <> $4
             AND status IN ('initiated', 'pending')
             AND ${PROMO_MATCH_SQL}`,
          [req.auth!.companyId, appliedPromoCode, txRow.transaction_ref, txRow.id]
        );
      }

      if (!currentSub || currentSub.status !== 'active') {
        await client.query(
          `INSERT INTO public.company_subscriptions (company_id, plan_code, status, billing_period)
           VALUES ($1, $2, 'pending_payment', $3)
           ON CONFLICT (company_id) DO UPDATE
           SET status = CASE WHEN public.company_subscriptions.status = 'active' THEN 'active' ELSE 'pending_payment' END,
               updated_at = NOW()`,
          [req.auth!.companyId, parsed.planCode, parsed.billingPeriod]
        );
      }

      return {
        mode: effectiveMode,
        instructions: initiation.instructions,
        transaction: txRow,
        subscription: currentSub,
        invoice: null,
      };
    });

    if ('errorStatus' in result && result.errorStatus) {
      res.status(result.errorStatus).json({
        error: { code: result.errorCode, message: result.errorMessage },
        ...subscriptionErrorFields(result.errorCode, result.errorMessage),
      });
      return;
    }

    res.status(201).json({ data: result });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// 5. COMPATIBILITÉ CHECKOUT V1.1 (AVEC TRAÇABILITÉ SAAS V1.2)
// -------------------------------------------------------------
const checkoutSchema = z.object({
  planCode: z.enum(['ESSENTIEL', 'PRO', 'ENTREPRISE']).optional(),
  planId: z.string().uuid().optional(),
  billingPeriod: z.enum(['monthly', 'quarterly', 'semiannual', 'yearly']),
  paymentMethod: z.enum([
    'wave',
    'orange_money',
    'mtn_momo',
    'paydunya',
    'paytech',
    'cinetpay',
    'card_visa_uba',
    'bank_transfer',
    'manual',
  ]),
  paymentPhone: z.string().max(40).optional().nullable(),
  payerReference: z.string().max(80).optional().nullable(),
});

subscriptionsRouter.post('/checkout', requirePermission('settings:manage'), async (req, res, next) => {
  try {
    const parsed = checkoutSchema.parse(req.body);
    const result = await withAdminTransaction(async (client) => {
      await ensureDefaultPlansAndMerchant(client);

      const planRes = parsed.planId
        ? await client.query(`SELECT * FROM public.subscription_plans WHERE id = $1 AND is_active = TRUE`, [parsed.planId])
        : await client.query(`SELECT * FROM public.subscription_plans WHERE code = $1 AND is_active = TRUE`, [parsed.planCode || 'PRO']);

      if (planRes.rows.length === 0) {
        return null;
      }
      const plan = planRes.rows[0];
      const effectivePlanCode = plan.code || parsed.planCode || 'PRO';

      const settingsRes = await client.query(
        `SELECT currency FROM public.company_settings WHERE company_id = $1`,
        [req.auth!.companyId]
      );
      const currency = settingsRes.rows[0]?.currency || 'XOF';

      const { baseSubscriptionPrice, setupFee } = getPlanPriceForPeriod(plan, parsed.billingPeriod, currency);
      const grossAmount = baseSubscriptionPrice + setupFee;
      const feeRate = computeProviderFeeRate(parsed.paymentMethod);
      const providerFeeAmount = Math.round(grossAmount * feeRate);
      const netExpectedAmount = Math.max(0, grossAmount - providerFeeAmount);

      const paymentRef = `LIC-RG-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      const subRes = await client.query(
        `SELECT * FROM public.company_subscriptions WHERE company_id = $1`,
        [req.auth!.companyId]
      );
      const currentSub = subRes.rows[0] || null;

      const insTxRes = await client.query(
        `INSERT INTO public.saas_subscription_transactions (
           transaction_ref, company_id, subscription_id, plan_code, billing_period,
           currency, subscription_price_snapshot, setup_fee_snapshot,
           discount_amount, tax_amount, gross_amount, provider_fee_amount, net_expected_amount,
           payment_provider, payment_method, payer_phone, manual_reference, status, created_by_user_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, $9, $10, $11, $12, $13, $14, $15, 'pending', $16)
         RETURNING *`,
        [
          paymentRef,
          req.auth!.companyId,
          currentSub?.id || null,
          effectivePlanCode,
          parsed.billingPeriod,
          currency,
          baseSubscriptionPrice,
          setupFee,
          grossAmount,
          providerFeeAmount,
          netExpectedAmount,
          parsed.paymentMethod,
          parsed.paymentMethod,
          parsed.paymentPhone || parsed.payerReference || null,
          parsed.payerReference || parsed.paymentPhone || null,
          req.auth!.userId,
        ]
      );
      const txRow = insTxRes.rows[0];

      // Sécurité (Exigence 4) : POST /api/subscriptions/checkout NE DOIT JAMAIS activer directement l'abonnement.
      // La transaction reste au statut 'pending' et l'abonnement passe en 'pending_payment' (sauf s'il est déjà 'active')
      // en attente de validation explicite par le Super-Admin ou un webhook signé vérifié.
      const pendingSubRes = await client.query(
        `INSERT INTO public.company_subscriptions (company_id, plan_id, plan_code, status, billing_period)
         VALUES ($1, $2, $3, 'pending_payment', $4)
         ON CONFLICT (company_id) DO UPDATE
         SET status = CASE WHEN public.company_subscriptions.status = 'active' THEN 'active' ELSE 'pending_payment' END,
             updated_at = NOW()
         RETURNING *`,
        [req.auth!.companyId, plan.id, effectivePlanCode, parsed.billingPeriod]
      );
      const pendingSub = pendingSubRes.rows[0];


      await safeAuditLog(client, {
        companyId: req.auth!.companyId,
        userId: req.auth!.userId,
        action: 'SAAS_CHECKOUT_PENDING_VALIDATION',
        tableName: 'saas_subscription_transactions',
        recordId: txRow.id,
        newValues: {
          transactionRef: paymentRef,
          planCode: effectivePlanCode,
          billingPeriod: parsed.billingPeriod,
          paymentMethod: parsed.paymentMethod,
          grossAmount,
          currency,
          status: 'pending',
        },
      });

      return {
        ...pendingSub,
        status: 'pending_payment',
        subscription: pendingSub,
        transaction: txRow,
        licenseReference: paymentRef,
        plan_name: plan.name,
        currency,
        invoice_number: null,
        transaction_id: txRow.id,
      };
    });

    if (!result) {
      res.status(404).json({ error: { code: 'PLAN_NOT_FOUND', message: 'Plan introuvable' } });
      return;
    }

    res.status(201).json({ data: result });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// 6. CONSULTATION D'UNE FACTURE D'ABONNEMENT SAAS
// -------------------------------------------------------------
subscriptionsRouter.get('/invoices/:id', async (req, res, next) => {
  try {
    // Faille H1 (audit du 13/12/2026) : seul le Super-Admin plateforme lit une facture de n'importe
    // quelle entreprise. Tout autre utilisateur ne voit que les factures de l'entreprise de SA session,
    // avec la permission d'abonnement. Une facture d'une autre entreprise répond 404 (existence non révélée).
    const isPlatformAdmin =
      String(req.auth?.role || '').toUpperCase() === 'SUPER_ADMIN' && req.auth?.userId === OWNER_SUPER_ADMIN_USER_ID;
    if (!isPlatformAdmin && !hasPermission(req.auth?.permissions, 'subscription:manage', req.auth?.role)) {
      res.status(403).json({
        error: { code: 'FORBIDDEN_PERMISSION', message: 'Accès refusé : la consultation des factures est réservée à la gestion de l’abonnement.' },
      });
      return;
    }
    const parsedId = z.string().uuid().safeParse(req.params.id);
    if (!parsedId.success) {
      res.status(404).json({ error: { code: 'INVOICE_NOT_FOUND', message: 'Facture SaaS introuvable.' } });
      return;
    }
    const invoiceId = parsedId.data;
    const client = await adminPool.connect();
    try {
      const invRes = isPlatformAdmin
        ? await client.query(`SELECT si.* FROM public.saas_invoices si WHERE si.id = $1`, [invoiceId])
        : await client.query(
            `SELECT si.* FROM public.saas_invoices si WHERE si.id = $1 AND si.company_id = $2`,
            [invoiceId, req.auth!.companyId]
          );
      if (invRes.rows.length === 0) {
        res.status(404).json({ error: { code: 'INVOICE_NOT_FOUND', message: 'Facture SaaS introuvable.' } });
        return;
      }
      const invoice = invRes.rows[0];

      const merchRes = await client.query(
        `SELECT legal_name, brand_name, support_email, support_phone, whatsapp_phone, address, tax_id
         FROM public.saas_merchant_settings
         ORDER BY created_at ASC LIMIT 1`
      );

      res.json({
        data: {
          invoice,
          merchant: merchRes.rows[0] || null,
        },
      });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// 7. SUPER-ADMIN : ESPACE « FINANCES RESTOGEST » (SECTIONS 8, 9, 10)
// -------------------------------------------------------------
function resolveActorUserId(auth: any): string | null {
  if (!auth?.userId || auth.userId === '00000000-0000-0000-0000-000000000001' || auth.role === 'SUPER_ADMIN') {
    return null;
  }
  return auth.userId;
}

async function safeAuditLog(
  client: IDbClient,
  opts: {
    companyId: string;
    userId: string | null;
    action: string;
    tableName: string;
    recordId?: string | null;
    newValues: any;
  }
): Promise<void> {
  if (!opts.companyId || opts.companyId === '00000000-0000-0000-0000-000000000000') {
    return;
  }
  await client.query(
    `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, new_values)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      opts.companyId,
      opts.userId,
      opts.action,
      opts.tableName,
      opts.recordId || null,
      JSON.stringify(opts.newValues),
    ]
  );
}

function ensurePlatformAdminAccess(req: any, res: any): boolean {
  const roleUpper = String(req.auth?.role || '').toUpperCase();
  if (!req.auth || roleUpper !== 'SUPER_ADMIN' || req.auth.userId !== OWNER_SUPER_ADMIN_USER_ID) {
    res.status(403).json({
      success: false,
      error: {
        code: 'SUPER_ADMIN_REQUIRED',
        message: 'Accès réservé exclusivement au propriétaire de RESTOGEST (/admin).',
      },
    });
    return false;
  }
  return true;
}

subscriptionsRouter.get('/admin/overview', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;

    const period = String(req.query.period || 'all');
    const statusFilter = req.query.status ? String(req.query.status) : null;
    const methodFilter = req.query.paymentMethod ? String(req.query.paymentMethod) : null;
    const countryFilter = req.query.countryCode ? String(req.query.countryCode).toUpperCase() : null;
    const currencyFilter = req.query.currency ? String(req.query.currency).toUpperCase() : null;
    const providerFilter = req.query.provider ? String(req.query.provider).toLowerCase() : null;
    const reportingCurrency = req.query.reportingCurrency ? String(req.query.reportingCurrency).toUpperCase() : 'XOF';

    const client = await adminPool.connect();
    try {
      await ensureDefaultPlansAndMerchant(client);

      const consolidated = await computeConsolidatedMultiCurrencyFinances(client, {
        period,
        countryCode: countryFilter,
        currency: currencyFilter,
        provider: providerFilter,
        reportingCurrency,
      });

      const subsStatsRes = await client.query(
        `SELECT
           COUNT(cs.id) FILTER (WHERE cs.status = 'active')::INT AS active_subscriptions_count,
           COUNT(cs.id) FILTER (WHERE cs.status = 'trial')::INT AS trial_subscriptions_count,
           COUNT(cs.id) FILTER (WHERE cs.status = 'pending_payment')::INT AS pending_payment_count,
           COUNT(cs.id) FILTER (
             WHERE cs.status = 'active'
               AND cs.current_period_end <= NOW() + INTERVAL '7 days'
               AND cs.current_period_end >= NOW()
           )::INT AS expiring_soon_count,
           COUNT(cs.id) FILTER (
             WHERE cs.status IN ('expired', 'suspended', 'past_due', 'cancelled')
           )::INT AS expired_or_suspended_count,
           COALESCE(SUM(
             CASE
               WHEN COALESCE(cs.last_payment_ref, '') LIKE 'MULTI-SITE:%' THEN 0
               WHEN cs.status = 'active' AND cs.billing_period = 'monthly' THEN sp.monthly_price
               WHEN cs.status = 'active' AND cs.billing_period = 'quarterly' THEN ROUND(sp.quarterly_price / 3.0, 2)
               WHEN cs.status = 'active' AND cs.billing_period = 'semiannual' THEN ROUND(sp.semiannual_price / 6.0, 2)
               WHEN cs.status = 'active' AND cs.billing_period = 'yearly' THEN ROUND(sp.yearly_price / 12.0, 2)
               ELSE 0
             END
           ), 0) AS estimated_mrr
         FROM public.company_subscriptions cs
         LEFT JOIN public.subscription_plans sp ON sp.code = cs.plan_code`
      );
      const subsStats = subsStatsRes.rows[0] || {};

      const txParams: any[] = [];
      const txWhere: string[] = ['1=1'];
      if (statusFilter) {
        txParams.push(statusFilter);
        txWhere.push(`tx.status = $${txParams.length}`);
      }
      if (methodFilter) {
        txParams.push(methodFilter);
        txWhere.push(`tx.payment_method = $${txParams.length}`);
      }
      if (countryFilter) {
        txParams.push(countryFilter);
        txWhere.push(`COALESCE(tx.country_code, 'SN') = $${txParams.length}`);
      }
      if (currencyFilter) {
        txParams.push(currencyFilter);
        txWhere.push(`tx.currency = $${txParams.length}`);
      }
      if (providerFilter) {
        txParams.push(providerFilter);
        txWhere.push(`LOWER(tx.payment_provider) = $${txParams.length}`);
      }

      const transactionsRes = await client.query(
        `SELECT tx.*, c.name AS company_name
         FROM public.saas_subscription_transactions tx
         JOIN public.companies c ON c.id = tx.company_id
         WHERE ${txWhere.join(' AND ')}
         ORDER BY tx.created_at DESC
         LIMIT 100`,
        txParams
      );

      const subscriptionsRes = await client.query(
        `SELECT cs.*, c.name AS company_name, c.country_code, c.currency AS company_currency,
                sp.name AS plan_name, sp.monthly_price
         FROM public.company_subscriptions cs
         JOIN public.companies c ON c.id = cs.company_id
         LEFT JOIN public.subscription_plans sp ON sp.code = cs.plan_code OR sp.id = cs.plan_id
         ORDER BY cs.updated_at DESC`
      );

      const invoicesRes = await client.query(
        `SELECT si.* FROM public.saas_invoices si ORDER BY si.issued_at DESC LIMIT 100`
      );
      const payoutsRes = await client.query(
        `SELECT sp.* FROM public.saas_payouts sp ORDER BY sp.created_at DESC LIMIT 50`
      );
      const plansRes = await client.query(
        `SELECT * FROM public.subscription_plans ORDER BY monthly_price ASC`
      );
      const merchRes = await client.query(
        `SELECT * FROM public.saas_merchant_settings ORDER BY created_at ASC LIMIT 1`
      );
      const countriesRes = await client.query(
        `SELECT * FROM public.saas_countries ORDER BY sort_order ASC, name ASC`
      );
      const providersRes = await client.query(
        `SELECT * FROM public.saas_payment_providers ORDER BY code ASC`
      );
      const countryMethodsRes = await client.query(
        `SELECT * FROM public.saas_country_payment_methods ORDER BY country_code ASC, sort_order ASC`
      );
      const receptionAccountsRes = await client.query(
        `SELECT * FROM public.saas_reception_accounts ORDER BY country_code ASC, created_at ASC`
      );
      const countryPricesRes = await client.query(
        `SELECT * FROM public.saas_country_plan_prices ORDER BY country_code ASC, plan_code ASC, billing_period ASC`
      );
      const exchangeRatesRes = await client.query(
        `SELECT * FROM public.saas_exchange_rates ORDER BY base_currency ASC, target_currency ASC`
      );
      const rateHistoryRes = await client.query(
        `SELECT * FROM public.saas_exchange_rate_history ORDER BY recorded_at DESC LIMIT 30`
      );

      // Totaux XOF (pour rétrocompatibilité UI V1.2) + totaux stricts multi-devises
      const xofSummary = consolidated.totalsByCurrency.find((t: any) => t.currency === 'XOF') || {
        grossConfirmed: 0,
        pendingAmount: 0,
        failedAmount: 0,
        refundedAmount: 0,
        providerFees: 0,
        netExpected: 0,
        settledPayouts: 0,
        inTransitPayouts: 0,
        unsettledBalance: 0,
        confirmedCount: 0,
        pendingCount: 0,
        failedCount: 0,
      };
      const totalConfirmedCount = consolidated.totalsByCurrency.reduce((acc: number, t: any) => acc + t.confirmedCount, 0);
      const totalPendingCount = consolidated.totalsByCurrency.reduce((acc: number, t: any) => acc + t.pendingCount, 0);
      const totalFailedCount = consolidated.totalsByCurrency.reduce((acc: number, t: any) => acc + t.failedCount, 0);
      const mrr = Number(subsStats.estimated_mrr || 0);

      res.json({
        data: {
          kpis: {
            confirmedGrossRevenue: xofSummary.grossConfirmed,
            pendingAmount: xofSummary.pendingAmount,
            failedAmount: xofSummary.failedAmount,
            refundedAmount: xofSummary.refundedAmount,
            totalProviderFees: xofSummary.providerFees,
            netExpectedRevenue: xofSummary.netExpected,
            settledPayoutsTotal: xofSummary.settledPayouts,
            inTransitPayoutsTotal: xofSummary.inTransitPayouts,
            unsettledBalance: xofSummary.unsettledBalance,
            confirmedCount: totalConfirmedCount,
            pendingCount: totalPendingCount,
            failedCount: totalFailedCount,
            mrr,
            arr: Math.round(mrr * 12),
            activeSubscriptionsCount: Number(subsStats.active_subscriptions_count || 0),
            trialSubscriptionsCount: Number(subsStats.trial_subscriptions_count || 0),
            pendingPaymentCount: Number(subsStats.pending_payment_count || 0),
            expiringSoonCount: Number(subsStats.expiring_soon_count || 0),
            expiredOrSuspendedCount: Number(subsStats.expired_or_suspended_count || 0),
          },
          multiCurrency: consolidated,
          revenueByPlan: consolidated.revenueByPlan,
          transactions: transactionsRes.rows,
          subscriptions: subscriptionsRes.rows,
          invoices: invoicesRes.rows,
          payouts: payoutsRes.rows,
          plans: plansRes.rows,
          merchantSettings: merchRes.rows[0] || null,
          countries: countriesRes.rows,
          providers: providersRes.rows.map((p: any) => ({
            ...p,
            isEnvConfigured: getPaymentProviderAdapter(p.code).isConfigured(),
          })),
          countryPaymentMethods: countryMethodsRes.rows,
          receptionAccounts: receptionAccountsRes.rows,
          countryPlanPrices: countryPricesRes.rows,
          exchangeRates: exchangeRatesRes.rows,
          exchangeRateHistory: rateHistoryRes.rows,
        },
      });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

const updateMerchantSettingsSchema = z.object({
  legalName: z.string().min(2).max(160).optional(),
  brandName: z.string().min(2).max(120).optional(),
  supportEmail: z.string().max(160).optional().nullable(),
  supportPhone: z.string().max(50).optional().nullable(),
  whatsappPhone: z.string().max(50).optional().nullable(),
  address: z.string().max(250).optional().nullable(),
  taxId: z.string().max(100).optional().nullable(),
  defaultCurrency: z.enum(['XOF', 'GNF']).optional(),
  activeProvider: z.string().max(50).optional(),
  manualPaymentInstructions: z.string().max(1000).optional(),
  bankName: z.string().max(120).optional().nullable(),
  bankAccountName: z.string().max(120).optional().nullable(),
  bankIban: z.string().max(120).optional().nullable(),
  waveMerchantNumber: z.string().max(60).optional().nullable(),
  orangeMoneyMerchantNumber: z.string().max(60).optional().nullable(),
  mtnMomoMerchantNumber: z.string().max(60).optional().nullable(),
});

subscriptionsRouter.put('/admin/merchant-settings', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const parsed = updateMerchantSettingsSchema.parse(req.body);

    const client = await adminPool.connect();
    try {
      await ensureDefaultPlansAndMerchant(client);
      const currRes = await client.query(`SELECT * FROM public.saas_merchant_settings ORDER BY created_at ASC LIMIT 1`);
      const curr = currRes.rows[0];

      const updRes = await client.query(
        `UPDATE public.saas_merchant_settings
         SET legal_name = $2,
             brand_name = $3,
             support_email = $4,
             support_phone = $5,
             whatsapp_phone = $6,
             address = $7,
             tax_id = $8,
             default_currency = $9,
             active_provider = $10,
             manual_payment_instructions = $11,
             bank_name = $12,
             bank_account_name = $13,
             bank_iban = $14,
             wave_merchant_number = $15,
             orange_money_merchant_number = $16,
             mtn_momo_merchant_number = $17,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          curr.id,
          parsed.legalName ?? curr.legal_name,
          parsed.brandName ?? curr.brand_name,
          parsed.supportEmail !== undefined ? parsed.supportEmail : curr.support_email,
          parsed.supportPhone !== undefined ? parsed.supportPhone : curr.support_phone,
          parsed.whatsappPhone !== undefined ? parsed.whatsappPhone : curr.whatsapp_phone,
          parsed.address !== undefined ? parsed.address : curr.address,
          parsed.taxId !== undefined ? parsed.taxId : curr.tax_id,
          parsed.defaultCurrency ?? curr.default_currency,
          parsed.activeProvider ?? curr.active_provider,
          parsed.manualPaymentInstructions ?? curr.manual_payment_instructions,
          parsed.bankName !== undefined ? parsed.bankName : curr.bank_name,
          parsed.bankAccountName !== undefined ? parsed.bankAccountName : curr.bank_account_name,
          parsed.bankIban !== undefined ? parsed.bankIban : curr.bank_iban,
          parsed.waveMerchantNumber !== undefined ? parsed.waveMerchantNumber : curr.wave_merchant_number,
          parsed.orangeMoneyMerchantNumber !== undefined ? parsed.orangeMoneyMerchantNumber : curr.orange_money_merchant_number,
          parsed.mtnMomoMerchantNumber !== undefined ? parsed.mtnMomoMerchantNumber : curr.mtn_momo_merchant_number,
        ]
      );
      res.json({ data: updRes.rows[0] });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});


// Approbation manuelle d'une transaction en attente par le Super-Admin
subscriptionsRouter.post('/admin/transactions/:id/confirm', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const txId = req.params.id;
    const note = String(req.body?.note || 'Validation manuelle par Super-Admin').trim();

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      const txRes = await client.query(
        `SELECT * FROM public.saas_subscription_transactions WHERE id = $1 FOR UPDATE`,
        [txId]
      );
      if (txRes.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: { code: 'TRANSACTION_NOT_FOUND', message: 'Transaction introuvable.' } });
        return;
      }

      const confirmed = await confirmSaasTransactionAndActivateSubscription(client, txRes.rows[0], {
        providerTransactionId: `ADMIN-VALIDATED-${Date.now()}`,
        confirmedByUserId: resolveActorUserId(req.auth),
        isWebhook: false,
      });


      await safeAuditLog(client, {
        companyId: txRes.rows[0].company_id,
        userId: resolveActorUserId(req.auth),
        action: 'SAAS_TRANSACTION_MANUALLY_CONFIRMED',
        tableName: 'saas_subscription_transactions',
        recordId: txRes.rows[0].id,
        newValues: { note, transactionRef: txRes.rows[0].transaction_ref },
      });

      await client.query('COMMIT');
      res.json({ data: confirmed });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

subscriptionsRouter.post('/admin/transactions/:id/reject', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const txId = req.params.id;
    const reason = String(req.body?.reason || 'Preuve de paiement non conforme').trim();

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      const txRes = await client.query(
        `SELECT * FROM public.saas_subscription_transactions WHERE id = $1 FOR UPDATE`,
        [txId]
      );
      if (txRes.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: { code: 'TRANSACTION_NOT_FOUND', message: 'Transaction introuvable.' } });
        return;
      }
      if (txRes.rows[0].status === 'confirmed') {
        await client.query('ROLLBACK');
        res.status(409).json({
          error: { code: 'ALREADY_CONFIRMED', message: 'Une transaction déjà confirmée ne peut pas être rejetée.' },
        });
        return;
      }

      const updRes = await client.query(
        `UPDATE public.saas_subscription_transactions
         SET status = 'failed', failure_reason = $2, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [txId, reason]
      );


      await safeAuditLog(client, {
        companyId: txRes.rows[0].company_id,
        userId: resolveActorUserId(req.auth),
        action: 'SAAS_TRANSACTION_REJECTED',
        tableName: 'saas_subscription_transactions',
        recordId: txId,
        newValues: { reason },
      });

      await client.query('COMMIT');
      res.json({ data: updRes.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Gestion du cycle de vie, prolongation exceptionnelle & dérogation de quotas avec motif obligatoire (Section 2, 3 & 9)
const adminSubscriptionStatusSchema = z.object({
  status: z
    .enum(['trial', 'active', 'pending_payment', 'past_due', 'suspended', 'cancelled', 'expired'])
    .optional(),
  planCode: z.enum(['ESSENTIEL', 'PRO', 'ENTREPRISE']).optional(),
  extendDays: z.number().int().min(1).max(365).optional(),
  customMaxUsers: z.number().int().min(1).max(9999).nullable().optional(),
  customMaxLocations: z.number().int().min(1).max(999).nullable().optional(),
  customMaxTables: z.number().int().min(1).max(9999).nullable().optional(),
  customMaxProducts: z.number().int().min(1).max(99999).nullable().optional(),
  reason: z.string().min(4, 'Un motif explicite est obligatoire pour toute action administrative.'),
});

subscriptionsRouter.post('/admin/subscriptions/:id/status', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const subId = req.params.id;
    const parsed = adminSubscriptionStatusSchema.parse(req.body);

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      const subRes = await client.query(
        `SELECT * FROM public.company_subscriptions WHERE id = $1 FOR UPDATE`,
        [subId]
      );
      if (subRes.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: { code: 'SUBSCRIPTION_NOT_FOUND', message: 'Abonnement introuvable.' } });
        return;
      }
      const sub = subRes.rows[0];
      const nextStatus = parsed.status || sub.status;
      const nextPlanCode = parsed.planCode || sub.plan_code || 'PRO';
      const nextPlanRes = await client.query(
        `SELECT id FROM public.subscription_plans WHERE code = $1 LIMIT 1`,
        [nextPlanCode]
      );
      const nextPlanId = nextPlanRes.rows[0]?.id || sub.plan_id || null;

      let nextPeriodEnd = new Date(sub.current_period_end || Date.now());
      let nextTrialEndsAt = new Date(sub.trial_ends_at || sub.current_period_end || Date.now());
      if (parsed.extendDays && parsed.extendDays > 0) {
        const baseTime = Math.max(Date.now(), nextPeriodEnd.getTime());
        nextPeriodEnd = new Date(baseTime + parsed.extendDays * 24 * 3600 * 1000);
        if (nextStatus === 'trial') {
          const baseTrialTime = Math.max(Date.now(), nextTrialEndsAt.getTime());
          nextTrialEndsAt = new Date(baseTrialTime + parsed.extendDays * 24 * 3600 * 1000);
        }
      }

      const nextCustomUsers =
        parsed.customMaxUsers !== undefined ? parsed.customMaxUsers : sub.custom_max_users;
      const nextCustomLocations =
        parsed.customMaxLocations !== undefined ? parsed.customMaxLocations : sub.custom_max_locations;
      const nextCustomTables =
        parsed.customMaxTables !== undefined ? parsed.customMaxTables : sub.custom_max_tables;
      const nextCustomProducts =
        parsed.customMaxProducts !== undefined ? parsed.customMaxProducts : sub.custom_max_products;

      const updRes = await client.query(
        `UPDATE public.company_subscriptions
         SET status = $2,
             plan_code = $3,
             plan_id = $11,
             current_period_end = $4,
             ends_at = $4,
             trial_ends_at = $5,
             custom_max_users = $6,
             custom_max_locations = $7,
             custom_max_tables = $8,
             custom_max_products = $9,
             quota_override_reason = $10,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          subId,
          nextStatus,
          nextPlanCode,
          nextPeriodEnd.toISOString(),
          nextTrialEndsAt.toISOString(),
          nextCustomUsers,
          nextCustomLocations,
          nextCustomTables,
          nextCustomProducts,
          parsed.reason,
          nextPlanId,
        ]
      );


      // Propager immédiatement la mise à jour à tous les établissements secondaires rattachés en multi-sites (MULTI-SITE:<companyId>)
      await client.query(
        `UPDATE public.company_subscriptions
         SET status = $2,
             plan_code = $3,
             plan_id = $10,
             current_period_end = $4,
             ends_at = $4,
             trial_ends_at = $5,
             custom_max_users = $6,
             custom_max_locations = $7,
             custom_max_tables = $8,
             custom_max_products = $9,
             updated_at = NOW()
         WHERE last_payment_ref = $1`,
        [
          `MULTI-SITE:${sub.company_id}`,
          nextStatus,
          nextPlanCode,
          nextPeriodEnd.toISOString(),
          nextTrialEndsAt.toISOString(),
          nextCustomUsers,
          nextCustomLocations,
          nextCustomTables,
          nextCustomProducts,
          nextPlanId,
        ]
      );

      await safeAuditLog(client, {
        companyId: sub.company_id,
        userId: resolveActorUserId(req.auth),
        action: 'SAAS_SUBSCRIPTION_ADMIN_OVERRIDE',
        tableName: 'company_subscriptions',
        recordId: subId,
        newValues: {
          previousStatus: sub.status,
          newStatus: nextStatus,
          previousPlanCode: sub.plan_code,
          newPlanCode: nextPlanCode,
          extendDays: parsed.extendDays || 0,
          customMaxUsers: nextCustomUsers,
          customMaxLocations: nextCustomLocations,
          customMaxTables: nextCustomTables,
          customMaxProducts: nextCustomProducts,
          reason: parsed.reason,
        },
      });

      await client.query('COMMIT');
      res.json({ data: updRes.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Enregistrement d'un reversement / payout vers le compte du propriétaire RESTOGEST
const createPayoutSchema = z.object({
  paymentProvider: z.string().min(2).max(50),
  destinationAccount: z.string().min(3).max(160),
  currency: z.enum(['XOF', 'GNF']).default('XOF'),
  grossCollectedAmount: z.number().min(1),
  providerFeesAmount: z.number().min(0).default(0),
  status: z.enum(['pending', 'in_transit', 'settled']).default('settled'),
  notes: z.string().max(400).optional().nullable(),
});

subscriptionsRouter.post('/admin/payouts', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const parsed = createPayoutSchema.parse(req.body);
    const netSettled = Math.max(0, parsed.grossCollectedAmount - parsed.providerFeesAmount);
    const payoutRef = `PAYOUT-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    const client = await adminPool.connect();
    try {
      const settledAtIso = parsed.status === 'settled' ? new Date().toISOString() : null;
      const insRes = await client.query(
        `INSERT INTO public.saas_payouts (
           payout_ref, payment_provider, destination_account, currency,
           gross_collected_amount, provider_fees_amount, net_settled_amount,
           status, settled_at, notes, recorded_by_user_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          payoutRef,
          parsed.paymentProvider,
          parsed.destinationAccount,
          parsed.currency,
          parsed.grossCollectedAmount,
          parsed.providerFeesAmount,
          netSettled,
          parsed.status,
          settledAtIso,
          parsed.notes || null,
          resolveActorUserId(req.auth),
        ]
      );
      res.status(201).json({ data: insRes.rows[0] });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Mise à jour d'un plan d'abonnement par le Super-Admin
const updatePlanSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  monthlyPrice: z.number().min(0).optional(),
  quarterlyPrice: z.number().min(0).optional(),
  semiannualPrice: z.number().min(0).optional(),
  yearlyPrice: z.number().min(0).optional(),
  setupFee: z.number().min(0).optional(),
  trialDays: z.number().int().min(0).max(90).optional(),
  maxUsers: z.number().int().min(1).optional(),
  maxLocations: z.number().int().min(1).optional(),
  maxTables: z.number().int().min(1).optional(),
  maxProducts: z.number().int().min(1).optional(),
  isActive: z.boolean().optional(),
});

subscriptionsRouter.put('/admin/plans/:code', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const planCode = String(req.params.code || '').toUpperCase();
    const parsed = updatePlanSchema.parse(req.body);

    const client = await adminPool.connect();
    try {
      const currRes = await client.query(`SELECT * FROM public.subscription_plans WHERE code = $1`, [planCode]);
      if (currRes.rows.length === 0) {
        res.status(404).json({ error: { code: 'PLAN_NOT_FOUND', message: 'Plan introuvable.' } });
        return;
      }
      const curr = currRes.rows[0];
      const updRes = await client.query(
        `UPDATE public.subscription_plans
         SET name = $2,
             monthly_price = $3,
             quarterly_price = $4,
             semiannual_price = $5,
             yearly_price = $6,
             setup_fee = $7,
             trial_days = $8,
             max_users = $9,
             max_locations = $10,
             max_tables = $11,
             max_products = $12,
             is_active = $13
         WHERE code = $1
         RETURNING *`,
        [
          planCode,
          parsed.name ?? curr.name,
          parsed.monthlyPrice ?? Number(curr.monthly_price),
          parsed.quarterlyPrice ?? Number(curr.quarterly_price),
          parsed.semiannualPrice ?? Number(curr.semiannual_price),
          parsed.yearlyPrice ?? Number(curr.yearly_price),
          parsed.setupFee ?? Number(curr.setup_fee),
          parsed.trialDays ?? Number(curr.trial_days),
          parsed.maxUsers ?? Number(curr.max_users),
          parsed.maxLocations ?? Number(curr.max_locations),
          parsed.maxTables ?? Number(curr.max_tables),
          parsed.maxProducts ?? Number(curr.max_products),
          parsed.isActive !== undefined ? parsed.isActive : curr.is_active,
        ]
      );
      res.json({ data: updRes.rows[0] });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Remboursement d'une transaction SaaS confirmée (Section 10, 12, 14)
subscriptionsRouter.post('/admin/transactions/:id/refund', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const txId = req.params.id;
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 4) {
      res.status(400).json({ error: { code: 'REFUND_REASON_REQUIRED', message: 'Un motif explicite (4 caractères min.) est obligatoire.' }, fields: [{ field: 'reason', message: 'Un motif explicite (4 caractères min.) est obligatoire.' }] });
      return;
    }

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      const txRes = await client.query(
        `SELECT * FROM public.saas_subscription_transactions WHERE id = $1 FOR UPDATE`,
        [txId]
      );
      if (txRes.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: { code: 'TRANSACTION_NOT_FOUND', message: 'Transaction introuvable.' } });
        return;
      }
      const tx = txRes.rows[0];
      if (tx.status !== 'confirmed') {
        await client.query('ROLLBACK');
        res.status(409).json({
          error: { code: 'CANNOT_REFUND_UNCONFIRMED', message: 'Seule une transaction confirmée peut être remboursée.' },
        });
        return;
      }

      const updRes = await client.query(
        `UPDATE public.saas_subscription_transactions
         SET status = 'refunded', refunded_at = NOW(), refund_reason = $2, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [txId, reason]
      );


      await safeAuditLog(client, {
        companyId: tx.company_id,
        userId: resolveActorUserId(req.auth),
        action: 'SAAS_TRANSACTION_REFUNDED',
        tableName: 'saas_subscription_transactions',
        recordId: txId,
        newValues: { reason, transactionRef: tx.transaction_ref },
      });

      await client.query('COMMIT');
      res.json({ data: updRes.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Ajout / modification de pays africains (Section 2 & 13)
const countrySchema = z.object({
  code: z.string().min(2).max(10),
  name: z.string().min(2).max(120),
  dialCode: z.string().min(2).max(15),
  currencyCode: z.string().min(2).max(10),
  currencySymbol: z.string().max(15).default(''),
  decimalSeparator: z.string().max(5).default(','),
  thousandsSeparator: z.string().max(5).default(' '),
  displayFormat: z.string().max(30).default('{amount} {symbol}'),
  commercialStatus: z.enum(['active', 'pilot', 'coming_soon', 'inactive']).default('pilot'),
  isActive: z.boolean().default(true),
});

subscriptionsRouter.post('/admin/countries', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const parsed = countrySchema.parse(req.body);
    const code = parsed.code.trim().toUpperCase();
    const currencyCode = parsed.currencyCode.trim().toUpperCase();

    const client = await adminPool.connect();
    try {
      const resRow = await client.query(
        `INSERT INTO public.saas_countries (
           code, name, dial_code, currency_code, currency_symbol,
           decimal_separator, thousands_separator, display_format, commercial_status, is_active, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
         ON CONFLICT (code) DO UPDATE
         SET name = EXCLUDED.name,
             dial_code = EXCLUDED.dial_code,
             currency_code = EXCLUDED.currency_code,
             currency_symbol = EXCLUDED.currency_symbol,
             decimal_separator = EXCLUDED.decimal_separator,
             thousands_separator = EXCLUDED.thousands_separator,
             display_format = EXCLUDED.display_format,
             commercial_status = EXCLUDED.commercial_status,
             is_active = EXCLUDED.is_active,
             updated_at = NOW()
         RETURNING *`,
        [
          code,
          parsed.name.trim(),
          parsed.dialCode.trim(),
          currencyCode,
          parsed.currencySymbol,
          parsed.decimalSeparator,
          parsed.thousandsSeparator,
          parsed.displayFormat,
          parsed.commercialStatus,
          parsed.isActive,
        ]
      );


      await safeAuditLog(client, {
        companyId: req.auth!.companyId,
        userId: resolveActorUserId(req.auth),
        action: 'SAAS_COUNTRY_UPSERTED',
        tableName: 'saas_countries',
        newValues: { code, currencyCode, commercialStatus: parsed.commercialStatus },
      });

      res.status(201).json({ data: resRow.rows[0] });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Tarifs locaux par pays (Section 4 & 13)
const countryPriceSchema = z.object({
  countryCode: z.string().min(2).max(10),
  planCode: z.enum(['ESSENTIEL', 'PRO', 'ENTREPRISE']),
  billingPeriod: z.enum(['monthly', 'quarterly', 'semiannual', 'yearly']),
  referencePrice: z.number().min(0).default(0),
  localPrice: z.number().min(0),
  currencyCode: z.string().min(2).max(10),
  setupFee: z.number().min(0).default(0),
  isActive: z.boolean().default(true),
});

subscriptionsRouter.put('/admin/country-prices', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const parsed = countryPriceSchema.parse(req.body);
    const countryCode = parsed.countryCode.trim().toUpperCase();
    const currencyCode = parsed.currencyCode.trim().toUpperCase();

    const client = await adminPool.connect();
    try {
      const resRow = await client.query(
        `INSERT INTO public.saas_country_plan_prices (
           country_code, plan_code, billing_period, reference_price,
           local_price, currency_code, setup_fee, is_active, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (country_code, plan_code, billing_period) DO UPDATE
         SET reference_price = EXCLUDED.reference_price,
             local_price = EXCLUDED.local_price,
             currency_code = EXCLUDED.currency_code,
             setup_fee = EXCLUDED.setup_fee,
             is_active = EXCLUDED.is_active,
             updated_at = NOW()
         RETURNING *`,
        [
          countryCode,
          parsed.planCode,
          parsed.billingPeriod,
          parsed.referencePrice,
          parsed.localPrice,
          currencyCode,
          parsed.setupFee,
          parsed.isActive,
        ]
      );


      await safeAuditLog(client, {
        companyId: req.auth!.companyId,
        userId: resolveActorUserId(req.auth),
        action: 'SAAS_COUNTRY_PRICE_UPDATED',
        tableName: 'saas_country_plan_prices',
        newValues: { countryCode, planCode: parsed.planCode, billingPeriod: parsed.billingPeriod, localPrice: parsed.localPrice, currencyCode },
      });

      res.json({ data: resRow.rows[0] });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Taux de change avec historique (Section 5 & 13)
const exchangeRateSchema = z.object({
  baseCurrency: z.string().min(2).max(10).default('XOF'),
  targetCurrency: z.string().min(2).max(10),
  rate: z.number().positive(),
  source: z.string().min(2).max(100).default('Manuel Super-Admin'),
});

subscriptionsRouter.put('/admin/exchange-rates', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const parsed = exchangeRateSchema.parse(req.body);
    const base = parsed.baseCurrency.trim().toUpperCase();
    const target = parsed.targetCurrency.trim().toUpperCase();

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      const resRow = await client.query(
        `INSERT INTO public.saas_exchange_rates (base_currency, target_currency, rate, source, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (base_currency, target_currency) DO UPDATE
         SET rate = EXCLUDED.rate, source = EXCLUDED.source, updated_at = NOW()
         RETURNING *`,
        [base, target, parsed.rate, parsed.source.trim()]
      );

      await client.query(
        `INSERT INTO public.saas_exchange_rate_history (base_currency, target_currency, rate, source, recorded_by_user_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [base, target, parsed.rate, parsed.source.trim(), resolveActorUserId(req.auth)]
      );


      await safeAuditLog(client, {
        companyId: req.auth!.companyId,
        userId: resolveActorUserId(req.auth),
        action: 'SAAS_EXCHANGE_RATE_UPDATED',
        tableName: 'saas_exchange_rates',
        newValues: { base, target, rate: parsed.rate, source: parsed.source },
      });

      await client.query('COMMIT');
      res.json({ data: resRow.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Moyens de réception RestoGest (Section 7)
const receptionAccountSchema = z.object({
  countryCode: z.string().min(2).max(10),
  providerCode: z.string().min(2).max(50),
  methodCode: z.string().min(2).max(40),
  accountLabel: z.string().min(2).max(150),
  merchantNumberOrIban: z.string().min(3).max(150),
  currencyCode: z.string().min(2).max(10),
  usageScope: z.string().max(200).default('abonnements et frais commerciaux MyRestoGest'),
  verificationStatus: z.enum(['manual_verification_required', 'verified_api', 'inactive']).default('manual_verification_required'),
  instructions: z.string().max(1000).optional().nullable(),
  isActive: z.boolean().default(true),
});

subscriptionsRouter.post('/admin/reception-accounts', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const parsed = receptionAccountSchema.parse(req.body);

    const client = await adminPool.connect();
    try {
      const resRow = await client.query(
        `INSERT INTO public.saas_reception_accounts (
           country_code, provider_code, method_code, account_label,
           merchant_number_or_iban, currency_code, usage_scope,
           verification_status, instructions, is_active, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
         ON CONFLICT (country_code, provider_code, merchant_number_or_iban) DO UPDATE
         SET account_label = EXCLUDED.account_label,
             verification_status = EXCLUDED.verification_status,
             instructions = EXCLUDED.instructions,
             is_active = EXCLUDED.is_active,
             updated_at = NOW()
         RETURNING *`,
        [
          parsed.countryCode.trim().toUpperCase(),
          parsed.providerCode.trim().toLowerCase(),
          parsed.methodCode.trim().toLowerCase(),
          parsed.accountLabel.trim(),
          parsed.merchantNumberOrIban.trim(),
          parsed.currencyCode.trim().toUpperCase(),
          parsed.usageScope.trim(),
          parsed.verificationStatus,
          parsed.instructions || null,
          parsed.isActive,
        ]
      );


      await safeAuditLog(client, {
        companyId: req.auth!.companyId,
        userId: resolveActorUserId(req.auth),
        action: 'SAAS_RECEPTION_ACCOUNT_SAVED',
        tableName: 'saas_reception_accounts',
        newValues: { countryCode: parsed.countryCode, providerCode: parsed.providerCode },
      });

      res.status(201).json({ data: resRow.rows[0] });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Activation / désactivation d'un moyen de paiement par pays (Section 6 & 13)
const countryMethodSchema = z.object({
  countryCode: z.string().min(2).max(10),
  methodCode: z.string().min(2).max(40),
  methodLabel: z.string().min(2).max(120),
  providerCode: z.string().min(2).max(50),
  currencyCode: z.string().min(2).max(10),
  requiresManualVerification: z.boolean().default(true),
  isActive: z.boolean().default(true),
});

subscriptionsRouter.put('/admin/country-payment-methods', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const parsed = countryMethodSchema.parse(req.body);

    const client = await adminPool.connect();
    try {
      const resRow = await client.query(
        `INSERT INTO public.saas_country_payment_methods (
           country_code, method_code, method_label, provider_code,
           currency_code, requires_manual_verification, is_active
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (country_code, method_code, provider_code) DO UPDATE
         SET method_label = EXCLUDED.method_label,
             currency_code = EXCLUDED.currency_code,
             requires_manual_verification = EXCLUDED.requires_manual_verification,
             is_active = EXCLUDED.is_active
         RETURNING *`,
        [
          parsed.countryCode.trim().toUpperCase(),
          parsed.methodCode.trim().toLowerCase(),
          parsed.methodLabel.trim(),
          parsed.providerCode.trim().toLowerCase(),
          parsed.currencyCode.trim().toUpperCase(),
          parsed.requiresManualVerification,
          parsed.isActive,
        ]
      );


      await safeAuditLog(client, {
        companyId: req.auth!.companyId,
        userId: resolveActorUserId(req.auth),
        action: 'SAAS_COUNTRY_METHOD_UPDATED',
        tableName: 'saas_country_payment_methods',
        newValues: { countryCode: parsed.countryCode, methodCode: parsed.methodCode, isActive: parsed.isActive },
      });

      res.json({ data: resRow.rows[0] });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Activation / désactivation d'un prestataire de paiement (Section 8 & 13)
subscriptionsRouter.put('/admin/providers/:code', async (req, res, next) => {
  try {
    if (!ensurePlatformAdminAccess(req, res)) return;
    const code = String(req.params.code || '').trim().toLowerCase();
    const schema = z.object({
      isActive: z.boolean().optional(),
      mode: z.enum(['manual', 'sandbox', 'live']).optional(),
      notes: z.string().max(500).optional(),
    });
    const parsed = schema.parse(req.body);

    const client = await adminPool.connect();
    try {
      const currRes = await client.query(`SELECT * FROM public.saas_payment_providers WHERE code = $1`, [code]);
      if (currRes.rows.length === 0) {
        res.status(404).json({ error: { code: 'PROVIDER_NOT_FOUND', message: 'Prestataire introuvable.' } });
        return;
      }
      const curr = currRes.rows[0];
      const updRes = await client.query(
        `UPDATE public.saas_payment_providers
         SET is_active = $2, mode = $3, notes = $4, updated_at = NOW()
         WHERE code = $1
         RETURNING *`,
        [
          code,
          parsed.isActive !== undefined ? parsed.isActive : curr.is_active,
          parsed.mode ?? curr.mode,
          parsed.notes !== undefined ? parsed.notes : curr.notes,
        ]
      );


      await safeAuditLog(client, {
        companyId: req.auth!.companyId,
        userId: resolveActorUserId(req.auth),
        action: 'SAAS_PROVIDER_UPDATED',
        tableName: 'saas_payment_providers',
        newValues: { code, isActive: updRes.rows[0].is_active, mode: updRes.rows[0].mode },
      });

      res.json({ data: updRes.rows[0] });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

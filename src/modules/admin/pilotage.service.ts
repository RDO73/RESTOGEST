import type { IDbClient } from '../../db/pool.js';
import { DEMO_TENANT_ID } from '../../db/demo-seed.js';
import { PLAN_QUOTA_DEFAULTS } from '../subscriptions/subscription-guard.service.js';
import { readCountryLock } from '../shared/country-lock.js';
import { PHONE_RULES, formatPhone, nationalDigits } from '../shared/country-phone.js';
import { MARKED_TEST_IDS_SQL, loadTestLookalikes, readTestMark } from '../../admin/test-accounts.js';

/**
 * Super-Admin lot 2 — poste de pilotage (docs/chantier-espaces/SUPER-ADMIN-LOT2-PLAN.md § 2).
 *
 * RÈGLE : ces requêtes ne lisent que les informations d'ABONNEMENT et d'USAGE d'un client :
 * companies (identité de l'établissement), company_subscriptions, subscription_plans,
 * saas_subscription_transactions (paiements d'abonnement), le propriétaire (identité, dernière connexion),
 * et des NOMBRES (comptes, tables, produits, sites). Jamais de vente, de caisse, de stock, de client final
 * ni de journal d'un restaurant. Un test vérifie les clés renvoyées.
 *
 * Les montants sont des sommes par devise, jamais additionnées entre devises ni converties.
 */

export const PLATFORM_ID = '00000000-0000-0000-0000-000000000000';
export { DEMO_TENANT_ID };

/** Échéance effective : fin d'essai pour un essai, sinon fin de période (même règle que resolveCompanySubscriptionState). */
const END_SQL = `CASE WHEN cs.status = 'trial'
    THEN COALESCE(cs.trial_ends_at, cs.current_period_end, cs.ends_at)
    ELSE COALESCE(cs.current_period_end, cs.ends_at, cs.trial_ends_at) END`;

/**
 * Catégorie d'un client (décision Q3) :
 * suspendu = établissement désactivé ou abonnement suspendu / résilié ;
 * expiré = abonnement expiré / impayé, essai ou abonnement échu, ou aucun abonnement ;
 * puis essai, actif, paiement en attente.
 */
export const CATEGORY_SQL = `CASE
    WHEN c.is_active = FALSE OR cs.status IN ('suspended', 'cancelled') THEN 'suspended'
    WHEN cs.id IS NULL OR cs.status IN ('expired', 'past_due') THEN 'expired'
    WHEN cs.status IN ('trial', 'active', 'pending_payment') AND (${END_SQL}) IS NOT NULL AND (${END_SQL}) < NOW() THEN 'expired'
    WHEN cs.status = 'trial' THEN 'trial'
    WHEN cs.status = 'active' THEN 'active'
    WHEN cs.status = 'pending_payment' THEN 'pending_payment'
    ELSE 'expired' END`;

/** Clients principaux : ni la plateforme, ni la démo publique, ni un site secondaire (MULTI-SITE:). */
const PRINCIPAL_WHERE = `c.id <> '${PLATFORM_ID}'::UUID
    AND c.id <> '${DEMO_TENANT_ID}'::UUID
    AND COALESCE(cs.last_payment_ref, '') NOT LIKE 'MULTI-SITE:%'`;

/**
 * Livraison 3 : clients COMPTÉS dans l'Accueil (nombre de clients, inscriptions, essais qui expirent, revenus) :
 * les clients principaux sans les comptes marqués « test » par l'administrateur.
 */
const COUNTED_WHERE = `${PRINCIPAL_WHERE}
    AND c.id NOT IN ${MARKED_TEST_IDS_SQL}`;

/** Propriétaire : premier compte à tous les droits (même règle que la liste des établissements). */
const OWNER_LATERAL = `LEFT JOIN LATERAL (
    SELECT u.id AS owner_id, u.full_name AS owner_name, u.email AS owner_email
    FROM public.company_users cu
    JOIN public.users u ON u.id = cu.user_id
    LEFT JOIN public.roles r ON r.id = cu.role_id AND r.company_id = cu.company_id
    WHERE cu.company_id = c.id
    ORDER BY COALESCE((r.permissions->>'all')::boolean, FALSE) DESC, cu.joined_at ASC
    LIMIT 1
  ) o ON TRUE`;

export const CLIENT_CATEGORIES = ['active', 'trial', 'expired', 'suspended', 'pending_payment'] as const;
export type ClientCategory = (typeof CLIENT_CATEGORIES)[number];

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// ---------------------------------------------------------------------------------------------
// Tableau de bord
// ---------------------------------------------------------------------------------------------
export interface DashboardOptions {
  withAmounts: boolean;
  withPayments: boolean;
}

export async function loadDashboard(db: IDbClient, opts: DashboardOptions) {
  const statusRes = await db.query(
    `SELECT COALESCE(c.country_code, 'SN') AS country_code, (${CATEGORY_SQL}) AS category, COUNT(*)::INT AS n
     FROM public.companies c
     LEFT JOIN public.company_subscriptions cs ON cs.company_id = c.id
     WHERE ${COUNTED_WHERE}
     GROUP BY 1, 2`
  );
  const totals: Record<string, number> = { active: 0, trial: 0, expired: 0, suspended: 0, pending_payment: 0 };
  const byCountry: Record<string, { clients: number; byCategory: Record<string, number> }> = {};
  for (const r of statusRes.rows) {
    totals[r.category] = (totals[r.category] || 0) + num(r.n);
    const cc = String(r.country_code || 'SN');
    byCountry[cc] ||= { clients: 0, byCategory: { active: 0, trial: 0, expired: 0, suspended: 0, pending_payment: 0 } };
    byCountry[cc].clients += num(r.n);
    byCountry[cc].byCategory[r.category] = (byCountry[cc].byCategory[r.category] || 0) + num(r.n);
  }

  const signupRes = await db.query(
    `SELECT
       COUNT(*) FILTER (WHERE c.created_at >= NOW() - INTERVAL '7 days')::INT AS d7,
       COUNT(*) FILTER (WHERE c.created_at >= NOW() - INTERVAL '30 days')::INT AS d30
     FROM public.companies c
     LEFT JOIN public.company_subscriptions cs ON cs.company_id = c.id
     WHERE ${COUNTED_WHERE}`
  );

  const expiringRes = await db.query(
    `SELECT c.id, c.name, COALESCE(c.country_code, 'SN') AS country_code, c.whatsapp_phone AS phone,
            o.owner_name, cs.plan_code, (${END_SQL}) AS ends_at
     FROM public.companies c
     JOIN public.company_subscriptions cs ON cs.company_id = c.id
     ${OWNER_LATERAL}
     WHERE ${COUNTED_WHERE}
       AND c.is_active = TRUE
       AND cs.status = 'trial'
       AND (${END_SQL}) >= NOW()
       AND (${END_SQL}) <= NOW() + INTERVAL '7 days'
     ORDER BY (${END_SQL}) ASC
     LIMIT 50`
  );
  const now = Date.now();
  const expiringTrials = expiringRes.rows.map((r: any) => ({
    companyId: r.id,
    name: r.name,
    countryCode: r.country_code,
    phone: r.phone || null,
    ownerName: r.owner_name || null,
    planCode: r.plan_code || 'PRO',
    endsAt: r.ends_at,
    daysLeft: Math.max(0, Math.ceil((new Date(r.ends_at).getTime() - now) / 86_400_000)),
  }));

  let revenue: any = null;
  if (opts.withAmounts) {
    const revRes = await db.query(
      `SELECT tx.currency,
              COALESCE(SUM(tx.gross_amount) FILTER (
                WHERE tx.status IN ('confirmed', 'refunded') AND tx.confirmed_at >= DATE_TRUNC('month', NOW())), 0) AS validated,
              COUNT(*) FILTER (
                WHERE tx.status IN ('confirmed', 'refunded') AND tx.confirmed_at >= DATE_TRUNC('month', NOW()))::INT AS validated_count,
              COALESCE(SUM(tx.gross_amount) FILTER (
                WHERE tx.status = 'refunded' AND tx.refunded_at >= DATE_TRUNC('month', NOW())), 0) AS refunded,
              COALESCE(SUM(tx.gross_amount) FILTER (
                WHERE tx.status IN ('confirmed', 'refunded')
                  AND tx.confirmed_at >= DATE_TRUNC('month', NOW()) - INTERVAL '1 month'
                  AND tx.confirmed_at < DATE_TRUNC('month', NOW())), 0) AS previous_month
       FROM public.saas_subscription_transactions tx
       WHERE tx.company_id NOT IN ('${PLATFORM_ID}'::UUID, '${DEMO_TENANT_ID}'::UUID)
         AND tx.company_id NOT IN ${MARKED_TEST_IDS_SQL}
       GROUP BY tx.currency`
    );
    const monthRes = await db.query(`SELECT DATE_TRUNC('month', NOW()) AS month_start`);
    const byCurrency: Record<string, any> = {};
    for (const cur of ['XOF', 'GNF']) byCurrency[cur] = { validated: 0, validatedCount: 0, refunded: 0, net: 0, previousMonth: 0 };
    for (const r of revRes.rows) {
      const cur = String(r.currency || 'XOF').toUpperCase();
      const validated = num(r.validated);
      const refunded = num(r.refunded);
      byCurrency[cur] = {
        validated,
        validatedCount: num(r.validated_count),
        refunded,
        net: Math.round((validated - refunded) * 100) / 100,
        previousMonth: num(r.previous_month),
      };
    }
    revenue = { monthStart: monthRes.rows[0]?.month_start, byCurrency };
  }

  let pendingPayments: any[] | null = null;
  if (opts.withPayments) pendingPayments = await loadPendingPayments(db, opts.withAmounts || opts.withPayments);

  return {
    clients: totals,
    signups: { last7Days: num(signupRes.rows[0]?.d7), last30Days: num(signupRes.rows[0]?.d30) },
    expiringTrials,
    byCountry,
    revenue,
    pendingPayments,
  };
}

/**
 * Lot 2 (suite), livraison 1 : un paiement est « en retard » au-delà de 24 heures d'attente. La même règle
 * sert à l'Accueil (bandeau, carte rouge, compteur) et à l'e-mail du matin (pending-payments-reminder.ts).
 * La durée est calculée par la base (NOW()), jamais par l'horloge du navigateur.
 */
export const PAYMENT_OVERDUE_HOURS = 24;
const OVERDUE_SECONDS = PAYMENT_OVERDUE_HOURS * 3600;

/** Durée d'attente d'un paiement : secondes, heures et jours entiers, et « en retard » (strictement plus de 24 h). */
export function waitingInfo(seconds: unknown) {
  const s = Math.max(0, Math.floor(num(seconds)));
  return { waitingHours: Math.floor(s / 3600), waitingDays: Math.floor(s / 86_400), overdue: s > OVERDUE_SECONDS };
}

/**
 * File « Paiements à valider » : les plus anciens d'abord, avec la durée d'attente. Livraison 3 : le paiement
 * d'un compte marqué « test » reste dans la file (badge « Test ») mais n'est jamais « en retard » : il ne
 * déclenche ni le bandeau rouge, ni le compteur rouge, ni l'e-mail de 8 h.
 */
export async function loadPendingPayments(db: IDbClient, withAmounts: boolean) {
  const res = await db.query(
    `SELECT tx.id, tx.transaction_ref, tx.manual_reference, tx.provider_transaction_id, tx.payment_method,
            tx.payment_provider, tx.gross_amount, tx.currency, tx.plan_code, tx.billing_period,
            tx.payer_name, tx.payer_phone, tx.manual_proof_note, tx.created_at,
            GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - tx.created_at))))::BIGINT AS waiting_seconds,
            c.id AS company_id, c.name AS company_name, COALESCE(c.country_code, 'SN') AS country_code,
            (c.id IN ${MARKED_TEST_IDS_SQL}) AS is_test
     FROM public.saas_subscription_transactions tx
     JOIN public.companies c ON c.id = tx.company_id
     WHERE tx.status = 'pending'
     ORDER BY tx.created_at ASC
     LIMIT 100`
  );
  return res.rows.map((r: any) => {
    const isTest = r.is_test === true;
    const waiting = waitingInfo(r.waiting_seconds);
    return {
    id: r.id,
    transactionRef: r.transaction_ref,
    clientReference: r.manual_reference || r.provider_transaction_id || null,
    paymentMethod: r.payment_method,
    paymentProvider: r.payment_provider,
    amount: withAmounts ? num(r.gross_amount) : null,
    currency: r.currency,
    planCode: r.plan_code,
    billingPeriod: r.billing_period,
    payerName: r.payer_name || null,
    payerPhone: r.payer_phone || null,
    proofNote: r.manual_proof_note || null,
    createdAt: r.created_at,
    ...waiting,
    overdue: waiting.overdue && !isTest,
    companyId: r.company_id,
    companyName: r.company_name,
    countryCode: r.country_code,
    isTest,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Recherche
// ---------------------------------------------------------------------------------------------
const ACCENTS_FROM = 'àâäáãåéèêëíìîïóòôöõúùûüçñÀÂÄÁÃÅÉÈÊËÍÌÎÏÓÒÔÖÕÚÙÛÜÇÑ';
const ACCENTS_TO = 'aaaaaaeeeeiiiiooooouuuucnaaaaaaeeeeiiiiooooouuuucn';

export function normalizeText(v: string): string {
  return v
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}

/** Chiffres d'un numéro, sans 00 ni indicatif +221 / +224. */
export function normalizePhoneQuery(v: string): string {
  let d = v.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if ((d.startsWith('221') || d.startsWith('224')) && d.length >= 11) d = d.slice(3);
  return d;
}

export interface ClientSearch {
  q?: string;
  status?: ClientCategory | null;
  country?: 'SN' | 'GN' | null;
  plan?: string | null;
  /** Livraison 3 : « hide » masque les comptes marqués « test » (affichés par défaut, avec un badge). */
  tests?: 'show' | 'hide' | null;
  page?: number;
}

export const CLIENTS_PAGE_SIZE = 25;

export async function searchClients(db: IDbClient, search: ClientSearch) {
  const params: any[] = [];
  const where: string[] = [PRINCIPAL_WHERE];
  let country = search.country || null;
  const q = normalizeText(search.q || '');
  if (q) {
    // « Sénégal » / « Guinée » tapés dans la recherche : filtre pays
    if (!country && ['senegal', 'sn'].includes(q)) country = 'SN';
    else if (!country && ['guinee', 'guinea', 'gn'].includes(q)) country = 'GN';
    else {
      const ors: string[] = [];
      params.push(`%${q}%`);
      const p = `$${params.length}`;
      const norm = (col: string) => `translate(lower(COALESCE(${col}, '')), '${ACCENTS_FROM}', '${ACCENTS_TO}')`;
      ors.push(`${norm('c.name')} LIKE ${p}`, `${norm('o.owner_name')} LIKE ${p}`, `lower(COALESCE(o.owner_email, '')) LIKE ${p}`);
      const digits = normalizePhoneQuery(search.q || '');
      if (digits.length >= 4) {
        params.push(`%${digits}%`);
        const d = `$${params.length}`;
        ors.push(`regexp_replace(COALESCE(c.whatsapp_phone, ''), '\\D', '', 'g') LIKE ${d}`);
        ors.push(`EXISTS (SELECT 1 FROM public.saas_subscription_transactions t2
                    WHERE t2.company_id = c.id AND regexp_replace(COALESCE(t2.payer_phone, ''), '\\D', '', 'g') LIKE ${d})`);
      }
      where.push(`(${ors.join(' OR ')})`);
    }
  }
  if (country) {
    params.push(country);
    where.push(`COALESCE(c.country_code, 'SN') = $${params.length}`);
  }
  if (search.status) {
    params.push(search.status);
    where.push(`(${CATEGORY_SQL}) = $${params.length}`);
  }
  if (search.plan) {
    params.push(search.plan.toUpperCase());
    where.push(`COALESCE(cs.plan_code, 'PRO') = $${params.length}`);
  }
  if (search.tests === 'hide') where.push(`c.id NOT IN ${MARKED_TEST_IDS_SQL}`);
  const page = Math.max(1, Math.floor(search.page || 1));
  const base = `FROM public.companies c
     LEFT JOIN public.company_subscriptions cs ON cs.company_id = c.id
     ${OWNER_LATERAL}
     WHERE ${where.join(' AND ')}`;
  const countRes = await db.query(`SELECT COUNT(*)::INT AS n ${base}`, params);
  const listRes = await db.query(
    `SELECT c.id, c.name, COALESCE(c.country_code, 'SN') AS country_code, c.created_at, c.is_active,
            c.whatsapp_phone AS phone, o.owner_name, o.owner_email,
            COALESCE(cs.plan_code, 'PRO') AS plan_code, cs.status AS raw_status, (${END_SQL}) AS ends_at,
            (${CATEGORY_SQL}) AS category, (c.id IN ${MARKED_TEST_IDS_SQL}) AS is_test,
            (SELECT COUNT(*)::INT FROM public.saas_subscription_transactions tx
              WHERE tx.company_id = c.id AND tx.status = 'pending') AS pending_payments
     ${base}
     ORDER BY c.created_at DESC
     LIMIT ${CLIENTS_PAGE_SIZE} OFFSET ${(page - 1) * CLIENTS_PAGE_SIZE}`,
    params
  );
  return {
    total: num(countRes.rows[0]?.n),
    page,
    pageSize: CLIENTS_PAGE_SIZE,
    items: listRes.rows.map((r: any) => ({
      companyId: r.id,
      name: r.name,
      countryCode: r.country_code,
      createdAt: r.created_at,
      phone: displayPhone(r.phone, r.country_code),
      ownerName: r.owner_name || null,
      ownerEmail: r.owner_email || null,
      planCode: r.plan_code,
      category: r.category,
      endsAt: r.ends_at,
      pendingPayments: num(r.pending_payments),
      isTest: r.is_test === true,
    })),
  };
}

/** Livraison 3 : proposition de comptes qui ressemblent à des tests (non marqués). Rien n'est marqué ici. */
export async function loadClientTestLookalikes(db: IDbClient) {
  return loadTestLookalikes(db, PRINCIPAL_WHERE, OWNER_LATERAL);
}

/**
 * Affichage seulement : numéro au format international du pays du restaurant (+221 / +224), comme sur la
 * fiche. Le numéro enregistré n'est jamais modifié ; un numéro qui ne suit pas la règle du pays reste tel quel.
 */
export function displayPhone(rawPhone: unknown, countryCode: unknown): string | null {
  const raw = String(rawPhone || '').trim();
  if (!raw) return null;
  const rule = PHONE_RULES[String(countryCode || 'SN').toUpperCase()];
  const national = rule ? nationalDigits(raw, rule) : null;
  return rule && national ? formatPhone(national, rule) : raw;
}

// ---------------------------------------------------------------------------------------------
// Livraison 4 : joindre le propriétaire (WhatsApp, appel)
// ---------------------------------------------------------------------------------------------
export type OwnerContactStatus = 'ok' | 'missing' | 'invalid';

/**
 * Numéro du restaurant au format international du PAYS DU RESTAURANT (+221 Sénégal, +224 Guinée), lien
 * WhatsApp avec un message déjà écrit (modifiable avant l'envoi) et lien d'appel. Sans numéro, ou avec un
 * numéro qui ne correspond pas au pays : aucun lien (boutons grisés).
 */
export function ownerContact(rawPhone: unknown, countryCode: unknown, ownerName: unknown) {
  const raw = String(rawPhone || '').trim();
  const firstName = String(ownerName || '').trim().split(/\s+/)[0] || '';
  const message = `Bonjour${firstName ? ` ${firstName}` : ''}, c'est l'équipe MyRestoGest.`;
  const none = { phone: null as string | null, whatsappUrl: null as string | null, telUrl: null as string | null };
  if (!raw) return { status: 'missing' as OwnerContactStatus, raw: null as string | null, message, ...none };
  const rule = PHONE_RULES[String(countryCode || 'SN').toUpperCase()];
  const national = rule ? nationalDigits(raw, rule) : null;
  if (!rule || !national) return { status: 'invalid' as OwnerContactStatus, raw, message, ...none };
  const digits = `${rule.dial}${national}`;
  return {
    status: 'ok' as OwnerContactStatus,
    raw,
    message,
    phone: formatPhone(national, rule),
    whatsappUrl: `https://wa.me/${digits}?text=${encodeURIComponent(message)}`,
    telUrl: `tel:+${digits}`,
  };
}

// ---------------------------------------------------------------------------------------------
// Fiche client
// ---------------------------------------------------------------------------------------------
export async function loadClientSheet(db: IDbClient, companyId: string, opts: { withNotes: boolean; withAmounts: boolean }) {
  const baseRes = await db.query(
    `SELECT c.id, c.name, c.business_type, COALESCE(c.country_code, 'SN') AS country_code, c.currency,
            c.created_at, c.is_active, c.whatsapp_phone AS phone,
            o.owner_id, o.owner_name, o.owner_email,
            cs.id AS subscription_id, COALESCE(cs.plan_code, 'PRO') AS plan_code, cs.status AS raw_status,
            COALESCE(cs.billing_period, 'monthly') AS billing_period, cs.trial_ends_at, cs.current_period_end,
            cs.last_payment_ref, (${END_SQL}) AS ends_at, (${CATEGORY_SQL}) AS category,
            cs.custom_max_users, cs.custom_max_tables, cs.custom_max_products, cs.custom_max_locations,
            sp.name AS plan_name, sp.max_users, sp.max_tables, sp.max_products, sp.max_locations
     FROM public.companies c
     LEFT JOIN public.company_subscriptions cs ON cs.company_id = c.id
     LEFT JOIN public.subscription_plans sp ON sp.code = COALESCE(cs.plan_code, 'PRO')
     ${OWNER_LATERAL}
     WHERE c.id = $1 AND c.id <> '${PLATFORM_ID}'::UUID
     LIMIT 1`,
    [companyId]
  );
  if (baseRes.rows.length === 0) return null;
  const b = baseRes.rows[0];

  const parentId =
    b.last_payment_ref && String(b.last_payment_ref).startsWith('MULTI-SITE:') ? String(b.last_payment_ref).slice(11).trim() : null;

  const [usageRes, sitesRes, lastLoginRes, txRes, actionsRes] = [
    await db.query(
      `SELECT
         (SELECT COUNT(*)::INT FROM public.company_users cu JOIN public.users u ON u.id = cu.user_id
            WHERE cu.company_id = $1 AND cu.is_active = TRUE AND u.is_active = TRUE) AS users_active,
         (SELECT COUNT(*)::INT FROM public.company_users cu JOIN public.users u ON u.id = cu.user_id
            WHERE cu.company_id = $1 AND NOT (cu.is_active = TRUE AND u.is_active = TRUE)) AS users_inactive,
         (SELECT COUNT(*)::INT FROM public.dining_tables WHERE company_id = $1 AND is_active = TRUE) AS tables_active,
         (SELECT COUNT(*)::INT FROM public.products WHERE company_id = $1 AND is_active = TRUE) AS products_active`,
      [companyId]
    ),
    await db.query(
      `SELECT c2.id, c2.name, c2.is_active
       FROM public.company_subscriptions cs2
       JOIN public.companies c2 ON c2.id = cs2.company_id
       WHERE cs2.last_payment_ref = $1
       ORDER BY c2.created_at ASC`,
      [`MULTI-SITE:${companyId}`]
    ),
    b.owner_id
      ? await db.query(
        `SELECT MAX(GREATEST(us.created_at, COALESCE(us.last_seen_at, us.created_at))) AS last_login
         FROM public.user_sessions us WHERE us.user_id = $1`,
        [b.owner_id]
      )
      : { rows: [] as any[] },
    await db.query(
      `SELECT id, transaction_ref, manual_reference, provider_transaction_id, payment_method, plan_code, billing_period, gross_amount, currency,
              status, failure_reason, created_at, confirmed_at, refunded_at
       FROM public.saas_subscription_transactions
       WHERE company_id = $1
       ORDER BY created_at DESC
       LIMIT 20`,
      [companyId]
    ),
    await db.query(
      `SELECT l.created_at, l.action, l.step_up, l.success, l.details->>'reason' AS reason, a.full_name AS admin_name
       FROM public.admin_audit_log l
       LEFT JOIN public.admin_users a ON a.id = l.admin_user_id
       WHERE l.company_id = $1
       ORDER BY l.created_at DESC
       LIMIT 10`,
      [companyId]
    ),
  ];

  const defaults = PLAN_QUOTA_DEFAULTS[String(b.plan_code || 'PRO').toUpperCase()] || PLAN_QUOTA_DEFAULTS.PRO;
  const quota = (custom: unknown, plan: unknown, def: number) => num(custom) || num(plan) || def;
  const u = usageRes.rows[0] || {};
  const sites = sitesRes.rows.map((r: any) => ({ companyId: r.id, name: r.name, isActive: Boolean(r.is_active) }));

  let notes: any = null;
  if (opts.withNotes) {
    const notesRes = await db.query(
      `SELECT n.id, n.body, n.created_at, a.full_name AS author, (n.hidden_at IS NOT NULL) AS hidden
       FROM public.admin_client_notes n
       LEFT JOIN public.admin_users a ON a.id = n.admin_user_id
       WHERE n.company_id = $1
       ORDER BY n.created_at DESC
       LIMIT 100`,
      [companyId]
    );
    const visible = notesRes.rows.filter((r: any) => !r.hidden);
    notes = {
      items: visible.map((r: any) => ({ id: r.id, body: r.body, createdAt: r.created_at, author: r.author || null })),
      hiddenCount: notesRes.rows.length - visible.length,
    };
  }

  const endsAt = b.ends_at ? new Date(b.ends_at) : null;
  const testMark = await readTestMark(db, companyId);
  return {
    establishment: {
      companyId: b.id,
      name: b.name,
      businessType: b.business_type,
      countryCode: b.country_code,
      currency: b.currency,
      createdAt: b.created_at,
      isActive: Boolean(b.is_active),
      phone: b.phone || null,
      parentCompanyId: parentId,
    },
    owner: {
      name: b.owner_name || null,
      email: b.owner_email || null,
      lastLoginAt: lastLoginRes.rows[0]?.last_login || null,
      contact: ownerContact(b.phone, b.country_code, b.owner_name),
    },
    testMark,
    subscription: {
      subscriptionId: b.subscription_id || null,
      planCode: b.plan_code,
      planName: b.plan_name || b.plan_code,
      billingPeriod: b.billing_period,
      rawStatus: b.raw_status || null,
      category: b.category,
      trialEndsAt: b.trial_ends_at,
      currentPeriodEnd: b.current_period_end,
      endsAt: b.ends_at,
      daysLeft: endsAt ? Math.max(0, Math.ceil((endsAt.getTime() - Date.now()) / 86_400_000)) : 0,
    },
    usage: {
      users: { used: num(u.users_active), max: quota(b.custom_max_users, b.max_users, defaults.maxUsers) },
      tables: { used: num(u.tables_active), max: quota(b.custom_max_tables, b.max_tables, defaults.maxTables) },
      products: { used: num(u.products_active), max: quota(b.custom_max_products, b.max_products, defaults.maxProducts) },
      sites: { used: 1 + sites.filter((s) => s.isActive).length, max: quota(b.custom_max_locations, b.max_locations, defaults.maxLocations) },
    },
    team: { activeAccounts: num(u.users_active), inactiveAccounts: num(u.users_inactive) },
    secondarySites: sites,
    // Lot C : seulement l'état du changement de pays (aucun chiffre ni détail des ventes) :
    // « free » (aucune vente encore), « locked » (bloqué), « allowed_once » (un changement autorisé).
    countryChange: await readCountryLock(db, companyId).then((l) => (l.locked ? 'locked' : l.unlocked && l.hasSales ? 'allowed_once' : 'free')),
    payments: txRes.rows.map((r: any) => ({
      id: r.id,
      transactionRef: r.transaction_ref,
      clientReference: r.manual_reference || r.provider_transaction_id || null,
      paymentMethod: r.payment_method,
      planCode: r.plan_code,
      billingPeriod: r.billing_period,
      amount: opts.withAmounts ? num(r.gross_amount) : null,
      currency: r.currency,
      status: r.status,
      failureReason: r.failure_reason || null,
      createdAt: r.created_at,
      confirmedAt: r.confirmed_at,
      refundedAt: r.refunded_at,
    })),
    notes,
    adminActions: actionsRes.rows.map((r: any) => ({
      createdAt: r.created_at,
      action: r.action,
      confirmedByCode: r.step_up === 'code',
      success: r.success !== false,
      reason: r.reason || null,
      admin: r.admin_name || null,
    })),
  };
}

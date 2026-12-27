import type { IDbClient } from '../db/pool.js';

/** Client ou pool : seules les requêtes servent ici. */
type Db = Pick<IDbClient, 'query'>;
import { adminPool } from '../db/pool.js';
import { DEMO_TENANT_ID } from '../db/demo-seed.js';
import { formatMoneyText } from '../modules/shared/money.js';
import { resolveCountryPricingMatrix, getCountryPaymentContext } from '../modules/subscriptions/african-market.service.js';
import {
  COUNTRY_NAMES,
  METHOD_NAMES,
  PLAN_NAMES,
  PERIOD_NAMES,
  deliverAdminMail,
  escapeHtml,
  isReservedAddress,
  type PaymentRequestMail,
} from './payment-request-mail.js';

/**
 * Super-Admin lot 2, livraison 2 : valider ou refuser un paiement sans erreur.
 * - Fenêtre de comparaison : ce que le client a déclaré face à ce qui est attendu (prix de la grille du pays,
 *   numéro de réception du moyen choisi).
 * - Refus : motif choisi dans une liste fermée (« Autre » exige une phrase). Le motif est montré au restaurant
 *   (bandeau de l'écran Abonnement) et envoyé par e-mail au propriétaire, jamais à un compte de test.
 * Aucune migration : le motif reste dans failure_reason, son code dans le journal (audit_logs).
 */

const PLATFORM_ID = '00000000-0000-0000-0000-000000000000';
export const SAAS_REJECTED_ACTION = 'SAAS_TRANSACTION_REJECTED';

export const REJECT_REASONS = [
  {
    code: 'not_received',
    label: 'Paiement non reçu',
    advice:
      'Nous n’avons pas trouvé cet argent sur notre compte. Vérifiez sur votre téléphone que le paiement est bien parti. S’il est parti, écrivez-nous sur WhatsApp avec la capture du reçu. Sinon, vous pouvez payer à nouveau.',
  },
  {
    code: 'wrong_amount',
    label: 'Montant incorrect',
    advice:
      'Le montant reçu ne correspond pas au prix de la formule choisie. Écrivez-nous sur WhatsApp avec la capture du reçu : nous trouverons la solution ensemble.',
  },
  {
    code: 'reference_not_found',
    label: 'Référence introuvable',
    advice:
      'Nous ne retrouvons pas la référence donnée. Si vous avez bien payé, refaites la demande en recopiant la référence exacte du SMS de confirmation, sans renvoyer d’argent. En cas de doute, écrivez-nous sur WhatsApp.',
  },
  {
    code: 'wrong_number',
    label: 'Mauvais numéro de réception',
    advice:
      'L’argent n’est pas arrivé sur notre numéro de réception. Payez au numéro indiqué dans « Abonnement », rubrique « Où payer votre abonnement ». Si l’argent est parti vers un autre numéro, contactez votre opérateur, puis écrivez-nous sur WhatsApp.',
  },
  {
    code: 'other',
    label: 'Autre',
    advice: 'Pour toute question, écrivez-nous sur WhatsApp. Vous pouvez aussi refaire votre paiement depuis « Abonnement ».',
  },
] as const;

export type RejectReasonCode = (typeof REJECT_REASONS)[number]['code'];
export const REJECT_REASON_CODES = REJECT_REASONS.map((r) => r.code) as [RejectReasonCode, ...RejectReasonCode[]];
export const OTHER_REASON_MIN = 10;

export function rejectReasonOf(code: string | null | undefined) {
  return REJECT_REASONS.find((r) => r.code === code) || null;
}

/** Texte du motif tel qu'il est enregistré et montré au restaurant : le libellé, ou la phrase écrite pour « Autre ». */
export function rejectReasonText(code: RejectReasonCode, details?: string | null): string {
  if (code === 'other') return String(details || '').trim();
  return rejectReasonOf(code)!.label;
}

// ---------------------------------------------------------------------------------------------
// Comptes de test (en attendant la marque de la livraison 3) : jamais d'e-mail.
// ---------------------------------------------------------------------------------------------
const TEST_NAME_RE = /ne pas facturer|\bQA\b|\btest\b|\bd[ée]mo\b/i;

/**
 * Compte de test : établissement de démonstration ou de la plateforme, propriétaire avec une adresse réservée
 * (.invalid, .example, .test, .localhost), ou nom qui le dit (« ne pas facturer », « QA », « test », « démo »).
 * La livraison 3 ajoutera la marque posée depuis l'administration : c'est cette fonction qu'elle complétera.
 */
export function isTestAccount(company: { id: string; name?: string | null }, ownerEmail?: string | null): boolean {
  if (company.id === DEMO_TENANT_ID || company.id === PLATFORM_ID) return true;
  if (ownerEmail && isReservedAddress(ownerEmail)) return true;
  return TEST_NAME_RE.test(String(company.name || ''));
}

/** Propriétaire : premier compte à tous les droits (même règle que l'administration). */
export async function loadCompanyOwner(db: Db, companyId: string) {
  const res = await db.query(
    `SELECT c.id, c.name, COALESCE(c.country_code, 'SN') AS country_code, u.email AS owner_email, u.full_name AS owner_name
     FROM public.companies c
     LEFT JOIN LATERAL (
       SELECT u.email, u.full_name
       FROM public.company_users cu
       JOIN public.users u ON u.id = cu.user_id
       LEFT JOIN public.roles r ON r.id = cu.role_id AND r.company_id = cu.company_id
       WHERE cu.company_id = c.id AND cu.is_active = TRUE AND u.is_active = TRUE
       ORDER BY COALESCE((r.permissions->>'all')::boolean, FALSE) DESC, cu.joined_at ASC
       LIMIT 1
     ) u ON TRUE
     WHERE c.id = $1`,
    [companyId]
  );
  return (res.rows[0] as { id: string; name: string; country_code: string; owner_email: string | null; owner_name: string | null }) || null;
}

/** Coordonnées de MyRestoGest pour le restaurant (paramètres du marchand) : jamais de numéro inventé. */
export async function loadSupportContact(db: Db): Promise<{ whatsapp: string | null }> {
  const res = await db.query(`SELECT whatsapp_phone, support_phone FROM public.saas_merchant_settings ORDER BY created_at ASC LIMIT 1`);
  const row = res.rows[0] || {};
  const phone = String(row.whatsapp_phone || row.support_phone || '').trim();
  return { whatsapp: phone || null };
}

export function whatsappLink(phone: string | null, text: string): string | null {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 8) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// ---------------------------------------------------------------------------------------------
// Fenêtre de comparaison
// ---------------------------------------------------------------------------------------------
export async function loadPaymentReview(db: IDbClient, txId: string) {
  const txRes = await db.query(
    `SELECT tx.*, c.name AS company_name, COALESCE(c.country_code, tx.country_code, 'SN') AS effective_country
     FROM public.saas_subscription_transactions tx
     JOIN public.companies c ON c.id = tx.company_id
     WHERE tx.id = $1`,
    [txId]
  );
  const tx = txRes.rows[0];
  if (!tx) return null;
  const country = String(tx.effective_country || 'SN').toUpperCase();
  const planCode = String(tx.plan_code || '').toUpperCase();
  const period = String(tx.billing_period || 'monthly');

  const planRes = await db.query(`SELECT * FROM public.subscription_plans WHERE code = $1 LIMIT 1`, [planCode]);
  let gridPrice: number | null = null;
  let gridIsOfficial = false;
  if (planRes.rows[0]) {
    const matrix = await resolveCountryPricingMatrix(db, country, [planRes.rows[0]]);
    const p = matrix[planCode]?.[period];
    if (p?.hasOfficialLocalPrice && p.officialLocalPrice !== null && p.currencyCode === tx.currency) {
      gridPrice = num(p.officialLocalPrice);
      gridIsOfficial = true;
    }
  }
  const snapshotPrice = num(tx.subscription_price_snapshot);
  const setupFee = num(tx.setup_fee_snapshot);
  const discount = num(tx.discount_amount);
  const tax = num(tx.tax_amount);
  const formulaPrice = gridPrice ?? snapshotPrice;
  const expectedTotal = Math.max(0, formulaPrice + setupFee - discount + tax);
  const declaredAmount = num(tx.gross_amount);

  const ctx = await getCountryPaymentContext(db, country);
  const method = String(tx.payment_method || '');
  const account =
    ctx.receptionAccounts.find((a: any) => a.method_code === method) ||
    ctx.receptionAccounts.find((a: any) => String(a.provider_code || '').toLowerCase() === String(tx.payment_provider || '').toLowerCase()) ||
    null;

  return {
    id: tx.id,
    status: tx.status,
    transactionRef: tx.transaction_ref,
    companyId: tx.company_id,
    companyName: tx.company_name,
    countryCode: country,
    currency: tx.currency,
    declared: {
      amount: declaredAmount,
      paymentMethod: method,
      methodName: METHOD_NAMES[method] || method || '—',
      reference: tx.manual_reference || tx.provider_transaction_id || null,
      payerPhone: tx.payer_phone || null,
      payerName: tx.payer_name || null,
      note: tx.manual_proof_note || null,
      createdAt: tx.created_at,
    },
    expected: {
      planCode,
      planName: PLAN_NAMES[planCode] || planCode || '—',
      billingPeriod: period,
      periodName: PERIOD_NAMES[period] || period,
      formulaPrice,
      priceSource: gridIsOfficial ? 'grid' : 'request',
      priceAtRequest: snapshotPrice,
      setupFee,
      discount,
      promoCode: tx.promo_code || null,
      total: expectedTotal,
      receptionLabel: account?.account_label || null,
      receptionNumber: account?.merchant_number_or_iban || null,
    },
    amountsMatch: Math.round(declaredAmount) === Math.round(expectedTotal),
    difference: Math.round(declaredAmount - expectedTotal),
  };
}

// ---------------------------------------------------------------------------------------------
// E-mail au restaurant après un refus
// ---------------------------------------------------------------------------------------------
export const rejectionOutbox: PaymentRequestMail[] = [];

function formatLocal(d: Date, country: string): string {
  const tz = country === 'GN' ? 'Africa/Conakry' : 'Africa/Dakar';
  try {
    return new Intl.DateTimeFormat('fr-FR', { timeZone: tz, dateStyle: 'long', timeStyle: 'short' }).format(d);
  } catch {
    return d.toISOString();
  }
}

export function appPublicUrl(): string {
  return (process.env.PUBLIC_APP_URL || 'https://myrestogest.com').replace(/\/$/, '');
}

export function renderRejectionMail(input: {
  to: string;
  ownerName: string | null;
  companyName: string;
  countryCode: string;
  tx: Record<string, any>;
  reasonCode: RejectReasonCode;
  reason: string;
  supportWhatsapp: string | null;
}): PaymentRequestMail {
  const { tx } = input;
  const def = rejectReasonOf(input.reasonCode)!;
  const plan = `${PLAN_NAMES[String(tx.plan_code || '').toUpperCase()] || tx.plan_code || '—'} (${PERIOD_NAMES[String(tx.billing_period)] || tx.billing_period || '—'})`;
  const rows: Array<[string, string]> = [
    ['Formule', plan],
    ['Montant', formatMoneyText(tx.gross_amount, tx.currency)],
    ['Moyen de paiement', METHOD_NAMES[String(tx.payment_method)] || String(tx.payment_method || '—')],
    ['Référence donnée', tx.manual_reference || '—'],
    ['Envoyé le', formatLocal(tx.created_at ? new Date(tx.created_at) : new Date(), input.countryCode)],
  ];
  const subject = 'Votre paiement MyRestoGest n’a pas pu être validé';
  const hello = `Bonjour${input.ownerName ? ` ${input.ownerName}` : ''},`;
  const lead = `Nous n’avons pas pu valider le paiement de l’abonnement de ${input.companyName}.`;
  const link = appPublicUrl() + '/';
  const wa = input.supportWhatsapp ? String(input.supportWhatsapp).trim() : null;
  const waLink = whatsappLink(wa, `Bonjour MyRestoGest, le paiement ${tx.transaction_ref || ''} de ${input.companyName} n’a pas été validé (motif : ${input.reason}).`);
  const where = 'Vous retrouvez ces informations dans MyRestoGest, rubrique « Abonnement ».';
  const thanks = 'Merci de votre confiance,';
  const team = 'L’équipe MyRestoGest';
  const footer = 'Ce message est envoyé automatiquement. Il ne contient aucun code ni mot de passe, et nous ne vous en demanderons jamais par e-mail.';
  const text = [
    hello,
    '',
    lead,
    '',
    `Motif : ${input.reason}`,
    '',
    `Ce que vous pouvez faire : ${def.advice}`,
    '',
    'Votre paiement :',
    ...rows.map(([k, v]) => `- ${k} : ${v}`),
    '',
    where,
    `Ouvrir MyRestoGest : ${link}`,
    ...(wa ? [`Une question ? Écrivez-nous sur WhatsApp : ${wa}`] : []),
    '',
    thanks,
    team,
    '',
    footer,
  ].join('\n');
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family:Arial,Helvetica,sans-serif;color:#1f2937;background:#f8fafc;padding:24px;">
<div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;">
<p style="font-size:13px;color:#6b7280;margin:0 0 8px;">MyRestoGest</p>
<h1 style="font-size:20px;margin:0 0 16px;">${escapeHtml(subject)}</h1>
<p>${escapeHtml(hello)}</p>
<p>${escapeHtml(lead)}</p>
<div style="border-left:4px solid #dc2626;background:#fef2f2;border-radius:8px;padding:12px 14px;margin:16px 0;">
<p style="margin:0 0 6px;"><strong>Motif :</strong> ${escapeHtml(input.reason)}</p>
<p style="margin:0;"><strong>Ce que vous pouvez faire :</strong> ${escapeHtml(def.advice)}</p>
</div>
<p style="margin:16px 0 4px;font-weight:bold;">Votre paiement</p>
<table style="border-collapse:collapse;width:100%;margin:0 0 16px;font-size:14px;">
${rows.map(([k, v]) => `<tr><td style="padding:6px 8px;color:#6b7280;border-bottom:1px solid #f1f5f9;">${escapeHtml(k)}</td><td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;">${escapeHtml(v)}</td></tr>`).join('\n')}
</table>
<p>${escapeHtml(where)}</p>
<p><a href="${escapeHtml(link)}" style="display:inline-block;background:#ea580c;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:bold;">Ouvrir MyRestoGest</a>
${waLink ? `&nbsp; <a href="${escapeHtml(waLink)}" style="display:inline-block;background:#16a34a;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:bold;">Nous écrire sur WhatsApp</a>` : ''}</p>
${wa ? `<p style="font-size:14px;">Une question ? Écrivez-nous sur WhatsApp : <strong>${escapeHtml(wa)}</strong></p>` : ''}
<p>${escapeHtml(thanks)}<br>${escapeHtml(team)}</p>
<p style="font-size:12px;color:#6b7280;margin-top:24px;">${escapeHtml(footer)}</p>
</div></body></html>`;
  return { to: input.to, subject, text, html };
}

export type RejectionNotice = 'sent' | 'skipped' | 'not_configured' | 'failed' | 'test_account' | 'no_owner';

/** Après le refus (transaction déjà validée en base) : e-mail au propriétaire, sauf compte de test. N'échoue jamais. */
export async function notifyPaymentRejected(tx: Record<string, any>, reasonCode: RejectReasonCode, reason: string): Promise<RejectionNotice> {
  try {
    const owner = await loadCompanyOwner(adminPool, tx.company_id);
    if (!owner?.owner_email) return 'no_owner';
    if (isTestAccount({ id: owner.id, name: owner.name }, owner.owner_email)) return 'test_account';
    const support = await loadSupportContact(adminPool);
    const mail = renderRejectionMail({
      to: owner.owner_email,
      ownerName: owner.owner_name,
      companyName: owner.name,
      countryCode: String(tx.country_code || owner.country_code || 'SN').toUpperCase(),
      tx,
      reasonCode,
      reason,
      supportWhatsapp: support.whatsapp,
    });
    rejectionOutbox.push(mail);
    if (rejectionOutbox.length > 200) rejectionOutbox.shift();
    return await deliverAdminMail(mail, 'payment_rejected');
  } catch (err) {
    console.error('[ADMIN] E-mail « paiement refusé » au restaurant impossible :', (err as Error)?.message || err);
    return 'failed';
  }
}

// ---------------------------------------------------------------------------------------------
// Bandeau de l'écran Abonnement du restaurant
// ---------------------------------------------------------------------------------------------
/**
 * Dernier paiement de l'établissement s'il a été refusé depuis l'administration (et pas remplacé depuis par
 * un autre paiement) : motif, conseil, et lien WhatsApp vers MyRestoGest. null sinon.
 */
export async function loadLastRejection(db: Db, companyId: string) {
  const res = await db.query(
    `SELECT tx.id, tx.transaction_ref, tx.status, tx.failure_reason, tx.gross_amount, tx.currency, tx.payment_method,
            tx.manual_reference, tx.plan_code, tx.billing_period, tx.created_at, tx.updated_at,
            (SELECT al.new_values FROM public.audit_logs al
              WHERE al.company_id = tx.company_id AND al.action = $2 AND al.record_id = tx.id
              ORDER BY al.created_at DESC LIMIT 1) AS rejection
     FROM public.saas_subscription_transactions tx
     WHERE tx.company_id = $1
     ORDER BY tx.created_at DESC
     LIMIT 1`,
    [companyId, SAAS_REJECTED_ACTION]
  );
  const tx = res.rows[0];
  if (!tx || tx.status !== 'failed' || !tx.rejection) return null;
  const details = typeof tx.rejection === 'string' ? JSON.parse(tx.rejection) : tx.rejection;
  const code = (rejectReasonOf(details?.reasonCode)?.code || 'other') as RejectReasonCode;
  const reason = String(tx.failure_reason || details?.reason || rejectReasonOf(code)!.label);
  const support = await loadSupportContact(db);
  return {
    transactionId: tx.id,
    transactionRef: tx.transaction_ref,
    rejectedAt: tx.updated_at,
    createdAt: tx.created_at,
    amount: num(tx.gross_amount),
    currency: tx.currency,
    paymentMethod: tx.payment_method,
    methodName: METHOD_NAMES[String(tx.payment_method)] || String(tx.payment_method || ''),
    reference: tx.manual_reference || null,
    planCode: tx.plan_code,
    billingPeriod: tx.billing_period,
    reasonCode: code,
    reason,
    advice: rejectReasonOf(code)!.advice,
    whatsappUrl: whatsappLink(support.whatsapp, `Bonjour MyRestoGest, mon paiement ${tx.transaction_ref} n’a pas été validé (motif : ${reason}). `),
    whatsappNumber: support.whatsapp,
  };
}

export { COUNTRY_NAMES };

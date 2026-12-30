import { adminPool } from '../db/pool.js';
import { formatMoneyText } from '../modules/shared/money.js';
import { adminBaseUrl } from './config.js';
import { writeAdminAuditSafe } from './audit.js';
import { isMarkedTestAccount } from './test-accounts.js';

/**
 * Lot C : e-mail aux administrateurs qui valident les paiements (rôles owner et accounting) à chaque
 * demande de paiement d'abonnement. Même envoi que les alertes de sécurité (Resend : RESEND_API_KEY,
 * MAIL_FROM, déjà configurés). Le message ne contient ni secret, ni mot de passe, ni code, ni numéro du
 * payeur : établissement, pays, formule, montant, moyen de paiement, référence et lien vers « À valider ».
 * - En test (NODE_ENV=test) : aucun envoi réel, les e-mails vont dans paymentRequestOutbox.
 * - Adresses réservées (.invalid, .example, .test) : jamais envoyées.
 * - Compte marqué « test » par l'administrateur : aucun e-mail (le paiement reste dans « À valider »,
 *   avec le badge « Test »). Seule la marque compte, jamais le nom : « Le Test » reçoit son e-mail.
 * Un échec d'envoi ne bloque jamais la demande du client ; il est journalisé.
 */
export interface PaymentRequestMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export const paymentRequestOutbox: PaymentRequestMail[] = [];

export const COUNTRY_NAMES: Record<string, string> = { SN: 'Sénégal', GN: 'Guinée' };
export const PLAN_NAMES: Record<string, string> = { ESSENTIEL: 'Essentiel', PRO: 'Pro', ENTREPRISE: 'Entreprise' };
export const PERIOD_NAMES: Record<string, string> = { monthly: 'mensuel', quarterly: 'trimestriel', semiannual: 'semestriel', yearly: 'annuel' };
export const METHOD_NAMES: Record<string, string> = {
  wave: 'Wave',
  orange_money: 'Orange Money',
  mtn_momo: 'MTN MoMo',
  moov_money: 'Moov Money',
  free_money: 'Free Money',
  card_visa_uba: 'Carte bancaire',
  bank_transfer: 'Virement bancaire',
  manual: 'Paiement manuel',
};

export function isReservedAddress(to: string): boolean {
  return /\.(invalid|example|test|localhost)$/i.test(to.split('@')[1] || '');
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

export function formatDakar(d: Date): string {
  try {
    return `${new Intl.DateTimeFormat('fr-FR', { timeZone: 'Africa/Dakar', dateStyle: 'full', timeStyle: 'short' }).format(d)} (heure de Dakar)`;
  } catch {
    return d.toISOString();
  }
}

export function renderPaymentRequestMail(
  to: string,
  fullName: string | null,
  companyName: string,
  tx: Record<string, any>
): PaymentRequestMail {
  const country = String(tx.country_code || '').toUpperCase();
  const rows: Array<[string, string]> = [
    ['Établissement', companyName],
    ['Pays', COUNTRY_NAMES[country] || country || '—'],
    ['Formule', `${PLAN_NAMES[String(tx.plan_code || '').toUpperCase()] || tx.plan_code || '—'} (${PERIOD_NAMES[String(tx.billing_period)] || tx.billing_period || '—'})`],
    ['Montant', formatMoneyText(tx.gross_amount, tx.currency)],
    ['Moyen de paiement', METHOD_NAMES[String(tx.payment_method)] || String(tx.payment_method || '—')],
    ['Référence donnée par le client', tx.manual_reference || '—'],
    ['Demande', formatDakar(tx.created_at ? new Date(tx.created_at) : new Date())],
  ];
  const subject = `Paiement à valider : ${companyName}`;
  const link = `${adminBaseUrl()}/#a-valider`;
  const hello = `Bonjour${fullName ? ` ${fullName}` : ''},`;
  const lead = 'Un client vient d’envoyer une demande de paiement d’abonnement. Vérifiez la réception de l’argent avant de la valider.';
  const footer = 'Ce message est envoyé automatiquement par MyRestoGest. Il ne contient aucun code ni mot de passe.';
  const text = [hello, '', lead, '', ...rows.map(([k, v]) => `${k} : ${v}`), '', 'Ouvrir « À valider » :', link, '', footer].join('\n');
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family:Arial,Helvetica,sans-serif;color:#1f2937;background:#f8fafc;padding:24px;">
<div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;">
<p style="font-size:13px;color:#6b7280;margin:0 0 8px;">MyRestoGest — administration</p>
<h1 style="font-size:20px;margin:0 0 16px;">${escapeHtml(subject)}</h1>
<p>${escapeHtml(hello)}</p>
<p>${escapeHtml(lead)}</p>
<table style="border-collapse:collapse;width:100%;margin:16px 0;font-size:14px;">
${rows.map(([k, v]) => `<tr><td style="padding:6px 8px;color:#6b7280;border-bottom:1px solid #f1f5f9;">${escapeHtml(k)}</td><td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;">${escapeHtml(v)}</td></tr>`).join('\n')}
</table>
<p><a href="${escapeHtml(link)}" style="display:inline-block;background:#1d4ed8;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;">Ouvrir « À valider »</a></p>
<p style="font-size:12px;color:#6b7280;margin-top:24px;">${escapeHtml(footer)}</p>
</div></body></html>`;
  return { to, subject, text, html };
}

/**
 * Envoi d'un e-mail d'administration par Resend (même règle pour la demande de paiement et le rappel du
 * matin) : en test (NODE_ENV=test) ou vers une adresse réservée, rien ne part ; un échec est journalisé
 * (admin.alert.not_sent) et n'interrompt jamais l'appelant.
 */
export async function deliverAdminMail(mail: PaymentRequestMail, kind: string): Promise<'sent' | 'skipped' | 'not_configured' | 'failed'> {
  if (process.env.NODE_ENV === 'test' || isReservedAddress(mail.to)) return 'skipped';
  const resendKey = process.env.RESEND_API_KEY?.trim();
  if (!resendKey) {
    console.warn(`[ADMIN] RESEND_API_KEY absente : e-mail « ${kind} » non envoyé.`);
    await writeAdminAuditSafe({ adminUserId: null, action: 'admin.alert.not_sent', success: false, details: { kind, reason: 'resend_not_configured' } });
    return 'not_configured';
  }
  const mailFrom = process.env.MAIL_FROM?.trim() || 'MyRestoGest <no-reply@myrestogest.com>';
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: mailFrom, to: [mail.to], subject: mail.subject, text: mail.text, html: mail.html }),
    });
    if (!res.ok) {
      console.error(`[ADMIN] Resend a refusé l’e-mail « ${kind} » (HTTP ${res.status}).`);
      await writeAdminAuditSafe({ adminUserId: null, action: 'admin.alert.not_sent', success: false, details: { kind, httpStatus: res.status } });
      return 'failed';
    }
    return 'sent';
  } catch (err) {
    console.error(`[ADMIN] Envoi de l’e-mail « ${kind} » impossible :`, (err as Error)?.message || err);
    await writeAdminAuditSafe({ adminUserId: null, action: 'admin.alert.not_sent', success: false, details: { kind, reason: 'network' } });
    return 'failed';
  }
}

export async function notifyPaymentRequest(companyId: string, tx: Record<string, any> | null | undefined): Promise<void> {
  if (!tx) return;
  try {
    if (await isMarkedTestAccount(adminPool, companyId)) return;
    const company = await adminPool.query(`SELECT name FROM public.companies WHERE id = $1`, [companyId]);
    const companyName = String(company.rows[0]?.name || 'Établissement');
    const admins = await adminPool.query(
      `SELECT email, full_name FROM public.admin_users WHERE is_active = TRUE AND role IN ('owner', 'accounting')`
    );
    for (const a of admins.rows as Array<{ email: string; full_name: string | null }>) {
      const mail = renderPaymentRequestMail(a.email, a.full_name, companyName, tx);
      paymentRequestOutbox.push(mail);
      if (paymentRequestOutbox.length > 200) paymentRequestOutbox.shift();
      // Sans clé Resend, inutile d'essayer les adresses suivantes (une seule ligne au journal, comme avant).
      if ((await deliverAdminMail(mail, 'payment_request')) === 'not_configured') return;
    }
  } catch (err) {
    console.error('[ADMIN] Préparation de l’e-mail « paiement à valider » impossible :', (err as Error)?.message || err);
  }
}

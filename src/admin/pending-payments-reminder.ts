import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { adminPool, ensureDatabaseReady } from '../db/pool.js';
import { formatMoneyText } from '../modules/shared/money.js';
import { PAYMENT_OVERDUE_HOURS, waitingInfo } from '../modules/admin/pilotage.service.js';
import { adminBaseUrl } from './config.js';
import { writeAdminAudit } from './audit.js';
import { MARKED_TEST_IDS_SQL } from './test-accounts.js';
import {
  COUNTRY_NAMES,
  METHOD_NAMES,
  deliverAdminMail,
  escapeHtml,
  formatDakar,
  type PaymentRequestMail,
} from './payment-request-mail.js';

/**
 * Lot 2 (suite), livraison 1 : rappel du matin tant qu'un paiement d'abonnement attend depuis plus de
 * 24 heures.
 *
 * - Déclenché chaque jour par la tâche Vercel (vercel.json, « crons ») : GET /api/cron/rappel-paiements,
 *   vers 8 h UTC, qui est l'heure de Dakar et de Conakry.
 * - Exige la clé CRON_SECRET (variable Vercel créée par le propriétaire du compte ; Vercel l'envoie dans
 *   l'en-tête « Authorization: Bearer … »). Sans clé configurée, ou avec une mauvaise clé : 401, rien n'est
 *   envoyé. La clé n'est jamais écrite dans un journal ni renvoyée.
 * - Un seul envoi par jour au plus, même si la tâche est lancée plusieurs fois : verrou de transaction puis
 *   ligne « admin.reminder.pending_payments » dans le journal administrateur (ajout seul), avec le jour.
 * - Destinataires : les administrateurs actifs qui valident les paiements (rôles owner et accounting), comme
 *   l'e-mail « Paiement à valider ». Le message ne contient ni secret, ni code, ni numéro du payeur.
 */
export const REMINDER_ACTION = 'admin.reminder.pending_payments';
/** Clé assez longue pour ne pas être devinée (la commande donnée au propriétaire en produit 64). */
export const CRON_SECRET_MIN_LENGTH = 32;
const LOCK_KEY = 'myrestogest:pending-payments-reminder';

export const pendingReminderOutbox: PaymentRequestMail[] = [];

function sha256(v: string): Buffer {
  return crypto.createHash('sha256').update(v, 'utf8').digest();
}

/** Vrai seulement si CRON_SECRET est configurée (assez longue) et que l'en-tête porte exactement cette clé. */
export function cronKeyMatches(authorization: unknown): boolean {
  const secret = process.env.CRON_SECRET?.trim() || '';
  if (secret.length < CRON_SECRET_MIN_LENGTH) return false;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return false;
  const given = authorization.slice('Bearer '.length).trim();
  if (!given) return false;
  // Comparaison à temps constant sur des empreintes de même longueur
  return crypto.timingSafeEqual(sha256(given), sha256(secret));
}

export interface OverduePayment {
  companyName: string;
  countryCode: string;
  amount: number;
  currency: string;
  paymentMethod: string;
  clientReference: string | null;
  createdAt: Date;
  waitingDays: number;
}

function daysText(n: number): string {
  return n <= 1 ? '1 jour' : `${n} jours`;
}

export function renderPendingReminderMail(to: string, fullName: string | null, items: OverduePayment[]): PaymentRequestMail {
  const n = items.length;
  const oldest = items.reduce((m, p) => Math.max(m, p.waitingDays), 1);
  const subject =
    n === 1
      ? `Rappel : 1 paiement attend votre validation depuis ${daysText(oldest)}`
      : `Rappel : ${n} paiements attendent votre validation (le plus ancien depuis ${daysText(oldest)})`;
  const hello = `Bonjour${fullName ? ` ${fullName}` : ''},`;
  const lead =
    n === 1
      ? 'Ce paiement d’abonnement attend depuis plus de 24 heures. Vérifiez la réception de l’argent sur Wave ou Orange Money, puis validez-le ou refusez-le.'
      : 'Ces paiements d’abonnement attendent depuis plus de 24 heures. Vérifiez la réception de l’argent sur Wave ou Orange Money, puis validez-les ou refusez-les.';
  const link = `${adminBaseUrl()}/#a-valider`;
  const footer =
    'Ce rappel est envoyé chaque matin tant qu’un paiement attend depuis plus de 24 heures. Il est envoyé automatiquement par MyRestoGest et ne contient aucun code ni mot de passe.';
  const lines = items.map((p) => {
    const country = COUNTRY_NAMES[p.countryCode] || p.countryCode;
    const method = METHOD_NAMES[p.paymentMethod] || p.paymentMethod || '—';
    return {
      title: `${p.companyName} (${country})`,
      rows: [
        ['Montant', formatMoneyText(p.amount, p.currency)],
        ['Moyen de paiement', method],
        ['Référence donnée par le client', p.clientReference || '—'],
        ['En attente depuis', daysText(p.waitingDays)],
        ['Demande', formatDakar(p.createdAt)],
      ] as Array<[string, string]>,
    };
  });
  const text = [
    hello,
    '',
    lead,
    '',
    ...lines.flatMap((l) => [`• ${l.title}`, ...l.rows.map(([k, v]) => `  ${k} : ${v}`), '']),
    'Ouvrir « À valider » :',
    link,
    '',
    footer,
  ].join('\n');
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family:Arial,Helvetica,sans-serif;color:#1f2937;background:#f8fafc;padding:24px;">
<div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;">
<p style="font-size:13px;color:#6b7280;margin:0 0 8px;">MyRestoGest — administration</p>
<h1 style="font-size:20px;margin:0 0 16px;color:#b91c1c;">${escapeHtml(subject)}</h1>
<p>${escapeHtml(hello)}</p>
<p>${escapeHtml(lead)}</p>
${lines
  .map(
    (l) => `<div style="border:2px solid #dc2626;border-radius:10px;padding:10px 12px;margin:12px 0;">
<p style="margin:0 0 6px;font-weight:bold;">${escapeHtml(l.title)}</p>
<table style="border-collapse:collapse;width:100%;font-size:14px;">
${l.rows.map(([k, v]) => `<tr><td style="padding:4px 6px;color:#6b7280;border-bottom:1px solid #f1f5f9;">${escapeHtml(k)}</td><td style="padding:4px 6px;border-bottom:1px solid #f1f5f9;">${escapeHtml(v)}</td></tr>`).join('\n')}
</table></div>`
  )
  .join('\n')}
<p><a href="${escapeHtml(link)}" style="display:inline-block;background:#dc2626;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;">Ouvrir « À valider »</a></p>
<p style="font-size:12px;color:#6b7280;margin-top:24px;">${escapeHtml(footer)}</p>
</div></body></html>`;
  return { to, subject, text, html };
}

export type ReminderResult =
  | { status: 'nothing_pending'; payments: 0; recipients: 0 }
  | { status: 'already_sent_today'; day: string; payments: number; recipients: 0 }
  | { status: 'no_recipient'; day: string; payments: number; recipients: 0 }
  | { status: 'sent'; day: string; payments: number; recipients: number };

/** Paiements en attente depuis strictement plus de 24 heures, les plus anciens d'abord (comptes marqués « test » exclus, livraison 3). */
async function loadOverduePayments(): Promise<OverduePayment[]> {
  const res = await adminPool.query(
    `SELECT tx.gross_amount, tx.currency, tx.payment_method, tx.manual_reference, tx.provider_transaction_id, tx.created_at,
            GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - tx.created_at))))::BIGINT AS waiting_seconds,
            c.name AS company_name, COALESCE(c.country_code, 'SN') AS country_code
     FROM public.saas_subscription_transactions tx
     JOIN public.companies c ON c.id = tx.company_id
     WHERE tx.status = 'pending'
       AND tx.created_at < NOW() - make_interval(hours => $1)
       AND tx.company_id NOT IN ${MARKED_TEST_IDS_SQL}
     ORDER BY tx.created_at ASC
     LIMIT 100`,
    [PAYMENT_OVERDUE_HOURS]
  );
  return res.rows.map((r: any) => ({
    companyName: String(r.company_name || 'Établissement'),
    countryCode: String(r.country_code || 'SN').toUpperCase(),
    amount: Number(r.gross_amount) || 0,
    currency: String(r.currency || 'XOF'),
    paymentMethod: String(r.payment_method || ''),
    clientReference: r.manual_reference || r.provider_transaction_id || null,
    createdAt: new Date(r.created_at),
    waitingDays: Math.max(1, waitingInfo(r.waiting_seconds).waitingDays),
  }));
}

/**
 * Prépare et envoie le rappel du jour. La décision « déjà envoyé aujourd'hui » et la ligne du journal sont
 * prises sous verrou, dans la même transaction : deux lancements simultanés ne peuvent pas envoyer deux fois.
 */
export async function runPendingPaymentsReminder(): Promise<ReminderResult> {
  const items = await loadOverduePayments();
  if (items.length === 0) return { status: 'nothing_pending', payments: 0, recipients: 0 };

  let day = '';
  let admins: Array<{ email: string; full_name: string | null }> = [];
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [LOCK_KEY]);
    day = String((await client.query(`SELECT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day`)).rows[0].day);
    const already = await client.query(
      `SELECT 1 FROM public.admin_audit_log WHERE action = $1 AND success = TRUE AND details->>'day' = $2 LIMIT 1`,
      [REMINDER_ACTION, day]
    );
    if (already.rows.length > 0) {
      await client.query('COMMIT');
      return { status: 'already_sent_today', day, payments: items.length, recipients: 0 };
    }
    admins = (
      await client.query(
        `SELECT email, full_name FROM public.admin_users WHERE is_active = TRUE AND role IN ('owner', 'accounting') ORDER BY created_at ASC`
      )
    ).rows;
    if (admins.length === 0) {
      await client.query('COMMIT');
      return { status: 'no_recipient', day, payments: items.length, recipients: 0 };
    }
    await writeAdminAudit(
      { adminUserId: null, action: REMINDER_ACTION, details: { day, payments: items.length, recipients: admins.length } },
      client
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  for (const a of admins) {
    const mail = renderPendingReminderMail(a.email, a.full_name, items);
    pendingReminderOutbox.push(mail);
    if (pendingReminderOutbox.length > 200) pendingReminderOutbox.shift();
    if ((await deliverAdminMail(mail, 'pending_payments_reminder')) === 'not_configured') break;
  }
  return { status: 'sent', day, payments: items.length, recipients: admins.length };
}

/** Gestionnaire de GET /api/cron/rappel-paiements (domaine principal ; la garde publique est déclarée dans app.ts). */
export async function pendingPaymentsCronHandler(req: Request, res: Response, next: (err?: unknown) => void): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (!cronKeyMatches(req.headers.authorization)) {
    if ((process.env.CRON_SECRET?.trim() || '').length < CRON_SECRET_MIN_LENGTH) {
      console.warn('[CRON] Rappel des paiements refusé : la clé CRON_SECRET n’est pas configurée (ou trop courte). Rien n’est envoyé.');
    }
    res.status(401).json({ success: false, error: { code: 'CRON_UNAUTHORIZED', message: 'Accès refusé.' } });
    return;
  }
  try {
    await ensureDatabaseReady();
    const result = await runPendingPaymentsReminder();
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
}

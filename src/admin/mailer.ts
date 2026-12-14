import fs from 'node:fs';
import path from 'node:path';
import { renderAdminAlert, type AdminAlertContext, type AdminAlertKind, type RenderedAdminMail } from './mail-render.js';
import { writeAdminAuditSafe } from './audit.js';

/**
 * Alertes de sécurité par e-mail (Resend, déjà configuré : RESEND_API_KEY, MAIL_FROM).
 * - En test (NODE_ENV=test) : aucun envoi réel, les e-mails vont dans adminMailOutbox.
 * - ADMIN_MAIL_DUMP_DIR (facultatif) : chaque e-mail est aussi rendu dans un fichier .html.
 * - Adresses réservées (.invalid, .example, .test) : jamais envoyées (préprod, tests).
 * Un échec d'envoi ne bloque jamais l'action ; il est journalisé.
 */
export type { AdminAlertKind, AdminAlertContext, RenderedAdminMail } from './mail-render.js';

export const adminMailOutbox: RenderedAdminMail[] = [];

function isReservedAddress(to: string): boolean {
  return /\.(invalid|example|test|localhost)$/i.test(to.split('@')[1] || '');
}

export async function sendAdminAlert(kind: AdminAlertKind, to: string | null | undefined, c: AdminAlertContext = {}): Promise<void> {
  if (!to) return;
  const mail = renderAdminAlert(kind, to, c);
  adminMailOutbox.push(mail);
  if (adminMailOutbox.length > 200) adminMailOutbox.shift();

  const dumpDir = process.env.ADMIN_MAIL_DUMP_DIR?.trim();
  if (dumpDir) {
    try {
      fs.mkdirSync(dumpDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.writeFileSync(path.join(dumpDir, `${stamp}-${kind}.html`), mail.html, 'utf8');
    } catch (err) {
      console.error('[ADMIN] Rendu de l’alerte dans un fichier impossible :', (err as Error)?.message || err);
    }
  }

  if (process.env.NODE_ENV === 'test' || isReservedAddress(to)) return;
  const resendKey = process.env.RESEND_API_KEY?.trim();
  if (!resendKey) {
    console.warn(`[ADMIN] RESEND_API_KEY absente : alerte « ${kind} » non envoyée.`);
    await writeAdminAuditSafe({ adminUserId: c.adminUserId || null, action: 'admin.alert.not_sent', success: false, details: { kind, reason: 'resend_not_configured' } });
    return;
  }
  const mailFrom = process.env.MAIL_FROM?.trim() || 'MyRestoGest <no-reply@myrestogest.com>';
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: mailFrom, to: [to], subject: mail.subject, text: mail.text, html: mail.html }),
    });
    if (!res.ok) {
      console.error(`[ADMIN] Resend a refusé l’alerte « ${kind} » (HTTP ${res.status}).`);
      await writeAdminAuditSafe({ adminUserId: c.adminUserId || null, action: 'admin.alert.not_sent', success: false, details: { kind, httpStatus: res.status } });
    }
  } catch (err) {
    console.error(`[ADMIN] Envoi de l’alerte « ${kind} » impossible :`, (err as Error)?.message || err);
    await writeAdminAuditSafe({ adminUserId: c.adminUserId || null, action: 'admin.alert.not_sent', success: false, details: { kind, reason: 'network' } });
  }
}

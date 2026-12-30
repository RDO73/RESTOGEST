import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { AdminTestSession, adminTestSession, freshCode } from './helpers/admin-session.js';

/**
 * Super-Admin lot 2 (suite), livraisons 3 et 4 (version 20261253).
 * - CT-AUTO : aucune marque automatique ; « Le Test » et « Démo Grill » sont des restaurants comme les autres.
 * - CT-MARQUE : c'est l'administrateur qui marque, avec une ligne au journal (qui, quand, quel restaurant).
 * - CT-CHIFFRES : Accueil, revenus et nombre de clients sans les comptes marqués ; liste Clients (badge, filtre).
 * - CT-PAIEMENT : un paiement d'un compte marqué reste « À valider » (badge) sans retard, sans e-mail de 8 h,
 *   sans e-mail de refus.
 * - CT-RESTAURANT : le restaurant marqué ne voit aucune différence.
 * - FC-CONTACT / FC-FICHE : fiche client sur une page, liens WhatsApp et appel au format international du pays.
 * Aucun e-mail réel : NODE_ENV=test, boîtes d'envoi en mémoire.
 */

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let pool: IDbPool;
let owner: AdminTestSession;
let rejectionOutbox: Array<{ to: string; subject: string; text: string; html: string }>;
let reminderOutbox: Array<{ to: string; subject: string; text: string; html: string }>;
let requestOutbox: Array<{ to: string; subject: string; text: string; html: string }>;
let runReminder: () => Promise<any>;
const PASSWORD = 'MotDePasse!2026';

async function api(urlPath: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'User-Agent': 'Livraisons34-Test/1.0' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body, text };
}

interface Resto { companyId: string; token: string; email: string; name: string }
let seq = 0;
async function register(name: string, country: 'SN' | 'GN', domain: string, fullName: string, whatsappPhone?: string): Promise<Resto> {
  seq += 1;
  const email = `proprietaire.${seq}.${Date.now()}@${domain}`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: { companyName: name, businessType: 'restaurant', currency: country === 'GN' ? 'GNF' : 'XOF', countryCode: country, email, password: PASSWORD, fullName, acceptTerms: true, ...(whatsappPhone ? { whatsappPhone } : {}) },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { companyId: reg.body.data.companyId, token: reg.body.data.token, email, name };
}

async function requestPayment(r: Resto, country: 'SN' | 'GN', ref: string) {
  const res = await api('/api/subscriptions/transactions', {
    method: 'POST',
    token: r.token,
    body: country === 'SN'
      ? { countryCode: 'SN', planCode: 'PRO', billingPeriod: 'monthly', paymentMethod: 'wave', providerCode: 'manual_wave_sn', payerPhone: '+221771234567', manualReference: ref }
      : { countryCode: 'GN', planCode: 'PRO', billingPeriod: 'monthly', paymentMethod: 'orange_money', payerPhone: '+224620112233', manualReference: ref },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.transaction.id as string;
}

let txSeq = 0;
async function insertConfirmed(companyId: string, amount: number, currency: string) {
  txSeq += 1;
  await pool.query(
    `INSERT INTO public.saas_subscription_transactions
       (transaction_ref, company_id, plan_code, billing_period, currency, subscription_price_snapshot, gross_amount,
        payment_method, manual_reference, status, created_at, confirmed_at)
     VALUES ($1, $2, 'PRO', 'monthly', $3, $4, $4, 'wave', $5, 'confirmed', NOW(), NOW())`,
    [`RG-CT-${Date.now()}-${txSeq}`, companyId, currency, amount, `CT-REF-${txSeq}`]
  );
}

async function withCode(url: string, body: unknown) {
  return owner.raw(url, { method: 'POST', body, confirm: await freshCode(pool, owner.admin) });
}
const rejectUrl = (id: string) => `/api/admin/finance/transactions/${id}/reject`;
const markUrl = (id: string) => `/api/admin/clients/${id}/test-mark`;
const totalClients = (d: any) => Object.values(d.clients as Record<string, number>).reduce((a, b) => a + b, 0);
const markRows = async (companyId: string) =>
  (await pool.query(
    `SELECT action, admin_user_id, company_id, target_id, created_at, details FROM public.admin_audit_log
     WHERE company_id = $1 AND action IN ('client.test_marked', 'client.test_unmarked') ORDER BY created_at ASC`,
    [companyId]
  )).rows;

const R: Record<string, Resto> = {};
const T: Record<string, string> = {};
let baseline: any;

beforeAll(async () => {
  process.env.DATABASE_TYPE = 'embedded';
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-livraisons34-'));
  process.env.PGLITE_DATA_DIR = tempDataDir;
  const [{ app }, { adminPool }, { applyMigrations }, review, reminder, requestMail] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
    import('../src/admin/payment-review.js'),
    import('../src/admin/pending-payments-reminder.js'),
    import('../src/admin/payment-request-mail.js'),
  ]);
  pool = adminPool;
  rejectionOutbox = review.rejectionOutbox;
  reminderOutbox = reminder.pendingReminderOutbox;
  requestOutbox = requestMail.paymentRequestOutbox;
  runReminder = reminder.runPendingPaymentsReminder;
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
      resolve();
    });
  });
  R.awa = await register('Chez Awa', 'SN', 'teranga.sn', 'Awa Ndiaye', '+221 77 123 45 67');
  R.baobab = await register('Le Baobab de Kaloum', 'GN', 'kaloum.gn', 'Mariama Camara', '622 12 34 56');
  R.leTest = await register('Le Test', 'SN', 'letest.sn', 'Ibrahima Fall', '+221 76 000 11 22');
  R.demoGrill = await register('Démo Grill', 'GN', 'demogrill.gn', 'Ousmane Bah', '+224 664 00 11 22');
  R.audit = await register('TEST AUDIT Dakar', 'SN', 'audit.sn', 'Compte Audit');
  R.wrongPhone = await register('Resto Numéro Étranger', 'SN', 'etranger.sn', 'Fatou Sow');
  await pool.query(`UPDATE public.companies SET whatsapp_phone = '+224 622 12 34 56' WHERE id = $1`, [R.wrongPhone.companyId]);
  await insertConfirmed(R.audit.companyId, 15000, 'XOF');
  await insertConfirmed(R.awa.companyId, 9000, 'XOF');
  await insertConfirmed(R.demoGrill.companyId, 250000, 'GNF');
  owner = await adminTestSession(baseUrl, pool, { autoConfirm: false });
}, 240_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
describe('CT-AUTO — aucune marque automatique, ni d’après le nom, ni d’après autre chose', () => {
  it('après les inscriptions, aucune marque n’existe : « Le Test », « Démo Grill » et « TEST AUDIT » sont comptés', async () => {
    const rows = await pool.query(`SELECT COUNT(*)::INT AS n FROM public.admin_audit_log WHERE action IN ('client.test_marked', 'client.test_unmarked')`);
    expect(rows.rows[0].n).toBe(0);
    const list = (await owner.api('/api/admin/clients')).body.data;
    const byName = new Map(list.items.map((c: any) => [c.name, c]));
    for (const name of ['Le Test', 'Démo Grill', 'TEST AUDIT Dakar', 'Chez Awa']) expect((byName.get(name) as any)?.isTest, name).toBe(false);
    baseline = (await owner.api('/api/admin/dashboard')).body.data;
    expect(totalClients(baseline)).toBe(6);
    expect(baseline.revenue.byCurrency.XOF.validated).toBe(24000);
    expect(baseline.revenue.byCurrency.GNF.validated).toBe(250000);
  });

  it('la proposition liste les comptes qui ressemblent à des tests, sans rien marquer', async () => {
    const r = await owner.api('/api/admin/clients/test-lookalikes');
    expect(r.status).toBe(200);
    const names = r.body.data.map((x: any) => x.name).sort();
    expect(names).toEqual(['Démo Grill', 'Le Test', 'TEST AUDIT Dakar'].sort());
    expect(r.body.data.find((x: any) => x.name === 'Le Test').why).toBe('le nom contient « test »');
    const rows = await pool.query(`SELECT COUNT(*)::INT AS n FROM public.admin_audit_log WHERE action = 'client.test_marked'`);
    expect(rows.rows[0].n).toBe(0);
  });

  it('« Le Test » (Sénégal) et « Démo Grill » (Guinée), non marqués, reçoivent bien l’e-mail de refus', async () => {
    T.leTest = await requestPayment(R.leTest, 'SN', 'WAVE-LETEST-1');
    T.demoGrill = await requestPayment(R.demoGrill, 'GN', 'OM-DEMOGRILL-1');
    rejectionOutbox.length = 0;
    for (const [id, r] of [[T.leTest, R.leTest], [T.demoGrill, R.demoGrill]] as const) {
      const res = await withCode(rejectUrl(id), { reasonCode: 'not_received' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data.restaurantNotice).toBe('skipped'); // préparé (NODE_ENV=test : jamais envoyé)
      expect(rejectionOutbox.at(-1)?.to).toBe(r.email);
    }
    expect(rejectionOutbox).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------
describe('CT-MARQUE — c’est l’administrateur qui marque, et le journal le note', () => {
  it('droits : la comptabilité et la lecture seule ne peuvent pas marquer ; mauvaises demandes refusées', async () => {
    for (const role of ['accounting', 'read_only']) {
      const s = await adminTestSession(baseUrl, pool, { role });
      expect((await s.api(markUrl(R.audit.companyId), { method: 'POST', body: { marked: true } })).status, role).toBe(403);
      expect((await s.api('/api/admin/clients/test-lookalikes')).status, role).toBe(403);
    }
    expect((await owner.api(markUrl(R.audit.companyId), { method: 'POST', body: {} })).status).toBe(400);
    expect((await owner.api(markUrl(R.audit.companyId), { method: 'POST', body: { marked: 'oui' } })).status).toBe(400);
    expect((await owner.api(markUrl(R.audit.companyId), { method: 'POST', body: { marked: true, name: 'x' } })).status).toBe(400);
    expect((await owner.api(markUrl('00000000-0000-4000-8000-00000000abcd'), { method: 'POST', body: { marked: true } })).status).toBe(404);
    const { DEMO_TENANT_ID } = await import('../src/db/demo-seed.js');
    expect((await owner.api(markUrl(DEMO_TENANT_ID), { method: 'POST', body: { marked: true } })).status).toBe(400);
    expect(await markRows(R.audit.companyId)).toHaveLength(0);
  });

  it('marquer « TEST AUDIT » : une ligne au journal (qui, quand, quel restaurant) ; marquer deux fois est refusé', async () => {
    const before = Date.now();
    const res = await owner.api(markUrl(R.audit.companyId), { method: 'POST', body: { marked: true } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({ companyId: R.audit.companyId, testAccount: true });
    const rows = await markRows(R.audit.companyId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'client.test_marked', admin_user_id: owner.admin.id, company_id: R.audit.companyId, target_id: R.audit.companyId });
    expect(new Date(rows[0].created_at).getTime()).toBeGreaterThanOrEqual(before - 5000);
    expect(rows[0].details).toMatchObject({ companyName: 'TEST AUDIT Dakar', before: { testAccount: false }, after: { testAccount: true } });
    const again = await owner.api(markUrl(R.audit.companyId), { method: 'POST', body: { marked: true } });
    expect(again.status).toBe(409);
    expect(await markRows(R.audit.companyId)).toHaveLength(1);
    // Journal administrateur (page Journal) : la ligne y est, avec le nom du restaurant
    const j = await owner.api('/api/admin/journal?limit=50&action=client.test');
    expect(j.status).toBe(200);
    const line = (j.body.data || []).find((x: any) => x.action === 'client.test_marked');
    expect(line?.company_name).toBe('TEST AUDIT Dakar');
  });
});

// ---------------------------------------------------------------------------------------------
describe('CT-CHIFFRES — Accueil, revenus, nombre de clients et liste Clients', () => {
  it('l’Accueil ne compte plus le compte marqué : clients, inscrits, revenus en FCFA', async () => {
    const d = (await owner.api('/api/admin/dashboard')).body.data;
    expect(totalClients(d)).toBe(totalClients(baseline) - 1);
    expect(d.signups.last7Days).toBe(baseline.signups.last7Days - 1);
    expect(d.byCountry.SN.clients).toBe(baseline.byCountry.SN.clients - 1);
    expect(d.byCountry.GN.clients).toBe(baseline.byCountry.GN.clients);
    expect(d.revenue.byCurrency.XOF.validated).toBe(baseline.revenue.byCurrency.XOF.validated - 15000);
    expect(d.revenue.byCurrency.XOF.validatedCount).toBe(baseline.revenue.byCurrency.XOF.validatedCount - 1);
    expect(d.revenue.byCurrency.GNF.validated).toBe(baseline.revenue.byCurrency.GNF.validated);
  });

  it('liste Clients : affiché par défaut avec isTest ; masqué avec le filtre ; la fiche montre la marque', async () => {
    const all = (await owner.api('/api/admin/clients')).body.data;
    const audit = all.items.find((c: any) => c.companyId === R.audit.companyId);
    expect(audit?.isTest).toBe(true);
    expect(all.items.filter((c: any) => c.isTest)).toHaveLength(1);
    const hidden = (await owner.api('/api/admin/clients?tests=hide')).body.data;
    expect(hidden.total).toBe(all.total - 1);
    expect(hidden.items.some((c: any) => c.companyId === R.audit.companyId)).toBe(false);
    expect((await owner.api('/api/admin/clients?tests=autre')).status).toBe(400);
    const sheet = (await owner.api(`/api/admin/clients/${R.audit.companyId}`)).body.data;
    expect(sheet.testMark).toMatchObject({ marked: true, changedBy: 'Admin Test' });
    expect(sheet.adminActions[0].action).toBe('client.test_marked');
    const look = (await owner.api('/api/admin/clients/test-lookalikes')).body.data.map((x: any) => x.name);
    expect(look).not.toContain('TEST AUDIT Dakar');
  });
});

// ---------------------------------------------------------------------------------------------
describe('CT-PAIEMENT — paiement d’un compte de test : « À valider », sans bandeau, sans e-mail', () => {
  it('le paiement reste dans la file avec isTest, jamais « en retard », même après 30 heures', async () => {
    T.audit = await requestPayment(R.audit, 'SN', 'WAVE-AUDIT-30H');
    T.awa = await requestPayment(R.awa, 'SN', 'WAVE-AWA-2H');
    await pool.query(`UPDATE public.saas_subscription_transactions SET created_at = NOW() - INTERVAL '30 hours' WHERE id = $1`, [T.audit]);
    await pool.query(`UPDATE public.saas_subscription_transactions SET created_at = NOW() - INTERVAL '2 hours' WHERE id = $1`, [T.awa]);
    const list = (await owner.api('/api/admin/payments/pending')).body.data;
    const a = list.find((p: any) => p.id === T.audit);
    expect(a).toMatchObject({ isTest: true, overdue: false, companyName: 'TEST AUDIT Dakar' });
    expect(a.waitingHours).toBeGreaterThanOrEqual(30);
    expect(list.find((p: any) => p.id === T.awa)).toMatchObject({ isTest: false, overdue: false });
    // Accueil : même file, aucun paiement en retard (le bandeau rouge et le compteur rouge ne s'affichent pas)
    const d = (await owner.api('/api/admin/dashboard')).body.data;
    expect(d.pendingPayments.some((p: any) => p.id === T.audit && p.isTest)).toBe(true);
    expect(d.pendingPayments.filter((p: any) => p.overdue)).toHaveLength(0);
  });

  it('e-mail de 8 h : rien pour le seul compte de test en retard ; un vrai restaurant en retard le déclenche seul', async () => {
    reminderOutbox.length = 0;
    expect((await runReminder()).status).toBe('nothing_pending');
    expect(reminderOutbox).toHaveLength(0);
    await pool.query(`UPDATE public.saas_subscription_transactions SET created_at = NOW() - INTERVAL '26 hours' WHERE id = $1`, [T.awa]);
    const sent = await runReminder();
    expect(sent).toMatchObject({ status: 'sent', payments: 1 });
    expect(reminderOutbox.length).toBeGreaterThan(0);
    expect(reminderOutbox[0].text).toContain('Chez Awa');
    expect(reminderOutbox[0].text).not.toContain('TEST AUDIT');
    // Le vrai paiement en retard est bien « en retard » à l'Accueil ; celui du compte de test ne l'est pas
    const list = (await owner.api('/api/admin/payments/pending')).body.data;
    expect(list.filter((p: any) => p.overdue).map((p: any) => p.id)).toEqual([T.awa]);
  });

  it('refus du paiement du compte marqué : enregistré, aucun e-mail de refus', async () => {
    rejectionOutbox.length = 0;
    const res = await withCode(rejectUrl(T.audit), { reasonCode: 'reference_not_found' });
    expect(res.status).toBe(200);
    expect(res.body.data.restaurantNotice).toBe('test_account');
    expect(res.body.data.status).toBe('failed');
    expect(rejectionOutbox).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
describe('CT-RESTAURANT — le restaurant marqué ne voit aucune différence', () => {
  const snapshot = async (r: Resto) => {
    const me = (await api('/api/auth/me', { token: r.token })).body;
    const current = (await api('/api/subscriptions/current', { token: r.token })).body;
    const sales = await api('/api/sales', { token: r.token });
    return JSON.stringify({ me, current, salesStatus: sales.status, sales: sales.body });
  };

  it('« Démo Grill » : mêmes réponses avant et après la marque (accès, abonnement, ventes), paiement toujours possible', async () => {
    const before = await snapshot(R.demoGrill);
    const res = await owner.api(markUrl(R.demoGrill.companyId), { method: 'POST', body: { marked: true } });
    expect(res.status).toBe(200);
    const after = await snapshot(R.demoGrill);
    expect(after).toBe(before);
    expect(after).not.toMatch(/test_?mark|testAccount|isTest/i);
    // Le restaurant marqué peut toujours envoyer un paiement (il ira dans « À valider » avec le badge)
    const id = await requestPayment(R.demoGrill, 'GN', 'OM-DEMOGRILL-2');
    const list = (await owner.api('/api/admin/payments/pending')).body.data;
    expect(list.find((p: any) => p.id === id)?.isTest).toBe(true);
  });

  it('retirer la marque : deuxième ligne au journal, le compte est de nouveau compté', async () => {
    const d1 = (await owner.api('/api/admin/dashboard')).body.data;
    const res = await owner.api(markUrl(R.demoGrill.companyId), { method: 'POST', body: { marked: false } });
    expect(res.status).toBe(200);
    expect((await owner.api(markUrl(R.demoGrill.companyId), { method: 'POST', body: { marked: false } })).status).toBe(409);
    const rows = await markRows(R.demoGrill.companyId);
    expect(rows.map((r: any) => r.action)).toEqual(['client.test_marked', 'client.test_unmarked']);
    const d2 = (await owner.api('/api/admin/dashboard')).body.data;
    expect(d2.byCountry.GN.clients).toBe(d1.byCountry.GN.clients + 1);
    expect(d2.revenue.byCurrency.GNF.validated).toBe(d1.revenue.byCurrency.GNF.validated + 250000);
  });

  it('aucun écran ni aucune route des restaurants ne lit la marque', () => {
    const root = path.resolve(__dirname, '../src');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/test-accounts|client\.test_marked|TEST_MARKED_ACTION|MARKED_TEST_IDS_SQL/.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.relative(root, full).replace(/\\/g, '/'));
      }
    };
    walk(root);
    // Seulement l'administration (serveur et écran d'administration) : rien côté restaurant
    expect(offenders.sort()).toEqual([
      'admin-ui/admin.js',
      'admin/payment-request-mail.ts',
      'admin/payment-review.ts',
      'admin/pending-payments-reminder.ts',
      'admin/test-accounts.ts',
      'modules/admin/pilotage.router.ts',
      'modules/admin/pilotage.service.ts',
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
describe('FC-CONTACT — WhatsApp et appel au format international du pays du restaurant', () => {
  it('règle : +221 au Sénégal, +224 en Guinée, message déjà écrit avec le prénom ; sans numéro ou numéro d’un autre pays : aucun lien', async () => {
    const { ownerContact } = await import('../src/modules/admin/pilotage.service.js');
    const sn = ownerContact('+221 77 123 45 67', 'SN', 'Awa Ndiaye');
    expect(sn).toMatchObject({ status: 'ok', phone: '+221 77 123 45 67', telUrl: 'tel:+221771234567', message: "Bonjour Awa, c'est l'équipe MyRestoGest." });
    expect(sn.whatsappUrl).toBe(`https://wa.me/221771234567?text=${encodeURIComponent("Bonjour Awa, c'est l'équipe MyRestoGest.")}`);
    const gn = ownerContact('622123456', 'GN', 'Mariama Camara');
    expect(gn).toMatchObject({ status: 'ok', phone: '+224 622 12 34 56', telUrl: 'tel:+224622123456' });
    expect(gn.whatsappUrl).toMatch(/^https:\/\/wa\.me\/224622123456\?text=Bonjour%20Mariama%2C%20/);
    expect(ownerContact('00221771234567', 'SN', 'Awa').telUrl).toBe('tel:+221771234567');
    expect(ownerContact('', 'SN', 'Awa')).toMatchObject({ status: 'missing', whatsappUrl: null, telUrl: null });
    expect(ownerContact(null, 'GN', null)).toMatchObject({ status: 'missing', message: "Bonjour, c'est l'équipe MyRestoGest." });
    expect(ownerContact('+224 622 12 34 56', 'SN', 'Fatou')).toMatchObject({ status: 'invalid', whatsappUrl: null, telUrl: null });
  });

  it('fiches : Chez Awa (+221), Le Baobab de Kaloum (+224), sans numéro, numéro d’un autre pays', async () => {
    const sheet = async (r: Resto) => (await owner.api(`/api/admin/clients/${r.companyId}`)).body.data;
    const awa = await sheet(R.awa);
    expect(awa.owner.contact).toMatchObject({ status: 'ok', phone: '+221 77 123 45 67', telUrl: 'tel:+221771234567' });
    expect(awa.owner.contact.whatsappUrl).toContain('https://wa.me/221771234567?text=Bonjour%20Awa');
    const baobab = await sheet(R.baobab);
    expect(baobab.owner.contact).toMatchObject({ status: 'ok', phone: '+224 622 12 34 56', telUrl: 'tel:+224622123456' });
    expect(baobab.owner.contact.whatsappUrl).toContain('https://wa.me/224622123456?text=Bonjour%20Mariama');
    expect((await sheet(R.audit)).owner.contact).toMatchObject({ status: 'missing', phone: null, whatsappUrl: null, telUrl: null });
    expect((await sheet(R.wrongPhone)).owner.contact).toMatchObject({ status: 'invalid', whatsappUrl: null, telUrl: null });
  });
});

describe('FC-FICHE — tout sur une page', () => {
  it('propriétaire, restaurant, abonnement, paiements (date, montant, moyen, référence, statut, motif), quotas, notes, marque', async () => {
    const d = (await owner.api(`/api/admin/clients/${R.leTest.companyId}`)).body.data;
    expect(d.owner).toMatchObject({ name: 'Ibrahima Fall', email: R.leTest.email });
    expect(d.establishment).toMatchObject({ name: 'Le Test', countryCode: 'SN', currency: 'XOF' });
    expect(d.establishment.createdAt).toBeTruthy();
    expect(d.subscription).toHaveProperty('planCode');
    expect(d.subscription).toHaveProperty('endsAt');
    expect(typeof d.subscription.daysLeft).toBe('number');
    const refused = d.payments.find((p: any) => p.status === 'failed');
    expect(refused).toMatchObject({ paymentMethod: 'wave', clientReference: 'WAVE-LETEST-1', failureReason: 'Paiement non reçu', currency: 'XOF' });
    expect(refused.amount).toBeGreaterThan(0);
    expect(refused.createdAt).toBeTruthy();
    for (const k of ['users', 'tables', 'products', 'sites']) {
      expect(d.usage[k], k).toHaveProperty('used');
      expect(d.usage[k], k).toHaveProperty('max');
    }
    expect(d.notes).toMatchObject({ items: [], hiddenCount: 0 });
    expect(d.testMark).toMatchObject({ marked: false });
    const gn = (await owner.api(`/api/admin/clients/${R.demoGrill.companyId}`)).body.data;
    expect(gn.establishment).toMatchObject({ countryCode: 'GN', currency: 'GNF' });
    expect(gn.payments.every((p: any) => p.currency === 'GNF')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Placé à la fin : « TEST AUDIT » est toujours marqué ; « Démo Grill » a retrouvé son état non marqué.
describe('CT-DEMANDE — e-mail « paiement à valider » : coupé pour le compte marqué, gardé pour les autres', () => {
  it('« TEST AUDIT » marqué : aucun e-mail, paiement visible dans « À valider » avec le badge ; « Le Test » et « Démo Grill » non marqués : e-mail envoyé', async () => {
    requestOutbox.length = 0;
    const tAudit = await requestPayment(R.audit, 'SN', 'WAVE-AUDIT-DEM-1');
    expect(requestOutbox).toHaveLength(0);
    const list = (await owner.api('/api/admin/payments/pending')).body.data;
    expect(list.find((p: any) => p.id === tAudit)).toMatchObject({ isTest: true, companyName: 'TEST AUDIT Dakar' });

    const tLeTest = await requestPayment(R.leTest, 'SN', 'WAVE-LETEST-DEM-2');
    const tDemoGrill = await requestPayment(R.demoGrill, 'GN', 'OM-DEMOGRILL-DEM-3');
    // Un e-mail par administrateur qui valide les paiements (propriétaire et comptabilité)
    expect([...new Set(requestOutbox.map((m) => m.subject))]).toEqual(['Paiement à valider : Le Test', 'Paiement à valider : Démo Grill']);
    expect(requestOutbox.some((m) => m.to === owner.admin.email)).toBe(true);
    expect(requestOutbox.some((m) => /TEST AUDIT/.test(m.subject + m.text))).toBe(false);

    const pending = (await owner.api('/api/admin/payments/pending')).body.data;
    expect(pending.find((p: any) => p.id === tLeTest)?.isTest).toBe(false);
    expect(pending.find((p: any) => p.id === tDemoGrill)?.isTest).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('FC-LISTE — liste Clients : numéro au même format international que la fiche', () => {
  it('« Le Baobab de Kaloum » : « +224 622 12 34 56 » dans la liste ; Chez Awa en +221 ; le numéro enregistré ne change pas', async () => {
    const stored = async (id: string) =>
      (await pool.query(`SELECT whatsapp_phone FROM public.companies WHERE id = $1`, [id])).rows[0].whatsapp_phone;
    const beforeBaobab = await stored(R.baobab.companyId);
    const beforeAwa = await stored(R.awa.companyId);
    const items = (await owner.api('/api/admin/clients?tests=show')).body.data.items;
    const baobab = items.find((c: any) => c.companyId === R.baobab.companyId);
    const awa = items.find((c: any) => c.companyId === R.awa.companyId);
    const sheet = (await owner.api(`/api/admin/clients/${R.baobab.companyId}`)).body.data;
    expect(baobab.phone).toBe('+224 622 12 34 56');
    expect(baobab.phone).toBe(sheet.owner.contact.phone);
    expect(awa.phone).toBe('+221 77 123 45 67');
    // Un numéro qui ne suit pas la règle du pays reste affiché tel qu'il est enregistré
    const wrong = items.find((c: any) => c.companyId === R.wrongPhone.companyId);
    expect(wrong.phone).toBe('+224 622 12 34 56');
    // Affichage seulement : la base garde le numéro tel qu'il a été saisi
    expect(await stored(R.baobab.companyId)).toBe(beforeBaobab);
    expect(await stored(R.awa.companyId)).toBe(beforeAwa);
    const { displayPhone } = await import('../src/modules/admin/pilotage.service.js');
    expect(displayPhone('622123456', 'GN')).toBe('+224 622 12 34 56');
    expect(displayPhone('771234567', 'SN')).toBe('+221 77 123 45 67');
    expect(displayPhone(null, 'GN')).toBeNull();
  });
});

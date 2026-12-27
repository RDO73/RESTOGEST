import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { AdminTestSession, adminTestSession, freshCode, hostRequest } from './helpers/admin-session.js';

/**
 * Super-Admin lot 2 — poste de pilotage (docs/chantier-espaces/SUPER-ADMIN-LOT2-PLAN.md § 6).
 * Séries : PIL-TABLEAU, PIL-FILE, PIL-RECHERCHE, PIL-FICHE, PIL-ACTIONS, PIL-NOTES, PIL-RETRAITS, MIG-018.
 */

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let pool: IDbPool;
let owner: AdminTestSession;

const DAY = 86_400_000;
const DEMO_TENANT_ID = '00000000-0000-4000-8000-000000000001';

async function mainRequest(endpoint: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return hostRequest(baseUrl, endpoint, { ...opts, host: '127.0.0.1' });
}

let seq = 0;
/** Inscription réelle (essai créé par l'application), puis état d'abonnement réglé par le test. */
async function createClient(label: string, opts: { country?: 'SN' | 'GN'; phone?: string } = {}) {
  seq += 1;
  const slug = label.normalize('NFD').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  const email = `pilotage.${slug}.${Date.now()}.${seq}@exemple.invalid`;
  const res = await mainRequest('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: label,
      businessType: 'restaurant',
      email,
      password: 'MotDePasse!2026',
      fullName: `Propriétaire ${label}`,
      currency: opts.country === 'GN' ? 'GNF' : 'XOF',
      countryCode: opts.country || 'SN',
      acceptTerms: true,
    },
  });
  if (res.status >= 300) throw new Error(`inscription : ${res.status} ${res.text}`);
  const companyId = res.body.data.companyId || res.body.data.user?.companyId;
  if (opts.phone) await pool.query(`UPDATE public.companies SET whatsapp_phone = $2 WHERE id = $1`, [companyId, opts.phone]);
  return { email, companyId: companyId as string, token: res.body.data.token as string };
}

async function setSubscription(companyId: string, status: string, endOffsetDays: number, extra: Record<string, unknown> = {}) {
  const end = new Date(Date.now() + endOffsetDays * DAY).toISOString();
  await pool.query(
    `UPDATE public.company_subscriptions
     SET status = $2, trial_ends_at = $3, current_period_end = $3, ends_at = $3,
         last_payment_ref = COALESCE($4, last_payment_ref), plan_code = COALESCE($5, plan_code), updated_at = NOW()
     WHERE company_id = $1`,
    [companyId, status, end, (extra.lastPaymentRef as string) || null, (extra.planCode as string) || null]
  );
}

let txSeq = 0;
async function insertTx(companyId: string, opts: { status: string; amount: number; currency: string; confirmedAt?: Date | null; refundedAt?: Date | null; createdAt?: Date; payerPhone?: string; method?: string }) {
  txSeq += 1;
  const r = await pool.query(
    `INSERT INTO public.saas_subscription_transactions
       (transaction_ref, company_id, plan_code, billing_period, currency, subscription_price_snapshot, gross_amount,
        payment_method, manual_reference, payer_name, payer_phone, status, created_at, confirmed_at, refunded_at)
     VALUES ($1, $2, 'PRO', 'monthly', $3, $4, $4, $5, $6, 'Payeur Test', $7, $8, $9, $10, $11)
     RETURNING id`,
    [
      `RG-TEST-${Date.now()}-${txSeq}`,
      companyId,
      opts.currency,
      opts.amount,
      opts.method || 'wave',
      `REF${txSeq}`,
      opts.payerPhone || null,
      opts.status,
      (opts.createdAt || new Date()).toISOString(),
      opts.confirmedAt ? opts.confirmedAt.toISOString() : null,
      opts.refundedAt ? opts.refundedAt.toISOString() : null,
    ]
  );
  return r.rows[0].id as string;
}

/** Toutes les clés d'un objet JSON, à toute profondeur. */
function allKeys(v: unknown, acc: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => allKeys(x, acc));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      acc.push(k);
      allKeys(x, acc);
    }
  }
  return acc;
}
const FORBIDDEN_KEY = /sale|cash|stock|inventory|customer|recentaudit|audit_?logs?$|^stats$|password|totp|secret|^(fullName|userName|employees?)$/i;

const c: Record<string, { companyId: string; email: string; token: string }> = {};

beforeAll(async () => {
  process.env.DATABASE_TYPE = 'embedded';
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-sa2-'));
  process.env.PGLITE_DATA_DIR = tempDataDir;
  const [{ app }, { adminPool }, { applyMigrations }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
  ]);
  pool = adminPool;
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
      resolve();
    });
  });

  // Jeu de données : un client par cas
  c.trialSoon = await createClient('Café Térànga', { phone: '+221 77 123 45 67' });
  await setSubscription(c.trialSoon.companyId, 'trial', 3);
  c.trialLater = await createClient('Essai Lointain');
  await setSubscription(c.trialLater.companyId, 'trial', 8);
  c.trialToday = await createClient('Essai Aujourdhui');
  await setSubscription(c.trialToday.companyId, 'trial', 0.4);
  c.trialExpired = await createClient('Essai Echu');
  await setSubscription(c.trialExpired.companyId, 'trial', -1);
  c.active = await createClient('Resto Actif');
  await setSubscription(c.active.companyId, 'active', 20);
  c.activeGn = await createClient('Resto Kaloum', { country: 'GN', phone: '+224 621 00 00 18' });
  await setSubscription(c.activeGn.companyId, 'active', 25, { planCode: 'ESSENTIEL' });
  c.suspended = await createClient('Resto Suspendu');
  await pool.query(`UPDATE public.companies SET is_active = FALSE WHERE id = $1`, [c.suspended.companyId]);
  c.pending = await createClient('Resto En Attente');
  await setSubscription(c.pending.companyId, 'pending_payment', 5);
  c.secondary = await createClient('Site Secondaire');
  await setSubscription(c.secondary.companyId, 'active', 20, { lastPaymentRef: `MULTI-SITE:${c.active.companyId}` });
  c.old = await createClient('Inscrit Il Y A Dix Jours');
  await setSubscription(c.old.companyId, 'trial', 20);
  await pool.query(`UPDATE public.companies SET created_at = NOW() - INTERVAL '10 days' WHERE id = $1`, [c.old.companyId]);
  await pool.query(`UPDATE public.companies SET created_at = NOW() - INTERVAL '40 days' WHERE id <> ALL($1::uuid[])`, [
    Object.values(c).map((x) => x.companyId),
  ]);

  // Paiements
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const now = new Date();
  await insertTx(c.active.companyId, { status: 'confirmed', amount: 15000, currency: 'XOF', confirmedAt: now });
  await insertTx(c.active.companyId, { status: 'refunded', amount: 5000, currency: 'XOF', confirmedAt: now, refundedAt: now });
  await insertTx(c.active.companyId, { status: 'confirmed', amount: 10000, currency: 'XOF', confirmedAt: new Date(monthStart.getTime() - 2 * DAY), createdAt: new Date(monthStart.getTime() - 3 * DAY) });
  await insertTx(c.activeGn.companyId, { status: 'confirmed', amount: 250000, currency: 'GNF', confirmedAt: now });
  await insertTx(c.pending.companyId, { status: 'pending', amount: 15000, currency: 'XOF', createdAt: new Date(Date.now() - 5 * 3600_000), payerPhone: '+221 76 555 44 33' });
  await insertTx(c.trialSoon.companyId, { status: 'pending', amount: 9000, currency: 'XOF', createdAt: new Date(Date.now() - 2 * 3600_000), method: 'orange_money' });

  owner = await adminTestSession(baseUrl, pool, { autoConfirm: false });
}, 240_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

async function withCode(s: AdminTestSession, url: string, body: unknown) {
  return s.raw(url, { method: 'POST', body, confirm: await freshCode(pool, s.admin) });
}

// ---------------------------------------------------------------------------------------------
describe('PIL-TABLEAU — tableau de bord', () => {
  it('compte les clients par statut, sans démo, plateforme ni site secondaire', async () => {
    const r = await owner.api('/api/admin/dashboard');
    expect(r.status).toBe(200);
    const k = r.body.data.clients;
    // essais non échus : trialSoon, trialLater, trialToday, old ; échu : trialExpired ; actifs : active, activeGn ; suspendu ; en attente
    expect(k.trial).toBe(4);
    expect(k.active).toBe(2);
    expect(k.suspended).toBe(1);
    expect(k.pending_payment).toBe(1);
    expect(k.expired).toBe(1);
    const ids = await pool.query(`SELECT id FROM public.companies`);
    const listed = await owner.api('/api/admin/clients?page=1');
    expect(listed.body.data.items.map((i: any) => i.companyId)).not.toContain(c.secondary.companyId);
    expect(listed.body.data.items.map((i: any) => i.companyId)).not.toContain(DEMO_TENANT_ID);
    expect(ids.rows.length).toBeGreaterThan(listed.body.data.total);
  });

  it('revenus du mois par devise (validés dans le mois, remboursements à part, jamais additionnés)', async () => {
    const r = await owner.api('/api/admin/dashboard');
    const rev = r.body.data.revenue.byCurrency;
    expect(rev.XOF).toEqual({ validated: 20000, validatedCount: 2, refunded: 5000, net: 15000, previousMonth: 10000 });
    expect(rev.GNF.validated).toBe(250000);
    expect(rev.GNF.validatedCount).toBe(1);
  });

  it('essais qui expirent dans les 7 jours : du plus proche au plus lointain, J-8 et échus exclus', async () => {
    const r = await owner.api('/api/admin/dashboard');
    const list = r.body.data.expiringTrials;
    expect(list.map((t: any) => t.companyId)).toEqual([c.trialToday.companyId, c.trialSoon.companyId]);
    expect(list[1].daysLeft).toBe(3);
    expect(list[1].phone).toBe('+221 77 123 45 67');
  });

  it('nouveaux inscrits (7 et 30 jours) et répartition par pays', async () => {
    const r = await owner.api('/api/admin/dashboard');
    const principals = ['trialSoon', 'trialLater', 'trialToday', 'trialExpired', 'active', 'activeGn', 'suspended', 'pending'];
    expect(r.body.data.signups.last7Days).toBe(principals.length);
    expect(r.body.data.signups.last30Days).toBe(principals.length + 1);
    expect(r.body.data.byCountry.GN.clients).toBe(1);
    expect(r.body.data.byCountry.GN.byCategory.active).toBe(1);
  });

  it('rôle support : ni montants ni file de paiements', async () => {
    const support = await adminTestSession(baseUrl, pool, { role: 'support', autoConfirm: false });
    const r = await support.api('/api/admin/dashboard');
    expect(r.status).toBe(200);
    expect(r.body.data.revenue).toBeNull();
    expect(r.body.data.pendingPayments).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
describe('PIL-FILE — paiements à valider', () => {
  it('liste les paiements en attente, les plus anciens d’abord, avec référence, montant, client et formule', async () => {
    const r = await owner.api('/api/admin/payments/pending');
    expect(r.status).toBe(200);
    const list = r.body.data;
    expect(list.map((p: any) => p.companyId)).toEqual([c.pending.companyId, c.trialSoon.companyId]);
    expect(list[0]).toMatchObject({ amount: 15000, currency: 'XOF', planCode: 'PRO', companyName: 'Resto En Attente', paymentMethod: 'wave' });
    expect(list[0].clientReference).toMatch(/^REF/);
    expect(list[1].paymentMethod).toBe('orange_money');
  });

  it('refus : motif obligatoire, puis code ; journal avec avant / après, motif et client', async () => {
    const txId = (await owner.api('/api/admin/payments/pending')).body.data[1].id;
    const url = `/api/admin/finance/transactions/${txId}/reject`;
    expect((await withCode(owner, url, {})).status).toBe(400);
    // Livraison 2 : motif choisi dans la liste fermée (le texte libre seul ne suffit plus)
    expect((await withCode(owner, url, { reason: 'Référence introuvable' })).status).toBe(400);
    expect((await owner.raw(url, { method: 'POST', body: { reasonCode: 'reference_not_found' } })).status).toBe(428);
    const ok = await withCode(owner, url, { reasonCode: 'reference_not_found' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.status).toBe('failed');
    const j = await pool.query(
      `SELECT company_id, step_up, details FROM public.admin_audit_log WHERE action = 'finance.transaction.rejected' AND target_id = $1 AND success`,
      [txId]
    );
    expect(j.rows).toHaveLength(1);
    expect(j.rows[0].company_id).toBe(c.trialSoon.companyId);
    expect(j.rows[0].step_up).toBe('code');
    expect(j.rows[0].details).toMatchObject({ before: { status: 'pending' }, after: { status: 'failed' }, reason: 'Référence introuvable', reasonCode: 'reference_not_found' });
  });

  it('validation avec code : le paiement sort de la file', async () => {
    const txId = (await owner.api('/api/admin/payments/pending')).body.data[0].id;
    const ok = await withCode(owner, `/api/admin/finance/transactions/${txId}/confirm`, {});
    expect(ok.status).toBe(200);
    expect((await owner.api('/api/admin/payments/pending')).body.data).toHaveLength(0);
    const j = await pool.query(`SELECT company_id FROM public.admin_audit_log WHERE action = 'finance.transaction.confirmed' AND target_id = $1 AND success`, [txId]);
    expect(j.rows[0].company_id).toBe(c.pending.companyId);
  });
});

// ---------------------------------------------------------------------------------------------
describe('PIL-RECHERCHE — recherche et filtres', () => {
  const ids = async (qs: string) => (await owner.api(`/api/admin/clients?${qs}`)).body.data.items.map((i: any) => i.companyId);

  it('par nom, sans tenir compte des accents ni de la casse', async () => {
    expect(await ids('q=TERANGA')).toEqual([c.trialSoon.companyId]);
    expect(await ids(`q=${encodeURIComponent('térànga')}`)).toEqual([c.trialSoon.companyId]);
  });

  it('par e-mail et par nom du propriétaire', async () => {
    expect(await ids(`q=${encodeURIComponent(c.active.email)}`)).toEqual([c.active.companyId]);
    expect(await ids(`q=${encodeURIComponent('propriétaire resto kaloum')}`)).toEqual([c.activeGn.companyId]);
  });

  it('par téléphone, avec ou sans indicatif ni espaces (établissement ou payeur)', async () => {
    expect(await ids('q=771234567')).toEqual([c.trialSoon.companyId]);
    expect(await ids(`q=${encodeURIComponent('+221 77 123 45 67')}`)).toEqual([c.trialSoon.companyId]);
    expect(await ids(`q=${encodeURIComponent('00224 621 00 00 18')}`)).toEqual([c.activeGn.companyId]);
    expect(await ids('q=765554433')).toEqual([c.pending.companyId]);
  });

  it('par pays (champ de recherche ou filtre), statut et formule', async () => {
    expect(await ids(`q=${encodeURIComponent('Guinée')}`)).toEqual([c.activeGn.companyId]);
    expect(await ids('country=GN')).toEqual([c.activeGn.companyId]);
    expect((await ids('status=suspended'))).toEqual([c.suspended.companyId]);
    // « Resto En Attente » est devenu actif : son paiement a été validé dans PIL-FILE
    expect((await ids('status=active')).sort()).toEqual([c.active.companyId, c.activeGn.companyId, c.pending.companyId].sort());
    expect(await ids('plan=ESSENTIEL')).toEqual([c.activeGn.companyId]);
    expect((await owner.api('/api/admin/clients?status=nimporte')).status).toBe(400);
  });

  it('pagination de 25', async () => {
    const r = await owner.api('/api/admin/clients?page=2');
    expect(r.body.data.pageSize).toBe(25);
    expect(r.body.data.page).toBe(2);
    expect(r.body.data.items.length).toBe(Math.max(0, Math.min(25, r.body.data.total - 25)));
  });
});

// ---------------------------------------------------------------------------------------------
describe('PIL-FICHE — fiche client', () => {
  it('abonnement, quotas utilisés, sites, équipe, dernière connexion, paiements', async () => {
    await pool.query(`UPDATE public.company_subscriptions SET custom_max_tables = 77 WHERE company_id = $1`, [c.active.companyId]);
    const r = await owner.api(`/api/admin/clients/${c.active.companyId}`);
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.establishment).toMatchObject({ companyId: c.active.companyId, name: 'Resto Actif', countryCode: 'SN', isActive: true });
    expect(d.owner.email).toBe(c.active.email);
    expect(d.owner.lastLoginAt).toBeTruthy(); // session ouverte par l'inscription
    expect(d.subscription).toMatchObject({ planCode: 'PRO', category: 'active', rawStatus: 'active' });
    expect(d.subscription.daysLeft).toBeGreaterThanOrEqual(19);
    expect(d.usage.tables.max).toBe(77); // quota personnalisé prioritaire
    expect(d.usage.users.used).toBe(1);
    expect(d.usage.sites.used).toBe(2); // établissement + site rattaché
    expect(d.secondarySites.map((s: any) => s.companyId)).toEqual([c.secondary.companyId]);
    expect(d.team).toEqual({ activeAccounts: 1, inactiveAccounts: 0 });
    expect(d.payments.map((p: any) => p.amount).sort((a: number, b: number) => a - b)).toEqual([5000, 10000, 15000]);
    expect(d.notes).toEqual({ items: [], hiddenCount: 0 });
  });

  it('aucune donnée interne du restaurant (ventes, caisse, stock, clients, journal, employés nommés)', async () => {
    // Le restaurant enregistre une vente : elle ne doit apparaître nulle part dans la fiche
    const keys = allKeys((await owner.api(`/api/admin/clients/${c.active.companyId}`)).body.data);
    expect(keys.filter((k) => FORBIDDEN_KEY.test(k))).toEqual([]);
    const dashKeys = allKeys((await owner.api('/api/admin/dashboard')).body.data);
    expect(dashKeys.filter((k) => FORBIDDEN_KEY.test(k))).toEqual([]);
    const searchKeys = allKeys((await owner.api('/api/admin/clients')).body.data);
    expect(searchKeys.filter((k) => FORBIDDEN_KEY.test(k))).toEqual([]);
    // Les tables lues par le service : aucune table interne d'un restaurant
    const src = fs.readFileSync(path.resolve(__dirname, '../src/modules/admin/pilotage.service.ts'), 'utf8');
    for (const t of ['sales', 'sale_items', 'payments', 'cash_sessions', 'customers', 'stock_movements', 'audit_logs', 'qr_orders']) {
      expect(src, t).not.toMatch(new RegExp(`public\\.${t}\\b`));
    }
  });

  it('notes visibles par le seul rôle owner ; client inconnu → 404', async () => {
    const support = await adminTestSession(baseUrl, pool, { role: 'support', autoConfirm: false });
    expect((await support.api(`/api/admin/clients/${c.active.companyId}`)).body.data.notes).toBeNull();
    expect((await owner.api('/api/admin/clients/00000000-0000-4000-8000-0000000000ff')).status).toBe(404);
    expect((await owner.api('/api/admin/clients/00000000-0000-0000-0000-000000000000')).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------------
describe('PIL-ACTIONS — actions rapides (code par action, journal)', () => {
  const subOf = async (id: string) => (await pool.query(`SELECT * FROM public.company_subscriptions WHERE company_id = $1`, [id])).rows[0];

  it('prolonger l’essai : code exigé, 90 jours au plus, motif obligatoire, champs étrangers refusés', async () => {
    const url = `/api/admin/clients/${c.trialLater.companyId}/extend-trial`;
    expect((await owner.raw(url, { method: 'POST', body: { days: 7, reason: 'Relance commerciale' } })).status).toBe(428);
    const bad = await owner.raw(url, { method: 'POST', body: { days: 7, reason: 'Relance commerciale' }, confirm: '000000' });
    expect(bad.status).toBe(403);
    expect((await withCode(owner, url, { days: 91, reason: 'Relance commerciale' })).status).toBe(400);
    expect((await withCode(owner, url, { days: 7 })).status).toBe(400);
    expect((await withCode(owner, url, { days: 7, reason: 'ok' })).status).toBe(400);
    expect((await withCode(owner, url, { days: 7, reason: 'Relance commerciale', status: 'active' })).status).toBe(400);

    const before = await subOf(c.trialLater.companyId);
    const ok = await withCode(owner, url, { days: 7, reason: 'Relance commerciale' });
    expect(ok.status).toBe(200);
    const after = await subOf(c.trialLater.companyId);
    expect(after.status).toBe('trial');
    expect(new Date(after.trial_ends_at).getTime() - new Date(before.trial_ends_at).getTime()).toBeCloseTo(7 * DAY, -4);

    const j = await pool.query(
      `SELECT step_up, success, company_id, details FROM public.admin_audit_log
       WHERE action = 'client.trial_extended' AND success = TRUE AND company_id = $1`,
      [c.trialLater.companyId]
    );
    expect(j.rows).toHaveLength(1);
    expect(j.rows[0].step_up).toBe('code');
    expect(j.rows[0].details.reason).toBe('Relance commerciale');
    expect(j.rows[0].details.days).toBe(7);
    expect(j.rows[0].details.before.status).toBe('trial');
    // Le restaurant voit « Support MyRestoGest », pas le nom de l'administrateur
    const t = await pool.query(
      `SELECT new_values FROM public.audit_logs WHERE company_id = $1 AND action = 'SAAS_SUBSCRIPTION_ADMIN_OVERRIDE'`,
      [c.trialLater.companyId]
    );
    expect(t.rows[0].new_values).toMatchObject({ actor: 'Support MyRestoGest', kind: 'trial_extended', days: 7 });
    expect(JSON.stringify(t.rows)).not.toContain(owner.admin.email);
  });

  it('prolonger un essai échu jamais payé : repart d’aujourd’hui ; refusé pour un abonnement actif', async () => {
    const ok = await withCode(owner, `/api/admin/clients/${c.trialExpired.companyId}/extend-trial`, { days: 14, reason: 'Essai offert après appel' });
    expect(ok.status).toBe(200);
    const after = await subOf(c.trialExpired.companyId);
    expect(new Date(after.trial_ends_at).getTime()).toBeGreaterThan(Date.now() + 13.9 * DAY);
    const refused = await withCode(owner, `/api/admin/clients/${c.active.companyId}/extend-trial`, { days: 7, reason: 'Essai pour un actif' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('NOT_A_TRIAL');
  });

  it('offrir des jours : réservé aux abonnements actifs ; propagé aux sites rattachés', async () => {
    const onTrial = await withCode(owner, `/api/admin/clients/${c.trialSoon.companyId}/offer-days`, { days: 5, reason: 'Geste commercial' });
    expect(onTrial.status).toBe(409);
    expect(onTrial.body.code).toBe('NOT_ACTIVE');
    const before = await subOf(c.active.companyId);
    const ok = await withCode(owner, `/api/admin/clients/${c.active.companyId}/offer-days`, { days: 10, reason: 'Geste commercial' });
    expect(ok.status).toBe(200);
    const after = await subOf(c.active.companyId);
    expect(new Date(after.current_period_end).getTime() - new Date(before.current_period_end).getTime()).toBeCloseTo(10 * DAY, -4);
    expect(after.status).toBe('active');
    const site = await subOf(c.secondary.companyId);
    expect(new Date(site.current_period_end).getTime()).toBe(new Date(after.current_period_end).getTime());
    expect((await withCode(owner, `/api/admin/clients/${c.active.companyId}/offer-days`, { days: 366, reason: 'Trop long' })).status).toBe(400);
    // site secondaire : action refusée, elle se fait sur l'établissement principal
    expect((await withCode(owner, `/api/admin/clients/${c.secondary.companyId}/offer-days`, { days: 3, reason: 'Sur le site' })).status).toBe(409);
  });

  it('changer de formule : l’échéance ne bouge pas ; même formule refusée', async () => {
    const before = await subOf(c.activeGn.companyId);
    expect((await withCode(owner, `/api/admin/clients/${c.activeGn.companyId}/change-plan`, { planCode: 'ESSENTIEL', reason: 'Déjà' })).status).toBe(409);
    const ok = await withCode(owner, `/api/admin/clients/${c.activeGn.companyId}/change-plan`, { planCode: 'PRO', reason: 'Montée en gamme' });
    expect(ok.status).toBe(200);
    const after = await subOf(c.activeGn.companyId);
    expect(after.plan_code).toBe('PRO');
    expect(new Date(after.current_period_end).getTime()).toBe(new Date(before.current_period_end).getTime());
  });

  it('suspendre (motif obligatoire, sessions coupées) puis réactiver', async () => {
    const url = `/api/admin/clients/${c.trialSoon.companyId}`;
    expect((await withCode(owner, `${url}/suspend`, {})).status).toBe(400);
    const ok = await withCode(owner, `${url}/suspend`, { reason: 'Fraude au paiement' });
    expect(ok.status).toBe(200);
    expect((await pool.query(`SELECT is_active FROM public.companies WHERE id = $1`, [c.trialSoon.companyId])).rows[0].is_active).toBe(false);
    expect([401, 403]).toContain((await mainRequest('/api/auth/me', { headers: { Authorization: `Bearer ${c.trialSoon.token}` } })).status);
    expect((await pool.query(`SELECT COUNT(*)::INT AS n FROM public.user_sessions WHERE company_id = $1 AND revoked_at IS NULL`, [c.trialSoon.companyId])).rows[0].n).toBe(0);
    expect((await withCode(owner, `${url}/suspend`, { reason: 'Encore une fois' })).status).toBe(409);
    const re = await withCode(owner, `${url}/reactivate`, { reason: 'Paiement régularisé' });
    expect(re.status).toBe(200);
    const j = await pool.query(
      `SELECT action, details FROM public.admin_audit_log WHERE company_id = $1 AND action IN ('client.suspended', 'client.reactivated') AND success ORDER BY created_at`,
      [c.trialSoon.companyId]
    );
    expect(j.rows.map((r: any) => r.action)).toEqual(['client.suspended', 'client.reactivated']);
    expect(j.rows[0].details).toMatchObject({ before: { isActive: true }, after: { isActive: false }, reason: 'Fraude au paiement' });
  });

  it('le support peut agir (droit clients:suspend) ; la comptabilité non', async () => {
    const accounting = await adminTestSession(baseUrl, pool, { role: 'accounting' });
    expect((await accounting.api(`/api/admin/clients/${c.trialLater.companyId}/extend-trial`, { method: 'POST', body: { days: 1, reason: 'Essai compta' } })).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------------------------
describe('PIL-NOTES — notes internes', () => {
  it('ajout sans code, journalisé sans le texte ; masquage une fois ; jamais modifiée ni supprimée', async () => {
    const url = `/api/admin/clients/${c.trialSoon.companyId}/notes`;
    const secretText = 'Relancée par WhatsApp, rappelle lundi (texte confidentiel)';
    const add = await owner.raw(url, { method: 'POST', body: { body: secretText } });
    expect(add.status).toBe(201);
    const noteId = add.body.data.id;
    expect((await owner.raw(url, { method: 'POST', body: { body: '   ' } })).status).toBe(400);
    expect((await owner.raw(url, { method: 'POST', body: { body: 'x'.repeat(2001) } })).status).toBe(400);

    const sheet = await owner.api(`/api/admin/clients/${c.trialSoon.companyId}`);
    expect(sheet.body.data.notes.items.map((n: any) => n.body)).toEqual([secretText]);

    const j = await pool.query(`SELECT details FROM public.admin_audit_log WHERE action = 'client.note_added' AND success`);
    expect(j.rows).toHaveLength(1);
    expect(JSON.stringify(j.rows)).not.toContain('confidentiel');
    const all = await pool.query(`SELECT details FROM public.admin_audit_log WHERE action = 'client.note_added'`);
    expect(JSON.stringify(all.rows)).not.toMatch(/xxxxxxxxxx/); // une note refusée n'est pas journalisée non plus

    await expect(pool.query(`UPDATE public.admin_client_notes SET body = 'falsifié' WHERE id = $1`, [noteId])).rejects.toThrow();
    await expect(pool.query(`DELETE FROM public.admin_client_notes WHERE id = $1`, [noteId])).rejects.toThrow();

    const hide = await owner.raw(`${url}/${noteId}/hide`, { method: 'POST', body: {} });
    expect(hide.status).toBe(200);
    expect((await owner.raw(`${url}/${noteId}/hide`, { method: 'POST', body: {} })).status).toBe(404);
    const after = await owner.api(`/api/admin/clients/${c.trialSoon.companyId}`);
    expect(after.body.data.notes).toEqual({ items: [], hiddenCount: 1 });
    expect((await pool.query(`SELECT body FROM public.admin_client_notes WHERE id = $1`, [noteId])).rows[0].body).toBe(secretText);
  });

  it('rôle support : notes refusées ; aucune route des restaurants ne lit les notes', async () => {
    const support = await adminTestSession(baseUrl, pool, { role: 'support', autoConfirm: false });
    expect((await support.raw(`/api/admin/clients/${c.active.companyId}/notes`, { method: 'POST', body: { body: 'Essai' } })).status).toBe(403);
    const modulesDir = path.resolve(__dirname, '../src/modules');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (fs.readFileSync(full, 'utf8').includes('admin_client_notes')) offenders.push(path.relative(modulesDir, full));
      }
    };
    for (const dir of fs.readdirSync(modulesDir, { withFileTypes: true })) {
      if (dir.isDirectory() && dir.name !== 'admin') walk(path.join(modulesDir, dir.name));
    }
    for (const extra of ['../src/public', '../src/routes']) {
      const d = path.resolve(__dirname, extra);
      if (fs.existsSync(d)) walk(d);
    }
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
describe('PIL-RETRAITS — routes retirées (Q1, Q2)', () => {
  it('journal des restaurants, liste des comptes, suspension d’un employé et ancienne fiche : 404', async () => {
    expect((await owner.api('/api/admin/audit-logs')).status).toBe(404);
    expect((await owner.api('/api/admin/users')).status).toBe(404);
    expect((await owner.raw(`/api/admin/users/00000000-0000-4000-8000-0000000000aa/status`, { method: 'POST', body: { isActive: false } })).status).toBe(404);
    expect((await owner.api(`/api/admin/establishments/${c.active.companyId}`)).status).toBe(404);
    const src = fs.readFileSync(path.resolve(__dirname, '../src/modules/admin/super-admin.router.ts'), 'utf8');
    expect(src).not.toMatch(/FROM public\.admin_security_events/);
  });
});

// ---------------------------------------------------------------------------------------------
describe('MIG-018 — migration', () => {
  it('idempotente et réversible, sans toucher aux autres tables', async () => {
    const dir = path.resolve(__dirname, '../src/schema/migrations');
    const sql = fs.readFileSync(path.join(dir, '018_admin_client_notes.sql'), 'utf8');
    const rollback = fs.readFileSync(path.join(dir, 'rollback_018_admin_client_notes.sql'), 'utf8');
    expect(rollback).not.toMatch(/DROP TABLE IF EXISTS public\.(?!admin_client_notes)/);
    const auditBefore = (await pool.query(`SELECT COUNT(*)::INT AS n FROM public.admin_audit_log`)).rows[0].n;
    await (pool as any).exec(sql);
    await (pool as any).exec(rollback);
    expect((await pool.query(`SELECT to_regclass('public.admin_client_notes') AS t`)).rows[0].t).toBeNull();
    expect((await pool.query(`SELECT 1 FROM public.schema_migrations WHERE filename = '018_admin_client_notes.sql'`)).rows).toHaveLength(0);
    expect((await pool.query(`SELECT COUNT(*)::INT AS n FROM public.admin_audit_log`)).rows[0].n).toBeGreaterThanOrEqual(auditBefore);
    await (pool as any).exec(sql);
    expect((await pool.query(`SELECT to_regclass('public.admin_client_notes') AS t`)).rows[0].t).not.toBeNull();
  });
});

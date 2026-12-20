import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';
import { decodeReceipt, expenseSourcesFor } from '../src/modules/shared/expense-sources.js';

/**
 * Lot C, étape 2 (migration 019), Sénégal (FCFA) et Guinée (GNF) :
 *
 *  SOURCE    d'où sort l'argent d'une dépense, liste du pays ; seule « Caisse » touche le tiroir et le Z ;
 *            caisse fermée : « Ouvrez la caisse ou choisissez une autre source » ; date ; jamais dans le futur
 *  RECU      photo du reçu facultative, 500 Ko au plus, vue par le propriétaire et le gérant seulement
 *  ACHAT     paiements d'un achat (acompte puis solde), reste à payer, paiement « Caisse » = dépense plafonnée
 *            visible dans le Z, refus chiffré pour le propriétaire seul, achat payé non annulable
 *  FINANCE   un achat payé en espèces n'est pas compté deux fois (achats + dépenses)
 *  MIG-019   anciens achats réceptionnés « Payé, source non renseignée » ; retour arrière sans toucher aux Z
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
const PASSWORD = 'MotDePasseLotC2!2026';

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = { 'User-Agent': 'LotC2-Test/1.0' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, text };
}
const api = withFirstLogin(apiRaw);

interface Tenant {
  country: 'SN' | 'GN';
  owner: string;
  manager: string;
  cashier: string;
  companyId: string;
  productId: string;
  rawId: string;
  price: number;
  opening: number;
  k: number;
}
const tenants: Record<'SN' | 'GN', Tenant> = {} as any;

let seq = 0;
async function createEmployee(ownerToken: string, rolePreset: string, label: string) {
  seq += 1;
  const email = `lotc2.${label}.${Date.now()}.${seq}@teranga.sn`;
  const created = await api('/api/staff', { method: 'POST', token: ownerToken, body: { fullName: `Employé ${label}`, email, password: PASSWORD, rolePreset } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const login = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return login.body.data.token as string;
}

async function setupTenant(country: 'SN' | 'GN'): Promise<Tenant> {
  const currency = country === 'SN' ? 'XOF' : 'GNF';
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: `Lot C2 ${country}`,
      businessType: 'restaurant',
      currency,
      countryCode: country,
      email: `lotc2_${country}_${Date.now()}@teranga.sn`,
      password: PASSWORD,
      fullName: `Propriétaire ${country}`,
      acceptTerms: true,
    },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const owner = reg.body.data.token as string;
  await adminPoolRef!.query(`UPDATE public.company_subscriptions SET custom_max_users = 500`);
  const opening = country === 'SN' ? 20000 : 200000;
  const price = country === 'SN' ? 2500 : 45000;
  expect((await api('/api/cash/sessions/open', { method: 'POST', token: owner, body: { openingAmount: opening } })).status).toBe(201);
  const prod = await api('/api/catalog/products', {
    method: 'POST',
    token: owner,
    body: { name: `Plat ${country}`, productType: 'finished_good', unit: 'portion', sellingPrice: price, costPrice: 0, inventoryTracking: 'none' },
  });
  expect(prod.status, JSON.stringify(prod.body)).toBe(201);
  const raw = await api('/api/catalog/products', {
    method: 'POST',
    token: owner,
    body: { name: `Riz ${country}`, productType: 'raw_material', unit: 'kg', sellingPrice: 0, costPrice: 0, inventoryTracking: 'direct', minStockAlert: 1 },
  });
  expect(raw.status, JSON.stringify(raw.body)).toBe(201);
  return {
    country,
    owner,
    manager: await createEmployee(owner, 'manager', `gerant-${country}`),
    cashier: await createEmployee(owner, 'cashier', `caissier-${country}`),
    companyId: reg.body.data.companyId,
    productId: prod.body.data.id,
    rawId: raw.body.data.id,
    price,
    opening,
    k: country === 'SN' ? 1 : 10,
  };
}

async function sell(t: Tenant, token: string, body: Record<string, unknown>) {
  const r = await api('/api/sales/express', {
    method: 'POST',
    token,
    body: { items: [{ productId: t.productId, quantity: 1 }], amount: t.price, ...body },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data;
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-lotc2-'));
    process.env.PGLITE_DATA_DIR = tempDataDir;
  }
  const [{ app }, { adminPool, appPool }, { applyMigrations }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
  ]);
  adminPoolRef = adminPool;
  appPoolRef = appPool;
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${(server.address() as any).port}`;
      resolve();
    });
  });
  tenants.SN = await setupTenant('SN');
  tenants.GN = await setupTenant('GN');
}, 180_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

const drawerOf = async (t: Tenant) => Number((await api('/api/cash/sessions/current/drawer', { token: t.owner })).body.data.expectedCashInDrawer);
const zOf = async (t: Tenant) => (await api('/api/cash/sessions/current', { token: t.owner })).body.data;
const otherCountryMobile = (c: 'SN' | 'GN') => (c === 'SN' ? 'mtn_momo' : 'wave');
const ownMobile = (c: 'SN' | 'GN') => (c === 'SN' ? 'wave' : 'mtn_momo');
const yesterday = () => new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10);
const FAKE_JPEG = Buffer.from('\xff\xd8\xff\xe0 reçu de test lot C', 'latin1');

async function expense(t: Tenant, token: string, body: Record<string, unknown>) {
  return api('/api/cash/expenses', { method: 'POST', token, body: { category: 'Marché / Ingrédients', description: 'Poisson', ...body } });
}

async function receivedPurchase(t: Tenant, qty: number, unitCost: number) {
  const p = await api('/api/purchases', { method: 'POST', token: t.owner, body: { reference: `ACH-${t.country}-${Date.now()}-${(seq += 1)}`, withoutSupplier: true } });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  const it = await api(`/api/purchases/${p.body.data.id}/items`, { method: 'POST', token: t.owner, body: { productId: t.rawId, quantity: qty, unitCost } });
  expect(it.status, JSON.stringify(it.body)).toBe(201);
  return p.body.data.id as string;
}

describe('SOURCE — listes par pays (règles)', () => {
  it('Sénégal : Caisse, Wave, Orange Money, Free Money, Banque, Poche du gérant, Autre ; Guinée : Caisse, Orange Money, MTN MoMo, Banque, Poche du gérant, Autre', () => {
    expect(expenseSourcesFor('SN')).toEqual(['cash', 'wave', 'orange_money', 'free_money', 'bank', 'manager_pocket', 'other']);
    expect(expenseSourcesFor('GN')).toEqual(['cash', 'orange_money', 'mtn_momo', 'bank', 'manager_pocket', 'other']);
  });
  it('photo : image seulement, 500 Ko au plus', () => {
    expect(decodeReceipt(null)).toBeNull();
    expect(decodeReceipt({ mimeType: 'application/pdf', data: 'AAAA' })).toMatchObject({ ok: false });
    expect(decodeReceipt({ mimeType: 'image/jpeg', data: Buffer.alloc(512001, 1).toString('base64') })).toMatchObject({ ok: false });
    expect(decodeReceipt({ mimeType: 'image/jpeg', data: Buffer.alloc(512000, 1).toString('base64') })).toMatchObject({ ok: true });
  });
});

describe.each(['SN', 'GN'] as const)('SOURCE — dépenses (%s)', (country) => {
  it('source d’un autre pays refusée ; « Caisse » sort du tiroir et entre dans le Z ; les autres non', async () => {
    const t = tenants[country];
    await sell(t, t.cashier, { paymentMethod: 'cash', tenderedAmount: t.price });
    const wrong = await expense(t, t.owner, { amount: 100 * t.k, source: otherCountryMobile(country) });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('INVALID_EXPENSE_SOURCE');

    const d0 = await drawerOf(t);
    const z0 = await zOf(t);
    for (const source of [ownMobile(country), 'orange_money', 'bank', 'manager_pocket', 'other']) {
      const r = await expense(t, t.manager, { amount: 150 * t.k, source, expenseDate: yesterday() });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.data.source).toBe(source);
      expect(r.body.data.cash_session_id).toBeNull();
      expect(String(r.body.data.expense_date).slice(0, 10)).toBe(yesterday());
    }
    expect(await drawerOf(t)).toBe(d0);
    const z1 = await zOf(t);
    expect(z1.metrics.totalExpenses).toBe(z0.metrics.totalExpenses);

    const cash = await expense(t, t.cashier, { amount: 200 * t.k, source: 'cash', expenseDate: yesterday() });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    expect(cash.body.data.cash_session_id).toBe(z0.id);
    // L'argent de la caisse sort aujourd'hui : la date choisie ne s'applique pas.
    expect(String(cash.body.data.expense_date).slice(0, 10)).toBe(new Date().toISOString().slice(0, 10));
    expect(await drawerOf(t)).toBe(d0 - 200 * t.k);
    expect((await zOf(t)).metrics.totalExpenses).toBe(z0.metrics.totalExpenses + 200 * t.k);

    // Sans source : « Caisse », comme avant (anciens écrans).
    const legacy = await expense(t, t.owner, { amount: 10 * t.k });
    expect(legacy.status).toBe(201);
    expect(legacy.body.data.source).toBe('cash');

    const future = await expense(t, t.owner, { amount: 10 * t.k, source: 'bank', expenseDate: tomorrow() });
    expect(future.status).toBe(400);
    expect(future.body.fields[0].field).toBe('expenseDate');

    const list = await api('/api/cash/expenses?limit=50', { token: t.cashier });
    expect(list.body.data.some((e: any) => e.source === 'manager_pocket')).toBe(true);
  });

  it('refus du plafond : chiffres pour le propriétaire seul (inchangé) ; une autre source passe', async () => {
    const t = tenants[country];
    const d = await drawerOf(t);
    const big = d + 1000 * t.k;
    const owner = await expense(t, t.owner, { amount: big, source: 'cash' });
    expect(owner.status).toBe(400);
    expect(owner.body.error.message).toMatch(/^Il y a .* dans la caisse\. Cette dépense de .* ne peut pas être payée par la caisse\.$/);
    const manager = await expense(t, t.manager, { amount: big, source: 'cash' });
    expect(manager.body.error.message).toBe('Il n’y a pas assez d’espèces en caisse pour cette dépense.');
    const bank = await expense(t, t.manager, { amount: big, source: 'bank' });
    expect(bank.status).toBe(201);
  });
});

describe.each(['SN', 'GN'] as const)('RECU — photo du reçu (%s)', (country) => {
  it('envoyée avec la dépense ; vue par le propriétaire et le gérant, jamais par le caissier ; trop lourde refusée', async () => {
    const t = tenants[country];
    const r = await expense(t, t.cashier, { amount: 50 * t.k, source: 'cash', receipt: { mimeType: 'image/jpeg', data: FAKE_JPEG.toString('base64') } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.has_receipt).toBe(true);
    const id = r.body.data.id;
    const list = await api('/api/cash/expenses?limit=50', { token: t.owner });
    expect(list.body.data.find((e: any) => e.id === id).has_receipt).toBe(true);
    expect(list.body.data.find((e: any) => e.id === id).content).toBeUndefined();

    for (const token of [t.owner, t.manager]) {
      const res = await fetch(`${baseUrl}/api/cash/expenses/${id}/receipt`, { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/image\/jpeg/);
      expect(Buffer.from(await res.arrayBuffer()).equals(FAKE_JPEG)).toBe(true);
    }
    const cashier = await fetch(`${baseUrl}/api/cash/expenses/${id}/receipt`, { headers: { Authorization: `Bearer ${t.cashier}` } });
    expect(cashier.status).toBe(403);

    const other = tenants[country === 'SN' ? 'GN' : 'SN'];
    const foreign = await fetch(`${baseUrl}/api/cash/expenses/${id}/receipt`, { headers: { Authorization: `Bearer ${other.owner}` } });
    expect(foreign.status).toBe(404);

    const heavy = await expense(t, t.owner, { amount: 10 * t.k, source: 'bank', receipt: { mimeType: 'image/jpeg', data: Buffer.alloc(600 * 1024, 7).toString('base64') } });
    expect(heavy.status).toBe(400);
    expect(heavy.body.error.code).toBe('INVALID_RECEIPT');
    const pdf = await expense(t, t.owner, { amount: 10 * t.k, source: 'bank', receipt: { mimeType: 'application/pdf', data: 'JVBERi0=' } });
    expect(pdf.status).toBe(400);
  });
});

describe.each(['SN', 'GN'] as const)('ACHAT — paiements et reste à payer (%s)', (country) => {
  it('commandé : pas de reste à payer ; réceptionné : tout reste à payer ; acompte puis solde ; plafond du tiroir ; Z', async () => {
    const t = tenants[country];
    const id = await receivedPurchase(t, 10, 300 * t.k); // total 3 000 (SN) / 30 000 (GN)
    const total = 3000 * t.k;
    let detail = (await api(`/api/purchases/${id}`, { token: t.owner })).body.data;
    expect(detail.remaining_amount).toBeNull();
    expect(detail.payments).toEqual([]);

    expect((await api(`/api/purchases/${id}/receive`, { method: 'POST', token: t.owner })).status).toBe(200);
    detail = (await api(`/api/purchases/${id}`, { token: t.manager })).body.data;
    expect(detail.remaining_amount).toBe(total);

    // Caissier : pas le droit de payer les achats.
    expect((await api(`/api/purchases/${id}/payments`, { method: 'POST', token: t.cashier, body: { amount: 100, source: 'bank' } })).status).toBe(403);

    const wrong = await api(`/api/purchases/${id}/payments`, { method: 'POST', token: t.owner, body: { amount: 100, source: otherCountryMobile(country) } });
    expect(wrong.status).toBe(400);

    const part = await api(`/api/purchases/${id}/payments`, { method: 'POST', token: t.manager, body: { amount: 1000 * t.k, source: ownMobile(country) } });
    expect(part.status, JSON.stringify(part.body)).toBe(201);
    expect(part.body.data.expense_id).toBeNull();
    expect(part.body.data.remaining_amount).toBe(2000 * t.k);

    const tooMuch = await api(`/api/purchases/${id}/payments`, { method: 'POST', token: t.owner, body: { amount: 2500 * t.k, source: 'bank' } });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error.code).toBe('PAYMENT_EXCEEDS_REMAINING');

    // Paiement « Caisse » plus fort que le tiroir : refusé (chiffres pour le propriétaire seul).
    const d0 = await drawerOf(t);
    const z0 = await zOf(t);
    {
      const bigId = await receivedPurchase(t, 1, d0 + 1000 * t.k);
      expect((await api(`/api/purchases/${bigId}/receive`, { method: 'POST', token: t.owner })).status).toBe(200);
      const ownerRefused = await api(`/api/purchases/${bigId}/payments`, { method: 'POST', token: t.owner, body: { amount: d0 + 1000 * t.k, source: 'cash' } });
      expect(ownerRefused.status).toBe(400);
      expect(ownerRefused.body.error.code).toBe('INSUFFICIENT_CASH_IN_DRAWER');
      expect(ownerRefused.body.error.message).toMatch(/^Il y a .* dans la caisse\. Ce paiement de .* ne peut pas être payé par la caisse\.$/);
      const mgrRefused = await api(`/api/purchases/${bigId}/payments`, { method: 'POST', token: t.manager, body: { amount: d0 + 1000 * t.k, source: 'cash' } });
      expect(mgrRefused.status).toBe(400);
      expect(mgrRefused.body.error.message).toBe('Il n’y a pas assez d’espèces en caisse pour ce paiement.');
      expect(mgrRefused.body.error.message).not.toMatch(/\d/);
      expect(await drawerOf(t)).toBe(d0);
      const refusedAudit = await adminPoolRef!.query(
        `SELECT 1 FROM public.audit_logs WHERE company_id = $1 AND action = 'purchase.payment_refused'`,
        [t.companyId]
      );
      expect(refusedAudit.rows.length).toBe(2);
    }
    const cashPay = Math.min(500 * t.k, d0);
    const cash = await api(`/api/purchases/${id}/payments`, { method: 'POST', token: t.manager, body: { amount: cashPay, source: 'cash' } });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    expect(cash.body.data.expense_id).toBeTruthy();
    expect(await drawerOf(t)).toBe(d0 - cashPay);
    const z1 = await zOf(t);
    expect(z1.metrics.totalExpenses).toBe(z0.metrics.totalExpenses + cashPay);
    const exps = (await api('/api/cash/expenses?limit=50', { token: t.owner })).body.data;
    const linked = exps.find((e: any) => e.id === cash.body.data.expense_id);
    expect(linked.category).toBe('Achat fournisseur');
    expect(linked.cash_session_id).toBe(z0.id);

    const rest = 2000 * t.k - cashPay;
    const sold = await api(`/api/purchases/${id}/payments`, { method: 'POST', token: t.owner, body: { amount: rest, source: 'manager_pocket' } });
    expect(sold.status).toBe(201);
    detail = (await api(`/api/purchases/${id}`, { token: t.owner })).body.data;
    expect(detail.remaining_amount).toBe(0);
    expect(detail.payments.map((p: any) => p.source)).toEqual([ownMobile(country), 'cash', 'manager_pocket']);
    const again = await api(`/api/purchases/${id}/payments`, { method: 'POST', token: t.owner, body: { amount: 1, source: 'bank' } });
    expect(again.status).toBe(409);

    const listed = (await api('/api/purchases', { token: t.owner })).body.data.find((p: any) => p.id === id);
    expect(listed.remaining_amount).toBe(0);
    expect(listed.paid_amount).toBe(total);

    const audit = await adminPoolRef!.query(
      `SELECT action FROM public.audit_logs WHERE company_id = $1 AND action IN ('purchase.payment_recorded','purchase.payment_refused')`,
      [t.companyId]
    );
    expect(audit.rows.filter((r: any) => r.action === 'purchase.payment_recorded').length).toBeGreaterThanOrEqual(3);
  });

  it('acompte sur un achat commandé : non annulable, total jamais sous le payé ; caisse fermée refusée', async () => {
    const t = tenants[country];
    const id = await receivedPurchase(t, 4, 250 * t.k); // commandé, 1 000 (SN) / 10 000 (GN)
    const items = (await api(`/api/purchases/${id}`, { token: t.owner })).body.data.items;
    const pay = await api(`/api/purchases/${id}/payments`, { method: 'POST', token: t.owner, body: { amount: 600 * t.k, source: 'bank' } });
    expect(pay.status).toBe(201);
    const detail = (await api(`/api/purchases/${id}`, { token: t.owner })).body.data;
    expect(detail.remaining_amount).toBe(400 * t.k);
    const cancel = await api(`/api/purchases/${id}/cancel`, { method: 'POST', token: t.owner, body: {} });
    expect(cancel.status).toBe(409);
    expect(cancel.body.error.code || cancel.body.code).toBe('PURCHASE_HAS_PAYMENTS');
    const del = await api(`/api/purchases/${id}/items/${items[0].id}`, { method: 'DELETE', token: t.owner });
    expect(del.status).toBe(409);
    expect((await api(`/api/purchases/${id}`, { token: t.owner })).body.data.items).toHaveLength(1);
  });
});

describe('FINANCE — un achat payé en espèces compté une seule fois', () => {
  it('les dépenses de la vue finance excluent celles qui paient un achat', async () => {
    const t = tenants.SN;
    const fin = await api('/api/overview/finance', { token: t.owner });
    expect(fin.status, JSON.stringify(fin.body)).toBe(200);
    const row = fin.body.data.establishments.find((e: any) => e.companyId === t.companyId);
    const all = await adminPoolRef!.query(`SELECT COALESCE(SUM(amount),0)::FLOAT AS s FROM public.expenses WHERE company_id = $1`, [t.companyId]);
    const linked = await adminPoolRef!.query(
      `SELECT COALESCE(SUM(e.amount),0)::FLOAT AS s FROM public.expenses e JOIN public.purchase_payments pp ON pp.expense_id = e.id WHERE e.company_id = $1`,
      [t.companyId]
    );
    expect(Number(linked.rows[0].s)).toBeGreaterThan(0);
    expect(row.expenses).toBe(Math.round((Number(all.rows[0].s) - Number(linked.rows[0].s)) * 100) / 100);
  });
});

describe.each(['SN', 'GN'] as const)('SOURCE — caisse fermée (%s)', (country) => {
  it('« Caisse » refusée avec « Ouvrez la caisse ou choisissez une autre source » ; une autre source passe', async () => {
    const t = tenants[country];
    const cs = await zOf(t);
    const close = await api(`/api/cash/sessions/${cs.id}/close`, { method: 'POST', token: t.owner, body: { actualAmount: await drawerOf(t) } });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    const r = await expense(t, t.cashier, { amount: 10 * t.k, source: 'cash' });
    expect(r.status).toBe(409);
    expect(r.body.error.message).toBe('La caisse est fermée. Ouvrez la caisse ou choisissez une autre source.');
    const ok = await expense(t, t.cashier, { amount: 10 * t.k, source: 'orange_money' });
    expect(ok.status).toBe(201);
    const id = await receivedPurchase(t, 1, 100 * t.k);
    const p = await api(`/api/purchases/${id}/payments`, { method: 'POST', token: t.owner, body: { amount: 50 * t.k, source: 'cash' } });
    expect(p.status).toBe(409);
    expect(p.body.error.message).toBe('La caisse est fermée. Ouvrez la caisse ou choisissez une autre source.');
  });
});

describe('MIG-019 — anciens achats et retour arrière', () => {
  it('rollback puis réapplication : achats réceptionnés « source non renseignée », commandés sans paiement, Z inchangés', async () => {
    const dir = path.resolve(__dirname, '../src/schema/migrations');
    const sql = fs.readFileSync(path.join(dir, '019_expense_sources_purchase_payments.sql'), 'utf8');
    const rollback = fs.readFileSync(path.join(dir, 'rollback_019_expense_sources_purchase_payments.sql'), 'utf8');
    expect(rollback).toMatch(/DERNIER RECOURS/);
    expect(rollback).toMatch(/PERTE DE DONNÉES/);
    expect(rollback).not.toMatch(/DROP TABLE IF EXISTS public\.(?!purchase_payments|expense_receipts)/);
    expect(rollback).not.toMatch(/DELETE FROM public\.(?!schema_migrations)/);

    const zBefore = (await adminPoolRef!.query(`SELECT id, expected_closing_amount, actual_closing_amount, difference_amount FROM public.cash_sessions ORDER BY id`)).rows;
    const expBefore = (await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n, COALESCE(SUM(amount),0)::FLOAT AS s FROM public.expenses`)).rows[0];
    const auditBefore = (await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.audit_logs`)).rows[0].n;

    await (adminPoolRef as any).exec(rollback);
    expect((await adminPoolRef!.query(`SELECT to_regclass('public.purchase_payments') AS t`)).rows[0].t).toBeNull();
    expect((await adminPoolRef!.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'expenses' AND column_name = 'source'`)).rows).toHaveLength(0);
    expect((await adminPoolRef!.query(`SELECT 1 FROM public.schema_migrations WHERE filename = '019_expense_sources_purchase_payments.sql'`)).rows).toHaveLength(0);
    expect((await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n, COALESCE(SUM(amount),0)::FLOAT AS s FROM public.expenses`)).rows[0]).toEqual(expBefore);
    expect((await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.audit_logs`)).rows[0].n).toBe(auditBefore);

    await (adminPoolRef as any).exec(sql);
    await (adminPoolRef as any).exec(sql); // une seconde application ne change rien
    const received = (await adminPoolRef!.query(`SELECT id, total_amount FROM public.purchases WHERE status = 'received' AND total_amount > 0`)).rows;
    expect(received.length).toBeGreaterThanOrEqual(2);
    for (const p of received) {
      const pays = (await adminPoolRef!.query(`SELECT amount, source, expense_id FROM public.purchase_payments WHERE purchase_id = $1`, [p.id])).rows;
      expect(pays).toHaveLength(1);
      expect(pays[0].source).toBe('unknown');
      expect(Number(pays[0].amount)).toBe(Number(p.total_amount));
      expect(pays[0].expense_id).toBeNull();
    }
    const notReceived = await adminPoolRef!.query(
      `SELECT 1 FROM public.purchase_payments pp JOIN public.purchases p ON p.id = pp.purchase_id WHERE p.status <> 'received'`
    );
    expect(notReceived.rows).toHaveLength(0);
    const sources = await adminPoolRef!.query(`SELECT DISTINCT source FROM public.expenses`);
    expect(sources.rows.map((r: any) => r.source)).toEqual(['cash']);
    const zAfter = (await adminPoolRef!.query(`SELECT id, expected_closing_amount, actual_closing_amount, difference_amount FROM public.cash_sessions ORDER BY id`)).rows;
    expect(zAfter).toEqual(zBefore);
    expect((await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.audit_logs`)).rows[0].n).toBe(auditBefore);

    // Le serveur relit bien la liste après la réapplication.
    const t = tenants.GN;
    const listed = await api('/api/purchases', { token: t.owner });
    expect(listed.status).toBe(200);
    expect(listed.body.data.filter((p: any) => p.status === 'received').every((p: any) => p.remaining_amount === 0 && p.paid_source_unknown === true)).toBe(true);
  });
});

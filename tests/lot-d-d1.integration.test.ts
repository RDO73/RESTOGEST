import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

/**
 * Lot D (D1), Sénégal (FCFA) et Guinée (GNF) : carte « Reste après dépenses » de la Trésorerie.
 *
 *  CALCUL    ventes de la caisse ouverte moins les dépenses payées par cette caisse (source « Caisse »,
 *            achats payés en espèces compris) ; Wave, Orange Money, MTN MoMo, banque, poche du gérant exclus ;
 *            négatif possible ; « Chiffre d'affaires » et « Dépenses » inchangés
 *  DROITS    propriétaire seul ; jamais au gérant, au caissier, ni au propriétaire dans l'espace employés
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
const PASSWORD = 'MotDePasseLotD1!2026';

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = { 'User-Agent': 'LotD1-Test/1.0' };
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
  const email = `lotd1.${label}.${Date.now()}.${seq}@teranga.sn`;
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
      companyName: `Lot D1 ${country}`,
      businessType: 'restaurant',
      currency,
      countryCode: country,
      email: `lotd1_${country}_${Date.now()}@teranga.sn`,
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
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-lotd1-'));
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

const cashOf = async (token: string) => {
  const r = await api('/api/cash/sessions/current', { token });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.data;
};
const remainingOf = async (t: Tenant) => (await cashOf(t.owner)).metrics.remainingAfterExpenses;

async function expense(t: Tenant, body: Record<string, unknown>) {
  const r = await api('/api/cash/expenses', {
    method: 'POST',
    token: t.owner,
    body: { category: 'Marché / Ingrédients', description: 'Poisson', ...body },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data;
}

describe.each(['SN', 'GN'] as const)('CALCUL — Reste après dépenses (%s)', (country) => {
  it('ventes de la caisse ouverte moins les dépenses payées par la caisse ; autres sources exclues ; achat payé en espèces compris', async () => {
    const t = tenants[country];
    const start = await cashOf(t.owner);
    expect(typeof start.metrics.remainingAfterExpenses).toBe('number');
    const base = Number(start.zReport.netSales) - Number(start.metrics.totalExpenses);
    expect(start.metrics.remainingAfterExpenses).toBe(base);

    // Deux ventes : + 2 × prix.
    await sell(t, t.owner, { paymentMethod: 'cash' });
    await sell(t, t.owner, { paymentMethod: 'cash' });
    expect(await remainingOf(t)).toBe(base + 2 * t.price);

    // Dépense « Caisse » : comptée.
    await expense(t, { amount: 1000 * t.k, source: 'cash' });
    expect(await remainingOf(t)).toBe(base + 2 * t.price - 1000 * t.k);

    // Mobile money du pays, banque, poche du gérant : pas comptés (ne sortent pas de la caisse).
    const mobile = country === 'SN' ? 'wave' : 'mtn_momo';
    for (const source of [mobile, 'orange_money', 'bank', 'manager_pocket']) {
      await expense(t, { amount: 777 * t.k, source });
    }
    expect(await remainingOf(t)).toBe(base + 2 * t.price - 1000 * t.k);

    // Achat payé en espèces : compté, comme dans la carte « Dépenses ».
    const p = await api('/api/purchases', { method: 'POST', token: t.owner, body: { reference: `ACH-D1-${country}-${Date.now()}`, withoutSupplier: true } });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const item = await api(`/api/purchases/${p.body.data.id}/items`, { method: 'POST', token: t.owner, body: { productId: t.rawId, quantity: 2, unitCost: 500 * t.k } });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    const pay = await api(`/api/purchases/${p.body.data.id}/payments`, { method: 'POST', token: t.owner, body: { amount: 400 * t.k, source: 'cash' } });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    const payBank = await api(`/api/purchases/${p.body.data.id}/payments`, { method: 'POST', token: t.owner, body: { amount: 600 * t.k, source: 'bank' } });
    expect(payBank.status, JSON.stringify(payBank.body)).toBe(201);

    const end = await cashOf(t.owner);
    const expected = base + 2 * t.price - 1000 * t.k - 400 * t.k;
    expect(end.metrics.remainingAfterExpenses).toBe(expected);
    // Même règle que la carte « Dépenses » et le chiffre d'affaires affichés à côté.
    expect(end.metrics.remainingAfterExpenses).toBe(Number(end.zReport.netSales) - Number(end.metrics.totalExpenses));
  });

  it('négatif quand les dépenses de la caisse dépassent les ventes (ex. 145 000 − 300 000 = −155 000 GNF)', async () => {
    const t = tenants[country];
    const before = await cashOf(t.owner);
    const r0 = before.metrics.remainingAfterExpenses as number;
    // Dépense « Caisse » plus grande que le reste, mais dans la limite du tiroir (fond de caisse compris).
    const drawer = Number((await api('/api/cash/sessions/current/drawer', { token: t.owner })).body.data.expectedCashInDrawer);
    const amount = Math.min(drawer, r0 + t.opening / 2);
    expect(amount).toBeGreaterThan(r0);
    await expense(t, { amount, source: 'cash' });
    const after = await remainingOf(t);
    expect(after).toBe(r0 - amount);
    expect(after).toBeLessThan(0);
  });
});

describe.each(['SN', 'GN'] as const)('DROITS — Reste après dépenses (%s)', (country) => {
  it('gérant et caissier ne reçoivent jamais le chiffre', async () => {
    const t = tenants[country];
    for (const token of [t.manager, t.cashier]) {
      const cs = await cashOf(token);
      expect(cs.blindCount).toBe(true);
      expect(cs.metrics ? 'remainingAfterExpenses' in cs.metrics : false).toBe(false);
      expect(JSON.stringify(cs)).not.toContain('remainingAfterExpenses');
    }
  });
});

describe('DROITS — règle du serveur', () => {
  it('propriétaire dans l’espace employés, super-admin : pas de « Reste après dépenses »', async () => {
    const { applyBlindCount } = await import('../src/modules/cash/cash.router.js');
    const session = { id: 's1', status: 'open', metrics: { totalExpenses: 300000, cashIn: 145000 }, zReport: { netSales: 145000 } };
    const owner = applyBlindCount({ permissions: { all: true }, space: 'owner' } as any, session) as any;
    expect(owner.metrics.remainingAfterExpenses).toBe(-155000);
    const staffSpace = applyBlindCount({ permissions: { all: true }, space: 'staff' } as any, session) as any;
    expect('remainingAfterExpenses' in staffSpace.metrics).toBe(false);
    const superAdmin = applyBlindCount({ permissions: { all: true }, role: 'SUPER_ADMIN' } as any, session) as any;
    expect('remainingAfterExpenses' in superAdmin.metrics).toBe(false);
    // L'objet d'origine n'est jamais modifié.
    expect('remainingAfterExpenses' in session.metrics).toBe(false);
  });
});

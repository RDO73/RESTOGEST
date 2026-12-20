import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

/**
 * Lot D (D2), Sénégal (FCFA) et Guinée (GNF) : achats et stocks.
 *
 *  FOURNISSEUR  un achat a un fournisseur, ou le choix exprès « Achat au marché, sans fournisseur »
 *  LIGNES       quantité et prix unitaire modifiables tant que l'achat n'est pas réceptionné, puis verrouillés
 *  INVENTAIRE   « Quantité comptée » : l'écart avec le stock enregistré est calculé par le serveur ;
 *               aucun mouvement quand le compte est juste ; droits inchangés (le caissier ne touche pas au stock)
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
const PASSWORD = 'MotDePasseLotD2!2026';

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = { 'User-Agent': 'LotD2-Test/1.0' };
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
  stock: string;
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
  const email = `lotd2.${label}.${Date.now()}.${seq}@teranga.sn`;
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
      companyName: `Lot D2 ${country}`,
      businessType: 'restaurant',
      currency,
      countryCode: country,
      email: `lotd2_${country}_${Date.now()}@teranga.sn`,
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
    stock: await createEmployee(owner, 'stock_manager', `stock-${country}`),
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
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-lotd2-'));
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

async function newPurchase(t: Tenant, body: Record<string, unknown>) {
  return api('/api/purchases', { method: 'POST', token: t.owner, body: { reference: `ACH-D2-${t.country}-${Date.now()}-${(seq += 1)}`, ...body } });
}
const stockOf = async (t: Tenant) => {
  const lv = (await api('/api/inventory/levels?limit=500', { token: t.owner })).body.data;
  const row = (Array.isArray(lv) ? lv : lv.levels || []).find((l: any) => l.product_id === t.rawId);
  return Number(row?.current_quantity ?? 0);
};

describe.each(['SN', 'GN'] as const)('FOURNISSEUR (%s)', (country) => {
  it('sans fournisseur ni choix « Achat au marché » : refusé, message sous le champ Fournisseur', async () => {
    const t = tenants[country];
    const r = await newPurchase(t, {});
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('Achat au marché, sans fournisseur');
    expect(r.body.error?.fields?.[0]?.field ?? r.body.fields?.[0]?.field).toBe('supplierId');
  });
  it('« Achat au marché, sans fournisseur » accepté ; fournisseur enregistré accepté avec son téléphone', async () => {
    const t = tenants[country];
    const market = await newPurchase(t, { withoutSupplier: true });
    expect(market.status, JSON.stringify(market.body)).toBe(201);
    expect(market.body.data.supplier_id).toBeNull();
    const phone = country === 'SN' ? '77 123 45 67' : '622 12 34 56';
    const sup = await api('/api/purchases/suppliers', { method: 'POST', token: t.owner, body: { name: `Grossiste ${country}`, phone } });
    expect(sup.status, JSON.stringify(sup.body)).toBe(201);
    const withSup = await newPurchase(t, { supplierId: sup.body.data.id });
    expect(withSup.status, JSON.stringify(withSup.body)).toBe(201);
    const listed = (await api('/api/purchases', { token: t.owner })).body.data.find((p: any) => p.id === withSup.body.data.id);
    expect(listed.supplier_name).toBe(`Grossiste ${country}`);
    expect(listed.supplier_phone).toBe(phone);
    const detail = (await api(`/api/purchases/${withSup.body.data.id}`, { token: t.manager })).body.data;
    expect(detail.supplier_phone).toBe(phone);
  });
  it('les deux à la fois, ou un fournisseur d’un autre restaurant : refusé', async () => {
    const t = tenants[country];
    const other = tenants[country === 'SN' ? 'GN' : 'SN'];
    const sup = await api('/api/purchases/suppliers', { method: 'POST', token: other.owner, body: { name: 'Fournisseur voisin' } });
    expect((await newPurchase(t, { supplierId: sup.body.data.id })).status).toBe(400);
    const mine = await api('/api/purchases/suppliers', { method: 'POST', token: t.owner, body: { name: 'Mon fournisseur' } });
    expect((await newPurchase(t, { supplierId: mine.body.data.id, withoutSupplier: true })).status).toBe(400);
  });
});

describe.each(['SN', 'GN'] as const)('LIGNES (%s)', (country) => {
  it('quantité et prix unitaire modifiables avant réception (total recalculé), verrouillés après', async () => {
    const t = tenants[country];
    const p = await newPurchase(t, { withoutSupplier: true });
    const id = p.body.data.id;
    const it1 = await api(`/api/purchases/${id}/items`, { method: 'POST', token: t.owner, body: { productId: t.rawId, quantity: 10, unitCost: 300 * t.k } });
    expect(it1.status).toBe(201);
    const upd = await api(`/api/purchases/${id}/items/${it1.body.data.id}`, { method: 'PUT', token: t.manager, body: { quantity: 12, unitCost: 280 * t.k } });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    const d1 = (await api(`/api/purchases/${id}`, { token: t.owner })).body.data;
    expect(Number(d1.total_amount)).toBe(12 * 280 * t.k);
    expect(Number(d1.items[0].quantity)).toBe(12);
    const before = await stockOf(t);
    expect((await api(`/api/purchases/${id}/receive`, { method: 'POST', token: t.owner })).status).toBe(200);
    expect(await stockOf(t)).toBe(before + 12);
    const late = await api(`/api/purchases/${id}/items/${it1.body.data.id}`, { method: 'PUT', token: t.owner, body: { quantity: 1, unitCost: 1 } });
    expect(late.status).toBeGreaterThanOrEqual(400);
    const d2 = (await api(`/api/purchases/${id}`, { token: t.owner })).body.data;
    expect(Number(d2.items[0].quantity)).toBe(12);
    expect(Number(d2.total_amount)).toBe(12 * 280 * t.k);
  });
  it('le caissier ne modifie pas une ligne d’achat', async () => {
    const t = tenants[country];
    const p = await newPurchase(t, { withoutSupplier: true });
    const it1 = await api(`/api/purchases/${p.body.data.id}/items`, { method: 'POST', token: t.owner, body: { productId: t.rawId, quantity: 1, unitCost: 100 } });
    expect((await api(`/api/purchases/${p.body.data.id}/items/${it1.body.data.id}`, { method: 'PUT', token: t.cashier, body: { quantity: 5, unitCost: 100 } })).status).toBe(403);
  });
});

describe.each(['SN', 'GN'] as const)('INVENTAIRE (%s)', (country) => {
  it('quantité comptée : écart calculé par le serveur, stock = quantité comptée', async () => {
    const t = tenants[country];
    const s0 = await stockOf(t);
    const counted = s0 - 2.5;
    const r = await api('/api/inventory/adjustments', { method: 'POST', token: t.stock, body: { productId: t.rawId, movementType: 'adjustment', countedQuantity: counted, notes: 'Inventaire du soir' } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.inventory).toEqual({ previousQuantity: s0, countedQuantity: counted, difference: -2.5 });
    expect(Number(r.body.data.quantity_delta)).toBe(-2.5);
    expect(await stockOf(t)).toBe(counted);
    const up = await api('/api/inventory/adjustments', { method: 'POST', token: t.manager, body: { productId: t.rawId, movementType: 'adjustment', countedQuantity: counted + 4, notes: 'Recompté' } });
    expect(up.status).toBe(201);
    expect(up.body.inventory.difference).toBe(4);
    expect(await stockOf(t)).toBe(counted + 4);
  });
  it('compte juste : aucun mouvement ; quantité négative refusée ; quantité comptée seulement pour l’inventaire', async () => {
    const t = tenants[country];
    const s0 = await stockOf(t);
    const moves0 = (await api('/api/inventory/movements?limit=500', { token: t.owner })).body.data.length;
    const same = await api('/api/inventory/adjustments', { method: 'POST', token: t.owner, body: { productId: t.rawId, movementType: 'adjustment', countedQuantity: s0, notes: 'Inventaire' } });
    expect(same.status).toBe(200);
    expect(same.body.data).toBeNull();
    expect(same.body.inventory.difference).toBe(0);
    expect((await api('/api/inventory/movements?limit=500', { token: t.owner })).body.data.length).toBe(moves0);
    expect((await api('/api/inventory/adjustments', { method: 'POST', token: t.owner, body: { productId: t.rawId, movementType: 'adjustment', countedQuantity: -1, notes: 'Inventaire' } })).status).toBe(400);
    expect((await api('/api/inventory/adjustments', { method: 'POST', token: t.owner, body: { productId: t.rawId, movementType: 'loss', countedQuantity: 1, notes: 'Casse' } })).status).toBe(400);
    expect((await api('/api/inventory/adjustments', { method: 'POST', token: t.owner, body: { productId: t.rawId, movementType: 'adjustment', notes: 'Rien' } })).status).toBe(400);
    expect(await stockOf(t)).toBe(s0);
  });
  it('ancien envoi (variation) toujours accepté ; le caissier ne fait pas d’inventaire', async () => {
    const t = tenants[country];
    const s0 = await stockOf(t);
    const old = await api('/api/inventory/adjustments', { method: 'POST', token: t.owner, body: { productId: t.rawId, movementType: 'loss', quantityDelta: 1, notes: 'Casse' } });
    expect(old.status).toBe(201);
    expect(await stockOf(t)).toBe(s0 - 1);
    expect((await api('/api/inventory/adjustments', { method: 'POST', token: t.cashier, body: { productId: t.rawId, movementType: 'adjustment', countedQuantity: 50, notes: 'Essai' } })).status).toBe(403);
  });
});

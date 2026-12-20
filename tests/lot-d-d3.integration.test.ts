import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

/**
 * Lot D (D3), Sénégal (FCFA) et Guinée (GNF) : tables et menu QR.
 *
 *  INSCRIPTION  le propriétaire dit combien de tables il a : « Table 1 » à « Table N » + un QR « À emporter » ;
 *               plus de 16 tables d'office ; une table supprimée ne revient pas toute seule
 *  CLIENT QR    nouveau restaurant : nom et téléphone du client demandés d'office
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
const PASSWORD = 'MotDePasseLotD3!2026';

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = { 'User-Agent': 'LotD3-Test/1.0' };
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
  companyId: string;
}
const tenants: Record<'SN' | 'GN', Tenant> = {} as any;
let seq = 0;

async function register(country: 'SN' | 'GN', extra: Record<string, unknown> = {}) {
  seq += 1;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: `Lot D3 ${country} ${seq}`,
      businessType: 'restaurant',
      currency: country === 'SN' ? 'XOF' : 'GNF',
      countryCode: country,
      email: `lotd3_${country}_${Date.now()}_${seq}@teranga.sn`,
      password: PASSWORD,
      fullName: `Propriétaire ${country}`,
      acceptTerms: true,
      ...extra,
    },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { owner: reg.body.data.token as string, companyId: reg.body.data.companyId as string };
}

const tablesOf = async (token: string) => (await api('/api/qr/tables', { token })).body.data as any[];

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-lotd3-'));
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
  for (const c of ['SN', 'GN'] as const) {
    const r = await register(c, { tableCount: 6 });
    tenants[c] = { country: c, ...r };
  }
}, 180_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe.each(['SN', 'GN'] as const)('INSCRIPTION (%s)', (country) => {
  it('6 tables demandées : « Table 1 » à « Table 6 » + le QR « À emporter », rien de plus', async () => {
    const list = await tablesOf(tenants[country].owner);
    const salle = list.filter((t) => t.table_type === 'table');
    expect(salle.map((t) => t.name).sort()).toEqual(['Table 1', 'Table 2', 'Table 3', 'Table 4', 'Table 5', 'Table 6']);
    expect(salle.every((t) => t.zone === 'Salle' && Number(t.seats) === 4 && t.is_active)).toBe(true);
    const takeaway = list.filter((t) => t.table_type === 'takeaway_qr');
    expect(takeaway.map((t) => t.name)).toEqual(['À emporter']);
    expect(list).toHaveLength(7);
  });
  it('0 table (vente à emporter seulement) : seul le QR « À emporter » est créé', async () => {
    const r = await register(country, { tableCount: 0 });
    const list = await tablesOf(r.owner);
    expect(list.map((t) => t.table_type)).toEqual(['takeaway_qr']);
  });
  it('plus de 40 tables ou nombre négatif : refusé', async () => {
    for (const tableCount of [41, -1]) {
      const reg = await api('/api/auth/register', {
        method: 'POST',
        body: { companyName: 'Trop', businessType: 'restaurant', countryCode: country, email: `lotd3_x_${Date.now()}_${tableCount}@teranga.sn`, password: PASSWORD, fullName: 'X Y', acceptTerms: true, tableCount },
      });
      expect(reg.status).toBe(400);
    }
  });
  it('toutes les tables supprimées : elles ne reviennent pas toutes seules', async () => {
    const r = await register(country, { tableCount: 2 });
    for (const t of await tablesOf(r.owner)) {
      expect((await api(`/api/qr/tables/${t.id}`, { method: 'DELETE', token: r.owner })).status).toBe(200);
    }
    expect(await tablesOf(r.owner)).toHaveLength(0);
    await api('/api/qr/settings', { token: r.owner });
    expect(await tablesOf(r.owner)).toHaveLength(0);
  });
});

describe.each(['SN', 'GN'] as const)('CLIENT QR (%s)', (country) => {
  it('nouveau restaurant : nom et téléphone du client demandés ; commande refusée sans eux', async () => {
    const t = tenants[country];
    const settings = (await api('/api/qr/settings', { token: t.owner })).body.data;
    expect(settings.require_customer_name).toBe(true);
    expect(settings.require_customer_phone).toBe(true);
    const prod = await api('/api/catalog/products', {
      method: 'POST',
      token: t.owner,
      body: { name: `Bissap ${country}`, productType: 'finished_good', unit: 'verre', sellingPrice: country === 'SN' ? 500 : 5000, costPrice: 0, inventoryTracking: 'none' },
    });
    expect(prod.status, JSON.stringify(prod.body)).toBe(201);
    const table = (await tablesOf(t.owner)).find((x) => x.name === 'Table 1');
    const order = (extra: Record<string, unknown>) =>
      api(`/api/public/qr/menu/${table.qr_token}/orders`, { method: 'POST', body: { orderType: 'dine_in', items: [{ productId: prod.body.data.id, quantity: 1 }], ...extra } });
    expect((await order({})).status).toBe(400);
    expect((await order({ customerName: 'Awa' })).status).toBe(400);
    const phone = country === 'SN' ? '+221771234567' : '+224622123456';
    expect((await order({ customerName: 'Awa', customerPhone: phone })).status).toBe(201);
  });
  it('restaurant existant (réglage créé sans la case) : rien n’est demandé tant que le propriétaire n’active pas', async () => {
    const r = await register(country, { tableCount: 1 });
    // Établissement antérieur à D3 : le réglage existait désactivé.
    await adminPoolRef!.query(`UPDATE public.qr_menu_settings SET require_customer_name = FALSE, require_customer_phone = FALSE WHERE company_id = $1`, [r.companyId]);
    const menuToken = (await tablesOf(r.owner)).find((x) => x.table_type === 'table').qr_token;
    const menu = (await api(`/api/public/qr/menu/${menuToken}`)).body.data;
    expect(menu.establishment.requireCustomerName).toBe(false);
    expect(menu.establishment.requireCustomerPhone).toBe(false);
    const on = await api('/api/qr/settings/customer-info', { method: 'PUT', token: r.owner, body: { requireCustomerName: true, requireCustomerPhone: true } });
    expect(on.status).toBe(200);
    const after = (await api(`/api/public/qr/menu/${menuToken}`)).body.data;
    expect(after.establishment.requireCustomerName).toBe(true);
    expect(after.establishment.requireCustomerPhone).toBe(true);
  });
});

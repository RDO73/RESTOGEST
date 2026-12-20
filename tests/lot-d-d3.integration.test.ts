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

async function createEmployee(ownerToken: string, rolePreset: string, label: string) {
  seq += 1;
  const email = `lotd3.${label}.${Date.now()}.${seq}@teranga.sn`;
  const created = await api('/api/staff', { method: 'POST', token: ownerToken, body: { fullName: `Employé ${label}`, email, password: PASSWORD, rolePreset } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const login = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return login.body.data.token as string;
}

describe.each(['SN', 'GN'] as const)('TABLES EN SÉRIE (%s)', (country) => {
  it('ajouter 3 tables : la numérotation continue (Table 7 à Table 9), zone et places choisies', async () => {
    const r = await register(country, { tableCount: 6 });
    const add = await api('/api/qr/tables/batch', { method: 'POST', token: r.owner, body: { count: 3, zone: 'Terrasse', seats: 2 } });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect(add.body.data.map((t: any) => t.name)).toEqual(['Table 7', 'Table 8', 'Table 9']);
    expect(add.body.data.map((t: any) => t.code)).toEqual(['T07', 'T08', 'T09']);
    expect(add.body.data.every((t: any) => t.zone === 'Terrasse' && Number(t.seats) === 2 && t.qr_token)).toBe(true);
    const tokens = new Set((await tablesOf(r.owner)).map((t) => t.qr_token));
    expect(tokens.size).toBe(10);
  });
  it('nombre absent, nul ou au-delà de la formule : refusé, rien n’est créé', async () => {
    const r = await register(country, { tableCount: 1 });
    const none = await api('/api/qr/tables/batch', { method: 'POST', token: r.owner, body: { count: 0 } });
    expect(none.status).toBe(400);
    expect(JSON.stringify(none.body)).toContain('count');
    await adminPoolRef!.query(`UPDATE public.company_subscriptions SET custom_max_tables = 5 WHERE company_id = $1`, [r.companyId]);
    const over = await api('/api/qr/tables/batch', { method: 'POST', token: r.owner, body: { count: 4 } });
    expect(over.status).toBe(403);
    expect(await tablesOf(r.owner)).toHaveLength(2);
  });
  it('modifier une table : nom, zone et places ; le QR code ne change pas', async () => {
    const t = tenants[country];
    const before = (await tablesOf(t.owner)).find((x) => x.name === 'Table 2');
    const put = await api(`/api/qr/tables/${before.id}`, { method: 'PUT', token: t.owner, body: { name: 'Terrasse 1', zone: 'Terrasse', seats: 6 } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const after = (await tablesOf(t.owner)).find((x) => x.id === before.id);
    expect([after.name, after.zone, Number(after.seats), after.qr_token]).toEqual(['Terrasse 1', 'Terrasse', 6, before.qr_token]);
  });
  it('supprimer une sélection : les tables sans commande partent, une table déjà utilisée est gardée', async () => {
    const r = await register(country, { tableCount: 3 });
    await api('/api/qr/settings/customer-info', { method: 'PUT', token: r.owner, body: { requireCustomerName: false, requireCustomerPhone: false } });
    const prod = await api('/api/catalog/products', {
      method: 'POST',
      token: r.owner,
      body: { name: `Thé ${country}`, productType: 'finished_good', unit: 'tasse', sellingPrice: country === 'SN' ? 300 : 3000, costPrice: 0, inventoryTracking: 'none' },
    });
    const list = (await tablesOf(r.owner)).filter((x) => x.table_type === 'table');
    const used = list.find((x) => x.name === 'Table 1');
    const order = await api(`/api/public/qr/menu/${used.qr_token}/orders`, { method: 'POST', body: { orderType: 'dine_in', items: [{ productId: prod.body.data.id, quantity: 1 }] } });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    const del = await api('/api/qr/tables/delete-many', { method: 'POST', token: r.owner, body: { ids: list.map((x) => x.id) } });
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect(del.body.data.deleted).toBe(2);
    expect(del.body.data.kept).toEqual([{ id: used.id, name: 'Table 1' }]);
    const left = (await tablesOf(r.owner)).filter((x) => x.table_type === 'table');
    expect(left.map((x) => x.name)).toEqual(['Table 1']);
    expect((await api('/api/qr/tables/delete-many', { method: 'POST', token: r.owner, body: { ids: [] } })).status).toBe(400);
  });
  it('une table d’un autre restaurant n’est ni supprimée ni modifiée', async () => {
    const t = tenants[country];
    const other = tenants[country === 'SN' ? 'GN' : 'SN'];
    const foreign = (await tablesOf(other.owner)).find((x) => x.name === 'Table 3');
    const del = await api('/api/qr/tables/delete-many', { method: 'POST', token: t.owner, body: { ids: [foreign.id] } });
    expect(del.status).toBe(200);
    expect(del.body.data.deleted).toBe(0);
    expect((await api(`/api/qr/tables/${foreign.id}`, { method: 'PUT', token: t.owner, body: { name: 'Piratée' } })).status).toBe(404);
    expect((await tablesOf(other.owner)).find((x) => x.id === foreign.id).name).toBe('Table 3');
  });
  it('droits : le gérant ajoute et supprime ; le caissier voit les tables mais ne peut rien changer', async () => {
    const t = tenants[country];
    const manager = await createEmployee(t.owner, 'manager', `gerant-${country}`);
    const cashier = await createEmployee(t.owner, 'cashier', `caissier-${country}`);
    const add = await api('/api/qr/tables/batch', { method: 'POST', token: manager, body: { count: 1 } });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect((await tablesOf(cashier)).length).toBeGreaterThan(0);
    expect((await api('/api/qr/tables/batch', { method: 'POST', token: cashier, body: { count: 1 } })).status).toBe(403);
    expect((await api('/api/qr/tables/delete-many', { method: 'POST', token: cashier, body: { ids: [add.body.data[0].id] } })).status).toBe(403);
    expect((await api(`/api/qr/tables/${add.body.data[0].id}`, { method: 'PUT', token: cashier, body: { name: 'X' } })).status).toBe(403);
    const del = await api('/api/qr/tables/delete-many', { method: 'POST', token: manager, body: { ids: [add.body.data[0].id] } });
    expect(del.body.data.deleted).toBe(1);
  });
});

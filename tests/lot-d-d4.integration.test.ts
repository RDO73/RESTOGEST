import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

/**
 * Lot D (D4), Sénégal (FCFA) et Guinée (GNF) : catalogue, « Épuisé aujourd'hui », ingrédients des recettes.
 *
 *  MIG-020      migration additive (ordre des catégories, épuisé jusqu'à 5 h), retour arrière sans perte
 */
let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
const PASSWORD = 'MotDePasseLotD4!2026';

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = { 'User-Agent': 'LotD4-Test/1.0' };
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
  k: number;
}
const tenants: Record<'SN' | 'GN', Tenant> = {} as any;
let applyMigrationsRef: ((pool: IDbPool) => Promise<unknown>) | null = null;
let seq = 0;

async function register(country: 'SN' | 'GN') {
  seq += 1;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: `Lot D4 ${country} ${seq}`,
      businessType: 'restaurant',
      currency: country === 'SN' ? 'XOF' : 'GNF',
      countryCode: country,
      email: `lotd4_${country}_${Date.now()}_${seq}@teranga.sn`,
      password: PASSWORD,
      fullName: `Propriétaire ${country}`,
      acceptTerms: true,
      tableCount: 3,
    },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { owner: reg.body.data.token as string, companyId: reg.body.data.companyId as string };
}

async function createEmployee(ownerToken: string, rolePreset: string, label: string) {
  seq += 1;
  const email = `lotd4.${label}.${Date.now()}.${seq}@teranga.sn`;
  const created = await api('/api/staff', { method: 'POST', token: ownerToken, body: { fullName: `Employé ${label}`, email, password: PASSWORD, rolePreset } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const login = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return login.body.data.token as string;
}

async function product(token: string, body: Record<string, unknown>) {
  const r = await api('/api/catalog/products', {
    method: 'POST',
    token,
    body: { productType: 'finished_good', unit: 'plat', sellingPrice: 0, costPrice: 0, inventoryTracking: 'none', ...body },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data;
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-lotd4-'));
    process.env.PGLITE_DATA_DIR = tempDataDir;
  }
  const [{ app }, { adminPool, appPool }, { applyMigrations }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
  ]);
  adminPoolRef = adminPool;
  appPoolRef = appPool;
  applyMigrationsRef = applyMigrations as any;
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${(server.address() as any).port}`;
      resolve();
    });
  });
  for (const c of ['SN', 'GN'] as const) tenants[c] = { country: c, ...(await register(c)), k: c === 'SN' ? 1 : 10 };
}, 180_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('MIG-020', () => {
  it('additive : colonnes ajoutées, lignes existantes inchangées ; retour arrière puis réapplication sans perte', async () => {
    const dir = path.resolve(__dirname, '../src/schema/migrations');
    const sql = fs.readFileSync(path.join(dir, '020_catalog_order_and_sold_out.sql'), 'utf8');
    const rollback = fs.readFileSync(path.join(dir, 'rollback_020_catalog_order_and_sold_out.sql'), 'utf8');
    expect(sql).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE)\b/i);
    expect(rollback).toMatch(/DERNIER RECOURS/);
    expect(rollback).toMatch(/PERTE DE DONNÉES/);
    expect(rollback).not.toMatch(/DROP TABLE/);
    expect(rollback).not.toMatch(/DELETE FROM public\.(?!schema_migrations)/);
    const t = tenants.SN;
    await product(t.owner, { name: 'Plat témoin MIG', sellingPrice: 2500 });
    const cols = async () => (await adminPoolRef!.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE (table_name = 'categories' AND column_name = 'sort_order') OR (table_name = 'products' AND column_name = 'sold_out_until')
       ORDER BY 1`)).rows.map((r: any) => `${r.table_name}.${r.column_name}`);
    expect(await cols()).toEqual(['categories.sort_order', 'products.sold_out_until']);
    const counts = async () => (await adminPoolRef!.query(
      `SELECT (SELECT COUNT(*) FROM public.products)::INT AS p, (SELECT COUNT(*) FROM public.categories)::INT AS c,
              (SELECT COUNT(*) FROM public.sales)::INT AS s, (SELECT COUNT(*) FROM public.audit_logs)::INT AS a`)).rows[0];
    const before = await counts();
    expect((await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.products WHERE sold_out_until IS NOT NULL`)).rows[0].n).toBe(0);
    await (adminPoolRef as any).exec(rollback);
    expect(await cols()).toEqual([]);
    expect((await adminPoolRef!.query(`SELECT 1 FROM public.schema_migrations WHERE filename = '020_catalog_order_and_sold_out.sql'`)).rows).toHaveLength(0);
    expect(await counts()).toEqual(before);
    await (adminPoolRef as any).exec(sql);
    await (adminPoolRef as any).exec(sql);
    await applyMigrationsRef!(adminPoolRef!);
    expect((await adminPoolRef!.query(`SELECT 1 FROM public.schema_migrations WHERE filename = '020_catalog_order_and_sold_out.sql'`)).rows).toHaveLength(1);
    expect(await cols()).toEqual(['categories.sort_order', 'products.sold_out_until']);
    expect(await counts()).toEqual(before);
  });
});

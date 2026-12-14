import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

// Étape 3 (E2) : première connexion d'un compte au mot de passe provisoire (voir le module).
const api = withFirstLogin(apiRaw);

/**
 * Prix libre : un prix d'article différent du catalogue n'est accepté que d'un compte disposant de
 * sales:discount_override (ajout d'un article à un ticket comme vente express). Pour tous les autres,
 * le serveur refuse avec une erreur claire (PRICE_OVERRIDE_NOT_ALLOWED, champ unitPrice) ;
 * envoyer le prix du catalogue, ou ne pas envoyer de prix, reste accepté.
 */

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
let owner = { token: '', email: '', companyId: '' };
const PASSWORD = 'MotDePassePrix!2026';

async function apiRaw(urlPath: string, opts: { method?: string; token?: string; body?: any } = {}) {
  const headers: Record<string, string> = {};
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
  return { status: res.status, body };
}

const fieldOf = (body: any, name: string) => (body?.fields || []).find((f: any) => f.field === name)?.message;
const errCode = (body: any) => body?.error?.code ?? body?.code;

let seq = 0;
async function createStaff(label: string, spec: Record<string, unknown>) {
  seq += 1;
  const email = `prix.${label}.${Date.now()}.${seq}@teranga.sn`;
  const created = await api('/api/staff', {
    method: 'POST',
    token: owner.token,
    body: { fullName: `Employé ${label}`, email, password: PASSWORD, ...spec },
  });
  expect(created.status).toBe(201);
  const login = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return login.body.data.token as string;
}

async function createProduct(name: string, sellingPrice: number) {
  const r = await api('/api/catalog/products', {
    method: 'POST',
    token: owner.token,
    body: { name, productType: 'finished_good', inventoryTracking: 'none', sellingPrice, costPrice: 100, unit: 'part' },
  });
  expect(r.status).toBe(201);
  return r.body.data.id as string;
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-prix-'));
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
  const email = `prix.proprio.${Date.now()}@teranga.sn`;
  const r = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: 'Restaurant Prix',
      businessType: 'restaurant',
      currency: 'XOF',
      countryCode: 'SN',
      email,
      password: PASSWORD,
      fullName: 'Propriétaire Prix',
      acceptTerms: true,
    },
  });
  expect(r.status).toBe(201);
  owner = { token: r.body.data.token, email, companyId: r.body.data.companyId };
  await adminPool.query(`UPDATE public.company_subscriptions SET custom_max_users = 500`);
  expect((await api('/api/cash/sessions/open', { method: 'POST', token: owner.token, body: { openingAmount: 5000 } })).status).toBe(201);
}, 90_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

const express = (token: string, items: any[], amount: number) =>
  api('/api/sales/express', { method: 'POST', token, body: { items, paymentMethod: 'cash', amount, tenderedAmount: amount } });

describe('Prix libre réservé à sales:discount_override', () => {
  it('ajout d’un article à un ticket : caissier refusé au-dessous comme au-dessus du catalogue, prix catalogue accepté', async () => {
    const yassa = await createProduct('Yassa Poulet Prix', 3000);
    const cashier = await createStaff('caissier', { rolePreset: 'cashier' });
    const sale = await api('/api/sales', { method: 'POST', token: cashier, body: {} });
    expect(sale.status).toBe(201);
    const saleId = sale.body.data.id;

    for (const unitPrice of [1, 2500, 3500]) {
      const r = await api(`/api/sales/${saleId}/items`, { method: 'POST', token: cashier, body: { productId: yassa, quantity: 1, unitPrice } });
      expect(r.status).toBe(403);
      expect(errCode(r.body)).toBe('PRICE_OVERRIDE_NOT_ALLOWED');
      expect(fieldOf(r.body, 'unitPrice')).toMatch(/prix du catalogue \(3000\).*Seul un gérant/);
    }
    expect((await api(`/api/sales/${saleId}`, { token: cashier })).body.data.items).toHaveLength(0);

    // Ce qu'envoie la caisse : le prix du catalogue (ou aucun prix)
    const same = await api(`/api/sales/${saleId}/items`, { method: 'POST', token: cashier, body: { productId: yassa, quantity: 2, unitPrice: 3000 } });
    expect(same.status).toBe(201);
    expect(Number(same.body.data.unit_price)).toBe(3000);
    const none = await api(`/api/sales/${saleId}/items`, { method: 'POST', token: cashier, body: { productId: yassa, quantity: 1 } });
    expect(none.status).toBe(201);
    expect(Number(none.body.data.unit_price)).toBe(3000);
    expect((await api(`/api/sales/${saleId}`, { token: cashier })).body.data.computedTotals.totalDue).toBe(9000);

    // Un serveur (waiter) non plus ne peut pas changer le prix
    const waiter = await createStaff('serveur', { rolePreset: 'waiter' });
    const ws = await api('/api/sales', { method: 'POST', token: waiter, body: {} });
    expect(ws.status).toBe(201);
    const w = await api(`/api/sales/${ws.body.data.id}/items`, { method: 'POST', token: waiter, body: { productId: yassa, quantity: 1, unitPrice: 100 } });
    expect(w.status).toBe(403);
    expect(errCode(w.body)).toBe('PRICE_OVERRIDE_NOT_ALLOWED');
  });

  it('ajout d’un article : propriétaire et compte disposant de sales:discount_override peuvent fixer un autre prix', async () => {
    const tiep = await createProduct('Thiep Prix Libre', 4000);
    const sale = await api('/api/sales', { method: 'POST', token: owner.token, body: {} });
    const r = await api(`/api/sales/${sale.body.data.id}/items`, { method: 'POST', token: owner.token, body: { productId: tiep, quantity: 2, unitPrice: 3500 } });
    expect(r.status).toBe(201);
    expect(Number(r.body.data.unit_price)).toBe(3500);
    expect(Number(r.body.data.subtotal)).toBe(7000);

    const chef = await createStaff('chef-caisse', {
      roleName: 'Chef de caisse (prix)',
      permissions: { 'pos:read': true, 'pos:write': true, 'pos:pay': true, 'sales:discount_override': true },
    });
    const s2 = await api('/api/sales', { method: 'POST', token: chef, body: {} });
    expect(s2.status).toBe(201);
    const r2 = await api(`/api/sales/${s2.body.data.id}/items`, { method: 'POST', token: chef, body: { productId: tiep, quantity: 1, unitPrice: 4500 } });
    expect(r2.status).toBe(201);
    expect(Number(r2.body.data.unit_price)).toBe(4500);
  });

  it('vente express : caissier refusé avec un prix différent (aucune vente créée), accepté au prix du catalogue', async () => {
    const bissap = await createProduct('Bissap Prix', 1000);
    const cashier = await createStaff('caissier-express', { rolePreset: 'cashier' });
    const before = (await api('/api/sales?limit=200', { token: owner.token })).body.data.length;

    const denied = await express(cashier, [{ productId: bissap, quantity: 3, unitPrice: 500 }], 1500);
    expect(denied.status).toBe(403);
    expect(errCode(denied.body)).toBe('PRICE_OVERRIDE_NOT_ALLOWED');
    expect(fieldOf(denied.body, 'unitPrice')).toMatch(/Bissap Prix/);
    expect((await api('/api/sales?limit=200', { token: owner.token })).body.data.length).toBe(before);

    const ok = await express(cashier, [{ productId: bissap, quantity: 3, unitPrice: 1000 }], 3000);
    expect(ok.status).toBe(201);
    expect(ok.body.data.totals.totalAmount).toBe(3000);
    expect(ok.body.data.items[0].unitPrice).toBe(1000);
  });

  it('vente express : le propriétaire peut vendre à un autre prix', async () => {
    const jus = await createProduct('Jus Gingembre Prix', 1500);
    const ok = await express(owner.token, [{ productId: jus, quantity: 2, unitPrice: 1200 }], 2400);
    expect(ok.status).toBe(201);
    expect(ok.body.data.totals.totalAmount).toBe(2400);
    expect(ok.body.data.items[0].unitPrice).toBe(1200);
  });
});

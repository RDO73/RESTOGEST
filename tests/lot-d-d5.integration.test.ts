import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

/**
 * Lot D (D5), Sénégal (FCFA) et Guinée (GNF).
 *
 *  TABLE PAYÉE  une commande QR payée (elle-même, ou son ticket validé en caisse) ne compte plus dans le
 *               « Montant en cours » ; la table sait combien de commandes payées attendent d'être libérées ;
 *               « Libérer » clôture aussi les commandes payées
 *  MESSAGES     statuts écrits en français (jamais « rejected », « completed »)
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
const PASSWORD = 'MotDePasseLotD5!2026';

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = { 'User-Agent': 'LotD5-Test/1.0' };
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
  price: number;
  productId: string;
  phone: string;
}
const tenants: Record<'SN' | 'GN', Tenant> = {} as any;

const tablesOf = async (token: string) => (await api('/api/qr/tables', { token })).body.data as any[];
const tableNamed = async (t: Tenant, name: string) => (await tablesOf(t.owner)).find((x) => x.name === name);

async function qrOrder(t: Tenant, tableName: string, qty = 1) {
  const table = await tableNamed(t, tableName);
  const r = await api(`/api/public/qr/menu/${table.qr_token}/orders`, {
    method: 'POST',
    body: { orderType: 'dine_in', items: [{ productId: t.productId, quantity: qty }], customerName: 'Awa', customerPhone: t.phone },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const list = (await api('/api/qr/orders?limit=50', { token: t.owner })).body.data.orders as any[];
  return list.find((o) => o.table_id === table.id && o.status === 'received') || list[0];
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-lotd5-'));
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
  let seq = 0;
  for (const c of ['SN', 'GN'] as const) {
    seq += 1;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: {
        companyName: `Lot D5 ${c}`,
        businessType: 'restaurant',
        currency: c === 'SN' ? 'XOF' : 'GNF',
        countryCode: c,
        email: `lotd5_${c}_${Date.now()}_${seq}@teranga.sn`,
        password: PASSWORD,
        fullName: `Propriétaire ${c}`,
        acceptTerms: true,
        tableCount: 3,
      },
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    const owner = reg.body.data.token as string;
    const price = c === 'SN' ? 4500 : 45000;
    const prod = await api('/api/catalog/products', {
      method: 'POST',
      token: owner,
      body: { name: `Poulet Yassa ${c}`, productType: 'finished_good', unit: 'plat', sellingPrice: price, costPrice: 0, inventoryTracking: 'none' },
    });
    expect(prod.status, JSON.stringify(prod.body)).toBe(201);
    const open = await api('/api/cash/sessions/open', { method: 'POST', token: owner, body: { openingAmount: c === 'SN' ? 5000 : 50000 } });
    expect(open.status, JSON.stringify(open.body)).toBe(201);
    tenants[c] = { country: c, owner, price, productId: prod.body.data.id, phone: c === 'SN' ? '+221771234567' : '+224622123456' };
  }
}, 180_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe.each(['SN', 'GN'] as const)('TABLE PAYÉE (%s)', (country) => {
  it('commande payée sur la commande QR : hors du montant en cours, la table attend d’être libérée', async () => {
    const t = tenants[country];
    const order = await qrOrder(t, 'Table 1');
    let tb = await tableNamed(t, 'Table 1');
    expect(Number(tb.session_amount)).toBe(t.price);
    expect(Number(tb.paid_open_orders_count)).toBe(0);

    const pay = await api(`/api/qr/orders/${order.id}/pay`, { method: 'POST', token: t.owner, body: { paymentMethod: 'cash', amount: t.price } });
    expect(pay.status, JSON.stringify(pay.body)).toBe(200);
    tb = await tableNamed(t, 'Table 1');
    expect(Number(tb.session_amount)).toBe(0);
    expect(Number(tb.paid_open_orders_count)).toBe(1);
    expect(Number(tb.paid_open_amount)).toBe(t.price);
  });

  it('ticket validé en caisse (commande QR restée « non payée ») : compté comme payé', async () => {
    const t = tenants[country];
    const order = await qrOrder(t, 'Table 2', 2);
    const acc = await api(`/api/qr/orders/${order.id}/status`, { method: 'POST', token: t.owner, body: { status: 'accepted' } });
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    const linked = ((await api('/api/qr/orders?limit=50', { token: t.owner })).body.data.orders as any[]).find((o) => o.id === order.id);
    expect(linked.linked_sale_id).toBeTruthy();
    let tb = await tableNamed(t, 'Table 2');
    expect(Number(tb.session_amount)).toBe(2 * t.price);

    const checkout = await api(`/api/sales/${linked.linked_sale_id}/checkout-express`, {
      method: 'POST',
      token: t.owner,
      body: { paymentMethod: 'cash', amount: 2 * t.price, tenderedAmount: 2 * t.price },
    });
    expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);
    const after = ((await api('/api/qr/orders?limit=50', { token: t.owner })).body.data.orders as any[]).find((o) => o.id === order.id);
    expect(after.payment_status).not.toBe('paid'); // la commande QR garde « non payée » : son ticket validé suffit
    tb = await tableNamed(t, 'Table 2');
    expect(Number(tb.session_amount)).toBe(0);
    expect(Number(tb.paid_open_orders_count)).toBe(1);
    expect(Number(tb.paid_open_amount)).toBe(2 * t.price);
  });

  it('une commande payée et une autre pas encore : seul le reste à payer compte', async () => {
    const t = tenants[country];
    await qrOrder(t, 'Table 1');
    const tb = await tableNamed(t, 'Table 1');
    expect(Number(tb.session_amount)).toBe(t.price);
    expect(Number(tb.paid_open_orders_count)).toBe(1);
  });

  it('« Libérer » : la commande payée part avec la table (même si elle n’est pas marquée servie)', async () => {
    const t = tenants[country];
    const tb = await tableNamed(t, 'Table 2');
    const close = await api(`/api/qr/tables/${tb.id}/close-session`, { method: 'POST', token: t.owner, body: {} });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    const freed = await tableNamed(t, 'Table 2');
    expect(freed.current_status).toBe('free');
    expect(Number(freed.session_amount)).toBe(0);
    expect(Number(freed.paid_open_orders_count)).toBe(0);
    expect(Number(freed.active_orders_count)).toBe(0);
    // L'historique des commandes est gardé
    const hist = ((await api(`/api/qr/orders?limit=50&tableId=${tb.id}`, { token: t.owner })).body.data.orders as any[]);
    expect(hist.length).toBeGreaterThanOrEqual(1);
  });

  it('« Libérer » ne clôture pas une commande ni payée ni servie (elle reste comptée)', async () => {
    const t = tenants[country];
    const tb = await tableNamed(t, 'Table 1');
    const close = await api(`/api/qr/tables/${tb.id}/close-session`, { method: 'POST', token: t.owner, body: {} });
    expect(close.status).toBe(200);
    const after = await tableNamed(t, 'Table 1');
    expect(Number(after.session_amount)).toBe(t.price);
    expect(Number(after.paid_open_orders_count)).toBe(0);
  });
});

describe.each(['SN', 'GN'] as const)('MESSAGES EN FRANÇAIS (%s)', (country) => {
  it('commande refusée : « Cette commande est déjà refusée. » et motif d’annulation en français', async () => {
    const t = tenants[country];
    const order = await qrOrder(t, 'Table 3');
    await api(`/api/qr/orders/${order.id}/status`, { method: 'POST', token: t.owner, body: { status: 'accepted' } });
    const rej = await api(`/api/qr/orders/${order.id}/status`, { method: 'POST', token: t.owner, body: { status: 'rejected' } });
    expect(rej.status, JSON.stringify(rej.body)).toBe(200);
    const again = await api(`/api/qr/orders/${order.id}/status`, { method: 'POST', token: t.owner, body: { status: 'cancelled' } });
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain('Cette commande est déjà refusée.');
    expect(again.text).not.toMatch(/rejected|cancelled/);
    const sale = ((await api('/api/qr/orders?limit=50', { token: t.owner })).body.data.orders as any[]).find((o) => o.id === order.id);
    const detail = await api(`/api/sales/${sale.linked_sale_id}`, { token: t.owner });
    const reason = JSON.stringify(detail.body);
    expect(reason).toContain('Commande QR refusée');
    expect(reason).not.toContain('Commande QR rejected');
  });

  it('encaisser une vente annulée : statut en français', async () => {
    const t = tenants[country];
    const sale = ((await api('/api/qr/orders?limit=50', { token: t.owner })).body.data.orders as any[]).find((o) => o.status === 'rejected');
    const pay = await api(`/api/sales/${sale.linked_sale_id}/payments`, { method: 'POST', token: t.owner, body: { amount: t.price, paymentMethod: 'cash' } });
    expect(pay.status).toBeGreaterThanOrEqual(400);
    expect(pay.text).not.toMatch(/«\s*(cancelled|completed|pending)\s*»|statut actuel : (cancelled|completed)/);
    expect(pay.text).toMatch(/annulée/);
  });

  it('ajout de tables : « 1 table ajoutée » / « 2 tables ajoutées » (plus de « (s) »)', async () => {
    const t = tenants[country];
    const one = await api('/api/qr/tables/batch', { method: 'POST', token: t.owner, body: { count: 1 } });
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    expect(one.body.message).toBe('1 table ajoutée');
    const two = await api('/api/qr/tables/batch', { method: 'POST', token: t.owner, body: { count: 2 } });
    expect(two.body.message).toBe('2 tables ajoutées');
  });
});

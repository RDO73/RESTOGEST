import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

/**
 * Lot D (D4), Sénégal (FCFA) et Guinée (GNF) : catalogue, « Indisponible », quantité disponible, ingrédients des recettes.
 *
 *  MIG-020      migration additive (ordre des catégories, indisponible, quantité disponible), retour arrière sans perte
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

/** Un gérant et un caissier par restaurant, partagés entre les tests (le forfait d'essai limite l'équipe). */
const sharedStaff: Record<string, string> = {};
async function sharedEmployee(t: Tenant, rolePreset: 'manager' | 'cashier') {
  const key = `${t.country}:${rolePreset}`;
  if (!sharedStaff[key]) sharedStaff[key] = await createEmployee(t.owner, rolePreset, `${rolePreset}-avail-${t.country}`);
  return sharedStaff[key];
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
    const sql = fs.readFileSync(path.join(dir, '020_catalog_order_and_availability.sql'), 'utf8');
    const rollback = fs.readFileSync(path.join(dir, 'rollback_020_catalog_order_and_availability.sql'), 'utf8');
    expect(sql).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE)\b/i);
    expect(rollback).toMatch(/DERNIER RECOURS/);
    expect(rollback).toMatch(/PERTE DE DONNÉES/);
    expect(rollback).not.toMatch(/DROP TABLE/);
    expect(rollback).not.toMatch(/DELETE FROM public\.(?!schema_migrations)/);
    const t = tenants.SN;
    await product(t.owner, { name: 'Plat témoin MIG', sellingPrice: 2500 });
    const cols = async () => (await adminPoolRef!.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE (table_name = 'categories' AND column_name = 'sort_order')
          OR (table_name = 'products' AND column_name IN ('is_unavailable', 'available_quantity', 'available_quantity_set_at'))
       ORDER BY 1, 2`)).rows.map((r: any) => `${r.table_name}.${r.column_name}`);
    expect(await cols()).toEqual(['categories.sort_order', 'products.available_quantity', 'products.available_quantity_set_at', 'products.is_unavailable']);
    const counts = async () => (await adminPoolRef!.query(
      `SELECT (SELECT COUNT(*) FROM public.products)::INT AS p, (SELECT COUNT(*) FROM public.categories)::INT AS c,
              (SELECT COUNT(*) FROM public.sales)::INT AS s, (SELECT COUNT(*) FROM public.audit_logs)::INT AS a`)).rows[0];
    const before = await counts();
    expect((await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.products WHERE is_unavailable OR available_quantity IS NOT NULL`)).rows[0].n).toBe(0);
    await (adminPoolRef as any).exec(rollback);
    expect(await cols()).toEqual([]);
    expect((await adminPoolRef!.query(`SELECT 1 FROM public.schema_migrations WHERE filename = '020_catalog_order_and_availability.sql'`)).rows).toHaveLength(0);
    expect(await counts()).toEqual(before);
    await (adminPoolRef as any).exec(sql);
    await (adminPoolRef as any).exec(sql);
    await applyMigrationsRef!(adminPoolRef!);
    expect((await adminPoolRef!.query(`SELECT 1 FROM public.schema_migrations WHERE filename = '020_catalog_order_and_availability.sql'`)).rows).toHaveLength(1);
    expect(await cols()).toEqual(['categories.sort_order', 'products.available_quantity', 'products.available_quantity_set_at', 'products.is_unavailable']);
    expect(await counts()).toEqual(before);
  });
});

describe('AVAIL : « Indisponible » à la main, sans aucun retour automatique', () => {
  it('aucune heure de retour dans la base : seul « Remettre en vente » rend le produit', async () => {
    const cols = (await adminPoolRef!.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'products'
         AND column_name IN ('sold_out_until', 'is_unavailable', 'available_quantity', 'available_quantity_set_at') ORDER BY 1`)).rows.map((r: any) => r.column_name);
    expect(cols).toEqual(['available_quantity', 'available_quantity_set_at', 'is_unavailable']);
  });

  for (const country of ['SN', 'GN'] as const) {
    it(`${country} : caisse et menu QR refusent le produit indisponible ; droits ; historique ; remise en vente à la main`, async () => {
      const t = tenants[country];
      const dish = await product(t.owner, { name: `Thieboudienne ${country}`, sellingPrice: 3000 * t.k });
      const other = await product(t.owner, { name: `Bissap ${country}`, sellingPrice: 500 * t.k, unit: 'verre' });
      const manager = await sharedEmployee(t, 'manager');
      const cashier = await sharedEmployee(t, 'cashier');
      const setAvail = (token: string, id: string, body: Record<string, unknown>) =>
        api(`/api/catalog/products/${id}/availability`, { method: 'PUT', token, body });

      // Droits : comme la modification du catalogue (propriétaire et gérant ; le caissier ne peut pas)
      expect((await setAvail(cashier, dish.id, { unavailable: true })).status).toBe(403);
      const mark = await setAvail(manager, dish.id, { unavailable: true });
      expect(mark.status, JSON.stringify(mark.body)).toBe(200);
      expect(mark.body.message).toBe(`« Thieboudienne ${country} » est indisponible. Il revient en vente quand vous cliquez sur « Remettre en vente ».`);
      expect(mark.body.data).toMatchObject({ is_unavailable: true, is_unavailable_manual: true, available_quantity: null });
      expect(JSON.stringify(mark.body)).not.toMatch(/5 h|until/);

      // Liste des produits : vue par la caisse (caissier compris)
      const list = await api('/api/catalog/products?sellableOnly=true', { token: cashier });
      expect(list.body.data.find((p: any) => p.id === dish.id).is_unavailable).toBe(true);
      expect(list.body.data.find((p: any) => p.id === other.id).is_unavailable).toBe(false);

      // Caisse : vente rapide et ajout à un ticket refusés, message clair
      const open = await api('/api/cash/sessions/open', { method: 'POST', token: t.owner, body: { openingAmount: 0 } });
      expect([200, 201, 409]).toContain(open.status);
      const express = (id: string, price: number, quantity = 1) => api('/api/sales/express', {
        method: 'POST', token: cashier,
        body: { items: [{ productId: id, quantity }], paymentMethod: 'cash', amount: price * quantity, tenderedAmount: price * quantity },
      });
      const refused = await express(dish.id, 3000 * t.k);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('PRODUCT_UNAVAILABLE');
      expect(refused.body.error.message).toBe(`« Thieboudienne ${country} » est indisponible. Il revient en vente quand le propriétaire ou le gérant clique sur « Remettre en vente ».`);
      expect((await express(other.id, 500 * t.k)).status).toBe(201);
      const sale = await api('/api/sales', { method: 'POST', token: cashier, body: {} });
      expect(sale.status, JSON.stringify(sale.body)).toBe(201);
      const add = await api(`/api/sales/${sale.body.data.id}/items`, { method: 'POST', token: cashier, body: { productId: dish.id, quantity: 1 } });
      expect(add.status).toBe(409);
      expect(add.body.error.code).toBe('PRODUCT_UNAVAILABLE');

      // Menu QR : visible mais « Indisponible », commande refusée
      const tables = await api('/api/qr/tables', { token: t.owner });
      const qrToken = String(tables.body.data.find((x: any) => x.public_menu_path)?.public_menu_path || '').split('/').pop();
      const menu = await api(`/api/public/qr/menu/${qrToken}`);
      expect(menu.status).toBe(200);
      const findIn = (m: any, id: string) => (m.body.data.products || []).find((p: any) => p.id === id);
      expect(findIn(menu, dish.id)).toMatchObject({ isUnavailable: true, isAvailable: false });
      expect(findIn(menu, other.id).isAvailable).toBe(true);
      const order = (items: Array<{ productId: string; quantity: number }>) => api(`/api/public/qr/menu/${qrToken}/orders`, {
        method: 'POST', body: { orderType: 'dine_in', items, customerName: 'Awa', customerPhone: '+221770000000' },
      });
      const qrRefused = await order([{ productId: dish.id, quantity: 1 }]);
      expect(qrRefused.status).toBe(409);
      expect(qrRefused.body.error.code).toBe('PRODUCT_UNAVAILABLE');

      // Jamais de retour automatique : le temps qui passe ne change rien (aucune heure enregistrée)
      expect((await adminPoolRef!.query(`SELECT is_unavailable FROM public.products WHERE id = $1`, [dish.id])).rows[0].is_unavailable).toBe(true);

      // Historique : une ligne lisible ; remettre « Indisponible » deux fois n'en écrit pas une seconde
      expect((await setAvail(t.owner, dish.id, { unavailable: true })).status).toBe(200);
      const audit = await adminPoolRef!.query(
        `SELECT old_values, new_values FROM public.audit_logs WHERE company_id = $1 AND action = 'catalog.product_availability' AND record_id = $2 ORDER BY created_at`,
        [t.companyId, dish.id]);
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0].old_values.availability).toBe('En vente');
      expect(audit.rows[0].new_values.availability).toBe('Indisponible');

      // Remis en vente à la main (gérant)
      const back = await setAvail(manager, dish.id, { unavailable: false });
      expect(back.status).toBe(200);
      expect(back.body.message).toBe(`« Thieboudienne ${country} » est en vente.`);
      expect((await express(dish.id, 3000 * t.k)).status).toBe(201);
      expect((await order([{ productId: dish.id, quantity: 1 }])).status).toBe(201);

      // Seuls les produits vendus peuvent être « Indisponible »
      const raw = await product(t.owner, { name: `Riz ${country}`, productType: 'raw_material', unit: 'kg', inventoryTracking: 'direct' });
      const notSellable = await setAvail(t.owner, raw.id, { unavailable: true });
      expect(notSellable.status).toBe(400);
      expect(notSellable.body.error.code).toBe('NOT_SELLABLE');
    }, 120_000);

    it(`${country} : quantité disponible : baisse à chaque vente (caisse et menu QR), à 0 indisponible, rendue si on retire ou annule`, async () => {
      const t = tenants[country];
      const price = 2500 * t.k;
      const dish = await product(t.owner, { name: `Yassa ${country}`, sellingPrice: price });
      const manager = await sharedEmployee(t, 'manager');
      const cashier = await sharedEmployee(t, 'cashier');
      const setAvail = (token: string, body: Record<string, unknown>) =>
        api(`/api/catalog/products/${dish.id}/availability`, { method: 'PUT', token, body });
      const remaining = async () => {
        const r = (await api('/api/catalog/products?sellableOnly=true', { token: cashier })).body.data.find((p: any) => p.id === dish.id);
        return { left: r.available_remaining, unavailable: r.is_unavailable, manual: r.is_unavailable_manual };
      };
      const open = await api('/api/cash/sessions/open', { method: 'POST', token: t.owner, body: { openingAmount: 0 } });
      expect([200, 201, 409]).toContain(open.status);
      const express = (quantity: number) => api('/api/sales/express', {
        method: 'POST', token: cashier,
        body: { items: [{ productId: dish.id, quantity }], paymentMethod: 'cash', amount: price * quantity, tenderedAmount: price * quantity },
      });
      const tables = await api('/api/qr/tables', { token: t.owner });
      const qrToken = String(tables.body.data.find((x: any) => x.public_menu_path)?.public_menu_path || '').split('/').pop();
      const order = (items: Array<{ productId: string; quantity: number }>) => api(`/api/public/qr/menu/${qrToken}/orders`, {
        method: 'POST', body: { orderType: 'dine_in', items, customerName: 'Moussa', customerPhone: '+224620000000' },
      });
      const menuItem = async () => ((await api(`/api/public/qr/menu/${qrToken}`)).body.data.products || []).find((p: any) => p.id === dish.id);

      // Sans nombre : vente normale
      expect(await remaining()).toEqual({ left: null, unavailable: false, manual: false });
      expect((await express(1)).status).toBe(201);

      // Le caissier ne peut pas écrire le nombre ; le gérant oui ; un nombre négatif est refusé
      expect((await setAvail(cashier, { availableQuantity: 5 })).status).toBe(403);
      expect((await setAvail(manager, { availableQuantity: -1 })).status).toBe(400);
      const set = await setAvail(manager, { availableQuantity: 5 });
      expect(set.status, JSON.stringify(set.body)).toBe(200);
      expect(set.body.message).toBe(`« Yassa ${country} » est en vente : 5 disponibles.`);
      expect(await remaining()).toEqual({ left: 5, unavailable: false, manual: false });

      // Caisse : vente rapide de 2 → reste 3
      expect((await express(2)).status).toBe(201);
      expect((await remaining()).left).toBe(3);

      // Ticket : ligne de 1 → reste 2 ; passer la ligne à 4 dépasse → refusé ; retirer la ligne rend 1
      const sale = (await api('/api/sales', { method: 'POST', token: cashier, body: {} })).body.data;
      const line = await api(`/api/sales/${sale.id}/items`, { method: 'POST', token: cashier, body: { productId: dish.id, quantity: 1 } });
      expect(line.status).toBe(201);
      expect((await remaining()).left).toBe(2);
      const tooMuch = await api(`/api/sales/${sale.id}/items/${line.body.data.id}`, { method: 'PUT', token: cashier, body: { quantity: 4 } });
      expect(tooMuch.status).toBe(409);
      expect(tooMuch.body.error.code).toBe('PRODUCT_QUANTITY_EXCEEDED');
      expect(tooMuch.body.error.message).toBe(`Il ne reste que 2 « Yassa ${country} » : réduisez la quantité.`);
      expect((await api(`/api/sales/${sale.id}/items/${line.body.data.id}`, { method: 'PUT', token: cashier, body: { quantity: 3 } })).status).toBe(200);
      expect((await remaining()).left).toBe(0);
      expect((await api(`/api/sales/${sale.id}/items/${line.body.data.id}`, { method: 'DELETE', token: cashier })).status).toBe(200);
      expect((await remaining()).left).toBe(3);

      // Ticket annulé : la quantité revient
      const sale2 = (await api('/api/sales', { method: 'POST', token: cashier, body: {} })).body.data;
      expect((await api(`/api/sales/${sale2.id}/items`, { method: 'POST', token: cashier, body: { productId: dish.id, quantity: 1 } })).status).toBe(201);
      expect((await remaining()).left).toBe(2);
      const cancel = await api(`/api/sales/${sale2.id}/cancel`, { method: 'POST', token: t.owner, body: { reason: 'Client parti' } });
      expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
      expect((await remaining()).left).toBe(3);

      // Menu QR : deux lignes du même plat comptent ensemble ; trop demandé → refusé, message clair
      const twoLines = await order([{ productId: dish.id, quantity: 2 }, { productId: dish.id, quantity: 2 }]);
      expect(twoLines.status).toBe(409);
      expect(twoLines.body.error.code).toBe('PRODUCT_QUANTITY_EXCEEDED');
      expect(twoLines.body.error.message).toBe(`Il ne reste que 3 « Yassa ${country} » : réduisez la quantité.`);
      expect((await menuItem()).isAvailable).toBe(true);
      expect(JSON.stringify(await menuItem())).not.toMatch(/remaining|available_quantity/); // le client ne voit pas le nombre
      const qr1 = await order([{ productId: dish.id, quantity: 1 }]);
      expect(qr1.status, JSON.stringify(qr1.body)).toBe(201);
      expect((await remaining()).left).toBe(2);

      // La commande QR acceptée devient un ticket : comptée une seule fois
      const orders = await api('/api/qr/orders', { token: t.owner });
      const qrOrder = (orders.body.data.orders || orders.body.data).find((o: any) => o.order_number === qr1.body.data.order_number);
      expect((await api(`/api/qr/orders/${qrOrder.id}/status`, { method: 'POST', token: t.owner, body: { status: 'accepted' } })).status).toBe(200);
      expect((await remaining()).left).toBe(2);

      // Dernières portions : à 0, indisponible tout seul (caisse et menu QR), ligne dans l'historique
      // (une ligne à chaque passage à 0 : ici le ticket de caisse plus haut, puis cette commande QR)
      const qr2 = await order([{ productId: dish.id, quantity: 2 }]);
      expect(qr2.status).toBe(201);
      expect(await remaining()).toEqual({ left: 0, unavailable: true, manual: false });
      expect((await menuItem()).isAvailable).toBe(false);
      const exhausted = await express(1);
      expect(exhausted.status).toBe(409);
      expect(exhausted.body.error.code).toBe('PRODUCT_UNAVAILABLE');
      expect(exhausted.body.error.message).toBe(`« Yassa ${country} » est indisponible : la quantité disponible est épuisée.`);
      const autoLine = await adminPoolRef!.query(
        `SELECT new_values FROM public.audit_logs WHERE company_id = $1 AND action = 'catalog.product_availability' AND record_id = $2
           AND new_values->>'availability' = 'Indisponible (quantité disponible épuisée)'`, [t.companyId, dish.id]);
      expect(autoLine.rows).toHaveLength(2);

      // Commande QR refusée par le restaurant : la quantité revient, le plat se vend de nouveau
      const qr2Order = ((await api('/api/qr/orders', { token: t.owner })).body.data.orders || (await api('/api/qr/orders', { token: t.owner })).body.data)
        .find((o: any) => o.order_number === qr2.body.data.order_number);
      expect((await api(`/api/qr/orders/${qr2Order.id}/status`, { method: 'POST', token: t.owner, body: { status: 'rejected', reason: 'Plus de poisson' } })).status).toBe(200);
      expect(await remaining()).toEqual({ left: 2, unavailable: false, manual: false });

      // Deux ventes en même temps pour la dernière portion : une seule passe
      expect((await setAvail(t.owner, { availableQuantity: 1 })).status).toBe(200);
      const [a, b] = await Promise.all([express(1), express(1)]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      expect((await remaining()).left).toBe(0);

      // « Remettre en vente » à 0 : le nombre est effacé, vente normale
      const back = await setAvail(manager, { unavailable: false });
      expect(back.status).toBe(200);
      expect(back.body.data).toMatchObject({ is_unavailable: false, available_quantity: null, available_remaining: null });
      expect((await express(3)).status).toBe(201);

      // Nombre à virgule accepté (0,5 portion de grillade au kilo), puis effacé
      expect((await setAvail(t.owner, { availableQuantity: 1.5 })).body.data.available_remaining).toBe(1.5);
      const cleared = await setAvail(t.owner, { availableQuantity: null });
      expect(cleared.body.data).toMatchObject({ available_quantity: null, is_unavailable: false });

      // Chaque changement écrit à la main est dans l'historique (avec la quantité)
      const lines = await adminPoolRef!.query(
        `SELECT new_values FROM public.audit_logs WHERE company_id = $1 AND action = 'catalog.product_availability' AND record_id = $2 ORDER BY created_at`,
        [t.companyId, dish.id]);
      const after = lines.rows.map((r: any) => `${r.new_values.availability}|${r.new_values.available_quantity ?? ''}`);
      expect(after).toContain('En vente|5');
      expect(after).toContain('En vente|1.5');
      expect(after[after.length - 1]).toBe('En vente|');
    }, 180_000);
  }
});

describe('POS-PORTIONS : la caisse montre les portions faisables d’un plat par recette', () => {
  for (const country of ['SN', 'GN'] as const) {
    it(`${country} : portions = plus petit (stock × portions de la fiche ÷ quantité), comme le catalogue`, async () => {
      const t = tenants[country];
      const ing = async (name: string, qty: number) => {
        const p = await product(t.owner, { name: `${name} ${country}`, productType: 'raw_material', unit: 'kg', inventoryTracking: 'direct' });
        if (qty > 0) {
          const adj = await api('/api/inventory/adjustments', { method: 'POST', token: t.owner, body: { productId: p.id, movementType: 'production_in', quantityDelta: qty, notes: 'Stock de départ' } });
          expect(adj.status, JSON.stringify(adj.body)).toBe(201);
        }
        return p;
      };
      const poulet = await ing('Poulet portions', 5);
      const oignon = await ing('Oignon portions', 3);
      const riz = await ing('Riz portions', 10);
      const dish = await product(t.owner, { name: `Yassa portions ${country}`, sellingPrice: 3500 * t.k, inventoryTracking: 'recipe_on_sale' });
      const rec = await api('/api/catalog/recipes', {
        method: 'POST', token: t.owner,
        body: {
          finishedProductId: dish.id, name: 'Yassa maison', outputQuantity: 4,
          ingredients: [
            { ingredientId: poulet.id, quantityRequired: 1 },
            { ingredientId: oignon.id, quantityRequired: 0.5 },
            { ingredientId: riz.id, quantityRequired: 1 },
          ],
        },
      });
      expect(rec.status, JSON.stringify(rec.body)).toBe(201);
      const cashier = await createEmployee(t.owner, 'cashier', `caissier-portions-${country}`);
      const portionsOf = async (id: string) =>
        (await api('/api/catalog/products?sellableOnly=true', { token: cashier })).body.data.find((p: any) => p.id === id)?.feasible_portions;
      // Poulet 5 × 4 / 1 = 20 ; Oignon 3 × 4 / 0,5 = 24 ; Riz 10 × 4 / 1 = 40 → 20 portions
      expect(await portionsOf(dish.id)).toBe(20);
      // Produit vendu en stock direct : pas de portions (la caisse montre son stock)
      const coca = await product(t.owner, { name: `Coca portions ${country}`, sellingPrice: 500 * t.k, unit: 'canette', inventoryTracking: 'direct' });
      expect(await portionsOf(coca.id)).toBeNull();
      // Plat par recette sans fiche : rien à calculer
      const sansFiche = await product(t.owner, { name: `Plat sans fiche ${country}`, sellingPrice: 1000 * t.k, inventoryTracking: 'recipe_on_sale' });
      expect(await portionsOf(sansFiche.id)).toBeNull();
      // Stock d'un ingrédient à 0 : 0 portion
      const vide = await ing('Citron portions', 0);
      const dish2 = await product(t.owner, { name: `Jus portions ${country}`, sellingPrice: 800 * t.k, inventoryTracking: 'recipe_on_sale' });
      expect((await api('/api/catalog/recipes', { method: 'POST', token: t.owner, body: { finishedProductId: dish2.id, name: 'Jus', outputQuantity: 1, ingredients: [{ ingredientId: vide.id, quantityRequired: 0.2 }] } })).status).toBe(201);
      expect(await portionsOf(dish2.id)).toBe(0);
    }, 120_000);
  }
});

describe('CAT-ORDER : ordre d’affichage et couleur des catégories', () => {
  for (const country of ['SN', 'GN'] as const) {
    it(`${country} : ordre enregistré, suivi par la caisse et le menu QR ; nouvelle catégorie à la fin ; couleur ; droits`, async () => {
      const t = tenants[country];
      const before = (await api('/api/catalog/categories', { token: t.owner })).body.data.map((c: any) => c.id);
      const mk = async (name: string, color?: string | null) => {
        const r = await api('/api/catalog/categories', { method: 'POST', token: t.owner, body: { name, ...(color !== undefined ? { color } : {}) } });
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        return r.body.data;
      };
      // Avant tout rangement : ordre alphabétique, comme aujourd'hui
      const boissons = await mk(`Boissons ${country}`, '#0284c7');
      const plats = await mk(`Plats ${country}`);
      const desserts = await mk(`Desserts ${country}`);
      expect(boissons.color).toBe('#0284c7');
      expect([boissons.sort_order, plats.sort_order, desserts.sort_order]).toEqual([0, 0, 0]);
      const names = async (token = t.owner) => (await api('/api/catalog/categories', { token })).body.data.map((c: any) => c.name).filter((n: string) => n.endsWith(country));
      expect(await names()).toEqual([`Boissons ${country}`, `Desserts ${country}`, `Plats ${country}`]);

      // Couleur : palette seulement
      expect((await api('/api/catalog/categories', { method: 'POST', token: t.owner, body: { name: `Mauvaise ${country}`, color: 'red;background:url(x)' } })).status).toBe(400);
      const recolor = await api(`/api/catalog/categories/${plats.id}`, { method: 'PUT', token: t.owner, body: { color: '#059669' } });
      expect(recolor.status).toBe(200);
      expect(recolor.body.data.color).toBe('#059669');
      const uncolor = await api(`/api/catalog/categories/${plats.id}`, { method: 'PUT', token: t.owner, body: { color: null } });
      expect(uncolor.body.data.color).toBeNull();

      // Droits : comme la modification du catalogue
      const cashier = await createEmployee(t.owner, 'cashier', `caissier-cat-${country}`);
      const manager = await createEmployee(t.owner, 'manager', `gerant-cat-${country}`);
      const order = [...before, plats.id, desserts.id, boissons.id];
      expect((await api('/api/catalog/categories/order', { method: 'PUT', token: cashier, body: { ids: order } })).status).toBe(403);
      // Liste incomplète ou en double : refus, rien n'est changé
      const partial = await api('/api/catalog/categories/order', { method: 'PUT', token: manager, body: { ids: [plats.id, desserts.id] } });
      expect(partial.status).toBe(409);
      expect(partial.body.error.code).toBe('CATEGORY_LIST_CHANGED');
      expect((await api('/api/catalog/categories/order', { method: 'PUT', token: manager, body: { ids: [...order.slice(0, -1), plats.id] } })).status).toBe(409);
      expect(await names()).toEqual([`Boissons ${country}`, `Desserts ${country}`, `Plats ${country}`]);

      const ok = await api('/api/catalog/categories/order', { method: 'PUT', token: manager, body: { ids: order } });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(await names(cashier)).toEqual([`Plats ${country}`, `Desserts ${country}`, `Boissons ${country}`]);
      const audit = await adminPoolRef!.query(
        `SELECT new_values FROM public.audit_logs WHERE company_id = $1 AND action = 'catalog.categories_reordered' ORDER BY created_at DESC LIMIT 1`, [t.companyId]);
      expect(audit.rows[0].new_values.order).toContain(`Plats ${country}, Desserts ${country}, Boissons ${country}`);

      // Nouvelle catégorie après rangement : à la fin
      const entrees = await mk(`Entrées ${country}`);
      expect(await names()).toEqual([`Plats ${country}`, `Desserts ${country}`, `Boissons ${country}`, `Entrées ${country}`]);

      // Menu QR : les rubriques suivent le même ordre
      for (const [cat, name] of [[plats, 'Yassa'], [desserts, 'Thiakry'], [boissons, 'Bissap'], [entrees, 'Pastels']] as const) {
        await product(t.owner, { name: `${name} cat ${country}`, sellingPrice: 1000 * t.k, categoryId: cat.id });
      }
      const tables = await api('/api/qr/tables', { token: t.owner });
      const qrToken = String(tables.body.data.find((x: any) => x.public_menu_path)?.public_menu_path || '').split('/').pop();
      const menu = await api(`/api/public/qr/menu/${qrToken}`);
      expect(menu.status).toBe(200);
      expect(menu.body.data.categories.map((c: any) => c.name).filter((n: string) => n.endsWith(country)))
        .toEqual([`Plats ${country}`, `Desserts ${country}`, `Boissons ${country}`, `Entrées ${country}`]);
    }, 120_000);
  }
});

describe('IMPORT-FR : import du catalogue avec mots français et modèle à télécharger', () => {
  for (const country of ['SN', 'GN'] as const) {
    it(`${country} : modèles CSV et Excel en français, importés tels quels ; anciens fichiers toujours lus ; messages clairs`, async () => {
      const t = tenants[country];
      const tpl = await fetch(`${baseUrl}/api/catalog/import-template.csv`, { headers: { Authorization: `Bearer ${t.owner}` } });
      expect(tpl.status).toBe(200);
      const csv = await tpl.text();
      const [head, first] = csv.replace(/^\uFEFF/, '').split(/\r\n/);
      expect(head).toBe('Nom;Catégorie;Type;Prix de vente;Coût d’achat;Unité;Suivi du stock;Seuil d’alerte;Description');
      expect(first).toContain('Produit à vendre');
      expect(first).toContain(country === 'SN' ? ';3500;' : ';55000;');
      expect(csv).not.toMatch(/finished_good|raw_material|semi_finished|recipe_on_sale/);

      // Le modèle Excel, renvoyé sans rien changer : 4 lignes prêtes
      const x = await fetch(`${baseUrl}/api/catalog/import-template.xlsx`, { headers: { Authorization: `Bearer ${t.owner}` } });
      const xlsx = Buffer.from(await x.arrayBuffer());
      const prev = await api('/api/catalog/import/preview', { method: 'POST', token: t.owner, body: { fileName: 'modele.xlsx', contentBase64: xlsx.toString('base64') } });
      expect(prev.status, JSON.stringify(prev.body)).toBe(200);
      expect(prev.body.data.errorCount).toBe(0);
      expect(prev.body.data.rows.map((r: any) => [r.productType, r.inventoryTracking])).toEqual([
        ['finished_good', 'none'], ['finished_good', 'direct'], ['raw_material', 'direct'], ['semi_finished', 'direct'],
      ]);

      // Fichier rempli à la main en français
      const mine = [
        'Nom;Catégorie;Type;Prix de vente;Coût d’achat;Unité;Suivi du stock;Seuil d’alerte',
        `Yassa import ${country};Plats;Produit à vendre;${3000 * t.k};0;plat;Par fiche recette;0`,
        `Oignon import ${country};Ingrédients;Matière première;0;${500 * t.k};kg;Stock direct;2`,
        `Livraison import ${country};Services;Service;${1000 * t.k};0;course;Sans suivi stock;0`,
      ].join('\n');
      const commit = await api('/api/catalog/import/commit', { method: 'POST', token: t.owner, body: { fileName: 'mon-catalogue.csv', contentBase64: Buffer.from(mine, 'utf8').toString('base64') } });
      expect(commit.status, JSON.stringify(commit.body)).toBe(201);
      expect(commit.body.message).toBe('3 produits importés.');
      const list = (await api('/api/catalog/products', { token: t.owner })).body.data;
      const yassa = list.find((p: any) => p.name === `Yassa import ${country}`);
      expect([yassa.product_type, yassa.inventory_tracking]).toEqual(['finished_good', 'recipe_on_sale']);
      const oignon = list.find((p: any) => p.name === `Oignon import ${country}`);
      expect([oignon.product_type, oignon.inventory_tracking, Number(oignon.cost_price)]).toEqual(['raw_material', 'direct', 500 * t.k]);

      // Réimport : déjà présents, ignorés
      const again = await api('/api/catalog/import/preview', { method: 'POST', token: t.owner, body: { fileName: 'mon-catalogue.csv', contentBase64: Buffer.from(mine, 'utf8').toString('base64') } });
      expect(again.body.data.duplicateCount).toBe(3);

      // Ancien fichier (en-têtes et valeurs techniques) : toujours accepté
      const old = `nom;categorie;type;prix;cout;unite;suivi\nAncien import ${country};Boissons;finished_good;${500 * t.k};0;verre;none`;
      const oldPrev = await api('/api/catalog/import/preview', { method: 'POST', token: t.owner, body: { fileName: 'ancien.csv', contentBase64: Buffer.from(old).toString('base64') } });
      expect(oldPrev.body.data.errorCount).toBe(0);
      expect(oldPrev.body.data.validNewCount).toBe(1);

      // Erreurs en mots simples
      const bad = `Nom;Type;Prix de vente;Suivi du stock\nPlat faux ${country};Bidule;100;Stock direct\nJus faux ${country};Produit à vendre;100;Peut-être\nGratuit ${country};Produit à vendre;0;Sans suivi stock`;
      const badPrev = await api('/api/catalog/import/preview', { method: 'POST', token: t.owner, body: { fileName: 'faux.csv', contentBase64: Buffer.from(bad).toString('base64') } });
      const msgs = badPrev.body.data.errors.map((e: any) => e.message);
      expect(msgs[0]).toContain('valeurs acceptées : Produit à vendre, Matière première, Préparation intermédiaire, Service');
      expect(msgs[1]).toContain('valeurs acceptées : Stock direct, Par fiche recette, Sans suivi stock');
      expect(msgs[2]).toContain('un produit à vendre doit avoir un prix de vente supérieur à 0');
      expect(msgs.join(' ')).not.toMatch(/finished_good|raw_material|recipe_on_sale|none\b/);
      const noName = await api('/api/catalog/import/preview', { method: 'POST', token: t.owner, body: { fileName: 'x.csv', contentBase64: Buffer.from('inconnu;autre\nTest;100').toString('base64') } });
      expect(noName.body.data.errors[0].message).toMatch(/Colonne obligatoire « Nom »/);
    }, 120_000);
  }
});

describe('ING-NAME : reconnaissance des noms d’ingrédients (même règle à l’écran)', () => {
  it('faute de frappe, accent, pluriel : proche ; produits différents : non', async () => {
    const m = await import('../src/modules/catalog/recipe-ingredients.js');
    const h = await import('../src/public/js/catalog-helpers.js');
    const cases: Array<[string, string, boolean]> = [
      ['Ognon', 'Oignon', true], ['Oignons', 'Oignon', true], ['oigonn', 'Oignon', true], ['Tomates', 'Tomate', true],
      ['Pate', 'Pâte', true], ['Farina', 'Farine', true], ['Carottes', 'Carotte', true],
      ['Poulet', 'Poivre', false], ['Sel', 'Sucre', false], ['Lait', 'Laitue', false], ['Thon', 'Thym', false],
      ['Riz', 'Rhum', false], ['Menthe', 'Mangue', false], ['Pomme', 'Pomme de terre', false], ['Ail', 'Sel', false],
      ['Poivre noir', 'Poivre vert', false],
    ];
    for (const [a, b, expected] of cases) {
      expect(m.isSimilarIngredientName(a, b), `${a} / ${b}`).toBe(expected);
      expect((h as any).isSimilarIngredientName(a, b), `écran : ${a} / ${b}`).toBe(expected);
    }
    expect(m.ingredientExactKey('  OIGNON   rouge ')).toBe(m.ingredientExactKey('oignon rouge'));
    expect((h as any).ingredientExactKey('  OIGNON   rouge ')).toBe(m.ingredientExactKey('oignon rouge'));
    expect(m.cleanIngredientName('  Tomate   cerise ')).toBe('Tomate cerise');
  });
});

describe('ING-TEXT : ingrédients des fiches recettes écrits en texte, toujours rattachés à un article du stock', () => {
  for (const country of ['SN', 'GN'] as const) {
    it(`${country} : nom connu repris, faute proposée, unité exigée, nouvel ingrédient à 0 en stock, coût incomplet puis exact après achat ; droits`, async () => {
      const t = tenants[country];
      const raw = async (name: string, cost = 0) => product(t.owner, { name, productType: 'raw_material', unit: 'kg', inventoryTracking: 'direct', costPrice: cost });
      const oignon = await raw(`Oignon ${country}`, 600 * t.k);
      const dish = await product(t.owner, { name: `Salade ${country}`, sellingPrice: 2000 * t.k, inventoryTracking: 'recipe_on_sale' });
      const dish2 = await product(t.owner, { name: `Sauce ${country}`, sellingPrice: 1500 * t.k, inventoryTracking: 'recipe_on_sale' });
      const countProducts = async () => (await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.products WHERE company_id = $1`, [t.companyId])).rows[0].n;
      const countRecipes = async () => (await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.recipes WHERE company_id = $1`, [t.companyId])).rows[0].n;
      const post = (token: string, ingredients: any[], finishedProductId = dish.id) =>
        api('/api/catalog/recipes', { method: 'POST', token, body: { finishedProductId, name: 'Fiche', outputQuantity: 2, ingredients } });
      const p0 = await countProducts();
      const r0 = await countRecipes();

      // 1. Faute de frappe : « Vouliez-vous dire … ? », rien n'est créé (ni article, ni fiche)
      const typo = await post(t.owner, [{ newIngredient: { name: `Ognon ${country}`, unit: 'kg' }, quantityRequired: 0.5 }]);
      expect(typo.status).toBe(409);
      expect(typo.body.error.code).toBe('INGREDIENT_SIMILAR');
      expect(typo.body.error.message).toBe(`Vouliez-vous dire « Oignon ${country} » ?`);
      expect(typo.body.error.details.suggestion).toMatchObject({ id: oignon.id, name: `Oignon ${country}`, unit: 'kg' });
      expect(await countProducts()).toBe(p0);
      expect(await countRecipes()).toBe(r0);

      // 2. Nouveau nom sans unité : refusé, rien n'est créé
      const noUnit = await post(t.owner, [{ newIngredient: { name: `Tomate ${country}` }, quantityRequired: 1 }]);
      expect(noUnit.status).toBe(400);
      expect(noUnit.body.error.code).toBe('INGREDIENT_UNIT_REQUIRED');
      expect(noUnit.body.fields[0]).toEqual({ field: 'ingredients.0.unit', message: `Choisissez l’unité de « Tomate ${country} » (kg, g, L, pièce…).` });
      expect(await countProducts()).toBe(p0);

      // 3. Même ingrédient écrit deux fois : une seule ligne par article (règle existante), rien n'est créé
      const twice = await post(t.owner, [
        { newIngredient: { name: `Tomate  ${country}`, unit: 'kg' }, quantityRequired: 1 },
        { newIngredient: { name: `tomate ${country}`, unit: 'kg' }, quantityRequired: 0.25 },
      ]);
      expect(twice.status).toBe(409);
      expect(twice.body.error.code).toBe('RECIPE_INGREDIENT_DUPLICATE');
      expect(twice.body.fields[0].field).toBe('ingredients.1.name');
      expect(await countProducts()).toBe(p0);
      // Nom connu (majuscules, espaces en trop) + nouvel ingrédient sans prix
      const ok = await post(t.owner, [
        { newIngredient: { name: `  OIGNON   ${country.toLowerCase()} ` }, quantityRequired: 0.5 },
        { newIngredient: { name: `Tomate  ${country}`, unit: 'kg' }, quantityRequired: 1 },
      ]);
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(ok.body.createdIngredients).toHaveLength(1);
      expect(ok.body.createdIngredients[0]).toMatchObject({ name: `Tomate ${country}`, unit: 'kg' });
      const tomateId = ok.body.createdIngredients[0].id;
      expect(ok.body.data.ingredients.map((l: any) => l.ingredientId)).toEqual([oignon.id, tomateId]);
      expect(await countProducts()).toBe(p0 + 1);
      const tomate = (await adminPoolRef!.query(`SELECT product_type, inventory_tracking, cost_price, selling_price, is_active FROM public.products WHERE id = $1`, [tomateId])).rows[0];
      expect(tomate).toMatchObject({ product_type: 'raw_material', inventory_tracking: 'direct', is_active: true });
      expect(Number(tomate.cost_price)).toBe(0);
      expect(Number(tomate.selling_price)).toBe(0);
      // Dans Stocks à 0, et dans l'historique « Produit créé »
      const levels = (await api('/api/inventory/levels', { token: t.owner })).body.data;
      const lv = (Array.isArray(levels) ? levels : levels.items || levels.rows || []).find((x: any) => x.product_id === tomateId);
      expect(lv, JSON.stringify(levels).slice(0, 300)).toBeTruthy();
      expect(Number(lv.current_quantity)).toBe(0);
      const aud = await adminPoolRef!.query(`SELECT 1 FROM public.audit_logs WHERE company_id = $1 AND action = 'catalog.product_created' AND record_id = $2`, [t.companyId, tomateId]);
      expect(aud.rows).toHaveLength(1);

      // 4. Coût : prix de la tomate inconnu → 0 (l'écran affiche « Coût incomplet ») ; exact après la 1re réception
      const recipeOf = async () => (await api('/api/catalog/recipes', { token: t.owner })).body.data.find((r: any) => r.id === ok.body.data.id);
      expect(Number((await recipeOf()).ingredients.find((i: any) => i.ingredientId === tomateId).costPrice)).toBe(0);
      const pur = await api('/api/purchases', { method: 'POST', token: t.owner, body: { reference: `ACH-ING-${country}-${Date.now()}`, withoutSupplier: true } });
      expect(pur.status).toBe(201);
      expect((await api(`/api/purchases/${pur.body.data.id}/items`, { method: 'POST', token: t.owner, body: { productId: tomateId, quantity: 10, unitCost: 800 * t.k } })).status).toBe(201);
      expect((await api(`/api/purchases/${pur.body.data.id}/receive`, { method: 'POST', token: t.owner })).status).toBe(200);
      expect(Number((await recipeOf()).ingredients.find((i: any) => i.ingredientId === tomateId).costPrice)).toBe(800 * t.k);
      const lv2 = (await api('/api/inventory/levels', { token: t.owner })).body.data;
      expect(Number((Array.isArray(lv2) ? lv2 : lv2.items || lv2.rows || []).find((x: any) => x.product_id === tomateId).current_quantity)).toBe(10);

      // 5. « Non, c'est un autre produit » après la question : création confirmée
      const confirmed = await post(t.owner, [{ newIngredient: { name: `Ognon ${country}`, unit: 'kg', confirmedNew: true }, quantityRequired: 1 }], dish2.id);
      expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(201);
      expect(confirmed.body.createdIngredients[0].name).toBe(`Ognon ${country}`);

      // 6. Nom d'un produit à vendre, ou d'un article archivé : refus clair
      const soda = await product(t.owner, { name: `Soda ${country}`, sellingPrice: 500 * t.k, unit: 'canette', inventoryTracking: 'direct' });
      const sold = await post(t.owner, [{ newIngredient: { name: soda.name, unit: 'canette' }, quantityRequired: 1 }], dish2.id);
      expect(sold.status).toBe(409);
      expect(sold.body.error.code).toBe('INGREDIENT_IS_SOLD_PRODUCT');
      const old = await raw(`Gingembre ${country}`);
      expect((await api(`/api/catalog/products/${old.id}`, { method: 'PUT', token: t.owner, body: { isActive: false } })).status).toBe(200);
      const arch = await post(t.owner, [{ newIngredient: { name: `gingembre ${country}`, unit: 'kg' }, quantityRequired: 1 }], dish2.id);
      expect(arch.status).toBe(409);
      expect(arch.body.error.code).toBe('ARCHIVED_PRODUCT_EXISTS');

      // 7. Modifier la recette : même fonctionnement
      const put = await api(`/api/catalog/recipes/${ok.body.data.id}`, {
        method: 'PUT', token: t.owner,
        body: { ingredients: [{ ingredientId: oignon.id, quantityRequired: 0.5 }, { newIngredient: { name: `Citron ${country}`, unit: 'pièce' }, quantityRequired: 2 }] },
      });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      expect(put.body.createdIngredients[0]).toMatchObject({ name: `Citron ${country}`, unit: 'pièce' });
      expect(put.body.data.ingredients[0].ingredientId).toBe(oignon.id);
      const putTypo = await api(`/api/catalog/recipes/${ok.body.data.id}`, {
        method: 'PUT', token: t.owner, body: { ingredients: [{ newIngredient: { name: `Citrons ${country}`, unit: 'pièce' }, quantityRequired: 2 }] },
      });
      expect(putTypo.status).toBe(409);
      expect(putTypo.body.error.message).toBe(`Vouliez-vous dire « Citron ${country} » ?`);
      expect((await recipeOf()).ingredients).toHaveLength(2); // refus : rien n'a bougé

      // 8. Droits : le gérant crée sans prix ; un prix d'achat lui est refusé (il ne voit pas les coûts)
      const manager = await createEmployee(t.owner, 'manager', `gerant-ing-${country}`);
      const dish3 = await product(t.owner, { name: `Jus ${country}`, sellingPrice: 700 * t.k, inventoryTracking: 'recipe_on_sale' });
      const mCost = await post(manager, [{ newIngredient: { name: `Hibiscus ${country}`, unit: 'kg', costPrice: 2000 * t.k }, quantityRequired: 0.1 }], dish3.id);
      expect(mCost.status).toBe(403);
      expect(mCost.body.error.code).toBe('COST_NOT_ALLOWED');
      const mOk = await post(manager, [{ newIngredient: { name: `Hibiscus ${country}`, unit: 'kg' }, quantityRequired: 0.1 }], dish3.id);
      expect(mOk.status, JSON.stringify(mOk.body)).toBe(201);
      // Le propriétaire peut donner le prix tout de suite
      const dish4 = await product(t.owner, { name: `Thé ${country}`, sellingPrice: 300 * t.k, inventoryTracking: 'recipe_on_sale' });
      const oCost = await post(t.owner, [{ newIngredient: { name: `Menthe ${country}`, unit: 'botte', costPrice: 250 * t.k }, quantityRequired: 0.2 }], dish4.id);
      expect(oCost.status).toBe(201);
      expect(Number((await adminPoolRef!.query(`SELECT cost_price FROM public.products WHERE id = $1`, [oCost.body.createdIngredients[0].id])).rows[0].cost_price)).toBe(250 * t.k);
      // Le caissier n'a pas accès aux recettes (inchangé)
      const cashier = await createEmployee(t.owner, 'cashier', `caissier-ing-${country}`);
      expect((await post(cashier, [{ newIngredient: { name: `Sucre ${country}`, unit: 'kg' }, quantityRequired: 1 }], dish4.id)).status).toBe(403);
      // Recettes seulement (sans droit de créer des produits) : un nom existant oui, un nouvel article non
      seq += 1;
      const em = `lotd4.recettes.${country}.${Date.now()}.${seq}@teranga.sn`;
      expect((await api('/api/staff', { method: 'POST', token: t.owner, body: { fullName: 'Chef recettes', email: em, password: PASSWORD, roleName: `Chef ${country}`, permissions: { 'recipes:read': true, 'recipes:write': true } } })).status).toBe(201);
      const chef = (await api('/api/auth/login', { method: 'POST', body: { email: em, password: PASSWORD } })).body.data.token;
      const dish5 = await product(t.owner, { name: `Soupe ${country}`, sellingPrice: 900 * t.k, inventoryTracking: 'recipe_on_sale' });
      const chefNew = await post(chef, [{ newIngredient: { name: `Navet ${country}`, unit: 'kg' }, quantityRequired: 1 }], dish5.id);
      expect(chefNew.status).toBe(403);
      expect(chefNew.body.error.code).toBe('INGREDIENT_CREATE_NOT_ALLOWED');
      expect((await post(chef, [{ newIngredient: { name: `oignon ${country}` }, quantityRequired: 1 }], dish5.id)).status).toBe(201);
    }, 180_000);
  }

  it('fiches existantes : ingrédients choisis par article toujours acceptés, coûts inchangés', async () => {
    const t = tenants.SN;
    const a = await product(t.owner, { name: 'Riz ancien', productType: 'raw_material', unit: 'kg', inventoryTracking: 'direct', costPrice: 500 });
    const d = await product(t.owner, { name: 'Riz au gras ancien', sellingPrice: 2500, inventoryTracking: 'recipe_on_sale' });
    const r = await api('/api/catalog/recipes', { method: 'POST', token: t.owner, body: { finishedProductId: d.id, name: 'Ancienne', outputQuantity: 1, ingredients: [{ ingredientId: a.id, quantityRequired: 0.3 }] } });
    expect(r.status).toBe(201);
    expect(r.body.createdIngredients).toEqual([]);
    const both = await api('/api/catalog/recipes', { method: 'POST', token: t.owner, body: { finishedProductId: d.id, name: 'Mauvaise', ingredients: [{ ingredientId: a.id, newIngredient: { name: 'X', unit: 'kg' }, quantityRequired: 1 }] } });
    expect(both.status).toBe(400);
  });
});

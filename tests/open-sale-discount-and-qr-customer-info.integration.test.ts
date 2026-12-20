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
 * 1. Menu QR : nom et téléphone du client exigés, réglage réservé au propriétaire ou à settings:manage.
 * 2. Ticket ouvert (table, ticket en attente) : la remise enregistrée respecte déjà le plafond de
 *    l'utilisateur et le sous-total, à la création, à la modification, au changement de quantité et
 *    au retrait d'un article.
 */

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
let owner = { token: '', email: '', companyId: '' };
const PASSWORD = 'MotDePasseRemise!2026';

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

let seq = 0;
async function createStaff(label: string, spec: Record<string, unknown>) {
  seq += 1;
  const email = `remise.${label}.${Date.now()}.${seq}@teranga.sn`;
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
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-remise-'));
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
  const email = `remise.proprio.${Date.now()}@teranga.sn`;
  const r = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: 'Restaurant Remise',
      businessType: 'restaurant',
      currency: 'XOF',
      countryCode: 'SN',
      email,
      password: PASSWORD,
      fullName: 'Propriétaire Remise',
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

describe('Menu QR : nom et téléphone du client obligatoires', () => {
  it('réglage réservé au propriétaire ou à « Gérer les paramètres » ; vérifié par le serveur', async () => {
    const route = '/api/qr/settings/customer-info';
    // Lot D (D3) : un nouveau restaurant demande d'office le nom et le téléphone du client
    const initial = await api('/api/qr/settings', { token: owner.token });
    expect(initial.body.data.require_customer_name).toBe(true);
    expect(initial.body.data.require_customer_phone).toBe(true);
    expect((await api(route, { method: 'PUT', body: { requireCustomerName: true } })).status).toBe(401);

    // Responsable de salle : configure tables et menu QR (tables:write) mais pas ce réglage
    const floor = await createStaff('salle', { rolePreset: 'floor_manager' });
    const denied = await api(route, { method: 'PUT', token: floor, body: { requireCustomerName: false } });
    expect(denied.status).toBe(403);
    // …et le formulaire général du menu ne permet pas de le contourner
    await api('/api/qr/settings', { method: 'PUT', token: floor, body: { requireCustomerName: false, displayName: 'Salle' } });
    const after = await api('/api/qr/settings', { token: owner.token });
    expect(after.body.data.require_customer_name).toBe(true);

    // Compte de niveau gérant disposant de settings:manage
    const manager = await createStaff('gerant', {
      roleName: 'Gérant (paramètres)',
      permissions: { 'settings:manage': true, 'tables:read': true },
    });
    const ok = await api(route, { method: 'PUT', token: manager, body: { requireCustomerPhone: false } });
    expect(ok.status).toBe(200);

    expect((await api(route, { method: 'PUT', token: owner.token, body: {} })).status).toBe(400);
    const set = await api(route, { method: 'PUT', token: owner.token, body: { requireCustomerName: true, requireCustomerPhone: true } });
    expect(set.status).toBe(200);
    expect(set.body.data).toEqual({ requireCustomerName: true, requireCustomerPhone: true });
    const settings = await api('/api/qr/settings', { token: owner.token });
    expect(settings.body.data.require_customer_name).toBe(true);
    expect(settings.body.data.require_customer_phone).toBe(true);
  });

  it('activé : commande sans nom ou sans téléphone refusée sur le bon champ ; désactivé : la commande passe', async () => {
    const productId = await createProduct('Bissap Réglage', 500);
    const tables = await api('/api/qr/tables', { token: owner.token });
    const qrToken = String(tables.body.data.find((t: any) => t.public_menu_path)?.public_menu_path || '').split('/').pop();
    const menu = await api(`/api/public/qr/menu/${qrToken}`);
    expect(menu.status).toBe(200);
    expect(JSON.stringify(menu.body)).toContain('"requireCustomerName":true');

    const order = (extra: Record<string, unknown>) =>
      api(`/api/public/qr/menu/${qrToken}/orders`, {
        method: 'POST',
        body: { orderType: 'dine_in', items: [{ productId, quantity: 1 }], ...extra },
      });
    const noName = await order({ customerPhone: '+221770000000' });
    expect(noName.status).toBe(400);
    expect(fieldOf(noName.body, 'customerName')).toMatch(/votre nom/);
    const noPhone = await order({ customerName: 'Awa' });
    expect(noPhone.status).toBe(400);
    expect(fieldOf(noPhone.body, 'customerPhone')).toMatch(/téléphone/);

    const off = await api('/api/qr/settings/customer-info', {
      method: 'PUT',
      token: owner.token,
      body: { requireCustomerName: false, requireCustomerPhone: false },
    });
    expect(off.status).toBe(200);
    const anonymous = await order({});
    expect(anonymous.status).toBe(201);
  });
});

describe('Ticket ouvert : remise contrôlée dès l’enregistrement', () => {
  it('caissier : refus au-delà de 10 % à la création, à la modification, au changement de quantité et au retrait d’un article', async () => {
    const thieb = await createProduct('Thieb Remise', 3000);
    const jus = await createProduct('Jus Remise', 3000);
    const cashier = await createStaff('caissier', { rolePreset: 'cashier' });

    // Création d'un ticket vide avec remise : aucun sous-total ne la justifie
    const early = await api('/api/sales', { method: 'POST', token: cashier, body: { discountAmount: 100 } });
    expect(early.status).toBe(403);
    expect(early.body.error.code).toBe('DISCOUNT_APPROVAL_REQUIRED');
    expect(fieldOf(early.body, 'discountAmount')).toBeTruthy();

    const sale = await api('/api/sales', { method: 'POST', token: cashier, body: {} });
    expect(sale.status).toBe(201);
    const saleId = sale.body.data.id;
    const line = await api(`/api/sales/${saleId}/items`, { method: 'POST', token: cashier, body: { productId: thieb, quantity: 2 } });
    expect(line.status).toBe(201);

    // 900 / 6000 = 15 % : refusé, rien n'est enregistré
    const over = await api(`/api/sales/${saleId}`, { method: 'PUT', token: cashier, body: { discountAmount: 900 } });
    expect(over.status).toBe(403);
    expect(over.body.error.code).toBe('DISCOUNT_APPROVAL_REQUIRED');
    expect(fieldOf(over.body, 'discountAmount')).toMatch(/validation d'un gérant/);
    expect(Number((await api(`/api/sales/${saleId}`, { token: cashier })).body.data.discount_amount || 0)).toBe(0);

    // 600 / 6000 = 10 % : accepté
    expect((await api(`/api/sales/${saleId}`, { method: 'PUT', token: cashier, body: { discountAmount: 600 } })).status).toBe(200);

    // Baisser la quantité porterait la remise à 20 % : refusé, quantité inchangée
    const qty = await api(`/api/sales/${saleId}/items/${line.body.data.id}`, { method: 'PUT', token: cashier, body: { quantity: 1 } });
    expect(qty.status).toBe(403);
    expect(qty.body.error.message).toMatch(/Quantité non modifiée/);
    expect(fieldOf(qty.body, 'discountAmount')).toMatch(/Quantité non modifiée/); // message affiché par le site
    const detail = await api(`/api/sales/${saleId}`, { token: cashier });
    expect(Number(detail.body.data.items.find((i: any) => i.id === line.body.data.id).quantity)).toBe(2);

    // Augmenter la quantité reste possible (le prix de la ligne est conservé)
    const up = await api(`/api/sales/${saleId}/items/${line.body.data.id}`, { method: 'PUT', token: cashier, body: { quantity: 3 } });
    expect(up.status).toBe(200);
    expect(Number(up.body.data.subtotal)).toBe(9000);

    // Retrait d'un article : 600 / 3000 = 20 % → refusé ; 600 / 9000 après ajout puis retrait → accepté
    const extra = await api(`/api/sales/${saleId}/items`, { method: 'POST', token: cashier, body: { productId: jus, quantity: 1 } });
    expect((await api(`/api/sales/${saleId}/items/${extra.body.data.id}`, { method: 'DELETE', token: cashier })).status).toBe(200);
    expect((await api(`/api/sales/${saleId}/items/${line.body.data.id}`, { method: 'PUT', token: cashier, body: { quantity: 1 } })).status).toBe(403);
    const remove = await api(`/api/sales/${saleId}/items/${line.body.data.id}`, { method: 'DELETE', token: cashier });
    expect(remove.status).toBe(400);
    expect(remove.body.error.code).toBe('DISCOUNT_EXCEEDS_SUBTOTAL');
    expect(remove.body.error.message).toMatch(/Impossible de retirer cet article/);
    expect(fieldOf(remove.body, 'discountAmount')).toMatch(/Impossible de retirer cet article/);
    expect((await api(`/api/sales/${saleId}`, { token: cashier })).body.data.items).toHaveLength(1);

    // Les modifications sans remise (notes, addition demandée) ne sont pas concernées
    expect((await api(`/api/sales/${saleId}`, { method: 'PUT', token: cashier, body: { notes: 'Addition demandée' } })).status).toBe(200);
  });

  it('propriétaire : plafond non applicable, mais jamais au-delà du sous-total ; ticket encaissé non modifiable', async () => {
    const productId = await createProduct('Yassa Remise', 3000);
    const sale = await api('/api/sales', { method: 'POST', token: owner.token, body: { discountAmount: 500 } });
    expect(sale.status).toBe(201);
    const saleId = sale.body.data.id;
    const line = await api(`/api/sales/${saleId}/items`, { method: 'POST', token: owner.token, body: { productId, quantity: 1 } });
    const tooMuch = await api(`/api/sales/${saleId}`, { method: 'PUT', token: owner.token, body: { discountAmount: 3500 } });
    expect(tooMuch.status).toBe(400);
    expect(fieldOf(tooMuch.body, 'discountAmount')).toMatch(/sous-total/);
    expect((await api(`/api/sales/${saleId}`, { method: 'PUT', token: owner.token, body: { discountAmount: 2000 } })).status).toBe(200);

    const paid = await api(`/api/sales/${saleId}/checkout-express`, {
      method: 'POST',
      token: owner.token,
      body: { paymentMethod: 'cash', amount: 1000, tenderedAmount: 1000 },
    });
    expect(paid.status).toBe(200);
    const locked = await api(`/api/sales/${saleId}/items/${line.body.data.id}`, { method: 'PUT', token: owner.token, body: { quantity: 5 } });
    expect(locked.status).toBe(409);
  });
});

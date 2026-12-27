import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Lot 2 du Super-Admin (suite), livraison 2, partie B : QR du menu pour les affiches, flyers et réseaux sociaux.
 * QRM-LIEN : le lien (et donc le QR) ne change pas ; « Copier le lien » donne exactement l'adresse du QR.
 * QRM-AFFICHE : « Notre menu » au lieu du nom technique ; le nom du restaurant reste.
 * QRM-COMMANDE : une commande passée avec ce QR arrive « à emporter », sans table (« QR du menu »).
 * QRM-EMPORTER : depuis la migration 022, désactiver ou supprimer la table « À emporter » ne change plus
 *                rien au QR du menu (avant : le lien passait en cachette sur une table de salle).
 * Le détail (anciennes affiches, cas « Table 01 », « Changer le lien du menu ») : tests/qr-menu-fixe.integration.test.ts.
 */

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
const PASSWORD = 'MotDePasse!2026';

async function api(urlPath: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'User-Agent': 'QrMenu-Test/1.0' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body, text };
}

const tablesOf = async (token: string) => (await api('/api/qr/tables', { token })).body.data as any[];
const tokenOfUrl = (url: string) => url.split('/menu/')[1];

interface Resto { token: string; name: string }
const R: Record<'SN' | 'GN', Resto> = {} as any;

beforeAll(async () => {
  process.env.DATABASE_TYPE = 'embedded';
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-qrmenu-'));
  process.env.PGLITE_DATA_DIR = tempDataDir;
  const [{ app }, { adminPool }, { applyMigrations }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
  ]);
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
      resolve();
    });
  });
  for (const [country, name] of [['SN', 'Chez Awa'], ['GN', 'Le Baobab de Kaloum']] as const) {
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: { companyName: name, businessType: 'restaurant', currency: country === 'GN' ? 'GNF' : 'XOF', countryCode: country, email: `qrmenu.${country}.${Date.now()}@teranga.sn`, password: PASSWORD, fullName: `Propriétaire ${name}`, acceptTerms: true },
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    R[country] = { token: reg.body.data.token, name };
  }
}, 240_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe.each(['SN', 'GN'] as const)('QR du menu (%s)', (country) => {
  it('QRM-LIEN : le lien du menu est propre au restaurant (aucune table), identique à chaque fois, sans rien modifier', async () => {
    const r = R[country];
    const before = await tablesOf(r.token);
    const emporter = before.find((t) => t.code === 'EMPORTER');
    expect(emporter?.table_type).toBe('takeaway_qr');
    const a = await api('/api/qr/general-menu/link', { token: r.token });
    expect(a.status).toBe(200);
    expect(a.body.data.companyName).toBe(r.name);
    expect(a.body.data.url).toMatch(/\/menu\/[A-Za-z0-9_-]+$/);
    // nouveau restaurant : lien du menu à lui, qui n'est le lien d'aucune table
    expect(before.some((t) => t.qr_token === tokenOfUrl(a.body.data.url))).toBe(false);
    const b = await api('/api/qr/general-menu/link', { token: r.token });
    expect(b.body.data.url).toBe(a.body.data.url);
    await api('/api/qr/general-menu/qrcode.svg', { token: r.token });
    const after = await tablesOf(r.token);
    expect(after.find((t) => t.code === 'EMPORTER').qr_token).toBe(emporter.qr_token);
    // le menu public répond avec ce lien, et le QR de la table « À emporter » marche toujours
    expect((await api(`/api/public/qr/menu/${tokenOfUrl(a.body.data.url)}`)).status).toBe(200);
    expect((await api(`/api/public/qr/menu/${emporter.qr_token}`)).status).toBe(200);
  });

  it('QRM-AFFICHE : « Notre menu » et le nom du restaurant ; plus de nom technique', async () => {
    const r = R[country];
    const svg = await api('/api/qr/general-menu/qrcode.svg', { token: r.token });
    expect(svg.status).toBe(200);
    expect(svg.text).toContain('>Notre menu<');
    expect(svg.text).toContain(r.name.replace(/'/g, '&apos;'));
    expect(svg.text).not.toMatch(/Menu Général|EMPORTER|À Emporter|Comptoir/);
  });

  it('QRM-COMMANDE : la commande passée avec ce QR arrive « à emporter », sans table (« QR du menu »)', async () => {
    const r = R[country];
    const prod = await api('/api/catalog/products', {
      method: 'POST',
      token: r.token,
      body: { name: `Bissap ${country}`, productType: 'finished_good', unit: 'verre', sellingPrice: country === 'SN' ? 500 : 5000, costPrice: 0, inventoryTracking: 'none' },
    });
    expect(prod.status, JSON.stringify(prod.body)).toBe(201);
    const url = (await api('/api/qr/general-menu/link', { token: r.token })).body.data.url;
    const menu = await api(`/api/public/qr/menu/${tokenOfUrl(url)}`);
    expect(menu.body.data.table).toMatchObject({ code: 'MENU', tableType: 'menu', id: null });
    // Sans choix du client : « à emporter »
    const order = await api(`/api/public/qr/menu/${tokenOfUrl(url)}/orders`, {
      method: 'POST',
      body: { items: [{ productId: prod.body.data.id, quantity: 1 }], customerName: 'Fatou', customerPhone: country === 'SN' ? '+221 77 000 11 22' : '+224 620 00 11 22' },
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    const list = (await api('/api/qr/orders', { token: r.token })).body.data.orders as any[];
    const got = list.find((o) => o.id === order.body.data.id || o.order_number === order.body.data.order_number);
    expect(got).toMatchObject({ order_type: 'takeaway', table_code_snapshot: 'MENU', table_name_snapshot: 'QR du menu', table_id: null });
  });
});

describe('QRM-EMPORTER — désactiver ou supprimer la table « À emporter » ne change plus le QR du menu', () => {
  it('désactivée puis réactivée : le lien du menu ne bouge pas et le menu s’ouvre toujours', async () => {
    const r = R.SN;
    const emporter = (await tablesOf(r.token)).find((t) => t.code === 'EMPORTER');
    const url = (await api('/api/qr/general-menu/link', { token: r.token })).body.data.url;
    expect((await api(`/api/qr/tables/${emporter.id}`, { method: 'PUT', token: r.token, body: { isActive: false } })).status).toBe(200);
    // le QR de la table elle-même est bien désactivé…
    expect((await api(`/api/public/qr/menu/${emporter.qr_token}`)).text).toContain('TABLE_DISABLED');
    // …mais le QR du menu ne dépend pas d'elle
    expect((await api('/api/qr/general-menu/link', { token: r.token })).body.data.url).toBe(url);
    expect((await api(`/api/public/qr/menu/${tokenOfUrl(url)}`)).status).toBe(200);
    expect((await api(`/api/qr/tables/${emporter.id}`, { method: 'PUT', token: r.token, body: { isActive: true } })).status).toBe(200);
    expect((await api('/api/qr/general-menu/link', { token: r.token })).body.data.url).toBe(url);
  });

  it('supprimée : le lien du menu ne bouge pas et le menu s’ouvre toujours', async () => {
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: { companyName: 'Dibiterie Ndiaye', businessType: 'restaurant', currency: 'XOF', countryCode: 'SN', email: `qrmenu.del.${Date.now()}@teranga.sn`, password: PASSWORD, fullName: 'Propriétaire Ndiaye', acceptTerms: true },
    });
    const token = reg.body.data.token;
    const url = (await api('/api/qr/general-menu/link', { token })).body.data.url;
    const emp = (await tablesOf(token)).find((t) => t.code === 'EMPORTER');
    expect((await api(`/api/qr/tables/${emp.id}`, { method: 'DELETE', token })).status).toBe(200);
    expect((await api(`/api/public/qr/menu/${tokenOfUrl(url)}`)).status).toBe(200);
    expect((await api('/api/qr/general-menu/link', { token })).body.data.url).toBe(url);
  });
});

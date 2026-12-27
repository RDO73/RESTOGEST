import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Lot 2 du Super-Admin (suite), livraison 2, partie B : QR du menu pour les affiches, flyers et réseaux sociaux.
 * QRM-LIEN : le lien (et donc le QR) ne change pas ; « Copier le lien » donne exactement l'adresse du QR.
 * QRM-AFFICHE : « Notre menu » au lieu du nom technique ; le nom du restaurant reste.
 * QRM-COMMANDE : une commande passée avec ce QR arrive « à emporter », rattachée au point « À emporter ».
 * QRM-EMPORTER : ce qui se passe aujourd'hui si la table « À emporter » est désactivée ou supprimée (constat).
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
  it('QRM-LIEN : le lien est celui du point « À emporter », identique à chaque fois, sans rien modifier', async () => {
    const r = R[country];
    const before = await tablesOf(r.token);
    const emporter = before.find((t) => t.code === 'EMPORTER');
    expect(emporter?.table_type).toBe('takeaway_qr');
    const a = await api('/api/qr/general-menu/link', { token: r.token });
    expect(a.status).toBe(200);
    expect(a.body.data.companyName).toBe(r.name);
    expect(a.body.data.url).toMatch(/\/menu\/[A-Za-z0-9_-]+$/);
    expect(tokenOfUrl(a.body.data.url)).toBe(emporter.qr_token);
    const b = await api('/api/qr/general-menu/link', { token: r.token });
    expect(b.body.data.url).toBe(a.body.data.url);
    await api('/api/qr/general-menu/qrcode.svg', { token: r.token });
    const after = await tablesOf(r.token);
    expect(after.find((t) => t.code === 'EMPORTER').qr_token).toBe(emporter.qr_token);
    // le menu public répond toujours avec ce jeton (les affiches déjà imprimées marchent)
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

  it('QRM-COMMANDE : la commande passée avec ce QR arrive « à emporter », rattachée au point « À emporter »', async () => {
    const r = R[country];
    const prod = await api('/api/catalog/products', {
      method: 'POST',
      token: r.token,
      body: { name: `Bissap ${country}`, productType: 'finished_good', unit: 'verre', sellingPrice: country === 'SN' ? 500 : 5000, costPrice: 0, inventoryTracking: 'none' },
    });
    expect(prod.status, JSON.stringify(prod.body)).toBe(201);
    const url = (await api('/api/qr/general-menu/link', { token: r.token })).body.data.url;
    const menu = await api(`/api/public/qr/menu/${tokenOfUrl(url)}`);
    expect(menu.body.data.table).toMatchObject({ code: 'EMPORTER', tableType: 'takeaway_qr' });
    // Sans choix du client : « à emporter »
    const order = await api(`/api/public/qr/menu/${tokenOfUrl(url)}/orders`, {
      method: 'POST',
      body: { items: [{ productId: prod.body.data.id, quantity: 1 }], customerName: 'Fatou', customerPhone: country === 'SN' ? '+221 77 000 11 22' : '+224 620 00 11 22' },
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    const list = (await api('/api/qr/orders', { token: r.token })).body.data.orders as any[];
    const got = list.find((o) => o.id === order.body.data.id || o.order_number === order.body.data.order_number);
    expect(got).toMatchObject({ order_type: 'takeaway', table_code_snapshot: 'EMPORTER' });
  });
});

describe('QRM-EMPORTER — si la table « À emporter » est désactivée ou supprimée (constat, rien n’est changé ici)', () => {
  it('désactivée : l’ancien QR affiche « table désactivée » et le QR du menu passe sur une autre table', async () => {
    const r = R.SN;
    const emporter = (await tablesOf(r.token)).find((t) => t.code === 'EMPORTER');
    const oldUrl = (await api('/api/qr/general-menu/link', { token: r.token })).body.data.url;
    expect((await api(`/api/qr/tables/${emporter.id}`, { method: 'PUT', token: r.token, body: { isActive: false } })).status).toBe(200);
    const old = await api(`/api/public/qr/menu/${emporter.qr_token}`);
    expect(old.status).toBe(403);
    expect(old.text).toContain('TABLE_DISABLED');
    const newUrl = (await api('/api/qr/general-menu/link', { token: r.token })).body.data.url;
    expect(newUrl).not.toBe(oldUrl);
    const other = (await tablesOf(r.token)).find((t) => t.qr_token === tokenOfUrl(newUrl));
    expect(other.table_type).toBe('table'); // une table de salle : les commandes y seraient rattachées
    // réactivée : tout redevient comme avant, même lien
    expect((await api(`/api/qr/tables/${emporter.id}`, { method: 'PUT', token: r.token, body: { isActive: true } })).status).toBe(200);
    expect((await api('/api/qr/general-menu/link', { token: r.token })).body.data.url).toBe(oldUrl);
  });

  it('supprimée : refusé si elle a déjà reçu des commandes ; sinon l’ancien QR ne marche plus', async () => {
    // SN : le point « À emporter » a reçu une commande (QRM-COMMANDE) → suppression refusée
    const sn = (await tablesOf(R.SN.token)).find((t) => t.code === 'EMPORTER');
    expect((await api(`/api/qr/tables/${sn.id}`, { method: 'DELETE', token: R.SN.token })).status).toBe(409);
    // Nouveau restaurant sans commande : la suppression passe et l'ancien lien est perdu
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: { companyName: 'Dibiterie Ndiaye', businessType: 'restaurant', currency: 'XOF', countryCode: 'SN', email: `qrmenu.del.${Date.now()}@teranga.sn`, password: PASSWORD, fullName: 'Propriétaire Ndiaye', acceptTerms: true },
    });
    const token = reg.body.data.token;
    const url = (await api('/api/qr/general-menu/link', { token })).body.data.url;
    const emp = (await tablesOf(token)).find((t) => t.code === 'EMPORTER');
    expect((await api(`/api/qr/tables/${emp.id}`, { method: 'DELETE', token })).status).toBe(200);
    expect((await api(`/api/public/qr/menu/${tokenOfUrl(url)}`)).status).toBe(404);
    expect((await api('/api/qr/general-menu/link', { token })).body.data.url).not.toBe(url);
  });
});

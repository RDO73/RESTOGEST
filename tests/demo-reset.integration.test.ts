import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';

/**
 * Démo (vitrine prospects) : la réinitialisation doit réussir et restaurer le catalogue complet,
 * y compris quand :
 *  - le stock de croissants a été entamé par des ventes (réassort → appel de set_session_context) ;
 *  - l'espace démo a été créé par une version antérieure avec un catalogue incomplet
 *    (cas constaté sur preprod / production : 2 produits vendables seulement).
 */

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
let demo: typeof import('../src/db/demo-seed.js');

async function api(urlPath: string, opts: { method?: string; token?: string; body?: any } = {}) {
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

async function demoToken(): Promise<string> {
  const r = await api('/api/auth/demo', { method: 'POST' });
  expect(r.status).toBe(200);
  return r.body.data.token;
}

async function sellableCount(token: string): Promise<number> {
  const r = await api('/api/catalog/products?sellableOnly=true', { token });
  expect(r.status).toBe(200);
  return r.body.data.length;
}

async function croissantStock(): Promise<number> {
  const r = await adminPoolRef!.query(
    `SELECT COALESCE(current_quantity, 0) AS qty FROM public.stock_levels WHERE company_id = $1 AND product_id = $2`,
    [demo.DEMO_TENANT_ID, demo.DEMO_PROD_CROISSANT]
  );
  return Number(r.rows[0]?.qty || 0);
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-demo-reset-'));
    process.env.PGLITE_DATA_DIR = tempDataDir;
  }
  const [{ app }, { adminPool, appPool }, { applyMigrations }, demoSeed] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
    import('../src/db/demo-seed.js'),
  ]);
  adminPoolRef = adminPool;
  appPoolRef = appPool;
  demo = demoSeed;
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${(server.address() as any).port}`;
      resolve();
    });
  });
}, 90_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('Démo — réinitialisation fiable', () => {
  it('après des ventes de croissants (stock < 30), la réinitialisation réussit et réassort à 30', async () => {
    const token = await demoToken();
    expect(await sellableCount(token)).toBeGreaterThanOrEqual(12);
    expect(await croissantStock()).toBe(30);

    const sale = await api('/api/sales/express', {
      method: 'POST',
      token,
      body: {
        items: [{ productId: demo.DEMO_PROD_CROISSANT, quantity: 5 }],
        paymentMethod: 'cash',
        amount: 4500,
        tenderedAmount: 4500,
      },
    });
    expect(sale.status).toBe(201);
    expect(await croissantStock()).toBe(25);

    const reset = await api('/api/auth/demo/reset', { method: 'POST', token });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(await croissantStock()).toBe(30);
    expect(await sellableCount(token)).toBeGreaterThanOrEqual(12);
  });

  it('une démo créée par une version antérieure (catalogue incomplet) retrouve au moins 12 produits vendables', async () => {
    // Simuler l'état constaté sur preprod : seuls Espresso / Croissant / boissons à recette subsistent.
    const legacyMissing = [
      demo.DEMO_PROD_THIEB,
      demo.DEMO_PROD_YASSA,
      demo.DEMO_PROD_MAFE,
      demo.DEMO_PROD_CAPITAINE,
      demo.DEMO_PROD_PAIN_CHOC,
      demo.DEMO_PROD_BRIOCHE,
      demo.DEMO_PROD_TARTE_MANGUE,
      demo.DEMO_PROD_ECLAIR,
      demo.DEMO_PROD_GINGEMBRE,
      demo.DEMO_PROD_CAFE_TOUBA,
      demo.DEMO_PROD_BISSAP,
    ];
    await adminPoolRef!.query(`DELETE FROM public.recipe_ingredients WHERE company_id = $1 AND recipe_id IN ($2, $3)`, [
      demo.DEMO_TENANT_ID,
      demo.DEMO_RECIPE_TOUBA,
      demo.DEMO_RECIPE_BISSAP,
    ]);
    await adminPoolRef!.query(`DELETE FROM public.recipes WHERE company_id = $1 AND id IN ($2, $3)`, [
      demo.DEMO_TENANT_ID,
      demo.DEMO_RECIPE_TOUBA,
      demo.DEMO_RECIPE_BISSAP,
    ]);
    await adminPoolRef!.query(`DELETE FROM public.stock_levels WHERE company_id = $1 AND product_id = ANY($2::UUID[])`, [
      demo.DEMO_TENANT_ID,
      legacyMissing,
    ]);
    await adminPoolRef!.query(`DELETE FROM public.products WHERE company_id = $1 AND id = ANY($2::UUID[])`, [
      demo.DEMO_TENANT_ID,
      legacyMissing,
    ]);
    // Résidu réel constaté sur preprod : ticket « en attente » vide (total 0) portant un paiement.
    const residueToken = await demoToken();
    const pending = await api('/api/sales', { method: 'POST', token: residueToken, body: {} });
    expect(pending.status).toBe(201);
    const residueId = pending.body.data.id;
    expect((await api(`/api/sales/${residueId}/items`, { method: 'POST', token: residueToken, body: { productId: demo.DEMO_PROD_ESPRESSO, quantity: 1 } })).status).toBe(201);
    expect((await api(`/api/sales/${residueId}/payments`, { method: 'POST', token: residueToken, body: { amount: 500, paymentMethod: 'cash' } })).status).toBe(201);
    await adminPoolRef!.query(`DELETE FROM public.sale_items WHERE sale_id = $1`, [residueId]);
    await adminPoolRef!.query(`UPDATE public.sales SET total_amount = 0 WHERE id = $1`, [residueId]);

    demo.clearHydrationCaches(); // nouveau démarrage à froid (serveur redéployé)

    const token = await demoToken();
    expect(await sellableCount(token)).toBeGreaterThanOrEqual(12);

    // Et la réinitialisation conserve le catalogue complet
    const reset = await api('/api/auth/demo/reset', { method: 'POST', token });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(await sellableCount(token)).toBeGreaterThanOrEqual(12);
    const dupes = await adminPoolRef!.query(
      `SELECT COUNT(*)::INT AS n FROM (SELECT recipe_id, ingredient_id FROM public.recipe_ingredients WHERE company_id = $1 GROUP BY 1, 2 HAVING COUNT(*) > 1) d`,
      [demo.DEMO_TENANT_ID]
    );
    expect(dupes.rows[0].n).toBe(0);
  });

  it('la réinitialisation reste réservée à l’espace démo', async () => {
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: {
        companyName: 'Vrai restaurant',
        businessType: 'restaurant',
        currency: 'XOF',
        countryCode: 'SN',
        email: `demo.reset.${Date.now()}@teranga.sn`,
        password: 'MotDePasseDemo!2026',
        fullName: 'Vrai Propriétaire',
        acceptTerms: true,
      },
    });
    expect(reg.status).toBe(201);
    const r = await api('/api/auth/demo/reset', { method: 'POST', token: reg.body.data.token });
    expect(r.status).toBe(403);
  });
});

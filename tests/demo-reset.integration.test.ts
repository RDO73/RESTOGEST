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

/**
 * Catalogue exact attendu : 19 produits officiels actifs (6 matières premières + 13 produits finis),
 * aucun autre produit actif, aucun nom en double, et 13 produits vendables au POS (API).
 */
async function expectExactOfficialCatalog(token: string): Promise<void> {
  expect(demo.DEMO_CATALOG.length).toBe(19);
  expect(demo.DEMO_SELLABLE_PRODUCT_COUNT).toBe(13);
  const active = await adminPoolRef!.query(
    `SELECT id, name, category_id, selling_price, product_type FROM public.products
     WHERE company_id = $1 AND is_active = TRUE ORDER BY id`,
    [demo.DEMO_TENANT_ID]
  );
  expect(active.rows.map((r: any) => r.id).sort()).toEqual([...demo.DEMO_SEED_PRODUCT_IDS].sort());
  for (const row of active.rows as any[]) {
    const ref = demo.DEMO_CATALOG.find((p) => p.id === row.id)!;
    expect(row.name).toBe(ref.name);
    expect(row.category_id).toBe(ref.category_id);
    expect(Number(row.selling_price)).toBe(ref.selling_price);
    expect(row.product_type).toBe(ref.product_type);
  }
  const names = active.rows.map((r: any) => String(r.name).trim().toLowerCase());
  expect(new Set(names).size).toBe(names.length);

  const r = await api('/api/catalog/products?sellableOnly=true', { token });
  expect(r.status).toBe(200);
  const expectedSellable = demo.DEMO_CATALOG.filter((p) => p.product_type === 'finished_good' && p.selling_price > 0)
    .map((p) => p.name)
    .sort();
  expect(r.body.data.map((p: any) => p.name).sort()).toEqual(expectedSellable);
  expect(r.body.data.length).toBe(13);
}

const waitResetThrottle = () => new Promise((r) => setTimeout(r, 4200));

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
    await expectExactOfficialCatalog(token);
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
    await expectExactOfficialCatalog(token);
  });

  it('une démo créée par une version antérieure (catalogue incomplet) retrouve exactement les 19 produits officiels (13 vendables)', async () => {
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
    await expectExactOfficialCatalog(token);

    // Et la réinitialisation conserve le catalogue complet
    await waitResetThrottle();
    const reset = await api('/api/auth/demo/reset', { method: 'POST', token });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    await expectExactOfficialCatalog(token);
    const dupes = await adminPoolRef!.query(
      `SELECT COUNT(*)::INT AS n FROM (SELECT recipe_id, ingredient_id FROM public.recipe_ingredients WHERE company_id = $1 GROUP BY 1, 2 HAVING COUNT(*) > 1) d`,
      [demo.DEMO_TENANT_ID]
    );
    expect(dupes.rows[0].n).toBe(0);
  });

  it('la réinitialisation annule les modifications d’un visiteur sur TOUT le catalogue officiel', async () => {
    const token = await demoToken();
    const T = demo.DEMO_TENANT_ID;
    // Modifications réalistes d'un visiteur : renommage, prix, catégorie, archivage, doublon de nom,
    // nouvelle catégorie, recette concurrente active sur l'Espresso, quantité de recette modifiée.
    await adminPoolRef!.query(`UPDATE public.products SET name = 'Yassa modifié' WHERE company_id = $1 AND id = $2`, [T, demo.DEMO_PROD_YASSA]);
    await adminPoolRef!.query(`UPDATE public.products SET selling_price = 1 WHERE company_id = $1 AND id = $2`, [T, demo.DEMO_PROD_ECLAIR]);
    await adminPoolRef!.query(`UPDATE public.products SET is_active = FALSE WHERE company_id = $1 AND id = $2`, [T, demo.DEMO_PROD_MAFE]);
    await adminPoolRef!.query(`UPDATE public.products SET selling_price = 0 WHERE company_id = $1 AND id = $2`, [T, demo.DEMO_PROD_GINGEMBRE]);
    await adminPoolRef!.query(`UPDATE public.categories SET name = 'Renommée' WHERE company_id = $1 AND id = $2`, [T, demo.DEMO_CAT_DESSERTS]);
    const visitorCat = '00000000-0000-4000-8000-0000000000f1';
    await adminPoolRef!.query(`INSERT INTO public.categories (id, company_id, name) VALUES ($1, $2, 'Catégorie visiteur')`, [visitorCat, T]);
    await adminPoolRef!.query(`UPDATE public.products SET category_id = $3 WHERE company_id = $1 AND id = $2`, [T, demo.DEMO_PROD_BRIOCHE, visitorCat]);
    await adminPoolRef!.query(
      `INSERT INTO public.products (company_id, category_id, name, product_type, unit, selling_price, inventory_tracking)
       VALUES ($1, $2, 'Café Espresso', 'finished_good', 'tasse', 700, 'none')`,
      [T, demo.DEMO_CAT_BOISSONS]
    );
    await adminPoolRef!.query(`UPDATE public.recipes SET is_active = FALSE WHERE company_id = $1 AND id = $2`, [T, demo.DEMO_RECIPE_ESPRESSO]);
    await adminPoolRef!.query(
      `INSERT INTO public.recipes (company_id, finished_product_id, name, output_quantity, is_active) VALUES ($1, $2, 'Recette visiteur', 1, TRUE)`,
      [T, demo.DEMO_PROD_ESPRESSO]
    );
    await adminPoolRef!.query(
      `UPDATE public.recipe_ingredients SET quantity_required = 9 WHERE company_id = $1 AND recipe_id = $2`,
      [T, demo.DEMO_RECIPE_BISSAP]
    );

    await waitResetThrottle(); // la route ignore une 2e réinitialisation à moins de 4 s (anti-abus)
    const reset = await api('/api/auth/demo/reset', { method: 'POST', token });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    await expectExactOfficialCatalog(token);

    const cats = await adminPoolRef!.query(`SELECT id, name FROM public.categories WHERE company_id = $1 ORDER BY id`, [T]);
    expect(cats.rows.map((c: any) => c.id)).toEqual(demo.DEMO_CATEGORIES.map((c) => c.id).sort());
    expect(cats.rows.find((c: any) => c.id === demo.DEMO_CAT_DESSERTS).name).toBe('Desserts Maison');

    const espressoRecipes = await adminPoolRef!.query(
      `SELECT id FROM public.recipes WHERE company_id = $1 AND finished_product_id = $2 AND is_active = TRUE`,
      [T, demo.DEMO_PROD_ESPRESSO]
    );
    expect(espressoRecipes.rows.map((r: any) => r.id)).toEqual([demo.DEMO_RECIPE_ESPRESSO]);
    const bissapQty = await adminPoolRef!.query(
      `SELECT ingredient_id, quantity_required::FLOAT AS q FROM public.recipe_ingredients WHERE company_id = $1 AND recipe_id = $2 ORDER BY q`,
      [T, demo.DEMO_RECIPE_BISSAP]
    );
    expect(bissapQty.rows.map((r: any) => r.q)).toEqual([0.04, 0.05]);

    // Une 2e réinitialisation consécutive est idempotente (aucun doublon, même catalogue)
    await waitResetThrottle();
    const reset2 = await api('/api/auth/demo/reset', { method: 'POST', token });
    expect(reset2.status).toBe(200);
    await expectExactOfficialCatalog(token);
  });

  it('correction A : la caisse en cours est clôturée (compté = attendu), une caisse neuve est ouverte à 50 000, résumé honnête', async () => {
    const token = await demoToken();
    const T = demo.DEMO_TENANT_ID;
    const openSession = async () =>
      (await adminPoolRef!.query(`SELECT id, opening_amount::FLOAT AS o FROM public.cash_sessions WHERE company_id = $1 AND status = 'open'`, [T])).rows;
    // Cas 1 : attendu positif (fond - petite dépense)
    let open = await openSession();
    expect(open.length).toBe(1);
    const first = open[0];
    expect((await api('/api/cash/expenses', { method: 'POST', token, body: { category: 'Test', amount: 10000, description: 'Essai A' } })).status).toBe(201);
    expect((await api('/api/purchases', { method: 'POST', token, body: { reference: `ACH-A-${Date.now()}`, withoutSupplier: true } })).status).toBe(201);
    await waitResetThrottle();
    let r = await api('/api/auth/demo/reset', { method: 'POST', token });
    expect(r.status).toBe(200);
    expect(r.body.data.openPurchases).toBe(1);
    expect(r.body.data.cashClosed).toEqual({ expected: first.o - 10000, counted: first.o - 10000, difference: 0, note: 'Clôture automatique de la démo' });
    expect(r.body.data.newCashOpening).toBe(50000);
    const closed1 = (await adminPoolRef!.query(`SELECT status, difference_amount::FLOAT AS d FROM public.cash_sessions WHERE id = $1`, [first.id])).rows[0];
    expect(closed1).toEqual({ status: 'closed', d: 0 });
    open = await openSession();
    expect(open.length).toBe(1);
    expect(open[0].o).toBe(50000);
    expect(open[0].id).not.toBe(first.id);

    // Cas 2 : dépenses > encaissements → attendu négatif ; la procédure refuse un compté négatif → compté 0
    const second = open[0];
    // Lot C : l'application refuse désormais une dépense plus grande que le tiroir. Une caisse négative
    // reste possible pour les données d'avant le lot C : elle est reproduite ici directement en base locale.
    const refused = await api('/api/cash/expenses', { method: 'POST', token, body: { category: 'Test', amount: 200000, description: 'Essai A négatif' } });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe('INSUFFICIENT_CASH_IN_DRAWER');
    await adminPoolRef!.query(
      `INSERT INTO public.expenses (company_id, cash_session_id, category, amount, description) VALUES ($1, $2, 'Test', 200000, 'Essai A négatif (avant lot C)')`,
      [T, second.id]
    );
    await waitResetThrottle();
    r = await api('/api/auth/demo/reset', { method: 'POST', token });
    expect(r.status).toBe(200);
    expect(r.body.data.cashClosed).toEqual({ expected: -150000, counted: 0, difference: 150000, note: 'Clôture automatique de la démo — caisse négative remise à zéro' });
    // Historique des Z : la mention est visible sur la caisse clôturée, et dans son rapport Z
    const list = await api('/api/cash/sessions', { token });
    expect(list.status).toBe(200);
    const z2 = list.body.data.find((x: any) => x.id === second.id);
    expect(z2.auto_close_note).toBe('Clôture automatique de la démo — caisse négative remise à zéro');
    expect(list.body.data.find((x: any) => x.id === first.id).auto_close_note).toBe('Clôture automatique de la démo');
    expect(list.body.data.find((x: any) => x.status === 'open').auto_close_note).toBeNull();
    const detail = await api(`/api/cash/sessions/${second.id}`, { token });
    expect(detail.body.data.auto_close_note).toBe('Clôture automatique de la démo — caisse négative remise à zéro');
    // Le journal reçoit une ligne AJOUTÉE (aucune modification de ligne existante)
    const logs = await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.audit_logs WHERE company_id = $1 AND action = 'demo.cash_auto_closed'`, [T]);
    expect(logs.rows[0].n).toBeGreaterThanOrEqual(2);
    open = await openSession();
    expect(open.length).toBe(1);
    expect(open[0].o).toBe(50000);
    expect(open[0].id).not.toBe(second.id);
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

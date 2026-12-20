import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';

let server: Server;
let baseUrl: string;
let token: string;
let companyId: string;
let cashSessionId: string;
let croissantId: string; // 900 XOF, tracking none (service/unlimited pour tester monnaie)
let thiebId: string; // 2500 XOF, direct stocked (stock 5)
let rawMatId: string; // 0 XOF, raw_material
let zeroDishId: string; // 0 XOF, finished_good
let sellableCatId: string;
let emptyCatId: string;
let qrToken: string;

let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;

async function api(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any }> {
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

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-p0-'));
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
      const addr = server.address() as any;
      baseUrl = `http://localhost:${addr.port}`;
      resolve();
    });
  });

  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: 'Pâtisserie Teranga Express',
      businessType: 'restaurant',
      currency: 'XOF',
      email: `p0_test_${Date.now()}@teranga.sn`,
      password: 'PasswordSolide2026!',
      fullName: 'Aminata Diallo',
      acceptTerms: true,
    },
  });
  expect(reg.status).toBe(201);
  token = reg.body.data.token;
  companyId = reg.body.data.companyId;

  const openCash = await api('/api/cash/sessions/open', {
    method: 'POST',
    token,
    body: { openingAmount: 10000 },
  });
  expect(openCash.status).toBe(201);
  cashSessionId = openCash.body.data.id;

  const catSell = await api('/api/catalog/categories', {
    method: 'POST',
    token,
    body: { name: 'Viennoiseries & Plats' },
  });
  expect(catSell.status).toBe(201);
  sellableCatId = catSell.body.data.id;

  const catEmpty = await api('/api/catalog/categories', {
    method: 'POST',
    token,
    body: { name: 'MANGUE' },
  });
  expect(catEmpty.status).toBe(201);
  emptyCatId = catEmpty.body.data.id;

  const p1 = await api('/api/catalog/products', {
    method: 'POST',
    token,
    body: {
      categoryId: sellableCatId,
      name: 'Croissant Beurre',
      productType: 'finished_good',
      unit: 'pièce',
      sellingPrice: 900,
      costPrice: 300,
      inventoryTracking: 'none',
    },
  });
  expect(p1.status).toBe(201);
  croissantId = p1.body.data.id;

  const p2 = await api('/api/catalog/products', {
    method: 'POST',
    token,
    body: {
      categoryId: sellableCatId,
      name: 'Thiéboudienne Royal',
      productType: 'finished_good',
      unit: 'plat',
      sellingPrice: 2500,
      costPrice: 1200,
      inventoryTracking: 'direct',
    },
  });
  expect(p2.status).toBe(201);
  thiebId = p2.body.data.id;

  // Approvisionner 5 plats de Thiéboudienne
  const adj = await api('/api/inventory/adjustments', {
    method: 'POST',
    token,
    body: {
      productId: thiebId,
      movementType: 'adjustment',
      quantityDelta: 5,
      notes: 'Stock initial test P0',
    },
  });
  expect(adj.status).toBe(201);

  const pRaw = await api('/api/catalog/products', {
    method: 'POST',
    token,
    body: {
      categoryId: emptyCatId,
      name: 'Farine T55 Sac',
      productType: 'raw_material',
      unit: 'kg',
      sellingPrice: 0,
      costPrice: 700,
      inventoryTracking: 'direct',
    },
  });
  expect(pRaw.status).toBe(201);
  rawMatId = pRaw.body.data.id;

  const pZero = await api('/api/catalog/products', {
    method: 'POST',
    token,
    body: {
      name: 'Article Offre 0 XOF',
      productType: 'finished_good',
      unit: 'pièce',
      sellingPrice: 0,
      costPrice: 0,
      inventoryTracking: 'none',
    },
  });
  expect(pZero.status).toBe(201);
  zeroDishId = pZero.body.data.id;

  const tablesRes = await api('/api/qr/tables', { token });
  expect(tablesRes.status).toBe(200);
  qrToken = tablesRes.body.data[0].qr_token;
}, 60_000); // aligné sur hookTimeout (vitest.config.ts) : 15 fichiers en parallèle

afterAll(async () => {
  await new Promise<void>((resolve) => {
    if (server) server.close(() => resolve());
    else resolve();
  });
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('Suite critique P0 — POS Express, Monnaie, Livraison, IBAN, Promo, Catalogue POS/QR', () => {
  it('P0.1 + P0.2 : Paiement exact (900/900) puis billet supérieur (2000 sur 900) sans erreur trop-perçu', async () => {
    // 1. Paiement exact via POST /api/sales/express
    const exact = await api('/api/sales/express', {
      method: 'POST',
      token,
      body: {
        items: [{ productId: croissantId, quantity: 1 }],
        paymentMethod: 'cash',
        tenderedAmount: 900,
      },
    });
    expect(exact.status).toBe(201);
    expect(exact.body.data.totals.totalAmount).toBe(900);
    expect(exact.body.data.totals.paidAmount).toBe(900);
    expect(exact.body.data.totals.tenderedAmount).toBe(900);
    expect(exact.body.data.totals.changeAmount).toBe(0);

    // 2. Paiement billet 2000 sur 900 -> monnaie à rendre 1100, net comptabilisé = 900
    const over = await api('/api/sales/express', {
      method: 'POST',
      token,
      body: {
        items: [{ productId: croissantId, quantity: 1 }],
        paymentMethod: 'cash',
        tenderedAmount: 2000,
      },
    });
    expect(over.status).toBe(201);
    expect(over.body.data.receiptHeader.status).toBe('completed');
    expect(over.body.data.totals.totalAmount).toBe(900);
    expect(over.body.data.totals.paidAmount).toBe(900);
    expect(over.body.data.totals.tenderedAmount).toBe(2000);
    expect(over.body.data.totals.changeAmount).toBe(1100);
    expect(over.body.data.payments[0].amount).toBe(900);
    expect(over.body.data.payments[0].tenderedAmount).toBe(2000);
    expect(over.body.data.payments[0].changeAmount).toBe(1100);

    // Vérifier le solde caisse : 10000 + 900 + 900 = 11800 (jamais 12900!)
    const cash = await api('/api/cash/sessions/current', { token });
    expect(cash.status).toBe(200);
    expect(cash.body.data.metrics.cashIn).toBe(1800);
    // Comptage à l'aveugle : solde masqué avant clôture ; fond 10000 + espèces 1800 = 11800
    expect(cash.body.data.metrics.theoreticalCashInDrawer).toBeNull();
    expect(cash.body.data.zReport.openingAmount + cash.body.data.metrics.cashIn).toBe(11800);
    expect(cash.body.data.zReport.totalCollected).toBe(1800);

    // 3. Même scénario en flux classique 2 étapes (/payments 2000 + /complete)
    const sRes = await api('/api/sales', { method: 'POST', token, body: {} });
    const saleId = sRes.body.data.id;
    await api(`/api/sales/${saleId}/items`, {
      method: 'POST',
      token,
      body: { productId: croissantId, quantity: 1 },
    });
    const payStep = await api(`/api/sales/${saleId}/payments`, {
      method: 'POST',
      token,
      body: { paymentMethod: 'cash', amount: 2000 },
    });
    expect(payStep.status).toBe(201);
    expect(payStep.body.data.appliedAmount).toBe(900);
    expect(payStep.body.data.tenderedAmount).toBe(2000);
    expect(payStep.body.data.changeAmount).toBe(1100);

    const compStep = await api(`/api/sales/${saleId}/complete`, { method: 'POST', token });
    expect(compStep.status).toBe(200);
    expect(compStep.body.data.status).toBe('completed');

    // 4. Surpaiement Wave / Carte refusé proprement sans créer de vente orpheline
    const beforeSales = (await api('/api/sales', { token })).body.data.length;
    const waveOver = await api('/api/sales/express', {
      method: 'POST',
      token,
      body: {
        items: [{ productId: croissantId, quantity: 1 }],
        paymentMethod: 'wave',
        amount: 2000,
      },
    });
    expect(waveOver.status).toBe(400);
    expect(waveOver.body.error.code).toBe('OVERPAYMENT_NON_CASH_NOT_ALLOWED');
    const afterSales = (await api('/api/sales', { token })).body.data.length;
    expect(afterSales).toBe(beforeSales);
  });

  it('P0.1 (QR) : Encaissement commande QR avec billet 2000 sur 900 rend 1100 sans erreur', async () => {
    const qrOrder = await api(`/api/public/qr/menu/${qrToken}/orders`, {
      method: 'POST',
      body: {
        orderType: 'dine_in',
        customerName: 'Client P0',
        customerPhone: '+221770000001',
        items: [{ productId: croissantId, quantity: 1 }],
      },
    });
    expect(qrOrder.status).toBe(201);
    const orderId = qrOrder.body.data.id;

    const payQr = await api(`/api/qr/orders/${orderId}/pay`, {
      method: 'POST',
      token,
      body: { paymentMethod: 'cash', amount: 2000 },
    });
    expect(payQr.status).toBe(200);
    expect(payQr.body.data.appliedAmount).toBe(900);
    expect(payQr.body.data.tenderedAmount).toBe(2000);
    expect(payQr.body.data.changeAmount).toBe(1100);
    expect(payQr.body.data.paymentStatus).toBe('paid');
  });

  it('P0.2 : Atomicité, multi-paiements, stock insuffisant sans paiement orphelin, double-clic et retrait paiement pending', async () => {
    // 1. Insuffisance paiement express -> aucune vente ni paiement créé
    const cashBefore = (await api('/api/cash/sessions/current', { token })).body.data.metrics.cashIn;
    const shortExpress = await api('/api/sales/express', {
      method: 'POST',
      token,
      body: {
        items: [{ productId: croissantId, quantity: 1 }],
        paymentMethod: 'cash',
        amount: 500,
      },
    });
    expect(shortExpress.status).toBe(400);
    expect(shortExpress.body.error.code).toBe('INSUFFICIENT_PAYMENT');
    const cashAfterShort = (await api('/api/cash/sessions/current', { token })).body.data.metrics.cashIn;
    expect(cashAfterShort).toBe(cashBefore);

    // 2. Stock insuffisant sur Express -> rollback intégral (0 paiement orphelin)
    const noStock = await api('/api/sales/express', {
      method: 'POST',
      token,
      body: {
        items: [{ productId: thiebId, quantity: 99 }],
        paymentMethod: 'cash',
        amount: 250000,
      },
    });
    expect(noStock.status).toBe(422);
    const cashAfterStockFail = (await api('/api/cash/sessions/current', { token })).body.data.metrics.cashIn;
    expect(cashAfterStockFail).toBe(cashBefore);

    // 3. Paiement mixte (Wave 2000 + Espèces 2000 sur plat 2500 -> rendu 1500)
    const mixed = await api('/api/sales/express', {
      method: 'POST',
      token,
      body: {
        items: [{ productId: thiebId, quantity: 1 }],
        payments: [
          { paymentMethod: 'wave', amount: 2000, reference: 'Wave' },
          { paymentMethod: 'cash', amount: 2000 },
        ],
      },
    });
    expect(mixed.status).toBe(201);
    expect(mixed.body.data.totals.totalAmount).toBe(2500);
    expect(mixed.body.data.totals.paidAmount).toBe(2500);
    expect(mixed.body.data.totals.changeAmount).toBe(1500);

    // 4. Vente pending + acompte partiel : exclu du CA/Z + empêche clôture caisse + retrait audité fonctionne
    const pendSale = await api('/api/sales', { method: 'POST', token, body: {} });
    const pendId = pendSale.body.data.id;
    await api(`/api/sales/${pendId}/items`, {
      method: 'POST',
      token,
      body: { productId: croissantId, quantity: 2 }, // 1800 XOF
    });
    const partPay = await api(`/api/sales/${pendId}/payments`, {
      method: 'POST',
      token,
      body: { paymentMethod: 'cash', amount: 500 },
    });
    expect(partPay.status).toBe(201);
    const payId = partPay.body.data.id;

    // Le Z report ne doit pas comptabiliser les 500 de la vente pending dans totalCollected ni cashIn
    const cashWhilePending = await api('/api/cash/sessions/current', { token });
    expect(cashWhilePending.body.data.metrics.pendingCashInDrawer).toBeNull(); // masqué avant clôture
    expect(cashWhilePending.body.data.zReport.pendingPaymentsTotal).toBe(500);

    // Clôturer la caisse pendant qu'un ticket pending détient un paiement est bloqué proprement
    const closeBlocked = await api(`/api/cash/sessions/${cashSessionId}/close`, {
      method: 'POST',
      token,
      body: { actualAmount: 10000 },
    });
    expect(closeBlocked.status).toBe(409);
    expect(closeBlocked.body.error.code).toBe('PENDING_SALE_PAYMENTS');

    // Retrait du paiement sur la vente pending
    const delPay = await api(`/api/sales/${pendId}/payments/${payId}`, {
      method: 'DELETE',
      token,
    });
    expect(delPay.status).toBe(200);
    expect(delPay.body.data.paidAmount).toBe(0);
    expect(delPay.body.data.remainingDue).toBe(1800);

    // Audit log DELETE_PENDING_PAYMENT vérifié en base
    const auditRes = await adminPoolRef!.query(
      `SELECT action, record_id FROM public.audit_logs
       WHERE company_id = $1 AND action = 'DELETE_PENDING_PAYMENT' AND record_id = $2`,
      [companyId, payId]
    );
    expect(auditRes.rows.length).toBe(1);

    // 5. Simulation double-clic sur POST /api/sales/:id/checkout-express : 1 seul encaissement, stock intact
    const [chk1, chk2] = await Promise.all([
      api(`/api/sales/${pendId}/checkout-express`, {
        method: 'POST',
        token,
        body: { paymentMethod: 'cash', amount: 2000 },
      }),
      api(`/api/sales/${pendId}/checkout-express`, {
        method: 'POST',
        token,
        body: { paymentMethod: 'cash', amount: 2000 },
      }),
    ]);
    const statuses = [chk1.status, chk2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
  });

  it('P0.3 : Frais de livraison automatiques dans le total sans article factice dupliqué', async () => {
    // Création avec deliveryFee 1000
    const sRes = await api('/api/sales', {
      method: 'POST',
      token,
      body: { deliveryFee: 1000 },
    });
    expect(sRes.status).toBe(201);
    const saleId = sRes.body.data.id;

    await api(`/api/sales/${saleId}/items`, {
      method: 'POST',
      token,
      body: { productId: croissantId, quantity: 1 }, // 900
    });

    // Vérifier total calculé = 1900 (900 + 1000)
    const d1 = await api(`/api/sales/${saleId}`, { token });
    expect(d1.body.data.computedTotals.deliveryFee).toBe(1000);
    expect(d1.body.data.computedTotals.totalDue).toBe(1900);

    // Modification frais à 1500 -> pas de doublon
    await api(`/api/sales/${saleId}`, {
      method: 'PUT',
      token,
      body: { deliveryFee: 1500 },
    });
    const d2 = await api(`/api/sales/${saleId}`, { token });
    expect(d2.body.data.items.length).toBe(1);
    expect(d2.body.data.computedTotals.totalDue).toBe(2400);

    // Suppression frais (remis à 0)
    await api(`/api/sales/${saleId}`, {
      method: 'PUT',
      token,
      body: { deliveryFee: 0 },
    });
    const d3 = await api(`/api/sales/${saleId}`, { token });
    expect(d3.body.data.computedTotals.totalDue).toBe(900);

    // Encaissement express direct avec frais de livraison 1000 + espèces 3000 -> total 1900, rendu 1100
    const delivExpress = await api('/api/sales/express', {
      method: 'POST',
      token,
      body: {
        items: [{ productId: croissantId, quantity: 1 }],
        deliveryFee: 1000,
        paymentMethod: 'cash',
        tenderedAmount: 3000,
      },
    });
    expect(delivExpress.status).toBe(201);
    expect(delivExpress.body.data.items.length).toBe(1);
    expect(delivExpress.body.data.totals.deliveryFee).toBe(1000);
    expect(delivExpress.body.data.totals.totalAmount).toBe(1900);
    expect(delivExpress.body.data.totals.changeAmount).toBe(1100);
  });

  it('P0.4 + P0.6 : Aucun IBAN factice SN08 0010 2030 et mentions-legales sans mention brouillon', async () => {
    const pub = await api('/api/subscriptions/plans/public');
    expect(pub.status).toBe(200);
    const pubJson = JSON.stringify(pub.body);
    expect(pubJson).not.toContain('SN08 0010 2030 4050 6070 8090');
    expect(pub.body.data.merchant?.bank_iban ?? null).toBeNull();

    const cur = await api('/api/subscriptions/current', { token });
    expect(cur.status).toBe(200);
    expect(JSON.stringify(cur.body)).not.toContain('SN08 0010 2030 4050 6070 8090');

    const mentionsHtml = fs.readFileSync(
      path.join(process.cwd(), 'src/public/mentions-legales.html'),
      'utf-8'
    );
    expect(mentionsHtml).not.toContain('sous réserve de validation juridique de cette');
  });

  it('P0.5 : Validation serveur promo BIENVENUE10 (-10%), rejet code invalide et blocage réutilisation', async () => {
    // 1. Code invalide rejeté
    const bad = await api('/api/subscriptions/validate-promo', {
      method: 'POST',
      token,
      body: { planCode: 'PRO', billingPeriod: 'monthly', promoCode: 'FAUX99' },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_PROMO_CODE');

    // 2. BIENVENUE10 valide
    const ok = await api('/api/subscriptions/validate-promo', {
      method: 'POST',
      token,
      body: { planCode: 'PRO', billingPeriod: 'monthly', promoCode: 'bienvenue10' },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.promoCode).toBe('BIENVENUE10');
    expect(ok.body.data.discountPercent).toBe(10);
    expect(ok.body.data.discountAmount).toBeGreaterThan(0);
    expect(ok.body.data.totalAfterDiscount).toBe(
      ok.body.data.totalBeforeDiscount - ok.body.data.discountAmount
    );

    // 3. Soumission transaction avec BIENVENUE10
    const tx = await api('/api/subscriptions/transactions', {
      method: 'POST',
      token,
      body: {
        countryCode: 'SN',
        planCode: 'PRO',
        billingPeriod: 'monthly',
        paymentMethod: 'wave',
        payerPhone: '+221771234567',
        manualReference: 'WAVE-PROMO-001',
        promoCode: 'BIENVENUE10',
      },
    });
    expect(tx.status).toBe(201);
    expect(tx.body.data.transaction.promo_code).toBe('BIENVENUE10');
    expect(Number(tx.body.data.transaction.discount_amount)).toBe(ok.body.data.discountAmount);
    expect(Number(tx.body.data.transaction.gross_amount)).toBe(ok.body.data.totalAfterDiscount);

    // 4. Phase 8 : une transaction seulement EN ATTENTE (non confirmée) ne consomme pas le code :
    //    l'établissement peut reprendre son paiement avec BIENVENUE10. Le blocage après
    //    confirmation Super-Admin est couvert par tests/phase8-hardening.integration.test.ts.
    const retry = await api('/api/subscriptions/validate-promo', {
      method: 'POST',
      token,
      body: { planCode: 'PRO', billingPeriod: 'monthly', promoCode: 'BIENVENUE10' },
    });
    expect(retry.status).toBe(200);
    expect(retry.body.data.promoCode).toBe('BIENVENUE10');
  });

  it('P0.7 : Séparation stricte produits vendables POS / Menu QR sans matières premières ni catégories vides', async () => {
    const fullCat = await api('/api/catalog/products', { token });
    expect(fullCat.status).toBe(200);
    expect(fullCat.body.data.some((p: any) => p.id === rawMatId)).toBe(true);
    expect(fullCat.body.data.some((p: any) => p.id === zeroDishId)).toBe(true);

    const posCat = await api('/api/catalog/products?sellableOnly=true', { token });
    expect(posCat.status).toBe(200);
    expect(posCat.body.data.some((p: any) => p.id === croissantId)).toBe(true);
    expect(posCat.body.data.some((p: any) => p.id === thiebId)).toBe(true);
    expect(posCat.body.data.some((p: any) => p.id === rawMatId)).toBe(false);
    expect(posCat.body.data.some((p: any) => p.id === zeroDishId)).toBe(false);

    // Tentative directe d'ajouter une matière première dans un ticket POS refusée côté serveur
    const sRes = await api('/api/sales', { method: 'POST', token, body: {} });
    const rawAttempt = await api(`/api/sales/${sRes.body.data.id}/items`, {
      method: 'POST',
      token,
      body: { productId: rawMatId, quantity: 1 },
    });
    expect(rawAttempt.status).toBe(400);
    expect(rawAttempt.body.error.code).toBe('INVALID_POS_PRODUCT_TYPE');

    // Menu QR public : exclut MANGUE (vide), matières premières et articles 0 XOF
    const qrMenu = await api(`/api/public/qr/menu/${qrToken}`);
    expect(qrMenu.status).toBe(200);
    const catNames = qrMenu.body.data.categories.map((c: any) => c.name);
    const prodNames = qrMenu.body.data.products.map((p: any) => p.name);
    expect(catNames).toContain('Viennoiseries & Plats');
    expect(catNames).not.toContain('MANGUE');
    expect(prodNames).toContain('Croissant Beurre');
    expect(prodNames).not.toContain('Farine T55 Sac');
    expect(prodNames).not.toContain('Article Offre 0 XOF');
  });
});

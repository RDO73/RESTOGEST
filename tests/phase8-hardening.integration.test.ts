import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { buildCatalogTemplateCsv } from '../src/modules/catalog/spreadsheet-import.js';
import { withFirstLogin } from './helpers/first-login.js';

// Étape 3 (E2) : première connexion d'un compte au mot de passe provisoire (voir le module).
const api = withFirstLogin(apiRaw);

/**
 * Phase 8 — Correctifs ciblés du sprint qualite-site :
 *  1. Rétrocompatibilité des permissions (cash:* ⇒ expenses:*, catalog:* ⇒ recipes:*)
 *  2. Protection du propriétaire contre un gestionnaire délégué (staff:manage)
 *  3. Limite de 4 Mo sur l'import catalogue + message 413 en français
 *  4. Code promo : une transaction en attente ne consomme pas le code
 *  5. Encaissement Express idempotent (aucun double encaissement après un délai réseau)
 */

let server: Server;
let baseUrl: string;
let ownerToken = '';
let ownerUserId = '';
let companyId = '';
let productId = '';

let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any; rawBody?: string } = {}
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined || opts.rawBody !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.rawBody !== undefined ? opts.rawBody : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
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

let empSeq = 0;
async function createEmployee(permissions: Record<string, boolean>, label: string) {
  empSeq += 1;
  const email = `phase8.${label}.${Date.now()}.${empSeq}@teranga.sn`;
  const created = await api('/api/staff', {
    method: 'POST',
    token: ownerToken,
    body: {
      fullName: `Employé ${label}`,
      email,
      password: 'EmployePhase8!2026',
      roleName: `Rôle ${label} (personnalisé)`,
      permissions,
    },
  });
  expect(created.status).toBe(201);
  const login = await api('/api/auth/login', {
    method: 'POST',
    body: { email, password: 'EmployePhase8!2026' },
  });
  expect(login.status).toBe(200);
  return { id: created.body.data.id as string, token: login.body.data.token as string };
}

async function superAdminToken(): Promise<string> {
  const res = await api('/api/admin/auth/login', {
    method: 'POST',
    body: {
      email: process.env.SUPER_ADMIN_EMAIL || 'admin@myrestogest.com',
      password: process.env.SUPER_ADMIN_PASSWORD || 'RestoGestAdmin2026!',
    },
  });
  expect(res.status).toBe(200);
  return res.body.data.token;
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-phase8-'));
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
      companyName: 'Dibiterie Phase 8',
      businessType: 'restaurant',
      currency: 'XOF',
      countryCode: 'SN',
      email: `phase8_owner_${Date.now()}@teranga.sn`,
      password: 'PasswordSolide2026!',
      fullName: 'Fatou Ndiaye',
      acceptTerms: true,
    },
  });
  expect(reg.status).toBe(201);
  ownerToken = reg.body.data.token;
  companyId = reg.body.data.companyId;
  const me = await api('/api/auth/me', { token: ownerToken });
  ownerUserId = me.body.data?.user?.id || me.body.data?.userId || me.body.data?.id;
  expect(ownerUserId).toBeTruthy();

  const open = await api('/api/cash/sessions/open', {
    method: 'POST',
    token: ownerToken,
    body: { openingAmount: 5000 },
  });
  expect(open.status).toBe(201);

  const prod = await api('/api/catalog/products', {
    method: 'POST',
    token: ownerToken,
    body: {
      name: 'Dibi Agneau Portion',
      productType: 'finished_good',
      unit: 'portion',
      sellingPrice: 1500,
      costPrice: 700,
      inventoryTracking: 'none',
    },
  });
  expect(prod.status).toBe(201);
  productId = prod.body.data.id;
}, 60_000);

afterAll(async () => {
  await new Promise<void>((resolve) => {
    if (server) server.close(() => resolve());
    else resolve();
  });
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('Phase 8 — Correctifs ciblés (permissions, propriétaire, import, promo, encaissement)', () => {
  it('1. Rétrocompatibilité : cash:write ⇒ dépenses, catalog:write ⇒ recettes, catalog:delete reste distinct', async () => {
    // Rôle « historique » enregistré avant l'introduction des domaines Recettes / Dépenses
    const legacy = await createEmployee(
      { 'catalog:read': true, 'catalog:write': true, 'cash:read': true, 'cash:write': true },
      'legacy'
    );

    expect((await api('/api/cash/expenses', { token: legacy.token })).status).toBe(200);
    const exp = await api('/api/cash/expenses', {
      method: 'POST',
      token: legacy.token,
      body: { category: 'Gaz', amount: 1500, description: 'Bouteille de gaz (rôle historique)' },
    });
    expect(exp.status).toBe(201);

    expect((await api('/api/catalog/recipes', { token: legacy.token })).status).toBe(200);
    const rec = await api('/api/catalog/recipes', {
      method: 'POST',
      token: legacy.token,
      body: { finishedProductId: productId, name: 'Recette rôle historique', outputQuantity: 1, ingredients: [] },
    });
    expect(rec.status).not.toBe(403);

    // catalog:delete n'est PAS implicite
    const del = await api(`/api/catalog/products/${productId}`, { method: 'DELETE', token: legacy.token });
    expect(del.status).toBe(403);

    // Le profil /me n'est pas altéré (les rôles stockés restent inchangés)
    const stored = await adminPoolRef!.query(
      `SELECT r.permissions FROM public.company_users cu JOIN public.roles r ON r.id = cu.role_id AND r.company_id = cu.company_id
       WHERE cu.company_id = $1 AND cu.user_id = $2`,
      [companyId, legacy.id]
    );
    expect(stored.rows[0].permissions['expenses:write']).toBeUndefined();

    // Granularité préservée sans la permission historique
    const readOnly = await createEmployee({ 'catalog:read': true, 'cash:read': true }, 'readonly');
    expect((await api('/api/catalog/recipes', { token: readOnly.token })).status).toBe(200);
    expect((await api('/api/cash/expenses', { token: readOnly.token })).status).toBe(200);
    const recDenied = await api('/api/catalog/recipes', {
      method: 'POST',
      token: readOnly.token,
      body: { finishedProductId: productId, name: 'Interdite', outputQuantity: 1, ingredients: [] },
    });
    expect(recDenied.status).toBe(403);
    const expDenied = await api('/api/cash/expenses', {
      method: 'POST',
      token: readOnly.token,
      body: { category: 'Test', amount: 100, description: 'Interdite' },
    });
    expect(expDenied.status).toBe(403);
  });

  it('2. Protection du propriétaire : un gestionnaire délégué (staff:manage) ne peut ni s’élever ni toucher au propriétaire', async () => {
    const manager = await createEmployee({ 'staff:manage': true, 'pos:read': true }, 'manager');
    const waiter = await createEmployee({ 'pos:read': true, 'pos:write': true }, 'waiter');

    // a. Attribution de all: true / preset owner refusée (création et modification)
    const createOwner = await api('/api/staff', {
      method: 'POST',
      token: manager.token,
      body: {
        fullName: 'Faux Propriétaire',
        email: `phase8.fake.owner.${Date.now()}@teranga.sn`,
        password: 'FauxProprio2026!',
        rolePreset: 'owner',
      },
    });
    expect(createOwner.status).toBe(403);
    expect(createOwner.body.error.code).toBe('OWNER_PROTECTED');

    const createAll = await api('/api/staff', {
      method: 'POST',
      token: manager.token,
      body: {
        fullName: 'Faux Admin',
        email: `phase8.fake.all.${Date.now()}@teranga.sn`,
        password: 'FauxProprio2026!',
        permissions: { all: true },
      },
    });
    expect(createAll.status).toBe(403);

    const selfElevate = await api(`/api/staff/${manager.id}`, {
      method: 'PUT',
      token: manager.token,
      body: { permissions: { all: true } },
    });
    expect(selfElevate.status).toBe(403);
    const elevateWaiter = await api(`/api/staff/${waiter.id}`, {
      method: 'PUT',
      token: manager.token,
      body: { rolePreset: 'owner' },
    });
    expect(elevateWaiter.status).toBe(403);

    // b. Aucune action sur le compte propriétaire
    const attempts = [
      api(`/api/staff/${ownerUserId}`, { method: 'PUT', token: manager.token, body: { fullName: 'Piraté' } }),
      api(`/api/staff/${ownerUserId}`, { method: 'PUT', token: manager.token, body: { password: 'NouveauPirate2026!' } }),
      api(`/api/staff/${ownerUserId}/status`, { method: 'POST', token: manager.token, body: { isActive: false } }),
      api(`/api/staff/${ownerUserId}`, { method: 'DELETE', token: manager.token }),
      api(`/api/staff/${ownerUserId}/pin`, { method: 'POST', token: manager.token, body: { pin: '1234' } }),
      api(`/api/staff/${ownerUserId}/pin`, { method: 'DELETE', token: manager.token }),
    ];
    for (const r of await Promise.all(attempts)) {
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('OWNER_PROTECTED');
    }
    // Le propriétaire peut toujours se connecter avec son mot de passe d'origine
    const meOwner = await api('/api/auth/me', { token: ownerToken });
    expect(meOwner.status).toBe(200);

    // c. Le gestionnaire délégué garde la gestion normale des employés non propriétaires
    const editWaiter = await api(`/api/staff/${waiter.id}`, {
      method: 'PUT',
      token: manager.token,
      body: { fullName: 'Serveur Renommé' },
    });
    expect(editWaiter.status).toBe(200);
    const pinWaiter = await api(`/api/staff/${waiter.id}/pin`, {
      method: 'POST',
      token: manager.token,
      body: { pin: '4829' },
    });
    expect(pinWaiter.status).toBe(200);

    // d. Le propriétaire conserve tous ses pouvoirs (y compris attribuer le preset owner)
    const ownerGrants = await api(`/api/staff/${manager.id}`, {
      method: 'PUT',
      token: ownerToken,
      body: { permissions: { 'staff:manage': true, 'pos:read': true, 'cash:read': true } },
    });
    expect(ownerGrants.status).toBe(200);
  });

  it('3. Import catalogue : fichier > 1 Mo accepté (limite 4 Mo) et dépassement refusé en 413 avec message français', async () => {
    const template = buildCatalogTemplateCsv('XOF');
    const header = template.split(/\r?\n/)[0];
    const sep = header.includes(';') ? ';' : ',';
    const colCount = header.split(sep).length;
    const lines: string[] = [header];
    // ~1,3 Mo de CSV (au-delà de l'ancienne limite JSON globale de 1 Mo)
    let size = header.length;
    for (let i = 0; size < 1_300_000; i++) {
      const row = [`Produit Import Volumineux ${i}`, ...Array(colCount - 1).fill('')].join(sep);
      lines.push(row);
      size += row.length + 1;
    }
    const csv = lines.join('\n');
    expect(csv.length).toBeGreaterThan(1_048_576);
    const bigOk = await api('/api/catalog/import/preview', {
      method: 'POST',
      token: ownerToken,
      body: { fileName: 'gros-catalogue.csv', contentBase64: Buffer.from(csv).toString('base64') },
    });
    expect(bigOk.status).not.toBe(413);
    expect([200, 400]).toContain(bigOk.status);

    // > 6 Mo de JSON : refus 413 explicite en français
    const tooBig = await api('/api/catalog/import/preview', {
      method: 'POST',
      token: ownerToken,
      rawBody: JSON.stringify({ fileName: 'enorme.csv', contentBase64: 'A'.repeat(6_500_000) }),
    });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(tooBig.body.error.message).toContain('4 Mo');

    // Les autres routes gardent la limite globale de 1 Mo
    const otherTooBig = await api('/api/catalog/categories', {
      method: 'POST',
      token: ownerToken,
      rawBody: JSON.stringify({ name: 'x', description: 'B'.repeat(1_200_000) }),
    });
    expect(otherTooBig.status).toBe(413);
    expect(otherTooBig.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('4. Code promo BIENVENUE10 : une tentative en attente ne bloque pas, la confirmation consomme le code une seule fois', async () => {
    const txBody = (ref: string) => ({
      countryCode: 'SN',
      planCode: 'PRO',
      billingPeriod: 'monthly',
      paymentMethod: 'wave',
      payerPhone: '+221771112233',
      manualReference: ref,
      promoCode: 'BIENVENUE10',
    });

    const first = await api('/api/subscriptions/transactions', { method: 'POST', token: ownerToken, body: txBody('WAVE-P8-1') });
    expect(first.status).toBe(201);
    const firstId = first.body.data.transaction.id;

    // Tentative abandonnée : le code reste utilisable
    const revalidate = await api('/api/subscriptions/validate-promo', {
      method: 'POST',
      token: ownerToken,
      body: { planCode: 'PRO', billingPeriod: 'monthly', promoCode: 'BIENVENUE10' },
    });
    expect(revalidate.status).toBe(200);

    const second = await api('/api/subscriptions/transactions', { method: 'POST', token: ownerToken, body: txBody('WAVE-P8-2') });
    expect(second.status).toBe(201);
    const secondId = second.body.data.transaction.id;

    const firstRow = await adminPoolRef!.query(
      `SELECT status, failure_reason FROM public.saas_subscription_transactions WHERE id = $1`,
      [firstId]
    );
    expect(firstRow.rows[0].status).toBe('abandoned');
    expect(String(firstRow.rows[0].failure_reason)).toContain(second.body.data.transaction.transaction_ref);

    const adminTok = await superAdminToken();
    const confirm = await api(`/api/subscriptions/admin/transactions/${secondId}/confirm`, {
      method: 'POST',
      token: adminTok,
      body: {},
    });
    expect(confirm.status).toBe(200);

    // Après confirmation, le code est consommé
    const reuse = await api('/api/subscriptions/validate-promo', {
      method: 'POST',
      token: ownerToken,
      body: { planCode: 'PRO', billingPeriod: 'monthly', promoCode: 'BIENVENUE10' },
    });
    expect(reuse.status).toBe(409);
    expect(reuse.body.error.code).toBe('PROMO_ALREADY_USED');

    // Confirmer l'ancienne tentative remisée est refusé (pas de double remise)
    const doubleConfirm = await api(`/api/subscriptions/admin/transactions/${firstId}/confirm`, {
      method: 'POST',
      token: adminTok,
      body: {},
    });
    expect(doubleConfirm.status).toBe(409);
    expect(doubleConfirm.body.error.code).toBe('PROMO_ALREADY_USED');
  });

  it('5. Encaissement Express idempotent : un renvoi après délai réseau ne crée aucune seconde vente', async () => {
    const key = `p8-${Date.now()}-idem-key`;
    const body = {
      idempotencyKey: key,
      notes: 'RG_META:{"serviceMode":"takeaway","freeNote":"Client pressé"}',
      items: [{ productId, quantity: 2 }],
      paymentMethod: 'cash',
      amount: 5000,
      tenderedAmount: 5000,
    };
    const countSales = async () =>
      Number(
        (
          await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.sales WHERE company_id = $1 AND status = 'completed'`, [
            companyId,
          ])
        ).rows[0].n
      );
    const before = await countSales();

    // Deux envois simultanés (double clic + renvoi après délai) avec la même clé
    const [a, b] = await Promise.all([
      api('/api/sales/express', { method: 'POST', token: ownerToken, body }),
      api('/api/sales/express', { method: 'POST', token: ownerToken, body }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.data.receiptHeader.invoiceNumber).toBe(b.body.data.receiptHeader.invoiceNumber);
    const replay = a.status === 200 ? a : b;
    expect(replay.body.idempotentReplay).toBe(true);
    expect(Number(replay.body.data.totals.changeAmount)).toBe(2000);

    const third = await api('/api/sales/express', { method: 'POST', token: ownerToken, body });
    expect(third.status).toBe(200);
    expect(await countSales()).toBe(before + 1);

    // Les métadonnées existantes (mode de service, note) sont conservées
    const saleRow = await adminPoolRef!.query(
      `SELECT notes FROM public.sales WHERE company_id = $1 AND invoice_number = $2`,
      [companyId, a.body.data.receiptHeader.invoiceNumber]
    );
    const meta = JSON.parse(String(saleRow.rows[0].notes).slice('RG_META:'.length));
    expect(meta.serviceMode).toBe('takeaway');
    expect(meta.freeNote).toBe('Client pressé');
    expect(meta.expressKey).toBe(key);

    // Sans clé : comportement historique inchangé (une vente par envoi)
    const noKey = { ...body, idempotencyKey: undefined };
    expect((await api('/api/sales/express', { method: 'POST', token: ownerToken, body: noKey })).status).toBe(201);
    expect((await api('/api/sales/express', { method: 'POST', token: ownerToken, body: noKey })).status).toBe(201);
    expect(await countSales()).toBe(before + 3);
  });
});

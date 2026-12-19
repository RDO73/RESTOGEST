import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';
import { formatMoneyText } from '../src/modules/shared/money.js';

/**
 * Lot C, étape 1 (sans migration) — preuves par l'API, sur un compte Sénégal (FCFA) et un compte
 * Guinée (GNF), avec trois vrais comptes : propriétaire, gérant et caissier.
 *
 *  TIROIR   espèces attendues visibles au seul propriétaire (pastille « Caisse ouverte »)
 *  DEP      dépense plafonnée par les espèces du tiroir ; message sans chiffre pour gérant et caissier ;
 *           chaque refus écrit dans l'historique
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
const PASSWORD = 'MotDePasseLotC!2026';

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = { 'User-Agent': 'LotC-Test/1.0' };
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
  currency: 'XOF' | 'GNF';
  label: string;
  owner: string;
  companyId: string;
  manager: string;
  cashier: string;
  productId: string;
  opening: number;
  price: number;
}
const tenants: Record<'SN' | 'GN', Tenant> = {} as any;

let seq = 0;
async function createEmployee(ownerToken: string, rolePreset: string, label: string) {
  seq += 1;
  const email = `lotc.${label}.${Date.now()}.${seq}@teranga.sn`;
  const created = await api('/api/staff', {
    method: 'POST',
    token: ownerToken,
    body: { fullName: `Employé ${label}`, email, password: PASSWORD, rolePreset },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const login = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return login.body.data.token as string;
}

async function setupTenant(country: 'SN' | 'GN'): Promise<Tenant> {
  const currency = country === 'SN' ? 'XOF' : 'GNF';
  const email = `lotc_${country}_${Date.now()}@teranga.sn`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: `Restaurant Lot C ${country}`,
      businessType: 'restaurant',
      currency,
      countryCode: country,
      email,
      password: PASSWORD,
      fullName: `Propriétaire ${country}`,
      acceptTerms: true,
    },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const owner = reg.body.data.token as string;
  const companyId = reg.body.data.companyId as string;
  await adminPoolRef!.query(`UPDATE public.company_subscriptions SET custom_max_users = 500`);
  const opening = country === 'SN' ? 50000 : 150000;
  const price = country === 'SN' ? 2500 : 45000;
  expect((await api('/api/cash/sessions/open', { method: 'POST', token: owner, body: { openingAmount: opening } })).status).toBe(201);
  const prod = await api('/api/catalog/products', {
    method: 'POST',
    token: owner,
    body: { name: `Thiéboudienne ${country}`, productType: 'finished_good', unit: 'portion', sellingPrice: price, costPrice: 0, inventoryTracking: 'none' },
  });
  expect(prod.status, JSON.stringify(prod.body)).toBe(201);
  const productId = prod.body.data.id;
  const sale = await api('/api/sales/express', {
    method: 'POST',
    token: owner,
    body: { items: [{ productId, quantity: 2 }], paymentMethod: 'cash', amount: price * 2, tenderedAmount: price * 2 },
  });
  expect(sale.status, JSON.stringify(sale.body)).toBe(201);
  const manager = await createEmployee(owner, 'manager', `gerant-${country}`);
  const cashier = await createEmployee(owner, 'cashier', `caissier-${country}`);
  return { country, currency, label: currency === 'XOF' ? 'FCFA' : 'GNF', owner, companyId, manager, cashier, productId, opening, price };
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-lotc-'));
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
  tenants.SN = await setupTenant('SN');
  tenants.GN = await setupTenant('GN');
}, 180_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

const fmt = (n: number, label: string) => formatMoneyText(n, label === 'FCFA' ? 'XOF' : 'GNF');

describe.each(['SN', 'GN'] as const)('TIROIR — espèces attendues pour le propriétaire seul (%s)', (country) => {
  it('propriétaire : montant exact ; gérant et caissier : refusé', async () => {
    const t = tenants[country];
    const owner = await api('/api/cash/sessions/current/drawer', { token: t.owner });
    expect(owner.status, JSON.stringify(owner.body)).toBe(200);
    expect(owner.body.data.openingAmount).toBe(t.opening);
    // Fond + 2 ventes espèces (aucune dépense à ce stade du test)
    expect(owner.body.data.expectedCashInDrawer).toBe(t.opening + 2 * t.price);
    for (const token of [t.manager, t.cashier]) {
      const r = await api('/api/cash/sessions/current/drawer', { token });
      expect(r.status).toBe(403);
      expect(r.text).not.toContain(String(t.opening + 2 * t.price));
    }
  });

  it('le Z en cours reste masqué, même pour le propriétaire', async () => {
    const t = tenants[country];
    for (const token of [t.owner, t.manager, t.cashier]) {
      const cur = await api('/api/cash/sessions/current', { token });
      expect(cur.status).toBe(200);
      expect(cur.body.data.expectedHidden).toBe(true);
      expect(cur.body.data.metrics.theoreticalCashInDrawer).toBeNull();
      expect(cur.body.data.zReport.expectedCashInDrawer).toBeNull();
    }
  });

  it('gérant comme caissier : espèces, total encaissé et ventes masqués avant la clôture ; le propriétaire garde tout', async () => {
    const t = tenants[country];
    const own = (await api('/api/cash/sessions/current', { token: t.owner })).body.data;
    expect(own.blindCount).toBeUndefined();
    expect(own.zReport.totalCollected).toBe(2 * t.price);
    expect(own.zReport.paymentBreakdown.especes).toBe(2 * t.price);
    for (const token of [t.manager, t.cashier]) {
      const cur = (await api('/api/cash/sessions/current', { token })).body.data;
      expect(cur.blindCount).toBe(true);
      expect(cur.zReport.totalCollected).toBeNull();
      expect(cur.zReport.netSales).toBeNull();
      expect(cur.zReport.grossSales).toBeNull();
      expect(cur.zReport.paymentBreakdown.especes).toBeNull();
      expect(cur.metrics.cashIn).toBeNull();
      const list = await api('/api/cash/sessions', { token });
      const open = list.body.data.find((s: any) => s.status === 'open');
      expect(open.zReport?.totalCollected ?? null).toBeNull();
      expect(JSON.stringify(open)).not.toContain(`"especes":${2 * t.price}`);
    }
  });
});

describe.each(['SN', 'GN'] as const)('DEP — dépense plafonnée par les espèces du tiroir (%s)', (country) => {
  it('refus : chiffres pour le propriétaire, aucun chiffre pour le gérant et le caissier ; refus dans l’historique', async () => {
    const t = tenants[country];
    const drawer = (await api('/api/cash/sessions/current/drawer', { token: t.owner })).body.data.expectedCashInDrawer as number;
    const tooMuch = drawer + 1000;

    const byOwner = await api('/api/cash/expenses', {
      method: 'POST',
      token: t.owner,
      body: { category: 'Achats marché', amount: tooMuch, description: 'Poisson et légumes' },
    });
    expect(byOwner.status).toBe(400);
    expect(byOwner.body.error.code).toBe('INSUFFICIENT_CASH_IN_DRAWER');
    expect(byOwner.body.error.message).toBe(
      `Il y a ${fmt(drawer, t.label)} dans la caisse. Cette dépense de ${fmt(tooMuch, t.label)} ne peut pas être payée par la caisse.`
    );

    for (const token of [t.manager, t.cashier]) {
      const r = await api('/api/cash/expenses', {
        method: 'POST',
        token,
        body: { category: 'Achats marché', amount: tooMuch, description: 'Gaz' },
      });
      expect(r.status).toBe(400);
      expect(r.body.error.message).toBe('Il n’y a pas assez d’espèces en caisse pour cette dépense.');
      expect(r.text).not.toMatch(/\d/);
    }

    // Rien n'a été enregistré, et le tiroir n'a pas bougé
    const after = (await api('/api/cash/sessions/current/drawer', { token: t.owner })).body.data.expectedCashInDrawer;
    expect(after).toBe(drawer);

    // Historique : trois refus (propriétaire, gérant, caissier), avec le montant demandé
    const rows = await adminPoolRef!.query(
      `SELECT new_values, user_id FROM public.audit_logs WHERE company_id = $1 AND action = 'cash.expense_refused'`,
      [t.companyId]
    );
    expect(rows.rows.length).toBe(3);
    for (const row of rows.rows as any[]) {
      expect(Number(row.new_values.amount)).toBe(tooMuch);
      expect(row.user_id).toBeTruthy();
      expect(JSON.stringify(row.new_values)).not.toContain(String(drawer));
    }
    const hist = await api('/api/audit?group=caisse', { token: t.owner });
    expect(hist.status).toBe(200);
    expect(JSON.stringify(hist.body)).toContain('Dépense refusée : pas assez d’espèces');
  });

  it('une dépense égale aux espèces du tiroir passe, la suivante est refusée', async () => {
    const t = tenants[country];
    const drawer = (await api('/api/cash/sessions/current/drawer', { token: t.owner })).body.data.expectedCashInDrawer as number;
    const ok = await api('/api/cash/expenses', {
      method: 'POST',
      token: t.cashier,
      body: { category: 'Achats marché', amount: drawer, description: 'Tout le tiroir' },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const next = await api('/api/cash/expenses', {
      method: 'POST',
      token: t.manager,
      body: { category: 'Divers', amount: 1, description: 'Un franc de trop' },
    });
    expect(next.status).toBe(400);
    expect((await api('/api/cash/sessions/current/drawer', { token: t.owner })).body.data.expectedCashInDrawer).toBe(0);
  });
});

describe.each(['SN', 'GN'] as const)('STOCK — vente si le stock manque : réglage du propriétaire (%s)', (country) => {
  it('bloquée par défaut ; le propriétaire seul l’autorise ; chaque changement dans l’historique', async () => {
    const t = tenants[country];
    const p = await api('/api/catalog/products', {
      method: 'POST',
      token: t.owner,
      body: { name: `Bissap ${country}`, productType: 'finished_good', unit: 'unit', sellingPrice: 500, costPrice: 0, inventoryTracking: 'direct' },
    });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const sell = () =>
      api('/api/sales/express', {
        method: 'POST',
        token: t.cashier,
        body: { items: [{ productId: p.body.data.id, quantity: 1 }], paymentMethod: 'card', amount: 500, tenderedAmount: 500 },
      });
    expect((await api('/api/auth/me', { token: t.owner })).body.data.company.allow_negative_stock).toBe(false);
    const blocked = await sell();
    expect(blocked.status).toBe(422);
    expect(blocked.body.error?.code || blocked.body.code).toBe('INSUFFICIENT_STOCK');

    for (const token of [t.manager, t.cashier]) {
      expect((await api('/api/inventory/stock-rule', { method: 'PUT', token, body: { allowNegativeStock: true } })).status).toBe(403);
    }
    const on = await api('/api/inventory/stock-rule', { method: 'PUT', token: t.owner, body: { allowNegativeStock: true } });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect((await sell()).status).toBe(201);
    expect((await api('/api/inventory/stock-rule', { method: 'PUT', token: t.owner, body: { allowNegativeStock: false } })).status).toBe(200);
    expect((await sell()).status).toBe(422);

    const rows = await adminPoolRef!.query(
      `SELECT old_values, new_values FROM public.audit_logs WHERE company_id = $1 AND action = 'settings.stock_rule_changed' ORDER BY created_at`,
      [t.companyId]
    );
    expect(rows.rows.map((r: any) => [r.old_values.stock_rule, r.new_values.stock_rule])).toEqual([
      ['Bloquer la vente', 'Autoriser la vente'],
      ['Autoriser la vente', 'Bloquer la vente'],
    ]);
  });
});

describe('PAYS — pays et devise bloqués dès la première vente ; déblocage par le Super-Admin', () => {
  async function registerOnly(country: 'SN' | 'GN') {
    const email = `lotc_pays_${country}_${Date.now()}_${++seq}@teranga.sn`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: {
        companyName: `Pays ${country} ${seq}`,
        businessType: 'restaurant',
        currency: country === 'SN' ? 'XOF' : 'GNF',
        countryCode: country,
        email,
        password: PASSWORD,
        fullName: `Propriétaire pays ${country}`,
        acceptTerms: true,
      },
    });
    expect(reg.status).toBe(201);
    return { token: reg.body.data.token as string, companyId: reg.body.data.companyId as string };
  }
  const put = (token: string, country: string, whatsappPhone?: string) =>
    api('/api/subscriptions/settings', { method: 'PUT', token, body: { country, ...(whatsappPhone ? { whatsappPhone } : {}) } });

  it('sans vente : changement possible, écrit dans l’historique', async () => {
    const r = await registerOnly('SN');
    expect((await api('/api/subscriptions/current', { token: r.token })).body.data.countryLock).toEqual({ hasSales: false, unlocked: false, locked: false });
    const ch = await put(r.token, 'GN');
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    expect(ch.body.data.currency).toBe('GNF');
    const rows = await adminPoolRef!.query(
      `SELECT old_values, new_values FROM public.audit_logs WHERE company_id = $1 AND action = 'company.country_changed'`,
      [r.companyId]
    );
    expect(rows.rows.map((x: any) => [x.old_values.country, x.new_values.country, x.new_values.currency])).toEqual([['SN', 'GN', 'GNF']]);
  });

  it.each(['SN', 'GN'] as const)('comptes qui ont déjà vendu (%s) : changement refusé, WhatsApp toujours modifiable', async (country) => {
    const t = tenants[country];
    const other = country === 'SN' ? 'GN' : 'SN';
    const lock = (await api('/api/subscriptions/current', { token: t.owner })).body.data.countryLock;
    expect(lock).toEqual({ hasSales: true, unlocked: false, locked: true });
    const refused = await put(t.owner, other);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('COUNTRY_LOCKED');
    expect(refused.body.error.message).toBe('Le pays et la devise ne peuvent plus être changés après la première vente. Contactez le support MyRestoGest.');
    const phone = country === 'SN' ? '+221 77 123 45 67' : '+224 622 12 34 56';
    const ok = await put(t.owner, country, phone);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.country).toBe(country);
    const comp = (await adminPoolRef!.query(`SELECT country_code, currency FROM public.companies WHERE id = $1`, [t.companyId])).rows[0];
    expect(comp).toEqual({ country_code: country, currency: t.currency });
  });

  it('le Super-Admin autorise UN changement (code + motif), visible dans l’historique du restaurant', async () => {
    const { adminTestSession } = await import('./helpers/admin-session.js');
    const admin = await adminTestSession(baseUrl, adminPoolRef!);
    const r = await registerOnly('GN');
    // Une première vente (le compte est alors bloqué)
    expect((await api('/api/cash/sessions/open', { method: 'POST', token: r.token, body: { openingAmount: 0 } })).status).toBe(201);
    const p = await api('/api/catalog/products', {
      method: 'POST',
      token: r.token,
      body: { name: 'Riz gras', productType: 'finished_good', unit: 'portion', sellingPrice: 30000, costPrice: 0, inventoryTracking: 'none' },
    });
    const sale = await api('/api/sales/express', {
      method: 'POST',
      token: r.token,
      body: { items: [{ productId: p.body.data.id, quantity: 1 }], paymentMethod: 'cash', amount: 30000, tenderedAmount: 30000 },
    });
    expect(sale.status).toBe(201);
    expect((await put(r.token, 'SN')).status).toBe(409);

    const noReason = await admin.api(`/api/admin/clients/${r.companyId}/country-unlock`, { method: 'POST', body: {} });
    expect(noReason.status).toBe(400);
    const sheetBefore = await admin.api(`/api/admin/clients/${r.companyId}`);
    expect(sheetBefore.body.data.countryChange).toBe('locked');
    expect(JSON.stringify(sheetBefore.body.data)).not.toMatch(/hasSales/);
    const unlock = await admin.api(`/api/admin/clients/${r.companyId}/country-unlock`, { method: 'POST', body: { reason: 'Erreur de pays à l’inscription' } });
    expect(unlock.status, unlock.text).toBe(200);
    const again = await admin.api(`/api/admin/clients/${r.companyId}/country-unlock`, { method: 'POST', body: { reason: 'Deuxième essai' } });
    expect(again.status).toBe(409);
    expect((await api('/api/subscriptions/current', { token: r.token })).body.data.countryLock).toEqual({ hasSales: true, unlocked: true, locked: false });

    const changed = await put(r.token, 'SN');
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.data.currency).toBe('XOF');
    // Un seul changement : le suivant est de nouveau refusé
    expect((await put(r.token, 'GN')).status).toBe(409);

    const hist = await adminPoolRef!.query(
      `SELECT action, user_id, new_values FROM public.audit_logs WHERE company_id = $1 AND action IN ('SUPER_ADMIN_COUNTRY_UNLOCKED','company.country_changed') ORDER BY created_at`,
      [r.companyId]
    );
    expect(hist.rows.map((x: any) => x.action)).toEqual(['SUPER_ADMIN_COUNTRY_UNLOCKED', 'company.country_changed']);
    expect(hist.rows[0].new_values.reason).toBe('Erreur de pays à l’inscription');
    const journal = await adminPoolRef!.query(`SELECT action FROM public.admin_audit_log WHERE action = 'client.country_unlocked'`);
    expect(journal.rows.length).toBeGreaterThanOrEqual(1);
  });
});

describe.each(['SN', 'GN'] as const)('ABO — demande de paiement d’abonnement (%s)', (country) => {
  it('numéro du payeur au format du pays, référence lisible ; e-mail aux administrateurs sans secret', async () => {
    const t = tenants[country];
    const { paymentRequestOutbox } = await import('../src/admin/payment-request-mail.js');
    const good = country === 'SN' ? '+221 77 123 45 67' : '+224 622 12 34 56';
    const wrong = country === 'SN' ? '+224 622 12 34 56' : '+221 77 123 45 67';
    const method = 'orange_money';
    const body = (over: Record<string, unknown>) => ({
      planCode: 'PRO', billingPeriod: 'monthly', paymentMethod: method, paymentMode: 'manual_proof',
      payerPhone: good, manualReference: 'MP231218.1234.A12345', ...over,
    });
    const badPhone = await api('/api/subscriptions/transactions', { method: 'POST', token: t.owner, body: body({ payerPhone: wrong }) });
    expect(badPhone.status).toBe(400);
    expect(badPhone.body.error.code).toBe('PAYER_PHONE_INVALID');
    expect(badPhone.body.fields?.[0]?.field).toBe('payerPhone');
    const badRef = await api('/api/subscriptions/transactions', { method: 'POST', token: t.owner, body: body({ manualReference: 'abc' }) });
    expect(badRef.status).toBe(400);
    expect(badRef.body.error.code).toBe('MANUAL_REFERENCE_INVALID');

    const before = paymentRequestOutbox.length;
    const ok = await api('/api/subscriptions/transactions', { method: 'POST', token: t.owner, body: body({ payerPhone: good.replace(/\s/g, '') }) });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.transaction.payer_phone).toBe(good);
    const mails = paymentRequestOutbox.slice(before);
    expect(mails.length).toBeGreaterThanOrEqual(1);
    const m = mails[mails.length - 1];
    expect(m.subject).toBe(`Paiement à valider : Restaurant Lot C ${country}`);
    expect(m.text).toContain(country === 'SN' ? 'Pays : Sénégal' : 'Pays : Guinée');
    expect(m.text).toContain(country === 'SN' ? 'FCFA' : 'GNF');
    expect(m.text).not.toContain('XOF');
    expect(m.text).toContain('MP231218.1234.A12345');
    expect(m.text).not.toContain(good.replace(/\s/g, '').slice(-6));
    expect(m.text).not.toMatch(/mot de passe\s*:|password|secret/i);
  });
});

describe.each(['SN', 'GN'] as const)('CLIENT — client de la vente dans la caisse (%s)', (country) => {
  it('le caissier crée un client, le retrouve par son numéro sans espaces, et la vente lui est rattachée', async () => {
    const t = tenants[country];
    const typed = country === 'SN' ? '77 555 44 33' : '622 55 44 33';
    const digits = typed.replace(/\s/g, '');
    const created = await api('/api/customers', { method: 'POST', token: t.cashier, body: { fullName: `Awa ${country}`, phone: typed } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.phone).toBe(country === 'SN' ? '+221 77 555 44 33' : '+224 622 55 44 33');
    for (const q of [digits, digits.slice(-4), country === 'SN' ? `221${digits}` : `224${digits}`, `Awa ${country}`]) {
      const found = await api(`/api/customers?search=${encodeURIComponent(q)}`, { token: t.cashier });
      expect(found.status).toBe(200);
      expect(found.body.data.map((c: any) => c.id), q).toContain(created.body.data.id);
    }
    const sale = await api('/api/sales/express', {
      method: 'POST',
      token: t.cashier,
      body: { customerId: created.body.data.id, items: [{ productId: t.productId, quantity: 1 }], paymentMethod: 'card', amount: t.price, tenderedAmount: t.price },
    });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    const row = await adminPoolRef!.query(`SELECT customer_id FROM public.sales WHERE company_id = $1 AND customer_id IS NOT NULL`, [t.companyId]);
    expect(row.rows.map((r: any) => r.customer_id)).toContain(created.body.data.id);
    const list = await api(`/api/customers?search=${digits}`, { token: t.owner });
    expect(list.body.data.find((c: any) => c.id === created.body.data.id).orders_count).toBe(1);
  });
});

describe.each(['SN', 'GN'] as const)('ARCHIVE — produits archivés : liste, restaurer, pas de doublon (%s)', (country) => {
  it('créer un produit du même nom qu’un archivé propose de le restaurer ; restauration tracée', async () => {
    const t = tenants[country];
    const name = `Jus de gingembre ${country}`;
    const p = await api('/api/catalog/products', {
      method: 'POST',
      token: t.owner,
      body: { name, productType: 'finished_good', unit: 'unit', sellingPrice: 700, costPrice: 0, inventoryTracking: 'none' },
    });
    expect(p.status).toBe(201);
    expect((await api(`/api/catalog/products/${p.body.data.id}`, { method: 'PUT', token: t.owner, body: { isActive: false } })).status).toBe(200);
    const listed = await api('/api/catalog/products?includeInactive=true', { token: t.manager });
    expect(listed.body.data.find((x: any) => x.id === p.body.data.id).is_active).toBe(false);

    const twin = await api('/api/catalog/products', {
      method: 'POST',
      token: t.manager,
      body: { name: `  ${name.toUpperCase()} `, productType: 'finished_good', unit: 'unit', sellingPrice: 700, costPrice: 0, inventoryTracking: 'none' },
    });
    expect(twin.status).toBe(409);
    expect(twin.body.error.code).toBe('ARCHIVED_PRODUCT_EXISTS');
    expect(twin.body.error.details).toEqual({ id: p.body.data.id, name });

    const restored = await api(`/api/catalog/products/${p.body.data.id}`, { method: 'PUT', token: t.manager, body: { isActive: true } });
    expect(restored.status).toBe(200);
    expect(restored.body.data.is_active).toBe(true);
    const audit = await adminPoolRef!.query(
      `SELECT action FROM public.audit_logs WHERE company_id = $1 AND record_id = $2 AND action LIKE 'catalog.product_%' ORDER BY created_at`,
      [t.companyId, p.body.data.id]
    );
    expect(audit.rows.map((r: any) => r.action)).toEqual(['catalog.product_created', 'catalog.product_archived', 'catalog.product_restored']);

    // « Créer un nouveau produit » reste possible, en connaissance de cause
    await api(`/api/catalog/products/${p.body.data.id}`, { method: 'PUT', token: t.owner, body: { isActive: false } });
    const anyway = await api('/api/catalog/products', {
      method: 'POST',
      token: t.owner,
      body: { name, productType: 'finished_good', unit: 'unit', sellingPrice: 800, costPrice: 0, inventoryTracking: 'none', ignoreArchived: true },
    });
    expect(anyway.status).toBe(201);
  });
});

describe.each(['SN', 'GN'] as const)('PMP — correction par le propriétaire seul, motif obligatoire (%s)', (country) => {
  it('la fiche produit ne change plus le PMP ; correction tracée (ancien / nouveau, motif)', async () => {
    const t = tenants[country];
    const created = await api('/api/catalog/products', {
      method: 'POST',
      token: t.owner,
      body: { name: `Oignon ${country}`, productType: 'raw_material', unit: 'kg', sellingPrice: 0, costPrice: 500, inventoryTracking: 'direct' },
    });
    expect(created.status).toBe(201);
    const id = created.body.data.id;
    // Fiche produit : le PMP envoyé est ignoré, même par le propriétaire
    const upd = await api(`/api/catalog/products/${id}`, { method: 'PUT', token: t.owner, body: { name: `Oignon violet ${country}`, costPrice: 1 } });
    expect(upd.status).toBe(200);
    expect(Number(upd.body.data.cost_price)).toBe(500);

    const path = `/api/catalog/products/${id}/cost-correction`;
    for (const token of [t.manager, t.cashier]) {
      expect((await api(path, { method: 'POST', token, body: { costPrice: 450, reason: 'Erreur de saisie' } })).status).toBe(403);
    }
    const noReason = await api(path, { method: 'POST', token: t.owner, body: { costPrice: 450, reason: '' } });
    expect(noReason.status).toBe(400);
    const ok = await api(path, { method: 'POST', token: t.owner, body: { costPrice: 450, reason: 'Erreur de saisie à la réception' } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(Number(ok.body.data.cost_price)).toBe(450);
    const row = (
      await adminPoolRef!.query(
        `SELECT old_values, new_values FROM public.audit_logs WHERE company_id = $1 AND record_id = $2 AND action = 'catalog.cost_corrected'`,
        [t.companyId, id]
      )
    ).rows[0];
    expect(row.old_values.cost_price).toBe(500);
    expect(row.new_values.cost_price).toBe(450);
    expect(row.new_values.reason).toBe('Erreur de saisie à la réception');
    // Historique : le propriétaire voit les montants, le gérant ne voit pas les coûts
    const ownerHist = JSON.stringify((await api('/api/audit?group=catalogue', { token: t.owner })).body);
    expect(ownerHist).toContain('PMP corrigé');
    expect(ownerHist).toContain('450');
    const mgrHist = await api('/api/audit?group=catalogue', { token: t.manager });
    if (mgrHist.status === 200) {
      const entry = (mgrHist.body.data?.items || mgrHist.body.data || []).find?.((e: any) => e.action === 'catalog.cost_corrected');
      if (entry) expect(JSON.stringify(entry)).not.toContain('450');
    }
  });
});

describe.each(['SN', 'GN'] as const)('REMB — vente en espèces à rembourser, caisse fermée (%s)', (country) => {
  it('message clair, puis « Ouvrir la caisse et rembourser » ; propriétaire et gérant seulement ; remboursement sur la nouvelle caisse', async () => {
    const currency = country === 'SN' ? 'XOF' : 'GNF';
    const email = `lotc_remb_${country}_${Date.now()}@teranga.sn`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: { companyName: `Remboursement ${country}`, businessType: 'restaurant', currency, countryCode: country, email, password: PASSWORD, fullName: 'Propriétaire remb', acceptTerms: true },
    });
    expect(reg.status).toBe(201);
    const owner = reg.body.data.token as string;
    const price = country === 'SN' ? 3000 : 60000;
    const open1 = await api('/api/cash/sessions/open', { method: 'POST', token: owner, body: { openingAmount: price } });
    expect(open1.status).toBe(201);
    const p = await api('/api/catalog/products', {
      method: 'POST',
      token: owner,
      body: { name: 'Mafé', productType: 'finished_good', unit: 'portion', sellingPrice: price, costPrice: 0, inventoryTracking: 'none' },
    });
    const sale = await api('/api/sales/express', {
      method: 'POST',
      token: owner,
      body: { items: [{ productId: p.body.data.id, quantity: 1 }], paymentMethod: 'cash', amount: price, tenderedAmount: price },
    });
    expect(sale.status).toBe(201);
    const saleId = sale.body.data.sale?.id || sale.body.data.id || sale.body.data.saleId;
    expect(saleId).toBeTruthy();
    const invoice = (await adminPoolRef!.query(`SELECT invoice_number FROM public.sales WHERE id = $1`, [saleId])).rows[0].invoice_number;
    const sid = open1.body.data.id;
    const closed = await api(`/api/cash/sessions/${sid}/close`, { method: 'POST', token: owner, body: { actualAmount: 2 * price } });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);

    await adminPoolRef!.query(`UPDATE public.company_subscriptions SET custom_max_users = 500`);
    const manager = await createEmployee(owner, 'manager', `remb-gerant-${country}`);
    const cashier = await createEmployee(owner, 'cashier', `remb-caissier-${country}`);

    const byCashier = await api(`/api/sales/${saleId}/cancel`, { method: 'POST', token: cashier, body: { reason: 'Plat froid' } });
    expect(byCashier.status).toBe(403);
    const refused = await api(`/api/sales/${saleId}/cancel`, { method: 'POST', token: manager, body: { reason: 'Plat froid' } });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('CASH_SESSION_REQUIRED_FOR_REFUND');
    expect(refused.body.error.message).toBe(`La caisse est fermée : ouvrez la caisse pour rendre les espèces de la vente ${invoice}.`);
    const noReason = await api(`/api/sales/${saleId}/cancel`, { method: 'POST', token: manager, body: { reason: '' } });
    expect(noReason.status).toBe(400);

    // « Ouvrir la caisse et rembourser » : ouverture par le gérant, puis remboursement
    const open2 = await api('/api/cash/sessions/open', { method: 'POST', token: manager, body: { openingAmount: price } });
    expect(open2.status).toBe(201);
    const ok = await api(`/api/sales/${saleId}/cancel`, { method: 'POST', token: manager, body: { reason: 'Plat froid' } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const refund = (await adminPoolRef!.query(`SELECT cash_session_id, amount, reason FROM public.refunds WHERE sale_id = $1`, [saleId])).rows[0];
    expect(refund.cash_session_id).toBe(open2.body.data.id);
    expect(Number(refund.amount)).toBe(price);
    expect(refund.reason).toBe('Plat froid');
    const z = (await api(`/api/cash/sessions/${open2.body.data.id}`, { token: owner })).body.data;
    expect(Number(z.zReport?.cashRefunds ?? z.metrics?.cashRefunds)).toBe(price);
  });
});

describe.each(['SN', 'GN'] as const)('COMPTEURS — produit jamais approvisionné compté en rupture / stock bas (%s)', (country) => {
  it('un produit suivi sans aucun stock enregistré compte dans « Stocks bas » et « Ruptures »', async () => {
    const t = tenants[country];
    const before = await api('/api/inventory/summary', { token: t.manager });
    expect(before.status).toBe(200);
    const p = await api('/api/catalog/products', {
      method: 'POST',
      token: t.owner,
      body: { name: `Bissap ${country}`, productType: 'finished_good', unit: 'unit', sellingPrice: 500, costPrice: 0, inventoryTracking: 'direct', minStockAlert: 5 },
    });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const after = await api('/api/inventory/summary', { token: t.manager });
    expect(after.body.data.tracked_products_count).toBe(before.body.data.tracked_products_count + 1);
    expect(after.body.data.low_stock_count).toBe(before.body.data.low_stock_count + 1);
    expect(after.body.data.out_of_stock_count).toBe(before.body.data.out_of_stock_count + 1);
    const alerts = await api('/api/inventory/alerts', { token: t.manager });
    const row = alerts.body.data.find((a: any) => a.product_id === p.body.data.id);
    expect(row.alert_level).toBe('critical_out_of_stock');
    expect(Number(row.current_quantity)).toBe(0);
    // Un produit non suivi ne compte jamais
    const none = await api('/api/catalog/products', {
      method: 'POST',
      token: t.owner,
      body: { name: `Eau ${country}`, productType: 'finished_good', unit: 'unit', sellingPrice: 300, costPrice: 0, inventoryTracking: 'none', minStockAlert: 5 },
    });
    expect(none.status).toBe(201);
    const last = await api('/api/inventory/summary', { token: t.manager });
    expect(last.body.data.out_of_stock_count).toBe(after.body.data.out_of_stock_count);
  });
});

describe.each(['SN', 'GN'] as const)('REMB-PLAFOND — on ne rend pas plus d’espèces qu’il n’y en a dans la caisse (%s)', (country) => {
  it('refus : chiffres pour le propriétaire, aucun chiffre pour le gérant ; refus écrit dans l’Historique', async () => {
    const currency = country === 'SN' ? 'XOF' : 'GNF';
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: { companyName: `Plafond remb ${country}`, businessType: 'restaurant', currency, countryCode: country, email: `lotc_plaf_${country}_${Date.now()}@teranga.sn`, password: PASSWORD, fullName: 'Propriétaire plafond', acceptTerms: true },
    });
    expect(reg.status).toBe(201);
    const owner = reg.body.data.token as string;
    const companyId = reg.body.data.companyId as string;
    const price = country === 'SN' ? 3000 : 60000;
    const open1 = await api('/api/cash/sessions/open', { method: 'POST', token: owner, body: { openingAmount: 0 } });
    const p = await api('/api/catalog/products', {
      method: 'POST',
      token: owner,
      body: { name: 'Yassa', productType: 'finished_good', unit: 'portion', sellingPrice: price, costPrice: 0, inventoryTracking: 'none' },
    });
    const sale = await api('/api/sales/express', {
      method: 'POST',
      token: owner,
      body: { items: [{ productId: p.body.data.id, quantity: 1 }], paymentMethod: 'cash', amount: price, tenderedAmount: price },
    });
    const saleId = sale.body.data.sale?.id || sale.body.data.id || sale.body.data.saleId;
    expect((await api(`/api/cash/sessions/${open1.body.data.id}/close`, { method: 'POST', token: owner, body: { actualAmount: price } })).status).toBe(200);
    // Nouvelle caisse avec un petit fond : pas assez pour rendre la vente
    const small = price / 3;
    expect((await api('/api/cash/sessions/open', { method: 'POST', token: owner, body: { openingAmount: small } })).status).toBe(201);
    await adminPoolRef!.query(`UPDATE public.company_subscriptions SET custom_max_users = 500`);
    const manager = await createEmployee(owner, 'manager', `plaf-gerant-${country}`);

    const byManager = await api(`/api/sales/${saleId}/cancel`, { method: 'POST', token: manager, body: { reason: 'Plat froid' } });
    expect(byManager.status).toBe(400);
    expect(byManager.body.error.code).toBe('INSUFFICIENT_CASH_IN_DRAWER');
    expect(byManager.body.error.message).toBe('Il n’y a pas assez d’espèces en caisse pour ce remboursement.');
    expect(byManager.body.error.message).not.toMatch(/\d/);

    const byOwner = await api(`/api/sales/${saleId}/cancel`, { method: 'POST', token: owner, body: { reason: 'Plat froid' } });
    expect(byOwner.status).toBe(400);
    expect(byOwner.body.error.message).toBe(
      `Il y a ${formatMoneyText(small, currency)} dans la caisse. Ce remboursement de ${formatMoneyText(price, currency)} ne peut pas être payé par la caisse.`
    );
    // Rien n'a bougé : vente toujours encaissée, aucun remboursement
    expect((await adminPoolRef!.query(`SELECT status FROM public.sales WHERE id = $1`, [saleId])).rows[0].status).toBe('completed');
    expect((await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.refunds WHERE sale_id = $1`, [saleId])).rows[0].n).toBe(0);
    const audit = await adminPoolRef!.query(
      `SELECT new_values, user_id FROM public.audit_logs WHERE company_id = $1 AND action = 'cash.refund_refused' ORDER BY created_at`,
      [companyId]
    );
    expect(audit.rows.length).toBe(2);
    expect(Number(audit.rows[0].new_values.amount)).toBe(price);
    expect(audit.rows[0].new_values.reason).toBe('Pas assez d’espèces en caisse');
    // Le refus apparaît dans l'Historique, avec son libellé
    const hist = await api('/api/audit?group=caisse', { token: owner });
    expect(hist.text).toContain('Remboursement refusé : pas assez d’espèces');

    // Tableau de bord : caisse ouverte → montants en espèces du jour masqués pour le gérant, pas pour le propriétaire
    for (const period of ['today', 'all', '7d']) {
      const g = (await api(`/api/sales/dashboard-metrics?period=${period}`, { token: manager })).body.data;
      expect(g.cashBlind).toBe(true);
      expect(g.todayRevenue).toBeNull();
      expect(g.periodRevenue).toBeNull();
      expect(g.averageBasket).toBeNull();
      expect(g.total7d).toBeNull();
      expect(g.paymentBreakdown.especes).toBeNull();
      expect(typeof g.paymentBreakdown.wave).toBe('number');
      expect(typeof g.paymentBreakdown.orangeMoney).toBe('number');
      expect(g.todayTickets).toBe(1);
      expect(g.topProducts[0].quantitySold).toBe(1);
      expect(g.topProducts[0].revenue).toBeNull();
      expect(g.series7d.find((d: any) => d.date === g.todayStr).revenue).toBeNull();
      expect(JSON.stringify(g)).not.toContain(String(price));
    }
    const o = (await api('/api/sales/dashboard-metrics?period=today', { token: owner })).body.data;
    expect(o.cashBlind).toBeUndefined();
    expect(o.todayRevenue).toBe(price);
    expect(o.paymentBreakdown.especes).toBe(price);
    // Après la clôture, le gérant voit tout
    const openNow = (await api('/api/cash/sessions/current', { token: owner })).body.data;
    expect((await api(`/api/cash/sessions/${openNow.id}/close`, { method: 'POST', token: owner, body: { actualAmount: small } })).status).toBe(200);
    const after = (await api('/api/sales/dashboard-metrics?period=today', { token: manager })).body.data;
    expect(after.cashBlind).toBeUndefined();
    expect(after.todayRevenue).toBe(price);
    expect(after.paymentBreakdown.especes).toBe(price);
  });
});

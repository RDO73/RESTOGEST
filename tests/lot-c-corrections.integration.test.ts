import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';
import { classifyMobileMoney, paymentReference } from '../src/modules/shared/payment-channels.js';

/**
 * Corrections avant l'étape 2 (20/12/2026), Sénégal (FCFA) et Guinée (GNF) :
 *
 *  PAIEMENT  moyens de paiement par pays ; MTN MoMo et Free Money sur leur propre ligne du Z et du
 *            tableau de bord (MTN MoMo n'est plus compté en Orange Money) ; anciennes ventes inchangées
 *  TIROIR    la fenêtre « Caisse ouverte » donne le même chiffre que le message de refus (jamais < 0)
 *  ATTENTE   une commande en attente donne le montant de sa note (live_total), pas 0
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
const PASSWORD = 'MotDePasseCorrections!2026';

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = { 'User-Agent': 'Corrections-Test/1.0' };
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
  manager: string;
  cashier: string;
  companyId: string;
  productId: string;
  price: number;
  opening: number;
}
const tenants: Record<'SN' | 'GN', Tenant> = {} as any;

let seq = 0;
async function createEmployee(ownerToken: string, rolePreset: string, label: string) {
  seq += 1;
  const email = `corr.${label}.${Date.now()}.${seq}@teranga.sn`;
  const created = await api('/api/staff', { method: 'POST', token: ownerToken, body: { fullName: `Employé ${label}`, email, password: PASSWORD, rolePreset } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const login = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return login.body.data.token as string;
}

async function setupTenant(country: 'SN' | 'GN'): Promise<Tenant> {
  const currency = country === 'SN' ? 'XOF' : 'GNF';
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: `Corrections ${country}`,
      businessType: 'restaurant',
      currency,
      countryCode: country,
      email: `corr_${country}_${Date.now()}@teranga.sn`,
      password: PASSWORD,
      fullName: `Propriétaire ${country}`,
      acceptTerms: true,
    },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const owner = reg.body.data.token as string;
  await adminPoolRef!.query(`UPDATE public.company_subscriptions SET custom_max_users = 500`);
  const opening = country === 'SN' ? 20000 : 200000;
  const price = country === 'SN' ? 2500 : 45000;
  expect((await api('/api/cash/sessions/open', { method: 'POST', token: owner, body: { openingAmount: opening } })).status).toBe(201);
  const prod = await api('/api/catalog/products', {
    method: 'POST',
    token: owner,
    body: { name: `Plat ${country}`, productType: 'finished_good', unit: 'portion', sellingPrice: price, costPrice: 0, inventoryTracking: 'none' },
  });
  expect(prod.status, JSON.stringify(prod.body)).toBe(201);
  return {
    country,
    owner,
    manager: await createEmployee(owner, 'manager', `gerant-${country}`),
    cashier: await createEmployee(owner, 'cashier', `caissier-${country}`),
    companyId: reg.body.data.companyId,
    productId: prod.body.data.id,
    price,
    opening,
  };
}

async function sell(t: Tenant, token: string, body: Record<string, unknown>) {
  const r = await api('/api/sales/express', {
    method: 'POST',
    token,
    body: { items: [{ productId: t.productId, quantity: 1 }], amount: t.price, ...body },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data;
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-corr-'));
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

describe('PAIEMENT — classement des paiements mobiles (règles)', () => {
  it('MTN MoMo et Free Money ont leur ligne ; « momo » n’est plus pris pour Orange Money ; anciennes références comprises', () => {
    expect(classifyMobileMoney('MTN MoMo')).toBe('mtnMomo');
    expect(classifyMobileMoney('MTN MoMo · 784512')).toBe('mtnMomo');
    expect(classifyMobileMoney('Free Money')).toBe('freeMoney');
    expect(classifyMobileMoney('Wave')).toBe('wave');
    expect(classifyMobileMoney('Wave · TX123')).toBe('wave');
    expect(classifyMobileMoney('Orange Money')).toBe('orangeMoney');
    expect(classifyMobileMoney('OM 123')).toBe('orangeMoney');
    expect(classifyMobileMoney('Mobile Money')).toBe('otherMobileMoney');
    expect(classifyMobileMoney('')).toBe('otherMobileMoney');
  });

  it('la référence garde le nom du moyen quand un numéro de transaction est saisi', () => {
    expect(paymentReference('Wave', null)).toBe('Wave');
    expect(paymentReference('MTN MoMo', 'TX-9981')).toBe('MTN MoMo · TX-9981');
    expect(paymentReference('Orange Money', 'Orange Money 55')).toBe('Orange Money 55');
    expect(paymentReference(null, 'TPE 42')).toBe('TPE 42');
    expect(paymentReference(null, '')).toBeNull();
  });
});

describe.each(['SN', 'GN'] as const)('PAIEMENT — Z et tableau de bord par moyen (%s)', (country) => {
  it('chaque moyen du pays sur sa ligne ; une ancienne vente Wave reste comptée en Wave', async () => {
    const t = tenants[country];
    const p = t.price;
    // Comme le POS : « mobile_money » + nom du moyen en référence
    await sell(t, t.cashier, { paymentMethod: 'cash', tenderedAmount: p });
    await sell(t, t.cashier, { paymentMethod: 'mobile_money', reference: 'Orange Money' });
    if (country === 'SN') {
      await sell(t, t.cashier, { paymentMethod: 'mobile_money', reference: 'Wave' });
      await sell(t, t.cashier, { paymentMethod: 'mobile_money', reference: 'Free Money' });
      // Comme l'encaissement QR : code du moyen + numéro de transaction saisi
      await sell(t, t.cashier, { paymentMethod: 'free_money', reference: 'FM-4471' });
    } else {
      await sell(t, t.cashier, { paymentMethod: 'mobile_money', reference: 'MTN MoMo' });
      await sell(t, t.cashier, { paymentMethod: 'mtn_momo', reference: 'MP-77812' });
      // Ancienne vente payée en Wave (avant la correction) : elle garde son moyen
      await sell(t, t.owner, { paymentMethod: 'wave' });
    }
    await sell(t, t.cashier, { paymentMethod: 'card' });
    await sell(t, t.cashier, { paymentMethod: 'transfer' });

    const cur = await api('/api/cash/sessions/current', { token: t.owner });
    expect(cur.status).toBe(200);
    const pb = cur.body.data.zReport.paymentBreakdown;
    expect(pb.orangeMoney).toBe(p);
    expect(pb.carteBancaire).toBe(p);
    expect(pb.virementChequeAutres).toBe(p);
    expect(pb.otherMobileMoney).toBe(0);
    if (country === 'SN') {
      expect(pb.wave).toBe(p);
      expect(pb.freeMoney).toBe(2 * p);
      expect(pb.mtnMomo).toBe(0);
    } else {
      expect(pb.mtnMomo).toBe(2 * p);
      expect(pb.freeMoney).toBe(0);
      expect(pb.wave).toBe(p);
    }
    // Les espèces du tiroir ne changent pas (seule la ventilation des paiements mobiles est concernée)
    const drawer = await api('/api/cash/sessions/current/drawer', { token: t.owner });
    expect(drawer.body.data.expectedCashInDrawer).toBe(t.opening + p);

    const dm = await api('/api/sales/dashboard-metrics?period=today', { token: t.owner });
    expect(dm.status).toBe(200);
    const d = dm.body.data.paymentBreakdown;
    expect(d.orangeMoney).toBe(p);
    expect(d.otherMobileMoney).toBe(0);
    if (country === 'SN') {
      expect(d.wave).toBe(p);
      expect(d.freeMoney).toBe(2 * p);
    } else {
      expect(d.mtnMomo).toBe(2 * p);
      expect(d.wave).toBe(p);
    }

    // Référence enregistrée lisible : le nom du moyen est gardé avec le numéro saisi
    const ref = await adminPoolRef!.query(
      `SELECT reference FROM public.payments WHERE company_id = $1 AND reference LIKE '% · %' ORDER BY paid_at DESC LIMIT 1`,
      [t.companyId]
    );
    expect(ref.rows[0].reference).toBe(country === 'SN' ? 'Free Money · FM-4471' : 'MTN MoMo · MP-77812');
  });
});

describe.each(['SN', 'GN'] as const)('TIROIR — même chiffre dans « Caisse ouverte » et dans le refus (%s)', (country) => {
  it('caisse en négatif (dépense faite avant le plafond) : 0 partout pour le propriétaire', async () => {
    const t = tenants[country];
    const cur = await api('/api/cash/sessions/current', { token: t.owner });
    const sessionId = cur.body.data.id || cur.body.data.session?.id || cur.body.data.zReport.sessionId;
    // Situation de TEST AUDIT : une dépense plus forte que la caisse, enregistrée avant le plafond
    const before = (await api('/api/cash/sessions/current/drawer', { token: t.owner })).body.data.expectedCashInDrawer;
    await adminPoolRef!.query(
      `INSERT INTO public.expenses (company_id, cash_session_id, category, amount, description) VALUES ($1, $2, 'Test', $3, 'Dépense avant le plafond')`,
      [t.companyId, sessionId, before + 105000]
    );
    const drawer = await api('/api/cash/sessions/current/drawer', { token: t.owner });
    expect(drawer.status).toBe(200);
    expect(drawer.body.data.expectedCashInDrawer).toBe(0);
    const refused = await api('/api/cash/expenses', { method: 'POST', token: t.owner, body: { category: 'Gaz', amount: 1000, description: 'Bouteille' } });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe('INSUFFICIENT_CASH_IN_DRAWER');
    expect(refused.text).toMatch(/Il y a 0\s(FCFA|GNF) dans la caisse/);
    // Le Z garde le calcul réel (aucune donnée modifiée) : seul l'affichage de la fenêtre est ramené à 0
    const z = await api('/api/cash/sessions/current', { token: t.owner });
    expect(z.body.data.expectedHidden).toBe(true);
  });
});

describe.each(['SN', 'GN'] as const)('ATTENTE — commande en attente : montant de la note (%s)', (country) => {
  it('propriétaire, gérant, caissier voient le montant de la note en cours ; les tickets payés gardent leur règle', async () => {
    const t = tenants[country];
    const draft = await api('/api/sales', { method: 'POST', token: t.cashier, body: { deliveryFee: country === 'SN' ? 500 : 5000 } });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = draft.body.data.id;
    expect((await api(`/api/sales/${id}/items`, { method: 'POST', token: t.cashier, body: { productId: t.productId, quantity: 3 } })).status).toBe(201);
    const expected = 3 * t.price + (country === 'SN' ? 500 : 5000);
    for (const token of [t.owner, t.manager, t.cashier]) {
      const list = await api('/api/sales?limit=50', { token });
      expect(list.status).toBe(200);
      const row = list.body.data.find((s: any) => s.id === id);
      expect(row, 'commande en attente listée').toBeTruthy();
      expect(row.status).toBe('pending');
      expect(Number(row.live_total)).toBe(expected);
      // Total enregistré inchangé (calculé seulement à l'encaissement) : aucune donnée modifiée
      expect(Number(row.total_amount)).toBe(0);
      expect(row.items_subtotal).toBeUndefined();
      // Les ventes encaissées n'ont pas de live_total
      for (const s of list.body.data.filter((x: any) => x.status === 'completed')) expect(s.live_total).toBeUndefined();
    }
  });
});

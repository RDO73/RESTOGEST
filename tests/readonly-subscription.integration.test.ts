import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';

/**
 * Lecture seule (essai ou abonnement échu) et historique d'équipe — décisions du 14/12/2026.
 *
 *  RO1  seule écriture permise en caisse : la clôture d'une caisse déjà ouverte (avec son Z) ;
 *       ouverture, vente et dépense restent refusées (403 SUBSCRIPTION_EXPIRED_READ_ONLY)
 *  RO2  consultation, paiement de l'abonnement et démo non affectés
 *  HIST /api/staff/activity : createdAt, actorId, actorName, actorEmail, action, module, source
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;

let owner = '';
let ownerName = '';
let companyId = '';
let cashSessionId = '';
let productId = '';
const PASSWORD = 'MotDePasseLecture!2026';
const READ_ONLY = 'SUBSCRIPTION_EXPIRED_READ_ONLY';

async function api(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { 'User-Agent': 'LectureSeule-Test/1.0' };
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

const isReadOnlyRefusal = (r: { status: number; body: any }) =>
  r.status === 403 && r.body?.error?.code === READ_ONLY;

function expressSale(token: string) {
  return api('/api/sales/express', {
    method: 'POST',
    token,
    body: { items: [{ productId, quantity: 2 }], paymentMethod: 'cash', amount: 3000, tenderedAmount: 3000 },
  });
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-lecture-seule-'));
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

  ownerName = 'Awa Lecture Seule';
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: 'Restaurant Lecture Seule',
      businessType: 'restaurant',
      currency: 'XOF',
      countryCode: 'SN',
      email: `lecture.seule.${Date.now()}@teranga.sn`,
      password: PASSWORD,
      fullName: ownerName,
      acceptTerms: true,
    },
  });
  expect(reg.status).toBe(201);
  owner = reg.body.data.token;
  companyId = reg.body.data.companyId;

  const prod = await api('/api/catalog/products', {
    method: 'POST',
    token: owner,
    body: { name: 'Yassa poulet', productType: 'finished_good', unit: 'portion', sellingPrice: 1500, costPrice: 700, inventoryTracking: 'none' },
  });
  expect(prod.status).toBe(201);
  productId = prod.body.data.id;

  // Caisse ouverte AVANT l'échéance, avec une vente en espèces (2 × 1500)
  const open = await api('/api/cash/sessions/open', { method: 'POST', token: owner, body: { openingAmount: 5000 } });
  expect(open.status).toBe(201);
  cashSessionId = open.body.data.id;
  expect((await expressSale(owner)).status).toBe(201);

  const emp = await api('/api/staff', {
    method: 'POST',
    token: owner,
    body: { fullName: 'Moussa Caissier', email: `lecture.seule.emp.${Date.now()}@teranga.sn`, password: PASSWORD, rolePreset: 'cashier' },
  });
  expect(emp.status).toBe(201);

  // Échéance de l'essai : hier
  await adminPool.query(
    `UPDATE public.company_subscriptions
     SET trial_ends_at = NOW() - INTERVAL '1 day', current_period_end = NOW() - INTERVAL '1 day'
     WHERE company_id = $1`,
    [companyId]
  );
}, 90_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('RO1 — caisse en lecture seule', () => {
  it('l’établissement est bien en lecture seule', async () => {
    const cur = await api('/api/subscriptions/current', { token: owner });
    expect(cur.status).toBe(200);
    expect(cur.body.data.subscription.isReadOnly).toBe(true);
  });

  it('vente, dépense et nouvelle vente en attente refusées', async () => {
    expect(isReadOnlyRefusal(await expressSale(owner))).toBe(true);
    expect(isReadOnlyRefusal(await api('/api/sales', { method: 'POST', token: owner, body: {} }))).toBe(true);
    const expense = await api('/api/cash/expenses', {
      method: 'POST',
      token: owner,
      body: { cashSessionId, category: 'Gaz', amount: 1000, description: 'Bouteille de gaz' },
    });
    expect(isReadOnlyRefusal(expense)).toBe(true);
  });

  it('ouverture refusée tant qu’une caisse est ouverte comme après sa clôture', async () => {
    const before = await api('/api/cash/sessions/open', { method: 'POST', token: owner, body: { openingAmount: 1000 } });
    expect(isReadOnlyRefusal(before)).toBe(true);
  });

  it('clôture de la caisse déjà ouverte permise, avec son Z (fond 5 000 + 3 000 en espèces)', async () => {
    const close = await api(`/api/cash/sessions/${cashSessionId}/close`, {
      method: 'POST',
      token: owner,
      body: { actualAmount: 8000 },
    });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    expect(close.body.data.status).toBe('closed');
    expect(Number(close.body.data.openingAmount)).toBe(5000);
    expect(Number(close.body.data.metrics.theoreticalCashInDrawer)).toBe(8000);

    // Z consultable après la clôture
    const z = await api(`/api/cash/sessions/${cashSessionId}`, { token: owner });
    expect(z.status).toBe(200);

    // Une nouvelle ouverture reste refusée
    const reopen = await api('/api/cash/sessions/open', { method: 'POST', token: owner, body: { openingAmount: 1000 } });
    expect(isReadOnlyRefusal(reopen)).toBe(true);
    // Une seconde clôture n'est pas une porte dérobée : la session n'est plus ouverte
    const again = await api(`/api/cash/sessions/${cashSessionId}/close`, { method: 'POST', token: owner, body: { actualAmount: 8000 } });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(again.status).toBeLessThan(500);
  });

  it('l’exception de clôture ne vise que POST /sessions/:id/close', async () => {
    const { isCashCloseRequest } = await import('../src/modules/cash/cash.router.js');
    expect(isCashCloseRequest({ method: 'POST', path: `/sessions/${cashSessionId}/close` })).toBe(true);
    expect(isCashCloseRequest({ method: 'post', path: '/sessions/abc/close/' })).toBe(true);
    expect(isCashCloseRequest({ method: 'POST', path: '/sessions/open' })).toBe(false);
    expect(isCashCloseRequest({ method: 'POST', path: '/expenses' })).toBe(false);
    expect(isCashCloseRequest({ method: 'POST', path: '/sessions/abc/close/extra' })).toBe(false);
    expect(isCashCloseRequest({ method: 'PUT', path: '/sessions/abc/close' })).toBe(false);
  });
});

describe('RO2 — ce qui reste permis', () => {
  it('consultation et exports (GET) permis', async () => {
    expect((await api('/api/sales?limit=5', { token: owner })).status).toBe(200);
    expect((await api('/api/cash/sessions?limit=5', { token: owner })).status).toBe(200);
    expect((await api('/api/catalog/products', { token: owner })).status).toBe(200);
  });

  it('paiement de l’abonnement non bloqué par la lecture seule', async () => {
    const tx = await api('/api/subscriptions/transactions', { method: 'POST', token: owner, body: {} });
    expect(tx.body?.error?.code).not.toBe(READ_ONLY);
  });

  it('la démo n’est jamais en lecture seule', async () => {
    const demo = await api('/api/auth/demo', { method: 'POST' });
    expect(demo.status).toBe(200);
    const token = demo.body.data.token;
    const cur = await api('/api/subscriptions/current', { token });
    expect(cur.body.data.subscription.isReadOnly).toBe(false);
    const open = await api('/api/cash/sessions/open', { method: 'POST', token, body: { openingAmount: 1000 } });
    expect(open.body?.error?.code).not.toBe(READ_ONLY);
  });
});

describe('HIST — historique d’activité de l’équipe', () => {
  it('chaque ligne porte la date, l’auteur réel, l’action, le module et la source', async () => {
    const act = await api('/api/staff/activity?limit=200', { token: owner });
    expect(act.status).toBe(200);
    const rows: any[] = act.body.data;
    expect(rows.length).toBeGreaterThan(0);
    for (const ev of rows) {
      expect(Object.keys(ev).sort()).toEqual(
        ['action', 'actorEmail', 'actorId', 'actorName', 'createdAt', 'id', 'module', 'recordId', 'source'].sort()
      );
      expect(Number.isNaN(Date.parse(ev.createdAt))).toBe(false);
      // « Système » seulement sans auteur : un auteur connu a toujours un nom
      if (ev.actorId) expect(typeof ev.actorName).toBe('string');
    }
    const login = rows.find((ev) => ev.action === 'AUTH_LOGIN_SUCCESS' || ev.action === 'TERMS_ACCEPTED_ON_REGISTER');
    expect(login?.actorName).toBe(ownerName);
    const created = rows.find((ev) => ev.action === 'STAFF_MEMBER_CREATED');
    expect(created?.actorName).toBe(ownerName);
    expect(created?.module).toBe('company_users');
    const closed = rows.find((ev) => ev.action === 'cash.closed');
    expect(closed?.actorName).toBe(ownerName);
    expect(closed?.module).toBe('cash_sessions');
    expect(closed?.source).toBe('app');
  });
});

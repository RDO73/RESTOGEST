import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminTestSession, adminTestSession } from './helpers/admin-session.js';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

// Étape 3 (E2) : première connexion d'un compte au mot de passe provisoire (voir le module).
const api = withFirstLogin(apiRaw);

/**
 * Chantier « espaces & rôles », étape 2 — preuves par l'API (docs/chantier-espaces/ETAPE-2-PLAN.md § 8).
 *
 *  SUSP  suspension immédiate : refus à CHAQUE requête, sessions de l'établissement révoquées
 *  DROIT droits individuels, postes multiples, plafond de remise : propriétaire seul, escalades refusées
 *  BASC  changement d'établissement côté serveur : même organisation, nouvelle session, ancienne révoquée
 *  JRN   journal alimenté par triggers : auteur, source, session, IP en empreinte
 *  RLS   isolation des nouvelles tables (organisations, appartenances, postes) sous restogest_app
 *  DEMO  la démo n'a ni établissement à choisir ni bascule
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;

let ownerA = '';
let ownerAEmail = '';
let ownerAUserId = '';
let companyA = '';
let ownerB = '';
let companyB = '';
let productId = '';
let cashSessionId = '';
const PASSWORD = 'MotDePasseEtape2!2026';

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { 'User-Agent': 'Etape2-Test/1.0' };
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

let seq = 0;
async function createEmployee(
  ownerToken: string,
  spec: { permissions?: Record<string, boolean>; rolePreset?: string },
  label: string
) {
  seq += 1;
  await adminPoolRef!.query(`UPDATE public.company_subscriptions SET custom_max_users = 500`);
  const email = `etape2.${label}.${Date.now()}.${seq}@teranga.sn`;
  const created = await api('/api/staff', {
    method: 'POST',
    token: ownerToken,
    body: {
      fullName: `Employé ${label}`,
      email,
      password: PASSWORD,
      ...(spec.rolePreset ? { rolePreset: spec.rolePreset } : {}),
      ...(spec.permissions ? { roleName: `Rôle ${label} (personnalisé)`, permissions: spec.permissions } : {}),
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const login = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return { id: created.body.data.id as string, token: login.body.data.token as string, email };
}

async function register(label: string) {
  const email = `etape2_${label}_${Date.now()}@teranga.sn`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: `Restaurant Étape2 ${label}`,
      businessType: 'restaurant',
      currency: 'XOF',
      countryCode: 'SN',
      email,
      password: PASSWORD,
      fullName: `Propriétaire ${label}`,
      acceptTerms: true,
    },
  });
  expect(reg.status).toBe(201);
  return { token: reg.body.data.token as string, companyId: reg.body.data.companyId as string, email };
}

async function expressSale(token: string, discountAmount = 0) {
  return api('/api/sales/express', {
    method: 'POST',
    token,
    body: {
      items: [{ productId, quantity: 2 }], // 2 × 1500 = 3000
      discountAmount,
      paymentMethod: 'cash',
      amount: 5000,
      tenderedAmount: 5000,
    },
  });
}

async function saleIdByInvoice(invoiceNumber: string): Promise<string> {
  const r = await adminPoolRef!.query(`SELECT id FROM public.sales WHERE company_id = $1 AND invoice_number = $2`, [
    companyA,
    invoiceNumber,
  ]);
  return r.rows[0].id;
}

async function lastAudit(company: string, action: string) {
  const r = await adminPoolRef!.query(
    `SELECT * FROM public.audit_logs WHERE company_id = $1 AND action = $2 ORDER BY created_at DESC LIMIT 1`,
    [company, action]
  );
  return r.rows[0];
}

async function orgOf(company: string): Promise<string> {
  return (await adminPoolRef!.query(`SELECT organization_id FROM public.companies WHERE id = $1`, [company])).rows[0]
    .organization_id;
}

async function roleIdOf(company: string, userId: string): Promise<string> {
  return (
    await adminPoolRef!.query(`SELECT role_id FROM public.company_users WHERE company_id = $1 AND user_id = $2`, [
      company,
      userId,
    ])
  ).rows[0].role_id;
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-etape2-'));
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

  const a = await register('A');
  ownerA = a.token;
  ownerAEmail = a.email;
  companyA = a.companyId;
  const b = await register('B');
  ownerB = b.token;
  companyB = b.companyId;
  const me = await api('/api/auth/me', { token: ownerA });
  ownerAUserId = me.body.data.user.id;

  const open = await api('/api/cash/sessions/open', { method: 'POST', token: ownerA, body: { openingAmount: 5000 } });
  expect(open.status).toBe(201);
  cashSessionId = open.body.data.id;
  const prod = await api('/api/catalog/products', {
    method: 'POST',
    token: ownerA,
    body: {
      name: 'Thiéboudienne Étape2',
      productType: 'finished_good',
      unit: 'portion',
      sellingPrice: 1500,
      costPrice: 700,
      inventoryTracking: 'none',
    },
  });
  expect(prod.status).toBe(201);
  productId = prod.body.data.id;
}, 90_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('SUSP — suspension immédiate', () => {
  it('une session ouverte avant la suspension est refusée juste après ; sessions révoquées ; journal', async () => {
    const emp = await createEmployee(ownerA, { rolePreset: 'cashier' }, 'susp');
    expect((await api('/api/auth/me', { token: emp.token })).status).toBe(200);
    expect((await api('/api/sales?limit=5', { token: emp.token })).status).toBe(200);

    const suspend = await api(`/api/staff/${emp.id}/status`, {
      method: 'POST',
      token: ownerA,
      body: { isActive: false, reason: 'Retards répétés' },
    });
    expect(suspend.status).toBe(200);

    expect((await api('/api/auth/me', { token: emp.token })).status).toBe(401);
    expect((await api('/api/sales?limit=5', { token: emp.token })).status).toBe(401);

    const cu = (
      await adminPoolRef!.query(
        `SELECT is_active, suspended_at, suspended_by, suspension_reason FROM public.company_users WHERE company_id = $1 AND user_id = $2`,
        [companyA, emp.id]
      )
    ).rows[0];
    expect(cu.is_active).toBe(false);
    expect(cu.suspended_at).not.toBeNull();
    expect(cu.suspended_by).toBe(ownerAUserId);
    expect(cu.suspension_reason).toBe('Retards répétés');
    const live = await adminPoolRef!.query(
      `SELECT COUNT(*)::INT AS n FROM public.user_sessions WHERE company_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [companyA, emp.id]
    );
    expect(live.rows[0].n).toBe(0);

    const log = await lastAudit(companyA, 'account.suspended');
    expect(log.record_id).toBe(emp.id);
    expect(log.user_id).toBe(ownerAUserId);
    expect(log.source).toBe('admin');
    expect(log.new_values.reason).toBe('Retards répétés');

    // Connexion refusée tant que la suspension dure (compte à un seul établissement : compte désactivé, réponse neutre 401)
    expect((await api('/api/auth/login', { method: 'POST', body: { email: emp.email, password: PASSWORD } })).status).toBe(401);

    // Réactivation : nouvelle connexion possible, l'ancienne session reste refusée
    expect((await api(`/api/staff/${emp.id}/status`, { method: 'POST', token: ownerA, body: { isActive: true } })).status).toBe(200);
    expect((await api('/api/auth/me', { token: emp.token })).status).toBe(401);
    const relog = await api('/api/auth/login', { method: 'POST', body: { email: emp.email, password: PASSWORD } });
    expect(relog.status).toBe(200);
    expect((await api('/api/auth/me', { token: relog.body.data.token })).status).toBe(200);
    expect((await lastAudit(companyA, 'account.reactivated')).record_id).toBe(emp.id);
    const reactivations = await adminPoolRef!.query(
      `SELECT COUNT(*)::INT AS n FROM public.audit_logs WHERE company_id = $1 AND action = 'account.reactivated' AND record_id = $2`,
      [companyA, emp.id]
    );
    expect(reactivations.rows[0].n).toBe(1);
  });

  it('suspended_at seul suffit : refus à chaque requête même si la session n’était pas révoquée', async () => {
    const emp = await createEmployee(ownerA, { rolePreset: 'waiter' }, 'susp2');
    expect((await api('/api/auth/me', { token: emp.token })).status).toBe(200);
    await adminPoolRef!.query(
      `UPDATE public.company_users SET suspended_at = NOW() WHERE company_id = $1 AND user_id = $2`,
      [companyA, emp.id]
    );
    // Le trigger a révoqué les sessions ; on annule cette révocation pour prouver le contrôle de requireAuth.
    await adminPoolRef!.query(`UPDATE public.user_sessions SET revoked_at = NULL WHERE company_id = $1 AND user_id = $2`, [
      companyA,
      emp.id,
    ]);
    expect((await api('/api/auth/me', { token: emp.token })).status).toBe(401);
    expect((await api('/api/sales?limit=5', { token: emp.token })).status).toBe(401);
    const staffList = await api('/api/staff', { token: ownerA });
    expect(staffList.body.data.find((s: any) => s.id === emp.id).isActive).toBe(false);
  });

  it('un compte suspendu n’est ni proposé ni accessible par PIN', async () => {
    const emp = await createEmployee(ownerA, { rolePreset: 'cashier' }, 'susp-pin');
    expect((await api(`/api/staff/${emp.id}/pin`, { method: 'POST', token: ownerA, body: { pin: '4826' } })).status).toBe(200);
    const listed = await api('/api/auth/terminal-staff', { token: ownerA });
    expect(listed.body.data.some((s: any) => s.id === emp.id)).toBe(true);
    await adminPoolRef!.query(`UPDATE public.company_users SET suspended_at = NOW() WHERE company_id = $1 AND user_id = $2`, [
      companyA,
      emp.id,
    ]);
    const listed2 = await api('/api/auth/terminal-staff', { token: ownerA });
    expect(listed2.body.data.some((s: any) => s.id === emp.id)).toBe(false);
    const sw = await api('/api/auth/pin-switch', { method: 'POST', token: ownerA, body: { targetUserId: emp.id, pin: '4826' } });
    expect(sw.status).toBe(403);
  });
});

describe('DROIT — droits individuels, postes multiples, plafond de remise', () => {
  let delegate: { id: string; token: string; email: string };
  let cashier: { id: string; token: string; email: string };

  beforeAll(async () => {
    delegate = await createEmployee(ownerA, { permissions: { 'staff:manage': true, 'pos:read': true } }, 'delegue');
    cashier = await createEmployee(ownerA, { rolePreset: 'cashier' }, 'caissier');
  });

  it('un compte délégué (staff:manage) ne peut rien accorder : ni droit, ni poste, ni plafond, ni accès privilégié', async () => {
    const attempts: any[] = [
      { permissionOverrides: { grant: ['reports:read'] } },
      { permissionOverrides: { grant: ['staff:manage'] } },
      { permissionOverrides: { grant: ['settings:manage', 'subscription:manage'] } },
      { maxDiscountPct: 100 },
      { roleIds: [await roleIdOf(companyA, delegate.id)] },
    ];
    for (const body of attempts) {
      const res = await api(`/api/staff/${cashier.id}/access`, { method: 'PUT', token: delegate.token, body });
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(res.body.error.code).toBe('STAFF_RIGHTS_OWNER_ONLY');
    }
    // Sur lui-même non plus
    expect(
      (await api(`/api/staff/${delegate.id}/access`, { method: 'PUT', token: delegate.token, body: { permissionOverrides: { grant: ['finance:read'] } } })).status
    ).toBe(403);
    // Ni par la route historique (règle M1 conservée)
    expect(
      (await api(`/api/staff/${cashier.id}`, { method: 'PUT', token: delegate.token, body: { permissions: { all: true } } })).status
    ).toBe(403);
    expect(
      (await api(`/api/staff/${cashier.id}`, { method: 'PUT', token: delegate.token, body: { permissions: { 'pos:read': true, 'finance:read': true } } })).status
    ).toBe(403);
    // Aucun changement en base
    const cu = (await adminPoolRef!.query(`SELECT permission_overrides, limits FROM public.company_users WHERE company_id = $1 AND user_id = $2`, [companyA, cashier.id])).rows[0];
    expect(cu).toEqual({ permission_overrides: {}, limits: {} });
  });

  it('propriétaire : « all » et permissions inconnues refusés, pas de contradiction, pas sur soi-même', async () => {
    const bad: Array<[any, number, string]> = [
      [{ permissionOverrides: { grant: ['all'] } }, 400, 'INVALID_PERMISSION_OVERRIDES'],
      [{ permissionOverrides: { deny: ['all'] } }, 400, 'INVALID_PERMISSION_OVERRIDES'],
      [{ permissionOverrides: { grant: ['finance:tout'] } }, 400, 'INVALID_PERMISSION_OVERRIDES'],
      [{ permissionOverrides: { grant: [42] } }, 400, 'INVALID_PERMISSION_OVERRIDES'],
      [{ permissionOverrides: { grant: ['reports:read'], deny: ['reports:read'] } }, 400, 'INVALID_PERMISSION_OVERRIDES'],
    ];
    for (const [body, status, code] of bad) {
      const res = await api(`/api/staff/${cashier.id}/access`, { method: 'PUT', token: ownerA, body });
      expect(res.status, JSON.stringify(body)).toBe(status);
      expect(res.body.error.code).toBe(code);
    }
    expect((await api(`/api/staff/${cashier.id}/access`, { method: 'PUT', token: ownerA, body: { permissionOverrides: { all: true } } })).status).toBe(400);
    expect((await api(`/api/staff/${cashier.id}/access`, { method: 'PUT', token: ownerA, body: { maxDiscountPct: 150 } })).status).toBe(400);
    expect((await api(`/api/staff/${ownerAUserId}/access`, { method: 'PUT', token: ownerA, body: { maxDiscountPct: 20 } })).status).toBe(400);
    // Poste propriétaire et poste d'un autre établissement refusés
    const ownerRole = await roleIdOf(companyA, ownerAUserId);
    expect((await api(`/api/staff/${cashier.id}/access`, { method: 'PUT', token: ownerA, body: { roleIds: [ownerRole] } })).status).toBe(403);
    const meB = await api('/api/auth/me', { token: ownerB });
    const foreignRole = await roleIdOf(companyB, meB.body.data.user.id);
    const foreign = await api(`/api/staff/${cashier.id}/access`, { method: 'PUT', token: ownerA, body: { roleIds: [foreignRole] } });
    expect(foreign.status).toBe(400);
    expect(foreign.body.error.code).toBe('UNKNOWN_ROLE');
    // Le propriétaire B ne peut pas viser un employé de A
    expect((await api(`/api/staff/${cashier.id}/access`, { method: 'PUT', token: ownerB, body: { maxDiscountPct: 50 } })).status).toBe(404);
  });

  it('ajout et retrait individuels appliqués à la requête suivante ; un retrait l’emporte sur une permission implicite', async () => {
    const grant = await api(`/api/staff/${cashier.id}/access`, {
      method: 'PUT',
      token: ownerA,
      body: { permissionOverrides: { grant: ['reports:read'], deny: ['sales:cancel'] } },
    });
    expect(grant.status, JSON.stringify(grant.body)).toBe(200);
    const me = await api('/api/auth/me', { token: cashier.token });
    expect(me.body.data.role.permissions['reports:read']).toBe(true);
    expect(me.body.data.role.permissions['sales:cancel']).toBe(false);
    // sales:cancel est impliquée par pos:pay et cash:write : le retrait doit quand même s'appliquer
    const draft = await api('/api/sales', { method: 'POST', token: cashier.token, body: {} });
    expect(draft.status).toBe(201);
    const cancel = await api(`/api/sales/${draft.body.data.id}/cancel`, { method: 'POST', token: cashier.token, body: { reason: 'Client parti' } });
    expect(cancel.status).toBe(403);
    const log = await lastAudit(companyA, 'access.overrides_changed');
    expect(log.record_id).toBe(cashier.id);
    expect(log.user_id).toBe(ownerAUserId);

    // Retour à l'état initial : droits identiques à ceux du poste
    expect((await api(`/api/staff/${cashier.id}/access`, { method: 'PUT', token: ownerA, body: { permissionOverrides: {} } })).status).toBe(200);
    const me2 = await api('/api/auth/me', { token: cashier.token });
    expect(me2.body.data.role.permissions['reports:read']).toBeUndefined();
    // Étape 3 : /me renvoie les permissions effectives (implicites comprises) ; sans retrait,
    // sales:cancel redevient accordée via pos:pay.
    expect(me2.body.data.role.permissions['sales:cancel']).toBe(true);
    expect((await api(`/api/sales/${draft.body.data.id}/cancel`, { method: 'POST', token: cashier.token, body: { reason: 'Client parti' } })).status).toBe(200);
  });

  it('postes multiples : union des droits, retrait d’un poste, journal des postes', async () => {
    const kitchen = await createEmployee(ownerA, { rolePreset: 'kitchen' }, 'cuisine');
    const kitchenRole = await roleIdOf(companyA, kitchen.id);
    const cashierRole = await roleIdOf(companyA, cashier.id);
    expect((await api('/api/auth/me', { token: cashier.token })).body.data.role.permissions['inventory:read']).toBeUndefined();

    const both = await api(`/api/staff/${cashier.id}/access`, {
      method: 'PUT',
      token: ownerA,
      body: { roleIds: [cashierRole, kitchenRole], primaryRoleId: cashierRole },
    });
    expect(both.status, JSON.stringify(both.body)).toBe(200);
    expect(both.body.data.roleIds).toEqual([cashierRole, kitchenRole]);
    const me = await api('/api/auth/me', { token: cashier.token });
    expect(me.body.data.role.permissions['inventory:read']).toBe(true);
    expect(me.body.data.role.permissions['pos:pay']).toBe(true);
    expect(me.body.data.role.name).toBe('Caissier');
    expect((await lastAudit(companyA, 'role.assigned')).new_values.role_id).toBe(kitchenRole);

    const back = await api(`/api/staff/${cashier.id}/access`, { method: 'PUT', token: ownerA, body: { roleIds: [cashierRole] } });
    expect(back.status).toBe(200);
    expect((await api('/api/auth/me', { token: cashier.token })).body.data.role.permissions['inventory:read']).toBeUndefined();
    expect((await lastAudit(companyA, 'role.removed')).new_values.role_id).toBe(kitchenRole);
    // Le cuisinier n'a rien perdu : le poste partagé n'a pas été modifié
    expect((await api('/api/auth/me', { token: kitchen.token })).body.data.role.permissions['inventory:read']).toBe(true);
  });

  it('plafond de remise individuel appliqué côté serveur ; remise au-delà du plafond journalisée', async () => {
    expect((await expressSale(cashier.token, 360)).status).toBe(403); // 12 % > 10 % par défaut
    expect((await api(`/api/staff/${cashier.id}/access`, { method: 'PUT', token: ownerA, body: { maxDiscountPct: 15 } })).status).toBe(200);
    const ok = await expressSale(cashier.token, 360); // 12 % <= 15 %
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const refused = await expressSale(cashier.token, 600); // 20 % > 15 %
    expect(refused.status).toBe(403);
    expect(refused.body.error?.code || refused.body.code).toBe('DISCOUNT_APPROVAL_REQUIRED');
    const okId = await saleIdByInvoice(ok.body.data.receiptHeader.invoiceNumber);
    const overForCashier = await adminPoolRef!.query(
      `SELECT COUNT(*)::INT AS n FROM public.audit_logs WHERE action = 'sale.discount_over_cap' AND record_id = $1`,
      [okId]
    );
    expect(overForCashier.rows[0].n).toBe(0);
    expect((await lastAudit(companyA, 'access.limits_changed')).new_values).toEqual({ limits: { max_discount_pct: 15 } });

    // Propriétaire : remise de 30 % autorisée (dérogation) mais tracée au-delà du plafond de 10 %
    const big = await expressSale(ownerA, 900);
    expect(big.status).toBe(201);
    const bigId = await saleIdByInvoice(big.body.data.receiptHeader.invoiceNumber);
    const over = await lastAudit(companyA, 'sale.discount_over_cap');
    expect(over.record_id).toBe(bigId);
    expect(Number(over.new_values.discount_pct)).toBe(30);
    expect(Number(over.new_values.cap_pct)).toBe(10);
    expect(over.user_id).toBe(ownerAUserId);

    expect((await api(`/api/staff/${cashier.id}/access`, { method: 'PUT', token: ownerA, body: { maxDiscountPct: null } })).status).toBe(200);
    expect((await expressSale(cashier.token, 360)).status).toBe(403);
  });
});

describe('BASC — changement d’établissement côté serveur', () => {
  let siteA2 = '';
  let otherOrgCompany = '';

  beforeAll(async () => {
    const orgA = await orgOf(companyA);
    siteA2 = (
      await adminPoolRef!.query(
        `INSERT INTO public.companies (name, business_type, organization_id) VALUES ('Site A2 Étape2', 'restaurant', $1) RETURNING id`,
        [orgA]
      )
    ).rows[0].id;
    const roleA2 = (await adminPoolRef!.query(`INSERT INTO public.roles (company_id, name, permissions) VALUES ($1, 'Propriétaire', '{"all":true}') RETURNING id`, [siteA2])).rows[0].id;
    await adminPoolRef!.query(`INSERT INTO public.company_users (company_id, user_id, role_id) VALUES ($1, $2, $3)`, [siteA2, ownerAUserId, roleA2]);

    // Établissement d'une AUTRE organisation où le même compte est aussi rattaché
    otherOrgCompany = (
      await adminPoolRef!.query(`INSERT INTO public.companies (name, business_type) VALUES ('Autre organisation', 'restaurant') RETURNING id`)
    ).rows[0].id;
    const roleOther = (await adminPoolRef!.query(`INSERT INTO public.roles (company_id, name, permissions) VALUES ($1, 'Propriétaire', '{"all":true}') RETURNING id`, [otherOrgCompany])).rows[0].id;
    await adminPoolRef!.query(`INSERT INTO public.company_users (company_id, user_id, role_id) VALUES ($1, $2, $3)`, [otherOrgCompany, ownerAUserId, roleOther]);
    expect(await orgOf(otherOrgCompany)).not.toBe(orgA);
    // Étape 3 (E3) : la bascule hors organisation est permise au seul propriétaire actif de
    // l'organisation cible. Ici le compte y est rattaché SANS en être propriétaire : refus attendu.
    await adminPoolRef!.query(
      `UPDATE public.organization_members SET org_role = 'viewer' WHERE organization_id = $1 AND user_id = $2`,
      [await orgOf(otherOrgCompany), ownerAUserId]
    );
  });

  it('/me liste les établissements de la même organisation seulement', async () => {
    const me = await api('/api/auth/me', { token: ownerA });
    const list = me.body.data.establishments;
    expect(list.map((e: any) => e.id).sort()).toEqual([companyA, siteA2].sort());
    expect(list.find((e: any) => e.id === companyA).current).toBe(true);
    // Un compte à un seul établissement : liste d'un élément (sélecteur masqué)
    expect((await api('/api/auth/me', { token: ownerB })).body.data.establishments).toHaveLength(1);
  });

  it('refus hors organisation, établissement inconnu, établissement courant, sans affectation', async () => {
    const other = await api('/api/auth/switch-establishment', { method: 'POST', token: ownerA, body: { companyId: otherOrgCompany } });
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe('ESTABLISHMENT_ACCESS_DENIED');
    expect((await api('/api/auth/switch-establishment', { method: 'POST', token: ownerA, body: { companyId: companyB } })).status).toBe(403);
    expect((await api('/api/auth/switch-establishment', { method: 'POST', token: ownerA, body: { companyId: '00000000-0000-4000-8000-0000000000aa' } })).status).toBe(403);
    expect((await api('/api/auth/switch-establishment', { method: 'POST', token: ownerA, body: { companyId: companyA } })).status).toBe(400);
    // Un employé de A sans affectation sur A2
    const emp = await createEmployee(ownerA, { rolePreset: 'waiter' }, 'basc');
    expect((await api('/api/auth/switch-establishment', { method: 'POST', token: emp.token, body: { companyId: siteA2 } })).status).toBe(403);
    // L'ancienne session reste valide après un refus
    expect((await api('/api/auth/me', { token: ownerA })).status).toBe(200);
  });

  it('bascule : nouvelle session sur A2, ancienne révoquée, journal dans les deux établissements, connexion suivante sur A2', async () => {
    const sw = await api('/api/auth/switch-establishment', { method: 'POST', token: ownerA, body: { companyId: siteA2 } });
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    const token2 = sw.body.data.token as string;
    expect(sw.body.data.company.id).toBe(siteA2);
    expect(sw.body.data.role.isOwner).toBe(true);
    expect((await api('/api/auth/me', { token: ownerA })).status).toBe(401);
    const me2 = await api('/api/auth/me', { token: token2 });
    expect(me2.status).toBe(200);
    expect(me2.body.data.company.id).toBe(siteA2);
    expect((await api('/api/catalog/products', { token: token2 })).status).toBe(200);
    for (const company of [companyA, siteA2]) {
      const log = await lastAudit(company, 'session.switched');
      expect(log.user_id).toBe(ownerAUserId);
      expect(log.new_values).toEqual({ fromCompanyId: companyA, toCompanyId: siteA2 });
    }
    const login = await api('/api/auth/login', { method: 'POST', body: { email: ownerAEmail, password: PASSWORD } });
    expect(login.body.data.company.id).toBe(siteA2);

    // Retour sur A (les autres tests utilisent le jeton de A)
    const back = await api('/api/auth/switch-establishment', { method: 'POST', token: token2, body: { companyId: companyA } });
    expect(back.status).toBe(200);
    ownerA = back.body.data.token;
  });

  it('refus si l’affectation cible est suspendue ou si l’établissement cible est désactivé', async () => {
    await adminPoolRef!.query(`UPDATE public.company_users SET suspended_at = NOW() WHERE company_id = $1 AND user_id = $2`, [siteA2, ownerAUserId]);
    expect((await api('/api/auth/switch-establishment', { method: 'POST', token: ownerA, body: { companyId: siteA2 } })).status).toBe(403);
    expect((await api('/api/auth/me', { token: ownerA })).body.data.establishments).toHaveLength(1);
    await adminPoolRef!.query(`UPDATE public.company_users SET suspended_at = NULL WHERE company_id = $1 AND user_id = $2`, [siteA2, ownerAUserId]);
    await adminPoolRef!.query(`UPDATE public.companies SET is_active = FALSE WHERE id = $1`, [siteA2]);
    expect((await api('/api/auth/switch-establishment', { method: 'POST', token: ownerA, body: { companyId: siteA2 } })).status).toBe(403);
    await adminPoolRef!.query(`UPDATE public.companies SET is_active = TRUE WHERE id = $1`, [siteA2]);
    // Le propriétaire courant de A, lui, n'a rien perdu
    expect((await api('/api/auth/me', { token: ownerA })).status).toBe(200);
  });
});

describe('JRN — journal alimenté par triggers', () => {
  it('changement de prix, création de compte, permissions d’un poste : auteur, source, session, IP en empreinte', async () => {
    const upd = await api(`/api/catalog/products/${productId}`, { method: 'PUT', token: ownerA, body: { sellingPrice: 1600 } });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    const price = await lastAudit(companyA, 'product.price_changed');
    expect(price.record_id).toBe(productId);
    expect(Number(price.old_values.selling_price)).toBe(1500);
    expect(Number(price.new_values.selling_price)).toBe(1600);
    expect(price.user_id).toBe(ownerAUserId);
    expect(price.source).toBe('app');
    expect(price.session_id).toBeTruthy();
    expect(price.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(price.user_agent_short).toBe('Etape2-Test/1.0');
    expect(price.organization_id).toBe(await orgOf(companyA));
    await api(`/api/catalog/products/${productId}`, { method: 'PUT', token: ownerA, body: { sellingPrice: 1500 } });

    const emp = await createEmployee(ownerA, { permissions: { 'pos:read': true } }, 'jrn');
    const created = await lastAudit(companyA, 'account.created');
    expect(created.record_id).toBe(emp.id);
    expect(created.user_id).toBe(ownerAUserId);
    expect(created.source).toBe('admin');

    const upd2 = await api(`/api/staff/${emp.id}`, { method: 'PUT', token: ownerA, body: { permissions: { 'pos:read': true, 'pos:write': true } } });
    expect(upd2.status).toBe(200);
    const perm = await lastAudit(companyA, 'role.permissions_changed');
    expect(perm.user_id).toBe(ownerAUserId);
    expect(perm.new_values.permissions).toEqual({ 'pos:read': true, 'pos:write': true });
  });

  it('annulation et remboursement d’une vente encaissée, puis clôture de caisse', async () => {
    const sale = await expressSale(ownerA);
    expect(sale.status).toBe(201);
    const saleId = await saleIdByInvoice(sale.body.data.receiptHeader.invoiceNumber);
    expect((await api(`/api/sales/${saleId}/cancel`, { method: 'POST', token: ownerA, body: { reason: 'Plat renvoyé' } })).status).toBe(200);
    expect((await lastAudit(companyA, 'sale.cancelled')).record_id).toBe(saleId);
    const refund = await lastAudit(companyA, 'sale.refunded');
    expect(refund.new_values.sale_id).toBe(saleId);
    expect(refund.user_id).toBe(ownerAUserId);

    expect((await lastAudit(companyA, 'cash.opened')).record_id).toBe(cashSessionId);
    const cur = await api('/api/cash/sessions/current', { token: ownerA });
    const expected = Number(cur.body.data?.metrics?.theoreticalCashInDrawer ?? 0);
    const close = await api(`/api/cash/sessions/${cashSessionId}/close`, { method: 'POST', token: ownerA, body: { actualAmount: expected } });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    const closed = await lastAudit(companyA, 'cash.closed');
    expect(closed.record_id).toBe(cashSessionId);
    expect(closed.user_id).toBe(ownerAUserId);
  });
});

describe('RLS — isolation des nouvelles tables sous restogest_app', () => {
  it('organisations, appartenances et postes : uniquement ceux de l’établissement courant ; aucune écriture', async () => {
    const [{ withTenantContext }, { verifySessionToken }] = await Promise.all([
      import('../src/db/tenant-context.js'),
      import('../src/auth/jwt.js'),
    ]);
    const authA = verifySessionToken(ownerA);
    const authB = verifySessionToken(ownerB);
    const orgA = await orgOf(companyA);
    const orgB = await orgOf(companyB);

    const seenA = await withTenantContext(authA, async (client) => ({
      orgs: (await client.query(`SELECT id FROM public.organizations`)).rows.map((r: any) => r.id),
      members: (await client.query(`SELECT DISTINCT organization_id FROM public.organization_members`)).rows.map((r: any) => r.organization_id),
      postes: (await client.query(`SELECT DISTINCT company_id FROM public.company_user_roles`)).rows.map((r: any) => r.company_id),
      current: (await client.query(`SELECT public.app_current_organization_id() AS o`)).rows[0].o,
    }));
    expect(seenA).toEqual({ orgs: [orgA], members: [orgA], postes: [companyA], current: orgA });

    const seenB = await withTenantContext(authB, async (client) => ({
      orgs: (await client.query(`SELECT id FROM public.organizations`)).rows.map((r: any) => r.id),
      postes: (await client.query(`SELECT COUNT(*)::INT AS n FROM public.company_user_roles WHERE company_id = $1`, [companyA])).rows[0].n,
    }));
    expect(seenB).toEqual({ orgs: [orgB], postes: 0 });

    const writes = [
      `INSERT INTO public.company_user_roles (company_id, user_id, role_id) SELECT company_id, user_id, role_id FROM public.company_users LIMIT 1`,
      `UPDATE public.organizations SET name = 'Piratée'`,
      `DELETE FROM public.organization_members`,
      `INSERT INTO public.organizations (name) VALUES ('Intrus')`,
    ];
    for (const sql of writes) {
      await expect(withTenantContext(authA, async (client) => client.query(sql)), sql).rejects.toThrow();
    }
    expect((await adminPoolRef!.query(`SELECT name FROM public.organizations WHERE id = $1`, [orgA])).rows[0].name).not.toBe('Piratée');

    // Sans contexte signé : rien de visible
    const client = await appPoolRef!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE restogest_app');
      const n = await client.query(
        `SELECT (SELECT COUNT(*) FROM public.organizations)::INT AS o, (SELECT COUNT(*) FROM public.organization_members)::INT AS m,
                (SELECT COUNT(*) FROM public.company_user_roles)::INT AS p`
      );
      expect(n.rows[0]).toEqual({ o: 0, m: 0, p: 0 });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});

describe('DEMO et Super-Admin', () => {
  it('la démo n’a aucun établissement à choisir et ne peut pas basculer', async () => {
    const demo = await api('/api/auth/demo', { method: 'POST' });
    expect([200, 201]).toContain(demo.status);
    const token = demo.body.data.token;
    const me = await api('/api/auth/me', { token });
    expect(me.status).toBe(200);
    expect(me.body.data.establishments).toEqual([]);
    expect((await api('/api/auth/switch-establishment', { method: 'POST', token, body: { companyId: companyA } })).status).toBe(403);
    expect(await orgOf('00000000-0000-4000-8000-000000000001')).toBeTruthy();
    expect((await api('/api/auth/demo/reset', { method: 'POST', token })).status).toBe(200);
  });

  it('les écrans Super-Admin autrefois en requêtes parallèles répondent (garde de séquence actif en test)', async () => {
    // Super-Admin lot 1 : session d'administration nominative (mot de passe + code), domaine d'administration.
    const admin = await adminTestSession(baseUrl, adminPoolRef!);
    // Lot 2 (suite), livraison 1 : les anciennes alertes sont retirées (l'Accueil les remplace).
    expect((await admin.api('/api/admin/alerts', {})).status).toBe(404);
    // Super-Admin lot 2 : fiche client (nombre de comptes seulement) et tableau de bord
    const detail = await admin.api(`/api/admin/clients/${companyA}`, {});
    expect(detail.status).toBe(200);
    expect(detail.body.data.team.activeAccounts).toBeGreaterThan(1);
    expect((await admin.api('/api/admin/dashboard', {})).status).toBe(200);
  });
});

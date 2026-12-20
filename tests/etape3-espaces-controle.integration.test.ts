import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';
import { isSensitiveAuditKey, redactAuditValue } from '../src/audit/redact.js';

/**
 * Étape 3, partie A — preuves par l'API (docs/chantier-espaces/ETAPE-3A-PLAN.md).
 *
 *  ESP   espaces, menu et page d'accueil calculés par le serveur pour chaque préréglage
 *  MDP   mot de passe provisoire (E2) et « Changer mon mot de passe »
 *  AFF   affectations à plusieurs établissements (propriétaire seul, même organisation)
 *  SES   sessions actives et « Déconnecter partout »
 *  HIST  historique /api/audit : portée (E4), filtres, pagination, export, masquage (E1)
 *  D3    plus d'écritures STAFF_* doublées : l'auteur réel vient des déclencheurs
 *  VUE   vue d'ensemble et finances (E7)
 *  AVG   comptage à l'aveugle : pas de montant théorique de caisse pour l'espace employé avant la clôture
 *  ABO   abonnement réservé au propriétaire (pastille, raccourci, message de lecture seule)
 *  COUT  ni PMP, ni coût d'achat, ni valorisation pour le gérant (API et écrans)
 *  LS    lecture seule sur les 3 espaces (E5)
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;

let ownerA = '';
let ownerAUserId = '';
let companyA = '';
let siteA2 = '';
let ownerB = '';
let companyB = '';
let productId = '';
let manager: { id: string; token: string; email: string };
const PASSWORD = 'MotDePasseEtape3!2026';

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any; headers: Headers; text: string }> {
  const headers: Record<string, string> = { 'User-Agent': 'Etape3-Test/1.0' };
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
  return { status: res.status, body, headers: res.headers, text };
}
const api = withFirstLogin(apiRaw);

let seq = 0;
async function createStaff(ownerToken: string, rolePreset: string, label: string) {
  seq += 1;
  await adminPoolRef!.query(`UPDATE public.company_subscriptions SET custom_max_users = 500`);
  const email = `etape3.${label}.${Date.now()}.${seq}@teranga.sn`;
  const created = await api('/api/staff', {
    method: 'POST',
    token: ownerToken,
    body: { fullName: `Employé ${label}`, email, password: PASSWORD, rolePreset },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return { id: created.body.data.id as string, email };
}

async function createEmployee(ownerToken: string, rolePreset: string, label: string) {
  const s = await createStaff(ownerToken, rolePreset, label);
  const login = await api('/api/auth/login', { method: 'POST', body: { email: s.email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return { ...s, token: login.body.data.token as string };
}

async function register(label: string) {
  const email = `etape3_${label}_${Date.now()}@teranga.sn`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: `Restaurant Étape3 ${label}`,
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

async function orgOf(company: string): Promise<string> {
  return (await adminPoolRef!.query(`SELECT organization_id FROM public.companies WHERE id = $1`, [company])).rows[0]
    .organization_id;
}

async function expressSale(token: string) {
  return api('/api/sales/express', {
    method: 'POST',
    token,
    body: { items: [{ productId, quantity: 2 }], paymentMethod: 'cash', amount: 5000, tenderedAmount: 5000 },
  });
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-etape3-'));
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
  companyA = a.companyId;
  const b = await register('B');
  ownerB = b.token;
  companyB = b.companyId;
  ownerAUserId = (await api('/api/auth/me', { token: ownerA })).body.data.user.id;

  // Deuxième établissement de l'organisation A, créé par le propriétaire (abonnement et rattachement compris)
  // Formule Entreprise active (seule formule multi-établissements)
  await adminPoolRef!.query(
    `UPDATE public.company_subscriptions
     SET status = 'active', plan_code = 'ENTREPRISE',
         plan_id = (SELECT id FROM public.subscription_plans WHERE code = 'ENTREPRISE'),
         current_period_end = NOW() + INTERVAL '30 days'
     WHERE company_id = $1`,
    [companyA]
  );
  const est = await api('/api/auth/establishments', { method: 'POST', token: ownerA, body: { companyName: 'Site A2 Étape3' } });
  expect(est.status, JSON.stringify(est.body)).toBe(201);
  siteA2 = est.body.data.id || est.body.data.companyId || est.body.data.company?.id;
  expect(siteA2).toBeTruthy();
  // Parcours réel : le propriétaire accepte les CGU dans le nouvel établissement, puis revient sur A.
  const toA2 = await api('/api/auth/switch-establishment', { method: 'POST', token: ownerA, body: { companyId: siteA2 } });
  expect(toA2.status, JSON.stringify(toA2.body)).toBe(200);
  const tokenA2 = toA2.body.data.token as string;
  const termsStatus = (await api('/api/auth/me', { token: tokenA2 })).body.data.termsStatus;
  const terms = await api('/api/auth/accept-terms', {
    method: 'POST',
    token: tokenA2,
    body: { acceptTerms: true, cguVersion: termsStatus.currentRequiredCguVersion, cgvVersion: termsStatus.currentRequiredCgvVersion },
  });
  expect(terms.status, JSON.stringify(terms.body)).toBe(201);
  const backToA = await api('/api/auth/switch-establishment', { method: 'POST', token: tokenA2, body: { companyId: companyA } });
  expect(backToA.status).toBe(200);
  ownerA = backToA.body.data.token;

  expect((await api('/api/cash/sessions/open', { method: 'POST', token: ownerA, body: { openingAmount: 5000 } })).status).toBe(201);
  const prod = await api('/api/catalog/products', {
    method: 'POST',
    token: ownerA,
    body: { name: 'Yassa Étape3', productType: 'finished_good', unit: 'portion', sellingPrice: 1500, costPrice: 700, inventoryTracking: 'none' },
  });
  expect(prod.status).toBe(201);
  productId = prod.body.data.id;
  expect((await expressSale(ownerA)).status).toBe(201);

  manager = await createEmployee(ownerA, 'manager', 'gerant');
}, 120_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('ESP — espaces calculés par le serveur', () => {
  it('propriétaire : espace owner, accueil « vue d’ensemble », menu complet', async () => {
    const me = (await api('/api/auth/me', { token: ownerA })).body.data;
    expect(me.space).toBe('owner');
    expect(me.homeRoute).toBe('overview');
    expect(me.nav).toEqual(expect.arrayContaining(['overview', 'finance', 'audit', 'staff', 'account']));
  });

  it('chaque préréglage : espace, accueil autorisé, jamais la vue d’ensemble', async () => {
    const expectedHome: Record<string, string> = { cashier: 'pos', waiter: 'tables', kitchen: 'qr-orders', stock_manager: 'inventory' };
    for (const preset of ['manager', 'cashier', 'waiter', 'kitchen', 'stock_manager', 'accountant', 'floor_manager']) {
      const emp = preset === 'manager' ? manager : await createEmployee(ownerA, preset, `esp-${preset}`);
      const me = (await api('/api/auth/me', { token: emp.token })).body.data;
      expect(['manager', 'staff']).toContain(me.space);
      expect(me.nav).not.toContain('overview');
      expect(me.nav).toContain(me.homeRoute);
      expect(me.nav).toContain('account');
      expect(me.primaryRoleCode).toBe(preset);
      if (expectedHome[preset]) expect(me.homeRoute, preset).toBe(expectedHome[preset]);
      if (me.space === 'manager') expect(me.homeRoute).toBe('dashboard');
    }
  });

  it('un employé ne peut pas ouvrir la vue d’ensemble ni les finances par l’API', async () => {
    const cashier = await createEmployee(ownerA, 'cashier', 'esp-api');
    expect((await api('/api/overview', { token: cashier.token })).status).toBe(403);
    expect((await api('/api/overview/finance', { token: cashier.token })).status).toBe(403);
    expect((await api('/api/audit', { token: cashier.token })).status).toBe(403);
  });
});

describe('MDP — mot de passe provisoire et changement', () => {
  it('compte créé : changement obligatoire avant toute autre action, puis accès normal', async () => {
    const s = await createStaff(ownerA, 'cashier', 'mdp');
    const login = await apiRaw('/api/auth/login', { method: 'POST', body: { email: s.email, password: PASSWORD } });
    expect(login.status).toBe(200);
    expect(login.body.data.mustChangePassword).toBe(true);
    const token = login.body.data.token;

    const blocked = await apiRaw('/api/sales?limit=5', { token });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const me = await apiRaw('/api/auth/me', { token });
    expect(me.status).toBe(200);
    expect(me.body.data.mustChangePassword).toBe(true);

    const wrong = await apiRaw('/api/auth/change-password', {
      method: 'POST',
      token,
      body: { currentPassword: 'mauvais-mot-de-passe', newPassword: 'NouveauMotDePasse!1', confirmPassword: 'NouveauMotDePasse!1' },
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.fields.map((f: any) => f.field)).toContain('currentPassword');

    const mismatch = await apiRaw('/api/auth/change-password', {
      method: 'POST',
      token,
      body: { currentPassword: PASSWORD, newPassword: 'NouveauMotDePasse!1', confirmPassword: 'Autre!1234567' },
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.fields.map((f: any) => f.field)).toContain('confirmPassword');

    const same = await apiRaw('/api/auth/change-password', {
      method: 'POST',
      token,
      body: { currentPassword: PASSWORD, newPassword: PASSWORD, confirmPassword: PASSWORD },
    });
    expect(same.status).toBe(400);

    const short = await apiRaw('/api/auth/change-password', {
      method: 'POST',
      token,
      body: { currentPassword: PASSWORD, newPassword: 'court', confirmPassword: 'court' },
    });
    expect(short.status).toBe(400);

    // Une autre session du même compte est fermée par le changement ; la session courante reste.
    const other = (await apiRaw('/api/auth/login', { method: 'POST', body: { email: s.email, password: PASSWORD } })).body.data.token;
    const ok = await apiRaw('/api/auth/change-password', {
      method: 'POST',
      token,
      body: { currentPassword: PASSWORD, newPassword: 'NouveauMotDePasse!1', confirmPassword: 'NouveauMotDePasse!1' },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await apiRaw('/api/sales?limit=5', { token })).status).toBe(200);
    expect((await apiRaw('/api/auth/me', { token: other })).status).toBe(401);

    const log = (
      await adminPoolRef!.query(
        `SELECT * FROM public.audit_logs WHERE company_id = $1 AND action = 'auth.password_changed' AND record_id = $2`,
        [companyA, s.id]
      )
    ).rows[0];
    expect(log.user_id).toBe(s.id);
    expect(log.new_values).toEqual({ wasTemporary: true });
    expect(JSON.stringify(log)).not.toMatch(/NouveauMotDePasse|argon2/);
  });

  it('un compte créé par l’inscription n’a pas de mot de passe provisoire', async () => {
    const r = await register('C');
    const login = await apiRaw('/api/auth/login', { method: 'POST', body: { email: r.email, password: PASSWORD } });
    expect(login.body.data.mustChangePassword).toBe(false);
  });
});

describe('AFF — affectations à plusieurs établissements', () => {
  it('le propriétaire affecte un employé à un autre établissement de l’organisation, puis retire l’affectation', async () => {
    const waiter = await createEmployee(ownerA, 'waiter', 'aff');
    const add = await api(`/api/staff/${waiter.id}/assignments`, {
      method: 'POST',
      token: ownerA,
      body: { companyId: siteA2, rolePresets: ['waiter', 'cashier'], primaryRolePreset: 'cashier' },
    });
    expect(add.status, JSON.stringify(add.body)).toBe(201);

    const list = await api(`/api/staff/${waiter.id}/assignments`, { token: ownerA });
    const a2 = list.body.data.find((x: any) => x.companyId === siteA2);
    expect(a2.assigned).toBe(true);
    expect(a2.isActive).toBe(true);
    expect(a2.roleNames).toHaveLength(2);

    // Le poste est recréé dans l'établissement cible à partir du préréglage
    const roles = await adminPoolRef!.query(
      `SELECT r.company_id FROM public.company_user_roles cur JOIN public.roles r ON r.id = cur.role_id
       WHERE cur.company_id = $1 AND cur.user_id = $2`,
      [siteA2, waiter.id]
    );
    expect(roles.rows.every((r: any) => r.company_id === siteA2)).toBe(true);

    const sw = await api('/api/auth/switch-establishment', { method: 'POST', token: waiter.token, body: { companyId: siteA2 } });
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    const token2 = sw.body.data.token;
    expect((await api('/api/auth/me', { token: token2 })).body.data.primaryRoleCode).toBe('cashier');

    const del = await api(`/api/staff/${waiter.id}/assignments/${siteA2}`, { method: 'DELETE', token: ownerA });
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    // Session ouverte sur A2 refusée, ligne conservée (désactivation, jamais suppression)
    expect((await api('/api/auth/me', { token: token2 })).status).toBe(401);
    const row = await adminPoolRef!.query(`SELECT is_active FROM public.company_users WHERE company_id = $1 AND user_id = $2`, [siteA2, waiter.id]);
    expect(row.rows[0].is_active).toBe(false);
    const log = (
      await adminPoolRef!.query(
        `SELECT * FROM public.audit_logs WHERE company_id = $1 AND action = 'account.suspended' AND record_id = $2`,
        [siteA2, waiter.id]
      )
    ).rows[0];
    expect(log.user_id).toBe(ownerAUserId);
  });

  it('escalades refusées : gérant, autre organisation, poste propriétaire, établissement actif, soi-même', async () => {
    const cook = await createEmployee(ownerA, 'kitchen', 'aff-esc');
    const body = { companyId: siteA2, rolePresets: ['kitchen'] };
    expect((await api(`/api/staff/${cook.id}/assignments`, { method: 'POST', token: manager.token, body })).status).toBe(403);
    expect((await api(`/api/staff/${cook.id}/assignments`, { method: 'POST', token: ownerA, body: { ...body, companyId: companyB } })).status).toBe(403);
    expect((await api(`/api/staff/${cook.id}/assignments`, { method: 'POST', token: ownerA, body: { ...body, rolePresets: ['owner'] } })).status).toBe(403);
    expect((await api(`/api/staff/${cook.id}/assignments`, { method: 'POST', token: ownerA, body: { ...body, rolePresets: ['inconnu'] } })).status).toBe(400);
    expect((await api(`/api/staff/${cook.id}/assignments`, { method: 'POST', token: ownerA, body: { ...body, companyId: companyA } })).status).toBe(400);
    expect((await api(`/api/staff/${ownerAUserId}/assignments`, { method: 'POST', token: ownerA, body })).status).toBe(400);
    // Le propriétaire B ne peut pas viser un employé de A
    expect((await api(`/api/staff/${cook.id}/assignments`, { method: 'POST', token: ownerB, body })).status).toBe(404);
  });
});

describe('SES — sessions et « Déconnecter partout »', () => {
  it('liste, déconnexion de toutes les sessions, journal ; le gérant ne touche pas au propriétaire', async () => {
    const cashier = await createEmployee(ownerA, 'cashier', 'ses');
    const list = await api(`/api/staff/${cashier.id}/sessions`, { token: ownerA });
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThan(0);
    expect(JSON.stringify(list.body)).not.toMatch(/token/i);

    const revoke = await api(`/api/staff/${cashier.id}/sessions/revoke`, { method: 'POST', token: manager.token, body: {} });
    expect(revoke.status, JSON.stringify(revoke.body)).toBe(200);
    expect(revoke.body.data.revoked).toBeGreaterThan(0);
    expect((await api('/api/auth/me', { token: cashier.token })).status).toBe(401);
    const log = (
      await adminPoolRef!.query(
        `SELECT * FROM public.audit_logs WHERE company_id = $1 AND action = 'sessions.revoked_all' AND record_id = $2`,
        [companyA, cashier.id]
      )
    ).rows[0];
    expect(log.user_id).toBe(manager.id);

    const onOwner = await api(`/api/staff/${ownerAUserId}/sessions/revoke`, { method: 'POST', token: manager.token, body: {} });
    expect(onOwner.status).toBe(403);
    expect((await api('/api/auth/me', { token: ownerA })).status).toBe(200);
    // Autre établissement : introuvable
    expect((await api(`/api/staff/${cashier.id}/sessions`, { token: ownerB })).status).toBe(404);
  });

  it('sur son propre compte, la session courante est conservée', async () => {
    const extra = (await api('/api/auth/login', { method: 'POST', body: { email: manager.email, password: PASSWORD } })).body.data.token;
    const r = await api(`/api/staff/${manager.id}/sessions/revoke`, { method: 'POST', token: manager.token, body: {} });
    expect(r.status).toBe(200);
    expect((await api('/api/auth/me', { token: manager.token })).status).toBe(200);
    expect((await api('/api/auth/me', { token: extra })).status).toBe(401);
  });
});

describe('D3 — auteur réel par les déclencheurs, plus d’écriture STAFF_* doublée', () => {
  it('création et suspension : account.created / account.suspended attribués au propriétaire', async () => {
    const s = await createStaff(ownerA, 'waiter', 'd3');
    const susp = await api(`/api/staff/${s.id}/status`, { method: 'POST', token: ownerA, body: { isActive: false, reason: 'Retards répétés' } });
    expect(susp.status, JSON.stringify(susp.body)).toBe(200);
    const rows = (
      await adminPoolRef!.query(`SELECT action, user_id, new_values FROM public.audit_logs WHERE company_id = $1 AND record_id = $2`, [companyA, s.id])
    ).rows;
    const created = rows.find((r: any) => r.action === 'account.created');
    const suspended = rows.find((r: any) => r.action === 'account.suspended');
    expect(created?.user_id).toBe(ownerAUserId);
    expect(suspended?.user_id).toBe(ownerAUserId);
    expect(suspended?.new_values?.reason).toBe('Retards répétés');
    expect(rows.some((r: any) => /^STAFF_MEMBER_(CREATED|REATTACHED|SUSPENDED|ACTIVATED)$/.test(r.action))).toBe(false);
  });
});

describe('HIST — historique des actions', () => {
  it('propriétaire : ses propres actions, établissements de l’organisation, pas d’autre organisation', async () => {
    const r = await api('/api/audit?technical=1', { token: ownerA });
    expect(r.status).toBe(200);
    expect(r.body.scope.organizationWide).toBe(true);
    expect(r.body.scope.establishments.map((e: any) => e.id).sort()).toEqual([companyA, siteA2].sort());
    expect(r.body.data.some((x: any) => x.actorId === ownerAUserId)).toBe(true);
    expect(r.body.data.every((x: any) => [companyA, siteA2].includes(x.companyId))).toBe(true);
    expect((await api(`/api/audit?companyId=${companyB}`, { token: ownerA })).status).toBe(403);
    expect((await api(`/api/audit?companyId=${companyA}`, { token: ownerB })).status).toBe(403);
  });

  it('gérant (E4) : sans actions du propriétaire, sans finances ni abonnement', async () => {
    const r = await api('/api/audit?technical=1', { token: manager.token });
    expect(r.status).toBe(200);
    expect(r.body.scope.organizationWide).toBe(false);
    expect(r.body.data.length).toBeGreaterThan(0);
    for (const x of r.body.data) {
      expect(x.actorId).not.toBe(ownerAUserId);
      expect(['payments', 'refunds', 'expenses']).not.toContain(x.module);
      expect(x.companyId).toBe(companyA);
      for (const d of [x.before, x.after]) {
        if (d) for (const k of Object.keys(d)) expect(k).not.toMatch(/price|amount|total/i);
      }
    }
    expect(r.body.scope.groups.map((g: any) => g.key)).not.toContain('abonnement');
    expect((await api('/api/audit?group=abonnement', { token: manager.token })).status).toBe(403);
    expect((await api(`/api/audit?companyId=${siteA2}`, { token: manager.token })).status).toBe(403);
  });

  it('filtres, pagination par curseur sans doublon, aucune donnée sensible', async () => {
    const team = await api('/api/audit?group=equipe', { token: ownerA });
    expect(team.status).toBe(200);
    expect(team.body.data.length).toBeGreaterThan(0);
    expect(team.body.data.every((x: any) => !['sales', 'payments'].includes(x.module))).toBe(true);

    const byPerson = await api(`/api/audit?userId=${manager.id}`, { token: ownerA });
    expect(byPerson.body.data.every((x: any) => x.actorId === manager.id)).toBe(true);

    expect((await api('/api/audit?from=2020-01-01&to=2020-01-02', { token: ownerA })).body.data).toHaveLength(0);
    expect((await api('/api/audit?from=pas-une-date', { token: ownerA })).status).toBe(400);
    expect((await api('/api/audit?cursor=xyz', { token: ownerA })).status).toBe(400);

    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: any = await api(`/api/audit?technical=1${cursor ? `&cursor=${cursor}` : ''}`, { token: ownerA });
      expect(page.status).toBe(200);
      expect(page.body.data.length).toBeLessThanOrEqual(50);
      for (const x of page.body.data) {
        expect(seen.has(x.id)).toBe(false);
        seen.add(x.id);
      }
      cursor = page.body.nextCursor;
      pages += 1;
    } while (cursor && pages < 20);
    expect(pages).toBeGreaterThan(1);
    const total = (await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.audit_logs WHERE company_id = ANY($1::UUID[])`, [[companyA, siteA2]])).rows[0].n;
    expect(seen.size).toBe(total);

    const all = await api('/api/audit?technical=1', { token: ownerA });
    const text = JSON.stringify(all.body);
    expect(text).not.toMatch(/pin_hash|password_hash|token_hash|ip_hash|argon2|"email"/i);
  });

  it('export CSV (BOM, « ; ») et Excel, mêmes filtres, sans e-mail', async () => {
    const raw = await fetch(`${baseUrl}/api/audit?format=csv`, { headers: { Authorization: `Bearer ${ownerA}` } });
    expect(raw.status).toBe(200);
    expect(raw.headers.get('content-type')).toMatch(/text\/csv/);
    const bytes = Buffer.from(await raw.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // BOM UTF-8 (Excel)
    const csvText = bytes.subarray(3).toString('utf8');
    expect(csvText.split('\r\n')[0]).toBe('Date (UTC);Établissement;Auteur;Action;Module;Référence;Source');
    expect(csvText.split('\r\n').length).toBeGreaterThan(2);
    expect(csvText).not.toMatch(/@teranga\.sn/);

    const xlsx = await fetch(`${baseUrl}/api/audit?format=xlsx`, { headers: { Authorization: `Bearer ${ownerA}` } });
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers.get('content-type')).toMatch(/spreadsheetml/);
    const buf = Buffer.from(await xlsx.arrayBuffer());
    expect(buf.subarray(0, 2).toString()).toBe('PK');

    const mgrCsv = await api('/api/audit?format=csv&technical=1', { token: manager.token });
    expect(mgrCsv.text).not.toMatch(/Propriétaire A/);
  });

  it('masquage E1 : règle commune à l’écriture et à la lecture', () => {
    for (const k of ['pin_hash', 'password_hash', 'proofHash', 'qr_token', 'tracking_token', 'gateway_response', 'api_key', 'hmac_secret', 'newPassword']) {
      expect(isSensitiveAuditKey(k), k).toBe(true);
    }
    for (const k of ['status', 'reason', 'unit_price', 'role_name', 'is_active']) expect(isSensitiveAuditKey(k), k).toBe(false);
    expect(redactAuditValue({ a: 1, pin_hash: 'x', nested: [{ token: 't', b: 2 }] })).toEqual({ a: 1, nested: [{ b: 2 }] });
  });
});

describe('VUE — vue d’ensemble et finances (E7)', () => {
  it('propriétaire : ses établissements seulement, agrégats calculés par le serveur', async () => {
    const r = await api('/api/overview', { token: ownerA });
    expect(r.status).toBe(200);
    const ids = r.body.data.establishments.map((e: any) => e.companyId).sort();
    expect(ids).toEqual([companyA, siteA2].sort());
    const a = r.body.data.establishments.find((e: any) => e.companyId === companyA);
    expect(a.todayRevenue).toBeGreaterThanOrEqual(3000);
    expect(a.todayTickets).toBeGreaterThanOrEqual(1);
    expect(r.body.data.totalsByCurrency.XOF.todayRevenue).toBeGreaterThanOrEqual(3000);

    const rb = await api('/api/overview', { token: ownerB });
    expect(rb.body.data.establishments.map((e: any) => e.companyId)).toEqual([companyB]);
    expect((await api('/api/overview', { token: manager.token })).status).toBe(403);
  });

  it('finances : finance:read ; périmètre vérifié ; période valide', async () => {
    const f = await api('/api/overview/finance', { token: ownerA });
    expect(f.status).toBe(200);
    expect(f.body.data.establishments[0].revenue).toBeGreaterThanOrEqual(3000);
    expect((await api('/api/overview/finance?companyId=all', { token: ownerA })).body.data.establishments).toHaveLength(2);
    expect((await api(`/api/overview/finance?companyId=${companyB}`, { token: ownerA })).status).toBe(403);
    expect((await api('/api/overview/finance?from=2026-12-10&to=2026-12-01', { token: ownerA })).status).toBe(400);
    expect((await api('/api/overview/finance', { token: manager.token })).status).toBe(403);
  });
});

describe('AVG — comptage à l’aveugle : aucun montant théorique de caisse pour l’espace employé avant la clôture', () => {
  it('session ouverte : solde théorique masqué pour TOUS (caissier, gérant, propriétaire) ; Z complet après clôture', async () => {
    const cashier = await createEmployee(ownerA, 'cashier', 'aveugle');
    expect((await api('/api/auth/me', { token: cashier.token })).body.data.space).toBe('staff');

    const own = (await api('/api/cash/sessions/current', { token: ownerA })).body.data;
    expect(own.status).toBe('open');
    // Propriétaire et gérant : aucun solde théorique avant clôture (sinon le lien WhatsApp / e-mail / export Z le divulgue)
    expect(own.metrics.theoreticalCashInDrawer).toBeNull();
    expect(own.metrics.pendingCashInDrawer).toBeNull();
    expect(own.zReport.expectedCashInDrawer).toBeNull();
    expect(own.expected_closing_amount).toBeNull();
    expect(own.expectedHidden).toBe(true);
    expect(own.blindCount).toBeUndefined();
    const mgr = (await api('/api/cash/sessions/current', { token: manager.token })).body.data;
    expect(mgr.metrics.theoreticalCashInDrawer).toBeNull();
    expect(mgr.zReport.expectedCashInDrawer).toBeNull();
    // Lot C : le gérant voit exactement ce que voit le caissier (espèces, total encaissé, ventes masqués).
    expect(mgr.blindCount).toBe(true);
    expect(mgr.zReport.totalCollected).toBeNull();
    expect(mgr.zReport.paymentBreakdown.especes).toBeNull();
    const ownDetail = (await api(`/api/cash/sessions/${own.id}`, { token: ownerA })).body.data;
    expect(ownDetail.zReport.expectedCashInDrawer).toBeNull();
    expect(ownDetail.metrics.theoreticalCashInDrawer).toBeNull();

    const cur = await api('/api/cash/sessions/current', { token: cashier.token });
    expect(cur.status).toBe(200);
    const c = cur.body.data;
    expect(c.blindCount).toBe(true);
    expect(c.metrics.theoreticalCashInDrawer).toBeNull();
    expect(c.metrics.pendingCashInDrawer).toBeNull();
    expect(c.metrics.cashIn).toBeNull();
    expect(c.zReport.expectedCashInDrawer).toBeNull();
    expect(c.zReport.totalCollected).toBeNull();
    expect(c.zReport.paymentBreakdown.especes).toBeNull();
    // Ventes de la session masquées aussi : avec la ventilation hors espèces, elles redonneraient le solde attendu
    expect(c.zReport.netSales).toBeNull();
    expect(c.zReport.grossSales).toBeNull();
    expect(own.zReport.netSales).toBeGreaterThan(0);
    expect(c.expected_closing_amount).toBeNull();
    // Les autres informations du Z en cours restent disponibles (tickets, ventilation hors espèces)
    expect(c.zReport.ticketsCount).toBeGreaterThanOrEqual(1);

    const detail = (await api(`/api/cash/sessions/${own.id}`, { token: cashier.token })).body.data;
    expect(detail.zReport.expectedCashInDrawer).toBeNull();
    expect(detail.metrics.theoreticalCashInDrawer).toBeNull();
    const list = (await api('/api/cash/sessions?status=open', { token: cashier.token })).body.data;
    const openRow = list.find((s: any) => s.id === own.id);
    expect(openRow.total_collected).toBeNull();
    expect((await api('/api/cash/sessions?status=open', { token: ownerA })).body.data.find((s: any) => s.id === own.id).total_collected).not.toBeNull();

    // Clôture par le caissier : le rapport Z définitif révèle le solde théorique et l'écart
    const close = await api(`/api/cash/sessions/${own.id}/close`, { method: 'POST', token: cashier.token, body: { actualAmount: 1000 } });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    const revealed = close.body.data.zReport.expectedCashInDrawer;
    expect(typeof revealed).toBe('number');
    expect(revealed).toBeGreaterThan(0);
    const closed = (await api(`/api/cash/sessions/${own.id}`, { token: cashier.token })).body.data;
    expect(closed.status).toBe('closed');
    expect(closed.zReport.expectedCashInDrawer).toBe(revealed);
    expect((await api(`/api/cash/sessions/${own.id}`, { token: ownerA })).body.data.zReport.expectedCashInDrawer).toBe(revealed);
    expect(closed.blindCount).toBeUndefined();

    // Caisse rouverte pour la suite des tests
    expect((await api('/api/cash/sessions/open', { method: 'POST', token: ownerA, body: { openingAmount: 5000 } })).status).toBe(201);
  });

  it('interface : l’en-tête de l’espace employé n’affiche jamais de montant de caisse', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/public/js/app.js'), 'utf8');
    // Lot C : la pastille affiche toujours « Caisse ouverte » ; seul le propriétaire, hors espace employé,
    // peut la toucher pour voir le montant (route réservée, testée dans lot-c-etape1.integration.test.ts).
    expect(src).toMatch(/cashPill\.textContent = 'Caisse ouverte';/);
    expect(src).toMatch(/state\.role\?\.isOwner === true && state\.space !== 'staff'/);
    expect(src).not.toMatch(/`Caisse : \$\{fmtMoney\(/);
    // Rapport Z en cours : les montants masqués par le serveur s'affichent « Masqué avant clôture »
    expect(src).toMatch(/Solde théorique tiroir : \$\{fmtBlind\(z\.expectedCashInDrawer, cur\)\}/);
    expect(src).not.toMatch(/fmtMoney\(z\.expectedCashInDrawer/);
  });

  it('rapport Z : un montant déduit nul s’écrit « 0 », jamais « -0 »', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/public/js/app.js'), 'utf8');
    expect(src).toMatch(/Remises accordées : \$\{fmtDeduction\(z\.totalDiscounts, cur\)\}/);
    expect(src).toMatch(/Dépenses sorties caisse : \$\{fmtDeduction\(z\.totalExpenses, cur\)\}/);
    expect(src).toMatch(/Remboursements espèces : \$\{fmtDeduction\(z\.cashRefunds, cur\)\}/);
    expect(src).not.toMatch(/-\$\{(esc\()?fmtMoney\(z\./);
  });
});

describe('ABO — l’abonnement ne concerne que le propriétaire', () => {
  it('gérant et employés : pas d’écran abonnement ; en lecture seule, seulement « contactez le propriétaire »', async () => {
    const cashier = await createEmployee(ownerA, 'cashier', 'abo');
    for (const token of [manager.token, cashier.token]) {
      const me = (await api('/api/auth/me', { token })).body.data;
      expect(me.nav).not.toContain('subscription');
      expect(me.role.permissions['subscription:manage']).not.toBe(true);
    }
    expect((await api('/api/auth/me', { token: ownerA })).body.data.nav).toContain('subscription');

    const src = fs.readFileSync(path.join(process.cwd(), 'src/public/js/app.js'), 'utf8');
    // Raccourci « Licence » du tableau de bord et pastille d'abonnement réservés au propriétaire
    expect(src).toMatch(/\$\{can\('subscription:manage'\) \? `<button class="btn btn-outline" data-jump="subscription"/);
    expect(src).toMatch(/licPill\.classList\.toggle\('hidden', !can\('subscription:manage'\)\)/);
    expect(src).toMatch(/Contactez le propriétaire pour renouveler l’abonnement/);
  });
});

describe('COUT — le gérant ne reçoit ni PMP, ni coût d’achat, ni valorisation', () => {
  it('catalogue, stocks, alertes, recettes et achats : coûts à null pour le gérant, présents pour le propriétaire', async () => {
    const me = (await api('/api/auth/me', { token: manager.token })).body.data;
    expect(me.space).toBe('manager');
    expect(me.role.permissions['catalog:cost']).not.toBe(true);

    const raw = await api('/api/catalog/products', {
      method: 'POST',
      token: ownerA,
      body: { name: 'Riz brisé Coût', productType: 'raw_material', unit: 'kg', sellingPrice: 0, costPrice: 450, inventoryTracking: 'direct', minStockAlert: 100 },
    });
    expect(raw.status).toBe(201);
    const rawId = raw.body.data.id;
    expect(
      (await api('/api/inventory/adjustments', { method: 'POST', token: ownerA, body: { productId: rawId, movementType: 'adjustment', quantityDelta: 20, notes: 'Stock initial test' } })).status
    ).toBe(201);
    const sup = await api('/api/purchases/suppliers', { method: 'POST', token: ownerA, body: { name: 'Fournisseur Coût' } });
    const pur = await api('/api/purchases', { method: 'POST', token: ownerA, body: { supplierId: sup.body.data.id, reference: 'BC-COUT-1' } });
    expect(pur.status).toBe(201);
    expect((await api(`/api/purchases/${pur.body.data.id}/items`, { method: 'POST', token: ownerA, body: { productId: rawId, quantity: 5, unitCost: 460 } })).status).toBe(201);

    const asOwner = (await api('/api/catalog/products', { token: ownerA })).body.data.find((p: any) => p.id === rawId);
    expect(Number(asOwner.cost_price)).toBe(450);

    const prods = (await api('/api/catalog/products', { token: manager.token })).body.data;
    expect(prods.length).toBeGreaterThan(0);
    for (const p of prods) expect(p.cost_price).toBeNull();
    const one = (await api(`/api/catalog/products/${rawId}`, { token: manager.token }));
    if (one.status === 200) expect(one.body.data.cost_price).toBeNull();

    const levels = (await api('/api/inventory/levels', { token: manager.token })).body.data;
    const lv = levels.find((l: any) => l.product_id === rawId);
    expect(lv).toBeTruthy();
    expect(lv.pmp).toBeNull();
    expect(lv.stock_valuation).toBeNull();
    const ownLv = (await api('/api/inventory/levels', { token: ownerA })).body.data.find((l: any) => l.product_id === rawId);
    expect(Number(ownLv.stock_valuation)).toBe(9000);

    const alerts = (await api('/api/inventory/alerts', { token: manager.token })).body.data;
    for (const a of alerts) expect(a.pmp).toBeNull();
    expect(alerts.some((a: any) => a.product_id === rawId || a.id === rawId)).toBe(true);
    const summary = (await api('/api/inventory/summary', { token: manager.token })).body.data;
    expect(summary.total_inventory_valuation).toBeNull();
    expect(Number((await api('/api/inventory/summary', { token: ownerA })).body.data.total_inventory_valuation)).toBeGreaterThan(0);

    const recipes = (await api('/api/catalog/recipes', { token: manager.token })).body.data || [];
    for (const r of recipes) for (const ing of r.ingredients || []) expect(ing.costPrice ?? null).toBeNull();

    const purchase = (await api(`/api/purchases/${pur.body.data.id}`, { token: manager.token })).body.data;
    for (const it of purchase.items) expect(it.current_product_pmp).toBeNull();

    // Le gérant ne peut pas non plus modifier le coût : la valeur enregistrée est conservée
    const upd = await api(`/api/catalog/products/${rawId}`, {
      method: 'PUT',
      token: manager.token,
      body: { name: 'Riz brisé Coût', productType: 'raw_material', unit: 'kg', sellingPrice: 0, costPrice: 1, inventoryTracking: 'direct', minStockAlert: 100 },
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.data.cost_price).toBeNull();
    const after = (await api('/api/catalog/products', { token: ownerA })).body.data.find((p: any) => p.id === rawId);
    expect(Number(after.cost_price)).toBe(450);
  });

  it('coût à la création : refusé au gérant (message clair), colonne coût ignorée à l’import avec avertissement', async () => {
    const base = { productType: 'raw_material', unit: 'kg', sellingPrice: 0, inventoryTracking: 'direct', minStockAlert: 1 };
    const refused = await api('/api/catalog/products', { method: 'POST', token: manager.token, body: { ...base, name: 'Sucre Gérant', costPrice: 300 } });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('COST_NOT_ALLOWED');
    expect(refused.body.error.message).toMatch(/propriétaire ou par les réceptions d’achats/);
    const ok = await api('/api/catalog/products', { method: 'POST', token: manager.token, body: { ...base, name: 'Sucre Gérant' } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const ownerView = (await api('/api/catalog/products', { token: ownerA })).body.data.find((p: any) => p.id === ok.body.data.id);
    expect(Number(ownerView.cost_price)).toBe(0);
    // Le propriétaire fixe toujours le coût
    const own = await api('/api/catalog/products', { method: 'POST', token: ownerA, body: { ...base, name: 'Sel Propriétaire', costPrice: 250 } });
    expect(own.status).toBe(201);
    expect(Number(own.body.data.cost_price)).toBe(250);

    const csv = 'nom;categorie;type;prix;cout;unite;suivi\nFarine Import Gérant;Épicerie;matiere premiere;0;900;kg;direct\nLait Import Gérant;Épicerie;matiere premiere;0;pas-un-nombre;L;direct\n';
    const payload = { fileName: 'import-gerant.csv', contentBase64: Buffer.from(csv, 'utf8').toString('base64') };
    const prev = await api('/api/catalog/import/preview', { method: 'POST', token: manager.token, body: payload });
    expect(prev.status, JSON.stringify(prev.body)).toBe(200);
    expect(prev.body.data.costColumnIgnored).toBe(true);
    expect(prev.body.data.warnings.join(' ')).toMatch(/Colonne coût ignorée/);
    expect(prev.body.data.errorCount).toBe(0);
    for (const r of prev.body.data.rows) expect(r.costPrice).toBe(0);
    const ownerPrev = await api('/api/catalog/import/preview', { method: 'POST', token: ownerA, body: payload });
    expect(ownerPrev.body.data.costColumnIgnored).toBe(false);
    expect(ownerPrev.body.data.rows[0].costPrice).toBe(900);

    const commit = await api('/api/catalog/import/commit', { method: 'POST', token: manager.token, body: payload });
    expect(commit.status, JSON.stringify(commit.body)).toBe(201);
    expect(commit.body.data.costColumnIgnored).toBe(true);
    expect(commit.body.message).toMatch(/Colonne coût ignorée/);
    const imported = (await api('/api/catalog/products', { token: ownerA })).body.data.filter((p: any) => /Import Gérant/.test(p.name));
    expect(imported).toHaveLength(2);
    for (const p of imported) expect(Number(p.cost_price)).toBe(0);
  });

  it('interface : carte « Caisse & valeur du stock » (lot D, ex « Valorisation PMP »), colonnes PMP / valorisation et coût du formulaire réservés à catalog:cost', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/public/js/app.js'), 'utf8');
    expect(src).toMatch(/canSeeCosts\(\) \? 'Caisse &amp; valeur du stock' : 'Caisse'/);
    expect(src).toMatch(/canSeeCosts\(\) \? `Valeur du stock : /);
    expect(src).toMatch(/canSeeCosts\(\) \? '<th>PMP<\/th><th>Valorisation<\/th>' : ''/);
    expect(src).toMatch(/<th>Prix [Vv]ente<\/th>\$\{canSeeCosts\(\) \? '<th>PMP<\/th>' : ''\}/);
    expect(src).toMatch(/\$\{canSeeCosts\(\) \? `<div class="card kpi-card">\s*<div class="kpi-label">Valorisation totale/);
    // Lot C : le PMP n'est plus un champ de la fiche ; affiché en lecture seule avec catalog:cost,
    // « Corriger le PMP » réservé au propriétaire.
    expect(src).toMatch(/\$\{canSeeCosts\(\) && prod\.cost_price !== null && prod\.cost_price !== undefined \? `<div class="field">\s*<label>PMP \(coût moyen\)<\/label>/);
    expect(src).toMatch(/state\.role\?\.isOwner === true \? '<button type="button" class="btn btn-outline btn-sm" id="pe-cost-correct"/);
  });
});

describe('LS — lecture seule sur les 3 espaces (E5)', () => {
  it('écritures refusées avec le bon message ; suspension, déconnexion et mot de passe permis ; lecture conservée', async () => {
    const cashier = await createEmployee(ownerA, 'cashier', 'ls');
    const victim = await createEmployee(ownerA, 'waiter', 'ls-victime');
    await adminPoolRef!.query(
      `UPDATE public.company_subscriptions
       SET trial_ends_at = NOW() - INTERVAL '1 day', current_period_end = NOW() - INTERVAL '1 day'
       WHERE company_id = $1`,
      [companyA]
    );
    const product = { name: 'Bissap LS', productType: 'finished_good', unit: 'verre', sellingPrice: 500, costPrice: 100, inventoryTracking: 'none' };

    const own = await api('/api/catalog/products', { method: 'POST', token: ownerA, body: product });
    expect(own.status).toBe(403);
    expect(own.body.error.code).toBe('SUBSCRIPTION_EXPIRED_READ_ONLY');
    expect(own.body.error.ownerAction).toBe(true);

    const mgr = await api('/api/catalog/products', { method: 'POST', token: manager.token, body: product });
    expect(mgr.status).toBe(403);
    expect(mgr.body.error.message).toMatch(/Contactez le propriétaire/);

    const emp = await expressSale(cashier.token);
    expect(emp.status).toBe(403);
    expect(emp.body.error.message).toMatch(/Contactez le propriétaire/);

    // Lecture conservée dans les 3 espaces
    expect((await api('/api/overview', { token: ownerA })).status).toBe(200);
    expect((await api('/api/audit', { token: manager.token })).status).toBe(200);
    expect((await api('/api/sales?limit=5', { token: cashier.token })).status).toBe(200);

    // E5 : sécurité permise
    expect((await api(`/api/staff/${victim.id}/sessions/revoke`, { method: 'POST', token: manager.token, body: {} })).status).toBe(200);
    const susp = await api(`/api/staff/${victim.id}/status`, { method: 'POST', token: manager.token, body: { isActive: false, reason: 'Départ' } });
    expect(susp.status, JSON.stringify(susp.body)).toBe(200);
    // …mais pas la réactivation, qui est une écriture ordinaire
    expect((await api(`/api/staff/${victim.id}/status`, { method: 'POST', token: manager.token, body: { isActive: true } })).status).toBe(403);
    const pw = await api('/api/auth/change-password', {
      method: 'POST',
      token: cashier.token,
      body: { currentPassword: PASSWORD, newPassword: 'MotDePasseLS!2026', confirmPassword: 'MotDePasseLS!2026' },
    });
    expect(pw.status, JSON.stringify(pw.body)).toBe(200);
  });
});

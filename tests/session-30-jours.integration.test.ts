import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

/**
 * Connexion restaurant de 30 jours (décision du 19/12/2026), sur un compte Sénégal (FCFA) et un
 * compte Guinée (GNF), avec propriétaire, gérant et caissier :
 *
 *  DUREE      connexion (mot de passe ou PIN) : 30 jours, cookie et base
 *  PROLONGE   après un jour d'utilisation, la fin est repoussée à « maintenant + 30 jours »
 *  FIN        30 jours sans utilisation : reconnexion obligatoire
 *  COUPURE    déconnexion, mot de passe, employé suspendu / modifié / supprimé, compte désactivé,
 *             révocation (Super-Admin) : coupure immédiate, inchangée
 *  TOUS       « Déconnecter tous les appareils » : propriétaire seul, toutes les connexions de
 *             l'établissement fermées, l'autre pays intact, écrit dans l'historique
 *  DEMO       la démo partagée garde 24 heures
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
let jwtSecret = '';
const PASSWORD = 'MotDePasse30Jours!2026';
const DAY = 24 * 60 * 60 * 1000;
const DAYS_30_S = 30 * 24 * 60 * 60;

interface RawRes {
  status: number;
  body: any;
  text: string;
  cookies: Record<string, { value: string; maxAge: number | null; raw: string }>;
}

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any; cookie?: string; csrf?: string } = {}
): Promise<RawRes> {
  const headers: Record<string, string> = { 'User-Agent': 'Session30-Test/1.0' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.csrf) headers['X-CSRF-Token'] = opts.csrf;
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
  const cookies: RawRes['cookies'] = {};
  for (const raw of res.headers.getSetCookie()) {
    const [pair, ...attrs] = raw.split(';').map((s) => s.trim());
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq);
    const value = decodeURIComponent(pair.slice(eq + 1));
    const ma = attrs.find((a) => /^max-age=/i.test(a));
    cookies[name] = { value, maxAge: ma ? Number(ma.split('=')[1]) : null, raw };
  }
  return { status: res.status, body, text, cookies };
}
const api = withFirstLogin(apiRaw);

/** Appareil connecté par cookie (comme le navigateur) : cookie de session + jeton CSRF. */
interface Device {
  session: string;
  csrf: string;
  token: string;
}
function cookieOf(d: Device) {
  return `restogest_session=${d.session}; restogest_csrf=${d.csrf}`;
}
async function loginDevice(email: string): Promise<{ device: Device; res: RawRes }> {
  const res = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return {
    device: { session: res.cookies.restogest_session.value, csrf: res.cookies.restogest_csrf.value, token: res.body.data.token },
    res,
  };
}
async function onDevice(d: Device, urlPath: string, opts: { method?: string; body?: any } = {}) {
  return apiRaw(urlPath, { ...opts, cookie: cookieOf(d), csrf: d.csrf });
}
function hashOf(token: string) {
  const { jti } = jwt.decode(token) as { jti: string };
  return import('node:crypto').then((c) => c.createHash('sha256').update(jti).digest('hex'));
}
async function sessionRow(token: string) {
  const h = await hashOf(token);
  return (await adminPoolRef!.query(`SELECT id, expires_at, revoked_at FROM public.user_sessions WHERE token_hash = $1`, [h])).rows[0];
}
function expectAbout(dateLike: any, expectedMs: number, toleranceMs = 5 * 60 * 1000) {
  const t = new Date(dateLike).getTime();
  expect(Math.abs(t - expectedMs), `${new Date(t).toISOString()} ≠ ${new Date(expectedMs).toISOString()}`).toBeLessThan(toleranceMs);
}

interface Tenant {
  country: 'SN' | 'GN';
  ownerEmail: string;
  companyId: string;
  managerEmail: string;
  managerId: string;
  cashierEmail: string;
  cashierId: string;
  waiterId: string;
  owner: string;
}
const tenants: Record<'SN' | 'GN', Tenant> = {} as any;

let seq = 0;
async function createEmployee(ownerToken: string, rolePreset: string, label: string) {
  seq += 1;
  const email = `s30.${label}.${Date.now()}.${seq}@teranga.sn`;
  const created = await api('/api/staff', {
    method: 'POST',
    token: ownerToken,
    body: { fullName: `Employé ${label}`, email, password: PASSWORD, rolePreset },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  // Première connexion : le mot de passe provisoire est changé (relais withFirstLogin).
  const login = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return { email, id: (created.body.data.id || created.body.data.userId) as string };
}

async function setupTenant(country: 'SN' | 'GN'): Promise<Tenant> {
  const currency = country === 'SN' ? 'XOF' : 'GNF';
  const ownerEmail = `s30_${country}_${Date.now()}@teranga.sn`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: `Restaurant 30 jours ${country}`,
      businessType: 'restaurant',
      currency,
      countryCode: country,
      email: ownerEmail,
      password: PASSWORD,
      fullName: `Propriétaire ${country}`,
      acceptTerms: true,
    },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  // Inscription : connexion de 30 jours dès la création du compte.
  expect(reg.cookies.restogest_session.maxAge).toBe(DAYS_30_S);
  const owner = reg.body.data.token as string;
  await adminPoolRef!.query(`UPDATE public.company_subscriptions SET custom_max_users = 500`);
  const manager = await createEmployee(owner, 'manager', `gerant-${country}`);
  const cashier = await createEmployee(owner, 'cashier', `caissier-${country}`);
  const waiter = await createEmployee(owner, 'waiter', `serveur-${country}`);
  expect((await api(`/api/staff/${waiter.id}/pin`, { method: 'POST', token: owner, body: { pin: country === 'SN' ? '2468' : '1357' } })).status).toBe(200);
  return {
    country,
    ownerEmail,
    companyId: reg.body.data.companyId,
    managerEmail: manager.email,
    managerId: manager.id,
    cashierEmail: cashier.email,
    cashierId: cashier.id,
    waiterId: waiter.id,
    owner,
  };
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-s30-'));
    process.env.PGLITE_DATA_DIR = tempDataDir;
  }
  const [{ app }, { adminPool, appPool }, { applyMigrations }, { config }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
    import('../src/config/env.js'),
  ]);
  adminPoolRef = adminPool;
  appPoolRef = appPool;
  jwtSecret = config.jwt.secret;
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

describe.each(['SN', 'GN'] as const)('DUREE — connexion de 30 jours (%s)', (country) => {
  it('propriétaire, gérant, caissier : cookie, jeton et base à 30 jours', async () => {
    const t = tenants[country];
    for (const email of [t.ownerEmail, t.managerEmail, t.cashierEmail]) {
      const { device, res } = await loginDevice(email);
      expect(res.cookies.restogest_session.maxAge).toBe(DAYS_30_S);
      expect(res.cookies.restogest_csrf.maxAge).toBe(DAYS_30_S);
      const { exp, iat } = jwt.decode(device.token) as { exp: number; iat: number };
      expect(exp - iat).toBe(DAYS_30_S);
      expectAbout((await sessionRow(device.token)).expires_at, Date.now() + 30 * DAY);
      expect((await onDevice(device, '/api/auth/me')).status).toBe(200);
    }
  });

  it('PIN : même règle (30 jours), l’ancienne connexion du terminal est fermée', async () => {
    const t = tenants[country];
    const { device: terminal } = await loginDevice(t.cashierEmail);
    const sw = await onDevice(terminal, '/api/auth/pin-switch', {
      method: 'POST',
      body: { targetUserId: t.waiterId, pin: country === 'SN' ? '2468' : '1357' },
    });
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    expect(sw.cookies.restogest_session.maxAge).toBe(DAYS_30_S);
    const waiterDevice: Device = { session: sw.cookies.restogest_session.value, csrf: sw.cookies.restogest_csrf.value, token: sw.body.data.token };
    const { exp, iat } = jwt.decode(waiterDevice.token) as { exp: number; iat: number };
    expect(exp - iat).toBe(DAYS_30_S);
    expectAbout((await sessionRow(waiterDevice.token)).expires_at, Date.now() + 30 * DAY);
    expect((await onDevice(waiterDevice, '/api/auth/me')).status).toBe(200);
    expect((await onDevice(terminal, '/api/auth/me')).status).toBe(401);
  });
});

describe.each(['SN', 'GN'] as const)('PROLONGE / FIN — prolongation quotidienne et fin après 30 jours sans utilisation (%s)', (country) => {
  it('utilisée le jour même : rien ne change ; le lendemain : repoussée à maintenant + 30 jours', async () => {
    const t = tenants[country];
    for (const email of [t.ownerEmail, t.managerEmail, t.cashierEmail]) {
      const { device } = await loginDevice(email);
      const row = await sessionRow(device.token);
      // Même jour : aucune prolongation (pas de nouveau cookie).
      const same = await onDevice(device, '/api/auth/me');
      expect(same.status).toBe(200);
      expect(same.cookies.restogest_session).toBeUndefined();

      // Date simulée : un jour s'est écoulé depuis la connexion (fin dans 29 jours).
      await adminPoolRef!.query(`UPDATE public.user_sessions SET expires_at = NOW() + INTERVAL '29 days' - INTERVAL '1 hour' WHERE id = $1`, [row.id]);
      const next = await onDevice(device, '/api/auth/me');
      expect(next.status).toBe(200);
      expect(next.cookies.restogest_session?.maxAge).toBe(DAYS_30_S);
      expect(next.cookies.restogest_csrf?.maxAge).toBe(DAYS_30_S);
      // Le jeton CSRF garde sa valeur (les écrans déjà ouverts continuent de fonctionner).
      expect(next.cookies.restogest_csrf.value).toBe(device.csrf);
      expectAbout((await sessionRow(device.token)).expires_at, Date.now() + 30 * DAY);
      // Nouveau jeton : même connexion (même ligne), valable 30 jours à partir de maintenant.
      const renewed = next.cookies.restogest_session.value;
      expect((await sessionRow(renewed)).id).toBe(row.id);
      const { exp } = jwt.decode(renewed) as { exp: number };
      expectAbout(exp * 1000, Date.now() + 30 * DAY);
      const after: Device = { ...device, session: renewed };
      expect((await onDevice(after, '/api/auth/me')).status).toBe(200);
      // Une action (requête d'écriture avec le jeton CSRF) passe avec le cookie prolongé.
      const write = await onDevice(after, '/api/auth/accept-terms', { method: 'POST', body: {} });
      expect(write.status).not.toBe(401);
      expect(write.status).not.toBe(403);
    }
  });

  it('30 jours sans aucune utilisation : reconnexion obligatoire (base et jeton)', async () => {
    const t = tenants[country];
    for (const email of [t.ownerEmail, t.managerEmail, t.cashierEmail]) {
      const { device } = await loginDevice(email);
      const row = await sessionRow(device.token);
      // Date simulée : dernière utilisation il y a 30 jours et 1 minute.
      await adminPoolRef!.query(`UPDATE public.user_sessions SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [row.id]);
      const r = await onDevice(device, '/api/auth/me');
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('SESSION_EXPIRED');
      // L'échéance n'a pas été repoussée par cette tentative.
      expect(new Date((await sessionRow(device.token)).expires_at).getTime()).toBeLessThan(Date.now());
    }
    // Jeton dont la date de fin est passée (appareil resté éteint 30 jours) : refusé même si la base dit autre chose.
    const { device } = await loginDevice(t.cashierEmail);
    const payload = jwt.decode(device.token) as Record<string, unknown>;
    const { iat: _i, exp: _e, ...rest } = payload;
    const now = Math.floor(Date.now() / 1000);
    const old = jwt.sign({ ...rest, iat: now - DAYS_30_S - 60, exp: now - 60 }, jwtSecret, { algorithm: 'HS256' });
    expect((await apiRaw('/api/auth/me', { cookie: `restogest_session=${old}; restogest_csrf=${device.csrf}` })).status).toBe(401);
  });
});

describe.each(['SN', 'GN'] as const)('COUPURE — coupures immédiates inchangées (%s)', (country) => {
  it('déconnexion : cet appareil seulement', async () => {
    const t = tenants[country];
    const { device: a } = await loginDevice(t.cashierEmail);
    const { device: b } = await loginDevice(t.cashierEmail);
    expect((await onDevice(a, '/api/auth/logout', { method: 'POST' })).status).toBe(200);
    expect((await onDevice(a, '/api/auth/me')).status).toBe(401);
    expect((await onDevice(b, '/api/auth/me')).status).toBe(200);
  });

  it('changement de mot de passe : les autres appareils sont coupés', async () => {
    const t = tenants[country];
    const { device: a } = await loginDevice(t.managerEmail);
    const { device: b } = await loginDevice(t.managerEmail);
    const tmp = `${PASSWORD}#tmp`;
    expect((await onDevice(a, '/api/auth/change-password', { method: 'POST', body: { currentPassword: PASSWORD, newPassword: tmp, confirmPassword: tmp } })).status).toBe(200);
    expect((await onDevice(b, '/api/auth/me')).status).toBe(401);
    expect((await onDevice(a, '/api/auth/me')).status).toBe(200);
    expect((await onDevice(a, '/api/auth/change-password', { method: 'POST', body: { currentPassword: tmp, newPassword: PASSWORD, confirmPassword: PASSWORD } })).status).toBe(200);
  });

  it('employé suspendu, modifié, mot de passe réinitialisé, supprimé : effet immédiat', async () => {
    const t = tenants[country];
    // Suspension
    const s = await createEmployee(t.owner, 'cashier', `susp-${country}`);
    const { device: ds } = await loginDevice(s.email);
    expect((await api(`/api/staff/${s.id}/status`, { method: 'POST', token: t.owner, body: { isActive: false, reason: 'Test 30 jours' } })).status).toBe(200);
    expect((await onDevice(ds, '/api/auth/me')).status).toBe(401);

    // Modification du poste : droits appliqués à la requête suivante, sans attendre
    const m = await createEmployee(t.owner, 'cashier', `modif-${country}`);
    const { device: dm } = await loginDevice(m.email);
    expect((await onDevice(dm, '/api/cash/sessions/current')).status).toBe(200);
    expect((await api(`/api/staff/${m.id}`, { method: 'PUT', token: t.owner, body: { rolePreset: 'kitchen' } })).status).toBe(200);
    expect((await onDevice(dm, '/api/cash/sessions/current')).status).toBe(403);

    // Mot de passe réinitialisé par le propriétaire : appareil coupé
    const p = await createEmployee(t.owner, 'cashier', `reset-${country}`);
    const { device: dp } = await loginDevice(p.email);
    expect((await api(`/api/staff/${p.id}`, { method: 'PUT', token: t.owner, body: { password: `${PASSWORD}#neuf` } })).status).toBe(200);
    expect((await onDevice(dp, '/api/auth/me')).status).toBe(401);

    // Suppression
    const d = await createEmployee(t.owner, 'cashier', `suppr-${country}`);
    const { device: dd } = await loginDevice(d.email);
    expect((await api(`/api/staff/${d.id}`, { method: 'DELETE', token: t.owner })).status).toBe(200);
    expect((await onDevice(dd, '/api/auth/me')).status).toBe(401);
  });

  it('compte désactivé et connexion révoquée (Super-Admin) : coupure immédiate, même une connexion prolongée', async () => {
    const t = tenants[country];
    // Révocation d'une connexion prolongée (effet d'une révocation par le Super-Admin)
    const { device } = await loginDevice(t.managerEmail);
    const row = await sessionRow(device.token);
    await adminPoolRef!.query(`UPDATE public.user_sessions SET expires_at = NOW() + INTERVAL '28 days' WHERE id = $1`, [row.id]);
    const renewed = await onDevice(device, '/api/auth/me');
    expect(renewed.status).toBe(200);
    await adminPoolRef!.query(`UPDATE public.user_sessions SET revoked_at = NOW() WHERE id = $1`, [row.id]);
    const after: Device = { ...device, session: renewed.cookies.restogest_session.value };
    expect((await onDevice(after, '/api/auth/me')).status).toBe(401);
    // La révocation n'est jamais annulée par une prolongation.
    expect((await sessionRow(device.token)).revoked_at).not.toBeNull();

    // Compte (établissement) désactivé — testé sur un établissement jetable, pour garder les autres essais
    const email = `s30_desactive_${country}_${Date.now()}@teranga.sn`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: {
        companyName: `Jetable ${country}`,
        businessType: 'restaurant',
        currency: country === 'SN' ? 'XOF' : 'GNF',
        countryCode: country,
        email,
        password: PASSWORD,
        fullName: 'Jetable',
        acceptTerms: true,
      },
    });
    expect(reg.status).toBe(201);
    const { device: dj } = await loginDevice(email);
    await adminPoolRef!.query(`UPDATE public.companies SET is_active = false WHERE id = $1`, [reg.body.data.companyId]);
    expect((await onDevice(dj, '/api/auth/me')).status).toBe(401);
  });
});

describe.each(['SN', 'GN'] as const)('TOUS — « Déconnecter tous les appareils » (%s)', (country) => {
  it('gérant et caissier : refusé ; rien n’est fermé', async () => {
    const t = tenants[country];
    const { device: owner } = await loginDevice(t.ownerEmail);
    for (const email of [t.managerEmail, t.cashierEmail]) {
      const { device } = await loginDevice(email);
      const r = await onDevice(device, '/api/auth/logout-all', { method: 'POST' });
      expect(r.status).toBe(403);
      expect((await onDevice(device, '/api/auth/me')).status).toBe(200);
    }
    expect((await onDevice(owner, '/api/auth/me')).status).toBe(200);
  });

  it('propriétaire : tous les téléphones et caisses de l’établissement doivent se reconnecter, l’autre pays intact', async () => {
    const t = tenants[country];
    const other = tenants[country === 'SN' ? 'GN' : 'SN'];
    const { device: ownerPhone } = await loginDevice(t.ownerEmail);
    const { device: ownerCaisse } = await loginDevice(t.ownerEmail);
    const { device: manager } = await loginDevice(t.managerEmail);
    const { device: cashier } = await loginDevice(t.cashierEmail);
    const { device: otherOwner } = await loginDevice(other.ownerEmail);
    const { device: otherCashier } = await loginDevice(other.cashierEmail);

    const r = await onDevice(ownerPhone, '/api/auth/logout-all', { method: 'POST' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.revoked).toBeGreaterThanOrEqual(4);
    // Le cookie de l'appareil qui a cliqué est effacé.
    expect(r.cookies.restogest_session?.value ?? '').toBe('');

    for (const d of [ownerPhone, ownerCaisse, manager, cashier]) {
      expect((await onDevice(d, '/api/auth/me')).status).toBe(401);
    }
    const open = await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.user_sessions WHERE company_id = $1 AND revoked_at IS NULL`, [t.companyId]);
    expect(open.rows[0].n).toBe(0);
    for (const d of [otherOwner, otherCashier]) {
      expect((await onDevice(d, '/api/auth/me')).status).toBe(200);
    }

    // Écrit dans l'historique, avec le libellé lisible
    const audit = await adminPoolRef!.query(
      `SELECT new_values FROM public.audit_logs WHERE company_id = $1 AND action = 'auth.all_devices_logged_out' ORDER BY created_at DESC LIMIT 1`,
      [t.companyId]
    );
    expect(audit.rows.length).toBe(1);
    expect(Number(audit.rows[0].new_values.count)).toBe(r.body.data.revoked);

    // Chacun peut se reconnecter normalement
    const { device: back } = await loginDevice(t.ownerEmail);
    expect((await onDevice(back, '/api/auth/me')).status).toBe(200);
    const hist = await onDevice(back, '/api/audit?group=connexions');
    expect(hist.status).toBe(200);
    expect(hist.text).toContain('Tous les appareils déconnectés');
    t.owner = back.token;
  });
});

describe.each(['SN', 'GN'] as const)('TOUS-SITES — propriétaire de plusieurs restaurants : un seul clic pour tous (%s)', (country) => {
  it('les connexions des deux restaurants sont fermées, l’autre pays intact, historique dans chaque restaurant', async () => {
    const currency = country === 'SN' ? 'XOF' : 'GNF';
    const email = `s30_multi_${country}_${Date.now()}@teranga.sn`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: { companyName: `Multi ${country} A`, businessType: 'restaurant', currency, countryCode: country, email, password: PASSWORD, fullName: 'Multi', acceptTerms: true },
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    const siteA = reg.body.data.companyId as string;
    await adminPoolRef!.query(
      `UPDATE public.company_subscriptions
         SET status = 'active', plan_code = 'ENTREPRISE',
             plan_id = (SELECT id FROM public.subscription_plans WHERE code = 'ENTREPRISE'),
             current_period_end = NOW() + INTERVAL '30 days', custom_max_users = 500
       WHERE company_id = $1`,
      [siteA]
    );
    let ownerA = reg.body.data.token as string;
    const est = await api('/api/auth/establishments', { method: 'POST', token: ownerA, body: { companyName: `Multi ${country} B` } });
    expect(est.status, JSON.stringify(est.body)).toBe(201);
    const siteB = (est.body.data.id || est.body.data.companyId || est.body.data.company?.id) as string;
    // Le propriétaire passe sur B (CGU acceptées), y crée un caissier, puis revient sur A.
    const toB = await api('/api/auth/switch-establishment', { method: 'POST', token: ownerA, body: { companyId: siteB } });
    expect(toB.status, JSON.stringify(toB.body)).toBe(200);
    const ownerB = toB.body.data.token as string;
    const ts = (await api('/api/auth/me', { token: ownerB })).body.data.termsStatus;
    await api('/api/auth/accept-terms', { method: 'POST', token: ownerB, body: { acceptTerms: true, cguVersion: ts.currentRequiredCguVersion, cgvVersion: ts.currentRequiredCgvVersion } });
    const cashierB = await createEmployee(ownerB, 'cashier', `multi-b-${country}`);
    const back = await api('/api/auth/switch-establishment', { method: 'POST', token: ownerB, body: { companyId: siteA } });
    expect(back.status).toBe(200);
    ownerA = back.body.data.token;
    const cashierA = await createEmployee(ownerA, 'cashier', `multi-a-${country}`);

    // Appareils : propriétaire sur A (téléphone), propriétaire sur B (autre caisse), un caissier par site
    const { device: phoneA } = await loginDevice(email);
    const { device: caisseB0 } = await loginDevice(email);
    const swB = await onDevice(caisseB0, '/api/auth/switch-establishment', { method: 'POST', body: { companyId: siteB } });
    expect(swB.status).toBe(200);
    const caisseB: Device = { session: swB.cookies.restogest_session.value, csrf: swB.cookies.restogest_csrf.value, token: swB.body.data.token };
    const { device: dCashierA } = await loginDevice(cashierA.email);
    const { device: dCashierB } = await loginDevice(cashierB.email);
    const other = tenants[country === 'SN' ? 'GN' : 'SN'];
    const { device: otherOwner } = await loginDevice(other.ownerEmail);
    for (const d of [phoneA, caisseB, dCashierA, dCashierB]) expect((await onDevice(d, '/api/auth/me')).status).toBe(200);

    const r = await onDevice(phoneA, '/api/auth/logout-all', { method: 'POST' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    for (const d of [phoneA, caisseB, dCashierA, dCashierB]) expect((await onDevice(d, '/api/auth/me')).status).toBe(401);
    const open = await adminPoolRef!.query(
      `SELECT COUNT(*)::INT AS n FROM public.user_sessions WHERE company_id = ANY($1::UUID[]) AND revoked_at IS NULL`,
      [[siteA, siteB]]
    );
    expect(open.rows[0].n).toBe(0);
    expect((await onDevice(otherOwner, '/api/auth/me')).status).toBe(200);
    for (const site of [siteA, siteB]) {
      const a = await adminPoolRef!.query(
        `SELECT COUNT(*)::INT AS n FROM public.audit_logs WHERE company_id = $1 AND action = 'auth.all_devices_logged_out'`,
        [site]
      );
      expect(a.rows[0].n, `historique du site ${site}`).toBe(1);
    }
  });
});

describe('DEMO — la démo partagée garde 24 heures', () => {
  it('cookie et base à 24 h ; « Déconnecter tous les appareils » refusé', async () => {
    const r = await apiRaw('/api/auth/demo', { method: 'POST' });
    expect(r.status).toBe(200);
    expect(r.cookies.restogest_session.maxAge).toBe(24 * 60 * 60);
    const device: Device = { session: r.cookies.restogest_session.value, csrf: r.cookies.restogest_csrf.value, token: r.body.data.token };
    // Durée réelle de la démo : le jeton et le cookie (24 h), inchangés.
    const { exp, iat } = jwt.decode(device.token) as { exp: number; iat: number };
    expect(exp - iat).toBe(24 * 60 * 60);
    // Jamais prolongée : même une fin proche en base n'est pas repoussée, aucun nouveau cookie.
    const row = await sessionRow(device.token);
    // Même limite en base : 24 h (et non plus 7 jours).
    expect(row, 'ligne de session de la démo').toBeTruthy();
    expectAbout(row.expires_at, Date.now() + DAY);
    if (row) {
      await adminPoolRef!.query(`UPDATE public.user_sessions SET expires_at = NOW() + INTERVAL '2 hours' WHERE id = $1`, [row.id]);
      const used = await onDevice(device, '/api/auth/me');
      expect(used.status).toBe(200);
      expect(used.cookies.restogest_session).toBeUndefined();
      expectAbout((await sessionRow(device.token)).expires_at, Date.now() + 2 * 60 * 60 * 1000);
    }
    const all = await onDevice(device, '/api/auth/logout-all', { method: 'POST' });
    expect(all.status).toBe(403);
    expect((await onDevice(device, '/api/auth/me')).status).toBe(200);
  });
});

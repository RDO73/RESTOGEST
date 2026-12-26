import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { clearRateLimitStoreForTests } from '../src/middlewares/rate-limit.js';
import { errorHandler } from '../src/middlewares/error-handler.js';
import { withFirstLogin } from './helpers/first-login.js';
import { adminTestSession, freshCode, hostRequest } from './helpers/admin-session.js';

// Étape 3 (E2) : première connexion d'un compte au mot de passe provisoire (voir le module).
const api = withFirstLogin(apiRaw);

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;

async function apiRaw(
  endpoint: string,
  opts: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: any;
  } = {}
) {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json response
  }
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie') as string]
        : [];
  return { status: res.status, body: json, text, headers: res.headers, setCookies };
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-sec-'));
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
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

beforeEach(() => {
  clearRateLimitStoreForTests();
});

afterAll(async () => {
  clearRateLimitStoreForTests();
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (appPoolRef && typeof (appPoolRef as any).end === 'function') {
    await (appPoolRef as any).end().catch(() => {});
  }
  if (adminPoolRef && adminPoolRef !== appPoolRef && typeof (adminPoolRef as any).end === 'function') {
    await (adminPoolRef as any).end().catch(() => {});
  }
  if (tempDataDir) {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});

describe('Phase 6 — Sécurité HTTP, Rate-Limiting & Contrôle Exclusif Propriétaire', () => {
  it('1. Applique les en-têtes HTTP de sécurité et masque X-Powered-By', async () => {
    const res = await api('/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    const csp = res.headers.get('content-security-policy') || '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('2. Bloque les visiteurs non connectés et les restaurateurs sur l’administration (Super-Admin lot 1)', async () => {
    // Domaine principal : toute adresse d'administration répond 404 (rien n'est révélé), connecté ou non.
    for (const url of ['/api/admin/auth/me', '/api/admin/establishments', '/api/admin/dashboard', '/api/admin/clients', '/api/subscriptions/admin/overview']) {
      const r = await api(url);
      expect(r.status, `Anonyme sur ${url}`).toBe(404);
    }
    expect((await api('/api/sales')).status).toBe(401);
    // Domaine d'administration : anonyme → 401
    for (const url of ['/api/admin/auth/me', '/api/admin/clients', '/api/admin/finance/overview']) {
      expect((await hostRequest(baseUrl, url)).status, `Anonyme (admin) sur ${url}`).toBe(401);
    }

    // Inscription d'un restaurateur (même s'il tente d'injecter role=SUPER_ADMIN dans le corps)
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: {
        companyName: 'Chez Maman Diallo',
        businessType: 'restaurant',
        countryCode: 'SN',
        email: `gerant-sec-${Date.now()}@restogest.test`,
        password: 'RestoUser2026!',
        fullName: 'Maman Diallo',
        role: 'SUPER_ADMIN',
        acceptTerms: true,
      },
    });
    expect(reg.status).toBe(201);
    const restoToken = reg.body.data.token as string;
    const companyId = reg.body.data.companyId as string;
    const userId = reg.body.data.userId as string;

    // Un restaurateur authentifié n'ouvre rien : 404 sur le domaine principal, 401 sur le domaine d'administration
    for (const reqSpec of [
      { method: 'GET', url: '/api/admin/auth/me' },
      { method: 'GET', url: '/api/admin/dashboard' },
      { method: 'GET', url: '/api/admin/clients' },
      { method: 'GET', url: `/api/admin/clients/${companyId}` },
      { method: 'GET', url: '/api/admin/finance/overview' },
      { method: 'POST', url: `/api/admin/establishments/${companyId}/status`, body: { isActive: false } },
      { method: 'POST', url: `/api/admin/clients/${companyId}/suspend`, body: { reason: 'Tentative restaurateur' } },
      { method: 'POST', url: `/api/admin/clients/${companyId}/notes`, body: { body: 'Tentative' } },
    ]) {
      const r = await api(reqSpec.url, { method: reqSpec.method, token: restoToken, body: reqSpec.body });
      expect(r.status, `Restaurateur sur ${reqSpec.method} ${reqSpec.url}`).toBe(404);
      const viaAdmin = await hostRequest(baseUrl, reqSpec.url, {
        method: reqSpec.method,
        headers: { Authorization: `Bearer ${restoToken}` },
        body: reqSpec.body,
      });
      expect(viaAdmin.status, `Restaurateur (admin) sur ${reqSpec.method} ${reqSpec.url}`).toBe(401);
    }

    // Un jeton signé portant role='SUPER_ADMIN' n'ouvre ni l'administration ni les routes des restaurants
    const { generateSessionToken } = await import('../src/auth/jwt.js');
    const spoofed = generateSessionToken(userId, companyId, { role: 'SUPER_ADMIN', email: 'fake@restogest.test' });
    expect((await hostRequest(baseUrl, '/api/admin/clients', { headers: { Authorization: `Bearer ${spoofed.token}` } })).status).toBe(401);
    expect((await api('/api/auth/me', { token: spoofed.token })).status).toBe(401);
  });

  it('3. Administration : gestion établissements, utilisateurs, journaux & suspension immédiate (session nominative + code)', async () => {
    // Créer un établissement cible pour tester suspension & réactivation
    const targetEmail = `target-suspend-${Date.now()}@restogest.test`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: {
        companyName: 'Café Corniche Dakar',
        businessType: 'restaurant',
        countryCode: 'SN',
        email: targetEmail,
        password: 'CafeCorniche2026!',
        fullName: 'Ousmane Ndiaye',
        acceptTerms: true,
      },
    });
    expect(reg.status).toBe(201);
    const targetToken = reg.body.data.token as string;
    const targetCompanyId = reg.body.data.companyId as string;

    const admin = await adminTestSession(baseUrl, adminPoolRef!, { autoConfirm: false });
    const meRes = await admin.api('/api/admin/auth/me');
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.state).toBe('active');

    // Lot 2 (suite), livraison 1 : l'ancienne liste /api/admin/establishments est retirée (404) ; la liste des
    // clients la remplace.
    expect((await admin.api('/api/admin/establishments')).status).toBe(404);
    const estRes = await admin.api('/api/admin/clients');
    expect(estRes.status).toBe(200);
    expect(estRes.body.data.items.some((c: any) => c.companyId === targetCompanyId)).toBe(true);

    // Super-Admin lot 2 : plus de liste de tous les comptes des restaurants (Q2) ; recherche de clients à la place
    expect((await admin.api('/api/admin/users')).status).toBe(404);
    const found = await admin.api(`/api/admin/clients?q=${encodeURIComponent(targetEmail)}`);
    expect(found.status).toBe(200);
    expect(found.body.data.items.map((c: any) => c.companyId)).toContain(targetCompanyId);
    expect(JSON.stringify(found.body.data)).not.toContain('password_hash');

    expect((await admin.api('/api/admin/finance/overview')).status).toBe(200);

    // Suspension : CSRF de l'administration exigé, puis code de reconfirmation
    const noCsrfSuspend = await admin.raw(`/api/admin/establishments/${targetCompanyId}/status`, {
      method: 'POST',
      headers: { 'X-CSRF-Token': '' },
      body: { isActive: false },
    });
    expect(noCsrfSuspend.status).toBe(403);
    const noCode = await admin.raw(`/api/admin/establishments/${targetCompanyId}/status`, { method: 'POST', body: { isActive: false } });
    expect(noCode.status).toBe(428);

    const suspendRes = await admin.raw(`/api/admin/establishments/${targetCompanyId}/status`, {
      method: 'POST',
      body: { isActive: false, reason: 'Test suspension' },
      confirm: await freshCode(adminPoolRef!, admin.admin),
    });
    expect(suspendRes.status).toBe(200);
    expect(suspendRes.body.data.isActive).toBe(false);

    // La session du restaurateur suspendu doit être immédiatement rejetée (401)
    const kickedRes = await api('/api/auth/me', { token: targetToken });
    expect(kickedRes.status).toBe(401);

    const reactivateRes = await admin.raw(`/api/admin/establishments/${targetCompanyId}/status`, {
      method: 'POST',
      body: { isActive: true, reason: 'Test réactivation' },
      confirm: await freshCode(adminPoolRef!, admin.admin),
    });
    expect(reactivateRes.status).toBe(200);
    expect(reactivateRes.body.data.isActive).toBe(true);

    // Super-Admin lot 2 (Q1) : le journal des restaurants n'est plus lisible depuis l'administration.
    expect((await admin.api('/api/admin/audit-logs?limit=50')).status).toBe(404);
    // Côté restaurant, l'auteur reste « Support MyRestoGest » (lu directement en base par le test)
    const tenantLog = await adminPoolRef!.query(
      `SELECT new_values FROM public.audit_logs WHERE company_id = $1 AND action = 'SUPER_ADMIN_ESTABLISHMENT_SUSPENDED'`,
      [targetCompanyId]
    );
    expect(tenantLog.rows).toHaveLength(1);
    expect(tenantLog.rows[0].new_values.actor).toBe('Support MyRestoGest');
    expect(JSON.stringify(tenantLog.rows)).not.toContain(admin.admin.email);
    // Journal administrateur : l'administrateur nommé
    const j = await admin.api('/api/admin/journal?action=platform.establishment.status');
    expect(j.body.data.filter((r: any) => r.admin_email === admin.admin.email && r.step_up === 'code')).toHaveLength(2);
  });

  it('4. Limite les échecs : 5 / 15 min (429) sur /api/auth/login ; compteur en base (verrouillage) sur l’administration', async () => {
    // 4a. Login client : 5 tentatives échouées -> 401 générique, 6e -> 429
    const testEmail = 'brute-client@restogest.test';
    for (let i = 0; i < 5; i++) {
      const r = await api('/api/auth/login', {
        method: 'POST',
        body: { email: testEmail, password: 'WrongPassword123!' },
      });
      expect(r.status).toBe(401);
      expect(r.body.error).toBe('Identifiants invalides');
    }
    const blockedClient = await api('/api/auth/login', {
      method: 'POST',
      body: { email: testEmail, password: 'WrongPassword123!' },
    });
    expect(blockedClient.status).toBe(429);
    expect(blockedClient.headers.get('retry-after')).toBeTruthy();

    // 4b. Administration : 10 échecs en 15 min → connexion bloquée (423), compteur partagé en base
    const adminEmail = `brute-admin-${Date.now()}@restogest.test`;
    for (let i = 0; i < 10; i++) {
      const r = await hostRequest(baseUrl, '/api/admin/auth/login', { method: 'POST', body: { email: adminEmail, password: 'BadAdminPassword!' } });
      expect(r.status).toBe(401);
    }
    const blockedAdmin = await hostRequest(baseUrl, '/api/admin/auth/login', { method: 'POST', body: { email: adminEmail, password: 'BadAdminPassword!' } });
    expect(blockedAdmin.status).toBe(423);
  });

  it('5. Masque les détails SQL et stack traces dans les erreurs en production', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      let capturedStatus = 0;
      let capturedBody: any = null;
      const mockRes: any = {
        status(code: number) {
          capturedStatus = code;
          return this;
        },
        json(payload: any) {
          capturedBody = payload;
          return this;
        },
      };

      const pgErr: any = new Error('duplicate key value violates unique constraint "uq_users_email_lower"');
      pgErr.code = '23505';
      pgErr.detail = 'Key (lower(email))=(secret@myrestogest.com) already exists.';

      errorHandler(pgErr, {} as any, mockRes, (() => {}) as any);
      expect(capturedStatus).toBe(409);
      expect(JSON.stringify(capturedBody)).not.toContain('uq_users_email_lower');
      expect(JSON.stringify(capturedBody)).not.toContain('secret@myrestogest.com');
      expect(capturedBody.details).toBeUndefined();

      // Test erreur 500 générique
      const internalErr = new Error('FATAL: password authentication failed for user "neondb_owner"');
      errorHandler(internalErr, {} as any, mockRes, (() => {}) as any);
      expect(capturedStatus).toBe(500);
      expect(JSON.stringify(capturedBody)).not.toContain('neondb_owner');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });
});

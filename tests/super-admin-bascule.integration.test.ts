import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { AdminTestSession, hostRequest } from './helpers/admin-session.js';
import { base32Decode, currentStep, totpAt } from '../src/admin/totp.js';
import type { RenderedAdminMail } from '../src/admin/mail-render.js';

/**
 * Super-Admin lot 1 — ADM-BASCULE (Q1), sur une base NEUVE (aucun compte administrateur).
 * L'ancien identifiant (SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD, valeurs de test de vitest.config.ts)
 * crée le compte UNE fois ; ensuite il ne permet plus aucune connexion par lui-même.
 */
let server: Server;
let baseUrl = '';
let tempDataDir: string;
let pool: IDbPool;
let outbox: RenderedAdminMail[] = [];
const LEGACY_EMAIL = String(process.env.SUPER_ADMIN_EMAIL).toLowerCase();
const LEGACY_PASSWORD = String(process.env.SUPER_ADMIN_PASSWORD);

beforeAll(async () => {
  process.env.DATABASE_TYPE = 'embedded';
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-bascule-'));
  process.env.PGLITE_DATA_DIR = tempDataDir;
  const [{ app }, { adminPool }, { applyMigrations }, mailer] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
    import('../src/admin/mailer.js'),
  ]);
  pool = adminPool;
  outbox = mailer.adminMailOutbox;
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

const countAdmins = async () => Number((await pool.query(`SELECT COUNT(*)::INT AS n FROM public.admin_users`)).rows[0].n);

describe('ADM-BASCULE — création unique depuis l’ancien identifiant', () => {
  it('base vide : un mauvais mot de passe ne crée rien', async () => {
    expect(await countAdmins()).toBe(0);
    const r = await hostRequest(baseUrl, '/api/admin/auth/login', { method: 'POST', body: { email: LEGACY_EMAIL, password: 'pas-le-bon-mot-de-passe' } });
    expect(r.status).toBe(401);
    expect(await countAdmins()).toBe(0);
  });

  let session: AdminTestSession;

  it('ancien identifiant : compte « propriétaire » créé une fois, enrôlement imposé, alerte envoyée', async () => {
    outbox.length = 0;
    session = new AdminTestSession(baseUrl, pool, { id: '', email: LEGACY_EMAIL, password: LEGACY_PASSWORD, secret: Buffer.alloc(0), factorId: '' });
    const r = await session.raw('/api/admin/auth/login', { method: 'POST', body: { email: LEGACY_EMAIL, password: LEGACY_PASSWORD } });
    expect(r.status).toBe(200);
    expect(r.body.data.state).toBe('enroll');
    expect(r.text).not.toMatch(/token/i);
    const rows = await pool.query(`SELECT id, role, created_via, password_hash FROM public.admin_users`);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ role: 'owner', created_via: 'bootstrap' });
    expect(rows.rows[0].password_hash.startsWith('$argon2id$')).toBe(true);
    session.admin.id = rows.rows[0].id;
    expect(outbox.filter((m) => m.kind === 'account_created' && m.to === LEGACY_EMAIL)).toHaveLength(1);
    expect((await pool.query(`SELECT 1 FROM public.admin_audit_log WHERE action = 'admin.account.bootstrap'`)).rows).toHaveLength(1);
    // tant que l'enrôlement n'est pas fait : rien d'autre
    expect((await session.api('/api/admin/establishments')).body.code).toBe('ADMIN_ENROLL_REQUIRED');
  });

  it('enrôlement : QR, code de confirmation, 10 codes, puis accès complet', async () => {
    const start = await session.api('/api/admin/auth/enroll/start', { method: 'POST', body: { label: 'Mon téléphone' } });
    expect(start.status).toBe(200);
    const secret = base32Decode(start.body.data.secretText);
    session.admin.secret = secret;
    const bad = await session.api('/api/admin/auth/enroll/confirm', { method: 'POST', body: { factorId: start.body.data.factorId, code: '000000' } });
    expect(bad.status).toBe(401);
    const done = await session.api('/api/admin/auth/enroll/confirm', { method: 'POST', body: { factorId: start.body.data.factorId, code: totpAt(secret, currentStep()) } });
    expect(done.status).toBe(200);
    expect(done.body.data.recoveryCodes).toHaveLength(10);
    expect((await session.api('/api/admin/establishments')).status).toBe(200);
  });

  it('une seconde « création » est impossible : l’ancien identifiant mène au compte nominatif, double authentification exigée', async () => {
    const s = new AdminTestSession(baseUrl, pool, session.admin);
    const r = await s.raw('/api/admin/auth/login', { method: 'POST', body: { email: LEGACY_EMAIL, password: LEGACY_PASSWORD } });
    expect(r.body.data.state).toBe('pending_mfa');
    expect((await s.api('/api/admin/establishments')).status).toBe(403);
    expect(await countAdmins()).toBe(1);
  });

  it('après changement du mot de passe : l’ancien identifiant est refusé, avec alerte', async () => {
    const pwd = await session.api('/api/admin/security/password', {
      method: 'POST',
      body: { currentPassword: LEGACY_PASSWORD, newPassword: 'Nouveau-Mot-De-Passe-Proprio-2026' },
    });
    expect(pwd.status).toBe(200);
    outbox.length = 0;
    const r = await hostRequest(baseUrl, '/api/admin/auth/login', { method: 'POST', body: { email: LEGACY_EMAIL, password: LEGACY_PASSWORD } });
    expect(r.status).toBe(401);
    expect(outbox.filter((m) => m.kind === 'legacy_login_refused')).toHaveLength(1);
    expect((await pool.query(`SELECT 1 FROM public.admin_audit_log WHERE action = 'admin.legacy_login.refused'`)).rows).toHaveLength(1);
    expect(await countAdmins()).toBe(1);
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { AdminTestSession, hostRequest, seedAdmin } from './helpers/admin-session.js';
import type { RenderedAdminMail } from '../src/admin/mail-render.js';

/**
 * Super-Admin livraison B : l'ancien accès (variables SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD / SUPER_ADMIN_NAME)
 * est retiré du code. Même si ces variables existent encore sur le serveur (valeurs ci-dessous, propres au test),
 * elles ne créent ni n'ouvrent plus rien : la seule entrée est le compte nominatif + double authentification.
 */
let server: Server;
let baseUrl = '';
let tempDataDir: string;
let pool: IDbPool;
let outbox: RenderedAdminMail[] = [];
const OLD_EMAIL = 'proprietaire.test@myrestogest.invalid';
const OLD_PASSWORD = 'AncienMotDePasseTest!2026';

beforeAll(async () => {
  process.env.DATABASE_TYPE = 'embedded';
  process.env.SUPER_ADMIN_EMAIL = OLD_EMAIL;
  process.env.SUPER_ADMIN_PASSWORD = OLD_PASSWORD;
  process.env.SUPER_ADMIN_NAME = 'Ancien Propriétaire';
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
  delete process.env.SUPER_ADMIN_EMAIL;
  delete process.env.SUPER_ADMIN_PASSWORD;
  delete process.env.SUPER_ADMIN_NAME;
});

const countAdmins = async () => Number((await pool.query(`SELECT COUNT(*)::INT AS n FROM public.admin_users`)).rows[0].n);
const loginOld = () => hostRequest(baseUrl, '/api/admin/auth/login', { method: 'POST', body: { email: OLD_EMAIL, password: OLD_PASSWORD } });

describe('Livraison B — l’ancien accès SUPER_ADMIN_* n’existe plus', () => {
  it('le code ne lit plus aucune variable SUPER_ADMIN_*', async () => {
    const { config } = await import('../src/config/env.js');
    expect(Object.keys(config)).not.toContain('legacySuperAdmin');
    expect(JSON.stringify(config)).not.toContain(OLD_EMAIL);
    const sources = ['src/config/env.ts', 'src/admin/auth.router.ts', 'src/modules/staff/staff.router.ts', 'src/admin/mail-render.ts'].map((p) =>
      fs.readFileSync(path.join(process.cwd(), p), 'utf8')
    );
    for (const src of sources) expect(src).not.toMatch(/SUPER_ADMIN_(EMAIL|PASSWORD|NAME)|legacySuperAdmin|legacy_login/);
  });

  it('base sans aucun compte : les anciennes valeurs ne créent plus de compte (401, rien en base, aucun e-mail)', async () => {
    outbox.length = 0;
    expect(await countAdmins()).toBe(0);
    const r = await loginOld();
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('INVALID_CREDENTIALS');
    expect(await countAdmins()).toBe(0);
    expect((await pool.query(`SELECT 1 FROM public.admin_sessions`)).rows).toHaveLength(0);
    expect((await pool.query(`SELECT 1 FROM public.admin_audit_log WHERE action = 'admin.account.bootstrap'`)).rows).toHaveLength(0);
    expect(outbox).toHaveLength(0);
  });

  it('avec un compte nominatif : l’ancien identifiant est refusé comme un mauvais mot de passe et n’ouvre aucune route', async () => {
    const owner = await seedAdmin(pool, { email: 'proprietaire.nominatif@myrestogest.invalid' });
    outbox.length = 0;
    const r = await loginOld();
    expect(r.status).toBe(401);
    const cookies = r.setCookies.map((c) => c.split(';')[0]).join('; ');
    const est = await hostRequest(baseUrl, '/api/admin/establishments', { headers: cookies ? { Cookie: cookies } : {} });
    expect([401, 403]).toContain(est.status);
    expect(await countAdmins()).toBe(1);
    expect(outbox).toHaveLength(0);
    // le compte nominatif, lui, entre avec mot de passe + code
    const s = new AdminTestSession(baseUrl, pool, owner);
    await s.login();
    expect((await s.api('/api/admin/establishments')).status).toBe(200);
  });

  it('le mot de passe seul ne suffit pas : sans le code, l’administration reste fermée', async () => {
    const owner = await seedAdmin(pool);
    const s = new AdminTestSession(baseUrl, pool, owner);
    const step1 = await s.raw('/api/admin/auth/login', { method: 'POST', body: { email: owner.email, password: owner.password } });
    expect(step1.status).toBe(200);
    expect(step1.body.data.state).toBe('pending_mfa');
    expect((await s.api('/api/admin/establishments')).status).toBe(403);
  });
});

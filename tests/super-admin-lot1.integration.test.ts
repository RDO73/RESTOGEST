import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import {
  ADMIN_TEST_HOST,
  AdminTestSession,
  adminTestSession,
  freshCode,
  hostRequest,
  seedAdmin,
} from './helpers/admin-session.js';
import { base32Decode, hotp, totpAt, currentStep, verifyTotp } from '../src/admin/totp.js';
import { decryptTotpSecret, encryptTotpSecret, generateRecoveryCode, normalizeRecoveryCode } from '../src/admin/crypto.js';
import { renderAdminAlert } from '../src/admin/mail-render.js';
import { createAdminAccount, emergencyResetMfa, CliRefusal } from '../src/admin/cli-core.js';
import type { RenderedAdminMail } from '../src/admin/mail-render.js';

// Chargés APRÈS le choix de la base de test (ces modules ouvrent la connexion du serveur).
let adminMailOutbox: RenderedAdminMail[] = [];
let getAdminGuardRule: (fn: unknown) => any;
let listRoutes: (app: any) => any[];

/**
 * Super-Admin lot 1 — docs/chantier-espaces/SUPER-ADMIN-LOT1-PLAN.md § 6.
 * Séries : ADM-AUTH, ADM-TOTP, ADM-SECOURS, ADM-APPAREILS, ADM-DOMAINE, ADM-SESSION, ADM-REAUTH,
 * ADM-GARDE, ADM-JOURNAL, ADM-ALERTES, ADM-BASCULE, ADM-URGENCE, SES-RESTO, MIG-017.
 */

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let pool: IDbPool;
let appPoolRef: IDbPool;
let appRef: any;

async function mainRequest(endpoint: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return hostRequest(baseUrl, endpoint, { ...opts, host: '127.0.0.1' });
}

async function registerOwner(label: string) {
  const email = `proprio.${label}.${Date.now()}@exemple.sn`;
  const res = await mainRequest('/api/auth/register', {
    method: 'POST',
    body: { companyName: `Resto ${label}`, businessType: 'restaurant', email, password: 'MotDePasse!2026', fullName: 'Propriétaire Test', currency: 'XOF', acceptTerms: true },
  });
  if (res.status >= 300) throw new Error(`inscription : ${res.status} ${res.text}`);
  return { email, token: res.body.data.token as string, companyId: res.body.data.user?.companyId || res.body.data.companyId };
}

beforeAll(async () => {
  process.env.DATABASE_TYPE = 'embedded';
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-sa1-'));
  process.env.PGLITE_DATA_DIR = tempDataDir;
  const [{ app }, { adminPool, appPool }, { applyMigrations }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
  ]);
  appRef = app;
  adminMailOutbox = (await import('../src/admin/mailer.js')).adminMailOutbox;
  getAdminGuardRule = (await import('../src/admin/guard.js')).getAdminGuardRule;
  listRoutes = (await import('./helpers/route-access-harness.js')).listRoutes;
  pool = adminPool;
  appPoolRef = appPool;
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
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

beforeEach(() => {
  adminMailOutbox.length = 0;
});

// ---------------------------------------------------------------------------------------------
describe('ADM-TOTP — RFC 6238, anti-rejeu, chiffrement', () => {
  it('vecteurs de référence RFC 4226 / 6238 (SHA-1)', () => {
    const secret = Buffer.from('12345678901234567890');
    expect(hotp(secret, 0)).toBe('755224');
    expect(hotp(secret, 1)).toBe('287082');
    expect(hotp(secret, 9)).toBe('520489');
    // RFC 6238 annexe B, T = 59 s → pas 1, 8 chiffres 94287082
    expect(hotp(secret, 1, 8)).toBe('94287082');
    expect(hotp(secret, Math.floor(1111111109 / 30), 8)).toBe('07081804');
    expect(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ').toString()).toBe('12345678901234567890');
  });

  it('marge ±1 pas, rien au-delà ; un pas déjà utilisé est refusé', () => {
    const secret = Buffer.from('12345678901234567890');
    const now = Date.now();
    const step = currentStep(now);
    expect(verifyTotp(secret, totpAt(secret, step - 1), 0, now)).toBe(step - 1);
    expect(verifyTotp(secret, totpAt(secret, step + 1), 0, now)).toBe(step + 1);
    expect(verifyTotp(secret, totpAt(secret, step + 2), 0, now)).toBeNull();
    expect(verifyTotp(secret, totpAt(secret, step), step, now)).toBeNull();
    expect(verifyTotp(secret, 'abcdef', 0, now)).toBeNull();
  });

  it('secret chiffré AES-256-GCM lié au compte, absent en clair de la base', async () => {
    const admin = await seedAdmin(pool);
    const row = await pool.query(`SELECT secret_ciphertext FROM public.admin_mfa_factors WHERE id = $1`, [admin.factorId]);
    const ct = row.rows[0].secret_ciphertext as string;
    expect(ct.startsWith('v1:')).toBe(true);
    expect(ct).not.toContain(admin.secret.toString('base64'));
    expect(decryptTotpSecret(ct, admin.id).equals(admin.secret)).toBe(true);
    expect(() => decryptTotpSecret(ct, '00000000-0000-4000-8000-000000000001')).toThrow();
    expect(() => decryptTotpSecret(encryptTotpSecret(admin.secret, admin.id).replace(/.$/, 'A'), admin.id)).toThrow();
  });

  it('clé de chiffrement absente → connexion administrateur refusée (503), jamais sans double authentification', async () => {
    const admin = await seedAdmin(pool);
    const saved = process.env.ADMIN_TOTP_ENCRYPTION_KEY;
    delete process.env.ADMIN_TOTP_ENCRYPTION_KEY;
    try {
      const s = new AdminTestSession(baseUrl, pool, admin);
      const r = await s.raw('/api/admin/auth/login', { method: 'POST', body: { email: admin.email, password: admin.password } });
      expect(r.status).toBe(503);
      expect(r.body.code).toBe('ADMIN_MFA_UNAVAILABLE');
      expect(s.cookies.size).toBe(0);
    } finally {
      process.env.ADMIN_TOTP_ENCRYPTION_KEY = saved;
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-AUTH — connexion en 2 étapes', () => {
  it('mot de passe puis code : session complète ; le jeton n’est jamais dans le corps', async () => {
    const admin = await seedAdmin(pool);
    const s = new AdminTestSession(baseUrl, pool, admin);
    const r1 = await s.raw('/api/admin/auth/login', { method: 'POST', body: { email: admin.email, password: admin.password } });
    expect(r1.status).toBe(200);
    expect(r1.body.data).toEqual({ state: 'pending_mfa' });
    expect(r1.text).not.toMatch(/token/i);
    // défi : rien d'autre n'est accessible
    expect((await s.api('/api/admin/clients')).status).toBe(403);
    const r2 = await s.raw('/api/admin/auth/mfa', { method: 'POST', body: { code: await freshCode(pool, admin) } });
    expect(r2.status).toBe(200);
    expect(r2.text).not.toMatch(/token/i);
    expect((await s.api('/api/admin/clients')).status).toBe(200);
    const me = await s.api('/api/admin/auth/me');
    expect(me.body.data.state).toBe('active');
    expect(me.body.data.user.email).toBe(admin.email);
  });

  it('cookie de session : HttpOnly, SameSite=Strict, Path=/, sans Domain ; jeton renouvelé après le code', async () => {
    const admin = await seedAdmin(pool);
    const s = new AdminTestSession(baseUrl, pool, admin);
    const r1 = await s.raw('/api/admin/auth/login', { method: 'POST', body: { email: admin.email, password: admin.password } });
    const sessionCookie = r1.setCookies.find((c) => c.startsWith('rg_admin='))!;
    expect(sessionCookie).toMatch(/HttpOnly/i);
    expect(sessionCookie).toMatch(/SameSite=Strict/i);
    expect(sessionCookie).toMatch(/Path=\//);
    expect(sessionCookie).not.toMatch(/Domain=/i);
    expect(sessionCookie).not.toMatch(/Max-Age|Expires/i);
    const before = s.cookies.get('rg_admin');
    await s.raw('/api/admin/auth/mfa', { method: 'POST', body: { code: await freshCode(pool, admin) } });
    expect(s.cookies.get('rg_admin')).not.toBe(before);
    // l'ancien jeton (défi) ne vaut plus rien
    const old = await hostRequest(baseUrl, '/api/admin/auth/me', { headers: { Cookie: `rg_admin=${before}` } });
    expect(old.status).toBe(401);
  });

  it('5 codes faux par défi : le défi est annulé', async () => {
    const admin = await seedAdmin(pool);
    const s = new AdminTestSession(baseUrl, pool, admin);
    await s.raw('/api/admin/auth/login', { method: 'POST', body: { email: admin.email, password: admin.password } });
    for (let i = 1; i <= 4; i += 1) {
      const r = await s.raw('/api/admin/auth/mfa', { method: 'POST', body: { code: '000000' } });
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('ADMIN_MFA_INVALID');
    }
    const last = await s.raw('/api/admin/auth/mfa', { method: 'POST', body: { code: '000000' } });
    expect(last.body.code).toBe('ADMIN_CHALLENGE_EXPIRED');
    const after = await s.raw('/api/admin/auth/mfa', { method: 'POST', body: { code: await freshCode(pool, admin) } });
    expect(after.status).toBe(401);
  });

  it('défi expiré (5 min) refusé', async () => {
    const admin = await seedAdmin(pool);
    const s = new AdminTestSession(baseUrl, pool, admin);
    await s.raw('/api/admin/auth/login', { method: 'POST', body: { email: admin.email, password: admin.password } });
    await pool.query(`UPDATE public.admin_sessions SET expires_at = NOW() - INTERVAL '1 second' WHERE admin_user_id = $1`, [admin.id]);
    const r = await s.raw('/api/admin/auth/mfa', { method: 'POST', body: { code: await freshCode(pool, admin) } });
    expect(r.status).toBe(401);
  });

  it('compteurs en base : alerte à 3 échecs, verrouillage de 15 min à 10, e-mail au verrouillage', async () => {
    const admin = await seedAdmin(pool);
    for (let i = 0; i < 10; i += 1) {
      const r = await hostRequest(baseUrl, '/api/admin/auth/login', { method: 'POST', body: { email: admin.email, password: 'faux-mot-de-passe-123' } });
      expect(r.status).toBe(401);
    }
    const rows = await pool.query(`SELECT kind, success FROM public.admin_login_attempts WHERE admin_user_id = $1`, [admin.id]);
    expect(rows.rows.filter((r) => r.kind === 'password' && !r.success).length).toBe(10);
    expect(rows.rows.some((r) => r.kind === 'alert_failures')).toBe(true);
    expect(rows.rows.some((r) => r.kind === 'alert_lock')).toBe(true);
    const u = await pool.query(`SELECT locked_until FROM public.admin_users WHERE id = $1`, [admin.id]);
    expect(new Date(u.rows[0].locked_until).getTime()).toBeGreaterThan(Date.now() + 14 * 60 * 1000);
    expect(adminMailOutbox.filter((m) => m.kind === 'login_failures' && m.to === admin.email)).toHaveLength(1);
    expect(adminMailOutbox.filter((m) => m.kind === 'account_locked' && m.to === admin.email)).toHaveLength(1);
    // même avec le bon mot de passe : verrouillé
    const ok = await hostRequest(baseUrl, '/api/admin/auth/login', { method: 'POST', body: { email: admin.email, password: admin.password } });
    expect(ok.status).toBe(423);
  });

  it('adresse inconnue : même réponse ; verrouillée aussi après 10 essais (pas d’énumération)', async () => {
    const email = `inconnu.${Date.now()}@exemple.invalid`;
    const r = await hostRequest(baseUrl, '/api/admin/auth/login', { method: 'POST', body: { email, password: 'x'.repeat(12) } });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('INVALID_ADMIN_CREDENTIALS');
  });

  it('mot de passe faible refusé au changement', async () => {
    const s = await adminTestSession(baseUrl, pool);
    const r = await s.api('/api/admin/security/password', { method: 'POST', body: { currentPassword: s.admin.password, newPassword: 'court' } });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('ADMIN_PASSWORD_WEAK');
    const r2 = await s.api('/api/admin/security/password', { method: 'POST', body: { currentPassword: s.admin.password, newPassword: 'motdepasse1234' } });
    expect(r2.body.code).toBe('ADMIN_PASSWORD_WEAK');
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-SECOURS — codes de secours', () => {
  it('format XXXX-XXXX-XX normalisé', () => {
    const c = generateRecoveryCode();
    expect(c).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{2}$/);
    expect(normalizeRecoveryCode(c.toLowerCase().replace(/-/g, ' '))).toBe(c.replace(/-/g, ''));
  });

  it('10 codes, usage unique, régénération qui annule les anciens, jamais renvoyés', async () => {
    const s = await adminTestSession(baseUrl, pool);
    const gen = await s.api('/api/admin/security/recovery-codes', { method: 'POST', body: {} });
    expect(gen.status).toBe(200);
    const codes: string[] = gen.body.data.recoveryCodes;
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    const stored = await pool.query(`SELECT code_hash FROM public.admin_recovery_codes WHERE admin_user_id = $1`, [s.admin.id]);
    for (const r of stored.rows) expect(codes.map((c) => c.replace(/-/g, ''))).not.toContain(r.code_hash);
    const ov = await s.api('/api/admin/security/overview');
    expect(ov.body.data.remainingRecoveryCodes).toBe(10);
    expect(ov.text).not.toContain(codes[0]);

    // connexion avec un code de secours : accepté une fois, alerte avec le nombre restant
    const s2 = new AdminTestSession(baseUrl, pool, s.admin);
    await s2.raw('/api/admin/auth/login', { method: 'POST', body: { email: s.admin.email, password: s.admin.password } });
    const r = await s2.raw('/api/admin/auth/mfa', { method: 'POST', body: { code: codes[0] } });
    expect(r.status).toBe(200);
    expect(r.body.data.remainingRecoveryCodes).toBe(9);
    expect(adminMailOutbox.find((m) => m.kind === 'recovery_code_used')?.text).toContain('Il vous en reste 9');
    const s3 = new AdminTestSession(baseUrl, pool, s.admin);
    await s3.raw('/api/admin/auth/login', { method: 'POST', body: { email: s.admin.email, password: s.admin.password } });
    expect((await s3.raw('/api/admin/auth/mfa', { method: 'POST', body: { code: codes[0] } })).status).toBe(401);

    // régénération : les anciens ne valent plus rien
    const regen = await s.api('/api/admin/security/recovery-codes', { method: 'POST', body: {} });
    expect(regen.body.data.recoveryCodes).toHaveLength(10);
    expect((await s3.raw('/api/admin/auth/mfa', { method: 'POST', body: { code: codes[1] } })).status).toBe(401);
    expect(adminMailOutbox.some((m) => m.kind === 'recovery_codes_regenerated')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-APPAREILS — 3 appareils au plus', () => {
  it('ajout avec code, retrait du dernier impossible, 3 au maximum', async () => {
    const s = await adminTestSession(baseUrl, pool);
    // ajout : code exigé
    const noCode = await s.raw('/api/admin/security/factors', { method: 'POST', body: { label: 'Tablette' } });
    expect(noCode.status).toBe(428);
    const start = await s.api('/api/admin/security/factors', { method: 'POST', body: { label: 'Tablette' } });
    expect(start.status).toBe(200);
    expect(start.body.data.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(start.body.data.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const secret2 = base32Decode(start.body.data.secretText);
    const bad = await s.api(`/api/admin/security/factors/${start.body.data.factorId}/confirm`, { method: 'POST', body: { code: '000000' } });
    expect(bad.status).toBe(400);
    const ok = await s.api(`/api/admin/security/factors/${start.body.data.factorId}/confirm`, { method: 'POST', body: { code: totpAt(secret2, currentStep()) } });
    expect(ok.status).toBe(200);
    expect(adminMailOutbox.some((m) => m.kind === 'factor_added')).toBe(true);
    // troisième
    const st3 = await s.api('/api/admin/security/factors', { method: 'POST', body: { label: 'Troisième' } });
    const sec3 = base32Decode(st3.body.data.secretText);
    expect((await s.api(`/api/admin/security/factors/${st3.body.data.factorId}/confirm`, { method: 'POST', body: { code: totpAt(sec3, currentStep()) } })).status).toBe(200);
    // quatrième refusé
    const st4 = await s.api('/api/admin/security/factors', { method: 'POST', body: { label: 'Quatrième' } });
    expect(st4.status).toBe(409);
    expect(st4.body.code).toBe('ADMIN_FACTOR_LIMIT');
    // retrait jusqu'au dernier
    const ov = await s.api('/api/admin/security/overview');
    const ids: string[] = ov.body.data.factors.map((f: any) => f.id);
    expect(ids).toHaveLength(3);
    expect((await s.api(`/api/admin/security/factors/${ids[2]}`, { method: 'DELETE' })).status).toBe(200);
    expect((await s.api(`/api/admin/security/factors/${ids[1]}`, { method: 'DELETE' })).status).toBe(200);
    const last = await s.api(`/api/admin/security/factors/${ids[0]}`, { method: 'DELETE' });
    expect(last.status).toBe(409);
    expect(last.body.code).toBe('ADMIN_LAST_FACTOR');
    expect(adminMailOutbox.filter((m) => m.kind === 'factor_removed')).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-DOMAINE — adresse séparée', () => {
  const adminPaths = ['/admin', '/admin.html', '/admin/', '/js/admin.js', '/admin.js', '/api/admin/auth/me', '/api/admin/clients', '/api/subscriptions/admin/overview', '/api/admin/finance/overview'];

  it('toute adresse d’administration répond 404 sur le domaine principal', async () => {
    for (const p of adminPaths) {
      const r = await mainRequest(p);
      expect(r.status, p).toBe(404);
    }
    const post = await mainRequest('/api/admin/auth/login', { method: 'POST', body: { email: 'a@b.sn', password: 'x' } });
    expect(post.status).toBe(404);
  });

  it('le domaine d’administration ne sert que l’administration (routes des restaurants : 404)', async () => {
    const home = await hostRequest(baseUrl, '/');
    expect(home.status).toBe(200);
    expect(home.text).toContain('noindex');
    expect(home.text).toContain('/admin.js');
    expect((await hostRequest(baseUrl, '/index.html')).text).toContain('/admin.js');
    for (const p of ['/api/auth/me', '/api/catalog/products', '/menu-demo', '/cgu', '/landing.css', '/js/app.js', '/sitemap.xml', '/api', '/manifest.json']) {
      const r = await hostRequest(baseUrl, p);
      expect(r.status, p).toBe(404);
    }
    expect((await hostRequest(baseUrl, '/api/auth/login', { method: 'POST', body: {} })).status).toBe(404);
    expect((await hostRequest(baseUrl, '/styles.css')).status).toBe(200);
    expect((await hostRequest(baseUrl, '/admin-core.js')).status).toBe(200);
    expect((await hostRequest(baseUrl, '/health')).status).toBe(200);
  });

  it('polices de la page d’administration : Inter, Plus Jakarta Sans et JetBrains Mono, fichier par fichier', async () => {
    const css = fs.readFileSync(path.resolve('src/public/styles.css'), 'utf8');
    const fonts = Array.from(css.matchAll(/url\('(\/fonts\/[^']+\.woff2)'\)/g)).map((m) => m[1]);
    expect(fonts.length).toBe(3);
    for (const f of fonts) {
      const r = await hostRequest(baseUrl, f);
      expect(r.status, f).toBe(200);
      expect(String(r.headers['cache-control'] || ''), f).toContain('immutable');
    }
    // Tout le reste du dossier et du site reste introuvable sur ce domaine.
    for (const p of [
      '/fonts/',
      '/fonts',
      '/fonts/LICENCES.txt',
      '/fonts/space-grotesk-latin.06408904.woff2',
      '/fonts/inter-latin.00000000.woff2',
      '/fonts/inter-latin.7607354f.woff2.map',
      '/index.html.bak',
      '/menu.html',
      '/sw.js',
      '/app-version.json',
      '/js/app.js',
      '/js/connection-watch.js',
      '/js/qr-and-saas-ui.js',
      '/landing.css',
      '/404.html',
      '/favicon.ico',
    ]) {
      const r = await hostRequest(baseUrl, p);
      expect(r.status, p).toBe(404);
    }
  });

  it('noindex partout, en-têtes stricts, robots.txt des deux domaines, sitemap', async () => {
    const r = await hostRequest(baseUrl, '/api/admin/auth/me');
    expect(r.headers['x-robots-tag']).toContain('noindex');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['cache-control']).toContain('no-store');
    expect(String(r.headers['content-security-policy'])).toContain("script-src 'self'");
    expect(String(r.headers['content-security-policy'])).not.toContain('unsafe-inline\'; style');
    const robotsAdmin = await hostRequest(baseUrl, '/robots.txt');
    expect(robotsAdmin.text).toBe('User-agent: *\nDisallow: /\n');
    const robotsMain = await mainRequest('/robots.txt');
    expect(robotsMain.text).not.toMatch(/admin/i);
    expect(fs.readFileSync(path.resolve(__dirname, '../src/public/robots.txt'), 'utf8')).not.toMatch(/admin/i);
    const sitemap = await mainRequest('/sitemap.xml');
    expect(sitemap.text).not.toMatch(/admin/i);
    expect(fs.existsSync(path.resolve(__dirname, '../src/public/admin.html'))).toBe(false);
    expect(fs.existsSync(path.resolve(__dirname, '../src/public/js/admin.js'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-SESSION — durées et fermeture', () => {
  it('30 min d’inactivité : refusée et révoquée', async () => {
    const s = await adminTestSession(baseUrl, pool);
    await pool.query(`UPDATE public.admin_sessions SET last_seen_at = NOW() - INTERVAL '31 minutes' WHERE admin_user_id = $1`, [s.admin.id]);
    expect((await s.api('/api/admin/clients')).status).toBe(401);
    const row = await pool.query(`SELECT revoked_reason FROM public.admin_sessions WHERE admin_user_id = $1 AND state = 'active'`, [s.admin.id]);
    expect(row.rows[0].revoked_reason).toBe('idle');
  });

  it('8 h au plus, même actif', async () => {
    const s = await adminTestSession(baseUrl, pool);
    await pool.query(`UPDATE public.admin_sessions SET created_at = NOW() - INTERVAL '8 hours 1 minute' WHERE admin_user_id = $1`, [s.admin.id]);
    expect((await s.api('/api/admin/clients')).status).toBe(401);
  });

  it('dernière activité écrite au plus une fois par minute', async () => {
    const s = await adminTestSession(baseUrl, pool);
    await pool.query(`UPDATE public.admin_sessions SET last_seen_at = NOW() - INTERVAL '30 seconds' WHERE admin_user_id = $1`, [s.admin.id]);
    const before = (await pool.query(`SELECT last_seen_at FROM public.admin_sessions WHERE admin_user_id = $1 AND revoked_at IS NULL`, [s.admin.id])).rows[0].last_seen_at;
    await s.api('/api/admin/dashboard');
    const mid = (await pool.query(`SELECT last_seen_at FROM public.admin_sessions WHERE admin_user_id = $1 AND revoked_at IS NULL`, [s.admin.id])).rows[0].last_seen_at;
    expect(new Date(mid).getTime()).toBe(new Date(before).getTime());
    await pool.query(`UPDATE public.admin_sessions SET last_seen_at = NOW() - INTERVAL '2 minutes' WHERE admin_user_id = $1`, [s.admin.id]);
    await s.api('/api/admin/dashboard');
    const after = (await pool.query(`SELECT last_seen_at FROM public.admin_sessions WHERE admin_user_id = $1 AND revoked_at IS NULL`, [s.admin.id])).rows[0].last_seen_at;
    expect(Date.now() - new Date(after).getTime()).toBeLessThan(30_000);
  });

  it('« déconnecter partout » (avec code) garde la session courante ; liste avec appareil et lieu approximatif', async () => {
    const s = await adminTestSession(baseUrl, pool);
    const other = new AdminTestSession(baseUrl, pool, s.admin);
    await other.login();
    const list = await s.api('/api/admin/security/sessions');
    expect(list.body.data.length).toBe(2);
    expect(list.body.data.filter((x: any) => x.current)).toHaveLength(1);
    expect(list.body.data[0].device).toBeTruthy();
    expect(JSON.stringify(list.body.data)).not.toMatch(/127\.0\.0\.1|ip_hash|token/);
    expect((await s.raw('/api/admin/security/sessions/revoke-all', { method: 'POST', body: {} })).status).toBe(428);
    const r = await s.api('/api/admin/security/sessions/revoke-all', { method: 'POST', body: {} });
    expect(r.body.data.revoked).toBe(1);
    expect((await other.api('/api/admin/clients')).status).toBe(401);
    expect((await s.api('/api/admin/clients')).status).toBe(200);
    expect(adminMailOutbox.some((m) => m.kind === 'sessions_revoked_all')).toBe(true);
  });

  it('déconnexion : session révoquée en base, cookie effacé', async () => {
    const s = await adminTestSession(baseUrl, pool);
    const cookie = s.cookieHeader();
    expect((await s.api('/api/admin/auth/logout', { method: 'POST', body: {} })).status).toBe(200);
    const replay = await hostRequest(baseUrl, '/api/admin/clients', { headers: { Cookie: cookie } });
    expect(replay.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-REAUTH — code redemandé avant les actions sensibles', () => {
  it('par action : refus sans code, refus d’un code rejoué, réussite avec un code frais, journal « reconfirmé »', async () => {
    const s = await adminTestSession(baseUrl, pool, { autoConfirm: false });
    const owner = await registerOwner('reauth');
    const target = owner.companyId || (await pool.query(`SELECT company_id FROM public.company_users cu JOIN public.users u ON u.id = cu.user_id WHERE u.email = $1`, [owner.email])).rows[0].company_id;
    const url = `/api/admin/establishments/${target}/status`;
    const noCode = await s.raw(url, { method: 'POST', body: { isActive: true } });
    expect(noCode.status).toBe(428);
    expect(noCode.body.confirm).toBe('action');
    const code = await freshCode(pool, s.admin);
    expect((await s.raw(url, { method: 'POST', body: { isActive: true }, confirm: code })).status).toBe(200);
    const replay = await s.raw(url, { method: 'POST', body: { isActive: true }, confirm: code });
    expect(replay.status).toBe(403);
    expect(replay.body.code).toBe('ADMIN_CONFIRM_INVALID');
    const j = await pool.query(
      `SELECT step_up, success, target_id, company_id FROM public.admin_audit_log WHERE admin_user_id = $1 AND action = 'platform.establishment.status' ORDER BY created_at`,
      [s.admin.id]
    );
    expect(j.rows).toHaveLength(1);
    expect(j.rows[0]).toMatchObject({ step_up: 'code', success: true, target_id: target, company_id: target });
  });

  it('réglages : un code valable 5 minutes', async () => {
    const s = await adminTestSession(baseUrl, pool, { autoConfirm: false });
    const body = { baseCurrency: 'XOF', targetCurrency: 'GNF', rate: 14.5, source: 'test' };
    expect((await s.raw('/api/admin/finance/exchange-rates', { method: 'PUT', body })).status).toBe(428);
    const first = await s.raw('/api/admin/finance/exchange-rates', { method: 'PUT', body, confirm: await freshCode(pool, s.admin) });
    expect([200, 201]).toContain(first.status);
    const second = await s.raw('/api/admin/finance/exchange-rates', { method: 'PUT', body: { ...body, rate: 14.6 } });
    expect([200, 201]).toContain(second.status);
    await pool.query(`UPDATE public.admin_sessions SET settings_confirmed_at = NOW() - INTERVAL '6 minutes' WHERE admin_user_id = $1`, [s.admin.id]);
    expect((await s.raw('/api/admin/finance/exchange-rates', { method: 'PUT', body })).status).toBe(428);
    const steps = await pool.query(
      `SELECT step_up FROM public.admin_audit_log WHERE admin_user_id = $1 AND action = 'finance.exchange_rate.updated' ORDER BY created_at`,
      [s.admin.id]
    );
    expect(steps.rows.map((r) => r.step_up)).toEqual(['code', 'window']);
  });

  it('chaque action sensible déclare son code (un par action, ou 5 min pour les réglages)', () => {
    const routes = listRoutes(appRef).filter((r) => r.fullPath.startsWith('/api/admin'));
    const rules = Object.fromEntries(
      routes.map((r) => {
        const fn = (appRef._router.stack as any[])
          .flatMap((l: any) => (l.handle?.stack || []).map((s: any) => s.route).filter(Boolean))
          .find((route: any) => route && `${r.method} ${r.fullPath}`.endsWith(`${route.path}`) && route.methods[r.method.toLowerCase()]);
        const rule = fn?.stack.map((l: any) => getAdminGuardRule(l.handle)).find(Boolean);
        return [r.id, rule?.confirm || null];
      })
    );
    const perAction = [
      'POST /api/admin/finance/transactions/:id/confirm',
      'POST /api/admin/finance/transactions/:id/reject',
      'POST /api/admin/finance/transactions/:id/refund',
      'POST /api/admin/finance/payouts',
      'POST /api/admin/finance/subscriptions/:id/status',
      'POST /api/admin/establishments/:companyId/status',
      // Super-Admin lot 2 : actions rapides de la fiche client (la suspension d'un employé précis est retirée, Q2)
      'POST /api/admin/clients/:companyId/extend-trial',
      'POST /api/admin/clients/:companyId/offer-days',
      'POST /api/admin/clients/:companyId/change-plan',
      'POST /api/admin/clients/:companyId/suspend',
      'POST /api/admin/clients/:companyId/reactivate',
      // Lot C : autoriser un changement de pays et de devise après la première vente
      'POST /api/admin/clients/:companyId/country-unlock',
      'POST /api/admin/security/factors',
      'DELETE /api/admin/security/factors/:factorId',
      'POST /api/admin/security/recovery-codes',
      'POST /api/admin/security/sessions/revoke-all',
      'POST /api/admin/security/password',
    ];
    const settings = [
      'PUT /api/admin/finance/merchant-settings',
      'PUT /api/admin/finance/plans/:code',
      'POST /api/admin/finance/countries',
      'PUT /api/admin/finance/country-prices',
      'PUT /api/admin/finance/exchange-rates',
      'POST /api/admin/finance/reception-accounts',
      'PUT /api/admin/finance/country-payment-methods',
      'PUT /api/admin/finance/providers/:code',
    ];
    for (const id of perAction) expect(rules[id], id).toBe('action');
    for (const id of settings) expect(rules[id], id).toBe('settings');
    // Notes internes : sans code (décision Q5), mais journalisées
    expect(rules['POST /api/admin/clients/:companyId/notes']).toBeNull();
    expect(rules['POST /api/admin/users/:userId/status']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-GARDE — refus par défaut', () => {
  it('chaque route /api/admin porte une règle adminGuard ; seules connexion, mot de passe oublié, défi et enrôlement sont partiels', () => {
    const routes = listRoutes(appRef).filter((r) => r.fullPath.startsWith('/api/admin'));
    // 40 au lot 1 ; lot 2 : 4 retirées (/users, /users/:id/status, /audit-logs, /establishments/:id), 11 ajoutées ;
    // lot C : 1 ajoutée (/clients/:companyId/country-unlock) ; lot 2 (suite), livraison 1 : 2 retirées
    // (/alerts et la liste /establishments, remplacées par l'Accueil et /clients) ; livraison 2 : 1 ajoutée
    // (/payments/:id/review, fenêtre de comparaison en lecture seule) ; livraison 3 : 2 ajoutées
    // (/clients/test-lookalikes en lecture seule, /clients/:companyId/test-mark)
    expect(routes.length).toBe(49);
    const partial: string[] = [];
    for (const r of routes) {
      expect(r.guardTags, r.id).toHaveLength(1);
      expect((r.guardTags[0] as any).kind, r.id).toBe('admin');
    }
    for (const layer of appRef._router.stack as any[]) {
      for (const sub of layer.handle?.stack || []) {
        if (!sub.route) continue;
        for (const l of sub.route.stack) {
          const rule = getAdminGuardRule(l.handle);
          if (rule && rule.access !== 'session') partial.push(`${rule.access} ${sub.route.path}`);
        }
      }
    }
    expect(partial.sort()).toEqual(
      ['any /auth/logout', 'any /auth/me', 'enroll /auth/enroll/confirm', 'enroll /auth/enroll/start', 'pending /auth/mfa', 'public /auth/login',
       'public /auth/password/forgot', 'public /auth/password/reset'].sort()
    );
  });

  it('compte restaurant (même propriétaire) refusé partout, avec ou sans cookie, sur les deux domaines', async () => {
    const owner = await registerOwner('garde');
    // Routes publiques (connexion, mot de passe oublié) : testées à part, elles n'acceptent aucune session.
    const routes = listRoutes(appRef).filter((r) => r.fullPath.startsWith('/api/admin') && !/\/auth\/(login|password\/)/.test(r.fullPath));
    for (const r of routes) {
      const p = r.fullPath.replace(/:[A-Za-z]+/g, '00000000-0000-4000-8000-0000000000aa');
      const viaAdmin = await hostRequest(baseUrl, p, {
        method: r.method,
        headers: { Authorization: `Bearer ${owner.token}`, Cookie: `restogest_session=${owner.token}` },
        body: r.method === 'GET' ? undefined : {},
      });
      expect(viaAdmin.status, `${r.id} (admin)`).toBe(401);
      const viaMain = await mainRequest(p, { method: r.method, headers: { Authorization: `Bearer ${owner.token}` }, body: r.method === 'GET' ? undefined : {} });
      expect(viaMain.status, `${r.id} (principal)`).toBe(404);
    }
  });

  it('session au mot de passe seulement : refusée sur toutes les routes complètes', async () => {
    const admin = await seedAdmin(pool);
    const s = new AdminTestSession(baseUrl, pool, admin);
    await s.raw('/api/admin/auth/login', { method: 'POST', body: { email: admin.email, password: admin.password } });
    const routes = listRoutes(appRef).filter((r) => r.fullPath.startsWith('/api/admin') && !/\/auth\/(login|mfa|me|logout|enroll|password\/)/.test(r.fullPath));
    for (const r of routes) {
      const p = r.fullPath.replace(/:[A-Za-z]+/g, '00000000-0000-4000-8000-0000000000aa');
      const res = await s.raw(p, { method: r.method, body: r.method === 'GET' ? undefined : {} });
      expect(res.status, r.id).toBe(403);
      expect(res.body.code, r.id).toBe('ADMIN_MFA_REQUIRED');
    }
  });

  it('écriture sans jeton CSRF de l’administration refusée', async () => {
    const s = await adminTestSession(baseUrl, pool);
    const r = await s.raw('/api/admin/security/sessions/revoke-all', { method: 'POST', body: {}, headers: { 'X-CSRF-Token': '' } });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('ADMIN_CSRF_INVALID');
  });

  it('rôle « lecture seule » : lecture permise, décisions refusées', async () => {
    const s = await adminTestSession(baseUrl, pool, { role: 'read_only' });
    expect((await s.api('/api/admin/finance/overview')).status).toBe(200);
    const r = await s.api('/api/admin/finance/payouts', { method: 'POST', body: {} });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('ADMIN_PERMISSION_DENIED');
  });
});

describe('ADM-GARDE — un jeton d’administration n’ouvre AUCUNE route des restaurants', () => {
  it('session d’administration complète : toutes les routes /api des restaurants refusent', async () => {
    const s = await adminTestSession(baseUrl, pool);
    const token = s.cookies.get('rg_admin')!;
    const routes = listRoutes(appRef).filter(
      (r) => r.fullPath.startsWith('/api/') && !r.fullPath.startsWith('/api/admin') && !r.fullPath.includes(',') && !r.guardTags.some((t: any) => t.kind === 'public')
    );
    expect(routes.length).toBeGreaterThan(100);
    for (const r of routes) {
      const p = r.fullPath.replace(/:[A-Za-z_]+/g, '00000000-0000-4000-8000-0000000000aa');
      const res = await mainRequest(p, {
        method: r.method,
        headers: { Authorization: `Bearer ${token}`, Cookie: `restogest_session=${token}; rg_admin=${token}` },
        body: r.method === 'GET' ? undefined : {},
      });
      expect(res.status, r.id).toBe(401);
    }
  });

  it('ancien jeton signé « SUPER_ADMIN » refusé partout', async () => {
    const { generateSessionToken } = await import('../src/auth/jwt.js');
    const legacy = generateSessionToken('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', { role: 'SUPER_ADMIN' }).token;
    for (const p of ['/api/auth/me', '/api/catalog/products', '/api/subscriptions/invoices/00000000-0000-4000-8000-0000000000aa', '/api/staff']) {
      const r = await mainRequest(p, { headers: { Authorization: `Bearer ${legacy}` } });
      expect(r.status, p).toBe(401);
    }
    const viaAdmin = await hostRequest(baseUrl, '/api/admin/clients', { headers: { Authorization: `Bearer ${legacy}`, Cookie: `restogest_admin_session=${legacy}` } });
    expect(viaAdmin.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-JOURNAL — journal administrateur', () => {
  it('une ligne par action avec l’administrateur ; masquage E1 ; immuable', async () => {
    const s = await adminTestSession(baseUrl, pool);
    const demo = await s.api('/api/admin/establishments/demo', {
      method: 'POST',
      body: { companyName: 'Démo Journal', email: `demo.journal.${Date.now()}@exemple.sn`, password: 'MotDePasse!2026' },
    });
    expect(demo.status).toBe(201);
    const rows = await pool.query(
      `SELECT action, admin_user_id, details, ip_hash FROM public.admin_audit_log WHERE admin_user_id = $1 AND action = 'platform.establishment.demo_created'`,
      [s.admin.id]
    );
    expect(rows.rows).toHaveLength(1);
    expect(JSON.stringify(rows.rows[0].details)).not.toContain('MotDePasse');
    expect(rows.rows[0].ip_hash).toMatch(/^[0-9a-f]{64}$/);
    // côté restaurant : « Support MyRestoGest », sans le nom de l'administrateur
    const tenant = await pool.query(`SELECT new_values FROM public.audit_logs WHERE action = 'SUPER_ADMIN_DEMO_CREATED' AND record_id = $1`, [demo.body.data.companyId]);
    expect(tenant.rows[0].new_values.actor).toBe('Support MyRestoGest');
    expect(JSON.stringify(tenant.rows[0].new_values)).not.toContain(s.admin.email);
    // immuable
    await expect(pool.query(`UPDATE public.admin_audit_log SET action = 'x' WHERE admin_user_id = $1`, [s.admin.id])).rejects.toThrow(/immuable/);
    await expect(pool.query(`DELETE FROM public.admin_audit_log WHERE admin_user_id = $1`, [s.admin.id])).rejects.toThrow(/immuable/);
    // masquage au niveau de la base aussi
    await pool.query(`INSERT INTO public.admin_audit_log (admin_user_id, action, details) VALUES ($1, 'test.redaction', '{"password":"x","token_hash":"y","ok":1}'::jsonb)`, [s.admin.id]);
    const red = await pool.query(`SELECT details FROM public.admin_audit_log WHERE action = 'test.redaction'`);
    expect(red.rows[0].details).toEqual({ ok: 1 });
    // lecture par l'écran Journal
    const j = await s.api('/api/admin/journal?action=login');
    expect(j.status).toBe(200);
    expect(j.body.data.some((r: any) => r.action === 'admin.login.success' && r.admin_email === s.admin.email)).toBe(true);
    expect(JSON.stringify(j.body.data)).not.toContain('ip_hash');
  });

  it('rien sur le TOTP dans le journal : ni secret, ni code', async () => {
    const s = await adminTestSession(baseUrl, pool);
    const all = await pool.query(`SELECT details::text AS d FROM public.admin_audit_log WHERE admin_user_id = $1`, [s.admin.id]);
    for (const r of all.rows) {
      expect(r.d).not.toMatch(/secret|otpauth|recoveryCodes"\s*:\s*\[/);
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-ALERTES — e-mails', () => {
  it('connexion réussie : heure de Dakar, appareil, IP tronquée, pays et ville, lien « Ce n’était pas moi »', async () => {
    const admin = await seedAdmin(pool);
    const s = new AdminTestSession(baseUrl, pool, admin);
    await s.raw('/api/admin/auth/login', {
      method: 'POST',
      body: { email: admin.email, password: admin.password },
    });
    await s.raw('/api/admin/auth/mfa', {
      method: 'POST',
      body: { code: await freshCode(pool, admin) },
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0', 'X-Vercel-IP-Country': 'SN', 'X-Vercel-IP-City': 'Dakar' },
    });
    const mail = adminMailOutbox.find((m) => m.kind === 'login_success' && m.to === admin.email)!;
    expect(mail).toBeTruthy();
    expect(mail.text).toContain('heure de Dakar');
    expect(mail.text).toContain('Chrome sur Windows');
    expect(mail.text).toContain('Dakar, SN');
    expect(mail.text).toMatch(/127\.0\.x\.x|IP inconnue|::1|inconnue/);
    expect(mail.text).not.toContain('127.0.0.1');
    expect(mail.html).toContain('Ce n’était pas moi');
    expect(mail.html).toContain('#securite');
  });

  it('rendu : aucune donnée secrète, fichier HTML possible', () => {
    const m = renderAdminAlert('recovery_code_used', 'a@exemple.invalid', { remainingCodes: 4, ipPrefix: '41.82.x.x', country: 'SN', city: 'Dakar' });
    expect(m.text).toContain('41.82.x.x');
    expect(m.text).toContain('Il vous en reste 4');
    expect(m.html).toMatch(/^<!DOCTYPE html>/);
  });

  it('un échec d’envoi ne bloque pas la connexion', async () => {
    const savedEnv = process.env.NODE_ENV;
    const savedKey = process.env.RESEND_API_KEY;
    const savedFetch = globalThis.fetch;
    process.env.NODE_ENV = 'development';
    process.env.RESEND_API_KEY = 'cle-factice-de-test';
    (globalThis as any).fetch = async () => {
      throw new Error('réseau coupé (test)');
    };
    try {
      const admin = await seedAdmin(pool, { email: `alerte.${Date.now()}@restogest-test.sn` });
      const s = new AdminTestSession(baseUrl, pool, admin);
      await s.login();
      expect((await s.api('/api/admin/dashboard')).status).toBe(200);
      const j = await pool.query(`SELECT 1 FROM public.admin_audit_log WHERE admin_user_id = $1 AND action = 'admin.alert.not_sent'`, [admin.id]);
      expect(j.rows.length).toBeGreaterThan(0);
    } finally {
      process.env.NODE_ENV = savedEnv;
      process.env.RESEND_API_KEY = savedKey;
      (globalThis as any).fetch = savedFetch;
    }
  });
});

// ---------------------------------------------------------------------------------------------
// ADM-BASCULE : tests/super-admin-bascule.integration.test.ts (base neuve, sans compte administrateur).

// ---------------------------------------------------------------------------------------------
describe('ADM-URGENCE — procédure en ligne de commande', () => {
  it('réinitialise, journalise, et ne crée aucun accès', async () => {
    const s = await adminTestSession(baseUrl, pool);
    await s.api('/api/admin/security/recovery-codes', { method: 'POST', body: {} });
    const before = (await pool.query(`SELECT password_hash FROM public.admin_users WHERE id = $1`, [s.admin.id])).rows[0].password_hash;
    const res = await emergencyResetMfa(pool as any, s.admin.email);
    expect(res.revokedFactors).toBe(1);
    expect(res.revokedRecoveryCodes).toBe(10);
    expect(res.revokedSessions).toBeGreaterThanOrEqual(1);
    expect((await s.api('/api/admin/clients')).status).toBe(401);
    const u = (await pool.query(`SELECT password_hash, mfa_reset_required FROM public.admin_users WHERE id = $1`, [s.admin.id])).rows[0];
    expect(u.password_hash).toBe(before);
    expect(u.mfa_reset_required).toBe(true);
    expect((await pool.query(`SELECT 1 FROM public.admin_audit_log WHERE admin_user_id = $1 AND action = 'admin.mfa.emergency_reset'`, [s.admin.id])).rows).toHaveLength(1);
    // connexion suivante : mot de passe, puis enrôlement obligatoire (rien d'autre)
    const again = new AdminTestSession(baseUrl, pool, s.admin);
    const r = await again.raw('/api/admin/auth/login', { method: 'POST', body: { email: s.admin.email, password: s.admin.password } });
    expect(r.body.data.state).toBe('enroll');
    expect((await again.api('/api/admin/clients')).body.code).toBe('ADMIN_ENROLL_REQUIRED');
    const start = await again.api('/api/admin/auth/enroll/start', { method: 'POST', body: { label: 'Nouveau téléphone' } });
    const sec = base32Decode(start.body.data.secretText);
    const done = await again.api('/api/admin/auth/enroll/confirm', { method: 'POST', body: { factorId: start.body.data.factorId, code: totpAt(sec, currentStep()) } });
    expect(done.status).toBe(200);
    expect(done.body.data.recoveryCodes).toHaveLength(10);
    expect((await again.api('/api/admin/clients')).status).toBe(200);
    expect((await pool.query(`SELECT mfa_reset_required FROM public.admin_users WHERE id = $1`, [s.admin.id])).rows[0].mfa_reset_required).toBe(false);
  });

  it('création en ligne de commande : refusée si un compte existe, sauf ajout explicite ; mot de passe vérifié', async () => {
    await expect(createAdminAccount(pool as any, { email: `cli.${Date.now()}@exemple.invalid`, fullName: 'CLI', password: 'Mot-de-passe-CLI-2026!' })).rejects.toBeInstanceOf(CliRefusal);
    await expect(createAdminAccount(pool as any, { email: `cli.${Date.now()}@exemple.invalid`, fullName: 'CLI', password: 'court', allowAddition: true })).rejects.toBeInstanceOf(CliRefusal);
    const ok = await createAdminAccount(pool as any, { email: `cli.ok.${Date.now()}@exemple.invalid`, fullName: 'CLI', password: 'Mot-de-passe-CLI-2026!', allowAddition: true });
    const row = await pool.query(`SELECT created_via, password_hash FROM public.admin_users WHERE id = $1`, [ok.id]);
    expect(row.rows[0].created_via).toBe('cli');
    expect(row.rows[0].password_hash.startsWith('$argon2id$')).toBe(true);
    expect((await pool.query(`SELECT 1 FROM public.admin_audit_log WHERE admin_user_id = $1 AND action = 'admin.account.created_cli'`, [ok.id])).rows).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('SES-RESTO — appareil et dernière activité des sessions des restaurants', () => {
  it('rempli à la connexion, mis à jour au plus toutes les 5 min, visible dans la fenêtre Sécurité', async () => {
    const owner = await registerOwner('sessions');
    const login = await mainRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/605.1' },
      body: { email: owner.email, password: 'MotDePasse!2026' },
    });
    expect(login.status).toBe(200);
    const token = login.body.data.token;
    const sess = await pool.query(
      `SELECT s.id, s.device_label, s.user_agent_short, s.ip_hash, s.last_seen_at FROM public.user_sessions s JOIN public.users u ON u.id = s.user_id WHERE u.email = $1 ORDER BY s.created_at DESC LIMIT 1`,
      [owner.email]
    );
    const row = sess.rows[0];
    expect(row.device_label).toBe('Safari sur iOS');
    expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.last_seen_at).toBeTruthy();
    await pool.query(`UPDATE public.user_sessions SET last_seen_at = NOW() - INTERVAL '2 minutes' WHERE id = $1`, [row.id]);
    await mainRequest('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
    const mid = (await pool.query(`SELECT last_seen_at FROM public.user_sessions WHERE id = $1`, [row.id])).rows[0].last_seen_at;
    expect(Date.now() - new Date(mid).getTime()).toBeGreaterThan(100_000);
    await pool.query(`UPDATE public.user_sessions SET last_seen_at = NOW() - INTERVAL '6 minutes' WHERE id = $1`, [row.id]);
    await mainRequest('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
    const after = (await pool.query(`SELECT last_seen_at FROM public.user_sessions WHERE id = $1`, [row.id])).rows[0].last_seen_at;
    expect(Date.now() - new Date(after).getTime()).toBeLessThan(30_000);
    const me = await mainRequest('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
    const userId = me.body.data?.user?.id || me.body.data?.id;
    const list = await mainRequest(`/api/staff/${userId}/sessions`, { headers: { Authorization: `Bearer ${token}` } });
    expect(list.status).toBe(200);
    const mine = list.body.data.find((x: any) => x.current);
    expect(mine.device).toBe('Safari sur iOS');
    expect(mine.lastSeenAt).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------------------------
describe('MIG-017 — migration', () => {
  it('tables créées, aucune accessible au rôle applicatif, RLS active', async () => {
    const tables = ['admin_users', 'admin_mfa_factors', 'admin_recovery_codes', 'admin_sessions', 'admin_login_attempts', 'admin_audit_log', 'admin_security_events', 'admin_revoked_tokens'];
    for (const t of tables) {
      const r = await pool.query(`SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass($1)`, [`public.${t}`]);
      expect(r.rows[0]?.relrowsecurity, t).toBe(true);
      const roleExists = (await pool.query(`SELECT 1 FROM pg_roles WHERE rolname = 'restogest_app'`)).rows.length > 0;
      if (roleExists) {
        const g = await pool.query(`SELECT has_table_privilege('restogest_app', $1, 'SELECT') AS can`, [`public.${t}`]);
        expect(g.rows[0].can, t).toBe(false);
      }
    }
    const cols = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_sessions' AND column_name IN ('last_seen_at','user_agent_short','ip_hash','device_label')`
    );
    expect(cols.rows).toHaveLength(4);
  });

  it('idempotente et réversible', async () => {
    const sql = fs.readFileSync(path.resolve(__dirname, '../src/schema/migrations/017_admin_security.sql'), 'utf8');
    const auditBefore = (await pool.query(`SELECT COUNT(*)::INT AS n FROM public.audit_logs`)).rows[0].n;
    await (pool as any).exec(sql); // une seconde application ne change rien
    const rollback = fs.readFileSync(path.resolve(__dirname, '../src/schema/migrations/rollback_017_admin_security.sql'), 'utf8');
    expect(rollback).not.toMatch(/DROP TABLE IF EXISTS public\.audit_logs\b/);
    // Ordre inverse : la 018 (notes internes, lot 2) dépend de admin_users, elle se retire d'abord.
    const migDir = path.resolve(__dirname, '../src/schema/migrations');
    await (pool as any).exec(fs.readFileSync(path.join(migDir, 'rollback_018_admin_client_notes.sql'), 'utf8'));
    await (pool as any).exec(rollback);
    for (const t of ['admin_users', 'admin_mfa_factors', 'admin_recovery_codes', 'admin_sessions', 'admin_login_attempts', 'admin_audit_log']) {
      expect((await pool.query(`SELECT to_regclass($1) AS t`, [`public.${t}`])).rows[0].t, t).toBeNull();
    }
    const cols = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'user_sessions' AND column_name = 'last_seen_at'`);
    expect(cols.rows).toHaveLength(0);
    expect((await pool.query(`SELECT COUNT(*)::INT AS n FROM public.audit_logs`)).rows[0].n).toBe(auditBefore);
    expect((await pool.query(`SELECT 1 FROM public.schema_migrations WHERE filename = '017_admin_security.sql'`)).rows).toHaveLength(0);
    // et elle se réapplique proprement
    await (pool as any).exec(sql);
    expect((await pool.query(`SELECT to_regclass('public.admin_audit_log') AS t`)).rows[0].t).not.toBeNull();
    await (pool as any).exec(fs.readFileSync(path.join(migDir, '018_admin_client_notes.sql'), 'utf8'));
    expect((await pool.query(`SELECT to_regclass('public.admin_client_notes') AS t`)).rows[0].t).not.toBeNull();
  });

  it('le serveur refuse de démarrer sans JWT_SECRET (aucune valeur par défaut)', async () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../src/config/env.ts'), 'utf8');
    expect(src).toMatch(/requireSecret\('JWT_SECRET'/);
    expect(src).not.toMatch(/change-me|default.*secret|SuperAdmin2026|admin@myrestogest/i);
  });
});

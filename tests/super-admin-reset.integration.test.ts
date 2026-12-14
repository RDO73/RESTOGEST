import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { AdminTestSession, adminTestSession, freshCode, hostRequest, seedAdmin, type SeededAdmin } from './helpers/admin-session.js';
import type { RenderedAdminMail } from '../src/admin/mail-render.js';

/**
 * Super-Admin lot 1 — compléments demandés le 14/12/2026 avant la préprod :
 *  ADM-OUBLI     « Mot de passe oublié » (lien 30 min à usage unique + code TOTP ou code de secours)
 *  ADM-MDP       « Changer mon mot de passe » (ancien mot de passe + code TOTP)
 *  ADM-SEPARE    compte administrateur et compte restaurant de MÊME adresse : totalement séparés
 *  ADM-FINANCES  page « Finances » du propriétaire intacte ; finances plateforme sous /api/admin/finance
 */

let adminMailOutbox: RenderedAdminMail[] = [];
let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let pool: IDbPool;

const RESTO_PASSWORD = 'MotDePasse!2026';

function mainRequest(endpoint: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return hostRequest(baseUrl, endpoint, { ...opts, host: '127.0.0.1' });
}

function adminRequest(endpoint: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return hostRequest(baseUrl, endpoint, opts);
}

async function registerOwner(label: string, email?: string) {
  const mail = email || `proprio.${label}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@exemple.sn`;
  const res = await mainRequest('/api/auth/register', {
    method: 'POST',
    body: { companyName: `Resto ${label}`, businessType: 'restaurant', email: mail, password: RESTO_PASSWORD, fullName: 'Propriétaire Test', currency: 'XOF', acceptTerms: true },
  });
  if (res.status >= 300) throw new Error(`inscription : ${res.status} ${res.text}`);
  return { email: mail, token: res.body.data.token as string };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Jeton contenu dans le dernier e-mail « lien de réinitialisation » envoyé à cette adresse. */
function lastResetToken(email: string): string | null {
  const mail = [...adminMailOutbox].reverse().find((m) => m.kind === 'password_reset_link' && m.to === email);
  const m = mail ? /#reinitialiser=([A-Za-z0-9_\-%]+)/.exec(mail.text) : null;
  return m ? decodeURIComponent(m[1]) : null;
}

async function requestLink(admin: SeededAdmin): Promise<string> {
  const r = await adminRequest('/api/admin/auth/password/forgot', { method: 'POST', body: { email: admin.email } });
  expect(r.status).toBe(200);
  const token = lastResetToken(admin.email);
  expect(token).toBeTruthy();
  return token!;
}

async function adminCredentialsHash(id: string): Promise<string> {
  return (await pool.query(`SELECT password_hash FROM public.admin_users WHERE id = $1`, [id])).rows[0].password_hash;
}

async function restoCredentialsHash(email: string): Promise<string> {
  return (
    await pool.query(
      `SELECT c.password_hash FROM public.user_credentials c JOIN public.users u ON u.id = c.user_id WHERE LOWER(u.email) = $1`,
      [email.toLowerCase()]
    )
  ).rows[0].password_hash;
}

beforeAll(async () => {
  process.env.DATABASE_TYPE = 'embedded';
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-sa-reset-'));
  process.env.PGLITE_DATA_DIR = tempDataDir;
  const [{ app }, { adminPool }, { applyMigrations }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
  ]);
  adminMailOutbox = (await import('../src/admin/mailer.js')).adminMailOutbox;
  pool = adminPool;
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

beforeEach(async () => {
  adminMailOutbox.length = 0;
  // Tous les tests partent de 127.0.0.1 : la limite par adresse IP (10 demandes de lien par heure)
  // est remise à zéro entre les tests ; elle a son propre test ci-dessous.
  await pool.query(`DELETE FROM public.admin_login_attempts WHERE kind = 'reset_request'`);
});

// ---------------------------------------------------------------------------------------------
describe('ADM-OUBLI — mot de passe oublié de l’administration', () => {
  it('même réponse (statut, texte, durée minimale) que l’adresse existe ou non ; lien envoyé seulement au compte existant', async () => {
    const admin = await seedAdmin(pool);
    const t0 = Date.now();
    const known = await adminRequest('/api/admin/auth/password/forgot', { method: 'POST', body: { email: admin.email } });
    const t1 = Date.now();
    const unknown = await adminRequest('/api/admin/auth/password/forgot', { method: 'POST', body: { email: 'personne.inconnue@exemple.invalid' } });
    const t2 = Date.now();
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(unknown.body).toEqual(known.body);
    expect(JSON.stringify(known.body)).not.toMatch(/reinitialiser|token/i);
    expect(t1 - t0).toBeGreaterThanOrEqual(750);
    expect(t2 - t1).toBeGreaterThanOrEqual(750);
    expect(known.setCookies.length).toBe(0);
    expect(adminMailOutbox.filter((m) => m.kind === 'password_reset_link').map((m) => m.to)).toEqual([admin.email]);
    const mail = adminMailOutbox.find((m) => m.kind === 'password_reset_link')!;
    expect(mail.text).toMatch(/30 minutes/);
    expect(mail.text).toMatch(/code de votre application d’authentification/);
    // seule l'empreinte du jeton est stockée
    const token = lastResetToken(admin.email)!;
    const rows = await pool.query(`SELECT token_hash, expires_at, created_at FROM public.admin_password_resets WHERE admin_user_id = $1`, [admin.id]);
    expect(rows.rows.length).toBe(1);
    expect(rows.rows[0].token_hash).not.toBe(token);
    const minutes = (new Date(rows.rows[0].expires_at).getTime() - new Date(rows.rows[0].created_at).getTime()) / 60000;
    expect(Math.round(minutes)).toBe(30);
  });

  it('le lien SEUL ne suffit jamais : sans code valide, le mot de passe ne change pas ; 5 codes faux annulent le lien', async () => {
    const admin = await seedAdmin(pool);
    const before = await adminCredentialsHash(admin.id);
    const token = await requestLink(admin);
    const noCode = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token, newPassword: 'Nouveau-Secret-Admin-2027' } });
    expect(noCode.status).toBe(400);
    for (let i = 1; i <= 4; i += 1) {
      const r = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token, code: '000000', newPassword: 'Nouveau-Secret-Admin-2027' } });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('ADMIN_MFA_INVALID');
      expect(r.body.remainingAttempts).toBe(5 - i);
    }
    const fifth = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token, code: '000000', newPassword: 'Nouveau-Secret-Admin-2027' } });
    expect(fifth.body.code).toBe('ADMIN_RESET_LINK_INVALID');
    // même avec un bon code ensuite, le lien est mort
    const late = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token, code: await freshCode(pool, admin), newPassword: 'Nouveau-Secret-Admin-2027' } });
    expect(late.body.code).toBe('ADMIN_RESET_LINK_INVALID');
    expect(await adminCredentialsHash(admin.id)).toBe(before);
  });

  it('lien + code TOTP : mot de passe changé, TOUTES les sessions fermées, double authentification inchangée, alerte et journal', async () => {
    const admin = await seedAdmin(pool);
    const s1 = new AdminTestSession(baseUrl, pool, admin);
    await s1.login();
    const s2 = new AdminTestSession(baseUrl, pool, admin);
    await s2.login();
    const factorsBefore = (await pool.query(`SELECT id, secret_ciphertext FROM public.admin_mfa_factors WHERE admin_user_id = $1 AND revoked_at IS NULL`, [admin.id])).rows;

    const token = await requestLink(admin);
    const newPassword = 'Nouveau-Secret-Admin-2027';
    // mot de passe trop faible : refusé AVANT de consommer le code
    const weak = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token, code: await freshCode(pool, admin), newPassword: 'court' } });
    expect(weak.status).toBe(400);
    expect(weak.body.code).toBe('ADMIN_PASSWORD_WEAK');

    const ok = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token, code: await freshCode(pool, admin), newPassword } });
    expect(ok.status).toBe(200);
    expect(ok.body.data.sessionsClosed).toBeGreaterThanOrEqual(2);
    expect((await s1.raw('/api/admin/auth/me')).status).toBe(401);
    expect((await s2.raw('/api/admin/auth/me')).status).toBe(401);

    // usage unique
    const again = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token, code: await freshCode(pool, admin), newPassword: 'Encore-Autre-Secret-2028' } });
    expect(again.body.code).toBe('ADMIN_RESET_LINK_INVALID');

    // double authentification jamais réinitialisée par ce moyen
    const factorsAfter = (await pool.query(`SELECT id, secret_ciphertext FROM public.admin_mfa_factors WHERE admin_user_id = $1 AND revoked_at IS NULL`, [admin.id])).rows;
    expect(factorsAfter).toEqual(factorsBefore);
    const flags = (await pool.query(`SELECT mfa_reset_required FROM public.admin_users WHERE id = $1`, [admin.id])).rows[0];
    expect(flags.mfa_reset_required).toBe(false);

    // ancien mot de passe refusé ; le nouveau mène au code (pas à un nouvel enrôlement)
    const oldLogin = await adminRequest('/api/admin/auth/login', { method: 'POST', body: { email: admin.email, password: admin.password } });
    expect(oldLogin.status).toBe(401);
    const s3 = new AdminTestSession(baseUrl, pool, { ...admin, password: newPassword });
    await s3.login();
    expect((await s3.raw('/api/admin/auth/me')).body.data.state).toBe('active');

    expect(adminMailOutbox.some((m) => m.kind === 'password_reset_done' && m.to === admin.email)).toBe(true);
    const done = adminMailOutbox.find((m) => m.kind === 'password_reset_done')!;
    expect(done.text).not.toContain(newPassword);
    const journal = (await pool.query(`SELECT action, details FROM public.admin_audit_log WHERE admin_user_id = $1 ORDER BY created_at`, [admin.id])).rows;
    const actions = journal.map((r: any) => r.action);
    expect(actions).toContain('admin.password.reset_requested');
    expect(actions).toContain('admin.password.reset_completed');
    expect(JSON.stringify(journal)).not.toContain(newPassword);
    expect(JSON.stringify(journal)).not.toContain(token);
  });

  it('un code de secours remplace le code TOTP (consommé, alerte « code de secours utilisé »)', async () => {
    const admin = await seedAdmin(pool);
    const s = new AdminTestSession(baseUrl, pool, admin);
    await s.login();
    const gen = await s.api('/api/admin/security/recovery-codes', { method: 'POST' });
    expect(gen.status).toBe(200);
    const recovery = gen.body.data.recoveryCodes[0] as string;
    const token = await requestLink(admin);
    const ok = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token, code: recovery, newPassword: 'Secours-Nouveau-Secret-2027' } });
    expect(ok.status).toBe(200);
    expect(adminMailOutbox.some((m) => m.kind === 'recovery_code_used')).toBe(true);
    // le même code de secours ne sert plus
    const token2 = await requestLink(admin);
    const reuse = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token: token2, code: recovery, newPassword: 'Autre-Nouveau-Secret-2028' } });
    expect(reuse.body.code).toBe('ADMIN_MFA_INVALID');
  });

  it('lien expiré, ou nouveau lien demandé : l’ancien ne fonctionne plus', async () => {
    const admin = await seedAdmin(pool);
    const first = await requestLink(admin);
    const second = await requestLink(admin);
    const r1 = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token: first, code: await freshCode(pool, admin), newPassword: 'Nouveau-Secret-Admin-2027' } });
    expect(r1.body.code).toBe('ADMIN_RESET_LINK_INVALID');
    await pool.query(`UPDATE public.admin_password_resets SET expires_at = NOW() - INTERVAL '1 minute' WHERE admin_user_id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING id`, [admin.id]);
    const r2 = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token: second, code: await freshCode(pool, admin), newPassword: 'Nouveau-Secret-Admin-2027' } });
    expect(r2.body.code).toBe('ADMIN_RESET_LINK_INVALID');
  });

  it('compte sans double authentification active : refus (procédure d’urgence), jamais de changement par e-mail seul', async () => {
    const admin = await seedAdmin(pool, { enrolled: false });
    const before = await adminCredentialsHash(admin.id);
    const token = await requestLink(admin);
    const r = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token, code: '123456', newPassword: 'Nouveau-Secret-Admin-2027' } });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('ADMIN_RESET_NEEDS_MFA');
    expect(await adminCredentialsHash(admin.id)).toBe(before);
  });

  it('3 liens par heure et par compte : au-delà, même réponse mais aucun e-mail', async () => {
    const admin = await seedAdmin(pool);
    for (let i = 0; i < 3; i += 1) await requestLink(admin);
    adminMailOutbox.length = 0;
    const fourth = await adminRequest('/api/admin/auth/password/forgot', { method: 'POST', body: { email: admin.email } });
    expect(fourth.status).toBe(200);
    expect(adminMailOutbox.length).toBe(0);
  });

  it('10 demandes par heure et par adresse IP : au-delà, même réponse mais aucun e-mail', async () => {
    const admin = await seedAdmin(pool);
    for (let i = 0; i < 10; i += 1) {
      await adminRequest('/api/admin/auth/password/forgot', { method: 'POST', body: { email: `inconnu.${i}@exemple.invalid` } });
    }
    adminMailOutbox.length = 0;
    const r = await adminRequest('/api/admin/auth/password/forgot', { method: 'POST', body: { email: admin.email } });
    expect(r.status).toBe(200);
    expect(adminMailOutbox.length).toBe(0);
    const j = await pool.query(`SELECT COUNT(*)::INT AS n FROM public.admin_audit_log WHERE action = 'admin.password.reset_throttled'`);
    expect(j.rows[0].n).toBeGreaterThanOrEqual(1);
  }, 30000);

  it('routes absentes du domaine principal (404)', async () => {
    expect((await mainRequest('/api/admin/auth/password/forgot', { method: 'POST', body: { email: 'a@exemple.invalid' } })).status).toBe(404);
    expect((await mainRequest('/api/admin/auth/password/reset', { method: 'POST', body: {} })).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-MDP — changer mon mot de passe (ancien mot de passe + code TOTP)', () => {
  it('sans code : 428 ; ancien mot de passe faux : refus ; sinon changé, autres sessions fermées, alerte', async () => {
    const s = await adminTestSession(baseUrl, pool, { autoConfirm: false });
    const other = new AdminTestSession(baseUrl, pool, s.admin);
    await other.login();
    const newPassword = 'Change-Mon-Secret-Admin-2027';

    const noCode = await s.raw('/api/admin/security/password', { method: 'POST', body: { currentPassword: s.admin.password, newPassword } });
    expect(noCode.status).toBe(428);
    expect(noCode.body.code).toBe('ADMIN_CONFIRM_REQUIRED');

    const badCode = await s.raw('/api/admin/security/password', { method: 'POST', body: { currentPassword: s.admin.password, newPassword }, confirm: '000000' });
    expect(badCode.status).toBe(403);

    const wrongCurrent = await s.raw('/api/admin/security/password', {
      method: 'POST',
      body: { currentPassword: 'Pas-Le-Bon-Mot-De-Passe-1', newPassword },
      confirm: await freshCode(pool, s.admin),
    });
    expect(wrongCurrent.status).toBe(400);
    expect(wrongCurrent.body.code).toBe('ADMIN_PASSWORD_INVALID');

    const ok = await s.raw('/api/admin/security/password', {
      method: 'POST',
      body: { currentPassword: s.admin.password, newPassword },
      confirm: await freshCode(pool, s.admin),
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.otherSessionsRevoked).toBeGreaterThanOrEqual(1);
    expect((await s.raw('/api/admin/auth/me')).status).toBe(200);
    expect((await other.raw('/api/admin/auth/me')).status).toBe(401);
    expect(adminMailOutbox.some((m) => m.kind === 'password_changed')).toBe(true);
    const relog = new AdminTestSession(baseUrl, pool, { ...s.admin, password: newPassword });
    await relog.login();
  });
});

describe('ADM-JOURNAL — une seule ligne par action', () => {
  it('déconnexion : une seule ligne admin.logout (pas de doublon automatique)', async () => {
    const s = await adminTestSession(baseUrl, pool);
    expect((await s.raw('/api/admin/auth/logout', { method: 'POST' })).status).toBe(200);
    const r = await pool.query(`SELECT action FROM public.admin_audit_log WHERE admin_user_id = $1 AND action ILIKE '%logout%'`, [s.admin.id]);
    expect(r.rows.map((x: any) => x.action)).toEqual(['admin.logout']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-SEPARE — compte administrateur et compte restaurant de même adresse', () => {
  async function pair(label: string) {
    const email = `meme.adresse.${label}.${Date.now()}@exemple.sn`;
    const owner = await registerOwner(label, email);
    const admin = await seedAdmin(pool, { email });
    const userId = (await pool.query(`SELECT id FROM public.users WHERE LOWER(email) = $1`, [email])).rows[0].id as string;
    return { email, owner, admin, userId };
  }

  it('connexion : chaque mot de passe n’ouvre que son propre espace ; chaque session n’est reconnue que par son espace', async () => {
    const { email, owner, admin } = await pair('connexion');
    // mot de passe du restaurant sur l'administration, et inversement : refusés
    expect((await adminRequest('/api/admin/auth/login', { method: 'POST', body: { email, password: RESTO_PASSWORD } })).status).toBe(401);
    expect((await mainRequest('/api/auth/login', { method: 'POST', body: { email, password: admin.password } })).status).toBe(401);
    // chacun avec le sien : accepté
    const s = new AdminTestSession(baseUrl, pool, admin);
    await s.login();
    const resto = await mainRequest('/api/auth/login', { method: 'POST', body: { email, password: RESTO_PASSWORD } });
    expect(resto.status).toBe(200);
    // la session restaurant n'ouvre pas l'administration ; la session admin n'ouvre pas le restaurant
    const adminCookie = s.cookieHeader();
    expect((await adminRequest('/api/admin/auth/me', { headers: { ...bearer(owner.token), Cookie: `restogest_session=${owner.token}` } })).status).toBe(401);
    expect((await mainRequest('/api/auth/me', { headers: { Cookie: adminCookie } })).status).toBe(401);
    expect((await mainRequest('/api/auth/me', { headers: bearer(owner.token) })).status).toBe(200);
  });

  it('mot de passe oublié du RESTAURANT : ne touche jamais le compte administrateur (ni lien admin, ni e-mail admin, ni sessions admin)', async () => {
    const { email, owner, admin, userId } = await pair('oubli-resto');
    const s = new AdminTestSession(baseUrl, pool, admin);
    await s.login();
    adminMailOutbox.length = 0; // alerte « connexion réussie » de la session admin ouverte ci-dessus
    const adminHashBefore = await adminCredentialsHash(admin.id);

    const forgot = await mainRequest('/api/auth/forgot-password', { method: 'POST', body: { email } });
    expect(forgot.status).toBe(200);
    expect((await pool.query(`SELECT COUNT(*)::INT AS n FROM public.password_reset_tokens WHERE user_id = $1`, [userId])).rows[0].n).toBe(1);
    expect((await pool.query(`SELECT COUNT(*)::INT AS n FROM public.admin_password_resets WHERE admin_user_id = $1`, [admin.id])).rows[0].n).toBe(0);
    expect(adminMailOutbox.length).toBe(0);

    // réinitialisation complète côté restaurant (jeton connu, posé comme le ferait l'e-mail)
    const raw = crypto.randomBytes(32).toString('hex');
    await pool.query(`UPDATE public.password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL RETURNING id`, [userId]);
    await pool.query(
      `INSERT INTO public.password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '30 minutes') RETURNING id`,
      [userId, crypto.createHash('sha256').update(raw).digest('hex')]
    );
    const reset = await mainRequest('/api/auth/reset-password', { method: 'POST', body: { token: raw, newPassword: 'Resto-Nouveau-2027!' } });
    expect(reset.status).toBe(200);
    expect((await mainRequest('/api/auth/me', { headers: bearer(owner.token) })).status).toBe(401); // sessions restaurant fermées

    expect(await adminCredentialsHash(admin.id)).toBe(adminHashBefore);
    expect((await s.raw('/api/admin/auth/me')).status).toBe(200); // session admin intacte
    expect(adminMailOutbox.length).toBe(0);
    // le lien du restaurant n'est pas accepté par l'administration
    expect((await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token: raw, code: await freshCode(pool, admin), newPassword: 'Nouveau-Secret-Admin-2027' } })).body.code).toBe('ADMIN_RESET_LINK_INVALID');
  });

  it('mot de passe oublié de l’ADMINISTRATION : ne touche jamais le compte restaurant (ni jeton, ni mot de passe, ni sessions)', async () => {
    const { email, owner, admin, userId } = await pair('oubli-admin');
    const restoHashBefore = await restoCredentialsHash(email);
    const token = await requestLink(admin);
    expect((await pool.query(`SELECT COUNT(*)::INT AS n FROM public.password_reset_tokens WHERE user_id = $1`, [userId])).rows[0].n).toBe(0);
    // le lien admin n'est pas accepté par le restaurant
    expect((await mainRequest('/api/auth/reset-password', { method: 'POST', body: { token, newPassword: 'Resto-Nouveau-2027!' } })).status).toBe(400);

    const ok = await adminRequest('/api/admin/auth/password/reset', { method: 'POST', body: { token, code: await freshCode(pool, admin), newPassword: 'Nouveau-Secret-Admin-2027' } });
    expect(ok.status).toBe(200);
    expect(await restoCredentialsHash(email)).toBe(restoHashBefore);
    expect((await mainRequest('/api/auth/me', { headers: bearer(owner.token) })).status).toBe(200); // session restaurant intacte
    expect((await mainRequest('/api/auth/login', { method: 'POST', body: { email, password: RESTO_PASSWORD } })).status).toBe(200);
    // les e-mails d'alerte admin ne partent qu'à cause des actions admin
    expect(adminMailOutbox.map((m) => m.kind).sort()).toEqual(['password_reset_done', 'password_reset_link']);
  });

  it('verrouillage et fermeture des sessions : propres à chaque espace', async () => {
    const { email, owner, admin } = await pair('verrou');
    // compte administrateur verrouillé : le restaurant se connecte normalement
    await pool.query(`UPDATE public.admin_users SET locked_until = NOW() + INTERVAL '15 minutes' WHERE id = $1 RETURNING id`, [admin.id]);
    expect((await adminRequest('/api/admin/auth/login', { method: 'POST', body: { email, password: admin.password } })).status).toBe(423);
    expect((await mainRequest('/api/auth/login', { method: 'POST', body: { email, password: RESTO_PASSWORD } })).status).toBe(200);
    await pool.query(`UPDATE public.admin_users SET locked_until = NULL WHERE id = $1 RETURNING id`, [admin.id]);

    // « Déconnecter partout » côté admin : la session restaurant reste ouverte
    const s = new AdminTestSession(baseUrl, pool, admin);
    await s.login();
    const all = await s.api('/api/admin/security/sessions/revoke-all', { method: 'POST' });
    expect(all.status).toBe(200);
    expect((await mainRequest('/api/auth/me', { headers: bearer(owner.token) })).status).toBe(200);
    // déconnexion restaurant : la session admin reste ouverte
    expect((await mainRequest('/api/auth/logout', { method: 'POST', headers: bearer(owner.token) })).status).toBeLessThan(300);
    expect((await s.raw('/api/admin/auth/me')).status).toBe(200);
    // les comptes sont dans des tables distinctes
    const crossed = await pool.query(`SELECT COUNT(*)::INT AS n FROM public.user_sessions us JOIN public.admin_users au ON au.id = us.user_id`);
    expect(crossed.rows[0].n).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
describe('ADM-FINANCES — page Finances du propriétaire et finances de la plateforme', () => {
  it('la page « Finances » de l’espace propriétaire (étape 3A) fonctionne toujours, et seulement sur le domaine principal', async () => {
    const owner = await registerOwner('finances');
    const r = await mainRequest('/api/overview/finance', { headers: bearer(owner.token) });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect((await adminRequest('/api/overview/finance', { headers: bearer(owner.token) })).status).toBe(404);
  });

  it('le Super-Admin voit les paiements et factures d’abonnement de TOUS les clients via /api/admin/finance/*', async () => {
    const a = await registerOwner('fin-a');
    const b = await registerOwner('fin-b');
    const txIds: string[] = [];
    for (const [o, ref] of [[a, 'WAVE-A-1'], [b, 'WAVE-B-1']] as const) {
      const tx = await mainRequest('/api/subscriptions/transactions', {
        method: 'POST',
        headers: bearer(o.token),
        body: { countryCode: 'SN', planCode: 'PRO', billingPeriod: 'monthly', paymentMethod: 'wave', providerCode: 'manual_wave_sn', payerPhone: '+221771234567', manualReference: ref },
      });
      expect(tx.status).toBe(201);
      txIds.push(tx.body.data.transaction.id);
    }
    const sa = await adminTestSession(baseUrl, pool);
    for (const id of txIds) {
      const c = await sa.api(`/api/admin/finance/transactions/${id}/confirm`, { method: 'POST', body: { note: 'Vérifié (test)' } });
      expect(c.status).toBe(200);
    }
    const ov = await sa.api('/api/admin/finance/overview');
    expect(ov.status).toBe(200);
    const txs = ov.body.data.transactions.filter((t: any) => txIds.includes(t.id));
    expect(txs.length).toBe(2);
    expect(new Set(txs.map((t: any) => t.company_id)).size).toBe(2);
    const invoiceCompanies = new Set(ov.body.data.invoices.filter((i: any) => txs.some((t: any) => t.company_id === i.company_id)).map((i: any) => i.company_id));
    expect(invoiceCompanies.size).toBe(2);
    // anciennes adresses : 404 partout
    expect((await hostRequest(baseUrl, '/api/subscriptions/admin/overview', { headers: { Cookie: sa.cookieHeader() } })).status).toBe(404);
    expect((await mainRequest('/api/subscriptions/admin/overview', { headers: { Cookie: sa.cookieHeader() } })).status).toBe(404);
  });

  it('fenêtre de reconfirmation : son message d’erreur survit aux envois (pas de classe field-error, retirée par form-errors.js)', () => {
    const html = fs.readFileSync(path.resolve('src/admin-ui/index.html'), 'utf8');
    const tag = /<p id="sa-confirm-error"[^>]*>/.exec(html)?.[0] || '';
    expect(tag).not.toBe('');
    expect(tag).not.toMatch(/class="[^"]*\bfield-error\b/);
  });

  it('l’interface d’administration n’appelle plus aucune adresse /api/subscriptions/admin/*', () => {
    for (const f of ['src/admin-ui/admin.js', 'src/admin-ui/admin-core.js', 'src/admin-ui/index.html']) {
      expect(fs.readFileSync(path.resolve(f), 'utf8')).not.toMatch(/\/api\/subscriptions\/admin/);
    }
  });
});

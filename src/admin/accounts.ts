import type { Request, Response } from 'express';
import { adminPool, type IDbClient } from '../db/pool.js';
import { ADMIN_LIMITS, adminCookieNames } from './config.js';
import { generateSessionSecret, hashSessionSecret, randomCsrfToken } from './crypto.js';
import type { RequestOrigin } from './device.js';

type Db = Pick<IDbClient, 'query'>;

export { adminPasswordProblem, hashAdminPassword, verifyAdminPassword } from './passwords.js';

// ---------------------------------------------------------------------------------------------
// Comptes
// ---------------------------------------------------------------------------------------------
export interface AdminUserRow {
  id: string;
  email: string;
  full_name: string;
  password_hash: string;
  role: string;
  is_active: boolean;
  mfa_reset_required: boolean;
  locked_until: Date | null;
}

export async function findAdminByEmail(email: string, db: Db = adminPool): Promise<AdminUserRow | null> {
  const r = await db.query(
    `SELECT id, email, full_name, password_hash, role, is_active, mfa_reset_required, locked_until
       FROM public.admin_users WHERE email = $1 LIMIT 1`,
    [email.trim().toLowerCase()]
  );
  return r.rows[0] || null;
}

export async function countAdmins(db: Db = adminPool): Promise<number> {
  const r = await db.query(`SELECT COUNT(*)::INT AS n FROM public.admin_users`);
  return Number(r.rows[0]?.n || 0);
}

export async function confirmedFactorCount(adminUserId: string, db: Db = adminPool): Promise<number> {
  const r = await db.query(
    `SELECT COUNT(*)::INT AS n FROM public.admin_mfa_factors
      WHERE admin_user_id = $1 AND confirmed_at IS NOT NULL AND revoked_at IS NULL`,
    [adminUserId]
  );
  return Number(r.rows[0]?.n || 0);
}

// ---------------------------------------------------------------------------------------------
// Tentatives et verrouillage — en base, partagés entre les instances (Q3)
// ---------------------------------------------------------------------------------------------
export async function emailHash(email: string, db: Db = adminPool): Promise<string | null> {
  const r = await db.query(`SELECT public.app_ip_hash($1) AS h`, [`admin-email:${email.trim().toLowerCase()}`]);
  return r.rows[0]?.h || null;
}

export async function recordAttempt(
  opts: { kind: 'password' | 'mfa' | 'alert_failures' | 'alert_lock' | 'reset_request'; success: boolean; adminUserId?: string | null; emailHash?: string | null; ip?: string | null },
  db: Db = adminPool
): Promise<void> {
  await db.query(
    `INSERT INTO public.admin_login_attempts (kind, success, admin_user_id, email_hash, ip_hash)
     VALUES ($1, $2, $3, $4, public.app_ip_hash($5))`,
    [opts.kind, opts.success, opts.adminUserId || null, opts.emailHash || null, opts.ip || null]
  );
}

/** Échecs (mot de passe + code) sur le compte depuis 15 min, remis à zéro par une connexion réussie. */
export async function recentFailures(key: { adminUserId?: string | null; emailHash?: string | null }, db: Db = adminPool): Promise<number> {
  const r = await db.query(
    `WITH scope AS (
       SELECT * FROM public.admin_login_attempts
        WHERE created_at > NOW() - make_interval(secs => $3::double precision)
          AND ((($1::uuid) IS NOT NULL AND admin_user_id = $1::uuid) OR (($2::text) IS NOT NULL AND email_hash = $2::text))
     ), last_ok AS (
       SELECT MAX(created_at) AS t FROM scope WHERE success AND kind = 'mfa'
     )
     SELECT COUNT(*)::INT AS n FROM scope, last_ok
      WHERE NOT scope.success AND scope.kind IN ('password', 'mfa')
        AND (last_ok.t IS NULL OR scope.created_at > last_ok.t)`,
    [key.adminUserId || null, key.emailHash || null, ADMIN_LIMITS.failureWindowMs / 1000]
  );
  return Number(r.rows[0]?.n || 0);
}

export async function recentIpFailures(ip: string | null, db: Db = adminPool): Promise<number> {
  if (!ip) return 0;
  const r = await db.query(
    `SELECT COUNT(*)::INT AS n FROM public.admin_login_attempts
      WHERE ip_hash = public.app_ip_hash($1) AND NOT success AND kind IN ('password', 'mfa')
        AND created_at > NOW() - make_interval(secs => $2::double precision)`,
    [ip, ADMIN_LIMITS.failureWindowMs / 1000]
  );
  return Number(r.rows[0]?.n || 0);
}

export async function alertSentRecently(kind: 'alert_failures' | 'alert_lock', key: { adminUserId?: string | null; emailHash?: string | null }, db: Db = adminPool): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM public.admin_login_attempts
      WHERE kind = $1 AND created_at > NOW() - make_interval(secs => $4::double precision)
        AND ((($2::uuid) IS NOT NULL AND admin_user_id = $2::uuid) OR (($3::text) IS NOT NULL AND email_hash = $3::text))
      LIMIT 1`,
    [kind, key.adminUserId || null, key.emailHash || null, ADMIN_LIMITS.failureWindowMs / 1000]
  );
  return r.rows.length > 0;
}

// ---------------------------------------------------------------------------------------------
// Sessions (admin_sessions) : jeton opaque, empreinte seule en base
// ---------------------------------------------------------------------------------------------
export type AdminSessionState = 'pending_mfa' | 'enroll' | 'active';

export interface AdminSessionContext {
  sessionId: string;
  state: AdminSessionState;
  mfaAttempts: number;
  settingsConfirmedAt: Date | null;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  admin: {
    id: string;
    email: string;
    fullName: string;
    role: string;
    isActive: boolean;
    lockedUntil: Date | null;
  };
}

function ttlFor(state: AdminSessionState): number {
  if (state === 'pending_mfa') return ADMIN_LIMITS.challengeTtlMs;
  if (state === 'enroll') return ADMIN_LIMITS.enrollTtlMs;
  return ADMIN_LIMITS.maxSessionMs;
}

export async function createAdminSession(
  adminUserId: string,
  state: AdminSessionState,
  origin: RequestOrigin,
  db: Db = adminPool
): Promise<{ token: string; sessionId: string }> {
  const token = generateSessionSecret();
  const r = await db.query(
    `INSERT INTO public.admin_sessions
       (admin_user_id, token_hash, state, ip_prefix, ip_hash, country, city, user_agent_short, device_label, expires_at)
     VALUES ($1, $2, $3, $4, public.app_ip_hash($5), $6, $7, $8, $9, NOW() + make_interval(secs => $10::double precision))
     RETURNING id`,
    [
      adminUserId,
      hashSessionSecret(token),
      state,
      origin.ipPrefix,
      origin.ip,
      origin.country,
      origin.city,
      origin.userAgentShort,
      origin.deviceLabel,
      ttlFor(state) / 1000,
    ]
  );
  return { token, sessionId: r.rows[0].id };
}

/** Passe la session à l'état voulu avec un NOUVEAU jeton (l'ancien ne vaut plus rien). */
export async function rotateAdminSession(sessionId: string, state: AdminSessionState, db: Db = adminPool): Promise<string> {
  const token = generateSessionSecret();
  await db.query(
    `UPDATE public.admin_sessions
        SET token_hash = $2, state = $3, mfa_attempts = 0, last_seen_at = NOW(),
            expires_at = NOW() + make_interval(secs => $4::double precision)
      WHERE id = $1 AND revoked_at IS NULL
      RETURNING id`,
    [sessionId, hashSessionSecret(token), state, ttlFor(state) / 1000]
  );
  return token;
}

export async function revokeAdminSession(sessionId: string, reason: string, db: Db = adminPool): Promise<void> {
  await db.query(
    `UPDATE public.admin_sessions SET revoked_at = NOW(), revoked_reason = $2
      WHERE id = $1 AND revoked_at IS NULL RETURNING id`,
    [sessionId, reason.slice(0, 40)]
  );
}

export async function revokeAllAdminSessions(adminUserId: string, reason: string, exceptSessionId: string | null, db: Db = adminPool): Promise<number> {
  const r = await db.query(
    `UPDATE public.admin_sessions SET revoked_at = NOW(), revoked_reason = $3
      WHERE admin_user_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2::uuid)
      RETURNING id`,
    [adminUserId, exceptSessionId, reason.slice(0, 40)]
  );
  return r.rows.length;
}

/**
 * Charge la session du cookie. Refuse (null) une session révoquée, expirée, inactive depuis 30 min
 * ou ouverte depuis plus de 8 h ; une session ainsi dépassée est révoquée en base.
 */
export async function loadAdminSession(token: string | null, db: Db = adminPool): Promise<AdminSessionContext | null> {
  if (!token || token.length < 20 || token.length > 200) return null;
  const r = await db.query(
    `SELECT s.id, s.state, s.mfa_attempts, s.settings_confirmed_at, s.created_at, s.last_seen_at,
            s.expires_at, s.revoked_at,
            u.id AS admin_id, u.email, u.full_name, u.role, u.is_active, u.locked_until
       FROM public.admin_sessions s
       JOIN public.admin_users u ON u.id = s.admin_user_id
      WHERE s.token_hash = $1
      LIMIT 1`,
    [hashSessionSecret(token)]
  );
  const row = r.rows[0];
  if (!row || row.revoked_at) return null;
  const now = Date.now();
  const expires = new Date(row.expires_at).getTime();
  const created = new Date(row.created_at).getTime();
  const lastSeen = new Date(row.last_seen_at).getTime();
  let reason: string | null = null;
  if (expires <= now) reason = 'expired';
  else if (row.state === 'active' && now - created > ADMIN_LIMITS.maxSessionMs) reason = 'max_duration';
  else if (row.state === 'active' && now - lastSeen > ADMIN_LIMITS.idleMs) reason = 'idle';
  if (reason) {
    await revokeAdminSession(row.id, reason, db).catch(() => undefined);
    return null;
  }
  return {
    sessionId: row.id,
    state: row.state,
    mfaAttempts: Number(row.mfa_attempts || 0),
    settingsConfirmedAt: row.settings_confirmed_at ? new Date(row.settings_confirmed_at) : null,
    createdAt: new Date(row.created_at),
    lastSeenAt: new Date(row.last_seen_at),
    expiresAt: new Date(row.expires_at),
    admin: {
      id: row.admin_id,
      email: row.email,
      fullName: row.full_name,
      role: row.role,
      isActive: row.is_active === true,
      lockedUntil: row.locked_until ? new Date(row.locked_until) : null,
    },
  };
}

/** Dernière activité : au plus une écriture par minute. */
export async function touchAdminSession(ctx: AdminSessionContext, db: Db = adminPool): Promise<void> {
  if (Date.now() - ctx.lastSeenAt.getTime() < ADMIN_LIMITS.touchEveryMs) return;
  await db.query(`UPDATE public.admin_sessions SET last_seen_at = NOW() WHERE id = $1 AND revoked_at IS NULL RETURNING id`, [ctx.sessionId]);
}

// ---------------------------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------------------------
export function readAdminCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      const v = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(v);
      } catch {
        return v;
      }
    }
  }
  return null;
}

/** Cookie de session (sans durée : il disparaît à la fermeture du navigateur) et cookie CSRF. */
export function setAdminCookies(res: Response, token: string): void {
  const names = adminCookieNames();
  const base = { path: '/', sameSite: 'strict' as const, secure: names.secure };
  res.cookie(names.session, token, { ...base, httpOnly: true });
  res.cookie(names.csrf, randomCsrfToken(), { ...base, httpOnly: false });
}

export function clearAdminCookies(res: Response): void {
  const names = adminCookieNames();
  const base = { path: '/', sameSite: 'strict' as const, secure: names.secure };
  res.clearCookie(names.session, { ...base, httpOnly: true });
  res.clearCookie(names.csrf, { ...base, httpOnly: false });
}

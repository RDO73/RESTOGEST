import type { Request, Response, NextFunction } from 'express';
import {
  CSRF_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  extractNamedCookie,
  extractTokenFromCookieHeader,
  isTokenRevoked,
  markTokenRevoked,
  RESTAURANT_SESSION_MS,
  RESTAURANT_SESSION_RENEW_AFTER_MS,
  renewRestaurantSessionCookies,
  verifyCsrfTokenMatch,
  verifySessionToken,
  type VerifiedSession,
} from '../auth/jwt.js';
import {
  hasPermission,
  inferRoleCode,
  sanitizePermissions,
  type PermissionKey,
  type PermissionsMap,
} from '../auth/permissions.js';
import { adminPool, ensureDatabaseReady } from '../db/pool.js';
import { isConnectionLossError } from '../db/pg-resilience.js';
import { DB_CONNECTION_LOST_MESSAGE } from './error-handler.js';
import { ACCESS_COLUMNS_SQL, effectivePermissionsFromRow, resolveMaxDiscountPct } from '../auth/access.js';
import { DEMO_TENANT_ID, evictHydratedSession } from '../db/demo-seed.js';
import { resolveSpace } from '../auth/spaces.js';

declare global {
  namespace Express {
    interface Request {
      auth?: VerifiedSession;
    }
  }
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Étape 3A § 11 / Super-Admin lot 1 : dernière activité d'une session restaurant, écrite au plus toutes les 5 min. */
const SESSION_TOUCH_INTERVAL_SECONDS = 5 * 60;

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  let token: string | null = null;
  let authenticatedViaCookie = false;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    const candidate = authHeader.substring(7).trim();
    if (candidate.length > 0) {
      token = candidate;
    }
  }
  if (!token) {
    // Les routes des restaurants ne lisent QUE le cookie des restaurants (jamais celui de l'administration).
    token = extractTokenFromCookieHeader(req.headers.cookie, SESSION_COOKIE_NAME);
    if (token) authenticatedViaCookie = true;
  }

  if (!token) {
    res.status(401).json({
      success: false,
      code: 'AUTH_REQUIRED',
      error: 'Authentification requise : session manquante',
    });
    return;
  }

  // Protection CSRF sur les requêtes mutantes authentifiées par cookie (double-submit cookie)
  if (authenticatedViaCookie && MUTATING_METHODS.has(req.method.toUpperCase())) {
    const headerCsrf =
      typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : undefined;
    const cookieCsrf = extractNamedCookie(req.headers.cookie, CSRF_COOKIE_NAME);
    if (!verifyCsrfTokenMatch(headerCsrf, cookieCsrf)) {
      res.status(403).json({
        success: false,
        error: 'Jeton CSRF manquant ou invalide. Rechargez la page et réessayez.',
      });
      return;
    }
  }

  try {
    const session = verifySessionToken(token);
    if (isTokenRevoked(session.tokenHash)) {
      res.status(401).json({
        success: false,
        code: 'SESSION_EXPIRED',
        error: 'Session révoquée',
      });
      return;
    }

    if (String(session.role || '').toUpperCase() === 'SUPER_ADMIN') {
      // Super-Admin lot 1 (faille S3) : un jeton d'administration n'ouvre AUCUNE route des restaurants.
      // L'administration a ses propres sessions en base (admin_sessions), lues seulement par adminGuard.
      res.status(401).json({
        success: false,
        code: 'SESSION_EXPIRED',
        error: 'Session invalide pour cet espace. Veuillez vous reconnecter.',
      });
      return;
    }
    {
      // Vérification persistante dans public.user_sessions + chargement temps réel du rôle & permissions
      let resolvedPermissions: PermissionsMap | null = null;
      let sessionLookupFailed = false;
      let sessionLookupConnectionLost = false;
      let sessionRowFound = false;
      try {
        // Le schéma (migrations) doit être à jour avant de lire les colonnes de l'étape 2.
        await ensureDatabaseReady();
        // Étape 2 : droits effectifs = union des postes + droits individuels ; une affectation
        // suspendue (suspended_at renseigné ou is_active = false) est refusée à CHAQUE requête.
        const dbSession = await adminPool.query(
          `SELECT s.id AS session_id, s.revoked_at, s.expires_at, s.last_seen_at,
                  u.is_active AS user_active,
                  c.is_active AS company_active,
                  c.organization_id,
                  cu.is_active AS membership_active,
                  r.name AS role_name,
                  r.permissions AS role_permissions,
                  ${ACCESS_COLUMNS_SQL},
                  uc.must_change_password,
                  (SELECT pr.role_code
                     FROM public.company_user_roles cur
                     JOIN public.roles pr ON pr.company_id = cur.company_id AND pr.id = cur.role_id
                    WHERE cur.company_id = s.company_id AND cur.user_id = s.user_id AND cur.is_primary
                    LIMIT 1) AS primary_role_code
           FROM public.user_sessions s
           JOIN public.users u ON u.id = s.user_id
           JOIN public.companies c ON c.id = s.company_id
           LEFT JOIN public.company_users cu ON cu.company_id = s.company_id AND cu.user_id = s.user_id
           LEFT JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
           LEFT JOIN public.user_credentials uc ON uc.user_id = s.user_id
           WHERE s.token_hash = $1
           LIMIT 1`,
          [session.tokenHash]
        );
        if (dbSession.rows.length > 0) {
          sessionRowFound = true;
          const row = dbSession.rows[0];
          const isExpired = row.expires_at && new Date(row.expires_at).getTime() <= Date.now();
          if (
            row.revoked_at !== null ||
            isExpired ||
            row.user_active === false ||
            row.company_active === false ||
            row.membership_active === false ||
            row.suspended_at !== null && row.suspended_at !== undefined
          ) {
            markTokenRevoked(session.tokenHash);
            evictHydratedSession(session.tokenHash);
            res.status(401).json({
              success: false,
              code: 'SESSION_EXPIRED',
              error: 'Session révoquée, expirée ou compte désactivé',
            });
            return;
          }
          const livePerms = effectivePermissionsFromRow(row);
          resolvedPermissions = livePerms;
          session.roleName = row.role_name || session.roleName || 'Utilisateur';
          // Code de poste déduit du poste principal, comme avant l'étape 2 (aucun changement d'accueil).
          session.role = inferRoleCode(row.role_name, sanitizePermissions(row.role_permissions));
          if (livePerms.all === true) session.role = 'owner';
          session.permissions = livePerms;
          session.sessionId = row.session_id || undefined;
          session.organizationId = row.organization_id || null;
          session.maxDiscountPct = resolveMaxDiscountPct(row.limits);
          // Étape 3 : espace (droits effectifs), poste principal, mot de passe provisoire (E2).
          session.space = resolveSpace(livePerms);
          session.primaryRoleCode = row.primary_role_code || session.role || null;
          session.mustChangePassword = row.must_change_password === true;
          // Dernière activité : une seule requête conditionnelle, au plus toutes les 5 minutes.
          const lastSeen = row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
          if (Date.now() - lastSeen > SESSION_TOUCH_INTERVAL_SECONDS * 1000) {
            await adminPool
              .query(
                `UPDATE public.user_sessions SET last_seen_at = NOW()
                  WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < NOW() - make_interval(secs => $2::double precision))
                  RETURNING id`,
                [row.session_id, SESSION_TOUCH_INTERVAL_SECONDS]
              )
              .catch(() => undefined);
          }
          // Connexion restaurant de 30 jours, prolongée à chaque jour d'utilisation (pas la démo partagée) :
          // au plus une prolongation par jour, la fin est repoussée à « maintenant + 30 jours ».
          const isDemoRow = session.isDemo === true || session.companyId === DEMO_TENANT_ID;
          const expiresAtMs = row.expires_at ? new Date(row.expires_at).getTime() : 0;
          if (!isDemoRow && expiresAtMs - Date.now() < RESTAURANT_SESSION_MS - RESTAURANT_SESSION_RENEW_AFTER_MS) {
            const renewed = await adminPool
              .query(
                `UPDATE public.user_sessions SET expires_at = NOW() + INTERVAL '30 days'
                  WHERE id = $1 AND revoked_at IS NULL AND expires_at < NOW() + INTERVAL '29 days'
                  RETURNING id`,
                [row.session_id]
              )
              .catch(() => null);
            if (renewed && renewed.rows.length > 0 && authenticatedViaCookie) {
              try {
                renewRestaurantSessionCookies(res, token, extractNamedCookie(req.headers.cookie, CSRF_COOKIE_NAME) || null);
              } catch {
                // Cookie non renouvelé : la connexion reste valable jusqu'à l'échéance du jeton actuel.
              }
            }
          }
        }
      } catch (lookupErr) {
        // Si la table n'est pas encore initialisée (ex. cold-start démo PGlite), repli contrôlé ci-dessous
        sessionLookupFailed = true;
        // Base injoignable (coupure, Neon qui redémarre) : même réponse que toute requête coupée en route.
        sessionLookupConnectionLost = isConnectionLossError(lookupErr);
      }

      // Lot 1 / étape 1 (L1) : le repli sur les permissions du jeton n'est conservé que pour la démo.
      // Un compte réel dont la session ne peut pas être vérifiée en base n'est jamais autorisé
      // avec des droits figés dans le jeton (ex. droits retirés depuis la connexion).
      const isDemoSession = session.isDemo === true || session.companyId === DEMO_TENANT_ID;
      if (!sessionRowFound && !isDemoSession) {
        if (sessionLookupFailed) {
          res.status(503).json(
            sessionLookupConnectionLost
              ? { success: false, code: 'DB_CONNECTION_LOST', error: DB_CONNECTION_LOST_MESSAGE }
              : { success: false, error: 'Vérification de la session momentanément impossible. Réessayez dans un instant.' }
          );
          return;
        }
        markTokenRevoked(session.tokenHash);
        evictHydratedSession(session.tokenHash);
        res.status(401).json({
          success: false,
          code: 'SESSION_EXPIRED',
          error: 'Session inconnue ou expirée. Veuillez vous reconnecter.',
        });
        return;
      }

      if (!resolvedPermissions) {
        if (session.permissions && typeof session.permissions === 'object') {
          session.permissions = sanitizePermissions(session.permissions);
        } else if (session.role === 'owner') {
          session.permissions = { all: true };
          session.roleName = session.roleName || 'Propriétaire';
        } else {
          session.permissions = {};
        }
      }
    }

    // Métadonnées du journal (étape 2) : l'IP n'est transmise qu'à la transaction ; le trigger n'en garde qu'une empreinte.
    session.auditIp = typeof req.ip === 'string' && req.ip ? req.ip : null;
    session.auditUserAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 120) : null;
    req.auth = session;
    next();
  } catch {
    res.status(401).json({
      success: false,
      code: 'SESSION_EXPIRED',
      error: 'Session invalide ou expirée',
    });
  }
}

export const OWNER_SUPER_ADMIN_USER_ID = '00000000-0000-0000-0000-000000000001';

/**
 * Middleware de contrôle d'autorisations côté serveur par permission métier.
 * Rejette tout utilisateur non autorisé avec HTTP 403.
 */
export function requirePermission(...required: PermissionKey[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      res.status(401).json({
        success: false,
        code: 'AUTH_REQUIRED',
        error: 'Authentification requise',
      });
      return;
    }
    if (!hasPermission(req.auth.permissions, required, req.auth.role)) {
      res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN_PERMISSION',
          message: 'Accès refusé : votre rôle ne dispose pas des autorisations nécessaires pour cette action.',
          requiredPermissions: required,
        },
      });
      return;
    }
    next();
  };
}

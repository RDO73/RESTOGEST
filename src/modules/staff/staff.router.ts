import { guard } from '../../auth/guard.js';
import { ownerCompaniesInCurrentOrg } from '../../auth/org-scope.js';
import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import {
  OWNER_SUPER_ADMIN_USER_ID,
  requireAuth,
} from '../../middlewares/auth-middleware.js';
import { adminPool, ensureDatabaseReady } from '../../db/pool.js';
import { config } from '../../config/env.js';
import { hashPassword } from '../../auth/password.js';
import {
  ALL_PERMISSIONS,
  ROLE_PRESETS,
  expandImpliedPermissions,
  getRolePreset,
  hasPermission,
  inferRoleCode,
  isPrivilegedPermissions,
  sanitizePermissions,
  type PermissionsMap,
  type RolePreset,
} from '../../auth/permissions.js';
import {
  TermsReacceptanceRequiredError,
  enforceSubscriptionQuota,
  withCompanyQuotaLock,
} from '../subscriptions/subscription-guard.service.js';
import { hashStaffPin, normalizeStaffPin } from '../auth/pin-and-phone.js';
import { auditActorOf, setAuditActor } from '../../db/audit-context.js';
import { ACCESS_COLUMNS_SQL, computeEffectivePermissions, effectivePermissionsFromRow, normalizeOverrides, resolveMaxDiscountPct, validateOverridesInput } from '../../auth/access.js';

export const staffRouter = Router();

staffRouter.use(requireAuth);
// Étape 3 (D1) : chaque route déclare sa règle avec guard() (permissions et lecture seule).

/** E5 (14/12/2026) : suspendre un compte reste possible en lecture seule (action de sécurité). */
export function isSuspensionRequest(req: { body?: any }): boolean {
  return req.body?.isActive === false;
}

/** Le demandeur est-il propriétaire (all: true) de l'établissement courant ? */
function isActorOwner(req: any): boolean {
  if (String(req.auth?.role || '').toUpperCase() === 'SUPER_ADMIN') return true;
  return req.auth?.permissions?.all === true;
}

function ownerProtectedResponse(res: any, message: string): void {
  res.status(403).json({
    success: false,
    error: { code: 'OWNER_PROTECTED', message },
  });
}

function staffRightsOwnerOnlyResponse(res: any, message: string): void {
  res.status(403).json({
    success: false,
    error: { code: 'STAFF_RIGHTS_OWNER_ONLY', message },
  });
}

/**
 * Faille M1 (audit du 13/12/2026) : un gestionnaire délégué (staff:manage sans all) peut créer,
 * modifier et désactiver des employés, mais n'attribue ni ne modifie aucun droit. Il ne peut créer
 * qu'un poste prédéfini non privilégié dont toutes les permissions sont incluses dans les siennes.
 */
function assertDelegateMayAssignPreset(req: any, res: any, presetPerms: PermissionsMap): boolean {
  const effective = expandImpliedPermissions(presetPerms);
  if (isPrivilegedPermissions(presetPerms)) {
    staffRightsOwnerOnlyResponse(res, 'Seul un propriétaire peut créer un compte propriétaire ou gérant.');
    return false;
  }
  const exceeding = Object.entries(effective)
    .filter(([key, value]) => key !== 'all' && value === true)
    .map(([key]) => key)
    .filter((key) => !hasPermission(req.auth?.permissions, key as any, req.auth?.role));
  if (exceeding.length > 0) {
    staffRightsOwnerOnlyResponse(
      res,
      `Ce poste donne des droits que vous ne détenez pas (${exceeding.join(', ')}) : seul le propriétaire peut l’attribuer.`
    );
    return false;
  }
  return true;
}

/**
 * Protection du propriétaire et des gérants : un gestionnaire délégué (staff:manage sans all: true)
 * ne peut ni modifier, ni suspendre, ni supprimer, ni changer le mot de passe / PIN d'un compte
 * propriétaire ou de niveau gérant (seule exception : modifier son propre nom ou mot de passe).
 */
const OWNER_PROTECTED_TARGET_ROUTES = ['/:userId', '/:userId/status', '/:userId/pin', '/:userId/sessions/revoke'];
// Contrôle préalable (protection du propriétaire et des gérants) : même règle que les routes qu'il précède ;
// la lecture seule est vérifiée par la route elle-même.
staffRouter.all(OWNER_PROTECTED_TARGET_ROUTES, guard.perm('staff:manage', { readOnly: 'not-applicable' }), async (req, res, next) => {
  try {
    if (req.method === 'GET' || isActorOwner(req)) {
      next();
      return;
    }
    const parsedId = z.string().uuid().safeParse(req.params.userId);
    if (!parsedId.success) {
      next();
      return;
    }
    // Sur son propre compte : modifier son profil, fermer ses autres sessions.
    if (
      parsedId.data === req.auth!.userId &&
      ((req.method === 'PUT' && /^\/[^/]+\/?$/.test(req.path)) || (req.method === 'POST' && /\/sessions\/revoke\/?$/.test(req.path)))
    ) {
      next();
      return;
    }
    // Étape 2 : « propriétaire ou gérant » s'apprécie sur les droits effectifs (postes + droits individuels).
    const targetRes = await adminPool.query(
      `SELECT r.permissions AS role_permissions, ${ACCESS_COLUMNS_SQL}
       FROM public.company_users cu
       LEFT JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
       WHERE cu.company_id = $1 AND cu.user_id = $2
       LIMIT 1`,
      [req.auth!.companyId, parsedId.data]
    );
    if (targetRes.rows.length > 0 && isPrivilegedPermissions(effectivePermissionsFromRow(targetRes.rows[0]))) {
      ownerProtectedResponse(
        res,
        'Seul un propriétaire peut modifier, suspendre, supprimer ou changer le mot de passe / PIN d’un compte propriétaire ou gérant.'
      );
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
});

function buildUniqueRoleName(baseName: string, userIdShort: string, isCustom: boolean): string {
  const clean = baseName.trim().slice(0, 80) || 'Employé';
  if (!isCustom) return clean;
  return `${clean} (${userIdShort})`.slice(0, 100);
}

// 1. Catalogue des rôles prédéfinis et permissions atomiques
staffRouter.get('/presets', guard.perm('staff:manage'), (_req, res) => {
  res.json({
    success: true,
    data: {
      presets: ROLE_PRESETS,
      permissions: ALL_PERMISSIONS,
    },
  });
});

// 2. Liste des employés de l'établissement (strictement isolé par companyId)
staffRouter.get('/', guard.perm('staff:manage'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    const result = await adminPool.query(
      `SELECT u.id, u.email, u.full_name, u.is_active AS user_active, u.created_at,
              cu.is_active AS membership_active, cu.joined_at,
              (cu.pin_hash IS NOT NULL) AS has_pin, cu.pin_updated_at,
              cu.suspension_reason, COALESCE(uc.must_change_password, FALSE) AS must_change_password,
              r.id AS role_id, r.name AS role_name, r.permissions AS role_permissions,
              ${ACCESS_COLUMNS_SQL},
              (
                SELECT COALESCE(jsonb_agg(cur.role_id ORDER BY cur.is_primary DESC, cur.created_at), '[]'::jsonb)
                FROM public.company_user_roles cur
                WHERE cur.company_id = cu.company_id AND cur.user_id = cu.user_id
              ) AS role_ids,
              (
                SELECT MAX(al.created_at)
                FROM public.audit_logs al
                WHERE al.company_id = cu.company_id AND al.user_id = u.id
              ) AS last_activity_at
       FROM public.company_users cu
       JOIN public.users u ON u.id = cu.user_id
       LEFT JOIN public.user_credentials uc ON uc.user_id = u.id
       LEFT JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
       WHERE cu.company_id = $1
       ORDER BY (COALESCE((r.permissions->>'all')::boolean, false)) DESC, cu.joined_at ASC`,
      [companyId]
    );

    const staff = result.rows.map((row) => {
      const perms = sanitizePermissions(row.role_permissions);
      return {
        id: row.id,
        email: row.email,
        fullName: row.full_name,
        isActive: Boolean(row.user_active && row.membership_active && !row.suspended_at),
        hasPin: Boolean(row.has_pin),
        pinUpdatedAt: row.pin_updated_at || null,
        joinedAt: row.joined_at,
        lastActivityAt: row.last_activity_at,
        roleId: row.role_id,
        roleName: row.role_name || 'Employé',
        roleCode: inferRoleCode(row.role_name, perms),
        isOwner: perms.all === true,
        permissions: perms,
        // Étape 2 (API, sans interface) : postes, droits individuels, plafond, droits effectifs.
        roleIds: Array.isArray(row.role_ids) ? row.role_ids : [row.role_id].filter(Boolean),
        permissionOverrides: normalizeOverrides(row.permission_overrides),
        maxDiscountPct: resolveMaxDiscountPct(row.limits),
        effectivePermissions: effectivePermissionsFromRow(row),
        suspendedAt: row.suspended_at || null,
        suspensionReason: row.suspension_reason || null,
        // Étape 3 (§ 3.1) : mot de passe provisoire pas encore changé.
        mustChangePassword: row.must_change_password === true,
      };
    });

    res.json({ success: true, data: staff });
  } catch (error) {
    next(error);
  }
});

const createStaffSchema = z.object({
  fullName: z.string().min(2, 'Le nom complet est requis (2 car. min.)').max(150),
  email: z.string().email('Adresse e-mail invalide').max(200),
  password: z.string().min(8, 'Le mot de passe doit contenir au moins 8 caractères').max(128),
  rolePreset: z.string().max(50).optional(),
  roleName: z.string().min(2).max(100).optional(),
  permissions: z.record(z.any()).optional(),
});

// 3. Création d'un compte employé individuel rattaché à l'établissement
staffRouter.post('/', guard.perm('staff:manage'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    const actorUserId = req.auth!.userId;
    const data = createStaffSchema.parse(req.body);

    const normalizedEmail = data.email.trim().toLowerCase();
    if (config.legacySuperAdmin.email && normalizedEmail === config.legacySuperAdmin.email) {
      res.status(403).json({
        success: false,
        error: 'Ce compte système ne peut pas être rattaché comme employé.',
        fields: [{ field: 'email', message: 'Ce compte système ne peut pas être rattaché comme employé.' }],
      });
      return;
    }

    const preset = data.rolePreset ? getRolePreset(data.rolePreset) : undefined;

    if (!isActorOwner(req) && (preset?.code === 'owner' || (data.permissions as any)?.all === true)) {
      ownerProtectedResponse(res, 'Seul un propriétaire peut attribuer un accès complet (propriétaire) à un membre de l’équipe.');
      return;
    }

    let resolvedPerms: PermissionsMap;
    let resolvedRoleLabel: string;
    let isCustomPerms = false;

    if (data.permissions && Object.keys(data.permissions).length > 0) {
      resolvedPerms = sanitizePermissions(data.permissions);
      // Empêcher l'attribution implicite de SUPER_ADMIN ; "all: true" réservé au preset owner
      if (resolvedPerms.all === true && preset?.code !== 'owner') {
        delete resolvedPerms.all;
      }
      resolvedRoleLabel = data.roleName?.trim() || preset?.name || 'Employé personnalisé';
      isCustomPerms = true;
    } else if (preset) {
      resolvedPerms = sanitizePermissions(preset.permissions);
      resolvedRoleLabel = data.roleName?.trim() || preset.name;
    } else {
      const fallback = getRolePreset('waiter')!;
      resolvedPerms = sanitizePermissions(fallback.permissions);
      resolvedRoleLabel = data.roleName?.trim() || fallback.name;
    }

    if (!isActorOwner(req)) {
      if (isCustomPerms) {
        staffRightsOwnerOnlyResponse(
          res,
          'Seul le propriétaire peut définir des autorisations personnalisées. Choisissez un poste prédéfini.'
        );
        return;
      }
      if (!assertDelegateMayAssignPreset(req, res, resolvedPerms)) return;
    }

    const passwordHash = await hashPassword(data.password);

    await withCompanyQuotaLock(`users:${companyId}`, async () => {
      const client = await adminPool.connect();
      try {
        await client.query('BEGIN');

        await setAuditActor(client, auditActorOf(req));

        await enforceSubscriptionQuota(client, companyId, 'users');

        const existingUser = await client.query(
          `SELECT id, email, full_name, is_active, created_at
           FROM public.users
           WHERE LOWER(email) = $1
           LIMIT 1`,
          [normalizedEmail]
        );

        let targetUser: { id: string; email: string; full_name: string; created_at?: any };
        let isReattached = false;

        if (existingUser.rows.length > 0) {
          const foundUser = existingUser.rows[0];

          // Interdire formellement le rattachement du compte Super-Admin plateforme
          if (foundUser.id === OWNER_SUPER_ADMIN_USER_ID) {
            await client.query('ROLLBACK');
            res.status(403).json({
              success: false,
              error: 'Ce compte système ne peut pas être rattaché comme employé.',
              fields: [{ field: 'email', message: 'Ce compte système ne peut pas être rattaché comme employé.' }],
            });
            return;
          }

          // Vérifier si le compte a été suspendu globalement par le Super-Admin plateforme
          if (!foundUser.is_active) {
            const saSuspendRes = await client.query(
              `SELECT action
               FROM public.audit_logs
               WHERE record_id = $1::uuid
                 AND action IN ('SUPER_ADMIN_USER_SUSPENDED', 'SUPER_ADMIN_USER_ACTIVATED')
               ORDER BY created_at DESC
               LIMIT 1`,
              [foundUser.id]
            );
            if (saSuspendRes.rows[0]?.action === 'SUPER_ADMIN_USER_SUSPENDED') {
              await client.query('ROLLBACK');
              res.status(403).json({
                success: false,
                error: 'Ce compte utilisateur a été suspendu par l’administration de la plateforme.',
              });
              return;
            }
          }

          // 1. Vérifier si l'utilisateur est déjà membre actif de cet établissement
          const currentMembership = await client.query(
            `SELECT is_active FROM public.company_users WHERE company_id = $1 AND user_id = $2 LIMIT 1`,
            [companyId, foundUser.id]
          );
          if (currentMembership.rows.length > 0 && currentMembership.rows[0].is_active === true) {
            await client.query('ROLLBACK');
            res.status(409).json({
              success: false,
              error: 'Cet employé fait déjà partie de l’équipe active de votre établissement.',
              fields: [{ field: 'email', message: 'Cet employé fait déjà partie de l’équipe active de votre établissement.' }],
            });
            return;
          }

          // 2. Interdire le rattachement d'un utilisateur appartenant à un autre établissement
          const otherCompanyMembership = await client.query(
            `SELECT COUNT(*)::INT AS cnt
             FROM public.company_users
             WHERE user_id = $1 AND company_id <> $2`,
            [foundUser.id, companyId]
          );
          if (Number(otherCompanyMembership.rows[0]?.cnt || 0) > 0) {
            await client.query('ROLLBACK');
            res.status(409).json({
              success: false,
              error: 'Un compte utilisateur existe déjà avec cette adresse e-mail dans un autre établissement.',
              fields: [{ field: 'email', message: 'Un compte utilisateur existe déjà avec cette adresse e-mail dans un autre établissement.' }],
            });
            return;
          }

          // 3. Vérifier que cette identité a légitimement appartenu à CET établissement par le passé
          const priorHistoryCheck = await client.query(
            `SELECT
               (SELECT COUNT(*)::INT FROM public.company_users WHERE company_id = $1 AND user_id = $2) +
               (SELECT COUNT(*)::INT FROM public.audit_logs WHERE company_id = $1 AND (record_id = $2::uuid OR user_id = $2::uuid)) +
               (SELECT COUNT(*)::INT FROM public.user_sessions WHERE company_id = $1 AND user_id = $2) +
               (SELECT COUNT(*)::INT FROM public.sales WHERE company_id = $1 AND user_id = $2) +
               (SELECT COUNT(*)::INT FROM public.cash_sessions WHERE company_id = $1 AND (opened_by = $2 OR closed_by = $2)) +
               (SELECT COUNT(*)::INT FROM public.stock_movements WHERE company_id = $1 AND user_id = $2) AS prior_links`,
            [companyId, foundUser.id]
          );
          const hasPriorLinkToThisCompany = Number(priorHistoryCheck.rows[0]?.prior_links || 0) > 0;

          if (!hasPriorLinkToThisCompany) {
            await client.query('ROLLBACK');
            res.status(409).json({
              success: false,
              error: 'Un compte utilisateur existe déjà avec cette adresse e-mail.',
              fields: [{ field: 'email', message: 'Un compte utilisateur existe déjà avec cette adresse e-mail.' }],
            });
            return;
          }

          // 4. Réactivation légitime de l'ancien employé dans cet établissement :
          // - Aucun doublon dans public.users
          // - Préservation du nom complet existant (full_name non écrasé)
          // - Révocation de toutes les anciennes sessions
          // - Mise à jour du mot de passe d'accès fourni
          isReattached = true;
          const preservedFullName = foundUser.full_name || data.fullName.trim();
          await client.query(
            `UPDATE public.users SET is_active = TRUE, updated_at = NOW() WHERE id = $1`,
            [foundUser.id]
          );
          await client.query(
            // Étape 3 (E2) : mot de passe posé par le propriétaire ou le gérant = provisoire.
            `INSERT INTO public.user_credentials (user_id, password_hash, algo, must_change_password)
             VALUES ($1, $2, 'argon2id', TRUE)
             ON CONFLICT (user_id) DO UPDATE
             SET password_hash = EXCLUDED.password_hash, must_change_password = TRUE, updated_at = NOW()`,
            [foundUser.id, passwordHash]
          );
          await client.query(
            `UPDATE public.user_sessions
             SET revoked_at = NOW()
             WHERE user_id = $1 AND revoked_at IS NULL`,
            [foundUser.id]
          );

          targetUser = {
            id: foundUser.id,
            email: foundUser.email,
            full_name: preservedFullName,
            created_at: foundUser.created_at,
          };
        } else {
          const userInsert = await client.query(
            `INSERT INTO public.users (email, full_name, is_active)
             VALUES ($1, $2, TRUE)
             RETURNING id, email, full_name, created_at`,
            [normalizedEmail, data.fullName.trim()]
          );
          targetUser = userInsert.rows[0];

          await client.query(
            // Étape 3 (E2) : mot de passe provisoire, à changer à la première connexion.
            `INSERT INTO public.user_credentials (user_id, password_hash, algo, must_change_password)
             VALUES ($1, $2, 'argon2id', TRUE)`,
            [targetUser.id, passwordHash]
          );
        }

        // Créer un rôle dédié à l'employé ou réutiliser le rôle exact de l'entreprise
        const finalRoleName = buildUniqueRoleName(
          resolvedRoleLabel,
          String(targetUser.id).slice(0, 6),
          isCustomPerms
        );

        let roleId: string;
        const existingRole = await client.query(
          `SELECT id, permissions FROM public.roles WHERE company_id = $1 AND name = $2 LIMIT 1`,
          [companyId, finalRoleName]
        );

        if (existingRole.rows.length > 0 && !isCustomPerms) {
          roleId = existingRole.rows[0].id;
          await client.query(
            `UPDATE public.roles SET permissions = $2::jsonb WHERE id = $1`,
            [roleId, JSON.stringify(resolvedPerms)]
          );
        } else {
          roleId = crypto.randomUUID();
          const safeRoleName = existingRole.rows.length > 0
            ? `${finalRoleName.slice(0, 85)} #${String(targetUser.id).slice(0, 6)}-${Date.now().toString().slice(-3)}`
            : finalRoleName;
          await client.query(
            `INSERT INTO public.roles (id, company_id, name, permissions)
             VALUES ($1, $2, $3, $4::jsonb)`,
            [roleId, companyId, safeRoleName, JSON.stringify(resolvedPerms)]
          );
        }

        await client.query(
          `INSERT INTO public.company_users (company_id, user_id, role_id, is_active)
           VALUES ($1, $2, $3, TRUE)
           ON CONFLICT (company_id, user_id) DO UPDATE
           SET role_id = EXCLUDED.role_id, is_active = TRUE`,
          [companyId, targetUser.id, roleId]
        );

        // D3 (étape 3) : l'historique est écrit par les déclencheurs (account.created / account.reactivated
        // et role.assigned), avec l'auteur réel ; plus d'écriture applicative en double.
        await client.query('COMMIT');

        res.status(201).json({
          success: true,
          message: isReattached
            ? `Compte employé réactivé et rattaché pour ${targetUser.full_name}`
            : `Compte employé créé pour ${targetUser.full_name}`,
          data: {
            id: targetUser.id,
            email: targetUser.email,
            fullName: targetUser.full_name,
            isActive: true,
            reattached: isReattached,
            roleId,
            roleName: resolvedRoleLabel,
            roleCode: inferRoleCode(resolvedRoleLabel, resolvedPerms),
            isOwner: resolvedPerms.all === true,
            permissions: resolvedPerms,
          },
        });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        throw err;
      } finally {
        client.release();
      }
    });
  } catch (error) {
    next(error);
  }
});

const updateStaffSchema = z.object({
  fullName: z.string().min(2).max(150).optional(),
  rolePreset: z.string().max(50).optional(),
  roleName: z.string().min(2).max(100).optional(),
  permissions: z.record(z.any()).optional(),
  password: z.string().min(8).max(128).optional(),
});

// 4. Modification d'un employé (nom, rôle, permissions, réinitialisation mot de passe)
staffRouter.put('/:userId', guard.perm('staff:manage'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    const actorUserId = req.auth!.userId;
    const targetUserId = z.string().uuid().parse(req.params.userId);
    const data = updateStaffSchema.parse(req.body);

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');

      await setAuditActor(client, auditActorOf(req));

      const memberRes = await client.query(
        `SELECT cu.user_id, cu.role_id, u.email, u.full_name, r.name AS role_name, r.permissions AS role_permissions
         FROM public.company_users cu
         JOIN public.users u ON u.id = cu.user_id
         LEFT JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
         WHERE cu.company_id = $1 AND cu.user_id = $2
         LIMIT 1`,
        [companyId, targetUserId]
      );
      if (memberRes.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ success: false, error: 'Employé introuvable dans cet établissement.' });
        return;
      }

      const current = memberRes.rows[0];
      const nextFullName = data.fullName?.trim() || current.full_name;

      if (data.fullName) {
        await client.query(
          `UPDATE public.users SET full_name = $2, updated_at = NOW() WHERE id = $1`,
          [targetUserId, nextFullName]
        );
      }

      if (data.password) {
        const newHash = await hashPassword(data.password);
        // Étape 3 (E2) : réinitialisé par un autre = provisoire, sessions du compte révoquées.
        const resetByOther = targetUserId !== actorUserId;
        await client.query(
          `UPDATE public.user_credentials
              SET password_hash = $2, must_change_password = $3, updated_at = NOW()
            WHERE user_id = $1`,
          [targetUserId, newHash, resetByOther]
        );
        if (resetByOther) {
          await client.query(`UPDATE public.user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`, [targetUserId]);
        }
      }

      let nextRoleName = current.role_name || 'Employé';
      let nextPerms = sanitizePermissions(current.role_permissions);

      if ((data.rolePreset || data.permissions || data.roleName) && !isActorOwner(req)) {
        await client.query('ROLLBACK');
        staffRightsOwnerOnlyResponse(
          res,
          'Seul le propriétaire peut modifier le poste ou les autorisations d’un membre de l’équipe.'
        );
        return;
      }

      if (data.rolePreset || data.permissions || data.roleName) {
        const preset = data.rolePreset ? getRolePreset(data.rolePreset) : undefined;
        if (data.permissions) {
          nextPerms = sanitizePermissions(data.permissions);
        } else if (preset) {
          nextPerms = sanitizePermissions(preset.permissions);
        }

        // Un gestionnaire délégué ne peut jamais attribuer all: true (accès propriétaire)
        if (nextPerms.all === true && !isActorOwner(req) && sanitizePermissions(current.role_permissions).all !== true) {
          await client.query('ROLLBACK');
          ownerProtectedResponse(res, 'Seul un propriétaire peut attribuer un accès complet (propriétaire) à un membre de l’équipe.');
          return;
        }

        // Empêcher le propriétaire de se retirer ses propres droits d'administration
        if (targetUserId === actorUserId && nextPerms.all !== true && nextPerms['staff:manage'] !== true) {
          await client.query('ROLLBACK');
          res.status(400).json({
            success: false,
            error: 'Vous ne pouvez pas retirer vos propres droits de gestion de l’équipe.',
          });
          return;
        }

        nextRoleName = data.roleName?.trim() || preset?.name || nextRoleName;
        const dedicatedRoleName = `${nextRoleName.slice(0, 80)} (${targetUserId.slice(0, 6)})`;

        // Vérifier si le rôle actuel est partagé avec d'autres utilisateurs de l'entreprise
        // Étape 2 : un poste est aussi partagé s'il est poste secondaire d'un autre compte.
        const sharedCountRes = await client.query(
          `SELECT COUNT(DISTINCT user_id)::INT AS cnt FROM (
             SELECT user_id FROM public.company_users WHERE company_id = $1 AND role_id = $2
             UNION ALL
             SELECT user_id FROM public.company_user_roles WHERE company_id = $1 AND role_id = $2
           ) holders`,
          [companyId, current.role_id]
        );
        const isShared = Number(sharedCountRes.rows[0]?.cnt || 0) > 1;

        if (!isShared && current.role_id) {
          await client.query(
            `UPDATE public.roles SET permissions = $2::jsonb WHERE company_id = $1 AND id = $3`,
            [companyId, JSON.stringify(nextPerms), current.role_id]
          );
          // Mettre à jour le nom si non en conflit
          const nameConflict = await client.query(
            `SELECT 1 FROM public.roles WHERE company_id = $1 AND name = $2 AND id <> $3`,
            [companyId, nextRoleName, current.role_id]
          );
          const targetRoleName = nameConflict.rows.length > 0 ? dedicatedRoleName : nextRoleName;
          await client.query(
            `UPDATE public.roles SET name = $2 WHERE company_id = $1 AND id = $3`,
            [companyId, targetRoleName, current.role_id]
          );
        } else {
          const newRoleId = crypto.randomUUID();
          const nameConflict = await client.query(
            `SELECT 1 FROM public.roles WHERE company_id = $1 AND name = $2`,
            [companyId, nextRoleName]
          );
          const safeName = nameConflict.rows.length > 0 ? dedicatedRoleName : nextRoleName;
          await client.query(
            `INSERT INTO public.roles (id, company_id, name, permissions)
             VALUES ($1, $2, $3, $4::jsonb)`,
            [newRoleId, companyId, safeName, JSON.stringify(nextPerms)]
          );
          await client.query(
            `UPDATE public.company_users SET role_id = $3 WHERE company_id = $1 AND user_id = $2`,
            [companyId, targetUserId, newRoleId]
          );
        }
      }

      await client.query(
        `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, old_values, new_values)
         VALUES ($1, $2, 'STAFF_MEMBER_UPDATED', 'company_users', $3, $4::jsonb, $5::jsonb)`,
        [
          companyId,
          actorUserId,
          targetUserId,
          JSON.stringify({
            roleName: current.role_name,
            permissions: sanitizePermissions(current.role_permissions),
          }),
          JSON.stringify({
            fullName: nextFullName,
            roleName: nextRoleName,
            roleCode: inferRoleCode(nextRoleName, nextPerms),
            permissions: nextPerms,
            passwordChanged: Boolean(data.password),
          }),
        ]
      );

      await client.query('COMMIT');

      res.json({
        success: true,
        message: 'Profil et autorisations de l’employé mis à jour.',
        data: {
          id: targetUserId,
          email: current.email,
          fullName: nextFullName,
          roleName: nextRoleName,
          roleCode: inferRoleCode(nextRoleName, nextPerms),
          isOwner: nextPerms.all === true,
          permissions: nextPerms,
        },
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { });
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    next(error);
  }
});

/**
 * 4b. Étape 2 — postes multiples, droits individuels et plafond de remise d'une affectation.
 * API seule (décision D2), réservée au PROPRIÉTAIRE de l'établissement :
 *  - un compte délégué (staff:manage sans all) est toujours refusé (règle M1 : il n'attribue aucun droit
 *    et ne peut donc ni accorder plus que ce qu'il a, ni créer un accès privilégié) ;
 *  - « all » est refusé dans les droits individuels, toute permission hors de la liste officielle aussi ;
 *  - le poste propriétaire ne s'attribue pas par cette route et le compte propriétaire n'a pas de droits individuels ;
 *  - on ne modifie pas ses propres droits.
 */
const accessSchema = z
  .object({
    roleIds: z.array(z.string().uuid()).min(1).max(10).optional(),
    primaryRoleId: z.string().uuid().optional(),
    permissionOverrides: z
      .object({ grant: z.array(z.any()).max(64).optional(), deny: z.array(z.any()).max(64).optional() })
      .strict()
      .optional(),
    maxDiscountPct: z.number().min(0).max(100).nullable().optional(),
  })
  .strict();

staffRouter.put('/:userId/access', guard.perm('staff:manage'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    const actorUserId = req.auth!.userId;
    const targetUserId = z.string().uuid().parse(req.params.userId);

    if (!isActorOwner(req)) {
      staffRightsOwnerOnlyResponse(
        res,
        'Seul le propriétaire peut modifier les postes, les droits individuels ou le plafond de remise d’un membre de l’équipe.'
      );
      return;
    }
    if (targetUserId === actorUserId) {
      res.status(400).json({
        success: false,
        error: { code: 'SELF_ACCESS_CHANGE_FORBIDDEN', message: 'Vous ne pouvez pas modifier vos propres droits.' },
      });
      return;
    }

    const data = accessSchema.parse(req.body);
    let overrides: ReturnType<typeof normalizeOverrides> | undefined;
    if (data.permissionOverrides) {
      const checked = validateOverridesInput(data.permissionOverrides);
      if (!checked.ok) {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_PERMISSION_OVERRIDES', message: checked.message },
          fields: [{ field: `permissionOverrides.${checked.field}`, message: checked.message }],
        });
        return;
      }
      overrides = checked.value;
    }
    if (data.primaryRoleId && !data.roleIds) {
      res.status(400).json({
        success: false,
        error: { code: 'ROLE_IDS_REQUIRED', message: 'Indiquez la liste complète des postes avec le poste principal.' },
      });
      return;
    }

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await setAuditActor(client, auditActorOf(req));

      const memberRes = await client.query(
        `SELECT cu.user_id, cu.role_id, r.permissions AS role_permissions
         FROM public.company_users cu
         LEFT JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
         WHERE cu.company_id = $1 AND cu.user_id = $2
         FOR UPDATE OF cu`,
        [companyId, targetUserId]
      );
      if (memberRes.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ success: false, error: 'Employé introuvable dans cet établissement.' });
        return;
      }
      const current = memberRes.rows[0];
      if (sanitizePermissions(current.role_permissions).all === true) {
        await client.query('ROLLBACK');
        res.status(400).json({
          success: false,
          error: {
            code: 'OWNER_ACCESS_IMMUTABLE',
            message: 'Un compte propriétaire a déjà tous les droits : postes et droits individuels ne s’y appliquent pas.',
          },
        });
        return;
      }

      if (data.roleIds) {
        const roleIds = [...new Set(data.roleIds)];
        const rolesRes = await client.query(
          `SELECT id, permissions FROM public.roles WHERE company_id = $1 AND id = ANY($2::UUID[])`,
          [companyId, roleIds]
        );
        if (rolesRes.rows.length !== roleIds.length) {
          await client.query('ROLLBACK');
          res.status(400).json({
            success: false,
            error: { code: 'UNKNOWN_ROLE', message: 'Un des postes indiqués n’existe pas dans cet établissement.' },
          });
          return;
        }
        if (rolesRes.rows.some((r: any) => sanitizePermissions(r.permissions).all === true)) {
          await client.query('ROLLBACK');
          staffRightsOwnerOnlyResponse(res, 'Le poste propriétaire ne s’attribue pas par cette action.');
          return;
        }
        const primaryRoleId =
          data.primaryRoleId || (roleIds.includes(current.role_id) ? current.role_id : roleIds[0]);
        if (!roleIds.includes(primaryRoleId)) {
          await client.query('ROLLBACK');
          res.status(400).json({
            success: false,
            error: { code: 'PRIMARY_ROLE_NOT_IN_LIST', message: 'Le poste principal doit faire partie des postes attribués.' },
          });
          return;
        }
        if (primaryRoleId !== current.role_id) {
          // Le trigger de la migration 015 recopie le nouveau poste principal dans company_user_roles.
          await client.query(
            `UPDATE public.company_users SET role_id = $3 WHERE company_id = $1 AND user_id = $2`,
            [companyId, targetUserId, primaryRoleId]
          );
        }
        await client.query(
          `DELETE FROM public.company_user_roles
           WHERE company_id = $1 AND user_id = $2 AND NOT (role_id = ANY($3::UUID[]))`,
          [companyId, targetUserId, roleIds]
        );
        for (const roleId of roleIds) {
          await client.query(
            `INSERT INTO public.company_user_roles (company_id, user_id, role_id, is_primary, created_by)
             VALUES ($1, $2, $3, FALSE, (SELECT u.id FROM public.users u WHERE u.id = $4::UUID))
             ON CONFLICT (company_id, user_id, role_id) DO NOTHING`,
            [companyId, targetUserId, roleId, actorUserId]
          );
        }
      }

      if (overrides) {
        await client.query(
          `UPDATE public.company_users SET permission_overrides = $3::jsonb WHERE company_id = $1 AND user_id = $2`,
          [companyId, targetUserId, JSON.stringify(overrides)]
        );
      }
      if (data.maxDiscountPct !== undefined) {
        const limits = data.maxDiscountPct === null ? {} : { max_discount_pct: data.maxDiscountPct };
        await client.query(
          `UPDATE public.company_users SET limits = $3::jsonb WHERE company_id = $1 AND user_id = $2`,
          [companyId, targetUserId, JSON.stringify(limits)]
        );
      }

      const afterRes = await client.query(
        `SELECT cu.role_id, r.permissions AS role_permissions, ${ACCESS_COLUMNS_SQL},
                (SELECT COALESCE(jsonb_agg(cur.role_id ORDER BY cur.is_primary DESC, cur.created_at), '[]'::jsonb)
                   FROM public.company_user_roles cur
                  WHERE cur.company_id = cu.company_id AND cur.user_id = cu.user_id) AS role_ids
         FROM public.company_users cu
         LEFT JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
         WHERE cu.company_id = $1 AND cu.user_id = $2`,
        [companyId, targetUserId]
      );
      await client.query('COMMIT');

      const after = afterRes.rows[0];
      res.json({
        success: true,
        message: 'Accès de l’employé mis à jour.',
        data: {
          userId: targetUserId,
          primaryRoleId: after.role_id,
          roleIds: after.role_ids,
          permissionOverrides: normalizeOverrides(after.permission_overrides),
          maxDiscountPct: resolveMaxDiscountPct(after.limits),
          effectivePermissions: computeEffectivePermissions(
            after.union_permissions || after.role_permissions,
            after.permission_overrides
          ),
        },
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { });
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    next(error);
  }
});

// 5. Suspension ou réactivation d'un employé (avec révocation immédiate des sessions)
staffRouter.post('/:userId/status', guard.perm('staff:manage', { readOnly: isSuspensionRequest }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    const actorUserId = req.auth!.userId;
    const targetUserId = z.string().uuid().parse(req.params.userId);
    const { isActive, reason } = z
      .object({ isActive: z.boolean(), reason: z.string().max(300).optional() })
      .parse(req.body);

    if (targetUserId === actorUserId && !isActive) {
      res.status(400).json({
        success: false,
        error: 'Vous ne pouvez pas suspendre votre propre compte propriétaire.',
      });
      return;
    }

    await withCompanyQuotaLock(`users:${companyId}`, async () => {
      const client = await adminPool.connect();
      try {
        await client.query('BEGIN');

        await setAuditActor(client, auditActorOf(req));

        const memberRes = await client.query(
          `SELECT cu.user_id, cu.is_active, u.email, u.full_name, u.is_active AS user_active
           FROM public.company_users cu
           JOIN public.users u ON u.id = cu.user_id
           WHERE cu.company_id = $1 AND cu.user_id = $2
           LIMIT 1`,
          [companyId, targetUserId]
        );
        if (memberRes.rows.length === 0) {
          await client.query('ROLLBACK');
          res.status(404).json({ success: false, error: 'Employé introuvable dans cet établissement.' });
          return;
        }

        const wasActive = Boolean(memberRes.rows[0].is_active && memberRes.rows[0].user_active);
        if (isActive && !wasActive) {
          await enforceSubscriptionQuota(client, companyId, 'users');
        }

        // Étape 2 : la suspension est datée, attribuée et motivée ; la réactivation l'efface.
        // Les sessions de ce compte pour cet établissement sont révoquées ci-dessous (et par trigger).
        await client.query(
          `UPDATE public.company_users
           SET is_active = $3,
               suspended_at = CASE WHEN $3::BOOLEAN THEN NULL ELSE COALESCE(suspended_at, NOW()) END,
               suspended_by = CASE WHEN $3::BOOLEAN THEN NULL
                                   ELSE (SELECT u.id FROM public.users u WHERE u.id = $4::UUID) END,
               suspension_reason = CASE WHEN $3::BOOLEAN THEN NULL ELSE $5::TEXT END
           WHERE company_id = $1 AND user_id = $2`,
          [companyId, targetUserId, isActive, actorUserId, reason ? reason.slice(0, 500) : null]
        );

        // Si l'utilisateur n'appartient qu'à cet établissement, synchroniser users.is_active
        const otherMemberships = await client.query(
          `SELECT COUNT(*)::INT AS cnt FROM public.company_users WHERE user_id = $1 AND company_id <> $2`,
          [targetUserId, companyId]
        );
        if (Number(otherMemberships.rows[0]?.cnt || 0) === 0) {
          await client.query(
            `UPDATE public.users SET is_active = $2, updated_at = NOW() WHERE id = $1`,
            [targetUserId, isActive]
          );
        }

        if (!isActive) {
          await client.query(
            `UPDATE public.user_sessions
             SET revoked_at = NOW()
             WHERE company_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
            [companyId, targetUserId]
          );
        }

        // D3 (étape 3) : account.suspended (avec le motif) / account.reactivated sont écrits par le
        // déclencheur de company_users, avec l'auteur réel ; plus d'écriture applicative en double.
        await client.query('COMMIT');

        res.json({
          success: true,
          message: isActive ? 'Compte employé réactivé.' : 'Compte employé suspendu et déconnecté.',
          data: {
            userId: targetUserId,
            isActive,
          },
        });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        throw err;
      } finally {
        client.release();
      }
    });
  } catch (error) {
    next(error);
  }
});

// 5b. Suppression ou retrait d'un employé de l'établissement (libère une place dans le quota d'utilisateurs)
staffRouter.delete('/:userId', guard.perm('staff:manage'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    const actorUserId = req.auth!.userId;
    const targetUserId = z.string().uuid().parse(req.params.userId);

    if (targetUserId === actorUserId) {
      res.status(400).json({
        success: false,
        error: 'Vous ne pouvez pas supprimer votre propre compte propriétaire.',
      });
      return;
    }

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');

      await setAuditActor(client, auditActorOf(req));

      const memberRes = await client.query(
        `SELECT cu.user_id, u.email, u.full_name
         FROM public.company_users cu
         JOIN public.users u ON u.id = cu.user_id
         WHERE cu.company_id = $1 AND cu.user_id = $2
         LIMIT 1`,
        [companyId, targetUserId]
      );
      if (memberRes.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ success: false, error: 'Employé introuvable dans cet établissement.' });
        return;
      }

      await client.query(
        `UPDATE public.user_sessions
         SET revoked_at = NOW()
         WHERE company_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
        [companyId, targetUserId]
      );

      await client.query(
        `DELETE FROM public.company_users WHERE company_id = $1 AND user_id = $2`,
        [companyId, targetUserId]
      );

      await client.query(
        `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, new_values)
         VALUES ($1, $2, 'STAFF_MEMBER_REMOVED', 'company_users', $3, $4::jsonb)`,
        [
          companyId,
          actorUserId,
          targetUserId,
          JSON.stringify({
            targetEmail: memberRes.rows[0].email,
            targetFullName: memberRes.rows[0].full_name,
          }),
        ]
      );

      await client.query('COMMIT');
      res.json({
        success: true,
        message: 'Employé retiré de l’établissement et place libérée dans votre quota.',
        data: { userId: targetUserId, removed: true },
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { });
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    next(error);
  }
});

// 6. Historique des activités de l'équipe (scopé strictement à company_id)
staffRouter.get('/activity', guard.perm('staff:manage'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    const userIdFilter = req.query.userId ? z.string().uuid().parse(String(req.query.userId)) : null;
    const limitRaw = Number(req.query.limit || 80);
    const limit = Number.isFinite(limitRaw) ? Math.max(10, Math.min(200, Math.floor(limitRaw))) : 80;

    const params: any[] = [companyId];
    let where = `al.company_id = $1`;
    if (userIdFilter) {
      params.push(userIdFilter);
      where += ` AND al.user_id = $${params.length}`;
    }
    params.push(limit);

    const result = await adminPool.query(
      `SELECT al.id, al.created_at, al.action, al.table_name, al.record_id, al.source,
              u.id AS user_id, u.full_name AS user_name, u.email AS user_email
       FROM public.audit_logs al
       LEFT JOIN public.users u ON u.id = al.user_id
       WHERE ${where}
       ORDER BY al.created_at DESC
       LIMIT $${params.length}`,
      params
    );

    // Contrat de l'écran « Historique d'activité de l'équipe » (staff-ui.js) : noms camelCase explicites.
    // actorId / actorName / actorEmail sont nuls seulement quand l'action n'a réellement pas d'auteur.
    const data = result.rows.map((row: any) => ({
      id: row.id,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      action: row.action,
      module: row.table_name || null,
      recordId: row.record_id || null,
      source: row.source || null,
      actorId: row.user_id || null,
      actorName: row.user_name || null,
      actorEmail: row.user_email || null,
    }));

    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

// 7. Définition ou réinitialisation d'un code PIN rapide à 4 chiffres pour un membre
staffRouter.post('/:userId/pin', guard.perm('staff:manage'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    const actorUserId = req.auth!.userId;
    const targetUserId = z.string().uuid().parse(req.params.userId);
    const parsed = z.object({ pin: z.string().trim() }).parse(req.body);
    const normalizedPin = normalizeStaffPin(parsed.pin);

    if (!normalizedPin) {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_PIN_FORMAT',
          message: 'Le code PIN doit contenir exactement 4 chiffres numériques (ex: 4829).',
        },
        fields: [{ field: 'pin', message: 'Le code PIN doit contenir exactement 4 chiffres numériques (ex: 4829).' }],
      });
      return;
    }

    const pinHash = hashStaffPin(normalizedPin);
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');

      await setAuditActor(client, auditActorOf(req));
      const upd = await client.query(
        `UPDATE public.company_users cu
         SET pin_hash = $3,
             pin_failed_attempts = 0,
             pin_locked_until = NULL,
             pin_updated_at = NOW()
         FROM public.users u
         WHERE cu.company_id = $1 AND cu.user_id = $2 AND u.id = cu.user_id
         RETURNING cu.user_id, u.full_name, cu.pin_updated_at`,
        [companyId, targetUserId, pinHash]
      );
      if (upd.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ success: false, error: 'Employé introuvable dans cet établissement.' });
        return;
      }

      await client.query(
        `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, new_values)
         VALUES ($1, $2, 'STAFF_PIN_UPDATED', 'company_users', $3, $4::jsonb)`,
        [
          companyId,
          actorUserId,
          targetUserId,
          JSON.stringify({ targetName: upd.rows[0].full_name, pinConfigured: true }),
        ]
      );

      await client.query('COMMIT');
      res.json({
        success: true,
        message: `Code PIN 4 chiffres enregistré pour ${upd.rows[0].full_name}.`,
        data: { userId: targetUserId, hasPin: true, pinUpdatedAt: upd.rows[0].pin_updated_at },
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { });
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    next(error);
  }
});

// 8. Suppression du code PIN d'un membre
staffRouter.delete('/:userId/pin', guard.perm('staff:manage'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    const actorUserId = req.auth!.userId;
    const targetUserId = z.string().uuid().parse(req.params.userId);

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');

      await setAuditActor(client, auditActorOf(req));
      const upd = await client.query(
        `UPDATE public.company_users
         SET pin_hash = NULL,
             pin_failed_attempts = 0,
             pin_locked_until = NULL,
             pin_updated_at = NULL
         WHERE company_id = $1 AND user_id = $2
         RETURNING user_id`,
        [companyId, targetUserId]
      );
      if (upd.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ success: false, error: 'Employé introuvable.' });
        return;
      }

      await client.query(
        `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, new_values)
         VALUES ($1, $2, 'STAFF_PIN_REMOVED', 'company_users', $3, $4::jsonb)`,
        [companyId, actorUserId, targetUserId, JSON.stringify({ pinConfigured: false })]
      );
      await client.query('COMMIT');
      res.json({ success: true, message: 'Code PIN désactivé.', data: { userId: targetUserId, hasPin: false } });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { });
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    next(error);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Étape 3 (§ 3.1) — affectations à plusieurs établissements de l'organisation
// ─────────────────────────────────────────────────────────────────────────────

const assignmentSchema = z.object({
  companyId: z.string().uuid(),
  rolePresets: z.array(z.string().min(1).max(40)).min(1).max(8),
  primaryRolePreset: z.string().min(1).max(40).optional(),
});

async function isMemberOfCurrentCompany(companyId: string, userId: string): Promise<boolean> {
  const res = await adminPool.query(
    `SELECT 1 FROM public.company_users WHERE company_id = $1 AND user_id = $2 LIMIT 1`,
    [companyId, userId]
  );
  return res.rows.length > 0;
}

staffRouter.get(
  '/:userId/assignments',
  guard.perm('staff:manage', { ownerOnly: true, readOnly: 'not-applicable' }),
  async (req, res, next) => {
    try {
      await ensureDatabaseReady();
      const targetUserId = z.string().uuid().parse(req.params.userId);
      const companyId = req.auth!.companyId;
      if (!(await isMemberOfCurrentCompany(companyId, targetUserId))) {
        res.status(404).json({ success: false, error: 'Employé introuvable dans cet établissement.' });
        return;
      }
      const ownerCompanies = await ownerCompaniesInCurrentOrg(req.auth!.userId, companyId);
      const ids = ownerCompanies.map((c) => c.id);
      const rows = await adminPool.query(
        `SELECT cu.company_id, cu.is_active, cu.suspended_at, cu.suspension_reason, r.name AS primary_role_name,
                COALESCE((SELECT array_agg(r2.name ORDER BY cur.is_primary DESC, r2.name)
                          FROM public.company_user_roles cur
                          JOIN public.roles r2 ON r2.company_id = cur.company_id AND r2.id = cur.role_id
                          WHERE cur.company_id = cu.company_id AND cur.user_id = cu.user_id), ARRAY[]::TEXT[]) AS role_names
         FROM public.company_users cu
         LEFT JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
         WHERE cu.user_id = $1 AND cu.company_id = ANY($2::UUID[])`,
        [targetUserId, ids]
      );
      const byCompany = new Map(rows.rows.map((r: any) => [r.company_id, r]));
      res.json({
        success: true,
        data: ownerCompanies.map((c) => {
          const a: any = byCompany.get(c.id);
          return {
            companyId: c.id,
            companyName: c.name,
            current: c.id === companyId,
            assigned: Boolean(a),
            isActive: Boolean(a?.is_active),
            suspendedAt: a?.suspended_at || null,
            suspensionReason: a?.suspension_reason || null,
            primaryRoleName: a?.primary_role_name || null,
            roleNames: a?.role_names || [],
          };
        }),
      });
    } catch (error) {
      next(error);
    }
  }
);

staffRouter.post('/:userId/assignments', guard.perm('staff:manage', { ownerOnly: true }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const targetUserId = z.string().uuid().parse(req.params.userId);
    const companyId = req.auth!.companyId;
    const actorUserId = req.auth!.userId;
    const data = assignmentSchema.parse(req.body);

    if (data.companyId === companyId) {
      res.status(400).json({
        success: false,
        error: { code: 'ASSIGNMENT_CURRENT_COMPANY', message: 'Pour l’établissement actif, modifiez les postes depuis la fiche de l’employé.' },
      });
      return;
    }
    if (targetUserId === actorUserId) {
      res.status(400).json({ success: false, error: { code: 'SELF_ASSIGNMENT_FORBIDDEN', message: 'Vous ne pouvez pas modifier vos propres affectations.' } });
      return;
    }
    if (!(await isMemberOfCurrentCompany(companyId, targetUserId))) {
      res.status(404).json({ success: false, error: 'Employé introuvable dans cet établissement.' });
      return;
    }
    const ownerCompanies = await ownerCompaniesInCurrentOrg(actorUserId, companyId);
    if (!ownerCompanies.some((c) => c.id === data.companyId)) {
      res.status(403).json({
        success: false,
        error: { code: 'ESTABLISHMENT_ACCESS_DENIED', message: 'Cet établissement ne fait pas partie de votre organisation.' },
        fields: [{ field: 'companyId', message: 'Choisissez un établissement de votre organisation.' }],
      });
      return;
    }

    const codes = [...new Set(data.rolePresets.map((c) => c.trim().toLowerCase()))];
    const presets = codes.map((code) => getRolePreset(code));
    if (presets.some((p) => !p)) {
      res.status(400).json({
        success: false,
        error: { code: 'UNKNOWN_ROLE_PRESET', message: 'Un des postes indiqués est inconnu.' },
        fields: [{ field: 'rolePresets', message: 'Un des postes indiqués est inconnu.' }],
      });
      return;
    }
    if (presets.some((p) => p!.code === 'owner' || p!.permissions.all === true)) {
      staffRightsOwnerOnlyResponse(res, 'Le poste propriétaire ne s’attribue pas par une affectation.');
      return;
    }
    const primaryCode = (data.primaryRolePreset || codes[0]).trim().toLowerCase();
    if (!codes.includes(primaryCode)) {
      res.status(400).json({
        success: false,
        error: { code: 'PRIMARY_ROLE_NOT_IN_LIST', message: 'Le poste principal doit faire partie des postes attribués.' },
        fields: [{ field: 'primaryRolePreset', message: 'Le poste principal doit faire partie des postes attribués.' }],
      });
      return;
    }

    const targetCompanyId = data.companyId;
    try {
    await withCompanyQuotaLock(`users:${targetCompanyId}`, async () => {
      const client = await adminPool.connect();
      try {
        await client.query('BEGIN');
        await setAuditActor(client, auditActorOf(req));

        const existing = await client.query(
          `SELECT is_active FROM public.company_users WHERE company_id = $1 AND user_id = $2 FOR UPDATE`,
          [targetCompanyId, targetUserId]
        );
        if (!existing.rows[0]?.is_active) {
          await enforceSubscriptionQuota(client, targetCompanyId, 'users');
        }

        // Le poste est recréé dans l'établissement cible à partir du préréglage (jamais copié d'un autre).
        const roleIdByCode = new Map<string, string>();
        for (const preset of presets as RolePreset[]) {
          const found = await client.query(
            `SELECT id FROM public.roles WHERE company_id = $1 AND name = $2 AND permissions = $3::jsonb LIMIT 1`,
            [targetCompanyId, preset.name, JSON.stringify(preset.permissions)]
          );
          let roleId = found.rows[0]?.id as string | undefined;
          if (!roleId) {
            const nameTaken = await client.query(`SELECT 1 FROM public.roles WHERE company_id = $1 AND name = $2 LIMIT 1`, [targetCompanyId, preset.name]);
            const roleName = nameTaken.rows.length > 0 ? buildUniqueRoleName(preset.name, String(targetUserId).slice(0, 6), true) : preset.name;
            roleId = crypto.randomUUID();
            await client.query(
              `INSERT INTO public.roles (id, company_id, name, permissions) VALUES ($1, $2, $3, $4::jsonb)`,
              [roleId, targetCompanyId, roleName, JSON.stringify(preset.permissions)]
            );
          }
          roleIdByCode.set(preset.code, roleId);
        }
        const primaryRoleId = roleIdByCode.get(primaryCode)!;
        const roleIds = [...roleIdByCode.values()];

        // Le trigger de la migration 015 recopie le poste principal dans company_user_roles
        // et écrit account.created / account.reactivated avec l'auteur réel.
        await client.query(
          `INSERT INTO public.company_users (company_id, user_id, role_id, is_active)
           VALUES ($1, $2, $3, TRUE)
           ON CONFLICT (company_id, user_id) DO UPDATE
           SET role_id = EXCLUDED.role_id, is_active = TRUE, suspended_at = NULL, suspended_by = NULL, suspension_reason = NULL`,
          [targetCompanyId, targetUserId, primaryRoleId]
        );
        await client.query(
          `DELETE FROM public.company_user_roles
           WHERE company_id = $1 AND user_id = $2 AND NOT (role_id = ANY($3::UUID[]))`,
          [targetCompanyId, targetUserId, roleIds]
        );
        for (const roleId of roleIds) {
          await client.query(
            `INSERT INTO public.company_user_roles (company_id, user_id, role_id, is_primary, created_by)
             VALUES ($1, $2, $3, FALSE, (SELECT u.id FROM public.users u WHERE u.id = $4::UUID))
             ON CONFLICT (company_id, user_id, role_id) DO NOTHING`,
            [targetCompanyId, targetUserId, roleId, actorUserId]
          );
        }
        // Un compte rattaché à un établissement actif n'est plus désactivé globalement.
        await client.query(`UPDATE public.users SET is_active = TRUE, updated_at = NOW() WHERE id = $1 AND is_active = FALSE`, [targetUserId]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });
    } catch (err) {
      if (err instanceof TermsReacceptanceRequiredError) {
        res.status(409).json({
          success: false,
          error: {
            code: 'TARGET_TERMS_NOT_ACCEPTED',
            message:
              'Les conditions d’utilisation n’ont pas encore été acceptées dans cet établissement. Ouvrez-le une fois (changement d’établissement) pour les accepter, puis recommencez.',
          },
        });
        return;
      }
      throw err;
    }

    res.status(201).json({
      success: true,
      message: 'Affectation enregistrée.',
      data: { companyId: targetCompanyId, rolePresets: codes, primaryRolePreset: primaryCode },
    });
  } catch (error) {
    next(error);
  }
});

staffRouter.delete('/:userId/assignments/:companyId', guard.perm('staff:manage', { ownerOnly: true }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const targetUserId = z.string().uuid().parse(req.params.userId);
    const targetCompanyId = z.string().uuid().parse(req.params.companyId);
    const companyId = req.auth!.companyId;
    const actorUserId = req.auth!.userId;

    if (targetUserId === actorUserId) {
      res.status(400).json({ success: false, error: { code: 'SELF_ASSIGNMENT_FORBIDDEN', message: 'Vous ne pouvez pas modifier vos propres affectations.' } });
      return;
    }
    if (targetCompanyId === companyId) {
      res.status(400).json({
        success: false,
        error: { code: 'ASSIGNMENT_CURRENT_COMPANY', message: 'Pour l’établissement actif, suspendez ou retirez l’employé depuis sa fiche.' },
      });
      return;
    }
    if (!(await isMemberOfCurrentCompany(companyId, targetUserId))) {
      res.status(404).json({ success: false, error: 'Employé introuvable dans cet établissement.' });
      return;
    }
    const ownerCompanies = await ownerCompaniesInCurrentOrg(actorUserId, companyId);
    if (!ownerCompanies.some((c) => c.id === targetCompanyId)) {
      res.status(403).json({
        success: false,
        error: { code: 'ESTABLISHMENT_ACCESS_DENIED', message: 'Cet établissement ne fait pas partie de votre organisation.' },
      });
      return;
    }

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await setAuditActor(client, auditActorOf(req));
      // Désactivation, jamais de suppression : l'historique et les ventes gardent leur auteur.
      const upd = await client.query(
        `UPDATE public.company_users
         SET is_active = FALSE,
             suspended_at = COALESCE(suspended_at, NOW()),
             suspended_by = (SELECT u.id FROM public.users u WHERE u.id = $3::UUID),
             suspension_reason = 'Affectation retirée par le propriétaire'
         WHERE company_id = $1 AND user_id = $2 AND is_active = TRUE
         RETURNING user_id`,
        [targetCompanyId, targetUserId, actorUserId]
      );
      await client.query(
        `UPDATE public.user_sessions SET revoked_at = NOW()
         WHERE company_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
        [targetCompanyId, targetUserId]
      );
      await client.query('COMMIT');
      if (upd.rows.length === 0) {
        res.status(404).json({ success: false, error: 'Aucune affectation active dans cet établissement.' });
        return;
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    res.json({ success: true, message: 'Affectation retirée : le compte n’a plus accès à cet établissement.' });
  } catch (error) {
    next(error);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Étape 3 (§ 3.4) — sessions actives et « Déconnecter partout » (E5 : permis en lecture seule)
// Portée : le propriétaire voit les établissements de l'organisation dont il est propriétaire actif ;
// le gérant, l'établissement actif seulement.
// ─────────────────────────────────────────────────────────────────────────────

async function sessionScopeCompanyIds(req: any): Promise<string[]> {
  const companyId = req.auth!.companyId as string;
  if (!isActorOwner(req)) return [companyId];
  const ids = (await ownerCompaniesInCurrentOrg(req.auth!.userId, companyId)).map((c) => c.id);
  return ids.includes(companyId) ? ids : [companyId, ...ids];
}

staffRouter.get('/:userId/sessions', guard.perm('staff:manage', { readOnly: 'not-applicable' }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const targetUserId = z.string().uuid().parse(req.params.userId);
    if (!(await isMemberOfCurrentCompany(req.auth!.companyId, targetUserId))) {
      res.status(404).json({ success: false, error: 'Employé introuvable dans cet établissement.' });
      return;
    }
    const scope = await sessionScopeCompanyIds(req);
    const result = await adminPool.query(
      `SELECT s.id, s.company_id, c.name AS company_name, s.created_at, s.expires_at, s.token_hash = $3 AS is_current,
              s.device_label, COALESCE(s.last_seen_at, s.created_at) AS last_seen_at
       FROM public.user_sessions s
       JOIN public.companies c ON c.id = s.company_id
       WHERE s.user_id = $1 AND s.company_id = ANY($2::UUID[])
         AND s.revoked_at IS NULL AND s.expires_at > NOW()
       ORDER BY s.created_at DESC
       LIMIT 50`,
      [targetUserId, scope, req.auth!.tokenHash || '']
    );
    res.json({
      success: true,
      data: result.rows.map((r: any) => ({
        id: r.id,
        companyId: r.company_id,
        companyName: r.company_name,
        openedAt: r.created_at,
        expiresAt: r.expires_at,
        // Migration 017 : appareil (navigateur et système) et dernière activité (mise à jour au plus toutes les 5 min).
        device: r.device_label || null,
        lastSeenAt: r.last_seen_at,
        current: r.is_current === true,
      })),
    });
  } catch (error) {
    next(error);
  }
});

staffRouter.post('/:userId/sessions/revoke', guard.perm('staff:manage', { readOnly: 'allow' }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const targetUserId = z.string().uuid().parse(req.params.userId);
    const companyId = req.auth!.companyId;
    if (!(await isMemberOfCurrentCompany(companyId, targetUserId))) {
      res.status(404).json({ success: false, error: 'Employé introuvable dans cet établissement.' });
      return;
    }
    const scope = await sessionScopeCompanyIds(req);
    const isSelf = targetUserId === req.auth!.userId;
    const client = await adminPool.connect();
    let count = 0;
    try {
      await client.query('BEGIN');
      await setAuditActor(client, auditActorOf(req));
      // Sur son propre compte, la session en cours est conservée.
      const upd = await client.query(
        `UPDATE public.user_sessions SET revoked_at = NOW()
         WHERE user_id = $1 AND company_id = ANY($2::UUID[]) AND revoked_at IS NULL
           AND ($3::BOOLEAN = FALSE OR token_hash <> $4)
         RETURNING id`,
        [targetUserId, scope, isSelf, req.auth!.tokenHash || '']
      );
      count = upd.rows.length;
      await client.query(
        `SELECT public.app_audit_write($1::UUID, 'sessions.revoked_all', 'user_sessions', $2::UUID, NULL, $3::jsonb)`,
        [companyId, targetUserId, JSON.stringify({ count, establishments: scope.length, self: isSelf })]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    res.json({
      success: true,
      message: count > 0 ? `${count} ${count > 1 ? 'sessions fermées' : 'session fermée'}.` : 'Aucune session ouverte.',
      data: { revoked: count },
    });
  } catch (error) {
    next(error);
  }
});

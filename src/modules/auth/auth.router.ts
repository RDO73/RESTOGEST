import { checkCountryPhone } from '../shared/country-phone.js';
import {
  MAX_TABLES_AT_SIGNUP,
  createNewCompanyQrSettings,
  createNewCompanyTables,
} from '../qr/new-company-setup.js';
import { guard } from '../../auth/guard.js';
import { SPACE_LABELS, homeRouteFor, navFor, resolveSpace } from '../../auth/spaces.js';
import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { adminPool, appPool, ensureDatabaseReady } from '../../db/pool.js';
import { withTenantContext } from '../../db/tenant-context.js';
import {
  DEMO_COMPANY_NAME,
  DEMO_EMAIL,
  DEMO_FULL_NAME,
  DEMO_TENANT_ID,
  DEMO_USER_ID,
  ensureDemoEnvironment,
  evictHydratedSession,
  resetDemoEnvironment,
} from '../../db/demo-seed.js';
import { hashPassword, verifyPassword } from '../../auth/password.js';
import {
  normalizeStaffPin,
  normalizeWhatsappPhone,
  verifyStaffPin,
} from './pin-and-phone.js';
import {
  expandImpliedPermissions,
  inferRoleCode,
  isPrivilegedPermissions,
  sanitizePermissions,
  type PermissionsMap,
} from '../../auth/permissions.js';
import { ACCESS_COLUMNS_SQL, effectivePermissionsFromRow } from '../../auth/access.js';
import { setAuditActor } from '../../db/audit-context.js';
import {
  clearSessionCookie,
  generateSessionToken,
  markTokenRevoked,
  RESTAURANT_SESSION_MS,
  setSessionCookie,
} from '../../auth/jwt.js';
import { requireAuth } from '../../middlewares/auth-middleware.js';
import { ownerCompaniesInCurrentOrg } from '../../auth/org-scope.js';
import { restaurantSessionDevice } from '../../admin/device.js';
import {
  checkLoginRateLimit,
  recordLoginFailure,
  resetLoginFailures,
} from '../../middlewares/rate-limit.js';
import {
  enforceSubscriptionQuota,
  getRequiredLegalVersions,
  getUserTermsAcceptanceStatus,
  initializeCompanyTrialSubscription,
  recordUserTermsAcceptance,
  resolveCompanySubscriptionState,
  withCompanyQuotaLock,
} from '../subscriptions/subscription-guard.service.js';

export const authRouter = Router();

const RegisterSchema = z.object({
  companyName: z.string().min(2).max(255),
  businessType: z.enum(['restaurant', 'pastry_shop', 'both']),
  countryCode: z.string().min(2).max(10).default('SN'),
  currency: z.string().min(2).max(10).optional(),
  whatsappPhone: z.string().max(40).optional().nullable(),
  email: z.string().email(),
  password: z.string().min(8),
  fullName: z.string().min(2),
  acceptTerms: z.boolean().optional(),
  acceptCgu: z.boolean().optional(),
  acceptCgv: z.boolean().optional(),
  cguVersion: z.string().min(1).max(40).optional(),
  cgvVersion: z.string().min(1).max(40).optional(),
  privacyPolicyVersion: z.string().min(1).max(40).optional(),
  // Lot D (D3) : nombre de tables de la salle, demandé à l'inscription (0 = vente à emporter seulement).
  tableCount: z.number().int().min(0).max(MAX_TABLES_AT_SIGNUP).optional(),
});

const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  companyId: z.string().uuid().optional(),
});

/**
 * Échec de connexion : réponse identique quel que soit le motif (compte inconnu, inactif, mauvais mot de
 * passe), pour ne jamais révéler quels comptes existent. Le message neutre est rattaché au champ mot de passe.
 * `error` reste inchangé pour les appels existants ; `code` et `fields` sont des ajouts.
 */
const INVALID_CREDENTIALS_MESSAGE = 'E-mail ou mot de passe incorrect.';
const INVALID_CREDENTIALS_BODY = Object.freeze({
  success: false,
  error: 'Identifiants invalides',
  code: 'INVALID_CREDENTIALS',
  message: INVALID_CREDENTIALS_MESSAGE,
  fields: [{ field: 'password', message: INVALID_CREDENTIALS_MESSAGE }],
});

async function issueDemoSessionResponse(res: Response, statusCode: number): Promise<void> {
  const session = generateSessionToken(DEMO_USER_ID, DEMO_TENANT_ID, {
    tenantId: DEMO_TENANT_ID,
    role: 'owner',
    roleName: 'Propriétaire',
    permissions: { all: true },
    email: DEMO_EMAIL,
    fullName: DEMO_FULL_NAME,
    companyName: DEMO_COMPANY_NAME,
    businessType: 'both',
    currency: 'XOF',
    isDemo: true,
  });

  await ensureDemoEnvironment(session.tokenHash);
  setSessionCookie(res, session.token);

  res.status(statusCode).json({
    success: true,
    data: {
      token: session.token,
      companyId: DEMO_TENANT_ID,
      tenantId: DEMO_TENANT_ID,
      userId: DEMO_USER_ID,
      role: 'owner',
      email: DEMO_EMAIL,
      isDemo: true,
    },
  });
}

// Lancement immédiat de l'environnement de démonstration (stateless + auto-seed déterministe)
authRouter.post('/demo', guard.public('ouverture de la démo publique'), async (_req, res, next) => {
  try {
    await ensureDatabaseReady();
    await issueDemoSessionResponse(res, 200);
  } catch (error) {
    next(error);
  }
});

// Réinitialisation manuelle de l'environnement de démonstration uniquement (DEMO_TENANT_ID strict + anti-rafale multi-visiteurs)
let lastDemoResetEpochMs = 0;
authRouter.post('/demo/reset', requireAuth, guard.auth('réinitialisation : le gestionnaire vérifie que la session est celle de la démo'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    if (req.auth!.companyId !== DEMO_TENANT_ID) {
      res.status(403).json({
        success: false,
        error: {
          code: 'DEMO_ONLY_OPERATION',
          message: 'Cette réinitialisation est réservée exclusivement à l’espace de démonstration.',
        },
      });
      return;
    }
    const nowMs = Date.now();
    if (nowMs - lastDemoResetEpochMs < 4000) {
      res.json({
        success: true,
        message: 'La démonstration vient tout juste d’être réinitialisée.',
      });
      return;
    }
    lastDemoResetEpochMs = nowMs;
    const summary = await resetDemoEnvironment(req.auth!.tokenHash);
    res.json({
      success: true,
      message: 'Démonstration réinitialisée.',
      data: summary,
    });
  } catch (error) {
    next(error);
  }
});

// Inscription Entreprise + Propriétaire
authRouter.post('/register', guard.public('inscription d’un nouvel établissement'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    if (req.body?.isDemo === true) {
      await issueDemoSessionResponse(res, 201);
      return;
    }

    const data = RegisterSchema.parse(req.body);
    const hasAcceptedTerms =
      data.acceptTerms === true || (data.acceptCgu === true && data.acceptCgv === true);
    if (!hasAcceptedTerms) {
      res.status(400).json({
        success: false,
        error: {
          code: 'TERMS_ACCEPTANCE_REQUIRED',
          message:
            "Vous devez accepter explicitement les Conditions Générales d'Utilisation (CGU) et les Conditions Générales de Vente (CGV) pour créer votre établissement sur MyRestoGest.",
        },
        fields: [{ field: 'acceptTerms', message: "Vous devez accepter explicitement les Conditions Générales d'Utilisation (CGU) et les Conditions Générales de Vente (CGV) pour créer votre établissement sur MyRestoGest." }],
      });
      return;
    }

    // Vérification préliminaire de la version des CGU/CGV avant création en base
    const requiredVersions = getRequiredLegalVersions();
    if (
      (data.cguVersion && data.cguVersion.trim() !== requiredVersions.cguVersion) ||
      (data.cgvVersion && data.cgvVersion.trim() !== requiredVersions.cgvVersion)
    ) {
      res.status(400).json({
        success: false,
        error: {
          code: 'TERMS_VERSION_MISMATCH',
          message: `Version des conditions contractuelles obsolète (attendu CGU=${requiredVersions.cguVersion}, CGV=${requiredVersions.cgvVersion}). Veuillez actualiser la page.`,
        },
      });
      return;
    }

    const waCheck = normalizeWhatsappPhone(data.whatsappPhone);
    if (!waCheck.valid) {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_WHATSAPP_PHONE',
          message: waCheck.errorMessage,
        },
        fields: [{ field: 'whatsappPhone', message: waCheck.errorMessage }],
      });
      return;
    }
    let normalizedWhatsapp = waCheck.value;
    // Lot B : même règle que pour les clients (Guinée +224, Sénégal +221, puis 9 chiffres).
    if (normalizedWhatsapp) {
      const countryCheck = checkCountryPhone(String(data.whatsappPhone), data.countryCode, 'Numéro WhatsApp');
      if (countryCheck && 'error' in countryCheck) {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_WHATSAPP_PHONE', message: countryCheck.error },
          fields: [{ field: 'whatsappPhone', message: countryCheck.error }],
        });
        return;
      }
      // Indicatif du pays toujours présent, format compact habituel (+224622123456, +221774445566).
      if (countryCheck) normalizedWhatsapp = countryCheck.value.replace(/\s+/g, '');
    }

    const passwordHash = await hashPassword(data.password);
    const normalizedEmail = data.email.toLowerCase();
    const countryCode = data.countryCode.trim().toUpperCase();

    // Détermination automatique de la devise officielle depuis le référentiel pays
    const countryRes = await adminPool.query(
      `SELECT code, currency_code FROM public.saas_countries WHERE code = $1 AND is_active = TRUE`,
      [countryCode]
    );
    const resolvedCurrency = data.currency?.trim().toUpperCase() || countryRes.rows[0]?.currency_code || 'XOF';
    const resolvedCountryCode = countryRes.rows[0]?.code || countryCode;

    // Exécution de la fonction PostgreSQL SECURITY DEFINER
    const result = await appPool.query(
      `SELECT company_id, user_id FROM public.register_company_and_owner(
        $1::VARCHAR, $2::VARCHAR, $3::VARCHAR, $4::VARCHAR, $5::TEXT, $6::VARCHAR
      )`,
      [
        data.companyName,
        data.businessType,
        resolvedCurrency,
        normalizedEmail,
        passwordHash,
        data.fullName,
      ]
    );

    const { company_id, user_id } = result.rows[0];

    await adminPool.query(
      `UPDATE public.companies
       SET country_code = $2, currency = $3, whatsapp_phone = COALESCE($4, whatsapp_phone)
       WHERE id = $1`,
      [company_id, resolvedCountryCode, resolvedCurrency, normalizedWhatsapp]
    );
    await adminPool.query(
      `INSERT INTO public.company_settings (company_id, currency, country, whatsapp_phone, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (company_id) DO UPDATE
       SET currency = EXCLUDED.currency,
           country = EXCLUDED.country,
           whatsapp_phone = COALESCE(EXCLUDED.whatsapp_phone, public.company_settings.whatsapp_phone),
           updated_at = NOW()`,
      [company_id, resolvedCurrency, resolvedCountryCode, normalizedWhatsapp]
    );
    // Lot D (D3) : nouveau restaurant, le menu QR demande d'office le nom et le téléphone du client.
    // L'écran d'inscription envoie toujours le nombre de tables : le menu QR demande alors d'office le nom
    // et le téléphone du client, et les tables demandées sont créées. Sans ce nombre (ancien appel de l'API),
    // rien ne change : réglages et tables par défaut sont créés à la première ouverture, comme avant.
    if (typeof data.tableCount === 'number') {
      await createNewCompanyQrSettings(adminPool, company_id, data.companyName.trim());
      await createNewCompanyTables(adminPool, company_id, data.tableCount);
    }

    // Enregistrement immuable de la preuve d'acceptation des CGU & CGV (horodatage serveur NOW())
    const termsAcceptance = await recordUserTermsAcceptance(adminPool, {
      companyId: company_id,
      userId: user_id,
      cguVersion: data.cguVersion,
      cgvVersion: data.cgvVersion,
      privacyPolicyVersion: data.privacyPolicyVersion,
      source: 'register',
      userAgent: String(req.headers['user-agent'] || '') || null,
    });

    // Déclenchement immédiat de la période d'essai gratuit de 14 jours dès l'inscription
    const trialSubscription = await initializeCompanyTrialSubscription(adminPool, company_id, {
      planCode: 'PRO',
      status: 'trial',
      durationDays: 14,
    });

    // Génération de la session auto-porteuse signée HMAC-SHA256
    const session = generateSessionToken(user_id, company_id, {
      tenantId: company_id,
      role: 'owner',
      roleName: 'Propriétaire',
      permissions: { all: true },
      email: normalizedEmail,
      fullName: data.fullName,
      companyName: data.companyName,
      businessType: data.businessType,
      currency: resolvedCurrency,
      isDemo: false,
    }, { expiresIn: '30d' });

    // Insertion du token_hash dans user_sessions via adminPool
    await adminPool.query(
      `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at, last_seen_at, user_agent_short, ip_hash, device_label)
       VALUES ($1, $2, $3, NOW() + INTERVAL '30 days', NOW(), $4, public.app_ip_hash($5), $6)`,
      [user_id, company_id, session.tokenHash, ...restaurantSessionDevice(req)]
    );

    setSessionCookie(res, session.token, RESTAURANT_SESSION_MS);

    res.status(201).json({
      success: true,
      data: {
        token: session.token,
        companyId: company_id,
        tenantId: company_id,
        userId: user_id,
        countryCode: resolvedCountryCode,
        currency: resolvedCurrency,
        isDemo: false,
        termsAcceptance,
        subscription: trialSubscription,
      },
    });
  } catch (error) {
    next(error);
  }
});

// Connexion (protégée par limitation à 5 échecs / 15 min)
authRouter.post('/login', guard.public('connexion (limitation de débit)'), checkLoginRateLimit('client_login'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const data = LoginSchema.parse(req.body);

    // Recherche de l'utilisateur et de son mot de passe haché (via adminPool)
    const userResult = await adminPool.query(
      `SELECT u.id, u.email, u.full_name, u.is_active, uc.password_hash, uc.must_change_password
       FROM public.users u
       JOIN public.user_credentials uc ON uc.user_id = u.id
       WHERE LOWER(u.email) = LOWER($1)`,
      [data.email]
    );

    if (userResult.rows.length === 0) {
      recordLoginFailure(req, 'client_login');
      res.status(401).json(INVALID_CREDENTIALS_BODY);
      return;
    }

    const user = userResult.rows[0];
    if (!user.is_active) {
      recordLoginFailure(req, 'client_login');
      res.status(401).json(INVALID_CREDENTIALS_BODY);
      return;
    }

    const validPassword = await verifyPassword(user.password_hash, data.password);
    if (!validPassword) {
      recordLoginFailure(req, 'client_login');
      // Journaliser l'échec dans audit_logs (sans aucun mot de passe), sur une entreprise choisie de façon
      // déterministe (faille L6) : celle demandée si le compte y est rattaché, sinon le rattachement actif
      // le plus ancien (l'entreprise d'origine du compte), puis l'identifiant pour départager.
      try {
        const compLookup = await adminPool.query(
          `SELECT company_id FROM public.company_users
           WHERE user_id = $1
           ORDER BY (company_id::TEXT = COALESCE($2::TEXT, '')) DESC, is_active DESC, joined_at ASC, company_id ASC
           LIMIT 1`,
          [user.id, data.companyId || null]
        );
        if (compLookup.rows.length > 0) {
          await adminPool.query(
            `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, new_values)
             VALUES ($1, $2, 'AUTH_LOGIN_FAILED', 'user_sessions', $3::jsonb)`,
            [compLookup.rows[0].company_id, user.id, JSON.stringify({ reason: 'invalid_credentials' })]
          );
        }
      } catch {
        // non-blocking
      }
      res.status(401).json(INVALID_CREDENTIALS_BODY);
      return;
    }

    // Sélection de l'entreprise et résolution du rôle / permissions réels
    // Étape 2 : affectations suspendues exclues ; choix déterministe (dernier établissement choisi,
    // puis le plus ancien rattachement) ; droits effectifs = union des postes + droits individuels.
    let companyQuery = `
      SELECT cu.company_id, c.name AS company_name, c.business_type, c.currency,
             r.name AS role_name, r.permissions AS role_permissions,
             ${ACCESS_COLUMNS_SQL}
      FROM public.company_users cu
      JOIN public.companies c ON c.id = cu.company_id
      LEFT JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
      WHERE cu.user_id = $1 AND cu.is_active = TRUE AND cu.suspended_at IS NULL AND c.is_active = TRUE
    `;
    const queryParams: any[] = [user.id];

    if (data.companyId) {
      companyQuery += ` AND cu.company_id = $2`;
      queryParams.push(data.companyId);
    }
    companyQuery += ` ORDER BY cu.last_selected_at DESC NULLS LAST, cu.joined_at ASC, cu.company_id ASC LIMIT 1`;

    const companyResult = await adminPool.query(companyQuery, queryParams);
    if (companyResult.rows.length === 0) {
      recordLoginFailure(req, 'client_login');
      res.status(403).json({ success: false, error: 'Aucune entreprise active accessible pour ce compte' });
      return;
    }

    resetLoginFailures(req, 'client_login');

    const targetCompany = companyResult.rows[0];
    const targetCompanyId = targetCompany.company_id;
    const isDemo = targetCompanyId === DEMO_TENANT_ID;
    const livePermissions = effectivePermissionsFromRow(targetCompany);
    const resolvedRoleName = targetCompany.role_name || (livePermissions.all ? 'Propriétaire' : 'Employé');
    const resolvedRoleCode = inferRoleCode(resolvedRoleName, livePermissions);
    const defaultRoute = homeRouteFor(resolveSpace(livePermissions), resolvedRoleCode, livePermissions);

    // Création session & token auto-porteur avec le rôle réel de l'utilisateur
    const session = generateSessionToken(user.id, targetCompanyId, {
      tenantId: targetCompanyId,
      role: resolvedRoleCode,
      roleName: resolvedRoleName,
      permissions: livePermissions,
      email: user.email,
      fullName: user.full_name,
      companyName: targetCompany.company_name,
      businessType: targetCompany.business_type,
      currency: targetCompany.currency,
      isDemo,
    }, isDemo ? undefined : { expiresIn: '30d' });

    await adminPool.query(
      `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at, last_seen_at, user_agent_short, ip_hash, device_label)
       VALUES ($1, $2, $3, NOW() + ($7::text)::interval, NOW(), $4, public.app_ip_hash($5), $6)`,
      [user.id, targetCompanyId, session.tokenHash, ...restaurantSessionDevice(req), isDemo ? '24 hours' : '30 days']
    );

    try {
      await adminPool.query(
        `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, new_values)
         VALUES ($1, $2, 'AUTH_LOGIN_SUCCESS', 'user_sessions', $3::jsonb)`,
        [targetCompanyId, user.id, JSON.stringify({ isDemo, role: resolvedRoleCode })]
      );
    } catch {
      // non-blocking
    }

    setSessionCookie(res, session.token, isDemo ? undefined : RESTAURANT_SESSION_MS);

    res.json({
      success: true,
      data: {
        token: session.token,
        isDemo,
        // Étape 3 (E2) : l'interface n'ouvre que la page de changement du mot de passe provisoire.
        mustChangePassword: user.must_change_password === true,
        user: {
          id: user.id,
          email: user.email,
          fullName: user.full_name,
        },
        company: {
          id: targetCompanyId,
          name: targetCompany.company_name,
        },
        role: {
          code: resolvedRoleCode,
          name: resolvedRoleName,
          isOwner: livePermissions.all === true,
          defaultRoute,
          permissions: livePermissions,
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

// Informations sur la session active (avec rôle et permissions temps réel)
authRouter.get('/me', requireAuth, guard.auth('profil de la session courante', { allowDuringPasswordChange: true }), async (req, res, next) => {
  try {
    const auth = req.auth!;
    const profile = await withTenantContext(auth, async (client) => {
      const userRes = await client.query(
        `SELECT id, email, full_name, created_at FROM public.users WHERE id = $1`,
        [auth.userId]
      );
      const companyRes = await client.query(
        `SELECT id, name, business_type, country_code, currency, default_tax_rate, allow_negative_stock, whatsapp_phone FROM public.companies WHERE id = $1`,
        [auth.companyId]
      );
      const roleRes = await client.query(
        `SELECT r.name AS role_name, r.permissions AS role_permissions
         FROM public.company_users cu
         JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
         WHERE cu.company_id = $1 AND cu.user_id = $2 AND cu.is_active = TRUE
         LIMIT 1`,
        [auth.companyId, auth.userId]
      );
      // Étape 2 : droits effectifs calculés par requireAuth pour cette requête (postes + droits individuels).
      const perms: PermissionsMap =
        auth.permissions && typeof auth.permissions === 'object'
          ? auth.permissions
          : sanitizePermissions(roleRes.rows[0]?.role_permissions);
      const roleName = roleRes.rows[0]?.role_name || auth.roleName || (perms.all ? 'Propriétaire' : 'Employé');
      const roleCode = inferRoleCode(roleName, perms);
      // Étape 3 : espace, postes, écrans autorisés et page d'accueil calculés par le serveur.
      const rolesRes = await client.query(
        `SELECT r.name, r.role_code, cur.is_primary
         FROM public.company_user_roles cur
         JOIN public.roles r ON r.company_id = cur.company_id AND r.id = cur.role_id
         WHERE cur.company_id = $1 AND cur.user_id = $2
         ORDER BY cur.is_primary DESC, r.name ASC`,
        [auth.companyId, auth.userId]
      );
      const space = auth.space || resolveSpace(perms);
      const primaryRoleCode =
        rolesRes.rows.find((r: any) => r.is_primary)?.role_code || auth.primaryRoleCode || roleCode;
      const homeRoute = homeRouteFor(space, primaryRoleCode, perms);

      return {
        user: userRes.rows[0],
        company: companyRes.rows[0],
        role: {
          code: roleCode,
          name: roleName,
          isOwner: perms.all === true,
          defaultRoute: homeRoute,
          // Droits effectifs déjà développés par le serveur (permissions impliquées comprises).
          permissions: expandImpliedPermissions(perms),
        },
        roles: rolesRes.rows.map((r: any) => ({ code: r.role_code || 'custom', name: r.name, isPrimary: r.is_primary === true })),
        space,
        spaceLabel: SPACE_LABELS[space],
        primaryRoleCode,
        nav: navFor(perms),
        homeRoute,
        mustChangePassword: auth.mustChangePassword === true,
        isDemo: Boolean(auth.isDemo || auth.companyId === DEMO_TENANT_ID),
      };
    });

    const [termsStatus, subState, establishments, notices] = await Promise.all([
      getUserTermsAcceptanceStatus(adminPool, auth.companyId, auth.userId),
      resolveCompanySubscriptionState(adminPool, auth.companyId),
      listSwitchableEstablishments(auth),
      pinRenewalNotices(auth.companyId, profile.role.isOwner === true),
    ]);

    res.json({
      success: true,
      data: {
        ...profile,
        notices,
        establishments,
        termsStatus,
        subscriptionStatus: {
          status: subState.status,
          planCode: subState.planCode,
          planName: subState.planName,
          isExpired: subState.isExpired,
          isReadOnly: subState.isReadOnly,
          daysRemaining: subState.daysRemaining,
          quotas: subState.quotas,
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * Étape 2 — établissements de la même organisation où la personne a une affectation active
 * et non suspendue. La démo n'en a jamais (aucune bascule possible).
 */
/**
 * Étape 3 (E1) : avant la migration 016, l'empreinte des PIN était recopiée dans l'historique.
 * Le propriétaire est invité à renouveler les PIN définis avant cette date.
 */
async function pinRenewalNotices(companyId: string, isOwner: boolean): Promise<Array<{ code: string; message: string; count: number }>> {
  if (!isOwner) return [];
  const pinRes = await adminPool.query(
    `SELECT COUNT(*)::INT AS n
     FROM public.company_users cu
     WHERE cu.company_id = $1 AND cu.pin_hash IS NOT NULL
       AND COALESCE(cu.pin_updated_at, 'epoch'::TIMESTAMPTZ) <
           (SELECT sm.applied_at FROM public.schema_migrations sm WHERE sm.filename LIKE '016%' LIMIT 1)`,
    [companyId]
  );
  const n = Number(pinRes.rows[0]?.n || 0);
  if (n === 0) return [];
  return [
    {
      code: 'PIN_RENEWAL_RECOMMENDED',
      count: n,
      message:
        n === 1
          ? 'Par précaution, renouvelez le code PIN défini avant la mise à jour de sécurité (1 compte concerné, menu Équipe).'
          : `Par précaution, renouvelez les codes PIN définis avant la mise à jour de sécurité (${n} comptes concernés, menu Équipe).`,
    },
  ];
}

async function listSwitchableEstablishments(auth: {
  userId: string;
  companyId: string;
  isDemo?: boolean;
}): Promise<Array<{ id: string; name: string; current: boolean; organizationId: string; organizationName: string; sameOrganization: boolean }>> {
  if (auth.isDemo || auth.companyId === DEMO_TENANT_ID) return [];
  // Étape 3 (E3) : s'y ajoutent les établissements des AUTRES organisations dont la personne est
  // propriétaire active ; aucun autre établissement d'une autre organisation n'est proposé.
  const result = await adminPool.query(
    `SELECT c.id, c.name, c.organization_id, o.name AS organization_name,
            (c.organization_id = cur.organization_id) AS same_org
     FROM public.company_users cu
     JOIN public.companies c ON c.id = cu.company_id
     JOIN public.organizations o ON o.id = c.organization_id
     JOIN public.companies cur ON cur.id = $2
     WHERE cu.user_id = $1
       AND cu.is_active = TRUE
       AND cu.suspended_at IS NULL
       AND c.is_active = TRUE
       AND (
         c.organization_id = cur.organization_id
         OR EXISTS (
           SELECT 1 FROM public.organization_members om
           WHERE om.organization_id = c.organization_id AND om.user_id = $1
             AND om.org_role = 'owner' AND om.is_active = TRUE
         )
       )
     ORDER BY (c.organization_id = cur.organization_id) DESC, o.name ASC, c.name ASC, c.id ASC`,
    [auth.userId, auth.companyId]
  );
  return result.rows.map((row: any) => ({
    id: row.id,
    name: row.name,
    current: row.id === auth.companyId,
    organizationId: row.organization_id,
    organizationName: row.organization_name,
    sameOrganization: row.same_org === true,
  }));
}

/**
 * Étape 2 — changement d'établissement côté serveur. Une session reste liée à un seul établissement :
 * on vérifie l'affectation dans l'établissement cible (même organisation, active, non suspendue,
 * établissement actif), on émet une NOUVELLE session et on révoque l'ancienne. L'accès continue
 * d'être vérifié à chaque requête (requireAuth + set_session_context).
 */
authRouter.post('/switch-establishment', requireAuth, guard.auth('bascule : affectation active vérifiée dans le gestionnaire'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const auth = req.auth!;
    const { companyId: targetCompanyId } = z.object({ companyId: z.string().uuid() }).parse(req.body);
    const denied = () =>
      res.status(403).json({
        success: false,
        error: {
          code: 'ESTABLISHMENT_ACCESS_DENIED',
          message: "Vous n'avez pas accès à cet établissement.",
        },
      });

    if (String(auth.role || '').toUpperCase() === 'SUPER_ADMIN' || auth.isDemo || auth.companyId === DEMO_TENANT_ID) {
      denied();
      return;
    }
    if (targetCompanyId === auth.companyId) {
      res.status(400).json({
        success: false,
        error: { code: 'ESTABLISHMENT_ALREADY_CURRENT', message: 'Vous êtes déjà sur cet établissement.' },
      });
      return;
    }

    const client = await adminPool.connect();
    let issued: { token: string; tokenHash: string } | null = null;
    let payload: any = null;
    try {
      await client.query('BEGIN');
      await setAuditActor(client, {
        userId: auth.userId,
        sessionId: auth.sessionId,
        auditIp: auth.auditIp,
        auditUserAgent: auth.auditUserAgent,
      });
      const targetRes = await client.query(
        `SELECT c.id, c.name, c.business_type, c.currency, c.is_active AS company_active,
                c.organization_id, cur.organization_id AS current_organization_id,
                cu.is_active AS membership_active, u.is_active AS user_active, u.email, u.full_name,
                r.name AS role_name, r.permissions AS role_permissions,
                ${ACCESS_COLUMNS_SQL},
                EXISTS (
                  SELECT 1 FROM public.organization_members om
                  WHERE om.organization_id = c.organization_id AND om.user_id = $2
                    AND om.org_role = 'owner' AND om.is_active = TRUE
                ) AS is_target_org_owner
         FROM public.companies c
         JOIN public.companies cur ON cur.id = $3
         JOIN public.company_users cu ON cu.company_id = c.id AND cu.user_id = $2
         JOIN public.users u ON u.id = cu.user_id
         LEFT JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
         WHERE c.id = $1
         LIMIT 1`,
        [targetCompanyId, auth.userId, auth.companyId]
      );
      const t = targetRes.rows[0];
      if (
        !t ||
        t.company_active !== true ||
        t.membership_active !== true ||
        t.user_active !== true ||
        t.suspended_at ||
        !t.organization_id ||
        // Même organisation ; ou (E3) organisation dont la personne est propriétaire active.
        (t.organization_id !== t.current_organization_id && t.is_target_org_owner !== true)
      ) {
        await client.query('ROLLBACK');
        denied();
        return;
      }

      const livePermissions = effectivePermissionsFromRow(t);
      const roleName = t.role_name || (livePermissions.all ? 'Propriétaire' : 'Employé');
      const roleCode = inferRoleCode(roleName, livePermissions);
      const session = generateSessionToken(auth.userId, targetCompanyId, {
        tenantId: targetCompanyId,
        role: roleCode,
        roleName,
        permissions: livePermissions,
        email: t.email,
        fullName: t.full_name,
        companyName: t.name,
        businessType: t.business_type,
        currency: t.currency,
        isDemo: false,
      }, { expiresIn: '30d' });

      await client.query(
        `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at, last_seen_at, user_agent_short, ip_hash, device_label)
         VALUES ($1, $2, $3, NOW() + INTERVAL '30 days', NOW(), $4, public.app_ip_hash($5), $6)`,
        [auth.userId, targetCompanyId, session.tokenHash, ...restaurantSessionDevice(req)]
      );
      await client.query(
        `UPDATE public.user_sessions SET revoked_at = NOW()
         WHERE token_hash = $1 AND user_id = $2 AND company_id = $3 AND revoked_at IS NULL`,
        [auth.tokenHash, auth.userId, auth.companyId]
      );
      await client.query(
        `UPDATE public.company_users SET last_selected_at = NOW() WHERE company_id = $1 AND user_id = $2`,
        [targetCompanyId, auth.userId]
      );
      const details = JSON.stringify({ fromCompanyId: auth.companyId, toCompanyId: targetCompanyId });
      await client.query(
        `SELECT public.app_audit_write($1::UUID, 'session.switched', 'user_sessions', $2::UUID, NULL, $3::jsonb),
                public.app_audit_write($4::UUID, 'session.switched', 'user_sessions', $2::UUID, NULL, $3::jsonb)`,
        [auth.companyId, auth.userId, details, targetCompanyId]
      );
      await client.query('COMMIT');

      issued = session;
      payload = {
        token: session.token,
        isDemo: false,
        user: { id: auth.userId, email: t.email, fullName: t.full_name },
        company: { id: targetCompanyId, name: t.name },
        role: {
          code: roleCode,
          name: roleName,
          isOwner: livePermissions.all === true,
          defaultRoute: homeRouteFor(resolveSpace(livePermissions), roleCode, livePermissions),
          permissions: livePermissions,
        },
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    markTokenRevoked(auth.tokenHash);
    evictHydratedSession(auth.tokenHash);
    setSessionCookie(res, issued!.token, RESTAURANT_SESSION_MS);
    res.json({ success: true, data: payload });
  } catch (error) {
    next(error);
  }
});

// Ré-acceptation des CGU & CGV lors d'une mise à jour majeure de version (conserve l'historique précédent)
authRouter.post('/accept-terms', requireAuth, guard.auth('acceptation des CGU par la personne connectée', { allowDuringPasswordChange: true }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const schema = z.object({
      acceptTerms: z.boolean().optional(),
      acceptCgu: z.boolean().optional(),
      acceptCgv: z.boolean().optional(),
      cguVersion: z.string().min(1).max(40).optional(),
      cgvVersion: z.string().min(1).max(40).optional(),
      privacyPolicyVersion: z.string().min(1).max(40).optional(),
    });
    const parsed = schema.parse(req.body);
    const hasAccepted =
      parsed.acceptTerms === true || (parsed.acceptCgu === true && parsed.acceptCgv === true);
    if (!hasAccepted) {
      res.status(400).json({
        success: false,
        error: {
          code: 'TERMS_ACCEPTANCE_REQUIRED',
          message:
            "Vous devez cocher la case d'acceptation des Conditions Générales d'Utilisation (CGU) et des Conditions Générales de Vente (CGV).",
        },
        fields: [{ field: 'acceptTerms', message: "Vous devez cocher la case d'acceptation des Conditions Générales d'Utilisation (CGU) et des Conditions Générales de Vente (CGV)." }],
      });
      return;
    }

    const recorded = await recordUserTermsAcceptance(adminPool, {
      companyId: req.auth!.companyId,
      userId: req.auth!.userId,
      cguVersion: parsed.cguVersion,
      cgvVersion: parsed.cgvVersion,
      privacyPolicyVersion: parsed.privacyPolicyVersion,
      source: 'reacceptance',
      userAgent: String(req.headers['user-agent'] || '') || null,
    });

    const termsStatus = await getUserTermsAcceptanceStatus(
      adminPool,
      req.auth!.companyId,
      req.auth!.userId
    );

    res.status(201).json({
      success: true,
      data: {
        acceptance: recorded,
        termsStatus,
      },
    });
  } catch (error) {
    next(error);
  }
});

// Création d'un établissement / site supplémentaire par un propriétaire (soumis au quota maxLocations de la formule)
authRouter.post('/establishments', requireAuth, guard.owner({ readOnly: 'not-applicable', message: "Accès refusé : seul le propriétaire actif de l'établissement principal peut créer un site supplémentaire." }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const schema = z.object({
      companyName: z.string().min(2).max(255),
      businessType: z.enum(['restaurant', 'pastry_shop', 'both']).default('restaurant'),
      countryCode: z.string().min(2).max(10).default('SN'),
      tableCount: z.number().int().min(0).max(MAX_TABLES_AT_SIGNUP).optional(),
      currency: z.string().min(2).max(10).optional(),
    });
    const data = schema.parse(req.body);
    const auth = req.auth!;

    const created = await withCompanyQuotaLock(`locations:${auth.userId}`, async () => {
      const client = await adminPool.connect();
      try {
        await client.query('BEGIN');
        await setAuditActor(client, {
          userId: auth.userId,
          sessionId: auth.sessionId,
          auditIp: auth.auditIp,
          auditUserAgent: auth.auditUserAgent,
        });

        // 1. Vérifier strictement que l'utilisateur connecté est bien le propriétaire actif de l'établissement source
        const ownerCheck = await client.query(
          `SELECT cu.user_id, c.is_active AS company_active, r.permissions
           FROM public.company_users cu
           JOIN public.companies c ON c.id = cu.company_id
           JOIN public.users u ON u.id = cu.user_id
           LEFT JOIN public.roles r ON r.id = cu.role_id AND r.company_id = cu.company_id
           WHERE cu.company_id = $1
             AND cu.user_id = $2
             AND cu.is_active = TRUE
             AND cu.suspended_at IS NULL
             AND c.is_active = TRUE
             AND u.is_active = TRUE
             AND COALESCE((r.permissions->>'all')::boolean, FALSE) = TRUE
           LIMIT 1`,
          [auth.companyId, auth.userId]
        );
        if (ownerCheck.rows.length === 0) {
          const err = new Error(
            "Accès refusé : seul le propriétaire actif de l'établissement principal peut créer un site supplémentaire."
          ) as Error & { statusCode?: number; code?: string };
          err.statusCode = 403;
          err.code = 'OWNER_PERMISSION_REQUIRED';
          throw err;
        }

        // 2. Vérifier la réacceptation CGU/CGV, l'état actif de l'abonnement et le quota maxLocations (10 sur ENTREPRISE)
        await enforceSubscriptionQuota(client, auth.companyId, 'locations', {
          ownerUserId: auth.userId,
        });

        const parentSubState = await resolveCompanySubscriptionState(client, auth.companyId);
        if (parentSubState.status !== 'active' || parentSubState.isReadOnly) {
          const err = new Error(
            "Un abonnement payant actif (formule Entreprise) est requis pour créer un établissement supplémentaire."
          ) as Error & { statusCode?: number; code?: string };
          err.statusCode = 403;
          err.code = 'ACTIVE_ENTERPRISE_SUBSCRIPTION_REQUIRED';
          throw err;
        }
        const parentSub = parentSubState.subscription;
        const rootParentCompanyId =
          parentSub.last_payment_ref && String(parentSub.last_payment_ref).startsWith('MULTI-SITE:')
            ? String(parentSub.last_payment_ref).slice('MULTI-SITE:'.length).trim()
            : auth.companyId;

        const planRes = await client.query(
          `SELECT id FROM public.subscription_plans WHERE code = $1 LIMIT 1`,
          [parentSubState.planCode]
        );
        const inheritedPlanId = planRes.rows[0]?.id || parentSub.plan_id || null;

        const countryCode = data.countryCode.trim().toUpperCase();
        const countryRes = await client.query(
          `SELECT code, currency_code FROM public.saas_countries WHERE code = $1 AND is_active = TRUE`,
          [countryCode]
        );
        const resolvedCurrency =
          data.currency?.trim().toUpperCase() || countryRes.rows[0]?.currency_code || 'XOF';
        const resolvedCountryCode = countryRes.rows[0]?.code || countryCode;

        // Étape 2 : le nouveau site rejoint l'organisation de l'établissement courant.
        const compIns = await client.query(
          `INSERT INTO public.companies (name, business_type, country_code, currency, is_active, organization_id)
           VALUES ($1, $2, $3, $4, TRUE, (SELECT organization_id FROM public.companies WHERE id = $5))
           RETURNING *`,
          [data.companyName.trim(), data.businessType, resolvedCountryCode, resolvedCurrency, auth.companyId]
        );
        const newCompany = compIns.rows[0];

        const roleIns = await client.query(
          `INSERT INTO public.roles (company_id, name, permissions)
           VALUES ($1, 'Propriétaire', '{"all": true}'::jsonb)
           RETURNING id`,
          [newCompany.id]
        );
        await client.query(
          `INSERT INTO public.company_users (company_id, user_id, role_id, is_active)
           VALUES ($1, $2, $3, TRUE)`,
          [newCompany.id, auth.userId, roleIns.rows[0].id]
        );

        await client.query(
          `INSERT INTO public.company_settings (company_id, currency, country, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (company_id) DO NOTHING`,
          [newCompany.id, resolvedCurrency, resolvedCountryCode]
        );
        if (typeof data.tableCount === 'number') {
          await createNewCompanyQrSettings(client, newCompany.id, data.companyName.trim());
          await createNewCompanyTables(client, newCompany.id, data.tableCount);
        }

        // 3. Héritage direct de l'abonnement ENTREPRISE actif (sans créer d'essai PRO de 14 jours ni de double facturation)
        const inheritedSubRes = await client.query(
          `INSERT INTO public.company_subscriptions (
             company_id, plan_id, plan_code, status, billing_period,
             starts_at, ends_at, trial_ends_at, current_period_start, current_period_end,
             custom_max_users, custom_max_locations, custom_max_tables, custom_max_products,
             last_payment_method, last_payment_ref, last_payment_amount, updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, $9, $10,
             $11, $12, $13, $14,
             'multi_site_inheritance', $15, 0, NOW()
           )
           ON CONFLICT (company_id) DO UPDATE
           SET plan_id = EXCLUDED.plan_id,
               plan_code = EXCLUDED.plan_code,
               status = EXCLUDED.status,
               billing_period = EXCLUDED.billing_period,
               starts_at = EXCLUDED.starts_at,
               ends_at = EXCLUDED.ends_at,
               trial_ends_at = EXCLUDED.trial_ends_at,
               current_period_start = EXCLUDED.current_period_start,
               current_period_end = EXCLUDED.current_period_end,
               custom_max_users = EXCLUDED.custom_max_users,
               custom_max_locations = EXCLUDED.custom_max_locations,
               custom_max_tables = EXCLUDED.custom_max_tables,
               custom_max_products = EXCLUDED.custom_max_products,
               last_payment_method = EXCLUDED.last_payment_method,
               last_payment_ref = EXCLUDED.last_payment_ref,
               last_payment_amount = 0,
               updated_at = NOW()
           RETURNING *`,
          [
            newCompany.id,
            inheritedPlanId,
            parentSubState.planCode,
            parentSubState.status,
            parentSub.billing_period || 'monthly',
            parentSub.starts_at || new Date().toISOString(),
            parentSub.ends_at || parentSub.current_period_end || new Date().toISOString(),
            parentSub.trial_ends_at || null,
            parentSub.current_period_start || new Date().toISOString(),
            parentSub.current_period_end || parentSub.ends_at || new Date().toISOString(),
            parentSub.custom_max_users ?? null,
            parentSub.custom_max_locations ?? null,
            parentSub.custom_max_tables ?? null,
            parentSub.custom_max_products ?? null,
            `MULTI-SITE:${rootParentCompanyId}`,
          ]
        );

        // 4. Enregistrer la preuve d'acceptation CGU/CGV active du propriétaire sur le nouvel établissement
        await recordUserTermsAcceptance(client, {
          companyId: newCompany.id,
          userId: auth.userId,
          source: 'register',
          userAgent: String(req.headers['user-agent'] || '') || null,
        });

        await client.query('COMMIT');
        return {
          ...newCompany,
          subscription: {
            ...inheritedSubRes.rows[0],
            plan_code: parentSubState.planCode,
            plan_name: parentSubState.planName,
            status: parentSubState.status,
            max_users: parentSubState.quotas.maxUsers,
            max_locations: parentSubState.quotas.maxLocations,
            max_tables: parentSubState.quotas.maxTables,
            max_products: parentSubState.quotas.maxProducts,
            parent_company_id: rootParentCompanyId,
            is_linked_multi_site: true,
          },
        };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });

    res.status(201).json({
      success: true,
      data: created,
    });
  } catch (error) {
    next(error);
  }
});

// Déconnexion et révocation immédiate de la session en base
authRouter.post('/logout', requireAuth, guard.auth('déconnexion', { allowDuringPasswordChange: true }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    markTokenRevoked(req.auth!.tokenHash);
    evictHydratedSession(req.auth!.tokenHash);
    clearSessionCookie(res);

    await adminPool.query(
      `UPDATE public.user_sessions
       SET revoked_at = NOW()
       WHERE token_hash = $1 AND user_id = $2 AND company_id = $3 AND revoked_at IS NULL`,
      [req.auth!.tokenHash, req.auth!.userId, req.auth!.companyId]
    );
    res.json({ success: true, message: 'Session révoquée avec succès' });
  } catch (error) {
    next(error);
  }
});

// « Déconnecter tous les appareils » (propriétaire, réglages du compte) : toutes les connexions de TOUS
// ses restaurants sont fermées d'un seul clic, la sienne comprise (téléphone volé : pas restaurant par
// restaurant). Chacun devra se reconnecter (téléphones et caisses).
authRouter.post('/logout-all', requireAuth, guard.owner({ readOnly: 'allow', message: 'Seul le propriétaire peut déconnecter tous les appareils.' }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const auth = req.auth!;
    if (auth.companyId === DEMO_TENANT_ID || auth.isDemo === true) {
      res.status(403).json({ success: false, error: 'Action indisponible sur la démo.' });
      return;
    }
    // Restaurants du propriétaire (même organisation), lus avant d'ouvrir la transaction.
    const ownedIds = (await ownerCompaniesInCurrentOrg(auth.userId, auth.companyId)).map((c) => c.id);
    const scope = ownedIds.includes(auth.companyId) ? ownedIds : [auth.companyId, ...ownedIds];
    const client = await adminPool.connect();
    let revoked: string[] = [];
    try {
      await client.query('BEGIN');
      await setAuditActor(client, {
        userId: auth.userId,
        sessionId: auth.sessionId,
        auditIp: auth.auditIp,
        auditUserAgent: auth.auditUserAgent,
      });
      const upd = await client.query(
        `UPDATE public.user_sessions SET revoked_at = NOW()
          WHERE company_id = ANY($1::UUID[]) AND revoked_at IS NULL
          RETURNING token_hash`,
        [scope]
      );
      revoked = upd.rows.map((r: { token_hash: string }) => r.token_hash);
      // Une ligne d'historique dans chaque restaurant concerné.
      for (const companyId of scope) {
        await client.query(
          `SELECT public.app_audit_write($1::UUID, 'auth.all_devices_logged_out', 'user_sessions', $2::UUID, NULL, $3::jsonb)`,
          [companyId, auth.userId, JSON.stringify({ count: revoked.length, establishments: scope.length })]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    for (const h of revoked) {
      markTokenRevoked(h);
      evictHydratedSession(h);
    }
    markTokenRevoked(auth.tokenHash);
    clearSessionCookie(res);
    res.json({ success: true, message: 'Tous les appareils ont été déconnectés.', data: { revoked: revoked.length } });
  } catch (error) {
    next(error);
  }
});

// Liste des employés actifs avec PIN activé sur le terminal de l'établissement authentifié
authRouter.get('/terminal-staff', requireAuth, guard.auth('liste des membres ayant un PIN sur ce terminal (noms et postes)'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    const rowsRes = await adminPool.query(
      `SELECT u.id, u.full_name, cu.pin_locked_until,
              r.name AS role_name, r.permissions AS role_permissions,
              ${ACCESS_COLUMNS_SQL}
       FROM public.company_users cu
       JOIN public.users u ON u.id = cu.user_id
       LEFT JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
       WHERE cu.company_id = $1
         AND cu.is_active = TRUE
         AND cu.suspended_at IS NULL
         AND u.is_active = TRUE
         AND cu.pin_hash IS NOT NULL
       ORDER BY u.full_name ASC`,
      [companyId]
    );
    // Les comptes propriétaire et gérant ne sont jamais proposés : la bascule par PIN vers eux est interdite.
    // Étape 2 : « gérant » s'apprécie sur les droits effectifs (postes + droits individuels).
    const switchableRows = rowsRes.rows.filter(
      (row) => !isPrivilegedPermissions(effectivePermissionsFromRow(row))
    );
    const list = switchableRows.map((row) => {
      const perms = sanitizePermissions(row.role_permissions);
      const roleName = row.role_name || (perms.all ? 'Propriétaire' : 'Employé');
      const roleCode = inferRoleCode(roleName, perms);
      const isLocked = Boolean(row.pin_locked_until && new Date(row.pin_locked_until).getTime() > Date.now());
      return {
        id: row.id,
        fullName: row.full_name,
        roleName,
        roleCode,
        isLocked,
      };
    });
    res.json({ success: true, data: list });
  } catch (error) {
    next(error);
  }
});

/**
 * Faille H2 (audit du 13/12/2026) : limites de la bascule par PIN.
 * - par terminal (session qui lance la bascule) : PIN_TERMINAL_MAX_FAILURES échecs / fenêtre ;
 * - par établissement (tous terminaux confondus) : PIN_COMPANY_MAX_FAILURES échecs / fenêtre ;
 * - par compte visé : 5 échecs ⇒ blocage 5 minutes (existant).
 * Les compteurs s'appuient sur audit_logs (persistants, communs à toutes les instances serverless).
 */
const PIN_FAILURE_WINDOW_MINUTES = 15;
const PIN_TERMINAL_MAX_FAILURES = 10;
const PIN_COMPANY_MAX_FAILURES = 30;

function pinTerminalKey(tokenHash: string): string {
  return crypto.createHash('sha256').update(`pin-terminal|${tokenHash}`).digest('hex').slice(0, 24);
}

// Basculement rapide serveur / caissier sur terminal partagé via PIN 4 chiffres sécurisé
authRouter.post('/pin-switch', requireAuth, guard.auth('bascule par PIN : règles H2 dans le gestionnaire', { allowDuringPasswordChange: true }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = req.auth!.companyId;
    const terminalKey = pinTerminalKey(req.auth!.tokenHash);
    const parsed = z.object({
      targetUserId: z.string().uuid(),
      pin: z.string().trim(),
    }).parse(req.body);

    const failureCounts = await adminPool.query(
      `SELECT
         COUNT(*) FILTER (WHERE new_values->>'terminal' = $2)::INT AS terminal_failures,
         COUNT(*)::INT AS company_failures
       FROM public.audit_logs
       WHERE company_id = $1
         AND action = 'AUTH_PIN_SWITCH_FAILED'
         AND created_at > NOW() - ($3::INT * INTERVAL '1 minute')`,
      [companyId, terminalKey, PIN_FAILURE_WINDOW_MINUTES]
    );
    const terminalFailures = Number(failureCounts.rows[0]?.terminal_failures || 0);
    const companyFailures = Number(failureCounts.rows[0]?.company_failures || 0);
    if (terminalFailures >= PIN_TERMINAL_MAX_FAILURES || companyFailures >= PIN_COMPANY_MAX_FAILURES) {
      res.status(429).json({
        success: false,
        error: {
          code: 'PIN_TERMINAL_LOCKED',
          message: `Trop de codes PIN erronés sur ce terminal. Réessayez dans ${PIN_FAILURE_WINDOW_MINUTES} minutes ou connectez-vous avec un mot de passe.`,
        },
      });
      return;
    }

    const pin = normalizeStaffPin(parsed.pin);
    if (!pin) {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_PIN_FORMAT',
          message: 'Saisissez un code PIN valide à 4 chiffres.',
        },
        fields: [{ field: 'pin', message: 'Saisissez un code PIN valide à 4 chiffres.' }],
      });
      return;
    }

    const memberRes = await adminPool.query(
      `SELECT u.id, u.email, u.full_name, u.is_active AS user_active,
              cu.is_active AS membership_active, cu.pin_hash, cu.pin_failed_attempts, cu.pin_locked_until,
              c.name AS company_name, c.business_type, c.currency, c.is_active AS company_active,
              r.name AS role_name, r.permissions AS role_permissions,
              ${ACCESS_COLUMNS_SQL}
       FROM public.company_users cu
       JOIN public.users u ON u.id = cu.user_id
       JOIN public.companies c ON c.id = cu.company_id
       LEFT JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id
       WHERE cu.company_id = $1 AND cu.user_id = $2
       LIMIT 1`,
      [companyId, parsed.targetUserId]
    );

    if (memberRes.rows.length === 0) {
      res.status(404).json({
        success: false,
        error: { code: 'STAFF_NOT_FOUND', message: 'Employé introuvable sur cet établissement.' },
      });
      return;
    }

    const m = memberRes.rows[0];
    if (!m.user_active || !m.membership_active || !m.company_active || m.suspended_at) {
      res.status(403).json({
        success: false,
        error: { code: 'STAFF_INACTIVE', message: 'Ce compte employé est actuellement suspendu.' },
      });
      return;
    }

    // Faille H2 : bascule par PIN interdite vers un compte propriétaire ou gérant (mot de passe exigé).
    if (isPrivilegedPermissions(effectivePermissionsFromRow(m))) {
      await adminPool.query(
        `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, new_values)
         VALUES ($1, $2, 'AUTH_PIN_SWITCH_REFUSED', 'company_users', $3, $4::jsonb)`,
        [companyId, req.auth!.userId, m.id, JSON.stringify({ reason: 'privileged_target', terminal: terminalKey })]
      );
      res.status(403).json({
        success: false,
        error: {
          code: 'PIN_SWITCH_PRIVILEGED_FORBIDDEN',
          message: 'La bascule par code PIN est interdite vers un compte propriétaire ou gérant : connectez-vous avec le mot de passe.',
        },
      });
      return;
    }

    if (!m.pin_hash) {
      res.status(400).json({
        success: false,
        error: { code: 'PIN_NOT_CONFIGURED', message: 'Aucun code PIN n’est défini pour ce membre.' },
      });
      return;
    }

    if (m.pin_locked_until && new Date(m.pin_locked_until).getTime() > Date.now()) {
      res.status(429).json({
        success: false,
        error: {
          code: 'PIN_LOCKED',
          message: 'Trop de tentatives erronées. L’accès par PIN est temporairement bloqué pendant 5 minutes.',
        },
      });
      return;
    }

    const ok = verifyStaffPin(pin, m.pin_hash);
    if (!ok) {
      const nextFails = Number(m.pin_failed_attempts || 0) + 1;
      const shouldLock = nextFails >= 5;
      await adminPool.query(
        `UPDATE public.company_users
         SET pin_failed_attempts = $3,
             pin_locked_until = CASE WHEN $4::BOOLEAN THEN NOW() + INTERVAL '5 minutes' ELSE NULL END
         WHERE company_id = $1 AND user_id = $2`,
        [companyId, m.id, nextFails, shouldLock]
      );
      await adminPool.query(
        `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, new_values)
         VALUES ($1, $2, 'AUTH_PIN_SWITCH_FAILED', 'company_users', $3, $4::jsonb)`,
        [
          companyId,
          m.id,
          m.id,
          JSON.stringify({
            failedAttempts: nextFails,
            locked: shouldLock,
            terminal: terminalKey,
            attemptedByUserId: req.auth!.userId,
          }),
        ]
      );
      res.status(shouldLock ? 429 : 401).json({
        success: false,
        error: {
          code: shouldLock ? 'PIN_LOCKED' : 'INVALID_PIN',
          message: shouldLock
            ? 'Code PIN bloqué pendant 5 minutes après 5 tentatives erronées.'
            : `Code PIN incorrect (${5 - nextFails > 1 ? `${5 - nextFails} essais restants` : `${5 - nextFails} essai restant`}).`,
        },
      });
      return;
    }

    await adminPool.query(
      `UPDATE public.company_users
       SET pin_failed_attempts = 0, pin_locked_until = NULL
       WHERE company_id = $1 AND user_id = $2`,
      [companyId, m.id]
    );

    const isDemo = companyId === DEMO_TENANT_ID;
    const livePermissions = effectivePermissionsFromRow(m);
    const resolvedRoleName = m.role_name || (livePermissions.all ? 'Propriétaire' : 'Employé');
    const resolvedRoleCode = inferRoleCode(resolvedRoleName, livePermissions);
    const defaultRoute = homeRouteFor(resolveSpace(livePermissions), resolvedRoleCode, livePermissions);

    const session = generateSessionToken(m.id, companyId, {
      tenantId: companyId,
      role: resolvedRoleCode,
      roleName: resolvedRoleName,
      permissions: livePermissions,
      email: m.email,
      fullName: m.full_name,
      companyName: m.company_name,
      businessType: m.business_type,
      currency: m.currency,
      isDemo,
    }, isDemo ? undefined : { expiresIn: '30d' });

    await adminPool.query(
      `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at, last_seen_at, user_agent_short, ip_hash, device_label)
       VALUES ($1, $2, $3, NOW() + ($7::text)::interval, NOW(), $4, public.app_ip_hash($5), $6)`,
      [m.id, companyId, session.tokenHash, ...restaurantSessionDevice(req), isDemo ? '12 hours' : '30 days']
    );

    await adminPool.query(
      `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, new_values)
       VALUES ($1, $2, 'AUTH_PIN_SWITCH_SUCCESS', 'user_sessions', $3, $4::jsonb)`,
      [companyId, m.id, m.id, JSON.stringify({ switchedFromUserId: req.auth!.userId, role: resolvedRoleCode, terminal: terminalKey })]
    );

    // Point L2 : la session précédente du terminal est révoquée (un seul utilisateur actif par terminal partagé).
    if (req.auth!.tokenHash !== session.tokenHash) {
      await adminPool.query(
        `UPDATE public.user_sessions SET revoked_at = NOW()
         WHERE token_hash = $1 AND company_id = $2 AND revoked_at IS NULL`,
        [req.auth!.tokenHash, companyId]
      );
      markTokenRevoked(req.auth!.tokenHash);
      evictHydratedSession(req.auth!.tokenHash);
    }

    setSessionCookie(res, session.token, isDemo ? undefined : RESTAURANT_SESSION_MS);

    res.json({
      success: true,
      data: {
        token: session.token,
        isDemo,
        user: {
          id: m.id,
          email: m.email,
          fullName: m.full_name,
        },
        company: {
          id: companyId,
          name: m.company_name,
        },
        role: {
          code: resolvedRoleCode,
          name: resolvedRoleName,
          isOwner: livePermissions.all === true,
          defaultRoute,
          permissions: livePermissions,
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

// Demande de réinitialisation de mot de passe (jeton SHA-256 à usage unique 30 min, sans fuite d'existence de compte)
authRouter.post('/forgot-password', guard.public('demande de réinitialisation du mot de passe'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const schema = z.object({
      email: z.string().email(),
    });
    const { email } = schema.parse(req.body);
    const normalizedEmail = email.trim().toLowerCase();

    const userRes = await adminPool.query(
      `SELECT id, full_name, email FROM public.users WHERE LOWER(email) = $1 AND is_active = TRUE LIMIT 1`,
      [normalizedEmail]
    );

    if (userRes.rows.length > 0) {
      const user = userRes.rows[0];
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

      await adminPool.query(
        `UPDATE public.password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL`,
        [user.id]
      );
      await adminPool.query(
        `INSERT INTO public.password_reset_tokens (user_id, token_hash, expires_at)
         VALUES ($1, $2, NOW() + INTERVAL '30 minutes')`,
        [user.id, tokenHash]
      );

      const appBaseUrl = (process.env.PUBLIC_APP_URL || 'https://myrestogest.com').replace(/\/$/, '');
      const resetLink = `${appBaseUrl}/?resetToken=${rawToken}`;
      const resendKey = process.env.RESEND_API_KEY?.trim();
      const mailFrom = process.env.MAIL_FROM?.trim() || 'MyRestoGest <no-reply@myrestogest.com>';

      if (resendKey) {
        try {
          const mailRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${resendKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              from: mailFrom,
              to: [user.email],
              subject: 'Réinitialisation de votre mot de passe MyRestoGest',
              text: `Bonjour ${user.full_name || ''},\n\nUtilisez ce lien sécurisé (valable 30 minutes) pour définir un nouveau mot de passe :\n${resetLink}\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail.`,
            }),
          });
          if (!mailRes.ok) {
            const detail = (await mailRes.text().catch(() => '')).slice(0, 300);
            console.error(`[AUTH] Resend a refusé l'e-mail de réinitialisation (HTTP ${mailRes.status}) : ${detail}`);
          } else {
            const sent = (await mailRes.json().catch(() => null)) as { id?: string } | null;
            console.info(`[AUTH] E-mail de réinitialisation accepté par Resend (id ${sent?.id || 'inconnu'}).`);
          }
        } catch (mailErr) {
          console.error('[AUTH] Échec envoi e-mail de réinitialisation :', mailErr);
        }
      } else {
        console.warn(
          '[AUTH] RESEND_API_KEY non configurée : jeton de réinitialisation généré en base mais aucun e-mail sortant envoyé.'
        );
      }
    }

    res.json({
      success: true,
      message:
        'Si un compte est associé à cette adresse e-mail, les instructions de réinitialisation ont été envoyées.',
    });
  } catch (error) {
    next(error);
  }
});

// Réinitialisation effective du mot de passe à partir d'un jeton valide (usage unique)
/**
 * Étape 3 — « Changer mon mot de passe » (tout utilisateur connecté, y compris en lecture seule et
 * pendant un mot de passe provisoire). Mêmes règles que la réinitialisation (8 à 128 caractères),
 * mot de passe actuel vérifié, essais limités par compte. Effets : marqueur provisoire levé, autres
 * sessions révoquées (la session courante est conservée), action journalisée sans aucune valeur.
 */
const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Saisissez votre mot de passe actuel.').max(128),
    newPassword: z
      .string()
      .min(8, 'Le nouveau mot de passe doit contenir au moins 8 caractères.')
      .max(128, 'Le nouveau mot de passe ne doit pas dépasser 128 caractères.'),
    confirmPassword: z.string().max(128),
  })
  .superRefine((v, ctx) => {
    if (v.confirmPassword !== v.newPassword) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['confirmPassword'], message: 'Les deux mots de passe ne correspondent pas.' });
    }
    if (v.newPassword.length >= 8 && v.newPassword === v.currentPassword) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['newPassword'], message: 'Choisissez un mot de passe différent de l’actuel.' });
    }
  });

authRouter.post(
  '/change-password',
  requireAuth,
  guard.auth('changement de son propre mot de passe', { allowDuringPasswordChange: true }),
  checkLoginRateLimit('change_password'),
  async (req, res, next) => {
    try {
      await ensureDatabaseReady();
      const auth = req.auth!;
      if (String(auth.role || '').toUpperCase() === 'SUPER_ADMIN' || auth.isDemo || auth.companyId === DEMO_TENANT_ID) {
        res.status(403).json({
          success: false,
          error: { code: 'PASSWORD_CHANGE_NOT_ALLOWED', message: 'Le mot de passe de ce compte ne peut pas être modifié ici.' },
        });
        return;
      }
      const data = changePasswordSchema.parse(req.body);

      const credRes = await adminPool.query(`SELECT password_hash FROM public.user_credentials WHERE user_id = $1`, [auth.userId]);
      const currentHash = credRes.rows[0]?.password_hash;
      if (!currentHash || !(await verifyPassword(currentHash, data.currentPassword))) {
        recordLoginFailure(req, 'change_password');
        res.status(400).json({
          success: false,
          error: { code: 'CURRENT_PASSWORD_INVALID', message: 'Mot de passe actuel incorrect.' },
          fields: [{ field: 'currentPassword', message: 'Mot de passe actuel incorrect.' }],
        });
        return;
      }

      const newHash = await hashPassword(data.newPassword);
      const client = await adminPool.connect();
      try {
        await client.query('BEGIN');
        await setAuditActor(client, {
          userId: auth.userId,
          sessionId: auth.sessionId,
          auditIp: auth.auditIp,
          auditUserAgent: auth.auditUserAgent,
        });
        await client.query(
          `UPDATE public.user_credentials
              SET password_hash = $2, must_change_password = FALSE, password_changed_at = NOW(), updated_at = NOW()
            WHERE user_id = $1`,
          [auth.userId, newHash]
        );
        await client.query(
          `UPDATE public.user_sessions SET revoked_at = NOW()
            WHERE user_id = $1 AND revoked_at IS NULL AND token_hash <> $2`,
          [auth.userId, auth.tokenHash]
        );
        await client.query(
          `SELECT public.app_audit_write($1::UUID, 'auth.password_changed', 'user_credentials', $2::UUID, NULL, $3::jsonb)`,
          [auth.companyId, auth.userId, JSON.stringify({ wasTemporary: auth.mustChangePassword === true })]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      resetLoginFailures(req, 'change_password');
      res.json({ success: true, message: 'Votre mot de passe a été modifié. Vos autres appareils ont été déconnectés.' });
    } catch (error) {
      next(error);
    }
  }
);

authRouter.post('/reset-password', guard.public('réinitialisation par jeton à usage unique'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const schema = z.object({
      token: z.string().trim().min(32).max(128),
      newPassword: z.string().min(8, 'Le nouveau mot de passe doit contenir au moins 8 caractères').max(128),
    });
    const { token, newPassword } = schema.parse(req.body);
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      const tokRes = await client.query(
        `SELECT id, user_id, expires_at, used_at
         FROM public.password_reset_tokens
         WHERE token_hash = $1
         FOR UPDATE`,
        [tokenHash]
      );
      if (tokRes.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_RESET_TOKEN', message: 'Lien de réinitialisation invalide ou expiré.' },
        });
        return;
      }
      const row = tokRes.rows[0];
      if (row.used_at || new Date(row.expires_at).getTime() <= Date.now()) {
        await client.query('ROLLBACK');
        res.status(400).json({
          success: false,
          error: { code: 'EXPIRED_RESET_TOKEN', message: 'Ce lien de réinitialisation a expiré ou a déjà été utilisé.' },
        });
        return;
      }

      const newHash = await hashPassword(newPassword);
      await client.query(
        // Étape 3 (§ 5) : un mot de passe choisi par la personne elle-même efface le marqueur « provisoire ».
        `UPDATE public.user_credentials
         SET password_hash = $2, must_change_password = FALSE, password_changed_at = NOW(), updated_at = NOW()
         WHERE user_id = $1`,
        [row.user_id, newHash]
      );
      await client.query(
        `UPDATE public.password_reset_tokens SET used_at = NOW() WHERE id = $1`,
        [row.id]
      );
      await client.query(
        `UPDATE public.user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
        [row.user_id]
      );

      await client.query('COMMIT');
      res.json({
        success: true,
        message: 'Votre mot de passe a été réinitialisé avec succès. Vous pouvez vous connecter.',
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    next(error);
  }
});

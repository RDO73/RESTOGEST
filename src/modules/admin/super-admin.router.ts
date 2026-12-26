import { Router } from 'express';
import { z } from 'zod';
import { adminPool, appPool, ensureDatabaseReady } from '../../db/pool.js';
import { hashPassword } from '../../auth/password.js';
import { adminActorForTenantAudit, adminGuard } from '../../admin/guard.js';
import { recordUserTermsAcceptance } from '../subscriptions/subscription-guard.service.js';

/**
 * Routes de la plateforme (création d'un compte de démonstration, suspension ou réactivation d'un
 * établissement), servies uniquement sur le
 * domaine d'administration. Super-Admin lot 1 : chaque route porte la garde unique adminGuard
 * (session en base + double authentification + droit du rôle + code pour les actions sensibles) ;
 * la connexion est dans src/admin/auth.router.ts. Chaque écriture est journalisée avec son auteur
 * dans admin_audit_log.
 */
export const superAdminRouter = Router();

export const SUPER_ADMIN_USER_ID = '00000000-0000-0000-0000-000000000001';
export const SUPER_ADMIN_PLATFORM_ID = '00000000-0000-0000-0000-000000000000';


const createDemoEstablishmentSchema = z.object({
  companyName: z.string().min(2).max(160),
  email: z.string().email().max(180),
  password: z.string().min(8).max(128),
  countryCode: z.enum(['SN', 'GN']).default('SN'),
  status: z.enum(['active', 'trial']).default('trial'),
  fullName: z.string().min(2).max(120).optional(),
  businessType: z
    .enum(['restaurant', 'patisserie', 'cafe', 'boulangerie', 'traiteur'])
    .default('restaurant'),
  durationDays: z.number().int().min(1).max(365).optional(),
});

// Création directe d'un compte / établissement de démonstration par le Super-Admin
superAdminRouter.post('/establishments/demo', adminGuard({ access: 'session', perm: 'demo:create', action: 'platform.establishment.demo_created' }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const parsed = createDemoEstablishmentSchema.parse(req.body);
    const normalizedEmail = parsed.email.trim().toLowerCase();
    const rawName = parsed.companyName.trim();
    const finalCompanyName = /d[ée]mo/i.test(rawName) ? rawName : `${rawName} (Démo)`;
    const countryCode = parsed.countryCode;
    const currency = countryCode === 'GN' ? 'GNF' : 'XOF';
    const fullName = parsed.fullName?.trim() || 'Gérant Démo';
    const durationDays = parsed.durationDays ?? (parsed.status === 'active' ? 30 : 14);

    const existingUser = await adminPool.query(
      `SELECT id FROM public.users WHERE lower(email) = $1 LIMIT 1`,
      [normalizedEmail]
    );
    if (existingUser.rows.length > 0) {
      res.status(409).json({
        success: false,
        error: {
          code: 'EMAIL_ALREADY_EXISTS',
          message: 'Un compte utilisateur existe déjà avec cet e-mail.',
        },
        fields: [{ field: 'email', message: 'Un compte utilisateur existe déjà avec cet e-mail.' }],
      });
      return;
    }

    const passwordHash = await hashPassword(parsed.password);

    const regResult = await appPool.query(
      `SELECT company_id, user_id FROM public.register_company_and_owner(
        $1::VARCHAR, $2::VARCHAR, $3::VARCHAR, $4::VARCHAR, $5::TEXT, $6::VARCHAR
      )`,
      [
        finalCompanyName,
        parsed.businessType,
        currency,
        normalizedEmail,
        passwordHash,
        fullName,
      ]
    );

    const { company_id: companyId, user_id: userId } = regResult.rows[0];

    await adminPool.query(
      `UPDATE public.companies SET country_code = $2, currency = $3, is_active = TRUE WHERE id = $1`,
      [companyId, countryCode, currency]
    );
    await adminPool.query(
      `INSERT INTO public.company_settings (company_id, currency, country, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (company_id) DO UPDATE
       SET currency = EXCLUDED.currency, country = EXCLUDED.country, updated_at = NOW()`,
      [companyId, currency, countryCode]
    );

    const proPlanRes = await adminPool.query(
      `SELECT id FROM public.subscription_plans WHERE code = 'PRO' LIMIT 1`
    );
    const proPlanId = proPlanRes.rows[0]?.id || null;

    await adminPool.query(
      `INSERT INTO public.company_subscriptions (
         company_id, plan_id, plan_code, status, billing_period,
         starts_at, ends_at, trial_ends_at, current_period_start, current_period_end,
         last_payment_method, last_payment_ref, updated_at
       )
       VALUES (
         $1, $2, 'PRO', $3, 'monthly',
         NOW(),
         NOW() + make_interval(days => $4),
         NOW() + make_interval(days => $4),
         NOW(),
         NOW() + make_interval(days => $4),
         'admin_demo', 'DEMO-SUPERADMIN', NOW()
       )
       ON CONFLICT (company_id) DO UPDATE
       SET plan_id = COALESCE(EXCLUDED.plan_id, public.company_subscriptions.plan_id),
           plan_code = 'PRO',
           status = EXCLUDED.status,
           billing_period = 'monthly',
           starts_at = EXCLUDED.starts_at,
           ends_at = EXCLUDED.ends_at,
           trial_ends_at = EXCLUDED.trial_ends_at,
           current_period_start = EXCLUDED.current_period_start,
           current_period_end = EXCLUDED.current_period_end,
           last_payment_method = 'admin_demo',
           last_payment_ref = 'DEMO-SUPERADMIN',
           updated_at = NOW()`,
      [companyId, proPlanId, parsed.status, durationDays]
    );

    await recordUserTermsAcceptance(adminPool, {
      companyId,
      userId,
      source: 'admin_demo',
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    });

    try {
      await adminPool.query(
        `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, new_values)
         VALUES ($1, NULL, 'SUPER_ADMIN_DEMO_CREATED', 'companies', $1, $2::jsonb)`,
        [
          companyId,
          JSON.stringify({
            ...adminActorForTenantAudit(),
            companyName: finalCompanyName,
            countryCode,
            status: parsed.status,
          }),
        ]
      );
    } catch {
      // non-blocking
    }

    res.status(201).json({
      success: true,
      data: {
        companyId,
        userId,
        companyName: finalCompanyName,
        email: normalizedEmail,
        countryCode,
        currency,
        status: parsed.status,
        durationDays,
      },
    });
  } catch (err) {
    next(err);
  }
});

const toggleStatusSchema = z
  .object({
    isActive: z.boolean(),
    reason: z.string().trim().max(300).optional(),
  })
  .refine((v) => v.isActive || (v.reason || '').length >= 4, {
    message: 'Indiquez le motif de la suspension (4 caractères au moins).',
    path: ['reason'],
  });

/**
 * Suspend ou réactive un établissement (et coupe ses sessions à la suspension), avec une ligne « Support
 * MyRestoGest » dans le journal du restaurant. Partagé par la route ci-dessous et les actions rapides du lot 2.
 * Renvoie null si l'établissement n'existe pas.
 */
export async function setEstablishmentActive(
  client: { query: (sql: string, params?: any[]) => Promise<any> },
  companyId: string,
  isActive: boolean,
  reason: string | null
): Promise<{ previousActive: boolean; companyName: string } | null> {
  const existing = await client.query(`SELECT id, name, is_active FROM public.companies WHERE id = $1 LIMIT 1`, [companyId]);
  if (existing.rows.length === 0) return null;
  const previousActive = Boolean(existing.rows[0].is_active);
  const companyName = String(existing.rows[0].name);
  await client.query(`UPDATE public.companies SET is_active = $2, updated_at = NOW() WHERE id = $1`, [companyId, isActive]);
  // Si suspendu, révoquer immédiatement les sessions actives de cet établissement
  if (!isActive) {
    await client.query(
      `UPDATE public.user_sessions
       SET revoked_at = NOW()
       WHERE company_id = $1 AND revoked_at IS NULL`,
      [companyId]
    );
  }
  await client.query(
    `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, old_values, new_values)
     VALUES ($1, NULL, $2, 'companies', $1, $3::jsonb, $4::jsonb)`,
    [
      companyId,
      isActive ? 'SUPER_ADMIN_ESTABLISHMENT_ACTIVATED' : 'SUPER_ADMIN_ESTABLISHMENT_SUSPENDED',
      JSON.stringify({ is_active: previousActive }),
      JSON.stringify({ ...adminActorForTenantAudit(), is_active: isActive, reason: reason || null }),
    ]
  );
  return { previousActive, companyName };
}

// Suspension ou réactivation directe d'un établissement par le Propriétaire
superAdminRouter.post(
  '/establishments/:companyId/status',
  adminGuard({ access: 'session', perm: 'clients:suspend', confirm: 'action', action: 'platform.establishment.status', targetType: 'company', targetParam: 'companyId' }),
  async (req, res, next) => {
    try {
      await ensureDatabaseReady();
      const companyId = z.string().uuid().parse(req.params.companyId);
      if (companyId === SUPER_ADMIN_PLATFORM_ID) {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_TARGET', message: 'Impossible de modifier l’entité plateforme.' },
        });
        return;
      }

      const parsed = toggleStatusSchema.parse(req.body);
      const client = await adminPool.connect();
      try {
        const result = await setEstablishmentActive(client, companyId, parsed.isActive, parsed.reason || null);
        if (!result) {
          res.status(404).json({
            success: false,
            error: { code: 'ESTABLISHMENT_NOT_FOUND', message: 'Établissement introuvable.' },
          });
          return;
        }
        const { companyName, previousActive } = result;
        if (req.admin) {
          req.admin.journalDetails = { before: { is_active: previousActive }, after: { is_active: parsed.isActive }, reason: parsed.reason || null };
        }

        res.json({
          success: true,
          data: {
            companyId,
            companyName,
            isActive: parsed.isActive,
          },
        });
      } finally {
        client.release();
      }
    } catch (err) {
      next(err);
    }
  }
);

// Super-Admin lot 2 (décisions Q1 et Q2 du 16/12/2026) : retirés, car ils exposaient des données internes
// des restaurants — liste de tous les comptes (/users) et suspension d'un employé précis (/users/:id/status),
// journal des restaurants et ancienne table admin_security_events (/audit-logs), et l'ancienne fiche
// (/establishments/:id : ventes, caisses, journal du restaurant). La fiche client est dans pilotage.router.ts.
// Lot 2 (suite), livraison 1 (26/12/2026) : retirés aussi, car l'écran ne les utilisait plus : l'ancienne liste
// des établissements (GET /establishments, remplacée par GET /clients) et les anciennes alertes (GET /alerts,
// qui comptaient les échecs de connexion dans le journal des restaurants ; l'Accueil les remplace).

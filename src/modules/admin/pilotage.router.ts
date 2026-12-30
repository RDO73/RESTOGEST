import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { adminPool, ensureDatabaseReady, type IDbClient } from '../../db/pool.js';
import { adminActorForTenantAudit, adminGuard } from '../../admin/guard.js';
import { adminRoleHas } from '../../admin/config.js';
import { applyAdminSubscriptionChange } from '../subscriptions/subscriptions.router.js';
import { setEstablishmentActive } from './super-admin.router.js';
import { COUNTRY_UNLOCK_ACTION, readCountryLock } from '../shared/country-lock.js';
import { REJECT_REASONS, loadPaymentReview } from '../../admin/payment-review.js';
import { writeAdminAudit } from '../../admin/audit.js';
import { TEST_MARKED_ACTION, TEST_UNMARKED_ACTION, readTestMark } from '../../admin/test-accounts.js';
import {
  CLIENT_CATEGORIES,
  DEMO_TENANT_ID,
  PLATFORM_ID,
  loadClientSheet,
  loadClientTestLookalikes,
  loadDashboard,
  loadPendingPayments,
  searchClients,
} from './pilotage.service.js';

/**
 * Super-Admin lot 2 — poste de pilotage quotidien (docs/chantier-espaces/SUPER-ADMIN-LOT2-PLAN.md).
 *
 * - Lectures : tableau de bord, file des paiements à valider, recherche, fiche client. Uniquement des
 *   informations d'abonnement et d'usage (voir pilotage.service.ts), montants seulement avec finance:read.
 * - Actions rapides : chacune n'accepte QUE ses propres champs, demande un code par action et est inscrite
 *   au journal administrateur (avant / après, motif) ; le restaurant voit « Support MyRestoGest ».
 *   Elles réutilisent les règles existantes (applyAdminSubscriptionChange, setEstablishmentActive).
 * - Notes internes : droit notes:manage (rôle owner seul), sans code (décision Q5), journalisées sans leur texte.
 */
export const pilotageRouter = Router();

const uuid = z.string().uuid();
const reasonSchema = z.string().trim().min(4, 'Indiquez le motif (4 caractères au moins).').max(300);

function roleOf(req: Request): string {
  return req.admin?.session.admin.role || '';
}

function sendError(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ success: false, code, error: { code, message } });
}

function isClientTarget(companyId: string): boolean {
  return companyId !== PLATFORM_ID && companyId !== DEMO_TENANT_ID;
}

// --------------------------------------------------------------------------- lectures
pilotageRouter.get('/dashboard', adminGuard({ access: 'session', perm: 'clients:read' }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const role = roleOf(req);
    const client = await adminPool.connect();
    try {
      const data = await loadDashboard(client, {
        withAmounts: adminRoleHas(role, 'finance:read'),
        withPayments: adminRoleHas(role, 'payments:decide') || adminRoleHas(role, 'finance:read'),
      });
      res.json({ success: true, data });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

pilotageRouter.get('/payments/pending', adminGuard({ access: 'session', perm: 'payments:decide' }), async (_req, res, next) => {
  try {
    await ensureDatabaseReady();
    const client = await adminPool.connect();
    try {
      res.json({ success: true, data: await loadPendingPayments(client, true) });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Livraison 2 : fenêtre de comparaison avant de valider ou de refuser (déclaré par le client / attendu),
// et liste fermée des motifs de refus. Lecture seule, même droit que la file des paiements.
pilotageRouter.get('/payments/:id/review', adminGuard({ access: 'session', perm: 'payments:decide' }), async (req, res, next) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) {
      res.status(404).json({ success: false, error: { code: 'TRANSACTION_NOT_FOUND', message: 'Paiement introuvable.' } });
      return;
    }
    await ensureDatabaseReady();
    const client = await adminPool.connect();
    try {
      const review = await loadPaymentReview(client, id.data);
      if (!review) {
        res.status(404).json({ success: false, error: { code: 'TRANSACTION_NOT_FOUND', message: 'Paiement introuvable.' } });
        return;
      }
      res.json({ success: true, data: { ...review, rejectReasons: REJECT_REASONS.map(({ code, label }) => ({ code, label })) } });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

const searchSchema = z.object({
  q: z.string().max(120).optional(),
  status: z.enum(CLIENT_CATEGORIES).optional().or(z.literal('').transform(() => undefined)),
  country: z.enum(['SN', 'GN']).optional().or(z.literal('').transform(() => undefined)),
  plan: z.enum(['ESSENTIEL', 'PRO', 'ENTREPRISE']).optional().or(z.literal('').transform(() => undefined)),
  tests: z.enum(['show', 'hide']).optional().or(z.literal('').transform(() => undefined)),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
});

pilotageRouter.get('/clients', adminGuard({ access: 'session', perm: 'clients:read' }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const p = searchSchema.parse({
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      country: typeof req.query.country === 'string' ? req.query.country.toUpperCase() : undefined,
      plan: typeof req.query.plan === 'string' ? req.query.plan.toUpperCase() : undefined,
      tests: typeof req.query.tests === 'string' ? req.query.tests.toLowerCase() : undefined,
      page: typeof req.query.page === 'string' ? req.query.page : undefined,
    });
    const client = await adminPool.connect();
    try {
      const data = await searchClients(client, { q: p.q, status: p.status || null, country: p.country || null, plan: p.plan || null, tests: p.tests || null, page: p.page });
      res.json({ success: true, data });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Livraison 3 : PROPOSITION de comptes qui ressemblent à des tests (nom, adresse réservée). Rien n'est marqué :
// l'administrateur marque chaque compte lui-même. Déclarée avant /clients/:companyId.
pilotageRouter.get('/clients/test-lookalikes', adminGuard({ access: 'session', perm: 'clients:suspend' }), async (_req, res, next) => {
  try {
    await ensureDatabaseReady();
    const client = await adminPool.connect();
    try {
      res.json({ success: true, data: await loadClientTestLookalikes(client) });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

pilotageRouter.get('/clients/:companyId', adminGuard({ access: 'session', perm: 'clients:read' }), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = uuid.parse(req.params.companyId);
    const role = roleOf(req);
    const client = await adminPool.connect();
    try {
      const sheet = await loadClientSheet(client, companyId, {
        withNotes: adminRoleHas(role, 'notes:manage'),
        withAmounts: adminRoleHas(role, 'finance:read'),
      });
      if (!sheet) {
        sendError(res, 404, 'CLIENT_NOT_FOUND', 'Client introuvable.');
        return;
      }
      res.json({ success: true, data: sheet });
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// --------------------------------------------------------------------------- actions rapides (code par action)
type SubscriptionAction = 'trial_extended' | 'days_offered' | 'plan_changed';

/** Ligne « Support MyRestoGest » dans le journal du restaurant (même table que les autres actions de l'administration). */
async function tenantAudit(db: IDbClient, companyId: string, action: string, tableName: string, recordId: string, before: unknown, after: unknown) {
  await db.query(
    `INSERT INTO public.audit_logs (company_id, user_id, action, table_name, record_id, old_values, new_values)
     VALUES ($1, NULL, $2, $3, $4, $5::jsonb, $6::jsonb)`,
    [companyId, action, tableName, recordId, JSON.stringify(before ?? {}), JSON.stringify({ ...adminActorForTenantAudit(), ...(after as object) })]
  );
}

/**
 * Prolonger l'essai / offrir des jours / changer de formule : transaction, abonnement verrouillé, contrôle
 * propre à l'action, puis la règle existante (applyAdminSubscriptionChange).
 */
async function runSubscriptionAction(
  req: Request,
  res: Response,
  kind: SubscriptionAction,
  input: { days?: number; planCode?: 'ESSENTIEL' | 'PRO' | 'ENTREPRISE'; reason: string }
): Promise<void> {
  const companyId = uuid.parse(req.params.companyId);
  if (!isClientTarget(companyId)) {
    sendError(res, 400, 'INVALID_TARGET', 'Ce compte n’est pas un client.');
    return;
  }
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    const subRes = await client.query(
      `SELECT cs.*, c.is_active AS company_active,
              CASE WHEN cs.status = 'trial' THEN COALESCE(cs.trial_ends_at, cs.current_period_end, cs.ends_at)
                   ELSE COALESCE(cs.current_period_end, cs.ends_at, cs.trial_ends_at) END AS effective_end,
              (SELECT COUNT(*)::INT FROM public.saas_subscription_transactions tx
                WHERE tx.company_id = cs.company_id AND tx.status IN ('confirmed', 'refunded')) AS paid_count
       FROM public.company_subscriptions cs
       JOIN public.companies c ON c.id = cs.company_id
       WHERE cs.company_id = $1
       FOR UPDATE OF cs`,
      [companyId]
    );
    const sub = subRes.rows[0];
    const refuse = async (status: number, code: string, message: string) => {
      await client.query('ROLLBACK');
      sendError(res, status, code, message);
    };
    if (!sub) return refuse(404, 'SUBSCRIPTION_NOT_FOUND', 'Abonnement introuvable pour ce client.');
    if (String(sub.last_payment_ref || '').startsWith('MULTI-SITE:')) {
      return refuse(409, 'SECONDARY_SITE', 'Site rattaché : agissez sur la fiche de l’établissement principal.');
    }
    if (!sub.current_period_end && kind !== 'trial_extended') {
      return refuse(409, 'END_DATE_UNKNOWN', 'Échéance inconnue pour cet abonnement : utilisez l’écran avancé.');
    }
    const endPast = sub.effective_end ? new Date(sub.effective_end).getTime() < Date.now() : true;

    let change: Parameters<typeof applyAdminSubscriptionChange>[2];
    if (kind === 'trial_extended') {
      // Essai en cours, ou essai échu jamais payé (statut « expiré » posé à l'échéance).
      const isTrial = sub.status === 'trial' || (sub.status === 'expired' && Number(sub.paid_count) === 0);
      if (!isTrial) return refuse(409, 'NOT_A_TRIAL', 'Ce client n’est pas en essai : utilisez « Offrir des jours » pour un abonnement actif.');
      change = { status: 'trial', extendDays: input.days, reason: input.reason };
    } else if (kind === 'days_offered') {
      // Décision Q6 : réservé aux abonnements actifs (non échus).
      if (sub.status !== 'active' || endPast) {
        return refuse(409, 'NOT_ACTIVE', '« Offrir des jours » est réservé aux abonnements actifs. Pour un essai, utilisez « Prolonger l’essai ».');
      }
      change = { extendDays: input.days, reason: input.reason };
    } else {
      if (String(sub.plan_code || 'PRO').toUpperCase() === input.planCode) {
        return refuse(409, 'SAME_PLAN', 'Le client a déjà cette formule.');
      }
      change = { planCode: input.planCode, reason: input.reason };
    }

    const before = {
      status: sub.status,
      planCode: sub.plan_code,
      trialEndsAt: sub.trial_ends_at,
      currentPeriodEnd: sub.current_period_end,
    };
    const { updated } = await applyAdminSubscriptionChange(client, sub, change);
    const after = {
      status: updated.status,
      planCode: updated.plan_code,
      trialEndsAt: updated.trial_ends_at,
      currentPeriodEnd: updated.current_period_end,
    };
    await tenantAudit(client, companyId, 'SAAS_SUBSCRIPTION_ADMIN_OVERRIDE', 'company_subscriptions', sub.id, before, {
      kind,
      ...(input.days ? { days: input.days } : {}),
      ...(input.planCode ? { planCode: input.planCode } : {}),
      reason: input.reason,
      after,
    });
    await client.query('COMMIT');
    if (req.admin) {
      req.admin.journalDetails = { before, after, reason: input.reason, ...(input.days ? { days: input.days } : {}) };
    }
    res.json({ success: true, data: { companyId, before, after } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const actionRule = (action: string) =>
  adminGuard({ access: 'session', perm: 'clients:suspend', confirm: 'action', action, targetType: 'company', targetParam: 'companyId' });

pilotageRouter.post('/clients/:companyId/extend-trial', actionRule('client.trial_extended'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    // Décision Q7 : 90 jours au plus par action, motif obligatoire
    const p = z.object({ days: z.number().int().min(1).max(90), reason: reasonSchema }).strict().parse(req.body || {});
    await runSubscriptionAction(req, res, 'trial_extended', p);
  } catch (err) {
    next(err);
  }
});

pilotageRouter.post('/clients/:companyId/offer-days', actionRule('client.days_offered'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const p = z.object({ days: z.number().int().min(1).max(365), reason: reasonSchema }).strict().parse(req.body || {});
    await runSubscriptionAction(req, res, 'days_offered', p);
  } catch (err) {
    next(err);
  }
});

pilotageRouter.post('/clients/:companyId/change-plan', actionRule('client.plan_changed'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const p = z.object({ planCode: z.enum(['ESSENTIEL', 'PRO', 'ENTREPRISE']), reason: reasonSchema }).strict().parse(req.body || {});
    await runSubscriptionAction(req, res, 'plan_changed', p);
  } catch (err) {
    next(err);
  }
});

async function runEstablishmentToggle(req: Request, res: Response, isActive: boolean): Promise<void> {
  const companyId = uuid.parse(req.params.companyId);
  const { reason } = z.object({ reason: reasonSchema }).strict().parse(req.body || {});
  if (!isClientTarget(companyId)) {
    sendError(res, 400, 'INVALID_TARGET', 'Ce compte n’est pas un client.');
    return;
  }
  const client = await adminPool.connect();
  try {
    const cur = await client.query(`SELECT is_active FROM public.companies WHERE id = $1`, [companyId]);
    if (cur.rows.length === 0) {
      sendError(res, 404, 'CLIENT_NOT_FOUND', 'Client introuvable.');
      return;
    }
    if (Boolean(cur.rows[0].is_active) === isActive) {
      sendError(res, 409, isActive ? 'ALREADY_ACTIVE' : 'ALREADY_SUSPENDED', isActive ? 'Ce client est déjà actif.' : 'Ce client est déjà suspendu.');
      return;
    }
    await client.query('BEGIN');
    const result = await setEstablishmentActive(client, companyId, isActive, reason);
    await client.query('COMMIT');
    if (req.admin) req.admin.journalDetails = { before: { isActive: result?.previousActive }, after: { isActive }, reason };
    res.json({ success: true, data: { companyId, isActive } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

pilotageRouter.post('/clients/:companyId/suspend', actionRule('client.suspended'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    await runEstablishmentToggle(req, res, false);
  } catch (err) {
    next(err);
  }
});

pilotageRouter.post('/clients/:companyId/reactivate', actionRule('client.reactivated'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    await runEstablishmentToggle(req, res, true);
  } catch (err) {
    next(err);
  }
});

// Lot C : autoriser UN changement de pays et de devise pour un client qui a déjà vendu. Code demandé,
// motif obligatoire ; ligne « Support MyRestoGest » dans l'historique du restaurant et journal admin.
pilotageRouter.post('/clients/:companyId/country-unlock', actionRule('client.country_unlocked'), async (req, res, next) => {
  try {
    await ensureDatabaseReady();
    const companyId = uuid.parse(req.params.companyId);
    const { reason } = z.object({ reason: reasonSchema }).strict().parse(req.body || {});
    if (!isClientTarget(companyId)) {
      sendError(res, 400, 'INVALID_TARGET', 'Ce compte n’est pas un client.');
      return;
    }
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query(`SELECT country_code, currency FROM public.companies WHERE id = $1 FOR UPDATE`, [companyId]);
      if (cur.rows.length === 0) {
        await client.query('ROLLBACK');
        sendError(res, 404, 'CLIENT_NOT_FOUND', 'Client introuvable.');
        return;
      }
      const lock = await readCountryLock(client, companyId);
      if (!lock.hasSales) {
        await client.query('ROLLBACK');
        sendError(res, 409, 'COUNTRY_NOT_LOCKED', 'Ce client n’a encore aucune vente : il peut changer son pays lui-même.');
        return;
      }
      if (lock.unlocked) {
        await client.query('ROLLBACK');
        sendError(res, 409, 'COUNTRY_ALREADY_UNLOCKED', 'Un changement de pays est déjà autorisé pour ce client.');
        return;
      }
      const before = { country: cur.rows[0].country_code, currency: cur.rows[0].currency };
      await tenantAudit(client, companyId, COUNTRY_UNLOCK_ACTION, 'companies', companyId, before, { reason });
      await client.query('COMMIT');
      if (req.admin) req.admin.journalDetails = { before, after: { countryChangeAllowed: true }, reason };
      res.json({ success: true, data: { companyId, countryChangeAllowed: true } });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// --------------------------------------------------------------------------- livraison 3 : marque « compte de test »
/**
 * Marquer ou retirer la marque « compte de test ». Confirmation demandée par l'écran ; pas de code (la marque
 * ne touche ni l'abonnement ni le restaurant, seulement les chiffres de l'administration). La ligne du journal
 * administrateur EST la marque : elle est écrite ici, dans la transaction, sous verrou (pas par le journal
 * automatique, qui pourrait échouer sans bloquer la réponse). Rien n'est écrit dans le journal du restaurant :
 * il ne voit aucune différence.
 */
pilotageRouter.post(
  '/clients/:companyId/test-mark',
  adminGuard({ access: 'session', perm: 'clients:suspend', targetType: 'company', targetParam: 'companyId' }),
  async (req, res, next) => {
    try {
      await ensureDatabaseReady();
      if (req.admin) req.admin.skipAutoJournal = true;
      const companyId = uuid.parse(req.params.companyId);
      const { marked } = z.object({ marked: z.boolean() }).strict().parse(req.body || {});
      if (!isClientTarget(companyId)) {
        sendError(res, 400, 'INVALID_TARGET', 'Ce compte n’est pas un client.');
        return;
      }
      const client = await adminPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`myrestogest:test-mark:${companyId}`]);
        const cur = await client.query(`SELECT name FROM public.companies WHERE id = $1`, [companyId]);
        if (cur.rows.length === 0) {
          await client.query('ROLLBACK');
          sendError(res, 404, 'CLIENT_NOT_FOUND', 'Client introuvable.');
          return;
        }
        const before = await readTestMark(client, companyId);
        if (before.marked === marked) {
          await client.query('ROLLBACK');
          sendError(
            res,
            409,
            marked ? 'ALREADY_TEST_ACCOUNT' : 'NOT_A_TEST_ACCOUNT',
            marked ? 'Ce compte est déjà marqué comme compte de test.' : 'Ce compte n’est pas marqué comme compte de test.'
          );
          return;
        }
        const ctx = req.admin!;
        await writeAdminAudit(
          {
            adminUserId: ctx.session.admin.id,
            sessionId: ctx.session.sessionId,
            action: marked ? TEST_MARKED_ACTION : TEST_UNMARKED_ACTION,
            targetType: 'company',
            targetId: companyId,
            companyId,
            success: true,
            stepUp: null,
            details: {
              route: `POST ${req.baseUrl}/clients/:companyId/test-mark`,
              companyName: String(cur.rows[0].name || ''),
              before: { testAccount: before.marked },
              after: { testAccount: marked },
            },
            ip: ctx.origin.ip,
            userAgentShort: ctx.origin.userAgentShort,
          },
          client
        );
        await client.query('COMMIT');
        res.json({ success: true, data: { companyId, testAccount: marked } });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      next(err);
    }
  }
);

// --------------------------------------------------------------------------- notes internes (vous seul)
pilotageRouter.post(
  '/clients/:companyId/notes',
  adminGuard({ access: 'session', perm: 'notes:manage', action: 'client.note_added', targetType: 'company', targetParam: 'companyId' }),
  async (req, res, next) => {
    try {
      await ensureDatabaseReady();
      if (req.admin) req.admin.journalOmitRequest = true; // le texte de la note n'est jamais journalisé
      const companyId = uuid.parse(req.params.companyId);
      const { body } = z.object({ body: z.string().trim().min(1, 'La note est vide.').max(2000) }).strict().parse(req.body || {});
      const exists = await adminPool.query(`SELECT 1 FROM public.companies WHERE id = $1 AND id <> $2::UUID`, [companyId, PLATFORM_ID]);
      if (exists.rows.length === 0) {
        sendError(res, 404, 'CLIENT_NOT_FOUND', 'Client introuvable.');
        return;
      }
      const ins = await adminPool.query(
        `INSERT INTO public.admin_client_notes (company_id, admin_user_id, body) VALUES ($1, $2, $3)
         RETURNING id, created_at`,
        [companyId, req.admin!.session.admin.id, body]
      );
      if (req.admin) req.admin.journalDetails = { noteId: ins.rows[0].id, length: body.length };
      res.status(201).json({ success: true, data: { id: ins.rows[0].id, createdAt: ins.rows[0].created_at } });
    } catch (err) {
      next(err);
    }
  }
);

pilotageRouter.post(
  '/clients/:companyId/notes/:noteId/hide',
  adminGuard({ access: 'session', perm: 'notes:manage', action: 'client.note_hidden', targetType: 'company', targetParam: 'companyId' }),
  async (req, res, next) => {
    try {
      await ensureDatabaseReady();
      const companyId = uuid.parse(req.params.companyId);
      const noteId = uuid.parse(req.params.noteId);
      const upd = await adminPool.query(
        `UPDATE public.admin_client_notes SET hidden_at = NOW(), hidden_by = $3
         WHERE id = $1 AND company_id = $2 AND hidden_at IS NULL
         RETURNING id`,
        [noteId, companyId, req.admin!.session.admin.id]
      );
      if (upd.rows.length === 0) {
        sendError(res, 404, 'NOTE_NOT_FOUND', 'Note introuvable ou déjà masquée.');
        return;
      }
      if (req.admin) req.admin.journalDetails = { noteId };
      res.json({ success: true, data: { id: noteId, hidden: true } });
    } catch (err) {
      next(err);
    }
  }
);

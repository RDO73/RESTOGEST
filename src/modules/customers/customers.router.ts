import { guard } from '../../auth/guard.js';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth-middleware.js';
import { withTenantContext } from '../../db/tenant-context.js';

export const customersRouter = Router();

customersRouter.use(requireAuth);
// Étape 3 (D1) : chaque route déclare sa règle avec guard() (permissions et lecture seule).

customersRouter.get('/', guard.perm('customers:read'), async (req, res, next) => {
  try {
    const search = req.query.search ? String(req.query.search).trim() : '';
    const customers = await withTenantContext(req.auth!, async (client) => {
      const params: any[] = [];
      let where = '1=1';
      if (search) {
        params.push(`%${search}%`);
        where += ` AND (c.full_name ILIKE $${params.length} OR c.phone ILIKE $${params.length} OR c.email ILIKE $${params.length})`;
      }
      const resDb = await client.query(
        `SELECT c.id, c.full_name, c.phone, c.email, c.loyalty_points, c.created_at,
                COUNT(s.id) FILTER (WHERE s.status = 'completed')::INT AS orders_count,
                COALESCE(SUM(s.total_amount) FILTER (WHERE s.status = 'completed'), 0) AS total_spent
         FROM public.customers c
         LEFT JOIN public.sales s ON s.customer_id = c.id
         WHERE ${where}
         GROUP BY c.id
         ORDER BY c.created_at DESC
         LIMIT 200`,
        params
      );
      return resDb.rows;
    });
    res.json({ success: true, data: customers });
  } catch (error) {
    next(error);
  }
});

const customerSchema = z.object({
  fullName: z.string().min(2, 'Le nom du client est requis').max(255),
  phone: z.string().max(50).optional().or(z.literal('')),
  email: z.string().email('Adresse e-mail invalide').optional().or(z.literal('')),
  loyaltyPoints: z.number().int().min(0).optional(),
});

// Téléphone d'un client : format du pays du restaurant (Guinée +224, Sénégal +221, 9 chiffres ; espaces
// acceptés, indicatif facultatif à la saisie), et jamais celui d'un autre client du même restaurant.
const PHONE_RULES: Record<string, { dial: string; group: number[]; example: string; country: string }> = {
  GN: { dial: '224', group: [3, 2, 2, 2], example: '+224 622 12 34 56', country: 'la Guinée' },
  SN: { dial: '221', group: [2, 3, 2, 2], example: '+221 77 123 45 67', country: 'le Sénégal' },
};
type Db = { query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> };

async function phoneRuleFor(client: Db, companyId: string) {
  const r = await client.query(`SELECT country_code, currency FROM public.companies WHERE id = $1`, [companyId]);
  const code = String(r.rows[0]?.country_code || '').toUpperCase();
  if (PHONE_RULES[code]) return PHONE_RULES[code];
  return String(r.rows[0]?.currency || '').toUpperCase() === 'GNF' ? PHONE_RULES.GN : PHONE_RULES.SN;
}

/** Numéro national à 9 chiffres (sans indicatif) si le format est valide pour ce pays, sinon null. */
function nationalDigits(raw: string, rule: { dial: string }): string | null {
  let compact = raw.replace(/[\s\-().]/g, '');
  if (compact.startsWith('00')) compact = `+${compact.slice(2)}`;
  if (compact.startsWith('+')) {
    if (!compact.startsWith(`+${rule.dial}`)) return null;
    compact = compact.slice(rule.dial.length + 1);
  }
  return /^\d{9}$/.test(compact) ? compact : null;
}

function formatPhone(national: string, rule: { dial: string; group: number[] }): string {
  const parts: string[] = [];
  let i = 0;
  for (const g of rule.group) { parts.push(national.slice(i, i + g)); i += g; }
  return `+${rule.dial} ${parts.join(' ')}`;
}

/** Contrôle du téléphone saisi : valeur à enregistrer, ou refus (message sous le champ). */
async function checkCustomerPhone(client: Db, companyId: string, raw: string | undefined, exceptId: string | null): Promise<{ value: string | null } | { error: string; status: number }> {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { value: null };
  const rule = await phoneRuleFor(client, companyId);
  const national = nationalDigits(trimmed, rule);
  if (!national) {
    return { status: 400, error: `Numéro invalide : pour ${rule.country}, saisissez +${rule.dial} suivi de 9 chiffres (ex. ${rule.example}).` };
  }
  const others = await client.query(
    `SELECT id, full_name, phone FROM public.customers WHERE phone IS NOT NULL AND ($1::uuid IS NULL OR id <> $1::uuid)`,
    [exceptId]
  );
  const twin = others.rows.find((c) => nationalDigits(String(c.phone), rule) === national);
  if (twin) return { status: 409, error: `Ce numéro appartient déjà à ${String(twin.full_name).trim()}.` };
  return { value: formatPhone(national, rule) };
}

function phoneErrorBody(message: string, code: string) {
  return { success: false, error: { code, message }, fields: [{ field: 'phone', message }] };
}

customersRouter.post('/', guard.perm('customers:write'), async (req, res, next) => {
  try {
    const data = customerSchema.parse(req.body);
    const created = await withTenantContext(req.auth!, async (client) => {
      const phone = await checkCustomerPhone(client, req.auth!.companyId, data.phone, null);
      if ('error' in phone) return { phoneError: phone };
      const resDb = await client.query(
        `INSERT INTO public.customers (company_id, full_name, phone, email, loyalty_points)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [
          req.auth!.companyId,
          data.fullName.trim(),
          phone.value,
          data.email?.trim() || null,
          data.loyaltyPoints ?? 0,
        ]
      );
      return resDb.rows[0];
    });
    if ('phoneError' in created && created.phoneError) {
      const e = created.phoneError;
      res.status(e.status).json(phoneErrorBody(e.error, e.status === 409 ? 'CUSTOMER_PHONE_TAKEN' : 'INVALID_PHONE'));
      return;
    }
    res.status(201).json({ success: true, message: 'Client enregistré', data: created });
  } catch (error) {
    next(error);
  }
});

customersRouter.put('/:id', guard.perm('customers:write'), async (req, res, next) => {
  try {
    const customerId = z.string().uuid().parse(req.params.id);
    const data = customerSchema.partial().parse(req.body);
    const updated = await withTenantContext(req.auth!, async (client) => {
      let phoneValue: string | null = null;
      if (data.phone !== undefined && data.phone.trim()) {
        const phone = await checkCustomerPhone(client, req.auth!.companyId, data.phone, customerId);
        if ('error' in phone) return { phoneError: phone };
        phoneValue = phone.value;
      }
      const resDb = await client.query(
        `UPDATE public.customers
         SET full_name = COALESCE($2, full_name),
             phone = COALESCE($3, phone),
             email = COALESCE($4, email),
             loyalty_points = COALESCE($5, loyalty_points)
         WHERE id = $1
         RETURNING *`,
        [
          customerId,
          data.fullName !== undefined ? data.fullName.trim() : null,
          phoneValue,
          data.email !== undefined ? (data.email.trim() || null) : null,
          data.loyaltyPoints !== undefined ? data.loyaltyPoints : null,
        ]
      );
      return resDb.rows[0] || null;
    });
    if (!updated) {
      res.status(404).json({ success: false, error: 'Client introuvable' });
      return;
    }
    if ('phoneError' in updated && updated.phoneError) {
      const e = updated.phoneError;
      res.status(e.status).json(phoneErrorBody(e.error, e.status === 409 ? 'CUSTOMER_PHONE_TAKEN' : 'INVALID_PHONE'));
      return;
    }
    res.json({ success: true, message: 'Fiche client mise à jour', data: updated });
  } catch (error) {
    next(error);
  }
});

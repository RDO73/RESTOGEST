import { Router } from 'express';
import { z } from 'zod';
import { guard } from '../../auth/guard.js';
import { isActorOwner, ownerCompaniesInCurrentOrg } from '../../auth/org-scope.js';
import { redactAuditValue } from '../../audit/redact.js';
import { adminPool, ensureDatabaseReady } from '../../db/pool.js';
import { requireAuth } from '../../middlewares/auth-middleware.js';
import { buildXlsxFromRows } from '../catalog/spreadsheet-import.js';

/**
 * Étape 3 (§ 3.3, E4) — historique des actions.
 *
 * Propriétaire : toute l'organisation (établissements dont il est propriétaire actif).
 * Gérant (staff:manage) ou audit:read : l'établissement actif, sans les actions des propriétaires,
 * sans les données financières (paiements, remboursements, dépenses, montants) ni d'abonnement.
 * L'écran « Historique d'activité de l'équipe » (/api/staff/activity) reste inchangé.
 */
export const auditRouter = Router();
auditRouter.use(requireAuth);

const PAGE_SIZE = 50;
const EXPORT_MAX = 5000;

/** Groupes d'actions proposés comme filtre (prédicats sur action / table_name). */
export const AUDIT_GROUPS: Record<string, { label: string; sql: string; financial?: boolean }> = {
  ventes: { label: 'Ventes', sql: `(al.table_name = 'sales' AND al.action IN ('INSERT','UPDATE','DELETE')) OR al.table_name = 'payments'` },
  annulations: {
    label: 'Annulations et remboursements',
    sql: `al.action IN ('sale.cancelled','sale.refunded','DELETE_PENDING_PAYMENT') OR al.table_name = 'refunds'`,
  },
  remises: { label: 'Remises', sql: `al.action IN ('sale.discount_over_cap')` },
  caisse: { label: 'Caisse', sql: `al.action IN ('cash.opened','cash.closed','cash.expense_refused','cash.refund_refused') OR al.table_name IN ('expenses','cash_sessions')` },
  prix: { label: 'Prix', sql: `al.action IN ('product.price_changed')` },
  catalogue: { label: 'Catalogue et recettes', sql: `al.action LIKE 'catalog.%' OR al.action = 'product.price_changed'` },
  stocks: { label: 'Stocks et achats', sql: `al.table_name IN ('purchases','purchase_payments','stock_movements','inventory') OR al.action = 'settings.stock_rule_changed'` },
  equipe: {
    label: 'Équipe et droits',
    sql: `al.action LIKE 'account.%' OR al.action LIKE 'role.%' OR al.action LIKE 'access.%' OR al.action LIKE 'STAFF\\_%'
          OR al.action = 'sessions.revoked_all' OR al.table_name IN ('company_users','roles','company_user_roles')`,
  },
  connexions: {
    label: 'Connexions et PIN',
    sql: `al.action LIKE 'AUTH\\_%' OR al.action LIKE 'TERMS\\_%' OR al.action IN ('session.switched','auth.password_changed','auth.all_devices_logged_out')`,
  },
  abonnement: {
    label: 'Abonnement',
    sql: `al.action LIKE 'SAAS\\_%' OR al.action LIKE 'SUPER\\_ADMIN\\_%' OR al.action LIKE 'subscription.%' OR al.action = 'company.country_changed' OR al.table_name LIKE 'subscription%'`,
    financial: true,
  },
};

/** Lignes techniques génériques doublées par une action nommée : masquées par défaut. */
const TECHNICAL_SQL = `(al.action IN ('INSERT','UPDATE','DELETE') AND al.table_name IN ('company_users','roles'))`;
/** Données financières exclues pour le gérant (E4). */
const FINANCIAL_TABLES_SQL = `al.table_name IN ('payments','refunds','expenses')`;

/** Détail d'une ligne : liste blanche de champs non sensibles. */
const DETAIL_KEY = /^(note|dish|ingredients|steps|output_?quantity|product_?type|inventory_?tracking|unit|min_?stock_?alert|description|reference|invoice_?number|status|state|reason|[a-z_]*reason|cancel[a-z_]*|role|roles|role_?name|role_?code|permissions|permission_?overrides|overrides|grant|deny|limits|max_?discount_?pct|is_?active|is_?primary|scope|count|self|establishments|was_?temporary|name|full_?name|payment_?method|method|quantity|[a-z_]*price[a-z_]*|[a-z_]*amount[a-z_]*|[a-z_]*total[a-z_]*|discount[a-z_]*|cap[a-z_]*|currency|country|category|stock_?rule|source|availability|available_?quantity)$/i;
const FINANCIAL_KEY = /(price|amount|total|cost|paid|change_?due|balance|discount_?value)/i;

export function whitelistAuditDetail(value: unknown, opts: { financial: boolean }): Record<string, unknown> | null {
  const clean = redactAuditValue(value);
  if (!clean || typeof clean !== 'object' || Array.isArray(clean)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(clean as Record<string, unknown>)) {
    if (!DETAIL_KEY.test(k)) continue;
    if (!opts.financial && FINANCIAL_KEY.test(k)) continue;
    if (v !== null && typeof v === 'object') {
      const s = JSON.stringify(v);
      if (s.length > 600) continue;
    }
    out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

const NOISE_KEYS = /^(updated_at|created_at|last_[a-z_]*_at|version)$/i;

/** Vrai si l'avant et l'après d'une modification sont identiques (hors dates techniques). */
export function isNoopUpdate(oldV: unknown, newV: unknown): boolean {
  if (!oldV || !newV || typeof oldV !== 'object' || typeof newV !== 'object') return false;
  const o = oldV as Record<string, unknown>;
  const n = newV as Record<string, unknown>;
  const keys = new Set([...Object.keys(o), ...Object.keys(n)].filter((k) => !NOISE_KEYS.test(k)));
  for (const k of keys) {
    if (JSON.stringify(o[k] ?? null) !== JSON.stringify(n[k] ?? null)) return false;
  }
  return true;
}

/** Pour une modification, seuls les champs qui changent sont montrés (avant / après). */
export function changedDetail(r: { action: string; old_values: unknown; new_values: unknown }, financial: boolean) {
  const before = whitelistAuditDetail(r.old_values, { financial });
  const after = whitelistAuditDetail(r.new_values, { financial });
  if (r.action !== 'UPDATE' || !before || !after) return { before, after };
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null)) {
      if (k in before) b[k] = before[k];
      if (k in after) a[k] = after[k];
    }
  }
  return { before: Object.keys(b).length ? b : null, after: Object.keys(a).length ? a : null };
}

/** Référence métier d'une ligne : numéro de commande ou de ticket, sinon nom ; jamais un identifiant technique. */
export function readableRecordRef(r: { record_id?: unknown; old_values?: any; new_values?: any }): string | null {
  for (const v of [r.new_values, r.old_values]) {
    if (!v || typeof v !== 'object') continue;
    for (const k of ['reference', 'invoice_number', 'receipt_number', 'order_number']) {
      if (typeof v[k] === 'string' && v[k].trim()) return v[k].trim().slice(0, 60);
    }
  }
  // Catalogue : le nom du produit, de la catégorie ou du plat ; jamais un identifiant technique.
  for (const v of [r.new_values, r.old_values]) {
    if (!v || typeof v !== 'object') continue;
    for (const k of ['dish', 'name']) {
      if (typeof v[k] === 'string' && v[k].trim()) return v[k].trim().slice(0, 60);
    }
  }
  return null;
}

const ACTION_LABELS: Record<string, string> = {
  INSERT: 'Création',
  UPDATE: 'Modification',
  DELETE: 'Suppression',
  DELETE_PENDING_PAYMENT: 'Retrait paiement en attente',
  STAFF_MEMBER_CREATED: 'Création employé',
  STAFF_MEMBER_UPDATED: 'Modification profil / permissions',
  STAFF_MEMBER_ACTIVATED: 'Réactivation employé',
  STAFF_MEMBER_SUSPENDED: 'Suspension employé',
  STAFF_MEMBER_REMOVED: 'Retrait employé',
  STAFF_MEMBER_REATTACHED: 'Employé rattaché à nouveau',
  STAFF_PIN_UPDATED: 'Code PIN configuré',
  STAFF_PIN_REMOVED: 'Code PIN désactivé',
  AUTH_LOGIN_SUCCESS: 'Connexion réussie',
  AUTH_LOGIN_FAILED: 'Échec connexion',
  AUTH_PIN_SWITCH_SUCCESS: 'Changement rapide par PIN',
  AUTH_PIN_SWITCH_FAILED: 'Échec code PIN',
  AUTH_PIN_SWITCH_REFUSED: 'Changement par PIN refusé',
  TERMS_ACCEPTED_ON_REGISTER: 'Acceptation CGU/CGV à l’inscription',
  TERMS_REACCEPTED: 'Ré-acceptation CGU/CGV',
  'account.created': 'Compte ajouté à l’établissement',
  'account.removed': 'Compte retiré de l’établissement',
  'account.suspended': 'Compte suspendu',
  'account.reactivated': 'Compte réactivé',
  'access.overrides_changed': 'Droits individuels modifiés',
  'access.limits_changed': 'Plafond de remise modifié',
  'role.assigned': 'Poste attribué',
  'role.removed': 'Poste retiré',
  'role.permissions_changed': 'Droits d’un poste modifiés',
  'sale.cancelled': 'Vente annulée',
  'sale.refunded': 'Vente remboursée',
  'sale.discount_over_cap': 'Remise au-delà du plafond',
  'cash.opened': 'Caisse ouverte',
  'cash.closed': 'Caisse clôturée',
  'cash.expense_refused': 'Dépense refusée : pas assez d’espèces',
  'cash.refund_refused': 'Remboursement refusé : pas assez d’espèces',
  'purchase.payment_recorded': 'Paiement d’un achat',
  'purchase.payment_refused': 'Paiement d’achat refusé : pas assez d’espèces',
  'settings.stock_rule_changed': 'Réglage « stock insuffisant » modifié',
  'company.country_changed': 'Pays et devise modifiés',
  SUPER_ADMIN_COUNTRY_UNLOCKED: 'Changement de pays autorisé (support)',
  'product.price_changed': 'Prix modifié',
  'session.switched': 'Changement d’établissement',
  'auth.password_changed': 'Mot de passe changé',
  'auth.all_devices_logged_out': 'Tous les appareils déconnectés',
  'sessions.revoked_all': 'Déconnexion de toutes les sessions',
  'catalog.category_created': 'Catégorie créée',
  'catalog.category_updated': 'Catégorie modifiée',
  'catalog.categories_reordered': 'Ordre des catégories modifié',
  'catalog.category_deleted': 'Catégorie supprimée',
  'catalog.product_created': 'Produit créé',
  'catalog.product_updated': 'Produit modifié',
  'catalog.product_archived': 'Produit archivé',
  'catalog.product_restored': 'Produit restauré',
  'catalog.product_availability': 'Disponibilité modifiée',
  'catalog.cost_corrected': 'PMP corrigé',
  'catalog.product_deleted': 'Produit supprimé',
  'catalog.products_imported': 'Produits importés',
  'demo.cash_auto_closed': 'Clôture automatique de la démo',
  'catalog.recipe_created': 'Recette créée',
  'catalog.recipe_updated': 'Recette modifiée',
  'catalog.recipe_archived': 'Recette désactivée',
  'catalog.recipe_deleted': 'Recette supprimée',
};
const MODULE_LABELS: Record<string, string> = {
  sales: 'Ventes',
  payments: 'Paiements',
  refunds: 'Remboursements',
  expenses: 'Dépenses',
  purchases: 'Achats',
  company_users: 'Équipe',
  company_user_roles: 'Équipe',
  roles: 'Postes',
  cash_sessions: 'Caisse',
  products: 'Catalogue',
  categories: 'Catalogue',
  recipes: 'Recettes',
  product_option_values: 'Catalogue',
  user_credentials: 'Compte',
  user_sessions: 'Sessions',
  user_terms_acceptances: 'Conditions d’utilisation',
  subscriptions: 'Abonnement',
  purchase_payments: 'Achats',
  purchase_items: 'Achats',
  stock_movements: 'Stock',
  inventory: 'Stock',
  companies: 'Établissement',
  dining_tables: 'Plan de salle',
  qr_orders: 'Commandes QR',
  sale_items: 'Ventes',
  users: 'Compte',
};
/** Libellé français d'une action inconnue de la liste : jamais le code technique. */
function actionFallback(action: string): string {
  const a = String(action || '').toLowerCase();
  if (/(created|added|insert)$/.test(a)) return 'Création';
  if (/(updated|changed|update)$/.test(a)) return 'Modification';
  if (/(deleted|removed|delete)$/.test(a)) return 'Suppression';
  return 'Autre action';
}
// « admin » désigne une écriture faite par le serveur de l'application (connexion d'administration de la base),
// pas le support : pour la personne qui lit, c'est l'application. Les actions du support sont nommées SUPER_ADMIN_*.
const SOURCE_LABELS: Record<string, string> = { app: 'Application', admin: 'Application', trigger: 'Automatique', system: 'Automatique' };

export function actionLabel(action: string): string {
  return ACTION_LABELS[action] || actionFallback(action);
}

const querySchema = z.object({
  userId: z.string().uuid().optional(),
  group: z.enum(Object.keys(AUDIT_GROUPS) as [string, ...string[]]).optional(),
  companyId: z.string().uuid().optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  cursor: z.string().max(200).optional(),
  technical: z.enum(['0', '1']).optional(),
  format: z.enum(['json', 'csv', 'xlsx']).optional(),
});

function decodeCursor(raw: string | undefined): { at: string; id: string } | null {
  if (!raw) return null;
  try {
    const [at, id] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
    if (!at || !z.string().uuid().safeParse(id).success || Number.isNaN(Date.parse(at))) return null;
    return { at, id };
  } catch {
    return null;
  }
}
const encodeCursor = (at: string, id: string) => Buffer.from(`${at}|${id}`, 'utf8').toString('base64url');

function badFilter(res: any, field: string, message: string) {
  res.status(400).json({ success: false, error: { code: 'INVALID_AUDIT_FILTER', message }, fields: [{ field, message }] });
}

auditRouter.get(
  '/',
  guard.perm(['audit:read', 'staff:manage'], { readOnly: 'not-applicable' }),
  async (req, res, next) => {
    try {
      await ensureDatabaseReady();
      const parsed = querySchema.safeParse(req.query);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        badFilter(res, String(issue?.path?.[0] || 'filtre'), 'Filtre invalide.');
        return;
      }
      const q = parsed.data;
      const owner = isActorOwner(req);
      const currentCompanyId = req.auth!.companyId;

      // Portée (E3, E4)
      let scope: Array<{ id: string; name: string }>;
      if (owner) {
        scope = await ownerCompaniesInCurrentOrg(req.auth!.userId, currentCompanyId);
        if (!scope.some((c) => c.id === currentCompanyId)) {
          const cur = await adminPool.query(`SELECT id, name FROM public.companies WHERE id = $1`, [currentCompanyId]);
          scope = [...cur.rows, ...scope];
        }
      } else {
        const cur = await adminPool.query(`SELECT id, name FROM public.companies WHERE id = $1`, [currentCompanyId]);
        scope = cur.rows;
      }
      let companyIds = scope.map((c) => c.id);
      if (q.companyId) {
        if (!companyIds.includes(q.companyId)) {
          res.status(403).json({
            success: false,
            error: { code: 'ESTABLISHMENT_ACCESS_DENIED', message: 'Cet établissement ne fait pas partie de votre périmètre.' },
          });
          return;
        }
        companyIds = [q.companyId];
      }
      if (q.group === 'abonnement' && !owner) {
        res.status(403).json({
          success: false,
          error: { code: 'OWNER_PERMISSION_REQUIRED', message: 'L’historique de l’abonnement est réservé au propriétaire.' },
        });
        return;
      }

      const params: any[] = [companyIds];
      const where: string[] = ['al.company_id = ANY($1::UUID[])'];
      if (q.userId) {
        params.push(q.userId);
        where.push(`al.user_id = $${params.length}`);
      }
      if (q.group) where.push(`(${AUDIT_GROUPS[q.group].sql})`);
      if (q.technical !== '1') where.push(`NOT ${TECHNICAL_SQL}`);
      if (q.from) {
        params.push(q.from);
        where.push(`al.created_at >= $${params.length}::DATE`);
      }
      if (q.to) {
        params.push(q.to);
        where.push(`al.created_at < ($${params.length}::DATE + 1)`);
      }
      if (!owner) {
        // E4 : ni actions des propriétaires, ni données financières, ni abonnement.
        where.push(`NOT EXISTS (
          SELECT 1 FROM public.companies c2
          JOIN public.organization_members om ON om.organization_id = c2.organization_id
          WHERE c2.id = al.company_id AND om.user_id = al.user_id AND om.org_role IN ('owner','co_owner'))`);
        where.push(`NOT (${FINANCIAL_TABLES_SQL})`);
        where.push(`NOT (${AUDIT_GROUPS.abonnement.sql})`);
      }
      const format = q.format || 'json';
      const cursor = decodeCursor(q.cursor);
      if (q.cursor && !cursor) {
        badFilter(res, 'cursor', 'Pagination invalide : rechargez la liste.');
        return;
      }
      if (cursor) {
        params.push(cursor.at, cursor.id);
        where.push(`(al.created_at, al.id) < ($${params.length - 1}::TIMESTAMPTZ, $${params.length}::UUID)`);
      }
      const limit = format === 'json' ? PAGE_SIZE : EXPORT_MAX;
      params.push(limit + 1);

      const result = await adminPool.query(
        `SELECT al.id, al.created_at, al.created_at::TEXT AS created_at_raw, al.company_id, c.name AS company_name,
                al.action, al.table_name, al.record_id, al.source, al.old_values, al.new_values,
                u.id AS actor_id, u.full_name AS actor_name
         FROM public.audit_logs al
         JOIN public.companies c ON c.id = al.company_id
         LEFT JOIN public.users u ON u.id = al.user_id
         WHERE ${where.join(' AND ')}
         ORDER BY al.created_at DESC, al.id DESC
         LIMIT $${params.length}`,
        params
      );
      const rows = result.rows.slice(0, limit);
      const last = rows[rows.length - 1];
      const nextCursor = result.rows.length > limit && last ? encodeCursor(last.created_at_raw, last.id) : null;

      const items = rows
        // Lot B : une « Modification » sans aucun changement réel (seule la date de mise à jour bouge) n'est pas affichée.
        // Le mode technique (technical=1) garde toutes les lignes brutes.
        .filter((r: any) => q.technical === '1' || !(r.action === 'UPDATE' && isNoopUpdate(r.old_values, r.new_values)))
        .map((r: any) => ({
        id: r.id,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
        companyId: r.company_id,
        companyName: r.company_name,
        actorId: r.actor_id || null,
        actorName: r.actor_name || null,
        action: r.action,
        actionLabel: actionLabel(r.action),
        module: r.table_name || null,
        moduleLabel: r.table_name ? MODULE_LABELS[r.table_name] || 'Autre' : null,
        // Lot B : référence lisible (commande ACH-…, ticket FAC-…) ou nom, au lieu d'un identifiant tronqué.
        recordRef: readableRecordRef(r),
        source: r.source || null,
        ...changedDetail(r, owner),
      }));

      if (format === 'json') {
        res.json({
          success: true,
          data: items,
          nextCursor,
          scope: {
            organizationWide: owner,
            establishments: scope,
            groups: Object.entries(AUDIT_GROUPS)
              .filter(([key]) => owner || key !== 'abonnement')
              .map(([key, g]) => ({ key, label: g.label })),
          },
        });
        return;
      }

      // Export : mêmes filtres ; ni e-mail, ni valeurs brutes.
      const header = ['Date (UTC)', 'Établissement', 'Auteur', 'Action', 'Module', 'Référence', 'Source'];
      const lines: Array<Array<string>> = [header];
      for (const it of items) {
        const author = it.actorName || (it.source === 'app' && it.action === 'INSERT' ? 'Inscription' : 'Système');
        lines.push([
          String(it.createdAt).replace('T', ' ').slice(0, 19),
          it.companyName || '',
          author,
          it.actionLabel,
          it.moduleLabel || '',
          it.recordRef || '',
          SOURCE_LABELS[it.source || ''] || 'Application',
        ]);
      }
      if (nextCursor) res.setHeader('X-Audit-Next-Cursor', nextCursor);
      const stamp = new Date().toISOString().slice(0, 10);
      if (format === 'csv') {
        const esc = (v: string) => {
          // Neutralise les formules (= + - @) à l'ouverture dans un tableur.
          const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
          return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const csv = '﻿' + lines.map((l) => l.map(esc).join(';')).join('\r\n') + '\r\n';
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="historique-${stamp}.csv"`);
        res.send(csv);
        return;
      }
      const buf = buildXlsxFromRows(lines);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="historique-${stamp}.xlsx"`);
      res.send(buf);
    } catch (error) {
      next(error);
    }
  }
);

import {
  ALL_PERMISSION_KEYS,
  DEFAULT_MAX_DISCOUNT_PCT,
  sanitizePermissions,
  type PermissionKey,
  type PermissionsMap,
} from './permissions.js';

/**
 * Chantier « espaces & rôles », étape 2 — calcul central des droits d'une affectation
 * (personne × établissement). Voir docs/chantier-espaces/ETAPE-2-PLAN.md § 2.5 et § 5.1.
 *
 * Droits effectifs = union des permissions des postes
 *                    + droits accordés individuellement (grant)
 *                    − droits retirés individuellement (deny, marqués `false`).
 * Un retrait est marqué `false` : expandImpliedPermissions() ne réintroduit jamais une permission
 * explicitement à false, si bien qu'un retrait reste effectif même si une autre permission l'impliquait.
 * Sans droit individuel (cas de toutes les affectations reprises), le résultat est exactement
 * sanitizePermissions(permissions du poste), comme avant l'étape 2.
 */

export interface PermissionOverrides {
  grant: PermissionKey[];
  deny: PermissionKey[];
}

export interface AccessLimits {
  maxDiscountPct?: number;
}

export function normalizeOverrides(raw: unknown): PermissionOverrides {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const pick = (value: unknown): PermissionKey[] =>
    Array.isArray(value)
      ? [...new Set(value.filter((k): k is PermissionKey => typeof k === 'string' && ALL_PERMISSION_KEYS.has(k as PermissionKey)))]
      : [];
  return { grant: pick(src.grant), deny: pick(src.deny) };
}

export function computeEffectivePermissions(rolesPermissions: unknown, overridesRaw?: unknown): PermissionsMap {
  const base = sanitizePermissions(rolesPermissions as Record<string, any> | null | undefined);
  // Un propriétaire (all) n'a jamais de droits individuels : ni ajout ni retrait.
  if (base.all === true) return { all: true };
  const overrides = normalizeOverrides(overridesRaw);
  if (overrides.grant.length === 0 && overrides.deny.length === 0) return base;
  const effective: PermissionsMap = { ...base };
  for (const key of overrides.grant) effective[key] = true;
  for (const key of overrides.deny) effective[key] = false;
  return effective;
}

export function resolveMaxDiscountPct(limitsRaw: unknown): number {
  const src = limitsRaw && typeof limitsRaw === 'object' ? (limitsRaw as Record<string, unknown>) : {};
  const value = src.max_discount_pct;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100) return value;
  return DEFAULT_MAX_DISCOUNT_PCT;
}

/** Union des postes telle que renvoyée par public.app_union_role_permissions(), avec repli sur le poste principal. */
export function pickRolesPermissions(row: { union_permissions?: unknown; role_permissions?: unknown }): unknown {
  return row.union_permissions && typeof row.union_permissions === 'object'
    ? row.union_permissions
    : row.role_permissions;
}

/** Droits effectifs d'une ligne SQL qui expose union_permissions / role_permissions / permission_overrides. */
export function effectivePermissionsFromRow(row: {
  union_permissions?: unknown;
  role_permissions?: unknown;
  permission_overrides?: unknown;
}): PermissionsMap {
  return computeEffectivePermissions(pickRolesPermissions(row), row.permission_overrides);
}

/**
 * Colonnes SQL à ajouter à une requête qui joint `company_users` (alias cu) :
 * union des postes, droits individuels, limites et suspension.
 */
export const ACCESS_COLUMNS_SQL = `
  public.app_union_role_permissions(cu.company_id, cu.user_id) AS union_permissions,
  cu.permission_overrides,
  cu.limits,
  cu.suspended_at`;

export type OverridesValidation =
  | { ok: true; value: PermissionOverrides }
  | { ok: false; message: string; field: string };

/**
 * Validation stricte des droits individuels reçus par l'API (point 2 de la phase B) :
 * « all » interdit, permission inconnue refusée, une même permission ne peut être à la fois
 * accordée et retirée.
 */
export function validateOverridesInput(input: { grant?: unknown; deny?: unknown }): OverridesValidation {
  const result: PermissionOverrides = { grant: [], deny: [] };
  for (const field of ['grant', 'deny'] as const) {
    const list = input[field];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) return { ok: false, field, message: `« ${field} » doit être une liste de permissions.` };
    for (const key of list) {
      if (key === 'all') {
        return { ok: false, field, message: 'L’accès complet (« all ») ne peut jamais être accordé ni retiré individuellement.' };
      }
      if (typeof key !== 'string' || !ALL_PERMISSION_KEYS.has(key as PermissionKey)) {
        return { ok: false, field, message: `Permission inconnue : ${String(key)}.` };
      }
      if (!result[field].includes(key as PermissionKey)) result[field].push(key as PermissionKey);
    }
  }
  const both = result.grant.filter((k) => result.deny.includes(k));
  if (both.length > 0) {
    return { ok: false, field: 'deny', message: `Une permission ne peut pas être à la fois accordée et retirée : ${both.join(', ')}.` };
  }
  return { ok: true, value: result };
}

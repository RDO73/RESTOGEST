import { expandImpliedPermissions, hasPermission, inferRoleSpace, type PermissionKey, type PermissionsMap } from './permissions.js';

/**
 * Étape 3, partie A — les trois espaces (docs/chantier-espaces/ETAPE-3A-PLAN.md § 2).
 *
 * Le serveur calcule, pour l'affectation de la session :
 *  - l'espace (propriétaire, gérant, employé) à partir des droits EFFECTIFS ;
 *  - la liste des écrans autorisés (`nav`) et la page d'accueil (`homeRoute`) ;
 * puis les renvoie par /api/auth/me. L'interface n'affiche que ces écrans ; chaque écran reste
 * protégé côté serveur par les règles guard() de ses routes.
 */

export type Space = 'owner' | 'manager' | 'staff';

export interface AppRoute {
  route: string;
  /** Au moins une de ces permissions (vide = tout utilisateur connecté). */
  anyOf: PermissionKey[];
  /** Réservé au propriétaire (accès complet). */
  ownerOnly?: boolean;
}

/** Écrans de l'application, dans l'ordre du menu. Miroir de ROUTE_PERMISSIONS de l'interface. */
export const APP_ROUTES: AppRoute[] = [
  { route: 'overview', anyOf: [], ownerOnly: true },
  { route: 'dashboard', anyOf: ['dashboard:read', 'reports:read'] },
  { route: 'finance', anyOf: ['finance:read'] },
  { route: 'pos', anyOf: ['pos:read', 'pos:write', 'pos:pay'] },
  { route: 'tables', anyOf: ['tables:read', 'tables:write'] },
  { route: 'qr-orders', anyOf: ['qr_orders:read', 'qr_orders:write'] },
  { route: 'cash', anyOf: ['cash:read', 'cash:write', 'expenses:read', 'expenses:write', 'reports:read'] },
  { route: 'catalog', anyOf: ['catalog:read', 'catalog:write', 'recipes:read', 'recipes:write'] },
  { route: 'inventory', anyOf: ['inventory:read', 'inventory:write'] },
  { route: 'purchases', anyOf: ['purchases:read', 'purchases:write'] },
  { route: 'customers', anyOf: ['customers:read', 'customers:write'] },
  { route: 'staff', anyOf: ['staff:manage'] },
  { route: 'audit', anyOf: ['audit:read', 'staff:manage'] },
  { route: 'subscription', anyOf: ['settings:manage', 'subscription:manage'] },
  { route: 'account', anyOf: [] },
];

/** Page d'accueil par poste principal (employés). */
const HOME_BY_ROLE_CODE: Record<string, string> = {
  cashier: 'pos',
  waiter: 'tables',
  kitchen: 'qr-orders',
  stock_manager: 'inventory',
  floor_manager: 'tables',
  accountant: 'cash',
  manager: 'dashboard',
};

export function resolveSpace(effective: PermissionsMap | null | undefined): Space {
  if (!effective) return 'staff';
  if (effective.all === true) return 'owner';
  return inferRoleSpace(expandImpliedPermissions(effective));
}

export function canOpenRoute(route: string, effective: PermissionsMap | null | undefined): boolean {
  const def = APP_ROUTES.find((r) => r.route === route);
  if (!def) return false;
  if (effective?.all === true) return true;
  if (def.ownerOnly) return false;
  if (def.anyOf.length === 0) return true;
  return hasPermission(effective, def.anyOf);
}

export function navFor(effective: PermissionsMap | null | undefined): string[] {
  return APP_ROUTES.filter((r) => canOpenRoute(r.route, effective)).map((r) => r.route);
}

export function homeRouteFor(
  space: Space,
  primaryRoleCode: string | null | undefined,
  effective: PermissionsMap | null | undefined
): string {
  const nav = navFor(effective);
  const pick = (route: string | undefined) => (route && nav.includes(route) ? route : null);
  if (space === 'owner') return pick('overview') || pick('dashboard') || nav[0] || 'account';
  if (space === 'manager') return pick('dashboard') || pick(HOME_BY_ROLE_CODE[String(primaryRoleCode || '')]) || nav[0] || 'account';
  return pick(HOME_BY_ROLE_CODE[String(primaryRoleCode || '')]) || nav.find((r) => r !== 'account') || 'account';
}

export const SPACE_LABELS: Record<Space, string> = {
  owner: 'Propriétaire',
  manager: 'Gérant',
  staff: 'Employé',
};

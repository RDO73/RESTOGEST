export type PermissionKey =
  | 'dashboard:read'
  | 'reports:read'
  | 'tables:read'
  | 'tables:write'
  | 'qr_orders:read'
  | 'qr_orders:write'
  | 'pos:read'
  | 'pos:write'
  | 'pos:pay'
  | 'catalog:read'
  | 'catalog:write'
  | 'catalog:delete'
  | 'recipes:read'
  | 'recipes:write'
  | 'inventory:read'
  | 'inventory:write'
  | 'purchases:read'
  | 'purchases:write'
  | 'cash:read'
  | 'cash:write'
  | 'expenses:read'
  | 'expenses:write'
  | 'customers:read'
  | 'customers:write'
  | 'staff:manage'
  | 'settings:manage'
  | 'subscription:manage'
  | 'sales:cancel'
  | 'sales:refund'
  | 'sales:discount_override'
  | 'catalog:cost'
  | 'finance:read'
  | 'audit:read';

export type PermissionsMap = {
  all?: boolean;
} & Partial<Record<PermissionKey, boolean>>;

export interface PermissionDefinition {
  key: PermissionKey;
  label: string;
  group: string;
}

export const ALL_PERMISSIONS: PermissionDefinition[] = [
  { key: 'dashboard:read', label: 'Consulter le tableau de bord', group: '1. Tableau de bord' },
  { key: 'reports:read', label: 'Consulter les rapports & statistiques', group: '2. Rapports & statistiques' },
  { key: 'finance:read', label: 'Consulter les marges, bénéfices et données financières sensibles', group: '2. Rapports & statistiques' },
  { key: 'catalog:read', label: 'Consulter produits & catégories', group: '3. Produits & catégories' },
  { key: 'catalog:write', label: 'Créer et modifier produits & catégories', group: '3. Produits & catégories' },
  { key: 'catalog:delete', label: 'Supprimer ou archiver des produits / catégories', group: '3. Produits & catégories' },
  { key: 'catalog:cost', label: 'Voir les prix de revient, le PMP et la valorisation des stocks', group: '3. Produits & catégories' },
  { key: 'recipes:read', label: 'Consulter les fiches recettes', group: '4. Recettes' },
  { key: 'recipes:write', label: 'Créer, modifier et supprimer des recettes', group: '4. Recettes' },
  { key: 'inventory:read', label: 'Consulter stocks, alertes & mouvements', group: '5. Stocks' },
  { key: 'inventory:write', label: 'Enregistrer entrées, pertes & ajustements stock', group: '5. Stocks' },
  { key: 'purchases:read', label: 'Consulter fournisseurs & bons d’achat', group: '6. Fournisseurs & achats' },
  { key: 'purchases:write', label: 'Créer, modifier & réceptionner achats / fournisseurs', group: '6. Fournisseurs & achats' },
  { key: 'pos:read', label: 'Consulter la caisse POS & l’historique des ventes', group: '7. Ventes (POS)' },
  { key: 'pos:write', label: 'Créer et modifier des paniers / tickets', group: '7. Ventes (POS)' },
  { key: 'pos:pay', label: 'Encaisser et finaliser des ventes', group: '7. Ventes (POS)' },
  { key: 'sales:cancel', label: 'Annuler une vente non encaissée', group: '7. Ventes (POS)' },
  { key: 'sales:refund', label: 'Annuler / rembourser une vente déjà encaissée (motif obligatoire)', group: '7. Ventes (POS)' },
  { key: 'sales:discount_override', label: 'Accorder une remise au-delà du plafond (10 %) ou modifier le prix d’un article', group: '7. Ventes (POS)' },
  { key: 'qr_orders:read', label: 'Consulter les commandes QR et l’écran pour la cuisine', group: '8. Commandes & Cuisine' },
  { key: 'qr_orders:write', label: 'Traiter commandes cuisine & appels serveur', group: '8. Commandes & Cuisine' },
  { key: 'tables:read', label: 'Consulter le plan de salle & les QR Codes', group: '9. Tables & QR Codes' },
  { key: 'tables:write', label: 'Créer, modifier & configurer tables / menu QR', group: '9. Tables & QR Codes' },
  { key: 'cash:read', label: 'Consulter la trésorerie & les rapports Z', group: '10. Caisse & Rapports Z' },
  { key: 'cash:write', label: 'Ouvrir et clôturer les sessions de caisse', group: '10. Caisse & Rapports Z' },
  { key: 'expenses:read', label: 'Consulter le journal des dépenses', group: '11. Dépenses' },
  { key: 'expenses:write', label: 'Enregistrer une dépense de caisse', group: '11. Dépenses' },
  { key: 'customers:read', label: 'Consulter le fichier clients', group: '12. Clients' },
  { key: 'customers:write', label: 'Créer, modifier et gérer des clients', group: '12. Clients' },
  { key: 'staff:manage', label: 'Gérer l’équipe, les rôles, PIN et autorisations', group: '13. Équipe & employés' },
  { key: 'audit:read', label: 'Consulter l’historique des actions de l’établissement', group: '13. Équipe & employés' },
  { key: 'settings:manage', label: 'Gérer les paramètres et l’abonnement', group: '14. Paramètres établissement' },
  { key: 'subscription:manage', label: 'Gérer l’abonnement, les paiements et les factures MyRestoGest', group: '14. Paramètres établissement' },
];

export const ALL_PERMISSION_KEYS = new Set<PermissionKey>(ALL_PERMISSIONS.map((p) => p.key));

export interface RolePreset {
  code: string;
  name: string;
  description: string;
  defaultRoute: string;
  permissions: PermissionsMap;
}

export const ROLE_PRESETS: RolePreset[] = [
  {
    code: 'owner',
    name: 'Propriétaire',
    description: 'Accès complet à l’ensemble de l’établissement, aux finances, aux employés et aux paramètres.',
    defaultRoute: 'dashboard',
    permissions: { all: true },
  },
  {
    // Étape 2 — décisions du 13/12/2026 : le gérant gère l'équipe (sans attribuer de droits, règle M1),
    // voit le chiffre d'affaires mais ni les coûts ni les marges, et peut annuler / rembourser.
    code: 'manager',
    name: 'Gérant',
    description: 'Supervision du service, de la caisse et de l’équipe ; chiffre d’affaires sans coûts ni marges.',
    defaultRoute: 'dashboard',
    permissions: {
      'dashboard:read': true,
      'reports:read': true,
      'tables:read': true,
      'tables:write': true,
      'qr_orders:read': true,
      'qr_orders:write': true,
      'pos:read': true,
      'pos:write': true,
      'pos:pay': true,
      'sales:cancel': true,
      'sales:refund': true,
      'sales:discount_override': true,
      'cash:read': true,
      'cash:write': true,
      'expenses:read': true,
      'expenses:write': true,
      'catalog:read': true,
      'catalog:write': true,
      'recipes:read': true,
      'inventory:read': true,
      'inventory:write': true,
      'purchases:read': true,
      'purchases:write': true,
      'customers:read': true,
      'customers:write': true,
      'staff:manage': true,
    },
  },
  {
    code: 'cashier',
    name: 'Caissier',
    description: 'Encaissements POS, ouverture/clôture de caisse, dépenses autorisées et suivi des tickets.',
    defaultRoute: 'pos',
    permissions: {
      'pos:read': true,
      'pos:write': true,
      'pos:pay': true,
      'cash:read': true,
      'cash:write': true,
      'expenses:read': true,
      'expenses:write': true,
      'qr_orders:read': true,
      'qr_orders:write': true,
      'catalog:read': true,
      'recipes:read': true,
      'tables:read': true,
      'customers:read': true,
      'customers:write': true,
    },
  },
  {
    code: 'waiter',
    name: 'Serveur',
    description: 'Prise de commandes sur tables, consultation de la carte et suivi des appels clients.',
    defaultRoute: 'tables',
    permissions: {
      'tables:read': true,
      'qr_orders:read': true,
      'qr_orders:write': true,
      'pos:read': true,
      'pos:write': true,
      'catalog:read': true,
      'recipes:read': true,
      'customers:read': true,
    },
  },
  {
    code: 'kitchen',
    name: 'Responsable de cuisine',
    description: 'Écran pour la cuisine, préparation des commandes, consultation des recettes et niveaux de stock.',
    defaultRoute: 'qr-orders',
    permissions: {
      'qr_orders:read': true,
      'qr_orders:write': true,
      'catalog:read': true,
      'recipes:read': true,
      'inventory:read': true,
    },
  },
  {
    code: 'stock_manager',
    name: 'Gestionnaire de stock',
    description: 'Suivi des stocks, alertes, ajustements, pertes, fournisseurs, recettes et réceptions d’achats.',
    defaultRoute: 'inventory',
    permissions: {
      'inventory:read': true,
      'inventory:write': true,
      'purchases:read': true,
      'purchases:write': true,
      'catalog:read': true,
      'catalog:write': true,
      'catalog:delete': true,
      'catalog:cost': true,
      'recipes:read': true,
      'recipes:write': true,
    },
  },
  {
    code: 'accountant',
    name: 'Comptable',
    description: 'Consultation des chiffres d’affaires, rapports Z, dépenses, achats et valorisation des stocks (lecture seule).',
    defaultRoute: 'dashboard',
    permissions: {
      'dashboard:read': true,
      'reports:read': true,
      'cash:read': true,
      'expenses:read': true,
      'pos:read': true,
      'purchases:read': true,
      'inventory:read': true,
      'customers:read': true,
      'catalog:cost': true,
      'finance:read': true,
    },
  },
  {
    code: 'floor_manager',
    name: 'Responsable de salle',
    description: 'Supervision des tables, commandes, service en salle, clients et encaissements.',
    defaultRoute: 'tables',
    permissions: {
      'dashboard:read': true,
      'reports:read': true,
      'tables:read': true,
      'tables:write': true,
      'qr_orders:read': true,
      'qr_orders:write': true,
      'pos:read': true,
      'pos:write': true,
      'pos:pay': true,
      'catalog:read': true,
      'recipes:read': true,
      'customers:read': true,
      'customers:write': true,
    },
  },
];

export function getRolePreset(code: string): RolePreset | undefined {
  const norm = String(code || '').trim().toLowerCase();
  return ROLE_PRESETS.find((p) => p.code === norm);
}

export function sanitizePermissions(input: Record<string, any> | null | undefined): PermissionsMap {
  if (!input || typeof input !== 'object') return {};
  if (input.all === true) return { all: true };
  const clean: PermissionsMap = {};
  for (const key of ALL_PERMISSION_KEYS) {
    if (input[key] === true) {
      clean[key] = true;
    }
  }
  return clean;
}

/**
 * Rétrocompatibilité des rôles enregistrés avant l'introduction des domaines
 * « Recettes » et « Dépenses » : une permission historique inclut implicitement
 * les nouvelles permissions qu'elle couvrait auparavant. Appliqué à la vérification
 * (les rôles stockés en base ne sont pas modifiés). `catalog:delete` reste distinct.
 */
export const IMPLIED_PERMISSIONS: Partial<Record<PermissionKey, PermissionKey[]>> = {
  'cash:read': ['expenses:read'],
  'cash:write': ['expenses:read', 'expenses:write', 'sales:cancel'],
  'catalog:read': ['recipes:read'],
  'catalog:write': ['recipes:read', 'recipes:write'],
  // Lot 1 / étape 1 : subdivisions des permissions historiques (comportement conservé)
  'settings:manage': ['subscription:manage'],
  'pos:pay': ['sales:cancel'],
};

/**
 * Décisions du 13/12/2026 (docs/chantier-espaces/AUDIT-ET-PLAN.md) :
 * - rembourser une vente encaissée (`sales:refund`), voir les coûts (`catalog:cost`) et les
 *   finances (`finance:read`) ne sont JAMAIS implicites : propriétaire ou attribution explicite ;
 * - remise plafonnée à DEFAULT_MAX_DISCOUNT_PCT % sans `sales:discount_override`.
 */
export const DEFAULT_MAX_DISCOUNT_PCT = 10;

/** Permissions de niveau « gérant » : un compte qui en détient une est protégé comme le propriétaire. */
export const PRIVILEGED_PERMISSION_KEYS: PermissionKey[] = ['staff:manage', 'settings:manage', 'subscription:manage'];

/** Compte propriétaire (all) ou de niveau gérant (gestion d'équipe, paramètres, abonnement). */
export function isPrivilegedPermissions(permissions: PermissionsMap | null | undefined): boolean {
  if (!permissions || typeof permissions !== 'object') return false;
  if (permissions.all === true) return true;
  const effective = expandImpliedPermissions(permissions);
  return PRIVILEGED_PERMISSION_KEYS.some((key) => effective[key] === true);
}

export function expandImpliedPermissions(permissions: PermissionsMap | null | undefined): PermissionsMap {
  if (!permissions || typeof permissions !== 'object') return {};
  if (permissions.all === true) return { all: true };
  const expanded: PermissionsMap = { ...permissions };
  for (const [source, implied] of Object.entries(IMPLIED_PERMISSIONS)) {
    if (permissions[source as PermissionKey] === true) {
      // Étape 2 : une permission retirée individuellement (false) n'est jamais réintroduite.
      for (const key of implied || []) if (permissions[key] !== false) expanded[key] = true;
    }
  }
  return expanded;
}

export function hasPermission(
  permissions: PermissionsMap | null | undefined,
  required: PermissionKey | PermissionKey[],
  role?: string
): boolean {
  // Super-Admin lot 1 (S3) : le rôle SUPER_ADMIN n'ouvre aucune permission des restaurants.
  if (String(role || '').toUpperCase() === 'SUPER_ADMIN') return false;
  if (!permissions || typeof permissions !== 'object') return false;
  if (permissions.all === true) return true;
  const effective = expandImpliedPermissions(permissions);
  const list = Array.isArray(required) ? required : [required];
  return list.some((perm) => effective[perm] === true);
}

export function inferRoleCode(roleName?: string | null, permissions?: PermissionsMap | null): string {
  if (permissions?.all === true) return 'owner';
  const low = String(roleName || '').trim().toLowerCase();
  if (low.includes('personnalis')) return 'custom';
  if (low.includes('propri') || low.includes('directeur') || low.includes('pdg') || low === 'owner') return 'owner';
  if (low.includes('caiss')) return 'cashier';
  if (low.includes('serveur') || low.includes('waiter')) return 'waiter';
  if (low.includes('cuisin') || low.includes('chef') || low.includes('kitchen')) return 'kitchen';
  if (low.includes('stock') || low.includes('magasin')) return 'stock_manager';
  if (low.includes('comptab') || low.includes('financ')) return 'accountant';
  if (low.includes('salle') || low.includes('floor') || low.includes('responsable')) return 'floor_manager';
  return 'custom';
}

/** Espace d'un poste (miroir de public.app_infer_role_space) : propriétaire, gérant ou employé. */
export function inferRoleSpace(permissions?: PermissionsMap | null): 'owner' | 'manager' | 'staff' {
  if (!permissions || typeof permissions !== 'object') return 'staff';
  if (permissions.all === true) return 'owner';
  if (PRIVILEGED_PERMISSION_KEYS.some((key) => permissions[key] === true)) return 'manager';
  return 'staff';
}

export function getDefaultRouteForRole(roleCode: string, permissions?: PermissionsMap | null): string {
  if (permissions?.all === true) return 'dashboard';
  const routePermMap: Array<{ route: string; perms: PermissionKey[] }> = [
    { route: 'dashboard', perms: ['dashboard:read', 'reports:read'] },
    { route: 'pos', perms: ['pos:read', 'pos:write', 'pos:pay'] },
    { route: 'tables', perms: ['tables:read', 'tables:write'] },
    { route: 'qr-orders', perms: ['qr_orders:read', 'qr_orders:write'] },
    { route: 'inventory', perms: ['inventory:read', 'inventory:write'] },
    { route: 'purchases', perms: ['purchases:read', 'purchases:write'] },
    { route: 'cash', perms: ['cash:read', 'cash:write', 'expenses:read', 'expenses:write'] },
    { route: 'catalog', perms: ['catalog:read', 'catalog:write', 'recipes:read', 'recipes:write'] },
    { route: 'customers', perms: ['customers:read', 'customers:write'] },
    { route: 'staff', perms: ['staff:manage'] },
    { route: 'subscription', perms: ['settings:manage'] },
  ];

  const preset = getRolePreset(roleCode);
  if (preset) {
    const entry = routePermMap.find((r) => r.route === preset.defaultRoute);
    if (!permissions || !entry || hasPermission(permissions, entry.perms)) {
      return preset.defaultRoute;
    }
  }

  for (const entry of routePermMap) {
    if (hasPermission(permissions, entry.perms)) {
      return entry.route;
    }
  }
  return 'dashboard';
}

/** Lot 1 / étape 1 (M2) : visibilité des prix de revient, PMP et valorisations de stock. */
export function canSeeCostData(auth: { permissions?: PermissionsMap | null; role?: string } | null | undefined): boolean {
  return hasPermission(auth?.permissions, 'catalog:cost', auth?.role);
}

/** Remplace par null les champs de coût d'une ligne quand l'utilisateur n'a pas catalog:cost. */
export function maskCostFields<T extends Record<string, any>>(row: T, fields: string[]): T {
  if (!row || typeof row !== 'object') return row;
  const copy: Record<string, any> = { ...row };
  for (const f of fields) if (f in copy) copy[f] = null;
  return copy as T;
}

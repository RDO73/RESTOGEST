import type { Request } from 'express';

/**
 * Super-Admin lot 1 — réglages de l'administration (docs/chantier-espaces/SUPER-ADMIN-LOT1-PLAN.md).
 * Aucune valeur secrète ici : la clé de chiffrement TOTP est lue par ./crypto.ts.
 */
export const ADMIN_LIMITS = {
  /** Défi après le mot de passe (étape 1) : 5 min, 5 essais. */
  challengeTtlMs: 5 * 60 * 1000,
  challengeMaxAttempts: 5,
  /** Premier enrôlement obligatoire : 15 min pour scanner et confirmer. */
  enrollTtlMs: 15 * 60 * 1000,
  /** Session complète : 30 min d'inactivité, 8 h au plus. */
  idleMs: 30 * 60 * 1000,
  maxSessionMs: 8 * 60 * 60 * 1000,
  /** La dernière activité est écrite au plus une fois par minute. */
  touchEveryMs: 60 * 1000,
  /** Code valable 5 min pour les réglages (Q2). */
  settingsWindowMs: 5 * 60 * 1000,
  /** Échecs sur un compte en 15 min : alerte à 3, verrouillage de 15 min à 10 (Q3). */
  failureWindowMs: 15 * 60 * 1000,
  alertAfterFailures: 3,
  lockAfterFailures: 10,
  lockMs: 15 * 60 * 1000,
  /** Limite par adresse IP (toutes adresses e-mail confondues) sur 15 min. */
  ipMaxFailures: 30,
  /** Appareils TOTP par administrateur (Q7) et codes de secours. */
  maxFactors: 3,
  recoveryCodesCount: 10,
  minPasswordLength: 12,
  /** « Mot de passe oublié » : lien de 30 min à usage unique, 5 codes faux brûlent le lien. */
  resetLinkMs: 30 * 60 * 1000,
  resetMaxCodeAttempts: 5,
  /** Demandes de lien : 3 par compte et 10 par adresse IP sur une heure (au-delà : rien n'est envoyé). */
  resetPerAccountPerHour: 3,
  resetPerIpPerHour: 10,
  /** Durée minimale de la réponse « lien envoyé » : même délai que l'adresse existe ou non. */
  resetMinResponseMs: 800,
} as const;

export const ADMIN_CONFIRM_HEADER = 'x-admin-confirm';

function isSecureEnv(): boolean {
  return process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
}

/**
 * Cookies d'administration. En HTTPS : préfixe __Host- (Secure, Path=/, sans Domain), que le navigateur
 * n'envoie qu'au domaine exact d'administration. En développement local (HTTP), même cookie sans préfixe.
 */
export function adminCookieNames(): { session: string; csrf: string; secure: boolean } {
  const secure = isSecureEnv();
  return secure
    ? { session: '__Host-rg_admin', csrf: '__Host-rg_admin_csrf', secure }
    : { session: 'rg_admin', csrf: 'rg_admin_csrf', secure };
}

/** Domaines d'administration : ADMIN_HOSTNAMES (liste séparée par des virgules), sinon admin.myrestogest.com. */
export function adminHostnames(): string[] {
  const fromEnv = String(process.env.ADMIN_HOSTNAMES || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const list = fromEnv.length > 0 ? fromEnv : ['admin.myrestogest.com'];
  if (!isSecureEnv()) list.push('admin.localhost');
  return Array.from(new Set(list));
}

/** Nom d'hôte demandé, lu dans l'en-tête Host brut (sans le port), jamais dans X-Forwarded-Host. */
export function requestHostname(req: Request): string {
  const raw = String(req.headers.host || '').trim().toLowerCase();
  if (raw.startsWith('[')) return raw.slice(0, raw.indexOf(']') + 1);
  return raw.replace(/:\d+$/, '');
}

export function isAdminHost(req: Request): boolean {
  return adminHostnames().includes(requestHostname(req));
}

/** Adresse de la page Sessions, pour le lien « Ce n'était pas moi » des alertes. */
/**
 * Adresse publique de l'administration, tirée de la configuration (jamais de l'en-tête Host :
 * un lien envoyé par e-mail ne doit pas pouvoir être détourné vers un autre domaine).
 */
export function adminBaseUrl(): string {
  const host = adminHostnames()[0];
  const scheme = host.endsWith('.localhost') || host === 'localhost' ? 'http' : 'https';
  return `${scheme}://${host}`;
}

export function adminSessionsUrl(): string {
  return `${adminBaseUrl()}/#securite`;
}

/** Lien de réinitialisation : le jeton est dans le fragment (#), jamais envoyé aux journaux du serveur ni en Referer. */
export function adminPasswordResetUrl(token: string): string {
  return `${adminBaseUrl()}/#reinitialiser=${encodeURIComponent(token)}`;
}

/** Rôles internes et droits (plan § 2.1). Seul « owner » est utilisé dans ce lot. */
export type AdminRole = 'owner' | 'support' | 'accounting' | 'read_only';
export type AdminPerm =
  | 'clients:read'
  | 'finance:read'
  | 'payments:decide'
  | 'pricing:write'
  | 'clients:suspend'
  | 'demo:create'
  | 'admins:manage'
  | 'journal:read'
  | 'security:self'
  /** Super-Admin lot 2 : notes internes sur un client, réservées au rôle « owner » (plan § 2.4). */
  | 'notes:manage';

const ALL_PERMS: AdminPerm[] = [
  'clients:read',
  'finance:read',
  'payments:decide',
  'pricing:write',
  'clients:suspend',
  'demo:create',
  'admins:manage',
  'journal:read',
  'security:self',
  'notes:manage',
];

export const ADMIN_ROLE_PERMS: Record<AdminRole, ReadonlySet<AdminPerm>> = {
  owner: new Set(ALL_PERMS),
  support: new Set<AdminPerm>(['clients:read', 'clients:suspend', 'demo:create', 'journal:read', 'security:self']),
  accounting: new Set<AdminPerm>(['clients:read', 'finance:read', 'payments:decide', 'journal:read', 'security:self']),
  read_only: new Set<AdminPerm>(['clients:read', 'finance:read', 'journal:read', 'security:self']),
};

export function adminRoleHas(role: string, perm: AdminPerm): boolean {
  return ADMIN_ROLE_PERMS[role as AdminRole]?.has(perm) === true;
}

import type { Express } from 'express';
import { ALL_PERMISSIONS, ROLE_PRESETS, type PermissionsMap } from '../../src/auth/permissions.js';
import { DEMO_TENANT_ID } from '../../src/db/demo-seed.js';

/**
 * Étape 3 (D1) : outil de test qui parcourt TOUTES les routes Express de l'application et calcule,
 * pour un jeu de droits donné, la décision d'accès prise par les middlewares placés AVANT le
 * gestionnaire final (filtres de routeur, requirePermission, guard()...).
 *
 * - requireAuth et les limiteurs de débit sont neutralisés (la session est simulée) ;
 * - l'établissement simulé est celui de la démo : le contrôle d'abonnement laisse passer
 *   (il est testé à part, avec une vraie base) ;
 * - le gestionnaire final n'est jamais exécuté.
 */

export interface RouteEntry {
  id: string; // "POST /api/sales/:id/cancel"
  method: string;
  fullPath: string;
  routerPath: string; // chemin relatif au routeur (req.path)
  chain: Array<(req: any, res: any, next: (err?: any) => void) => any>;
  routeStackNames: string[];
  guardTags: unknown[];
}

const SAMPLE_ID = '00000000-0000-4000-8000-0000000000aa';

function mountPathFromRegexp(re: RegExp): string {
  const src = re.source;
  if (src === '^\\/?(?=\\/|$)' || src === '^\\/?$') return '';
  return src
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\\\//g, '/');
}

function isSkippedMiddleware(fn: any): boolean {
  const name = String(fn?.name || '');
  if (name === 'requireAuth') return true;
  if (/limit/i.test(name)) return true;
  if (fn && fn.__skipInAccessHarness === true) return true;
  return false;
}

export function listRoutes(app: Express): RouteEntry[] {
  const out: RouteEntry[] = [];
  const appStack: any[] = (app as any)._router?.stack || [];
  for (const layer of appStack) {
    if (layer.route) {
      const route = layer.route;
      for (const method of Object.keys(route.methods)) {
        const handlers = route.stack.map((l: any) => l.handle);
        out.push({
          id: `${method.toUpperCase()} ${String(route.path)}`,
          method: method.toUpperCase(),
          fullPath: route.path,
          routerPath: route.path,
          chain: handlers.slice(0, -1).filter((fn: any) => !isSkippedMiddleware(fn)),
          routeStackNames: route.stack.map((l: any) => l.name),
          guardTags: handlers.map((fn: any) => fn?.__guardRule).filter(Boolean),
        });
      }
      continue;
    }
    if (layer.name !== 'router' || !layer.handle?.stack) continue;
    const mount = mountPathFromRegexp(layer.regexp);
    const before: any[] = [];
    for (const sub of layer.handle.stack) {
      if (!sub.route) {
        before.push(sub.handle);
        continue;
      }
      const route = sub.route;
      for (const method of Object.keys(route.methods)) {
        const handlers = route.stack.map((l: any) => l.handle);
        out.push({
          id: `${method.toUpperCase()} ${mount}${route.path}`,
          method: method.toUpperCase(),
          fullPath: `${mount}${route.path}`,
          routerPath: route.path,
          chain: [...before, ...handlers.slice(0, -1)].filter((fn: any) => !isSkippedMiddleware(fn)),
          routeStackNames: route.stack.map((l: any) => l.name),
          guardTags: handlers.map((fn: any) => fn?.__guardRule).filter(Boolean),
        });
      }
    }
  }
  return out;
}

export type Decision = 'allow' | 'deny';

function concretePath(routerPath: unknown): string {
  if (typeof routerPath !== "string") return "/__regexp__";
  return routerPath.replace(/:[A-Za-z_]+/g, SAMPLE_ID);
}

export async function decide(route: RouteEntry, auth: Record<string, any> | null): Promise<Decision> {
  const req: any = {
    method: route.method,
    path: concretePath(route.routerPath),
    url: concretePath(route.routerPath),
    originalUrl: concretePath(route.fullPath),
    baseUrl: '',
    headers: {},
    query: {},
    params: {},
    body: {},
    auth: auth ? { ...auth } : undefined,
    ip: '127.0.0.1',
  };
  for (const fn of route.chain) {
    const outcome = await new Promise<'next' | 'stop'>((resolve, reject) => {
      let done = false;
      const finish = (v: 'next' | 'stop') => {
        if (!done) {
          done = true;
          resolve(v);
        }
      };
      const res: any = {
        statusCode: 200,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json() {
          finish('stop');
          return this;
        },
        send() {
          finish('stop');
          return this;
        },
        end() {
          finish('stop');
          return this;
        },
        setHeader() {},
        set() {
          return this;
        },
      };
      try {
        const r = fn(req, res, (err?: any) => (err ? reject(err) : finish('next')));
        if (r && typeof r.then === 'function') r.then(undefined, reject);
      } catch (e) {
        reject(e);
      }
    });
    if (outcome === 'stop') return 'deny';
  }
  return 'allow';
}

/** Jeux de droits : chaque permission seule, chaque poste prédéfini, aucun droit, Super-Admin. */
export function permissionProfiles(): Array<{ name: string; auth: Record<string, any> }> {
  const base = { userId: '00000000-0000-4000-8000-0000000000bb', companyId: DEMO_TENANT_ID, isDemo: true };
  const profiles: Array<{ name: string; auth: Record<string, any> }> = [];
  profiles.push({ name: 'aucun-droit', auth: { ...base, role: 'custom', permissions: {} } });
  for (const p of ALL_PERMISSIONS) {
    profiles.push({ name: `seul:${p.key}`, auth: { ...base, role: 'custom', permissions: { [p.key]: true } as PermissionsMap } });
  }
  for (const preset of ROLE_PRESETS) {
    profiles.push({
      name: `poste:${preset.code}`,
      auth: { ...base, role: preset.permissions.all ? 'owner' : preset.code, permissions: preset.permissions },
    });
  }
  profiles.push({
    name: 'super-admin',
    auth: { ...base, userId: '00000000-0000-0000-0000-000000000001', role: 'SUPER_ADMIN', permissions: { all: true } },
  });
  return profiles;
}

export async function computeDecisionTable(app: Express): Promise<Record<string, Record<string, Decision>>> {
  const table: Record<string, Record<string, Decision>> = {};
  const routes = listRoutes(app);
  const profiles = permissionProfiles();
  for (const route of routes) {
    const row: Record<string, Decision> = {};
    for (const profile of profiles) row[profile.name] = await decide(route, profile.auth);
    table[route.id] = row;
  }
  return table;
}

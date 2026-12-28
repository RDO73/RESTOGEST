import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import { getGuardRule } from '../src/auth/guard.js';
import { computeDecisionTable, listRoutes, type Decision } from './helpers/route-access-harness.js';

/**
 * Étape 3 (D1) — docs/chantier-espaces/ETAPE-3A-PLAN.md § 4.
 *
 * 1. « Tout est refusé par défaut » : chaque route de l'application déclare UNE règle guard()
 *    (publique avec sa raison, session, permissions, propriétaire ou Super-Admin). Une route
 *    ajoutée sans règle fait échouer ce test.
 * 2. Équivalence : pour chaque route et chaque jeu de droits (chaque permission seule, chaque poste
 *    prédéfini, aucun droit, Super-Admin), la décision prise AVANT le gestionnaire est identique à
 *    l'instantané pris sur le code d'avant la refonte (tests/fixtures/route-access-before-d1.json),
 *    sauf les écarts listés et justifiés ci-dessous.
 */

const before: Record<string, Record<string, Decision>> = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, 'fixtures', 'route-access-before-d1.json'), 'utf-8')
);

/**
 * Écarts permis : le contrôle existait déjà DANS le gestionnaire (décision finale inchangée) et
 * il est désormais déclaré aussi par guard(), avant le gestionnaire.
 */
const MOVED_FROM_HANDLER: Record<string, string> = {
  'GET /api/subscriptions/invoices/:id': 'subscription:manage ou Super-Admin, déjà vérifié dans le gestionnaire (H1)',
  'POST /api/auth/establishments': 'propriétaire (accès complet), déjà vérifié dans le gestionnaire',
};
/**
 * Routes publiques du menu QR protégées par un limiteur de débit : dans l'instantané, le compteur
 * du limiteur (partagé entre les profils) a fini par répondre 429, enregistré à tort comme « deny ».
 * Ce n'est pas une règle d'accès : la route est publique pour tous, ce que le second test vérifie.
 */
const RATE_LIMITED_PUBLIC = new Set([
  'POST /api/public/qr/menu/:qrToken/orders',
  'POST /api/public/qr/menu/:qrToken/service-request',
]);
/** Routes renommées par l'étape 3 : même règle, liste de chemins élargie (« Déconnecter partout »). */
const RENAMED_ROUTES: Record<string, string> = {
  '_ALL /api/staff/:userId,/:userId/status,/:userId/pin,/:userId/sessions/revoke': '_ALL /api/staff/:userId,/:userId/status,/:userId/pin',
};
const isSubscriptionAdminRoute = (id: string) => /^[A-Z]+ \/api\/subscriptions\/admin\//.test(id);
/**
 * Super-Admin lot 1 (docs/chantier-espaces/SUPER-ADMIN-LOT1-PLAN.md) : l'administration a sa garde unique
 * (adminGuard), son domaine et sa propre suite « refus par défaut » (tests/super-admin-lot1.integration.test.ts).
 * Ses routes (/api/admin/*, anciennes /api/subscriptions/admin/* et la page /admin) sortent de cette comparaison.
 */
const isAdministrationRoute = (id: string) => /^[A-Z]+ (\/api\/admin(\/|$)|\/api\/subscriptions\/admin\/|\/admin$)/.test(id);
/** Faille S3 : le rôle SUPER_ADMIN n'ouvre plus aucune permission des restaurants (allow → deny voulu). */
const SUPER_ADMIN_PROFILE = 'super-admin';

/** Routes ajoutées par l'étape 3 (absentes de l'instantané) : leur règle est testée par leurs propres suites. */
// Lot C : GET /api/cash/sessions/current/drawer (propriétaire seul, testé dans lot-c-etape1.integration.test.ts).
// Lot D (D3) : POST /api/qr/tables/batch et /api/qr/tables/delete-many (tables:write, testés dans lot-d-d3.integration.test.ts).
// Lot 2 du Super-Admin (suite), livraison 1 : GET /api/cron/rappel-paiements (tâche quotidienne Vercel, sans session,
// clé CRON_SECRET exigée par le gestionnaire ; testée dans pending-payments-reminder.integration.test.ts).
// Lot 2 (suite), livraison 2 : GET /api/qr/general-menu/link (adresse du menu, mêmes droits que l'affiche du QR).
// Migration 022 : POST /api/qr/general-menu/change-link et /legacy/dismiss (propriétaire seul).
const NEW_ROUTES_PREFIX = /^(GET|POST|PUT|DELETE) \/api\/(cron\/rappel-paiements$|audit|overview|auth\/change-password|auth\/logout-all|staff\/(:userId\/(assignments|sessions)|sessions)|cash\/sessions\/current\/drawer$|inventory\/stock-rule$|catalog\/products\/:id\/(cost-correction|availability)$|catalog\/categories\/order$|cash\/expenses\/:id\/receipt$|purchases\/:id\/payments$|qr\/tables\/(batch|delete-many)$|qr\/general-menu\/(link|change-link|legacy\/dismiss)$)/;

describe('D1 — tout est refusé par défaut', () => {
  it('chaque route de l’application déclare exactement une règle guard()', () => {
    const routes = listRoutes(app);
    expect(routes.length).toBeGreaterThan(150);
    const missing = routes.filter((r) => r.guardTags.length === 0).map((r) => r.id);
    const several = routes.filter((r) => r.guardTags.length > 1).map((r) => r.id);
    expect({ missing, several }).toEqual({ missing: [], several: [] });
  });

  it('une route publique porte une raison écrite ; aucune route /api métier n’est publique', () => {
    // GET /api/cron/rappel-paiements : sans session, mais la clé CRON_SECRET est exigée (401 sinon, rien n'est envoyé).
    const allowedPublicApi = /^(GET|POST) \/api(\/?$|\/auth\/(demo|register|login|forgot-password|reset-password)$|\/public\/qr\/|\/subscriptions\/(plans\/public|webhooks\/:provider)$|\/admin\/auth\/login$)|^GET \/api\/cron\/rappel-paiements$/;
    for (const r of listRoutes(app)) {
      const rule = r.guardTags[0] as any;
      if (rule?.kind !== 'public') continue;
      expect(String(rule.reason || '').length, r.id).toBeGreaterThan(2);
      if (r.fullPath.startsWith('/api')) expect(allowedPublicApi.test(r.id), `route /api publique inattendue : ${r.id}`).toBe(true);
    }
  });

  it('getGuardRule lit la règle d’un middleware guard et rien d’autre', () => {
    expect(getGuardRule(() => undefined)).toBeUndefined();
  });
});

describe('D1 — équivalence avec les règles d’avant la refonte', () => {
  it('même décision pour chaque route × jeu de droits (hors écarts justifiés)', async () => {
    const after = await computeDecisionTable(app);
    const diffs: string[] = [];
    for (const [routeId, row] of Object.entries(after)) {
      if (isAdministrationRoute(routeId)) continue;
      const old = before[RENAMED_ROUTES[routeId] || routeId];
      if (!old) {
        if (!NEW_ROUTES_PREFIX.test(routeId)) diffs.push(`route absente de l’instantané : ${routeId}`);
        continue;
      }
      for (const [profile, decision] of Object.entries(row)) {
        // Permission ajoutée après l'instantané (ex. audit:read) : seule, elle ne doit rien ouvrir de plus
        // qu'un compte sans aucun droit sur les routes existantes.
        const reference = profile in old ? old[profile] : old['aucun-droit'];
        if (reference === decision) continue;
        const justified =
          (MOVED_FROM_HANDLER[routeId] || isSubscriptionAdminRoute(routeId)) && reference === 'allow' && decision === 'deny';
        const adminRoleClosed = profile === SUPER_ADMIN_PROFILE && reference === 'allow' && decision === 'deny';
        if (adminRoleClosed) continue;
        const limiterArtefact = RATE_LIMITED_PUBLIC.has(routeId) && reference === 'deny' && decision === 'allow';
        if (!justified && !limiterArtefact) diffs.push(`${routeId} [${profile}] : ${reference} → ${decision}`);
      }
    }
    for (const routeId of Object.keys(before)) {
      const renamedTo = Object.keys(RENAMED_ROUTES).find((k) => RENAMED_ROUTES[k] === routeId);
      if (isAdministrationRoute(routeId)) continue;
      if (!after[routeId] && !(renamedTo && after[renamedTo])) diffs.push(`route disparue : ${routeId}`);
    }
    expect(diffs).toEqual([]);
  });

  it('les écarts justifiés gardent l’accès des bons profils', async () => {
    const after = await computeDecisionTable(app);
    expect(after['GET /api/subscriptions/invoices/:id']['poste:owner']).toBe('allow');
    expect(after['GET /api/subscriptions/invoices/:id']['seul:subscription:manage']).toBe('allow');
    // Super-Admin lot 1 (S3) : le rôle SUPER_ADMIN n'ouvre plus les routes des restaurants.
    expect(after['GET /api/subscriptions/invoices/:id']['super-admin']).toBe('deny');
    expect(after['GET /api/subscriptions/invoices/:id']['poste:manager']).toBe('deny');
    expect(after['POST /api/auth/establishments']['poste:owner']).toBe('allow');
    expect(after['POST /api/auth/establishments']['poste:manager']).toBe('deny');
    // Les anciennes routes /api/subscriptions/admin/* n'existent plus (déplacées sous /api/admin/finance).
    expect(after['POST /api/subscriptions/admin/payouts']).toBeUndefined();
    for (const [profile, decision] of Object.entries(after['POST /api/admin/finance/payouts'])) expect(decision, profile).toBe('deny');
    for (const routeId of RATE_LIMITED_PUBLIC) {
      expect(after[routeId], routeId).toBeDefined();
      for (const [profile, decision] of Object.entries(after[routeId])) expect(decision, `${routeId} [${profile}]`).toBe('allow');
    }
  });
});

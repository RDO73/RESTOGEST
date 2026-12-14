import { describe, expect, it } from 'vitest';
import {
  computeEffectivePermissions,
  resolveMaxDiscountPct,
  validateOverridesInput,
} from '../src/auth/access.js';
import { expandImpliedPermissions, hasPermission, isPrivilegedPermissions, sanitizePermissions } from '../src/auth/permissions.js';
import { fetchSaleStateWithLock } from '../src/modules/sales/payment-calc.js';
import {
  ParallelQueryOnSameClientError,
  guardSequentialQueries,
  runSequentially,
} from '../src/db/sequential-guard.js';

/**
 * Étape 2 — calcul des droits effectifs et avertissement pg « requêtes parallèles sur une même connexion ».
 */

function slowClient(log: string[]) {
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    get maxInFlight() {
      return maxInFlight;
    },
    query: async (text: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      log.push(text.replace(/\s+/g, ' ').trim().slice(0, 40));
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      if (/FROM public\.sales s WHERE s\.id/.test(text)) {
        return { rows: [{ id: 'sale-1', company_id: 'c-1', discount_amount: 0, delivery_fee: 0 }] };
      }
      if (/default_tax_rate/.test(text)) return { rows: [{ default_tax_rate: 18 }] };
      if (/SUM\(subtotal\)/.test(text)) return { rows: [{ subtotal: 1000 }] };
      return { rows: [{ paid_amount: 0 }] };
    },
    release: () => {},
  };
}

describe('Requêtes successives sur une même connexion', () => {
  it('le garde de test refuse deux requêtes simultanées sur le même client', async () => {
    const guarded = guardSequentialQueries(slowClient([]));
    await expect(Promise.all([guarded.query('SELECT 1'), guarded.query('SELECT 2')])).rejects.toBeInstanceOf(
      ParallelQueryOnSameClientError
    );
  });

  it('fetchSaleStateWithLock n’a jamais plus d’une requête en cours', async () => {
    const log: string[] = [];
    const raw = slowClient(log);
    const state = await fetchSaleStateWithLock(guardSequentialQueries(raw) as any, 'sale-1');
    expect(raw.maxInFlight).toBe(1);
    expect(log).toHaveLength(4);
    expect(state?.totals).toBeTruthy();
  });

  it('runSequentially exécute dans l’ordre, une requête à la fois', async () => {
    const log: string[] = [];
    const raw = slowClient(log);
    const client = guardSequentialQueries(raw);
    const results = await runSequentially([() => client.query('SELECT a'), () => client.query('SELECT b'), () => client.query('SELECT c')]);
    expect(results).toHaveLength(3);
    expect(log).toEqual(['SELECT a', 'SELECT b', 'SELECT c']);
    expect(raw.maxInFlight).toBe(1);
  });
});

describe('Droits effectifs', () => {
  const cashier = { 'pos:read': true, 'pos:write': true, 'pos:pay': true, 'cash:write': true };

  it('sans droit individuel : exactement sanitizePermissions du poste (comportement d’avant l’étape 2)', () => {
    for (const perms of [{ all: true }, cashier, {}, { 'pos:read': true, 'cle:inconnue': true, 'pos:write': false }, null]) {
      expect(computeEffectivePermissions(perms, {})).toEqual(sanitizePermissions(perms as any));
      expect(computeEffectivePermissions(perms, undefined)).toEqual(sanitizePermissions(perms as any));
    }
  });

  it('ajout et retrait ; un retrait n’est jamais réintroduit par une permission implicite', () => {
    const eff = computeEffectivePermissions(cashier, { grant: ['reports:read'], deny: ['sales:cancel', 'expenses:write'] });
    expect(hasPermission(eff, 'reports:read')).toBe(true);
    expect(hasPermission(eff, 'sales:cancel')).toBe(false);
    expect(hasPermission(eff, 'expenses:write')).toBe(false);
    expect(hasPermission(eff, 'expenses:read')).toBe(true);
    expect(expandImpliedPermissions(eff)['sales:cancel']).toBe(false);
  });

  it('un propriétaire n’a pas de droits individuels ; une clé inconnue ou « all » ne s’applique jamais', () => {
    expect(computeEffectivePermissions({ all: true }, { deny: ['staff:manage'] })).toEqual({ all: true });
    expect(computeEffectivePermissions(cashier, { grant: ['all', 'inconnue:x'] })).toEqual(sanitizePermissions(cashier));
  });

  it('un droit privilégié accordé rend le compte « gérant » (protégé comme tel)', () => {
    expect(isPrivilegedPermissions(computeEffectivePermissions(cashier, {}))).toBe(false);
    expect(isPrivilegedPermissions(computeEffectivePermissions(cashier, { grant: ['staff:manage'] }))).toBe(true);
  });

  it('validation des droits individuels reçus par l’API', () => {
    expect(validateOverridesInput({ grant: ['all'] }).ok).toBe(false);
    expect(validateOverridesInput({ deny: ['all'] }).ok).toBe(false);
    expect(validateOverridesInput({ grant: ['pos:lire'] }).ok).toBe(false);
    expect(validateOverridesInput({ grant: 'pos:read' as any }).ok).toBe(false);
    expect(validateOverridesInput({ grant: ['pos:read'], deny: ['pos:read'] }).ok).toBe(false);
    expect(validateOverridesInput({ grant: ['pos:read', 'pos:read'], deny: [] })).toEqual({
      ok: true,
      value: { grant: ['pos:read'], deny: [] },
    });
  });

  it('plafond de remise : individuel s’il est défini, sinon 10 %', () => {
    expect(resolveMaxDiscountPct({})).toBe(10);
    expect(resolveMaxDiscountPct(null)).toBe(10);
    expect(resolveMaxDiscountPct({ max_discount_pct: 15 })).toBe(15);
    expect(resolveMaxDiscountPct({ max_discount_pct: 0 })).toBe(0);
    expect(resolveMaxDiscountPct({ max_discount_pct: '50' })).toBe(10);
    expect(resolveMaxDiscountPct({ max_discount_pct: 150 })).toBe(10);
  });
});

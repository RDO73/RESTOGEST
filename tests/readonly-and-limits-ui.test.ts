import { describe, expect, it } from 'vitest';
import { describePlanOverages } from '../src/public/js/plan-limits.js';
import {
  CASH_OPENING_CONFIRM_THRESHOLDS,
  cashOpeningConfirmThreshold,
  needsCashOpeningConfirmation,
} from '../src/public/js/cash-opening.js';
import {
  READONLY_ALLOWED_FORMS,
  READONLY_LOCK_MESSAGE,
  READONLY_WRITE_ACTION_SELECTORS,
} from '../src/public/js/read-only-lock.js';

const ESSENTIEL = { code: 'ESSENTIEL', max_users: 3, max_tables: 15, max_products: 100, max_locations: 1 };
const ENTREPRISE = { code: 'ENTREPRISE', max_users: 999, max_tables: 999, max_products: 9999, max_locations: 10 };

describe('Constat 3 — limites dépassées nommées', () => {
  it('16 tables pour 15 autorisées', () => {
    expect(describePlanOverages({ activeUsers: 2, activeTables: 16, activeProducts: 40, activeLocations: 1 }, ESSENTIEL)).toEqual([
      '16 tables actives pour 15 autorisées',
    ]);
  });

  it('plusieurs limites, nombres formatés', () => {
    expect(describePlanOverages({ activeUsers: 5, activeTables: 15, activeProducts: 1200, activeLocations: 2 }, ESSENTIEL)).toEqual([
      '5 utilisateurs actifs pour 3 autorisés',
      '1\u00A0200 produits actifs pour 100 autorisés', // espace insécable ordinaire, visible dans toutes les polices,
      '2 sites pour 1 autorisé',
    ]);
  });

  it('rien au-dessous ou à la limite, rien pour une formule illimitée, rien sans utilisation', () => {
    expect(describePlanOverages({ activeUsers: 3, activeTables: 15, activeProducts: 100, activeLocations: 1 }, ESSENTIEL)).toEqual([]);
    expect(describePlanOverages({ activeUsers: 5000, activeTables: 5000, activeProducts: 50000, activeLocations: 3 }, ENTREPRISE)).toEqual([]);
    expect(describePlanOverages(null, ESSENTIEL)).toEqual([]);
  });
});

describe('Constat 4 — confirmation du fond de caisse selon la devise', () => {
  it('seuils validés : 1 000 000 XOF / XAF, 15 000 000 GNF', () => {
    expect(cashOpeningConfirmThreshold('XOF')).toBe(1_000_000);
    expect(cashOpeningConfirmThreshold('xaf')).toBe(1_000_000);
    expect(cashOpeningConfirmThreshold('GNF')).toBe(15_000_000);
    expect(cashOpeningConfirmThreshold('???')).toBe(1_000_000);
  });

  it('confirmation au-delà du seuil seulement', () => {
    expect(needsCashOpeningConfirmation(50_000, 'XOF')).toBe(false);
    expect(needsCashOpeningConfirmation(1_000_000, 'XOF')).toBe(false);
    expect(needsCashOpeningConfirmation(6_000_000, 'XOF')).toBe(true);
    expect(needsCashOpeningConfirmation(6_000_000, 'GNF')).toBe(false);
    expect(needsCashOpeningConfirmation(20_000_000, 'GNF')).toBe(true);
    expect(needsCashOpeningConfirmation(Number.NaN, 'XOF')).toBe(false);
  });

  it('chaque seuil est un nombre positif', () => {
    for (const v of Object.values(CASH_OPENING_CONFIRM_THRESHOLDS)) expect(v).toBeGreaterThan(0);
  });
});

describe('Constat 1 — liste des commandes verrouillées en lecture seule', () => {
  it('formulaires permis : clôture de caisse, bascule PIN, paiement et facturation de l’abonnement', () => {
    expect(READONLY_ALLOWED_FORMS).toEqual(
      expect.arrayContaining(['cash-close-form', 'pin-switch-form', 'form-saas-wizard', 'form-sub-company-settings'])
    );
    // l'ouverture de caisse et les dépenses ne sont jamais permises
    expect(READONLY_ALLOWED_FORMS).not.toContain('cash-open-form');
    expect(READONLY_ALLOWED_FORMS).not.toContain('expense-create-form');
  });

  it('les actions d’écriture directes sont verrouillées, pas les exports ni les impressions', () => {
    for (const s of ['[data-delete-product]', '[data-cancel-sale]', '[data-pos-add]', '#btn-express-checkout', '[data-regen-qr]', '[data-staff-delete]']) {
      expect(READONLY_WRITE_ACTION_SELECTORS).toContain(s);
    }
    for (const s of ['#btn-export-current-z', '#btn-download-z-txt', '#btn-print-80mm', '[data-cash-detail]', '[data-receipt-sale]', '#btn-readonly-go-sub']) {
      expect(READONLY_WRITE_ACTION_SELECTORS).not.toContain(s);
    }
    expect(READONLY_LOCK_MESSAGE).toMatch(/régularisez/i);
  });
});

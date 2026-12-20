import { describe, expect, it } from 'vitest';
// @ts-expect-error module JavaScript de l'interface, sans types
import { unitFor as screenUnitFor } from '../src/public/js/catalog-helpers.js';
import { unitFor as serverUnitFor } from '../src/modules/shared/units.js';

/** Lot D (D3) : pluriel des unités, identique à l'écran et dans les messages du serveur (Sénégal et Guinée). */
describe.each([
  ['écran', screenUnitFor],
  ['serveur', serverUnitFor],
])('pluriel des unités (%s)', (_label, unitFor: (q: unknown, u: unknown) => string) => {
  it('« 24 bouteilles », « 1 bouteille », « 1,5 bouteille », « 0 bouteille »', () => {
    expect(unitFor(24, 'bouteille')).toBe('bouteilles');
    expect(unitFor(1, 'bouteille')).toBe('bouteille');
    expect(unitFor(1.5, 'bouteille')).toBe('bouteille');
    expect(unitFor(0, 'bouteille')).toBe('bouteille');
    expect(unitFor(-3, 'bouteille')).toBe('bouteilles');
  });
  it('toutes les unités de la liste', () => {
    const pairs: Record<string, string> = {
      pièce: 'pièces', portion: 'portions', plat: 'plats', sac: 'sacs', canette: 'canettes', sachet: 'sachets',
      boîte: 'boîtes', tasse: 'tasses', verre: 'verres', bol: 'bols',
    };
    for (const [one, many] of Object.entries(pairs)) expect(unitFor(12, one)).toBe(many);
  });
  it('unités courtes jamais au pluriel : kg, g, L, cl, ml', () => {
    for (const u of ['kg', 'g', 'L', 'cl', 'ml']) expect(unitFor(25, u)).toBe(u);
  });
  it('anciennes unités anglaises et unité libre', () => {
    expect(unitFor(3, 'bottle')).toBe('bouteilles');
    expect(unitFor(3, 'unit')).toBe('pièces');
    expect(unitFor(3, '')).toBe('pièces');
    expect(unitFor(4, 'carton')).toBe('cartons');
    expect(unitFor(4, 'btl')).toBe('btl');
    expect(unitFor(4, 'colis')).toBe('colis');
  });
});

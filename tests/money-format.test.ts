import { describe, expect, it } from 'vitest';
import { formatMoneyText, currencyLabel as serverLabel } from '../src/modules/shared/money.js';

// @ts-expect-error module navigateur sans types
const api = await import('../src/public/js/api.js');
const NB = ' ';

describe('Monnaie : même affichage partout (Sénégal FCFA, Guinée GNF)', () => {
  it('application : « 1 500 FCFA », « -441 700 FCFA », « 60 000 GNF »', () => {
    expect(api.fmtMoney(1500, 'XOF')).toBe(`1${NB}500${NB}FCFA`);
    expect(api.fmtMoney(-441700, 'XOF')).toBe(`-441${NB}700${NB}FCFA`);
    expect(api.fmtMoney('60000.00', 'GNF')).toBe(`60${NB}000${NB}GNF`);
    expect(api.fmtMoney(0, 'XOF')).toBe(`0${NB}FCFA`);
    expect(api.currencyLabel('XOF')).toBe('FCFA');
    expect(api.currencyLabel('gnf')).toBe('GNF');
  });
  it('jamais d’espace fine (invisible dans certaines polices)', () => {
    expect(api.fmtMoney(1234567, 'XOF')).not.toMatch(/[  ]/);
    expect(api.fmtQty(1500)).toBe(`1${NB}500`);
  });
  it('serveur : même règle dans les textes envoyés', () => {
    expect(formatMoneyText(15000, 'XOF')).toBe(`15${NB}000${NB}FCFA`);
    expect(formatMoneyText(225000, 'GNF')).toBe(`225${NB}000${NB}GNF`);
    expect(serverLabel('XOF')).toBe('FCFA');
  });
});

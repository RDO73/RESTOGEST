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

describe('Inscription : pays affichés avec « FCFA », jamais « XOF »', () => {
  it('options statiques et options chargées depuis le serveur', async () => {
    const fs = await import('node:fs');
    const html = fs.readFileSync('src/public/index.html', 'utf8');
    expect(html).toContain('Sénégal (FCFA • +221)</option>');
    expect(html).toContain('Guinée (GNF • +224)</option>');
    expect(html).not.toMatch(/Sénégal \(XOF/);
    const app = fs.readFileSync('src/public/js/app.js', 'utf8');
    expect(app).toMatch(/\$\{esc\(c\.name\)\} \(\$\{esc\(currencyLabel\(c\.currency_code\)\)\} • \$\{esc\(c\.dial_code\)\}\)/);
  });
});

describe('FCFA et GNF sans centimes : affichage arrondi au franc près', () => {
  it('application : 212,5 → 213 ; 587,5 → 588 ; -587,5 → -588 ; -0,4 → 0', () => {
    expect(api.fmtMoney(212.5, 'XOF')).toBe(`213${NB}FCFA`);
    expect(api.fmtMoney('587.5', 'XOF')).toBe(`588${NB}FCFA`);
    expect(api.fmtMoney(-587.5, 'GNF')).toBe(`-588${NB}GNF`);
    expect(api.fmtMoney(-0.4, 'XOF')).toBe(`0${NB}FCFA`);
    expect(api.fmtMoney(12150.49, 'GNF')).toBe(`12${NB}150${NB}GNF`);
    expect(api.fmtMoney(1234.56, 'XOF')).not.toMatch(/,/);
  });
  it('serveur : même arrondi dans les textes envoyés', () => {
    expect(formatMoneyText(212.5, 'XOF')).toBe(`213${NB}FCFA`);
    expect(formatMoneyText(-0.2, 'GNF')).toBe(`0${NB}GNF`);
  });
});

/**
 * Étape 3B : système d'animations (js/motion.js + section « SYSTÈME D'ANIMATIONS » de styles.css).
 * Vérifie les règles validées : durées courtes et communes, transform/opacity seulement, aucune action
 * retardée, verrouillage « lecture seule » intact, aucune valeur masquée révélée, mouvement réduit respecté.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  REDUCE_MOTION_KEY,
  clearMarks,
  isReduced,
  mark,
  noteOrderChanges,
  onEnter,
  orderAnimations,
  parseDisplayedNumber,
  setEntering,
  skeletonHtml,
  take,
} from '../src/public/js/motion.js';

const root = path.resolve(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
const motionJs = read('src/public/js/motion.js');
const styles = read('src/public/styles.css');
const systemCss = styles.slice(styles.indexOf('ÉTAPE 3B : SYSTÈME D’ANIMATIONS'));

// Faux stockage local (Node n'a pas de localStorage) : la préférence « Réduire les animations » y est lue
const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k) : null),
    setItem: (k: string, v: string) => store.set(k, String(v)),
    removeItem: (k: string) => store.delete(k),
  };
  clearMarks();
  setEntering(false);
});
afterEach(() => {
  delete (globalThis as any).localStorage;
});

describe('ANIM-REGLES : un seul système, court, transform/opacity', () => {
  it('variables communes de 150 à 300 ms', () => {
    expect(systemCss).toMatch(/--m-fast:\s*150ms/);
    expect(systemCss).toMatch(/--m-base:\s*220ms/);
    expect(systemCss).toMatch(/--m-slow:\s*300ms/);
  });

  it('chaque animation du système utilise une durée --m-* (jamais une durée écrite en dur)', () => {
    const decls = [...systemCss.matchAll(/animation:\s*([^;]+);/g)].map((m) => m[1]);
    expect(decls.length).toBeGreaterThan(8);
    for (const d of decls) {
      if (/^none/.test(d)) continue;
      expect(d, d).toMatch(/var\(--m-(fast|base|slow)\)/);
    }
  });

  it('les images-clés n’animent que transform et opacity (et le tracé de la courbe)', () => {
    const frames = [...systemCss.matchAll(/@keyframes\s+(m\w+)\s*\{([\s\S]*?)\}\s*\n/g)];
    expect(frames.length).toBeGreaterThanOrEqual(10);
    for (const [, name, body] of frames) {
      const props = [...body.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
      for (const p of props) {
        expect(['opacity', 'transform', 'stroke-dashoffset'], `${name} : ${p}`).toContain(p);
      }
    }
  });

  it('les anciennes animations de l’application passent aussi par les variables', () => {
    expect(styles).toMatch(/animation: toastSlide var\(--m-base\)/);
    expect(styles).toMatch(/\.modal-card \{\s*animation: mModalIn var\(--m-base\)/);
  });
});

describe('ANIM-ACTIONS : aucune action retardée, lecture seule intacte', () => {
  it('motion.js ne touche ni disabled, ni aria-disabled, ni les écouteurs d’événements', () => {
    const code = motionJs.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).not.toMatch(/\.disabled\b|aria-disabled|setAttribute\(\s*['"]disabled|addEventListener|removeEventListener|preventDefault/);
  });

  it('aucune fonction exportée n’est asynchrone (rien à attendre avant une action)', () => {
    expect(motionJs).not.toMatch(/export\s+async\s+function/);
    expect(motionJs).not.toMatch(/new Promise/);
  });

  it('caisse : l’animation du reçu est marquée APRÈS la réponse du serveur, sans attente', () => {
    const app = read('src/public/js/app.js');
    const i = app.indexOf('receiptToAnimate = receipt.saleId');
    expect(i).toBeGreaterThan(-1);
    const before = app.slice(Math.max(0, i - 2500), i);
    expect(before).toMatch(/res = await apiFetch\(/); // la vente est enregistrée avant
    expect(app).not.toMatch(/await\s+(fadeIn|countUpAll|mark|take)\(/);
  });

  it('les classes d’animation ne sont jamais des classes de verrouillage', () => {
    const lock = read('src/public/js/read-only-lock.js');
    const lockedClass = lock.match(/LOCKED_CLASS\s*=\s*'([^']+)'/)?.[1];
    expect(lockedClass).toBeTruthy();
    expect(lockedClass!.startsWith('m-')).toBe(false);
  });
});

describe('ANIM-MASQUE : aucune valeur masquée révélée', () => {
  it('un montant masqué n’est jamais reconnu comme un nombre à animer', () => {
    expect(parseDisplayedNumber('••••• XOF')).toBeNull();
    expect(parseDisplayedNumber('Masqué')).toBeNull();
    expect(parseDisplayedNumber('Montant masqué jusqu’à la clôture')).toBeNull();
    expect(parseDisplayedNumber('*** F')).toBeNull();
    expect(parseDisplayedNumber('Caisse ouverte')).toBeNull();
  });

  it('un montant affiché est relu à l’identique (préfixe, valeur, suffixe)', () => {
    expect(parseDisplayedNumber('248 500 XOF')).toEqual({ prefix: '', value: 248500, decimals: 0, suffix: ' XOF' });
    expect(parseDisplayedNumber('12,5 kg')).toEqual({ prefix: '', value: 12.5, decimals: 1, suffix: ' kg' });
  });

  it('countUpAll ne lit que le texte affiché (aucune donnée cachée, aucun attribut de valeur)', () => {
    const fn = motionJs.slice(motionJs.indexOf('export function countUpAll'), motionJs.indexOf('/** Durée (ms)'));
    expect(fn).toMatch(/el\.textContent/);
    expect(fn).not.toMatch(/dataset\.|getAttribute\(|state\./);
  });

  it('l’écran Caisse et les coûts gardent leur masquage serveur (aucun data-count sur ces valeurs)', () => {
    const app = read('src/public/js/app.js');
    expect(app).not.toMatch(/fmtBlind\([^)]*\)[^\n]*data-count|data-count[^\n]*fmtBlind/);
    expect(app).not.toMatch(/data-count[^\n]*fmtCost|fmtCost[^\n]*data-count/);
  });
});

describe('ANIM-REDUIT : mouvement réduit', () => {
  it('l’option « Réduire les animations » est lue sur l’appareil', () => {
    expect(isReduced()).toBe(false);
    store.set(REDUCE_MOTION_KEY, '1');
    expect(isReduced()).toBe(true);
  });

  it('en mouvement réduit, aucune classe d’animation n’est posée', () => {
    store.set(REDUCE_MOTION_KEY, '1');
    mark('pos-line:p1');
    expect(take('pos-line:p1', 'm-slide-in')).toBe('');
    setEntering(true);
    expect(onEnter('m-pulse')).toBe('');
  });

  it('les durées tombent à 0 avec la classe ou le réglage système', () => {
    expect(systemCss).toMatch(/html\.rg-reduce-motion\s*\{[^}]*--m-base:\s*0ms/);
    expect(systemCss).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*:root\s*\{[^}]*--m-base:\s*0ms/);
  });

  it('la vitrine respecte aussi l’option de l’appareil', () => {
    expect(read('src/public/js/vitrine.js')).toMatch(/rg-reduce-motion/);
  });
});

describe('ANIM-UNE-FOIS : chaque effet ne joue qu’une fois', () => {
  it('une marque est consommée par le premier rendu seulement', () => {
    mark('pos-line:p1');
    expect(take('pos-line:p1', 'm-slide-in')).toBe('m-slide-in');
    expect(take('pos-line:p1', 'm-slide-in')).toBe('');
  });

  it('effets d’entrée seulement pendant le rendu d’arrivée sur l’écran', () => {
    expect(onEnter('m-pulse')).toBe('');
    setEntering(true);
    expect(onEnter('m-pulse')).toBe('m-pulse');
  });

  it('commandes QR : rien au premier chargement, puis arrivée et changement de statut', () => {
    noteOrderChanges(undefined as any, [{ id: 'a', status: 'received' }]);
    expect(orderAnimations([{ id: 'a' }])).toEqual({});
    noteOrderChanges([{ id: 'a', status: 'received' }], [{ id: 'a', status: 'accepted' }, { id: 'b', status: 'received' }]);
    expect(orderAnimations([{ id: 'a' }, { id: 'b' }])).toEqual({ a: 'm-enter', b: 'm-slide-in m-halo' });
    expect(orderAnimations([{ id: 'a' }, { id: 'b' }])).toEqual({}); // rafraîchissement suivant : rien ne rejoue
  });

  it('squelette de chargement accessible (texte lu, état occupé)', () => {
    const html = skeletonHtml('Calcul des finances…');
    expect(html).toMatch(/role="status"/);
    expect(html).toMatch(/aria-busy="true"/);
    expect(html).toMatch(/Calcul des finances…/);
  });
});

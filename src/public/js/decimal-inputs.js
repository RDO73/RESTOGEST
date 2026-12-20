/**
 * Lot D (D4) : nombres à virgule dans toutes les cases de quantité et de prix.
 *
 * Chez nous on écrit « 0,5 ». Les cases de nombre à décimales (attribut step="0.01", "0.001", "any"…)
 * deviennent des cases texte au clavier numérique : on peut y taper « 0,5 » ou « 0.5 », l'écran affiche
 * toujours la virgule, et le logiciel lit toujours le même nombre (« 0.5 ») : aucun calcul ne change.
 *
 * Les cases de nombres entiers (tables, places, jours, montants au franc près) restent telles quelles.
 */
const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

/** « 1 250,5 » ou « 1250.5 » → « 1250.5 » (texte lu par le logiciel). */
export function normalizeDecimalText(raw) {
  return String(raw ?? '').replace(/[\s\u00a0\u202f]/g, '').replace(',', '.');
}

/** « 0.5 » → « 0,5 » (texte affiché à l'écran). */
export function displayDecimalText(raw) {
  return String(raw ?? '').replace('.', ',');
}

function isDecimalNumberInput(el) {
  if (!(el instanceof HTMLInputElement) || el.type !== 'number') return false;
  const step = el.getAttribute('step');
  return step === 'any' || Boolean(step && step.includes('.'));
}

export function enhanceDecimalInput(el) {
  if (!isDecimalNumberInput(el) || el.dataset.decimal === '1') return;
  const current = nativeValue.get.call(el);
  el.type = 'text';
  el.setAttribute('inputmode', 'decimal');
  el.setAttribute('autocomplete', 'off');
  el.dataset.decimal = '1';
  // form-errors.js garde ses contrôles de nombre (min, max, « nombre valide ») sur ces cases.
  el.dataset.numeric = '';
  if (el.hasAttribute('value')) el.setAttribute('value', displayDecimalText(el.getAttribute('value')));
  Object.defineProperty(el, 'value', {
    configurable: true,
    get() {
      return normalizeDecimalText(nativeValue.get.call(this));
    },
    set(v) {
      nativeValue.set.call(this, displayDecimalText(v));
    },
  });
  nativeValue.set.call(el, displayDecimalText(current));
}

function enhanceWithin(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  if (root instanceof HTMLInputElement) enhanceDecimalInput(root);
  root.querySelectorAll('input[type="number"]').forEach(enhanceDecimalInput);
}

if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
  const start = () => {
    enhanceWithin(document.body);
    new MutationObserver((mutations) => {
      for (const m of mutations) m.addedNodes.forEach((n) => n.nodeType === 1 && enhanceWithin(n));
    }).observe(document.body, { childList: true, subtree: true });
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}

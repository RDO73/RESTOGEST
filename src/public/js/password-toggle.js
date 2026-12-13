/**
 * Bouton « Afficher / Masquer le mot de passe » : composant unique, appliqué automatiquement.
 *
 * - Tout <input type="password"> présent ou ajouté plus tard (modales, formulaires générés) reçoit,
 *   à droite dans le champ, un bouton œil / œil barré. Aucun code à copier champ par champ.
 * - Exclus : les codes PIN (inputmode="numeric", tablette partagée : toujours masqués) et tout champ
 *   marqué data-password-toggle="off".
 * - Le bouton est de type "button" (ne soumet jamais le formulaire), garde le focus et la position du
 *   curseur dans le champ, et s'utilise au clavier (Entrée / Espace) avec les libellés
 *   « Afficher le mot de passe » / « Masquer le mot de passe » pour les lecteurs d'écran.
 * - Le champ redevient masqué à chaque soumission de formulaire (avant l'envoi : les gestionnaires
 *   de mots de passe voient bien un champ de type password).
 * - Les attributs du champ (id, name, autocomplete, required…) ne sont jamais modifiés, seul son type.
 */

const ENHANCED = 'pwToggle';
const LABEL_SHOW = 'Afficher le mot de passe';
const LABEL_HIDE = 'Masquer le mot de passe';

const ICON_EYE =
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const ICON_EYE_OFF =
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.4 10.4 0 0 1 12 19c-6.4 0-10-7-10-7a18.5 18.5 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.1 9.1 0 0 1 12 4c6.4 0 10 7 10 7a18.6 18.6 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><path d="M1 1l22 22"/></svg>';

function isExcluded(input) {
  if (input.dataset.passwordToggle === 'off') return true;
  // Codes PIN : saisie numérique sur tablette partagée, jamais affichés en clair.
  return (input.getAttribute('inputmode') || '').toLowerCase() === 'numeric';
}

function render(button, visible) {
  button.innerHTML = visible ? ICON_EYE_OFF : ICON_EYE;
  const label = visible ? LABEL_HIDE : LABEL_SHOW;
  button.setAttribute('aria-label', label);
  button.setAttribute('title', label);
  button.setAttribute('aria-pressed', visible ? 'true' : 'false');
}

/** Affiche ou masque un champ déjà équipé (ex. après génération d'un mot de passe aléatoire). */
export function setPasswordVisibility(input, visible) {
  if (!input || input.dataset[ENHANCED] !== '1') return;
  input.type = visible ? 'text' : 'password';
  const button = input.parentElement?.querySelector(':scope > .pw-toggle-btn');
  if (button) render(button, visible);
}

function toggle(input) {
  const visible = input.type === 'password';
  // Souris / doigt : le focus est resté dans le champ (mousedown annulé) → on conserve la position du
  // curseur, que certains navigateurs réinitialisent au changement de type.
  // Clavier : le focus reste sur le bouton (Entrée / Espace peuvent être répétés).
  const fieldFocused = document.activeElement === input;
  let start = null;
  let end = null;
  try {
    start = input.selectionStart;
    end = input.selectionEnd;
  } catch {
    /* type sans sélection */
  }
  setPasswordVisibility(input, visible);
  if (fieldFocused && start !== null && end !== null) {
    try {
      input.setSelectionRange(start, end);
    } catch {
      /* ignoré */
    }
  }
}

export function enhancePasswordInput(input) {
  if (!(input instanceof HTMLInputElement)) return;
  if (input.dataset[ENHANCED] === '1' || isExcluded(input)) return;
  if (input.type !== 'password') return;
  const parent = input.parentNode;
  if (!parent) return;
  input.dataset[ENHANCED] = '1';

  const wrapper = document.createElement('span');
  wrapper.className = 'pw-field';
  // Le champ garde sa place dans une ligne flexible (ex. champ + bouton « Aléatoire »).
  if (input.style.flex) {
    wrapper.style.flex = input.style.flex;
    input.style.flex = '';
  }
  parent.insertBefore(wrapper, input);
  wrapper.appendChild(input);
  input.classList.add('pw-field-input');

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pw-toggle-btn';
  if (input.id) button.setAttribute('aria-controls', input.id);
  render(button, false);
  // mousedown / pointerdown : ne pas retirer le focus du champ (le curseur reste en place).
  button.addEventListener('mousedown', (e) => e.preventDefault());
  button.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') e.preventDefault();
  });
  button.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggle(input);
  });
  wrapper.appendChild(button);
}

function enhanceWithin(root) {
  if (!root || root.nodeType !== 1) return;
  if (root.matches?.('input[type="password"]')) enhancePasswordInput(root);
  root.querySelectorAll?.('input[type="password"]').forEach(enhancePasswordInput);
}

function remaskForm(form) {
  form?.querySelectorAll?.('input[data-pw-toggle="1"]').forEach((input) => setPasswordVisibility(input, false));
}

function init() {
  if (window.__restoPasswordToggle) return;
  window.__restoPasswordToggle = true;
  enhanceWithin(document.body);
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      m.addedNodes.forEach(enhanceWithin);
    }
  }).observe(document.body, { childList: true, subtree: true });
  // Phase de capture : le champ est remasqué avant tout traitement de la soumission.
  document.addEventListener('submit', (e) => remaskForm(e.target), true);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}

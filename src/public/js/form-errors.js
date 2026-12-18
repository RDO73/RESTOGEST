/**
 * Erreurs de saisie affichées SOUS le champ concerné : mécanisme unique pour tous les formulaires.
 *
 * Fonctionnement automatique (aucun code à écrire par formulaire) :
 * - à l'envoi d'un formulaire, les contrôles simples sont vérifiés avant tout appel au serveur :
 *   champ obligatoire, format d'e-mail, longueur minimale / maximale, nombres (min, max, positif),
 *   format (pattern), confirmation identique (data-match). En cas d'erreur, l'envoi est bloqué, chaque
 *   champ affiche son message, le curseur va sur le premier champ en erreur et la page défile jusqu'à lui ;
 * - les erreurs renvoyées par le serveur (`fields: [{ field, message }]`) sont rattachées au champ du
 *   formulaire envoyé (attribut data-field, name ou id), et la notification en haut d'écran n'est alors
 *   pas affichée en double ;
 * - le message disparaît dès que le champ est corrigé ;
 * - accessibilité : aria-invalid="true" et aria-describedby relient le message au champ.
 *
 * Attributs facultatifs sur un champ :
 *   data-field="sellingPrice price"  noms des champs côté serveur (séparés par des espaces)
 *   data-match="#autre-champ"         doit être identique à un autre champ (data-match-message)
 *   data-min-exclusive="0"            nombre strictement supérieur à la valeur
 *   data-max-message / data-min-message / data-pattern-message / data-required-message : message dédié
 *   data-error-anchor (sur un conteneur) : le message s'affiche après ce conteneur
 * Sur un formulaire : data-validate="off" désactive le contrôle automatique.
 */
import { setFieldErrorReporter } from './api.js';

const ERROR_CLASS = 'field-error';
const INVALID_CLASS = 'is-invalid';
const ACTIVE_FORM_TTL_MS = 30000;

let activeForm = null;
let activeFormAt = 0;
let errorSeq = 0;

const fmtNum = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString('fr-FR', { maximumFractionDigits: 3 }).replace(/[\u202F\u2009]/g, '\u00A0') : String(v);
};

function isCheckable(el) {
  return el.type === 'checkbox' || el.type === 'radio';
}

function isValidatable(el) {
  if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) return false;
  if (el.disabled || el.type === 'hidden' || el.type === 'submit' || el.type === 'button' || el.type === 'reset') return false;
  if (el.closest('[hidden], .hidden')) return false;
  // Champ non affiché (onglet replié, section masquée) : non contrôlé.
  if (el.getClientRects().length === 0 && el.type !== 'file') return false;
  return true;
}

/** Message d'erreur en français pour un champ, ou '' s'il est valide. */
export function validateField(el) {
  const ds = el.dataset;
  const value = isCheckable(el) ? '' : String(el.value ?? '');
  const trimmed = value.trim();
  const v = el.validity;

  // Obligatoire (un texte fait uniquement d'espaces est considéré vide)
  if (el.required) {
    const missing = isCheckable(el) ? !el.checked : el.type === 'file' ? !(el.files && el.files.length) : trimmed === '';
    if (missing) {
      if (ds.requiredMessage) return ds.requiredMessage;
      if (el.type === 'checkbox') return 'Cochez cette case pour continuer.';
      if (el.tagName === 'SELECT' || el.type === 'radio') return 'Choisissez une option.';
      if (el.type === 'file') return 'Choisissez un fichier.';
      return 'Ce champ est obligatoire.';
    }
  }
  if (isCheckable(el) || trimmed === '') {
    if (v && v.badInput) return 'Saisissez un nombre valide.';
    return '';
  }

  if (el.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed)) {
    return 'Adresse e-mail invalide (ex. nom@domaine.com).';
  }
  if (el.type === 'url' && v && v.typeMismatch) return 'Adresse web invalide (ex. https://…).';

  // Longueurs (contrôlées ici : le navigateur ne les signale pas pour une valeur remplie par script)
  const minLen = Number(el.getAttribute('minlength'));
  if (minLen > 0 && value.length < minLen) {
    return ds.minlengthMessage || `Au moins ${minLen} caractère${minLen > 1 ? 's' : ''} (actuellement ${value.length}).`;
  }
  const maxLen = Number(el.getAttribute('maxlength'));
  if (maxLen > 0 && value.length > maxLen) return `${maxLen} caractères au maximum.`;

  if (el.type === 'number' || ds.numeric !== undefined) {
    if (v && v.badInput) return 'Saisissez un nombre valide.';
    const num = Number(value.replace(',', '.'));
    if (!Number.isFinite(num)) return 'Saisissez un nombre valide.';
    const min = el.getAttribute('min');
    if (min !== null && min !== '' && num < Number(min)) {
      if (ds.minMessage) return ds.minMessage;
      return Number(min) === 0 ? 'Saisissez un nombre positif ou nul.' : `La valeur doit être au moins ${fmtNum(min)}.`;
    }
    if (ds.minExclusive !== undefined && !(num > Number(ds.minExclusive))) {
      if (ds.minMessage) return ds.minMessage;
      return Number(ds.minExclusive) === 0 ? 'Saisissez un nombre strictement positif.' : `La valeur doit être supérieure à ${fmtNum(ds.minExclusive)}.`;
    }
    if (ds.nonzero !== undefined && num === 0) return ds.nonzeroMessage || 'La valeur ne peut pas être nulle.';
    const max = el.getAttribute('max');
    if (max !== null && max !== '' && num > Number(max)) {
      return ds.maxMessage || `La valeur ne doit pas dépasser ${fmtNum(max)}.`;
    }
    if (el.type === 'number' && v && v.stepMismatch) {
      const step = el.getAttribute('step');
      return Number(step) === 1 ? 'Saisissez un nombre entier.' : `Arrondissez au pas de ${fmtNum(step)}.`;
    }
  }

  if (v && v.patternMismatch) return ds.patternMessage || el.getAttribute('title') || 'Format invalide.';

  if (ds.match) {
    const other = el.form?.querySelector(ds.match) || document.querySelector(ds.match);
    if (other && other.value !== value) return ds.matchMessage || 'Les deux mots de passe ne correspondent pas.';
  }
  return '';
}

/** Conteneur après lequel placer le message (sous le champ, sans casser une ligne champ + bouton). */
function anchorFor(el) {
  const explicit = el.closest('[data-error-anchor]');
  if (explicit && explicit !== el.form && (!el.form || el.form.contains(explicit))) return explicit;
  let node = el.closest('.pw-field') || el;
  if (isCheckable(el)) node = el.closest('label') || node;
  // Remonter les lignes horizontales (champ + bouton côte à côte) jusqu'au premier bloc vertical.
  while (node.parentElement && node.parentElement !== el.form && node.parentElement !== document.body) {
    const cs = getComputedStyle(node.parentElement);
    const rowFlex = cs.display.includes('flex') && !cs.flexDirection.startsWith('column');
    if (!rowFlex) break;
    node = node.parentElement;
  }
  return node;
}

export function setFieldError(el, message) {
  if (!el) return;
  clearFieldError(el);
  const id = `${el.id || 'champ'}-err-${++errorSeq}`;
  const msg = document.createElement('div');
  msg.className = ERROR_CLASS;
  msg.id = id;
  msg.setAttribute('aria-live', 'polite');
  msg.textContent = message;
  const anchor = anchorFor(el);
  const parent = anchor.parentElement;
  if (parent) {
    const cs = getComputedStyle(parent);
    if (cs.display.includes('flex') && !cs.flexDirection.startsWith('column')) parent.classList.add('has-field-error-row');
  }
  anchor.insertAdjacentElement('afterend', msg);
  el.classList.add(INVALID_CLASS);
  el.setAttribute('aria-invalid', 'true');
  const described = (el.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
  described.push(id);
  el.setAttribute('aria-describedby', described.join(' '));
  el.__fieldError = { id, el: msg, server: false };
}

export function clearFieldError(el) {
  const info = el?.__fieldError;
  if (!info) return;
  info.el.remove();
  const rest = (el.getAttribute('aria-describedby') || '').split(/\s+/).filter((x) => x && x !== info.id);
  if (rest.length) el.setAttribute('aria-describedby', rest.join(' '));
  else el.removeAttribute('aria-describedby');
  el.classList.remove(INVALID_CLASS);
  el.removeAttribute('aria-invalid');
  el.__fieldError = null;
}

export function clearFormErrors(form) {
  form?.querySelectorAll(`.${INVALID_CLASS}`).forEach((el) => clearFieldError(el));
  form?.querySelectorAll(`.${ERROR_CLASS}`).forEach((m) => m.remove());
}

function focusFirst(el) {
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
  const r = el.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight;
  // Mobile : clavier et barres fixes réduisent la zone visible → on centre le champ s'il n'est pas bien visible.
  if (r.top < 80 || r.bottom > vh - 100) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

/** Contrôle tout le formulaire ; renvoie true si valide. */
export function validateForm(form) {
  clearFormErrors(form);
  let first = null;
  const seenRadio = new Set();
  for (const el of form.elements) {
    if (!isValidatable(el)) continue;
    if (el.type === 'radio') {
      if (seenRadio.has(el.name)) continue;
      seenRadio.add(el.name);
    }
    const message = validateField(el);
    if (message) {
      setFieldError(el, message);
      if (!first) first = el;
    }
  }
  if (first) focusFirst(first);
  return !first;
}

function fieldNameCandidates(name) {
  const parts = String(name).split('.');
  const out = [String(name)];
  if (parts.length > 1) out.push(parts[parts.length - 1], parts[0]);
  return out;
}

function findField(form, name) {
  for (const n of fieldNameCandidates(name)) {
    const esc = window.CSS && CSS.escape ? CSS.escape(n) : n;
    const el =
      Array.from(form.querySelectorAll('[data-field]')).find((x) => x.dataset.field.split(/\s+/).includes(n)) ||
      form.querySelector(`[name="${esc}"]`) ||
      form.querySelector(`#${esc}`);
    if (el && isValidatable(el)) return el;
  }
  return null;
}

/** Affiche des erreurs serveur sous les champs du formulaire ; renvoie le nombre de champs trouvés. */
export function showFieldErrors(form, fields) {
  if (!form || !Array.isArray(fields)) return 0;
  let first = null;
  let matched = 0;
  for (const f of fields) {
    const el = findField(form, f.field);
    if (!el || el.__fieldError) continue;
    setFieldError(el, f.message);
    el.__fieldError.server = true;
    matched++;
    if (!first) first = el;
  }
  if (first) focusFirst(first);
  return matched;
}

function currentForm() {
  if (!activeForm || !activeForm.isConnected || Date.now() - activeFormAt > ACTIVE_FORM_TTL_MS) return null;
  return activeForm;
}

function onSubmit(e) {
  const form = e.target;
  if (!(form instanceof HTMLFormElement) || form.dataset.validate === 'off') return;
  if (!validateForm(form)) {
    e.preventDefault();
    e.stopImmediatePropagation();
    return;
  }
  activeForm = form;
  activeFormAt = Date.now();
}

function onEdit(e) {
  const el = e.target;
  if (!el || !(el instanceof Element)) return;
  const scope = el.form || el.closest('[data-error-scope]') || document;
  if (el.__fieldError) {
    // Erreur serveur : effacée dès la modification ; erreur de saisie : effacée dès que le champ est correct.
    const message = el.__fieldError.server ? '' : validateField(el);
    if (!message) clearFieldError(el);
    else if (el.__fieldError.el.textContent !== message) el.__fieldError.el.textContent = message;
  }
  // Le champ de confirmation dépend du champ d'origine.
  scope.querySelectorAll('[data-match]').forEach((other) => {
    if (other !== el && other.__fieldError && !other.__fieldError.server && !validateField(other)) clearFieldError(other);
  });
  // Un bouton radio corrige tout le groupe.
  // Un choix dans un groupe (boutons radio ou cases d'un même groupe) corrige tout le groupe.
  if (isCheckable(el) && el.name) {
    scope.querySelectorAll(`input[name="${CSS.escape(el.name)}"]`).forEach((r) => r !== el && r.__fieldError && clearFieldError(r));
  }
}

function disableNativeBubbles(root) {
  if (!root || root.nodeType !== 1) return;
  if (root.tagName === 'FORM') root.noValidate = true;
  root.querySelectorAll?.('form').forEach((f) => (f.noValidate = true));
}

function init() {
  if (window.__restoFormErrors) return;
  window.__restoFormErrors = true;
  // Accès pour les scripts non modulaires (menu QR public).
  window.RestoFormErrors = { setFieldError, clearFieldError, clearFormErrors, showFieldErrors, validateField, focusField: focusFirst };
  disableNativeBubbles(document.body);
  new MutationObserver((mutations) => {
    for (const m of mutations) m.addedNodes.forEach(disableNativeBubbles);
  }).observe(document.body, { childList: true, subtree: true });
  document.addEventListener('submit', onSubmit, true);
  document.addEventListener('input', onEdit, true);
  document.addEventListener('change', onEdit, true);
  setFieldErrorReporter((err) => {
    const form = currentForm();
    if (!form || !Array.isArray(err?.fields) || !err.fields.length) return false;
    return showFieldErrors(form, err.fields) > 0;
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();

// Mode lecture seule (essai ou abonnement échu) : verrouillage central des commandes d'écriture.
// Le serveur reste la seule autorité (403 SUBSCRIPTION_EXPIRED_READ_ONLY) ; ce module évite seulement
// de proposer à l'écran des actions qui seront refusées.
//
// Restent actifs : consultation, filtres, recherches, exports, impressions (Z, tickets, QR), l'écran
// Abonnement (paiement, facturation), la bascule PIN, la déconnexion, la clôture d'une caisse déjà ouverte
// et, depuis l'étape 3, la suspension d'un compte, « Déconnecter partout » et le changement de mot de passe.

export const READONLY_LOCK_MESSAGE =
  'Abonnement échu : régularisez votre abonnement pour reprendre les saisies.';

/** Formulaires dont l'envoi reste permis en lecture seule (le serveur les accepte). */
export const READONLY_ALLOWED_FORMS = Object.freeze([
  'cash-close-form', // clôture d'une caisse déjà ouverte (décision du 14/12/2026)
  'pin-switch-form', // bascule PIN : simple changement d'utilisateur
  'form-saas-wizard', // paiement de l'abonnement
  'form-sub-company-settings', // paramètres de facturation (pays, devise, WhatsApp)
  'forgot-password-form',
  'complete-reset-pw-form',
  'change-password-form', // Étape 3 : changer son mot de passe reste possible
  'staff-suspend-form', // Étape 3 (E5) : suspendre un compte est une action de sécurité
]);

/** Boutons d'action directe (hors formulaire) qui écrivent ou ouvrent un formulaire d'écriture. */
export const READONLY_WRITE_ACTION_SELECTORS = Object.freeze([
  // Équipe
  // Étape 3 (E5) : la suspension reste permise ; seule la réactivation est verrouillée.
  '[data-staff-toggle][data-next-active="true"]', '[data-staff-pin]', '[data-staff-edit]', '[data-staff-delete]',
  // Catalogue, recettes, fournisseurs, clients
  '[data-edit-product]', '[data-delete-product]', '[data-edit-category]', '[data-delete-category]',
  '[data-edit-recipe]', '[data-delete-recipe]', '[data-edit-supplier]', '[data-delete-supplier]',
  '[data-cust-edit]', '[data-apply-starter-pack]', '#btn-catalog-starter-packs', '#btn-catalog-csv-import',
  '#btn-csv-confirm-import', '#btn-prod-photo-clear', '#btn-pe-photo-del', '#btn-re-add-ing', '#btn-add-ing-row',
  // Caisse enregistreuse (POS) et ventes
  '[data-pos-add]', '[data-cart-plus]', '[data-cart-minus]', '[data-step-item]', '[data-quick-cash]',
  '[data-open-table]', '[data-open-pos-table]', '[data-pos-table-sale]', '[data-bill-table]',
  '[data-cancel-sale]', '[data-del-sale-item]', '[data-del-sale-payment]',
  '#btn-new-sale', '#btn-save-pending-sale', '#btn-express-checkout', '#btn-partial-payment',
  '#btn-clear-draft-cart', '#btn-pos-open-cash',
  // Achats
  '[data-del-purch-item]', '#btn-receive-purch', '#btn-cancel-purch',
  // Tables, menu QR, commandes QR
  '[data-toggle-qr-table]', '[data-regen-qr]', '[data-delete-qr-table]', '[data-close-table-session]',
  '[data-resolve-sr]', '[data-qro-status]', '[data-next-status]', '[data-qro-reject]', '[data-qro-pay]',
  '[data-del-opt-group]', '#btn-confirm-del-table',
]);

const WRITE_ACTION_SELECTOR = READONLY_WRITE_ACTION_SELECTORS.join(',');
// Dans un formulaire d'écriture, tous ses boutons sont verrouillés (envoi, choix du moyen de paiement,
// aides de saisie) : le formulaire apparaît grisé d'un bloc ; ses champs restent lisibles.
const SUBMIT_SELECTOR = 'form button, form input[type="submit"], form input[type="button"]';
const LOCKED_CLASS = 'ro-locked';

function isAllowedForm(form) {
  return Boolean(form && form.id && READONLY_ALLOWED_FORMS.includes(form.id));
}

function lockControl(el) {
  if (el.classList.contains(LOCKED_CLASS)) return;
  el.classList.add(LOCKED_CLASS);
  el.setAttribute('aria-disabled', 'true');
  el.dataset.roPrevTitle = el.getAttribute('title') ?? '';
  el.setAttribute('title', READONLY_LOCK_MESSAGE);
}

function unlockControl(el) {
  if (!el.classList.contains(LOCKED_CLASS)) return;
  el.classList.remove(LOCKED_CLASS);
  el.removeAttribute('aria-disabled');
  const prev = el.dataset.roPrevTitle;
  if (prev) el.setAttribute('title', prev);
  else el.removeAttribute('title');
  delete el.dataset.roPrevTitle;
}

function unlockTree(root) {
  root.querySelectorAll(`.${LOCKED_CLASS}`).forEach(unlockControl);
  root.querySelectorAll('form[data-ro-locked]').forEach((f) => f.removeAttribute('data-ro-locked'));
}

function lockTree(root) {
  root.querySelectorAll('form').forEach((form) => {
    if (isAllowedForm(form)) form.removeAttribute('data-ro-locked');
    else form.setAttribute('data-ro-locked', '1');
  });
  root.querySelectorAll(`${WRITE_ACTION_SELECTOR}, ${SUBMIT_SELECTOR}`).forEach((el) => {
    const form = el.closest('form');
    if (form && isAllowedForm(form) && !el.matches(WRITE_ACTION_SELECTOR)) {
      unlockControl(el);
      return;
    }
    lockControl(el);
  });
}

/**
 * Installe le verrouillage.
 * @param {object} opts
 * @param {() => boolean} opts.isActive      lecture seule en vigueur (jamais pour la démo)
 * @param {() => boolean} opts.isExemptRoute écran exempté (Abonnement)
 * @param {() => void}    opts.onBlocked     affiche la fenêtre « Régulariser mon abonnement »
 * @param {string[]}      opts.rootIds       conteneurs surveillés (contenu principal, fenêtre modale)
 * @param {string}        opts.mainRootId    conteneur soumis à l'exemption d'écran
 */
export function installReadOnlyLock({ isActive, isExemptRoute, onBlocked, rootIds, mainRootId }) {
  let scheduled = false;

  const apply = () => {
    scheduled = false;
    for (const id of rootIds) {
      const root = document.getElementById(id);
      if (!root) continue;
      if (!isActive() || (id === mainRootId && isExemptRoute())) unlockTree(root);
      else lockTree(root);
    }
  };

  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    (window.requestAnimationFrame || setTimeout)(apply);
  };

  // Clic sur une commande verrouillée : rien ne part, la fenêtre explique quoi faire.
  document.addEventListener(
    'click',
    (e) => {
      const locked = e.target?.closest?.(`.${LOCKED_CLASS}`);
      if (!locked || !isActive()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onBlocked();
    },
    true
  );
  // Envoi par la touche Entrée d'un formulaire verrouillé.
  document.addEventListener(
    'submit',
    (e) => {
      const form = e.target;
      if (!isActive() || !form?.hasAttribute?.('data-ro-locked')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onBlocked();
    },
    true
  );

  const observer = new MutationObserver(schedule);
  for (const id of rootIds) {
    const root = document.getElementById(id);
    if (root) observer.observe(root, { childList: true, subtree: true });
  }

  apply();
  return { apply };
}

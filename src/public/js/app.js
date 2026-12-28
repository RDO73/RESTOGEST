import {
  apiFetch,
  currencyLabel,
  esc,
  fmtDate,
  fmtMoney,
  fmtQty,
  getToken,
  isConnectionLossError,
  phoneDial,
  phoneExample,
  probeServerConnection,
  roleLabel,
  setOnUnauthorized,
  setToken,
  showToast,
} from './api.js';
import {
  playQrNotificationSound,
  renderTablesAndQrModule,
  bindTablesAndQrModule,
  renderQrOrdersAndKdsModule,
  bindQrOrdersAndKdsModule,
  renderSubscriptionModuleV12,
  bindSubscriptionModuleV12,
} from './qr-and-saas-ui.js';
import {
  renderStaffModule,
  bindStaffModule,
  renderCustomersModule,
  bindCustomersModule,
} from './staff-ui.js';
import { renderIllustratedEmptyState } from './illustrations.js';
import { installConnectionWatch, isConnectionLost, retryUntilConnected, savePosCart, loadPosCart, clearPosCart, setConnectionLostDetail } from './connection-watch.js';
import { valueLabel, companyCountry, paymentChannelsFor, paymentMethodLabel, paymentBreakdownRows, expenseSourcesFor, expenseSourceLabel, EXPENSE_CATEGORY_SUGGESTIONS } from './labels.js';
import {
  productTypeLabel,
  isSellableProduct,
  isStockItem,
  isRecipeDish,
  unitLabel,
  unitOptionsHtml,
  DEFAULT_UNIT,
  categoryKind,
  CATEGORY_KIND_LABELS,
  recipeCost,
  feasiblePortions,
  normalizeSearch,
  unitFor,
  cleanIngredientName,
  ingredientExactKey,
  findSimilarIngredient,
  ingredientSuggestions,
} from './catalog-helpers.js';
import { applyMotionPreference, mark, take, onEnter, setEntering, countUpAll, fadeIn, noteOrderChanges } from './motion.js';
import {
  renderOverview,
  bindOverview,
  renderFinance,
  bindFinance,
  renderAudit,
  bindAudit,
  renderAccount,
  bindAccount,
  renderForcedPasswordChange,
  renderControlCenter,
  bindControlCenter,
  invalidateControlCenter,
} from './control-center.js';
import { installReadOnlyLock } from './read-only-lock.js';
import { cashOpeningConfirmThreshold, needsCashOpeningConfirmation } from './cash-opening.js';
import './password-toggle.js';
import './form-errors.js';
import './decimal-inputs.js';

const FLOOR_TABLES = [
  ...Array.from({ length: 12 }, (_, idx) => ({
    code: `T${idx + 1}`,
    name: `Table ${idx + 1}`,
    zone: 'Salle',
    seats: idx < 4 ? 2 : idx < 10 ? 4 : 6,
  })),
  { code: 'TER1', name: 'Terrasse 1', zone: 'Terrasse', seats: 4 },
  { code: 'TER2', name: 'Terrasse 2', zone: 'Terrasse', seats: 6 },
  { code: 'CPT1', name: 'Comptoir 1', zone: 'Comptoir', seats: 2 },
  { code: 'CPT2', name: 'Comptoir 2', zone: 'Comptoir', seats: 2 },
];

function getActiveFloorTables() {
  const liveTables = (state.qrTables || []).filter((t) => t.is_active !== false);
  return liveTables.length > 0 ? liveTables : FLOOR_TABLES;
}

/** Moyens de paiement du pays de l'établissement (Sénégal ou Guinée), même liste partout. */
function payCountry() {
  return companyCountry(state.company, CURRENCY());
}
function payChannels() {
  return paymentChannelsFor(payCountry());
}
function currentPayChannel() {
  const list = payChannels();
  return list.find((c) => c.id === state.payChannel) || list[0];
}

function createEmptyDraftCart() {
  return {
    serviceMode: 'dine_in',
    tableCode: '',
    tableName: '',
    tableState: 'occupied',
    customerName: '',
    customerPhone: '',
    deliveryZone: '',
    deliveryFee: 0,
    courierName: '',
    discountAmount: 0,
    // Lot C : client fidèle rattaché à la vente (facultatif), choisi par son téléphone ou son nom.
    customer: null,
    items: [],
  };
}

/** Panier de la caisse gardé sur l'appareil (articles + clé anti-doublon) : rien n'est perdu si la page est rechargée. */
/** Caisse, coupure pendant l'encaissement : deuxième ligne du bandeau « Connexion perdue ». */
const POS_SALE_NOT_CONFIRMED_MESSAGE =
  'La vente n’est pas encore confirmée. Le panier est gardé. Quand la connexion revient, appuyez de nouveau sur « Encaisser et finaliser » : aucun doublon ne sera créé.';

function persistPosCart() {
  savePosCart(state.company?.id, state.user?.id, state.draftCart);
}

const state = {
  health: null,
  connectionState: 'server_ok',
  isManualRefreshing: false,
  user: null,
  company: null,
  role: { code: 'owner', name: 'Propriétaire', isOwner: true, defaultRoute: 'dashboard', permissions: { all: true } },
  isDemo: false,
  // Étape 3 : espace, menu et page d'accueil calculés par le serveur (/api/auth/me).
  space: null,
  spaceLabel: '',
  nav: null,
  homeRoute: null,
  roles: [],
  notices: [],
  mustChangePassword: false,
  isRefreshing: false,
  refreshSeq: 0,
  appliedRefreshSeq: 0,
  subscriptionData: null,
  route: 'dashboard',
  dashboardPeriod: 'all',
  dashboardStartDate: '',
  dashboardEndDate: '',
  dashboardMetrics: null,
  subtabs: {
    catalog: 'products',
    purchases: 'orders',
    tables: 'floor',
    qrOrders: 'live',
  },
  tableZone: 'all',
  billingCycle: 'monthly',
  categories: [],
  products: [],
  posProducts: [],
  recipes: [],
  levels: [],
  alerts: [],
  invSummary: null,
  movements: [],
  suppliers: [],
  purchases: [],
  activePurchase: null,
  draftPurchaseRef: `ACH-${Date.now().toString().slice(-5)}`,
  sales: [],
  activeSale: null,
  draftCart: createEmptyDraftCart(),
  lastPosReceipt: null,
  isPosSubmitting: false,
  posTenderedOverride: null,
  prodDraftImageUrl: null,
  cashCurrent: null,
  cashSessions: [],
  expenses: [],
  customers: [],
  customerSearch: '',
  staffMembers: [],
  staffPresets: null,
  staffActivity: [],
  staffActivityUserFilter: '',
  lastCreatedStaff: null,
  qrTables: [],
  qrSettings: {},
  qrOptions: [],
  qrOrders: [],
  qrServiceRequests: [],
  qrAnalytics: null,
  qrAnalyticsPeriod: 'month',
  qrOrderStatusFilter: 'active',
  qrSoundEnabled: true,
  knownQrOrderIds: null,
  posFilter: { search: '', categoryId: '' },
  invFilter: { search: '', lowStockOnly: false },
  catalogKind: 'sale', // Lot B : « À vendre » / « Matières premières » / « Tout »
  payChannel: 'cash',
};

const ROUTE_META = {
  overview: { title: 'Vue d’ensemble', sub: 'Tous vos établissements en un coup d’œil' },
  finance: { title: 'Finances', sub: 'Chiffre d’affaires, remboursements, dépenses et solde par période' },
  audit: { title: 'Historique des actions', sub: 'Qui a fait quoi, quand et où : filtres et export' },
  account: { title: 'Mon compte', sub: 'Profil et mot de passe' },
  // Lot D (D5) : sous-titres courts, en mots simples (ils tiennent dans l'en-tête).
  dashboard: { title: 'Tableau de bord', sub: 'Ventes du jour et alertes' },
  tables: { title: 'Tables & QR Codes', sub: 'Plan de salle, QR codes et menu QR' },
  'qr-orders': { title: 'Commandes QR & Cuisine', sub: 'Commandes des clients, cuisine et encaissement' },
  pos: { title: 'Caisse & POS', sub: 'Prendre une commande et encaisser' },
  catalog: { title: 'Catalogue & Recettes', sub: 'Catégories, produits et recettes' },
  inventory: { title: 'Stocks & Alertes', sub: 'Quantités en stock, valeur et alertes', subNoCost: 'Quantités en stock et alertes' },
  purchases: { title: 'Achats & Fournisseurs', sub: 'Commandes aux fournisseurs et réception' },
  cash: { title: 'Trésorerie & Caisse', sub: 'Ouverture, dépenses et clôture de la caisse' },
  customers: { title: 'Fichier Clients', sub: 'Vos clients et leurs commandes' },
  staff: { title: 'Équipe & Employés', sub: 'Comptes de l’équipe et leurs droits' },
  subscription: { title: 'Abonnement & Licence', sub: 'Votre formule, vos paiements et vos factures' },
};

// Repli seulement (avant la première réponse de /api/auth/me) : la liste qui fait foi est state.nav.
const ROUTE_PERMISSIONS = {
  overview: ['__owner_only__'],
  finance: ['finance:read'],
  audit: ['audit:read', 'staff:manage'],
  account: [],
  dashboard: ['dashboard:read', 'reports:read'],
  tables: ['tables:read', 'tables:write'],
  'qr-orders': ['qr_orders:read', 'qr_orders:write'],
  pos: ['pos:read', 'pos:write', 'pos:pay'],
  catalog: ['catalog:read', 'catalog:write', 'recipes:read', 'recipes:write'],
  inventory: ['inventory:read', 'inventory:write'],
  purchases: ['purchases:read', 'purchases:write'],
  cash: ['cash:read', 'cash:write', 'expenses:read', 'expenses:write', 'reports:read'],
  customers: ['customers:read', 'customers:write'],
  staff: ['staff:manage'],
  subscription: ['settings:manage', 'subscription:manage'],
};

// Lot 1 / étape 1 : sans catalog:cost, le serveur renvoie null pour les coûts / PMP / valorisations.
function fmtCost(val, cur) {
  return val === null || val === undefined ? '—' : fmtMoney(val, cur);
}

/** Étape 3 : coûts, PMP et valorisations seulement avec le droit « prix de revient » (catalog:cost). */
function canSeeCosts() {
  return can('catalog:cost');
}

/**
 * Bandeau « Nouvelle version disponible — Recharger ».
 * La page connaît sa version (« ?v= » de app.js) ; elle la compare à celle du serveur au retour sur
 * l'onglet et toutes les 5 minutes. Jamais de rechargement automatique (une vente peut être en cours) :
 * l'utilisateur choisit le moment.
 */
const UI_VERSION = (() => {
  try {
    return new URL(import.meta.url).searchParams.get('v');
  } catch {
    return null;
  }
})();
const UPDATE_CHECK_MS = 5 * 60 * 1000;

function showUpdateBanner() {
  if (document.getElementById('update-banner')) return;
  const bar = document.createElement('div');
  bar.id = 'update-banner';
  bar.className = 'update-banner';
  bar.setAttribute('role', 'status');
  bar.innerHTML = `<span>Nouvelle version disponible</span>
    <button type="button" class="btn btn-primary btn-sm" id="update-banner-reload">Recharger</button>
    <button type="button" class="update-banner-close" id="update-banner-close" aria-label="Fermer">×</button>`;
  document.body.appendChild(bar);
  document.getElementById('update-banner-reload').addEventListener('click', () => window.location.reload());
  document.getElementById('update-banner-close').addEventListener('click', () => bar.remove());
}

async function checkForNewVersion() {
  if (!UI_VERSION || document.getElementById('update-banner')) return;
  try {
    // Fichier statique tenu à la même version que « ?v= » (contrôlé par tests/static-cache.test.ts)
    const res = await fetch('/app-version.json', { cache: 'no-store', credentials: 'omit' });
    if (!res.ok) return;
    const remote = (await res.json())?.version;
    if (remote && remote !== UI_VERSION) showUpdateBanner();
  } catch {
    // hors ligne ou serveur injoignable : on réessaiera plus tard
  }
}

function installUpdateBanner() {
  if (!UI_VERSION) return;
  setInterval(checkForNewVersion, UPDATE_CHECK_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkForNewVersion();
  });
  setTimeout(checkForNewVersion, 15000);
}

/** Étape 3 (comptage à l'aveugle) : montant de caisse masqué par le serveur avant la clôture. */
function fmtBlind(val, cur) {
  return val === null || val === undefined ? 'Masqué avant clôture' : fmtMoney(val, cur);
}

/** Montant déduit (remises, dépenses, remboursements) : « -1 500 FCFA », mais « 0 FCFA » sans signe quand c'est zéro. */
function fmtDeduction(val, cur) {
  if (val === null || val === undefined) return fmtBlind(val, cur);
  const amount = Math.abs(Number(val) || 0);
  return fmtMoney(amount, cur) === fmtMoney(0, cur) ? fmtMoney(0, cur) : `-${fmtMoney(amount, cur)}`;
}

/**
 * Plafond de remise contrôlé dès la saisie (le serveur garde sa propre vérification) :
 * jamais plus que le sous-total ; sans « sales:discount_override », 10 % du sous-total au maximum.
 */
const DEFAULT_MAX_DISCOUNT_PCT = 10;
function discountMaxAttrs(subtotal, cur) {
  const base = Math.max(0, Number(subtotal) || 0);
  if (can('sales:discount_override')) {
    return `max="${base}" data-max-message="${esc(`La remise ne peut pas dépasser le sous-total (${fmtMoney(base, cur)}).`)}"`;
  }
  const cap = Math.floor((base * DEFAULT_MAX_DISCOUNT_PCT) / 100 * 100) / 100;
  return `max="${cap}" data-max-message="${esc(`Remise limitée à ${DEFAULT_MAX_DISCOUNT_PCT} % (${fmtMoney(cap, cur)}) : au-delà, la validation d’un gérant est requise.`)}"`;
}

// Étape 3 : le serveur renvoie les droits effectifs déjà développés (permissions impliquées comprises) :
// plus de copie locale des règles d'implication.
function can(required) {
  const perms = state.role?.permissions || {};
  if (perms.all === true) return true;
  const list = Array.isArray(required) ? required : [required];
  return list.some((p) => perms[p] === true);
}

function canAccessRoute(route) {
  if (state.mustChangePassword) return route === 'account';
  if (Array.isArray(state.nav) && state.nav.length) return state.nav.includes(route);
  const req = ROUTE_PERMISSIONS[route];
  if (!req) return true;
  if (req.length === 0) return true;
  if (req[0] === '__owner_only__') return state.role?.permissions?.all === true;
  return can(req);
}

/** Étape 3 : applique le profil renvoyé par /api/auth/me (espace, menu, page d'accueil). */
function applyMeProfile(me) {
  if (!me) return;
  state.space = me.space || null;
  state.spaceLabel = me.spaceLabel || '';
  state.nav = Array.isArray(me.nav) ? me.nav : null;
  state.homeRoute = me.homeRoute || null;
  state.roles = Array.isArray(me.roles) ? me.roles : [];
  state.notices = Array.isArray(me.notices) ? me.notices : [];
  state.mustChangePassword = me.mustChangePassword === true;
  document.body.classList.toggle('must-change-password', state.mustChangePassword);
}

function getPreferredRoute() {
  if (state.mustChangePassword) return 'account';
  if (state.homeRoute && canAccessRoute(state.homeRoute)) return state.homeRoute;
  const def = state.role?.defaultRoute || 'dashboard';
  if (canAccessRoute(def)) return def;
  for (const r of ['overview', 'dashboard', 'pos', 'tables', 'qr-orders', 'inventory', 'cash', 'catalog', 'purchases', 'customers', 'staff', 'subscription', 'account']) {
    if (canAccessRoute(r)) return r;
  }
  return 'account';
}

async function withFormSubmit(form, task) {
  if (!form || form.dataset.submitting === '1') return;
  form.dataset.submitting = '1';
  const btn = form.querySelector('button[type="submit"]');
  const prevText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Enregistrement...';
  }
  try {
    await task();
  } catch (err) {
    showToast(err?.message || 'Erreur lors de l’enregistrement. Vos données saisies sont conservées.', 'error');
  } finally {
    delete form.dataset.submitting;
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }
}

// Saisie non enregistrée : une case d'un formulaire de l'écran, modifiée par la personne (événement réel,
// pas une valeur posée par le code) et différente de sa valeur affichée au rendu. Le rafraîchissement
// automatique ne redessine pas l'écran tant qu'il en reste une ; après un enregistrement (écran redessiné)
// ou « Annuler » (formulaire remis à zéro ou masqué), il reprend normalement.
const touchedFields = new WeakSet();
document.addEventListener(
  'input',
  (e) => { if (e.isTrusted && e.target?.form) touchedFields.add(e.target); },
  true
);
document.addEventListener(
  'change',
  (e) => { if (e.isTrusted && e.target?.form) touchedFields.add(e.target); },
  true
);
// Formulaire envoyé puis accepté par le serveur : ses cases ne comptent plus comme saisie en cours.
let lastSubmittedForm = null;
document.addEventListener('submit', (e) => { lastSubmittedForm = e.target; }, true);
window.addEventListener('restogest:write-ok', () => {
  if (!lastSubmittedForm) return;
  for (const el of lastSubmittedForm.elements || []) touchedFields.delete(el);
  lastSubmittedForm = null;
});
function fieldDiffersFromRender(el) {
  if (el.tagName === 'SELECT') {
    const opts = [...el.options];
    let def = opts.findIndex((o) => o.defaultSelected);
    if (def === -1) def = el.multiple ? -1 : 0;
    if (el.multiple) return opts.some((o) => o.selected !== o.defaultSelected);
    return el.selectedIndex !== def;
  }
  if (el.type === 'checkbox' || el.type === 'radio') return el.checked !== el.defaultChecked;
  if (el.type === 'file') return el.files && el.files.length > 0;
  return el.value !== el.defaultValue;
}
function hasUnsavedFormInput() {
  const main = document.getElementById('main-content');
  if (!main) return false;
  for (const form of main.querySelectorAll('form')) {
    if (form.matches('.cc-filters, [data-refresh-ok]')) continue; // filtres : appliqués aussitôt
    if (!form.getClientRects().length) continue; // formulaire masqué (« Annuler »)
    for (const el of form.elements) {
      if (!touchedFields.has(el) || el.disabled) continue;
      if (el.type === 'search' || el.type === 'hidden') continue;
      if (fieldDiffersFromRender(el)) return true;
    }
  }
  return false;
}

function isUserActivelyEditingForm() {
  if (hasUnsavedFormInput()) return true;
  const active = document.activeElement;
  if (!active) return false;
  const main = document.getElementById('main-content');
  if (!main || !main.contains(active)) return false;
  const tag = active.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

const CURRENCY = () => state.company?.currency || state.subscriptionData?.settings?.currency || state.subscriptionData?.company?.currency || 'XOF';

function statusBadge(status) {
  return `<span class="status-pill status-${esc(status)}">${esc(valueLabel(status))}</span>`;
}

/** Montant affiché d'une commande : note en cours pour une commande en attente (calculée par le serveur). */
function saleDisplayTotal(s) {
  if (s.status === 'pending' && s.live_total !== undefined && s.live_total !== null) return Number(s.live_total) || 0;
  return parseFloat(s.total_amount || 0) > 0 ? s.total_amount : s.subtotal || 0;
}

function methodLabel(m, ref = '') {
  return paymentMethodLabel(m, ref);
}

// -------------------------------------------------------------
// MÉTADONNÉES COMMANDES (TABLE, SERVICE, LIVRAISON)
// -------------------------------------------------------------
const META_PREFIX = 'RG_META:';

function parseSaleMeta(notes) {
  const defaults = {
    serviceMode: 'dine_in',
    tableCode: '',
    tableName: '',
    tableState: 'occupied',
    customerName: '',
    customerPhone: '',
    deliveryZone: '',
    deliveryFee: 0,
    courierName: '',
    freeNote: '',
  };
  if (!notes || typeof notes !== 'string') return defaults;
  if (notes.startsWith(META_PREFIX)) {
    try {
      const parsed = JSON.parse(notes.slice(META_PREFIX.length));
      return { ...defaults, ...parsed, deliveryFee: Number(parsed?.deliveryFee || 0) };
    } catch {
      return { ...defaults, freeNote: notes };
    }
  }
  return { ...defaults, freeNote: notes };
}

function serializeSaleMeta(meta) {
  const clean = {
    serviceMode: meta.serviceMode || 'dine_in',
    tableCode: meta.tableCode || '',
    tableName: meta.tableName || '',
    tableState: meta.tableState || 'occupied',
    customerName: meta.customerName || '',
    customerPhone: meta.customerPhone || '',
    deliveryZone: meta.deliveryZone || '',
    deliveryFee: Number(meta.deliveryFee || 0),
    courierName: meta.courierName || '',
    freeNote: meta.freeNote || '',
    // Vente d'une commande QR : le lien est gardé quand la caisse réécrit ces informations,
    // pour que le ticket montre « À emporter • prénom » comme « Commandes récentes ».
    ...(meta.qrOrderId ? { qrOrderId: meta.qrOrderId, qrOrderNumber: meta.qrOrderNumber || '' } : {}),
  };
  return `${META_PREFIX}${JSON.stringify(clean)}`;
}

function serviceModeSummary(meta) {
  if (meta.serviceMode === 'delivery') {
    return `Livraison${meta.deliveryZone ? ` (${meta.deliveryZone})` : ''}`;
  }
  if (meta.serviceMode === 'takeaway') {
    // Commande du QR du menu à emporter : le prénom dit à qui remettre le sac.
    if (meta.qrOrderId && !meta.tableCode && meta.customerName) return `À emporter • ${meta.customerName}`;
    return 'À emporter';
  }
  // Sur place sans table (commande du QR du menu) : le prénom dit au serveur à qui apporter la commande.
  if (!meta.tableCode && meta.customerName) {
    return ['Sur place', meta.tableName, meta.customerName].filter(Boolean).join(' • ');
  }
  return meta.tableName ? `Sur place • ${meta.tableName}` : 'Sur place';
}

function cleanWaDigits(phone) {
  return String(phone || '').replace(/[^0-9]/g, '');
}

// -------------------------------------------------------------
// MODALE, DRAWER & NAVIGATION
// -------------------------------------------------------------
/** Lot C : seul le propriétaire, dans son espace (pas sur la tablette de l'espace employé). */
function canSeeDrawerAmount() {
  return state.role?.isOwner === true && state.space !== 'staff' && !!state.cashCurrent;
}

async function showDrawerAmount() {
  if (!canSeeDrawerAmount()) return;
  const cur = CURRENCY();
  try {
    const res = await apiFetch('/api/cash/sessions/current/drawer');
    const d = res?.data;
    if (!d) {
      showToast('La caisse est fermée.', 'info');
      return;
    }
    const time = new Date(d.asOf).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    openModal(
      'Caisse ouverte',
      `<div class="drawer-amount">
        <p class="muted-text" style="margin:0;">Espèces qui doivent être dans la caisse à ${esc(time)}</p>
        <p class="drawer-amount-value mono" id="drawer-amount-value">${esc(fmtMoney(d.expectedCashInDrawer, cur))}</p>
        <p class="muted-text" style="margin:0;">Fond de caisse : ${esc(fmtMoney(d.openingAmount, cur))}</p>
        <p class="muted-text" style="margin:10px 0 0;font-size:12.5px;">Visible par vous seul. Vos employés ne le voient pas, et il n’apparaît pas sur le Z en cours (WhatsApp, e-mail, impression).</p>
      </div>`
    );
    // La touche Échap ferme cette fenêtre, comme toutes les autres (js/back-nav.js).
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openModal(title, html) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = html;
  document.getElementById('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('modal-backdrop').classList.add('hidden');
  document.getElementById('modal-body').innerHTML = '';
}

const DEMO_CASH_OPENING = 50000;
/** Message honnête après une réinitialisation de la démo : ce qui a été supprimé, la caisse, ce qui reste. */
function demoResetMessage(summary, cur) {
  if (!summary) return 'La démonstration vient d’être réinitialisée par un autre visiteur.';
  const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
  const removed = [
    summary.pendingSales ? plural(summary.pendingSales, 'ticket en attente', 'tickets en attente') : '',
    summary.openPurchases ? plural(summary.openPurchases, 'achat non réceptionné', 'achats non réceptionnés') : '',
    summary.qrOrders ? plural(summary.qrOrders, 'commande QR', 'commandes QR') : '',
    summary.serviceRequests ? plural(summary.serviceRequests, 'appel de table', 'appels de table') : '',
  ].filter(Boolean);
  const parts = ['Démo réinitialisée.', removed.length ? `Supprimé : ${removed.join(', ')}.` : 'Rien en cours à supprimer.', 'Carte d’origine remise.'];
  if (summary.cashClosed) {
    const c = summary.cashClosed;
    parts.push(c.difference === 0
      ? `Caisse clôturée à ${fmtMoney(c.counted, cur)} (écart 0).`
      : `Caisse négative remise à zéro : attendu ${fmtMoney(c.expected, cur)}, compté ${fmtMoney(c.counted, cur)}. L’écart de ${fmtMoney(c.difference, cur)} n’est pas un vrai excédent ; le rapport Z porte la mention « Clôture automatique de la démo ».`);
  }
  if (summary.newCashOpening) parts.push(`Nouvelle caisse ouverte avec ${fmtMoney(summary.newCashOpening, cur)}.`);
  parts.push('Les ventes encaissées, dépenses et achats réceptionnés restent visibles.');
  return parts.join(' ');
}

function confirmActionModal({ title, message, detailsHtml = '', confirmLabel = 'Confirmer', variant = 'danger', onConfirm }) {
  openModal(
    title,
    `<div class="form-stack">
      <p class="muted-text" style="line-height:1.6;">${esc(message)}</p>${detailsHtml}
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px;">
        <button type="button" id="btn-confirm-cancel" class="btn btn-outline">Annuler</button>
        <button type="button" id="btn-confirm-accept" class="btn btn-${esc(variant)}">${esc(confirmLabel)}</button>
      </div>
    </div>`
  );
  document.getElementById('btn-confirm-cancel')?.addEventListener('click', closeModal);
  document.getElementById('btn-confirm-accept')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-confirm-accept');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Traitement...';
    }
    try {
      await onConfirm();
      closeModal();
    } catch (err) {
      closeModal();
      showToast(err?.message || 'Action impossible pour le moment.', 'error');
    }
  });
}

function toggleSidebar(forceOpen) {
  const sb = document.getElementById('app-sidebar');
  const bd = document.getElementById('sidebar-backdrop');
  if (!sb || !bd) return;
  const open = typeof forceOpen === 'boolean' ? forceOpen : !sb.classList.contains('open');
  sb.classList.toggle('open', open);
  bd.classList.toggle('hidden', !open);
}

function switchAuthTab(tab) {
  document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.authTab === tab);
  });
  document.getElementById('login-form').classList.toggle('hidden', tab !== 'login');
  document.getElementById('register-form').classList.toggle('hidden', tab !== 'register');
}

// Reprise après actualisation : un repère « session ouverte » (aucune donnée, seulement « 1 ») permet à index.html
// de masquer la vitrine et d'afficher un écran de chargement dès le premier affichage ; l'écran en cours est
// mémorisé pour l'onglet. La session elle-même reste le cookie HttpOnly, vérifié par /api/auth/me.
const SESSION_HINT_KEY = 'rg-session';
const ROUTE_KEY = 'rg-route';
function setSessionHint(on) {
  try {
    if (on) localStorage.setItem(SESSION_HINT_KEY, '1');
    else {
      localStorage.removeItem(SESSION_HINT_KEY);
      sessionStorage.removeItem(ROUTE_KEY);
    }
  } catch {
    // stockage indisponible (navigation privée stricte) : la vitrine s'affiche simplement avant l'application
  }
  document.documentElement.classList.remove('rg-resume');
}
function rememberRoute(route) {
  try { sessionStorage.setItem(ROUTE_KEY, route); } catch { /* sans effet */ }
}
function savedRoute() {
  try { return sessionStorage.getItem(ROUTE_KEY); } catch { return null; }
}

// Historique de l'onglet (bouton « Retour ») : voir js/back-nav.js. Absent (script bloqué), tout fonctionne sans.
const backNav = window.RgBackNav || null;

// Déconnexion, session expirée ou visiteur : l'application et ses données quittent la page, et l'entrée
// courante devient l'accueil du site : « Retour » ne peut plus réafficher l'application (téléphone partagé).
function showAuthView() {
  setSessionHint(false);
  appShown = false;
  document.getElementById('auth-view').classList.remove('hidden');
  document.getElementById('app-view').classList.add('hidden');
  const main = document.getElementById('main-content');
  if (main) main.innerHTML = '';
  backNav?.replaceScreen({ rg: 'site' });
}

// « Retour » depuis l'application jusqu'à l'accueil du site : la session reste ouverte (aucune déconnexion,
// panier et vente en cours conservés) ; « Avance », « Tester la démo » ou « Connexion » y ramènent.
function showSiteKeepingSession() {
  document.documentElement.classList.remove('rg-resume');
  document.getElementById('auth-view').classList.remove('hidden');
  document.getElementById('app-view').classList.add('hidden');
}

// Retour dans l'application ouverte depuis l'accueil du site (session toujours valide).
async function resumeAppFromSite(route) {
  if (!appDataLoaded) {
    try {
      await refreshAllData({ force: true });
    } catch {
      // l'écran affichera son propre message d'erreur
    }
  }
  if (!getToken()) return;
  if (route && canAccessRoute(route)) state.route = route;
  showAppView();
}

function handleHistoryScreen(target) {
  if (target.rg === 'app') {
    if (!getToken()) return 'skip';
    const route = target.route && canAccessRoute(target.route) ? target.route : null;
    if (!appShown) {
      resumeAppFromSite(route);
      return 'shown';
    }
    if (route && route !== state.route) setRoute(route, { fromHistory: true });
    return 'shown';
  }
  if (target.rg === 'site' && appShown) {
    appShown = false;
    showSiteKeepingSession();
    // Repère de CETTE entrée : une actualisation ici garde l'accueil (et non une visite ordinaire du site).
    backNav?.replaceScreen({ rg: 'site', keep: true });
  }
  return 'shown';
}

// Étape 3 : barre mobile = 4 rubriques de l'espace (accueil en premier) + « Plus » (menu complet).
const MOBILE_NAV_LABELS = {
  overview: 'Vue',
  dashboard: 'Accueil',
  finance: 'Finances',
  pos: 'POS',
  tables: 'Tables',
  'qr-orders': 'Cuisine',
  cash: 'Caisse',
  catalog: 'Catalogue',
  inventory: 'Stocks',
  purchases: 'Achats',
  customers: 'Clients',
  staff: 'Équipe',
  audit: 'Historique',
  subscription: 'Abonnement',
  account: 'Compte',
};
const MOBILE_NAV_PRIORITY = ['overview', 'dashboard', 'pos', 'tables', 'qr-orders', 'cash', 'inventory', 'finance', 'staff', 'catalog', 'purchases', 'customers', 'audit', 'subscription'];
const MORE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';

function renderMobileNav() {
  const bar = document.querySelector('.mobile-bottom-nav');
  if (!bar) return;
  const allowed = MOBILE_NAV_PRIORITY.filter((r) => canAccessRoute(r));
  const home = getPreferredRoute();
  const picks = [home, ...allowed.filter((r) => r !== home)].filter((r) => r !== 'account').slice(0, 4);
  const signature = `${picks.join(',')}|${state.route}`;
  if (bar.dataset.signature === signature) return;
  bar.dataset.signature = signature;
  bar.innerHTML =
    picks
      .map((r) => {
        const icon = document.querySelector(`.nav-list .nav-item[data-route="${r}"] svg`)?.outerHTML || MORE_ICON;
        return `<button class="mobile-nav-item ${r === state.route ? 'active' : ''}" data-mobile-route="${esc(r)}" type="button">${icon}<span>${esc(MOBILE_NAV_LABELS[r] || r)}</span></button>`;
      })
      .join('') +
    `<button class="mobile-nav-item" data-mobile-more="1" type="button" aria-label="Plus de rubriques">${MORE_ICON}<span>Plus</span></button>`;
  bar.style.setProperty('--mobile-nav-cols', String(picks.length + 1));
  if (!bar.dataset.bound) {
    bar.dataset.bound = '1';
    bar.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.mobileMore) toggleSidebar(true);
      else if (btn.dataset.mobileRoute) setRoute(btn.dataset.mobileRoute);
    });
  }
}

function applyRoleNavigation() {
  renderMobileNav();
  document.querySelectorAll('.nav-item').forEach((el) => {
    const r = el.dataset.route;
    if (!r) return;
    const allowed = canAccessRoute(r);
    el.classList.toggle('hidden', !allowed);
    el.classList.toggle('active', r === state.route);
  });
  const soundBtn = document.getElementById('btn-toggle-qr-sound');
  if (soundBtn) soundBtn.classList.toggle('hidden', !can(['qr_orders:read', 'qr_orders:write']));
  const cashPill = document.getElementById('cash-status-pill');
  if (cashPill) cashPill.classList.toggle('hidden', !can(['cash:read', 'cash:write', 'reports:read']));
}

let appShown = false;
let appDataLoaded = false;
function showAppView() {
  appShown = true;
  appDataLoaded = true;
  document.getElementById('auth-modal-backdrop')?.classList.add('hidden');
  document.body.style.overflow = '';
  document.getElementById('auth-view').classList.add('hidden');
  document.getElementById('app-view').classList.remove('hidden');
  if (!canAccessRoute(state.route)) {
    state.route = getPreferredRoute();
  }
  setSessionHint(true);
  rememberRoute(state.route);
  // Entrée dans l'application : une entrée d'historique au-dessus de l'accueil du site
  // (sur une entrée déjà « application », après actualisation, elle est seulement mise à jour).
  const here = backNav?.current();
  if (backNav) {
    if (here?.rg === 'app') backNav.replaceScreen({ rg: 'app', route: state.route });
    else {
      if (!here) backNav.replaceScreen({ rg: 'site' });
      backNav.pushScreen({ rg: 'app', route: state.route });
    }
  }
  applyRoleNavigation();
  renderChrome();
  renderRoute();
}

function setRoute(route, { fromHistory = false } = {}) {
  if (!canAccessRoute(route)) {
    showToast('Votre rôle ne dispose pas des autorisations pour accéder à cette rubrique.', 'warning');
    return;
  }
  state.route = route;
  rememberRoute(route);
  toggleSidebar(false); // d'abord : l'entrée du menu ouvert est remplacée par celle du nouvel écran
  if (!fromHistory) backNav?.pushScreen({ rg: 'app', route });
  applyRoleNavigation();
  renderChrome();
  renderRoute();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

/**
 * Étape 2 — sélecteur d’établissement : affiché UNIQUEMENT quand la personne a plus d’un établissement
 * dans son organisation. Le serveur vérifie le droit, émet une nouvelle session et révoque l’ancienne.
 */
function renderEstablishmentSwitcher() {
  const list = Array.isArray(state.establishments) ? state.establishments : [];
  let select = document.getElementById('establishment-switcher');
  if (list.length <= 1 || state.isDemo) {
    if (select) select.remove();
    return;
  }
  if (!select) {
    const anchor = document.getElementById('sidebar-company-name');
    if (!anchor || !anchor.parentElement) return;
    select = document.createElement('select');
    select.id = 'establishment-switcher';
    select.className = 'establishment-switcher';
    select.setAttribute('aria-label', 'Changer d’établissement');
    select.addEventListener('change', async () => {
      const companyId = select.value;
      if (!companyId || companyId === state.company?.id) return;
      select.disabled = true;
      try {
        await apiFetch('/api/auth/switch-establishment', { method: 'POST', body: { companyId } });
        window.location.reload();
      } catch (err) {
        select.disabled = false;
        select.value = state.company?.id || '';
        showToast(err?.message || 'Changement d’établissement impossible.', 'error');
      }
    });
    anchor.parentElement.appendChild(select);
  }
  const signature = list.map((e) => `${e.id}|${e.name}`).join(';');
  if (select.dataset.signature !== signature) {
    select.innerHTML = list.map((e) => `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join('');
    select.dataset.signature = signature;
  }
  select.value = state.company?.id || '';
}

// -------------------------------------------------------------
// LECTURE SEULE (essai ou abonnement échu)
// -------------------------------------------------------------
let readOnlyLock = null;

function isSubscriptionReadOnlyMode() {
  if (state.isDemo || !state.user) return false;
  const sub = state.subscriptionData?.subscription || state.subscriptionStatus;
  return Boolean(sub?.isReadOnly);
}

function openReadOnlyBlockedModal() {
  const canManageBilling = can('settings:manage');
  openModal(
    'Mode lecture seule',
    `<div class="form-stack readonly-blocked-modal">
      <p style="line-height:1.6;margin:0;">
        <strong>Votre période d’essai ou votre abonnement est arrivé à échéance.</strong>
        Vos ventes, rapports Z, stocks et produits restent consultables et exportables, mais les nouvelles saisies sont suspendues.
      </p>
      <p class="muted-text" style="line-height:1.6;margin:0;">
        ${canManageBilling
          ? 'Régularisez votre abonnement pour reprendre les saisies. La clôture d’une caisse déjà ouverte reste possible.'
          : 'Demandez au propriétaire de l’établissement de régulariser l’abonnement. La clôture d’une caisse déjà ouverte reste possible.'}
      </p>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:4px;">
        <button type="button" id="btn-readonly-modal-close" class="btn btn-outline">Fermer</button>
        ${canManageBilling ? '<button type="button" id="btn-readonly-modal-go-sub" class="btn btn-danger">Régulariser mon abonnement</button>' : ''}
      </div>
    </div>`
  );
  document.getElementById('btn-readonly-modal-close')?.addEventListener('click', closeModal);
  document.getElementById('btn-readonly-modal-go-sub')?.addEventListener('click', () => {
    closeModal();
    setRoute('subscription');
  });
}

function renderChrome() {
  if (!canAccessRoute(state.route)) {
    state.route = getPreferredRoute();
  }
  applyRoleNavigation();
  const meta = ROUTE_META[state.route] || ROUTE_META.dashboard;
  document.getElementById('page-title').textContent = meta.title;
  const metaSub = meta.subNoCost && !canSeeCosts() ? meta.subNoCost : meta.sub;
  document.getElementById('page-subtitle').textContent = `${metaSub}${state.role?.name ? ` · Profil : ${state.role.name}` : ''}`;

  if (state.company && state.user) {
    document.getElementById('sidebar-company-name').textContent = `${state.company.name} (${currencyLabel(CURRENCY())})`;
    renderEstablishmentSwitcher();
    document.getElementById('user-fullname').textContent = state.user.full_name;
    document.getElementById('user-email').textContent = state.user.email;
    const roleBadgeEl = document.getElementById('user-role-badge');
    if (roleBadgeEl) {
      const roleName = roleLabel(state.role?.name) || 'Propriétaire';
      roleBadgeEl.textContent = state.spaceLabel && state.spaceLabel !== roleName ? `Espace ${state.spaceLabel} · ${roleName}` : roleName;
    }
    const initials = (state.user.full_name || 'RG')
      .split(/\s+/)
      .slice(0, 2)
      .map((s) => s[0]?.toUpperCase() || '')
      .join('');
    document.getElementById('user-avatar').textContent = initials || 'RG';
  }

  const cashPill = document.getElementById('cash-status-pill');
  if (cashPill && !cashPill.classList.contains('hidden')) {
    if (state.cashCurrent) {
      cashPill.className = 'status-pill status-open';
      // Comptage à l'aveugle : jamais de montant dans l'en-tête. Lot C : le propriétaire touche la
      // pastille pour voir les espèces attendues (seul endroit où ce montant apparaît avant la clôture).
      cashPill.textContent = 'Caisse ouverte';
      if (canSeeDrawerAmount()) {
        cashPill.classList.add('is-clickable');
        cashPill.setAttribute('role', 'button');
        cashPill.setAttribute('tabindex', '0');
        cashPill.title = 'Voir les espèces dans la caisse';
      } else {
        cashPill.removeAttribute('role');
        cashPill.removeAttribute('tabindex');
        cashPill.removeAttribute('title');
      }
    } else {
      cashPill.className = 'status-pill status-closed';
      cashPill.textContent = 'Caisse fermée';
    }
  }

  const licPill = document.getElementById('license-status-pill');
  // Étape 3 : l'abonnement ne concerne que le propriétaire (gérant et employés ne voient pas la pastille).
  if (licPill) licPill.classList.toggle('hidden', !can('subscription:manage'));
  if (licPill && can('subscription:manage')) {
    const sub = state.subscriptionData?.subscription || state.subscriptionStatus;
    if (sub?.isReadOnly || sub?.status === 'expired') {
      licPill.className = 'status-pill status-closed hide-xs';
      licPill.textContent = 'Abonnement terminé : consultation seule';
    } else if (sub?.status === 'active') {
      licPill.className = 'status-pill status-open hide-xs';
      licPill.textContent = `Formule : ${sub.plan_name || sub.planName || 'en cours'}`;
    } else if (sub?.status === 'trial') {
      licPill.className = 'status-pill status-pending hide-xs';
      const daysLeft = sub.daysRemaining ?? 14;
      licPill.textContent = `Essai gratuit : ${daysLeft > 1 ? `${daysLeft} jours` : daysLeft === 1 ? '1 jour' : 'dernier jour'}`;
    } else if (sub?.status === 'pending_payment' && state.subscriptionData?.lastRejection) {
      // Le dernier paiement a été refusé : ne pas laisser croire qu'il est encore en vérification.
      licPill.className = 'status-pill status-closed hide-xs';
      licPill.textContent = 'Paiement refusé';
    } else if (sub?.status === 'pending_payment') {
      licPill.className = 'status-pill status-pending hide-xs';
      licPill.textContent = 'Paiement en vérification';
    } else {
      licPill.className = 'status-pill status-neutral hide-xs';
      licPill.textContent = 'MyRestoGest';
    }
  }

  const readOnlyBanner = document.getElementById('readonly-subscription-banner');
  if (readOnlyBanner) {
    const sub = state.subscriptionData?.subscription || state.subscriptionStatus;
    if (!state.isDemo && sub?.isReadOnly) {
      readOnlyBanner.classList.remove('hidden');
      const canManageBilling = can('subscription:manage');
      readOnlyBanner.innerHTML = !canManageBilling
        ? `<div><strong>🔒 Mode lecture seule</strong> : les nouvelles saisies sont suspendues. Contactez le propriétaire pour renouveler l’abonnement.</div>`
        : `
        <div>
          <strong>🔒 Mode Lecture Seule — Période d’essai ou abonnement arrivé à échéance</strong> :
          vos ventes, rapports Z, stocks et produits restent intégralement consultables et exportables, mais les nouvelles saisies sont suspendues jusqu’à la régularisation de l’abonnement${canManageBilling ? '.' : ' par le propriétaire de l’établissement.'}
        </div>
        ${canManageBilling ? '<button id="btn-readonly-go-sub" type="button" class="btn btn-danger btn-sm">Régulariser mon abonnement</button>' : ''}
      `;
      document.getElementById('btn-readonly-go-sub')?.addEventListener('click', () => setRoute('subscription'));
    } else {
      readOnlyBanner.classList.add('hidden');
      readOnlyBanner.innerHTML = '';
    }
  }
  // L'état de l'abonnement a pu changer (régularisation, expiration) : verrouillage à jour.
  readOnlyLock?.apply();

  const termsBanner = document.getElementById('terms-reacceptance-banner');
  if (termsBanner) {
    if (!state.isDemo && state.termsStatus?.requiresReacceptance) {
      termsBanner.classList.remove('hidden');
      termsBanner.innerHTML = `
        <div>
          <strong>📋 Mise à jour des conditions contractuelles MyRestoGest</strong> :
          veuillez consulter et valider la version en vigueur des
          <a href="/cgu" target="_blank" rel="noopener" style="text-decoration:underline;font-weight:700;">CGU (${esc(state.termsStatus.currentRequiredCguVersion)})</a>
          et des
          <a href="/cgv" target="_blank" rel="noopener" style="text-decoration:underline;font-weight:700;">CGV (${esc(state.termsStatus.currentRequiredCgvVersion)})</a>.
        </div>
        <button id="btn-reaccept-terms-now" type="button" class="btn btn-primary btn-sm">J’accepte les CGU et CGV mises à jour</button>
      `;
      document.getElementById('btn-reaccept-terms-now')?.addEventListener('click', async () => {
        try {
          const res = await apiFetch('/api/auth/accept-terms', {
            method: 'POST',
            body: {
              acceptTerms: true,
              cguVersion: state.termsStatus.currentRequiredCguVersion,
              cgvVersion: state.termsStatus.currentRequiredCgvVersion,
            },
          });
          state.termsStatus = res.data?.termsStatus || { requiresReacceptance: false };
          renderChrome();
          showToast('Acceptation des CGU et CGV enregistrée avec succès.', 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    } else {
      termsBanner.classList.add('hidden');
      termsBanner.innerHTML = '';
    }
  }

  const dbPill = document.getElementById('sidebar-db-pill');
  const isEphemeral = state.health?.database === 'pglite-ephemeral';
  if (dbPill) {
    if (isConnectionLost()) {
      dbPill.textContent = '⚠️ Connexion perdue';
      dbPill.classList.add('is-ephemeral');
    } else if (state.connectionState === 'internet_offline') {
      dbPill.textContent = '⚠️ Internet indisponible';
      dbPill.classList.add('is-ephemeral');
    } else if (state.connectionState === 'server_unreachable') {
      dbPill.textContent = '⚠️ Serveur inaccessible';
      dbPill.classList.add('is-ephemeral');
    } else if (state.connectionState === 'service_degraded') {
      dbPill.textContent = '⚠️ Service dégradé';
      dbPill.classList.add('is-ephemeral');
    } else if (isEphemeral) {
      dbPill.textContent = 'Mode bac à sable temporaire';
      dbPill.classList.add('is-ephemeral');
    } else {
      // Libellé issu de la réponse réelle de /health (champ « database »)
      const dbLabels = { postgres: 'PostgreSQL', 'pglite-local': 'PGlite (local)' };
      const dbLabel = dbLabels[state.health?.database];
      dbPill.textContent = dbLabel ? `● Serveur connecté · ${dbLabel}` : '● Serveur connecté';
      dbPill.classList.remove('is-ephemeral');
    }
  }

  const demoBanner = document.getElementById('demo-mode-banner');
  if (demoBanner) {
    if (state.isDemo) {
      demoBanner.classList.remove('hidden');
      demoBanner.innerHTML = `
        <div>
          <strong>Mode Démonstration isolé (${esc(state.company?.name || 'Le Palais Gourmand (Démo)')})</strong> —
          ${
            isEphemeral
              ? 'Cet aperçu tourne sans base externe : les saisies peuvent être réinitialisées entre redémarrages serveur.'
              : 'Vos opérations de test sont enregistrées dans cet espace de démonstration séparé des vrais établissements.'
          }
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="btn-demo-reset" type="button" class="btn btn-outline btn-sm">Réinitialiser démo</button>
          <button id="btn-demo-create-real" type="button" class="btn btn-primary btn-sm">Créer mon vrai établissement</button>
        </div>
      `;
      document.getElementById('btn-demo-reset')?.addEventListener('click', () => {
        const cur = state.company?.currency || 'XOF';
        confirmActionModal({
          title: 'Réinitialiser la démonstration ?',
          message: 'La démonstration est partagée par tous les visiteurs. Voici ce que fait la réinitialisation :',
          detailsHtml: `<div class="demo-reset-details">
            <p><strong>Remis à zéro</strong></p>
            <ul>
              <li>tickets en attente, commandes QR et appels de table ;</li>
              <li>achats en brouillon ou commandés (pas encore réceptionnés) ;</li>
              <li>carte, catégories et fiches recettes d’origine ; tables libérées ;</li>
              <li>caisse en cours clôturée (montant compté = montant attendu), puis caisse neuve ouverte avec ${esc(fmtMoney(DEMO_CASH_OPENING, cur))}.</li>
            </ul>
            <p><strong>Conservé</strong> (ces opérations sont protégées et ne peuvent pas être effacées)</p>
            <ul>
              <li>ventes déjà encaissées, dépenses, achats réceptionnés et mouvements de stock ;</li>
              <li>l’historique des actions.</li>
            </ul>
          </div>`,
          confirmLabel: 'Réinitialiser la démo',
          variant: 'danger',
          onConfirm: async () => {
            const res = await apiFetch('/api/auth/demo/reset', { method: 'POST' });
            state.activeSale = null;
            state.draftCart = createEmptyDraftCart();
            state.lastPosReceipt = null;
            // Le message s'affiche une fois la fenêtre fermée, et reste plus longtemps.
            closeModal();
            showToast(demoResetMessage(res?.data, cur), 'success', { duration: 12000 });
            await refreshAllData({ force: true });
          },
        });
      });
      document.getElementById('btn-demo-create-real')?.addEventListener('click', async () => {
        try {
          await apiFetch('/api/auth/logout', { method: 'POST', ignoreUnauthorized: true });
        } catch {
          // ignore
        }
        setToken(null);
        state.user = null;
        state.company = null;
        state.isDemo = false;
        showAuthView();
        document.getElementById('auth-modal-backdrop')?.classList.remove('hidden');
        switchAuthTab('register');
      });
    } else {
      demoBanner.classList.add('hidden');
      demoBanner.innerHTML = '';
    }
  }
}

// -------------------------------------------------------------
// CHARGEMENT DES DONNÉES (ANTI-ÉCRASEMENT & SÉQUENCÉ)
// -------------------------------------------------------------
function applyAuthHealthBadge(diag) {
  const badge = document.getElementById('auth-env-badge');
  if (!badge) return;
  if (diag.state === 'server_ok') {
    const h = diag.health;
    badge.innerHTML =
      h?.database === 'pglite-ephemeral'
        ? '<span>Mode Aperçu Local</span>'
        : '<span class="status-dot-ok"></span><span>Serveur Cloud Opérationnel</span>';
  } else if (diag.state === 'internet_offline') {
    badge.innerHTML = '<span style="color:#fca5a5;">● Internet indisponible</span>';
  } else if (diag.state === 'service_degraded') {
    badge.innerHTML = '<span style="color:#fde68a;">● Service dégradé</span>';
  } else {
    badge.innerHTML = '<span style="color:#fca5a5;">● Serveur inaccessible</span>';
  }
}

async function loadHealth() {
  const diag = await probeServerConnection({ timeoutMs: 6500 });
  state.connectionState = diag.state;
  if (diag.health) {
    state.health = diag.health;
  }
  applyAuthHealthBadge(diag);
  return diag;
}

function showNetworkRetryBanner(message, connState = 'server_unreachable') {
  const main = document.getElementById('main-content');
  if (!main) return;
  let banner = document.getElementById('app-network-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'app-network-banner';
    banner.className = 'card';
    main.prepend(banner);
  }
  const isDegraded = connState === 'service_degraded';
  const stateTitle =
    connState === 'internet_offline'
      ? 'État 1 — Connexion Internet indisponible'
      : isDegraded
        ? 'État 4 — Service temporairement dégradé'
        : 'État 2 — Serveur MyRestoGest inaccessible';
  banner.style.cssText = isDegraded
    ? 'background:#fffbeb;border:1px solid #fcd34d;color:#92400e;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px;'
    : 'background:#fef2f2;border:1px solid #fecaca;color:#991b1b;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px;';
  banner.innerHTML = `
    <div style="font-size:13px;">
      <strong>${esc(stateTitle)}</strong><br/>
      <span>${esc(message)}</span>
    </div>
    <button id="btn-retry-sync" type="button" class="btn ${isDegraded ? 'btn-amber' : 'btn-danger'} btn-sm">Actualiser la connexion</button>
  `;
  document.getElementById('btn-retry-sync')?.addEventListener('click', () => refreshAllData({ force: true, manual: true }));
}

function clearNetworkRetryBanner() {
  document.getElementById('app-network-banner')?.remove();
}

async function runTasksInBatches(taskFactories, batchSize = 6) {
  const entries = Object.entries(taskFactories);
  const results = {};
  for (let i = 0; i < entries.length; i += batchSize) {
    const slice = entries.slice(i, i + batchSize);
    const settled = await Promise.allSettled(slice.map(([, fn]) => fn()));
    slice.forEach(([key], idx) => {
      results[key] = settled[idx];
    });
  }
  return results;
}

async function refreshAllData(opts = {}) {
  const silent = Boolean(opts.silent);
  const force = Boolean(opts.force);
  const manual = Boolean(opts.manual);

  // Empêcher les clics multiples sur Actualiser et les chevauchements silencieux
  if (silent && state.isRefreshing) return;
  if (manual && state.isManualRefreshing) return;

  if (!getToken()) {
    if (manual) {
      const diag = await loadHealth();
      showToast(diag.message, diag.ok ? 'success' : diag.state === 'service_degraded' ? 'warning' : 'error');
    }
    return;
  }

  const mySeq = ++state.refreshSeq;
  state.isRefreshing = true;
  if (manual) state.isManualRefreshing = true;

  const refreshBtn = document.getElementById('btn-refresh-all');
  const prevRefreshHtml = refreshBtn?.innerHTML;
  if (refreshBtn && !silent) {
    refreshBtn.disabled = true;
    refreshBtn.classList.add('is-loading');
    refreshBtn.innerHTML = `
      <svg class="rg-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
        <path d="M21 12a9 9 0 1 1-6.219-8.56" />
      </svg>
      <span class="hide-xs">Vérification...</span>
    `;
  }

  try {
    // Si clic manuel sur Actualiser, vérifier explicitement l'état réel de la connexion (/health)
    if (manual) {
      const diag = await loadHealth();
      if (!diag.ok) {
        state.networkError = diag.message;
        renderChrome();
        showNetworkRetryBanner(diag.message, diag.state);
        showToast(diag.message, diag.state === 'service_degraded' ? 'warning' : 'error');
        return;
      }
    }

    // 1. Charger d'abord la session active pour connaître le rôle et les permissions réels
    let meRes;
    try {
      meRes = await apiFetch('/api/auth/me', { ignoreUnauthorized: silent });
    } catch (err) {
      if (mySeq < state.appliedRefreshSeq) return;
      if (err?.status === 401) {
        return;
      }
      const diag = await loadHealth();
      const resolvedState = diag.ok ? (err?.connectionState || 'service_degraded') : diag.state;
      state.connectionState = resolvedState;
      state.networkError = diag.ok
        ? (err?.message || 'Le serveur répond, mais cette opération a rencontré une erreur temporaire.')
        : diag.message;
      renderChrome();
      if (!silent && !isConnectionLost()) {
        showNetworkRetryBanner(state.networkError, resolvedState);
        if (manual) showToast(state.networkError, resolvedState === 'service_degraded' ? 'warning' : 'error');
      }
      return;
    }

    if (mySeq < state.appliedRefreshSeq) return;
    state.connectionState = 'server_ok';

    const me = meRes?.data;
    if (me) {
      state.user = me.user;
      state.company = me.company;
      if (me.role) state.role = me.role;
      state.isDemo = Boolean(me.isDemo);
      state.termsStatus = me.termsStatus || null;
      state.subscriptionStatus = me.subscriptionStatus || null;
      state.establishments = Array.isArray(me.establishments) ? me.establishments : [];
      applyMeProfile(me);
    }

    // Mot de passe provisoire : rien d'autre ne se charge tant qu'il n'est pas changé.
    if (state.mustChangePassword) {
      state.route = 'account';
      renderChrome();
      renderRoute();
      return;
    }
    if (manual || force) invalidateControlCenter(state);

    // 2. N'interroger QUE les modules autorisés, par lots maîtrisés (évite toute saturation réseau / cold-start)
    const taskFactories = {};
    const queue = (key, allowed, url) => {
      if (allowed) taskFactories[key] = () => apiFetch(url, { ignoreUnauthorized: true });
    };

    queue('categories', can(['catalog:read', 'recipes:read']), '/api/catalog/categories');
    queue('products', can(['catalog:read', 'recipes:read']), '/api/catalog/products');
    queue('posProducts', can(['catalog:read', 'pos:read', 'pos:write']), '/api/catalog/products?sellableOnly=true');
    queue('recipes', can(['recipes:read', 'catalog:read']), '/api/catalog/recipes');
    queue('levels', can(['inventory:read', 'reports:read']), '/api/inventory/levels');
    queue('alerts', can(['inventory:read', 'reports:read']), '/api/inventory/alerts');
    queue('invSummary', can(['inventory:read', 'reports:read']), '/api/inventory/summary');
    queue('movements', can(['inventory:read', 'reports:read']), '/api/inventory/movements?limit=50');
    queue('suppliers', can(['purchases:read', 'reports:read']), '/api/purchases/suppliers');
    queue('purchases', can(['purchases:read', 'reports:read']), '/api/purchases?limit=30');
    const dashPeriodParam = encodeURIComponent(state.dashboardPeriod || 'all');
    const dashDateQuery =
      state.dashboardPeriod === 'custom' && state.dashboardStartDate && state.dashboardEndDate
        ? `&startDate=${encodeURIComponent(state.dashboardStartDate)}&endDate=${encodeURIComponent(state.dashboardEndDate)}`
        : '';
    queue(
      'dashboardMetrics',
      can(['dashboard:read', 'reports:read']),
      `/api/sales/dashboard-metrics?period=${dashPeriodParam}${dashDateQuery}`
    );
    queue('sales', can(['pos:read', 'reports:read', 'tables:read', 'cash:read']), '/api/sales?limit=50');
    queue('cashCurrent', can(['cash:read', 'reports:read']), '/api/cash/sessions/current');
    queue('cashSessions', can(['cash:read', 'reports:read']), '/api/cash/sessions?limit=20');
    queue('expenses', can(['expenses:read', 'cash:read', 'reports:read']), '/api/cash/expenses?limit=50');
    queue('customers', can(['customers:read', 'customers:write']), '/api/customers');
    queue('subscriptionData', true, '/api/subscriptions/current');
    queue('qrTables', can(['tables:read', 'qr_orders:read']), '/api/qr/tables');
    queue('qrSettings', can(['tables:read', 'qr_orders:read']), '/api/qr/settings');
    queue('qrOptions', can(['tables:read', 'catalog:read']), '/api/qr/options');
    queue('qrOrdersData', can(['qr_orders:read', 'tables:read', 'pos:read']), '/api/qr/orders?limit=60');
    queue(
      'qrAnalytics',
      can(['reports:read', 'dashboard:read', 'qr_orders:read']),
      `/api/qr/analytics?period=${encodeURIComponent(state.qrAnalyticsPeriod || 'month')}`
    );
    queue('staffMembers', can('staff:manage'), '/api/staff');
    queue('staffPresets', can('staff:manage') && !state.staffPresets, '/api/staff/presets');
    queue(
      'staffActivity',
      can('staff:manage'),
      `/api/staff/activity?limit=80${state.staffActivityUserFilter ? `&userId=${encodeURIComponent(state.staffActivityUserFilter)}` : ''}`
    );

    const keys = Object.keys(taskFactories);
    const settledByKey = await runTasksInBatches(taskFactories, 6);

    // Ignorer toute réponse obsolète si une mise à jour plus récente a déjà été appliquée
    if (mySeq < state.appliedRefreshSeq) return;
    state.appliedRefreshSeq = mySeq;

    state.networkError = null;
    state.connectionState = 'server_ok';
    clearNetworkRetryBanner();

    const dataMap = {};
    let rejectedCount = 0;
    keys.forEach((k) => {
      if (settledByKey[k]?.status === 'fulfilled') {
        dataMap[k] = settledByKey[k].value?.data;
      } else {
        rejectedCount++;
      }
    });

    // RÈGLE CRITIQUE ANTI-DISPARITION : ne jamais écraser un état valide par [] ou null si un appel échoue
    const merge = (key, current) => (Object.prototype.hasOwnProperty.call(dataMap, key) ? dataMap[key] : current);

    state.categories = merge('categories', state.categories);
    state.products = merge('products', state.products);
    state.posProducts = merge('posProducts', state.posProducts);
    state.recipes = merge('recipes', state.recipes);
    state.levels = merge('levels', state.levels);
    state.alerts = merge('alerts', state.alerts);
    state.invSummary = merge('invSummary', state.invSummary);
    state.movements = merge('movements', state.movements);
    state.suppliers = merge('suppliers', state.suppliers);
    state.purchases = merge('purchases', state.purchases);
    state.dashboardMetrics = merge('dashboardMetrics', state.dashboardMetrics);
    state.sales = merge('sales', state.sales);
    state.cashCurrent = merge('cashCurrent', state.cashCurrent);
    state.cashSessions = merge('cashSessions', state.cashSessions);
    state.expenses = merge('expenses', state.expenses);
    state.customers = merge('customers', state.customers);
    state.subscriptionData = merge('subscriptionData', state.subscriptionData);
    state.qrTables = merge('qrTables', state.qrTables);
    state.qrSettings = merge('qrSettings', state.qrSettings);
    state.qrOptions = merge('qrOptions', state.qrOptions);
    state.qrAnalytics = merge('qrAnalytics', state.qrAnalytics);
    state.staffMembers = merge('staffMembers', state.staffMembers);
    state.staffPresets = merge('staffPresets', state.staffPresets);
    state.staffActivity = merge('staffActivity', state.staffActivity);

    if (Object.prototype.hasOwnProperty.call(dataMap, 'qrOrdersData')) {
      const qrOrdersData = dataMap.qrOrdersData || { orders: [], serviceRequests: [] };
      const incomingOrders = qrOrdersData.orders || [];
      const incomingReqs = qrOrdersData.serviceRequests || [];

      const receivedIds = incomingOrders.filter((o) => o.status === 'received').map((o) => o.id);
      if (state.knownQrOrderIds !== null && state.qrSoundEnabled) {
        const hasBrandNew = receivedIds.some((id) => !state.knownQrOrderIds.has(id));
        if (hasBrandNew) {
          playQrNotificationSound();
          showToast('🔔 Nouvelle commande QR reçue depuis une table !', 'info');
        }
      }
      if (state.knownQrOrderIds !== null) noteOrderChanges(state.qrOrders, incomingOrders);
      state.knownQrOrderIds = new Set(receivedIds);
      state.qrOrders = incomingOrders;
      state.qrServiceRequests = incomingReqs;

      const badgeEl = document.getElementById('qr-pending-badge');
      const pendingCount = receivedIds.length + incomingReqs.length;
      if (badgeEl) {
        badgeEl.textContent = String(pendingCount);
        badgeEl.classList.toggle('hidden', pendingCount === 0);
      }
    }

    if (can(['pos:read', 'pos:write']) && state.activeSale) {
      try {
        const detail = await apiFetch(`/api/sales/${state.activeSale.id}`);
        if (mySeq >= state.appliedRefreshSeq) {
          state.activeSale = detail.data;
        }
      } catch (err) {
        if (err?.status === 404 && mySeq >= state.appliedRefreshSeq) {
          state.activeSale = null;
        }
      }
    }

    if (state.activePurchase && can(['purchases:read', 'purchases:write'])) {
      try {
        const pDetail = await apiFetch(`/api/purchases/${state.activePurchase.id}`);
        if (mySeq >= state.appliedRefreshSeq) state.activePurchase = pDetail.data;
      } catch {
        // conserver
      }
    }

    if (rejectedCount > 0 && rejectedCount === keys.length && keys.length > 0 && !silent) {
      const diag = await loadHealth();
      const st = diag.ok ? 'service_degraded' : diag.state;
      state.connectionState = st;
      showNetworkRetryBanner(
        diag.ok
          ? 'Le serveur est accessible, mais certaines données n’ont pas pu être actualisées temporairement. Vos données affichées sont préservées.'
          : diag.message,
        st
      );
    } else if (manual) {
      showToast('Connexion vérifiée et données synchronisées avec le serveur.', 'success');
    }

    renderChrome();

    // Ne jamais écraser un formulaire en cours de saisie lors d'une actualisation silencieuse
    const modalOpen = !document.getElementById('modal-backdrop')?.classList.contains('hidden');
    if (force || (!silent) || (!modalOpen && !isUserActivelyEditingForm())) {
      renderRoute();
    }
  } finally {
    state.isRefreshing = false;
    if (manual) state.isManualRefreshing = false;
    if (refreshBtn && !silent) {
      refreshBtn.disabled = false;
      refreshBtn.classList.remove('is-loading');
      if (prevRefreshHtml) refreshBtn.innerHTML = prevRefreshHtml;
    }
  }
}

// -------------------------------------------------------------
// RENDU DES ROUTES
// -------------------------------------------------------------
function renderRoute() {
  const root = document.getElementById('main-content');
  if (!root) return;

  if (!canAccessRoute(state.route)) {
    state.route = getPreferredRoute();
    applyRoleNavigation();
  }

  if (state.mustChangePassword) {
    root.innerHTML = renderForcedPasswordChange(state);
    bindAccount(state, { setRoute, withFormSubmit, renderRoute }, {
      onPasswordChanged: async () => {
        state.mustChangePassword = false;
        document.body.classList.remove('must-change-password');
        await refreshAllData({ force: true });
        state.route = getPreferredRoute();
        showAppView();
      },
      onLogout: () => document.getElementById('btn-logout')?.click(),
    });
    return;
  }

  const uiHelpers = {
    cur: CURRENCY(),
    statusBadge,
    parseSaleMeta,
    serializeSaleMeta,
    openModal,
    closeModal,
    confirmActionModal,
    refreshAllData,
    renderRoute,
    setRoute,
    withFormSubmit,
    can,
  };

  // Étape 3B : arrivée sur un nouvel écran = fondu + effets d’entrée (chiffres, courbe, alerte), une seule fois.
  const entering = state.route !== lastRenderedRoute;
  lastRenderedRoute = state.route;
  setEntering(entering);
  try {
    renderRouteContent(root, uiHelpers);
  } finally {
    setEntering(false);
  }
  if (entering) {
    fadeIn(root);
    countUpAll(root);
  }
}

let lastRenderedRoute = null;

function renderRouteContent(root, uiHelpers) {
  switch (state.route) {
    case 'dashboard':
      root.innerHTML = renderDashboard();
      bindDashboard();
      break;
    case 'tables':
      root.innerHTML = renderTablesAndQrModule(state, uiHelpers);
      bindTablesAndQrModule(state, uiHelpers);
      break;
    case 'qr-orders':
      root.innerHTML = renderQrOrdersAndKdsModule(state, uiHelpers);
      bindQrOrdersAndKdsModule(state, uiHelpers);
      break;
    case 'pos':
      root.innerHTML = renderPos();
      bindPos();
      break;
    case 'catalog':
      root.innerHTML = renderCatalog();
      bindCatalog();
      break;
    case 'inventory':
      root.innerHTML = renderInventory();
      bindInventory();
      break;
    case 'purchases':
      root.innerHTML = renderPurchases();
      bindPurchases();
      break;
    case 'cash':
      root.innerHTML = renderCash();
      bindCash();
      break;
    case 'customers':
      root.innerHTML = renderCustomersModule(state, CURRENCY(), can('customers:write'));
      bindCustomersModule(state, uiHelpers);
      break;
    case 'staff':
      // Étape 3 : centre de contrôle (Équipe, Établissements, Historique, Sécurité).
      root.innerHTML = renderControlCenter(state, () => renderStaffModule(state));
      bindControlCenter(state, uiHelpers, () => bindStaffModule(state, uiHelpers));
      break;
    case 'overview':
      root.innerHTML = renderOverview(state);
      bindOverview(state, uiHelpers);
      break;
    case 'finance':
      root.innerHTML = renderFinance(state);
      bindFinance(state, uiHelpers);
      break;
    case 'audit':
      root.innerHTML = renderAudit(state);
      bindAudit(state, uiHelpers);
      break;
    case 'account':
      root.innerHTML = renderAccount(state);
      bindAccount(state, uiHelpers, { onPasswordChanged: () => refreshAllData({ force: true }) });
      break;
    case 'subscription':
      root.innerHTML = renderSubscriptionModuleV12(state, uiHelpers);
      bindSubscriptionModuleV12(state, uiHelpers);
      break;
  }
}

// ---------------- 1. DASHBOARD ----------------
const CATEGORY_ACCENT_PALETTE = [
  '#ea580c',
  '#0284c7',
  '#059669',
  '#7c3aed',
  '#d97706',
  '#db2777',
  '#0d9488',
  '#4f46e5',
];

// Lot D (D4) : choix de la couleur d'une catégorie (bordure des tuiles de caisse). « Auto » = couleur
// calculée d'après le nom, comme avant.
const CATEGORY_COLOR_NAMES = ['Orange', 'Bleu', 'Vert', 'Violet', 'Ambre', 'Rose', 'Turquoise', 'Indigo'];
function categoryColorPickerHtml(name, selected) {
  const sel = String(selected || '').toLowerCase();
  const opt = (value, label, color) => `<label class="color-swatch${color ? '' : ' is-auto'}" title="${esc(label)}">
      <input type="radio" name="${esc(name)}" value="${esc(value)}" ${sel === value.toLowerCase() ? 'checked' : ''} aria-label="${esc(label)}" />
      <span${color ? ` style="background:${esc(color)};"` : ''}>${color ? '' : 'Auto'}</span>
    </label>`;
  return `<div class="field"><span class="field-label-text">Couleur</span>
    <div class="color-swatches" role="radiogroup" aria-label="Couleur de la catégorie">
      ${opt('', 'Automatique', '')}${CATEGORY_ACCENT_PALETTE.map((c, i) => opt(c, CATEGORY_COLOR_NAMES[i] || c, c)).join('')}
    </div></div>`;
}
function pickedCategoryColor(name) {
  const v = document.querySelector(`input[name="${name}"]:checked`)?.value || '';
  return v || null;
}

// Lot D (D4) : bouton photo stylé avec aperçu (création et modification d'un produit). Le champ fichier
// reste dans la page (clavier, lecteurs d'écran) mais caché sous un vrai bouton.
function productPhotoPickerHtml({ inputId, previewId, clearId, clearLabel, url, emptyText }) {
  return `<div class="photo-picker">
      <div id="${previewId}" class="photo-picker-preview">${url
        ? `<img src="${esc(url)}" alt="Aperçu de la photo" />`
        : `<span class="photo-picker-empty">${esc(emptyText || 'Aucune photo')}</span>`}</div>
      <div class="photo-picker-actions">
        <label class="btn btn-outline btn-sm photo-picker-btn" for="${inputId}">
          <input id="${inputId}" class="photo-picker-input" data-field="imageDataUrl imageUrl image" type="file" accept="image/jpeg,image/png,image/webp" />
          <span data-photo-btn-text>${url ? 'Changer la photo' : 'Choisir une photo'}</span>
        </label>
        <button type="button" id="${clearId}" class="btn btn-outline btn-sm" ${url ? '' : 'hidden'}>${esc(clearLabel)}</button>
        <span class="muted-text photo-picker-hint">JPG, PNG ou WebP</span>
      </div>
    </div>`;
}
function setProductPhotoPreview(previewId, inputId, clearId, url, emptyText) {
  const prev = document.getElementById(previewId);
  if (prev) prev.innerHTML = url ? `<img src="${esc(url)}" alt="Aperçu de la photo" />` : `<span class="photo-picker-empty">${esc(emptyText || 'Aucune photo')}</span>`;
  const txt = document.getElementById(inputId)?.closest('label')?.querySelector('[data-photo-btn-text]');
  if (txt) txt.textContent = url ? 'Changer la photo' : 'Choisir une photo';
  const clr = document.getElementById(clearId);
  if (clr) clr.hidden = !url;
}

function getCategoryAccentColor(categoryName, explicitColor) {
  if (explicitColor && /^#[0-9a-fA-F]{6}$/.test(String(explicitColor).trim())) {
    return String(explicitColor).trim();
  }
  const key = String(categoryName || 'Carte').trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return CATEGORY_ACCENT_PALETTE[hash % CATEGORY_ACCENT_PALETTE.length];
}

function filterSalesByDashboardPeriod(sales, period) {
  if (period === 'all') return sales;
  const now = new Date();
  let startMs = 0;
  if (period === 'today') {
    startMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  } else if (period === '7d') {
    startMs = now.getTime() - 7 * 24 * 60 * 60 * 1000;
  } else if (period === '30d') {
    startMs = now.getTime() - 30 * 24 * 60 * 60 * 1000;
  }
  return sales.filter((s) => {
    const dt = new Date(s.completed_at || s.created_at || 0).getTime();
    return Number.isFinite(dt) && dt >= startMs;
  });
}

function renderHorizontalBars(rows, cur) {
  if (!rows.length) {
    return '<p class="muted-text" style="margin:6px 0 0;">Aucune donnée sur cette période.</p>';
  }
  // Lot C : montant masqué avant la clôture (value null) → la barre suit barValue (quantité, tickets).
  const barOf = (r) => Number(r.barValue ?? r.value ?? 0);
  const maxVal = Math.max(...rows.map(barOf), 1);
  return `<div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
    ${rows
      .map((r) => {
        const pct = r.value === null && !r.barValue ? 0 : Math.max(4, Math.round((barOf(r) / maxVal) * 100));
        return `<div>
          <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:3px;">
            <span><strong>${esc(r.label)}</strong>${r.sub ? ` <span class="muted-text">(${esc(r.sub)})</span>` : ''}</span>
            <span class="mono">${r.value === null ? '<span class="muted-text">Masqué avant clôture</span>' : esc(fmtMoney(r.value, cur))}</span>
          </div>
          <div style="height:8px;background:#f1f5f9;border-radius:999px;overflow:hidden;">
            <div style="width:${pct}%;height:100%;background:${esc(r.color || '#ea580c')};border-radius:999px;"></div>
          </div>
        </div>`;
      })
      .join('')}
  </div>`;
}

function renderSvgTrendChart(series, cur, opts = {}) {
  const pts = Array.isArray(series) ? series : [];
  if (pts.length === 0 || pts.every((p) => Number(p.revenue || 0) === 0)) {
    return `<div style="padding:18px 12px;text-align:center;background:#f8fafc;border-radius:10px;border:1px dashed #cbd5e1;margin-top:8px;">
      <p class="muted-text" style="margin:0;font-size:12.5px;">Aucune vente finalisée sur cette période.</p>
    </div>`;
  }
  const width = 520;
  const height = 148;
  const padX = 18;
  const padTop = 16;
  const padBot = 26;
  const plotW = width - padX * 2;
  const plotH = height - padTop - padBot;
  const maxVal = Math.max(...pts.map((p) => Number(p.revenue || 0)), 1);
  const accent = opts.color || '#ea580c';
  const fillColor = opts.fill || 'rgba(234, 88, 12, 0.12)';

  const coords = pts.map((p, idx) => {
    const x = pts.length === 1 ? width / 2 : padX + (idx / (pts.length - 1)) * plotW;
    const y = padTop + plotH - (Number(p.revenue || 0) / maxVal) * plotH;
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, ...p };
  });

  const linePoints = coords.map((c) => `${c.x},${c.y}`).join(' ');
  const areaPoints = `${coords[0].x},${padTop + plotH} ${linePoints} ${coords[coords.length - 1].x},${padTop + plotH}`;
  const labelStep = pts.length > 10 ? Math.ceil(pts.length / 6) : 1;

  return `<div style="margin-top:8px;">
    <svg viewBox="0 0 ${width} ${height}" style="width:100%;height:auto;display:block;overflow:visible;" role="img" aria-label="${esc(opts.title || 'Évolution des ventes')}">
      <line x1="${padX}" y1="${padTop + plotH}" x2="${width - padX}" y2="${padTop + plotH}" stroke="#e2e8f0" stroke-width="1" />
      <line x1="${padX}" y1="${padTop}" x2="${width - padX}" y2="${padTop}" stroke="#f1f5f9" stroke-width="1" stroke-dasharray="3,3" />
      <polygon points="${areaPoints}" fill="${fillColor}" />
      <path class="${onEnter('m-draw')}" pathLength="1" d="M${coords.map((c) => `${c.x},${c.y}`).join(' L')}" fill="none" stroke="${accent}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
      ${coords
        .map((c, idx) => {
          const showDot = pts.length <= 10 || Number(c.revenue || 0) > 0;
          const showLbl = idx % labelStep === 0 || idx === coords.length - 1;
          return `${showDot ? `<circle cx="${c.x}" cy="${c.y}" r="${pts.length <= 10 ? 3.5 : 2.6}" fill="#fff" stroke="${accent}" stroke-width="2"><title>${esc(c.label)} : ${esc(fmtMoney(c.revenue, cur))} (${plural(Number(c.tickets) || 0, 'ticket', 'tickets')})</title></circle>` : ''}
            ${showLbl ? `<text x="${c.x}" y="${height - 6}" text-anchor="middle" fill="#64748b" font-size="10" font-family="inherit">${esc(c.label)}</text>` : ''}`;
        })
        .join('')}
    </svg>
  </div>`;
}

async function reloadDashboardMetricsOnly() {
  try {
    const dashPeriodParam = encodeURIComponent(state.dashboardPeriod || 'all');
    const dashDateQuery =
      state.dashboardPeriod === 'custom' && state.dashboardStartDate && state.dashboardEndDate
        ? `&startDate=${encodeURIComponent(state.dashboardStartDate)}&endDate=${encodeURIComponent(state.dashboardEndDate)}`
        : '';
    const res = await apiFetch(`/api/sales/dashboard-metrics?period=${dashPeriodParam}${dashDateQuery}`);
    if (res?.data) {
      state.dashboardMetrics = res.data;
      if (state.route === 'dashboard') renderRoute();
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

/** Accord simple : « 1 commande », « 2 commandes ». */
function plural(n, one, many) {
  return `${n} ${n > 1 ? many : one}`;
}

/**
 * Lot D (D1) : commandes QR servies mais pas encore encaissées (ni la commande, ni sa vente liée).
 * Une commande encaissée depuis le POS garde « non payée » côté QR : sa vente liée « Validée » suffit.
 */
function servedUnpaidOrders() {
  return (state.qrOrders || []).filter(
    (o) => o.status === 'served' && o.payment_status !== 'paid' && o.sale_status !== 'completed' && o.sale_status !== 'cancelled'
  );
}

function dashboardServedUnpaidHtml() {
  if (!can(['qr_orders:read', 'pos:read'])) return '';
  const list = servedUnpaidOrders();
  if (list.length === 0) return '';
  const tables = [...new Set(list.map((o) => o.table_name_snapshot || o.table_code_snapshot).filter(Boolean))];
  return `<div class="card" id="dash-served-unpaid" style="border-left:4px solid var(--warning);">
    <div class="section-head" style="margin-bottom:6px;">
      <h3>Commandes servies non encaissées</h3>
      <button type="button" class="btn btn-amber btn-sm" id="btn-dash-served-unpaid">Encaisser</button>
    </div>
    <p class="muted-text" style="margin:0;">${esc(plural(list.length, 'commande servie attend', 'commandes servies attendent'))} d’être encaissée${list.length > 1 ? 's' : ''}${tables.length ? ` : ${esc(tables.join(', '))}` : ''}.</p>
  </div>`;
}

/** Lot D (D1) : achats du jour et achats en attente de réception (écran Achats en un coup d'œil). */
function dashboardPurchasesHtml(cur) {
  if (!can('purchases:read')) return '';
  const today = todayIsoDate();
  const list = state.purchases || [];
  const receivedToday = list.filter((p) => p.status === 'received' && String(p.received_at || '').slice(0, 10) === today);
  const waiting = list.filter((p) => p.status === 'ordered' || p.status === 'draft');
  const sum = (arr) => arr.reduce((s, p) => s + Number(p.total_amount || 0), 0);
  return `<div class="card" id="dash-purchases">
    <div class="section-head" style="margin-bottom:8px;">
      <h3>Achats</h3>
      <button type="button" class="btn btn-outline btn-sm" data-jump="purchases">Voir les achats</button>
    </div>
    <div class="z-report-grid" style="margin:0;">
      <div class="z-stat-box">
        <div class="z-stat-label">Réceptionnés aujourd’hui</div>
        <div class="z-stat-val">${esc(plural(receivedToday.length, 'achat', 'achats'))} · ${esc(fmtMoney(sum(receivedToday), cur))}</div>
      </div>
      <div class="z-stat-box">
        <div class="z-stat-label">En attente de réception</div>
        <div class="z-stat-val">${esc(plural(waiting.length, 'achat', 'achats'))} · ${esc(fmtMoney(sum(waiting), cur))}</div>
      </div>
    </div>
  </div>`;
}

function renderDashboard() {
  const cur = CURRENCY();
  const period = state.dashboardPeriod || 'all';
  const periodLabels = { today: 'Aujourd’hui', '7d': '7 jours', '30d': '30 jours', all: 'Tout', custom: 'Dates' };
  const dm = state.dashboardMetrics;

  const completedSalesAll = state.sales.filter((s) => s.status === 'completed');
  const completedSalesFallback = filterSalesByDashboardPeriod(completedSalesAll, period === 'custom' ? 'all' : period);
  const pendingSales = state.sales.filter((s) => s.status === 'pending');

  // Lot C : caisse ouverte, hors propriétaire → montants du jour masqués par le serveur (null).
  const cashBlind = dm?.cashBlind === true;
  const money = (v) => (v === null ? 'Masqué avant clôture' : fmtMoney(v, cur));
  const periodRevenue = dm ? (dm.periodRevenue === null ? null : Number(dm.periodRevenue || 0)) : completedSalesFallback.reduce((acc, s) => acc + parseFloat(s.total_amount || 0), 0);
  const periodTickets = dm ? Number(dm.periodTickets || 0) : completedSalesFallback.length;
  const avgBasket = dm ? (dm.averageBasket === null ? null : Number(dm.averageBasket || 0)) : (periodTickets > 0 ? periodRevenue / periodTickets : 0);

  const todayRevenue = dm ? (dm.todayRevenue === null ? null : Number(dm.todayRevenue || 0)) : filterSalesByDashboardPeriod(completedSalesAll, 'today').reduce((a, s) => a + parseFloat(s.total_amount || 0), 0);
  const todayTickets = dm ? Number(dm.todayTickets || 0) : filterSalesByDashboardPeriod(completedSalesAll, 'today').length;
  const yesterdayRevenue = dm ? Number(dm.yesterdayRevenue || 0) : 0;
  const todayVsYesterdayPct = dm ? Number(dm.todayVsYesterdayPct || 0) : 0;
  const cmpSign = todayVsYesterdayPct > 0 ? '+' : '';
  const cmpColor = todayVsYesterdayPct > 0 ? '#059669' : todayVsYesterdayPct < 0 ? '#dc2626' : '#64748b';

  const cashIsOpen = Boolean(state.cashCurrent);
  const activeFloorTables = getActiveFloorTables();
  const occupiedTablesCount = activeFloorTables.filter((t) =>
    pendingSales.some((s) => parseSaleMeta(s.notes).tableCode === t.code)
  ).length;

  // Répartition réelle par mode de service sur la période sélectionnée
  let serviceBars = [];
  if (dm?.serviceBreakdown) {
    const sb = dm.serviceBreakdown;
    serviceBars = [
      { label: 'Sur place', sub: plural(Number(sb.dine_in?.count || 0), 'ticket', 'tickets'), value: sb.dine_in?.revenue === null ? null : Number(sb.dine_in?.revenue || 0), barValue: sb.dine_in?.revenue === null ? sb.dine_in?.count || 0 : undefined, color: '#ea580c' },
      { label: 'À emporter', sub: plural(Number(sb.takeaway?.count || 0), 'ticket', 'tickets'), value: sb.takeaway?.revenue === null ? null : Number(sb.takeaway?.revenue || 0), barValue: sb.takeaway?.revenue === null ? sb.takeaway?.count || 0 : undefined, color: '#0284c7' },
      { label: 'Livraison', sub: plural(Number(sb.delivery?.count || 0), 'ticket', 'tickets'), value: sb.delivery?.revenue === null ? null : Number(sb.delivery?.revenue || 0), barValue: sb.delivery?.revenue === null ? sb.delivery?.count || 0 : undefined, color: '#059669' },
    ].filter((r) => (r.value === null ? r.barValue > 0 : r.value > 0));
  } else {
    const serviceTotals = { dine_in: { total: 0, count: 0 }, takeaway: { total: 0, count: 0 }, delivery: { total: 0, count: 0 } };
    for (const s of completedSalesFallback) {
      const mode = parseSaleMeta(s.notes).serviceMode || 'dine_in';
      const key = serviceTotals[mode] ? mode : 'dine_in';
      serviceTotals[key].total += parseFloat(s.total_amount || 0);
      serviceTotals[key].count += 1;
    }
    serviceBars = [
      { label: 'Sur place', sub: plural(Number(serviceTotals.dine_in.count), 'ticket', 'tickets'), value: serviceTotals.dine_in.total, color: '#ea580c' },
      { label: 'À emporter', sub: plural(Number(serviceTotals.takeaway.count), 'ticket', 'tickets'), value: serviceTotals.takeaway.total, color: '#0284c7' },
      { label: 'Livraison', sub: plural(Number(serviceTotals.delivery.count), 'ticket', 'tickets'), value: serviceTotals.delivery.total, color: '#059669' },
    ].filter((r) => r.value > 0);
  }

  // Répartition nette des encaissements réalisés (ventes validées uniquement, hors paiements en attente, remboursements déduits)
  const pb = dm?.paymentBreakdown || state.cashCurrent?.zReport?.paymentBreakdown || {};
  const PAY_COLORS = { especes: '#059669', wave: '#0284c7', orangeMoney: '#f97316', freeMoney: '#dc2626', mtnMomo: '#ca8a04', otherMobileMoney: '#64748b', carteBancaire: '#7c3aed', virement: '#d97706' };
  const paymentBars = paymentBreakdownRows(pb, payCountry())
    .map((r) => ({ label: r.key === 'especes' ? 'Espèces (net rendu)' : r.label, value: r.value, color: PAY_COLORS[r.key] }))
    .filter((r) => r.value === null || r.value > 0);

  const topProducts = dm?.topProducts || [];

  const companyKey = state.company?.id || 'default';
  const onboardingDismissed = localStorage.getItem(`restogest_onboarding_dismissed_${companyKey}`) === '1';
  const onboardingSteps = [
    {
      done: state.products.length > 0,
      label: '1. Ajouter vos premiers produits',
      hint: 'Créez votre carte et vos prix de vente.',
      route: 'catalog',
      cta: 'Ajouter un produit',
    },
    {
      // Lot D (D3) : cochée seulement quand une vraie table de salle existe (le QR « À emporter » ne compte pas).
      done: (state.qrTables || []).some((t) => t.is_active && t.table_type === 'table'),
      label: '2. Créer vos tables et QR codes',
      hint: 'Organisez votre salle et imprimez vos QR codes.',
      route: 'tables',
      cta: 'Créer une table',
    },
    {
      done: Boolean(state.company?.country_code && state.company?.currency),
      label: '3. Vérifier les infos de l’établissement',
      hint: 'Pays, devise (FCFA/GNF) et numéro WhatsApp du gérant.',
      route: 'subscription',
      cta: 'Vérifier mes infos',
    },
    {
      done: state.sales.length > 0 || Boolean(state.cashCurrent),
      label: '4. Effectuer une première opération de caisse',
      hint: 'Ouvrez votre caisse et enregistrez un premier ticket.',
      route: state.cashCurrent ? 'pos' : 'cash',
      cta: state.cashCurrent ? 'Ouvrir le POS' : 'Ouvrir la caisse',
    },
  ];
  const doneStepsCount = onboardingSteps.filter((s) => s.done).length;
  const showOnboarding = !onboardingDismissed && doneStepsCount < onboardingSteps.length;

  const onboardingHtml = showOnboarding
    ? `
    <div class="card" style="border-color:rgba(234,88,12,0.35);background:linear-gradient(135deg,#fff7ed 0%,#ffffff 65%);">
      <div class="section-head">
        <div>
          <h3 style="margin:0;">Configuration guidée (${doneStepsCount}/${onboardingSteps.length})</h3>
          <p class="muted-text" style="margin-top:4px;">Suivez ces étapes pour démarrer rapidement avec MyRestoGest.</p>
        </div>
        <button id="btn-dismiss-onboarding" type="button" class="btn btn-outline btn-sm">Masquer</button>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin-top:10px;">
        ${onboardingSteps
          .map(
            (st) => `
          <div style="padding:12px;border-radius:12px;border:1px solid ${st.done ? '#a7f3d0' : '#e2e8f0'};background:${st.done ? '#ecfdf5' : '#ffffff'};display:flex;flex-direction:column;justify-content:space-between;gap:8px;">
            <div>
              <strong style="font-size:13px;color:${st.done ? '#047857' : '#0f172a'};">${st.done ? '✓ ' : ''}${esc(st.label)}</strong>
              <p class="muted-text" style="font-size:12px;margin-top:4px;">${esc(st.hint)}</p>
            </div>
            ${
              st.done
                ? '<span class="status-pill status-open" style="align-self:flex-start;">Terminé</span>'
                : `<button type="button" class="btn btn-primary btn-sm" data-jump="${esc(st.route)}" style="align-self:flex-start;">${esc(st.cta)}</button>`
            }
          </div>
        `
          )
          .join('')}
      </div>
    </div>
  `
    : '';

  return `
    ${onboardingHtml}
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
      <span class="muted-text" style="font-size:13px;">Période analysée : <strong>${esc(periodLabels[period] || 'Tout')}</strong>${period === 'custom' && state.dashboardStartDate && state.dashboardEndDate ? ` (${esc(state.dashboardStartDate)} → ${esc(state.dashboardEndDate)})` : ''}</span>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <div class="subtabs" style="margin:0;">
          ${Object.entries(periodLabels)
            .map(
              ([k, lbl]) =>
                `<button type="button" class="subtab ${period === k ? 'active' : ''}" data-dash-period="${esc(k)}">${esc(lbl)}</button>`
            )
            .join('')}
        </div>
        ${period === 'custom'
          ? `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <input id="dash-date-start" type="date" class="input-inline" style="width:auto;min-height:36px;padding:4px 8px;" value="${esc(state.dashboardStartDate)}" />
              <span class="muted-text">→</span>
              <input id="dash-date-end" type="date" class="input-inline" style="width:auto;min-height:36px;padding:4px 8px;" value="${esc(state.dashboardEndDate)}" />
              <button id="btn-dash-apply-dates" type="button" class="btn btn-primary btn-sm">Filtrer</button>
            </div>`
          : ''}
      </div>
    </div>
    <div class="kpi-grid">
      <div class="card kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">CA Aujourd’hui (${todayTickets})</span>
          <span class="kpi-icon is-orange">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>
          </span>
        </div>
        <div class="kpi-value" ${todayRevenue === null ? 'style="font-size:18px;color:var(--text-secondary);"' : onEnter('data-count')}>${esc(money(todayRevenue))}</div>
        <div class="kpi-foot">${cashBlind ? 'Révélé après la clôture de la caisse' : `<span style="font-weight:700;color:${cmpColor};">${cmpSign}${todayVsYesterdayPct}%</span> vs veille (${esc(fmtMoney(yesterdayRevenue, cur))})`}</div>
      </div>

      <div class="card kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">CA ${esc(periodLabels[period] || 'Période')} (${periodTickets})</span>
          <span class="kpi-icon is-green">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/></svg>
          </span>
        </div>
        <div class="kpi-value" ${periodRevenue === null ? 'style="font-size:18px;color:var(--text-secondary);"' : onEnter('data-count')}>${esc(money(periodRevenue))}</div>
        <div class="kpi-foot">Panier moyen : <strong>${esc(money(avgBasket))}</strong> • ${pendingSales.length} en cours</div>
      </div>

      <div class="card kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">${canSeeCosts() ? 'Caisse &amp; valeur du stock' : 'Caisse'}</span>
          <span class="kpi-icon ${cashIsOpen ? 'is-blue' : 'is-red'}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="20" height="12" x="2" y="6" rx="2"/><circle cx="12" cy="12" r="2"/></svg>
          </span>
        </div>
        <div class="kpi-value">${cashIsOpen ? 'Caisse ouverte' : 'Caisse fermée'}</div>
        <div class="kpi-foot">${canSeeCosts() ? `Valeur du stock : ${esc(fmtCost(state.invSummary ? state.invSummary.total_inventory_valuation : 0, cur))}` : (cashIsOpen ? 'Session en cours' : 'Aucune session ouverte')}</div>
      </div>

      <div class="card kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">Alertes Stock</span>
          <span class="kpi-icon ${state.alerts.length > 0 ? 'is-red' : 'is-green'}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          </span>
        </div>
        <div class="kpi-value" ${onEnter('data-count')}>${state.alerts.length}</div>
        <div class="kpi-foot">${Number(state.invSummary?.out_of_stock_count || 0) > 0 ? plural(Number(state.invSummary.out_of_stock_count), 'rupture critique', 'ruptures critiques') : 'Aucune rupture'}</div>
      </div>
    </div>

    ${dashboardServedUnpaidHtml()}
    ${dashboardPurchasesHtml(cur)}

    <div class="two-col">
      <div class="card">
        <div class="section-head">
          <h3>Courbe des ventes — 7 derniers jours</h3>
          <strong class="mono" style="font-size:13px;color:var(--primary);">${esc(cashBlind ? 'Masqué avant clôture' : fmtMoney(dm?.total7d || 0, cur))}</strong>
        </div>
        ${cashBlind ? '<p class="muted-text" style="margin:4px 0 0;font-size:12px;">Aujourd’hui : montant révélé après la clôture de la caisse.</p>' : ''}
        ${renderSvgTrendChart((dm?.series7d || []).filter((p) => p.revenue !== null), cur, { title: 'Ventes sur 7 jours', color: '#ea580c', fill: 'rgba(234, 88, 12, 0.12)' })}
      </div>

      <div class="card">
        <div class="section-head">
          <h3>Évolution des ventes — 30 jours</h3>
          <strong class="mono" style="font-size:13px;color:#0284c7;">${esc(cashBlind ? 'Masqué avant clôture' : fmtMoney(dm?.total30d || 0, cur))}</strong>
        </div>
        ${renderSvgTrendChart((dm?.series30d || []).filter((p) => p.revenue !== null), cur, { title: 'Évolution sur 30 jours', color: '#0284c7', fill: 'rgba(2, 132, 199, 0.11)' })}
      </div>
    </div>

    <div class="card">
      <div class="section-head">
        <h3>Raccourcis opérationnels</h3>
      </div>
      <div class="toolbar">
        <button class="btn btn-primary" data-jump="tables" type="button">Plan de Salle (${occupiedTablesCount}/${activeFloorTables.length})</button>
        <button class="btn btn-amber" data-jump="pos" type="button">Vendre (POS)</button>
        <button class="btn btn-outline" data-jump="catalog" type="button">Catalogue &amp; Recettes</button>
        <button class="btn btn-outline" data-jump="purchases" type="button">Achats &amp; Fournisseurs</button>
        ${state.cashCurrent || !can('cash:write')
          ? `<button class="btn btn-outline" data-jump="cash" type="button">${state.cashCurrent ? 'Fermer la caisse (Z)' : 'Ouvrir la caisse'}</button>`
          : '<button class="btn btn-outline" id="btn-dash-open-cash" type="button">Ouvrir la caisse</button>'}
        ${can('subscription:manage') ? `<button class="btn btn-outline" data-jump="subscription" type="button">Abonnement</button>` : ''}
      </div>
    </div>

    <div class="two-col">
      <div class="card">
        <div class="section-head">
          <h3>Top 5 des produits les plus vendus</h3>
          <span class="muted-text" style="font-size:12px;">${esc(periodLabels[period] || 'Tout')}</span>
        </div>
        ${topProducts.length === 0
          ? '<p class="muted-text" style="margin:6px 0 0;">Aucune vente produit enregistrée sur cette période.</p>'
          : renderHorizontalBars(
              topProducts.map((tp, idx) => ({
                label: `${idx + 1}. ${tp.productName}`,
                sub: `${fmtQty(tp.quantitySold)} ${tp.unit ? unitFor(tp.quantitySold, tp.unit) : Math.abs(Number(tp.quantitySold)) >= 2 ? 'vendus' : 'vendu'}`,
                value: tp.revenue,
                barValue: tp.revenue === null ? Number(tp.quantitySold || 0) : undefined,
                color: CATEGORY_ACCENT_PALETTE[idx % CATEGORY_ACCENT_PALETTE.length],
              })),
              cur
            )}
      </div>

      <div class="card">
        <div class="section-head">
          <h3>Encaissements réalisés par moyen</h3>
          <button class="btn btn-outline btn-sm" data-jump="cash" type="button">Caisse</button>
        </div>
        ${renderHorizontalBars(paymentBars, cur)}
      </div>
    </div>

    <div class="card">
      <div class="section-head">
        <h3>Répartition des ventes par mode de service</h3>
        <span class="muted-text" style="font-size:12px;">${esc(periodLabels[period] || 'Tout')}</span>
      </div>
      ${renderHorizontalBars(serviceBars, cur)}
    </div>

    <div class="two-col">
      <div class="card">
        <div class="section-head">
          <h3>Alertes de réapprovisionnement</h3>
          <button class="btn btn-outline btn-sm" data-jump="inventory" type="button">Voir tout</button>
        </div>
        <div class="table-wrap">
          <table class="responsive-table">
            <thead><tr><th>Produit</th><th>Stock</th><th>Seuil</th><th>Niveau</th></tr></thead>
            <tbody>
              ${state.alerts.length === 0
      ? '<tr><td colspan="4" class="muted-text">Aucune alerte de stock bas. Configurez vos seuils dans « Stocks &amp; Alertes » pour être prévenu avant rupture.</td></tr>'
      : state.alerts
        .slice(0, 6)
        .map(
          (a) => `<tr>
                          <td data-label="Produit"><strong>${esc(a.product_name)}</strong></td>
                          <td data-label="Stock" class="mono">${esc(fmtQty(a.current_quantity))} ${esc(unitFor(a.current_quantity, a.unit))}</td>
                          <td data-label="Seuil" class="mono">${esc(fmtQty(a.min_stock_alert))}</td>
                          <td data-label="Niveau"><span class="status-pill ${a.alert_level === 'critical_out_of_stock' ? 'status-critical' : 'status-pending'}">${a.alert_level === 'critical_out_of_stock' ? 'Rupture' : 'Stock bas'}</span></td>
                        </tr>`
        )
        .join('')
    }
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="section-head">
          <h3>Dernières commandes</h3>
          <button class="btn btn-outline btn-sm" data-jump="pos" type="button">POS</button>
        </div>
        <div class="table-wrap">
          <table class="responsive-table">
            <thead><tr><th>Facture</th><th>Service / Table</th><th>Montant</th><th>Statut</th></tr></thead>
            <tbody>
              ${state.sales.length === 0
      ? `<tr><td colspan="4">${renderIllustratedEmptyState({
          kind: 'pos_cart',
          title: 'Aucune vente enregistrée pour le moment',
          subtitle: 'Ouvrez une session de caisse puis encaissez votre premier ticket en POS.',
          ctaJump: state.cashCurrent ? 'pos' : 'cash',
          ctaLabel: state.cashCurrent ? 'Ouvrir la caisse POS' : 'Ouvrir une session de caisse',
          compact: true,
        })}</td></tr>`
      : state.sales
        .slice(0, 6)
        .map((s) => {
          const m = parseSaleMeta(s.notes);
          // Lot C : caisse ouverte, hors propriétaire → montant masqué pour les tickets encaissés de la caisse
          // en cours (tout moyen de paiement). Commandes en attente et caisses clôturées : montant visible.
          // Affichage seulement : Caisse & POS (remboursement, réimpression) garde les montants.
          const hideAmount = !!state.cashCurrent && !canSeeDrawerAmount() && s.status === 'completed' && s.cash_session_id === state.cashCurrent.id;
          return `<tr>
                          <td data-label="Facture" class="mono"><strong>${esc(s.invoice_number)}</strong></td>
                          <td data-label="Service">${esc(serviceModeSummary(m))}</td>
                          <td data-label="Montant" class="mono">${hideAmount ? '<span class="muted-text">Masqué avant clôture</span>' : esc(fmtMoney(s.status === 'pending' ? saleDisplayTotal(s) : s.total_amount, cur))}</td>
                          <td data-label="Statut">${statusBadge(s.status)}</td>
                        </tr>`;
        })
        .join('')
    }
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function bindDashboard() {
  document.getElementById('btn-dash-open-cash')?.addEventListener('click', () => openCashOpeningModal());
  // « Encaisser » : la liste des commandes s'ouvre sur « Servies » (l'onglet « En cours » ne les montre pas).
  document.getElementById('btn-dash-served-unpaid')?.addEventListener('click', () => {
    state.subtabs.qrOrders = 'live';
    state.qrOrderStatusFilter = 'served';
    setRoute('qr-orders');
  });
  document.querySelectorAll('[data-dash-period]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextPeriod = btn.dataset.dashPeriod || 'all';
      state.dashboardPeriod = nextPeriod;
      if (nextPeriod === 'custom' && (!state.dashboardStartDate || !state.dashboardEndDate)) {
        const todayIso = new Date().toISOString().slice(0, 10);
        state.dashboardStartDate = state.dashboardStartDate || todayIso;
        state.dashboardEndDate = state.dashboardEndDate || todayIso;
      }
      renderRoute();
      await reloadDashboardMetricsOnly();
    });
  });
  document.getElementById('btn-dash-apply-dates')?.addEventListener('click', async () => {
    const s = document.getElementById('dash-date-start')?.value || '';
    const e = document.getElementById('dash-date-end')?.value || '';
    if (!s || !e || s > e) {
      showToast('Veuillez choisir une plage de dates valide (Début <= Fin).', 'warning');
      return;
    }
    state.dashboardStartDate = s;
    state.dashboardEndDate = e;
    await reloadDashboardMetricsOnly();
  });
  document.getElementById('btn-dismiss-onboarding')?.addEventListener('click', () => {
    const companyKey = state.company?.id || 'default';
    localStorage.setItem(`restogest_onboarding_dismissed_${companyKey}`, '1');
    renderRoute();
  });
}

// ---------------- 1B. PLAN DE SALLE VISUEL ----------------
function mapPendingSalesByTable() {
  const byTable = new Map();
  for (const s of state.sales) {
    if (s.status !== 'pending') continue;
    const meta = parseSaleMeta(s.notes);
    if (meta.tableCode && !byTable.has(meta.tableCode)) {
      byTable.set(meta.tableCode, { sale: s, meta });
    }
  }
  return byTable;
}

function renderTables() {
  const cur = CURRENCY();
  const byTable = mapPendingSalesByTable();
  const visibleTables =
    state.tableZone === 'all'
      ? FLOOR_TABLES
      : FLOOR_TABLES.filter((t) => t.zone === state.tableZone);

  let occupiedCount = 0;
  let billCount = 0;
  let roomTotal = 0;

  for (const t of FLOOR_TABLES) {
    const entry = byTable.get(t.code);
    if (entry) {
      if (entry.meta.tableState === 'bill_requested') {
        billCount += 1;
      } else {
        occupiedCount += 1;
      }
      roomTotal += parseFloat(entry.sale.total_amount || 0);
    }
  }
  const freeCount = FLOOR_TABLES.length - occupiedCount - billCount;

  return `
    <div class="kpi-grid">
      <div class="card kpi-card">
        <div class="kpi-label">Tables Libres</div>
        <div class="kpi-value" style="color:var(--success)">${freeCount}</div>
        <div class="kpi-foot">Sur ${FLOOR_TABLES.length} emplacements</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Tables Occupées</div>
        <div class="kpi-value" style="color:var(--primary)">${occupiedCount}</div>
        <div class="kpi-foot">Commandes en service</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Additions en cours</div>
        <div class="kpi-value" style="color:var(--info)">${billCount}</div>
        <div class="kpi-foot">En attente d'encaissement</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Encours Salle</div>
        <div class="kpi-value">${esc(fmtMoney(roomTotal, cur))}</div>
        <div class="kpi-foot">Total des tables ouvertes</div>
      </div>
    </div>

    <div class="card">
      <div class="section-head">
        <h3>Plan de Salle Visuel</h3>
        <div class="category-strip" style="margin:0;padding:0;">
          ${['all', 'Salle', 'Terrasse', 'Comptoir']
      .map(
        (z) =>
          `<button type="button" class="cat-chip ${state.tableZone === z ? 'active' : ''}" data-table-zone="${z}">${z === 'all' ? 'Toutes les zones' : z}</button>`
      )
      .join('')}
        </div>
      </div>

      <div class="floor-grid">
        ${visibleTables
      .map((t) => {
        const entry = byTable.get(t.code);
        const isBill = entry?.meta.tableState === 'bill_requested';
        const cardCls = !entry ? 'is-free' : isBill ? 'is-bill' : 'is-occupied';
        const statusText = !entry ? 'Libre' : isBill ? 'Addition en cours' : 'Occupée';
        const pillCls = !entry ? 'status-open' : isBill ? 'status-info' : 'status-pending';
        const amount = entry ? parseFloat(entry.sale.total_amount || 0) : 0;

        return `<div class="table-card ${cardCls}">
              <div>
                <div class="table-card-head">
                  <div>
                    <div class="table-card-title">${esc(t.name)}</div>
                    <div class="table-card-zone">${esc(t.zone)} • ${t.seats} pl.</div>
                  </div>
                  <span class="status-pill ${pillCls}">${esc(statusText)}</span>
                </div>
                ${entry
            ? `<div style="margin-top:10px;">
                        <div class="table-card-amount">${esc(fmtMoney(amount, cur))}</div>
                        <div class="muted-text mono" style="font-size:11px;">${esc(entry.sale.invoice_number)} • ${esc(entry.sale.total_items_count || 0)} art.</div>
                      </div>`
            : `<div class="muted-text" style="margin-top:12px;">Prête pour de nouveaux clients</div>`
          }
              </div>

              <div class="table-card-actions">
                ${!entry
            ? `<button type="button" class="btn btn-success btn-sm btn-full" data-open-table="${esc(t.code)}">Ouvrir la table</button>`
            : `
                      <button type="button" class="btn btn-primary btn-sm" data-pos-table-sale="${esc(entry.sale.id)}" style="flex:1;">+ Commander / Encaisser</button>
                      ${!isBill
              ? `<button type="button" class="btn btn-outline btn-sm" data-bill-table="${esc(entry.sale.id)}">Addition</button>`
              : `<button type="button" class="btn btn-whatsapp btn-sm" data-wa-sale="${esc(entry.sale.id)}">WhatsApp</button>`
            }
                    `
          }
              </div>
            </div>`;
      })
      .join('')}
      </div>
    </div>
  `;
}

function bindTables() {
  document.querySelectorAll('[data-table-zone]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tableZone = btn.dataset.tableZone;
      renderRoute();
    });
  });

  document.querySelectorAll('[data-open-table]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const table = FLOOR_TABLES.find((t) => t.code === btn.dataset.openTable);
        if (!table) return;
        const notes = serializeSaleMeta({
          serviceMode: 'dine_in',
          tableCode: table.code,
          tableName: table.name,
          tableState: 'occupied',
        });
        const res = await apiFetch('/api/sales', { method: 'POST', body: { notes } });
        state.activeSale = { ...res.data, paidAmount: 0, items: [], payments: [] };
        showToast(`${table.name} ouverte — ajoutez vos articles`, 'success');
        await refreshAllData();
        setRoute('pos');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-pos-table-sale]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch(`/api/sales/${btn.dataset.posTableSale}`);
        state.activeSale = res.data;
        setRoute('pos');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-bill-table]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const detail = await apiFetch(`/api/sales/${btn.dataset.billTable}`);
        const curMeta = parseSaleMeta(detail.data.notes);
        await apiFetch(`/api/sales/${btn.dataset.billTable}`, {
          method: 'PUT',
          body: { notes: serializeSaleMeta({ ...curMeta, tableState: 'bill_requested' }) },
        });
        showToast('Addition demandée pour la table', 'info');
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-wa-sale]').forEach((btn) => {
    btn.addEventListener('click', () => openWhatsAppSaleModal(btn.dataset.waSale));
  });
}

// ---------------- 2. POS, LIVRAISON & WHATSAPP ----------------
function fmtTrackingLabel(mode) {
  const map = {
    direct: 'Stock direct',
    recipe_on_sale: 'Par fiche recette',
    none: 'Sans suivi stock',
  };
  return map[mode] || mode || '—';
}

function fmtMovementTypeLabel(type) {
  const map = {
    purchase_in: 'Entrée achat',
    sale_out: 'Sortie vente',
    recipe_out: 'Sortie recette',
    cancel_in: 'Retour annulation',
    loss: 'Perte / Casse',
    adjustment: 'Ajustement stock',
    production_in: 'Entrée production',
    sale_reversal: "Retour d'annulation",
  };
  return map[type] || (type ? 'Autre mouvement' : '—');
}

function fmtSourceTypeLabel(source) {
  const map = {
    sale: 'Vente POS',
    purchase: 'Achat fournisseur',
    manual: 'Ajustement manuel',
    cancel: 'Annulation',
    sale_cancellation: 'Annulation de vente',
  };
  return map[source] || '—';
}

/**
 * Redimensionne et compresse une photo sélectionnée côté client (max 480px, JPEG)
 * afin d'assurer un chargement instantané sur réseau mobile.
 */
async function compressProductImageFile(file) {
  if (!file) return null;
  const mime = String(file.type || '').toLowerCase();
  if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(mime)) {
    throw new Error('Format image non supporté. Choisissez une image JPG, PNG ou WebP.');
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Impossible de lire le fichier image sélectionné.'));
    reader.readAsDataURL(file);
  });

  if (typeof Image === 'undefined') {
    if (dataUrl.length > 700000) throw new Error('Image trop volumineuse (max 500 Ko).');
    return dataUrl;
  }

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const maxSide = 480;
        let w = img.naturalWidth || img.width || 480;
        let h = img.naturalHeight || img.height || 480;
        if (w > maxSide || h > maxSide) {
          if (w >= h) {
            h = Math.max(1, Math.round((h * maxSide) / w));
            w = maxSide;
          } else {
            w = Math.max(1, Math.round((w * maxSide) / h));
            h = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(dataUrl);
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        let compressed = canvas.toDataURL('image/jpeg', 0.8);
        if (compressed.length > 260000) {
          compressed = canvas.toDataURL('image/jpeg', 0.65);
        }
        if (compressed.length > 700000) {
          reject(new Error('Image encore trop volumineuse après compression (max 500 Ko).'));
          return;
        }
        resolve(compressed);
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('Le fichier sélectionné n’est pas une image valide.'));
    img.src = dataUrl;
  });
}

function getSellablePosProducts() {
  if (Array.isArray(state.posProducts) && state.posProducts.length > 0) {
    return state.posProducts;
  }
  return (state.products || []).filter(
    (p) =>
      p.is_active !== false &&
      ['finished_good', 'service'].includes(p.product_type) &&
      parseFloat(p.selling_price || 0) > 0
  );
}

function getQuickCashDenominations(cur) {
  return cur === 'GNF'
    ? [20000, 50000, 100000, 200000]
    : [1000, 2000, 5000, 10000];
}

function getActivePosContext() {
  const sale = state.activeSale;
  if (sale) {
    const meta = parseSaleMeta(sale.notes);
    return {
      isDraft: false,
      sale,
      status: sale.status,
      meta,
      items: sale.items || [],
      payments: sale.payments || [],
      summary: computeSaleSummary(sale),
    };
  }
  const d = state.draftCart || createEmptyDraftCart();
  const meta = {
    serviceMode: d.serviceMode || 'dine_in',
    tableCode: d.tableCode || '',
    tableName: d.tableName || '',
    tableState: d.tableState || 'occupied',
    customerName: d.customerName || '',
    customerPhone: d.customerPhone || '',
    deliveryZone: d.deliveryZone || '',
    deliveryFee: Number(d.deliveryFee || 0),
    courierName: d.courierName || '',
    freeNote: '',
  };
  return {
    isDraft: true,
    sale: null,
    status: 'pending',
    meta,
    items: d.items || [],
    payments: [],
    summary: computeSaleSummary({
      items: d.items || [],
      discountAmount: d.discountAmount || 0,
      delivery_fee: meta.serviceMode === 'delivery' ? meta.deliveryFee : 0,
      notes: serializeSaleMeta(meta),
      paidAmount: 0,
    }),
  };
}

function computeSaleSummary(sale) {
  const items = sale?.items || [];
  const meta = sale?.notes ? parseSaleMeta(sale.notes) : {};
  const subtotal = items.reduce((sum, it) => sum + parseFloat(it.subtotal || 0), 0);
  const discount = Math.max(0, parseFloat(sale?.discount_amount ?? sale?.discountAmount ?? 0) || 0);
  const rawDelivery = parseFloat(sale?.delivery_fee ?? meta.deliveryFee ?? 0) || 0;
  const deliveryFee = Math.max(0, rawDelivery);
  const taxRate = parseFloat(state.company?.default_tax_rate || 0);
  const taxable = Math.max(0, subtotal - discount);
  const tax = Math.round(taxable * taxRate) / 100;
  const total = Math.round((taxable + tax + deliveryFee) * 100) / 100;
  const paid = parseFloat(sale?.paidAmount || 0);
  const remaining = Math.max(0, Math.round((total - paid) * 100) / 100);
  return { subtotal, discount, deliveryFee, taxRate, tax, total, paid, remaining };
}

function buildWhatsAppReceiptText(payload) {
  const cur = payload.currency || CURRENCY();
  const meta = parseSaleMeta(payload.notes);
  const deliveryFee = parseFloat(payload.deliveryFee ?? meta.deliveryFee ?? 0) || 0;
  const lines = [
    `*${payload.companyName || 'MyRestoGest'}*`,
    `Facture : *${payload.invoiceNumber}*`,
    `Mode : ${serviceModeSummary(meta)}`,
  ];
  if (meta.customerName) lines.push(`Client : ${meta.customerName}`);
  if (meta.customerPhone) lines.push(`Tél : ${meta.customerPhone}`);
  if (meta.serviceMode === 'delivery') {
    if (meta.deliveryZone) lines.push(`Zone / Adresse : ${meta.deliveryZone}`);
    if (meta.courierName) lines.push(`Livreur : ${meta.courierName}`);
  }
  lines.push('-------------------------');
  for (const it of payload.items || []) {
    lines.push(`• ${fmtQty(it.quantity)}x ${it.productName} : ${fmtMoney(it.subtotal, cur)}`);
  }
  if (deliveryFee > 0) {
    lines.push(`Frais de livraison : ${fmtMoney(deliveryFee, cur)}`);
  }
  lines.push('-------------------------');
  if (payload.discount > 0) lines.push(`Remise : -${fmtMoney(payload.discount, cur)}`);
  lines.push(`*TOTAL : ${fmtMoney(payload.total, cur)}*`);
  if ((payload.payments || []).length > 0) {
    const payText = payload.payments
      .map((p) => {
        const ch = parseFloat(p.change_amount ?? p.changeAmount ?? 0);
        const amtStr = fmtMoney(p.amount, cur);
        return ch > 0
          ? `${methodLabel(p.payment_method || p.method, p.reference)} (${amtStr}, rendu ${fmtMoney(ch, cur)})`
          : `${methodLabel(p.payment_method || p.method, p.reference)} (${amtStr})`;
      })
      .join(', ');
    lines.push(`Règlement : ${payText}`);
  }
  lines.push('Merci pour votre confiance !');
  return lines.join('\n');
}

async function openWhatsAppSaleModal(saleId) {
  try {
    const res = await apiFetch(`/api/sales/${saleId}`);
    const s = res.data;
    const summary = computeSaleSummary(s);
    const meta = parseSaleMeta(s.notes);
    const text = buildWhatsAppReceiptText({
      companyName: state.company?.name,
      currency: CURRENCY(),
      invoiceNumber: s.invoice_number,
      notes: s.notes,
      items: (s.items || []).map((it) => ({
        productName: it.product_name,
        quantity: it.quantity,
        subtotal: it.subtotal,
      })),
      discount: summary.discount,
      deliveryFee: summary.deliveryFee,
      total: summary.total,
      payments: s.payments || [],
    });

    const clientDigits = cleanWaDigits(meta.customerPhone || s.customer_phone);
    const clientWaUrl = clientDigits
      ? `https://wa.me/${clientDigits}?text=${encodeURIComponent(text)}`
      : `https://wa.me/?text=${encodeURIComponent(text)}`;
    const genericWaUrl = `https://wa.me/?text=${encodeURIComponent(text)}`;

    openModal(
      `Récapitulatif WhatsApp • ${s.invoice_number}`,
      `
        <div class="form-stack">
          <div class="field">
            <label>Aperçu du message client / livreur</label>
            <textarea id="wa-preview-msg" rows="11" class="mono" style="font-size:12px;">${esc(text)}</textarea>
          </div>
          <div class="toolbar">
            <a id="wa-send-client-link" href="${esc(clientWaUrl)}" target="_blank" rel="noopener" class="btn btn-whatsapp" style="text-decoration:none;flex:1;">
              ${clientDigits ? `Envoyer au Client (${esc(meta.customerPhone)})` : 'Ouvrir WhatsApp'}
            </a>
            <a href="${esc(genericWaUrl)}" target="_blank" rel="noopener" class="btn btn-outline" style="text-decoration:none;">
              Envoyer au Livreur
            </a>
            <button id="btn-copy-wa-text" type="button" class="btn btn-outline">Copier</button>
          </div>
        </div>
      `
    );

    document.getElementById('btn-copy-wa-text')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(document.getElementById('wa-preview-msg').value);
        showToast('Message copié dans le presse-papiers !', 'success');
      } catch {
        showToast('Copie manuelle requise dans votre navigateur', 'warning');
      }
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function evaluateChangeBannerState(remaining, rawTendered, payChannel, cur) {
  const tendered = parseFloat(rawTendered);
  if (remaining <= 0) {
    return { cls: 'is-change', html: '<span>Ticket intégralement réglé</span><strong>Prêt à finaliser</strong>' };
  }
  if (!Number.isFinite(tendered) || tendered <= 0) {
    return { cls: 'is-short', html: `<span>Reste à encaisser</span><strong>${esc(fmtMoney(remaining, cur))}</strong>` };
  }
  const diff = Math.round((tendered - remaining) * 100) / 100;
  if (payChannel === 'cash') {
    if (diff >= 0) {
      return {
        cls: 'is-change',
        html: `<span>Monnaie à rendre</span><strong class="mono">${esc(fmtMoney(diff, cur))}</strong>`,
      };
    }
    return {
      cls: 'is-short',
      html: `<span>Il manque</span><strong class="mono">${esc(fmtMoney(Math.abs(diff), cur))}</strong>`,
    };
  }
  if (diff > 0.01) {
    return {
      cls: 'is-invalid',
      html: '<span>Rendu monnaie réservé aux espèces</span><strong class="mono">Ajuster montant</strong>',
    };
  }
  if (diff < -0.01) {
    return {
      cls: 'is-short',
      html: `<span>Il manque</span><strong class="mono">${esc(fmtMoney(Math.abs(diff), cur))}</strong>`,
    };
  }
  return { cls: 'is-change', html: `<span>Montant exact</span><strong class="mono">${esc(fmtMoney(remaining, cur))}</strong>` };
}

function renderPos() {
  const cur = CURRENCY();
  const posProducts = getSellablePosProducts();
  const posCategories = state.categories.filter((c) => posProducts.some((p) => p.category_id === c.id));
  const filteredProducts = posProducts.filter((p) => {
    const matchSearch =
      !state.posFilter.search ||
      p.name.toLowerCase().includes(state.posFilter.search.toLowerCase());
    const matchCat = !state.posFilter.categoryId || p.category_id === state.posFilter.categoryId;
    // Lot D (D4) : « Voir » du rappel des produits indisponibles.
    const matchAvail = !state.posFilter.unavailableOnly || p.is_unavailable === true;
    return matchSearch && matchCat && matchAvail;
  });
  const posUnavailableCount = posProducts.filter((p) => p.is_unavailable === true).length;

  const ctx = getActivePosContext();
  const sale = ctx.sale;
  const meta = ctx.meta;
  const summary = ctx.summary;
  const items = ctx.items;
  const qtyByProduct = new Map();
  for (const it of items) {
    qtyByProduct.set(it.product_id, (qtyByProduct.get(it.product_id) || 0) + parseFloat(it.quantity || 0));
  }
  const totalCartItems = items.reduce((s, it) => s + parseFloat(it.quantity || 0), 0);
  // Bouton « − » des cartes : seulement si le panier est modifiable (brouillon ou vente en attente)
  const cartEditable = !sale || sale.status === 'pending';
  const denoms = getQuickCashDenominations(cur);
  const defaultTenderedVal =
    state.posTenderedOverride !== null && state.posTenderedOverride !== undefined
      ? state.posTenderedOverride
      : summary.remaining > 0
        ? summary.remaining
        : '';
  const bannerState = evaluateChangeBannerState(summary.remaining, defaultTenderedVal, state.payChannel, cur);

  return `
    <div class="pos-grid">
      <div class="pos-left">
        <div class="card">
          <div class="section-head">
            <h3>Carte &amp; Produits vendables</h3>
            <input id="pos-search" class="input-inline" type="search" placeholder="Rechercher un plat, boisson..." value="${esc(state.posFilter.search)}" style="max-width:260px;" />
          </div>

          <div class="category-strip">
            <button type="button" class="cat-chip ${!state.posFilter.categoryId ? 'active' : ''}" data-pos-cat="">Tous (${posProducts.length})</button>
            ${posCategories
      .map(
        (c) => `<button type="button" class="cat-chip ${state.posFilter.categoryId === c.id ? 'active' : ''}" data-pos-cat="${esc(c.id)}">${esc(c.name)}</button>`
      )
      .join('')}
          </div>
          ${unavailableReminderHtml(posUnavailableCount, 'data-pos-unavailable', Boolean(state.posFilter.unavailableOnly))}

          ${filteredProducts.length === 0
      ? emptyHtml('catalog', 'Aucun produit vendable trouvé', 'Seuls les plats, pâtisseries, boissons et services actifs avec prix > 0 s’affichent en caisse.', { jump: 'catalog', label: 'Créer mon premier produit', perm: 'catalog:write' })
      : `<div class="product-grid">
                  ${filteredProducts
        .map((p) => {
          const inCartQty = qtyByProduct.get(p.id) || 0;
          const tileCls =
            p.inventory_tracking === 'recipe_on_sale'
              ? 'is-recipe'
              : p.inventory_tracking === 'none'
                ? 'is-service'
                : '';
          // Lot D (D4) : plat par recette = portions encore faisables avec le stock des ingrédients
          // (« Recette » seulement si un ingrédient n'a pas de stock suivi).
          const portions = p.feasible_portions === null || p.feasible_portions === undefined ? null : Number(p.feasible_portions);
          const stockText =
            p.inventory_tracking === 'none'
              ? 'Service'
              : p.inventory_tracking === 'recipe_on_sale'
                ? (portions === null ? 'Recette' : `${fmtQty(portions)} ${portions > 1 ? 'portions' : 'portion'}`)
                : `${fmtQty(p.current_stock)} ${unitFor(p.current_stock, p.unit)}`;
          // Lot D (D4) : « Indisponible » (barré, non cliquable) ; « Reste N » si une quantité disponible
          // est saisie (moins ce qui est déjà dans le panier pas encore envoyé).
          const unavailable = p.is_unavailable === true;
          const draftMode = !state.activeSale || state.activeSale.status !== 'pending';
          const remainingShown = p.available_remaining === null || p.available_remaining === undefined
            ? null
            : Math.max(0, Number(p.available_remaining) - (draftMode ? inCartQty : 0));
          const accentColor = getCategoryAccentColor(p.category_name, p.category_color);
          // Carte = AJOUTER 1 (inchangé). Produit déjà au panier : bouton « − » voisin (un bouton ne peut pas
          // en contenir un autre) qui retire 1 ; à 0 le produit sort du panier et le bouton disparaît.
          return `<div class="product-tile-wrap${inCartQty > 0 && cartEditable ? ' in-cart' : ''}">
                      <button class="product-tile ${tileCls}${unavailable ? ' is-unavailable' : ''}" type="button" data-pos-add="${esc(p.id)}"${unavailable ? ` disabled aria-disabled="true" title="Indisponible : à remettre en vente dans le Catalogue"` : ''} style="border-top:3px solid ${esc(accentColor)};">
                        ${inCartQty > 0 ? `<span class="product-tile-badge">${esc(fmtQty(inCartQty))}</span>` : ''}
                        ${unavailable ? '<span class="product-tile-unavailable">Indisponible</span>' : remainingShown !== null ? `<span class="product-tile-avail">Reste ${esc(fmtQty(remainingShown))}</span>` : ''}
                        ${p.image_url ? `<img src="${esc(p.image_url)}" alt="${esc(p.name)}" style="width:100%;height:74px;object-fit:cover;border-radius:6px;margin-bottom:6px;" />` : ''}
                        <span class="product-tile-name">${esc(p.name)}</span>
                        <div>
                          <div class="product-tile-price">${esc(fmtMoney(p.selling_price, cur))}</div>
                          <div class="product-tile-meta">
                            <span>${esc(p.category_name || 'Carte')}</span>
                            <span>${esc(stockText)}</span>
                          </div>
                        </div>
                      </button>
                      ${inCartQty > 0 && cartEditable
            ? `<button type="button" class="product-tile-minus" data-cart-minus="${esc(p.id)}" aria-label="Retirer 1 ${esc(p.name)} du panier" title="Retirer 1">−</button>`
            : ''}
                    </div>`;
        })
        .join('')}
                </div>`
    }
        </div>

        ${totalCartItems > 0
      ? `<div class="mobile-pos-jump">
                <button id="btn-mobile-jump-ticket" type="button" class="btn btn-primary btn-full" style="box-shadow: var(--shadow-md);">
                  Voir panier (${esc(fmtQty(totalCartItems))} art.) • ${esc(fmtMoney(summary.total, cur))}
                </button>
              </div>`
      : ''
    }

        <div class="card">
          <div class="section-head">
            <h3>Commandes récentes</h3>
            <button id="btn-new-sale" type="button" class="btn btn-outline btn-sm">+ Nouveau panier</button>
          </div>
          <div class="table-wrap">
            <table class="responsive-table">
              <thead><tr><th>Facture</th><th>Service</th><th>Total</th><th>Statut</th><th>Actions</th></tr></thead>
              <tbody>
                ${state.sales.length === 0
      ? `<tr><td colspan="5">${emptyHtml('pos_cart', 'Aucune commande enregistrée', 'Vos ventes apparaîtront ici dès le premier encaissement.')}</td></tr>`
      : state.sales
        .slice(0, 15)
        .map((s) => {
          const sMeta = parseSaleMeta(s.notes);
          const sTotal = saleDisplayTotal(s);
          return `<tr>
                            <td data-label="Facture" class="mono"><strong>${esc(s.invoice_number)}</strong></td>
                            <td data-label="Service">${esc(serviceModeSummary(sMeta))}</td>
                            <td data-label="Total" class="mono">${esc(fmtMoney(sTotal, cur))}</td>
                            <td data-label="Statut">${statusBadge(s.status)}</td>
                            <td data-label="Actions">
                              <div class="toolbar" style="justify-content:flex-end;">
                                <button class="btn btn-outline btn-sm" data-select-sale="${esc(s.id)}" type="button">${s.status === 'pending' ? 'Reprendre' : 'Ouvrir'}</button>
                                <button class="btn btn-whatsapp btn-sm" data-wa-sale="${esc(s.id)}" type="button">WhatsApp</button>
                                ${s.status === 'completed'
              ? `<button class="btn btn-outline btn-sm" data-receipt-sale="${esc(s.id)}" type="button">Ticket</button>`
              : ''
            }
                                ${s.status !== 'cancelled' && can(s.status === 'completed' ? 'sales:refund' : 'sales:cancel')
              ? `<button class="btn btn-danger btn-sm" data-cancel-sale="${esc(s.id)}" type="button">Annuler</button>`
              : ''
            }
                              </div>
                            </td>
                          </tr>`;
        })
        .join('')
    }
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div id="pos-ticket-card" class="card ticket-panel">
        ${state.lastPosReceipt
      ? `<div class="pos-express-receipt-banner ${take(`pos-receipt:${state.lastPosReceipt.saleId}`, 'm-enter is-new')}">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                <div>
                  <strong><span class="pos-receipt-check">✓</span> Encaissement validé • ${esc(state.lastPosReceipt.receiptHeader?.invoiceNumber || '')}</strong>
                  <div style="font-size:12px;margin-top:3px;">
                    Net encaissé : <strong class="mono">${esc(fmtMoney(state.lastPosReceipt.totals?.totalAmount || 0, cur))}</strong>
                    ${Number(state.lastPosReceipt.totals?.changeAmount || 0) > 0
          ? ` • Monnaie rendue : <strong class="mono">${esc(fmtMoney(state.lastPosReceipt.totals.changeAmount, cur))}</strong>`
          : ''
        }
                  </div>
                </div>
                <span class="pos-receipt-slot" aria-hidden="true"><span class="pos-receipt-paper"><i></i><i></i><i></i></span></span>
                <button id="btn-pos-clear-receipt" type="button" class="btn btn-outline btn-sm" aria-label="Fermer">✕</button>
              </div>
              <div class="toolbar" style="margin-top:8px;">
                <button type="button" class="btn btn-outline btn-sm" data-receipt-sale="${esc(state.lastPosReceipt.saleId)}">🖨️ Reçu</button>
                <button type="button" class="btn btn-whatsapp btn-sm" data-wa-sale="${esc(state.lastPosReceipt.saleId)}">WhatsApp</button>
              </div>
            </div>`
      : ''
    }

        <div class="section-head" style="margin-bottom:0;">
          <div>
            <h3>${sale ? `Ticket ${esc(sale.invoice_number)}` : 'Caisse Express'}</h3>
            <span class="muted-text">${sale ? `${statusBadge(sale.status)} • ${esc(serviceModeSummary(meta))}` : esc(serviceModeSummary(meta))}</span>
          </div>
          <div class="toolbar">
            ${sale
      ? `<button class="btn btn-whatsapp btn-sm" data-wa-sale="${esc(sale.id)}" type="button">WhatsApp</button>`
      : items.length > 0
        ? `<button id="btn-clear-draft-cart" class="btn btn-outline btn-sm" type="button">Vider</button>`
        : ''
    }
            ${sale && sale.status === 'completed'
      ? `<button class="btn btn-outline btn-sm" data-receipt-sale="${esc(sale.id)}" type="button">Reçu</button>`
      : ''
    }
          </div>
        </div>

        ${!state.cashCurrent
      ? `<div class="alert-callout">
                <span>Caisse fermée : requise pour espèces.</span>
                <button id="btn-pos-open-cash" type="button" class="btn btn-amber btn-sm">Ouvrir</button>
              </div>`
      : ''
    }

        ${ctx.status === 'pending' ? posCustomerHtml(sale) : ''}

        ${ctx.status === 'pending'
      ? `<div class="delivery-box">
              <div class="service-mode-pills">
                <button type="button" class="service-pill ${meta.serviceMode === 'dine_in' ? 'active' : ''}" data-service-mode="dine_in">Sur place</button>
                <button type="button" class="service-pill ${meta.serviceMode === 'takeaway' ? 'active' : ''}" data-service-mode="takeaway">À emporter</button>
                <button type="button" class="service-pill ${meta.serviceMode === 'delivery' ? 'active' : ''}" data-service-mode="delivery">Livraison</button>
              </div>

              ${meta.serviceMode === 'dine_in'
          ? `<div class="field-row">
                      <div class="field">
                        <label>Table attribuée</label>
                        <select id="pos-table-select">
                          <option value="">Comptoir / Libre</option>
                          ${getActiveFloorTables().map(
            (t) =>
              `<option value="${esc(t.code)}" ${meta.tableCode === t.code ? 'selected' : ''}>${esc(t.name)} (${esc(t.zone)})</option>`
          ).join('')}
                        </select>
                      </div>
                      <div class="field">
                        <label>Statut table</label>
                        <select id="pos-table-state">
                          <option value="occupied" ${meta.tableState !== 'bill_requested' ? 'selected' : ''}>Occupée</option>
                          <option value="bill_requested" ${meta.tableState === 'bill_requested' ? 'selected' : ''}>Addition en cours</option>
                        </select>
                      </div>
                    </div>`
          : `<form id="pos-delivery-form" class="form-stack" style="gap:8px;">
                      <div class="field-row">
                        <div class="field">
                          <label>Client</label>
                          <input id="deliv-name" data-field="customerName" class="input-inline" placeholder="Nom client" value="${esc(meta.customerName)}" />
                        </div>
                        <div class="field">
                          <label>Tél WhatsApp</label>
                          <input id="deliv-phone" data-field="customerPhone" class="input-inline" placeholder="${esc(phoneExample(state.company))}" value="${esc(meta.customerPhone)}" />
                        </div>
                      </div>
                      ${meta.serviceMode === 'delivery'
            ? `<div class="field-row">
                              <div class="field">
                                <label>Zone / Quartier</label>
                                <input id="deliv-zone" data-field="deliveryZone" class="input-inline" placeholder="Ex: Almadies / Kaloum" value="${esc(meta.deliveryZone)}" />
                              </div>
                              <div class="field">
                                <label>Frais livraison inclus (${esc(currencyLabel(cur))})</label>
                                <input id="deliv-fee" data-field="deliveryFee" class="input-inline" type="number" min="0" step="100" value="${esc(summary.deliveryFee)}" />
                              </div>
                            </div>
                            <div class="field">
                              <label>Livreur assigné</label>
                              <input id="deliv-courier" data-field="courierName" class="input-inline" placeholder="Ex: Moussa (Moto 2)" value="${esc(meta.courierName)}" />
                            </div>`
            : ''
          }
                      ${sale
            ? `<div class="toolbar">
                              <button type="submit" class="btn btn-outline btn-sm">Enregistrer infos</button>
                            </div>`
            : ''
          }
                    </form>`
        }
            </div>`
      : ''
    }

        <div>
          ${items.length === 0
      ? renderIllustratedEmptyState({
          kind: 'pos_cart',
          title: 'Panier prêt pour l’encaissement',
          subtitle: 'Touchez un plat, une pâtisserie ou une boisson à gauche pour l’ajouter.',
          compact: true,
        })
      : items
        .map(
          (it, idx) => `<div class="ticket-item ${take(`pos-line:${it.product_id}`, 'm-slide-in')}">
                          <div class="ticket-item-info">
                            <div class="ticket-item-name">${esc(it.product_name)}</div>
                            <div class="muted-text mono">${esc(fmtMoney(it.unit_price, cur))} / ${esc(it.unit)}</div>
                          </div>
                          <div class="toolbar">
                            ${ctx.status === 'pending'
              ? `<div class="qty-stepper">
                                    <button type="button" class="qty-btn" data-step-item="${esc(it.id || String(idx))}" data-prod="${esc(it.product_id)}" data-qty="${esc(it.quantity)}" data-price="${esc(it.unit_price)}" data-delta="-1">−</button>
                                    <span class="qty-val ${take(`pos-qty:${it.product_id}`, 'm-pop')}">${esc(fmtQty(it.quantity))}</span>
                                    <button type="button" class="qty-btn" data-step-item="${esc(it.id || String(idx))}" data-prod="${esc(it.product_id)}" data-qty="${esc(it.quantity)}" data-price="${esc(it.unit_price)}" data-delta="1">+</button>
                                  </div>`
              : `<span class="mono">x${esc(fmtQty(it.quantity))}</span>`
            }
                            <span class="mono" style="min-width:74px;text-align:right;"><strong>${esc(fmtMoney(it.subtotal, cur))}</strong></span>
                            ${ctx.status === 'pending'
              ? `<button class="btn btn-danger btn-sm" data-del-sale-item="${esc(it.id || '')}" data-prod-id="${esc(it.product_id)}" type="button" aria-label="Retirer">&times;</button>`
              : ''
            }
                          </div>
                        </div>`
        )
        .join('')
    }
        </div>

        ${ctx.status === 'pending' && items.length > 0
      ? `<form id="sale-discount-form" class="toolbar">
                <input id="sale-discount-input" data-field="discountAmount" class="input-inline" type="number" step="0.01" min="0" value="${esc(summary.discount)}" placeholder="Remise" aria-label="Montant de la remise" style="flex:1;" ${discountMaxAttrs(summary.subtotal, cur)} />
                <button type="submit" class="btn btn-outline">Appliquer remise</button>
              </form>`
      : ''
    }

        <div class="summary-lines">
          <div class="summary-line"><span>Sous-total articles</span><span id="pos-sum-subtotal" class="mono">${esc(fmtMoney(summary.subtotal, cur))}</span></div>
          ${summary.deliveryFee > 0 || meta.serviceMode === 'delivery'
      ? `<div class="summary-line"><span>Frais de livraison</span><span id="pos-sum-delivery" class="mono">${esc(fmtMoney(summary.deliveryFee, cur))}</span></div>`
      : `<span id="pos-sum-delivery" style="display:none;"></span>`
    }
          <div class="summary-line"><span>Remise</span><span id="pos-sum-discount" class="mono">- ${esc(fmtMoney(summary.discount, cur))}</span></div>
          <div class="summary-line"><span>TVA (${summary.taxRate}%)</span><span id="pos-sum-tax" class="mono">${esc(fmtMoney(summary.tax, cur))}</span></div>
          <div class="summary-line summary-total"><span>Total à payer</span><span id="pos-sum-total" class="mono">${esc(fmtMoney(summary.total, cur))}</span></div>
          ${summary.paid > 0
      ? `<div class="summary-line"><span>Déjà encaissé</span><span class="mono" style="color:var(--success)">${esc(fmtMoney(summary.paid, cur))}</span></div>`
      : ''
    }
          <div class="summary-line"><span>Reste à payer</span><span id="pos-sum-remaining" class="mono" style="color:var(--primary)"><strong>${esc(fmtMoney(summary.remaining, cur))}</strong></span></div>
        </div>

        ${(ctx.payments || []).length > 0
      ? `<div class="muted-text" style="font-size:12px;">
                <strong>Règlements enregistrés :</strong>
                ${ctx.payments
        .map(
          (p) => `<div class="payment-line-row">
                        <span>• ${esc(methodLabel(p.payment_method, p.reference))} : <strong class="mono">${esc(fmtMoney(p.amount, cur))}</strong>${Number(p.change_amount || 0) > 0 ? ` <span class="muted-text">(reçu ${esc(fmtMoney(p.tendered_amount || p.amount, cur))}, rendu ${esc(fmtMoney(p.change_amount, cur))})</span>` : ''}</span>
                        ${ctx.status === 'pending' && p.id
              ? `<button type="button" class="btn btn-danger btn-sm" data-del-sale-payment="${esc(p.id)}" title="Retirer ce paiement non finalisé">× Retirer</button>`
              : ''
            }
                      </div>`
        )
        .join('')}
              </div>`
      : ''
    }

        ${ctx.status === 'pending'
      ? `<form id="sale-payment-form" class="form-stack">
                <div class="field">
                  <label>Mode de règlement</label>
                  <div class="method-pills">
                    ${payChannels().map(
        (ch) =>
          `<button type="button" class="method-pill ${currentPayChannel().id === ch.id ? 'active' : ''}" data-pay-channel="${ch.id}">${esc(ch.label)}</button>`
      ).join('')}
                  </div>
                </div>

                <div class="field">
                  <label>Montant remis / encaissé (${esc(currencyLabel(cur))})</label>
                  <div class="quick-cash-row" style="margin-bottom:6px;">
                    <button type="button" class="quick-cash-btn is-exact" data-quick-cash="exact" ${summary.remaining <= 0 ? 'disabled' : ''}>Exact</button>
                    ${denoms
        .map(
          (amt) =>
            `<button type="button" class="quick-cash-btn" data-quick-cash="${amt}">${esc(fmtMoney(amt, cur))}</button>`
        )
        .join('')}
                  </div>
                  <input id="pay-amount" data-field="amount tenderedAmount" type="number" step="0.01" min="0.01" required value="${esc(defaultTenderedVal)}" ${items.length === 0 ? 'disabled' : ''} />
                </div>

                <div id="pos-change-banner" class="pos-change-banner ${bannerState.cls}">
                  ${bannerState.html}
                </div>

                <button id="btn-express-checkout" type="submit" class="btn btn-success btn-full" ${items.length === 0 || state.isPosSubmitting ? 'disabled' : ''}>
                  ${state.isPosSubmitting ? 'Validation en cours...' : 'Encaisser et finaliser'}
                </button>

                ${sale && summary.remaining > 0
          ? `<button id="btn-partial-payment" type="button" class="btn btn-amber btn-full" ${items.length === 0 || state.isPosSubmitting ? 'disabled' : ''}>
                        Encaisser en acompte partiel
                      </button>`
          : !sale && items.length > 0
            ? `<button id="btn-save-pending-sale" type="button" class="btn btn-outline btn-full" ${state.isPosSubmitting ? 'disabled' : ''}>
                          Mettre en attente (Table / À payer plus tard)
                        </button>`
            : ''
        }
              </form>`
      : `<button type="button" class="btn btn-whatsapp btn-full" data-wa-sale="${esc(sale.id)}">
                Générer Récap WhatsApp
              </button>`
    }
      </div>
    </div>
  `;
}

function buildThermalReceiptHtml(r, widthMm = 80) {
  const cur = r.company.currency || CURRENCY();
  const meta = parseSaleMeta(r.receiptHeader.notes);
  const w = widthMm === 58 ? 58 : 80;
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8" />
<title>Ticket ${esc(r.receiptHeader.invoiceNumber)}</title>
<style>
  @page { size: ${w}mm auto; margin: 2mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; color: #000; }
  body {
    width: ${w - 4}mm;
    margin: 0 auto;
    padding: 1mm 0;
    font-family: 'Courier New', Courier, monospace;
    font-size: ${w === 58 ? '9.8px' : '11.5px'};
    line-height: 1.35;
    color: #000;
    word-break: break-word;
  }
  .c { text-align: center; }
  .b { font-weight: 700; }
  .sep { border-top: 1px dashed #000; margin: 5px 0; }
  .item { margin: 3px 0; }
  .item-name { font-weight: 600; }
  .row { display: flex; justify-content: space-between; align-items: flex-start; gap: 4px; margin: 2px 0; }
  .row span:last-child { white-space: nowrap; text-align: right; }
  .sub { font-size: ${w === 58 ? '9px' : '10.5px'}; color: #222; }
  .total { font-size: ${w === 58 ? '11.5px' : '13.5px'}; font-weight: 700; margin-top: 4px; }
</style>
</head>
<body>
  <div class="c b" style="font-size:${w === 58 ? '11.5px' : '13.5px'};">${esc(r.company.name)}</div>
  <div class="c">Ticket : ${esc(r.receiptHeader.invoiceNumber)}</div>
  <div class="c">Service : ${esc(serviceModeSummary(meta))}</div>
  <div class="c">${esc(fmtDate(r.receiptHeader.date))}</div>
  <div class="c">Serveur : ${esc(r.receiptHeader.serverName || 'Équipe')}</div>
  <div class="sep"></div>
  ${r.items
    .map((it) => {
      const unitP = it.unitPrice !== undefined ? it.unitPrice : (Number(it.subtotal || 0) / Math.max(Number(it.quantity || 1), 1));
      return `<div class="item">
        <div class="item-name">${esc(it.productName)}</div>
        <div class="row sub"><span>${esc(fmtQty(it.quantity))} × ${esc(fmtMoney(unitP, cur))}</span><span>${esc(fmtMoney(it.subtotal, cur))}</span></div>
      </div>`;
    })
    .join('')}
  <div class="sep"></div>
  <div class="row"><span>Sous-total</span><span>${esc(fmtMoney(r.totals.subtotal, cur))}</span></div>
  ${Number(r.totals.deliveryFee || 0) > 0 ? `<div class="row"><span>Frais livraison</span><span>${esc(fmtMoney(r.totals.deliveryFee, cur))}</span></div>` : ''}
  ${Number(r.totals.discountAmount || 0) > 0 ? `<div class="row"><span>Remise</span><span>-${esc(fmtMoney(r.totals.discountAmount, cur))}</span></div>` : ''}
  <div class="row"><span>TVA (${esc(r.company.taxRate)}%)</span><span>${esc(fmtMoney(r.totals.taxAmount, cur))}</span></div>
  <div class="row total"><span>TOTAL NET</span><span>${esc(fmtMoney(r.totals.totalAmount, cur))}</span></div>
  <div class="sep"></div>
  <div class="b">Règlements :</div>
  ${r.payments
    .map(
      (p) => `<div class="row"><span>${esc(methodLabel(p.method, p.reference))}</span><span>${esc(fmtMoney(p.amount, cur))}</span></div>`
    )
    .join('')}
  ${
    Number(r.totals.changeAmount || 0) > 0
      ? `<div class="row"><span>Montant remis</span><span>${esc(fmtMoney(r.totals.tenderedAmount, cur))}</span></div>
         <div class="row b"><span>Monnaie rendue</span><span>${esc(fmtMoney(r.totals.changeAmount, cur))}</span></div>`
      : ''
  }
  <div class="sep"></div>
  <div class="c">Merci pour votre visite !</div>
</body>
</html>`;
}

if (typeof window !== 'undefined') {
  window.__buildThermalReceiptHtml = buildThermalReceiptHtml;
}

function printThermalReceipt(r, widthMm = 80) {
  const html = buildThermalReceiptHtml(r, widthMm);

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  document.body.appendChild(iframe);
  const doc = iframe.contentWindow?.document;
  if (!doc) {
    iframe.remove();
    window.print();
    return;
  }
  doc.open();
  doc.write(html);
  doc.close();
  setTimeout(() => {
    try {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    } finally {
      setTimeout(() => iframe.remove(), 1500);
    }
  }, 150);
}

async function openQuickReceipt(saleId) {
  try {
    const res = await apiFetch(`/api/sales/${saleId}/receipt`);
    const r = res.data;
    const cur = r.company.currency || CURRENCY();
    const meta = parseSaleMeta(r.receiptHeader.notes);

    openModal(
      `Ticket de caisse • ${r.receiptHeader.invoiceNumber}`,
      `
        <div class="receipt-paper">
          <div style="text-align:center;margin-bottom:12px;">
            <strong style="font-size:15px;">${esc(r.company.name)}</strong><br/>
            <span>Facture : ${esc(r.receiptHeader.invoiceNumber)}</span><br/>
            <span>Mode : ${esc(serviceModeSummary(meta))}</span><br/>
            <span>Date : ${esc(fmtDate(r.receiptHeader.date))}</span><br/>
            <span>Serveur : ${esc(r.receiptHeader.serverName || 'Équipe')}</span>
          </div>
          <hr/>
          ${r.items
        .map(
          (it) => `<div style="display:flex;justify-content:space-between;margin:4px 0;">
                <span>${esc(fmtQty(it.quantity))}x ${esc(it.productName)}</span>
                <span>${esc(fmtMoney(it.subtotal, cur))}</span>
              </div>`
        )
        .join('')}
          <hr/>
          <div style="display:flex;justify-content:space-between;"><span>Sous-total</span><span>${esc(fmtMoney(r.totals.subtotal, cur))}</span></div>
          ${Number(r.totals.deliveryFee || 0) > 0
        ? `<div style="display:flex;justify-content:space-between;"><span>Frais de livraison</span><span>${esc(fmtMoney(r.totals.deliveryFee, cur))}</span></div>`
        : ''
      }
          ${Number(r.totals.discountAmount || 0) > 0
        ? `<div style="display:flex;justify-content:space-between;"><span>Remise</span><span>-${esc(fmtMoney(r.totals.discountAmount, cur))}</span></div>`
        : ''
      }
          <div style="display:flex;justify-content:space-between;"><span>TVA (${esc(r.company.taxRate)}%)</span><span>${esc(fmtMoney(r.totals.taxAmount, cur))}</span></div>
          <div style="display:flex;justify-content:space-between;font-weight:700;font-size:14px;margin-top:6px;"><span>TOTAL</span><span>${esc(fmtMoney(r.totals.totalAmount, cur))}</span></div>
          <hr/>
          <div><strong>Règlements :</strong></div>
          ${r.payments
        .map(
          (p) => `<div style="display:flex;justify-content:space-between;">
                <span>${esc(methodLabel(p.method, p.reference))}</span>
                <span>${esc(fmtMoney(p.amount, cur))}</span>
              </div>`
        )
        .join('')}
          ${Number(r.totals.changeAmount || 0) > 0
        ? `<div style="display:flex;justify-content:space-between;margin-top:4px;"><span>Remis espèces</span><span>${esc(fmtMoney(r.totals.tenderedAmount, cur))}</span></div>
               <div style="display:flex;justify-content:space-between;font-weight:600;color:#059669;"><span>Monnaie rendue</span><span>${esc(fmtMoney(r.totals.changeAmount, cur))}</span></div>`
        : ''
      }
        </div>
        <div class="toolbar" style="margin-top:14px;justify-content:flex-end;">
          <button id="btn-receipt-whatsapp" type="button" class="btn btn-whatsapp">Générer Récap WhatsApp</button>
          <button id="btn-print-58mm" type="button" class="btn btn-outline">Imprimer 58mm</button>
          <button id="btn-print-80mm" type="button" class="btn btn-primary">Imprimer 80mm</button>
        </div>
      `
    );

    document.getElementById('btn-receipt-whatsapp')?.addEventListener('click', () => {
      openWhatsAppSaleModal(saleId);
    });
    document.getElementById('btn-print-58mm')?.addEventListener('click', () => {
      printThermalReceipt(r, 58);
    });
    document.getElementById('btn-print-80mm')?.addEventListener('click', () => {
      printThermalReceipt(r, 80);
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

/** Lot C : client de la vente (facultatif) : recherche par téléphone ou nom, création rapide. */
function posSelectedCustomer(sale) {
  if (state.draftCart?.customer) return state.draftCart.customer;
  if (sale?.customer_id) return { id: sale.customer_id, full_name: sale.customer_name || 'Client', phone: sale.customer_phone || '' };
  return null;
}

function posCustomerHtml(sale) {
  if (!can('customers:read')) return '';
  const c = posSelectedCustomer(sale);
  if (c) {
    return `<div class="pos-customer" id="pos-customer-box">
      <span class="pos-customer-chip">👤 <strong>${esc(c.full_name)}</strong>${c.phone ? ` · <span class="mono">${esc(c.phone)}</span>` : ''}</span>
      ${state.draftCart?.customer ? '<button type="button" class="btn btn-outline btn-sm" id="pos-customer-clear">Retirer</button>' : ''}
    </div>`;
  }
  return `<div class="pos-customer" id="pos-customer-box">
    <div class="pos-customer-search">
      <input id="pos-customer-search" class="input-inline" type="search" inputmode="search" autocomplete="off"
        placeholder="Client (facultatif) : téléphone ou nom" aria-label="Rechercher un client par téléphone ou nom" />
      ${can('customers:write') ? '<button type="button" class="btn btn-outline btn-sm" id="pos-customer-new">Nouveau client</button>' : ''}
    </div>
    <div id="pos-customer-results" class="pos-customer-results"></div>
  </div>`;
}

function bindPosCustomer() {
  const select = (c) => {
    state.draftCart = { ...state.draftCart, customer: { id: c.id, full_name: c.full_name, phone: c.phone || '' } };
    // Vente à emporter ou livraison : nom et téléphone repris dans les infos de la commande s'ils sont vides.
    if (!state.draftCart.customerName) state.draftCart.customerName = c.full_name;
    if (!state.draftCart.customerPhone && c.phone) state.draftCart.customerPhone = c.phone;
    renderRoute();
  };
  document.getElementById('pos-customer-clear')?.addEventListener('click', () => {
    state.draftCart = { ...state.draftCart, customer: null };
    renderRoute();
  });
  const input = document.getElementById('pos-customer-search');
  const results = document.getElementById('pos-customer-results');
  let timer = null;
  let lastQuery = '';
  input?.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 3) {
      results.innerHTML = '';
      return;
    }
    timer = setTimeout(async () => {
      lastQuery = q;
      try {
        const res = await apiFetch(`/api/customers?search=${encodeURIComponent(q)}`);
        if (lastQuery !== q || !document.body.contains(results)) return;
        const list = (res?.data || []).slice(0, 5);
        results.innerHTML = list.length
          ? list
            .map(
              (c) => `<button type="button" class="pos-customer-hit" data-customer-id="${esc(c.id)}">
                <strong>${esc(c.full_name)}</strong>${c.phone ? ` <span class="mono muted-text">${esc(c.phone)}</span>` : ''}
                ${Number(c.orders_count) > 0 ? `<span class="muted-text"> · ${esc(c.orders_count)} vente${Number(c.orders_count) > 1 ? 's' : ''}</span>` : ''}
              </button>`
            )
            .join('')
          : '<p class="muted-text" style="margin:4px 0;font-size:12.5px;">Aucun client trouvé.</p>';
        results.querySelectorAll('[data-customer-id]').forEach((b) =>
          b.addEventListener('click', () => select(list.find((c) => c.id === b.dataset.customerId)))
        );
      } catch (err) {
        showToast(err.message, 'error');
      }
    }, 300);
  });
  document.getElementById('pos-customer-new')?.addEventListener('click', () => {
    const typed = input?.value.trim() || '';
    const looksLikePhone = /^[+\d\s]{6,}$/.test(typed);
    openModal(
      'Nouveau client',
      `<form id="pos-customer-form" class="form-stack">
        <div class="field">
          <label for="pc-name">Nom du client</label>
          <input id="pc-name" data-field="fullName" required minlength="2" value="${looksLikePhone ? '' : esc(typed)}" />
        </div>
        <div class="field">
          <label for="pc-phone">Téléphone</label>
          <input id="pc-phone" data-field="phone" type="tel" inputmode="tel" placeholder="${esc(phoneExample(state.company))}" value="${looksLikePhone ? esc(typed) : ''}" />
        </div>
        <button type="submit" class="btn btn-primary">Enregistrer et choisir ce client</button>
      </form>`
    );
    const form = document.getElementById('pos-customer-form');
    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      await withFormSubmit(form, async () => {
        const res = await apiFetch('/api/customers', {
          method: 'POST',
          body: { fullName: document.getElementById('pc-name').value.trim(), phone: document.getElementById('pc-phone').value.trim() },
        });
        closeModal();
        showToast('Client enregistré.', 'success');
        select(res.data);
      });
    });
  });
}

function bindPos() {
  const cur = CURRENCY();
  bindPosCustomer();

  const readCurrentDeliveryFields = (baseMeta) => ({
    ...baseMeta,
    customerName: document.getElementById('deliv-name')?.value ?? baseMeta.customerName ?? '',
    customerPhone: document.getElementById('deliv-phone')?.value ?? baseMeta.customerPhone ?? '',
    deliveryZone: document.getElementById('deliv-zone')?.value ?? baseMeta.deliveryZone ?? '',
    deliveryFee:
      baseMeta.serviceMode === 'delivery'
        ? Math.max(0, parseFloat(document.getElementById('deliv-fee')?.value ?? baseMeta.deliveryFee ?? 0) || 0)
        : 0,
    courierName: document.getElementById('deliv-courier')?.value ?? baseMeta.courierName ?? '',
  });

  const refreshPosLiveSummaryDom = () => {
    const ctx = getActivePosContext();
    const s = ctx.summary;
    const elSub = document.getElementById('pos-sum-subtotal');
    const elDel = document.getElementById('pos-sum-delivery');
    const elDisc = document.getElementById('pos-sum-discount');
    const elTax = document.getElementById('pos-sum-tax');
    const elTot = document.getElementById('pos-sum-total');
    const elRem = document.getElementById('pos-sum-remaining');
    if (elSub) elSub.textContent = fmtMoney(s.subtotal, cur);
    if (elDel) elDel.textContent = fmtMoney(s.deliveryFee, cur);
    if (elDisc) elDisc.textContent = `- ${fmtMoney(s.discount, cur)}`;
    if (elTax) elTax.textContent = fmtMoney(s.tax, cur);
    if (elTot) elTot.textContent = fmtMoney(s.total, cur);
    if (elRem) elRem.innerHTML = `<strong>${esc(fmtMoney(s.remaining, cur))}</strong>`;

    const payInput = document.getElementById('pay-amount');
    if (payInput && state.posTenderedOverride === null) {
      payInput.value = s.remaining > 0 ? String(s.remaining) : '';
    }
    const bannerEl = document.getElementById('pos-change-banner');
    if (bannerEl) {
      const b = evaluateChangeBannerState(s.remaining, payInput?.value ?? s.remaining, state.payChannel, cur);
      bannerEl.className = `pos-change-banner ${b.cls}`;
      bannerEl.innerHTML = b.html;
    }
  };

  document.getElementById('pos-search')?.addEventListener('input', (e) => {
    const cursorPos = e.target.selectionStart ?? e.target.value.length;
    state.posFilter.search = e.target.value;
    renderRoute();
    const el = document.getElementById('pos-search');
    if (el) {
      el.focus();
      try {
        el.setSelectionRange(cursorPos, cursorPos);
      } catch {
        // ignore
      }
    }
  });

  document.querySelectorAll('[data-pos-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.posFilter.categoryId = btn.dataset.posCat || '';
      renderRoute();
    });
  });
  document.querySelector('[data-pos-unavailable]')?.addEventListener('click', () => {
    state.posFilter.unavailableOnly = !state.posFilter.unavailableOnly;
    renderRoute();
  });

  document.getElementById('btn-mobile-jump-ticket')?.addEventListener('click', () => {
    document.getElementById('pos-ticket-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  document.getElementById('btn-pos-open-cash')?.addEventListener('click', () => openCashOpeningModal());

  document.getElementById('btn-pos-clear-receipt')?.addEventListener('click', () => {
    state.lastPosReceipt = null;
    renderRoute();
  });

  document.getElementById('btn-clear-draft-cart')?.addEventListener('click', () => {
    state.draftCart = createEmptyDraftCart();
    state.posTenderedOverride = null;
    renderRoute();
  });

  document.getElementById('btn-new-sale')?.addEventListener('click', () => {
    state.activeSale = null;
    state.draftCart = createEmptyDraftCart();
    state.posTenderedOverride = null;
    state.lastPosReceipt = null;
    renderRoute();
    showToast('Nouveau panier comptoir prêt', 'info');
  });

  document.querySelectorAll('[data-service-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextMode = btn.dataset.serviceMode;
      state.posTenderedOverride = null;
      if (!state.activeSale) {
        const curMeta = getActivePosContext().meta;
        state.draftCart = {
          ...state.draftCart,
          ...readCurrentDeliveryFields(curMeta),
          serviceMode: nextMode,
          deliveryFee: nextMode === 'delivery' ? (curMeta.deliveryFee || 0) : 0,
          ...(nextMode !== 'dine_in' ? { tableCode: '', tableName: '' } : {}),
        };
        renderRoute();
        return;
      }
      try {
        const curMeta = parseSaleMeta(state.activeSale.notes);
        const nextFee = nextMode === 'delivery' ? (parseFloat(state.activeSale.delivery_fee || curMeta.deliveryFee || 0) || 0) : 0;
        const nextMeta = {
          ...curMeta,
          serviceMode: nextMode,
          deliveryFee: nextFee,
          ...(nextMode !== 'dine_in' ? { tableCode: '', tableName: '' } : {}),
        };
        await apiFetch(`/api/sales/${state.activeSale.id}`, {
          method: 'PUT',
          body: { notes: serializeSaleMeta(nextMeta), deliveryFee: nextFee },
        });
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  const saveTableSelection = async () => {
    const code = document.getElementById('pos-table-select')?.value || '';
    const tState = document.getElementById('pos-table-state')?.value || 'occupied';
    const table = getActiveFloorTables().find((t) => t.code === code);
    if (!state.activeSale) {
      state.draftCart.serviceMode = 'dine_in';
      state.draftCart.tableCode = code;
      state.draftCart.tableName = table ? table.name : '';
      state.draftCart.tableState = tState;
      renderRoute();
      return;
    }
    try {
      const curMeta = parseSaleMeta(state.activeSale.notes);
      await apiFetch(`/api/sales/${state.activeSale.id}`, {
        method: 'PUT',
        body: {
          notes: serializeSaleMeta({
            ...curMeta,
            serviceMode: 'dine_in',
            tableCode: code,
            tableName: table ? table.name : '',
            tableState: tState,
          }),
        },
      });
      showToast(table ? `Commande liée à ${table.name}` : 'Table mise à jour', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  document.getElementById('pos-table-select')?.addEventListener('change', saveTableSelection);
  document.getElementById('pos-table-state')?.addEventListener('change', saveTableSelection);

  const delivFeeInput = document.getElementById('deliv-fee');
  delivFeeInput?.addEventListener('input', () => {
    const val = Math.max(0, parseFloat(delivFeeInput.value || '0') || 0);
    if (!state.activeSale) {
      state.draftCart.deliveryFee = val;
    } else {
      state.activeSale.delivery_fee = val;
      const curMeta = parseSaleMeta(state.activeSale.notes);
      state.activeSale.notes = serializeSaleMeta({ ...curMeta, deliveryFee: val });
    }
    refreshPosLiveSummaryDom();
  });

  const persistDeliveryFieldsOnActiveSale = async (silentToast = false) => {
    if (!state.activeSale) {
      state.draftCart = {
        ...state.draftCart,
        ...readCurrentDeliveryFields(getActivePosContext().meta),
      };
      refreshPosLiveSummaryDom();
      return;
    }
    const curMeta = parseSaleMeta(state.activeSale.notes);
    const nextMeta = readCurrentDeliveryFields(curMeta);
    await apiFetch(`/api/sales/${state.activeSale.id}`, {
      method: 'PUT',
      body: {
        notes: serializeSaleMeta(nextMeta),
        deliveryFee: nextMeta.deliveryFee,
      },
    });
    if (!silentToast) {
      showToast('Informations client / livraison enregistrées', 'success');
    }
  };

  delivFeeInput?.addEventListener('change', async () => {
    if (!state.activeSale) return;
    try {
      await persistDeliveryFieldsOnActiveSale(true);
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  ['deliv-name', 'deliv-phone', 'deliv-zone', 'deliv-courier'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', () => {
      if (!state.activeSale) {
        state.draftCart = {
          ...state.draftCart,
          ...readCurrentDeliveryFields(getActivePosContext().meta),
        };
      }
    });
  });

  document.getElementById('pos-delivery-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await persistDeliveryFieldsOnActiveSale(false);
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.querySelectorAll('[data-pos-add]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const prodId = btn.dataset.posAdd;
      const prod = getSellablePosProducts().find((p) => p.id === prodId);
      if (!prod) return;
      if (prod.is_unavailable === true) {
        showToast(`« ${prod.name} » est indisponible. Il revient en vente quand le propriétaire ou le gérant clique sur « Remettre en vente ».`, 'error');
        return;
      }
      if (prod.available_remaining !== null && prod.available_remaining !== undefined) {
        const draft = !state.activeSale || state.activeSale.status !== 'pending';
        const inDraft = draft ? Number((state.draftCart.items || []).find((it) => it.product_id === prodId)?.quantity || 0) : 0;
        if (inDraft + 1 > Number(prod.available_remaining) + 1e-9) {
          showToast(`Il ne reste que ${fmtQty(prod.available_remaining)} « ${prod.name} ».`, 'error');
          return;
        }
      }
      state.posTenderedOverride = null;

      if (!state.activeSale || state.activeSale.status !== 'pending') {
        state.activeSale = null;
        const existing = (state.draftCart.items || []).find((it) => it.product_id === prodId);
        const unitPrice = parseFloat(prod.selling_price || 0);
        if (existing) {
          existing.quantity = Math.round((parseFloat(existing.quantity) + 1) * 1000) / 1000;
          existing.subtotal = Math.round(existing.quantity * unitPrice * 100) / 100;
        } else {
          state.draftCart.items.push({
            id: `draft-${prod.id}`,
            product_id: prod.id,
            product_name: prod.name,
            unit: prod.unit,
            unit_price: unitPrice,
            quantity: 1,
            subtotal: unitPrice,
          });
        }
        // Étape 3B : la nouvelle ligne glisse dans le ticket (ou la quantité « saute ») au rendu qui suit
        mark(existing ? `pos-qty:${prodId}` : `pos-line:${prodId}`);
        renderRoute();
        return;
      }

      try {
        const existing = (state.activeSale.items || []).find((it) => it.product_id === prodId);
        if (existing) {
          const nextQty = Math.round((parseFloat(existing.quantity) + 1) * 1000) / 1000;
          await apiFetch(`/api/sales/${state.activeSale.id}/items/${existing.id}`, {
            method: 'PUT',
            body: { quantity: nextQty },
          });
        } else {
          await apiFetch(`/api/sales/${state.activeSale.id}/items`, {
            method: 'POST',
            body: { productId: prodId, quantity: 1 },
          });
        }
        mark(existing ? `pos-qty:${prodId}` : `pos-line:${prodId}`);
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  // Bouton « − » d'une carte produit : retire 1 unité (à 0, le produit sort du panier). Aucune animation.
  document.querySelectorAll('[data-cart-minus]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const prodId = btn.dataset.cartMinus;
      state.posTenderedOverride = null;

      if (!state.activeSale) {
        const list = state.draftCart.items || [];
        const idx = list.findIndex((it) => it.product_id === prodId);
        if (idx < 0) return;
        const line = list[idx];
        const nextQty = Math.round((parseFloat(line.quantity) - 1) * 1000) / 1000;
        if (nextQty <= 0) {
          list.splice(idx, 1);
        } else {
          line.quantity = nextQty;
          line.subtotal = Math.round(nextQty * parseFloat(line.unit_price || 0) * 100) / 100;
        }
        renderRoute();
        return;
      }
      if (state.activeSale.status !== 'pending') return;

      const lines = (state.activeSale.items || []).filter((it) => it.product_id === prodId);
      const line = lines[lines.length - 1];
      if (!line || !line.id || String(line.id).startsWith('draft-')) return; // ligne en cours d'enregistrement
      btn.disabled = true; // un seul retrait par toucher, le temps de la réponse
      try {
        const nextQty = Math.round((parseFloat(line.quantity) - 1) * 1000) / 1000;
        if (nextQty > 0) {
          await apiFetch(`/api/sales/${state.activeSale.id}/items/${line.id}`, {
            method: 'PUT',
            body: { quantity: nextQty },
          });
        } else {
          await apiFetch(`/api/sales/${state.activeSale.id}/items/${line.id}`, { method: 'DELETE' });
        }
        await refreshAllData();
      } catch (err) {
        btn.disabled = false;
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-step-item]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const prodId = btn.dataset.prod;
      const curQty = parseFloat(btn.dataset.qty);
      const unitPrice = parseFloat(btn.dataset.price);
      const delta = parseFloat(btn.dataset.delta);
      const nextQty = Math.round((curQty + delta) * 1000) / 1000;
      state.posTenderedOverride = null;

      if (!state.activeSale) {
        const list = state.draftCart.items || [];
        const idx = list.findIndex((it) => it.product_id === prodId);
        if (idx >= 0) {
          if (nextQty <= 0) {
            list.splice(idx, 1);
          } else {
            list[idx].quantity = nextQty;
            list[idx].subtotal = Math.round(nextQty * unitPrice * 100) / 100;
          }
        }
        renderRoute();
        return;
      }

      try {
        const itemId = btn.dataset.stepItem;
        if (String(itemId).startsWith('draft-')) return; // ligne de panier en cours d'enregistrement
        if (nextQty > 0) {
          await apiFetch(`/api/sales/${state.activeSale.id}/items/${itemId}`, {
            method: 'PUT',
            body: { quantity: nextQty },
          });
        } else {
          await apiFetch(`/api/sales/${state.activeSale.id}/items/${itemId}`, { method: 'DELETE' });
        }
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-select-sale]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch(`/api/sales/${btn.dataset.selectSale}`);
        state.activeSale = res.data;
        state.posTenderedOverride = null;
        renderRoute();
        document.getElementById('pos-ticket-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-del-sale-item]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.posTenderedOverride = null;
      if (!state.activeSale) {
        const prodId = btn.dataset.prodId;
        state.draftCart.items = (state.draftCart.items || []).filter((it) => it.product_id !== prodId);
        renderRoute();
        return;
      }
      if (String(btn.dataset.delSaleItem).startsWith('draft-')) return; // ligne de panier en cours d'enregistrement
      try {
        await apiFetch(`/api/sales/${state.activeSale.id}/items/${btn.dataset.delSaleItem}`, {
          method: 'DELETE',
        });
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-del-sale-payment]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!state.activeSale) return;
      try {
        await apiFetch(`/api/sales/${state.activeSale.id}/payments/${btn.dataset.delSalePayment}`, {
          method: 'DELETE',
        });
        state.posTenderedOverride = null;
        showToast('Paiement retiré du ticket en attente', 'info');
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-pay-channel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.payChannel = btn.dataset.payChannel;
      document.querySelectorAll('[data-pay-channel]').forEach((b) => {
        b.classList.toggle('active', b.dataset.payChannel === state.payChannel);
      });
      if (state.payChannel !== 'cash') {
        const ctx = getActivePosContext();
        state.posTenderedOverride = null;
        const payInp = document.getElementById('pay-amount');
        if (payInp && ctx.summary.remaining > 0) {
          payInp.value = String(ctx.summary.remaining);
        }
      }
      refreshPosLiveSummaryDom();
    });
  });

  const payAmountInput = document.getElementById('pay-amount');
  payAmountInput?.addEventListener('input', () => {
    state.posTenderedOverride = payAmountInput.value === '' ? null : payAmountInput.value;
    refreshPosLiveSummaryDom();
  });

  document.querySelectorAll('[data-quick-cash]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ctx = getActivePosContext();
      const raw = btn.dataset.quickCash;
      if (raw === 'exact') {
        state.posTenderedOverride = ctx.summary.remaining;
        if (payAmountInput) payAmountInput.value = String(ctx.summary.remaining);
      } else {
        state.payChannel = 'cash';
        document.querySelectorAll('[data-pay-channel]').forEach((b) => {
          b.classList.toggle('active', b.dataset.payChannel === 'cash');
        });
        const num = parseFloat(raw);
        state.posTenderedOverride = num;
        if (payAmountInput) payAmountInput.value = String(num);
      }
      refreshPosLiveSummaryDom();
    });
  });

  document.getElementById('sale-discount-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const discountAmount = Math.max(0, parseFloat(document.getElementById('sale-discount-input').value || '0') || 0);
    state.posTenderedOverride = null;
    if (!state.activeSale) {
      state.draftCart.discountAmount = discountAmount;
      showToast('Remise appliquée au panier', 'success');
      renderRoute();
      return;
    }
    try {
      await apiFetch(`/api/sales/${state.activeSale.id}`, {
        method: 'PUT',
        body: { discountAmount },
      });
      showToast('Remise appliquée', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-save-pending-sale')?.addEventListener('click', async () => {
    if (state.isPosSubmitting) return;
    const ctx = getActivePosContext();
    if (ctx.items.length === 0) return;
    state.isPosSubmitting = true;
    renderRoute();
    try {
      const latestMeta = readCurrentDeliveryFields(ctx.meta);
      const created = await apiFetch('/api/sales', {
        method: 'POST',
        body: {
          notes: serializeSaleMeta(latestMeta),
          deliveryFee: latestMeta.serviceMode === 'delivery' ? latestMeta.deliveryFee : 0,
        },
      });
      const saleId = created.data.id;
      for (const it of ctx.items) {
        await apiFetch(`/api/sales/${saleId}/items`, {
          method: 'POST',
          body: { productId: it.product_id, quantity: it.quantity, unitPrice: it.unit_price },
        });
      }
      // La remise s'enregistre une fois les articles en place : le serveur la contrôle contre le sous-total
      // et le plafond de l'utilisateur. Refusée, le ticket reste enregistré sans remise.
      if (ctx.summary.discount > 0) {
        try {
          await apiFetch(`/api/sales/${saleId}`, { method: 'PUT', body: { discountAmount: ctx.summary.discount } });
        } catch (discountErr) {
          showToast(`Ticket enregistré sans la remise : ${discountErr.message}`, 'warning', { force: true });
        }
      }
      const detail = await apiFetch(`/api/sales/${saleId}`);
      state.activeSale = detail.data;
      state.draftCart = createEmptyDraftCart();
      state.posTenderedOverride = null;
      showToast(`Ticket ${created.data.invoice_number} enregistré en attente`, 'success');
      // Lignes du ticket affichées tout de suite avec leurs vrais identifiants (et non ceux du panier)
      renderRoute();
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      state.isPosSubmitting = false;
      renderRoute();
    }
  });

  document.getElementById('btn-partial-payment')?.addEventListener('click', async () => {
    if (!state.activeSale || state.isPosSubmitting) return;
    const tenderedAmount = parseFloat(document.getElementById('pay-amount')?.value || '0');
    const ch = currentPayChannel();
    if (!Number.isFinite(tenderedAmount) || tenderedAmount <= 0) {
      showToast('Saisissez un montant valide pour l’acompte.', 'warning');
      return;
    }
    state.isPosSubmitting = true;
    renderRoute();
    try {
      await apiFetch(`/api/sales/${state.activeSale.id}/payments`, {
        method: 'POST',
        body: {
          amount: tenderedAmount,
          tenderedAmount,
          paymentMethod: ch.apiMethod,
          reference: ch.ref,
        },
      });
      state.posTenderedOverride = null;
      showToast(`Acompte ${ch.label} enregistré`, 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      state.isPosSubmitting = false;
      renderRoute();
    }
  });

  document.getElementById('sale-payment-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.isPosSubmitting) return;
    let receiptToAnimate = null; // Étape 3B : vente encaissée à animer au rendu final

    const ctx = getActivePosContext();
    if (ctx.items.length === 0) {
      showToast('Ajoutez au moins un article avant d’encaisser.', 'warning');
      return;
    }

    const tenderedAmount = parseFloat(document.getElementById('pay-amount')?.value || '0');
    const ch = currentPayChannel();

    if (ctx.summary.remaining > 0) {
      if (!Number.isFinite(tenderedAmount) || tenderedAmount <= 0) {
        showToast('Saisissez un montant encaissé supérieur à 0.', 'warning');
        return;
      }
      if (tenderedAmount + 0.01 < ctx.summary.remaining) {
        showToast(
          `Montant insuffisant : il manque ${fmtMoney(ctx.summary.remaining - tenderedAmount, cur)} pour finaliser.`,
          'warning'
        );
        return;
      }
      if (ch.apiMethod !== 'cash' && tenderedAmount > ctx.summary.remaining + 0.01) {
        showToast(
          `Pour ${ch.label}, saisissez le montant exact (le rendu de monnaie est réservé aux espèces).`,
          'warning'
        );
        return;
      }
    }

    state.isPosSubmitting = true;
    const submitBtn = document.getElementById('btn-express-checkout');
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Validation en cours...';
    }

    try {
      const latestMeta = readCurrentDeliveryFields(ctx.meta);
      const effectiveFee = latestMeta.serviceMode === 'delivery' ? latestMeta.deliveryFee : 0;
      const discountInputEl = document.getElementById('sale-discount-input');
      const latestDiscount = discountInputEl
        ? Math.max(0, parseFloat(discountInputEl.value || '0') || 0)
        : ctx.summary.discount;

      let res;
      if (!state.activeSale) {
        // Clé d'idempotence conservée avec le panier jusqu'au succès : un nouvel envoi après
        // un délai réseau dépassé renvoie la vente déjà encaissée au lieu d'en créer une seconde.
        if (!state.draftCart.expressIdempotencyKey) {
          state.draftCart.expressIdempotencyKey =
            typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
              ? crypto.randomUUID()
              : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
        }
        res = await apiFetch('/api/sales/express', {
          method: 'POST',
          timeoutMs: 45000,
          body: {
            idempotencyKey: state.draftCart.expressIdempotencyKey,
            notes: serializeSaleMeta(latestMeta),
            discountAmount: latestDiscount,
            deliveryFee: effectiveFee,
            items: ctx.items.map((it) => ({
              productId: it.product_id,
              quantity: it.quantity,
              unitPrice: it.unit_price,
            })),
            paymentMethod: ch.apiMethod,
            amount: tenderedAmount,
            tenderedAmount,
            reference: ch.ref,
            ...(state.draftCart.customer?.id ? { customerId: state.draftCart.customer.id } : {}),
          },
        });
      } else {
        res = await apiFetch(`/api/sales/${state.activeSale.id}/checkout-express`, {
          method: 'POST',
          body: {
            notes: serializeSaleMeta(latestMeta),
            discountAmount: latestDiscount,
            deliveryFee: effectiveFee,
            paymentMethod: ctx.summary.remaining > 0 ? ch.apiMethod : undefined,
            amount: ctx.summary.remaining > 0 ? tenderedAmount : undefined,
            tenderedAmount: ctx.summary.remaining > 0 ? tenderedAmount : undefined,
            reference: ch.ref,
            ...(state.draftCart?.customer?.id ? { customerId: state.draftCart.customer.id } : {}),
          },
        });
      }

      const receipt = res.data;
      const changeGiven = Number(receipt?.totals?.changeAmount || 0);
      state.lastPosReceipt = receipt;
      receiptToAnimate = receipt.saleId; // ✓ puis ticket « imprimé », APRÈS la réponse du serveur (rendu final)
      state.activeSale = null;
      state.draftCart = createEmptyDraftCart();
      persistPosCart();
      state.posTenderedOverride = null;

      showToast(
        res.idempotentReplay
          ? `Vente ${receipt.receiptHeader.invoiceNumber} déjà enregistrée lors de l’envoi précédent : aucun doublon créé.`
          : changeGiven > 0
            ? `Vente ${receipt.receiptHeader.invoiceNumber} finalisée ! Monnaie à rendre : ${fmtMoney(changeGiven, cur)}`
            : `Vente ${receipt.receiptHeader.invoiceNumber} finalisée avec succès !`,
        'success'
      );
      await refreshAllData();
    } catch (err) {
      if (isConnectionLossError(err)) {
        persistPosCart();
        // Un seul message : la deuxième ligne du bandeau jaune (aucun message noir par-dessus le panier).
        if (isConnectionLost()) {
          setConnectionLostDetail(POS_SALE_NOT_CONFIRMED_MESSAGE);
        } else {
          showToast(`Connexion perdue : ${POS_SALE_NOT_CONFIRMED_MESSAGE}`, 'warning', { duration: 9000 });
        }
      } else {
        showToast(err.message, 'error');
      }
    } finally {
      state.isPosSubmitting = false;
      if (receiptToAnimate) mark(`pos-receipt:${receiptToAnimate}`);
      renderRoute();
    }
  });

  document.querySelectorAll('[data-receipt-sale]').forEach((btn) => {
    btn.addEventListener('click', () => openQuickReceipt(btn.dataset.receiptSale));
  });

  document.querySelectorAll('[data-wa-sale]').forEach((btn) => {
    btn.addEventListener('click', () => openWhatsAppSaleModal(btn.dataset.waSale));
  });

  document.querySelectorAll('[data-cancel-sale]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const saleId = btn.dataset.cancelSale;
      const sale = (state.sales || []).find((s) => s.id === saleId);
      const paid = sale?.status === 'completed';
      const saleTotal = sale ? (parseFloat(sale.total_amount || 0) > 0 ? sale.total_amount : sale.subtotal || 0) : null;
      const finish = async () => {
        if (state.activeSale?.id === saleId) state.activeSale = null;
        closeModal();
        showToast(paid ? 'Vente annulée et remboursée' : 'Vente annulée', 'success');
        await refreshAllData();
      };
      // Lot C : caisse fermée et vente payée en espèces → « Ouvrir la caisse et rembourser ».
      const offerOpenAndRefund = (reason, message) => {
        openModal(
          'Caisse fermée',
          `<form id="modal-open-refund-form" class="form-stack">
            <p style="margin:0;line-height:1.55;">${esc(message)}</p>
            <p class="muted-text" style="margin:0;">Vente d’origine : <strong class="mono">${esc(sale?.invoice_number || '')}</strong>${saleTotal !== null ? ` · ${esc(fmtMoney(saleTotal, CURRENCY()))}` : ''}. Motif : « ${esc(reason)} ».</p>
            <div class="field">
              <label for="refund-opening">Fond de caisse à l’ouverture (${esc(currencyLabel(CURRENCY()))})</label>
              <input id="refund-opening" data-field="openingAmount reason" type="number" min="0" step="1" required inputmode="numeric" />
            </div>
            <p class="muted-text" style="margin:0;font-size:12.5px;">Le remboursement sera noté sur cette nouvelle caisse et apparaîtra dans son rapport Z.</p>
            <button type="submit" class="btn btn-danger">Ouvrir la caisse et rembourser</button>
          </form>`
        );
        const f = document.getElementById('modal-open-refund-form');
        // Caisse déjà ouverte par ce formulaire (remboursement refusé faute d'espèces) : ne pas la rouvrir.
        let opened = false;
        f?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          await withFormSubmit(f, async () => {
            if (!state.cashCurrent && !opened) {
              await apiFetch('/api/cash/sessions/open', {
                method: 'POST',
                body: { openingAmount: parseFloat(document.getElementById('refund-opening').value || '0') },
              });
              opened = true;
              document.getElementById('refund-opening').readOnly = true;
            }
            await apiFetch(`/api/sales/${saleId}/cancel`, { method: 'POST', body: { reason } });
            await finish();
          });
        });
      };
      openModal(
        paid ? 'Annuler et rembourser une vente' : 'Annuler une vente',
        `<form id="modal-cancel-sale-form" class="form-stack">
          ${sale ? `<p class="muted-text" style="margin:0;">Vente <strong class="mono">${esc(sale.invoice_number)}</strong>${saleTotal !== null ? ` · ${esc(fmtMoney(saleTotal, CURRENCY()))}` : ''}</p>` : ''}
          <div class="field">
            <label>Motif (obligatoire)</label>
            <input id="cancel-sale-reason" data-field="reason" required minlength="3" placeholder="Ex: Erreur de saisie client" />
          </div>
          <button type="submit" class="btn btn-danger">${paid ? 'Confirmer l’annulation et le remboursement' : 'Confirmer l’annulation'}</button>
        </form>`
      );
      document.getElementById('modal-cancel-sale-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const reason = document.getElementById('cancel-sale-reason').value.trim();
        try {
          await apiFetch(`/api/sales/${saleId}/cancel`, {
            method: 'POST',
            body: { reason },
          });
          await finish();
        } catch (err) {
          if (err?.code === 'CASH_SESSION_REQUIRED_FOR_REFUND' && can('cash:write')) {
            offerOpenAndRefund(reason, err.message);
            return;
          }
          showToast(err.message, 'error');
        }
      });
    });
  });
}

// ---------------- 3. CATALOGUE & RECETTES ----------------
// Lot B : liste du catalogue séparée « À vendre » / « Matières premières », recherche, colonne Type.
// Lot D (D4) : « Indisponible » et « Quantité disponible ».
function isSellableCatalogProduct(p) {
  return Boolean(p) && p.is_active !== false && ['finished_good', 'service'].includes(p.product_type);
}

/** Petite ligne de rappel « 2 produits indisponibles · Voir » (caisse et catalogue). */
function unavailableReminderHtml(count, attr, showingOnly) {
  if (!count && !showingOnly) return '';
  const text = count === 0 ? 'Aucun produit indisponible' : `${count} ${count > 1 ? 'produits indisponibles' : 'produit indisponible'}`;
  return `<div class="unavailable-reminder" role="status">
    <span>${esc(text)}</span>
    <button type="button" class="link-btn" ${attr}>${showingOnly ? 'Tout afficher' : 'Voir'}</button>
  </div>`;
}

/** Étiquette sous le nom du produit : « Indisponible », « Indisponible · quantité à 0 » ou « 12 disponibles ». */
function availabilityPillHtml(p) {
  if (!isSellableCatalogProduct(p)) return '';
  if (p.is_unavailable === true) {
    return `<span class="status-pill status-closed avail-pill">${p.is_unavailable_manual ? 'Indisponible' : 'Indisponible · quantité à 0'}</span>`;
  }
  if (p.available_remaining !== null && p.available_remaining !== undefined) {
    const n = Number(p.available_remaining);
    return `<span class="status-pill status-info avail-pill">${esc(fmtQty(n))} ${n > 1 ? 'disponibles' : 'disponible'}</span>`;
  }
  return '';
}

/** Fenêtre « Quantité disponible » : écrire, changer ou effacer le nombre (propriétaire ou gérant). */
function openAvailableQuantityModal(productId) {
  const prod = (state.products || []).find((p) => p.id === productId);
  if (!prod) return;
  const hasQty = prod.available_quantity !== null && prod.available_quantity !== undefined;
  const left = hasQty ? Number(prod.available_remaining || 0) : null;
  openModal(
    `Quantité disponible : ${prod.name}`,
    `<form id="avail-qty-form" class="form-stack">
      <p class="muted-text" style="margin:0;">Facultatif. Écrivez combien vous en avez, par exemple 15 plats préparés ce matin. Le nombre baisse à chaque vente, à la caisse et sur le menu QR. À 0, le produit passe tout seul en « Indisponible ».</p>
      ${hasQty ? `<p style="margin:0;">Il en reste : <strong class="mono">${esc(fmtQty(left))}</strong></p>` : ''}
      <div class="field">
        <label for="avail-qty-input">Quantité disponible</label>
        <input id="avail-qty-input" data-field="availableQuantity" type="number" step="0.001" min="0" required
          data-required-message="Écrivez un nombre, par exemple 15." placeholder="Ex : 15" value="${hasQty ? esc(left) : ''}" />
      </div>
      <div class="modal-actions-row">
        <button type="submit" class="btn btn-primary">Enregistrer</button>
        ${hasQty ? '<button type="button" id="btn-avail-qty-clear" class="btn btn-outline">Effacer le nombre</button>' : ''}
      </div>
      ${hasQty ? '<p class="muted-text" style="margin:0;font-size:12px;">« Effacer le nombre » : le produit se vend normalement, sans limite.</p>' : ''}
    </form>`
  );
  const send = async (availableQuantity) => {
    const res = await apiFetch(`/api/catalog/products/${prod.id}/availability`, { method: 'PUT', body: { availableQuantity } });
    closeModal();
    showToast(res?.message || 'Quantité disponible enregistrée.', 'success');
    await refreshAllData({ force: true });
  };
  const form = document.getElementById('avail-qty-form');
  form?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    await withFormSubmit(form, () => send(Number(document.getElementById('avail-qty-input').value)));
  });
  document.getElementById('btn-avail-qty-clear')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      await send(null);
    } catch (err) {
      btn.disabled = false;
      showToast(err.message, 'error');
    }
  });
}

function catalogStockCell(p) {
  if (p.inventory_tracking === 'none') return '—';
  if (p.inventory_tracking === 'recipe_on_sale') {
    const rec = (state.recipes || []).find((r) => r.finished_product_id === p.id && r.is_active !== false);
    if (!rec) return '<span class="muted-text">Selon ingrédients (aucune recette)</span>';
    const n = feasiblePortions(rec, new Map(state.products.map((x) => [x.id, x])));
    return `Selon ingrédients${n === null ? '' : `<div class="muted-text" style="font-size:11px;">${esc(fmtQty(n))} ${n > 1 ? 'portions faisables' : 'portion faisable'}</div>`}`;
  }
  return esc(fmtQty(p.current_stock) + ' ' + unitFor(p.current_stock, p.unit));
}

/**
 * Colonne PMP du catalogue : un plat « par recette » n'a pas de PMP propre (il n'est jamais acheté) ;
 * on montre le coût par portion de sa fiche (« 12 150 GNF (recette) »), ou « — » si ce coût est
 * incomplet ou sans fiche. Affichage seulement : rien n'est enregistré.
 */
/**
 * Lot D (D4) : dans le tableau du catalogue, la monnaie peut passer sous le nombre (« 1 250 000 » puis « GNF »)
 * au lieu d'élargir le tableau. Le nombre lui-même n'est jamais coupé. Affichage seulement.
 */
function catalogMoneyText(text) {
  return String(text).replace(/\u00A0(?=[^\u00A0]*$)/, ' ');
}

function catalogCostCell(p, cur) {
  if (p.inventory_tracking !== 'recipe_on_sale') return esc(catalogMoneyText(fmtCost(p.cost_price, cur)));
  const rec = (state.recipes || []).find((r) => r.finished_product_id === p.id && r.is_active !== false);
  if (!rec) return '<span class="muted-text" title="Aucune fiche recette">—</span>';
  const c = recipeCost(rec, new Map(state.products.map((x) => [x.id, x])), cur);
  if (c.status !== 'ok') return `<span class="muted-text" title="${c.status === 'incomplete' ? esc(`Coût incomplet : prix de ${c.missing.join(', ')} à renseigner`) : ''}">—</span>`;
  return `<span>${esc(catalogMoneyText(fmtCost(c.perPortion, cur)))}</span> <span class="muted-text nowrap">(recette)</span>`;
}

/** Lot C : restaurer un produit archivé (place reprise dans le quota de la formule). */
async function restoreArchivedProduct(id) {
  await apiFetch(`/api/catalog/products/${id}`, { method: 'PUT', body: { isActive: true } });
  showToast('Produit restauré dans le catalogue.', 'success');
  await refreshAllData({ force: true });
}

function openArchivedTwinModal(twin, createBody) {
  openModal(
    'Produit déjà archivé',
    `<div class="form-stack">
      <p style="margin:0;line-height:1.55;">« <strong>${esc(twin.name)}</strong> » existe déjà dans les produits archivés, avec son historique de ventes et de stock.</p>
      <p style="margin:0;line-height:1.55;">Restaurez-le plutôt que de créer un doublon.</p>
      <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
        <button type="button" class="btn btn-outline" id="twin-create-anyway">Créer un nouveau produit</button>
        <button type="button" class="btn btn-primary" id="twin-restore">Restaurer « ${esc(twin.name)} »</button>
      </div>
    </div>`
  );
  document.getElementById('twin-restore')?.addEventListener('click', async () => {
    try {
      await restoreArchivedProduct(twin.id);
      closeModal();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  document.getElementById('twin-create-anyway')?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/catalog/products', { method: 'POST', body: { ...createBody, ignoreArchived: true } });
      state.prodDraftImageUrl = null;
      closeModal();
      showToast('Produit ajouté au catalogue', 'success');
      await refreshAllData({ force: true });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

async function openArchivedProductsModal() {
  const canWrite = can('catalog:write');
  try {
    const res = await apiFetch('/api/catalog/products?includeInactive=true');
    const archived = (res?.data || []).filter((p) => p.is_active === false);
    openModal(
      `Produits archivés (${archived.length})`,
      archived.length === 0
        ? '<p class="muted-text" style="margin:0;">Aucun produit archivé.</p>'
        : `<div class="archived-list">${archived
          .map(
            (p) => `<div class="archived-row">
              <div><strong>${esc(p.name)}</strong><div class="muted-text" style="font-size:12px;">${esc(productTypeLabel(p.product_type))}</div></div>
              ${canWrite ? `<button type="button" class="btn btn-outline btn-sm" data-restore-product="${esc(p.id)}">Restaurer</button>` : ''}
            </div>`
          )
          .join('')}</div>`
    );
    document.querySelectorAll('[data-restore-product]').forEach((b) =>
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          await restoreArchivedProduct(b.dataset.restoreProduct);
          closeModal();
        } catch (err) {
          b.disabled = false;
          showToast(err.message, 'error');
        }
      })
    );
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderCatalogProductList({ cur, canWrite, canDelete }) {
  const kind = state.catalogKind || 'sale';
  const active = state.products;
  const counts = {
    sale: active.filter((p) => !isStockItem(p)).length,
    stock: active.filter(isStockItem).length,
    all: active.length,
  };
  const unavailableOnly = Boolean(state.catalogUnavailableOnly);
  const unavailableCount = active.filter((p) => isSellableCatalogProduct(p) && p.is_unavailable === true).length;
  const shown = active.filter((p) => (kind === 'all' ? true : kind === 'stock' ? isStockItem(p) : !isStockItem(p)))
    .filter((p) => !unavailableOnly || p.is_unavailable === true);
  const cols = 4 + (canSeeCosts() ? 1 : 0) + (canWrite || canDelete ? 1 : 0);
  const tab = (k, label) => `<button type="button" class="subtab ${kind === k ? 'active' : ''}" data-cat-kind="${k}" aria-pressed="${kind === k}">${label} (${counts[k]})</button>`;
  return `<div class="card">
    <div class="section-head">
      <h3>Catalogue produits</h3>
      <div class="toolbar" style="margin:0;gap:6px;">
        ${canWrite ? `<button id="btn-catalog-csv-import" type="button" class="btn btn-outline btn-sm">Import CSV / Excel</button>
        <button id="btn-catalog-starter-packs" type="button" class="btn btn-outline btn-sm">Packs Catalogue</button>` : ''}
        <button id="btn-catalog-archived" type="button" class="btn btn-outline btn-sm">Produits archivés</button>
      </div>
    </div>
    <div class="subtabs catalog-kind-tabs" role="group" aria-label="Type de produits">
      ${tab('sale', 'À vendre')}${tab('stock', 'Matières premières')}${tab('all', 'Tout')}
    </div>
    ${unavailableReminderHtml(unavailableCount, 'data-catalog-unavailable', unavailableOnly)}
    <div class="toolbar" style="margin:8px 0;">
      <input id="catalog-search" class="input-inline" type="search" placeholder="Rechercher un produit…" aria-label="Rechercher un produit" style="max-width:280px;" />
    </div>
    <div class="table-wrap">
      <table class="responsive-table table-compact" id="catalog-products-table">
        <thead><tr><th>Nom</th><th>Type et suivi</th><th>Prix vente</th>${canSeeCosts() ? '<th>PMP</th>' : ''}<th>Stock</th>${canWrite || canDelete ? '<th></th>' : ''}</tr></thead>
        <tbody>
          ${active.length === 0
      ? `<tr><td colspan="${cols}">${renderIllustratedEmptyState({
          kind: 'catalog',
          title: 'Votre catalogue produits est encore vide',
          subtitle: 'Créez votre premier article ci-contre, importez un fichier Excel/CSV ou utilisez un pack métier.',
          ctaId: canWrite ? 'btn-empty-focus-prod' : '',
          ctaLabel: canWrite ? 'Ajouter mon premier produit' : '',
        })}</td></tr>`
      : shown.length === 0
        ? `<tr><td colspan="${cols}" class="muted-text">${kind === 'stock' ? 'Aucune matière première pour l’instant.' : 'Aucun produit à vendre pour l’instant.'}</td></tr>`
        : shown
          .map(
            (p) => `<tr data-search="${esc(normalizeSearch(`${p.name} ${p.category_name || ''} ${productTypeLabel(p.product_type)}`))}">
              <td data-label="Produit" class="catalog-name-cell">
                <div style="display:flex;align-items:center;gap:8px;">
                  ${p.image_url ? `<img src="${esc(p.image_url)}" alt="${esc(p.name)}" style="width:36px;height:36px;border-radius:6px;object-fit:cover;flex-shrink:0;" />` : ''}
                  <div class="catalog-name-text">
                    <strong>${esc(p.name)}</strong>
                    <div class="muted-text" style="font-size:11px;">${esc(p.category_name || '—')}</div>
                    ${isSellableCatalogProduct(p) && (availabilityPillHtml(p) || canWrite) ? `<div class="avail-line">${availabilityPillHtml(p)}${canWrite ? `<button type="button" class="link-btn avail-qty-btn" data-avail-qty="${esc(p.id)}">${p.available_quantity !== null && p.available_quantity !== undefined ? 'Changer la quantité' : '+ Quantité disponible'}</button>` : ''}</div>` : ''}
                  </div>
                </div>
              </td>
              <td data-label="Type"><span class="status-pill ${isStockItem(p) ? 'status-info' : 'status-neutral'}">${esc(productTypeLabel(p.product_type))}</span><div class="muted-text catalog-tracking">${esc(fmtTrackingLabel(p.inventory_tracking))}</div></td>
              <td data-label="Prix vente" class="mono">${isStockItem(p) ? '<span class="muted-text">— (non vendu)</span>' : esc(catalogMoneyText(fmtMoney(p.selling_price, cur)))}</td>
              ${canSeeCosts() ? `<td data-label="PMP" class="mono"><div class="cell-value">${catalogCostCell(p, cur)}</div></td>` : ''}
              <td data-label="Stock" class="mono"><div class="cell-value">${catalogStockCell(p)}</div></td>
              ${canWrite || canDelete ? `<td data-label="Action" class="row-actions-cell"><div class="row-actions">${canWrite ? `<button type="button" class="btn btn-outline btn-sm" data-edit-product="${esc(p.id)}">Modifier</button>` : ''}${canWrite && isSellableCatalogProduct(p) ? `<button type="button" class="btn btn-outline btn-sm" data-avail-toggle="${esc(p.id)}" data-avail-next="${p.is_unavailable === true ? '0' : '1'}">${p.is_unavailable === true ? 'Remettre en vente' : 'Indisponible'}</button>` : ''}${canDelete ? `<button type="button" class="btn btn-outline btn-sm" data-delete-product="${esc(p.id)}" data-product-name="${esc(p.name)}">Supprimer</button>` : ''}</div></td>` : ''}
            </tr>`
          )
          .join('')}
          <tr id="catalog-search-empty" hidden><td colspan="${cols}" class="muted-text">Aucun produit ne correspond à cette recherche.</td></tr>
        </tbody>
      </table>
    </div>
  </div>`;
}

// Lot B : vraie fiche recette (ingrédients, étapes, coût par portion et marge, impression).
function recipeSteps(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(\d+[.)-]|[-•*])\s*/, '').trim())
    .filter(Boolean);
}

function recipeCostHtml(r, cur) {
  if (!canSeeCosts()) return '';
  const c = recipeCost(r, new Map(state.products.map((x) => [x.id, x])), cur);
  if (c.status === 'hidden') return '';
  if (c.status === 'incomplete') {
    // Lot D (D4) : jamais de fausse marge ; le prix arrive avec la première réception d'achat.
    const quoted = c.missing.map((n) => `« ${n} »`);
    const names = quoted.length > 1 ? `${quoted.slice(0, -1).join(', ')} et ${quoted[quoted.length - 1]}` : quoted[0];
    return `<p class="recipe-cost recipe-cost-incomplete">Coût incomplet : prix de ${esc(names)} à renseigner.</p>`;
  }
  const parts = [`Coût par portion : <strong class="mono">${esc(fmtCost(c.perPortion, cur))}</strong>`];
  if (c.price !== null) {
    parts.push(`Prix de vente : <strong class="mono">${esc(fmtMoney(c.price, cur))}</strong>`);
    parts.push(`Marge : <strong class="mono ${c.margin < 0 ? 'text-danger' : ''}">${esc(fmtMoney(c.margin, cur))} (${Math.round(c.marginRate * 100)} %)</strong>`);
  }
  return `<p class="recipe-cost">${parts.join(' · ')}</p>`;
}

function recipeSheetHtml(r, cur) {
  const steps = recipeSteps(r.instructions);
  const portions = Number(r.output_quantity || 1);
  return `
    <div class="recipe-sheet">
      <h4 class="recipe-sheet-title">${esc(r.product_name)}</h4>
      <p class="muted-text">${esc(r.recipe_name)} — pour ${esc(fmtQty(portions))} ${portions > 1 ? 'portions' : 'portion'}</p>
      <h5>Ingrédients</h5>
      <ul class="recipe-ing-list">
        ${(r.ingredients || [])
    .map((ing) => `<li><span>${esc(ing.ingredientName)}${ing.ingredientActive === false ? ' <em class="muted-text">(archivé)</em>' : ''}</span> <span class="mono">${esc(fmtQty(ing.quantityRequired))} ${esc(unitFor(ing.quantityRequired, ing.unit))}</span></li>`)
    .join('')}
      </ul>
      <h5>Étapes de préparation</h5>
      ${steps.length
    ? `<ol class="recipe-steps">${steps.map((st) => `<li>${esc(st)}</li>`).join('')}</ol>`
    : '<p class="muted-text">Aucune étape saisie. Ajoutez-les avec « Modifier ».</p>'}
      ${recipeCostHtml(r, cur)}
    </div>`;
}

function renderRecipeCard(r, { canWriteRecipes, cur }) {
  return `<div class="recipe-card" style="padding:12px 0;border-bottom:1px solid var(--border);">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;">
      <div>${r.is_active === false ? '<span class="status-pill status-closed">Désactivée</span>' : ''}</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button type="button" class="btn btn-outline btn-sm" data-print-recipe="${esc(r.id)}">Imprimer / PDF</button>
        ${canWriteRecipes ? `<button type="button" class="btn btn-outline btn-sm" data-edit-recipe="${esc(r.id)}">Modifier</button><button type="button" class="btn btn-danger btn-sm" data-delete-recipe="${esc(r.id)}" data-rec-name="${esc(r.recipe_name)}">${r.is_active === false ? 'Supprimer' : 'Archiver / Suppr.'}</button>` : ''}
      </div>
    </div>
    ${recipeSheetHtml(r, cur)}
  </div>`;
}

/** Impression de la seule fiche (ou « Enregistrer en PDF » du navigateur). */
function printRecipe(recipeId) {
  const r = state.recipes.find((x) => x.id === recipeId);
  if (!r) return;
  let area = document.getElementById('recipe-print-area');
  if (!area) {
    area = document.createElement('div');
    area.id = 'recipe-print-area';
    document.body.appendChild(area);
  }
  area.innerHTML = `<p class="recipe-print-brand">${esc(state.company?.name || '')} — Fiche recette</p>${recipeSheetHtml(r, CURRENCY())}`;
  document.body.classList.add('printing-recipe');
  const done = () => {
    document.body.classList.remove('printing-recipe');
    window.removeEventListener('afterprint', done);
  };
  window.addEventListener('afterprint', done);
  // La classe n'agit qu'à l'impression (règles @media print) : la laisser en place sur un téléphone
  // sans « afterprint » fiable n'a aucun effet à l'écran.
  window.print();
}

// Lot B (choix a) : type de catégorie déduit de ses produits, rien n'est enregistré.
function categoryKindBadge(categoryId) {
  const kind = categoryKind(categoryId, state.products);
  const n = state.products.filter((p) => p.category_id === categoryId && p.is_active !== false).length;
  const tone = kind === 'stock' ? 'status-info' : kind === 'sale' ? 'status-open' : 'status-neutral';
  const label = kind === 'mixed' ? 'Mixte (à vendre + matières premières)' : CATEGORY_KIND_LABELS[kind];
  return `<span class="status-pill ${tone}">${esc(label)}</span>${n ? ` <span class="muted-text" style="font-size:11px;">${n} produit${n > 1 ? 's' : ''}</span>` : ''}`;
}

function renderCatalog() {
  const cur = CURRENCY();
  const sub = state.subtabs.catalog;
  const canWrite = can('catalog:write');
  const canDelete = can('catalog:delete');
  const canWriteRecipes = can('recipes:write');

  return `
    <div class="subtabs">
      <button class="subtab ${sub === 'products' ? 'active' : ''}" data-cat-tab="products" type="button">Produits (${state.products.length})</button>
      <button class="subtab ${sub === 'categories' ? 'active' : ''}" data-cat-tab="categories" type="button">Catégories (${state.categories.length})</button>
      <button class="subtab ${sub === 'recipes' ? 'active' : ''}" data-cat-tab="recipes" type="button">Recettes (${state.recipes.length})</button>
    </div>

    ${sub === 'products'
      ? `<div class="${canWrite ? 'two-col catalog-products-layout' : ''}">
            ${canWrite ? `<div class="card">
              <div class="section-head"><h3>Nouveau produit</h3></div>
              <form id="product-create-form" class="form-stack">
                <div class="field-row">
                  <div class="field">
                    <label for="prod-name">Nom du produit</label>
                    <input id="prod-name" data-field="name" required placeholder="Ex: Poulet Yassa, Coca-Cola 33 cl, Oignon" />
                  </div>
                  <div class="field">
                    <label for="prod-cat">Catégorie</label>
                    <select id="prod-cat" data-field="categoryId">
                      <option value="">Sans catégorie</option>
                      ${state.categories.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}
                    </select>
                  </div>
                </div>
                <div class="field-row">
                  <div class="field">
                    <label for="prod-type">Type</label>
                    <select id="prod-type" data-field="productType">
                      <option value="finished_good">Produit à vendre (plat, boisson…)</option>
                      <option value="raw_material">Matière première (non vendue)</option>
                      <option value="semi_finished">Préparation intermédiaire (sauce, pâte…)</option>
                      <option value="service">Service</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="prod-tracking">Suivi du stock</label>
                    <select id="prod-tracking" data-field="inventoryTracking">
                      <option value="recipe_on_sale" selected>Par recette (plat préparé)</option>
                      <option value="direct">Stock direct (revendu en l’état, ingrédient)</option>
                      <option value="none">Sans suivi de stock</option>
                    </select>
                    <small id="prod-tracking-hint" class="muted-text" style="font-size:12px;">Le stock des ingrédients baisse à chaque vente : créez ensuite sa fiche recette.</small>
                  </div>
                </div>
                <div class="field-row">
                  <div class="field" id="prod-sell-field">
                    <label for="prod-sell">Prix de vente (${esc(currencyLabel(cur))})</label>
                    <input id="prod-sell" data-field="sellingPrice" type="number" step="0.01" min="0" value="0" />
                  </div>
                  ${canSeeCosts() ? `<div class="field">
                    <label for="prod-cost">Coût unitaire initial (${esc(currencyLabel(cur))})</label>
                    <input id="prod-cost" data-field="costPrice" type="number" step="0.01" min="0" value="0" />
                  </div>` : ''}
                </div>
                <div class="field-row">
                  <div class="field">
                    <label for="prod-unit">Unité</label>
                    <select id="prod-unit" data-field="unit" required>${unitOptionsHtml('plat', esc)}</select>
                  </div>
                  <div class="field">
                    <label for="prod-alert">Seuil alerte stock</label>
                    <input id="prod-alert" data-field="minStockAlert" type="number" step="0.01" min="0" value="5" />
                  </div>
                </div>
                <div class="field">
                  <label for="prod-desc">Description courte (optionnel)</label>
                  <input id="prod-desc" data-field="description" placeholder="Ex: Feuilletage pur beurre, pâte à choux..." />
                </div>
                <div class="field">
                  <span class="field-label-text">Photo du produit (optionnel)</span>
                  ${productPhotoPickerHtml({ inputId: 'prod-photo-file', previewId: 'prod-photo-preview-wrap', clearId: 'btn-prod-photo-clear', clearLabel: 'Supprimer la photo', url: state.prodDraftImageUrl })}
                </div>
                <button type="submit" class="btn btn-primary">Créer le produit</button>
              </form>
            </div>` : ''}

            ${renderCatalogProductList({ cur, canWrite, canDelete })}
          </div>`
      : ''
    }

    ${sub === 'categories'
      ? `<div class="${canWrite ? 'two-col catalog-categories-layout' : ''}">
            ${canWrite ? `<div class="card">
              <div class="section-head"><h3>Nouvelle catégorie</h3></div>
              <form id="category-create-form" class="form-stack">
                <div class="field">
                  <label>Nom</label>
                  <input id="cat-name" data-field="name" required placeholder="Boissons chaudes" />
                </div>
                <div class="field">
                  <label>Description</label>
                  <input id="cat-desc" data-field="description" placeholder="Optionnel" />
                </div>
                ${categoryColorPickerHtml('cat-color', '')}
                <button type="submit" class="btn btn-primary">Créer la catégorie</button>
              </form>
            </div>` : ''}
            <div class="card">
              <div class="section-head"><h3>Catégories enregistrées</h3></div>
              <p class="muted-text" style="font-size:12px;margin:0 0 8px;">Le type est déduit des produits de la catégorie. Les matières premières n’apparaissent jamais en caisse ni sur le menu QR.${canWrite && state.categories.length > 1 ? ' Les flèches règlent l’ordre d’affichage en caisse et sur le menu QR.' : ''}</p>
              <div class="table-wrap">
                <table class="responsive-table table-compact" id="catalog-categories-table">
                  <thead><tr>${canWrite && state.categories.length > 1 ? '<th>Ordre</th>' : ''}<th>Nom</th><th>Type</th>${canWrite ? '<th>Actions</th>' : ''}</tr></thead>
                  <tbody>
                    ${state.categories.length === 0
        ? `<tr><td colspan="${canWrite ? 3 : 2}">${emptyHtml('catalog', 'Aucune catégorie', 'Regroupez vos produits (plats, boissons…) pour les retrouver plus vite en caisse.')}</td></tr>`
        : state.categories
          .map(
            (c, i, all) => `<tr>
                        ${canWrite && all.length > 1 ? `<td data-label="Ordre"><div class="cat-order-btns">
                          <button type="button" class="btn btn-outline btn-sm" data-cat-move="${esc(c.id)}" data-cat-dir="-1" aria-label="Monter ${esc(c.name)}" title="Monter" ${i === 0 ? 'disabled' : ''}>↑</button>
                          <button type="button" class="btn btn-outline btn-sm" data-cat-move="${esc(c.id)}" data-cat-dir="1" aria-label="Descendre ${esc(c.name)}" title="Descendre" ${i === all.length - 1 ? 'disabled' : ''}>↓</button>
                        </div></td>` : ''}
                        <td data-label="Nom"><div class="cat-name-cell"><span class="cat-name"><span class="cat-color-dot" style="background:${esc(getCategoryAccentColor(c.name, c.color))};" aria-hidden="true"></span><strong>${esc(c.name)}</strong></span>${c.description ? `<div class="muted-text cat-desc">${esc(c.description)}</div>` : ''}</div></td>
                        <td data-label="Type">${categoryKindBadge(c.id)}</td>
                        ${(canWrite || canDelete) ? `<td data-label="Actions" class="row-actions-cell"><div class="row-actions">${canWrite ? `<button type="button" class="btn btn-outline btn-sm" data-edit-category="${esc(c.id)}">Modifier</button>` : ''}${canDelete ? `<button type="button" class="btn btn-danger btn-sm" data-delete-category="${esc(c.id)}" data-cat-name="${esc(c.name)}">Supprimer</button>` : ''}</div></td>` : ''}
                      </tr>`
          )
          .join('')
      }
                  </tbody>
                </table>
              </div>
            </div>
          </div>`
      : ''
    }

    ${sub === 'recipes'
      ? `<div class="${canWriteRecipes ? 'two-col' : ''}">
            ${canWriteRecipes ? `<div class="card">
              <div class="section-head"><h3>Nouvelle fiche recette</h3></div>
              <form id="recipe-create-form" class="form-stack">
                <div class="field">
                  <label for="rec-finished">Produit fini (plat ou préparation)</label>
                  <select id="rec-finished" data-field="finishedProductId" required>
                    <option value="">Choisir un plat ou une préparation...</option>
                    ${state.products.filter(isRecipeDishCandidate).map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(fmtTrackingLabel(p.inventory_tracking))})</option>`).join('')}
                  </select>
                </div>
                <div class="field-row">
                  <div class="field">
                    <label>Nom de la fiche</label>
                    <input id="rec-name" data-field="name" required placeholder="Recette standard" />
                  </div>
                  <div class="field">
                    <label for="rec-output">Nombre de portions produites</label>
                    <input id="rec-output" data-field="outputQuantity" type="number" step="0.001" min="0.001" value="1" />
                  </div>
                </div>
                <div class="field">
                  <label>Ingrédients</label>
                  <div id="recipe-ing-rows" class="form-stack"></div>
                  <button id="btn-add-ing-row" type="button" class="btn btn-outline btn-sm" style="align-self:flex-start;margin-top:6px;">+ Ajouter un ingrédient</button>
                </div>
                <div class="field">
                  <label for="rec-steps">Étapes de préparation</label>
                  <textarea id="rec-steps" data-field="instructions" rows="5" placeholder="Une étape par ligne :&#10;Mariner le poulet avec le citron.&#10;Faire revenir les oignons.&#10;Laisser mijoter 30 minutes."></textarea>
                </div>
                <button type="submit" class="btn btn-primary">Enregistrer la recette</button>
              </form>
            </div>` : ''}

            <div class="card">
              <div class="section-head"><h3>Fiches techniques (${state.recipes.length})</h3></div>
              ${state.recipes.length === 0
        ? renderIllustratedEmptyState({
            kind: 'recipe',
            title: 'Aucune fiche recette enregistrée',
            subtitle: 'Associez un plat vendu à ses ingrédients pour activer le déstockage automatique à chaque vente.',
            compact: true,
          })
        : state.recipes
          .map((r) => renderRecipeCard(r, { canWriteRecipes, cur }))
          .join('')
      }
            </div>
          </div>`
      : ''
    }
  `;
}

// Listes du formulaire Recettes : « Produit fini » = plats par recette et préparations intermédiaires ;
// ingrédients = matières premières et préparations, jamais le plat lui-même.
function isRecipeDishCandidate(p) {
  // Lot B : plats « par recette » et préparations intermédiaires ; jamais un produit vendu en direct
  // (Coca-Cola), un service ni une matière première.
  return isRecipeDish(p);
}
/** Met à jour la fiche dans l'état local avec la réponse du serveur après « Modifier ». */
function applySavedRecipe(rec, row, ingredients) {
  if (!row) return;
  const byId = new Map(state.products.map((p) => [p.id, p]));
  const updated = {
    ...rec,
    recipe_name: row.name ?? rec.recipe_name,
    output_quantity: row.output_quantity ?? rec.output_quantity,
    instructions: row.instructions ?? null,
    is_active: row.is_active ?? rec.is_active,
    ingredients: ingredients.map((i) => {
      const prev = (rec.ingredients || []).find((x) => x.ingredientId === i.ingredientId);
      const p = byId.get(i.ingredientId);
      return {
        ...(prev || {}),
        ingredientId: i.ingredientId,
        ingredientName: p?.name ?? prev?.ingredientName,
        ingredientActive: p ? p.is_active !== false : prev?.ingredientActive,
        unit: p?.unit ?? prev?.unit,
        costPrice: prev?.costPrice ?? p?.cost_price,
        quantityRequired: i.quantityRequired,
      };
    }),
  };
  state.recipes = state.recipes.map((r) => (r.id === rec.id ? updated : r));
}

function isRecipeIngredientCandidate(p, dishId) {
  if (p.is_active === false || (dishId && p.id === dishId)) return false;
  return p.product_type === 'raw_material' || p.product_type === 'semi_finished';
}
function recipeIngredientOptions(dishId, selectedId = '') {
  const list = state.products.filter((p) => isRecipeIngredientCandidate(p, dishId));
  // Ingrédient déjà présent dans une recette existante mais hors de la liste (autre type) : conservé tel quel.
  const extra = selectedId && !list.some((p) => p.id === selectedId) ? state.products.find((p) => p.id === selectedId && p.is_active !== false) : null;
  return [...(extra ? [extra] : []), ...list]
    .map((p) => `<option value="${esc(p.id)}" ${p.id === selectedId ? 'selected' : ''}>${esc(p.name)} (${esc(p.unit)})</option>`)
    .join('');
}

// ---------------------------------------------------------------------------------------------
// Lot D (D4) : ligne d'ingrédient écrite en texte (« Ex : Tomate »), comme « Étapes de préparation ».
// Chaque ligne reste rattachée à un vrai article du stock :
//  - nom connu (sans majuscules ni espaces en trop) ou suggestion choisie (« Oig » → « Oignon (kg) ») ;
//  - nom proche : « Vouliez-vous dire Oignon ? » avant de créer quoi que ce soit ;
//  - nom inconnu : nouvel ingrédient (matière première) créé à l'enregistrement, à 0 en stock, avec une
//    unité obligatoire et un prix d'achat facultatif (visible seulement pour qui voit les coûts).
// Le serveur refait les mêmes contrôles (src/modules/catalog/recipe-ingredients.ts).
// ---------------------------------------------------------------------------------------------
const NEW_INGREDIENT_UNITS = ['kg', 'g', 'L', 'cl', 'ml', 'pièce', 'botte', 'sachet', 'sac', 'boîte', 'bouteille', 'canette'];
let ingRowSeq = 0;

function ingredientCandidates(dishId) {
  return state.products.filter((p) => isRecipeIngredientCandidate(p, dishId));
}

/**
 * Ligne d'ingrédient. ingredientId : article déjà choisi (fiche existante) ; archivedName : article
 * archivé encore présent dans la fiche (« à remplacer »).
 */
function recipeIngRowHtml({ ingredientId = '', name = '', qty = '', unit = '', archived = false } = {}) {
  ingRowSeq += 1;
  const id = `ing-${ingRowSeq}`;
  const canCreate = can('catalog:write');
  const showPrice = canCreate && canSeeCosts();
  return `
    <div class="recipe-ing-row${archived ? ' rec-ing-archived' : ''}" data-ing-row data-ingredient-id="${esc(ingredientId)}"${archived ? ' data-archived="1"' : ''}>
      <div class="ing-line">
        <div class="ing-name-wrap">
          <input id="${id}-name" class="ing-name input-inline" type="text" autocomplete="off" spellcheck="false" maxlength="120"
            placeholder="Ex : Tomate" value="${esc(name)}" required data-required-message="Écrivez le nom de l’ingrédient (ex : Tomate)."
            role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${id}-list" aria-label="Ingrédient" />
          <ul id="${id}-list" class="ing-suggest" role="listbox" hidden></ul>
        </div>
        <div class="ing-qty-wrap">
          <input class="ing-qty input-inline" type="number" step="0.0001" min="0.0001" required placeholder="Qté" aria-label="Quantité" value="${esc(qty)}"
            data-required-message="Indiquez la quantité." />
          <span class="ing-unit-tag muted-text" aria-live="polite">${esc(unit ? unitLabel(unit) : '')}</span>
          <button type="button" class="btn btn-danger btn-sm btn-rem-ing" aria-label="Retirer cet ingrédient" title="Retirer">&times;</button>
        </div>
      </div>
      ${archived ? '<p class="ing-note ing-note-warn">Ingrédient archivé : remplacez-le, ou restaurez-le depuis « Produits archivés ».</p>' : ''}
      <div class="ing-similar ing-note ing-note-warn" hidden>
        <span class="ing-similar-text"></span>
        <span class="ing-similar-actions">
          <button type="button" class="btn btn-primary btn-sm" data-ing-use-suggestion>Oui</button>
          <button type="button" class="btn btn-outline btn-sm" data-ing-confirm-new>Non, c’est un autre produit</button>
        </span>
      </div>
      <div class="ing-new" hidden>
        ${canCreate
          ? `<p class="ing-note">Nouvel ingrédient : il sera ajouté aux stocks à 0 à l’enregistrement.</p>
            <div class="ing-new-fields">
              <label class="ing-new-field"><span>Unité</span>
                <select class="ing-new-unit input-inline" required data-required-message="Choisissez l’unité (kg, g, L, pièce…).">
                  <option value="">Choisir…</option>
                  ${NEW_INGREDIENT_UNITS.map((u) => `<option value="${esc(u)}">${esc(u)}</option>`).join('')}
                </select>
              </label>
              ${showPrice ? `<label class="ing-new-field"><span>Prix d’achat par unité (facultatif)</span>
                <input class="ing-new-cost input-inline" type="number" min="0" step="any" inputmode="decimal" /></label>` : ''}
            </div>`
          : '<p class="ing-note ing-note-warn">Cet ingrédient n’existe pas dans le stock : choisissez-en un dans la liste, ou demandez au propriétaire de le créer.</p>'}
      </div>
    </div>`;
}

/** Met la ligne à jour d'après le nom écrit : article reconnu, nom proche ou nouvel ingrédient. */
function refreshIngRowState(row, dishId) {
  const nameEl = row.querySelector('.ing-name');
  const name = cleanIngredientName(nameEl.value);
  const similarBox = row.querySelector('.ing-similar');
  const newBox = row.querySelector('.ing-new');
  const tag = row.querySelector('.ing-unit-tag');
  const bound = row.dataset.ingredientId ? state.products.find((p) => p.id === row.dataset.ingredientId) : null;
  similarBox.hidden = true;
  newBox.hidden = true;
  // Article archivé encore dans la fiche : gardé tel quel tant qu'on ne le remplace pas.
  if (row.dataset.archived === '1') return;
  if (bound) {
    tag.textContent = unitLabel(bound.unit);
    return;
  }
  tag.textContent = '';
  if (!name) return;
  const cands = ingredientCandidates(dishId);
  const exact = cands.find((p) => ingredientExactKey(p.name) === ingredientExactKey(name));
  if (exact) {
    row.dataset.ingredientId = exact.id;
    tag.textContent = unitLabel(exact.unit);
    return;
  }
  if (row.dataset.confirmedNew !== '1') {
    const similar = findSimilarIngredient(name, cands);
    if (similar) {
      row.dataset.suggestionId = similar.id;
      row.querySelector('.ing-similar-text').textContent = `Vouliez-vous dire « ${similar.name} » (${unitLabel(similar.unit)}) ?`;
      similarBox.hidden = false;
      return;
    }
  }
  newBox.hidden = false;
}

function bindRecipeIngRow(row, getDishId) {
  const nameEl = row.querySelector('.ing-name');
  const list = row.querySelector('.ing-suggest');
  let active = -1;
  let items = [];
  const closeList = () => {
    list.hidden = true;
    list.innerHTML = '';
    nameEl.setAttribute('aria-expanded', 'false');
    nameEl.removeAttribute('aria-activedescendant');
    active = -1;
  };
  const choose = (p) => {
    nameEl.value = p.name;
    row.dataset.ingredientId = p.id;
    delete row.dataset.archived;
    delete row.dataset.confirmedNew;
    row.querySelector('.ing-note-warn:not(.ing-similar)')?.remove();
    row.classList.remove('rec-ing-archived');
    closeList();
    window.RestoFormErrors?.clearFieldError(nameEl);
    refreshIngRowState(row, getDishId());
    row.querySelector('.ing-qty')?.focus();
  };
  const paint = () => {
    list.innerHTML = items
      .map((p, i) => `<li id="${nameEl.id}-opt-${i}" role="option" class="${i === active ? 'is-active' : ''}" aria-selected="${i === active}" data-i="${i}">${esc(p.name)} <span class="muted-text">(${esc(unitLabel(p.unit))})</span></li>`)
      .join('');
    list.hidden = items.length === 0;
    nameEl.setAttribute('aria-expanded', items.length ? 'true' : 'false');
    if (active >= 0) nameEl.setAttribute('aria-activedescendant', `${nameEl.id}-opt-${active}`);
    else nameEl.removeAttribute('aria-activedescendant');
  };
  nameEl.addEventListener('input', () => {
    delete row.dataset.ingredientId;
    delete row.dataset.archived;
    delete row.dataset.confirmedNew;
    delete row.dataset.suggestionId;
    items = ingredientSuggestions(nameEl.value, ingredientCandidates(getDishId()));
    active = -1;
    paint();
    refreshIngRowState(row, getDishId());
  });
  nameEl.addEventListener('keydown', (e) => {
    if (list.hidden || !items.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % items.length; paint(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % items.length; paint(); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(items[active]); }
    else if (e.key === 'Escape') { closeList(); }
  });
  nameEl.addEventListener('blur', () => setTimeout(closeList, 150));
  // mousedown (avant le blur) : le choix est pris même si la liste se ferme au même moment.
  list.addEventListener('mousedown', (e) => {
    const li = e.target.closest('li[data-i]');
    if (!li) return;
    e.preventDefault();
    choose(items[Number(li.dataset.i)]);
  });
  row.querySelector('[data-ing-use-suggestion]')?.addEventListener('click', () => {
    const p = state.products.find((x) => x.id === row.dataset.suggestionId);
    if (p) choose(p);
  });
  row.querySelector('[data-ing-confirm-new]')?.addEventListener('click', () => {
    row.dataset.confirmedNew = '1';
    refreshIngRowState(row, getDishId());
    row.querySelector('.ing-new-unit')?.focus();
  });
  row.querySelector('.btn-rem-ing')?.addEventListener('click', () => row.remove());
  refreshIngRowState(row, getDishId());
}

function appendRecipeIngRow(container, getDishId, opts) {
  if (!container) return null;
  const tmp = document.createElement('div');
  tmp.innerHTML = recipeIngRowHtml(opts);
  const row = tmp.firstElementChild;
  container.appendChild(row);
  bindRecipeIngRow(row, getDishId);
  return row;
}

/**
 * Lignes → corps envoyé au serveur ; null si une ligne attend une réponse (« Vouliez-vous dire… ? »).
 * Chaque case reçoit son nom de champ (ingredients.N.name…) pour que les refus du serveur s'affichent
 * sous la bonne ligne.
 */
function collectRecipeIngRows(container) {
  const rows = [...container.querySelectorAll('[data-ing-row]')];
  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const nameEl = row.querySelector('.ing-name');
    nameEl.dataset.field = `ingredients.${i}.name`;
    row.querySelector('.ing-qty').dataset.field = `ingredients.${i}.quantityRequired`;
    const unitEl = row.querySelector('.ing-new-unit');
    if (unitEl) unitEl.dataset.field = `ingredients.${i}.unit`;
    const costEl = row.querySelector('.ing-new-cost');
    if (costEl) costEl.dataset.field = `ingredients.${i}.costPrice`;
    const quantityRequired = parseFloat(row.querySelector('.ing-qty').value);
    if (row.dataset.ingredientId) {
      out.push({ ingredientId: row.dataset.ingredientId, quantityRequired });
      continue;
    }
    if (!row.querySelector('.ing-similar').hidden) {
      window.RestoFormErrors?.setFieldError(nameEl, 'Répondez d’abord à la question ci-dessous : même produit, ou un autre ?');
      window.RestoFormErrors?.focusField(nameEl);
      return null;
    }
    const cost = costEl && costEl.value.trim() !== '' ? Number(costEl.value.replace(',', '.')) : null;
    out.push({
      newIngredient: {
        name: cleanIngredientName(nameEl.value),
        unit: unitEl ? unitEl.value : null,
        ...(cost !== null ? { costPrice: cost } : {}),
        ...(row.dataset.confirmedNew === '1' ? { confirmedNew: true } : {}),
      },
      quantityRequired,
    });
  }
  return out;
}

/** Refus « Vouliez-vous dire… ? » renvoyé par le serveur (liste rechargée entre-temps) : question sur la ligne. */
function showServerIngredientSuggestion(container, err, getDishId) {
  if (err?.code !== 'INGREDIENT_SIMILAR' || !err.details) return false;
  const row = container.querySelectorAll('[data-ing-row]')[err.details.index];
  const s = err.details.suggestion;
  if (!row || !s) return false;
  if (!state.products.some((p) => p.id === s.id)) state.products.push({ id: s.id, name: s.name, unit: s.unit, product_type: 'raw_material', is_active: true });
  row.dataset.suggestionId = s.id;
  row.querySelector('.ing-similar-text').textContent = `Vouliez-vous dire « ${s.name} » (${unitLabel(s.unit)}) ?`;
  row.querySelector('.ing-similar').hidden = false;
  row.querySelector('.ing-new').hidden = true;
  row.querySelector('.ing-name')?.focus();
  void getDishId;
  return true;
}

/** Message après enregistrement : nouveaux ingrédients ajoutés aux stocks. */
function createdIngredientsNote(res) {
  const list = res?.createdIngredients || [];
  if (!list.length) return '';
  const names = list.map((p) => `${p.name} (0 ${unitLabel(p.unit)})`).join(', ');
  return list.length > 1 ? ` Nouveaux ingrédients ajoutés aux stocks : ${names}.` : ` Nouvel ingrédient ajouté aux stocks : ${names}.`;
}

function addRecipeIngredientRow() {
  appendRecipeIngRow(document.getElementById('recipe-ing-rows'), () => document.getElementById('rec-finished')?.value || '');
}

const STARTER_CATALOG_PACKS = [
  {
    id: 'sn-gn-restaurant',
    name: 'Restaurant Sénégal / Guinée',
    subtitle: 'Exemples modifiables : plats traditionnels, grillades et jus locaux',
    items: [
      { name: 'Thiéboudienne Rouge', category: 'Plats Principaux', priceXof: 3500, priceGnf: 55000, unit: 'plat' },
      { name: 'Poulet Yassa', category: 'Plats Principaux', priceXof: 4000, priceGnf: 60000, unit: 'plat' },
      { name: 'Mafé Bœuf', category: 'Plats Principaux', priceXof: 3500, priceGnf: 55000, unit: 'plat' },
      { name: 'Riz Gras Poulet', category: 'Plats Principaux', priceXof: 3500, priceGnf: 50000, unit: 'plat' },
      { name: 'Poisson Braisé & Alloco', category: 'Grillades', priceXof: 5000, priceGnf: 75000, unit: 'plat' },
      { name: 'Jus de Bissap 50cl', category: 'Boissons', priceXof: 1000, priceGnf: 15000, unit: 'bouteille' },
      { name: 'Jus de Gingembre 50cl', category: 'Boissons', priceXof: 1000, priceGnf: 15000, unit: 'bouteille' },
      { name: 'Thiakry Lait Caillé', category: 'Desserts', priceXof: 1500, priceGnf: 20000, unit: 'bol' },
    ],
  },
  {
    id: 'boulangerie-patisserie',
    name: 'Boulangerie-Pâtisserie',
    subtitle: 'Exemples modifiables : viennoiseries, pains, gâteaux et boissons chaudes',
    items: [
      { name: 'Croissant Pur Beurre', category: 'Viennoiseries', priceXof: 900, priceGnf: 15000, unit: 'pièce' },
      { name: 'Pain au Chocolat', category: 'Viennoiseries', priceXof: 1000, priceGnf: 16000, unit: 'pièce' },
      { name: 'Baguette Tradition', category: 'Boulangerie', priceXof: 300, priceGnf: 5000, unit: 'pièce' },
      { name: 'Éclair au Chocolat', category: 'Pâtisseries', priceXof: 1800, priceGnf: 25000, unit: 'pièce' },
      { name: 'Tartelette aux Fruits', category: 'Pâtisseries', priceXof: 2000, priceGnf: 30000, unit: 'pièce' },
      { name: 'Café Expresso', category: 'Boissons Chaudes', priceXof: 1200, priceGnf: 18000, unit: 'tasse' },
      { name: 'Cappuccino', category: 'Boissons Chaudes', priceXof: 1800, priceGnf: 25000, unit: 'tasse' },
    ],
  },
  {
    id: 'fast-food-grillades',
    name: 'Fast-Food & Grillades',
    subtitle: 'Exemples modifiables : burgers, chawarmas, dibiterie et accompagnements',
    items: [
      { name: 'Burger Classique Bœuf', category: 'Burgers', priceXof: 3000, priceGnf: 45000, unit: 'pièce' },
      { name: 'Chawarma Poulet', category: 'Sandwichs', priceXof: 2500, priceGnf: 35000, unit: 'pièce' },
      { name: 'Dibiterie Agneau (500g)', category: 'Grillades', priceXof: 6000, priceGnf: 85000, unit: 'portion' },
      { name: 'Brochettes Bœuf (x4)', category: 'Grillades', priceXof: 3000, priceGnf: 45000, unit: 'portion' },
      { name: 'Portion Frites Maison', category: 'Accompagnements', priceXof: 1200, priceGnf: 18000, unit: 'portion' },
      { name: 'Soda Canette 33cl', category: 'Boissons', priceXof: 800, priceGnf: 12000, unit: 'canette' },
    ],
  },
];

function parseCatalogCsvText(rawText) {
  const lines = String(rawText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    return { rows: [], errors: ['Le fichier CSV doit contenir une ligne d’en-tête et au moins un produit.'] };
  }
  const sep = lines[0].includes(';') && !lines[0].includes(',') ? ';' : ',';
  const splitCsvLine = (line) => {
    const cols = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === sep && !inQuotes) {
        cols.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cols.push(cur.trim());
    return cols;
  };

  const headers = splitCsvLine(lines[0]).map((h) =>
    h.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  );
  const idx = {
    name: headers.findIndex((h) => h === 'nom' || h === 'name' || h === 'produit'),
    category: headers.findIndex((h) => h === 'categorie' || h === 'category'),
    price: headers.findIndex((h) => h.includes('prix') || h === 'price' || h === 'selling_price'),
    cost: headers.findIndex((h) => h.includes('cout') || h === 'cost' || h === 'cost_price'),
    unit: headers.findIndex((h) => h === 'unite' || h === 'unit'),
    tracking: headers.findIndex((h) => h === 'suivi' || h === 'tracking'),
  };
  if (idx.name < 0) {
    return { rows: [], errors: ['Colonne obligatoire « nom » introuvable dans l’en-tête CSV.'] };
  }

  const existingNames = new Set(state.products.map((p) => String(p.name || '').trim().toLowerCase()));
  const seenInCsv = new Set();
  const rows = [];
  const errors = [];

  for (let i = 1; i < lines.length; i += 1) {
    const cols = splitCsvLine(lines[i]);
    const name = (cols[idx.name] || '').trim();
    if (!name) {
      errors.push(`Ligne ${i + 1} : nom manquant.`);
      continue;
    }
    const price = idx.price >= 0 ? parseFloat(String(cols[idx.price] || '0').replace(',', '.')) : 0;
    const cost = idx.cost >= 0 ? parseFloat(String(cols[idx.cost] || '0').replace(',', '.')) : 0;
    if (!Number.isFinite(price) || price < 0) {
      errors.push(`Ligne ${i + 1} (${name}) : prix de vente invalide.`);
      continue;
    }
    const normName = name.toLowerCase();
    const isDuplicate = existingNames.has(normName) || seenInCsv.has(normName);
    seenInCsv.add(normName);
    const rawTrack = idx.tracking >= 0 ? String(cols[idx.tracking] || '').trim().toLowerCase() : 'none';
    const inventoryTracking = ['direct', 'recipe_on_sale', 'none'].includes(rawTrack) ? rawTrack : 'none';
    rows.push({
      name,
      category: idx.category >= 0 ? (cols[idx.category] || '').trim() : '',
      sellingPrice: Math.round(price * 100) / 100,
      costPrice: Number.isFinite(cost) && cost >= 0 ? Math.round(cost * 100) / 100 : 0,
      unit: idx.unit >= 0 && cols[idx.unit] ? cols[idx.unit].trim() : 'pièce',
      inventoryTracking,
      isDuplicate,
    });
  }
  return { rows, errors };
}

async function importCatalogBatch(itemsToCreate) {
  const catMap = new Map(state.categories.map((c) => [String(c.name || '').trim().toLowerCase(), c.id]));
  let createdCount = 0;
  let skippedCount = 0;
  const failures = [];

  for (const item of itemsToCreate) {
    if (item.isDuplicate) {
      skippedCount += 1;
      continue;
    }
    try {
      let categoryId;
      if (item.category) {
        const key = item.category.trim().toLowerCase();
        if (catMap.has(key)) {
          categoryId = catMap.get(key);
        } else {
          const catRes = await apiFetch('/api/catalog/categories', {
            method: 'POST',
            body: { name: item.category.trim() },
          });
          if (catRes?.data?.id) {
            categoryId = catRes.data.id;
            catMap.set(key, categoryId);
          }
        }
      }
      await apiFetch('/api/catalog/products', {
        method: 'POST',
        body: {
          categoryId,
          name: item.name,
          productType: 'finished_good',
          inventoryTracking: item.inventoryTracking || 'none',
          sellingPrice: item.sellingPrice,
          // Sans droit « prix de revient », le coût n'est pas envoyé (refusé par le serveur).
          costPrice: canSeeCosts() ? item.costPrice || 0 : 0,
          unit: item.unit || 'pièce',
          minStockAlert: 5,
        },
      });
      createdCount += 1;
    } catch (err) {
      failures.push(`${item.name}: ${err.message}`);
    }
  }
  return { createdCount, skippedCount, failures };
}

function fmtImportedProductTypeLabel(pt) {
  return productTypeLabel(pt || 'finished_good');
}

const CATALOG_IMPORT_MAX_BYTES = 4 * 1024 * 1024;

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = String(reader.result || '');
      const comma = str.indexOf(',');
      resolve(comma >= 0 ? str.slice(comma + 1) : str);
    };
    reader.onerror = () => reject(new Error('Impossible de lire le fichier sélectionné.'));
    reader.readAsDataURL(file);
  });
}

function openCsvImportModal() {
  const cur = CURRENCY();
  let currentFilePayload = null;
  let currentPreview = null;

  openModal(
    'Importer des produits (CSV ou Excel .xlsx)',
    `<div class="form-stack">
      <p class="muted-text" style="margin:0;"><strong>1.</strong> Téléchargez le modèle et remplissez une ligne par produit. <strong>2.</strong> Choisissez votre fichier : chaque ligne est vérifiée avant l’import. Les produits déjà présents sont reconnus et ne sont pas créés deux fois.</p>
      <p class="muted-text" style="margin:0;font-size:12px;">Colonnes : Nom, Catégorie, Type (Produit à vendre, Matière première, Préparation intermédiaire, Service), Prix de vente, Coût d’achat, Unité, Suivi du stock (Stock direct, Par fiche recette, Sans suivi stock), Seuil d’alerte, Description.</p>
      <div class="toolbar" style="margin:0;gap:8px;flex-wrap:wrap;">
        <a href="/api/catalog/import-template.xlsx" download="modele-catalogue-myrestogest.xlsx" class="btn btn-outline btn-sm" style="text-decoration:none;">Télécharger le modèle Excel</a>
        <a href="/api/catalog/import-template.csv" download="modele-catalogue-myrestogest.csv" class="btn btn-outline btn-sm" style="text-decoration:none;">Télécharger le modèle CSV</a>
      </div>
      <div class="field">
        <label for="csv-import-file">Votre fichier rempli (Excel .xlsx ou .csv)</label>
        <input id="csv-import-file" type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" />
      </div>
      <div id="csv-import-preview" class="muted-text" style="font-size:12px;">Choisissez votre fichier : l’aperçu s’affiche ici, ligne par ligne, avant tout import.</div>
      <div id="csv-skip-errors-wrap" class="hidden" style="font-size:12.5px;padding:8px 10px;border-radius:8px;background:#fffbeb;border:1px solid #fde68a;color:#92400e;">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
          <input id="csv-allow-skip-errors" type="checkbox" style="width:16px;height:16px;" />
          <span>Ignorer les lignes en erreur signalées ci-dessus et importer uniquement les lignes valides</span>
        </label>
      </div>
      <div class="toolbar" style="justify-content:flex-end;margin-top:4px;">
        <button id="btn-csv-confirm-import" type="button" class="btn btn-primary" disabled>Confirmer l’importation</button>
      </div>
    </div>`
  );

  const updateConfirmButtonState = () => {
    const confirmBtn = document.getElementById('btn-csv-confirm-import');
    const skipCb = document.getElementById('csv-allow-skip-errors');
    if (!confirmBtn) return;
    if (!currentPreview || currentPreview.validNewCount <= 0 || currentPreview.quota?.exceedsQuota) {
      confirmBtn.disabled = true;
      return;
    }
    if (currentPreview.errorCount > 0 && !skipCb?.checked) {
      confirmBtn.disabled = true;
      return;
    }
    confirmBtn.disabled = false;
  };

  document.getElementById('csv-allow-skip-errors')?.addEventListener('change', updateConfirmButtonState);

  document.getElementById('csv-import-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    const previewEl = document.getElementById('csv-import-preview');
    const skipWrap = document.getElementById('csv-skip-errors-wrap');
    const skipCb = document.getElementById('csv-allow-skip-errors');
    currentFilePayload = null;
    currentPreview = null;
    if (skipCb) skipCb.checked = false;
    if (skipWrap) skipWrap.classList.add('hidden');
    updateConfirmButtonState();

    if (!file) return;
    if (file.size > CATALOG_IMPORT_MAX_BYTES) {
      if (previewEl) {
        previewEl.innerHTML = `<div class="inline-notice is-warning">Fichier trop volumineux (${esc((file.size / (1024 * 1024)).toFixed(1).replace('.', ','))} Mo) : la taille maximale autorisée pour l’import catalogue est de 4 Mo.</div>`;
      }
      return;
    }
    if (previewEl) previewEl.innerHTML = '<span>Analyse et vérification du fichier en cours...</span>';

    try {
      const contentBase64 = await readFileAsBase64(file);
      const res = await apiFetch('/api/catalog/import/preview', {
        method: 'POST',
        body: { fileName: file.name, contentBase64 },
        timeoutMs: 60000,
      });
      currentFilePayload = { fileName: file.name, contentBase64 };
      currentPreview = res.data;
      const d = res.data;

      if (skipWrap && d.errorCount > 0 && d.validNewCount > 0 && !d.quota?.exceedsQuota) {
        skipWrap.classList.remove('hidden');
      }

      if (previewEl) {
        previewEl.innerHTML = `
          ${d.quota?.exceedsQuota ? `<div class="inline-notice is-warning" style="margin-bottom:8px;">Quota dépassé pour votre formule ${esc(d.quota.planName)} : ${d.validNewCount} nouveaux produits demandés pour ${d.quota.remainingProducts} ${d.quota.remainingProducts > 1 ? 'places disponibles' : 'place disponible'} (${d.quota.currentProducts}/${d.quota.maxProducts}).</div>` : ''}
          ${(d.warnings || []).map((w) => `<div class="inline-notice is-warning" style="margin-bottom:8px;">${esc(w)}</div>`).join('')}
          ${d.errors?.length ? `<div class="inline-notice is-warning" style="margin-bottom:8px;"><strong>${d.errors.length > 1 ? `${d.errors.length} lignes à corriger` : '1 ligne à corriger'} :</strong><br/>${d.errors.slice(0, 8).map((er) => esc(er.message)).join('<br/>')}</div>` : ''}
          <p style="margin:0 0 6px;">Format : <strong>${esc(String(d.format || '').toUpperCase())}</strong> • <strong>${d.validNewCount}</strong> ${d.validNewCount > 1 ? 'nouveaux produits prêts' : 'nouveau produit prêt'} • <strong>${d.duplicateCount}</strong> ${d.duplicateCount > 1 ? 'déjà présents, ignorés' : 'déjà présent, ignoré'}.</p>
          ${d.rows?.length > 0 ? `<div class="table-wrap" style="max-height:220px;overflow:auto;"><table><thead><tr><th>Ligne</th><th>Nom</th><th>Type</th><th>Catégorie</th><th>Prix</th>${canSeeCosts() ? '<th>Coût</th>' : ''}<th>Statut</th></tr></thead><tbody>${d.rows
            .slice(0, 40)
            .map(
              (r) => `<tr><td class="mono">#${r.lineNumber}</td><td><strong>${esc(r.name)}</strong></td><td><span class="status-pill status-neutral">${esc(fmtImportedProductTypeLabel(r.productType))}</span></td><td>${esc(r.category || '—')}</td><td class="mono">${esc(fmtMoney(r.sellingPrice, cur))}</td>${canSeeCosts() ? `<td class="mono">${esc(fmtMoney(r.costPrice, cur))}</td>` : ''}<td>${r.isDuplicate ? '<span class="status-pill status-neutral">Doublon</span>' : '<span class="status-pill status-open">Prêt</span>'}</td></tr>`
            )
            .join('')}</tbody></table></div>` : ''}
        `;
      }
      updateConfirmButtonState();
    } catch (err) {
      if (previewEl) {
        previewEl.innerHTML = `<div class="inline-notice is-warning">${esc(err.message)}</div>`;
      }
      updateConfirmButtonState();
    }
  });

  document.getElementById('btn-csv-confirm-import')?.addEventListener('click', async (e) => {
    if (!currentFilePayload) return;
    const btn = e.currentTarget;
    const allowSkip = Boolean(document.getElementById('csv-allow-skip-errors')?.checked);
    btn.disabled = true;
    btn.textContent = 'Importation en cours…';
    try {
      const res = await apiFetch('/api/catalog/import/commit', {
        method: 'POST',
        body: {
          ...currentFilePayload,
          allowSkipInvalidLines: allowSkip,
        },
        timeoutMs: 90000,
      });
      closeModal();
      await refreshAllData({ force: true });
      showToast(res.message || 'Importation terminée avec succès', 'success');
    } catch (err) {
      btn.textContent = 'Confirmer l’importation';
      updateConfirmButtonState();
      showToast(err.message, 'error');
    }
  });
}

function openStarterPacksModal() {
  const cur = CURRENCY();
  const existingNames = new Set(state.products.map((p) => String(p.name || '').trim().toLowerCase()));

  openModal(
    'Packs Catalogue de démarrage (exemples modifiables)',
    `<div class="form-stack">
      <p class="muted-text" style="margin:0;">Choisissez un pack métier pour pré-remplir rapidement votre carte en <strong>${esc(currencyLabel(cur))}</strong>. Tous les prix et libellés sont des exemples modifiables à tout moment ; les produits déjà présents ne seront pas dupliqués.</p>
      ${STARTER_CATALOG_PACKS.map(
        (pack) => `
        <div class="card" style="padding:12px;margin:0;border:1px solid var(--border);">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <div>
              <strong>${esc(pack.name)}</strong>
              <div class="muted-text" style="font-size:12px;">${esc(pack.subtitle)} (${pack.items.length} produits)</div>
            </div>
            <button type="button" class="btn btn-primary btn-sm" data-apply-starter-pack="${esc(pack.id)}">Ajouter ce pack</button>
          </div>
        </div>`
      ).join('')}
    </div>`
  );

  document.querySelectorAll('[data-apply-starter-pack]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pack = STARTER_CATALOG_PACKS.find((p) => p.id === btn.dataset.applyStarterPack);
      if (!pack) return;
      btn.disabled = true;
      btn.textContent = 'Ajout...';
      try {
        const batch = pack.items.map((it) => ({
          name: it.name,
          category: it.category,
          sellingPrice: cur === 'GNF' ? it.priceGnf : it.priceXof,
          costPrice: 0,
          unit: it.unit,
          inventoryTracking: 'none',
          isDuplicate: existingNames.has(it.name.toLowerCase()),
        }));
        const { createdCount, skippedCount, failures } = await importCatalogBatch(batch);
        closeModal();
        await refreshAllData();
        showToast(
          failures.length > 0
            ? `Pack appliqué : ${plural(createdCount, 'produit ajouté', 'produits ajoutés')}, ${plural(failures.length, 'erreur', 'erreurs')}`
            : `Pack « ${pack.name} » ajouté : ${plural(createdCount, 'produit', 'produits')}${skippedCount ? ` (${plural(skippedCount, 'déjà présent', 'déjà présents')})` : ''}`,
          failures.length > 0 ? 'warning' : 'success'
        );
      } catch (err) {
        btn.disabled = false;
        btn.textContent = 'Ajouter ce pack';
        showToast(err.message, 'error');
      }
    });
  });
}

// Lot B : formulaire « Nouveau produit » adapté au type (prix de vente, mode de suivi, unité proposée).
const PRODUCT_TYPE_DEFAULTS = {
  finished_good: { tracking: 'recipe_on_sale', unit: 'plat' },
  raw_material: { tracking: 'direct', unit: 'kg' },
  semi_finished: { tracking: 'recipe_on_sale', unit: 'L' },
  service: { tracking: 'none', unit: 'pièce' },
};
const TRACKING_HINTS = {
  recipe_on_sale: 'Le stock des ingrédients baisse à chaque vente : créez ensuite sa fiche recette.',
  direct: 'Le stock de ce produit augmente à la réception des achats et baisse à la vente.',
  none: 'Aucun stock suivi pour ce produit.',
};
function bindProductTypeForm() {
  const type = document.getElementById('prod-type');
  const tracking = document.getElementById('prod-tracking');
  const unit = document.getElementById('prod-unit');
  const sellField = document.getElementById('prod-sell-field');
  const hint = document.getElementById('prod-tracking-hint');
  if (!type || !tracking) return;
  let unitTouched = false;
  unit?.addEventListener('change', (e) => { if (e.isTrusted) unitTouched = true; });
  const sync = (fromType) => {
    const t = type.value;
    const def = PRODUCT_TYPE_DEFAULTS[t] || PRODUCT_TYPE_DEFAULTS.finished_good;
    const stock = isStockItem({ product_type: t });
    if (sellField) sellField.hidden = stock;
    // Une matière première n'est jamais « par recette » ; un service n'a pas de stock.
    [...tracking.options].forEach((o) => {
      o.disabled = (t === 'raw_material' && o.value === 'recipe_on_sale') || (t === 'service' && o.value !== 'none');
    });
    if (fromType) {
      tracking.value = def.tracking;
      if (unit && !unitTouched) unit.value = def.unit;
    }
    if (tracking.selectedOptions[0]?.disabled) tracking.value = def.tracking;
    // Produit à vendre suivi en direct = revendu en l'état (boisson) : unité « bouteille » proposée.
    if (!fromType && unit && !unitTouched && t === 'finished_good') unit.value = tracking.value === 'direct' ? 'bouteille' : 'plat';
    if (hint) hint.textContent = TRACKING_HINTS[tracking.value] || '';
  };
  type.addEventListener('change', () => sync(true));
  tracking.addEventListener('change', () => sync(false));
  sync(false);
}

function bindCatalog() {
  document.querySelectorAll('[data-cat-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.subtabs.catalog = btn.dataset.catTab;
      renderRoute();
    });
  });

  // Lot B : filtre « À vendre / Matières premières / Tout » et recherche (sans accents ni majuscules).
  document.querySelectorAll('[data-cat-kind]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.catalogKind = btn.dataset.catKind;
      renderRoute();
    });
  });
  document.getElementById('catalog-search')?.addEventListener('input', (e) => {
    const q = normalizeSearch(e.target.value);
    let visible = 0;
    document.querySelectorAll('#catalog-products-table tbody tr[data-search]').forEach((tr) => {
      const ok = !q || tr.dataset.search.includes(q);
      tr.hidden = !ok;
      if (ok) visible += 1;
    });
    const none = document.getElementById('catalog-search-empty');
    if (none) none.hidden = !(q && visible === 0);
  });
  bindProductTypeForm();

  document.getElementById('btn-catalog-csv-import')?.addEventListener('click', openCsvImportModal);
  document.getElementById('btn-catalog-starter-packs')?.addEventListener('click', openStarterPacksModal);
  document.getElementById('btn-empty-focus-prod')?.addEventListener('click', () => {
    document.getElementById('prod-name')?.focus();
  });

  document.getElementById('category-create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/catalog/categories', {
        method: 'POST',
        body: {
          name: document.getElementById('cat-name').value,
          description: document.getElementById('cat-desc').value || undefined,
          color: pickedCategoryColor('cat-color'),
        },
      });
      showToast('Catégorie créée', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const prodPhotoInp = document.getElementById('prod-photo-file');
  prodPhotoInp?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      state.prodDraftImageUrl = await compressProductImageFile(file);
      setProductPhotoPreview('prod-photo-preview-wrap', 'prod-photo-file', 'btn-prod-photo-clear', state.prodDraftImageUrl);
      showToast('Photo prête à être enregistrée', 'info');
    } catch (err) {
      e.target.value = '';
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-prod-photo-clear')?.addEventListener('click', () => {
    state.prodDraftImageUrl = null;
    if (prodPhotoInp) prodPhotoInp.value = '';
    setProductPhotoPreview('prod-photo-preview-wrap', 'prod-photo-file', 'btn-prod-photo-clear', null);
  });

  document.getElementById('btn-catalog-archived')?.addEventListener('click', () => openArchivedProductsModal());

  const prodForm = document.getElementById('product-create-form');
  prodForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await withFormSubmit(prodForm, async () => {
      const catId = document.getElementById('prod-cat').value;
      const createBody = {
          categoryId: catId || undefined,
          name: document.getElementById('prod-name').value.trim(),
          productType: document.getElementById('prod-type').value,
          inventoryTracking: document.getElementById('prod-tracking').value,
          // Matière première / préparation : jamais vendue, aucun prix de vente.
          sellingPrice: isStockItem({ product_type: document.getElementById('prod-type').value })
            ? 0
            : parseFloat(document.getElementById('prod-sell').value || '0'),
          costPrice: canSeeCosts() ? parseFloat(document.getElementById('prod-cost')?.value || '0') : 0,
          unit: document.getElementById('prod-unit').value || DEFAULT_UNIT,
          minStockAlert: parseFloat(document.getElementById('prod-alert').value || '0'),
          description: document.getElementById('prod-desc')?.value?.trim() || null,
          imageUrl: state.prodDraftImageUrl || null,
      };
      let res;
      try {
        res = await apiFetch('/api/catalog/products', { method: 'POST', body: createBody });
      } catch (err) {
        // Lot C : un produit archivé porte ce nom → proposer de le restaurer plutôt qu'un doublon.
        if (err?.code === 'ARCHIVED_PRODUCT_EXISTS' && err.details?.id) {
          openArchivedTwinModal(err.details, createBody);
          return;
        }
        throw err;
      }
      state.prodDraftImageUrl = null;
      if (res?.data) state.products = [...state.products, res.data];
      // Le nouveau produit reste visible : la liste passe sur son onglet (À vendre / Matières premières).
      if (state.catalogKind !== 'all') state.catalogKind = isStockItem(res?.data || { product_type: document.getElementById('prod-type')?.value }) ? 'stock' : 'sale';
      showToast('Produit ajouté au catalogue', 'success');
      await refreshAllData({ force: true });
    });
  });

  // Lot D (D4) : « Indisponible » / « Remettre en vente » (jamais de retour automatique).
  document.querySelector('[data-catalog-unavailable]')?.addEventListener('click', () => {
    state.catalogUnavailableOnly = !state.catalogUnavailableOnly;
    if (state.catalogUnavailableOnly && state.catalogKind === 'stock') state.catalogKind = 'sale';
    renderRoute();
  });
  document.querySelectorAll('[data-avail-qty]').forEach((btn) => {
    btn.addEventListener('click', () => openAvailableQuantityModal(btn.dataset.availQty));
  });
  document.querySelectorAll('[data-avail-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const res = await apiFetch(`/api/catalog/products/${btn.dataset.availToggle}/availability`, {
          method: 'PUT',
          body: { unavailable: btn.dataset.availNext === '1' },
        });
        showToast(res?.message || 'Disponibilité enregistrée', 'success');
        await refreshAllData({ force: true });
      } catch (err) {
        btn.disabled = false;
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-edit-product]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const prod = state.products.find((p) => p.id === btn.dataset.editProduct);
      if (!prod) return;
      const cur = CURRENCY();
      let pendingImageUrl = prod.image_url || null;
      let imageDirty = false;

      openModal(
        `Modifier ${prod.name}`,
        `
          <form id="product-edit-form" class="form-stack">
            <div class="field-row">
              <div class="field">
                <label for="pe-name">Nom du produit</label>
                <input id="pe-name" data-field="name" required value="${esc(prod.name)}" />
              </div>
              <div class="field">
                <label for="pe-cat">Catégorie</label>
                <select id="pe-cat" data-field="categoryId">
                  <option value="">Sans catégorie</option>
                  ${state.categories.map((c) => `<option value="${esc(c.id)}" ${prod.category_id === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
                </select>
              </div>
            </div>
            <div class="field-row">
              ${isStockItem(prod) ? `<div class="field">
                <label>Prix de vente</label>
                <p class="muted-text" style="margin:8px 0;">— (non vendu : ${esc(productTypeLabel(prod.product_type).toLowerCase())})</p>
                <input id="pe-sell" type="hidden" value="${Number(prod.selling_price || 0)}" />
              </div>` : `<div class="field">
                <label for="pe-sell">Prix de vente (${esc(currencyLabel(cur))})</label>
                <input id="pe-sell" data-field="sellingPrice" type="number" step="0.01" min="0" value="${Number(prod.selling_price || 0)}" required />
              </div>`}
              ${canSeeCosts() && prod.cost_price !== null && prod.cost_price !== undefined ? `<div class="field">
                <label>PMP (coût moyen)</label>
                <p class="mono" id="pe-cost-value" style="margin:8px 0 4px;"><strong>${esc(fmtCost(prod.cost_price, cur))}</strong></p>
                <p class="muted-text" style="margin:0;font-size:12px;">Calculé à chaque réception d’achat.</p>
                ${state.role?.isOwner === true ? '<button type="button" class="btn btn-outline btn-sm" id="pe-cost-correct" style="margin-top:6px;">Corriger le PMP</button>' : ''}
              </div>` : ''}
            </div>
            <div class="field-row">
              <div class="field">
                <label for="pe-unit">Unité</label>
                <select id="pe-unit" data-field="unit" required>${unitOptionsHtml(prod.unit, esc)}</select>
              </div>
              <div class="field">
                <label for="pe-alert">Seuil d'alerte stock</label>
                <input id="pe-alert" data-field="minStockAlert" type="number" step="0.01" min="0" value="${Number(prod.min_stock_alert || 0)}" required />
              </div>
            </div>
            <div class="field">
              <label for="pe-desc">Description</label>
              <input id="pe-desc" data-field="description" value="${esc(prod.description || '')}" placeholder="Description visible sur le menu QR" />
            </div>
            <div class="field">
              <span class="field-label-text">Photo du produit</span>
              ${productPhotoPickerHtml({ inputId: 'pe-photo-file', previewId: 'pe-photo-preview', clearId: 'btn-pe-photo-del', clearLabel: 'Retirer la photo', url: pendingImageUrl })}
            </div>
            <div style="display:flex;gap:8px;justify-content:flex-end;">
              <button type="button" id="btn-pe-cancel" class="btn btn-outline">Annuler</button>
              <button type="submit" class="btn btn-primary">Enregistrer</button>
            </div>
          </form>
        `
      );
      document.getElementById('btn-pe-cancel')?.addEventListener('click', closeModal);
      const peFile = document.getElementById('pe-photo-file');
      const peDel = document.getElementById('btn-pe-photo-del');
      peFile?.addEventListener('change', async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        try {
          pendingImageUrl = await compressProductImageFile(f);
          imageDirty = true;
          setProductPhotoPreview('pe-photo-preview', 'pe-photo-file', 'btn-pe-photo-del', pendingImageUrl);
        } catch (err) {
          e.target.value = '';
          showToast(err.message, 'error');
        }
      });
      peDel?.addEventListener('click', () => {
        pendingImageUrl = null;
        imageDirty = true;
        if (peFile) peFile.value = '';
        setProductPhotoPreview('pe-photo-preview', 'pe-photo-file', 'btn-pe-photo-del', null, 'Retirée à l’enregistrement');
      });

      const editForm = document.getElementById('product-edit-form');
      // Lot C : correction manuelle du PMP, propriétaire seul, motif obligatoire (écrite dans l'Historique).
      document.getElementById('pe-cost-correct')?.addEventListener('click', () => {
        openModal(
          `Corriger le PMP : ${prod.name}`,
          `<form id="pmp-correct-form" class="form-stack">
            <p class="muted-text" style="margin:0;">PMP actuel : <strong class="mono">${esc(fmtCost(prod.cost_price, cur))}</strong>. Il change ensuite à chaque réception d’achat.</p>
            <div class="field">
              <label for="pmp-new">Nouveau PMP (${esc(currencyLabel(cur))})</label>
              <input id="pmp-new" data-field="costPrice" type="number" step="1" min="0" required value="${Number(prod.cost_price || 0)}" />
            </div>
            <div class="field">
              <label for="pmp-reason">Motif (obligatoire)</label>
              <input id="pmp-reason" data-field="reason" required minlength="4" maxlength="300" placeholder="Ex. : erreur de saisie à la réception" />
            </div>
            <p class="muted-text" style="margin:0;font-size:12px;">L’ancien et le nouveau PMP sont écrits dans l’Historique.</p>
            <button type="submit" class="btn btn-primary">Corriger le PMP</button>
          </form>`
        );
        const pmpForm = document.getElementById('pmp-correct-form');
        pmpForm?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          await withFormSubmit(pmpForm, async () => {
            await apiFetch(`/api/catalog/products/${prod.id}/cost-correction`, {
              method: 'POST',
              body: { costPrice: parseFloat(document.getElementById('pmp-new').value), reason: document.getElementById('pmp-reason').value.trim() },
            });
            closeModal();
            showToast('PMP corrigé et noté dans l’Historique.', 'success');
            await refreshAllData({ force: true });
          });
        });
      });

      editForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        await withFormSubmit(editForm, async () => {
          const catVal = document.getElementById('pe-cat').value;
          await apiFetch(`/api/catalog/products/${prod.id}`, {
            method: 'PUT',
            body: {
              categoryId: catVal || null,
              name: document.getElementById('pe-name').value.trim(),
              sellingPrice: parseFloat(document.getElementById('pe-sell').value || '0'),
              unit: document.getElementById('pe-unit').value.trim() || DEFAULT_UNIT,
              minStockAlert: parseFloat(document.getElementById('pe-alert').value || '0'),
              description: document.getElementById('pe-desc')?.value?.trim() || null,
              ...(imageDirty ? { imageUrl: pendingImageUrl } : {}),
            },
          });
          closeModal();
          showToast('Produit mis à jour avec succès', 'success');
          await refreshAllData({ force: true });
        });
      });
    });
  });

  // Lot D (D4) : monter / descendre une catégorie ; tout l'ordre est enregistré d'un coup.
  document.querySelectorAll('[data-cat-move]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ids = state.categories.map((c) => c.id);
      const from = ids.indexOf(btn.dataset.catMove);
      const to = from + Number(btn.dataset.catDir);
      if (from < 0 || to < 0 || to >= ids.length) return;
      [ids[from], ids[to]] = [ids[to], ids[from]];
      document.querySelectorAll('[data-cat-move]').forEach((b) => { b.disabled = true; });
      try {
        await apiFetch('/api/catalog/categories/order', { method: 'PUT', body: { ids } });
        showToast('Ordre des catégories enregistré', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
      await refreshAllData({ force: true });
    });
  });

  document.querySelectorAll('[data-edit-category]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cat = state.categories.find((c) => c.id === btn.dataset.editCategory);
      if (!cat) return;
      openModal(
        `Modifier la catégorie • ${cat.name}`,
        `<form id="cat-edit-form" class="form-stack">
          <div class="field"><label>Nom</label><input id="ce-name" data-field="name" required value="${esc(cat.name)}" /></div>
          <div class="field"><label>Description</label><input id="ce-desc" data-field="description" value="${esc(cat.description || '')}" placeholder="Optionnel" /></div>
          ${categoryColorPickerHtml('ce-color', cat.color || '')}
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" id="btn-ce-cancel" class="btn btn-outline">Annuler</button>
            <button type="submit" class="btn btn-primary">Enregistrer</button>
          </div>
        </form>`
      );
      document.getElementById('btn-ce-cancel')?.addEventListener('click', closeModal);
      const form = document.getElementById('cat-edit-form');
      form?.addEventListener('submit', async (e) => {
        e.preventDefault();
        await withFormSubmit(form, async () => {
          await apiFetch(`/api/catalog/categories/${cat.id}`, {
            method: 'PUT',
            body: {
              name: document.getElementById('ce-name').value.trim(),
              description: document.getElementById('ce-desc').value.trim() || null,
              color: pickedCategoryColor('ce-color'),
            },
          });
          closeModal();
          showToast('Catégorie mise à jour', 'success');
          await refreshAllData({ force: true });
        });
      });
    });
  });

  document.querySelectorAll('[data-delete-category]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const catId = btn.dataset.deleteCategory;
      const catName = btn.dataset.catName || 'cette catégorie';
      confirmActionModal({
        title: `Supprimer la catégorie ${catName} ?`,
        message: 'La suppression n’est autorisée que si aucun produit n’est rattaché à cette catégorie.',
        confirmLabel: 'Supprimer',
        variant: 'danger',
        onConfirm: async () => {
          const res = await apiFetch(`/api/catalog/categories/${catId}`, { method: 'DELETE' });
          showToast(res.message || 'Catégorie supprimée', 'success');
          await refreshAllData({ force: true });
        },
      });
    });
  });

  document.querySelectorAll('[data-print-recipe]').forEach((btn) => {
    btn.addEventListener('click', () => printRecipe(btn.dataset.printRecipe));
  });

  document.querySelectorAll('[data-edit-recipe]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rec = state.recipes.find((r) => r.id === btn.dataset.editRecipe);
      if (!rec) return;
      // Lot D (D4) : lignes écrites en texte ; un ingrédient archivé reste affiché « à remplacer ».
      const editIngRowHtml = (ing) => {
        const inList = state.products.find((p) => p.id === ing.ingredientId);
        const archived = !inList || inList.is_active === false;
        return recipeIngRowHtml({
          ingredientId: ing.ingredientId,
          name: inList?.name || ing.ingredientName || 'Ingrédient',
          qty: ing.quantityRequired,
          unit: inList?.unit || ing.unit || '',
          archived,
        });
      };
      openModal(
        `Modifier la recette • ${rec.recipe_name}`,
        `<form id="recipe-edit-form" class="form-stack">
          <div class="field-row">
            <div class="field"><label>Nom de la fiche</label><input id="re-name" data-field="name" required value="${esc(rec.recipe_name)}" /></div>
            <div class="field"><label>Quantité produite</label><input id="re-output" data-field="outputQuantity" type="number" step="0.001" min="0.001" required value="${Number(rec.output_quantity || 1)}" /></div>
          </div>
          <div class="field"><label for="re-inst">Étapes de préparation</label><textarea id="re-inst" data-field="instructions" rows="5" placeholder="Une étape par ligne">${esc(rec.instructions || '')}</textarea></div>
          <div class="field">
            <label>Ingrédients</label>
            <div id="re-ing-rows" class="form-stack">
              ${(rec.ingredients || []).map((ing) => editIngRowHtml(ing)).join('')}
            </div>
            <button id="btn-re-add-ing" type="button" class="btn btn-outline btn-sm" style="align-self:flex-start;margin-top:6px;">+ Ajouter un ingrédient</button>
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" id="btn-re-cancel" class="btn btn-outline">Annuler</button>
            <button type="submit" class="btn btn-primary">Enregistrer</button>
          </div>
        </form>`
      );
      document.getElementById('btn-re-cancel')?.addEventListener('click', closeModal);
      const rowsWrap = document.getElementById('re-ing-rows');
      const editDishId = () => rec.finished_product_id;
      rowsWrap?.querySelectorAll('[data-ing-row]').forEach((row) => bindRecipeIngRow(row, editDishId));
      document.getElementById('btn-re-add-ing')?.addEventListener('click', () => {
        appendRecipeIngRow(rowsWrap, editDishId)?.querySelector('.ing-name')?.focus();
      });
      const form = document.getElementById('recipe-edit-form');
      form?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const ingredients = collectRecipeIngRows(rowsWrap);
        if (!ingredients) return;
        await withFormSubmit(form, async () => {
          let saved;
          try {
            saved = await apiFetch(`/api/catalog/recipes/${rec.id}`, {
              method: 'PUT',
              body: {
                name: document.getElementById('re-name').value.trim(),
                outputQuantity: parseFloat(document.getElementById('re-output').value || '1'),
                instructions: document.getElementById('re-inst').value.trim() || null,
                isActive: true,
                ingredients,
              },
            });
          } catch (err) {
            if (showServerIngredientSuggestion(rowsWrap, err, editDishId)) return;
            throw err;
          }
          const savedLines = saved?.data?.ingredients || ingredients;
          const created = saved?.createdIngredients || [];
          if (created.length) {
            for (const p of created) {
              if (!state.products.some((x) => x.id === p.id)) {
                state.products.push({ id: p.id, name: p.name, unit: p.unit, product_type: 'raw_material', inventory_tracking: 'direct', is_active: true, current_stock: 0, cost_price: canSeeCosts() ? 0 : null });
              }
            }
          }
          // La fiche affichée reprend tout de suite ce que le serveur a enregistré (étapes, nom, portions,
          // ingrédients), sans attendre le rechargement : s'il est lent ou échoue, rien ne reste périmé.
          applySavedRecipe(rec, saved?.data, savedLines);
          closeModal();
          renderRoute();
          showToast(`Fiche recette mise à jour.${createdIngredientsNote(saved)}`, 'success');
          await refreshAllData({ force: true });
        });
      });
    });
  });

  document.querySelectorAll('[data-delete-recipe]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const recId = btn.dataset.deleteRecipe;
      const recName = btn.dataset.recName || 'cette recette';
      confirmActionModal({
        title: `Supprimer ou archiver ${recName} ?`,
        message: 'Si le produit fini possède déjà des ventes historiques, la recette sera désactivée en préservant l’historique.',
        confirmLabel: 'Confirmer',
        variant: 'danger',
        onConfirm: async () => {
          const res = await apiFetch(`/api/catalog/recipes/${recId}`, { method: 'DELETE' });
          showToast(res.message || 'Fiche recette mise à jour', 'success');
          await refreshAllData({ force: true });
        },
      });
    });
  });

  document.querySelectorAll('[data-delete-product]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const prodId = btn.dataset.deleteProduct;
      const prodName = btn.dataset.productName || 'ce produit';
      // Ingrédient d'une recette active : refus avant même de demander (le serveur refuse aussi).
      const dishes = [...new Set((state.recipes || [])
        .filter((r) => r.is_active !== false && r.finished_product_id !== prodId && (r.ingredients || []).some((i) => i.ingredientId === prodId))
        .map((r) => r.product_name || r.recipe_name))];
      if (dishes.length) {
        showToast(`Cet ingrédient est utilisé dans : ${dishes.join(', ')}. Remplacez-le dans la recette avant de le supprimer.`, 'warning');
        return;
      }
      confirmActionModal({
        title: `Supprimer ${prodName}`,
        message: `Voulez-vous supprimer « ${prodName} » du catalogue actif ? Si ce produit possède déjà un historique de ventes ou de stocks, il sera archivé sans perte d'historique et libérera une place dans votre quota.`,
        confirmLabel: 'Supprimer du catalogue',
        variant: 'danger',
        onConfirm: async () => {
          const res = await apiFetch(`/api/catalog/products/${prodId}`, { method: 'DELETE' });
          showToast(res.message || 'Produit retiré du catalogue actif', 'success');
          await refreshAllData({ force: true });
        },
      });
    });
  });

  if (document.getElementById('recipe-ing-rows')) {
    addRecipeIngredientRow();
    document.getElementById('btn-add-ing-row')?.addEventListener('click', addRecipeIngredientRow);
    // Plat choisi : une ligne qui le désignait comme ingrédient est vidée (un plat n'est pas son propre ingrédient).
    document.getElementById('rec-finished')?.addEventListener('change', (e) => {
      const dishId = e.target.value;
      document.querySelectorAll('#recipe-ing-rows [data-ing-row]').forEach((row) => {
        if (row.dataset.ingredientId === dishId) {
          delete row.dataset.ingredientId;
          row.querySelector('.ing-name').value = '';
        }
        refreshIngRowState(row, dishId);
      });
    });
    document.getElementById('recipe-create-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const rowsWrap = document.getElementById('recipe-ing-rows');
      const ingredients = collectRecipeIngRows(rowsWrap);
      if (!ingredients) return;
      try {
        if (ingredients.some((i) => i.ingredientId === document.getElementById('rec-finished').value)) {
          showToast('Un plat ne peut pas être son propre ingrédient.', 'error');
          return;
        }
        const res = await apiFetch('/api/catalog/recipes', {
          method: 'POST',
          body: {
            finishedProductId: document.getElementById('rec-finished').value,
            name: document.getElementById('rec-name').value,
            outputQuantity: parseFloat(document.getElementById('rec-output').value || '1'),
            instructions: document.getElementById('rec-steps')?.value.trim() || undefined,
            ingredients,
          },
        });
        showToast(`Recette enregistrée.${createdIngredientsNote(res)}`, 'success');
        await refreshAllData({ force: true });
      } catch (err) {
        if (showServerIngredientSuggestion(rowsWrap, err, () => document.getElementById('rec-finished')?.value || '')) return;
        if (!err?.shownInline) showToast(err.message, 'error');
      }
    });
  }
}

// ---------------- 4. STOCKS & INVENTAIRE ----------------
/**
 * Étape 3B : état vide illustré (style de la vitrine) ; le bouton d’action n’apparaît qu’avec le droit
 * correspondant (sinon texte seul), et reste soumis au verrouillage « lecture seule » comme tout bouton.
 */
function emptyHtml(kind, title, subtitle, action) {
  const allowed = action && (!action.perm || can(action.perm)) && canAccessRoute(action.jump);
  return renderIllustratedEmptyState({
    kind,
    title,
    subtitle,
    compact: true,
    ...(allowed ? { ctaJump: action.jump, ctaLabel: action.label } : {}),
  });
}

/** Étape 3B : jauge de stock (quantité / 2 × seuil) ; elle se remplit après une réception d’achat. */
function stockGaugeHtml(lv) {
  const min = Number(lv.min_stock_alert);
  if (!(min > 0)) return '';
  const qty = Math.max(0, Number(lv.current_quantity) || 0);
  const pct = Math.min(100, Math.round((qty / (min * 2)) * 100));
  const tone = qty <= 0 ? 'is-out' : lv.is_low_stock ? 'is-low' : 'is-ok';
  return `<span class="stock-gauge" aria-hidden="true"><i class="${tone} ${take(`stock-fill:${lv.product_id}`, 'm-fill')}" style="width:${pct}%"></i></span>`;
}

/** Lot B : stocks regroupés par nature (matières premières, préparations, produits revendus en l'état). */
function stockGroups(levels) {
  const groups = [
    { label: 'Matières premières', test: (lv) => lv.product_type === 'raw_material' },
    { label: 'Préparations intermédiaires', test: (lv) => lv.product_type === 'semi_finished' },
    { label: 'Produits revendus en l’état (boissons…)', test: () => true },
  ];
  const used = new Set();
  return groups
    .map((g) => {
      const rows = levels.filter((lv) => !used.has(lv) && g.test(lv));
      rows.forEach((lv) => used.add(lv));
      return { label: g.label, rows };
    })
    .filter((g) => g.rows.length);
}

function renderInventory() {
  const cur = CURRENCY();
  const filtered = state.levels.filter((lv) => {
    const matchSearch =
      !state.invFilter.search ||
      lv.product_name.toLowerCase().includes(state.invFilter.search.toLowerCase());
    const matchLow = !state.invFilter.lowStockOnly || lv.is_low_stock;
    return matchSearch && matchLow;
  });

  return `
    <div class="kpi-grid">
      <div class="card kpi-card">
        <div class="kpi-label">Articles suivis</div>
        <div class="kpi-value">${state.invSummary?.tracked_products_count || 0}</div>
      </div>
      ${canSeeCosts() ? `<div class="card kpi-card">
        <div class="kpi-label">Valorisation totale</div>
        <div class="kpi-value">${esc(fmtCost(state.invSummary ? state.invSummary.total_inventory_valuation : 0, cur))}</div>
      </div>` : ''}
      <div class="card kpi-card">
        <div class="kpi-label">Stocks bas</div>
        <div class="kpi-value">${state.invSummary?.low_stock_count || 0}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Ruptures</div>
        <div class="kpi-value">${state.invSummary?.out_of_stock_count || 0}</div>
      </div>
    </div>

    <div class="two-col wide-tables-layout">
      <div class="card">
        <div class="section-head"><h3>Ajustement manuel de stock</h3></div>
        <form id="inv-adjust-form" class="form-stack">
          <div class="field">
            <label>Produit concerné</label>
            <select id="adj-product" data-field="productId" required>
              <option value="">Sélectionner un produit...</option>
              ${state.products
      .filter((p) => p.inventory_tracking === 'direct')
      .map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (actuel : ${esc(fmtQty(p.current_stock))} ${esc(unitFor(p.current_stock, p.unit))})</option>`)
      .join('')}
            </select>
          </div>
          <div class="field-row">
            <div class="field">
              <label>Type de mouvement</label>
              <select id="adj-type" data-field="movementType">
                <option value="production_in">Entrée production (+)</option>
                <option value="adjustment">Inventaire : quantité comptée</option>
                <option value="loss">Perte / Casse (-)</option>
              </select>
            </div>
            <div class="field">
              <label for="adj-qty" id="adj-qty-label">Quantité</label>
              <input id="adj-qty" data-field="quantityDelta quantity" type="number" step="0.001" required data-nonzero placeholder="Ex : 10" />
            </div>
          </div>
          <p id="adj-count-info" class="muted-text" style="margin:0;font-size:13px;" hidden></p>
          <div class="field">
            <label>Justification obligatoire</label>
            <input id="adj-notes" data-field="notes reason" required minlength="2" placeholder="Ex: Cuisson matin ou perte service" />
          </div>
          <button type="submit" class="btn btn-primary">Enregistrer le mouvement</button>
        </form>
      </div>

      <div class="card">
        <div class="section-head"><h3>Derniers mouvements de stock</h3></div>
        <div class="table-wrap">
          <table class="responsive-table">
            <thead><tr><th>Date &amp; Heure</th><th>Article</th><th>Auteur</th><th>Type</th><th>Quantité</th><th>Justification</th><th>Réf. opération</th></tr></thead>
            <tbody>
              ${state.movements.length === 0
      ? `<tr><td colspan="7">${renderIllustratedEmptyState({
          kind: 'inventory',
          title: 'Aucun mouvement de stock enregistré',
          subtitle: 'Les réceptions d’achats, ventes suivies et ajustements apparaîtront automatiquement ici.',
          compact: true,
        })}</td></tr>`
      : state.movements
        .slice(0, 25)
        .map(
          (m) => `<tr>
                          <td data-label="Date" class="mono" style="font-size:11px;">${esc(fmtDate(m.created_at))}</td>
                          <td data-label="Article"><strong>${esc(m.product_name)}</strong></td>
                          <td data-label="Auteur">${esc(m.author_name || 'Système')}</td>
                          <td data-label="Type"><span class="status-pill status-info">${esc(fmtMovementTypeLabel(m.movement_type))}</span></td>
                          <td data-label="Quantité" class="mono" style="color:${parseFloat(m.quantity_delta) >= 0 ? '#059669' : '#dc2626'};font-weight:600;">${parseFloat(m.quantity_delta) > 0 ? '+' : ''}${esc(fmtQty(m.quantity_delta))} ${esc(unitFor(m.quantity_delta, m.unit))}</td>
                          <td data-label="Justification" class="muted-text">${esc(m.notes || '—')}</td>
                          <td data-label="Réf." class="mono" style="font-size:11px;">${esc(m.source_reference || fmtSourceTypeLabel(m.source_type))}</td>
                        </tr>`
        )
        .join('')
    }
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="section-head">
        <h3>État détaillé des stocks</h3>
        <div class="toolbar">
          <input id="inv-search" class="input-inline" type="search" placeholder="Filtrer..." value="${esc(state.invFilter.search)}" style="max-width:220px;" />
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;min-height:44px;cursor:pointer;">
            <input id="inv-low-only" type="checkbox" ${state.invFilter.lowStockOnly ? 'checked' : ''} style="width:18px;height:18px;" />
            Alertes uniquement
          </label>
        </div>
      </div>
      <div class="table-wrap">
        <table class="responsive-table">
          <thead><tr><th>Produit</th><th>Type</th><th>Quantité</th><th>Seuil alerte</th>${canSeeCosts() ? '<th>PMP</th><th>Valorisation</th>' : ''}<th>Statut</th></tr></thead>
          <tbody>
            ${filtered.length === 0
      ? `<tr><td colspan="${canSeeCosts() ? 7 : 5}">${state.products.some((p) => p.is_active !== false)
          ? emptyHtml('inventory', 'Aucun stock suivi pour l’instant', 'Réceptionnez un achat ou faites un ajustement pour démarrer le suivi.', { jump: 'purchases', label: 'Réceptionner un achat', perm: 'purchases:write' })
          : emptyHtml('inventory', 'Aucun niveau de stock enregistré', 'Les produits suivis en stock apparaîtront ici avec leur seuil d’alerte.', { jump: 'catalog', label: 'Créer mon premier produit', perm: 'catalog:write' })}</td></tr>`
      : stockGroups(filtered)
        .map(({ label, rows }) => `<tr class="stock-group-row"><th colspan="${canSeeCosts() ? 7 : 5}" scope="colgroup">${esc(label)} (${rows.length})</th></tr>${rows
        .map(
          (lv) => `<tr>
                        <td data-label="Produit"><strong>${esc(lv.product_name)}</strong>${lv.has_stock_record === false ? '<div class="muted-text" style="font-size:11px;">Aucun mouvement pour l’instant</div>' : ''}</td>
                        <td data-label="Type"><span class="status-pill status-neutral">${esc(productTypeLabel(lv.product_type))}</span></td>
                        <td data-label="Quantité" class="mono">${esc(fmtQty(lv.current_quantity))} ${esc(unitFor(lv.current_quantity, lv.unit))}${stockGaugeHtml(lv)}</td>
                        <td data-label="Seuil" class="mono">${esc(fmtQty(lv.min_stock_alert))}</td>
                        ${canSeeCosts() ? `<td data-label="PMP" class="mono">${esc(fmtCost(lv.pmp, cur))}</td>
                        <td data-label="Valorisation" class="mono">${esc(fmtCost(lv.stock_valuation, cur))}</td>` : ''}
                        <td data-label="Statut">${lv.has_stock_record === false
              ? `<span class="status-pill status-critical ${onEnter('m-pulse')}">Rupture</span><div class="muted-text" style="font-size:11px;margin-top:3px;">Pas encore de stock</div>`
              : Number(lv.current_quantity) <= 0 && lv.is_low_stock
              ? `<span class="status-pill status-critical ${onEnter('m-pulse')}">Rupture</span>`
              : lv.is_low_stock
                ? '<span class="status-pill status-critical">Alerte</span>'
                : '<span class="status-pill status-open">OK</span>'
            }</td>
                      </tr>`
        )
        .join('')}`)
        .join('')
    }
          </tbody>
        </table>
      </div>
    </div>
    ${stockRuleCardHtml()}
  `;
}

/** Lot C : réglage du propriétaire seul. Par défaut, la vente est bloquée si le stock manque. */
function stockRuleCardHtml() {
  if (state.role?.isOwner !== true) return '';
  const allow = state.company?.allow_negative_stock === true;
  return `
    <div class="card" id="stock-rule-card">
      <div class="section-head"><h3>Si le stock manque au moment d’encaisser</h3></div>
      <form id="stock-rule-form" class="form-stack">
        <label class="choice-line"><input type="radio" name="stock-rule" value="block" ${allow ? '' : 'checked'} />
          <span><strong>Bloquer la vente</strong> (conseillé) : la caisse refuse le plat et indique le stock restant.</span></label>
        <label class="choice-line"><input type="radio" name="stock-rule" value="allow" ${allow ? 'checked' : ''} />
          <span><strong>Autoriser la vente</strong> : le stock passe en négatif, à régulariser par un achat ou un ajustement.</span></label>
        <p class="muted-text" style="margin:0;font-size:12.5px;">Réglage réservé au propriétaire. Chaque changement est écrit dans l’Historique.</p>
        <button type="submit" class="btn btn-primary">Enregistrer</button>
      </form>
    </div>`;
}

function bindInventory() {
  const ruleForm = document.getElementById('stock-rule-form');
  ruleForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const allow = ruleForm.querySelector('input[name="stock-rule"]:checked')?.value === 'allow';
    await withFormSubmit(ruleForm, async () => {
      await apiFetch('/api/inventory/stock-rule', { method: 'PUT', body: { allowNegativeStock: allow } });
      if (state.company) state.company.allow_negative_stock = allow;
      showToast(allow ? 'La vente est autorisée même si le stock manque.' : 'La vente est bloquée si le stock manque.', 'success');
      renderRoute();
    });
  });

  document.getElementById('inv-search')?.addEventListener('input', (e) => {
    state.invFilter.search = e.target.value;
    renderRoute();
    const el = document.getElementById('inv-search');
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  });

  document.getElementById('inv-low-only')?.addEventListener('change', (e) => {
    state.invFilter.lowStockOnly = e.target.checked;
    renderRoute();
  });

  // Lot D (D2) : inventaire par « Quantité comptée » ; l'écart est affiché pendant la saisie et
  // recalculé par le serveur au moment de l'enregistrement.
  const adjType = document.getElementById('adj-type');
  const adjQty = document.getElementById('adj-qty');
  const adjProduct = document.getElementById('adj-product');
  const stockOf = (productId) => {
    const lv = (state.levels || []).find((l) => l.product_id === productId);
    const p = state.products.find((x) => x.id === productId);
    return { qty: Number(lv ? lv.current_quantity : p?.current_stock || 0), unit: unitLabel(lv?.unit || p?.unit || '') };
  };
  const syncAdjForm = () => {
    if (!adjType || !adjQty) return;
    const counting = adjType.value === 'adjustment';
    const label = document.getElementById('adj-qty-label');
    const info = document.getElementById('adj-count-info');
    if (label) label.textContent = counting ? 'Quantité comptée' : adjType.value === 'loss' ? 'Quantité perdue' : 'Quantité';
    adjQty.dataset.field = counting ? 'countedQuantity' : 'quantityDelta quantity';
    adjQty.min = counting ? '0' : '';
    if (counting) adjQty.removeAttribute('data-nonzero');
    else adjQty.setAttribute('data-nonzero', '');
    adjQty.placeholder = counting ? 'Ce que vous avez compté' : 'Ex : 10';
    if (!info) return;
    if (!counting || !adjProduct?.value) {
      info.hidden = true;
      return;
    }
    const { qty, unit } = stockOf(adjProduct.value);
    const typed = adjQty.value === '' ? null : parseFloat(adjQty.value);
    let diff = '';
    if (typed !== null && Number.isFinite(typed)) {
      const d = Math.round((typed - qty) * 1000) / 1000;
      diff = d === 0
        ? ' · Écart : aucun'
        : ` · Écart : <strong style="color:${d < 0 ? 'var(--danger)' : '#059669'};">${d > 0 ? '+' : ''}${esc(fmtQty(d))} ${esc(unitFor(d, unit))}</strong>`;
    }
    info.innerHTML = `En stock selon le logiciel : <strong>${esc(fmtQty(qty))} ${esc(unitFor(qty, unit))}</strong>${diff}`;
    info.hidden = false;
  };
  adjType?.addEventListener('change', syncAdjForm);
  adjProduct?.addEventListener('change', syncAdjForm);
  adjQty?.addEventListener('input', syncAdjForm);
  syncAdjForm();

  const adjForm = document.getElementById('inv-adjust-form');
  adjForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await withFormSubmit(adjForm, async () => {
      const counting = adjType?.value === 'adjustment';
      const value = parseFloat(adjQty.value);
      const res = await apiFetch('/api/inventory/adjustments', {
        method: 'POST',
        body: {
          productId: adjProduct.value,
          movementType: adjType.value,
          ...(counting ? { countedQuantity: value } : { quantityDelta: value }),
          notes: document.getElementById('adj-notes').value,
        },
      });
      if (counting && res.inventory) {
        const { unit } = stockOf(adjProduct.value);
        const d = Number(res.inventory.difference);
        showToast(d === 0 ? 'Inventaire : le stock était déjà juste, aucun écart.' : `Inventaire enregistré : écart de ${d > 0 ? '+' : ''}${fmtQty(d)} ${unitFor(d, unit)}.`, 'success');
      } else {
        showToast('Mouvement de stock enregistré', 'success');
      }
      await refreshAllData();
    });
  });
}

// ---------------- 5. ACHATS & FOURNISSEURS ----------------
// Lot B : type visible dans les achats (matière première, boisson / produit revendu).
function purchaseItemTypeHtml(it) {
  const prod = state.products.find((p) => p.id === it.product_id);
  const type = it.product_type || prod?.product_type;
  if (!type) return '';
  return `<div class="muted-text" style="font-size:11px;">${esc(type === 'finished_good' ? 'Boisson / produit revendu' : productTypeLabel(type))}</div>`;
}

function purchaseProductOptionsHtml() {
  const list = state.products.filter((p) => p.inventory_tracking === 'direct' && p.is_active !== false);
  const groups = [
    ['Matières premières', list.filter((p) => p.product_type === 'raw_material')],
    ['Préparations intermédiaires', list.filter((p) => p.product_type === 'semi_finished')],
    ['Boissons et produits revendus en l’état', list.filter((p) => p.product_type !== 'raw_material' && p.product_type !== 'semi_finished')],
  ];
  return groups
    .filter(([, items]) => items.length)
    .map(([label, items]) => `<optgroup label="${esc(label)}">${items.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(unitLabel(p.unit))})</option>`).join('')}</optgroup>`)
    .join('');
}

/** Lot C, étape 2 : « Reste à payer » d'un achat (réceptionné ou déjà payé en partie). */
function purchaseRemainingHtml(p, cur) {
  if (p.remaining_amount === null || p.remaining_amount === undefined) return '<span class="muted-text">—</span>';
  if (Number(p.remaining_amount) <= 0) {
    return p.paid_source_unknown || (p.payments || []).some((x) => x.source === 'unknown')
      ? '<span class="muted-text">Payé, source non renseignée</span>'
      : '<span class="status-pill status-completed">Payé</span>';
  }
  return `<strong class="mono" style="color:var(--danger);">${esc(catalogMoneyText(fmtMoney(p.remaining_amount, cur)))}</strong>`;
}

/** Lot C, étape 2 : paiements d'un achat (acompte puis solde) et formulaire « Payer le fournisseur ». */
function purchasePaymentsHtml(ap, cur) {
  if (!ap || ap.status === 'cancelled') return '';
  const payments = ap.payments || [];
  const total = Number(ap.total_amount || 0);
  const remaining = Math.max(0, Math.round((total - Number(ap.paid_amount || 0)) * 100) / 100);
  const list = payments.length
    ? `<div class="table-wrap" style="margin:10px 0;">
        <table class="responsive-table">
          <thead><tr><th>Date</th><th>Payé avec</th><th>Montant</th><th>Par</th></tr></thead>
          <tbody>${payments.map((x) => `<tr>
            <td data-label="Date">${esc(fmtDate(x.paid_at))}</td>
            <td data-label="Payé avec">${esc(expenseSourceLabel(x.source))}</td>
            <td data-label="Montant" class="mono">${esc(fmtMoney(x.amount, cur))}</td>
            <td data-label="Par">${esc(x.author_name || '—')}</td>
          </tr>`).join('')}</tbody>
        </table>
      </div>`
    : '';
  const form = can('purchases:write') && total > 0 && remaining > 0
    ? `<form id="purch-pay-form" class="form-stack" style="margin-top:10px;">
        <div class="field-row">
          <div class="field">
            <label for="purch-pay-amount">Montant payé (${esc(currencyLabel(cur))})</label>
            <input id="purch-pay-amount" data-field="amount" type="number" step="0.01" min="0.01" max="${esc(remaining)}" value="${esc(remaining)}" required />
          </div>
          <div class="field">
            <label for="purch-pay-source">Payé avec</label>
            <select id="purch-pay-source" data-field="source">${expenseSourceOptionsHtml('cash')}</select>
          </div>
        </div>
        <button type="submit" class="btn btn-amber">Enregistrer le paiement</button>
      </form>`
    : '';
  if (!list && !form) return '';
  return `<div style="border-top:1px solid var(--border);margin-top:14px;padding-top:12px;">
      <h4 style="margin:0 0 4px;">Paiement du fournisseur</h4>
      ${list}${form}
    </div>`;
}

/** Lot D (D2) : numéro WhatsApp d'un fournisseur ; un numéro local (9 chiffres) reçoit l'indicatif du pays. */
function supplierWaDigits(phone) {
  let d = cleanWaDigits(phone);
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9) d = phoneDial(state.company).replace('+', '') + d;
  return d;
}

const MARKET_PURCHASE_LABEL = 'Achat au marché, sans fournisseur';

/** Lot D (D2) : fournisseur d'un achat, avec son téléphone (touchez pour appeler). */
function purchaseSupplierHtml(name, phone, block = false) {
  if (!name) return `<span class="muted-text">${esc(MARKET_PURCHASE_LABEL)}</span>`;
  const tel = phone ? `<a href="tel:${esc(String(phone).replace(/[^0-9+]/g, ''))}" style="white-space:nowrap;">${esc(phone)}</a>` : '';
  if (block) return `<div class="purch-sup">${esc(name)}${tel ? `<div class="muted-text" style="font-size:12px;margin-top:2px;">Tél. ${tel}</div>` : ''}</div>`;
  return `<strong>${esc(name)}</strong>${tel ? ` · Tél. ${tel}` : ''}`;
}

/** Lot D (D2) : texte du bon de commande envoyé au fournisseur par WhatsApp. */
function purchaseOrderText(ap, cur) {
  const lines = (ap.items || []).map(
    (it) => `- ${it.product_name} : ${fmtQty(it.quantity)} ${unitFor(it.quantity, it.unit)} × ${fmtMoney(it.unit_cost, cur)} = ${fmtMoney(it.subtotal, cur)}`
  );
  return [
    `*Bon de commande ${ap.reference}*`,
    state.company?.name || '',
    `Date : ${new Date(ap.purchased_at || Date.now()).toLocaleDateString('fr-FR')}`,
    `Fournisseur : ${ap.supplier_name || MARKET_PURCHASE_LABEL}`,
    '',
    ...lines,
    '',
    `*Total : ${fmtMoney(ap.total_amount, cur)}*`,
    ap.notes ? `Notes : ${ap.notes}` : '',
    '',
    'Merci de confirmer la commande et la date de livraison.',
  ]
    .filter((l, i, arr) => l !== '' || (arr[i - 1] !== '' && i > 0))
    .join('\n');
}

/** Lot D (D2) : bon de commande en page propre (à l'écran, à l'impression et en PDF). */
function purchaseOrderSheetHtml(ap, cur) {
  return `<div class="po-sheet">
    <div class="po-head">
      <div><div class="po-company">${esc(state.company?.name || '')}</div><div class="po-title">Bon de commande</div></div>
      <div class="po-meta"><div><strong>${esc(ap.reference)}</strong></div><div>${esc(new Date(ap.purchased_at || Date.now()).toLocaleDateString('fr-FR'))}</div></div>
    </div>
    <p class="po-supplier">Fournisseur : <strong>${esc(ap.supplier_name || MARKET_PURCHASE_LABEL)}</strong>${ap.supplier_phone ? ` · Tél. ${esc(ap.supplier_phone)}` : ''}</p>
    <table class="po-table">
      <thead><tr><th>Produit</th><th>Quantité</th><th>Prix unitaire</th><th>Total</th></tr></thead>
      <tbody>${(ap.items || []).map((it) => `<tr><td>${esc(it.product_name)}</td><td>${esc(fmtQty(it.quantity))} ${esc(unitFor(it.quantity, it.unit))}</td><td>${esc(fmtMoney(it.unit_cost, cur))}</td><td>${esc(fmtMoney(it.subtotal, cur))}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="3">Total</td><td>${esc(fmtMoney(ap.total_amount, cur))}</td></tr></tfoot>
    </table>
    ${ap.notes ? `<p class="po-notes">Notes : ${esc(ap.notes)}</p>` : ''}
  </div>`;
}

function printPurchaseOrder(ap) {
  let area = document.getElementById('purchase-print-area');
  if (!area) {
    area = document.createElement('div');
    area.id = 'purchase-print-area';
    document.body.appendChild(area);
  }
  area.innerHTML = purchaseOrderSheetHtml(ap, CURRENCY());
  document.body.classList.add('printing-purchase');
  const done = () => {
    document.body.classList.remove('printing-purchase');
    window.removeEventListener('afterprint', done);
  };
  window.addEventListener('afterprint', done);
  window.print();
}

function openPurchaseOrder(ap) {
  const cur = CURRENCY();
  const digits = ap.supplier_phone ? supplierWaDigits(ap.supplier_phone) : '';
  const wa = `https://wa.me/${digits}?text=${encodeURIComponent(purchaseOrderText(ap, cur))}`;
  openModal(
    `Bon de commande ${ap.reference}`,
    `${purchaseOrderSheetHtml(ap, cur)}
    ${digits ? '' : '<p class="muted-text" style="font-size:12.5px;margin:10px 0 0;">Pas de numéro de fournisseur : choisissez le contact dans WhatsApp.</p>'}
    <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;margin-top:14px;">
      <button type="button" id="btn-po-print" class="btn btn-outline">Imprimer / Enregistrer en PDF</button>
      <a id="btn-po-whatsapp" class="btn btn-whatsapp" style="text-decoration:none;" href="${esc(wa)}" target="_blank" rel="noopener">Envoyer par WhatsApp</a>
    </div>`
  );
  document.getElementById('btn-po-print')?.addEventListener('click', () => printPurchaseOrder(ap));
}

function renderPurchases() {
  const cur = CURRENCY();
  const sub = state.subtabs.purchases;
  const ap = state.activePurchase;

  return `
    <div class="subtabs">
      <button class="subtab ${sub === 'orders' ? 'active' : ''}" data-purch-tab="orders" type="button">Commandes d'achat (${state.purchases.length})</button>
      <button class="subtab ${sub === 'suppliers' ? 'active' : ''}" data-purch-tab="suppliers" type="button">Fournisseurs (${state.suppliers.length})</button>
    </div>

    ${sub === 'orders'
      ? `<div class="two-col purchases-layout">
            <div style="display:flex;flex-direction:column;gap:16px;min-width:0;">
              <div class="card">
                <div class="section-head"><h3>Nouvelle commande fournisseur</h3></div>
                <form id="purchase-create-form" class="form-stack">
                  <div class="field-row">
                    <div class="field">
                      <label>Référence</label>
                      <input id="purch-ref" data-field="reference" required value="${esc(state.draftPurchaseRef)}" />
                    </div>
                    <div class="field">
                      <label for="purch-sup">Fournisseur</label>
                      <select id="purch-sup" data-field="supplierId" required data-required-message="Choisissez le fournisseur, ou « Achat au marché, sans fournisseur ».">
                        <option value="">Choisir le fournisseur…</option>
                        <option value="__market">${esc(MARKET_PURCHASE_LABEL)}</option>
                        ${state.suppliers.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}
                      </select>
                      <p id="purch-sup-phone" class="muted-text" style="font-size:12.5px;margin:4px 0 0;">${state.suppliers.length ? '' : 'Aucun fournisseur enregistré : ajoutez-le dans l’onglet « Fournisseurs », ou choisissez « Achat au marché ».'}</p>
                    </div>
                  </div>
                  <div class="field">
                    <label>Notes</label>
                    <input id="purch-notes" data-field="notes" placeholder="Livraison prévue matin" />
                  </div>
                  <button type="submit" class="btn btn-primary">Créer commande d'achat</button>
                </form>
              </div>

              <div class="card">
                <div class="section-head"><h3>Commandes enregistrées</h3></div>
                <div class="table-wrap">
                  <table id="purchases-table" class="responsive-table table-compact">
                    <thead><tr><th>Réf.</th><th>Fournisseur</th><th>Total</th><th>Statut</th><th>Action</th></tr></thead>
                    <tbody>
                      ${state.purchases.length === 0
        ? `<tr><td colspan="5">${emptyHtml('purchases', 'Aucune commande d’achat', 'Créez une commande ci-dessus, puis réceptionnez-la pour mettre à jour le stock et le PMP.')}</td></tr>`
        : state.purchases
          .map(
            (p) => `<tr>
                                  <td data-label="Référence" class="mono"><strong>${esc(p.reference)}</strong></td>
                                  <td data-label="Fournisseur">${purchaseSupplierHtml(p.supplier_name, p.supplier_phone, true)}</td>
                                  <td data-label="Total"><span class="mono">${esc(catalogMoneyText(fmtMoney(p.total_amount, cur)))}</span>${p.remaining_amount === null || p.remaining_amount === undefined ? '' : `<div style="font-size:12px;margin-top:2px;">${Number(p.remaining_amount) > 0 ? 'Reste : ' : ''}${purchaseRemainingHtml(p, cur)}</div>`}</td>
                                  <td data-label="Statut">${statusBadge(p.status)}</td>
                                  <td data-label="Action"><button class="btn btn-outline btn-sm" data-open-purch="${esc(p.id)}" type="button">Gérer</button></td>
                                </tr>`
          )
          .join('')
      }
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <div id="purchase-detail-card" class="card">
              <div class="section-head">
                <h3>${ap ? `Commande ${esc(ap.reference)}` : 'Détail commande'}</h3>
                ${ap ? statusBadge(ap.status) : ''}
              </div>
              ${!ap
        ? '<p class="muted-text">Sélectionnez ou créez une commande pour y ajouter des articles et la réceptionner (calcul du PMP).</p>'
        : `
                    <p class="muted-text" style="margin-bottom:12px;">Fournisseur : ${purchaseSupplierHtml(ap.supplier_name, ap.supplier_phone)} • Total : <strong class="mono">${esc(fmtMoney(ap.total_amount, cur))}</strong>${Number(ap.paid_amount || 0) > 0 || ap.status === 'received' ? ` • Reste à payer : ${purchaseRemainingHtml(ap, cur)}` : ''}</p>
                    <div class="table-wrap" style="margin-bottom:14px;">
                      <table id="purchase-items-table" class="responsive-table table-compact">
                        <thead><tr><th>Produit</th><th>Qté</th><th>Prix unitaire</th><th>Sous-total</th><th></th></tr></thead>
                        <tbody>
                          ${(ap.items || []).length === 0
          ? '<tr><td colspan="5" class="muted-text">Aucune ligne ajoutée.</td></tr>'
          : ap.items
            .map(
              (it) => `<tr>
                                      <td data-label="Produit"><div class="purch-sup"><strong>${esc(it.product_name)}</strong>${purchaseItemTypeHtml(it)}</div></td>
                                      <td data-label="Qté" class="mono">${esc(fmtQty(it.quantity))} ${esc(unitFor(it.quantity, it.unit))}</td>
                                      <td data-label="Prix unitaire" class="mono">${esc(catalogMoneyText(fmtMoney(it.unit_cost, cur)))}</td>
                                      <td data-label="Sous-total" class="mono">${esc(catalogMoneyText(fmtMoney(it.subtotal, cur)))}</td>
                                      <td data-label="Action">${(ap.status === 'ordered' || ap.status === 'draft') && can('purchases:write')
                  ? `<div class="row-actions"><button class="btn btn-outline btn-sm" data-edit-purch-item="${esc(it.id)}" type="button">Modifier</button><button class="btn btn-danger btn-sm" data-del-purch-item="${esc(it.id)}" type="button">Supprimer</button></div>`
                  : '—'
                }</td>
                                    </tr>`
            )
            .join('')
        }
                        </tbody>
                      </table>
                    </div>

                    ${ap.status !== 'cancelled' && (ap.items || []).length > 0
          ? '<div style="margin-bottom:14px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;"><button type="button" id="btn-purchase-order" class="btn btn-outline">Bon de commande</button><span class="muted-text" style="font-size:12.5px;">À envoyer par WhatsApp, imprimer ou enregistrer en PDF</span></div>'
          : ''}
                    ${ap.status === 'ordered' || ap.status === 'draft'
          ? `<form id="purch-add-item-form" class="form-stack" style="margin-bottom:14px;">
                            <div class="field">
                              <label>Ajouter un article</label>
                              <select id="purch-item-prod" data-field="productId" required>
                                <option value="">Choisir un produit...</option>
                                ${purchaseProductOptionsHtml()}
                              </select>
                            </div>
                            <div class="field-row">
                              <div class="field"><label>Quantité</label><input id="purch-item-qty" data-field="quantity" type="number" step="0.001" min="0.001" required /></div>
                              <div class="field"><label>Prix unitaire</label><input id="purch-item-cost" data-field="unitCost" type="number" step="0.01" min="0" required /></div>
                            </div>
                            <button type="submit" class="btn btn-outline">+ Ajouter ligne</button>
                          </form>
                          <div class="field-row">
                            <button id="btn-receive-purch" type="button" class="btn btn-success" ${(ap.items || []).length === 0 ? 'disabled' : ''}>Réceptionner la marchandise</button>
                            ${Number(ap.paid_amount || 0) > 0 ? '' : '<button id="btn-cancel-purch" type="button" class="btn btn-danger">Annuler</button>'}
                          </div>`
          : '<p class="muted-text">Commande clôturée — ses lignes sont verrouillées et immuables.</p>'
        }
                    ${purchasePaymentsHtml(ap, cur)}
                  `
      }
            </div>
          </div>`
      : `<div class="two-col narrow-tables-layout">
            <div class="card">
              <div class="section-head"><h3>Nouveau fournisseur</h3></div>
              <form id="supplier-create-form" class="form-stack">
                <div class="field"><label>Nom</label><input id="sup-name" data-field="name" required placeholder="Grands Moulins" /></div>
                <div class="field-row">
                  <div class="field"><label>Téléphone</label><input id="sup-phone" data-field="phone" placeholder="${esc(phoneExample(state.company))}" /></div>
                  <div class="field"><label>E-mail</label><input id="sup-email" data-field="email" type="email" placeholder="contact@fournisseur.com" /></div>
                </div>
                <div class="field"><label>Adresse</label><input id="sup-addr" data-field="address" placeholder="Zone industrielle" /></div>
                <button type="submit" class="btn btn-primary">Enregistrer fournisseur</button>
              </form>
            </div>
            <div class="card">
              <div class="section-head"><h3>Fournisseurs</h3></div>
              <div class="table-wrap">
                <table class="responsive-table">
                  <thead><tr><th>Nom</th><th>Contact</th><th>Cmd reçues</th><th>Total achats</th><th>Actions</th></tr></thead>
                  <tbody>
                    ${state.suppliers.length === 0
        ? `<tr><td colspan="5">${renderIllustratedEmptyState({
            kind: 'purchases',
            title: 'Aucun fournisseur enregistré',
            subtitle: 'Ajoutez vos fournisseurs habituels pour suivre vos réceptions et votre PMP.',
            compact: true,
          })}</td></tr>`
        : state.suppliers
          .map(
            (s) => `<tr>
                                <td data-label="Nom"><strong>${esc(s.name)}</strong></td>
                                <td data-label="Contact" class="muted-text">${esc(s.phone || s.email || '—')}</td>
                                <td data-label="Cmd reçues" class="mono">${esc(s.total_orders_count)}</td>
                                <td data-label="Total achats" class="mono">${esc(fmtMoney(s.total_spend, cur))}</td>
                                <td data-label="Actions" style="display:flex;gap:6px;flex-wrap:wrap;">
                                  <button type="button" class="btn btn-outline btn-sm" data-edit-supplier="${esc(s.id)}">Modifier</button>
                                  <button type="button" class="btn btn-danger btn-sm" data-delete-supplier="${esc(s.id)}" data-sup-name="${esc(s.name)}">${Number(s.total_orders_count || 0) > 0 ? 'Archiver' : 'Supprimer'}</button>
                                </td>
                              </tr>`
          )
          .join('')
      }
                  </tbody>
                </table>
              </div>
            </div>
          </div>`
    }
  `;
}

function bindPurchases() {
  document.querySelectorAll('[data-purch-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.subtabs.purchases = btn.dataset.purchTab;
      renderRoute();
    });
  });

  document.getElementById('supplier-create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/purchases/suppliers', {
        method: 'POST',
        body: {
          name: document.getElementById('sup-name').value,
          phone: document.getElementById('sup-phone').value,
          email: document.getElementById('sup-email').value,
          address: document.getElementById('sup-addr').value,
        },
      });
      showToast('Fournisseur créé', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const purchSup = document.getElementById('purch-sup');
  purchSup?.addEventListener('change', () => {
    const hint = document.getElementById('purch-sup-phone');
    if (!hint) return;
    const sup = state.suppliers.find((s) => s.id === purchSup.value);
    hint.innerHTML = sup
      ? (sup.phone ? `Tél. <a href="tel:${esc(String(sup.phone).replace(/[^0-9+]/g, ''))}">${esc(sup.phone)}</a>` : 'Pas de téléphone enregistré pour ce fournisseur.')
      : '';
  });
  const purchForm = document.getElementById('purchase-create-form');
  purchForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await withFormSubmit(purchForm, async () => {
      const supId = document.getElementById('purch-sup').value;
      const res = await apiFetch('/api/purchases', {
        method: 'POST',
        body: {
          ...(supId === '__market' ? { withoutSupplier: true } : { supplierId: supId || undefined }),
          reference: document.getElementById('purch-ref').value,
          notes: document.getElementById('purch-notes').value || undefined,
        },
      });
      state.activePurchase = { ...res.data, items: [] };
      state.draftPurchaseRef = `ACH-${Date.now().toString().slice(-5)}`;
      showToast('Commande créée', 'success');
      await refreshAllData();
    });
  });

  document.querySelectorAll('[data-edit-supplier]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sup = state.suppliers.find((s) => s.id === btn.dataset.editSupplier);
      if (!sup) return;
      openModal(
        `Modifier le fournisseur • ${sup.name}`,
        `<form id="sup-edit-form" class="form-stack">
          <div class="field"><label>Nom</label><input id="se-name" data-field="name" required value="${esc(sup.name)}" /></div>
          <div class="field-row">
            <div class="field"><label>Téléphone</label><input id="se-phone" data-field="phone" value="${esc(sup.phone || '')}" /></div>
            <div class="field"><label>E-mail</label><input id="se-email" data-field="email" type="email" value="${esc(sup.email || '')}" /></div>
          </div>
          <div class="field"><label>Adresse</label><input id="se-addr" data-field="address" value="${esc(sup.address || '')}" /></div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" id="btn-se-cancel" class="btn btn-outline">Annuler</button>
            <button type="submit" class="btn btn-primary">Enregistrer</button>
          </div>
        </form>`
      );
      document.getElementById('btn-se-cancel')?.addEventListener('click', closeModal);
      const form = document.getElementById('sup-edit-form');
      form?.addEventListener('submit', async (e) => {
        e.preventDefault();
        await withFormSubmit(form, async () => {
          await apiFetch(`/api/purchases/suppliers/${sup.id}`, {
            method: 'PUT',
            body: {
              name: document.getElementById('se-name').value.trim(),
              phone: document.getElementById('se-phone').value.trim(),
              email: document.getElementById('se-email').value.trim(),
              address: document.getElementById('se-addr').value.trim(),
            },
          });
          closeModal();
          showToast('Fournisseur mis à jour', 'success');
          await refreshAllData({ force: true });
        });
      });
    });
  });

  document.querySelectorAll('[data-delete-supplier]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const supId = btn.dataset.deleteSupplier;
      const supName = btn.dataset.supName || 'ce fournisseur';
      confirmActionModal({
        title: `Supprimer ou archiver ${supName} ?`,
        message: 'Si ce fournisseur est déjà lié à des achats historiques, il sera archivé sans perte de données comptables.',
        confirmLabel: 'Confirmer',
        variant: 'danger',
        onConfirm: async () => {
          const res = await apiFetch(`/api/purchases/suppliers/${supId}`, { method: 'DELETE' });
          showToast(res.message || 'Fournisseur retiré', 'success');
          await refreshAllData({ force: true });
        },
      });
    });
  });

  document.querySelectorAll('[data-open-purch]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch(`/api/purchases/${btn.dataset.openPurch}`);
        state.activePurchase = res.data;
        renderRoute();
        document.getElementById('purchase-detail-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  const payForm = document.getElementById('purch-pay-form');
  payForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await withFormSubmit(payForm, async () => {
      await apiFetch(`/api/purchases/${state.activePurchase.id}/payments`, {
        method: 'POST',
        body: {
          amount: parseFloat(document.getElementById('purch-pay-amount').value),
          source: document.getElementById('purch-pay-source').value,
        },
      });
      showToast('Paiement enregistré', 'success');
      await refreshAllData({ force: true });
    });
  });

  document.getElementById('purch-add-item-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch(`/api/purchases/${state.activePurchase.id}/items`, {
        method: 'POST',
        body: {
          productId: document.getElementById('purch-item-prod').value,
          quantity: parseFloat(document.getElementById('purch-item-qty').value),
          unitCost: parseFloat(document.getElementById('purch-item-cost').value),
        },
      });
      showToast('Article ajouté à la commande', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-purchase-order')?.addEventListener('click', () => {
    if (state.activePurchase) openPurchaseOrder(state.activePurchase);
  });

  // Lot D (D2) : une ligne se corrige (quantité, prix unitaire) tant que l'achat n'est pas réceptionné.
  document.querySelectorAll('[data-edit-purch-item]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ap = state.activePurchase;
      const it = (ap?.items || []).find((x) => x.id === btn.dataset.editPurchItem);
      if (!it) return;
      const cur = CURRENCY();
      openModal(
        `Modifier la ligne • ${it.product_name}`,
        `<form id="purch-item-edit-form" class="form-stack">
          <div class="field-row">
            <div class="field"><label for="pie-qty">Quantité (${esc(unitFor(2, it.unit))})</label><input id="pie-qty" data-field="quantity" type="number" step="0.001" min="0.001" required value="${esc(Number(it.quantity))}" /></div>
            <div class="field"><label for="pie-cost">Prix unitaire (${esc(currencyLabel(cur))})</label><input id="pie-cost" data-field="unitCost" type="number" step="0.01" min="0" required value="${esc(Number(it.unit_cost))}" /></div>
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" id="btn-pie-cancel" class="btn btn-outline">Annuler</button>
            <button type="submit" class="btn btn-primary">Enregistrer</button>
          </div>
        </form>`
      );
      document.getElementById('btn-pie-cancel')?.addEventListener('click', closeModal);
      const form = document.getElementById('purch-item-edit-form');
      form?.addEventListener('submit', async (e) => {
        e.preventDefault();
        await withFormSubmit(form, async () => {
          await apiFetch(`/api/purchases/${ap.id}/items/${it.id}`, {
            method: 'PUT',
            body: {
              quantity: parseFloat(document.getElementById('pie-qty').value),
              unitCost: parseFloat(document.getElementById('pie-cost').value),
            },
          });
          closeModal();
          showToast('Ligne modifiée', 'success');
          await refreshAllData();
        });
      });
    });
  });

  document.querySelectorAll('[data-del-purch-item]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/purchases/${state.activePurchase.id}/items/${btn.dataset.delPurchItem}`, {
          method: 'DELETE',
        });
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  // Réception définitive (stock et coût moyen mis à jour) : confirmation d'abord. Le traitement lui-même est inchangé.
  document.getElementById('btn-receive-purch')?.addEventListener('click', () => {
    const purchase = state.activePurchase;
    if (!purchase) return;
    const count = (purchase.items || []).length;
    confirmActionModal({
      title: 'Réceptionner la marchandise',
      message: `Réceptionner cette commande (${count} article${count > 1 ? 's' : ''}, total ${fmtMoney(purchase.total_amount, CURRENCY())}) ? Le stock et le coût moyen seront mis à jour. Cette action est définitive.`,
      confirmLabel: 'Confirmer',
      variant: 'success',
      onConfirm: async () => {
        const receivedItems = purchase.items || [];
        await apiFetch(`/api/purchases/${purchase.id}/receive`, { method: 'POST' });
        receivedItems.forEach((it) => mark(`stock-fill:${it.product_id}`)); // jauges qui se remplissent (écran Stocks)
        showToast('Achat réceptionné : stocks incrémentés et PMP recalculé !', 'success');
        await refreshAllData();
      },
    });
  });

  // Lot B : annulation confirmée, puis message de résultat (avec la référence de la commande).
  document.getElementById('btn-cancel-purch')?.addEventListener('click', () => {
    const purchase = state.activePurchase;
    if (!purchase) return;
    const ref = purchase.reference || 'sans référence';
    confirmActionModal({
      title: 'Annuler la commande',
      message: `Annuler la commande ${ref} ? Elle ne pourra plus être réceptionnée. Aucun stock n’est modifié.`,
      confirmLabel: 'Oui, annuler la commande',
      variant: 'danger',
      onConfirm: async () => {
        await apiFetch(`/api/purchases/${purchase.id}/cancel`, {
          method: 'POST',
          body: { reason: 'Annulé depuis interface web' },
        });
        closeModal();
        showToast(`Commande ${ref} annulée.`, 'success');
        await refreshAllData();
      },
    });
  });
}

// ---------------- 6. TRÉSORERIE & Z DE CAISSE ----------------
function formatZReportText(session) {
  const cur = CURRENCY();
  const z = session.zReport;
  const pb = z.paymentBreakdown;
  const lines = [
    `RAPPORT Z DE CAISSE — ${state.company?.name || 'MyRestoGest'}`,
    `Statut : ${z.status === 'open' ? 'Session en cours' : 'Clôturée'}`,
    `Ouverture : ${fmtDate(z.openedAt)}`,
    ...(z.closedAt ? [`Clôture : ${fmtDate(z.closedAt)}`] : []),
    ...(session.auto_close_note ? [`*** ${session.auto_close_note} ***`] : []),
    '--------------------------------',
    `Tickets validés : ${z.ticketsCount} (Annulés : ${z.cancelledCount})`,
    `Ventes brutes : ${fmtBlind(z.grossSales, cur)}`,
    ...(Number(z.deliveryFees || 0) > 0 ? [`Frais de livraison : ${fmtMoney(z.deliveryFees, cur)}`] : []),
    `Remises accordées : ${fmtDeduction(z.totalDiscounts, cur)}`,
    `Chiffre d'affaires NET : ${fmtBlind(z.netSales, cur)}`,
    '--------------------------------',
    'VENTILATION PAR MOYEN DE PAIEMENT :',
    ...paymentBreakdownRows(pb, payCountry()).map((r) => `- ${r.label} : ${r.key === 'especes' ? fmtBlind(pb.especes, cur) : fmtMoney(r.value, cur)}`),
    `Total Encaissé : ${fmtBlind(z.totalCollected, cur)}`,
    '--------------------------------',
    `Fond initial : ${fmtMoney(z.openingAmount, cur)}`,
    `Dépenses sorties caisse : ${fmtDeduction(z.totalExpenses, cur)}`,
    `Remboursements espèces : ${fmtDeduction(z.cashRefunds, cur)}`,
    `Solde théorique tiroir : ${fmtBlind(z.expectedCashInDrawer, cur)}`,
    ...(z.actualClosingAmount !== null ? [`Montant réel compté : ${fmtMoney(z.actualClosingAmount, cur)}`] : []),
    ...(z.differenceAmount !== null ? [`ÉCART DE CAISSE : ${fmtMoney(z.differenceAmount, cur)}`] : []),
  ];
  return lines.join('\n');
}

function openZReportModal(session) {
  const cur = CURRENCY();
  const z = session.zReport;
  const pb = z.paymentBreakdown;
  const textReport = formatZReportText(session);
  const waHref = `https://wa.me/?text=${encodeURIComponent(textReport)}`;
  const mailHref = `mailto:?subject=${encodeURIComponent(`Rapport Z de caisse - ${state.company?.name || 'MyRestoGest'}`)}&body=${encodeURIComponent(textReport)}`;

  openModal(
    `Rapport Z de Caisse (${z.status === 'open' ? 'Temps réel' : 'Clôturé'})`,
    `
      <div class="receipt-paper">
        <div style="text-align:center;margin-bottom:10px;">
          <strong style="font-size:15px;">${esc(state.company?.name || 'MyRestoGest')}</strong><br/>
          <span>RAPPORT Z DE CAISSE</span><br/>
          <span>Ouverte : ${esc(fmtDate(z.openedAt))}</span>
          ${z.closedAt ? `<br/><span>Clôturée : ${esc(fmtDate(z.closedAt))}</span>` : ''}
          ${session.auto_close_note ? `<br/><strong class="z-auto-note">${esc(session.auto_close_note)}</strong>` : ''}
        </div>
        <hr/>
        <div style="display:flex;justify-content:space-between;"><span>Tickets validés / annulés</span><span>${z.ticketsCount} / ${z.cancelledCount}</span></div>
        <div style="display:flex;justify-content:space-between;"><span>Chiffre d'affaires NET</span><strong>${esc(fmtBlind(z.netSales, cur))}</strong></div>
        ${Number(z.deliveryFees || 0) > 0 ? `<div style="display:flex;justify-content:space-between;"><span>Dont frais de livraison</span><span>${esc(fmtMoney(z.deliveryFees, cur))}</span></div>` : ''}
        <div style="display:flex;justify-content:space-between;"><span>Remises accordées</span><span>${esc(fmtDeduction(z.totalDiscounts, cur))}</span></div>
        <hr/>
        <div><strong>Ventilation par moyen de paiement :</strong></div>
        ${paymentBreakdownRows(pb, payCountry())
          .map((r) => `<div style="display:flex;justify-content:space-between;"><span>${esc(r.label)}</span><span>${esc(r.key === 'especes' ? fmtBlind(pb.especes, cur) : fmtMoney(r.value, cur))}</span></div>`)
          .join('')}
        <div style="display:flex;justify-content:space-between;font-weight:700;margin-top:4px;"><span>TOTAL ENCAISSÉ</span><span>${esc(fmtBlind(z.totalCollected, cur))}</span></div>
        <hr/>
        <div style="display:flex;justify-content:space-between;"><span>Fond initial</span><span>${esc(fmtMoney(z.openingAmount, cur))}</span></div>
        <div style="display:flex;justify-content:space-between;"><span>Dépenses / Remb. cash</span><span>${esc(fmtDeduction(Number(z.totalExpenses || 0) + Number(z.cashRefunds || 0), cur))}</span></div>
        <div style="display:flex;justify-content:space-between;"><span>Solde théorique tiroir</span><strong>${esc(fmtBlind(z.expectedCashInDrawer, cur))}</strong></div>
        ${z.actualClosingAmount !== null ? `<div style="display:flex;justify-content:space-between;"><span>Montant compté</span><span>${esc(fmtMoney(z.actualClosingAmount, cur))}</span></div>` : ''}
        ${z.differenceAmount !== null ? `<div style="display:flex;justify-content:space-between;font-weight:700;"><span>ÉCART DE CAISSE</span><span>${esc(fmtMoney(z.differenceAmount, cur))}</span></div>` : ''}
      </div>
      <div class="toolbar" style="margin-top:14px;">
        <button type="button" class="btn btn-primary" onclick="window.print()">Imprimer PDF</button>
        <button id="btn-download-z-txt" type="button" class="btn btn-outline">Exporter (.TXT)</button>
        <a href="${esc(waHref)}" target="_blank" rel="noopener" class="btn btn-whatsapp" style="text-decoration:none;">Envoyer WhatsApp</a>
        <a href="${esc(mailHref)}" class="btn btn-outline" style="text-decoration:none;">Envoyer Email</a>
      </div>
    `
  );

  document.getElementById('btn-download-z-txt')?.addEventListener('click', () => {
    const blob = new Blob([textReport], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rapport-z-${new Date().toISOString().slice(0, 10)}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  });
}

/** Lot C, étape 2 : date du jour au format des champs date (Dakar et Conakry : heure universelle). */
function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

/** Lot C, étape 2 : sources « Payé avec » du pays (Caisse, mobile money du pays, Banque, Poche du gérant, Autre). */
function expenseSourceOptionsHtml(selected = 'cash') {
  return expenseSourcesFor(payCountry())
    .map((s) => `<option value="${esc(s.id)}" ${s.id === selected ? 'selected' : ''}>${esc(s.label)}</option>`)
    .join('');
}

/** Formulaire « Enregistrer une dépense » : caisse ouverte ou fermée (une dépense peut ne pas sortir de la caisse). */
function expenseFormCardHtml(cur, cashOpen) {
  const today = todayIsoDate();
  return `<div class="card">
    <div class="section-head"><h3>Enregistrer une dépense</h3></div>
    <form id="expense-create-form" class="form-stack">
      <div class="field-row">
        <div class="field">
          <label for="exp-cat">Catégorie</label>
          <input id="exp-cat" data-field="category" required list="exp-cat-list" autocomplete="off" placeholder="Marché / Ingrédients" />
          <datalist id="exp-cat-list">${EXPENSE_CATEGORY_SUGGESTIONS.map((c) => `<option value="${esc(c)}"></option>`).join('')}</datalist>
        </div>
        <div class="field">
          <label for="exp-amount">Montant (${esc(currencyLabel(cur))})</label>
          <input id="exp-amount" data-field="amount" type="number" step="0.01" min="0.01" required />
        </div>
      </div>
      <div class="field-row">
        <div class="field">
          <label for="exp-source">Payé avec</label>
          <select id="exp-source" data-field="source">${expenseSourceOptionsHtml('cash')}</select>
        </div>
        <div class="field">
          <label for="exp-date">Date</label>
          <input id="exp-date" data-field="expenseDate" type="date" max="${esc(today)}" value="${esc(today)}" disabled />
        </div>
      </div>
      <p id="exp-source-hint" class="muted-text" style="font-size:12px;margin:-4px 0 0;">${cashOpen ? 'Caisse : l’argent sort du tiroir aujourd’hui.' : 'La caisse est fermée : ouvrez-la ou choisissez une autre source.'}</p>
      <div class="field">
        <label for="exp-desc">Description / Motif</label>
        <input id="exp-desc" data-field="description" required placeholder="Poisson au marché" />
      </div>
      <div class="field">
        <label for="exp-photo">Photo du reçu (facultatif)</label>
        <input id="exp-photo" data-field="receipt" type="file" accept="image/*" capture="environment" />
      </div>
      <button type="submit" class="btn btn-amber">Enregistrer la dépense</button>
    </form>
  </div>`;
}

/**
 * Lot C, étape 2 : le téléphone réduit la photo du reçu avant l'envoi (JPEG, 1 280 px au plus,
 * environ 300 Ko) ; le serveur refuse au-delà de 500 Ko.
 */
async function compressReceiptPhoto(file) {
  if (!file) return null;
  // Lecture en « data: » (la politique de sécurité de la page n'autorise pas les adresses « blob: »).
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Cette image ne peut pas être lue. Choisissez une photo (JPEG ou PNG).'));
    reader.readAsDataURL(file);
  });
  {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('Cette image ne peut pas être lue. Choisissez une photo (JPEG ou PNG).'));
      i.src = url;
    });
    let maxSide = 1280;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
      const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      for (const quality of [0.72, 0.6, 0.5, 0.4]) {
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        const bytes = Math.floor((dataUrl.length - dataUrl.indexOf(',') - 1) * 0.75);
        if (bytes <= 300 * 1024) return { mimeType: 'image/jpeg', data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
      }
      maxSide = Math.round(maxSide * 0.75);
    }
    throw new Error('La photo du reçu reste trop lourde. Reprenez-la de plus près.');
  }
}

/** Photo du reçu : le propriétaire et le gérant seulement (même règle que le serveur). */
function canSeeReceipts() {
  return can('staff:manage');
}

/** Date affichée d'une dépense : sa date si elle a été payée un autre jour que sa saisie. */
function expenseDateText(ex) {
  const entered = fmtDate(ex.created_at);
  const day = String(ex.expense_date || '').slice(0, 10);
  const enteredDay = String(ex.created_at || '').slice(0, 10);
  if (day && enteredDay && day !== enteredDay) {
    const [y, m, d] = day.split('-');
    return `Payée le ${d}/${m}/${y} · saisie le ${entered}`;
  }
  return entered;
}

function openExpenseReceipt(expenseId) {
  openModal('Photo du reçu', `<div style="text-align:center;"><img src="/api/cash/expenses/${encodeURIComponent(expenseId)}/receipt" alt="Photo du reçu" style="max-width:100%;max-height:70vh;border-radius:8px;" /></div>`);
}

/** Lot D (D1) : « Reste après dépenses », envoyé par le serveur au propriétaire seul (caisse ouverte). */
function hasRemainingCard(cs) {
  return !!cs && typeof cs.metrics?.remainingAfterExpenses === 'number';
}

/** Lot D (D1) : ouvrir la caisse dans une petite fenêtre, sans quitter l'écran en cours (POS, tableau de bord). */
function openCashOpeningModal() {
  if (!can('cash:write')) {
    setRoute('cash');
    return;
  }
  const cur = CURRENCY();
  openModal(
    'Ouvrir la caisse',
    `<form id="modal-open-cash-form" class="form-stack">
      <div class="field">
        <label for="modal-cash-opening">Fond de caisse initial (${esc(currencyLabel(cur))})</label>
        <input id="modal-cash-opening" data-field="openingAmount" type="number" step="0.01" min="0" value="50000" required />
      </div>
      <p class="muted-text" style="margin:0;font-size:12.5px;">Les espèces déjà dans le tiroir avant le premier client.</p>
      <div style="display:flex;gap:8px;justify-content:flex-end;">
        <button type="button" id="btn-modal-open-cash-cancel" class="btn btn-outline">Annuler</button>
        <button type="submit" class="btn btn-primary">Ouvrir la caisse</button>
      </div>
    </form>`
  );
  document.getElementById('btn-modal-open-cash-cancel')?.addEventListener('click', closeModal);
  const form = document.getElementById('modal-open-cash-form');
  setTimeout(() => document.getElementById('modal-cash-opening')?.focus(), 50);
  const doOpen = async (openingAmount) => {
    await apiFetch('/api/cash/sessions/open', { method: 'POST', body: { openingAmount } });
    closeModal();
    showToast('Caisse ouverte', 'success');
    await refreshAllData({ force: true });
  };
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const openingAmount = parseFloat(document.getElementById('modal-cash-opening').value || '0');
    if (needsCashOpeningConfirmation(openingAmount, cur)) {
      confirmActionModal({
        title: 'Confirmer le fond de caisse',
        message: `Vous allez ouvrir la caisse avec un fond initial de ${fmtMoney(openingAmount, cur)}. Ce montant dépasse ${fmtMoney(cashOpeningConfirmThreshold(cur), cur)} : vérifiez qu’il n’y a pas de zéro en trop. Confirmez-vous ce montant ?`,
        confirmLabel: 'Oui, ouvrir la caisse',
        variant: 'primary',
        onConfirm: () => doOpen(openingAmount),
      });
      return;
    }
    await withFormSubmit(form, () => doOpen(openingAmount));
  });
}

function renderCash() {
  const cur = CURRENCY();
  const cs = state.cashCurrent;
  const z = cs?.zReport;
  const pb = z?.paymentBreakdown || {};
  const canWrite = can('cash:write');

  return `
    ${!cs
      ? canWrite
        ? `<div class="${can('expenses:write') ? 'two-col' : ''}"><div class="card" style="max-width:520px;">
            <div class="section-head"><h3>Ouvrir une session de caisse</h3></div>
            <p class="muted-text" style="margin-bottom:14px;">Aucune session active. Saisissez le fond de caisse initial pour encaisser et générer votre rapport Z.</p>
            <form id="cash-open-form" class="form-stack">
              <div class="field">
                <label>Fond de caisse initial (${esc(currencyLabel(cur))})</label>
                <input id="cash-opening-amount" data-field="openingAmount" type="number" step="0.01" min="0" value="50000" required />
              </div>
              <button type="submit" class="btn btn-primary">Ouvrir la caisse</button>
            </form>
          </div>${can('expenses:write') ? expenseFormCardHtml(cur, false) : ''}</div>`
        : `<div class="card"><p class="muted-text" style="margin:0;">Aucune session de caisse ouverte actuellement (mode consultation uniquement).</p></div>${can('expenses:write') ? `<div style="margin-top:16px;max-width:640px;">${expenseFormCardHtml(cur, false)}</div>` : ''}`
      : `<div class="kpi-grid ${hasRemainingCard(cs) ? 'kpi-grid-6' : 'kpi-grid-5'}">
            <div class="card kpi-card">
              <div class="kpi-label">Chiffre d'affaires Net</div>
              <div class="kpi-value">${esc(cs.blindCount ? fmtBlind(null, cur) : fmtMoney(z?.netSales || 0, cur))}</div>
              <div class="kpi-foot">${plural(Number(z?.ticketsCount || 0), 'ticket validé', 'tickets validés')}</div>
            </div>
            <div class="card kpi-card">
              <div class="kpi-label">Total Encaissé</div>
              <div class="kpi-value">${esc(cs.blindCount ? fmtBlind(null, cur) : fmtMoney(z?.totalCollected || 0, cur))}</div>
              <div class="kpi-foot">Espèces : ${esc(cs.blindCount ? fmtBlind(null, cur) : fmtMoney(pb.especes || 0, cur))}</div>
            </div>
            <div class="card kpi-card">
              <div class="kpi-label">Dépenses</div>
              <div class="kpi-value">${esc(fmtMoney(cs.metrics?.totalExpenses || 0, cur))}</div>
              <div class="kpi-foot">Payées par la caisse · Fond initial : ${esc(fmtMoney(cs.openingAmount, cur))}</div>
            </div>
            ${hasRemainingCard(cs) ? `<div class="card kpi-card" id="kpi-remaining-after-expenses">
              <div class="kpi-label">Reste après dépenses</div>
              <div class="kpi-value" style="${Number(cs.metrics.remainingAfterExpenses) < 0 ? 'color:var(--danger);' : ''}">${esc(fmtMoney(cs.metrics.remainingAfterExpenses, cur))}</div>
              <div class="kpi-foot">Ventes moins dépenses payées par la caisse · Visible par vous seul</div>
            </div>` : ''}
            <div class="card kpi-card">
              <div class="kpi-label">Remboursements</div>
              <div class="kpi-value">${esc(fmtMoney(cs.metrics?.cashRefunds || 0, cur))}</div>
              <div class="kpi-foot">Rendus en espèces aux clients</div>
            </div>
            <div class="card kpi-card">
              <div class="kpi-label">Comptage aveugle</div>
              <div class="kpi-value" style="font-size:18px;color:var(--text-secondary);">Masqué avant clôture</div>
              <div class="kpi-foot">Solde théorique révélé sur le rapport Z après clôture</div>
            </div>
          </div>

          <div class="${canWrite ? 'two-col' : ''}">
            <div class="card">
              <div class="section-head">
                <h3>Rapport Z &amp; Ventilation Paiements</h3>
                <button id="btn-export-current-z" type="button" class="btn btn-outline btn-sm">Imprimer / Exporter Z</button>
              </div>
              <div class="z-report-grid" style="margin-bottom:12px;">
                <div class="z-stat-box">
                  <div class="z-stat-label">Tickets validés</div>
                  <div class="z-stat-val">${z?.ticketsCount || 0}</div>
                </div>
                <div class="z-stat-box">
                  <div class="z-stat-label">Remises accordées</div>
                  <div class="z-stat-val">${esc(fmtMoney(z?.totalDiscounts || 0, cur))}</div>
                </div>
              </div>
              <div class="z-breakdown-list">
                ${paymentBreakdownRows(pb, payCountry())
                  .map((r) => `<div class="z-breakdown-row"><span>${esc(r.label)}</span><strong class="mono">${esc(r.key === 'especes' ? (cs.blindCount ? fmtBlind(null, cur) : fmtMoney(pb.especes || 0, cur)) : fmtMoney(r.value, cur))}</strong></div>`)
                  .join('')}
              </div>
              <div class="toolbar" style="margin-top:14px;">
                <a href="${esc(`https://wa.me/?text=${encodeURIComponent(formatZReportText(cs))}`)}" target="_blank" rel="noopener" class="btn btn-whatsapp btn-sm" style="text-decoration:none;flex:1;">Envoyer Z sur WhatsApp</a>
                <a href="${esc(`mailto:?subject=${encodeURIComponent(`Rapport Z - ${state.company?.name || 'MyRestoGest'}`)}&body=${encodeURIComponent(formatZReportText(cs))}`)}" class="btn btn-outline btn-sm" style="text-decoration:none;">Envoyer par Email</a>
              </div>
            </div>

            ${(canWrite || can('expenses:write')) ? `<div style="display:flex;flex-direction:column;gap:16px;min-width:0;">
              ${can('expenses:write') ? expenseFormCardHtml(cur, true) : ''}

              ${canWrite ? `<div class="card">
                <div class="section-head"><h3>Clôturer la session de caisse (Comptage à l’aveugle)</h3></div>
                <form id="cash-close-form" class="form-stack">
                  <div class="field">
                    <label>Montant réel compté dans le tiroir (${esc(currencyLabel(cur))})</label>
                    <input id="cash-actual-amount" data-field="actualAmount countedAmount" type="number" step="0.01" min="0" required value="" placeholder="Saisissez le montant physique compté en espèces" />
                  </div>
                  <p class="muted-text" style="font-size:12px;">
                    🔒 Comptage à l’aveugle : saisissez uniquement les espèces physiquement comptées. Le solde théorique et l’écart exact s’afficheront dans le rapport Z juste après la clôture.
                  </p>
                  <button type="submit" class="btn btn-danger">Clôturer &amp; Générer le Z définitif</button>
                </form>
              </div>` : ''}
            </div>` : ''}
          </div>`
    }

    <div class="two-col wide-tables-layout">
      <div class="card">
        <div class="section-head"><h3>Historique des Z de caisse</h3></div>
        <div class="table-wrap">
          <table class="responsive-table">
            <thead><tr><th>Ouverture</th><th>Attendu</th><th>Réel</th><th>Écart</th><th>Statut</th><th></th></tr></thead>
            <tbody>
              ${state.cashSessions.length === 0
      ? `<tr><td colspan="6">${emptyHtml('cash', 'Aucune session de caisse', 'L’historique des ouvertures et clôtures (rapports Z) apparaîtra ici.')}</td></tr>`
      : state.cashSessions
        .map(
          (s) => `<tr>
                          <td data-label="Ouverture">${esc(fmtDate(s.opened_at))}</td>
                          <td data-label="Attendu" class="mono">${s.expected_closing_amount !== null ? esc(fmtMoney(s.expected_closing_amount, cur)) : '—'}</td>
                          <td data-label="Réel" class="mono">${s.actual_closing_amount !== null ? esc(fmtMoney(s.actual_closing_amount, cur)) : '—'}</td>
                          <td data-label="Écart" class="mono">${s.difference_amount !== null ? esc(fmtMoney(s.difference_amount, cur)) : '—'}</td>
                          <td data-label="Statut">${statusBadge(s.status)}${s.auto_close_note ? `<div class="z-auto-note">${esc(s.auto_close_note)}</div>` : ''}</td>
                          <td data-label="Rapport Z"><button class="btn btn-outline btn-sm" data-cash-detail="${esc(s.id)}" type="button">Rapport Z</button></td>
                        </tr>`
        )
        .join('')
    }
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="section-head"><h3>Dépenses récentes (${state.expenses.length})</h3></div>
        <div class="table-wrap">
          <table class="responsive-table">
            <thead><tr><th>Catégorie</th><th>Montant</th><th>Payé avec</th><th>Motif</th><th>Auteur / Date</th></tr></thead>
            <tbody>
              ${state.expenses.length === 0
      ? `<tr><td colspan="5">${emptyHtml('cash', 'Aucune dépense enregistrée', 'Les dépenses (achats au marché, transport…) apparaîtront ici.')}</td></tr>`
      : state.expenses
        .map(
          (ex) => `<tr>
                          <td data-label="Catégorie"><strong>${esc(ex.category)}</strong></td>
                          <td data-label="Montant" class="mono">${esc(fmtMoney(ex.amount, cur))}</td>
                          <td data-label="Payé avec">${esc(expenseSourceLabel(ex.source))}</td>
                          <td data-label="Motif">${esc(ex.description)}${ex.has_receipt && canSeeReceipts() ? `<div><button type="button" class="btn btn-outline btn-sm" style="margin-top:4px;" data-expense-receipt="${esc(ex.id)}">Voir le reçu</button></div>` : ''}</td>
                          <td data-label="Date"><div>${esc(ex.author_name || '—')}</div><div class="muted-text" style="font-size:11px;">${esc(expenseDateText(ex))}</div></td>
                        </tr>`
        )
        .join('')
    }
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function bindCash() {
  const openForm = document.getElementById('cash-open-form');
  const openCashSession = async (openingAmount) => {
    await apiFetch('/api/cash/sessions/open', {
      method: 'POST',
      body: { openingAmount },
    });
    showToast('Session de caisse ouverte et enregistrée', 'success');
    await refreshAllData({ force: true });
  };
  openForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const openingAmount = parseFloat(document.getElementById('cash-opening-amount').value || '0');
    const cur = CURRENCY();
    // Fond inhabituellement élevé : simple confirmation (seuil selon la devise), jamais de blocage.
    if (needsCashOpeningConfirmation(openingAmount, cur)) {
      confirmActionModal({
        title: 'Confirmer le fond de caisse',
        message: `Vous allez ouvrir la caisse avec un fond initial de ${fmtMoney(openingAmount, cur)}. Ce montant dépasse ${fmtMoney(cashOpeningConfirmThreshold(cur), cur)} : vérifiez qu’il n’y a pas de zéro en trop. Confirmez-vous ce montant ?`,
        confirmLabel: 'Oui, ouvrir la caisse',
        variant: 'primary',
        onConfirm: () => openCashSession(openingAmount),
      });
      return;
    }
    await withFormSubmit(openForm, () => openCashSession(openingAmount));
  });

  document.getElementById('btn-export-current-z')?.addEventListener('click', () => {
    if (state.cashCurrent) openZReportModal(state.cashCurrent);
  });

  const expForm = document.getElementById('expense-create-form');
  const expSource = document.getElementById('exp-source');
  const expDate = document.getElementById('exp-date');
  const expHint = document.getElementById('exp-source-hint');
  const syncExpenseSource = () => {
    if (!expSource || !expDate) return;
    const isCash = expSource.value === 'cash';
    // L'argent de la caisse sort aujourd'hui ; les autres sources peuvent dater d'un autre jour.
    expDate.disabled = isCash;
    if (isCash) expDate.value = todayIsoDate();
    if (expHint) {
      expHint.textContent = isCash
        ? (state.cashCurrent ? 'Caisse : l’argent sort du tiroir aujourd’hui.' : 'La caisse est fermée : ouvrez-la ou choisissez une autre source.')
        : 'Cette dépense ne touche pas la caisse ni le rapport Z.';
    }
  };
  expSource?.addEventListener('change', syncExpenseSource);
  syncExpenseSource();
  document.querySelectorAll('[data-expense-receipt]').forEach((btn) => {
    btn.addEventListener('click', () => openExpenseReceipt(btn.dataset.expenseReceipt));
  });
  expForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await withFormSubmit(expForm, async () => {
      const source = expSource?.value || 'cash';
      const photo = document.getElementById('exp-photo')?.files?.[0] || null;
      const receipt = photo ? await compressReceiptPhoto(photo) : null;
      const res = await apiFetch('/api/cash/expenses', {
        method: 'POST',
        timeoutMs: receipt ? 45000 : 15000,
        body: {
          cashSessionId: source === 'cash' ? state.cashCurrent?.id : undefined,
          category: document.getElementById('exp-cat').value.trim(),
          amount: parseFloat(document.getElementById('exp-amount').value),
          description: document.getElementById('exp-desc').value.trim(),
          source,
          expenseDate: source === 'cash' ? undefined : (expDate?.value || undefined),
          receipt,
        },
      });
      if (res?.data) {
        const confirmed = {
          ...res.data,
          author_name: state.user?.full_name || '',
        };
        state.expenses = [confirmed, ...(state.expenses || []).filter((ex) => ex.id !== confirmed.id)];
      }
      showToast('Dépense enregistrée en base avec succès', 'success');
      await refreshAllData({ force: true });
    });
  });

  document.getElementById('cash-close-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const actualAmount = parseFloat(document.getElementById('cash-actual-amount').value);
    const cur = CURRENCY();
    confirmActionModal({
      title: 'Confirmer la clôture définitive de la caisse',
      message: `Vous êtes sur le point de clôturer la session de caisse avec un montant compté de ${fmtMoney(actualAmount, cur)}. Cette opération fige définitivement le rapport Z.`,
      confirmLabel: 'Clôturer la caisse',
      variant: 'danger',
      onConfirm: async () => {
        const res = await apiFetch(`/api/cash/sessions/${state.cashCurrent.id}/close`, {
          method: 'POST',
          body: { actualAmount },
        });
        const diff = parseFloat(res.data.difference_amount || 0);
        showToast(`Caisse clôturée (écart : ${fmtMoney(diff, cur)})`, 'success');
        await refreshAllData({ force: true });
        if (res.data?.zReport) {
          openZReportModal(res.data);
        }
      },
    });
  });

  document.querySelectorAll('[data-cash-detail]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch(`/api/cash/sessions/${btn.dataset.cashDetail}`);
        if (res.data?.zReport) {
          openZReportModal(res.data);
        }
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

// -------------------------------------------------------------
// DÉMO 1-CLIC COMPLÈTE VIA API RÉELLE
// -------------------------------------------------------------
async function runQuickDemo() {
  const btn = document.getElementById('btn-demo-quickstart');
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = 'Création en cours...';
  try {
    const reg = await apiFetch('/api/auth/demo', {
      skipAuth: true,
      method: 'POST',
    });
    setToken(reg.data.token);

    await refreshAllData();
    showToast('Espace démo initialisé avec succès !', 'success');
    showAppView();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

// -------------------------------------------------------------
// INITIALISATION GLOBALE
// -------------------------------------------------------------
function initBackNavigation() {
  if (!backNav) return;
  backNav.overlay('app-sidebar', {
    el: 'app-sidebar',
    isOpen: () => document.getElementById('app-sidebar')?.classList.contains('open'),
    close: () => toggleSidebar(false),
  });
  backNav.overlay('modal', { el: 'modal-backdrop', close: closeModal });
  backNav.overlay('auth-modal', {
    el: 'auth-modal-backdrop',
    close: () => {
      document.getElementById('auth-modal-backdrop')?.classList.add('hidden');
      document.body.style.overflow = '';
    },
  });
  backNav.overlay('lp-drawer', {
    el: 'lp-mobile-drawer',
    isOpen: () => document.getElementById('lp-mobile-drawer')?.classList.contains('is-open'),
    close: () => {
      document.getElementById('lp-mobile-drawer')?.classList.remove('is-open');
      document.getElementById('lp-burger')?.setAttribute('aria-expanded', 'false');
    },
  });
  backNav.onScreen(handleHistoryScreen);
  // Sur l'accueil du site avec une session ouverte (après « Retour ») : « Tester la démo » et « Connexion »
  // ramènent dans l'espace ouvert au lieu de créer une nouvelle démo ou de redemander le mot de passe.
  document.addEventListener(
    'click',
    (e) => {
      const trigger = e.target?.closest?.('[data-trigger-demo], #btn-demo-quickstart, [data-open-auth="login"]');
      if (!trigger || appShown || !getToken()) return;
      if (!document.getElementById('auth-view')?.contains(trigger)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      document.getElementById('lp-mobile-drawer')?.classList.remove('is-open');
      resumeAppFromSite(null);
    },
    true
  );
}

async function init() {
  installConnectionWatch({
    isActive: () => Boolean(getToken()) && !document.getElementById('app-view')?.classList.contains('hidden'),
    onLost: () => {
      persistPosCart();
      renderChrome();
    },
    onRestored: () => {
      state.connectionState = 'server_ok';
      state.networkError = null;
      clearNetworkRetryBanner();
      renderChrome();
      // « Connexion rétablie. » est dit par le bandeau lui-même (vert, au même endroit), pas par un message par-dessus l'écran.
      refreshAllData({ force: true });
    },
  });
  window.addEventListener('pagehide', persistPosCart);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistPosCart();
  });
  applyMotionPreference(); // Étape 3B : réglage de l’appareil ou option « Réduire les animations »
  initBackNavigation();
  setOnUnauthorized((reason) => {
    setToken(null);
    state.user = null;
    state.company = null;
    showAuthView();
    showToast(reason, 'warning');
  });

  document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchAuthTab(btn.dataset.authTab));
  });

  document.querySelectorAll('[data-route]').forEach((btn) => {
    btn.addEventListener('click', () => setRoute(btn.dataset.route));
  });

  // Boutons « aller à » (tableau de bord, états vides illustrés) : un seul écouteur pour tout le contenu
  document.getElementById('main-content')?.addEventListener('click', (e) => {
    const jump = e.target?.closest?.('[data-jump]');
    if (jump) setRoute(jump.dataset.jump);
  });
  document.getElementById('btn-mobile-menu')?.addEventListener('click', () => toggleSidebar());
  document.getElementById('sidebar-backdrop')?.addEventListener('click', () => toggleSidebar(false));

  document.getElementById('modal-close')?.addEventListener('click', closeModal);
  document.getElementById('modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });

  // Lecture seule : commandes d'écriture verrouillées à l'écran (le serveur refuse de toute façon).
  readOnlyLock = installReadOnlyLock({
    isActive: isSubscriptionReadOnlyMode,
    isExemptRoute: () => state.route === 'subscription',
    onBlocked: openReadOnlyBlockedModal,
    rootIds: ['main-content', 'modal-body'],
    mainRootId: 'main-content',
  });
  // Un 403 SUBSCRIPTION_EXPIRED_READ_ONLY passé malgré tout (état local en retard) : même fenêtre.
  window.addEventListener('restogest:subscription-read-only', () => {
    if (state.isDemo) return;
    const sub = state.subscriptionData?.subscription || state.subscriptionStatus;
    if (sub) sub.isReadOnly = true;
    else state.subscriptionStatus = { isReadOnly: true, status: 'expired' };
    renderChrome();
    openReadOnlyBlockedModal();
  });

  document.getElementById('btn-refresh-all')?.addEventListener('click', () => refreshAllData({ force: true, manual: true }));
  window.addEventListener('offline', () => {
    state.connectionState = 'internet_offline';
    renderChrome();
    applyAuthHealthBadge({ state: 'internet_offline' });
    if (getToken()) {
      showNetworkRetryBanner(
        'Votre appareil est hors ligne. Les ressources statiques restent affichées, mais les opérations de caisse et de synchronisation nécessitent Internet.',
        'internet_offline'
      );
    }
  });
  window.addEventListener('online', () => {
    loadHealth().then((diag) => {
      if (diag.ok && getToken()) {
        clearNetworkRetryBanner();
        renderChrome();
        showToast('Connexion Internet rétablie — serveur MyRestoGest joint.', 'success');
      }
    });
  });
  document.getElementById('btn-demo-quickstart')?.addEventListener('click', runQuickDemo);
  document.getElementById('btn-focus-client-login')?.addEventListener('click', () => {
    const panel = document.getElementById('client-auth-panel');
    const loginTab = document.querySelector('#auth-tabs [data-tab="login"]');
    if (loginTab) loginTab.click();
    if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => document.getElementById('login-email')?.focus(), 200);
  });

  const cashPillEl = document.getElementById('cash-status-pill');
  cashPillEl?.addEventListener('click', () => showDrawerAmount());
  cashPillEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      showDrawerAmount();
    }
  });

  document.getElementById('btn-toggle-qr-sound')?.addEventListener('click', () => {
    state.qrSoundEnabled = !state.qrSoundEnabled;
    const iconEl = document.getElementById('qr-sound-icon');
    const lblEl = document.getElementById('qr-sound-label');
    if (iconEl) iconEl.textContent = state.qrSoundEnabled ? '🔔' : '🔕';
    if (lblEl) lblEl.textContent = state.qrSoundEnabled ? 'Son QR : Actif' : 'Son QR : Muet';
    if (state.qrSoundEnabled) {
      playQrNotificationSound();
      showToast('Alerte sonore des commandes QR activée', 'info');
    } else {
      showToast('Alerte sonore des commandes QR désactivée', 'info');
    }
  });

  document.getElementById('btn-pin-switch')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/auth/terminal-staff');
      const members = res.data || [];
      if (members.length === 0) {
        openModal(
          'Changement rapide par code PIN',
          `<p class="muted-text" style="margin:0;">Aucun employé ne dispose encore d’un code PIN à 4 chiffres configuré. Le propriétaire peut définir un PIN pour chaque serveur ou caissier depuis <strong>Équipe &amp; Employés</strong>.</p>`
        );
        return;
      }
      openModal(
        'Changement rapide (Code PIN 4 chiffres)',
        `<form id="pin-switch-form" class="form-stack">
          <div class="field">
            <label for="pin-switch-user">Membre de l’équipe</label>
            <select id="pin-switch-user" data-field="targetUserId" required>
              ${members
                .map(
                  (m) =>
                    `<option value="${esc(m.id)}" ${m.isLocked ? 'disabled' : ''}>${esc(m.fullName)} — ${esc(roleLabel(m.roleName))}${m.isLocked ? ' (Bloqué 5 min)' : ''}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label for="pin-switch-code">Code PIN (4 chiffres)</label>
            <input id="pin-switch-code" data-field="pin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" minlength="4" required placeholder="••••" autocomplete="off" />
          </div>
          <button type="submit" class="btn btn-primary btn-full">Basculer de session</button>
        </form>`
      );
      const pinForm = document.getElementById('pin-switch-form');
      pinForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        await withFormSubmit(pinForm, async () => {
          const targetUserId = document.getElementById('pin-switch-user').value;
          const pin = document.getElementById('pin-switch-code').value.trim();
          const sw = await apiFetch('/api/auth/pin-switch', {
            method: 'POST',
            ignoreUnauthorized: true,
            body: { targetUserId, pin },
          });
          setToken(sw.data.token);
          state.activeSale = null;
          state.draftCart = createEmptyDraftCart();
          state.lastPosReceipt = null;
          if (sw.data.role) {
            state.role = sw.data.role;
            // Étape 3 : menu et accueil du nouveau compte (recalculés par /me juste après).
            state.nav = null;
            state.homeRoute = sw.data.role.defaultRoute || null;
            state.mustChangePassword = sw.data.mustChangePassword === true;
            state.route = getPreferredRoute();
          }
          closeModal();
          showToast(`Session basculée sur ${sw.data.user.fullName} (${sw.data.role.name})`, 'success');
          await refreshAllData({ force: true });
          showAppView();
        });
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Polling léger dédié aux commandes QR et appels serveur (toutes les 6s sans écraser les formulaires)
  let qrPollBusy = false;
  setInterval(async () => {
    const modalOpen = !document.getElementById('modal-backdrop')?.classList.contains('hidden');
    if (
      qrPollBusy ||
      !getToken() ||
      document.hidden ||
      state.isRefreshing ||
      modalOpen ||
      !can(['qr_orders:read', 'tables:read'])
    ) {
      return;
    }
    qrPollBusy = true;
    try {
      const res = await apiFetch('/api/qr/orders?limit=60', { ignoreUnauthorized: true });
      const payload = res?.data;
      if (!payload) return;
      const incomingOrders = payload.orders || [];
      const incomingReqs = payload.serviceRequests || [];
      const receivedIds = incomingOrders.filter((o) => o.status === 'received').map((o) => o.id);
      if (state.knownQrOrderIds !== null && state.qrSoundEnabled) {
        const hasBrandNew = receivedIds.some((id) => !state.knownQrOrderIds.has(id));
        if (hasBrandNew) {
          playQrNotificationSound();
          showToast('🔔 Nouvelle commande QR reçue depuis une table !', 'info');
        }
      }
      const prevSig = JSON.stringify((state.qrOrders || []).map((o) => `${o.id}:${o.status}:${o.payment_status}`)) + '|' + (state.qrServiceRequests || []).length;
      const nextSig = JSON.stringify(incomingOrders.map((o) => `${o.id}:${o.status}:${o.payment_status}`)) + '|' + incomingReqs.length;
      if (state.knownQrOrderIds !== null) noteOrderChanges(state.qrOrders, incomingOrders);
      state.knownQrOrderIds = new Set(receivedIds);
      state.qrOrders = incomingOrders;
      state.qrServiceRequests = incomingReqs;

      const badgeEl = document.getElementById('qr-pending-badge');
      const pendingCount = receivedIds.length + incomingReqs.length;
      if (badgeEl) {
        badgeEl.textContent = String(pendingCount);
        badgeEl.classList.toggle('hidden', pendingCount === 0);
      }

      if (prevSig !== nextSig && ['qr-orders', 'tables'].includes(state.route) && !isUserActivelyEditingForm()) {
        renderRoute();
      }
    } catch {
      // silencieux
    } finally {
      qrPollBusy = false;
    }
  }, 6000);

  setInterval(() => {
    const modalOpen = !document.getElementById('modal-backdrop')?.classList.contains('hidden');
    if (getToken() && !document.hidden && !state.isRefreshing && !modalOpen && !isUserActivelyEditingForm()) {
      refreshAllData({ silent: true });
    }
  }, 25000);

  document.getElementById('btn-forgot-password')?.addEventListener('click', () => {
    openModal(
      'Mot de passe oublié ?',
      `
        <form id="forgot-password-form" class="form-stack">
          <p class="muted-text">Saisissez l'adresse e-mail de votre compte gérant pour recevoir un lien sécurisé de réinitialisation.</p>
          <div class="field">
            <label>Adresse e-mail professionnelle</label>
            <input id="forgot-email" data-field="email" type="email" required placeholder="nom@exemple.com" />
          </div>
          <button type="submit" class="btn btn-primary btn-full">Envoyer les instructions</button>
        </form>
      `
    );
    document.getElementById('forgot-password-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await apiFetch('/api/auth/forgot-password', {
          skipAuth: true,
          method: 'POST',
          body: { email: document.getElementById('forgot-email').value },
        });
        closeModal();
        showToast(res.message || 'Instructions envoyées par e-mail', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.getElementById('btn-logout')?.addEventListener('click', async () => {
    clearPosCart(state.company?.id, state.user?.id);
    try {
      await apiFetch('/api/auth/logout', { method: 'POST', ignoreUnauthorized: true });
    } catch {
      // ignore if already revoked
    }
    setToken(null);
    state.user = null;
    state.company = null;
    state.role = { code: 'owner', name: 'Propriétaire', isOwner: true, defaultRoute: 'dashboard', permissions: { all: true } };
    state.route = 'dashboard';
    state.isDemo = false;
    applyMeProfile({});
    state.cc = null;
    state.activeSale = null;
    state.draftCart = createEmptyDraftCart();
    state.posProducts = [];
    state.lastPosReceipt = null;
    state.isPosSubmitting = false;
    state.posTenderedOverride = null;
    state.activePurchase = null;
    state.staffMembers = [];
    state.staffActivity = [];
    state.customers = [];
    toggleSidebar(false);
    showAuthView();
    showToast('Déconnecté en toute sécurité', 'success');
  });

  document.getElementById('login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('button[type="submit"]');
    const prevLabel = submitBtn?.textContent;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Connexion en cours...';
    }
    try {
      const res = await apiFetch('/api/auth/login', {
        skipAuth: true,
        method: 'POST',
        body: {
          email: document.getElementById('login-email').value,
          password: document.getElementById('login-password').value,
        },
      });
      setToken(res.data.token);
      if (res.data.role) {
        state.role = res.data.role;
      }
      state.isDemo = Boolean(res.data.isDemo);
      state.mustChangePassword = res.data.mustChangePassword === true;
      state.homeRoute = res.data.role?.defaultRoute || null;
      state.nav = null;
      state.route = getPreferredRoute();
      await refreshAllData({ force: true });
      showToast(`Connexion réussie (${state.role?.name || 'Espace'}) !`, 'success');
      showAppView();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = prevLabel || 'Se connecter à mon espace';
      }
    }
  });

  document.getElementById('reg-country')?.addEventListener('change', (e) => {
    const sel = e.target;
    const opt = sel.options[sel.selectedIndex];
    const curInp = document.getElementById('reg-currency');
    if (curInp && opt?.dataset?.currency) {
      curInp.value = opt.dataset.currency;
    }
    // Exemple de numéro WhatsApp avec l'indicatif du pays choisi
    const wa = document.getElementById('reg-whatsapp');
    if (wa) wa.placeholder = phoneExample({ country_code: sel.value, currency: opt?.dataset?.currency });
  });

  document.getElementById('register-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('button[type="submit"]');
    const prevLabel = submitBtn?.textContent;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Création en cours...';
    }
    try {
      const acceptCheckbox = document.getElementById('reg-accept-terms');
      if (!acceptCheckbox || !acceptCheckbox.checked) {
        showToast(
          "Vous devez accepter les Conditions Générales d'Utilisation (CGU) et les Conditions Générales de Vente (CGV) pour créer votre compte.",
          'warning'
        );
        return;
      }

      const countrySelect = document.getElementById('reg-country');
      const countryCode = countrySelect ? countrySelect.value : 'SN';
      const selectedOpt = countrySelect ? countrySelect.options[countrySelect.selectedIndex] : null;
      const currency =
        selectedOpt?.dataset?.currency || document.getElementById('reg-currency')?.value || 'XOF';

      const res = await apiFetch('/api/auth/register', {
        skipAuth: true,
        method: 'POST',
        body: {
          companyName: document.getElementById('reg-company').value,
          businessType: document.getElementById('reg-type').value,
          countryCode,
          currency,
          fullName: document.getElementById('reg-fullname').value,
          email: document.getElementById('reg-email').value,
          whatsappPhone: document.getElementById('reg-whatsapp')?.value?.trim() || null,
          tableCount: Math.max(0, Math.min(40, parseInt(document.getElementById('reg-tables')?.value || '0', 10) || 0)),
          password: document.getElementById('reg-password').value,
          acceptTerms: true,
          acceptCgu: true,
          acceptCgv: true,
          cguVersion: '2026-11-21',
          cgvVersion: '2026-11-21',
          privacyPolicyVersion: '2026-11-21',
        },
      });
      setToken(res.data.token);
      state.route = 'dashboard';
      await refreshAllData();
      showToast('Établissement créé avec succès !', 'success');
      showAppView();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = prevLabel || 'Créer mon espace MyRestoGest';
      }
    }
  });

  // Charger l'état serveur et les pays en arrière-plan sans bloquer l'affichage immédiat de l'accueil
  loadHealth().catch(() => {});
  apiFetch('/api/subscriptions/plans/public', { skipAuth: true, ignoreUnauthorized: true })
    .then((pubRes) => {
      const countries = pubRes?.data?.countries || [];
      const countrySel = document.getElementById('reg-country');
      if (countrySel && countries.length > 0) {
        countrySel.innerHTML = countries
          .map(
            (c) =>
              // Libellé affiché « FCFA » (jamais le code ISO « XOF ») ; la valeur envoyée reste le code ISO
              `<option value="${esc(c.code)}" data-currency="${esc(c.currency_code)}">${esc(c.name)} (${esc(currencyLabel(c.currency_code))} • ${esc(c.dial_code)})</option>`
          )
          .join('');
        const curInp = document.getElementById('reg-currency');
        if (curInp) curInp.value = countries[0].currency_code || 'XOF';
      }
    })
    .catch(() => {
      // fallback to static options
    });

  // P2.2 : Enregistrement discret du Service Worker (shell statique uniquement, jamais de fausses ventes hors-ligne)
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  installUpdateBanner();

  // P2.1 : Si l'URL contient ?resetToken=..., ouvrir le formulaire réel de réinitialisation de mot de passe
  const urlResetToken = new URLSearchParams(window.location.search).get('resetToken');
  if (urlResetToken && urlResetToken.trim().length >= 16) {
    setTimeout(() => {
      openModal(
        'Nouveau mot de passe',
        `<form id="complete-reset-pw-form" class="form-stack">
          <p class="muted-text" style="margin:0;">Choisissez un nouveau mot de passe d’au moins 8 caractères pour votre compte MyRestoGest.</p>
          <div class="field">
            <label for="reset-new-pw">Nouveau mot de passe</label>
            <input id="reset-new-pw" data-field="newPassword password" type="password" minlength="8" required autocomplete="new-password" />
          </div>
          <div class="field">
            <label for="reset-confirm-pw">Confirmer le mot de passe</label>
            <input id="reset-confirm-pw" type="password" minlength="8" required autocomplete="new-password" data-match="#reset-new-pw" data-match-message="Les deux mots de passe ne correspondent pas." />
          </div>
          <button type="submit" class="btn btn-primary btn-full">Enregistrer le nouveau mot de passe</button>
        </form>`
      );
      document.getElementById('complete-reset-pw-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const pw1 = document.getElementById('reset-new-pw').value;
        const pw2 = document.getElementById('reset-confirm-pw').value;
        if (pw1 !== pw2) {
          showToast('Les deux mots de passe ne correspondent pas.', 'warning');
          return;
        }
        try {
          const res = await apiFetch('/api/auth/reset-password', {
            method: 'POST',
            skipAuth: true,
            body: { token: urlResetToken.trim(), newPassword: pw1 },
          });
          closeModal();
          const cleanUrl = new URL(window.location.href);
          cleanUrl.searchParams.delete('resetToken');
          window.history.replaceState({}, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
          showToast(res.message || 'Mot de passe mis à jour. Vous pouvez vous connecter.', 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    }, 150);
  }

  // Vérifier silencieusement si un cookie de session HttpOnly est actif
  try {
    const meRes = await retryUntilConnected(() => apiFetch('/api/auth/me', { ignoreUnauthorized: true }), isConnectionLossError);
    if (meRes?.data?.user) {
      setToken('cookie-session');
      if (meRes.data.role) state.role = meRes.data.role;
      state.isDemo = Boolean(meRes.data.isDemo);
      applyMeProfile(meRes.data);
      // Panier de la caisse gardé avant un rechargement (coupure, fermeture) : retrouvé tel quel, clé anti-doublon comprise.
      const savedCart = loadPosCart(meRes.data.company?.id, meRes.data.user?.id);
      if (savedCart && !(state.draftCart?.items || []).length) {
        state.draftCart = { ...createEmptyDraftCart(), ...savedCart };
        setTimeout(() => showToast('Panier de la caisse retrouvé : vérifiez-le, puis encaissez.', 'info', { duration: 7000 }), 1200);
      }
      // Actualisation sur l'accueil du site atteint par « Retour » : on y reste, la session reste ouverte.
      if (backNav?.current()?.rg === 'site' && backNav.current().keep === true) {
        showSiteKeepingSession();
        return;
      }
      // Actualisation : retour sur l'écran où l'on était (s'il est toujours permis), sinon l'accueil de l'espace
      const histRoute = backNav?.current()?.rg === 'app' ? backNav.current().route : null;
      const back = histRoute || savedRoute();
      state.route = back && !state.mustChangePassword && canAccessRoute(back) ? back : getPreferredRoute();
      await refreshAllData({ force: true });
      showAppView();
      return;
    }
  } catch {
    setToken(null);
  }
  showAuthView();
}

init();

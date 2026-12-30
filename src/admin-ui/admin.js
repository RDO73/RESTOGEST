import { currencyLabel, esc, fmtDate, fmtMoney, showToast } from '/js/api.js';
import '/js/form-errors.js';
import { setPasswordVisibility } from '/js/password-toggle.js';
import {
  renderJournalPage,
  renderSecurityPage,
  saFetch,
  setAuthLostHandler,
  showView,
  startEnrollment,
} from '/admin-core.js?v=20261216-pilotage';

/**
 * Super-Admin lot 2 — poste de pilotage quotidien.
 * Pages : Accueil (tableau de bord), À valider, Clients (recherche), fiche client, Journal, Tarifs et paiements, Sécurité.
 * Adresses : #accueil, #a-valider, #clients, #client=<id>, #journal, #tarifs, #securite.
 * Aucune donnée interne d'un restaurant (ventes, caisse, stock, clients, journal, employés nommés) n'est affichée.
 */

// Nettoyage de l'ancien jeton localStorage (migration vers cookie HttpOnly)
try {
  localStorage.removeItem('restogest_super_admin_token');
} catch {
  // ignore
}

// Droits par rôle (miroir de src/admin/config.ts) : sert seulement à masquer des boutons ; le serveur décide.
const ROLE_PERMS = {
  owner: ['*'],
  support: ['clients:read', 'clients:suspend', 'demo:create', 'journal:read', 'security:self'],
  accounting: ['clients:read', 'finance:read', 'payments:decide', 'journal:read', 'security:self'],
  read_only: ['clients:read', 'finance:read', 'journal:read', 'security:self'],
};

const state = {
  authenticated: false,
  role: 'read_only',
  page: 'home',
  dashboard: null,
  pending: [],
  search: { q: '', status: '', country: '', plan: '', tests: 'show', page: 1 },
  results: null,
  sheet: null,
  sheetId: null,
  overview: null,
  view: null, // conteneur de la page ouverte
  lastCreatedDemo: null,
};

function can(perm) {
  const perms = ROLE_PERMS[state.role] || [];
  return perms.includes('*') || perms.includes(perm);
}
const canSeePending = () => can('payments:decide');
const canFinance = () => can('finance:read');

// ---------------------------------------------------------------------------------------------
// Libellés
// ---------------------------------------------------------------------------------------------
const CATEGORY_LABELS = {
  active: 'Actif',
  trial: 'Essai',
  expired: 'Expiré',
  suspended: 'Suspendu',
  pending_payment: 'En attente de paiement',
};
const TX_LABELS = { pending: 'En attente', confirmed: 'Validé', failed: 'Refusé', refunded: 'Remboursé', initiated: 'Commencé', abandoned: 'Abandonné' };
const PERIOD_LABELS = { monthly: 'mensuel', quarterly: 'trimestriel', semiannual: 'semestriel', yearly: 'annuel' };
const PLAN_LABELS = { ESSENTIEL: 'Essentiel', PRO: 'Pro', ENTREPRISE: 'Entreprise' };
const ACTION_LABELS = {
  'client.trial_extended': 'Essai prolongé',
  'client.days_offered': 'Jours offerts',
  'client.plan_changed': 'Formule changée',
  'client.suspended': 'Établissement suspendu',
  'client.reactivated': 'Établissement réactivé',
  'client.country_unlocked': 'Changement de pays autorisé',
  'client.note_added': 'Note ajoutée',
  'client.note_hidden': 'Note masquée',
  'client.test_marked': 'Marqué comme compte de test',
  'client.test_unmarked': 'Marque de test retirée',
  'finance.transaction.confirmed': 'Paiement validé',
  'finance.transaction.rejected': 'Paiement refusé',
  'finance.transaction.refunded': 'Paiement remboursé',
  'finance.subscription.status': 'Abonnement modifié (écran avancé)',
  'establishment.status': 'Statut de l’établissement modifié',
};

const plural = (n, word) => `${n || 0} ${word}${(n || 0) > 1 ? 's' : ''}`;
const flag = (cc) => (cc === 'GN' ? '🇬🇳' : '🇸🇳');
const countryName = (cc) => (cc === 'GN' ? 'Guinée' : 'Sénégal');
const planLabel = (code) => PLAN_LABELS[String(code || '').toUpperCase()] || code || '—';
const periodLabel = (p) => PERIOD_LABELS[p] || p || '';
const fmtDay = (iso) => (iso ? new Date(iso).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '—');

function methodLabel(m) {
  const v = String(m || '').toLowerCase();
  if (v.includes('wave')) return '🌊 Wave';
  if (v.includes('orange')) return '🟠 Orange Money';
  if (v.includes('free')) return '📱 Free Money';
  if (v.includes('mtn') || v.includes('momo')) return '📱 MTN MoMo';
  if (v.includes('transfer') || v.includes('virement')) return '🏦 Virement';
  if (v.includes('card') || v.includes('carte') || v.includes('uba')) return '💳 Carte';
  if (v.includes('cash') || v.includes('espece')) return '💵 Espèces';
  return `💳 ${m || 'Autre'}`;
}

function ago(iso) {
  if (!iso) return '';
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 1) return 'à l’instant';
  if (min < 60) return `il y a ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `il y a ${h} h`;
  return `il y a ${Math.round(h / 24)} j`;
}

function categoryPill(cat) {
  const cls = cat === 'active' ? 'status-open' : cat === 'trial' || cat === 'pending_payment' ? 'status-pending' : 'status-closed';
  return `<span class="status-pill ${cls}">${esc(CATEGORY_LABELS[cat] || cat || '—')}</span>`;
}
/** Livraison 3 : badge gris des comptes marqués « test » par l'administrateur. */
const testBadge = (isTest) => (isTest ? ' <span class="pa-test-badge" data-pa-test-badge title="Compte marqué comme compte de test : il n’est pas compté dans l’Accueil">Test</span>' : '');

function txPill(status) {
  const cls = status === 'confirmed' ? 'status-open' : status === 'pending' ? 'status-pending' : 'status-closed';
  return `<span class="status-pill ${cls}">${esc(TX_LABELS[status] || status)}</span>`;
}

// ---------------------------------------------------------------------------------------------
// Fenêtre (formulaires d'action)
// ---------------------------------------------------------------------------------------------
function openSaModal(title, html) {
  const titleEl = document.getElementById('sa-modal-title');
  const bodyEl = document.getElementById('sa-modal-body');
  if (titleEl) titleEl.textContent = title;
  if (bodyEl) bodyEl.innerHTML = html;
  document.querySelector('#sa-modal-backdrop .pa-modal-card')?.classList.remove('pa-modal-wide');
  document.getElementById('sa-modal-backdrop')?.classList.remove('hidden');
  return bodyEl;
}

function closeSaModal() {
  document.getElementById('sa-modal-backdrop')?.classList.add('hidden');
  const bodyEl = document.getElementById('sa-modal-body');
  if (bodyEl) bodyEl.innerHTML = '';
}

function reportError(err) {
  if (err?.code === 'ADMIN_ACTION_CANCELLED') {
    showToast(err.message, 'info');
    return;
  }
  showToast(err?.message || 'Erreur', 'error');
}

/** Champ « motif » commun : choix rapides + texte libre (4 caractères au moins). */
function reasonField(id, quick = []) {
  return `
    <div class="field">
      <label for="${id}">Motif (obligatoire)</label>
      ${quick.length ? `<div class="pa-chips" style="margin-bottom:6px;">${quick.map((q) => `<button type="button" class="pa-chip" data-pa-quick="${esc(q)}">${esc(q)}</button>`).join('')}</div>` : ''}
      <textarea id="${id}" rows="2" maxlength="300" required minlength="4" placeholder="Pourquoi ? (visible dans le journal)"></textarea>
    </div>`;
}

function wireQuickReasons(body, inputId) {
  body.querySelectorAll('[data-pa-quick]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const input = body.querySelector(`#${inputId}`);
      if (input) input.value = chip.dataset.paQuick;
      body.querySelectorAll('[data-pa-quick]').forEach((c) => c.classList.toggle('active', c === chip));
    });
  });
}

function readReason(body, inputId) {
  const v = body.querySelector(`#${inputId}`)?.value.trim() || '';
  if (v.length < 4) {
    showToast('Indiquez un motif (4 caractères au moins).', 'error');
    body.querySelector(`#${inputId}`)?.focus();
    return null;
  }
  return v;
}

// ---------------------------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------------------------
const PAGE_TITLES = {
  home: 'Accueil',
  pending: 'Paiements à valider',
  clients: 'Clients',
  client: 'Fiche client',
  journal: 'Journal administrateur',
  tarifs: 'Tarifs et paiements',
  security: 'Sécurité du compte',
};
const PAGE_HASH = { home: '#accueil', pending: '#a-valider', clients: '#clients', journal: '#journal', tarifs: '#tarifs', security: '#securite' };

function pageFromHash(hash) {
  const m = /^#client=([0-9a-f-]{36})$/i.exec(hash || '');
  if (m) return { page: 'client', id: m[1] };
  const entry = Object.entries(PAGE_HASH).find(([, h]) => h === hash);
  return { page: entry ? entry[0] : 'home', id: null };
}

function updateNav() {
  const active = state.page === 'client' ? 'clients' : state.page;
  document.querySelectorAll('[data-pa-nav]').forEach((b) => {
    b.classList.toggle('active', b.dataset.paNav === active);
    if (b.dataset.paNav === active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  document.querySelectorAll('[data-pa-need]').forEach((b) => {
    const need = b.dataset.paNeed;
    const ok = need === 'pending' ? canSeePending() : need === 'finance' ? canFinance() : true;
    b.classList.toggle('hidden', !ok);
  });
  const nav = document.querySelector('.pa-bottomnav');
  if (nav) nav.style.setProperty('--pa-nav-cols', String(nav.querySelectorAll('button:not(.hidden)').length));
  const title = document.getElementById('pa-page-title');
  if (title) title.textContent = state.page === 'client' && state.sheet ? state.sheet.establishment.name : PAGE_TITLES[state.page] || '';
  document.title = `${PAGE_TITLES[state.page] || 'Administration'} — MyRestoGest Admin`;
}

/** Compteur « À valider » : rouge dès qu'un paiement attend depuis plus de 24 heures (lot 2 suite, livraison 1). */
function setPendingCount(n, late = 0) {
  document.querySelectorAll('[data-pa-pending-count]').forEach((el) => {
    el.textContent = String(n);
    el.classList.toggle('zero', !n);
    el.classList.toggle('late', late > 0);
    if (late > 0) el.setAttribute('title', `${n} à valider, dont ${late} en retard (plus de 24 heures)`);
    else el.removeAttribute('title');
  });
}

const overdueOf = (list) => (list || []).filter((p) => p.overdue);
const daysText = (n) => (n <= 1 ? '1 jour' : `${n} jours`);

/** Bandeau rouge de l'Accueil : paiements en attente depuis plus de 24 heures, avec un bouton qui y mène. */
function overdueBanner(list) {
  const late = overdueOf(list);
  if (!late.length) return '';
  const oldest = Math.max(1, ...late.map((p) => p.waitingDays || 1));
  const title = late.length === 1
    ? `1 paiement attend depuis ${daysText(oldest)}`
    : `${late.length} paiements attendent depuis plus de 24 heures (le plus ancien depuis ${daysText(oldest)})`;
  return `
    <div class="pa-alert-overdue" role="alert" data-pa-overdue-banner>
      <div class="pa-alert-overdue-text">
        <strong><span aria-hidden="true">⚠</span> ${esc(title)}</strong>
        <span>Vérifiez la réception sur Wave ou Orange Money, puis validez ou refusez.</span>
      </div>
      <button type="button" class="btn btn-danger" data-pa-nav="pending">Voir les paiements à valider</button>
    </div>`;
}

/** Après la connexion, sur une autre page que l'Accueil ou « À valider » : le compteur est quand même à jour. */
async function refreshPendingCount() {
  if (!canSeePending()) return;
  try {
    const list = (await saFetch('/api/admin/payments/pending')).data || [];
    setPendingCount(list.length, overdueOf(list).length);
  } catch {
    // le compteur sera mis à jour à la prochaine ouverture de l'Accueil
  }
}

async function go(page, id = null, { replace = false } = {}) {
  const hash = page === 'client' ? `#client=${id}` : PAGE_HASH[page] || '#accueil';
  if (location.hash !== hash) history[replace ? 'replaceState' : 'pushState'](null, '', hash);
  await openPage(page, id);
}

async function openPage(page, id = null) {
  const main = document.getElementById('admin-main-content');
  if (!main || !state.authenticated) return;
  // Chaque page a son propre conteneur : une réponse tardive de la page quittée s'affiche dans un
  // conteneur détaché (invisible) au lieu d'écraser la page ouverte.
  const root = document.createElement('div');
  root.className = 'pa-main';
  main.replaceChildren(root);
  state.view = root;
  closeMore();
  if ((page === 'pending' && !canSeePending()) || (page === 'tarifs' && !canFinance())) page = 'home';
  state.page = page;
  if (page !== 'client') state.sheet = null;
  updateNav();
  window.scrollTo(0, 0);
  if (page === 'security') return renderSecurityPage(root);
  if (page === 'journal') return renderJournalPage(root);
  if (page === 'pending') return loadPending();
  if (page === 'clients') return loadClients();
  if (page === 'client') return loadSheet(id);
  if (page === 'tarifs') return loadTarifs();
  return loadDashboard();
}

const isStale = (root) => root !== state.view;

function loading(text) {
  const root = state.view;
  if (root) root.innerHTML = `<div class="card"><p class="muted-text" role="status">${esc(text)}</p></div>`;
  return root;
}

// ---------------------------------------------------------------------------------------------
// Paiements à valider (cartes, partagées par l'accueil et la page dédiée)
// ---------------------------------------------------------------------------------------------
function paymentCard(p) {
  return `
    <div class="pa-card-item${p.overdue ? ' pa-overdue' : ''}" data-pa-tx="${esc(p.id)}">
      ${p.overdue ? `<span class="pa-late">en retard : ${esc(String(Math.max(1, p.waitingDays || 1)))} j</span>` : ''}
      <div class="pa-row">
        <strong>${esc(methodLabel(p.paymentMethod))}</strong>
        <span class="pa-amount">${p.amount === null ? '—' : esc(fmtMoney(p.amount, p.currency))}</span>
      </div>
      <div class="pa-row">
        <span><button type="button" class="pa-link" data-pa-open-client="${esc(p.companyId)}">${esc(p.companyName)} ${flag(p.countryCode)}</button>${testBadge(p.isTest)}</span>
        <span class="pa-meta">${esc(planLabel(p.planCode))} ${esc(periodLabel(p.billingPeriod))}</span>
      </div>
      <div class="pa-meta">
        Réf. client : <strong class="mono">${esc(p.clientReference || '—')}</strong> · ${esc(p.transactionRef)}
      </div>
      <div class="pa-meta">
        ${p.payerName || p.payerPhone ? `Payeur : ${esc([p.payerName, p.payerPhone].filter(Boolean).join(', '))} · ` : ''}envoyé ${esc(ago(p.createdAt))}
      </div>
      ${p.proofNote ? `<div class="pa-meta">Note : ${esc(p.proofNote)}</div>` : ''}
      <div class="pa-actions">
        <button type="button" class="btn btn-outline btn-sm" data-pa-reject="${esc(p.id)}">Refuser</button>
        <button type="button" class="btn btn-success btn-sm" data-pa-confirm="${esc(p.id)}">Valider ✓</button>
      </div>
    </div>`;
}

function paymentSummary(p, title) {
  return {
    title,
    lines: [
      `${p.companyName} · ${planLabel(p.planCode)} ${periodLabel(p.billingPeriod)}`,
      `${p.amount === null ? '' : fmtMoney(p.amount, p.currency)} · ${methodLabel(p.paymentMethod).replace(/^\S+\s/, '')} · ${p.clientReference || p.transactionRef}`,
    ],
  };
}

async function confirmPayment(p) {
  try {
    await saFetch(`/api/admin/finance/transactions/${encodeURIComponent(p.id)}/confirm`, {
      method: 'POST',
      body: {},
      confirmSummary: paymentSummary(p, 'Valider ce paiement ?'),
    });
    showToast(`Paiement validé : ${p.companyName} est activé.`, 'success');
    await openPage(state.page, state.sheetId);
  } catch (err) {
    reportError(err);
  }
}

// ---------------------------------------------------------------------------------------------
// Livraison 2 : fenêtre de comparaison avant de valider ou de refuser
// ---------------------------------------------------------------------------------------------
async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* le texte reste sélectionnable à l'écran */ }
    ta.remove();
  }
  showToast(`Copié : ${value}`, 'success');
}

function reviewRow(label, value, { copy = null, mono = false, strong = false, nowrap = false } = {}) {
  const shown = value === null || value === undefined || value === '' ? '—' : String(value);
  const text = strong ? `<strong>${esc(shown)}</strong>` : esc(shown);
  return `<div class="pa-rv-row">
      <span class="pa-rv-label">${esc(label)}</span>
      <span class="pa-rv-value${mono ? ' mono' : ''}${nowrap ? ' pa-rv-nowrap' : ''}">${text}</span>
      ${copy ? `<button type="button" class="btn btn-outline btn-sm pa-rv-copy" data-pa-copy="${esc(copy)}" aria-label="Copier : ${esc(label)}">Copier</button>` : '<span></span>'}
    </div>`;
}

function reviewColumns(r) {
  const d = r.declared;
  const e = r.expected;
  const money = (n) => fmtMoney(n, r.currency);
  const match = r.amountsMatch
    ? '<div class="pa-rv-match ok" data-pa-rv-match="ok">✓ Le montant annoncé correspond au prix de la formule. Vérifiez maintenant la réception sur votre téléphone.</div>'
    : `<div class="pa-rv-match ko" data-pa-rv-match="ko" role="alert">⚠ Écart de ${esc(money(Math.abs(r.difference)))} : le montant annoncé est ${r.difference > 0 ? 'plus élevé' : 'plus bas'} que le prix attendu.</div>`;
  return `<div class="pa-rv-grid">
      <section class="pa-rv-col" aria-label="Déclaré par le client">
        <h4>Déclaré par le client</h4>
        ${reviewRow('Montant', money(d.amount), { copy: String(Math.round(d.amount)), strong: true, nowrap: true })}
        ${reviewRow('Moyen', d.methodName)}
        ${reviewRow('Référence', d.reference, { copy: d.reference, mono: true, strong: true })}
        ${reviewRow('Numéro du payeur', d.payerPhone, { copy: d.payerPhone, mono: true })}
        ${d.payerName ? reviewRow('Nom du payeur', d.payerName) : ''}
        ${d.note ? reviewRow('Note', d.note) : ''}
        ${reviewRow('Envoyé', ago(d.createdAt))}
      </section>
      <section class="pa-rv-col pa-rv-expected" aria-label="Ce que vous attendez">
        <h4>Ce que vous attendez</h4>
        ${reviewRow('Formule', `${e.planName} (${e.periodName})`)}
        ${reviewRow(e.priceSource === 'grid' ? 'Prix de la formule' : 'Prix au moment de la demande', money(e.formulaPrice), { nowrap: true })}
        ${e.setupFee > 0 ? reviewRow('Mise en route', `+ ${money(e.setupFee)}`) : ''}
        ${e.discount > 0 ? reviewRow(`Remise${e.promoCode ? ` (${e.promoCode})` : ''}`, `− ${money(e.discount)}`) : ''}
        ${reviewRow('À recevoir', money(e.total), { copy: String(Math.round(e.total)), strong: true, nowrap: true })}
        ${reviewRow('Sur le numéro', e.receptionNumber ? `${e.receptionNumber}${e.receptionLabel ? ` (${e.receptionLabel})` : ''}` : 'non renseigné', { copy: e.receptionNumber, mono: Boolean(e.receptionNumber) })}
      </section>
    </div>
    ${match}`;
}

const REJECT_NOTICE_TEXT = {
  sent: 'Paiement refusé. Le restaurant est prévenu sur son écran Abonnement et par e-mail.',
  test_account: 'Paiement refusé. Compte de test : aucun e-mail envoyé.',
};

async function openPaymentReview(p, mode = 'validate') {
  const body = openSaModal(mode === 'reject' ? 'Refuser ce paiement' : 'Vérifier ce paiement', '<p class="muted-text" role="status">Chargement du paiement…</p>');
  document.querySelector('#sa-modal-backdrop .pa-modal-card')?.classList.add('pa-modal-wide');
  let review;
  try {
    review = (await saFetch(`/api/admin/payments/${encodeURIComponent(p.id)}/review`)).data;
  } catch (err) {
    closeSaModal();
    reportError(err);
    return;
  }
  if (!body || !body.isConnected) return;
  renderPaymentReview(body, p, review, mode);
}

function renderPaymentReview(body, p, r, mode) {
  const titleEl = document.getElementById('sa-modal-title');
  if (titleEl) titleEl.textContent = mode === 'reject' ? 'Refuser ce paiement' : 'Vérifier ce paiement';
  const head = `<div class="pa-confirm-summary"><strong>${esc(r.companyName)} ${flag(r.countryCode)}</strong>${esc(r.transactionRef)}</div>`;
  if (mode === 'validate') {
    body.innerHTML = `
      <div class="form-stack pa-review" data-pa-review="validate">
        ${head}
        ${reviewColumns(r)}
        <label class="pa-rv-check"><input type="checkbox" id="pa-rv-checked" /><span>J’ai vérifié la réception sur ${esc(r.declared.methodName)} : bon montant, bonne référence.</span></label>
        <div class="pa-confirm-actions">
          <button type="button" class="btn btn-outline" data-pa-rv-mode="reject">Refuser…</button>
          <button type="button" class="btn btn-success" id="pa-validate-go" disabled>Valider ✓</button>
        </div>
      </div>`;
    const box = body.querySelector('#pa-rv-checked');
    const go = body.querySelector('#pa-validate-go');
    box?.addEventListener('change', () => { if (go) go.disabled = !box.checked; });
    go?.addEventListener('click', () => {
      if (!box?.checked) return;
      closeSaModal();
      confirmPayment(p);
    });
  } else {
    body.innerHTML = `
      <div class="form-stack pa-review" data-pa-review="reject">
        ${head}
        ${reviewColumns(r)}
        <fieldset class="pa-rv-reasons">
          <legend>Motif du refus (obligatoire)</legend>
          ${(r.rejectReasons || []).map((x) => `<label class="pa-rv-reason"><input type="radio" name="pa-reject-code" value="${esc(x.code)}" /><span>${esc(x.label)}</span></label>`).join('')}
          <textarea id="pa-reject-details" class="hidden" rows="2" maxlength="300" placeholder="Écrivez le motif en une phrase : il sera montré au restaurant."></textarea>
        </fieldset>
        <p class="muted-text pa-rv-note">Le motif est montré au client sur son écran Abonnement et envoyé par e-mail au propriétaire du restaurant (jamais à un compte de test). Votre code sera demandé ensuite.</p>
        <div class="pa-confirm-actions">
          <button type="button" class="btn btn-outline" data-pa-rv-mode="validate">Retour</button>
          <button type="button" class="btn btn-danger" id="pa-reject-go">Refuser le paiement</button>
        </div>
      </div>`;
    const details = body.querySelector('#pa-reject-details');
    body.querySelectorAll('input[name="pa-reject-code"]').forEach((radio) => radio.addEventListener('change', () => {
      const other = radio.checked && radio.value === 'other';
      details?.classList.toggle('hidden', !other);
      if (other) details?.focus();
    }));
    body.querySelector('#pa-reject-go')?.addEventListener('click', async () => {
      const code = body.querySelector('input[name="pa-reject-code"]:checked')?.value || '';
      if (!code) {
        showToast('Choisissez le motif du refus dans la liste.', 'error');
        body.querySelector('input[name="pa-reject-code"]')?.focus();
        return;
      }
      const text = details?.value.trim() || '';
      if (code === 'other' && text.length < 10) {
        showToast('Pour « Autre », écrivez le motif en une phrase (10 caractères au moins).', 'error');
        details?.focus();
        return;
      }
      const label = code === 'other' ? text : (r.rejectReasons || []).find((x) => x.code === code)?.label || code;
      try {
        const res = await saFetch(`/api/admin/finance/transactions/${encodeURIComponent(p.id)}/reject`, {
          method: 'POST',
          body: code === 'other' ? { reasonCode: code, details: text } : { reasonCode: code },
          confirmSummary: { title: 'Refuser ce paiement ?', lines: [r.companyName, `Motif : ${label}`] },
        });
        closeSaModal();
        showToast(REJECT_NOTICE_TEXT[res?.data?.restaurantNotice] || 'Paiement refusé. Le motif est visible sur l’écran Abonnement du restaurant.', 'info');
        await openPage(state.page, state.sheetId);
      } catch (err) {
        reportError(err);
      }
    });
  }
  body.querySelectorAll('[data-pa-copy]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.paCopy)));
  body.querySelectorAll('[data-pa-rv-mode]').forEach((b) => b.addEventListener('click', () => renderPaymentReview(body, p, r, b.dataset.paRvMode)));
}

function wirePayments(root, list) {
  const byId = new Map(list.map((p) => [p.id, p]));
  root.querySelectorAll('[data-pa-confirm]').forEach((b) => b.addEventListener('click', () => openPaymentReview(byId.get(b.dataset.paConfirm), 'validate')));
  root.querySelectorAll('[data-pa-reject]').forEach((b) => b.addEventListener('click', () => openPaymentReview(byId.get(b.dataset.paReject), 'reject')));
}

function wireClientLinks(root) {
  root.querySelectorAll('[data-pa-open-client]').forEach((b) => b.addEventListener('click', () => go('client', b.dataset.paOpenClient)));
}

async function loadPending() {
  const root = loading('Chargement des paiements à valider…');
  try {
    const list = (await saFetch('/api/admin/payments/pending')).data || [];
    if (isStale(root)) return;
    state.pending = list;
  } catch (err) {
    if (isStale(root)) return;
    root.innerHTML = `<div class="card"><p>${esc(err.message)}</p></div>`;
    return;
  }
  setPendingCount(state.pending.length, overdueOf(state.pending).length);
  root.innerHTML = `
    <section class="card">
      <div class="pa-section-title"><h3>⏳ Paiements à valider (${state.pending.length})</h3><span class="pa-meta">le plus ancien en premier</span></div>
      <div class="pa-list">${state.pending.length ? state.pending.map(paymentCard).join('') : '<div class="pa-empty">Aucun paiement en attente. 👍</div>'}</div>
    </section>`;
  wirePayments(root, state.pending);
  wireClientLinks(root);
}

// ---------------------------------------------------------------------------------------------
// Accueil : tableau de bord
// ---------------------------------------------------------------------------------------------
async function loadDashboard() {
  const root = loading('Chargement du tableau de bord…');
  let d;
  try {
    d = (await saFetch('/api/admin/dashboard')).data;
  } catch (err) {
    if (isStale(root)) return;
    root.innerHTML = `<div class="card"><p>${esc(err.message)}</p></div>`;
    return;
  }
  if (isStale(root)) return;
  state.dashboard = d;
  const pending = d.pendingPayments;
  if (pending) setPendingCount(pending.length, overdueOf(pending).length);
  const month = new Date().toLocaleDateString('fr-FR', { month: 'long' });
  const prevMonth = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1).toLocaleDateString('fr-FR', { month: 'short' });
  const k = d.clients || {};
  const revenueCard = (cur) => {
    const r = d.revenue?.byCurrency?.[cur];
    if (!r) return '';
    return `
      <div class="card">
        <div class="kpi-label">${cur === 'GNF' ? '🇬🇳 Guinée' : '🇸🇳 Sénégal'} · ${currencyLabel(cur)}</div>
        <div class="pa-kpi-value">${esc(fmtMoney(r.validated, cur))}</div>
        <div class="pa-kpi-line"><span>Paiements validés</span><strong>${r.validatedCount}</strong></div>
        <div class="pa-kpi-line"><span>Remboursés</span><strong>${esc(fmtMoney(r.refunded, cur))}</strong></div>
        <div class="pa-kpi-line"><span>Net</span><strong>${esc(fmtMoney(r.net, cur))}</strong></div>
        <div class="pa-kpi-line pa-meta"><span>${esc(prevMonth)}</span><span>${esc(fmtMoney(r.previousMonth, cur))}</span></div>
      </div>`;
  };
  const shown = pending ? pending.slice(0, 5) : [];
  root.innerHTML = `
    ${pending ? overdueBanner(pending) : ''}
    ${pending
      ? `<section class="card">
          <div class="pa-section-title">
            <h3>⏳ Paiements à valider (${pending.length})</h3>
            ${pending.length > shown.length ? `<button type="button" class="btn btn-outline btn-sm" data-pa-nav="pending">Tout voir (${pending.length})</button>` : '<span class="pa-meta">le plus ancien en premier</span>'}
          </div>
          <div class="pa-list">${shown.length ? shown.map(paymentCard).join('') : '<div class="pa-empty">Aucun paiement en attente. 👍</div>'}</div>
        </section>`
      : ''}

    <section>
      ${d.revenue ? `<h3 style="margin:0 0 10px;font-size:16px;">Revenus de ${esc(month)}</h3>` : ''}
      <div class="pa-grid">
        ${revenueCard('XOF')}
        ${revenueCard('GNF')}
        <div class="card">
          <div class="kpi-label">Clients</div>
          <button type="button" class="pa-kpi-line pa-clickable" style="background:none;border:0;padding:2px 0;" data-pa-filter="active"><span>Actifs</span><strong>${k.active || 0}</strong></button>
          <button type="button" class="pa-kpi-line pa-clickable" style="background:none;border:0;padding:2px 0;" data-pa-filter="trial"><span>En essai</span><strong>${k.trial || 0}</strong></button>
          <button type="button" class="pa-kpi-line pa-clickable" style="background:none;border:0;padding:2px 0;" data-pa-filter="expired"><span>Expirés</span><strong>${k.expired || 0}</strong></button>
          <button type="button" class="pa-kpi-line pa-clickable" style="background:none;border:0;padding:2px 0;" data-pa-filter="suspended"><span>Suspendus</span><strong>${k.suspended || 0}</strong></button>
          <button type="button" class="pa-kpi-line pa-clickable" style="background:none;border:0;padding:2px 0;" data-pa-filter="pending_payment"><span>Clients en attente de paiement</span><strong>${k.pending_payment || 0}</strong></button>
        </div>
        <div class="card">
          <div class="kpi-label">Nouveaux inscrits</div>
          <div class="pa-kpi-line"><span>7 derniers jours</span><strong>${d.signups.last7Days}</strong></div>
          <div class="pa-kpi-line"><span>30 derniers jours</span><strong>${d.signups.last30Days}</strong></div>
        </div>
      </div>
    </section>

    <div class="pa-two">
      <section class="card">
        <div class="pa-section-title"><h3>⌛ Essais qui expirent (7 jours)</h3></div>
        <div class="pa-list">
          ${d.expiringTrials.length
            ? d.expiringTrials
              .map(
                (t) => `<button type="button" class="pa-card-item pa-clickable" data-pa-open-client="${esc(t.companyId)}">
                  <div class="pa-row"><strong><span style="white-space:nowrap;">J-${t.daysLeft}</span> · ${esc(t.name)} ${flag(t.countryCode)}</strong><span aria-hidden="true">›</span></div>
                  <div class="pa-meta">${esc([t.ownerName, t.phone].filter(Boolean).join(' · ') || '—')} · fin le ${esc(fmtDay(t.endsAt))}</div>
                </button>`
              )
              .join('')
            : '<div class="pa-empty">Aucun essai ne se termine dans les 7 jours.</div>'}
        </div>
      </section>
      <section class="card">
        <div class="pa-section-title"><h3>Par pays</h3></div>
        <div class="pa-list">
          ${['SN', 'GN']
            .map((cc) => {
              const c = d.byCountry?.[cc] || { clients: 0, byCategory: {} };
              const b = c.byCategory || {};
              return `<button type="button" class="pa-card-item pa-clickable" data-pa-country="${cc}">
                <div class="pa-row"><strong>${flag(cc)} ${countryName(cc)}</strong><span>${c.clients} client${c.clients > 1 ? 's' : ''}</span></div>
                <div class="pa-meta">${plural(b.active, 'actif')} · ${b.trial || 0} en essai · ${plural(b.expired, 'expiré')} · ${plural(b.suspended, 'suspendu')}${b.pending_payment ? ` · ${b.pending_payment} en attente de paiement` : ''}</div>
              </button>`;
            })
            .join('')}
        </div>
      </section>
    </div>`;
  if (pending) wirePayments(root, shown);
  wireClientLinks(root);
  root.querySelectorAll('[data-pa-filter]').forEach((b) =>
    b.addEventListener('click', () => {
      state.search = { q: '', status: b.dataset.paFilter, country: '', plan: '', tests: 'hide', page: 1 };
      go('clients');
    })
  );
  root.querySelectorAll('[data-pa-country]').forEach((b) =>
    b.addEventListener('click', () => {
      state.search = { q: '', status: '', country: b.dataset.paCountry, plan: '', tests: 'hide', page: 1 };
      go('clients');
    })
  );
  root.querySelectorAll('[data-pa-nav]').forEach((b) => b.addEventListener('click', () => go(b.dataset.paNav)));
}

// ---------------------------------------------------------------------------------------------
// Clients : recherche et filtres (côté serveur, 25 par page)
// ---------------------------------------------------------------------------------------------
let searchTimer = null;

async function loadClients() {
  const root = state.view;
  const s = state.search;
  if (!root.querySelector('#pa-search-form')) {
    root.innerHTML = `
      <section class="card">
        <form id="pa-search-form" class="pa-filters" role="search">
          <input id="pa-q" class="pa-filter-q" type="search" enterkeyhint="search" autocomplete="off" aria-label="Rechercher un client"
            placeholder="Nom, propriétaire, e-mail ou téléphone" />
          <select id="pa-status" aria-label="Statut">
            <option value="">Tous les statuts</option>
            ${Object.entries(CATEGORY_LABELS).map(([v, l]) => `<option value="${v}">${esc(v === 'pending_payment' ? 'Clients en attente de paiement' : l)}</option>`).join('')}
          </select>
          <select id="pa-country" aria-label="Pays">
            <option value="">Tous les pays</option>
            <option value="SN">🇸🇳 Sénégal</option>
            <option value="GN">🇬🇳 Guinée</option>
          </select>
          <select id="pa-plan" aria-label="Formule">
            <option value="">Toutes les formules</option>
            ${Object.entries(PLAN_LABELS).map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}
          </select>
          <select id="pa-tests" aria-label="Comptes de test">
            <option value="show">Afficher les comptes de test</option>
            <option value="hide">Masquer les comptes de test</option>
          </select>
        </form>
      </section>
      <section class="card" id="pa-results"><p class="muted-text">Recherche…</p></section>
      ${can('clients:suspend') ? lookalikeSection() : ''}
      ${can('demo:create') ? demoSection() : ''}`;
    root.querySelector('#pa-q').value = s.q;
    root.querySelector('#pa-status').value = s.status;
    root.querySelector('#pa-country').value = s.country;
    root.querySelector('#pa-plan').value = s.plan;
    root.querySelector('#pa-tests').value = s.tests === 'hide' ? 'hide' : 'show';
    root.querySelector('#pa-search-form').addEventListener('submit', (e) => {
      e.preventDefault();
      state.search.q = root.querySelector('#pa-q').value.trim();
      state.search.page = 1;
      runSearch();
    });
    root.querySelector('#pa-q').addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.search.q = root.querySelector('#pa-q').value.trim();
        state.search.page = 1;
        runSearch();
      }, 300);
    });
    for (const key of ['status', 'country', 'plan', 'tests']) {
      root.querySelector(`#pa-${key}`).addEventListener('change', (e) => {
        state.search[key] = e.target.value;
        state.search.page = 1;
        runSearch();
      });
    }
    wireDemo(root);
    wireLookalikes(root);
  }
  await runSearch();
}

async function runSearch() {
  const box = document.getElementById('pa-results');
  if (!box) return;
  const s = state.search;
  const qs = new URLSearchParams();
  if (s.q) qs.set('q', s.q);
  if (s.status) qs.set('status', s.status);
  if (s.country) qs.set('country', s.country);
  if (s.plan) qs.set('plan', s.plan);
  if (s.tests === 'hide') qs.set('tests', 'hide');
  qs.set('page', String(s.page));
  let r;
  try {
    r = (await saFetch(`/api/admin/clients?${qs.toString()}`)).data;
  } catch (err) {
    box.innerHTML = `<p>${esc(err.message)}</p>`;
    return;
  }
  state.results = r;
  const pages = Math.max(1, Math.ceil(r.total / r.pageSize));
  box.innerHTML = `
    <div class="pa-section-title"><h3>${r.total} client${r.total > 1 ? 's' : ''}</h3><span class="pa-meta">${s.tests === 'hide' ? 'comptes de test masqués · ' : ''}page ${r.page} / ${pages}</span></div>
    <div class="pa-list">
      ${r.items.length
        ? r.items
          .map(
            (c) => `<button type="button" class="pa-card-item pa-clickable" data-pa-open-client="${esc(c.companyId)}">
              <div class="pa-row"><strong>${esc(c.name)} ${flag(c.countryCode)}${testBadge(c.isTest)}</strong>${categoryPill(c.category)}</div>
              <div class="pa-meta">${esc([c.ownerName, c.ownerEmail].filter(Boolean).join(' · ') || (c.phone ? '' : '—'))}${c.phone ? `${c.ownerName || c.ownerEmail ? ' · ' : ''}<span class="pa-phone-inline">${esc(c.phone)}</span>` : ''}</div>
              <div class="pa-meta">${esc(planLabel(c.planCode))} · échéance ${esc(fmtDay(c.endsAt))} · inscrit le ${esc(fmtDay(c.createdAt))}${c.pendingPayments ? ` · <strong>⏳ ${c.pendingPayments} paiement${c.pendingPayments > 1 ? 's' : ''} à valider</strong>` : ''}</div>
            </button>`
          )
          .join('')
        : '<div class="pa-empty">Aucun client ne correspond.</div>'}
    </div>
    ${pages > 1
      ? `<div class="pa-pager">
          <button type="button" class="btn btn-outline btn-sm" data-pa-page="${r.page - 1}" ${r.page <= 1 ? 'disabled' : ''}>‹ Précédents</button>
          <button type="button" class="btn btn-outline btn-sm" data-pa-page="${r.page + 1}" ${r.page >= pages ? 'disabled' : ''}>Suivants ›</button>
        </div>`
      : ''}`;
  wireClientLinks(box);
  box.querySelectorAll('[data-pa-page]').forEach((b) =>
    b.addEventListener('click', () => {
      state.search.page = Number(b.dataset.paPage);
      runSearch();
      box.scrollIntoView({ block: 'start' });
    })
  );
}

// ---------------------------------------------------------------------------------------------
// Livraison 3 : marque « compte de test » (posée par l'administrateur, jamais par le logiciel)
// ---------------------------------------------------------------------------------------------
/** Fenêtre de confirmation avant de poser ou de retirer la marque. Résout true si la marque a changé. */
function confirmTestMark(company, marked) {
  return new Promise((resolve) => {
    const title = marked ? 'Marquer comme compte de test ?' : 'Retirer la marque de test ?';
    const text = marked
      ? 'Ce compte ne sera plus compté dans l’Accueil, les revenus et le nombre de clients. Ses paiements resteront dans «\u00a0À valider\u00a0» avec le badge «\u00a0Test\u00a0», sans bandeau rouge ni e-mail de 8\u00a0h, et il ne recevra pas l’e-mail de refus.'
      : 'Ce compte sera de nouveau compté dans l’Accueil, les revenus et le nombre de clients, et recevra l’e-mail de refus comme les autres.';
    const body = openSaModal(title, `
      <div class="form-stack" data-pa-test-confirm="${marked ? 'mark' : 'unmark'}">
        <div class="pa-confirm-summary"><strong>${esc(company.name)} ${flag(company.countryCode)}</strong>${esc(countryName(company.countryCode))}</div>
        <p style="margin:0;font-size:14px;">${esc(text)}</p>
        <p class="muted-text" style="margin:0;font-size:13px;">Le restaurant ne voit aucune différence. Le changement est noté au journal administrateur (qui, quand, quel restaurant).</p>
        <div class="pa-confirm-actions">
          <button type="button" class="btn btn-outline" data-pa-test-cancel>Annuler</button>
          <button type="button" class="btn ${marked ? 'btn-primary' : 'btn-outline'}" id="pa-test-go">${marked ? 'Marquer comme compte de test' : 'Retirer la marque de test'}</button>
        </div>
      </div>`);
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    body.querySelector('[data-pa-test-cancel]')?.addEventListener('click', () => {
      closeSaModal();
      finish(false);
    });
    body.querySelector('#pa-test-go')?.addEventListener('click', async (ev) => {
      ev.currentTarget.disabled = true;
      try {
        await saFetch(`/api/admin/clients/${encodeURIComponent(company.companyId)}/test-mark`, { method: 'POST', body: { marked } });
        closeSaModal();
        showToast(marked ? `« ${company.name} » est marqué comme compte de test.` : `La marque de test de « ${company.name} » est retirée.`, 'success');
        // Le compteur « À valider » (rouge ou non) dépend de la marque : il est remis à jour tout de suite
        refreshPendingCount();
        finish(true);
      } catch (err) {
        ev.currentTarget.disabled = false;
        reportError(err);
      }
    });
    // Fermeture par la croix ou le fond : rien ne change
    const obs = new MutationObserver(() => {
      if (document.getElementById('sa-modal-backdrop')?.classList.contains('hidden')) {
        obs.disconnect();
        finish(false);
      }
    });
    const bd = document.getElementById('sa-modal-backdrop');
    if (bd) obs.observe(bd, { attributes: true, attributeFilter: ['class'] });
  });
}

function lookalikeSection() {
  return `
    <details class="card" id="pa-lookalikes">
      <summary style="cursor:pointer;font-weight:600;min-height:32px;">🧪 Comptes qui ressemblent à des tests (proposition)</summary>
      <p class="muted-text" style="margin:10px 0;font-size:13px;">Le logiciel ne marque jamais un compte tout seul : un vrai restaurant peut s’appeler « Le Test » ou « Démo Grill ». Vérifiez chaque compte, puis marquez-le vous-même.</p>
      <div class="pa-list" id="pa-lookalike-list"><p class="muted-text">Ouvrez pour charger la liste.</p></div>
    </details>`;
}

async function renderLookalikes(root) {
  const box = root.querySelector('#pa-lookalike-list');
  if (!box) return;
  box.innerHTML = '<p class="muted-text" role="status">Chargement…</p>';
  let list;
  try {
    list = (await saFetch('/api/admin/clients/test-lookalikes')).data || [];
  } catch (err) {
    box.innerHTML = `<p>${esc(err.message)}</p>`;
    return;
  }
  box.innerHTML = list.length
    ? list
      .map(
        (c) => `<div class="pa-card-item pa-lookalike" data-pa-lookalike="${esc(c.companyId)}">
          <div style="min-width:0;flex:1 1 200px;">
            <button type="button" class="pa-link" data-pa-open-client="${esc(c.companyId)}">${esc(c.name)} ${flag(c.countryCode)}</button>
            <div class="pa-meta">${esc(c.why)} · inscrit le ${esc(fmtDay(c.createdAt))}</div>
          </div>
          <button type="button" class="btn btn-outline btn-sm" data-pa-mark-lookalike="${esc(c.companyId)}">Marquer comme compte de test</button>
        </div>`
      )
      .join('')
    : '<div class="pa-empty">Aucun compte non marqué ne ressemble à un test.</div>';
  wireClientLinks(box);
  const byId = new Map(list.map((c) => [c.companyId, c]));
  box.querySelectorAll('[data-pa-mark-lookalike]').forEach((b) =>
    b.addEventListener('click', async () => {
      const c = byId.get(b.dataset.paMarkLookalike);
      if (c && (await confirmTestMark(c, true))) {
        await renderLookalikes(root);
        await runSearch();
      }
    })
  );
}

function wireLookalikes(root) {
  const det = root.querySelector('#pa-lookalikes');
  det?.addEventListener('toggle', () => {
    if (det.open) renderLookalikes(root);
  });
}

function demoSection() {
  return `
    <details class="card">
      <summary style="cursor:pointer;font-weight:600;min-height:32px;">✨ Créer un compte de démonstration</summary>
      <form id="form-sa-create-demo" class="form-stack" style="margin-top:12px;">
        <div class="field-row">
          <div class="field">
            <label for="demo-company-name">Nom de l'établissement (« (Démo) » est ajouté)</label>
            <input id="demo-company-name" data-field="companyName" type="text" required minlength="2" placeholder="Ex : Restaurant Teranga" />
          </div>
          <div class="field">
            <label for="demo-email">E-mail de connexion</label>
            <input id="demo-email" data-field="email" type="email" required placeholder="testeur@exemple.com" />
          </div>
        </div>
        <div class="field-row">
          <div class="field">
            <label for="demo-password">Mot de passe provisoire (8 caractères au moins)</label>
            <div style="display:flex;gap:6px;">
              <input id="demo-password" data-field="password" type="password" required minlength="8" autocomplete="new-password" style="flex:1;" />
              <button type="button" id="btn-gen-demo-pwd" class="btn btn-outline btn-sm">Aléatoire</button>
            </div>
          </div>
          <div class="field">
            <label for="demo-country">Pays et devise</label>
            <select id="demo-country" data-field="countryCode">
              <option value="SN">🇸🇳 Sénégal (FCFA)</option>
              <option value="GN">🇬🇳 Guinée (GNF)</option>
            </select>
          </div>
          <div class="field">
            <label for="demo-status">Statut du compte</label>
            <select id="demo-status" data-field="status">
              <option value="trial">Essai (14 jours)</option>
              <option value="active">Actif (30 jours)</option>
            </select>
          </div>
        </div>
        <button type="submit" class="btn btn-primary">Créer l'accès de démonstration</button>
        <div id="pa-demo-result"></div>
      </form>
    </details>`;
}

function wireDemo(root) {
  root.querySelector('#btn-gen-demo-pwd')?.addEventListener('click', () => {
    const pwdInput = document.getElementById('demo-password');
    if (pwdInput) {
      pwdInput.value = `DemoRG-${Math.random().toString(36).slice(2, 8).toUpperCase()}26`;
      setPasswordVisibility(pwdInput, true);
    }
  });
  root.querySelector('#form-sa-create-demo')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const password = document.getElementById('demo-password').value;
    try {
      const res = await saFetch('/api/admin/establishments/demo', {
        method: 'POST',
        body: {
          companyName: document.getElementById('demo-company-name').value.trim(),
          email: document.getElementById('demo-email').value.trim(),
          password,
          countryCode: document.getElementById('demo-country').value,
          status: document.getElementById('demo-status').value,
        },
      });
      state.lastCreatedDemo = { ...res.data, password };
      const out = document.getElementById('pa-demo-result');
      if (out) {
        out.innerHTML = `<div class="pa-notice">
          <strong>Compte de démonstration prêt : ${esc(res.data.companyName)}</strong>
          <div class="mono" style="margin-top:6px;font-size:13px;overflow-wrap:anywhere;">Adresse : ${esc(window.location.origin.replace('admin.', ''))}/ · E-mail : ${esc(res.data.email)} · Mot de passe : ${esc(password)}</div>
          <button type="button" id="btn-copy-demo-creds" class="btn btn-success btn-sm" style="margin-top:8px;">📋 Copier les accès</button>
        </div>`;
        out.querySelector('#btn-copy-demo-creds')?.addEventListener('click', async () => {
          const d = state.lastCreatedDemo;
          const text = `Accès démo MyRestoGest\nÉtablissement : ${d.companyName}\nE-mail : ${d.email}\nMot de passe : ${d.password}`;
          try {
            await navigator.clipboard.writeText(text);
            showToast('Accès copiés.', 'success');
          } catch {
            showToast('Copiez les accès affichés.', 'info');
          }
        });
      }
      showToast(`Compte de démonstration « ${res.data.companyName} » créé.`, 'success');
      runSearch();
    } catch (err) {
      reportError(err);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Fiche client
// ---------------------------------------------------------------------------------------------
async function loadSheet(companyId) {
  // Rechargement après une action : seulement si la fiche est toujours ouverte
  if (state.page !== 'client') return;
  state.sheetId = companyId;
  const root = loading('Chargement de la fiche…');
  try {
    const sheet = (await saFetch(`/api/admin/clients/${encodeURIComponent(companyId)}`)).data;
    if (isStale(root)) return;
    state.sheet = sheet;
  } catch (err) {
    if (isStale(root)) return;
    root.innerHTML = `<div class="card"><button type="button" class="pa-link" data-pa-back>‹ Clients</button><p>${esc(err.message)}</p></div>`;
    root.querySelector('[data-pa-back]')?.addEventListener('click', () => go('clients'));
    return;
  }
  updateNav();
  renderSheet(root, state.sheet);
}

function quotaRow(label, q) {
  const pct = q.max > 0 ? Math.min(100, Math.round((q.used / q.max) * 100)) : 0;
  return `<div class="pa-quota"><span>${esc(label)}</span><span class="pa-bar ${q.used >= q.max ? 'full' : ''}"><span style="width:${pct}%"></span></span><strong>${q.used} / ${q.max}</strong></div>`;
}

/**
 * Livraison 4 : jours restants avec la même couleur d'alerte qu'ailleurs : orange (comme « Essai gratuit » et
 * « Paiement en vérification ») quand la fin arrive dans 7 jours ou moins (seuil des « Essais qui expirent »),
 * rouge quand l'échéance est passée.
 */
function daysLeftPill(sub) {
  if (!sub.endsAt) return '<span class="pa-meta">inconnue</span>';
  const n = Number(sub.daysLeft) || 0;
  const cls = n <= 0 ? 'status-closed' : n <= 7 ? 'status-pending' : 'status-open';
  const text = n <= 0 ? 'échue' : n === 1 ? '1 jour' : `${n} jours`;
  return `<span class="status-pill ${cls}" data-pa-days-left="${n}">${esc(text)}</span>`;
}

/** Livraison 4 : boutons WhatsApp et Appeler en haut de la fiche (grisés sans numéro utilisable). */
function contactBlock(d) {
  const c = d.owner.contact || { status: 'missing' };
  if (c.status === 'ok') {
    return `<div class="pa-contact" data-pa-contact="ok">
        <a class="btn pa-btn-whatsapp" href="${esc(c.whatsappUrl)}" target="_blank" rel="noopener noreferrer" data-pa-whatsapp>
          <span aria-hidden="true">💬</span> WhatsApp</a>
        <a class="btn btn-outline" href="${esc(c.telUrl)}" data-pa-call><span aria-hidden="true">📞</span> Appeler</a>
        <div class="pa-contact-note"><strong class="mono" data-pa-phone>${esc(c.phone)}</strong> · message prêt, modifiable avant l’envoi : « ${esc(c.message)} »</div>
      </div>`;
  }
  const note = c.status === 'invalid'
    ? `Numéro à vérifier : <span class="mono">${esc(c.raw || '')}</span> ne correspond pas à un numéro ${esc(d.establishment.countryCode === 'GN' ? 'guinéen (+224)' : 'sénégalais (+221)')}.`
    : 'Numéro non renseigné';
  return `<div class="pa-contact" data-pa-contact="${esc(c.status)}">
      <button type="button" class="btn pa-btn-whatsapp" disabled aria-disabled="true" title="${esc(c.status === 'invalid' ? 'Numéro à vérifier' : 'Numéro non renseigné')}" data-pa-whatsapp><span aria-hidden="true">💬</span> WhatsApp</button>
      <button type="button" class="btn btn-outline" disabled aria-disabled="true" title="${esc(c.status === 'invalid' ? 'Numéro à vérifier' : 'Numéro non renseigné')}" data-pa-call><span aria-hidden="true">📞</span> Appeler</button>
      <div class="pa-contact-note" data-pa-no-phone>${note}</div>
    </div>`;
}

function renderSheet(root, d) {
  const e = d.establishment;
  const sub = d.subscription;
  const actionsAllowed = can('clients:suspend');
  const isSecondary = Boolean(e.parentCompanyId);
  const canExtendTrial = sub.rawStatus === 'trial' || sub.category === 'expired';
  const canOffer = sub.category === 'active';
  const isTrial = sub.rawStatus === 'trial';
  const tm = d.testMark || { marked: false };
  const contact = d.owner.contact || {};

  root.innerHTML = `
    <section class="card">
      <button type="button" class="pa-link" data-pa-back>‹ Clients</button>
      <div class="pa-row" style="margin-top:8px;">
        <h2 style="margin:0;font-size:20px;overflow-wrap:anywhere;">${esc(e.name)}${testBadge(tm.marked)}</h2>
        ${categoryPill(sub.category)}
      </div>
      <div class="pa-meta" style="margin-top:4px;">${flag(e.countryCode)} ${countryName(e.countryCode)} · ${esc(d.owner.name || 'propriétaire inconnu')}</div>
      ${contactBlock(d)}
      ${isSecondary ? `<div class="pa-notice" style="margin-top:10px;">Site rattaché à un autre établissement : l’abonnement se gère sur l’<button type="button" class="pa-link" data-pa-open-client="${esc(e.parentCompanyId)}">établissement principal</button>.</div>` : ''}
    </section>

    <div class="pa-two">
      <div class="pa-main">
        <section class="card" data-pa-sheet="owner">
          <div class="pa-section-title"><h3>Propriétaire</h3></div>
          <dl class="pa-kv">
            <dt>Nom</dt><dd><strong>${esc(d.owner.name || '—')}</strong></dd>
            <dt>E-mail</dt><dd>${esc(d.owner.email || '—')}</dd>
            <dt>Téléphone</dt><dd${contact.status === 'missing' ? '' : ' class="mono"'}>${esc(contact.status === 'ok' ? contact.phone : contact.status === 'invalid' ? `${contact.raw} (à vérifier)` : 'Numéro non renseigné')}</dd>
            <dt>Dernière connexion</dt><dd>${esc(d.owner.lastLoginAt ? fmtDate(d.owner.lastLoginAt) : 'jamais')}</dd>
          </dl>
        </section>

        <section class="card" data-pa-sheet="restaurant">
          <div class="pa-section-title"><h3>Restaurant</h3></div>
          <dl class="pa-kv">
            <dt>Pays</dt><dd>${flag(e.countryCode)} ${esc(countryName(e.countryCode))}</dd>
            <dt>Monnaie</dt><dd>${esc(currencyLabel(e.currency))}</dd>
            <dt>Inscription</dt><dd>${esc(fmtDay(e.createdAt))}</dd>
            <dt>Activité</dt><dd>${esc(e.businessType || 'restaurant')}</dd>
          </dl>
        </section>

        <section class="card" data-pa-sheet="subscription">
          <div class="pa-section-title"><h3>Abonnement</h3>${categoryPill(sub.category)}</div>
          <dl class="pa-kv">
            <dt>Formule</dt><dd><strong>${isTrial ? 'Essai' : 'Formule'} ${esc(planLabel(sub.planCode))}</strong> ${esc(periodLabel(sub.billingPeriod))}</dd>
            <dt>Date de fin</dt><dd>${esc(sub.endsAt ? fmtDay(sub.endsAt) : 'inconnue')}</dd>
            <dt>Jours restants</dt><dd>${daysLeftPill(sub)} <span class="pa-meta">(${isTrial ? 'essai' : 'payé'})</span></dd>
          </dl>
        </section>

        <section class="card" data-pa-sheet="quotas">
          <div class="pa-section-title"><h3>Quotas utilisés</h3><span class="pa-meta">par rapport à la formule</span></div>
          ${quotaRow('Comptes', d.usage.users)}
          ${quotaRow('Tables', d.usage.tables)}
          ${quotaRow('Produits', d.usage.products)}
          ${quotaRow('Établissements', d.usage.sites)}
          <div class="pa-meta" style="margin-top:6px;">Équipe : ${d.team.activeAccounts} compte${d.team.activeAccounts > 1 ? 's' : ''} actif${d.team.activeAccounts > 1 ? 's' : ''}${d.team.inactiveAccounts ? ` (${d.team.inactiveAccounts} inactif${d.team.inactiveAccounts > 1 ? 's' : ''})` : ''}</div>
          ${d.secondarySites.length ? `<div class="pa-meta" style="margin-top:6px;">Sites rattachés : ${d.secondarySites.map((s) => `<button type="button" class="pa-link" data-pa-open-client="${esc(s.companyId)}">${esc(s.name)}</button>${s.isActive ? '' : ' (désactivé)'}`).join(', ')}</div>` : ''}
        </section>

        <section class="card" data-pa-sheet="test-mark">
          <div class="pa-section-title"><h3>Compte de test</h3></div>
          <div class="pa-test-box">
            <div style="min-width:0;flex:1 1 220px;font-size:14px;" data-pa-test-state="${tm.marked ? 'marked' : 'unmarked'}">
              ${tm.marked
                ? `<strong>Marqué comme compte de test.</strong> Il n’est pas compté dans l’Accueil, les revenus et le nombre de clients.`
                : 'Compte compté normalement dans l’Accueil, les revenus et le nombre de clients.'}
              ${tm.changedAt ? `<div class="pa-meta">Dernier changement : ${esc(fmtDate(tm.changedAt))}${tm.changedBy ? ` · ${esc(tm.changedBy)}` : ''}</div>` : ''}
            </div>
            ${actionsAllowed
              ? `<button type="button" class="btn ${tm.marked ? 'btn-outline' : 'btn-primary'} btn-sm" data-pa-test-toggle="${tm.marked ? 'unmark' : 'mark'}">${tm.marked ? 'Retirer la marque de test' : 'Marquer comme compte de test'}</button>`
              : ''}
          </div>
        </section>

        ${actionsAllowed
          ? `<section class="card">
              <div class="pa-section-title"><h3>Actions</h3><span class="pa-meta">code demandé, motif obligatoire</span></div>
              <div class="pa-actions">
                ${!isSecondary && canExtendTrial ? '<button type="button" class="btn btn-primary btn-sm" data-pa-act="extend-trial">Prolonger l’essai</button>' : ''}
                ${!isSecondary && canOffer ? '<button type="button" class="btn btn-success btn-sm" data-pa-act="offer-days">Offrir des jours</button>' : ''}
                ${!isSecondary ? '<button type="button" class="btn btn-outline btn-sm" data-pa-act="change-plan">Changer de formule</button>' : ''}
                ${e.isActive
                  ? '<button type="button" class="btn btn-danger btn-sm" data-pa-act="suspend">Suspendre</button>'
                  : '<button type="button" class="btn btn-success btn-sm" data-pa-act="reactivate">Réactiver</button>'}
                ${d.countryChange === 'locked' ? '<button type="button" class="btn btn-outline btn-sm" data-pa-act="country-unlock">Autoriser un changement de pays</button>' : ''}
              </div>
              ${d.countryChange && d.countryChange !== 'free' ? `<div class="pa-meta" style="margin-top:8px;">Pays et devise : ${d.countryChange === 'allowed_once' ? 'un changement est autorisé (pas encore fait).' : 'bloqués depuis la première vente.'}</div>` : ''}
            </section>`
          : ''}
      </div>

      <div class="pa-main">
        <section class="card" data-pa-sheet="payments">
          <div class="pa-section-title"><h3>Paiements</h3></div>
          <div class="pa-list">
            ${d.payments.length
              ? d.payments
                .map(
                  (p) => `<div class="pa-card-item" data-pa-payment-status="${esc(p.status)}">
                    <div class="pa-row"><span>${esc(fmtDay(p.createdAt))} · ${esc(methodLabel(p.paymentMethod))}</span>${txPill(p.status)}</div>
                    <div class="pa-row"><span class="pa-meta">${esc(planLabel(p.planCode))} ${esc(periodLabel(p.billingPeriod))} · Réf. <span class="mono">${esc(p.clientReference || p.transactionRef)}</span></span><span class="pa-amount">${p.amount === null ? '' : esc(fmtMoney(p.amount, p.currency))}</span></div>
                    ${p.failureReason ? `<div class="pa-meta">Motif du refus : ${esc(p.failureReason)}</div>` : ''}
                  </div>`
                )
                .join('')
              : '<div class="pa-empty">Aucun paiement.</div>'}
          </div>
        </section>

        ${d.notes
          ? `<section class="card">
              <div class="pa-section-title"><h3>Notes internes</h3><span class="pa-meta">vous seul${d.notes.hiddenCount ? ` · ${d.notes.hiddenCount} masquée${d.notes.hiddenCount > 1 ? 's' : ''}` : ''}</span></div>
              <form id="pa-note-form" class="form-stack" style="margin-bottom:10px;">
                <label for="pa-note-body" class="sr-only">Ajouter une note</label>
                <textarea id="pa-note-body" rows="2" maxlength="2000" placeholder="Ajouter une note…"></textarea>
                <button type="submit" class="btn btn-primary btn-sm">Ajouter la note</button>
              </form>
              <div class="pa-list">
                ${d.notes.items.length
                  ? d.notes.items
                    .map(
                      (n) => `<div class="pa-note">
                        <div class="pa-row"><span class="pa-meta">${esc(fmtDate(n.createdAt))}${n.author ? ` · ${esc(n.author)}` : ''}</span><button type="button" class="btn btn-outline btn-sm" data-pa-hide-note="${esc(n.id)}">Masquer</button></div>
                        <div>${esc(n.body)}</div>
                      </div>`
                    )
                    .join('')
                  : '<div class="pa-empty">Aucune note.</div>'}
              </div>
            </section>`
          : ''}

        <section class="card">
          <div class="pa-section-title"><h3>Actions de l’administration</h3></div>
          <div class="pa-list">
            ${d.adminActions.length
              ? d.adminActions
                .map(
                  (a) => `<div class="pa-meta" style="overflow-wrap:anywhere;">
                    <strong style="color:var(--text-main);">${esc(fmtDate(a.createdAt))} · ${esc(ACTION_LABELS[a.action] || a.action)}</strong>${a.success ? '' : ' (refusée)'}${a.confirmedByCode ? ' · code' : ''}${a.admin ? ` · ${esc(a.admin)}` : ''}
                    ${a.reason ? `<div>Motif : ${esc(a.reason)}</div>` : ''}
                  </div>`
                )
                .join('')
              : '<div class="pa-empty">Aucune action pour l’instant.</div>'}
          </div>
        </section>
      </div>
    </div>`;

  root.querySelector('[data-pa-test-toggle]')?.addEventListener('click', async (ev) => {
    const marked = ev.currentTarget.dataset.paTestToggle === 'mark';
    if (await confirmTestMark({ companyId: e.companyId, name: e.name, countryCode: e.countryCode }, marked)) await loadSheet(e.companyId);
  });
  root.querySelector('[data-pa-back]')?.addEventListener('click', () => go('clients'));
  wireClientLinks(root);
  root.querySelectorAll('[data-pa-act]').forEach((b) => b.addEventListener('click', () => openAction(b.dataset.paAct, d)));
  root.querySelector('#pa-note-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const input = root.querySelector('#pa-note-body');
    const body = input.value.trim();
    if (!body) {
      input.focus();
      return;
    }
    try {
      await saFetch(`/api/admin/clients/${encodeURIComponent(e.companyId)}/notes`, { method: 'POST', body: { body } });
      showToast('Note ajoutée.', 'success');
      await loadSheet(e.companyId);
    } catch (err) {
      reportError(err);
    }
  });
  root.querySelectorAll('[data-pa-hide-note]').forEach((b) =>
    b.addEventListener('click', async () => {
      if (!window.confirm('Masquer cette note ? Elle reste conservée, mais n’est plus affichée.')) return;
      try {
        await saFetch(`/api/admin/clients/${encodeURIComponent(e.companyId)}/notes/${encodeURIComponent(b.dataset.paHideNote)}/hide`, { method: 'POST', body: {} });
        showToast('Note masquée.', 'info');
        await loadSheet(e.companyId);
      } catch (err) {
        reportError(err);
      }
    })
  );
}

const ACTIONS = {
  'extend-trial': { title: 'Prolonger l’essai', days: [7, 14, 30], max: 90, button: 'Prolonger', done: (n) => `Essai prolongé de ${n} jours.` },
  'offer-days': { title: 'Offrir des jours', days: [7, 15, 30], max: 365, button: 'Offrir', done: (n) => `${n} jours offerts.` },
  'change-plan': { title: 'Changer de formule', button: 'Changer', done: () => 'Formule changée.' },
  suspend: { title: 'Suspendre l’établissement', button: 'Suspendre', quick: ['Paiement frauduleux', 'Demande du client', 'Abus'], done: () => 'Établissement suspendu : ses sessions sont fermées.' },
  reactivate: { title: 'Réactiver l’établissement', button: 'Réactiver', quick: ['Paiement régularisé', 'Demande du client'], done: () => 'Établissement réactivé.' },
  'country-unlock': { title: 'Autoriser un changement de pays', button: 'Autoriser', quick: ['Erreur de pays à l’inscription', 'Demande du client'], done: () => 'Le client peut changer son pays et sa devise une fois.' },
};

function openAction(kind, d) {
  const a = ACTIONS[kind];
  const e = d.establishment;
  const sub = d.subscription;
  let extra = '';
  if (a.days) {
    extra = `
      <div class="field">
        <label for="pa-days">Nombre de jours (1 à ${a.max})</label>
        <div class="pa-chips" style="margin-bottom:6px;">${a.days.map((n) => `<button type="button" class="pa-chip" data-pa-days="${n}">${n} jours</button>`).join('')}</div>
        <input id="pa-days" type="number" inputmode="numeric" min="1" max="${a.max}" required />
      </div>
      <p class="muted-text" style="margin:0;font-size:13px;">${kind === 'extend-trial'
        ? 'La fin de l’essai repart de la date la plus tardive entre aujourd’hui et la fin actuelle.'
        : 'L’échéance de l’abonnement actif est décalée d’autant (sites rattachés compris).'}</p>`;
  } else if (kind === 'change-plan') {
    extra = `
      <div class="field">
        <label for="pa-plan-code">Nouvelle formule (actuelle : ${esc(planLabel(sub.planCode))})</label>
        <select id="pa-plan-code">${Object.entries(PLAN_LABELS)
          .filter(([v]) => v !== String(sub.planCode).toUpperCase())
          .map(([v, l]) => `<option value="${v}">${esc(l)}</option>`)
          .join('')}</select>
      </div>
      <p class="muted-text" style="margin:0;font-size:13px;">L’échéance et le prix déjà payé ne changent pas. Les quotas de la nouvelle formule s’appliquent tout de suite.</p>`;
  } else if (kind === 'suspend') {
    extra = '<p class="muted-text" style="margin:0;font-size:13px;">Tous les comptes de l’établissement sont déconnectés et ne peuvent plus se connecter.</p>';
  } else if (kind === 'country-unlock') {
    extra = `<p class="muted-text" style="margin:0;font-size:13px;">Pays actuel : ${esc(countryName(e.countryCode))} (${esc(currencyLabel(e.currency))}). Le propriétaire pourra changer son pays et sa devise une seule fois, depuis l’écran Abonnement. Les ventes déjà enregistrées gardent leurs montants.</p>`;
  }
  const body = openSaModal(a.title, `
    <div class="form-stack">
      <div class="pa-confirm-summary"><strong>${esc(e.name)} ${flag(e.countryCode)}</strong>${esc(CATEGORY_LABELS[sub.category] || '')} · ${esc(planLabel(sub.planCode))} · échéance ${esc(fmtDay(sub.endsAt))}</div>
      ${extra}
      ${reasonField('pa-act-reason', a.quick || [])}
      <div class="pa-confirm-actions">
        <button type="button" class="btn btn-outline" data-pa-close>Annuler</button>
        <button type="button" class="btn ${kind === 'suspend' ? 'btn-danger' : 'btn-primary'}" id="pa-act-go">${esc(a.button)}</button>
      </div>
    </div>`);
  wireQuickReasons(body, 'pa-act-reason');
  body.querySelectorAll('[data-pa-days]').forEach((chip) =>
    chip.addEventListener('click', () => {
      body.querySelector('#pa-days').value = chip.dataset.paDays;
      body.querySelectorAll('[data-pa-days]').forEach((c) => c.classList.toggle('active', c === chip));
    })
  );
  body.querySelector('#pa-act-go')?.addEventListener('click', async () => {
    const payload = {};
    const lines = [e.name];
    if (a.days) {
      const n = Number(body.querySelector('#pa-days').value);
      if (!Number.isInteger(n) || n < 1 || n > a.max) {
        showToast(`Indiquez un nombre de jours entre 1 et ${a.max}.`, 'error');
        body.querySelector('#pa-days').focus();
        return;
      }
      payload.days = n;
      lines.push(`${a.title} : ${n} jours`);
    }
    if (kind === 'change-plan') {
      payload.planCode = body.querySelector('#pa-plan-code').value;
      lines.push(`${planLabel(sub.planCode)} → ${planLabel(payload.planCode)}`);
    }
    const reason = readReason(body, 'pa-act-reason');
    if (!reason) return;
    payload.reason = reason;
    lines.push(`Motif : ${reason}`);
    try {
      await saFetch(`/api/admin/clients/${encodeURIComponent(e.companyId)}/${kind}`, {
        method: 'POST',
        body: payload,
        confirmSummary: { title: `${a.title} ?`, lines },
      });
      closeSaModal();
      showToast(a.done(payload.days), 'success');
      await loadSheet(e.companyId);
    } catch (err) {
      reportError(err);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Plus › Tarifs et paiements (écrans existants : historique, comptes de réception, taux, tarifs)
// ---------------------------------------------------------------------------------------------
async function loadTarifs() {
  const root = loading('Chargement des tarifs et paiements…');
  try {
    const ov = (await saFetch('/api/admin/finance/overview')).data;
    if (isStale(root)) return;
    state.overview = ov;
  } catch (err) {
    if (isStale(root)) return;
    root.innerHTML = `<div class="card"><p>${esc(err.message)}</p></div>`;
    return;
  }
  const ov = state.overview;
  const mc = ov.multiCurrency || {};
  const txs = ov.transactions || [];
  const accounts = ov.receptionAccounts || [];
  const owner = can('pricing:write');
  root.innerHTML = `
    <section class="card">
      <div class="pa-section-title"><h3>Historique des paiements d’abonnement (${txs.length})</h3></div>
      <div class="pa-list">
        ${txs.length
          ? txs
            .map(
              (tx) => `<div class="pa-card-item">
                <div class="pa-row"><button type="button" class="pa-link" data-pa-open-client="${esc(tx.company_id)}">${esc(tx.company_name)} ${flag(tx.country_code)}</button>${txPill(tx.status)}</div>
                <div class="pa-row"><span class="pa-meta">${esc(fmtDate(tx.created_at))} · ${esc(methodLabel(tx.payment_method))} · ${esc(tx.manual_reference || tx.transaction_ref)}</span><span class="pa-amount">${esc(fmtMoney(tx.gross_amount, tx.currency))}</span></div>
              </div>`
            )
            .join('')
          : '<div class="pa-empty">Aucun paiement.</div>'}
      </div>
    </section>

    <section class="card">
      <div class="pa-section-title"><h3>Comptes de réception</h3></div>
      <div class="pa-list">
        ${accounts.length
          ? accounts
            .map(
              (ra) => `<div class="pa-card-item">
                <div class="pa-row"><strong>${flag(ra.country_code)} ${esc(ra.account_label)}</strong><span class="status-pill ${ra.is_active ? 'status-open' : 'status-closed'}">${ra.is_active ? 'Actif' : 'Inactif'}</span></div>
                <div class="pa-meta mono">${esc(ra.merchant_number_or_iban)} · ${esc(currencyLabel(ra.currency_code))}</div>
              </div>`
            )
            .join('')
          : '<div class="pa-empty">Aucun compte.</div>'}
      </div>
    </section>

    ${owner
      ? `<section class="card">
          <div class="pa-section-title"><h3>Taux de change et tarifs locaux</h3></div>
          <form id="form-sa-exchange-rate" class="form-stack" style="margin-bottom:18px;padding-bottom:14px;border-bottom:1px solid var(--border);">
            <div class="field-row">
              <div class="field">
                <label for="sa-fx-rate">Taux 1 FCFA → GNF</label>
                <input id="sa-fx-rate" data-field="rate" type="number" step="0.01" min="0.01" required value="${esc(String(mc.exchangeRates?.find((r) => r.base_currency === 'XOF' && r.target_currency === 'GNF')?.rate || 15))}" />
              </div>
              <div class="field">
                <label for="sa-fx-source">Source</label>
                <input id="sa-fx-source" data-field="source" type="text" required value="Référence Super-Admin" />
              </div>
            </div>
            <button type="submit" class="btn btn-outline btn-sm">Mettre à jour le taux FCFA → GNF</button>
          </form>
          <form id="form-sa-country-price" class="form-stack">
            <div class="field-row">
              <div class="field">
                <label for="sa-cp-country">Pays</label>
                <select id="sa-cp-country" data-field="countryCode">
                  <option value="SN">🇸🇳 Sénégal (FCFA)</option>
                  <option value="GN">🇬🇳 Guinée (GNF)</option>
                </select>
              </div>
              <div class="field">
                <label for="sa-cp-plan">Formule</label>
                <select id="sa-cp-plan" data-field="planCode">
                  <option value="ESSENTIEL">Essentiel</option>
                  <option value="PRO" selected>Pro</option>
                  <option value="ENTREPRISE">Entreprise</option>
                </select>
              </div>
              <div class="field">
                <label for="sa-cp-price">Prix mensuel local</label>
                <input id="sa-cp-price" data-field="localPrice referencePrice" type="number" min="0" required placeholder="29000 ou 435000" />
              </div>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">Enregistrer le tarif mensuel local</button>
          </form>
        </section>`
      : ''}`;
  wireClientLinks(root);
  root.querySelector('#form-sa-exchange-rate')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const rate = Number(document.getElementById('sa-fx-rate').value);
      const source = document.getElementById('sa-fx-source').value.trim();
      await saFetch('/api/admin/finance/exchange-rates', { method: 'PUT', body: { baseCurrency: 'XOF', targetCurrency: 'GNF', rate, source } });
      showToast(`Taux mis à jour : 1 FCFA = ${rate} GNF`, 'success');
      await loadTarifs();
    } catch (err) {
      reportError(err);
    }
  });
  root.querySelector('#form-sa-country-price')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const countryCode = document.getElementById('sa-cp-country').value;
      const planCode = document.getElementById('sa-cp-plan').value;
      const localPrice = Number(document.getElementById('sa-cp-price').value);
      const currencyCode = countryCode === 'GN' ? 'GNF' : 'XOF';
      await saFetch('/api/admin/finance/country-prices', {
        method: 'PUT',
        body: { countryCode, planCode, billingPeriod: 'monthly', referencePrice: localPrice, localPrice, currencyCode, setupFee: 0 },
      });
      showToast(`Tarif ${planLabel(planCode)} (${countryCode}) mis à jour : ${localPrice} ${currencyLabel(currencyCode)}`, 'success');
      await loadTarifs();
    } catch (err) {
      reportError(err);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Session, menu « Plus », entrée dans l'application
// ---------------------------------------------------------------------------------------------
function setAdminToken(active) {
  state.authenticated = Boolean(active);
}

function showLoginView() {
  setAdminToken(null);
  closeMore();
  closeSaModal();
  showView('admin-login-view');
}

// Super-Admin lot 1 : session perdue (expirée, inactive, révoquée) → retour à l'écran de connexion.
setAuthLostHandler(() => {
  showLoginView();
});

function openMore() {
  document.getElementById('pa-more-backdrop')?.classList.remove('hidden');
}
function closeMore() {
  document.getElementById('pa-more-backdrop')?.classList.add('hidden');
}

async function enterApp() {
  try {
    const me = await saFetch('/api/admin/auth/me', { skipAuthReset: true });
    state.role = me.data?.user?.role || 'read_only';
  } catch {
    state.role = 'read_only';
  }
  setAdminToken(true);
  showView('admin-app-view');
  const { page, id } = pageFromHash(location.hash);
  await go(page, id, { replace: true });
  if (page !== 'home' && page !== 'pending') await refreshPendingCount();
}

async function logout() {
  try {
    await saFetch('/api/admin/auth/logout', { method: 'POST', skipAuthReset: true });
  } catch {
    // ignore
  }
  setAdminToken(null);
  showLoginView();
  showToast('Déconnecté de l’administration', 'info');
}

document.addEventListener('click', (e) => {
  const nav = e.target.closest('[data-pa-nav]');
  if (nav && (nav.closest('.pa-tabs') || nav.closest('.pa-bottomnav') || nav.closest('#pa-more-backdrop'))) {
    e.preventDefault();
    go(nav.dataset.paNav);
    return;
  }
  if (e.target.closest('[data-pa-close]')) closeSaModal();
});
document.getElementById('pa-more-btn')?.addEventListener('click', openMore);
document.getElementById('pa-more-close')?.addEventListener('click', closeMore);
document.getElementById('pa-more-backdrop')?.addEventListener('click', (e) => {
  if (e.target.id === 'pa-more-backdrop') closeMore();
});
document.getElementById('pa-more-logout')?.addEventListener('click', logout);
document.getElementById('btn-sa-logout')?.addEventListener('click', logout);
window.addEventListener('popstate', () => {
  if (!state.authenticated) return;
  const { page, id } = pageFromHash(location.hash);
  openPage(page, id);
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  closeMore();
  if (document.getElementById('sa-confirm-backdrop')?.classList.contains('hidden')) closeSaModal();
});

document.getElementById('sa-modal-close')?.addEventListener('click', closeSaModal);
document.getElementById('sa-modal-backdrop')?.addEventListener('click', (e) => {
  if (e.target.id === 'sa-modal-backdrop') closeSaModal();
});

document.getElementById('admin-login-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const submitBtn = e.target.querySelector('button[type="submit"]');
  const prevLabel = submitBtn?.textContent;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Connexion en cours...';
  }
  try {
    const res = await saFetch('/api/admin/auth/login', {
      method: 'POST',
      skipAuthReset: true,
      body: {
        email: document.getElementById('sa-email').value.trim(),
        password: document.getElementById('sa-password').value,
      },
    });
    document.getElementById('sa-password').value = '';
    if (res.data.state === 'enroll') {
      startEnrollment(() => {
        showToast('Double authentification activée.', 'success');
        enterApp();
      });
    } else {
      showView('admin-mfa-view');
      document.getElementById('sa-mfa-code')?.focus();
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = prevLabel || 'Connexion Espace Propriétaire';
    }
  }
});

document.getElementById('admin-mfa-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('sa-mfa-code');
  const btn = e.target.querySelector('button[type="submit"]');
  if (btn) btn.disabled = true;
  try {
    const res = await saFetch('/api/admin/auth/mfa', { method: 'POST', skipAuthReset: true, body: { code: input.value.trim() } });
    input.value = '';
    if (res.data.remainingRecoveryCodes !== null && res.data.remainingRecoveryCodes !== undefined) {
      showToast(`Code de secours utilisé : il vous en reste ${res.data.remainingRecoveryCodes}.`, 'info');
    }
    await enterApp();
  } catch (err) {
    input.value = '';
    showToast(err.message, 'error');
    if (err.code === 'ADMIN_CHALLENGE_EXPIRED' || err.code === 'ADMIN_AUTH_REQUIRED' || err.code === 'ADMIN_ACCOUNT_LOCKED') showLoginView();
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('btn-sa-mfa-cancel')?.addEventListener('click', async () => {
  try {
    await saFetch('/api/admin/auth/logout', { method: 'POST', skipAuthReset: true });
  } catch {
    // ignore
  }
  showLoginView();
});

// ---------------------------------------------------------------------------------------------
// Mot de passe oublié : demande du lien, puis lien + code TOTP (ou code de secours) + nouveau mot de passe
// ---------------------------------------------------------------------------------------------
let resetToken = null;

document.getElementById('btn-sa-forgot')?.addEventListener('click', () => {
  const email = document.getElementById('sa-email')?.value.trim() || '';
  const input = document.getElementById('sa-forgot-email');
  if (input && email) input.value = email;
  document.getElementById('sa-forgot-done')?.classList.add('hidden');
  showView('admin-forgot-view');
  input?.focus();
});

document.getElementById('btn-sa-forgot-back')?.addEventListener('click', () => showLoginView());
document.getElementById('btn-sa-reset-back')?.addEventListener('click', () => {
  resetToken = null;
  showLoginView();
});

document.getElementById('admin-forgot-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button[type="submit"]');
  if (btn) btn.disabled = true;
  try {
    const res = await saFetch('/api/admin/auth/password/forgot', {
      method: 'POST',
      skipAuthReset: true,
      body: { email: document.getElementById('sa-forgot-email').value.trim() },
    });
    const done = document.getElementById('sa-forgot-done');
    if (done) {
      done.textContent = res.message || 'Si cette adresse correspond à un compte, un lien vient d’être envoyé.';
      done.classList.remove('hidden');
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('admin-reset-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const pwd = document.getElementById('sa-reset-password');
  const pwd2 = document.getElementById('sa-reset-password2');
  const code = document.getElementById('sa-reset-code');
  if (pwd.value !== pwd2.value) {
    showToast('Les deux mots de passe ne correspondent pas.', 'error');
    return;
  }
  const btn = e.target.querySelector('button[type="submit"]');
  if (btn) btn.disabled = true;
  try {
    const res = await saFetch('/api/admin/auth/password/reset', {
      method: 'POST',
      skipAuthReset: true,
      body: { token: resetToken, code: code.value.trim(), newPassword: pwd.value },
    });
    resetToken = null;
    pwd.value = '';
    pwd2.value = '';
    code.value = '';
    showToast(res.message || 'Mot de passe modifié. Reconnectez-vous.', 'success');
    showLoginView();
  } catch (err) {
    code.value = '';
    showToast(err.message, 'error');
    if (err.code === 'ADMIN_RESET_LINK_INVALID' || err.code === 'ADMIN_RESET_NEEDS_MFA') {
      resetToken = null;
      showLoginView();
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

/** Lien reçu par e-mail : #reinitialiser=<jeton>. Le jeton est retiré aussitôt de la barre d'adresse. */
function takeResetTokenFromHash() {
  const m = /^#reinitialiser=([A-Za-z0-9_\-%.~]+)$/.exec(location.hash || '');
  if (!m) return null;
  history.replaceState(null, '', location.pathname);
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

// Lien collé dans un onglet d'administration déjà ouvert : seul le fragment change, pas de rechargement.
window.addEventListener('hashchange', () => {
  const token = takeResetTokenFromHash();
  if (!token) return;
  resetToken = token;
  showView('admin-reset-view');
  document.getElementById('sa-reset-code')?.focus();
});

async function init() {
  const linkToken = takeResetTokenFromHash();
  if (linkToken) {
    resetToken = linkToken;
    showView('admin-reset-view');
    document.getElementById('sa-reset-code')?.focus();
    return;
  }
  try {
    const me = await saFetch('/api/admin/auth/me', { skipAuthReset: true });
    const st = me.data?.state;
    if (st === 'active') {
      await enterApp();
      return;
    }
    if (st === 'pending_mfa') {
      showView('admin-mfa-view');
      return;
    }
    if (st === 'enroll') {
      startEnrollment(() => enterApp());
      return;
    }
  } catch {
    // pas de session
  }
  showLoginView();
}

init();

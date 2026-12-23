// Étape 3, partie A — vue d'ensemble, finances, historique, « Mon compte », mot de passe obligatoire
// et centre de contrôle de l'équipe. Toutes les décisions d'accès restent celles du serveur : ce module
// n'affiche que ce que l'API renvoie (portée, groupes, établissements).
import { apiFetch, currencyLabel, esc, fmtDate, fmtMoney, fmtQty, roleLabel, showToast } from './api.js';
import { fieldLabel, valueLabel } from './labels.js';
import { permissionLabel } from './staff-ui.js';
import { skeletonHtml, reducedByDevice, reducedByUser, setReduceMotion } from './motion.js';

// -------------------------------------------------------------
// État local du module
// -------------------------------------------------------------
/** Accord simple : « 1 ticket », « 2 tickets ». */
const pl = (n, one, many) => `${n} ${Number(n) > 1 ? many : one}`;

function freshState(companyKey, tab = 'equipe') {
  return {
    overview: null,
    overviewLoading: false,
    overviewError: '',
    finance: null,
    financeLoading: false,
    financeError: '',
    financeFilter: { from: '', to: '', companyId: '' },
    audit: { filters: { userId: '', group: '', companyId: '', from: '', to: '', technical: false }, rows: [], nextCursor: null, scope: null, loading: false, loaded: false, error: '' },
    pinFailures: null,
    tab,
    companyKey,
  };
}

function cc(state) {
  const key = state.company?.id || '';
  if (!state.cc) state.cc = freshState(key);
  // Changement d'établissement : on repart de zéro (en gardant l'onglet choisi).
  else if (state.cc.companyKey !== key) state.cc = freshState(key, state.cc.tab);
  return state.cc;
}

function isOwner(state) {
  return state.role?.isOwner === true || state.role?.permissions?.all === true;
}

// Étape 3B : squelette (forme de l’écran) au lieu d’une carte vide pendant le chargement
function loader(label) {
  return skeletonHtml(label);
}

function errorCard(message, retryId) {
  return `<div class="card" style="padding:20px;">
    <p style="margin:0 0 10px;">${esc(message)}</p>
    <button type="button" class="btn btn-outline btn-sm" id="${esc(retryId)}">Réessayer</button>
  </div>`;
}

function noticesHtml(state) {
  const notices = Array.isArray(state.notices) ? state.notices : [];
  if (!notices.length) return '';
  return notices
    .map(
      (n) => `<div class="card cc-notice" role="status">
        <strong>Sécurité</strong> — ${esc(n.message)}
        ${n.code === 'PIN_RENEWAL_RECOMMENDED' ? '<button type="button" class="btn btn-outline btn-sm" data-route-go="staff">Ouvrir l’équipe</button>' : ''}
      </div>`
    )
    .join('');
}

function bindRouteLinks(h) {
  document.querySelectorAll('[data-route-go]').forEach((b) =>
    b.addEventListener('click', () => h.setRoute(b.dataset.routeGo))
  );
}

async function downloadFile(url, fallbackName) {
  const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
  if (!res.ok) {
    let message = 'Export impossible pour le moment.';
    try {
      const body = await res.json();
      message = body?.error?.message || body?.message || message;
    } catch {
      // réponse non JSON
    }
    throw new Error(message);
  }
  const blob = await res.blob();
  const disposition = res.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="([^"]+)"/);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = match ? match[1] : fallbackName;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
  if (res.headers.get('X-Audit-Next-Cursor')) {
    showToast('Export limité aux 5 000 lignes les plus récentes : affinez la période pour la suite.', 'warning');
  }
}

// -------------------------------------------------------------
// 1. VUE D'ENSEMBLE (propriétaire)
// -------------------------------------------------------------
async function loadOverview(state, h) {
  const s = cc(state);
  if (s.overviewLoading) return;
  s.overviewLoading = true;
  s.overviewError = '';
  try {
    const res = await apiFetch('/api/overview');
    s.overview = res.data;
  } catch (err) {
    s.overviewError = err?.message || 'Vue d’ensemble indisponible.';
  } finally {
    s.overviewLoading = false;
    if (state.route === 'overview') h.renderRoute();
  }
}

function subscriptionLabel(sub) {
  if (!sub) return '—';
  if (sub.isReadOnly) return '<span class="status-pill status-closed">Lecture seule</span>';
  if (sub.status === 'trial') return `<span class="status-pill status-pending">Essai (${esc(sub.daysRemaining)} j)</span>`;
  if (sub.status === 'active') return `<span class="status-pill status-open">${esc(sub.planName || 'Actif')}</span>`;
  return `<span class="status-pill status-neutral">${esc(sub.status)}</span>`;
}

export function renderOverview(state) {
  const s = cc(state);
  if (s.overviewError && !s.overview) return noticesHtml(state) + errorCard(s.overviewError, 'btn-overview-retry');
  if (!s.overview) return noticesHtml(state) + loader('Chargement de la vue d’ensemble…');
  const { establishments, totalsByCurrency } = s.overview;
  const totals = Object.entries(totalsByCurrency || {});
  return `
    ${noticesHtml(state)}
    <div class="kpi-grid cc-kpis">
      ${totals
        .map(
          ([cur, t]) => `
        <div class="card kpi-card">
          <div class="kpi-label">Chiffre d’affaires du jour${totals.length > 1 ? ` (${esc(currencyLabel(cur))})` : ''}</div>
          <div class="kpi-value">${fmtMoney(t.todayRevenue, cur)}</div>
          <div class="kpi-foot">${esc(pl(t.todayTickets, 'ticket', 'tickets'))} · ${pl(establishments.length, 'établissement', 'établissements')}</div>
        </div>
        <div class="card kpi-card">
          <div class="kpi-label">30 derniers jours${totals.length > 1 ? ` (${esc(currencyLabel(cur))})` : ''}</div>
          <div class="kpi-value">${fmtMoney(t.revenue30d, cur)}</div>
          <div class="kpi-foot">Ventes encaissées, tous établissements</div>
        </div>`
        )
        .join('')}
      <div class="card kpi-card">
        <div class="kpi-label">Équipe active</div>
        <div class="kpi-value">${establishments.reduce((a, e) => a + e.activeStaff, 0)}</div>
        <div class="kpi-foot">${pl(establishments.reduce((a, e) => a + e.openCashSessions, 0), 'caisse ouverte', 'caisses ouvertes')}</div>
      </div>
    </div>

    <div class="card">
      <div class="section-head" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <h3>Mes établissements</h3>
        <button type="button" class="btn btn-outline btn-sm" id="btn-overview-refresh">Actualiser</button>
      </div>
      <div class="table-wrap">
        <table class="responsive-table">
          <thead><tr><th>Établissement</th><th>Aujourd’hui</th><th>Hier</th><th>Annulations</th><th>Caisse</th><th>Équipe</th><th>Abonnement</th></tr></thead>
          <tbody>
            ${establishments
              .map(
                (e) => `<tr>
                <td data-label="Établissement"><strong>${esc(e.name)}</strong>${e.current ? ' <span class="muted-text">(actif)</span>' : ''}</td>
                <td data-label="Aujourd’hui">${fmtMoney(e.todayRevenue, e.currency)} <span class="muted-text">· ${esc(e.todayTickets)} ${Number(e.todayTickets) > 1 ? 'tickets' : 'ticket'}</span></td>
                <td data-label="Hier">${fmtMoney(e.yesterdayRevenue, e.currency)}</td>
                <td data-label="Annulations">${esc(e.todayCancelled)}</td>
                <td data-label="Caisse">${e.openCashSessions > 0 ? '<span class="status-pill status-open">Ouverte</span>' : '<span class="status-pill status-closed">Fermée</span>'}</td>
                <td data-label="Équipe">${esc(e.activeStaff)}</td>
                <td data-label="Abonnement">${subscriptionLabel(e.subscription)}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
    <div class="cc-shortcuts">
      <button type="button" class="btn btn-outline" data-route-go="finance">Finances</button>
      <button type="button" class="btn btn-outline" data-route-go="staff">Équipe &amp; contrôle</button>
      <button type="button" class="btn btn-outline" data-route-go="audit">Historique</button>
    </div>`;
}

export function bindOverview(state, h) {
  const s = cc(state);
  bindRouteLinks(h);
  document.getElementById('btn-overview-refresh')?.addEventListener('click', () => {
    s.overview = null;
    h.renderRoute();
    loadOverview(state, h);
  });
  document.getElementById('btn-overview-retry')?.addEventListener('click', () => loadOverview(state, h));
  if (!s.overview && !s.overviewLoading && !s.overviewError) loadOverview(state, h);
}

// -------------------------------------------------------------
// 2. FINANCES (finance:read)
// -------------------------------------------------------------
async function loadFinance(state, h) {
  const s = cc(state);
  if (s.financeLoading) return;
  s.financeLoading = true;
  try {
    const f = s.financeFilter;
    const qs = new URLSearchParams();
    if (f.from) qs.set('from', f.from);
    if (f.to) qs.set('to', f.to);
    if (f.companyId) qs.set('companyId', f.companyId);
    const res = await apiFetch(`/api/overview/finance?${qs.toString()}`);
    s.finance = res.data;
    s.financeError = '';
  } catch (err) {
    s.financeError = err?.message || 'Finances indisponibles.';
  } finally {
    s.financeLoading = false;
    if (state.route === 'finance') h.renderRoute();
  }
}

function frDay(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso || '');
}

export function renderFinance(state) {
  const s = cc(state);
  const owner = isOwner(state);
  const establishments = Array.isArray(state.establishments) ? state.establishments.filter((e) => e.sameOrganization !== false) : [];
  const f = s.financeFilter;
  const filters = `
    <form id="finance-filter-form" class="card cc-filters" novalidate>
      <div class="field"><label for="fin-from">Du</label><input id="fin-from" type="date" value="${esc(f.from || s.finance?.from || '')}" /></div>
      <div class="field"><label for="fin-to">Au</label><input id="fin-to" type="date" value="${esc(f.to || s.finance?.to || '')}" /></div>
      ${
        owner && establishments.length > 1
          ? `<div class="field"><label for="fin-company">Établissement</label>
              <select id="fin-company">
                <option value="">Établissement actif</option>
                <option value="all" ${f.companyId === 'all' ? 'selected' : ''}>Tous mes établissements</option>
                ${establishments.map((e) => `<option value="${esc(e.id)}" ${f.companyId === e.id ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}
              </select></div>`
          : ''
      }
      <div class="cc-filter-actions"><button type="submit" class="btn btn-primary">Afficher</button></div>
    </form>`;
  if (s.financeError && !s.finance) return filters + errorCard(s.financeError, 'btn-finance-retry');
  if (!s.finance) return filters + loader('Calcul des finances…');
  const rows = s.finance.establishments || [];
  return `
    ${filters}
    <p class="muted-text" style="margin:0 0 10px;">Période du ${esc(frDay(s.finance.from))} au ${esc(frDay(s.finance.to))} · ventes encaissées, remboursements effectués, dépenses et achats réceptionnés.</p>
    ${rows
      .map(
        (r) => `
      <div class="card" style="margin-bottom:12px;">
        <div class="section-head"><h3>${esc(r.name)}</h3></div>
        <div class="kpi-grid cc-kpis">
          <div class="kpi-card"><div class="kpi-label">Chiffre d’affaires</div><div class="kpi-value">${fmtMoney(r.revenue, r.currency)}</div><div class="kpi-foot">${esc(pl(r.tickets, 'ticket', 'tickets'))} · panier moyen ${fmtMoney(r.averageBasket, r.currency)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Remboursements</div><div class="kpi-value">${fmtMoney(r.refunds, r.currency)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Dépenses</div><div class="kpi-value">${fmtMoney(r.expenses, r.currency)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Achats réceptionnés</div><div class="kpi-value">${fmtMoney(r.purchases, r.currency)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Solde de la période</div><div class="kpi-value" style="color:${r.balance >= 0 ? 'var(--success)' : 'var(--danger)'}">${fmtMoney(r.balance, r.currency)}</div></div>
        </div>
      </div>`
      )
      .join('')}`;
}

export function bindFinance(state, h) {
  const s = cc(state);
  document.getElementById('finance-filter-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const from = document.getElementById('fin-from')?.value || '';
    const to = document.getElementById('fin-to')?.value || '';
    if (from && to && from > to) {
      window.RestoFormErrors?.setFieldError(document.getElementById('fin-from'), 'La date de début doit précéder la date de fin.');
      return;
    }
    s.financeFilter = { from, to, companyId: document.getElementById('fin-company')?.value || '' };
    s.finance = null;
    h.renderRoute();
    loadFinance(state, h);
  });
  document.getElementById('btn-finance-retry')?.addEventListener('click', () => loadFinance(state, h));
  if (!s.finance && !s.financeLoading && !s.financeError) loadFinance(state, h);
}

// -------------------------------------------------------------
// 3. HISTORIQUE (/api/audit)
// -------------------------------------------------------------
// « admin » = écrit par le serveur de l'application (voir src/modules/audit/audit.router.ts).
const SOURCE_LABELS = { app: 'Application', admin: 'Application', trigger: 'Automatique', system: 'Automatique' };
const ROLE_CODE_LABELS = {
  owner: 'Propriétaire',
  manager: 'Gérant',
  cashier: 'Caissier',
  waiter: 'Serveur',
  kitchen: 'Cuisine',
  stock_manager: 'Gestionnaire de stock',
  accountant: 'Comptable',
  floor_manager: 'Chef de salle',
  custom: 'Personnalisé',
};
// Noms de champs et valeurs : table de traduction unique (js/labels.js).

function auditQuery(filters, extra = {}) {
  const qs = new URLSearchParams();
  if (filters.userId) qs.set('userId', filters.userId);
  if (filters.group) qs.set('group', filters.group);
  if (filters.companyId) qs.set('companyId', filters.companyId);
  if (filters.from) qs.set('from', filters.from);
  if (filters.to) qs.set('to', filters.to);
  if (filters.technical) qs.set('technical', '1');
  Object.entries(extra).forEach(([k, v]) => v && qs.set(k, v));
  return qs.toString();
}

async function loadAudit(state, h, { append = false } = {}) {
  const a = cc(state).audit;
  if (a.loading) return;
  a.loading = true;
  try {
    const res = await apiFetch(`/api/audit?${auditQuery(a.filters, append ? { cursor: a.nextCursor } : {})}`);
    a.rows = append ? [...a.rows, ...(res.data || [])] : res.data || [];
    a.nextCursor = res.nextCursor || null;
    a.scope = res.scope || a.scope;
    a.error = '';
  } catch (err) {
    a.error = err?.message || 'Historique indisponible.';
  } finally {
    a.loading = false;
    a.loaded = true;
    if (['audit', 'staff'].includes(state.route)) h.renderRoute();
  }
}


// Lot B : montants affichés au format monétaire (« 300 000 GNF » au lieu de « 300000 »).
let detailCurrency = 'XOF';
const MONEY_KEY = /(price|amount|total|cost|paid|change_?due|balance|discount_?value)/i;
const QTY_KEY = /^(quantity|output_?quantity|min_?stock_?alert|count)$/i;
const NUMERIC = /^-?\d+(\.\d+)?$/;

function fmtDetail(obj) {
  if (!obj) return '';
  // Le nom du poste suffit quand il est présent : son code ferait doublon.
  const hasRoleName = obj.role_name != null || obj.roleName != null;
  return Object.entries(obj)
    .filter(([k]) => !(hasRoleName && /^role_?code$/i.test(k)))
    .map(([k, v]) => {
      let val = v;
      if ((typeof v === 'number' || (typeof v === 'string' && NUMERIC.test(v))) && MONEY_KEY.test(k) && !/pct|rate/i.test(k)) val = fmtMoney(v, detailCurrency);
      else if ((typeof v === 'number' || (typeof v === 'string' && NUMERIC.test(v))) && QTY_KEY.test(k)) val = fmtQty(v);
      else if (Array.isArray(v)) val = (/role/i.test(k) ? v.map((x) => roleLabel(x)) : v.map((x) => (typeof x === 'string' ? permissionLabel(x) || valueLabel(x) : x))).join(', ');
      else if (v && typeof v === 'object') {
        // Lot D (D5) : jamais de données brutes : droits par leur nom, autres réglages « Nom : valeur ».
        const entries = Object.entries(v);
        if (entries.length && entries.every(([, x]) => typeof x === 'boolean')) {
          val = entries.filter(([, x]) => x).map(([x]) => permissionLabel(x) || fieldLabel(x)).join(', ') || 'aucun';
        } else {
          val = entries.map(([x, y]) => `${fieldLabel(x)} : ${y === true ? 'oui' : y === false ? 'non' : y && typeof y === 'object' ? '…' : valueLabel(y)}`).join(', ') || '—';
        }
      }
      else if (/^role(_?code)?$/i.test(k) && ROLE_CODE_LABELS[v]) val = ROLE_CODE_LABELS[v];
      else if (/role_?name/i.test(k) && typeof v === 'string') val = roleLabel(v);
      else if (typeof v === 'string') val = valueLabel(v);
      else if (v === true) val = 'oui';
      else if (v === false) val = 'non';
      return `<span class="cc-detail"><em>${esc(fieldLabel(k))}</em> ${esc(val ?? '—')}</span>`;
    })
    .join(' ');
}

function authorLabel(row) {
  return row.actorName || 'Système';
}

export function renderAudit(state) {
  detailCurrency = state.company?.currency || 'XOF';
  const a = cc(state).audit;
  const f = a.filters;
  const scope = a.scope;
  const owner = isOwner(state);
  const people = new Map();
  (state.staffMembers || []).forEach((m) => people.set(m.id, m.fullName));
  a.rows.forEach((r) => r.actorId && r.actorName && people.set(r.actorId, r.actorName));
  const groups = scope?.groups || [];
  const ests = scope?.establishments || [];

  const filters = `
    <form id="audit-filter-form" class="card cc-filters" novalidate>
      <div class="field"><label for="au-person">Personne</label>
        <select id="au-person"><option value="">Toutes</option>
          ${[...people.entries()].map(([id, name]) => `<option value="${esc(id)}" ${f.userId === id ? 'selected' : ''}>${esc(name)}</option>`).join('')}
        </select></div>
      <div class="field"><label for="au-group">Type d’action</label>
        <select id="au-group"><option value="">Toutes</option>
          ${groups.map((g) => `<option value="${esc(g.key)}" ${f.group === g.key ? 'selected' : ''}>${esc(g.label)}</option>`).join('')}
        </select></div>
      ${
        ests.length > 1
          ? `<div class="field"><label for="au-company">Établissement</label>
          <select id="au-company"><option value="">Tous</option>
            ${ests.map((e) => `<option value="${esc(e.id)}" ${f.companyId === e.id ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}
          </select></div>`
          : ''
      }
      <div class="field"><label for="au-from">Du</label><input id="au-from" type="date" value="${esc(f.from)}" /></div>
      <div class="field"><label for="au-to">Au</label><input id="au-to" type="date" value="${esc(f.to)}" /></div>
      <label class="cc-check"><input id="au-technical" type="checkbox" ${f.technical ? 'checked' : ''} /> Afficher le détail technique</label>
      <div class="cc-filter-actions">
        <button type="submit" class="btn btn-primary">Filtrer</button>
        <button type="button" class="btn btn-outline" id="btn-audit-csv">Export CSV</button>
        <button type="button" class="btn btn-outline" id="btn-audit-xlsx">Export Excel</button>
      </div>
    </form>
    ${
      !owner
        ? '<p class="muted-text" style="margin:0 0 10px;">Historique de votre établissement : actions de l’équipe, hors actions du propriétaire, données financières et abonnement.</p>'
        : ''
    }`;

  if (a.error && !a.loaded) return filters + errorCard(a.error, 'btn-audit-retry');
  if (!a.loaded) return filters + loader('Chargement de l’historique…');

  return `
    ${filters}
    <div class="card">
      <div class="table-wrap">
        <table class="responsive-table">
          <thead><tr><th>Date</th><th>Auteur</th><th>Action</th><th>Module</th>${ests.length > 1 ? '<th>Établissement</th>' : ''}<th>Source</th><th>Détail</th></tr></thead>
          <tbody>
            ${
              a.rows.length === 0
                ? `<tr><td colspan="7" class="muted-text" style="text-align:center;padding:18px;">Aucune action pour ces filtres.</td></tr>`
                : a.rows
                    .map(
                      (r) => `<tr>
                  <td data-label="Date">${esc(fmtDate(r.createdAt))}</td>
                  <td data-label="Auteur">${esc(authorLabel(r))}</td>
                  <td data-label="Action"><strong>${esc(r.actionLabel || r.action)}</strong></td>
                  <td data-label="Module">${esc(r.moduleLabel || '—')}${r.recordRef ? ` <span class="muted-text">${esc(r.recordRef)}</span>` : ''}</td>
                  ${ests.length > 1 ? `<td data-label="Établissement">${esc(r.companyName || '')}</td>` : ''}
                  <td data-label="Source">${esc(SOURCE_LABELS[r.source] || 'Application')}</td>
                  <td data-label="Détail">${r.before ? `<div class="cc-before">Avant : ${fmtDetail(r.before)}</div>` : ''}${r.after ? `<div>${r.before ? 'Après : ' : ''}${fmtDetail(r.after)}</div>` : ''}${!r.before && !r.after ? '<span class="muted-text">—</span>' : ''}</td>
                </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
      ${
        a.nextCursor
          ? `<div style="text-align:center;padding:12px;"><button type="button" class="btn btn-outline" id="btn-audit-more" ${a.loading ? 'disabled' : ''}>${a.loading ? 'Chargement…' : 'Afficher les 50 suivantes'}</button></div>`
          : ''
      }
    </div>`;
}

export function bindAudit(state, h) {
  const a = cc(state).audit;
  document.getElementById('audit-filter-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const from = document.getElementById('au-from')?.value || '';
    const to = document.getElementById('au-to')?.value || '';
    if (from && to && from > to) {
      window.RestoFormErrors?.setFieldError(document.getElementById('au-from'), 'La date de début doit précéder la date de fin.');
      return;
    }
    a.filters = {
      userId: document.getElementById('au-person')?.value || '',
      group: document.getElementById('au-group')?.value || '',
      companyId: document.getElementById('au-company')?.value || '',
      from,
      to,
      technical: Boolean(document.getElementById('au-technical')?.checked),
    };
    a.loaded = false;
    a.rows = [];
    h.renderRoute();
    loadAudit(state, h);
  });
  document.getElementById('btn-audit-more')?.addEventListener('click', () => loadAudit(state, h, { append: true }));
  document.getElementById('btn-audit-retry')?.addEventListener('click', () => loadAudit(state, h));
  const exportAs = (format) => async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      await downloadFile(`/api/audit?${auditQuery(a.filters, { format })}`, `historique.${format}`);
    } catch (err) {
      showToast(err?.message || 'Export impossible.', 'error');
    } finally {
      btn.disabled = false;
    }
  };
  document.getElementById('btn-audit-csv')?.addEventListener('click', exportAs('csv'));
  document.getElementById('btn-audit-xlsx')?.addEventListener('click', exportAs('xlsx'));
  if (!a.loaded && !a.loading) loadAudit(state, h);
}

// -------------------------------------------------------------
// 4. MON COMPTE et MOT DE PASSE OBLIGATOIRE
// -------------------------------------------------------------
function passwordFormHtml({ forced }) {
  return `
    <form id="change-password-form" class="form-stack" novalidate autocomplete="on">
      <input type="text" name="username" autocomplete="username" value="" hidden />
      <div class="field">
        <label for="cp-current">${forced ? 'Mot de passe provisoire reçu' : 'Mot de passe actuel'}</label>
        <input id="cp-current" data-field="currentPassword" type="password" required autocomplete="current-password" />
      </div>
      <div class="field">
        <label for="cp-new">Nouveau mot de passe</label>
        <input id="cp-new" data-field="newPassword" type="password" required minlength="8" maxlength="128" autocomplete="new-password"
          data-min-message="8 caractères au moins." />
        <small class="muted-text">8 caractères au moins, différent de l’actuel.</small>
      </div>
      <div class="field">
        <label for="cp-confirm">Confirmer le nouveau mot de passe</label>
        <input id="cp-confirm" data-field="confirmPassword" type="password" required autocomplete="new-password" />
      </div>
      <button type="submit" class="btn btn-primary">${forced ? 'Enregistrer et continuer' : 'Changer mon mot de passe'}</button>
    </form>`;
}

export function renderForcedPasswordChange(state) {
  return `
    <div class="cc-forced">
      <div class="card cc-forced-card">
        <h2 style="margin-top:0;">Choisissez votre mot de passe</h2>
        <p class="muted-text" style="line-height:1.6;">
          Bonjour ${esc(state.user?.full_name || '')}, votre compte a été créé avec un mot de passe provisoire.
          Pour votre sécurité, choisissez un mot de passe personnel avant de continuer.
        </p>
        ${passwordFormHtml({ forced: true })}
        <button type="button" class="btn btn-outline btn-sm" id="btn-forced-logout" style="margin-top:12px;">Se déconnecter</button>
      </div>
    </div>`;
}

export function renderAccount(state) {
  const roles = Array.isArray(state.roles) ? state.roles : [];
  return `
    ${noticesHtml(state)}
    <div class="two-col">
      <div class="card">
        <div class="section-head"><h3>Mon profil</h3></div>
        <dl class="cc-dl">
          <dt>Nom</dt><dd>${esc(state.user?.full_name || '—')}</dd>
          <dt>E-mail</dt><dd>${esc(state.user?.email || '—')}</dd>
          <dt>Espace</dt><dd>${esc(state.spaceLabel || '—')}</dd>
          <dt>Poste${roles.length > 1 ? 's' : ''}</dt><dd>${roles.length ? roles.map((r) => `${esc(roleLabel(r.name))}${r.isPrimary && roles.length > 1 ? ' (principal)' : ''}`).join(', ') : esc(state.role?.name || '—')}</dd>
          <dt>Établissement</dt><dd>${esc(state.company?.name || '—')}</dd>
        </dl>
      </div>
      <div class="card">
        <div class="section-head"><h3>Changer mon mot de passe</h3></div>
        ${
          state.isDemo
            ? '<p class="muted-text">Le compte de démonstration ne change pas de mot de passe.</p>'
            : `${passwordFormHtml({ forced: false })}
               <p class="muted-text" style="font-size:12px;margin-top:8px;">Vos autres sessions (autres appareils) seront fermées ; celle-ci reste ouverte.</p>`
        }
      </div>
    </div>
    ${logoutAllHtml(state)}
    ${displaySettingsHtml()}`;
}

/** Propriétaire seulement (hors démo) : fermer toutes les connexions de l'établissement. */
function logoutAllHtml(state) {
  if (!isOwner(state) || state.isDemo) return '';
  return `<div class="card" style="margin-top:16px;" id="logout-all-card">
      <div class="section-head"><h3>Appareils connectés</h3></div>
      <p class="muted-text" style="font-size:13px;margin-bottom:12px;">Un téléphone perdu ou une caisse prêtée ? Fermez toutes les connexions de vos restaurants, la vôtre comprise.</p>
      <button type="button" class="btn btn-outline" id="btn-logout-all">Déconnecter tous les appareils</button>
    </div>`;
}

/** Étape 3B : « Réduire les animations », enregistré sur CET appareil (aucune donnée envoyée au serveur). */
function displaySettingsHtml() {
  const byDevice = reducedByDevice();
  const checked = byDevice || reducedByUser();
  return `<div class="card" style="margin-top:16px;">
      <div class="section-head"><h3>Affichage</h3></div>
      <label class="motion-toggle" for="pref-reduce-motion">
        <input type="checkbox" id="pref-reduce-motion" ${checked ? 'checked' : ''} ${byDevice ? 'disabled' : ''} />
        <span><strong>Réduire les animations</strong>
          <span class="muted-text" style="display:block;font-size:12.5px;">${
            byDevice
              ? 'Réglé par votre appareil (préférence « réduire les animations » du système).'
              : 'Écrans et confirmations s’affichent directement, sans effet. Réglage propre à cet appareil.'
          }</span>
        </span>
      </label>
    </div>`;
}

export function bindAccount(state, h, { onPasswordChanged, onLogout } = {}) {
  bindRouteLinks(h);
  const form = document.getElementById('change-password-form');
  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    const currentPassword = document.getElementById('cp-current').value;
    const newPassword = document.getElementById('cp-new').value;
    const confirmPassword = document.getElementById('cp-confirm').value;
    const FE = window.RestoFormErrors;
    FE?.clearFormErrors(form);
    if (newPassword.length < 8) {
      FE?.setFieldError(document.getElementById('cp-new'), '8 caractères au moins.');
      return;
    }
    if (newPassword !== confirmPassword) {
      FE?.setFieldError(document.getElementById('cp-confirm'), 'Les deux mots de passe ne correspondent pas.');
      return;
    }
    if (newPassword === currentPassword) {
      FE?.setFieldError(document.getElementById('cp-new'), 'Choisissez un mot de passe différent de l’actuel.');
      return;
    }
    h.withFormSubmit(form, async () => {
      await apiFetch('/api/auth/change-password', { method: 'POST', body: { currentPassword, newPassword, confirmPassword } });
      form.reset();
      showToast('Mot de passe changé. Vos autres sessions ont été fermées.', 'success');
      await onPasswordChanged?.();
    });
  });
  document.getElementById('btn-forced-logout')?.addEventListener('click', () => onLogout?.());
  document.getElementById('btn-logout-all')?.addEventListener('click', () => {
    h.confirmActionModal?.({
      title: 'Déconnecter tous les appareils',
      message: 'Tous les téléphones et caisses devront se reconnecter. Continuer ?',
      confirmLabel: 'Déconnecter',
      variant: 'danger',
      onConfirm: async () => {
        await apiFetch('/api/auth/logout-all', { method: 'POST' });
        document.getElementById('btn-logout')?.click();
      },
    });
  });
  document.getElementById('pref-reduce-motion')?.addEventListener('change', (e) => {
    setReduceMotion(e.target.checked);
    showToast(e.target.checked ? 'Animations réduites sur cet appareil.' : 'Animations réactivées sur cet appareil.', 'success');
  });
}

// -------------------------------------------------------------
// 5. CENTRE DE CONTRÔLE (route « staff »)
// -------------------------------------------------------------
function ccTabs(state) {
  const owner = isOwner(state);
  const multi = (state.establishments || []).filter((e) => e.sameOrganization !== false).length > 1;
  const tabs = [{ key: 'equipe', label: 'Équipe' }];
  if (owner && multi) tabs.push({ key: 'etablissements', label: 'Établissements' });
  tabs.push({ key: 'historique', label: 'Historique' });
  tabs.push({ key: 'securite', label: 'Sécurité' });
  return tabs;
}

function renderSecurityTab(state) {
  const s = cc(state);
  const members = state.staffMembers || [];
  const failures = s.pinFailures;
  return `
    <div class="card" style="margin-bottom:12px;">
      <div class="section-head"><h3>Sessions ouvertes</h3></div>
      <p class="muted-text" style="margin-top:0;">« Déconnecter partout » ferme immédiatement toutes les sessions de la personne (aussi possible en lecture seule).</p>
      <div class="table-wrap">
        <table class="responsive-table">
          <thead><tr><th>Personne</th><th>Statut</th><th>Code PIN</th><th>Actions</th></tr></thead>
          <tbody>
            ${members
              .map(
                (m) => `<tr>
              <td data-label="Personne"><strong>${esc(m.fullName)}</strong><div class="muted-text" style="font-size:12px;">${esc(roleLabel(m.roleName || ''))}</div></td>
              <td data-label="Statut">${m.isActive ? '<span class="status-pill status-open">Actif</span>' : '<span class="status-pill status-closed">Suspendu</span>'}${m.mustChangePassword ? ' <span class="status-pill status-pending">Mot de passe provisoire</span>' : ''}</td>
              <td data-label="Code PIN">${m.hasPin ? `Défini${m.pinUpdatedAt ? ` le ${esc(fmtDate(m.pinUpdatedAt))}` : ''}` : '<span class="muted-text">Aucun</span>'}</td>
              <td data-label="Actions"><button type="button" class="btn btn-outline btn-sm" data-cc-sessions="${esc(m.id)}" data-cc-name="${esc(m.fullName)}">Sessions</button></td>
            </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
    <div class="card">
      <div class="section-head"><h3>Échecs de code PIN récents</h3></div>
      ${
        failures === null
          ? '<p class="muted-text">Chargement…</p>'
          : failures.length === 0
            ? '<p class="muted-text">Aucun échec récent.</p>'
            : `<ul class="cc-list">${failures
                .map((r) => `<li>${esc(fmtDate(r.createdAt))} — ${esc(r.actionLabel)}${r.actorName ? ` (${esc(r.actorName)})` : ''}</li>`)
                .join('')}</ul>`
      }
    </div>`;
}

function renderAssignmentsTab(state) {
  const members = (state.staffMembers || []).filter((m) => !m.isOwner && m.id !== state.user?.id);
  return `
    <div class="card">
      <div class="section-head"><h3>Affectations aux établissements</h3></div>
      <p class="muted-text" style="margin-top:0;">Affectez un membre de l’équipe à un autre de vos établissements. Le poste y est recréé à partir du modèle choisi ; retirer une affectation désactive l’accès sans rien effacer.</p>
      <div class="table-wrap">
        <table class="responsive-table">
          <thead><tr><th>Personne</th><th>Poste ici</th><th>Actions</th></tr></thead>
          <tbody>
            ${
              members.length === 0
                ? '<tr><td colspan="3" class="muted-text" style="text-align:center;padding:16px;">Aucun employé à affecter.</td></tr>'
                : members
                    .map(
                      (m) => `<tr>
                  <td data-label="Personne"><strong>${esc(m.fullName)}</strong></td>
                  <td data-label="Poste ici">${esc(m.roleName ? roleLabel(m.roleName) : '—')}</td>
                  <td data-label="Actions"><button type="button" class="btn btn-outline btn-sm" data-cc-assign="${esc(m.id)}" data-cc-name="${esc(m.fullName)}">Gérer les établissements</button></td>
                </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    </div>`;
}

export function renderControlCenter(state, staffModuleHtml) {
  const s = cc(state);
  const tabs = ccTabs(state);
  if (!tabs.some((t) => t.key === s.tab)) s.tab = 'equipe';
  let body = '';
  if (s.tab === 'equipe') body = staffModuleHtml();
  else if (s.tab === 'historique') body = renderAudit(state);
  else if (s.tab === 'securite') body = renderSecurityTab(state);
  else if (s.tab === 'etablissements') body = renderAssignmentsTab(state);
  return `
    ${noticesHtml(state)}
    <div class="subtabs cc-tabs" role="tablist" style="margin-bottom:14px;">
      ${tabs
        .map(
          (t) => `<button type="button" role="tab" aria-selected="${s.tab === t.key}" class="subtab ${s.tab === t.key ? 'active' : ''}" data-cc-tab="${esc(t.key)}">${esc(t.label)}</button>`
        )
        .join('')}
    </div>
    ${body}`;
}

async function loadPinFailures(state, h) {
  const s = cc(state);
  try {
    const res = await apiFetch('/api/audit?group=connexions');
    s.pinFailures = (res.data || []).filter((r) => /^AUTH_PIN_SWITCH_(FAILED|REFUSED)$/.test(r.action)).slice(0, 15);
  } catch {
    s.pinFailures = [];
  }
  if (state.route === 'staff' && s.tab === 'securite') h.renderRoute();
}

function openSessionsModal(state, h, userId, name) {
  const render = (sessions) => `
    <div class="form-stack">
      ${
        sessions.length === 0
          ? '<p class="muted-text" style="margin:0;">Aucune session ouverte.</p>'
          : `<ul class="cc-list">${sessions
              .map((x) => `<li><strong>${esc(x.companyName)}</strong> — ${esc(x.device || 'Appareil inconnu')}<br><span class="muted-text" style="font-size:12px;">Ouverte le ${esc(fmtDate(x.openedAt))} · dernière activité ${esc(fmtDate(x.lastSeenAt || x.openedAt))}</span>${x.current ? ' <span class="status-pill status-open">cette session</span>' : ''}</li>`)
              .join('')}</ul>`
      }
      <div style="display:flex;gap:8px;justify-content:flex-end;">
        <button type="button" class="btn btn-outline" id="btn-cc-sessions-close">Fermer</button>
        <button type="button" class="btn btn-danger" id="btn-cc-revoke-all" ${sessions.filter((x) => !x.current).length === 0 ? 'disabled' : ''}>Déconnecter partout</button>
      </div>
    </div>`;
  h.openModal(`Sessions de ${name}`, '<p class="muted-text">Chargement…</p>');
  apiFetch(`/api/staff/${encodeURIComponent(userId)}/sessions`)
    .then((res) => {
      const body = document.getElementById('modal-body');
      if (!body) return;
      body.innerHTML = render(res.data || []);
      document.getElementById('btn-cc-sessions-close')?.addEventListener('click', h.closeModal);
      document.getElementById('btn-cc-revoke-all')?.addEventListener('click', async (ev) => {
        ev.currentTarget.disabled = true;
        try {
          const r = await apiFetch(`/api/staff/${encodeURIComponent(userId)}/sessions/revoke`, { method: 'POST', body: {} });
          showToast(r?.message || 'Sessions fermées.', 'success');
          h.closeModal();
        } catch (err) {
          showToast(err?.message || 'Déconnexion impossible.', 'error');
          ev.currentTarget.disabled = false;
        }
      });
    })
    .catch((err) => {
      h.closeModal();
      showToast(err?.message || 'Sessions indisponibles.', 'error');
    });
}

function presetList(state) {
  const presets = state.staffPresets?.presets || state.staffPresets?.rolePresets || [];
  return presets.filter((p) => p.code !== 'owner');
}

function openAssignmentsModal(state, h, userId, name) {
  h.openModal(`Établissements de ${name}`, '<p class="muted-text">Chargement…</p>');
  const presets = presetList(state);
  const load = () =>
    apiFetch(`/api/staff/${encodeURIComponent(userId)}/assignments`)
      .then((res) => {
        const body = document.getElementById('modal-body');
        if (!body) return;
        const rows = (res.data || []).filter((x) => !x.current);
        body.innerHTML = `
          <div class="form-stack">
            ${
              rows.length === 0
                ? '<p class="muted-text" style="margin:0;">Aucun autre établissement dans votre organisation.</p>'
                : rows
                    .map(
                      (x) => `
              <div class="card cc-assign-card">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                  <strong>${esc(x.companyName)}</strong>
                  ${
                    x.assigned && x.isActive
                      ? `<span class="status-pill status-open">${esc(x.primaryRoleName || 'Affecté')}</span>`
                      : x.assigned
                        ? '<span class="status-pill status-closed">Affectation retirée</span>'
                        : '<span class="status-pill status-neutral">Non affecté</span>'
                  }
                </div>
                ${
                  x.assigned && x.isActive
                    ? `<button type="button" class="btn btn-outline btn-sm" data-cc-unassign="${esc(x.companyId)}" style="margin-top:8px;">Retirer l’affectation</button>`
                    : `<form class="form-stack cc-assign-form" id="assign-form-${esc(x.companyId)}" data-company="${esc(x.companyId)}" novalidate style="margin-top:8px;">
                        <div class="field"><label>Postes</label>
                          <div class="cc-preset-grid">${presets
                            .map((p) => `<label class="cc-check"><input type="checkbox" value="${esc(p.code)}" data-field="rolePresets" /> ${esc(p.name)}</label>`)
                            .join('')}</div></div>
                        <div class="field"><label for="assign-primary-${esc(x.companyId)}">Poste principal</label>
                          <select id="assign-primary-${esc(x.companyId)}" data-field="primaryRolePreset"><option value="">Le premier coché</option>
                          ${presets.map((p) => `<option value="${esc(p.code)}">${esc(p.name)}</option>`).join('')}</select></div>
                        <button type="submit" class="btn btn-primary btn-sm">Affecter</button>
                      </form>`
                }
              </div>`
                    )
                    .join('')
            }
          </div>`;
        body.querySelectorAll('.cc-assign-form').forEach((form) =>
          form.addEventListener('submit', (e) => {
            e.preventDefault();
            const codes = [...form.querySelectorAll('input[type="checkbox"]:checked')].map((i) => i.value);
            if (!codes.length) {
              window.RestoFormErrors?.setFieldError(form.querySelector('input[type="checkbox"]'), 'Choisissez au moins un poste.');
              return;
            }
            const primary = form.querySelector('select')?.value || codes[0];
            if (!codes.includes(primary)) {
              window.RestoFormErrors?.setFieldError(form.querySelector('select'), 'Le poste principal doit faire partie des postes cochés.');
              return;
            }
            h.withFormSubmit(form, async () => {
              await apiFetch(`/api/staff/${encodeURIComponent(userId)}/assignments`, {
                method: 'POST',
                body: { companyId: form.dataset.company, rolePresets: codes, primaryRolePreset: primary },
              });
              showToast('Affectation enregistrée.', 'success');
              load();
            });
          })
        );
        body.querySelectorAll('[data-cc-unassign]').forEach((btn) =>
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            try {
              await apiFetch(`/api/staff/${encodeURIComponent(userId)}/assignments/${encodeURIComponent(btn.dataset.ccUnassign)}`, { method: 'DELETE' });
              showToast('Affectation retirée.', 'success');
              load();
            } catch (err) {
              showToast(err?.message || 'Retrait impossible.', 'error');
              btn.disabled = false;
            }
          })
        );
      })
      .catch((err) => {
        h.closeModal();
        showToast(err?.message || 'Affectations indisponibles.', 'error');
      });
  load();
}

export function bindControlCenter(state, h, bindStaff) {
  const s = cc(state);
  bindRouteLinks(h);
  document.querySelectorAll('[data-cc-tab]').forEach((b) =>
    b.addEventListener('click', () => {
      s.tab = b.dataset.ccTab;
      h.renderRoute();
    })
  );
  if (s.tab === 'equipe') bindStaff();
  else if (s.tab === 'historique') bindAudit(state, h);
  else if (s.tab === 'securite') {
    document.querySelectorAll('[data-cc-sessions]').forEach((b) =>
      b.addEventListener('click', () => openSessionsModal(state, h, b.dataset.ccSessions, b.dataset.ccName))
    );
    if (s.pinFailures === null) loadPinFailures(state, h);
  } else if (s.tab === 'etablissements') {
    document.querySelectorAll('[data-cc-assign]').forEach((b) =>
      b.addEventListener('click', () => openAssignmentsModal(state, h, b.dataset.ccAssign, b.dataset.ccName))
    );
  }
}

/** Invalide les vues mises en cache (après une écriture ou une actualisation manuelle). */
export function invalidateControlCenter(state) {
  if (!state.cc) return;
  state.cc.overview = null;
  state.cc.overviewError = '';
  state.cc.finance = null;
  state.cc.financeError = '';
  state.cc.audit.loaded = false;
  state.cc.audit.rows = [];
  state.cc.pinFailures = null;
}

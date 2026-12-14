import { esc, fmtDate, fmtMoney, showToast } from '/js/api.js';
import '/js/form-errors.js';
import { setPasswordVisibility } from '/js/password-toggle.js';
import {
  renderJournalPage,
  renderSecurityPage,
  saFetch,
  setAuthLostHandler,
  showView,
  startEnrollment,
} from '/admin-core.js';

// Nettoyage de l'ancien jeton localStorage (migration vers cookie HttpOnly)
try {
  localStorage.removeItem('restogest_super_admin_token');
} catch {
  // ignore
}

const state = {
  authenticated: false,
  subtab: 'pending',
  countryFilter: '',
  statusFilter: '',
  searchEst: '',
  searchUsers: '',
  searchAudit: '',
  overview: null,
  establishments: [],
  users: [],
  auditLogs: [],
  alerts: [],
  alertCounts: null,
  lastCreatedDemo: null,
};

function openSaModal(title, html) {
  const titleEl = document.getElementById('sa-modal-title');
  const bodyEl = document.getElementById('sa-modal-body');
  if (titleEl) titleEl.textContent = title;
  if (bodyEl) bodyEl.innerHTML = html;
  document.getElementById('sa-modal-backdrop')?.classList.remove('hidden');
}

function closeSaModal() {
  document.getElementById('sa-modal-backdrop')?.classList.add('hidden');
  const bodyEl = document.getElementById('sa-modal-body');
  if (bodyEl) bodyEl.innerHTML = '';
}

function setAdminToken(active) {
  state.authenticated = Boolean(active);
}

function showLoginView() {
  setAdminToken(null);
  showView('admin-login-view');
}

function showAppView() {
  showView('admin-app-view');
}

// Super-Admin lot 1 : session perdue (expirée, inactive, révoquée) → retour à l'écran de connexion.
setAuthLostHandler(() => {
  showLoginView();
});

/** Pages : tableau de bord, sécurité du compte (#securite), journal administrateur (#journal). */
async function openPage(page) {
  const root = document.getElementById('admin-main-content');
  if (!root) return;
  if (page === 'security') {
    if (location.hash !== '#securite') history.replaceState(null, '', '#securite');
    await renderSecurityPage(root);
    return;
  }
  if (page === 'journal') {
    if (location.hash !== '#journal') history.replaceState(null, '', '#journal');
    await renderJournalPage(root);
    return;
  }
  if (location.hash) history.replaceState(null, '', location.pathname);
  await loadAdminData();
}

async function enterApp() {
  setAdminToken(true);
  showAppView();
  const hash = location.hash;
  await openPage(hash === '#securite' ? 'security' : hash === '#journal' ? 'journal' : 'dashboard');
}

function statusPill(status) {
  const labels = {
    active: 'Actif',
    trial: 'Essai',
    pending_payment: 'En attente',
    pending: 'En attente',
    confirmed: 'Validé',
    failed: 'Refusé',
    refunded: 'Remboursé',
    expired: 'Expiré',
    past_due: 'Impayé',
    suspended: 'Suspendu',
  };
  const cls =
    status === 'active' || status === 'confirmed'
      ? 'status-open'
      : status === 'pending' || status === 'pending_payment' || status === 'trial'
        ? 'status-pending'
        : 'status-closed';
  return `<span class="status-pill ${cls}">${esc(labels[status] || status)}</span>`;
}

async function loadAdminData() {
  if (!state.authenticated) return;
  const refreshBtn = document.getElementById('btn-sa-refresh');
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = 'Actualisation...';
  }
  try {
    const settled = await Promise.allSettled([
      saFetch(`/api/admin/finance/overview?countryCode=${encodeURIComponent(state.countryFilter)}`),
      saFetch(`/api/admin/establishments?countryCode=${encodeURIComponent(state.countryFilter)}&status=${encodeURIComponent(state.statusFilter)}`),
      saFetch(`/api/admin/users?countryCode=${encodeURIComponent(state.countryFilter)}`),
      saFetch('/api/admin/audit-logs?limit=100'),
      saFetch('/api/admin/alerts'),
    ]);

    if (settled[0].status === 'fulfilled') state.overview = settled[0].value.data;
    if (settled[1].status === 'fulfilled') state.establishments = settled[1].value.data || [];
    if (settled[2].status === 'fulfilled') state.users = settled[2].value.data || [];
    if (settled[3].status === 'fulfilled') state.auditLogs = settled[3].value.data || [];
    if (settled[4].status === 'fulfilled') {
      state.alerts = settled[4].value.data?.alerts || [];
      state.alertCounts = settled[4].value.data?.counts || null;
    }

    if (settled.every((r) => r.status === 'rejected')) {
      showToast(settled[0].reason?.message || 'Impossible de charger les données Super-Admin', 'error');
      return;
    }
    renderAdminDashboard();
  } finally {
    if (refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.textContent = '🔄 Actualiser';
    }
  }
}

async function openEstablishmentDetail(companyId) {
  openSaModal('Chargement de la fiche...', '<p class="muted-text">Récupération des données de l’établissement...</p>');
  try {
    const res = await saFetch(`/api/admin/establishments/${encodeURIComponent(companyId)}`);
    const d = res.data;
    const est = d.establishment;
    const users = d.users || [];
    const stats = d.stats || {};
    const txs = d.transactions || [];
    const logs = d.recentAudit || [];

    openSaModal(
      `Fiche : ${est.name}`,
      `
        <div class="form-stack" style="gap:16px;">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;padding:12px 14px;border:1px solid var(--border);border-radius:12px;">
            <div>
              <strong style="font-size:16px;">${esc(est.name)}</strong>
              <div class="muted-text" style="font-size:12px;">
                ${est.country_code === 'GN' ? '🇬🇳 Guinée (GNF)' : '🇸🇳 Sénégal (XOF)'} • Type : ${esc(est.business_type)} • Inscrit le ${esc(fmtDate(est.created_at))}
              </div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              ${statusPill(est.is_active === false ? 'suspended' : est.subscription_status)}
              ${est.subscription_id
        ? `<button type="button" class="btn btn-success btn-sm" id="sa-det-extend">+30j</button>`
        : ''
      }
              <button type="button" class="btn ${est.is_active === false ? 'btn-success' : 'btn-danger'} btn-sm" id="sa-det-toggle">
                ${est.is_active === false ? 'Réactiver l’établissement' : 'Suspendre l’établissement'}
              </button>
            </div>
          </div>

          <div class="kpi-grid">
            <div class="card kpi-card"><div class="kpi-label">Utilisateurs</div><div class="kpi-value">${users.length}</div></div>
            <div class="card kpi-card"><div class="kpi-label">Produits</div><div class="kpi-value">${stats.products_count || 0}</div></div>
            <div class="card kpi-card"><div class="kpi-label">Ventes validées</div><div class="kpi-value">${stats.completed_sales_count || 0}</div></div>
            <div class="card kpi-card"><div class="kpi-label">Tables QR / Caisses</div><div class="kpi-value">${stats.tables_count || 0} / ${stats.open_cash_sessions_count || 0}</div></div>
          </div>

          <div class="card">
            <h4 style="margin:0 0 8px;">Abonnement</h4>
            <div style="font-size:13px;display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px;">
              <div>Plan : <strong>${esc(est.plan_code)}</strong> (${esc(est.billing_period)})</div>
              <div>Échéance : <strong>${est.current_period_end ? esc(fmtDate(est.current_period_end)) : '—'}</strong></div>
              <div>Dernier paiement : <strong>${esc(est.last_payment_method || '—')}</strong> ${est.last_payment_ref ? `(${esc(est.last_payment_ref)})` : ''}</div>
            </div>
          </div>

          <div class="card">
            <h4 style="margin:0 0 8px;">Utilisateurs &amp; Rôles (${users.length})</h4>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead><tr><th>Nom / E-mail</th><th>Rôle</th><th>Statut</th></tr></thead>
                <tbody>
                  ${users.length === 0
        ? '<tr><td colspan="3" class="muted-text">Aucun utilisateur</td></tr>'
        : users
          .map(
            (u) => `<tr>
                              <td><strong>${esc(u.full_name)}</strong><div class="muted-text" style="font-size:11px;">${esc(u.email)}</div></td>
                              <td>${esc(u.role_name || 'Utilisateur')}</td>
                              <td>${statusPill(u.is_active && u.membership_active ? 'active' : 'suspended')}</td>
                            </tr>`
          )
          .join('')
      }
                </tbody>
              </table>
            </div>
          </div>

          <div class="card">
            <h4 style="margin:0 0 8px;">Historique paiements abonnement (${txs.length})</h4>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead><tr><th>Réf.</th><th>Montant</th><th>Moyen</th><th>Statut</th></tr></thead>
                <tbody>
                  ${txs.length === 0
        ? '<tr><td colspan="4" class="muted-text">Aucune transaction enregistrée.</td></tr>'
        : txs
          .map(
            (tx) => `<tr>
                              <td class="mono">${esc(tx.transaction_ref)}<div class="muted-text" style="font-size:10px;">${esc(fmtDate(tx.created_at))}</div></td>
                              <td class="mono">${esc(fmtMoney(tx.gross_amount, tx.currency))}</td>
                              <td>${esc(tx.payment_method)} ${tx.manual_reference ? `(${esc(tx.manual_reference)})` : ''}</td>
                              <td>${statusPill(tx.status)}</td>
                            </tr>`
          )
          .join('')
      }
                </tbody>
              </table>
            </div>
          </div>

          <div class="card">
            <h4 style="margin:0 0 8px;">Activité récente (${logs.length})</h4>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead><tr><th>Date</th><th>Action</th><th>Cible</th><th>Acteur</th></tr></thead>
                <tbody>
                  ${logs.length === 0
        ? '<tr><td colspan="4" class="muted-text">Aucune activité récente.</td></tr>'
        : logs
          .slice(0, 12)
          .map(
            (l) => `<tr>
                              <td class="mono" style="font-size:11px;">${esc(fmtDate(l.created_at))}</td>
                              <td><strong>${esc(l.action)}</strong></td>
                              <td class="mono" style="font-size:11px;">${esc(l.table_name)}</td>
                              <td class="muted-text" style="font-size:11px;">${esc(l.user_email || 'Système')}</td>
                            </tr>`
          )
          .join('')
      }
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `
    );

    document.getElementById('sa-det-extend')?.addEventListener('click', async () => {
      try {
        await saFetch(`/api/admin/finance/subscriptions/${est.subscription_id}/status`, {
          method: 'POST',
          body: { status: 'active', extendDays: 30, reason: 'Activation +30j depuis fiche /admin' },
        });
        showToast('Abonnement prolongé (+30 jours)', 'success');
        await loadAdminData();
        await openEstablishmentDetail(companyId);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('sa-det-toggle')?.addEventListener('click', async () => {
      const nextActive = est.is_active === false;
      if (!window.confirm(nextActive ? 'Réactiver cet établissement ?' : 'Suspendre cet établissement et couper ses sessions ?')) return;
      try {
        await saFetch(`/api/admin/establishments/${est.id}/status`, {
          method: 'POST',
          body: { isActive: nextActive, reason: nextActive ? 'Réactivation fiche /admin' : 'Suspension fiche /admin' },
        });
        showToast(nextActive ? 'Établissement réactivé' : 'Établissement suspendu', nextActive ? 'success' : 'info');
        await loadAdminData();
        await openEstablishmentDetail(companyId);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  } catch (err) {
    openSaModal('Erreur', `<p class="muted-text">${esc(err.message)}</p>`);
  }
}

function renderAdminDashboard() {
  const root = document.getElementById('admin-main-content');
  if (!root || !state.overview) return;

  const ov = state.overview;
  const mc = ov.multiCurrency || {};
  const byCur = mc.totalsByCurrency || [];
  const xofStats = byCur.find((c) => c.currency === 'XOF') || { grossConfirmed: 0, pendingAmount: 0, confirmedCount: 0, pendingCount: 0 };
  const gnfStats = byCur.find((c) => c.currency === 'GNF') || { grossConfirmed: 0, pendingAmount: 0, confirmedCount: 0, pendingCount: 0 };
  const txs = ov.transactions || [];
  const pendingTxs = txs.filter((t) => t.status === 'pending');
  const qEst = (state.searchEst || '').toLowerCase();
  const establishments = (state.establishments || []).filter(
    (e) =>
      !qEst ||
      String(e.name || '').toLowerCase().includes(qEst) ||
      String(e.owner_email || '').toLowerCase().includes(qEst) ||
      String(e.owner_name || '').toLowerCase().includes(qEst)
  );
  const qUsr = (state.searchUsers || '').toLowerCase();
  const users = (state.users || []).filter(
    (u) =>
      !qUsr ||
      String(u.full_name || '').toLowerCase().includes(qUsr) ||
      String(u.email || '').toLowerCase().includes(qUsr) ||
      String(u.company_name || '').toLowerCase().includes(qUsr)
  );
  const qAud = (state.searchAudit || '').toLowerCase();
  const auditLogs = (state.auditLogs || []).filter(
    (ev) =>
      !qAud ||
      String(ev.action || '').toLowerCase().includes(qAud) ||
      String(ev.company_name || '').toLowerCase().includes(qAud) ||
      String(ev.user_email || '').toLowerCase().includes(qAud)
  );
  const alerts = state.alerts || [];
  const receptionAccounts = ov.receptionAccounts || [];

  root.innerHTML = `
    ${alerts.length > 0
      ? `<div class="card" style="margin-bottom:16px;border-color:rgba(245,158,11,0.5);background:rgba(245,158,11,0.06);">
            <div class="section-head" style="margin-bottom:8px;"><h3 style="margin:0;">🔔 Alertes &amp; Notifications Plateforme (${alerts.length})</h3></div>
            <div style="display:flex;flex-direction:column;gap:8px;">
              ${alerts
        .map(
          (a) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 10px;border-radius:8px;background:var(--bg-card);border:1px solid var(--border);font-size:13px;">
                    <div>
                      <strong>${esc(a.title)}</strong>
                      <div class="muted-text" style="font-size:12px;">${esc(a.detail)}</div>
                    </div>
                    <button type="button" class="btn btn-outline btn-sm" data-sa-goto="${esc(a.targetTab)}">Consulter</button>
                  </div>`
        )
        .join('')}
            </div>
          </div>`
      : ''
    }

    <div class="kpi-grid" style="margin-bottom:20px;">
      <div class="card kpi-card">
        <div class="kpi-label">🇸🇳 Sénégal (XOF — FCFA)</div>
        <div class="kpi-value" style="color:var(--success)">${esc(fmtMoney(xofStats.grossConfirmed, 'XOF'))}</div>
        <div class="kpi-foot">${xofStats.confirmedCount} validé(s) • En attente : ${esc(fmtMoney(xofStats.pendingAmount, 'XOF'))}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">🇬🇳 Guinée (GNF — Franc Guinéen)</div>
        <div class="kpi-value" style="color:var(--primary)">${esc(fmtMoney(gnfStats.grossConfirmed, 'GNF'))}</div>
        <div class="kpi-foot">${gnfStats.confirmedCount} validé(s) • En attente : ${esc(fmtMoney(gnfStats.pendingAmount, 'GNF'))}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Établissements Inscrits</div>
        <div class="kpi-value">${establishments.length}</div>
        <div class="kpi-foot">
          Actifs: ${ov.kpis?.activeSubscriptionsCount || 0} • Essai: ${ov.kpis?.trialSubscriptionsCount || 0} • Expirés: ${ov.kpis?.expiredOrSuspendedCount || 0}
        </div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Abonnements à Valider</div>
        <div class="kpi-value" style="color:${pendingTxs.length > 0 ? '#f59e0b' : 'var(--success)'}">${pendingTxs.length}</div>
        <div class="kpi-foot">Wave, Orange Money &amp; Carte UBA</div>
      </div>
    </div>

    <div class="card" style="margin-bottom:16px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
        <div class="subtabs" style="margin:0;">
          <button type="button" class="subtab ${state.subtab === 'pending' ? 'active' : ''}" data-sa-tab="pending">
            ⏳ Paiements à Valider (${pendingTxs.length})
          </button>
          <button type="button" class="subtab ${state.subtab === 'establishments' ? 'active' : ''}" data-sa-tab="establishments">
            🏢 Établissements (${establishments.length})
          </button>
          <button type="button" class="subtab ${state.subtab === 'history' ? 'active' : ''}" data-sa-tab="history">
            💳 Historique Complet (${txs.length})
          </button>
          <button type="button" class="subtab ${state.subtab === 'reception' ? 'active' : ''}" data-sa-tab="reception">
            📱 Comptes Marchands &amp; Tarifs
          </button>
          <button type="button" class="subtab ${state.subtab === 'users' ? 'active' : ''}" data-sa-tab="users">
            👥 Utilisateurs (${users.length})
          </button>
          <button type="button" class="subtab ${state.subtab === 'audit' ? 'active' : ''}" data-sa-tab="audit">
            📋 Journaux (${auditLogs.length})
          </button>
          <button type="button" class="subtab ${state.subtab === 'control' ? 'active' : ''}" data-sa-tab="control">
            ⚙️ Centre de Contrôle Admin
          </button>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <select id="adm-flt-country" class="input-inline" style="max-width:160px;">
            <option value="" ${state.countryFilter === '' ? 'selected' : ''}>🇸🇳🇬🇳 Tous (SN &amp; GN)</option>
            <option value="SN" ${state.countryFilter === 'SN' ? 'selected' : ''}>🇸🇳 Sénégal (XOF)</option>
            <option value="GN" ${state.countryFilter === 'GN' ? 'selected' : ''}>🇬🇳 Guinée (GNF)</option>
          </select>
        </div>
      </div>
    </div>

    ${state.subtab === 'pending'
      ? `
          <div class="card">
            <div class="section-head"><h3>Validation des Paiements d'Abonnement (Wave, Orange Money, UBA)</h3></div>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead>
                  <tr><th>Date / Réf.</th><th>Établissement</th><th>Pays</th><th>Formule</th><th>Montant</th><th>Moyen / Réf. Client</th><th>Décision</th></tr>
                </thead>
                <tbody>
                  ${pendingTxs.length === 0
        ? '<tr><td colspan="7" class="muted-text">Aucun paiement en attente de validation.</td></tr>'
        : pendingTxs
          .map(
            (tx) => `<tr>
                              <td class="mono"><strong>${esc(tx.transaction_ref)}</strong><div class="muted-text" style="font-size:11px;">${esc(fmtDate(tx.created_at))}</div></td>
                              <td><strong>${esc(tx.company_name)}</strong><div class="muted-text" style="font-size:11px;">${esc(tx.payer_phone || '')}</div></td>
                              <td>${tx.country_code === 'GN' ? '🇬🇳 Guinée' : '🇸🇳 Sénégal'}</td>
                              <td>${esc(tx.plan_code)} (${esc(tx.billing_period)})</td>
                              <td class="mono"><strong>${esc(fmtMoney(tx.gross_amount, tx.currency))}</strong></td>
                              <td>${esc(tx.payment_method)} <div class="mono" style="font-size:11px;color:#fdba74;">${esc(tx.manual_reference || '—')}</div></td>
                              <td>
                                <div style="display:flex;gap:6px;">
                                  <button type="button" class="btn btn-success btn-sm" data-adm-confirm="${esc(tx.id)}">✓ Valider</button>
                                  <button type="button" class="btn btn-danger btn-sm" data-adm-reject="${esc(tx.id)}">✕ Refuser</button>
                                </div>
                              </td>
                            </tr>`
          )
          .join('')
      }
                </tbody>
              </table>
            </div>
          </div>
        `
      : ''
    }

    ${state.subtab === 'establishments'
      ? `
          <div class="card" style="margin-bottom:16px;border-color:rgba(249,115,22,0.45);">
            <div class="section-head">
              <div>
                <h3 style="margin:0;">✨ Créer un compte / restaurant de démonstration</h3>
                <p class="muted-text" style="margin:4px 0 0;font-size:12px;">
                  Enregistrement immédiat dans PostgreSQL — le testeur peut se connecter tout de suite sur l'accueil.
                </p>
              </div>
            </div>
            <form id="form-sa-create-demo" class="form-stack" style="margin-top:12px;">
              <div class="field-row">
                <div class="field">
                  <label for="demo-company-name">Nom de l'établissement (mention « (Démo) » ajoutée auto.)</label>
                  <input id="demo-company-name" data-field="companyName" type="text" required minlength="2" placeholder="Ex: Restaurant Teranga (Démo)" />
                </div>
                <div class="field">
                  <label for="demo-email">E-mail de connexion</label>
                  <input id="demo-email" data-field="email" type="email" required placeholder="testeur@myrestogest.com" />
                </div>
              </div>
              <div class="field-row">
                <div class="field">
                  <label for="demo-password">Mot de passe provisoire (8 car. min.)</label>
                  <div style="display:flex;gap:6px;">
                    <input id="demo-password" data-field="password" type="password" required minlength="8" placeholder="DemoResto2026!" autocomplete="new-password" style="flex:1;" />
                    <button type="button" id="btn-gen-demo-pwd" class="btn btn-outline btn-sm">Aléatoire</button>
                  </div>
                </div>
                <div class="field">
                  <label for="demo-country">Pays &amp; Devise</label>
                  <select id="demo-country" data-field="countryCode">
                    <option value="SN">🇸🇳 Sénégal (XOF — FCFA)</option>
                    <option value="GN">🇬🇳 Guinée (GNF — Franc Guinéen)</option>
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
              <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
                <button type="submit" class="btn btn-primary">Créer l'accès Démo immédiatement</button>
              </div>
            </form>

            ${state.lastCreatedDemo
        ? `<div style="margin-top:14px;padding:12px 14px;border-radius:10px;background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.4);font-size:13px;">
                    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                      <strong>✅ Compte démo prêt : ${esc(state.lastCreatedDemo.companyName)} (${esc(state.lastCreatedDemo.countryCode)} / ${esc(state.lastCreatedDemo.currency)})</strong>
                      <button type="button" id="btn-copy-demo-creds" class="btn btn-success btn-sm">📋 Copier les accès</button>
                    </div>
                    <div class="mono" style="margin-top:6px;font-size:12px;">
                      URL : ${esc(window.location.origin)}/ &nbsp;|&nbsp; E-mail : <strong>${esc(state.lastCreatedDemo.email)}</strong> &nbsp;|&nbsp; Mot de passe : <strong>${esc(state.lastCreatedDemo.password)}</strong> &nbsp;|&nbsp; Statut : ${esc(state.lastCreatedDemo.status)}
                    </div>
                  </div>`
        : ''
      }
          </div>

          <div class="card">
            <div class="section-head" style="gap:8px;flex-wrap:wrap;">
              <h3>Liste des Établissements Inscrits (Sénégal &amp; Guinée)</h3>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <input id="adm-search-est" class="input-inline" style="max-width:210px;" placeholder="Rechercher resto / e-mail..." value="${esc(state.searchEst)}" />
                <select id="adm-flt-status" class="input-inline" style="max-width:160px;">
                  <option value="" ${state.statusFilter === '' ? 'selected' : ''}>Tous les statuts</option>
                  <option value="active" ${state.statusFilter === 'active' ? 'selected' : ''}>Actif</option>
                  <option value="pending_payment" ${state.statusFilter === 'pending_payment' ? 'selected' : ''}>En attente</option>
                  <option value="trial" ${state.statusFilter === 'trial' ? 'selected' : ''}>Essai</option>
                  <option value="expired" ${state.statusFilter === 'expired' ? 'selected' : ''}>Expiré</option>
                </select>
              </div>
            </div>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead>
                  <tr><th>Établissement</th><th>Gérant</th><th>Pays / Devise</th><th>Plan</th><th>Statut</th><th>Échéance</th><th>Action</th></tr>
                </thead>
                <tbody>
                  ${establishments.length === 0
        ? '<tr><td colspan="7" class="muted-text">Aucun établissement trouvé.</td></tr>'
        : establishments
          .map(
            (e) => `<tr>
                              <td><strong>${esc(e.name)}</strong><div class="muted-text" style="font-size:11px;">Inscrit le ${esc(fmtDate(e.created_at))}</div></td>
                              <td>${esc(e.owner_name || '—')}<div class="muted-text" style="font-size:11px;">${esc(e.owner_email || '')}</div></td>
                              <td>${e.country_code === 'GN' ? '🇬🇳 Guinée (GNF)' : '🇸🇳 Sénégal (XOF)'}</td>
                              <td>${esc(e.plan_code)} (${esc(e.billing_period)})</td>
                              <td>${statusPill(e.is_active === false ? 'suspended' : e.subscription_status)}</td>
                              <td>${e.current_period_end ? esc(fmtDate(e.current_period_end)) : '—'}</td>
                              <td>
                                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                                  <button type="button" class="btn btn-primary btn-sm" data-adm-view-company="${esc(e.id)}">Voir fiche</button>
                                  ${e.subscription_id
                ? `<button type="button" class="btn btn-success btn-sm" data-adm-activate-sub="${esc(e.subscription_id)}">+30j</button>
                                         <button type="button" class="btn btn-outline btn-sm" data-adm-expire-sub="${esc(e.subscription_id)}">Expirer</button>`
                : ''
              }
                                  ${e.is_active === false
                ? `<button type="button" class="btn btn-success btn-sm" data-adm-toggle-company="${esc(e.id)}" data-next-active="true">Réactiver</button>`
                : `<button type="button" class="btn btn-danger btn-sm" data-adm-toggle-company="${esc(e.id)}" data-next-active="false">Suspendre</button>`
              }
                                </div>
                              </td>
                            </tr>`
          )
          .join('')
      }
                </tbody>
              </table>
            </div>
          </div>
        `
      : ''
    }

    ${state.subtab === 'history'
      ? `
          <div class="card">
            <div class="section-head"><h3>Historique des Transactions SaaS</h3></div>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead><tr><th>Réf.</th><th>Établissement</th><th>Pays</th><th>Montant</th><th>Moyen</th><th>Statut</th></tr></thead>
                <tbody>
                  ${txs
        .map(
          (tx) => `<tr>
                        <td class="mono"><strong>${esc(tx.transaction_ref)}</strong><div class="muted-text" style="font-size:10px;">${esc(fmtDate(tx.created_at))}</div></td>
                        <td><strong>${esc(tx.company_name)}</strong></td>
                        <td>${tx.country_code === 'GN' ? '🇬🇳 GN' : '🇸🇳 SN'}</td>
                        <td class="mono">${esc(fmtMoney(tx.gross_amount, tx.currency))}</td>
                        <td>${esc(tx.payment_method)} ${tx.manual_reference ? `(${esc(tx.manual_reference)})` : ''}</td>
                        <td>${statusPill(tx.status)}</td>
                      </tr>`
        )
        .join('')}
                </tbody>
              </table>
            </div>
          </div>
        `
      : ''
    }

    ${state.subtab === 'reception'
      ? `
          <div class="card">
            <div class="section-head"><h3>Moyens de Réception Propriétaire MyRestoGest</h3></div>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead><tr><th>Pays</th><th>Libellé</th><th>Numéro Marchand / IBAN</th><th>Devise</th><th>Statut</th></tr></thead>
                <tbody>
                  ${receptionAccounts
        .map(
          (ra) => `<tr>
                        <td><strong>${esc(ra.country_code)}</strong></td>
                        <td>${esc(ra.account_label)}</td>
                        <td class="mono"><strong>${esc(ra.merchant_number_or_iban)}</strong></td>
                        <td>${esc(ra.currency_code)}</td>
                        <td>${statusPill(ra.is_active ? 'active' : 'expired')}</td>
                      </tr>`
        )
        .join('')}
                </tbody>
              </table>
            </div>
          </div>
        `
      : ''
    }

    ${state.subtab === 'users'
      ? `
          <div class="card">
            <div class="section-head">
              <h3>Utilisateurs des Établissements &amp; Permissions (${users.length})</h3>
            </div>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead>
                  <tr><th>Utilisateur</th><th>Établissement</th><th>Pays</th><th>Rôle / Permissions</th><th>Statut</th><th>Action</th></tr>
                </thead>
                <tbody>
                  ${users.length === 0
        ? '<tr><td colspan="6" class="muted-text">Aucun utilisateur enregistré.</td></tr>'
        : users
          .map((u) => {
            const perms = u.role_permissions && typeof u.role_permissions === 'object'
              ? (u.role_permissions.all ? 'Accès complet établissement' : Object.keys(u.role_permissions).join(', ') || 'Standard')
              : 'Standard';
            return `<tr>
                              <td><strong>${esc(u.full_name || '—')}</strong><div class="muted-text" style="font-size:11px;">${esc(u.email)}</div></td>
                              <td><strong>${esc(u.company_name || '—')}</strong></td>
                              <td>${u.country_code === 'GN' ? '🇬🇳 Guinée' : '🇸🇳 Sénégal'}</td>
                              <td><strong>${esc(u.role_name || 'Utilisateur')}</strong><div class="muted-text" style="font-size:11px;">${esc(perms)}</div></td>
                              <td>${statusPill(u.is_active ? 'active' : 'suspended')}</td>
                              <td>
                                ${u.is_active
                ? `<button type="button" class="btn btn-danger btn-sm" data-adm-toggle-user="${esc(u.id)}" data-next-active="false">Suspendre</button>`
                : `<button type="button" class="btn btn-success btn-sm" data-adm-toggle-user="${esc(u.id)}" data-next-active="true">Réactiver</button>`
              }
                              </td>
                            </tr>`;
          })
          .join('')
      }
                </tbody>
              </table>
            </div>
          </div>
        `
      : ''
    }

    ${state.subtab === 'audit'
      ? `
          <div class="card">
            <div class="section-head">
              <h3>Journaux d'Activité &amp; Sécurité (80 derniers événements)</h3>
            </div>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead>
                  <tr><th>Date</th><th>Action</th><th>Cible</th><th>Établissement</th><th>Acteur</th></tr>
                </thead>
                <tbody>
                  ${auditLogs.length === 0
        ? '<tr><td colspan="5" class="muted-text">Aucun événement consigné pour le moment.</td></tr>'
        : auditLogs
          .map(
            (ev) => `<tr>
                              <td class="mono" style="font-size:11px;">${esc(fmtDate(ev.created_at))}</td>
                              <td><strong>${esc(ev.action)}</strong></td>
                              <td class="mono" style="font-size:11px;">${esc(ev.table_name || '—')}</td>
                              <td>${esc(ev.company_name || 'Plateforme')}</td>
                              <td class="muted-text" style="font-size:11px;">${esc(ev.user_email || 'Système')}</td>
                            </tr>`
          )
          .join('')
      }
                </tbody>
              </table>
            </div>
          </div>
        `
      : ''
    }

    ${state.subtab === 'control'
      ? `
          <div class="two-col">
            <div class="card">
              <div class="section-head"><h3>🧭 Actions &amp; Paramètres Essentiels Super-Admin</h3></div>
              <div class="form-stack" style="font-size:13px;">
                <div style="padding:10px 12px;border:1px solid var(--border);border-radius:10px;display:flex;justify-content:space-between;align-items:center;gap:10px;">
                  <div>
                    <strong>1. Créer un compte / restaurant Démo</strong>
                    <div class="muted-text" style="font-size:12px;">Génère un accès immédiat (Sénégal XOF ou Guinée GNF) pour votre informaticien ou un prospect.</div>
                  </div>
                  <button type="button" class="btn btn-primary btn-sm" data-sa-goto="establishments">Ouvrir</button>
                </div>
                <div style="padding:10px 12px;border:1px solid var(--border);border-radius:10px;display:flex;justify-content:space-between;align-items:center;gap:10px;">
                  <div>
                    <strong>2. Valider ou refuser les paiements reçus (${pendingTxs.length})</strong>
                    <div class="muted-text" style="font-size:12px;">Contrôle Wave (+221 78 897 93 42), Orange Money et Carte UBA avant activation.</div>
                  </div>
                  <button type="button" class="btn btn-outline btn-sm" data-sa-goto="pending">Voir (${pendingTxs.length})</button>
                </div>
                <div style="padding:10px 12px;border:1px solid var(--border);border-radius:10px;display:flex;justify-content:space-between;align-items:center;gap:10px;">
                  <div>
                    <strong>3. Piloter les établissements (+30j / Expirer)</strong>
                    <div class="muted-text" style="font-size:12px;">Prolongez manuellement un abonnement, vérifiez les dates d'échéance ou suspendez un compte.</div>
                  </div>
                  <button type="button" class="btn btn-outline btn-sm" data-sa-goto="establishments">Gérer (${establishments.length})</button>
                </div>
                <div style="padding:10px 12px;border:1px solid var(--border);border-radius:10px;">
                  <strong>4. Identifiants &amp; Sécurité du compte Propriétaire</strong>
                  <div class="muted-text" style="font-size:12px;margin-top:4px;">
                    Modifiables via les variables d'environnement Vercel : <code class="mono">SUPER_ADMIN_EMAIL</code> et <code class="mono">SUPER_ADMIN_PASSWORD</code>.
                  </div>
                </div>
              </div>
            </div>

            <div class="card">
              <div class="section-head"><h3>💱 Taux de change &amp; Tarifs Locaux (XOF / GNF)</h3></div>
              <form id="form-sa-exchange-rate" class="form-stack" style="margin-bottom:18px;padding-bottom:14px;border-bottom:1px solid var(--border);">
                <div class="field-row">
                  <div class="field">
                    <label for="sa-fx-rate">Taux 1 XOF → GNF</label>
                    <input id="sa-fx-rate" data-field="rate" type="number" step="0.01" min="0.01" required value="${esc(String(mc.exchangeRates?.find((r) => r.base_currency === 'XOF' && r.target_currency === 'GNF')?.rate || 15))}" />
                  </div>
                  <div class="field">
                    <label for="sa-fx-source">Source</label>
                    <input id="sa-fx-source" data-field="source" type="text" required value="Référence Super-Admin" />
                  </div>
                </div>
                <button type="submit" class="btn btn-outline btn-sm">Mettre à jour le taux XOF → GNF</button>
              </form>

              <form id="form-sa-country-price" class="form-stack">
                <div class="field-row">
                  <div class="field">
                    <label for="sa-cp-country">Pays</label>
                    <select id="sa-cp-country" data-field="countryCode">
                      <option value="SN">🇸🇳 Sénégal (XOF)</option>
                      <option value="GN">🇬🇳 Guinée (GNF)</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="sa-cp-plan">Plan</label>
                    <select id="sa-cp-plan" data-field="planCode">
                      <option value="ESSENTIEL">ESSENTIEL</option>
                      <option value="PRO" selected>PRO</option>
                      <option value="ENTREPRISE">ENTREPRISE</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="sa-cp-price">Prix mensuel local</label>
                    <input id="sa-cp-price" data-field="localPrice referencePrice" type="number" min="0" required placeholder="29000 ou 435000" />
                  </div>
                </div>
                <button type="submit" class="btn btn-primary btn-sm">Enregistrer le tarif mensuel local</button>
              </form>
            </div>
          </div>
        `
      : ''
    }
  `;

  root.querySelectorAll('[data-sa-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.subtab = btn.dataset.saTab;
      renderAdminDashboard();
    });
  });

  document.getElementById('adm-flt-country')?.addEventListener('change', async (e) => {
    state.countryFilter = e.target.value;
    await loadAdminData();
  });

  document.getElementById('adm-flt-status')?.addEventListener('change', async (e) => {
    state.statusFilter = e.target.value;
    await loadAdminData();
  });

  root.querySelectorAll('[data-adm-confirm]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await saFetch(`/api/admin/finance/transactions/${btn.dataset.admConfirm}/confirm`, {
          method: 'POST',
          body: { note: 'Validé depuis Super-Admin /admin' },
        });
        showToast('Abonnement validé et activé !', 'success');
        await loadAdminData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  root.querySelectorAll('[data-adm-reject]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await saFetch(`/api/admin/finance/transactions/${btn.dataset.admReject}/reject`, {
          method: 'POST',
          body: { reason: 'Paiement non reçu ou référence invalide' },
        });
        showToast('Paiement refusé', 'info');
        await loadAdminData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  root.querySelectorAll('[data-adm-activate-sub]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await saFetch(`/api/admin/finance/subscriptions/${btn.dataset.admActivateSub}/status`, {
          method: 'POST',
          body: { status: 'active', extendDays: 30, reason: 'Activation manuelle (+30j) depuis /admin' },
        });
        showToast('Établissement activé (+30 jours)', 'success');
        await loadAdminData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  root.querySelectorAll('[data-adm-expire-sub]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ok = window.confirm('Confirmer la mise en statut « Expiré » pour cet établissement ?');
      if (!ok) return;
      try {
        await saFetch(`/api/admin/finance/subscriptions/${btn.dataset.admExpireSub}/status`, {
          method: 'POST',
          body: { status: 'expired', reason: 'Marqué expiré depuis /admin' },
        });
        showToast('Statut mis à jour sur Expiré', 'info');
        await loadAdminData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  root.querySelectorAll('[data-adm-toggle-company]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextActive = btn.dataset.nextActive === 'true';
      const label = nextActive ? 'réactiver cet établissement' : 'suspendre cet établissement (les sessions en cours seront immédiatement coupées)';
      if (!window.confirm(`Confirmez-vous vouloir ${label} ?`)) return;
      try {
        await saFetch(`/api/admin/establishments/${btn.dataset.admToggleCompany}/status`, {
          method: 'POST',
          body: { isActive: nextActive, reason: nextActive ? 'Réactivation manuelle /admin' : 'Suspension manuelle /admin' },
        });
        showToast(nextActive ? 'Établissement réactivé' : 'Établissement suspendu', nextActive ? 'success' : 'info');
        await loadAdminData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  root.querySelectorAll('[data-adm-toggle-user]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextActive = btn.dataset.nextActive === 'true';
      const label = nextActive ? 'réactiver ce compte utilisateur' : 'suspendre ce compte utilisateur';
      if (!window.confirm(`Confirmez-vous vouloir ${label} ?`)) return;
      try {
        await saFetch(`/api/admin/users/${btn.dataset.admToggleUser}/status`, {
          method: 'POST',
          body: { isActive: nextActive, reason: nextActive ? 'Réactivation manuelle /admin' : 'Suspension manuelle /admin' },
        });
        showToast(nextActive ? 'Utilisateur réactivé' : 'Utilisateur suspendu', nextActive ? 'success' : 'info');
        await loadAdminData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  root.querySelectorAll('[data-sa-goto]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.subtab = btn.dataset.saGoto;
      renderAdminDashboard();
    });
  });

  document.getElementById('btn-gen-demo-pwd')?.addEventListener('click', () => {
    const pwdInput = document.getElementById('demo-password');
    if (pwdInput) {
      pwdInput.value = `DemoRG-${Math.random().toString(36).slice(2, 8).toUpperCase()}26`;
      setPasswordVisibility(pwdInput, true);
    }
  });

  document.getElementById('form-sa-create-demo')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const companyName = document.getElementById('demo-company-name').value.trim();
      const email = document.getElementById('demo-email').value.trim();
      const password = document.getElementById('demo-password').value;
      const countryCode = document.getElementById('demo-country').value;
      const status = document.getElementById('demo-status').value;

      const res = await saFetch('/api/admin/establishments/demo', {
        method: 'POST',
        body: { companyName, email, password, countryCode, status },
      });

      state.lastCreatedDemo = {
        ...res.data,
        password,
      };
      showToast(`Compte démo « ${res.data.companyName} » créé et prêt !`, 'success');
      await loadAdminData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-copy-demo-creds')?.addEventListener('click', async () => {
    if (!state.lastCreatedDemo) return;
    const text = `Accès Démo MyRestoGest\nURL: ${window.location.origin}/\nÉtablissement: ${state.lastCreatedDemo.companyName}\nE-mail: ${state.lastCreatedDemo.email}\nMot de passe: ${state.lastCreatedDemo.password}`;
    try {
      await navigator.clipboard.writeText(text);
      showToast('Identifiants démo copiés dans le presse-papiers', 'success');
    } catch {
      showToast('Copiez manuellement les identifiants affichés ci-dessous', 'info');
    }
  });

  document.getElementById('form-sa-exchange-rate')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const rate = Number(document.getElementById('sa-fx-rate').value);
      const source = document.getElementById('sa-fx-source').value.trim();
      await saFetch('/api/admin/finance/exchange-rates', {
        method: 'PUT',
        body: { baseCurrency: 'XOF', targetCurrency: 'GNF', rate, source },
      });
      showToast(`Taux mis à jour : 1 XOF = ${rate} GNF`, 'success');
      await loadAdminData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('form-sa-country-price')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const countryCode = document.getElementById('sa-cp-country').value;
      const planCode = document.getElementById('sa-cp-plan').value;
      const localPrice = Number(document.getElementById('sa-cp-price').value);
      const currencyCode = countryCode === 'GN' ? 'GNF' : 'XOF';
      await saFetch('/api/admin/finance/country-prices', {
        method: 'PUT',
        body: {
          countryCode,
          planCode,
          billingPeriod: 'monthly',
          referencePrice: localPrice,
          localPrice,
          currencyCode,
          setupFee: 0,
        },
      });
      showToast(`Tarif ${planCode} (${countryCode}) mis à jour : ${localPrice} ${currencyCode}`, 'success');
      await loadAdminData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  root.querySelectorAll('[data-adm-view-company]').forEach((btn) => {
    btn.addEventListener('click', () => openEstablishmentDetail(btn.dataset.admViewCompany));
  });

  document.getElementById('adm-search-est')?.addEventListener('input', (e) => {
    state.searchEst = e.target.value;
    renderAdminDashboard();
    const inp = document.getElementById('adm-search-est');
    if (inp) {
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    }
  });
}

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

document.getElementById('btn-sa-refresh')?.addEventListener('click', () => openPage('dashboard'));
document.getElementById('btn-sa-dashboard')?.addEventListener('click', () => openPage('dashboard'));
document.getElementById('btn-sa-security')?.addEventListener('click', () => openPage('security'));
document.getElementById('btn-sa-journal')?.addEventListener('click', () => openPage('journal'));
document.getElementById('btn-sa-logout')?.addEventListener('click', async () => {
  try {
    await saFetch('/api/admin/auth/logout', { method: 'POST', skipAuthReset: true });
  } catch {
    // ignore
  }
  setAdminToken(null);
  showLoginView();
  showToast('Déconnecté de l’administration', 'info');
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

import { apiFetch, esc, fmtDate, fmtMoney, phoneExample, roleIsPersonalized, roleLabel, showToast } from './api.js';
import { renderIllustratedEmptyState } from './illustrations.js';
import { setPasswordVisibility } from './password-toggle.js';

// Catalogue intégré de secours (garantit que la matrice des 14 domaines s'affiche toujours, même avant réponse réseau)
/** Lot D (D5) : nom d'un droit en français (« catalog:write » → « Créer et modifier produits & catégories »). */
export function permissionLabel(key) {
  return FALLBACK_PERMISSIONS.find((p) => p.key === key)?.label || null;
}

const FALLBACK_PERMISSIONS = [
  { key: 'dashboard:read', label: 'Consulter le tableau de bord', group: '1. Tableau de bord' },
  { key: 'reports:read', label: 'Consulter les rapports & statistiques', group: '2. Rapports & statistiques' },
  { key: 'catalog:read', label: 'Consulter produits & catégories', group: '3. Produits & catégories' },
  { key: 'catalog:write', label: 'Créer et modifier produits & catégories', group: '3. Produits & catégories' },
  { key: 'catalog:delete', label: 'Supprimer ou archiver des produits / catégories', group: '3. Produits & catégories' },
  { key: 'recipes:read', label: 'Consulter les fiches recettes', group: '4. Recettes' },
  { key: 'recipes:write', label: 'Créer, modifier et supprimer des recettes', group: '4. Recettes' },
  { key: 'inventory:read', label: 'Consulter stocks, alertes & mouvements', group: '5. Stocks' },
  { key: 'inventory:write', label: 'Enregistrer entrées, pertes & ajustements stock', group: '5. Stocks' },
  { key: 'purchases:read', label: 'Consulter fournisseurs & bons d’achat', group: '6. Fournisseurs & achats' },
  { key: 'purchases:write', label: 'Créer, modifier & réceptionner achats / fournisseurs', group: '6. Fournisseurs & achats' },
  { key: 'pos:read', label: 'Consulter la caisse POS & l’historique des ventes', group: '7. Ventes (POS)' },
  { key: 'pos:write', label: 'Créer et modifier des paniers / tickets', group: '7. Ventes (POS)' },
  { key: 'pos:pay', label: 'Encaisser, finaliser et annuler des ventes', group: '7. Ventes (POS)' },
  { key: 'qr_orders:read', label: 'Consulter les commandes QR et l’écran pour la cuisine', group: '8. Commandes & Cuisine' },
  { key: 'qr_orders:write', label: 'Traiter commandes cuisine & appels serveur', group: '8. Commandes & Cuisine' },
  { key: 'tables:read', label: 'Consulter le plan de salle & les QR Codes', group: '9. Tables & QR Codes' },
  { key: 'tables:write', label: 'Créer, modifier & configurer tables / menu QR', group: '9. Tables & QR Codes' },
  { key: 'cash:read', label: 'Consulter la trésorerie & les rapports Z', group: '10. Caisse & Rapports Z' },
  { key: 'cash:write', label: 'Ouvrir et clôturer les sessions de caisse', group: '10. Caisse & Rapports Z' },
  { key: 'expenses:read', label: 'Consulter le journal des dépenses', group: '11. Dépenses' },
  { key: 'expenses:write', label: 'Enregistrer une dépense de caisse', group: '11. Dépenses' },
  { key: 'customers:read', label: 'Consulter le fichier clients', group: '12. Clients' },
  { key: 'customers:write', label: 'Créer, modifier et gérer des clients', group: '12. Clients' },
  { key: 'staff:manage', label: 'Gérer l’équipe, les rôles, PIN et autorisations', group: '13. Équipe & employés' },
  { key: 'settings:manage', label: 'Gérer les paramètres et l’abonnement', group: '14. Paramètres établissement' },
];

const FALLBACK_PRESETS = [
  {
    code: 'owner',
    name: 'Propriétaire',
    description: 'Accès complet à l’ensemble de l’établissement, aux finances, aux employés et aux paramètres.',
    permissions: { all: true },
  },
  {
    code: 'cashier',
    name: 'Caissier',
    description: 'Encaissements POS, ouverture/clôture de caisse, dépenses autorisées et suivi des tickets.',
    permissions: {
      'pos:read': true,
      'pos:write': true,
      'pos:pay': true,
      'cash:read': true,
      'cash:write': true,
      'expenses:read': true,
      'expenses:write': true,
      'qr_orders:read': true,
      'qr_orders:write': true,
      'catalog:read': true,
      'recipes:read': true,
      'tables:read': true,
      'customers:read': true,
      'customers:write': true,
    },
  },
  {
    code: 'waiter',
    name: 'Serveur',
    description: 'Prise de commandes sur tables, consultation de la carte et suivi des appels clients.',
    permissions: {
      'tables:read': true,
      'qr_orders:read': true,
      'qr_orders:write': true,
      'pos:read': true,
      'pos:write': true,
      'catalog:read': true,
      'recipes:read': true,
      'customers:read': true,
    },
  },
  {
    code: 'kitchen',
    name: 'Responsable de cuisine',
    description: 'Écran pour la cuisine, préparation des commandes, consultation des recettes et niveaux de stock.',
    permissions: {
      'qr_orders:read': true,
      'qr_orders:write': true,
      'catalog:read': true,
      'recipes:read': true,
      'inventory:read': true,
    },
  },
  {
    code: 'stock_manager',
    name: 'Gestionnaire de stock',
    description: 'Suivi des stocks, alertes, ajustements, pertes, fournisseurs, recettes et réceptions d’achats.',
    permissions: {
      'inventory:read': true,
      'inventory:write': true,
      'purchases:read': true,
      'purchases:write': true,
      'catalog:read': true,
      'catalog:write': true,
      'catalog:delete': true,
      'recipes:read': true,
      'recipes:write': true,
    },
  },
  {
    code: 'accountant',
    name: 'Comptable',
    description: 'Consultation des chiffres d’affaires, rapports Z, dépenses, achats et valorisation des stocks (lecture seule).',
    permissions: {
      'dashboard:read': true,
      'reports:read': true,
      'cash:read': true,
      'expenses:read': true,
      'pos:read': true,
      'purchases:read': true,
      'inventory:read': true,
      'customers:read': true,
    },
  },
  {
    code: 'floor_manager',
    name: 'Responsable de salle',
    description: 'Supervision des tables, commandes, service en salle, clients et encaissements.',
    permissions: {
      'dashboard:read': true,
      'reports:read': true,
      'tables:read': true,
      'tables:write': true,
      'qr_orders:read': true,
      'qr_orders:write': true,
      'pos:read': true,
      'pos:write': true,
      'pos:pay': true,
      'catalog:read': true,
      'recipes:read': true,
      'customers:read': true,
      'customers:write': true,
    },
  },
];

const AUDIT_ACTION_LABELS = {
  INSERT: 'Création',
  UPDATE: 'Modification',
  DELETE: 'Suppression',
  DELETE_PENDING_PAYMENT: 'Retrait paiement en attente',
  STAFF_MEMBER_CREATED: 'Création employé',
  STAFF_MEMBER_UPDATED: 'Modification profil / permissions',
  STAFF_MEMBER_ACTIVATED: 'Réactivation employé',
  STAFF_MEMBER_SUSPENDED: 'Suspension employé',
  STAFF_MEMBER_REMOVED: 'Retrait employé',
  STAFF_PIN_UPDATED: 'Code PIN configuré',
  STAFF_PIN_REMOVED: 'Code PIN désactivé',
  AUTH_LOGIN_SUCCESS: 'Connexion réussie',
  AUTH_LOGIN_FAILED: 'Échec connexion',
  AUTH_PIN_SWITCH_SUCCESS: 'Changement rapide par PIN',
  AUTH_PIN_SWITCH_FAILED: 'Échec code PIN',
  TERMS_ACCEPTED_ON_REGISTER: 'Acceptation CGU/CGV à l’inscription',
  TERMS_REACCEPTED: 'Ré-acceptation CGU/CGV',
  AUTH_PIN_SWITCH_REFUSED: 'Changement par PIN refusé',
  STAFF_MEMBER_REATTACHED: 'Employé rattaché à nouveau',
  SUPER_ADMIN_ESTABLISHMENT_ACTIVATED: 'Établissement réactivé (support)',
  SUPER_ADMIN_ESTABLISHMENT_SUSPENDED: 'Établissement suspendu (support)',
  SUPER_ADMIN_USER_ACTIVATED: 'Compte réactivé (support)',
  SUPER_ADMIN_USER_SUSPENDED: 'Compte suspendu (support)',
  SAAS_TRANSACTION_MANUALLY_CONFIRMED: 'Paiement d’abonnement confirmé',
  SAAS_TRANSACTION_REJECTED: 'Paiement d’abonnement refusé',
  SAAS_TRANSACTION_REFUNDED: 'Paiement d’abonnement remboursé',
  QR_MENU_LINK_CHANGED: 'Lien du menu changé (anciennes affiches arrêtées)',
  // Journal par déclencheurs (étape 2, migration 015)
  'account.created': 'Compte ajouté à l’établissement',
  'account.removed': 'Compte retiré de l’établissement',
  'account.suspended': 'Compte suspendu',
  'account.reactivated': 'Compte réactivé',
  'access.overrides_changed': 'Droits individuels modifiés',
  'access.limits_changed': 'Plafond de remise modifié',
  'role.assigned': 'Poste attribué',
  'role.removed': 'Poste retiré',
  'role.permissions_changed': 'Permissions du poste modifiées',
  'session.switched': 'Changement d’établissement',
  // Étape 3
  'auth.password_changed': 'Mot de passe changé',
  'auth.all_devices_logged_out': 'Tous les appareils déconnectés',
  'sessions.revoked_all': 'Déconnexion de toutes les sessions',
  'sale.cancelled': 'Vente annulée',
  'sale.refunded': 'Vente remboursée',
  'sale.discount_over_cap': 'Remise au-delà du plafond',
  'product.price_changed': 'Prix de vente modifié',
  'cash.opened': 'Caisse ouverte',
  'cash.closed': 'Caisse clôturée (Z)',
  'cash.expense_refused': 'Dépense refusée : pas assez d’espèces',
  'cash.refund_refused': 'Remboursement refusé : pas assez d’espèces',
  'purchase.payment_recorded': 'Paiement d’un achat',
  'purchase.payment_refused': 'Paiement d’achat refusé : pas assez d’espèces',
  'settings.stock_rule_changed': 'Réglage « stock insuffisant » modifié',
  'company.country_changed': 'Pays et devise modifiés',
  SUPER_ADMIN_COUNTRY_UNLOCKED: 'Changement de pays autorisé (support)',
  'catalog.category_created': 'Catégorie créée',
  'catalog.category_updated': 'Catégorie modifiée',
  'catalog.categories_reordered': 'Ordre des catégories modifié',
  'catalog.category_deleted': 'Catégorie supprimée',
  'catalog.product_created': 'Produit créé',
  'catalog.product_updated': 'Produit modifié',
  'catalog.product_archived': 'Produit archivé',
  'catalog.product_restored': 'Produit restauré',
  'catalog.product_availability': 'Disponibilité modifiée',
  'catalog.cost_corrected': 'PMP corrigé',
  'catalog.product_deleted': 'Produit supprimé',
  'catalog.products_imported': 'Produits importés',
  'catalog.recipe_created': 'Recette créée',
  'catalog.recipe_updated': 'Recette modifiée',
  'catalog.recipe_archived': 'Recette désactivée',
  'catalog.recipe_deleted': 'Recette supprimée',
  'demo.cash_auto_closed': 'Clôture automatique de la démo',
};

const TABLE_NAME_LABELS = {
  sales: 'Ventes / Caisse',
  sale_items: 'Lignes de vente',
  payments: 'Paiements',
  refunds: 'Remboursements',
  purchases: 'Achats',
  purchase_items: 'Lignes d’achats',
  products: 'Produits',
  categories: 'Catégories',
  recipes: 'Recettes',
  stock_movements: 'Mouvements de stock',
  cash_sessions: 'Sessions de caisse',
  expenses: 'Dépenses',
  company_users: 'Équipe & Employés',
  roles: 'Rôles & Permissions',
  user_terms_acceptances: 'Consentements CGU/CGV',
  user_sessions: 'Sessions',
  user_credentials: 'Compte',
  dining_tables: 'Plan de salle',
  qr_menu_settings: 'Menu QR',
  qr_orders: 'Commandes QR',
  company_user_roles: 'Postes de l’équipe',
  companies: 'Établissement',
  users: 'Comptes',
  organizations: 'Organisation',
  organization_members: 'Organisation',
  product_option_values: 'Options produits',
  product_option_groups: 'Options produits',
  company_subscriptions: 'Abonnement',
  saas_subscription_transactions: 'Abonnement',
  purchase_payments: 'Paiements d’achats',
  suppliers: 'Fournisseurs',
  inventory: 'Stock',
  customers: 'Clients',
};

function fmtAuditAction(action) {
  if (AUDIT_ACTION_LABELS[action]) return AUDIT_ACTION_LABELS[action];
  const a = String(action || '').toLowerCase();
  if (/(created|added|insert)$/.test(a)) return 'Création';
  if (/(updated|changed|update)$/.test(a)) return 'Modification';
  if (/(deleted|removed|delete)$/.test(a)) return 'Suppression';
  return 'Autre action';
}

function fmtAuditModule(tbl) {
  return tbl ? TABLE_NAME_LABELS[tbl] || 'Autre' : '—';
}

function resolveCatalog(state) {
  const presets =
    Array.isArray(state.staffPresets?.presets) && state.staffPresets.presets.length > 0
      ? state.staffPresets.presets
      : FALLBACK_PRESETS;
  const permDefs =
    Array.isArray(state.staffPresets?.permissions) && state.staffPresets.permissions.length > 0
      ? state.staffPresets.permissions
      : FALLBACK_PERMISSIONS;
  return { presets, permDefs };
}

function renderPermissionsMatrixHtml({ boxId, cbClass, permDefs, activePermissions, prefix }) {
  const grouped = permDefs.reduce((acc, p) => {
    (acc[p.group] ||= []).push(p);
    return acc;
  }, {});
  const totalCount = permDefs.length;
  const activeCount = permDefs.filter(
    (p) => activePermissions?.all === true || activePermissions?.[p.key] === true
  ).length;

  return `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--border);">
      <span style="font-size:12px;font-weight:700;color:var(--text-secondary);">
        Autorisations accordées : <strong id="${esc(prefix)}-perm-counter" style="color:var(--primary);">${activeCount} / ${totalCount}</strong>
      </span>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button type="button" class="btn btn-outline btn-sm" data-perm-quick="${esc(prefix)}:preset">Selon le rôle</button>
        <button type="button" class="btn btn-outline btn-sm" data-perm-quick="${esc(prefix)}:readonly">Consultation seule</button>
        <button type="button" class="btn btn-outline btn-sm" data-perm-quick="${esc(prefix)}:all">Tout cocher</button>
        <button type="button" class="btn btn-outline btn-sm" data-perm-quick="${esc(prefix)}:none">Aucun accès</button>
      </div>
    </div>
    <div id="${esc(boxId)}" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(225px,1fr));gap:10px;">
      ${Object.entries(grouped)
        .map(([group, list]) => {
          const checkedInGroup = list.filter(
            (perm) => activePermissions?.all === true || activePermissions?.[perm.key] === true
          ).length;
          const badgeCls =
            checkedInGroup === list.length
              ? 'status-open'
              : checkedInGroup > 0
                ? 'status-pending'
                : 'status-neutral';
          const badgeText =
            checkedInGroup === list.length
              ? 'Complet'
              : checkedInGroup > 0
                ? `${checkedInGroup}/${list.length}`
                : 'Aucun';
          return `<div class="perm-domain-card" data-perm-domain style="padding:10px 12px;border:1px solid var(--border);border-radius:10px;background:#ffffff;font-size:12px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;">
              <strong style="color:var(--text-main);font-size:12.5px;">${esc(group)}</strong>
              <span class="status-pill ${badgeCls}" data-domain-badge style="font-size:10.5px;padding:2px 7px;">${esc(badgeText)}</span>
            </div>
            ${list
              .map((perm) => {
                const checked =
                  activePermissions?.all === true || activePermissions?.[perm.key] === true;
                return `<label style="display:flex;align-items:flex-start;gap:7px;margin-bottom:5px;cursor:pointer;line-height:1.35;">
                  <input type="checkbox" class="${esc(cbClass)}" value="${esc(perm.key)}" ${checked ? 'checked' : ''} style="width:15px;height:15px;min-height:15px;margin-top:2px;padding:0;flex-shrink:0;accent-color:var(--primary);" />
                  <span>${esc(perm.label)}</span>
                </label>`;
              })
              .join('')}
          </div>`;
        })
        .join('')}
    </div>
  `;
}

function updatePermissionCounters(container, counterEl) {
  if (!container) return;
  const allBoxes = Array.from(container.querySelectorAll('input[type="checkbox"]'));
  const checkedTotal = allBoxes.filter((cb) => cb.checked).length;
  if (counterEl) {
    counterEl.textContent = `${checkedTotal} / ${allBoxes.length}`;
  }
  container.querySelectorAll('[data-perm-domain]').forEach((card) => {
    const boxes = Array.from(card.querySelectorAll('input[type="checkbox"]'));
    const checked = boxes.filter((cb) => cb.checked).length;
    const badge = card.querySelector('[data-domain-badge]');
    if (!badge) return;
    if (checked === boxes.length && boxes.length > 0) {
      badge.className = 'status-pill status-open';
      badge.textContent = 'Complet';
    } else if (checked > 0) {
      badge.className = 'status-pill status-pending';
      badge.textContent = `${checked}/${boxes.length}`;
    } else {
      badge.className = 'status-pill status-neutral';
      badge.textContent = 'Aucun';
    }
  });
}

function collectCheckedPermissions(container, preset) {
  const allBoxes = Array.from(container?.querySelectorAll('input[type="checkbox"]') || []);
  const checkedBoxes = allBoxes.filter((cb) => cb.checked);
  if (preset?.code === 'owner' && allBoxes.length > 0 && checkedBoxes.length === allBoxes.length) {
    return { perms: { all: true }, isCustomized: false };
  }
  const perms = {};
  checkedBoxes.forEach((cb) => {
    perms[cb.value] = true;
  });
  let matchesPreset = Boolean(preset);
  if (preset) {
    if (preset.permissions?.all === true) {
      matchesPreset = checkedBoxes.length === allBoxes.length;
    } else {
      for (const box of allBoxes) {
        const expected = preset.permissions?.[box.value] === true;
        if (box.checked !== expected) {
          matchesPreset = false;
          break;
        }
      }
    }
  }
  return { perms, isCustomized: !matchesPreset };
}

// Deux postes au même nom affiché (l'un aux autorisations personnalisées) : distingués sans code.
function staffRoleLabel(rawName, members) {
  const label = roleLabel(rawName);
  const sameLabel = new Set((members || []).map((x) => x.roleName).filter((n) => roleLabel(n) === label));
  return sameLabel.size > 1 && roleIsPersonalized(rawName) ? `${label} (autorisations personnalisées)` : label;
}

export function renderStaffModule(state) {
  const staff = state.staffMembers || [];
  const { presets, permDefs } = resolveCatalog(state);
  const activity = state.staffActivity || [];
  const filterUserId = state.staffActivityUserFilter || '';

  const defaultPreset = presets.find((p) => p.code === 'cashier') || presets[0];

  return `
    <div class="kpi-grid" style="margin-bottom:16px;">
      <div class="card kpi-card">
        <div class="kpi-label">Membres de l'équipe</div>
        <div class="kpi-value">${staff.length}</div>
        <div class="kpi-foot">${staff.filter((m) => m.isActive).length} ${staff.filter((m) => m.isActive).length > 1 ? 'actifs' : 'actif'} • ${staff.filter((m) => !m.isActive).length} ${staff.filter((m) => !m.isActive).length > 1 ? 'suspendus' : 'suspendu'}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Contrôle granulaire</div>
        <div class="kpi-value" style="color:var(--success)">14 domaines</div>
        <div class="kpi-foot">Autorisations vérifiées dans l’interface et sur chaque API</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Activités tracées</div>
        <div class="kpi-value">${activity.length}</div>
        <div class="kpi-foot">Journal d'audit immuable par employé</div>
      </div>
    </div>

    <div class="two-col wide-tables-layout" style="margin-bottom:16px;">
      <div class="card">
        <div class="section-head">
          <div>
            <h3>Ajouter un employé</h3>
            <p class="muted-text" style="margin:4px 0 0;font-size:12px;">
              Créez un compte individuel avec un rôle métier et personnalisez finement ses autorisations si besoin.
            </p>
          </div>
        </div>
        <form id="staff-create-form" class="form-stack">
          <div class="field-row">
            <div class="field">
              <label for="st-fullname">Nom complet</label>
              <input id="st-fullname" data-field="fullName" required minlength="2" placeholder="Ex: Fatou Sarr" />
            </div>
            <div class="field">
              <label for="st-email">Adresse e-mail de connexion</label>
              <input id="st-email" data-field="email" type="email" required placeholder="prenom.nom@exemple.com" />
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label for="st-password">Mot de passe provisoire (8 car. min.)</label>
              <div style="display:flex;gap:6px;">
                <input id="st-password" data-field="password" type="password" required minlength="8" placeholder="Employe2026!" autocomplete="new-password" style="flex:1;" />
                <button type="button" id="btn-gen-staff-pwd" class="btn btn-outline btn-sm">Aléatoire</button>
              </div>
            </div>
            <div class="field">
              <label for="st-preset">Rôle métier de base</label>
              <select id="st-preset" data-field="presetCode roleName">
                ${presets
                  .map(
                    (p) =>
                      `<option value="${esc(p.code)}" ${defaultPreset?.code === p.code ? 'selected' : ''}>${esc(p.name)}</option>`
                  )
                  .join('')}
              </select>
            </div>
          </div>
          <p id="st-preset-desc" class="muted-text" style="margin:0;font-size:12px;">
            ${esc(defaultPreset?.description || '')}
          </p>

          <details id="st-perms-details" style="border:1px solid var(--border-strong);border-radius:10px;padding:10px 12px;background:#f8fafc;">
            <summary id="btn-toggle-custom-perms" style="cursor:pointer;font-weight:700;font-size:13px;color:var(--text-main);display:flex;justify-content:space-between;align-items:center;">
              <span>🔐 Personnaliser les autorisations (${permDefs.length} permissions sur 14 domaines)</span>
              <span class="muted-text" style="font-size:11.5px;font-weight:500;">Cliquer pour déplier / replier</span>
            </summary>
            <div style="margin-top:12px;">
              ${renderPermissionsMatrixHtml({
                boxId: 'st-perms-box',
                cbClass: 'st-perm-cb',
                permDefs,
                activePermissions: defaultPreset?.permissions || {},
                prefix: 'create',
              })}
            </div>
          </details>

          <button type="submit" class="btn btn-primary">Créer le compte employé</button>
        </form>

        ${
          state.lastCreatedStaff
            ? `<div style="margin-top:14px;padding:12px 14px;border-radius:10px;background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.4);font-size:13px;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                  <strong>Compte créé : ${esc(state.lastCreatedStaff.fullName)} (${esc(roleLabel(state.lastCreatedStaff.roleName))})</strong>
                  <button type="button" id="btn-copy-staff-creds" class="btn btn-success btn-sm">Copier les accès</button>
                </div>
                <div class="mono" style="margin-top:6px;font-size:12px;">
                  E-mail : <strong>${esc(state.lastCreatedStaff.email)}</strong> &nbsp;|&nbsp; Mot de passe provisoire : <strong>${esc(state.lastCreatedStaff.password)}</strong> <span class="muted-text">(à changer à la première connexion)</span>
                </div>
              </div>`
            : ''
        }
      </div>

      <div class="card">
        <div class="section-head"><h3>Membres de l'établissement (${staff.length})</h3></div>
        <div class="table-wrap">
          <table class="responsive-table">
            <thead>
              <tr><th>Employé</th><th>Rôle &amp; Accès</th><th>Statut</th><th>Actions</th></tr>
            </thead>
            <tbody>
              ${
                staff.length === 0
                  ? `<tr><td colspan="4">${renderIllustratedEmptyState({
                      kind: 'team',
                      title: 'Aucun employé supplémentaire enregistré',
                      subtitle: 'Ajoutez vos serveurs, caissiers ou cuisiniers ci-contre avec leurs droits personnalisés.',
                      compact: true,
                    })}</td></tr>`
                  : staff
                      .map((m) => {
                        const isSelf = m.id === state.user?.id;
                        const permCount = m.permissions?.all
                          ? `Accès complet (${permDefs.length}/${permDefs.length})`
                          : `${Object.values(m.permissions || {}).filter(Boolean).length} / ${permDefs.length} autorisations`;
                        return `<tr>
                          <td data-label="Employé"><div class="cell-wrap">
                            <strong>${esc(m.fullName)}</strong> ${isSelf ? '<span class="status-pill status-info">Vous</span>' : ''}
                            <div class="muted-text" style="font-size:11px;">${esc(m.email)}</div>
                            ${m.lastActivityAt ? `<div class="muted-text" style="font-size:10px;">Dernière activité : ${esc(fmtDate(m.lastActivityAt))}</div>` : ''}
                          </div></td>
                          <td data-label="Rôle"><div class="cell-wrap">
                            <strong>${esc(staffRoleLabel(m.roleName, state.staffMembers))}</strong>
                            <div class="muted-text" style="font-size:11px;">${esc(permCount)} • ${m.hasPin ? '<span style="color:#059669;font-weight:600;">PIN 4 chiffres actif</span>' : 'Sans PIN rapide'}</div>
                          </div></td>
                          <td data-label="Statut">
                            <span class="status-pill ${m.isActive ? 'status-open' : 'status-closed'}">${m.isActive ? 'Actif' : 'Suspendu'}</span>${m.mustChangePassword ? ' <span class="status-pill status-pending" title="La personne doit choisir son mot de passe à la première connexion">Mot de passe provisoire</span>' : ''}${!m.isActive && m.suspensionReason ? `<div class="muted-text" style="font-size:12px;margin-top:4px;">Motif : ${esc(m.suspensionReason)}</div>` : ''}
                          </td>
                          <td data-label="Actions">
                            <div style="display:flex;gap:6px;flex-wrap:wrap;">
                              <button type="button" class="btn btn-outline btn-sm" data-staff-edit="${esc(m.id)}">🔐 Autorisations</button>
                              <button type="button" class="btn btn-outline btn-sm" data-staff-pin="${esc(m.id)}">🔑 PIN</button>
                              ${
                                !isSelf
                                  ? `${
                                      m.isActive
                                        ? `<button type="button" class="btn btn-danger btn-sm" data-staff-toggle="${esc(m.id)}" data-next-active="false">Suspendre</button>`
                                        : `<button type="button" class="btn btn-success btn-sm" data-staff-toggle="${esc(m.id)}" data-next-active="true">Réactiver</button>`
                                    }
                                    <button type="button" class="btn btn-outline btn-sm" data-staff-delete="${esc(m.id)}" data-staff-name="${esc(m.fullName)}">Retirer</button>`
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

    <div class="card">
      <div class="section-head">
        <h3>Historique d'activité de l'équipe</h3>
        <select id="staff-activity-filter" class="input-inline" style="max-width:220px;">
          <option value="">Tous les membres</option>
          ${staff
            .map(
              (m) =>
                `<option value="${esc(m.id)}" ${filterUserId === m.id ? 'selected' : ''}>${esc(m.fullName)} (${esc(roleLabel(m.roleName))})</option>`
            )
            .join('')}
        </select>
      </div>
      <div class="table-wrap">
        <table class="responsive-table">
          <thead>
            <tr><th>Date</th><th>Membre</th><th>Action</th><th>Module</th></tr>
          </thead>
          <tbody>
            ${
              activity.length === 0
                ? '<tr><td colspan="4" class="muted-text">Aucune activité enregistrée pour ce filtre.</td></tr>'
                : activity
                    .slice(0, 50)
                    .map(
                      (ev) => `<tr>
                        <td data-label="Date" class="mono" style="font-size:12px;">${esc(fmtDate(ev.createdAt))}</td>
                        <td data-label="Membre">${esc(ev.actorName || ev.actorEmail || 'Système')}</td>
                        <td data-label="Action"><strong>${esc(fmtAuditAction(ev.action))}</strong></td>
                        <td data-label="Module"><span class="status-pill status-neutral">${esc(fmtAuditModule(ev.module))}</span></td>
                      </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

export function bindStaffModule(state, { openModal, closeModal, confirmActionModal, refreshAllData, renderRoute, withFormSubmit }) {
  const { presets, permDefs } = resolveCatalog(state);

  // Si les presets serveur n'étaient pas encore chargés, les synchroniser en arrière-plan
  if (!state.staffPresets) {
    apiFetch('/api/staff/presets')
      .then((res) => {
        if (res?.data?.permissions?.length) {
          state.staffPresets = res.data;
          if (state.route === 'staff' && typeof renderRoute === 'function') {
            renderRoute();
          }
        }
      })
      .catch(() => {});
  }

  const applyQuickAction = (container, counterEl, selectEl, mode) => {
    if (!container) return;
    const boxes = Array.from(container.querySelectorAll('input[type="checkbox"]'));
    if (mode === 'all') {
      boxes.forEach((cb) => { cb.checked = true; });
    } else if (mode === 'none') {
      boxes.forEach((cb) => { cb.checked = false; });
    } else if (mode === 'readonly') {
      boxes.forEach((cb) => { cb.checked = cb.value.endsWith(':read'); });
    } else if (mode === 'preset') {
      const preset = presets.find((p) => p.code === selectEl?.value);
      if (preset) {
        boxes.forEach((cb) => {
          cb.checked = preset.permissions?.all === true || preset.permissions?.[cb.value] === true;
        });
      }
    }
    updatePermissionCounters(container, counterEl);
  };

  const wireMatrixEvents = (container, counterEl, selectEl, prefix) => {
    if (!container) return;
    container.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener('change', () => updatePermissionCounters(container, counterEl));
    });
    document.querySelectorAll(`[data-perm-quick^="${prefix}:"]`).forEach((qBtn) => {
      qBtn.addEventListener('click', () => {
        const mode = qBtn.dataset.permQuick.split(':')[1];
        applyQuickAction(container, counterEl, selectEl, mode);
      });
    });
  };

  const createBox = document.getElementById('st-perms-box');
  const createCounter = document.getElementById('create-perm-counter');
  const createSelect = document.getElementById('st-preset');
  wireMatrixEvents(createBox, createCounter, createSelect, 'create');

  createSelect?.addEventListener('change', (e) => {
    const preset = presets.find((p) => p.code === e.target.value);
    const descEl = document.getElementById('st-preset-desc');
    if (descEl && preset) descEl.textContent = preset.description || '';
    applyQuickAction(createBox, createCounter, createSelect, 'preset');
  });

  document.getElementById('btn-gen-staff-pwd')?.addEventListener('click', () => {
    const inp = document.getElementById('st-password');
    if (inp) {
      inp.value = `Resto-${Math.random().toString(36).slice(2, 8).toUpperCase()}26!`;
      // Mot de passe généré : affiché pour pouvoir le communiquer à l'employé (remasqué à l'envoi).
      setPasswordVisibility(inp, true);
    }
  });

  document.getElementById('btn-copy-staff-creds')?.addEventListener('click', async () => {
    if (!state.lastCreatedStaff) return;
    const txt = `Accès MyRestoGest (${state.company?.name || ''})\nURL : ${window.location.origin}/\nNom : ${state.lastCreatedStaff.fullName}\nRôle : ${roleLabel(state.lastCreatedStaff.roleName)}\nE-mail : ${state.lastCreatedStaff.email}\nMot de passe : ${state.lastCreatedStaff.password}`;
    try {
      await navigator.clipboard.writeText(txt);
      showToast('Identifiants copiés dans le presse-papiers', 'success');
    } catch {
      showToast('Copiez manuellement les identifiants affichés.', 'info');
    }
  });

  const createForm = document.getElementById('staff-create-form');
  createForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await withFormSubmit(createForm, async () => {
      const presetCode = document.getElementById('st-preset').value;
      const preset = presets.find((p) => p.code === presetCode);
      const { perms, isCustomized } = collectCheckedPermissions(createBox, preset);
      if (!perms.all && Object.keys(perms).length === 0) {
        throw new Error('Veuillez accorder au moins une autorisation de consultation à cet employé.');
      }
      const password = document.getElementById('st-password').value;
      const baseRoleName = preset?.name || 'Employé';
      const roleName = isCustomized ? `${baseRoleName} (personnalisé)` : baseRoleName;
      const res = await apiFetch('/api/staff', {
        method: 'POST',
        body: {
          fullName: document.getElementById('st-fullname').value.trim(),
          email: document.getElementById('st-email').value.trim(),
          password,
          rolePreset: isCustomized ? undefined : presetCode,
          roleName,
          permissions: perms,
        },
      });
      state.lastCreatedStaff = { ...res.data, password };
      showToast(`Compte créé pour ${res.data.fullName}`, 'success');
      await refreshAllData({ force: true });
    });
  });

  document.querySelectorAll('[data-staff-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const member = (state.staffMembers || []).find((m) => m.id === btn.dataset.staffEdit);
      if (!member) return;
      const matchedPreset = presets.find((p) => p.code === member.roleCode);
      openModal(
        `Profil & Autorisations • ${member.fullName}`,
        `
          <form id="staff-edit-form" class="form-stack">
            <div class="field-row">
              <div class="field">
                <label for="ste-name">Nom complet</label>
                <input id="ste-name" data-field="fullName" required minlength="2" value="${esc(member.fullName)}" />
              </div>
              <div class="field">
                <label for="ste-rolename">Intitulé du poste</label>
                <input id="ste-rolename" data-field="roleName" required minlength="2" value="${esc(roleLabel(member.roleName))}" />
              </div>
            </div>
            <div class="field-row">
              <div class="field">
                <label for="ste-preset">Modèle de rôle rapide</label>
                <select id="ste-preset" data-field="presetCode">
                  <option value="__custom__" ${!matchedPreset ? 'selected' : ''}>Personnalisé (conserver sélection)</option>
                  ${presets
                    .map(
                      (p) =>
                        `<option value="${esc(p.code)}" ${matchedPreset?.code === p.code ? 'selected' : ''}>${esc(p.name)}</option>`
                    )
                    .join('')}
                </select>
              </div>
              <div class="field">
                <label for="ste-pwd">Nouveau mot de passe (optionnel)</label>
                <input id="ste-pwd" data-field="password" type="password" minlength="8" placeholder="Laisser vide pour conserver" autocomplete="new-password" />
              </div>
            </div>
            <div style="border:1px solid var(--border);border-radius:10px;padding:10px 12px;background:#f8fafc;max-height:360px;overflow:auto;">
              ${renderPermissionsMatrixHtml({
                boxId: 'ste-perms-box',
                cbClass: 'ste-perm-cb',
                permDefs,
                activePermissions: member.permissions || {},
                prefix: 'edit',
              })}
            </div>
            <div style="display:flex;gap:8px;justify-content:flex-end;">
              <button type="button" id="btn-ste-cancel" class="btn btn-outline">Annuler</button>
              <button type="submit" class="btn btn-primary">Enregistrer les autorisations</button>
            </div>
          </form>
        `
      );
      document.getElementById('btn-ste-cancel')?.addEventListener('click', closeModal);
      const editBox = document.getElementById('ste-perms-box');
      const editCounter = document.getElementById('edit-perm-counter');
      const editSelect = document.getElementById('ste-preset');
      wireMatrixEvents(editBox, editCounter, editSelect, 'edit');

      editSelect?.addEventListener('change', (e) => {
        if (e.target.value === '__custom__') return;
        const preset = presets.find((p) => p.code === e.target.value);
        if (preset) {
          const roleInp = document.getElementById('ste-rolename');
          if (roleInp) roleInp.value = preset.name;
          applyQuickAction(editBox, editCounter, editSelect, 'preset');
        }
      });

      const editForm = document.getElementById('staff-edit-form');
      editForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        await withFormSubmit(editForm, async () => {
          const presetCode = editSelect?.value;
          const preset = presetCode && presetCode !== '__custom__' ? presets.find((p) => p.code === presetCode) : undefined;
          const { perms, isCustomized } = collectCheckedPermissions(editBox, preset);
          if (!perms.all && Object.keys(perms).length === 0) {
            throw new Error('Veuillez conserver au moins une autorisation active (ou suspendez le compte).');
          }
          const newPwd = document.getElementById('ste-pwd').value.trim();
          const typedRoleName = document.getElementById('ste-rolename').value.trim() || preset?.name || member.roleName;
          await apiFetch(`/api/staff/${member.id}`, {
            method: 'PUT',
            body: {
              fullName: document.getElementById('ste-name').value.trim(),
              rolePreset: !isCustomized && preset ? preset.code : undefined,
              roleName: typedRoleName,
              permissions: perms,
              ...(newPwd ? { password: newPwd } : {}),
            },
          });
          closeModal();
          showToast('Profil et autorisations mis à jour avec effet immédiat', 'success');
          await refreshAllData({ force: true });
        });
      });
    });
  });

  document.querySelectorAll('[data-staff-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextActive = btn.dataset.nextActive === 'true';
      const member = (state.staffMembers || []).find((m) => m.id === btn.dataset.staffToggle);
      if (!nextActive) {
        // Étape 3 : suspension motivée (le motif figure dans l'historique) ; permise en lecture seule (E5).
        openModal(
          `Suspendre ${member?.fullName || 'ce compte'} ?`,
          `<form id="staff-suspend-form" class="form-stack" novalidate>
            <p style="margin:0;line-height:1.6;">${esc(member?.fullName || 'Cet employé')} sera immédiatement déconnecté et ne pourra plus accéder à l'établissement, ni par mot de passe ni par code PIN.</p>
            <div class="field">
              <label for="staff-suspend-reason">Motif (facultatif, visible dans l’historique)</label>
              <textarea id="staff-suspend-reason" data-field="reason" maxlength="300" rows="3" placeholder="Ex. : départ de l’établissement"></textarea>
            </div>
            <div style="display:flex;gap:8px;justify-content:flex-end;">
              <button type="button" class="btn btn-outline" id="btn-staff-suspend-cancel">Annuler</button>
              <button type="submit" class="btn btn-danger">Suspendre</button>
            </div>
          </form>`
        );
        document.getElementById('btn-staff-suspend-cancel')?.addEventListener('click', closeModal);
        const form = document.getElementById('staff-suspend-form');
        form?.addEventListener('submit', (e) => {
          e.preventDefault();
          withFormSubmit(form, async () => {
            const reason = document.getElementById('staff-suspend-reason').value.trim();
            await apiFetch(`/api/staff/${btn.dataset.staffToggle}/status`, {
              method: 'POST',
              body: { isActive: false, ...(reason ? { reason } : {}) },
            });
            closeModal();
            showToast('Employé suspendu et déconnecté', 'success');
            await refreshAllData({ force: true });
          });
        });
        return;
      }
      confirmActionModal({
        title: nextActive ? 'Réactiver ce compte employé ?' : 'Suspendre ce compte employé ?',
        message: nextActive
          ? `${member?.fullName || 'Cet employé'} pourra de nouveau se connecter avec ses autorisations.`
          : `${member?.fullName || 'Cet employé'} sera immédiatement déconnecté et ne pourra plus accéder à l'établissement.`,
        confirmLabel: nextActive ? 'Réactiver' : 'Suspendre',
        variant: nextActive ? 'success' : 'danger',
        onConfirm: async () => {
          await apiFetch(`/api/staff/${btn.dataset.staffToggle}/status`, {
            method: 'POST',
            body: { isActive: nextActive },
          });
          showToast(nextActive ? 'Employé réactivé' : 'Employé suspendu', 'success');
          await refreshAllData({ force: true });
        },
      });
    });
  });

  document.querySelectorAll('[data-staff-delete]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const userId = btn.dataset.staffDelete;
      const staffName = btn.dataset.staffName || 'cet employé';
      confirmActionModal({
        title: `Retirer ${staffName} de l'établissement ?`,
        message: `Le compte de ${staffName} sera détaché de l'établissement (révoquant immédiatement sa session et libérant une place dans votre quota utilisateurs), tout en conservant intégralement son historique de ventes, dépenses et journaux d'audit.`,
        confirmLabel: 'Retirer de l’équipe',
        variant: 'danger',
        onConfirm: async () => {
          const res = await apiFetch(`/api/staff/${userId}`, { method: 'DELETE' });
          showToast(res.message || `${staffName} retiré de l'équipe`, 'success');
          await refreshAllData({ force: true });
        },
      });
    });
  });

  document.getElementById('staff-activity-filter')?.addEventListener('change', async (e) => {
    state.staffActivityUserFilter = e.target.value;
    try {
      const q = state.staffActivityUserFilter
        ? `?userId=${encodeURIComponent(state.staffActivityUserFilter)}&limit=80`
        : '?limit=80';
      const res = await apiFetch(`/api/staff/activity${q}`);
      state.staffActivity = res.data || [];
      await refreshAllData({ force: true });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.querySelectorAll('[data-staff-pin]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const member = (state.staffMembers || []).find((m) => m.id === btn.dataset.staffPin);
      if (!member) return;
      openModal(
        `Code PIN rapide • ${member.fullName}`,
        `<form id="staff-pin-form" class="form-stack">
          <p class="muted-text" style="font-size:12.5px;margin:0;">
            Ce code PIN à 4 chiffres permet à <strong>${esc(member.fullName)}</strong> (${esc(roleLabel(member.roleName))}) de basculer rapidement sur une caisse ou un terminal partagé, tout en conservant ses propres droits et sa traçabilité.
          </p>
          <div class="field">
            <label for="st-pin-val">Nouveau code PIN (4 chiffres)</label>
            <input id="st-pin-val" data-field="pin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" minlength="4" required placeholder="Ex: 4829" autocomplete="new-password" />
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
            ${member.hasPin ? `<button type="button" id="btn-st-pin-del" class="btn btn-danger">Supprimer le PIN</button>` : ''}
            <button type="button" id="btn-st-pin-cancel" class="btn btn-outline">Fermer</button>
            <button type="submit" class="btn btn-primary">Enregistrer le PIN</button>
          </div>
        </form>`
      );

      document.getElementById('btn-st-pin-cancel')?.addEventListener('click', closeModal);
      const pinForm = document.getElementById('staff-pin-form');
      pinForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        await withFormSubmit(pinForm, async () => {
          const pin = document.getElementById('st-pin-val').value.trim();
          const res = await apiFetch(`/api/staff/${member.id}/pin`, {
            method: 'POST',
            body: { pin },
          });
          closeModal();
          showToast(res.message || 'Code PIN configuré', 'success');
          await refreshAllData({ force: true });
        });
      });

      document.getElementById('btn-st-pin-del')?.addEventListener('click', async () => {
        try {
          await apiFetch(`/api/staff/${member.id}/pin`, { method: 'DELETE' });
          closeModal();
          showToast('Code PIN désactivé', 'info');
          await refreshAllData({ force: true });
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  });
}

export function renderCustomersModule(state, cur, canWrite) {
  const customers = state.customers || [];
  const search = (state.customerSearch || '').toLowerCase();
  const filtered = customers.filter(
    (c) =>
      !search ||
      String(c.full_name || '').toLowerCase().includes(search) ||
      String(c.phone || '').toLowerCase().includes(search) ||
      String(c.email || '').toLowerCase().includes(search)
  );

  return `
    <div class="${canWrite ? 'two-col wide-tables-layout' : ''}">
      ${
        canWrite
          ? `<div class="card">
              <div class="section-head"><h3>Nouveau client</h3></div>
              <form id="customer-create-form" class="form-stack">
                <div class="field">
                  <label for="cust-name">Nom complet</label>
                  <input id="cust-name" data-field="fullName" required minlength="2" placeholder="Ex: Moussa Diop" />
                </div>
                <div class="field-row">
                  <div class="field">
                    <label for="cust-phone">Téléphone</label>
                    <input id="cust-phone" data-field="phone" placeholder="${esc(phoneExample(state.company))}" />
                  </div>
                  <div class="field">
                    <label for="cust-email">E-mail (optionnel)</label>
                    <input id="cust-email" data-field="email" type="email" placeholder="client@exemple.com" />
                  </div>
                </div>
                <button type="submit" class="btn btn-primary">Enregistrer le client</button>
              </form>
            </div>`
          : ''
      }

      <div class="card">
        <div class="section-head">
          <h3>Fichier clients (${filtered.length})</h3>
          <input id="cust-search-input" class="input-inline" style="max-width:220px;" placeholder="Rechercher nom / tél..." value="${esc(state.customerSearch || '')}" />
        </div>
        <div class="table-wrap">
          <table class="responsive-table">
            <thead>
              <tr><th>Client</th><th>Contact</th><th>Commandes</th><th>Total dépensé</th><th>Fidélité</th>${canWrite ? '<th></th>' : ''}</tr>
            </thead>
            <tbody>
              ${
                filtered.length === 0
                  ? `<tr><td colspan="${canWrite ? 6 : 5}">${renderIllustratedEmptyState({
                      kind: 'customers',
                      title: 'Aucun client trouvé',
                      subtitle: 'Enregistrez vos clients réguliers pour suivre leurs commandes et leur fidélité.',
                      compact: true,
                    })}</td></tr>`
                  : filtered
                      .map(
                        (c) => `<tr>
                          <td data-label="Client"><strong>${esc(c.full_name)}</strong></td>
                          <td data-label="Contact">${esc(c.phone || '—')}<div class="muted-text" style="font-size:11px;">${esc(c.email || '')}</div></td>
                          <td data-label="Commandes" class="mono">${Number(c.orders_count || 0)}</td>
                          <td data-label="Total" class="mono">${esc(fmtMoney(c.total_spent || 0, cur))}</td>
                          <td data-label="Fidélité" class="mono">${Number(c.loyalty_points || 0)} pts</td>
                          ${
                            canWrite
                              ? `<td data-label="Action"><button type="button" class="btn btn-outline btn-sm" data-cust-edit="${esc(c.id)}">Modifier</button></td>`
                              : ''
                          }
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

export function bindCustomersModule(state, { openModal, closeModal, refreshAllData, renderRoute, withFormSubmit }) {
  document.getElementById('cust-search-input')?.addEventListener('input', (e) => {
    state.customerSearch = e.target.value;
    renderRoute();
    const inp = document.getElementById('cust-search-input');
    if (inp) {
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    }
  });

  const form = document.getElementById('customer-create-form');
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await withFormSubmit(form, async () => {
      const res = await apiFetch('/api/customers', {
        method: 'POST',
        body: {
          fullName: document.getElementById('cust-name').value.trim(),
          phone: document.getElementById('cust-phone').value.trim(),
          email: document.getElementById('cust-email').value.trim(),
        },
      });
      state.customers = [res.data, ...(state.customers || [])];
      showToast('Client enregistré avec succès', 'success');
      await refreshAllData({ force: true });
    });
  });

  document.querySelectorAll('[data-cust-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cust = (state.customers || []).find((c) => c.id === btn.dataset.custEdit);
      if (!cust) return;
      openModal(
        `Modifier ${cust.full_name}`,
        `
          <form id="customer-edit-form" class="form-stack">
            <div class="field">
              <label for="ce-name">Nom complet</label>
              <input id="ce-name" data-field="fullName" required minlength="2" value="${esc(cust.full_name)}" />
            </div>
            <div class="field-row">
              <div class="field">
                <label for="ce-phone">Téléphone</label>
                <input id="ce-phone" data-field="phone" value="${esc(cust.phone || '')}" />
              </div>
              <div class="field">
                <label for="ce-email">E-mail</label>
                <input id="ce-email" data-field="email" type="email" value="${esc(cust.email || '')}" />
              </div>
            </div>
            <div class="field">
              <label for="ce-pts">Points de fidélité</label>
              <input id="ce-pts" data-field="loyaltyPoints" type="number" min="0" value="${Number(cust.loyalty_points || 0)}" />
            </div>
            <div style="display:flex;gap:8px;justify-content:flex-end;">
              <button type="button" id="btn-ce-cancel" class="btn btn-outline">Annuler</button>
              <button type="submit" class="btn btn-primary">Enregistrer</button>
            </div>
          </form>
        `
      );
      document.getElementById('btn-ce-cancel')?.addEventListener('click', closeModal);
      const editForm = document.getElementById('customer-edit-form');
      editForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        await withFormSubmit(editForm, async () => {
          await apiFetch(`/api/customers/${cust.id}`, {
            method: 'PUT',
            body: {
              fullName: document.getElementById('ce-name').value.trim(),
              phone: document.getElementById('ce-phone').value.trim(),
              email: document.getElementById('ce-email').value.trim(),
              loyaltyPoints: parseInt(document.getElementById('ce-pts').value || '0', 10),
            },
          });
          closeModal();
          showToast('Fiche client mise à jour', 'success');
          await refreshAllData({ force: true });
        });
      });
    });
  });
}

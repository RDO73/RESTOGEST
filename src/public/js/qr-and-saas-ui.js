import { apiFetch, currencyLabel, esc, fmtDate, fmtMoney, getToken, phoneExample, showToast } from './api.js';

/** Numéro WhatsApp de MyRestoGest, le même que sur la facture d'abonnement. */
const MYRESTOGEST_WHATSAPP = '+221 78 897 93 42';

/** Lot D (D5) : consignes de paiement (saisies par le support) en mots simples pour le restaurateur. */
function plainPayText(text) {
  return String(text || '')
    .replace(/Activation après vérification manuelle par le Super-Administrateur\.?/gi, 'MyRestoGest vérifie votre paiement, puis active votre abonnement.')
    .replace(/(le |la )?Super-?Admin(istrateur)?/gi, 'l’équipe MyRestoGest')
    .replace(/votre référence de transaction/gi, 'le numéro de la transaction reçu par SMS')
    .replace(/\bXOF\b/g, 'FCFA')
    .replace(/— RestoGest\b/g, '— MyRestoGest');
}
import { valueLabel, companyCountry, paymentChannelsFor, paymentCodeLabel } from './labels.js';
import { renderIllustratedEmptyState, renderKdsWorkflowStripHtml } from './illustrations.js';
import { describePlanOverages } from './plan-limits.js';
import { orderAnimations } from './motion.js';

function fmtKdsQty(qty) {
  const n = Number(qty || 0);
  if (!Number.isFinite(n)) return '0';
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(3)));
}

function renderKdsOrderItemsList(o, fontSize = '13px') {
  const items = o.items || [];
  const orderNoteHtml = o.customer_note
    ? `<div style="margin:6px 0;padding:6px 8px;border-radius:6px;background:rgba(245,158,11,0.16);font-size:12px;color:#b45309;">⚠️ Note commande : ${esc(o.customer_note)}</div>`
    : '';
  const listHtml = `<ul style="margin:8px 0;padding-left:18px;font-size:${fontSize};">
    ${items
      .map((it) => {
        const opts = (it.options || [])
          .map((op) => op.optionLabel || op.label || '')
          .filter(Boolean)
          .join(', ');
        return `<li><strong>${esc(fmtKdsQty(it.quantity))}× ${esc(it.product_name_snapshot)}</strong> ${opts ? `<span style="color:#d97706;">[${esc(opts)}]</span>` : ''} ${it.custom_message ? `<span>(🎂 ${esc(it.custom_message)})</span>` : ''} ${it.item_note ? `<em>(${esc(it.item_note)})</em>` : ''}</li>`;
      })
      .join('')}
  </ul>`;
  return orderNoteHtml + listHtml;
}

const QR_STATUS_LABELS_FR = {
  received: 'Reçue',
  accepted: 'Acceptée',
  preparing: 'En préparation',
  ready: 'Prête à servir',
  served: 'Servie',
  rejected: 'Refusée',
  cancelled: 'Annulée',
};

async function fetchQrSvg(tableId) {
  const token = getToken();
  const headers =
    token && token !== 'cookie-session' ? { Authorization: `Bearer ${token}` } : {};
  const endpoint =
    tableId === '__GENERAL_MENU__'
      ? '/api/qr/general-menu/qrcode.svg'
      : `/api/qr/tables/${encodeURIComponent(tableId)}/qrcode.svg`;
  const res = await fetch(endpoint, {
    credentials: 'same-origin',
    headers,
  });
  if (!res.ok) {
    let msg = 'Impossible de charger le QR Code.';
    try {
      const body = await res.json();
      msg = body?.error?.message || body?.error || body?.message || msg;
    } catch {
      // ignore non-JSON body
    }
    throw new Error(msg);
  }
  return res.text();
}

// -------------------------------------------------------------
// SONORE WEB AUDIO API POUR NOUVELLES COMMANDES QR / APPELS SERVEUR
// -------------------------------------------------------------
export function playQrNotificationSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(587.33, now); // D5
    osc1.frequency.setValueAtTime(880, now + 0.14); // A5
    gain1.gain.setValueAtTime(0.18, now);
    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.45);

    osc1.connect(gain1);
    gain1.connect(ctx.destination);
    osc1.start(now);
    osc1.stop(now + 0.46);
  } catch {
    // Ignore audio context autoplay restrictions
  }
}

function qrStatusBadge(status) {
  const map = {
    received: { label: 'Nouvelle (Reçue)', cls: 'status-critical' },
    accepted: { label: 'Acceptée', cls: 'status-info' },
    preparing: { label: 'En préparation', cls: 'status-pending' },
    ready: { label: 'Prête à servir', cls: 'status-open' },
    served: { label: 'Servie', cls: 'status-open' },
    rejected: { label: 'Refusée', cls: 'status-closed' },
    cancelled: { label: 'Annulée', cls: 'status-closed' },
  };
  const info = map[status] || { label: status, cls: 'status-neutral' };
  return `<span class="status-pill ${info.cls}">${esc(info.label)}</span>`;
}

function minutesElapsed(isoDate) {
  if (!isoDate) return '0 min';
  const diffMs = Date.now() - new Date(isoDate).getTime();
  const mins = Math.max(0, Math.floor(diffMs / 60000));
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

// -------------------------------------------------------------
// IMPRESSION BON DE CUISINE / TICKET CLIENT / AFFICHE QR / FACTURE SAAS
// -------------------------------------------------------------
export function printHtmlWindow(title, bodyHtml) {
  const win = window.open('', '_blank', 'width=840,height=720');
  if (!win) {
    showToast('Veuillez autoriser les pop-ups pour lancer l’impression.', 'warning');
    return;
  }
  win.document.write(`<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <title>${esc(title)}</title>
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; color: #0f172a; margin: 24px; }
    h1, h2, h3 { margin: 0 0 8px; }
    .ticket { max-width: 360px; margin: 0 auto; border: 1px dashed #334155; padding: 16px; }
    .line { display: flex; justify-content: space-between; padding: 5px 0; border-bottom: 1px dotted #cbd5e1; font-size: 13px; }
    .total { display: flex; justify-content: space-between; padding-top: 10px; font-weight: bold; font-size: 16px; }
    .badge { display: inline-block; padding: 3px 8px; border-radius: 6px; background: #f1f5f9; font-weight: bold; font-size: 12px; }
    @media print { .no-print { display: none !important; } body { margin: 0; } }
  </style>
</head>
<body>
  <div class="no-print" style="margin-bottom:16px;text-align:right;">
    <button onclick="window.print()" style="padding:8px 16px;background:#f97316;color:#fff;border:none;border-radius:6px;font-weight:bold;cursor:pointer;">🖨️ Imprimer / Enregistrer en PDF</button>
  </div>
  ${bodyHtml}
</body>
</html>`);
  win.document.close();
}

export function printKitchenTicket(order) {
  const itemsHtml = (order.items || [])
    .map((it) => {
      const opts = (it.options || []).map((o) => `${o.groupName}: ${o.optionLabel || o.label || ''}`).join(' | ');
      return `
        <div style="padding:8px 0;border-bottom:1px dashed #94a3b8;">
          <div style="font-size:16px;font-weight:bold;">${esc(it.quantity)}x ${esc(it.product_name_snapshot)}</div>
          ${opts ? `<div style="font-size:13px;color:#334155;margin-top:2px;">👉 ${esc(opts)}</div>` : ''}
          ${it.custom_message ? `<div style="font-size:13px;font-weight:bold;margin-top:2px;">🎂 Message: ${esc(it.custom_message)}</div>` : ''}
          ${it.item_note ? `<div style="font-size:12px;font-style:italic;margin-top:2px;">⚠️ Note: ${esc(it.item_note)}</div>` : ''}
        </div>
      `;
    })
    .join('');

  printHtmlWindow(
    `Bon Cuisine ${order.order_number}`,
    `<div class="ticket">
      <h2>BON DE PRÉPARATION CUISINE</h2>
      <div style="margin-bottom:8px;">
        <span class="badge">Table : ${esc(order.table_name_snapshot)} (${esc(order.table_code_snapshot)})</span>
        <span class="badge">${order.order_type === 'takeaway' ? 'À EMPORTER' : 'SUR PLACE'}</span>
      </div>
      <div style="font-size:12px;color:#475569;margin-bottom:10px;">
        N° <strong>${esc(order.order_number)}</strong> • Reçue le ${esc(fmtDate(order.created_at))}
        ${order.customer_name ? `<br/>Client : ${esc(order.customer_name)}` : ''}
      </div>
      ${order.customer_note ? `<div style="padding:6px;background:#fef3c7;border:1px solid #f59e0b;font-size:12px;margin-bottom:10px;"><strong>Note commande :</strong> ${esc(order.customer_note)}</div>` : ''}
      <div>${itemsHtml}</div>
    </div>`
  );
}

export function printCustomerQrReceipt(order, companyName, currency) {
  const itemsHtml = (order.items || [])
    .map((it) => {
      const opts = (it.options || []).map((o) => `${o.groupName}: ${o.optionLabel || o.label || ''}`).join(' • ');
      return `
        <div class="line">
          <div>
            <strong>${esc(it.quantity)}x ${esc(it.product_name_snapshot)}</strong>
            ${opts ? `<div style="font-size:11px;color:#475569;">${esc(opts)}</div>` : ''}
          </div>
          <div>${esc(fmtMoney(it.subtotal, currency))}</div>
        </div>
      `;
    })
    .join('');

  printHtmlWindow(
    `Ticket Client ${order.order_number}`,
    `<div class="ticket">
      <h2 style="text-align:center;">${esc(companyName || 'MyRestoGest')}</h2>
      <p style="text-align:center;font-size:12px;color:#475569;margin-top:0;">
        Ticket de commande QR • ${esc(order.order_number)}<br/>
        Table : ${esc(order.table_name_snapshot)} (${esc(order.table_code_snapshot)})<br/>
        Date : ${esc(fmtDate(order.created_at))}
      </p>
      <hr/>
      ${itemsHtml}
      <div class="total">
        <span>TOTAL</span>
        <span>${esc(fmtMoney(order.total_amount, currency))}</span>
      </div>
      <p style="text-align:center;font-size:12px;margin-top:14px;">
        Statut règlement : <strong>${order.payment_status === 'paid' ? 'PAYÉ' : 'À RÉGLER'}</strong><br/>
        Merci de votre visite !
      </p>
    </div>`
  );
}

// -------------------------------------------------------------
// MODULE 1 : TABLES, PLAN DE SALLE & QR CODES (ADMIN)
// -------------------------------------------------------------
/**
 * Coordonnées exigées du client pour commander par QR Code. Modifiable par le propriétaire ou un compte
 * disposant de « Gérer les paramètres » (settings:manage) ; les autres comptes voient le réglage sans pouvoir le changer.
 */
function renderQrCustomerInfoSettings(qrSettings, canManage) {
  // Lot D (D3) : un seul réglage, « Demander le nom et le téléphone du client » (les deux ensemble).
  const askOn = qrSettings.require_customer_name === true || qrSettings.require_customer_phone === true;
  if (!canManage) {
    return `
      <div class="qr-customer-info" style="margin-top:18px;padding-top:14px;border-top:1px solid var(--border);">
        <h4 style="margin:0 0 6px;">Nom et téléphone du client</h4>
        <p class="muted-text" id="qci-readonly" style="margin:0;font-size:13px;">${askOn ? 'Demandés au client avant chaque commande par QR Code.' : 'Pas demandés au client.'} Seul le propriétaire peut changer ce réglage.</p>
      </div>`;
  }
  return `
    <form id="form-qr-customer-info" class="form-stack" style="margin-top:18px;padding-top:14px;border-top:1px solid var(--border);">
      <div>
        <h4 style="margin:0 0 4px;">Nom et téléphone du client</h4>
        <p class="muted-text" style="margin:0;font-size:13px;">Si la case est cochée, le client doit écrire son nom et son téléphone avant d'envoyer sa commande par QR Code.</p>
      </div>
      <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
        <input type="checkbox" id="qci-ask-customer" data-field="requireCustomerName" ${askOn ? 'checked' : ''} />
        Demander le nom et le téléphone du client
      </label>
      <button type="submit" class="btn btn-outline">Enregistrer</button>
    </form>`;
}

/** Lot D (D3) : numéro de la prochaine « Table N » (même règle que le serveur). */
export function nextTableNumber(tables) {
  let last = 0;
  for (const t of tables || []) {
    const byName = /^table\s+0*(\d+)$/i.exec(String(t.name || '').trim());
    const byCode = /^T0*(\d+)$/i.exec(String(t.code || '').trim());
    for (const m of [byName, byCode]) if (m) last = Math.max(last, Number(m[1]));
  }
  return last + 1;
}

/** Lot D (D3) : une ligne « Nom / Prix + » d'une option de plat. */
function optionLineHtml(idx) {
  return `<div class="og-line" data-og-line>
    <input class="og-val-name" type="text" maxlength="120" placeholder="${idx === 0 ? 'Ex. Bien cuit' : idx === 1 ? 'Ex. Fromage en plus' : 'Nom'}" aria-label="Nom du choix" />
    <input class="og-val-price" type="number" inputmode="numeric" min="0" step="1" placeholder="0" aria-label="Prix en plus" />
    <button type="button" class="btn btn-outline btn-sm" data-og-remove-line>Retirer</button>
  </div>`;
}

export function renderTablesAndQrModule(state, { cur, parseSaleMeta, can }) {
  const canWriteTables = typeof can === 'function' && can('tables:write');
  const requestedSubtab = state.subtabs.tables || 'floor';
  // Gérer les tables : réservé aux comptes qui peuvent les modifier (le caissier voit le plan de salle).
  const subtab = requestedSubtab === 'manage' && !canWriteTables ? 'floor' : requestedSubtab;
  const qrTables = state.qrTables || [];
  const zoneNames = Array.from(new Set(qrTables.map((t) => t.zone).filter(Boolean)));
  const salleTables = qrTables.filter((t) => t.table_type === 'table');
  const defaultZone = salleTables[salleTables.length - 1]?.zone || zoneNames[0] || 'Salle';
  const nextTableHint = `prochaine : Table ${nextTableNumber(qrTables)}`;
  const qrSettings = state.qrSettings || {};
  const qrOptions = state.qrOptions || [];
  const zoneFilter = state.tableZone || 'all';

  const zones = ['all', ...Array.from(new Set(qrTables.map((t) => t.zone || 'Salle intérieure')))];
  const visibleTables =
    zoneFilter === 'all' ? qrTables : qrTables.filter((t) => (t.zone || 'Salle intérieure') === zoneFilter);

  const freeCount = qrTables.filter((t) => t.is_active && t.current_status === 'free' && Number(t.active_orders_count || 0) === 0).length;
  const activeCount = qrTables.filter((t) => t.is_active && (t.current_status !== 'free' || Number(t.active_orders_count || 0) > 0)).length;
  const totalSessionAmount = qrTables.reduce((acc, t) => acc + Number(t.session_amount || 0), 0);

  return `
    <div class="subtabs">
      <button type="button" class="subtab ${subtab === 'floor' ? 'active' : ''}" data-tables-subtab="floor">
        Plan de salle (${qrTables.length})
      </button>
      ${canWriteTables ? `<button type="button" class="subtab ${subtab === 'manage' ? 'active' : ''}" data-tables-subtab="manage">
        Gérer les tables
      </button>` : ''}
      <button type="button" class="subtab ${subtab === 'menu-config' ? 'active' : ''}" data-tables-subtab="menu-config">
        Menu QR et options
      </button>
    </div>

    ${subtab === 'floor'
      ? `
          <div class="kpi-grid">
            <div class="card kpi-card">
              <div class="kpi-label">Tables libres</div>
              <div class="kpi-value" style="color:var(--success)">${freeCount}</div>
              <div class="kpi-foot">Sur ${qrTables.filter((t) => t.is_active).length} tables actives</div>
            </div>
            <div class="card kpi-card">
              <div class="kpi-label">Tables occupées</div>
              <div class="kpi-value" style="color:var(--primary)">${activeCount}</div>
              <div class="kpi-foot">En ce moment</div>
            </div>
            <div class="card kpi-card">
              <div class="kpi-label">Montant en cours</div>
              <div class="kpi-value">${esc(fmtMoney(totalSessionAmount, cur))}</div>
              <div class="kpi-foot">Commandes pas encore payées</div>
            </div>
            <div class="card kpi-card">
              <div class="kpi-label">QR codes à imprimer</div>
              <div style="margin-top:8px;display:flex;flex-direction:column;gap:6px;">
                <button type="button" id="btn-open-general-qr" class="btn btn-outline btn-sm btn-full">
                  QR du menu (sans table)
                </button>
                <button type="button" id="btn-print-all-qrs" class="btn btn-primary btn-sm btn-full">
                  Imprimer tous les QR codes
                </button>
              </div>
              <div class="kpi-foot">Une affiche par table</div>
            </div>
          </div>

          <div class="card">
            <div class="section-head">
              <h3>Vos tables</h3>
              <div class="category-strip" style="margin:0;padding:0;">
                ${zones
        .map(
          (z) =>
            `<button type="button" class="cat-chip ${zoneFilter === z ? 'active' : ''}" data-qr-zone="${esc(z)}">${z === 'all' ? 'Toutes les zones' : esc(z)}</button>`
        )
        .join('')}
              </div>
            </div>

            <div class="floor-grid">
              ${visibleTables
        .map((t) => {
          const activeOrders = Number(t.active_orders_count || 0);
          const pendingReq = Number(t.pending_requests_count || 0);
          const sessionAmt = Number(t.session_amount || 0);
          const isOccupied = t.current_status !== 'free' || activeOrders > 0 || sessionAmt > 0;
          // Lot D (D5) : toutes les commandes de la table sont payées (QR ou ticket validé en caisse) :
          // la table attend seulement d'être libérée.
          const paidOpen = Number(t.paid_open_orders_count || 0);
          const isPaidToFree = t.is_active && paidOpen > 0 && sessionAmt === 0;
          const isBill = t.current_status === 'bill_requested' && !isPaidToFree;
          const cardCls = !t.is_active
            ? 'is-closed'
            : isPaidToFree
              ? 'is-paid'
              : isBill
              ? 'is-bill'
              : isOccupied
                ? 'is-occupied'
                : 'is-free';

          const statusMap = {
            free: 'Libre',
            occupied: 'Occupée',
            order_pending: 'Commande QR reçue',
            in_preparation: 'En préparation',
            preparing: 'En préparation',
            ready: 'Prête à servir',
            served: 'Servie',
            bill_requested: 'Addition demandée',
            closed: 'Clôturée',
          };
          const statusLabel = !t.is_active ? 'Désactivée' : isPaidToFree ? 'Payée, à libérer' : statusMap[t.current_status] || 'Occupée';
          const menuUrl = `${window.location.origin}/menu/${t.qr_token}`;

          return `
                    <div class="table-card ${cardCls}">
                      <div>
                        <div class="table-card-head">
                          <div>
                            <div class="table-card-title">${esc(t.name)} <span class="mono" style="font-size:11px;opacity:0.75;">(${esc(t.code)})</span></div>
                            <div class="table-card-zone">${esc(t.zone)} · ${t.seats} ${Number(t.seats) > 1 ? 'places' : 'place'}${t.table_type === 'takeaway_qr' ? ' · À emporter' : ''}</div>
                          </div>
                          <span class="status-pill ${!t.is_active ? 'status-closed' : isPaidToFree ? 'status-paid-free' : isOccupied ? 'status-pending' : 'status-open'}">${esc(statusLabel)}</span>
                        </div>

                        ${pendingReq > 0
              ? `<div style="margin-top:8px;padding:6px 8px;border-radius:8px;background:rgba(239,68,68,0.18);border:1px solid rgba(239,68,68,0.45);font-size:12px;color:#fca5a5;font-weight:700;">
                                 ${pendingReq > 1 ? `${pendingReq} appels en attente` : '1 appel en attente'} (serveur ou addition)
                               </div>`
              : ''
            }

                        <div style="margin-top:10px;">
                          <div class="table-card-amount">${esc(fmtMoney(sessionAmt, cur))}</div>
                          <div class="muted-text" style="font-size:11px;">
                            ${isPaidToFree ? `Déjà payé : ${esc(fmtMoney(Number(t.paid_open_amount || 0), cur))}` : activeOrders === 0 ? 'Aucune commande en cours' : activeOrders > 1 ? `${activeOrders} commandes en cours` : '1 commande en cours'}${t.last_order_number ? ` · Dernière : ${esc(t.last_order_number)}` : ''}
                          </div>
                        </div>
                      </div>

                      <div class="table-card-actions" style="flex-wrap:wrap;gap:6px;margin-top:12px;">
                        <a href="${esc(menuUrl)}" target="_blank" rel="noopener" class="btn btn-outline btn-sm" title="Ouvrir le menu QR de cette table, comme le client le voit">
                          Voir le menu
                        </a>
                        <button type="button" class="btn btn-primary btn-sm" data-dl-qr-svg="${esc(t.id)}" data-table-code="${esc(t.code)}" data-table-name="${esc(t.name)}">
                          QR code
                        </button>
                        <button type="button" class="btn btn-outline btn-sm" data-table-history="${esc(t.id)}">
                          Historique
                        </button>
                        ${isOccupied
              ? `<button type="button" class="btn btn-amber btn-sm" data-close-table-session="${esc(t.id)}">Libérer</button>`
              : `<button type="button" class="btn btn-success btn-sm" data-open-pos-table="${esc(t.code)}" data-table-name="${esc(t.name)}">Vendre (POS)</button>`
            }
                      </div>
                    </div>
                  `;
        })
        .join('')}
            </div>
          </div>
        `
      : ''
    }

    ${subtab === 'manage' && canWriteTables
      ? `
          <div class="two-col narrow-tables-layout">
            <div>
              <div class="card">
                <div class="section-head"><h3>Ajouter plusieurs tables</h3></div>
                <form id="form-batch-qr-tables" class="form-stack" novalidate>
                  <p class="muted-text" style="margin:0;font-size:13px;">Les nouvelles tables suivent vos numéros (${esc(nextTableHint)}). Chaque table a son QR code.</p>
                  <div class="field-row">
                    <div class="field">
                      <label for="qtb-count">Nombre de tables</label>
                      <input id="qtb-count" data-field="count" type="number" inputmode="numeric" min="1" max="50" step="1" value="5" required data-required-message="Indiquez le nombre de tables à ajouter." />
                    </div>
                    <div class="field">
                      <label for="qtb-seats">Places par table</label>
                      <input id="qtb-seats" data-field="seats" type="number" inputmode="numeric" min="1" max="100" step="1" value="4" required />
                    </div>
                  </div>
                  <div class="field">
                    <label for="qtb-zone">Zone</label>
                    <input id="qtb-zone" data-field="zone" list="qt-zone-list" value="${esc(defaultZone)}" required placeholder="Salle, Terrasse…" />
                  </div>
                  <button type="submit" class="btn btn-primary">Ajouter les tables</button>
                </form>
              </div>

              <div class="card">
                <div class="section-head"><h3>Ajouter une table</h3></div>
                <form id="form-create-qr-table" class="form-stack">
                  <div class="field-row">
                    <div class="field">
                      <label for="qt-name">Nom de la table</label>
                      <input id="qt-name" data-field="name" required placeholder="Table 15, Terrasse 2…" />
                    </div>
                    <div class="field">
                      <label for="qt-code">Code court</label>
                      <input id="qt-code" data-field="code" required placeholder="T15" />
                    </div>
                  </div>
                  <div class="field-row">
                    <div class="field">
                      <label for="qt-zone">Zone</label>
                      <input id="qt-zone" data-field="zone" list="qt-zone-list" required value="${esc(defaultZone)}" placeholder="Salle, Terrasse…" />
                    </div>
                    <div class="field">
                      <label for="qt-seats">Places</label>
                      <input id="qt-seats" data-field="seats" type="number" min="1" max="100" value="4" required />
                    </div>
                  </div>
                  <div class="field">
                    <label for="qt-type">Type de QR code</label>
                    <select id="qt-type" data-field="tableType">
                      <option value="table">Table (service à table)</option>
                      <option value="takeaway_qr">À emporter</option>
                      <option value="counter">Comptoir</option>
                    </select>
                  </div>
                  <button type="submit" class="btn btn-outline">Ajouter la table</button>
                </form>
                <datalist id="qt-zone-list">${zoneNames.map((z) => `<option value="${esc(z)}"></option>`).join('')}</datalist>
              </div>
            </div>

            <div class="card">
              <div class="section-head">
                <h3>Vos tables (${qrTables.length})</h3>
              </div>
              ${qrTables.length === 0
        ? '<p class="muted-text" id="qt-empty">Aucune table pour le moment. Ajoutez-en avec le formulaire.</p>'
        : `
              <div class="qt-bulk-bar" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                  <input type="checkbox" id="qt-select-all" /> Tout cocher
                </label>
                <button type="button" id="btn-delete-selected-tables" class="btn btn-danger btn-sm" disabled>Supprimer la sélection</button>
              </div>
              <div class="table-wrap">
                <table class="responsive-table" id="qt-manage-list">
                  <thead>
                    <tr>
                      <th style="width:34px;"><span class="sr-only">Cocher</span></th>
                      <th>Table</th>
                      <th>Zone</th>
                      <th>Statut</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${qrTables
          .map(
            (t) => `
                          <tr data-table-row="${esc(t.id)}">
                            <td data-label="Cocher"><input type="checkbox" class="qt-select" value="${esc(t.id)}" aria-label="Cocher ${esc(t.name)}" /></td>
                            <td data-label="Table">
                              <strong>${esc(t.name)}</strong> <span class="muted-text mono" style="font-size:11px;">(${esc(t.code)})</span>
                              ${t.table_type === 'takeaway_qr' ? '<div class="muted-text" style="font-size:12px;">À emporter</div>' : t.table_type === 'counter' ? '<div class="muted-text" style="font-size:12px;">Comptoir</div>' : ''}
                            </td>
                            <td data-label="Zone">${esc(t.zone)} · ${esc(String(t.seats))} ${Number(t.seats) > 1 ? 'places' : 'place'}</td>
                            <td data-label="Statut">
                              <span class="status-pill ${t.is_active ? 'status-open' : 'status-closed'}">${t.is_active ? 'Active' : 'Désactivée'}</span>
                            </td>
                            <td data-label="Actions">
                              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                                <button type="button" class="btn btn-outline btn-sm" data-edit-qr-table="${esc(t.id)}">Modifier</button>
                                <button type="button" class="btn btn-outline btn-sm" data-regen-qr="${esc(t.id)}" title="L'ancien QR code ne marchera plus">Nouveau QR code</button>
                                <button type="button" class="btn btn-outline btn-sm" data-toggle-qr-table="${esc(t.id)}" data-current-active="${t.is_active ? '1' : '0'}">${t.is_active ? 'Désactiver' : 'Réactiver'}</button>
                                <button type="button" class="btn btn-danger btn-sm" data-delete-qr-table="${esc(t.id)}">Supprimer</button>
                              </div>
                            </td>
                          </tr>
                        `
          )
          .join('')}
                  </tbody>
                </table>
              </div>`}
            </div>
          </div>
        `
      : ''
    }

    ${subtab === 'menu-config'
      ? `
          <div class="two-col">
            <div class="card">
              <div class="section-head"><h3>Votre menu QR</h3></div>
              <form id="form-qr-menu-settings" class="form-stack">
                <div class="field-row">
                  <div class="field">
                    <label>Nom affiché sur le menu</label>
                    <input id="qms-name" data-field="displayName" required value="${esc(qrSettings.display_name || state.company?.name || '')}" />
                  </div>
                  <div class="field">
                    <label>Phrase sous le nom</label>
                    <input id="qms-tagline" data-field="tagline" value="${esc(qrSettings.tagline || 'Commandez directement depuis votre table')}" />
                  </div>
                </div>
                <div class="field-row">
                  <div class="field">
                    <label>Téléphone</label>
                    <input id="qms-phone" data-field="phone" value="${esc(qrSettings.phone || '')}" placeholder="${esc(phoneExample(state.company))}" />
                  </div>
                  <div class="field">
                    <label>WhatsApp</label>
                    <input id="qms-wa" data-field="whatsappPhone" value="${esc(qrSettings.whatsapp_phone || state.company?.whatsapp_phone || '')}" placeholder="${esc(phoneExample(state.company))}" />
                  </div>
                </div>
                <div class="field">
                  <label>Adresse et horaires</label>
                  <input id="qms-address" data-field="address" value="${esc(qrSettings.address || '')}" placeholder="Dakar Plateau / Conakry Kaloum — Ouvert 7j/7 de 08h à 23h" />
                </div>
                <div class="field">
                  <label>Message de bienvenue</label>
                  <input id="qms-welcome" data-field="welcomeMessage" value="${esc(qrSettings.welcome_message || '')}" placeholder="Bienvenue ! Scannez, personnalisez vos plats et envoyez votre commande en cuisine." />
                </div>
                <div class="field-row">
                  <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                    <input type="checkbox" id="qms-enabled" ${qrSettings.qr_ordering_enabled !== false ? 'checked' : ''} />
                    Le client peut commander avec le QR code
                  </label>
                  <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                    <input type="checkbox" id="qms-call-waiter" ${qrSettings.allow_call_waiter !== false ? 'checked' : ''} />
                    Bouton « Appeler un serveur »
                  </label>
                </div>
                <div class="field-row">
                  <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                    <input type="checkbox" id="qms-req-bill" ${qrSettings.allow_request_bill !== false ? 'checked' : ''} />
                    Bouton « Demander l'addition »
                  </label>
                  <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                    <input type="checkbox" id="qms-auto-accept" ${qrSettings.auto_accept_orders ? 'checked' : ''} />
                    Accepter les commandes QR sans validation
                  </label>
                </div>
                <button type="submit" class="btn btn-primary">Enregistrer le menu QR</button>
              </form>
              ${renderQrCustomerInfoSettings(qrSettings, typeof can === 'function' && can('settings:manage'))}
            </div>

            <div class="card">
              <div class="section-head"><h3>Options des plats (cuisson, suppléments…)</h3></div>
              <form id="form-create-option-group" class="form-stack">
                <div class="field-row">
                  <div class="field">
                    <label for="og-product">Plat concerné</label>
                    <select id="og-product" data-field="productId">
                      <option value="">Tous les plats</option>
                      ${state.products
        .filter((p) => ['finished_good', 'service'].includes(p.product_type))
        .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
        .join('')}
                    </select>
                  </div>
                  <div class="field">
                    <label for="og-name">Nom de l'option</label>
                    <input id="og-name" data-field="name" required placeholder="Ex. Cuisson, Suppléments, Taille" />
                  </div>
                </div>
                <div class="field">
                  <label for="og-type">Le client peut prendre</label>
                  <select id="og-type">
                    <option value="single">Un seul choix</option>
                    <option value="multiple">Plusieurs choix</option>
                  </select>
                </div>
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                  <input type="checkbox" id="og-required" />
                  Le client doit choisir
                </label>
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                  <input type="checkbox" id="og-custom-text" />
                  Le client peut écrire un message (ex. texte sur un gâteau)
                </label>
                <div class="field og-lines-field" data-error-anchor>
                  <div class="og-line og-line-head" aria-hidden="true"><span>Nom</span><span>Prix + (${esc(currencyLabel(cur))})</span><span></span></div>
                  <div id="og-lines">${optionLineHtml(0)}${optionLineHtml(1)}</div>
                  <p id="og-lines-error" class="og-lines-error hidden" role="alert" style="margin:4px 0 0;color:var(--danger);font-size:12.5px;font-weight:600;"></p>
                  <p class="muted-text" style="margin:4px 0 0;font-size:12px;">Prix + : ce que le choix ajoute au prix du plat. Mettez 0 s'il est compris.</p>
                  <button type="button" id="btn-og-add-line" class="btn btn-outline btn-sm" style="align-self:flex-start;margin-top:6px;">Ajouter une ligne</button>
                </div>
                <button type="submit" class="btn btn-primary">Ajouter cette option</button>
              </form>

              <div style="margin-top:16px;">
                <h4 style="margin-bottom:8px;font-size:13px;">Options enregistrées (${qrOptions.length})</h4>
                ${qrOptions.length === 0
        ? '<p class="muted-text">Aucune option pour le moment.</p>'
        : qrOptions
          .map(
            (g) => `
                            <div style="padding:10px;border:1px solid var(--border);border-radius:8px;margin-bottom:8px;">
                              <div style="display:flex;justify-content:space-between;align-items:center;">
                                <strong>${esc(g.name)} <span class="muted-text" style="font-weight:500;">· ${g.selection_type === 'multiple' ? 'plusieurs choix' : 'un seul choix'} · ${g.is_required ? 'obligatoire' : 'facultatif'}</span></strong>
                                <button type="button" class="btn btn-danger btn-sm" data-del-opt-group="${esc(g.id)}">Supprimer</button>
                              </div>
                              <div class="muted-text" style="font-size:12px;margin-top:4px;">
                                ${(g.values || [])
                .map((v) => { const delta = Number(v.priceDelta ?? v.price_delta ?? 0); return `${esc(v.label)} (${delta > 0 ? '+ ' + fmtMoney(delta, cur) : 'compris'})`; })
                .join(' • ')}
                              </div>
                            </div>
                          `
          )
          .join('')
      }
              </div>
            </div>
          </div>
        `
      : ''
    }
  `;
}

export function bindTablesAndQrModule(state, { cur, openModal, closeModal, confirmActionModal, refreshAllData, renderRoute, setRoute, serializeSaleMeta, withFormSubmit }) {
  document.querySelectorAll('[data-tables-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.subtabs.tables = btn.dataset.tablesSubtab;
      renderRoute();
    });
  });

  document.querySelectorAll('[data-qr-zone]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tableZone = btn.dataset.qrZone;
      renderRoute();
    });
  });

  document.getElementById('btn-print-all-qrs')?.addEventListener('click', async () => {
    const activeTables = (state.qrTables || []).filter((t) => t.is_active);
    if (activeTables.length === 0) {
      showToast('Aucune table active à imprimer.', 'warning');
      return;
    }
    try {
      const posters = await Promise.all(
        activeTables.map(async (t) => {
          const svgText = await fetchQrSvg(t.id);
          return `<div style="display:inline-block;margin:10px;page-break-inside:avoid;">${svgText}</div>`;
        })
      );
      printHtmlWindow(
        `QR codes des tables — ${state.company?.name || 'MyRestoGest'}`,
        `<div style="text-align:center;">
          <h2>QR codes des tables — ${esc(state.company?.name || 'MyRestoGest')}</h2>
          <p style="font-size:12px;color:#475569;">Découpez et déposez chaque support sur la table correspondante</p>
          <div>${posters.join('')}</div>
        </div>`
      );
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const openQrPosterModal = async (tableId, codeLabel, titleLabel) => {
    try {
      const svgText = await fetchQrSvg(tableId);
      openModal(
        titleLabel,
        `<div style="text-align:center;">
          <div style="max-width:340px;margin:0 auto 14px;">${svgText}</div>
          <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
            <button type="button" id="btn-print-single-qr" class="btn btn-primary">Imprimer l'affiche</button>
            <button type="button" id="btn-download-png-qr" class="btn btn-outline">Télécharger l'image (PNG)</button>
            <button type="button" id="btn-download-single-qr" class="btn btn-outline">Télécharger (SVG)</button>
          </div>
        </div>`
      );
      document.getElementById('btn-print-single-qr')?.addEventListener('click', () => {
        printHtmlWindow(`QR code ${codeLabel}`, `<div style="text-align:center;">${svgText}</div>`);
      });
      document.getElementById('btn-download-single-qr')?.addEventListener('click', () => {
        const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `QR-${codeLabel}.svg`;
        a.click();
        URL.revokeObjectURL(url);
      });
      document.getElementById('btn-download-png-qr')?.addEventListener('click', () => {
        const svgBlob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
        const svgUrl = URL.createObjectURL(svgBlob);
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          canvas.width = 1080;
          canvas.height = 1500;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            canvas.toBlob((pngBlob) => {
              if (!pngBlob) return;
              const pngUrl = URL.createObjectURL(pngBlob);
              const a = document.createElement('a');
              a.href = pngUrl;
              a.download = `QR-${codeLabel}-HD.png`;
              a.click();
              setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
            }, 'image/png');
          }
          URL.revokeObjectURL(svgUrl);
        };
        img.onerror = () => {
          URL.revokeObjectURL(svgUrl);
          showToast('Utilisez le téléchargement .SVG sur cet appareil.', 'warning');
        };
        img.src = svgUrl;
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  document.getElementById('btn-open-general-qr')?.addEventListener('click', () => {
    openQrPosterModal('__GENERAL_MENU__', 'MENU-GENERAL', `QR code du menu · ${state.company?.name || 'Mon restaurant'}`);
  });

  document.querySelectorAll('[data-dl-qr-svg]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tableId = btn.dataset.dlQrSvg;
      const code = btn.dataset.tableCode;
      await openQrPosterModal(tableId, code, `QR code · ${btn.dataset.tableName || code}`);
    });
  });

  document.querySelectorAll('[data-table-history]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch(`/api/qr/tables/${btn.dataset.tableHistory}/history`);
        const table =
          (state.qrTables || []).find((t) => t.id === btn.dataset.tableHistory) ||
          res.data?.table ||
          { name: 'Table', code: '' };
        const orders = Array.isArray(res.data) ? res.data : (res.data?.orders || []);
        openModal(
          `Historique • ${table.name} (${table.code})`,
          orders.length === 0
            ? renderIllustratedEmptyState({ kind: 'tables_qr', title: 'Aucune commande sur cette table', compact: true })
            : `<div class="table-wrap">
                <table class="responsive-table">
                  <thead><tr><th>N° Commande</th><th>Date</th><th>Montant</th><th>Statut</th><th>Paiement</th></tr></thead>
                  <tbody>
                    ${orders
              .map(
                (o) => `<tr>
                          <td class="mono"><strong>${esc(o.order_number)}</strong></td>
                          <td>${esc(fmtDate(o.created_at))}</td>
                          <td class="mono">${esc(fmtMoney(o.total_amount, cur))}</td>
                          <td>${qrStatusBadge(o.status)}</td>
                          <td>${o.payment_status === 'paid' ? '<span class="status-pill status-open">Payée</span>' : '<span class="status-pill status-pending">Non payée</span>'}</td>
                        </tr>`
              )
              .join('')}
                  </tbody>
                </table>
              </div>`
        );
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-close-table-session]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/qr/tables/${btn.dataset.closeTableSession}/close-session`, { method: 'POST' });
        showToast('Table libérée.', 'success');
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-open-pos-table]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const code = btn.dataset.openPosTable;
        const name = btn.dataset.tableName;
        const notes = serializeSaleMeta({
          serviceMode: 'dine_in',
          tableCode: code,
          tableName: name,
          tableState: 'occupied',
        });
        const res = await apiFetch('/api/sales', { method: 'POST', body: { notes } });
        state.activeSale = { ...res.data, paidAmount: 0, items: [], payments: [] };
        showToast(`${name} ouverte sur la caisse POS`, 'success');
        await refreshAllData();
        setRoute('pos');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.getElementById('form-create-qr-table')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/qr/tables', {
        method: 'POST',
        body: {
          code: document.getElementById('qt-code').value.trim(),
          name: document.getElementById('qt-name').value.trim(),
          zone: document.getElementById('qt-zone').value.trim(),
          seats: parseInt(document.getElementById('qt-seats').value || '4', 10),
          tableType: document.getElementById('qt-type').value,
        },
      });
      showToast('Table ajoutée, avec son QR code.', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Lot D (D3) : ajouter plusieurs tables d'un coup
  const batchForm = document.getElementById('form-batch-qr-tables');
  batchForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    withFormSubmit(batchForm, async () => {
      const res = await apiFetch('/api/qr/tables/batch', {
        method: 'POST',
        body: {
          count: parseInt(document.getElementById('qtb-count').value, 10),
          seats: parseInt(document.getElementById('qtb-seats').value || '4', 10),
          zone: document.getElementById('qtb-zone').value.trim() || 'Salle',
        },
      });
      const list = res.data || [];
      const names = list.length > 1 ? `${list[0].name} à ${list[list.length - 1].name}` : list[0]?.name || '';
      showToast(`${list.length} ${list.length > 1 ? 'tables ajoutées' : 'table ajoutée'} : ${names}.`, 'success');
      await refreshAllData();
    });
  });

  // Lot D (D3) : modifier une table (nom, zone, places)
  document.querySelectorAll('[data-edit-qr-table]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const t = (state.qrTables || []).find((x) => x.id === btn.dataset.editQrTable);
      if (!t) return;
      const zones = Array.from(new Set((state.qrTables || []).map((x) => x.zone).filter(Boolean)));
      openModal(
        `Modifier « ${t.name} »`,
        `<form id="qt-edit-form" class="form-stack">
          <div class="field">
            <label for="qte-name">Nom de la table</label>
            <input id="qte-name" data-field="name" required maxlength="120" value="${esc(t.name)}" />
          </div>
          <div class="field-row">
            <div class="field">
              <label for="qte-zone">Zone</label>
              <input id="qte-zone" data-field="zone" list="qte-zone-list" required maxlength="80" value="${esc(t.zone || '')}" />
              <datalist id="qte-zone-list">${zones.map((z) => `<option value="${esc(z)}"></option>`).join('')}</datalist>
            </div>
            <div class="field">
              <label for="qte-seats">Places</label>
              <input id="qte-seats" data-field="seats" type="number" inputmode="numeric" min="1" max="100" step="1" required value="${esc(String(t.seats))}" />
            </div>
          </div>
          <p class="muted-text" style="margin:0;font-size:12px;">Le QR code de la table ne change pas : inutile de le réimprimer.</p>
          <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
            <button type="button" id="btn-cancel-edit-table" class="btn btn-outline">Annuler</button>
            <button type="submit" class="btn btn-primary">Enregistrer</button>
          </div>
        </form>`
      );
      document.getElementById('btn-cancel-edit-table')?.addEventListener('click', closeModal);
      const form = document.getElementById('qt-edit-form');
      form?.addEventListener('submit', (e) => {
        e.preventDefault();
        withFormSubmit(form, async () => {
          await apiFetch(`/api/qr/tables/${t.id}`, {
            method: 'PUT',
            body: {
              name: document.getElementById('qte-name').value.trim(),
              zone: document.getElementById('qte-zone').value.trim(),
              seats: parseInt(document.getElementById('qte-seats').value, 10),
            },
          });
          closeModal();
          showToast('Table modifiée.', 'success');
          await refreshAllData();
        });
      });
    });
  });

  // Lot D (D3) : cocher des tables puis « Supprimer la sélection »
  const selectAll = document.getElementById('qt-select-all');
  const deleteSelectedBtn = document.getElementById('btn-delete-selected-tables');
  const selectedIds = () => Array.from(document.querySelectorAll('.qt-select:checked')).map((el) => el.value);
  const syncSelection = () => {
    const n = selectedIds().length;
    const all = document.querySelectorAll('.qt-select').length;
    if (deleteSelectedBtn) {
      deleteSelectedBtn.disabled = n === 0;
      deleteSelectedBtn.textContent = n > 0 ? `Supprimer la sélection (${n})` : 'Supprimer la sélection';
    }
    if (selectAll) {
      selectAll.checked = n > 0 && n === all;
      selectAll.indeterminate = n > 0 && n < all;
    }
  };
  selectAll?.addEventListener('change', () => {
    document.querySelectorAll('.qt-select').forEach((el) => { el.checked = selectAll.checked; });
    syncSelection();
  });
  document.querySelectorAll('.qt-select').forEach((el) => el.addEventListener('change', syncSelection));
  deleteSelectedBtn?.addEventListener('click', () => {
    const ids = selectedIds();
    if (ids.length === 0) return;
    const names = ids.map((id) => (state.qrTables || []).find((t) => t.id === id)?.name).filter(Boolean);
    confirmActionModal({
      title: ids.length > 1 ? `Supprimer ${ids.length} tables ?` : 'Supprimer cette table ?',
      message: 'Leurs QR codes ne marcheront plus. Une table qui a déjà reçu des commandes est gardée pour l’historique : vous pourrez la désactiver.',
      detailsHtml: `<p class="muted-text" style="margin:8px 0 0;font-size:13px;">${names.map((n) => esc(n)).join(', ')}</p>`,
      confirmLabel: 'Supprimer',
      onConfirm: async () => {
        const res = await apiFetch('/api/qr/tables/delete-many', { method: 'POST', body: { ids } });
        const { deleted = 0, kept = [] } = res.data || {};
        if (deleted > 0) showToast(`${deleted} ${deleted > 1 ? 'tables supprimées' : 'table supprimée'}.`, 'success');
        if (kept.length > 0) {
          showToast(`Gardée${kept.length > 1 ? 's' : ''} car déjà utilisée${kept.length > 1 ? 's' : ''} (historique des commandes) : ${kept.map((k) => k.name).join(', ')}. Vous pouvez la désactiver.`, 'warning');
        }
        await refreshAllData();
      },
    });
  });

  document.querySelectorAll('[data-regen-qr]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const t = (state.qrTables || []).find((x) => x.id === btn.dataset.regenQr);
      confirmActionModal({
        title: `Nouveau QR code pour « ${t?.name || 'cette table'} » ?`,
        message: 'L’ancien QR code ne marchera plus : il faudra imprimer le nouveau et le poser sur la table.',
        confirmLabel: 'Créer un nouveau QR code',
        variant: 'primary',
        onConfirm: async () => {
          await apiFetch(`/api/qr/tables/${btn.dataset.regenQr}/regenerate-qr`, { method: 'POST' });
          showToast('Nouveau QR code créé. Pensez à l’imprimer.', 'success');
          await refreshAllData();
        },
      });
    });
  });

  document.querySelectorAll('[data-toggle-qr-table]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const currentlyActive = btn.dataset.currentActive === '1';
        await apiFetch(`/api/qr/tables/${btn.dataset.toggleQrTable}`, {
          method: 'PUT',
          body: { isActive: !currentlyActive },
        });
        showToast(!currentlyActive ? 'Table réactivée.' : 'Table désactivée : son QR code ne prend plus de commandes.', 'success');
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-delete-qr-table]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tableId = btn.dataset.deleteQrTable;
      const tName = (state.qrTables || []).find((x) => x.id === tableId)?.name || 'cette table';
      openModal(
        `Supprimer « ${tName} » ?`,
        `<div class="form-stack">
          <p class="muted-text">La table et son QR code seront supprimés. Si la table a déjà reçu des commandes, elle est gardée pour l’historique : désactivez-la plutôt.</p>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" id="btn-cancel-del-table" class="btn btn-outline">Annuler</button>
            <button type="button" id="btn-confirm-del-table" class="btn btn-danger">Supprimer</button>
          </div>
        </div>`
      );
      document.getElementById('btn-cancel-del-table')?.addEventListener('click', closeModal);
      document.getElementById('btn-confirm-del-table')?.addEventListener('click', async () => {
        try {
          await apiFetch(`/api/qr/tables/${tableId}`, { method: 'DELETE' });
          closeModal();
          showToast('Table supprimée.', 'success');
          await refreshAllData();
        } catch (err) {
          closeModal();
          showToast(err.message, 'error');
        }
      });
    });
  });

  document.getElementById('form-qr-menu-settings')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/qr/settings', {
        method: 'PUT',
        body: {
          displayName: document.getElementById('qms-name').value.trim(),
          tagline: document.getElementById('qms-tagline').value.trim(),
          phone: document.getElementById('qms-phone').value.trim() || null,
          whatsappPhone: document.getElementById('qms-wa').value.trim() || null,
          address: document.getElementById('qms-address').value.trim() || null,
          welcomeMessage: document.getElementById('qms-welcome').value.trim() || null,
          qrOrderingEnabled: document.getElementById('qms-enabled').checked,
          allowCallWaiter: document.getElementById('qms-call-waiter').checked,
          allowRequestBill: document.getElementById('qms-req-bill').checked,
          autoAcceptOrders: document.getElementById('qms-auto-accept').checked,
        },
      });
      showToast('Menu QR enregistré.', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('form-qr-customer-info')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    try {
      await apiFetch('/api/qr/settings/customer-info', {
        method: 'PUT',
        body: {
          requireCustomerName: document.getElementById('qci-ask-customer').checked,
          requireCustomerPhone: document.getElementById('qci-ask-customer').checked,
        },
      });
      showToast(document.getElementById('qci-ask-customer').checked ? 'Le nom et le téléphone seront demandés au client.' : 'Le nom et le téléphone ne seront plus demandés au client.', 'success');
      await refreshAllData();
    } catch (err) {
      if (!err.shownInline) showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Lot D (D3) : lignes « Nom / Prix + » (ajouter, retirer), au lieu de « Libellé:Prix » séparés par des virgules.
  const ogLines = document.getElementById('og-lines');
  const ogError = document.getElementById('og-lines-error');
  const hideOgError = () => ogError?.classList.add('hidden');
  document.getElementById('btn-og-add-line')?.addEventListener('click', () => {
    if (!ogLines) return;
    ogLines.insertAdjacentHTML('beforeend', optionLineHtml(ogLines.children.length));
    ogLines.lastElementChild?.querySelector('.og-val-name')?.focus();
  });
  ogLines?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-og-remove-line]');
    if (!btn) return;
    const line = btn.closest('[data-og-line]');
    if (ogLines.children.length > 1) line?.remove();
    else line?.querySelectorAll('input').forEach((i) => { i.value = ''; });
  });
  ogLines?.addEventListener('input', hideOgError);

  document.getElementById('form-create-option-group')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const values = Array.from(document.querySelectorAll('#og-lines [data-og-line]'))
        .map((line) => ({
          label: line.querySelector('.og-val-name').value.trim(),
          priceDelta: Math.max(0, parseFloat(line.querySelector('.og-val-price').value || '0') || 0),
        }))
        .filter((v) => v.label)
        .map((v, idx) => ({ ...v, isDefault: idx === 0 }));
      if (values.length === 0) {
        if (ogError) {
          ogError.textContent = 'Écrivez au moins un choix (ex. Bien cuit).';
          ogError.classList.remove('hidden');
        }
        document.querySelector('#og-lines .og-val-name')?.focus();
        return;
      }

      const selectionType = document.getElementById('og-type').value;
      const isRequired = document.getElementById('og-required').checked;
      await apiFetch('/api/qr/options/groups', {
        method: 'POST',
        body: {
          productId: document.getElementById('og-product').value || null,
          name: document.getElementById('og-name').value.trim(),
          selectionType,
          isRequired,
          minChoices: isRequired ? 1 : 0,
          maxChoices: selectionType === 'single' ? 1 : Math.max(1, values.length),
          allowCustomText: document.getElementById('og-custom-text').checked,
          values,
        },
      });
      showToast('Option ajoutée.', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.querySelectorAll('[data-del-opt-group]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/qr/options/groups/${btn.dataset.delOptGroup}`, { method: 'DELETE' });
        showToast('Option supprimée.', 'info');
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

// -------------------------------------------------------------
// MODULE 5, 7, 10 : COMMANDES QR TEMPS RÉEL, ÉCRAN CUISINE (KDS) & ANALYTIQUES
// -------------------------------------------------------------
export function renderQrOrdersAndKdsModule(state, { cur }) {
  const subtab = state.subtabs.qrOrders || 'live';
  const orders = state.qrOrders || [];
  // Étape 3B : nouvelle commande = glisse + halo ; changement de statut = fondu (une seule fois)
  const anim = orderAnimations(orders);
  const serviceRequests = state.qrServiceRequests || [];
  const analytics = state.qrAnalytics || null;
  const filterStatus = state.qrOrderStatusFilter || 'active';

  const filteredOrders = orders.filter((o) => {
    if (filterStatus === 'active') {
      return ['received', 'accepted', 'preparing', 'ready'].includes(o.status);
    }
    if (filterStatus === 'all') return true;
    return o.status === filterStatus;
  });

  const receivedOrders = orders.filter((o) => o.status === 'received');
  const preparingOrders = orders.filter((o) => ['accepted', 'preparing'].includes(o.status));
  const readyOrders = orders.filter((o) => o.status === 'ready');

  return `
    <div class="subtabs">
      <button type="button" class="subtab ${subtab === 'live' ? 'active' : ''}" data-qro-subtab="live">
        🔔 Commandes QR en Direct (${orders.filter((o) => ['received', 'accepted', 'preparing', 'ready'].includes(o.status)).length})
      </button>
      <button type="button" class="subtab ${subtab === 'kds' ? 'active' : ''}" data-qro-subtab="kds">
        👨‍🍳 Écran pour la cuisine
      </button>
      <button type="button" class="subtab ${subtab === 'analytics' ? 'active' : ''}" data-qro-subtab="analytics">
        📊 Rapports &amp; Statistiques Digitales
      </button>
    </div>

    ${renderKdsWorkflowStripHtml({
      receivedCount: receivedOrders.length,
      preparingCount: preparingOrders.length,
      readyCount: readyOrders.length,
    })}

    ${serviceRequests.length > 0
      ? `
          <div class="card" style="border-color:rgba(249,115,22,0.55);background:rgba(249,115,22,0.08);margin-bottom:16px;">
            <div class="section-head" style="margin-bottom:8px;">
              <h3 style="color:#fdba74;">🔔 Appels Serveur &amp; Demandes d'Addition (${serviceRequests.length})</h3>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:10px;">
              ${serviceRequests
        .map(
          (sr) => `
                    <div style="display:flex;align-items:center;gap:12px;padding:10px 14px;border-radius:10px;background:var(--bg-elevated);border:1px solid var(--border);">
                      <div>
                        <strong>Table ${esc(sr.table_code_snapshot)}</strong> —
                        <span style="color:#fdba74;font-weight:700;">
                          ${sr.request_type === 'call_waiter' ? '👋 Appelle un serveur' : '🧾 Demande l’addition'}
                        </span>
                        <div class="muted-text" style="font-size:11px;">Il y a ${minutesElapsed(sr.created_at)}</div>
                      </div>
                      <button type="button" class="btn btn-success btn-sm" data-resolve-sr="${esc(sr.id)}">✓ Traité</button>
                    </div>
                  `
        )
        .join('')}
            </div>
          </div>
        `
      : ''
    }

    ${subtab === 'live'
      ? `
          <div class="card">
            <div class="section-head">
              <h3>Flux des Commandes Digitales</h3>
              <div class="category-strip" style="margin:0;padding:0;">
                ${[
        { id: 'active', label: 'En cours' },
        { id: 'received', label: `Nouvelles (${receivedOrders.length})` },
        { id: 'preparing', label: 'En cuisine' },
        { id: 'ready', label: 'Prêtes' },
        { id: 'served', label: 'Servies' },
        { id: 'all', label: 'Toutes' },
      ]
        .map(
          (f) =>
            `<button type="button" class="cat-chip ${filterStatus === f.id ? 'active' : ''}" data-qro-filter="${f.id}">${esc(f.label)}</button>`
        )
        .join('')}
              </div>
            </div>

            ${filteredOrders.length === 0
        ? renderIllustratedEmptyState({
            kind: 'orders_kds',
            title: 'Aucune commande QR en attente dans cette vue',
            subtitle: 'Dès qu’un client scanne le QR Code de sa table et valide son panier, la commande s’affiche ici avec alerte sonore.',
          })
        : `<div class="floor-grid">
                    ${filteredOrders
          .map((o) => {
            const itemsHtml = (o.items || [])
              .map((it) => {
                const opts = (it.options || []).map((op) => `${op.groupName}: ${op.optionLabel || op.label || ''}`).join(' | ');
                return `
                              <div style="padding:6px 0;border-bottom:1px dashed var(--border);font-size:13px;">
                                <div style="display:flex;justify-content:space-between;">
                                  <strong>${esc(fmtKdsQty(it.quantity))}× ${esc(it.product_name_snapshot)}</strong>
                                  <span class="mono">${esc(fmtMoney(it.subtotal, cur))}</span>
                                </div>
                                ${opts ? `<div style="font-size:11px;color:#fdba74;">${esc(opts)}</div>` : ''}
                                ${it.custom_message ? `<div style="font-size:11px;color:#7dd3fc;">🎂 ${esc(it.custom_message)}</div>` : ''}
                                ${it.item_note ? `<div style="font-size:11px;color:var(--text-secondary);">Note: ${esc(it.item_note)}</div>` : ''}
                              </div>
                            `;
              })
              .join('');

            return `
                          <div class="card ${anim[o.id] || ''}" style="margin:0;display:flex;flex-direction:column;justify-content:space-between;border-left:4px solid ${o.status === 'received' ? '#ef4444' : o.status === 'ready' ? '#10b981' : '#f97316'
              };">
                            <div>
                              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                                <div>
                                  <div style="font-weight:800;font-size:15px;">
                                    📍 ${esc(o.table_name_snapshot)} (${esc(o.table_code_snapshot)})
                                  </div>
                                  <div class="muted-text mono" style="font-size:11px;">
                                    ${esc(o.order_number)} • ⏱ ${minutesElapsed(o.created_at)}
                                  </div>
                                </div>
                                ${qrStatusBadge(o.status)}
                              </div>

                              ${o.customer_name || o.customer_phone
                ? `<div style="font-size:12px;margin-top:6px;color:#cbd5e1;">👤 ${esc(o.customer_name || '')} ${esc(o.customer_phone || '')}</div>`
                : ''
              }
                              ${o.customer_note
                ? `<div style="margin-top:6px;padding:6px;border-radius:6px;background:rgba(245,158,11,0.14);font-size:12px;color:#fcd34d;">⚠️ ${esc(o.customer_note)}</div>`
                : ''
              }

                              <div style="margin:10px 0;">${itemsHtml}</div>

                              <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px;">
                                <span style="font-size:12px;font-weight:700;color:${o.payment_status === 'paid' ? '#10b981' : '#f59e0b'};">
                                  ${o.payment_status === 'paid' ? `✅ Payée (${esc(paymentCodeLabel(o.payment_method, o.payment_reference))})` : '⏳ Non encaissée'}
                                </span>
                                <strong class="mono" style="font-size:16px;">${esc(fmtMoney(o.total_amount, cur))}</strong>
                              </div>
                            </div>

                            <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:14px;">
                              ${o.status === 'received'
                ? `
                                    <button type="button" class="btn btn-success btn-sm" data-qro-status="${esc(o.id)}" data-next-status="accepted">✓ Accepter</button>
                                    <button type="button" class="btn btn-danger btn-sm" data-qro-reject="${esc(o.id)}">✕ Refuser</button>
                                  `
                : ''
              }
                              ${o.status === 'accepted'
                ? `<button type="button" class="btn btn-primary btn-sm" data-qro-status="${esc(o.id)}" data-next-status="preparing">🔥 Lancer préparation</button>`
                : ''
              }
                              ${o.status === 'preparing'
                ? `<button type="button" class="btn btn-success btn-sm" data-qro-status="${esc(o.id)}" data-next-status="ready">🔔 Prête à servir</button>`
                : ''
              }
                              ${o.status === 'ready'
                ? `<button type="button" class="btn btn-primary btn-sm" data-qro-status="${esc(o.id)}" data-next-status="served">🍽️ Marquer servie</button>`
                : ''
              }
                              ${o.payment_status !== 'paid' && !['rejected', 'cancelled'].includes(o.status)
                ? `<button type="button" class="btn btn-amber btn-sm" data-qro-pay="${esc(o.id)}" data-order-num="${esc(o.order_number)}" data-order-total="${o.total_amount}">💳 Encaisser</button>`
                : ''
              }
                              <button type="button" class="btn btn-outline btn-sm" data-qro-print-kitchen="${esc(o.id)}" title="Bon de cuisine">🖨️ Cuisine</button>
                              <button type="button" class="btn btn-outline btn-sm" data-qro-print-receipt="${esc(o.id)}" title="Ticket client">🧾 Ticket</button>
                            </div>
                          </div>
                        `;
          })
          .join('')}
                  </div>`
      }
          </div>
        `
      : ''
    }

    ${subtab === 'kds'
      ? `
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));gap:16px;">
            <div class="card" style="border-top:4px solid #ef4444;">
              <div class="section-head"><h3>🔴 1. À Accepter (${receivedOrders.length})</h3></div>
              ${receivedOrders.length === 0
        ? renderIllustratedEmptyState({ kind: 'orders_kds', title: 'Aucune nouvelle commande', subtitle: 'Les commandes passées depuis les QR des tables arrivent ici.', compact: true })
        : receivedOrders
          .map(
            (o) => `
                          <div class="${anim[o.id] || ''}" style="padding:12px;border:1px solid var(--border);border-radius:10px;margin-bottom:10px;background:var(--bg-elevated);">
                            <div style="display:flex;justify-content:space-between;font-weight:700;">
                              <span>${esc(o.table_name_snapshot)} (${esc(o.table_code_snapshot)})</span>
                              <span class="mono">${minutesElapsed(o.created_at)}</span>
                            </div>
                            ${renderKdsOrderItemsList(o, '13px')}
                            <div style="display:flex;gap:6px;">
                              <button type="button" class="btn btn-success btn-sm btn-full" data-qro-status="${esc(o.id)}" data-next-status="preparing">Accepter &amp; Préparer</button>
                            </div>
                          </div>
                        `
          )
          .join('')
      }
            </div>

            <div class="card" style="border-top:4px solid #f97316;">
              <div class="section-head"><h3>🟠 2. En Préparation (${preparingOrders.length})</h3></div>
              ${preparingOrders.length === 0
        ? renderIllustratedEmptyState({ kind: 'orders_kds', title: 'Rien en préparation', compact: true })
        : preparingOrders
          .map(
            (o) => `
                          <div class="${anim[o.id] || ''}" style="padding:12px;border:1px solid var(--border);border-radius:10px;margin-bottom:10px;background:var(--bg-elevated);">
                            <div style="display:flex;justify-content:space-between;font-weight:700;">
                              <span>${esc(o.table_name_snapshot)} (${esc(o.table_code_snapshot)})</span>
                              <span class="mono">${minutesElapsed(o.created_at)}</span>
                            </div>
                            ${renderKdsOrderItemsList(o, '14px')}
                            <div style="display:flex;gap:6px;">
                              <button type="button" class="btn btn-success btn-sm btn-full" data-qro-status="${esc(o.id)}" data-next-status="ready">🔔 Marquer Prête</button>
                              <button type="button" class="btn btn-outline btn-sm" data-qro-print-kitchen="${esc(o.id)}">🖨️</button>
                            </div>
                          </div>
                        `
          )
          .join('')
      }
            </div>

            <div class="card" style="border-top:4px solid #10b981;">
              <div class="section-head"><h3>🟢 3. Prêtes à Servir (${readyOrders.length})</h3></div>
              ${readyOrders.length === 0
        ? renderIllustratedEmptyState({ kind: 'orders_kds', title: 'Rien à servir pour l’instant', compact: true })
        : readyOrders
          .map(
            (o) => `
                          <div class="${anim[o.id] || ''}" style="padding:12px;border:1px solid var(--border);border-radius:10px;margin-bottom:10px;background:var(--bg-elevated);">
                            <div style="display:flex;justify-content:space-between;font-weight:700;">
                              <span>${esc(o.table_name_snapshot)} (${esc(o.table_code_snapshot)})</span>
                              <span class="mono">${esc(o.order_number)}</span>
                            </div>
                            ${renderKdsOrderItemsList(o, '13px')}
                            <button type="button" class="btn btn-primary btn-sm btn-full" data-qro-status="${esc(o.id)}" data-next-status="served">🍽️ Servie à table</button>
                          </div>
                        `
          )
          .join('')
      }
            </div>
          </div>
        `
      : ''
    }

    ${subtab === 'analytics'
      ? `
          <div class="card">
            <div class="section-head">
              <h3>Statistiques &amp; Performance des Commandes QR</h3>
              <div class="category-strip" style="margin:0;padding:0;">
                ${[
        { id: 'today', label: "Aujourd'hui" },
        { id: 'yesterday', label: 'Hier' },
        { id: 'week', label: '7 derniers jours' },
        { id: 'month', label: 'Ce mois' },
      ]
        .map(
          (p) =>
            `<button type="button" class="cat-chip ${(state.qrAnalyticsPeriod || 'month') === p.id ? 'active' : ''}" data-qra-period="${p.id}">${esc(p.label)}</button>`
        )
        .join('')}
              </div>
            </div>

            <div class="kpi-grid">
              <div class="card kpi-card">
                <div class="kpi-label">Commandes QR Reçues</div>
                <div class="kpi-value">${analytics?.summary?.total_orders || 0}</div>
                <div class="kpi-foot">${analytics?.summary?.served_orders || 0} servies • ${analytics?.summary?.cancelled_or_rejected_orders || 0} annulées</div>
              </div>
              <div class="card kpi-card">
                <div class="kpi-label">CA Digital Encaissé</div>
                <div class="kpi-value" style="color:var(--success)">${esc(fmtMoney(analytics?.summary?.paid_revenue || 0, cur))}</div>
                <div class="kpi-foot">Comptabilisé dans les ventes</div>
              </div>
              <div class="card kpi-card">
                <div class="kpi-label">Encours QR Non Encaissé</div>
                <div class="kpi-value" style="color:var(--primary)">${esc(fmtMoney(analytics?.summary?.unpaid_active_revenue || 0, cur))}</div>
                <div class="kpi-foot">En attente de règlement</div>
              </div>
              <div class="card kpi-card">
                <div class="kpi-label">Panier Moyen QR</div>
                <div class="kpi-value">${esc(fmtMoney(analytics?.summary?.average_basket || 0, cur))}</div>
                <div class="kpi-foot">Sur place : ${analytics?.summary?.dine_in_orders || 0} • Emporter : ${analytics?.summary?.takeaway_orders || 0}</div>
              </div>
            </div>

            <div class="two-col" style="margin-top:16px;">
              <div class="card">
                <div class="section-head"><h3>🏆 Produits les plus commandés via QR Code</h3></div>
                <div class="table-wrap">
                  <table class="responsive-table">
                    <thead><tr><th>Produit</th><th>Qté commandée</th><th>Chiffre d'affaires</th></tr></thead>
                    <tbody>
                      ${!analytics?.topProducts || analytics.topProducts.length === 0
        ? '<tr><td colspan="3" class="muted-text">Aucune donnée sur cette période.</td></tr>'
        : analytics.topProducts
          .map(
            (tp) => `<tr>
                                  <td><strong>${esc(tp.product_name_snapshot)}</strong></td>
                                  <td class="mono">${esc(tp.total_qty)}</td>
                                  <td class="mono">${esc(fmtMoney(tp.total_revenue, cur))}</td>
                                </tr>`
          )
          .join('')
      }
                    </tbody>
                  </table>
                </div>
              </div>

              <div class="card">
                <div class="section-head"><h3>🪑 Tables les plus actives</h3></div>
                <div class="table-wrap">
                  <table class="responsive-table">
                    <thead><tr><th>Table</th><th>Commandes</th><th>Volume commandé</th></tr></thead>
                    <tbody>
                      ${!analytics?.topTables || analytics.topTables.length === 0
        ? '<tr><td colspan="3" class="muted-text">Aucune donnée sur cette période.</td></tr>'
        : analytics.topTables
          .map(
            (tt) => `<tr>
                                  <td><strong>${esc(tt.table_name_snapshot)} (${esc(tt.table_code_snapshot)})</strong></td>
                                  <td class="mono">${esc(tt.orders_count)}</td>
                                  <td class="mono">${esc(fmtMoney(tt.revenue, cur))}</td>
                                </tr>`
          )
          .join('')
      }
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        `
      : ''
    }
  `;
}

export function bindQrOrdersAndKdsModule(state, { cur, openModal, closeModal, refreshAllData, renderRoute }) {
  document.querySelectorAll('[data-qro-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.subtabs.qrOrders = btn.dataset.qroSubtab;
      renderRoute();
    });
  });

  document.querySelectorAll('[data-qro-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.qrOrderStatusFilter = btn.dataset.qroFilter;
      renderRoute();
    });
  });

  document.querySelectorAll('[data-qra-period]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.qrAnalyticsPeriod = btn.dataset.qraPeriod;
      try {
        const res = await apiFetch(`/api/qr/analytics?period=${encodeURIComponent(state.qrAnalyticsPeriod)}`);
        state.qrAnalytics = res.data;
        renderRoute();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-resolve-sr]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/qr/service-requests/${btn.dataset.resolveSr}/resolve`, { method: 'POST' });
        showToast('Demande client marquée comme traitée', 'success');
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-qro-status]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const orderId = btn.dataset.qroStatus;
        const nextStatus = btn.dataset.nextStatus;
        await apiFetch(`/api/qr/orders/${orderId}/status`, {
          method: 'POST',
          body: { status: nextStatus },
        });
        showToast(`Statut commande mis à jour : ${QR_STATUS_LABELS_FR[nextStatus] || nextStatus}`, 'success');
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-qro-reject]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const orderId = btn.dataset.qroReject;
      openModal(
        'Refuser la commande QR',
        `<form id="form-reject-qro" class="form-stack">
          <div class="field">
            <label>Motif du refus (visible par le client sur son téléphone)</label>
            <input id="qro-reject-reason" data-field="reason" required placeholder="Ex: Rupture exceptionnelle de cet ingrédient..." />
          </div>
          <button type="submit" class="btn btn-danger btn-full">Confirmer le refus</button>
        </form>`
      );
      document.getElementById('form-reject-qro')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await apiFetch(`/api/qr/orders/${orderId}/status`, {
            method: 'POST',
            body: {
              status: 'rejected',
              reason: document.getElementById('qro-reject-reason').value.trim(),
            },
          });
          closeModal();
          showToast('Commande refusée', 'info');
          await refreshAllData();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  });

  document.querySelectorAll('[data-qro-pay]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const orderId = btn.dataset.qroPay;
      const orderNum = btn.dataset.orderNum;
      const orderTotal = Number(btn.dataset.orderTotal || 0);

      openModal(
        `Encaisser la commande ${orderNum}`,
        `<form id="form-pay-qro" class="form-stack">
          <div class="summary-lines">
            <div class="summary-line summary-total">
              <span>Montant à encaisser</span>
              <span class="mono">${esc(fmtMoney(orderTotal, cur))}</span>
            </div>
          </div>
          <div class="field">
            <label>Moyen de paiement</label>
            <select id="qro-pay-method" data-field="paymentMethod">
              ${paymentChannelsFor(companyCountry(state.company, cur))
                .map((ch) => `<option value="${esc(ch.apiMethod === 'mobile_money' ? ch.id : ch.apiMethod)}">${esc(ch.label)}</option>`)
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>Référence transaction (optionnel)</label>
            <input id="qro-pay-ref" data-field="reference" placeholder="Ex : numéro de transaction ou ticket TPE" />
          </div>
          <p class="muted-text" style="font-size:12px;">
            L'encaissement valide définitivement la vente dans la session de caisse ouverte et déduit les stocks (directs ou par recette) une seule fois.
          </p>
          <button type="submit" class="btn btn-success btn-full">Valider l'encaissement &amp; déstocker</button>
        </form>`
      );

      document.getElementById('form-pay-qro')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await apiFetch(`/api/qr/orders/${orderId}/pay`, {
            method: 'POST',
            body: {
              paymentMethod: document.getElementById('qro-pay-method').value,
              reference: document.getElementById('qro-pay-ref').value.trim() || null,
            },
          });
          closeModal();
          showToast(`Commande ${orderNum} encaissée et comptabilisée !`, 'success');
          await refreshAllData();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  });

  document.querySelectorAll('[data-qro-print-kitchen]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const order = (state.qrOrders || []).find((o) => o.id === btn.dataset.qroPrintKitchen);
      if (order) printKitchenTicket(order);
    });
  });

  document.querySelectorAll('[data-qro-print-receipt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const order = (state.qrOrders || []).find((o) => o.id === btn.dataset.qroPrintReceipt);
      if (order) printCustomerQrReceipt(order, state.company?.name, cur);
    });
  });
}

// -------------------------------------------------------------
// EXTENSION 2 : MODULE ABONNEMENT, COMPARATEUR & FACTURES CLIENT
// -------------------------------------------------------------
function computeClientPlanPrice(plan, cycle, cur) {
  const rate = cur === 'GNF' ? 15 : 1;
  let base = Number(plan.monthly_price || 0);
  if (cycle === 'quarterly') base = Number(plan.quarterly_price || base * 3);
  else if (cycle === 'semiannual') base = Number(plan.semiannual_price || base * 6);
  else if (cycle === 'yearly') base = Number(plan.yearly_price || base * 10);
  const setup = Number(plan.setup_fee || 0);
  return {
    basePrice: Math.round(base * rate),
    setupFee: Math.round(setup * rate),
  };
}

/** Date seule (jj/mm/aaaa), sans l'heure : la période d'abonnement comprend le dernier jour. */
function dateOnlyFr(d) {
  return String(fmtDate(d) || '').replace(/\s+\d{1,2}[:h]\d{2}.*$/, '');
}

export function printSaasInvoiceModal(invoice, merchant) {
  printHtmlWindow(
    `Facture Abonnement ${invoice.invoice_number}`,
    `<div style="max-width:680px;margin:0 auto;border:1px solid #cbd5e1;padding:28px;border-radius:10px;">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #0f172a;padding-bottom:16px;margin-bottom:20px;">
        <div>
          <h1 style="color:#f97316;margin:0;">${esc(merchant?.brand_name && !['RESTOGEST', 'RESTOGEST SaaS', 'RestoGest', 'RestoGest Cloud'].includes(merchant.brand_name) ? merchant.brand_name : 'MyRestoGest')}</h1>
          <div style="font-size:13px;color:#475569;margin-top:4px;">
            Exploitant &amp; Fondateur : <strong>Hadiry Dramé</strong><br/>
            <span style="font-size:11.5px;color:#64748b;">Activité en phase de lancement commercial (non constituée en société immatriculée)</span><br/>
            ${esc(merchant?.address || 'Sénégal & Guinée')}<br/>
            Email : ${esc(merchant?.support_email && !['facturation@myrestogest.com', 'contact@myrestogest.com'].includes(merchant.support_email) ? merchant.support_email : 'hadirydrame@gmail.com')} • WhatsApp : ${MYRESTOGEST_WHATSAPP}
          </div>
        </div>
        <div style="text-align:right;">
          <h2 style="margin:0;">FACTURE ABONNEMENT</h2>
          <div style="font-weight:bold;font-size:15px;margin-top:4px;">N° ${esc(invoice.invoice_number)}</div>
          <div style="font-size:12px;color:#475569;">Date d'émission : ${esc(fmtDate(invoice.issued_at))}</div>
          <span class="badge" style="background:#dcfce7;color:#166534;margin-top:6px;">FACTURE ACQUITTÉE (PAYÉE)</span>
        </div>
      </div>

      <div style="margin-bottom:20px;font-size:14px;">
        <strong>Facturé à l'établissement :</strong><br/>
        ${esc(invoice.customer_company_name)}<br/>
        ${invoice.customer_email ? `Email : ${esc(invoice.customer_email)}<br/>` : ''}
        ${invoice.customer_phone ? `Tél : ${esc(invoice.customer_phone)}` : ''}
      </div>

      <table style="width:100%;border-collapse:collapse;margin-bottom:20px;font-size:14px;">
        <thead>
          <tr style="background:#f1f5f9;text-align:left;">
            <th style="padding:10px;border:1px solid #cbd5e1;">Désignation</th>
            <th style="padding:10px;border:1px solid #cbd5e1;">Période couverte</th>
            <th style="padding:10px;border:1px solid #cbd5e1;text-align:right;">Montant</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td style="padding:10px;border:1px solid #cbd5e1;">
              <strong>Formule ${esc(invoice.plan_name)}</strong><br/>
              Durée : ${esc(valueLabel(invoice.billing_period))}
            </td>
            <td style="padding:10px;border:1px solid #cbd5e1;">
              du ${esc(dateOnlyFr(invoice.period_start))}<br/>au ${esc(dateOnlyFr(invoice.period_end))}
            </td>
            <td style="padding:10px;border:1px solid #cbd5e1;text-align:right;">
              ${esc(fmtMoney(invoice.subtotal_amount, invoice.currency))}
            </td>
          </tr>
          ${Number(invoice.setup_fee_amount) > 0
      ? `<tr>
                  <td colspan="2" style="padding:10px;border:1px solid #cbd5e1;">Frais de mise en service / installation</td>
                  <td style="padding:10px;border:1px solid #cbd5e1;text-align:right;">${esc(fmtMoney(invoice.setup_fee_amount, invoice.currency))}</td>
                </tr>`
      : ''
    }
          ${Number(invoice.discount_amount) > 0
      ? `<tr>
                  <td colspan="2" style="padding:10px;border:1px solid #cbd5e1;">Remise commerciale appliquée</td>
                  <td style="padding:10px;border:1px solid #cbd5e1;text-align:right;">-${esc(fmtMoney(invoice.discount_amount, invoice.currency))}</td>
                </tr>`
      : ''
    }
        </tbody>
      </table>

      <div style="display:flex;justify-content:space-between;align-items:center;border-top:2px solid #0f172a;padding-top:14px;font-size:16px;font-weight:bold;">
        <span>TOTAL TTC RÉGLÉ (${esc(paymentCodeLabel(invoice.payment_method))} • N° ${esc(String(invoice.payment_reference || '—').replace(/^TX-SAAS-/i, ''))})</span>
        <span>${esc(fmtMoney(invoice.total_amount, invoice.currency))}</span>
      </div>
    </div>`
  );
}

export function renderSubscriptionModuleV12(state, { cur, statusBadge }) {
  const sub = state.subscriptionData?.subscription;
  const usage = state.subscriptionData?.usage || null;
  const plans = state.subscriptionData?.plans || [];
  const settings = state.subscriptionData?.settings || {};
  const countries = state.subscriptionData?.countries || [];
  const selectedCountry = state.subscriptionData?.selectedCountry || { code: settings.country || 'SN', name: 'Sénégal', currency_code: cur };
  const countryMethods = state.subscriptionData?.countryPaymentMethods || [];
  const receptionAccounts = state.subscriptionData?.countryReceptionAccounts || [];
  const invoices = state.subscriptionData?.invoices || [];
  const transactions = state.subscriptionData?.transactions || [];
  const cycle = state.billingCycle || 'monthly';
  const activeCountryCode = selectedCountry.code || 'SN';
  // Lot C : pays et devise bloqués après la première vente (sauf autorisation du support, une fois).
  const countryLock = state.subscriptionData?.countryLock || { hasSales: false, unlocked: false, locked: false };

  // Lot D (D5) : page relue pour un restaurateur : mots simples, prix dans la monnaie du pays.
  const cycleLabels = {
    monthly: 'par mois',
    quarterly: 'pour 3 mois',
    semiannual: 'pour 6 mois',
    yearly: 'pour 12 mois (2 mois offerts)',
  };
  const dateOnly = (d) => String(fmtDate(d) || '').replace(/\s+\d{1,2}[:h]\d{2}.*$/, '');
  const daysLeft = Number(sub?.daysRemaining ?? 14);
  const planNameOf = (code) => plans.find((p) => p.code === code)?.name || 'Formule';
  const limitText = (n, one, many, unlimitedAt) => (Number(n) >= unlimitedAt ? `${many.charAt(0).toUpperCase()}${many.slice(1)} sans limite` : `${n} ${Number(n) > 1 ? many : one}`);

  return `
    <div class="license-hero">
      <div>
        <div class="brand-badge" style="margin-bottom:8px;">
          <span class="brand-dot"></span>
          <span>Votre abonnement MyRestoGest</span>
        </div>
        <h3 style="margin:0 0 4px;font-family:var(--font-display);font-size:20px;">
          ${sub ? esc(sub.plan_name || planNameOf(sub.plan_code)) : 'Essai gratuit'} — ${statusBadge(sub?.status || 'trial')}
        </h3>
        <p style="margin:0;color:#cbd5e1;font-size:13px;">
          Établissement : <strong>${esc(state.company?.name || 'Mon Établissement')}</strong>
          • Pays : <strong>${esc(selectedCountry.name)}</strong>
          • Monnaie : <strong>${esc(currencyLabel(selectedCountry.currency_code || cur))}</strong>
          • <strong>${daysLeft > 1 ? `${daysLeft} jours restants` : daysLeft === 1 ? '1 jour restant' : 'Dernier jour'}</strong>
          ${sub?.current_period_end ? ` • Fin le ${esc(dateOnly(sub.current_period_end))}` : ''}
        </p>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        ${['monthly', 'quarterly', 'semiannual', 'yearly']
      .map(
        (c) =>
          `<button type="button" class="btn ${cycle === c ? 'btn-primary' : 'btn-outline'} btn-sm" data-bill-cycle="${c}">
                ${c === 'monthly' ? 'Au mois' : c === 'quarterly' ? '3 mois' : c === 'semiannual' ? '6 mois' : '1 an (2 mois offerts)'}
              </button>`
      )
      .join('')}
      </div>
    </div>

    ${usage
      ? `<div class="card" style="margin-bottom:18px;">
          <div class="section-head" style="margin-bottom:10px;">
            <div>
              <h3 style="margin:0;">Ce que vous utilisez (formule ${esc(sub?.plan_name || planNameOf(sub?.plan_code) || 'Pro Cloud Restaurant')})</h3>
              <p class="muted-text" style="margin:3px 0 0;font-size:12px;">
                ${sub?.status === 'trial'
                  ? `Pendant l’essai gratuit de 14 jours, vous avez tout ce que propose la formule Pro Cloud Restaurant. Après le ${esc(dateOnly(sub?.trial_ends_at || sub?.current_period_end))}, sans formule choisie, toutes vos données restent gardées : vous pourrez les voir, mais plus vendre ni modifier, jusqu’à votre abonnement.`
                  : sub?.isReadOnly
                    ? 'Votre abonnement est terminé : toutes vos données sont gardées et visibles. Choisissez une formule ci-dessous pour pouvoir de nouveau vendre et modifier.'
                    : `Abonnement en cours, du ${esc(dateOnly(sub?.current_period_start || sub?.starts_at))} au ${esc(dateOnly(sub?.current_period_end || sub?.ends_at))}.`}
              </p>
            </div>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:10px;">
            ${[
              { label: 'Comptes (vous et votre équipe)', val: usage.activeUsers, max: usage.quotas?.maxUsers || sub?.max_users || 10 },
              { label: 'Tables et QR codes', val: usage.activeTables, max: usage.quotas?.maxTables || sub?.max_tables || 50 },
              { label: 'Produits au catalogue', val: usage.activeProducts, max: usage.quotas?.maxProducts || sub?.max_products || 500 },
              { label: 'Établissements', val: usage.activeLocations, max: usage.quotas?.maxLocations || sub?.max_locations || 1 },
            ]
              .map((q) => {
                const unlimited = Number(q.max) >= 999;
                const pct = unlimited ? Math.min(100, Math.max(6, q.val * 3)) : Math.min(100, Math.round((q.val / Math.max(1, q.max)) * 100));
                const over = !unlimited && q.val >= q.max;
                return `<div style="padding:10px 12px;border:1px solid var(--border);border-radius:10px;background:var(--bg-elevated);">
                  <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:6px;">
                    <span class="muted-text">${esc(q.label)}</span>
                    <strong class="mono" style="color:${over ? '#dc2626' : 'var(--text-main)'};">${q.val} / ${unlimited ? 'sans limite' : q.max}</strong>
                  </div>
                  <div style="height:6px;background:#e2e8f0;border-radius:999px;overflow:hidden;">
                    <div style="width:${pct}%;height:100%;background:${over ? '#dc2626' : '#ea580c'};border-radius:999px;"></div>
                  </div>
                </div>`;
              })
              .join('')}
          </div>
        </div>`
      : ''}

    <div class="pricing-grid" style="margin-bottom:20px;">
      ${plans
      .map((plan) => {
        const pInfo = plan.pricingByPeriod?.[cycle] || null;
        const hasOfficial = Boolean(pInfo?.hasOfficialLocalPrice);
        const isEstimate = Boolean(pInfo?.isEstimate);
        const displayCurrency = hasOfficial ? pInfo.currencyCode : isEstimate ? pInfo.currencyCode : 'XOF';
        const displayPrice = hasOfficial
          ? pInfo.officialLocalPrice
          : isEstimate
            ? pInfo.estimatedLocalPrice
            : pInfo?.referencePriceXof ?? computeClientPlanPrice(plan, cycle, 'XOF').basePrice;
        const setupFee = pInfo ? pInfo.setupFee : 0;

        const features = Array.isArray(plan.features) ? plan.features : [];
        const isPro = plan.code === 'PRO';
        const isCurrent = sub?.plan_code === plan.code && sub?.status === 'active';

        return `
            <div class="pricing-card ${isPro ? 'is-recommended' : ''}">
              <div class="section-head" style="margin-bottom:4px;">
                <h3>${esc(plan.name)}</h3>
                ${isCurrent
            ? '<span class="status-pill status-open">Votre formule</span>'
            : isPro
              ? '<span class="status-pill status-info">La plus choisie</span>'
              : ''
          }
              </div>
              <div class="muted-text" style="font-size:12px;margin-bottom:10px;">
                ${esc(limitText(plan.max_users || 10, 'compte', 'comptes', 999))} • ${esc(limitText(plan.max_tables || 50, 'table', 'tables', 999))} • ${esc(limitText(plan.max_products || 500, 'produit', 'produits', 9999))} • ${esc(limitText(plan.max_locations || 1, 'établissement', 'établissements', 999))}
              </div>
              ${(() => {
                const overages = describePlanOverages(usage, plan);
                return overages.length
                  ? `<div class="plan-overage-note" style="margin-bottom:10px;padding:7px 10px;border-radius:8px;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.35);font-size:11.5px;color:#b45309;">
                    Avec cette formule, vous dépassez : <strong>${esc(overages.join(' ; '))}</strong>. Rien ne sera supprimé, mais il faudra désactiver ce qui dépasse avant d’en ajouter.
                  </div>`
                  : '';
              })()}
              <div>
                <div class="pricing-price">${esc(fmtMoney(displayPrice, displayCurrency))}</div>
                <span class="muted-text">${esc(cycleLabels[cycle] || cycle)}</span>
                ${hasOfficial
            ? `<div style="font-size:11px;color:#10b981;margin-top:2px;">Prix pour ${esc(selectedCountry.code === 'GN' ? 'la Guinée' : selectedCountry.code === 'SN' ? 'le Sénégal' : selectedCountry.name)}</div>`
            : isEstimate
              ? `<div style="font-size:11px;color:#f59e0b;margin-top:2px;">Prix approximatif : MyRestoGest vous confirme le prix exact avant le paiement.</div>`
              : `<div style="font-size:11px;color:#94a3b8;margin-top:2px;">Prix en FCFA : MyRestoGest vous confirme le prix dans votre monnaie avant le paiement.</div>`
          }
                ${setupFee > 0 ? `<div style="font-size:11px;color:#c2410c;margin-top:2px;">+ Mise en route, une seule fois : ${esc(fmtMoney(setupFee, displayCurrency))}</div>` : '<div style="font-size:11px;color:#10b981;margin-top:2px;">Mise en route offerte</div>'}
              </div>
              <ul class="pricing-features" style="margin:12px 0;">
                ${features.map((f) => `<li>${esc(f)}</li>`).join('')}
              </ul>
              <button
                type="button"
                class="btn ${isPro ? 'btn-primary' : 'btn-outline'} btn-full"
                data-open-sub-wizard="${esc(plan.code)}"
              >
                ${isCurrent ? 'Prolonger mon abonnement' : 'Choisir cette formule'}
              </button>
            </div>
          `;
      })
      .join('')}
    </div>

    <div class="two-col wide-tables-layout">
      <div class="card">
        <div class="section-head"><h3>Mes paiements et factures (${transactions.length})</h3></div>
        <div class="table-wrap">
          <table class="responsive-table">
            <thead><tr><th>Numéro</th><th>Formule</th><th>Montant</th><th>État</th><th>Facture</th></tr></thead>
            <tbody>
              ${transactions.length === 0
      ? '<tr><td colspan="5" class="muted-text">Aucun paiement d’abonnement pour le moment.</td></tr>'
      : transactions
        .map((tx) => {
          const inv = invoices.find((i) => i.payment_reference === tx.transaction_ref);
          const txStatusLabel =
            tx.status === 'confirmed'
              ? 'Paiement validé'
              : tx.status === 'pending'
                ? tx.manual_reference
                  ? 'Paiement envoyé, en cours de vérification'
                  : 'Paiement commencé, pas encore reçu'
                : tx.status === 'failed' || tx.status === 'rejected'
                  ? 'Paiement refusé'
                  : tx.status === 'refunded'
                    ? 'Remboursé'
                    : valueLabel(tx.status);
          const txPillClass =
            tx.status === 'confirmed'
              ? 'status-open'
              : tx.status === 'pending'
                ? 'status-pending'
                : 'status-closed';
          return `<tr>
                          <td data-label="Numéro" class="mono"><strong title="${esc(tx.transaction_ref)}">${esc(String(tx.transaction_ref || '').replace(/^TX-SAAS-/i, ''))}</strong><div class="muted-text" style="font-size:10px;">${esc(dateOnly(tx.created_at))}</div></td>
                          <td data-label="Formule">${esc(planNameOf(tx.plan_code))} (${esc(valueLabel(tx.billing_period))})</td>
                          <td data-label="Montant" class="mono">${esc(fmtMoney(tx.gross_amount, tx.currency))}</td>
                          <td data-label="État"><span class="status-pill ${txPillClass}">${esc(txStatusLabel)}</span></td>
                          <td data-label="Facture">${inv ? `<button type="button" class="btn btn-outline btn-sm" data-print-saas-inv="${esc(inv.id)}">Voir la facture</button>` : '<span class="muted-text">—</span>'}</td>
                        </tr>`;
        })
        .join('')
    }
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="section-head"><h3>Pays et moyens de paiement</h3></div>
        <form id="form-sub-company-settings" class="form-stack">
          <div class="field-row">
            <div class="field">
              <label for="scs-country">Pays du restaurant</label>
              <select id="scs-country" data-field="country countryCode" ${countryLock.locked ? 'disabled' : ''}>
                ${countries
      .map(
        (c) =>
          `<option value="${esc(c.code)}" data-currency="${esc(c.currency_code)}" ${activeCountryCode === c.code ? 'selected' : ''}>${esc(c.name)} (${esc(currencyLabel(c.currency_code))}, ${esc(c.dial_code)})</option>`
      )
      .join('')}
              </select>
            </div>
            <div class="field">
              <label for="scs-currency-label">Monnaie</label>
              <input id="scs-currency-label" readonly value="${esc(currencyLabel(selectedCountry.currency_code || cur))}" />
              <input id="scs-currency" data-field="currency" type="hidden" value="${esc(selectedCountry.currency_code || cur)}" />
            </div>
          </div>
          <div class="field">
            <label for="scs-whatsapp">Numéro WhatsApp qui reçoit les clôtures de caisse et les commandes</label>
            <input id="scs-whatsapp" data-field="whatsappPhone" value="${esc(settings.whatsapp_phone || '')}" placeholder="${esc(selectedCountry.dial_code || '+221')} ..." />
          </div>
          ${countryLock.locked
      ? '<p class="form-hint-box" id="scs-country-locked">Le pays et la monnaie ne peuvent plus changer depuis votre première vente. En cas d’erreur, contactez MyRestoGest.</p>'
      : countryLock.unlocked
        ? '<p class="form-hint-box" id="scs-country-unlocked">MyRestoGest vous autorise à changer de pays et de monnaie, une seule fois.</p>'
        : '<p class="form-hint-box" id="scs-country-warning">Vérifiez bien votre pays : après la première vente, le pays et la monnaie ne pourront plus changer.</p>'}
          <button type="submit" class="btn btn-primary">${countryLock.locked ? 'Enregistrer le numéro WhatsApp' : 'Enregistrer'}</button>
        </form>

        <div style="margin-top:16px;padding-top:12px;border-top:1px solid var(--border);font-size:12px;color:var(--text-secondary);">
          <strong>Où payer votre abonnement (${esc(selectedCountry.name)}) :</strong><br/>
          ${(() => {
      const safeAccounts = receptionAccounts.filter(
        (ra) => !/0010\s*2030|SN08\s*0010/i.test(String(ra.merchant_number_or_iban || ''))
      );
      return safeAccounts.length === 0
        ? '<span class="muted-text">Le numéro ou le compte où payer vous est donné quand vous choisissez une formule.</span>'
        : safeAccounts
          .map(
            (ra) =>
              `<div style="margin-top:6px;">• <strong>${esc(plainPayText(ra.account_label))}</strong> : <span class="mono">${esc(ra.merchant_number_or_iban)}</span> (${esc(currencyLabel(ra.currency_code))})</div>`
          )
          .join('');
    })()}
          ${countryMethods.length > 0
      ? `<div style="margin-top:8px;">Vous pouvez payer par : ${countryMethods.map((m) => `<span class="status-pill status-neutral" style="margin-right:4px;">${esc(m.method_label)}</span>`).join('')}</div>`
      : ''
    }
        </div>
      </div>
    </div>
  `;
}

export function bindSubscriptionModuleV12(state, { cur, openModal, closeModal, refreshAllData, renderRoute }) {
  document.querySelectorAll('[data-bill-cycle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.billingCycle = btn.dataset.billCycle;
      renderRoute();
    });
  });

  document.getElementById('scs-country')?.addEventListener('change', (e) => {
    const sel = e.target;
    const opt = sel.options[sel.selectedIndex];
    const curInp = document.getElementById('scs-currency');
    if (curInp && opt?.dataset?.currency) {
      curInp.value = opt.dataset.currency;
      const labelInp = document.getElementById('scs-currency-label');
      if (labelInp) labelInp.value = currencyLabel(opt.dataset.currency);
    }
  });

  const saveCompanySettings = async () => {
    try {
      const country = document.getElementById('scs-country').value;
      const currency = document.getElementById('scs-currency').value;
      const whatsappPhone = document.getElementById('scs-whatsapp').value.trim() || null;
      const res = await apiFetch('/api/subscriptions/settings', {
        method: 'PUT',
        body: { currency, country, whatsappPhone },
      });
      const changed = state.company && state.company.country_code !== res.data.country;
      if (state.company) {
        state.company.currency = res.data.currency;
        state.company.country_code = res.data.country;
      }
      const countryName = (state.subscriptionData?.countries || []).find((c) => c.code === res.data.country)?.name || res.data.country;
      showToast(changed ? `Pays : ${countryName}. Devise : ${currencyLabel(res.data.currency)}.` : 'Paramètres enregistrés.', 'success');
      // force : la Vue d'ensemble et les Finances (gardées en mémoire) se rechargent dans la nouvelle devise.
      await refreshAllData({ force: true });
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  document.getElementById('form-sub-company-settings')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sel = document.getElementById('scs-country');
    const currentCountry = state.subscriptionData?.settings?.country || state.company?.country_code;
    const changingCountry = sel && !sel.disabled && currentCountry && sel.value !== currentCountry;
    if (!changingCountry) {
      await saveCompanySettings();
      return;
    }
    // Lot C : confirmation forte avant de changer le pays et la devise.
    const opt = sel.options[sel.selectedIndex];
    const lock = state.subscriptionData?.countryLock || {};
    openModal(
      'Changer de pays et de devise ?',
      `<div class="form-stack">
        <p style="margin:0;line-height:1.55;">Nouveau pays : <strong>${esc(opt?.textContent || sel.value)}</strong>.</p>
        <p style="margin:0;line-height:1.55;">Les prix de votre carte ne sont pas convertis : vérifiez-les après le changement.</p>
        <p style="margin:0;line-height:1.55;"><strong>${lock.unlocked ? 'Ce changement est le seul autorisé par le support.' : 'Après la première vente, le pays et la devise ne pourront plus être changés.'}</strong></p>
        <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
          <button type="button" class="btn btn-outline" id="scs-confirm-cancel">Annuler</button>
          <button type="button" class="btn btn-primary" id="scs-confirm-go">Oui, changer de pays</button>
        </div>
      </div>`
    );
    document.getElementById('scs-confirm-cancel')?.addEventListener('click', () => closeModal());
    document.getElementById('scs-confirm-go')?.addEventListener('click', async () => {
      closeModal();
      await saveCompanySettings();
    });
  });

  document.querySelectorAll('[data-print-saas-inv]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch(`/api/subscriptions/invoices/${btn.dataset.printSaasInv}`);
        printSaasInvoiceModal(res.data.invoice, res.data.merchant);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-open-sub-wizard]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const planCode = btn.dataset.openSubWizard;
      const plans = state.subscriptionData?.plans || [];
      const plan = plans.find((p) => p.code === planCode);
      if (!plan) return;

      const selectedCountry = state.subscriptionData?.selectedCountry || { code: 'SN', name: 'Sénégal', currency_code: cur };
      const countryMethods = state.subscriptionData?.countryPaymentMethods || [];
      const receptionAccounts = (state.subscriptionData?.countryReceptionAccounts || []).filter(
        (ra) => !/0010\s*2030|SN08\s*0010/i.test(String(ra.merchant_number_or_iban || ''))
      );
      const cycle = state.billingCycle || 'monthly';
      const pInfo = plan.pricingByPeriod?.[cycle] || null;

      const effectiveCurrency = pInfo?.hasOfficialLocalPrice ? pInfo.currencyCode : 'XOF';
      const basePrice = pInfo?.hasOfficialLocalPrice
        ? pInfo.officialLocalPrice
        : pInfo?.referencePriceXof ?? computeClientPlanPrice(plan, cycle, 'XOF').basePrice;
      const setupFee = pInfo ? pInfo.setupFee : 0;
      const total = basePrice + setupFee;

      let validatedPromo = null;

      const methodOptionsHtml =
        countryMethods.length > 0
          ? countryMethods
            .map(
              (m) =>
                `<option value="${esc(m.method_code)}" data-provider="${esc(m.provider_code)}" data-manual="${m.requires_manual_verification ? '1' : '0'}">${esc(m.method_label)}</option>`
            )
            .join('')
          : `<option value="bank_transfer" data-provider="bank_transfer" data-manual="1">Virement bancaire</option>`;

      const renderReceptionHtml = (methodCode, providerCode) => {
        const matched = receptionAccounts.filter(
          (ra) =>
            ra.method_code === methodCode ||
            (providerCode && ra.provider_code === providerCode)
        );
        // Un moyen sans compte enregistré n'affiche jamais le numéro d'un autre moyen.
        const list = matched;
        if (list.length === 0) {
          // Moyen sans compte enregistré : le restaurateur sait où écrire pour recevoir le moyen de payer.
          const label = methodCode === 'bank_transfer'
            ? 'virement ou chèque'
            : /card/.test(String(methodCode || ''))
              ? 'carte bancaire'
              : String(countryMethods.find((m) => m.method_code === methodCode)?.method_label || 'ce moyen');
          return `<span>Pour payer par ${esc(label)}, écrivez à MyRestoGest sur WhatsApp au <strong class="mono">${esc(MYRESTOGEST_WHATSAPP)}</strong> : nous vous envoyons le moyen de payer.</span>`;
        }
        return list
          .map(
            (ra) =>
              `<div><strong>${esc(plainPayText(ra.account_label))}</strong> : <span class="mono">${esc(ra.merchant_number_or_iban)}</span><div class="muted-text" style="margin-top:2px;">${esc(plainPayText(ra.instructions))}</div></div>`
          )
          .join('<hr style="border:none;border-top:1px solid rgba(255,255,255,0.1);margin:6px 0;"/>');
      };

      openModal(
        `S’abonner : ${plan.name}`,
        `<form id="form-saas-wizard" class="form-stack">
          <div class="summary-lines" id="wiz-summary-box">
            <div class="summary-line"><span>Pays</span><strong>${esc(selectedCountry.name)} (${esc(currencyLabel(effectiveCurrency))})</strong></div>
            <div class="summary-line"><span>Formule</span><strong>${esc(plan.name)}</strong></div>
            <div class="summary-line"><span>Durée</span><strong>${esc({ monthly: '1 mois', quarterly: '3 mois', semiannual: '6 mois', yearly: '12 mois (2 mois offerts)' }[cycle] || '1 mois')}</strong></div>
            <div class="summary-line"><span>Prix</span><span class="mono">${esc(fmtMoney(basePrice, effectiveCurrency))}</span></div>
            ${setupFee > 0 ? `<div class="summary-line"><span>Mise en route (une seule fois)</span><span class="mono">${esc(fmtMoney(setupFee, effectiveCurrency))}</span></div>` : ''}
            <div class="summary-line" id="wiz-promo-discount-row" style="display:none;color:#10b981;"><span>Réduction (<span id="wiz-promo-code-badge"></span>)</span><span class="mono" id="wiz-promo-discount-val">-0</span></div>
            <div class="summary-line summary-total"><span>Total à payer</span><span class="mono" id="wiz-total-val">${esc(fmtMoney(total, effectiveCurrency))}</span></div>
          </div>

          <div class="field">
            <label for="wiz-pay-method">Comment payez-vous ?</label>
            <select id="wiz-pay-method" data-field="paymentMethod">${methodOptionsHtml}</select>
          </div>

          <div id="wiz-reception-box" style="padding:10px;border-radius:8px;background:rgba(249,115,22,0.1);border:1px solid rgba(249,115,22,0.35);font-size:12px;"></div>

          <div class="field">
            <label for="wiz-payer-phone">Votre numéro de téléphone</label>
            <input id="wiz-payer-phone" data-field="payerPhone" type="tel" inputmode="tel" required placeholder="${esc(phoneExample({ country_code: selectedCountry.code }))}" />
          </div>

          <div class="field" id="wiz-manual-ref-wrap">
            <label for="wiz-manual-ref">Numéro de la transaction (dans le SMS reçu après le paiement)</label>
            <input id="wiz-manual-ref" data-field="manualReference" placeholder="Copiez le numéro du SMS" />
          </div>

          <div class="field">
            <label for="wiz-promo">Code de réduction (facultatif)</label>
            <div style="display:flex;gap:8px;align-items:center;">
              <input id="wiz-promo" data-field="promoCode" placeholder="Ex : BIENVENUE10" style="flex:1;" />
              <button id="btn-wiz-apply-promo" type="button" class="btn btn-outline btn-sm">Appliquer</button>
            </div>
            <div id="wiz-promo-feedback" style="font-size:11px;margin-top:4px;min-height:14px;"></div>
          </div>

          <p class="muted-text" style="font-size:11px;">
            Après l’envoi, MyRestoGest vérifie votre paiement et active votre abonnement.
          </p>

          <button type="submit" class="btn btn-success btn-full">Envoyer mon paiement</button>
        </form>`
      );

      const methodSel = document.getElementById('wiz-pay-method');
      const manualWrap = document.getElementById('wiz-manual-ref-wrap');
      const receptionBox = document.getElementById('wiz-reception-box');
      const syncManualVisibility = () => {
        const opt = methodSel?.options[methodSel.selectedIndex];
        const isManual = opt?.dataset?.manual === '1' || ['bank_transfer', 'manual', 'wave', 'orange_money', 'card_visa_uba'].includes(methodSel?.value);
        if (manualWrap) manualWrap.style.display = isManual ? 'block' : 'none';
        if (receptionBox) {
          receptionBox.innerHTML = renderReceptionHtml(methodSel?.value || '', opt?.dataset?.provider || '');
        }
      };
      methodSel?.addEventListener('change', syncManualVisibility);
      syncManualVisibility();

      const promoInput = document.getElementById('wiz-promo');
      const applyPromoBtn = document.getElementById('btn-wiz-apply-promo');
      const promoFeedback = document.getElementById('wiz-promo-feedback');
      const discountRow = document.getElementById('wiz-promo-discount-row');
      const discountBadge = document.getElementById('wiz-promo-code-badge');
      const discountValEl = document.getElementById('wiz-promo-discount-val');
      const totalValEl = document.getElementById('wiz-total-val');

      const resetPromoUi = () => {
        validatedPromo = null;
        if (discountRow) discountRow.style.display = 'none';
        if (totalValEl) totalValEl.textContent = fmtMoney(total, effectiveCurrency);
      };

      promoInput?.addEventListener('input', () => {
        if (validatedPromo && promoInput.value.trim().toUpperCase() !== validatedPromo.promoCode) {
          resetPromoUi();
          if (promoFeedback) {
            promoFeedback.style.color = '#94a3b8';
            promoFeedback.textContent = 'Cliquez sur « Appliquer » pour calculer la réduction.';
          }
        } else if (!promoInput.value.trim()) {
          resetPromoUi();
          if (promoFeedback) promoFeedback.textContent = '';
        }
      });

      applyPromoBtn?.addEventListener('click', async () => {
        const rawCode = promoInput?.value?.trim() || '';
        if (!rawCode) {
          resetPromoUi();
          if (promoFeedback) {
            promoFeedback.style.color = '#f59e0b';
            promoFeedback.textContent = 'Écrivez d’abord le code de réduction.';
          }
          return;
        }
        applyPromoBtn.disabled = true;
        applyPromoBtn.textContent = 'Vérification...';
        try {
          const res = await apiFetch('/api/subscriptions/validate-promo', {
            method: 'POST',
            body: {
              planCode: plan.code,
              billingPeriod: cycle,
              countryCode: selectedCountry.code,
              promoCode: rawCode,
            },
          });
          const pData = res.data;
          validatedPromo = pData;
          if (discountRow) discountRow.style.display = 'flex';
          if (discountBadge) discountBadge.textContent = `${pData.promoCode} (-${pData.discountPercent}%)`;
          if (discountValEl) discountValEl.textContent = `-${fmtMoney(pData.discountAmount, pData.currency || effectiveCurrency)}`;
          if (totalValEl) totalValEl.textContent = fmtMoney(pData.totalAfterDiscount, pData.currency || effectiveCurrency);
          if (promoFeedback) {
            promoFeedback.style.color = '#10b981';
            promoFeedback.textContent = `Code ${pData.promoCode} : -${fmtMoney(pData.discountAmount, pData.currency || effectiveCurrency)}. Nouveau total : ${fmtMoney(pData.totalAfterDiscount, pData.currency || effectiveCurrency)}.`;
          }
        } catch (err) {
          resetPromoUi();
          if (promoFeedback) {
            promoFeedback.style.color = '#ef4444';
            promoFeedback.textContent = err.message || 'Ce code de réduction ne marche pas.';
          }
        } finally {
          applyPromoBtn.disabled = false;
          applyPromoBtn.textContent = 'Appliquer';
        }
      });

      document.getElementById('form-saas-wizard')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const opt = methodSel?.options[methodSel.selectedIndex];
          const paymentMethod = methodSel.value;
          const providerCode = opt?.dataset?.provider || null;
          const isManual = opt?.dataset?.manual === '1' || ['bank_transfer', 'manual', 'wave', 'orange_money', 'card_visa_uba'].includes(paymentMethod);
          const typedPromo = promoInput?.value.trim() || '';

          const res = await apiFetch('/api/subscriptions/transactions', {
            method: 'POST',
            body: {
              countryCode: selectedCountry.code,
              planCode: plan.code,
              billingPeriod: cycle,
              paymentMethod,
              providerCode,
              paymentMode: isManual ? 'manual_proof' : 'pending_webhook',
              payerPhone: document.getElementById('wiz-payer-phone').value.trim(),
              manualReference: document.getElementById('wiz-manual-ref')?.value.trim() || null,
              promoCode: validatedPromo ? validatedPromo.promoCode : (typedPromo || null),
            },
          });
          closeModal();
          if (res.data.mode === 'confirmed') {
            showToast(`Abonnement ${plan.name} activé. Votre facture est prête.`, 'success');
          } else {
            showToast('Paiement envoyé. MyRestoGest le vérifie et active votre abonnement.', 'info');
          }
          await refreshAllData();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  });
}

// -------------------------------------------------------------
// EXTENSION 2 + ADDENDUM AFRIQUE : ESPACE SUPER-ADMIN « FINANCES RESTOGEST »
// -------------------------------------------------------------
export function renderSaasFinancesAdminModule(state, { cur, statusBadge }) {
  const overview = state.saasAdminOverview;
  const subtab = state.subtabs.saasAdmin || 'transactions';

  if (!overview) {
    return `<div class="card"><p class="muted-text">Chargement des données financières MyRestoGest...</p></div>`;
  }

  const k = overview.kpis || {};
  const mc = overview.multiCurrency || {};
  const totalsByCurrency = mc.totalsByCurrency || [];
  const reportingEst = mc.reportingEstimate || {};
  const revenueByCountry = mc.revenueByCountry || [];
  const transactions = overview.transactions || [];
  const subscriptions = overview.subscriptions || [];
  const payouts = overview.payouts || [];
  const countries = overview.countries || [];
  const providers = overview.providers || [];
  const receptionAccounts = overview.receptionAccounts || [];
  const countryPlanPrices = overview.countryPlanPrices || [];
  const exchangeRates = overview.exchangeRates || [];
  const filters = state.saasAdminFilters || { period: 'all', countryCode: '', currency: '', provider: '', reportingCurrency: 'XOF' };

  return `
    <div class="card" style="margin-bottom:16px;border-left:4px solid var(--primary);">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div>
          <h3 style="margin:0;">🏦 Finances MyRestoGest — Pilotage Multi-Devises &amp; Marché Africain</h3>
          <p class="muted-text" style="margin:4px 0 0;font-size:12px;">
            Séparation comptable stricte : chaque devise est suivie séparément (aucune addition brute FCFA + GNF + NGN).
          </p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <select id="sa-flt-period" class="input-inline" style="max-width:130px;">
            <option value="all" ${filters.period === 'all' ? 'selected' : ''}>Toute période</option>
            <option value="today" ${filters.period === 'today' ? 'selected' : ''}>Aujourd'hui</option>
            <option value="week" ${filters.period === 'week' ? 'selected' : ''}>7 jours</option>
            <option value="month" ${filters.period === 'month' ? 'selected' : ''}>Ce mois</option>
            <option value="year" ${filters.period === 'year' ? 'selected' : ''}>Cette année</option>
          </select>
          <select id="sa-flt-country" class="input-inline" style="max-width:140px;">
            <option value="">Tous les pays</option>
            ${countries.map((c) => `<option value="${esc(c.code)}" ${filters.countryCode === c.code ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>
          <button type="button" id="btn-export-saas-csv" class="btn btn-outline btn-sm">📥 Exporter CSV</button>
        </div>
      </div>
    </div>

    <div class="kpi-grid">
      <div class="card kpi-card">
        <div class="kpi-label">Estimation Consolidée (${esc(currencyLabel(reportingEst.reportingCurrency || 'XOF'))})</div>
        <div class="kpi-value" style="color:var(--success)">${esc(fmtMoney(reportingEst.consolidatedGross || 0, reportingEst.reportingCurrency || 'XOF'))}</div>
        <div class="kpi-foot">⚠️ Conversion indicative de reporting • Net : ${esc(fmtMoney(reportingEst.consolidatedNetExpected || 0, reportingEst.reportingCurrency || 'XOF'))}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Abonnements Actifs / Essai</div>
        <div class="kpi-value">${k.activeSubscriptionsCount || 0} <span style="font-size:13px;">actifs</span></div>
        <div class="kpi-foot">Essai: ${k.trialSubscriptionsCount || 0} • En attente: ${k.pendingPaymentCount || 0} • Expirés: ${k.expiredOrSuspendedCount || 0}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Transactions Confirmées / Attente</div>
        <div class="kpi-value">${k.confirmedCount || 0} <span style="font-size:13px;">OK</span> / ${k.pendingCount || 0} <span style="font-size:13px;">att.</span></div>
        <div class="kpi-foot">Échouées : ${k.failedCount || 0} • MRR réf. : ${esc(fmtMoney(k.mrr || 0, 'XOF'))}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Revenus par Devise (Séparés)</div>
        <div style="font-size:12px;margin-top:6px;">
          ${totalsByCurrency.length === 0
      ? '<span class="muted-text">Aucune transaction</span>'
      : totalsByCurrency
        .map(
          (t) =>
            `<div><strong>${esc(currencyLabel(t.currency))}</strong> : ${esc(fmtMoney(t.grossConfirmed, t.currency))} <span class="muted-text">(Net ${esc(fmtMoney(t.netExpected, t.currency))})</span></div>`
        )
        .join('')
    }
        </div>
      </div>
    </div>

    <div class="subtabs">
      <button type="button" class="subtab ${subtab === 'transactions' ? 'active' : ''}" data-sa-subtab="transactions">
        💳 Paiements &amp; Approbations (${transactions.length})
      </button>
      <button type="button" class="subtab ${subtab === 'subscriptions' ? 'active' : ''}" data-sa-subtab="subscriptions">
        🏢 Abonnements (${subscriptions.length})
      </button>
      <button type="button" class="subtab ${subtab === 'countries' ? 'active' : ''}" data-sa-subtab="countries">
        🌍 Pays, Tarifs &amp; Taux
      </button>
      <button type="button" class="subtab ${subtab === 'reception' ? 'active' : ''}" data-sa-subtab="reception">
        🏦 Moyens de réception &amp; Prestataires
      </button>
      <button type="button" class="subtab ${subtab === 'payouts' ? 'active' : ''}" data-sa-subtab="payouts">
        💸 Reversements (${payouts.length})
      </button>
    </div>

    ${subtab === 'transactions'
      ? `
          <div class="card" style="margin-bottom:16px;">
            <div class="section-head"><h3>Revenus par Pays &amp; Devise</h3></div>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead><tr><th>Pays</th><th>Devise</th><th>Confirmés</th><th>Brut</th><th>Net attendu</th></tr></thead>
                <tbody>
                  ${revenueByCountry.length === 0
        ? '<tr><td colspan="5" class="muted-text">Aucune donnée sur cette période.</td></tr>'
        : revenueByCountry
          .map(
            (rc) => `<tr>
                              <td><strong>${esc(rc.country_name)} (${esc(rc.country_code)})</strong></td>
                              <td>${esc(currencyLabel(rc.currency))}</td>
                              <td class="mono">${rc.confirmed_count}</td>
                              <td class="mono">${esc(fmtMoney(rc.gross_confirmed, rc.currency))}</td>
                              <td class="mono">${esc(fmtMoney(rc.net_expected, rc.currency))}</td>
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
              <h3>Journal des Transactions d'Abonnement SaaS</h3>
            </div>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead>
                  <tr>
                    <th>Réf.</th>
                    <th>Client / Pays</th>
                    <th>Plan</th>
                    <th>Brut / Net</th>
                    <th>Méthode / Réf.</th>
                    <th>Statut</th>
                    <th>Actions Super-Admin</th>
                  </tr>
                </thead>
                <tbody>
                  ${transactions.length === 0
        ? '<tr><td colspan="7" class="muted-text">Aucune transaction enregistrée.</td></tr>'
        : transactions
          .map(
            (tx) => `<tr>
                              <td class="mono"><strong>${esc(tx.transaction_ref)}</strong><div class="muted-text" style="font-size:10px;">${esc(fmtDate(tx.created_at))}</div></td>
                              <td><strong>${esc(tx.company_name)}</strong><div class="muted-text" style="font-size:11px;">${esc(tx.country_code || 'SN')} • ${esc(tx.payer_phone || '')}</div></td>
                              <td>${esc(tx.plan_code)} (${esc(valueLabel(tx.billing_period))})</td>
                              <td class="mono">
                                <strong>${esc(fmtMoney(tx.gross_amount, tx.currency))}</strong>
                                <div class="muted-text" style="font-size:10px;">Net: ${esc(fmtMoney(tx.net_expected_amount, tx.currency))}</div>
                              </td>
                              <td>${esc(tx.payment_method)} (${esc(tx.payment_provider)}) ${tx.manual_reference ? `<div class="mono" style="font-size:10px;color:#fdba74;">Réf: ${esc(tx.manual_reference)}</div>` : ''}</td>
                              <td><span class="status-pill ${tx.status === 'confirmed' ? 'status-open' : tx.status === 'pending' ? 'status-pending' : 'status-closed'}">${esc(tx.status)}</span></td>
                              <td>
                                ${tx.status === 'pending'
                ? `<div style="display:flex;gap:6px;">
                                        <button type="button" class="btn btn-success btn-sm" data-sa-confirm-tx="${esc(tx.id)}">✓ Valider</button>
                                        <button type="button" class="btn btn-danger btn-sm" data-sa-reject-tx="${esc(tx.id)}">✕ Rejeter</button>
                                      </div>`
                : tx.status === 'confirmed'
                  ? `<button type="button" class="btn btn-outline btn-sm" data-sa-refund-tx="${esc(tx.id)}">↩️ Rembourser</button>`
                  : '<span class="muted-text">—</span>'
              }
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

    ${subtab === 'subscriptions'
      ? `
          <div class="card">
            <div class="section-head"><h3>Parc des Établissements Abonnés</h3></div>
            <div class="table-wrap">
              <table class="responsive-table">
                <thead>
                  <tr>
                    <th>Établissement</th>
                    <th>Pays / Devise</th>
                    <th>Formule</th>
                    <th>Statut</th>
                    <th>Fin de période</th>
                    <th>Action (Auditée)</th>
                  </tr>
                </thead>
                <tbody>
                  ${subscriptions
        .map(
          (s) => `<tr>
                        <td><strong>${esc(s.company_name)}</strong></td>
                        <td>${esc(s.country_code || 'SN')} (${esc(currencyLabel(s.company_currency || 'XOF'))})</td>
                        <td>${esc(s.plan_name || s.plan_code)} (${esc(s.billing_period)})</td>
                        <td>${statusBadge(s.status)}</td>
                        <td>${esc(fmtDate(s.current_period_end))}</td>
                        <td>
                          <button type="button" class="btn btn-outline btn-sm" data-sa-override-sub="${esc(s.id)}" data-comp-name="${esc(s.company_name)}" data-curr-status="${esc(s.status)}">
                            ⚙️ Gérer / Prolonger
                          </button>
                        </td>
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

    ${subtab === 'countries'
      ? `
          <div class="two-col">
            <div class="card">
              <div class="section-head"><h3>Définir un Tarif Officiel Local par Pays</h3></div>
              <form id="form-sa-country-price" class="form-stack">
                <div class="field-row">
                  <div class="field">
                    <label>Pays</label>
                    <select id="cp-country" data-field="countryCode">
                      ${countries.map((c) => `<option value="${esc(c.code)}" data-cur="${esc(c.currency_code)}">${esc(c.name)} (${esc(currencyLabel(c.currency_code))})</option>`).join('')}
                    </select>
                  </div>
                  <div class="field">
                    <label>Devise</label>
                    <select id="cp-currency" data-field="currencyCode" required><option value="XOF">FCFA</option><option value="GNF">GNF</option></select>
                  </div>
                </div>
                <div class="field-row">
                  <div class="field">
                    <label>Plan</label>
                    <select id="cp-plan" data-field="planCode">
                      <option value="ESSENTIEL">ESSENTIEL</option>
                      <option value="PRO">PRO</option>
                      <option value="ENTREPRISE">ENTREPRISE</option>
                    </select>
                  </div>
                  <div class="field">
                    <label>Périodicité</label>
                    <select id="cp-period" data-field="billingPeriod">
                      <option value="monthly">Mensuel</option>
                      <option value="quarterly">Trimestriel</option>
                      <option value="semiannual">Semestriel</option>
                      <option value="yearly">Annuel</option>
                    </select>
                  </div>
                </div>
                <div class="field-row">
                  <div class="field">
                    <label>Prix local officiel</label>
                    <input id="cp-price" data-field="localPrice" type="number" min="0" required placeholder="29000" />
                  </div>
                  <div class="field">
                    <label>Frais d'installation</label>
                    <input id="cp-setup" data-field="setupFee" type="number" min="0" value="0" />
                  </div>
                </div>
                <button type="submit" class="btn btn-primary">Enregistrer ce tarif local</button>
              </form>

              <div style="margin-top:16px;">
                <h4>Tarifs locaux actifs (${countryPlanPrices.length})</h4>
                <div class="table-wrap" style="max-height:260px;overflow:auto;">
                  <table class="responsive-table">
                    <thead><tr><th>Pays</th><th>Plan</th><th>Période</th><th>Prix Local</th></tr></thead>
                    <tbody>
                      ${countryPlanPrices
        .map(
          (cp) => `<tr>
                            <td>${esc(cp.country_code)}</td>
                            <td>${esc(cp.plan_code)}</td>
                            <td>${esc(cp.billing_period)}</td>
                            <td class="mono">${esc(fmtMoney(cp.local_price, cp.currency_code))}</td>
                          </tr>`
        )
        .join('')}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <div class="card">
              <div class="section-head"><h3>Taux de Change Indicatifs (Base FCFA)</h3></div>
              <form id="form-sa-exchange-rate" class="form-stack">
                <div class="field-row">
                  <div class="field">
                    <label>Devise cible (ISO 4217)</label>
                    <input id="er-target" data-field="targetCurrency" required placeholder="GNF, NGN, GHS, KES..." />
                  </div>
                  <div class="field">
                    <label>Taux (1 FCFA = ?)</label>
                    <input id="er-rate" data-field="rate" type="number" step="0.000001" min="0.000001" required placeholder="15" />
                  </div>
                </div>
                <div class="field">
                  <label>Source du taux</label>
                  <input id="er-source" data-field="source" required value="BCEAO / Mise à jour Super-Admin" />
                </div>
                <button type="submit" class="btn btn-primary">Mettre à jour le taux &amp; journaliser</button>
              </form>

              <div style="margin-top:16px;">
                <h4>Taux configurés (${exchangeRates.length})</h4>
                <div class="table-wrap">
                  <table class="responsive-table">
                    <thead><tr><th>Paire</th><th>Taux</th><th>Source</th><th>Mise à jour</th></tr></thead>
                    <tbody>
                      ${exchangeRates
        .map(
          (er) => `<tr>
                            <td class="mono"><strong>${esc(currencyLabel(er.base_currency))} → ${esc(currencyLabel(er.target_currency))}</strong></td>
                            <td class="mono">${esc(er.rate)}</td>
                            <td>${esc(er.source)}</td>
                            <td>${esc(fmtDate(er.updated_at))}</td>
                          </tr>`
        )
        .join('')}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        `
      : ''
    }

    ${subtab === 'reception'
      ? `
          <div class="two-col">
            <div class="card">
              <div class="section-head"><h3>📱 Moyens de réception MyRestoGest</h3></div>
              <div class="table-wrap" style="margin-bottom:16px;">
                <table class="responsive-table">
                  <thead><tr><th>Pays</th><th>Compte</th><th>Numéro / IBAN</th><th>Statut</th></tr></thead>
                  <tbody>
                    ${receptionAccounts
        .map(
          (ra) => `<tr>
                          <td><strong>${esc(ra.country_code)}</strong> (${esc(currencyLabel(ra.currency_code))})</td>
                          <td>${esc(ra.account_label)}</td>
                          <td class="mono"><strong>${esc(ra.merchant_number_or_iban)}</strong></td>
                          <td><span class="status-pill status-pending">${esc(ra.verification_status)}</span></td>
                        </tr>`
        )
        .join('')}
                  </tbody>
                </table>
              </div>

              <form id="form-sa-reception-account" class="form-stack">
                <div class="field-row">
                  <div class="field">
                    <label>Pays</label>
                    <select id="ra-country" data-field="countryCode">
                      ${countries.map((c) => `<option value="${esc(c.code)}" data-cur="${esc(c.currency_code)}">${esc(c.name)}</option>`).join('')}
                    </select>
                  </div>
                  <div class="field">
                    <label>Devise</label>
                    <select id="ra-currency" data-field="currencyCode" required><option value="XOF">FCFA</option><option value="GNF">GNF</option></select>
                  </div>
                </div>
                <div class="field-row">
                  <div class="field">
                    <label>Prestataire / Méthode</label>
                    <input id="ra-provider" data-field="providerCode methodCode" required placeholder="wave, orange_money, bank_transfer" />
                  </div>
                  <div class="field">
                    <label>Numéro Marchand ou IBAN</label>
                    <input id="ra-number" data-field="merchantNumberOrIban" required placeholder="+221788979342" />
                  </div>
                </div>
                <div class="field">
                  <label>Libellé du compte</label>
                  <input id="ra-label" data-field="accountLabel" required placeholder="Compte Marchand MyRestoGest" />
                </div>
                <button type="submit" class="btn btn-primary">Ajouter / Mettre à jour ce compte de réception</button>
              </form>
            </div>

            <div class="card">
              <div class="section-head"><h3>🔌 Adaptateurs &amp; Prestataires de Paiement</h3></div>
              <div class="table-wrap">
                <table class="responsive-table">
                  <thead><tr><th>Prestataire</th><th>Mode / Clés Env</th><th>Statut</th><th>Action</th></tr></thead>
                  <tbody>
                    ${providers
        .map(
          (p) => `<tr>
                          <td><strong>${esc(p.name)}</strong><div class="muted-text" style="font-size:11px;">${esc(p.settlement_delay_label)}</div></td>
                          <td>${esc(p.mode)} • ${p.isEnvConfigured ? '<span style="color:#10b981;">Clés OK</span>' : '<span style="color:#f59e0b;">Clés manquantes</span>'}</td>
                          <td><span class="status-pill ${p.is_active ? 'status-open' : 'status-closed'}">${p.is_active ? 'Actif' : 'Inactif'}</span></td>
                          <td>
                            <button type="button" class="btn btn-outline btn-sm" data-sa-toggle-provider="${esc(p.code)}" data-curr-active="${p.is_active ? '1' : '0'}">
                              ${p.is_active ? 'Désactiver' : 'Activer'}
                            </button>
                          </td>
                        </tr>`
        )
        .join('')}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        `
      : ''
    }

    ${subtab === 'payouts'
      ? `
          <div class="card">
            <div class="section-head"><h3>Enregistrer un Reversement Reçu (Payout)</h3></div>
            <form id="form-sa-create-payout" class="form-stack">
              <div class="field-row">
                <div class="field">
                  <label>Prestataire source</label>
                  <input id="po-provider" data-field="paymentProvider" required value="PayDunya / Wave Business" />
                </div>
                <div class="field">
                  <label>Compte récepteur MyRestoGest</label>
                  <input id="po-dest" data-field="destinationAccount" required value="UBA / Wave +221788979342" />
                </div>
                <div class="field">
                  <label>Devise</label>
                  <select id="po-currency" data-field="currency" required><option value="XOF">FCFA</option><option value="GNF">GNF</option></select>
                </div>
              </div>
              <div class="field-row">
                <div class="field">
                  <label>Montant brut collecté</label>
                  <input id="po-gross" data-field="grossCollectedAmount" type="number" min="1" required placeholder="100000" />
                </div>
                <div class="field">
                  <label>Frais retenus</label>
                  <input id="po-fees" data-field="providerFeesAmount" type="number" min="0" value="0" />
                </div>
              </div>
              <div class="field">
                <label>Notes / Référence bordereau bancaire</label>
                <input id="po-notes" data-field="notes" placeholder="Ex: Virement hebdomadaire PayDunya #882" />
              </div>
              <button type="submit" class="btn btn-primary">Enregistrer le reversement effectif</button>
            </form>

            <div style="margin-top:16px;">
              <h4>Historique des reversements (${payouts.length})</h4>
              <div class="table-wrap">
                <table class="responsive-table">
                  <thead><tr><th>Réf.</th><th>Source → Compte</th><th>Net Reçu</th><th>Statut</th></tr></thead>
                  <tbody>
                    ${payouts.length === 0
        ? '<tr><td colspan="4" class="muted-text">Aucun reversement enregistré.</td></tr>'
        : payouts
          .map(
            (p) => `<tr>
                                <td class="mono">${esc(p.payout_ref)}</td>
                                <td>${esc(p.payment_provider)} → ${esc(p.destination_account)}</td>
                                <td class="mono"><strong>${esc(fmtMoney(p.net_settled_amount, p.currency))}</strong></td>
                                <td><span class="status-pill status-open">${esc(p.status)}</span></td>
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
      : ''
    }
  `;
}

export function bindSaasFinancesAdminModule(state, { openModal, closeModal, refreshAllData, renderRoute }) {
  document.querySelectorAll('[data-sa-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.subtabs.saasAdmin = btn.dataset.saSubtab;
      renderRoute();
    });
  });

  document.getElementById('sa-flt-period')?.addEventListener('change', async (e) => {
    state.saasAdminFilters = { ...(state.saasAdminFilters || {}), period: e.target.value };
    await refreshAllData();
  });

  document.getElementById('sa-flt-country')?.addEventListener('change', async (e) => {
    state.saasAdminFilters = { ...(state.saasAdminFilters || {}), countryCode: e.target.value };
    await refreshAllData();
  });

  document.getElementById('btn-export-saas-csv')?.addEventListener('click', () => {
    const txs = state.saasAdminOverview?.transactions || [];
    if (txs.length === 0) {
      showToast('Aucune transaction à exporter', 'warning');
      return;
    }
    const headers = ['Reference', 'Date', 'Pays', 'Etablissement', 'Plan', 'Periode', 'Devise', 'Montant_Brut', 'Frais', 'Montant_Net', 'Methode', 'Prestataire', 'Statut'];
    const rows = txs.map((t) => [
      t.transaction_ref,
      t.created_at,
      t.country_code || 'SN',
      `"${String(t.company_name || '').replace(/"/g, '""')}"`,
      t.plan_code,
      t.billing_period,
      t.currency,
      t.gross_amount,
      t.provider_fee_amount,
      t.net_expected_amount,
      t.payment_method,
      t.payment_provider,
      t.status,
    ]);
    const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `finances-restogest-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  });

  document.querySelectorAll('[data-sa-confirm-tx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/subscriptions/admin/transactions/${btn.dataset.saConfirmTx}/confirm`, {
          method: 'POST',
          body: { note: 'Confirmé après contrôle réel depuis Finances MyRestoGest' },
        });
        showToast('Paiement confirmé, abonnement activé et facture émise !', 'success');
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-sa-reject-tx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/subscriptions/admin/transactions/${btn.dataset.saRejectTx}/reject`, {
          method: 'POST',
          body: { reason: 'Référence bancaire / Mobile Money non reçue' },
        });
        showToast('Transaction marquée comme échouée', 'info');
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-sa-refund-tx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/subscriptions/admin/transactions/${btn.dataset.saRefundTx}/refund`, {
          method: 'POST',
          body: { reason: 'Remboursement validé par le Super-Administrateur' },
        });
        showToast('Transaction marquée comme remboursée et journalisée', 'info');
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-sa-override-sub]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const subId = btn.dataset.saOverrideSub;
      const compName = btn.dataset.compName;
      const currStatus = btn.dataset.currStatus;

      openModal(
        `Gestion Administrative • ${compName}`,
        `<form id="form-sa-override-sub" class="form-stack">
          <div class="field">
            <label>Statut de l'abonnement</label>
            <select id="sao-status" data-field="status">
              ${['trial', 'active', 'pending_payment', 'past_due', 'suspended', 'cancelled', 'expired']
          .map((st) => `<option value="${st}" ${currStatus === st ? 'selected' : ''}>${st}</option>`)
          .join('')}
            </select>
          </div>
          <div class="field">
            <label>Prolongation exceptionnelle (en jours, optionnel)</label>
            <input id="sao-days" data-field="extendDays" type="number" min="0" max="365" value="0" />
          </div>
          <div class="field">
            <label>Motif obligatoire (Journalisé dans l'audit de sécurité)</label>
            <input id="sao-reason" data-field="reason" required minlength="4" placeholder="Ex: Geste commercial / Validation contrat annuel..." />
          </div>
          <button type="submit" class="btn btn-primary btn-full">Appliquer et journaliser</button>
        </form>`
      );

      document.getElementById('form-sa-override-sub')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const days = parseInt(document.getElementById('sao-days').value || '0', 10);
          await apiFetch(`/api/subscriptions/admin/subscriptions/${subId}/status`, {
            method: 'POST',
            body: {
              status: document.getElementById('sao-status').value,
              extendDays: days > 0 ? days : undefined,
              reason: document.getElementById('sao-reason').value.trim(),
            },
          });
          closeModal();
          showToast('Abonnement mis à jour et action auditée', 'success');
          await refreshAllData();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  });

  document.getElementById('cp-country')?.addEventListener('change', (e) => {
    const opt = e.target.options[e.target.selectedIndex];
    const curInp = document.getElementById('cp-currency');
    if (curInp && opt?.dataset?.cur) curInp.value = opt.dataset.cur;
  });

  document.getElementById('form-sa-country-price')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/subscriptions/admin/country-prices', {
        method: 'PUT',
        body: {
          countryCode: document.getElementById('cp-country').value,
          planCode: document.getElementById('cp-plan').value,
          billingPeriod: document.getElementById('cp-period').value,
          localPrice: parseFloat(document.getElementById('cp-price').value || '0'),
          setupFee: parseFloat(document.getElementById('cp-setup').value || '0'),
          currencyCode: document.getElementById('cp-currency').value.trim().toUpperCase(),
        },
      });
      showToast('Tarif local officiel enregistré !', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('form-sa-exchange-rate')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/subscriptions/admin/exchange-rates', {
        method: 'PUT',
        body: {
          baseCurrency: 'XOF',
          targetCurrency: document.getElementById('er-target').value.trim().toUpperCase(),
          rate: parseFloat(document.getElementById('er-rate').value || '1'),
          source: document.getElementById('er-source').value.trim(),
        },
      });
      showToast('Taux de change mis à jour et historisé !', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('ra-country')?.addEventListener('change', (e) => {
    const opt = e.target.options[e.target.selectedIndex];
    const curInp = document.getElementById('ra-currency');
    if (curInp && opt?.dataset?.cur) curInp.value = opt.dataset.cur;
  });

  document.getElementById('form-sa-reception-account')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const provider = document.getElementById('ra-provider').value.trim().toLowerCase();
      await apiFetch('/api/subscriptions/admin/reception-accounts', {
        method: 'POST',
        body: {
          countryCode: document.getElementById('ra-country').value,
          providerCode: provider,
          methodCode: provider,
          accountLabel: document.getElementById('ra-label').value.trim(),
          merchantNumberOrIban: document.getElementById('ra-number').value.trim(),
          currencyCode: document.getElementById('ra-currency').value.trim().toUpperCase(),
        },
      });
      showToast('Compte de réception enregistré !', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.querySelectorAll('[data-sa-toggle-provider]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const isActive = btn.dataset.currActive === '1';
        await apiFetch(`/api/subscriptions/admin/providers/${btn.dataset.saToggleProvider}`, {
          method: 'PUT',
          body: { isActive: !isActive },
        });
        showToast(`Prestataire ${!isActive ? 'activé' : 'désactivé'}`, 'success');
        await refreshAllData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.getElementById('form-sa-create-payout')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/subscriptions/admin/payouts', {
        method: 'POST',
        body: {
          paymentProvider: document.getElementById('po-provider').value.trim(),
          destinationAccount: document.getElementById('po-dest').value.trim(),
          currency: document.getElementById('po-currency')?.value.trim().toUpperCase() || 'XOF',
          grossCollectedAmount: parseFloat(document.getElementById('po-gross').value || '0'),
          providerFeesAmount: parseFloat(document.getElementById('po-fees').value || '0'),
          notes: document.getElementById('po-notes').value.trim() || null,
        },
      });
      showToast('Reversement (payout) enregistré !', 'success');
      await refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

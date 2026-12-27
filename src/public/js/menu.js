(function () {
  const pathParts = window.location.pathname.split('/').filter(Boolean);
  const qrToken = pathParts[pathParts.length - 1] || '';

  const state = {
    qrToken,
    establishment: null,
    table: null,
    categories: [],
    products: [],
    selectedCategoryId: 'ALL',
    searchQuery: '',
    cart: [],
    activeProductForOptions: null,
    activeOptionQuantity: 1,
    activeTrackingToken: null,
    trackerIntervalId: null,
    pendingIdempotencyKey: null,
    isSubmittingOrder: false,
    orderRetryTimer: null,
    orderRetryCount: 0,
  };

  // Connexion perdue (Internet, serveur ou base) : même message que dans l'application, nouvel essai tout seul.
  const CONNECTION_LOST_MESSAGE = 'Connexion perdue, nouvel essai en cours…';
  const RETRY_EVERY_MS = 4000;
  const MAX_ORDER_RETRIES = 45; // environ 3 minutes
  const isConnectionLossStatus = (status) => status === 502 || status === 503 || status === 504;

  // Panier et clé anti-doublon gardés sur le téléphone : un rechargement pendant une coupure ne perd rien,
  // et la commande renvoyée avec la même clé n'est jamais enregistrée deux fois.
  const cartStoreKey = () => `rg_qr_cart_${state.qrToken}`;
  function saveCartCopy() {
    try {
      if (state.cart.length > 0) {
        sessionStorage.setItem(cartStoreKey(), JSON.stringify({ cart: state.cart, key: state.pendingIdempotencyKey }));
      } else {
        sessionStorage.removeItem(cartStoreKey());
      }
    } catch {
      // stockage interdit : le panier reste en mémoire
    }
  }
  function restoreCartCopy() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(cartStoreKey()) || 'null');
      if (!saved || !Array.isArray(saved.cart) || saved.cart.length === 0 || state.cart.length > 0) return;
      const known = new Set((state.products || []).map((p) => p.id));
      state.cart = saved.cart.filter((line) => known.has(line.productId));
      state.pendingIdempotencyKey = state.cart.length === saved.cart.length ? saved.key || null : null;
    } catch {
      // copie illisible : ignorée
    }
  }
  function stopOrderRetry() {
    if (state.orderRetryTimer) clearTimeout(state.orderRetryTimer);
    state.orderRetryTimer = null;
    state.orderRetryCount = 0;
    const btn = document.getElementById('btn-submit-qr-order');
    if (btn && !state.isSubmittingOrder) {
      btn.disabled = false;
      btn.textContent = '✅ Confirmer et envoyer en cuisine';
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatMoney(amount, currency) {
    const cur = currency || state.establishment?.currency || 'XOF';
    const num = Math.round(Number(amount || 0));
    // Même règle que l'application : « 1 500 FCFA » (Sénégal), « 60 000 GNF » (Guinée), espace
    // insécable ordinaire pour les milliers (l'espace fine du format français n'existe pas dans
    // toutes les polices).
    const formatted = num.toLocaleString('fr-FR').replace(/[\u202F\u2009]/g, '\u00A0');
    const code = String(cur).toUpperCase();
    const label = code === 'XOF' ? 'FCFA' : code;
    return `${formatted}\u00A0${label}`;
  }

  /**
   * Erreur affichée sous le champ concerné (mécanisme commun js/form-errors.js). Renvoie false si le
   * mécanisme n'est pas chargé : l'appelant retombe alors sur la notification.
   */
  function showInlineError(el, message) {
    const fe = window.RestoFormErrors;
    if (!fe || !el) return false;
    fe.setFieldError(el, message);
    fe.focusField(el);
    return true;
  }

  function showToast(message) {
    const el = document.getElementById('menu-toast');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 3600);
  }

  function getSavedTrackingToken() {
    const urlParams = new URLSearchParams(window.location.search);
    const fromQuery = urlParams.get('track');
    if (fromQuery) return fromQuery;
    try {
      return localStorage.getItem(`rg_track_${state.qrToken}`) || null;
    } catch {
      return null;
    }
  }

  function saveTrackingToken(token) {
    state.activeTrackingToken = token;
    try {
      localStorage.setItem(`rg_track_${state.qrToken}`, token);
    } catch {
      // ignore storage errors
    }
    const btn = document.getElementById('btn-open-tracker');
    if (btn && token) {
      btn.classList.remove('hidden');
    }
  }

  /**
   * QR remplacé, table ou établissement désactivé : le client voit seulement le message
   * et le nom du restaurant quand il est connu. Le reste de la page du menu est caché
   * (boutons serveur et addition, recherche, catégories, panier).
   */
  function showMenuUnavailable(msg, establishmentName) {
    document.body.classList.add('menu-unavailable');
    const name = String(establishmentName || '').trim();
    document.title = name ? `${name} — Menu indisponible` : 'Menu indisponible';
    const hero = document.querySelector('.hero-banner');
    if (hero) {
      if (name) {
        const nameEl = document.getElementById('est-name');
        if (nameEl) nameEl.textContent = name;
        const avatarEl = document.getElementById('brand-avatar');
        if (avatarEl) {
          avatarEl.textContent = name.split(/\s+/).slice(0, 2).map((w) => w[0] || '').join('').toUpperCase() || 'RG';
        }
      } else {
        hero.classList.add('hidden');
      }
    }
    const mainEl = document.getElementById('menu-main-content');
    if (mainEl) {
      mainEl.innerHTML = `
        <div data-menu-unavailable style="padding: 32px 20px; text-align: center; background: var(--bg-card); border-radius: 16px; border: 1px solid rgba(239,68,68,0.4);">
          <div style="font-size: 2.2rem; margin-bottom: 10px;">⚠️</div>
          <h2 style="font-size: 1.15rem; margin-bottom: 8px;">Accès non disponible</h2>
          <p style="color: var(--text-muted); font-size: 0.9rem;">${escapeHtml(msg)}</p>
        </div>
      `;
    }
  }

  async function loadPublicMenu() {
    const mainEl = document.getElementById('menu-main-content');
    try {
      const res = await fetch(`/api/public/qr/menu/${encodeURIComponent(state.qrToken)}`);
      if (isConnectionLossStatus(res.status)) throw new Error('connexion perdue');
      const payload = await res.json();

      if (!res.ok) {
        const msg = payload?.error?.message || 'Impossible de charger ce menu QR.';
        showMenuUnavailable(msg, payload?.error?.establishmentName || '');
        return;
      }

      const data = payload.data;
      state.establishment = data.establishment;
      state.table = data.table;
      state.categories = data.categories || [];
      state.products = data.products || [];

      renderHeader();
      renderCategories();
      renderProducts();
      restoreCartCopy();
      // Exemple de téléphone avec l'indicatif du pays du restaurant (Guinée +224, Sénégal +221)
      const phoneInput = document.getElementById('cart-customer-phone');
      if (phoneInput) {
        const est = state.establishment || {};
        const guinea = String(est.countryCode || '').toUpperCase() === 'GN' || (!est.countryCode && est.currency === 'GNF');
        phoneInput.placeholder = guinea ? 'Ex: +224 622 12 34 56' : 'Ex: +221 77 123 45 67';
      }
      updateCartUI();

      const savedTrack = getSavedTrackingToken();
      if (savedTrack) {
        saveTrackingToken(savedTrack);
      }
    } catch (err) {
      if (mainEl) {
        mainEl.innerHTML = `<p class="menu-connection-lost" role="status" aria-live="polite" style="text-align:center;color:#fde68a;padding:30px;">⏳ ${CONNECTION_LOST_MESSAGE}<br/><span style="color:var(--text-muted);font-size:0.86rem;">Le menu s’affichera tout seul dès que la connexion reviendra.</span></p>`;
      }
      setTimeout(loadPublicMenu, RETRY_EVERY_MS);
    }
  }

  function renderHeader() {
    const est = state.establishment;
    const tbl = state.table;
    if (!est || !tbl) return;

    document.title = `${est.displayName} — Menu Digital (${tbl.name})`;

    const nameEl = document.getElementById('est-name');
    if (nameEl) nameEl.textContent = est.displayName;

    const tagEl = document.getElementById('est-tagline');
    if (tagEl) tagEl.textContent = est.tagline || 'Commandez depuis votre table';

    const avatarEl = document.getElementById('brand-avatar');
    if (avatarEl) {
      if (est.logoUrl) {
        avatarEl.innerHTML = `<img src="${escapeHtml(est.logoUrl)}" alt="${escapeHtml(est.displayName)}" />`;
      } else {
        const initials = est.displayName
          .split(/\s+/)
          .slice(0, 2)
          .map((w) => w[0] || '')
          .join('')
          .toUpperCase();
        avatarEl.textContent = initials || 'RG';
      }
    }

    const coverEl = document.getElementById('hero-cover');
    if (coverEl && est.coverImageUrl) {
      coverEl.src = est.coverImageUrl;
      coverEl.classList.remove('hidden');
    }

    const tableBadge = document.getElementById('table-badge');
    if (tableBadge) {
      if (tbl.tableType === 'menu') {
        // Lien du menu (affiches, flyers, WhatsApp, Facebook) : aucune table.
        tableBadge.textContent = '📖 Notre menu';
      } else if (tbl.tableType === 'takeaway_qr') {
        tableBadge.textContent = `🛍️ Commande À Emporter (${tbl.code})`;
      } else if (tbl.tableType === 'counter') {
        tableBadge.textContent = `🏪 Comptoir (${tbl.code})`;
      } else {
        tableBadge.textContent = `📍 ${tbl.name} (${tbl.code}) • ${tbl.zone}`;
      }
    }

    const addrBadge = document.getElementById('est-address-badge');
    if (addrBadge && est.address) {
      addrBadge.textContent = `🗺️ ${est.address}`;
      addrBadge.classList.remove('hidden');
    }

    const phoneBadge = document.getElementById('est-phone-badge');
    if (phoneBadge && est.phone) {
      phoneBadge.textContent = `📞 ${est.phone}`;
      phoneBadge.classList.remove('hidden');
    }

    const welcomeBox = document.getElementById('welcome-box');
    if (welcomeBox && est.welcomeMessage) {
      welcomeBox.textContent = est.welcomeMessage;
    }

    const btnCallWaiter = document.getElementById('btn-call-waiter');
    if (btnCallWaiter) {
      btnCallWaiter.classList.toggle('hidden', !est.allowCallWaiter);
    }

    const btnRequestBill = document.getElementById('btn-request-bill');
    if (btnRequestBill) {
      btnRequestBill.classList.toggle('hidden', !est.allowRequestBill);
    }

    const lblName = document.getElementById('lbl-customer-name');
    if (lblName) {
      lblName.textContent = est.requireCustomerName
        ? 'Votre nom ou prénom (obligatoire *)'
        : 'Votre nom ou prénom (optionnel)';
    }

    const lblPhone = document.getElementById('lbl-customer-phone');
    if (lblPhone) {
      lblPhone.textContent = est.requireCustomerPhone
        ? 'Téléphone / WhatsApp (obligatoire *)'
        : 'Téléphone / WhatsApp (optionnel)';
    }

    const orderTypeSel = document.getElementById('cart-order-type');
    if (orderTypeSel && (tbl.tableType === 'takeaway_qr' || tbl.tableType === 'menu')) {
      orderTypeSel.value = 'takeaway';
    }
    if (orderTypeSel && tbl.tableType === 'menu') {
      // Pas de table : « servi à ma table » serait faux, le serveur apporte la commande au client.
      const dineOpt = orderTypeSel.querySelector('option[value="dine_in"]');
      if (dineOpt) dineOpt.textContent = '🍽️ Sur place (on vous apporte votre commande)';
      if (!orderTypeSel.dataset.menuLinkWired) {
        orderTypeSel.dataset.menuLinkWired = '1';
        orderTypeSel.addEventListener('change', updateMenuLinkFields);
      }
    }
    updateMenuLinkFields();
  }

  /** QR du menu + « Sur place » : prénom obligatoire et « Où êtes-vous assis ? » (facultatif). */
  function isMenuLinkDineIn() {
    return state.table?.tableType === 'menu' && document.getElementById('cart-order-type')?.value === 'dine_in';
  }

  function updateMenuLinkFields() {
    const dineIn = isMenuLinkDineIn();
    document.getElementById('seat-location-group')?.classList.toggle('hidden', !dineIn);
    const lblName = document.getElementById('lbl-customer-name');
    if (lblName) {
      lblName.textContent = dineIn
        ? 'Votre prénom (obligatoire *), pour que le serveur vous trouve'
        : state.establishment?.requireCustomerName
          ? 'Votre nom ou prénom (obligatoire *)'
          : 'Votre nom ou prénom (optionnel)';
    }
    if (!dineIn) window.RestoFormErrors?.clearFieldError(document.getElementById('cart-customer-name'));
  }

  function renderCategories() {
    const wrap = document.getElementById('category-chips');
    if (!wrap) return;

    const chips = [
      { id: 'ALL', name: '✨ Toute la carte' },
      ...state.categories.map((c) => ({ id: c.id, name: c.name })),
    ];

    wrap.innerHTML = chips
      .map(
        (c) => `
          <button
            type="button"
            class="cat-chip ${state.selectedCategoryId === c.id ? 'active' : ''}"
            data-cat-id="${escapeHtml(c.id)}"
          >
            ${escapeHtml(c.name)}
          </button>
        `
      )
      .join('');

    wrap.querySelectorAll('.cat-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedCategoryId = btn.getAttribute('data-cat-id') || 'ALL';
        renderCategories();
        renderProducts();
      });
    });
  }

  function renderProducts() {
    const mainEl = document.getElementById('menu-main-content');
    if (!mainEl) return;

    const q = state.searchQuery.trim().toLowerCase();
    const filtered = state.products.filter((p) => {
      if (state.selectedCategoryId !== 'ALL' && p.categoryId !== state.selectedCategoryId) {
        return false;
      }
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.description && p.description.toLowerCase().includes(q)) ||
        (p.categoryName && p.categoryName.toLowerCase().includes(q))
      );
    });

    if (filtered.length === 0) {
      mainEl.innerHTML = `
        <div style="text-align:center;padding:40px 16px;color:var(--text-muted);">
          Aucun produit ne correspond à votre recherche.
        </div>
      `;
      return;
    }

    // Group by categoryName
    const grouped = new Map();
    for (const p of filtered) {
      const catTitle = p.categoryName || 'Carte & Spécialités';
      if (!grouped.has(catTitle)) grouped.set(catTitle, []);
      grouped.get(catTitle).push(p);
    }

    const htmlSections = [];
    for (const [catName, prods] of grouped.entries()) {
      const cardsHtml = prods
        .map((p) => {
          const hasOptions = Array.isArray(p.optionGroups) && p.optionGroups.length > 0;
          const canOrder = state.establishment?.qrOrderingEnabled !== false && p.isAvailable;

          return `
            <article class="product-card ${!p.isAvailable ? 'unavailable' : ''}">
              <div class="prod-info">
                <div class="prod-badges">
                  ${p.isPopular ? '<span class="badge-popular">★ Populaire</span>' : ''}
                  ${!p.isAvailable ? `<span class="badge-out">${p.isUnavailable ? 'Indisponible' : 'Épuisé / Indisponible'}</span>` : ''}
                  ${hasOptions ? '<span class="badge-options">Personnalisable</span>' : ''}
                  ${p.prepTimeMinutes ? `<span class="badge-options">⏱ ~${p.prepTimeMinutes} min</span>` : ''}
                </div>
                <div class="prod-name">${escapeHtml(p.name)}</div>
                ${p.description ? `<div class="prod-desc">${escapeHtml(p.description)}</div>` : ''}
                ${
                  Array.isArray(p.allergens) && p.allergens.length > 0
                    ? `<div class="prod-allergens">Allergènes : ${escapeHtml(p.allergens.join(', '))}</div>`
                    : ''
                }
                <div class="prod-price">${formatMoney(p.sellingPrice)}</div>
              </div>
              <div class="prod-side">
                ${
                  p.imageUrl
                    ? `<img class="prod-thumb" src="${escapeHtml(p.imageUrl)}" alt="${escapeHtml(p.name)}" />`
                    : ''
                }
                <button
                  type="button"
                  class="add-btn"
                  data-product-id="${escapeHtml(p.id)}"
                  ${!canOrder ? 'disabled' : ''}
                >
                  ${!p.isAvailable ? 'Indisponible' : hasOptions ? 'Choisir' : '+ Ajouter'}
                </button>
              </div>
            </article>
          `;
        })
        .join('');

      htmlSections.push(`
        <section class="cat-section">
          <div class="cat-title">
            <span>${escapeHtml(catName)}</span>
            <span style="font-size:0.78rem;color:var(--text-muted);">${prods.length} ${prods.length > 1 ? 'produits' : 'produit'}</span>
          </div>
          <div class="products-grid">${cardsHtml}</div>
        </section>
      `);
    }

    mainEl.innerHTML = htmlSections.join('');

    mainEl.querySelectorAll('.add-btn[data-product-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prodId = btn.getAttribute('data-product-id');
        const product = state.products.find((item) => item.id === prodId);
        if (!product) return;
        openProductOptionsModal(product);
      });
    });
  }

  function openProductOptionsModal(product) {
    state.activeProductForOptions = product;
    state.activeOptionQuantity = 1;

    const modal = document.getElementById('modal-product-options');
    const titleEl = document.getElementById('opt-modal-title');
    const descEl = document.getElementById('opt-modal-desc');
    const groupsContainer = document.getElementById('opt-groups-container');
    const customMsgWrap = document.getElementById('opt-custom-message-wrap');
    const customMsgInput = document.getElementById('opt-custom-message');
    const itemNoteInput = document.getElementById('opt-item-note');
    const qtyValEl = document.getElementById('opt-qty-val');

    if (!modal || !groupsContainer) return;

    if (titleEl) titleEl.textContent = product.name;
    if (descEl) descEl.textContent = product.description || `Prix de base : ${formatMoney(product.sellingPrice)}`;
    if (customMsgInput) customMsgInput.value = '';
    if (itemNoteInput) itemNoteInput.value = '';
    if (qtyValEl) qtyValEl.textContent = '1';

    const groups = Array.isArray(product.optionGroups) ? product.optionGroups : [];
    const allowsCustomCakeMsg = groups.some((g) => g.allowCustomText);
    if (customMsgWrap) {
      customMsgWrap.classList.toggle('hidden', !allowsCustomCakeMsg);
    }

    groupsContainer.innerHTML = groups
      .map((grp) => {
        const inputType = grp.selectionType === 'single' ? 'radio' : 'checkbox';
        const reqBadge = grp.isRequired
          ? `<span class="badge-out" style="background:rgba(249,115,22,0.2);color:#fdba74;border-color:rgba(249,115,22,0.45);">Obligatoire</span>`
          : `<span class="badge-options">Optionnel (max ${grp.maxChoices})</span>`;

        const choicesHtml = (grp.values || [])
          .map((val, idx) => {
            const checkedAttr = val.isDefault || (grp.isRequired && grp.selectionType === 'single' && idx === 0) ? 'checked' : '';
            const deltaLabel =
              val.priceDelta > 0
                ? `+${formatMoney(val.priceDelta)}`
                : val.priceDelta < 0
                  ? `${formatMoney(val.priceDelta)}`
                  : 'Inclus';

            return `
              <label class="option-choice-label">
                <span style="display:flex;align-items:center;gap:8px;">
                  <input
                    type="${inputType}"
                    name="opt_grp_${escapeHtml(grp.id)}"
                    value="${escapeHtml(val.id)}"
                    data-group-id="${escapeHtml(grp.id)}"
                    data-group-name="${escapeHtml(grp.name)}"
                    data-label="${escapeHtml(val.label)}"
                    data-price-delta="${Number(val.priceDelta || 0)}"
                    ${checkedAttr}
                  />
                  <span>${escapeHtml(val.label)}</span>
                </span>
                <span style="color:#fdba74;font-weight:600;font-size:0.8rem;">${deltaLabel}</span>
              </label>
            `;
          })
          .join('');

        return `
          <div class="option-group-box" data-group-box="${escapeHtml(grp.id)}" data-error-anchor>
            <div class="option-group-head">
              <strong style="font-size:0.9rem;">${escapeHtml(grp.name)}</strong>
              ${reqBadge}
            </div>
            <div>${choicesHtml}</div>
          </div>
        `;
      })
      .join('');

    groupsContainer.querySelectorAll('input').forEach((inp) => {
      inp.addEventListener('change', updateOptionModalButtonTotal);
    });

    updateOptionModalButtonTotal();
    modal.classList.remove('hidden');
  }

  function getSelectedOptionsFromModal() {
    const groupsContainer = document.getElementById('opt-groups-container');
    if (!groupsContainer) return [];
    const checked = Array.from(groupsContainer.querySelectorAll('input:checked'));
    return checked.map((inp) => ({
      optionValueId: inp.value,
      groupId: inp.getAttribute('data-group-id') || '',
      groupName: inp.getAttribute('data-group-name') || '',
      label: inp.getAttribute('data-label') || '',
      priceDelta: Number(inp.getAttribute('data-price-delta') || 0),
    }));
  }

  function updateOptionModalButtonTotal() {
    const prod = state.activeProductForOptions;
    const btn = document.getElementById('btn-confirm-add-item');
    if (!prod || !btn) return;

    const selected = getSelectedOptionsFromModal();
    const deltaSum = selected.reduce((acc, o) => acc + o.priceDelta, 0);
    const unitPrice = Number(prod.sellingPrice) + deltaSum;
    const lineTotal = unitPrice * state.activeOptionQuantity;
    btn.textContent = `Ajouter au panier • ${formatMoney(lineTotal)}`;
  }

  function confirmAddItemFromModal() {
    const prod = state.activeProductForOptions;
    if (!prod) return;

    const selected = getSelectedOptionsFromModal();
    const groups = Array.isArray(prod.optionGroups) ? prod.optionGroups : [];

    for (const grp of groups) {
      const count = selected.filter((s) => s.groupId === grp.id).length;
      const minReq = grp.isRequired ? Math.max(1, Number(grp.minChoices || 1)) : Number(grp.minChoices || 0);
      const maxAllowed = grp.selectionType === 'single' ? 1 : Math.max(1, Number(grp.maxChoices || 10));
      const firstChoice = document.querySelector(`input[data-group-id="${CSS.escape(grp.id)}"]`);
      if (count < minReq) {
        const msg = minReq > 1 ? `Choisissez au moins ${minReq} options.` : 'Choisissez une option.';
        if (!showInlineError(firstChoice, msg)) showToast(`Veuillez choisir une option pour "${grp.name}".`);
        return;
      }
      if (count > maxAllowed) {
        const msg = `${maxAllowed} choix au maximum.`;
        if (!showInlineError(firstChoice, msg)) showToast(`Maximum ${maxAllowed} choix pour « ${grp.name} ».`);
        return;
      }
    }

    const customMessage = (document.getElementById('opt-custom-message')?.value || '').trim();
    const itemNote = (document.getElementById('opt-item-note')?.value || '').trim();
    const deltaSum = selected.reduce((acc, o) => acc + o.priceDelta, 0);
    const unitPrice = Number(prod.sellingPrice) + deltaSum;

    state.cart.push({
      cartLineId: `${prod.id}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      productId: prod.id,
      productName: prod.name,
      quantity: state.activeOptionQuantity,
      unitPrice,
      selectedOptions: selected,
      customMessage: customMessage || null,
      itemNote: itemNote || null,
    });

    // Reset idempotency key whenever cart changes
    state.pendingIdempotencyKey = null;
    stopOrderRetry();

    document.getElementById('modal-product-options')?.classList.add('hidden');
    updateCartUI();
    showToast(`"${prod.name}" ajouté au panier !`);
  }

  function updateCartUI() {
    saveCartCopy();
    const bar = document.getElementById('bottom-cart-bar');
    const countEl = document.getElementById('cart-bar-count');
    const totalEl = document.getElementById('cart-bar-total');
    const drawerTotalEl = document.getElementById('cart-drawer-total');
    const listEl = document.getElementById('cart-items-list');

    const totalQty = state.cart.reduce((acc, item) => acc + item.quantity, 0);
    const totalAmount = state.cart.reduce((acc, item) => acc + item.unitPrice * item.quantity, 0);

    if (bar) {
      bar.classList.toggle('hidden', totalQty === 0);
    }
    if (countEl) {
      countEl.textContent = `${totalQty} article${totalQty > 1 ? 's' : ''}`;
    }
    if (totalEl) {
      totalEl.textContent = formatMoney(totalAmount);
    }
    if (drawerTotalEl) {
      drawerTotalEl.textContent = formatMoney(totalAmount);
    }

    if (listEl) {
      if (state.cart.length === 0) {
        listEl.innerHTML = `<p style="color:var(--text-muted);text-align:center;padding:20px 0;">Votre panier est vide.</p>`;
      } else {
        listEl.innerHTML = state.cart
          .map((line) => {
            const optsSummary = (line.selectedOptions || [])
              .map((o) => `${o.groupName}: ${o.label}`)
              .join(' • ');
            return `
              <div class="cart-item-row">
                <div style="flex:1;">
                  <div style="font-weight:700;font-size:0.92rem;">${escapeHtml(line.productName)}</div>
                  ${optsSummary ? `<div style="font-size:0.78rem;color:#fdba74;margin-top:2px;">${escapeHtml(optsSummary)}</div>` : ''}
                  ${line.customMessage ? `<div style="font-size:0.78rem;color:#7dd3fc;margin-top:2px;">🎂 Message: ${escapeHtml(line.customMessage)}</div>` : ''}
                  ${line.itemNote ? `<div style="font-size:0.76rem;color:var(--text-muted);margin-top:2px;">Note: ${escapeHtml(line.itemNote)}</div>` : ''}
                  <div style="font-weight:700;font-size:0.86rem;margin-top:5px;">
                    ${formatMoney(line.unitPrice * line.quantity)}
                  </div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;">
                  <div class="qty-stepper">
                    <button type="button" data-cart-minus="${escapeHtml(line.cartLineId)}">−</button>
                    <span style="min-width:20px;text-align:center;font-weight:700;">${line.quantity}</span>
                    <button type="button" data-cart-plus="${escapeHtml(line.cartLineId)}">+</button>
                  </div>
                </div>
              </div>
            `;
          })
          .join('');

        listEl.querySelectorAll('button[data-cart-minus]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.getAttribute('data-cart-minus');
            const idx = state.cart.findIndex((c) => c.cartLineId === id);
            if (idx === -1) return;
            if (state.cart[idx].quantity > 1) {
              state.cart[idx].quantity -= 1;
            } else {
              state.cart.splice(idx, 1);
            }
            state.pendingIdempotencyKey = null;
            stopOrderRetry();
            updateCartUI();
          });
        });

        listEl.querySelectorAll('button[data-cart-plus]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.getAttribute('data-cart-plus');
            const item = state.cart.find((c) => c.cartLineId === id);
            if (!item) return;
            item.quantity += 1;
            state.pendingIdempotencyKey = null;
            stopOrderRetry();
            updateCartUI();
          });
        });
      }
    }
  }

  async function submitQrOrder(event) {
    // Appui du client (et non nouvel essai automatique) : on repart d'un compteur d'essais neuf.
    if (event) stopOrderRetry();
    if (state.isSubmittingOrder || state.cart.length === 0) return;

    const customerName = (document.getElementById('cart-customer-name')?.value || '').trim();
    const customerPhone = (document.getElementById('cart-customer-phone')?.value || '').trim();
    const customerNote = (document.getElementById('cart-customer-note')?.value || '').trim();
    const orderType = document.getElementById('cart-order-type')?.value || 'dine_in';
    const menuDineIn = isMenuLinkDineIn();
    const seatLocation = menuDineIn ? (document.getElementById('cart-seat-location')?.value || '').trim() : '';

    const nameEl = document.getElementById('cart-customer-name');
    const phoneEl = document.getElementById('cart-customer-phone');
    window.RestoFormErrors?.clearFieldError(nameEl);
    window.RestoFormErrors?.clearFieldError(phoneEl);
    let missing = false;
    if (state.establishment?.requireCustomerPhone && !customerPhone) {
      if (!showInlineError(phoneEl, 'Indiquez votre numéro de téléphone.')) showToast('Veuillez renseigner votre numéro de téléphone.');
      missing = true;
    }
    if (menuDineIn && customerName.length < 2) {
      // Le nom est au-dessus du téléphone : en dernier, il reçoit le curseur.
      const msg = 'Indiquez votre prénom : le serveur vous apportera votre commande.';
      if (!showInlineError(nameEl, msg)) showToast(msg);
      missing = true;
    } else if (state.establishment?.requireCustomerName && !customerName) {
      // Le nom est au-dessus du téléphone : en dernier, il reçoit le curseur.
      if (!showInlineError(nameEl, 'Indiquez votre nom ou prénom.')) showToast('Veuillez renseigner votre nom.');
      missing = true;
    }
    if (missing) return;

    if (!state.pendingIdempotencyKey) {
      state.pendingIdempotencyKey = `qr_${state.qrToken.slice(0, 10)}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    }
    saveCartCopy();

    const submitBtn = document.getElementById('btn-submit-qr-order');
    let retryScheduled = false;
    state.isSubmittingOrder = true;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = '⏳ Envoi de votre commande...';
    }

    try {
      const res = await fetch(`/api/public/qr/menu/${encodeURIComponent(state.qrToken)}/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderType,
          customerName: customerName || null,
          customerPhone: customerPhone || null,
          customerNote: customerNote || null,
          ...(menuDineIn ? { seatLocation: seatLocation || null } : {}),
          idempotencyKey: state.pendingIdempotencyKey,
          items: state.cart.map((line) => ({
            productId: line.productId,
            quantity: line.quantity,
            selectedOptionValueIds: (line.selectedOptions || []).map((o) => o.optionValueId),
            customMessage: line.customMessage || null,
            itemNote: line.itemNote || null,
          })),
        }),
      });

      if (isConnectionLossStatus(res.status)) throw new Error('connexion perdue');
      const payload = await res.json();
      if (!res.ok) {
        // Erreur rattachée à un champ (nom, téléphone, note) : affichée sous ce champ.
        const scope = document.getElementById('modal-cart-drawer') || document.body;
        const shown = Array.isArray(payload?.fields) && window.RestoFormErrors
          ? window.RestoFormErrors.showFieldErrors(scope, payload.fields)
          : 0;
        if (!shown) {
          showToast(
            (Array.isArray(payload?.fields) && payload.fields[0]?.message) ||
              payload?.error?.message ||
              (typeof payload?.error === 'string' ? payload.error : '') ||
              'Erreur lors de la validation de votre commande.'
          );
        }
        return;
      }

      const created = payload.data;
      stopOrderRetry();
      state.cart = [];
      state.pendingIdempotencyKey = null;
      updateCartUI();
      document.getElementById('modal-cart-drawer')?.classList.add('hidden');

      if (created?.tracking_token) {
        saveTrackingToken(created.tracking_token);
        openOrderTracker(created.tracking_token);
      }
      showToast(`🎉 Commande ${created.order_number} envoyée en cuisine !`);
    } catch (err) {
      // Connexion perdue : le panier et sa clé restent ; même envoi refait tout seul (jamais en double).
      if (state.orderRetryCount < MAX_ORDER_RETRIES) {
        state.orderRetryCount += 1;
        retryScheduled = true;
        showToast(CONNECTION_LOST_MESSAGE);
        state.orderRetryTimer = setTimeout(() => {
          state.orderRetryTimer = null;
          submitQrOrder();
        }, RETRY_EVERY_MS);
      } else {
        stopOrderRetry();
        showToast('Commande pas encore envoyée : vérifiez votre connexion, puis appuyez de nouveau sur « Confirmer ».');
      }
    } finally {
      state.isSubmittingOrder = false;
      if (submitBtn) {
        submitBtn.disabled = retryScheduled;
        submitBtn.textContent = retryScheduled ? `⏳ ${CONNECTION_LOST_MESSAGE}` : '✅ Confirmer et envoyer en cuisine';
      }
    }
  }

  async function openOrderTracker(trackingToken) {
    const token = trackingToken || state.activeTrackingToken;
    if (!token) {
      showToast('Aucune commande active à suivre.');
      return;
    }

    const modal = document.getElementById('modal-order-tracker');
    if (modal) modal.classList.remove('hidden');

    await fetchAndRenderTrackingStatus(token);

    if (state.trackerIntervalId) clearInterval(state.trackerIntervalId);
    state.trackerIntervalId = setInterval(() => {
      if (!modal || modal.classList.contains('hidden')) {
        clearInterval(state.trackerIntervalId);
        return;
      }
      fetchAndRenderTrackingStatus(token);
    }, 5000);
  }

  async function fetchAndRenderTrackingStatus(trackingToken) {
    const bodyEl = document.getElementById('tracker-body-content');
    if (!bodyEl) return;

    try {
      const res = await fetch(`/api/public/qr/orders/${encodeURIComponent(trackingToken)}`);
      const payload = await res.json();
      if (!res.ok || !payload.data) {
        bodyEl.innerHTML = `<p style="color:#fca5a5;">Impossible de retrouver cette commande.</p>`;
        return;
      }

      const { order, establishment, items } = payload.data;
      const stepsOrder = [
        { key: 'received', label: '1. Reçue' },
        { key: 'accepted', label: '2. Acceptée' },
        { key: 'preparing', label: '3. Cuisine' },
        { key: 'ready', label: '4. Prête' },
        { key: 'served', label: '5. Servie' },
      ];
      const currentIdx = stepsOrder.findIndex((s) => s.key === order.status);

      const stepsHtml = stepsOrder
        .map((st, idx) => {
          let cls = '';
          if (idx < currentIdx) cls = 'done';
          else if (idx === currentIdx) cls = 'current';
          return `<div class="status-step ${cls}">${escapeHtml(st.label)}</div>`;
        })
        .join('');

      const statusBanner =
        order.status === 'rejected' || order.status === 'cancelled'
          ? `<div style="padding:12px;border-radius:10px;background:rgba(239,68,68,0.18);border:1px solid rgba(239,68,68,0.45);color:#fca5a5;margin-bottom:12px;">
               <strong>Commande ${order.status === 'rejected' ? 'refusée' : 'annulée'}</strong>
               ${order.rejectionReason ? `<div style="margin-top:4px;font-size:0.84rem;">Motif : ${escapeHtml(order.rejectionReason)}</div>` : ''}
             </div>`
          : '';

      const itemsHtml = (items || [])
        .map((it) => {
          const optText = (it.options || []).map((o) => `${o.groupName}: ${o.label}`).join(' • ');
          return `
            <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border-subtle);font-size:0.86rem;">
              <div>
                <strong>${it.quantity}x ${escapeHtml(it.productName)}</strong>
                ${optText ? `<div style="font-size:0.75rem;color:#fdba74;">${escapeHtml(optText)}</div>` : ''}
                ${it.customMessage ? `<div style="font-size:0.75rem;color:#7dd3fc;">🎂 ${escapeHtml(it.customMessage)}</div>` : ''}
              </div>
              <div style="font-weight:700;">${formatMoney(it.subtotal, establishment.currency)}</div>
            </div>
          `;
        })
        .join('');

      bodyEl.innerHTML = `
        <div style="padding:12px;border-radius:12px;background:rgba(15,23,42,0.7);border:1px solid var(--border-subtle);margin-bottom:12px;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="color:var(--text-muted);font-size:0.8rem;">N° de commande</span>
            <strong style="font-family:'Space Grotesk',sans-serif;color:#fdba74;">${escapeHtml(order.orderNumber)}</strong>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px;">
            <span style="color:var(--text-muted);font-size:0.8rem;">Table / Mode</span>
            <span style="font-weight:600;font-size:0.85rem;">${escapeHtml(order.tableName)} (${escapeHtml(order.tableCode)})</span>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px;">
            <span style="color:var(--text-muted);font-size:0.8rem;">Règlement</span>
            <span style="font-weight:700;font-size:0.82rem;color:${order.paymentStatus === 'paid' ? '#6ee7b7' : '#fcd34d'};">
              ${order.paymentStatus === 'paid' ? '✅ Payée' : '⏳ À régler à table / caisse'}
            </span>
          </div>
        </div>

        ${statusBanner}
        <div class="status-steps">${stepsHtml}</div>

        <h4 style="font-size:0.9rem;margin:14px 0 8px;">Détail de votre commande</h4>
        <div>${itemsHtml}</div>

        <div style="display:flex;justify-content:space-between;margin-top:14px;font-weight:800;font-size:1rem;">
          <span>Total</span>
          <span style="color:#fdba74;">${formatMoney(order.totalAmount, establishment.currency)}</span>
        </div>
      `;
    } catch {
      // ignore transient error
    }
  }

  async function triggerServiceRequest(requestType) {
    try {
      const res = await fetch(`/api/public/qr/menu/${encodeURIComponent(state.qrToken)}/service-request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestType }),
      });
      const payload = await res.json();
      if (!res.ok) {
        showToast(payload?.error?.message || 'Impossible d’envoyer la demande.');
        return;
      }
      if (requestType === 'call_waiter') {
        showToast('🔔 Un serveur a été notifié et arrive à votre table !');
      } else {
        showToast('🧾 Demande d’addition envoyée à la caisse !');
      }
    } catch {
      showToast('Erreur réseau.');
    }
  }

  // Event Listeners
  document.getElementById('menu-search-input')?.addEventListener('input', (e) => {
    state.searchQuery = e.target.value || '';
    renderProducts();
  });

  document.getElementById('btn-close-opt-modal')?.addEventListener('click', () => {
    document.getElementById('modal-product-options')?.classList.add('hidden');
  });

  document.getElementById('opt-qty-minus')?.addEventListener('click', () => {
    if (state.activeOptionQuantity > 1) {
      state.activeOptionQuantity -= 1;
      const el = document.getElementById('opt-qty-val');
      if (el) el.textContent = String(state.activeOptionQuantity);
      updateOptionModalButtonTotal();
    }
  });

  document.getElementById('opt-qty-plus')?.addEventListener('click', () => {
    if (state.activeOptionQuantity < 50) {
      state.activeOptionQuantity += 1;
      const el = document.getElementById('opt-qty-val');
      if (el) el.textContent = String(state.activeOptionQuantity);
      updateOptionModalButtonTotal();
    }
  });

  document.getElementById('btn-confirm-add-item')?.addEventListener('click', confirmAddItemFromModal);

  document.getElementById('btn-open-cart')?.addEventListener('click', () => {
    document.getElementById('modal-cart-drawer')?.classList.remove('hidden');
  });

  document.getElementById('btn-close-cart-modal')?.addEventListener('click', () => {
    document.getElementById('modal-cart-drawer')?.classList.add('hidden');
  });

  document.getElementById('btn-submit-qr-order')?.addEventListener('click', submitQrOrder);

  document.getElementById('btn-call-waiter')?.addEventListener('click', () => {
    triggerServiceRequest('call_waiter');
  });

  document.getElementById('btn-request-bill')?.addEventListener('click', () => {
    triggerServiceRequest('request_bill');
  });

  document.getElementById('btn-open-tracker')?.addEventListener('click', () => {
    openOrderTracker(state.activeTrackingToken);
  });

  document.getElementById('btn-close-tracker-modal')?.addEventListener('click', () => {
    document.getElementById('modal-order-tracker')?.classList.add('hidden');
  });

  document.getElementById('btn-refresh-tracker')?.addEventListener('click', () => {
    if (state.activeTrackingToken) {
      fetchAndRenderTrackingStatus(state.activeTrackingToken);
      showToast('Statut actualisé.');
    }
  });

  // Bouton « Retour » du téléphone : il ferme d'abord la fenêtre ouverte (options, panier, suivi), sans
  // jamais vider le panier ni annuler une commande (voir js/back-nav.js).
  const backNav = window.RgBackNav;
  if (backNav) {
    // Panier ou fenêtre fermé par sa croix : « Retour » ramène au menu, sans sortir du site.
    backNav.configure({ keepEntryOnButtonClose: true });
    if (!backNav.current()) backNav.replaceScreen({ rg: 'menu' });
    ['modal-product-options', 'modal-cart-drawer', 'modal-order-tracker'].forEach((id) => {
      backNav.overlay(id, { el: id, close: () => document.getElementById(id)?.classList.add('hidden') });
    });
  }

  loadPublicMenu();
})();

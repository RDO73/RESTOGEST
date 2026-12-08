import { esc } from './api.js';

/**
 * Bibliothèque locale d'illustrations SVG légères et cohérentes pour MyRestoGest.
 * Aucune dépendance externe, chargement instantané même sur réseau mobile lent.
 */
const ILLUSTRATIONS = {
  catalog: `<svg viewBox="0 0 64 64" width="52" height="52" fill="none" aria-hidden="true">
    <circle cx="32" cy="32" r="28" fill="#fff7ed" stroke="#fed7aa" stroke-width="1.5"/>
    <path d="M16 38c0-8.8 7.2-16 16-16s16 7.2 16 16H16z" fill="#fb923c" fill-opacity="0.22" stroke="#ea580c" stroke-width="2" stroke-linejoin="round"/>
    <circle cx="32" cy="19" r="3" fill="#ea580c"/>
    <path d="M12 41h40" stroke="#0f172a" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M20 45h24" stroke="#94a3b8" stroke-width="1.8" stroke-linecap="round"/>
  </svg>`,

  recipe: `<svg viewBox="0 0 64 64" width="50" height="50" fill="none" aria-hidden="true">
    <circle cx="32" cy="32" r="28" fill="#f0fdf4" stroke="#bbf7d0" stroke-width="1.5"/>
    <rect x="19" y="15" width="26" height="34" rx="4" fill="#ffffff" stroke="#059669" stroke-width="2"/>
    <path d="M25 24h14M25 31h14M25 38h9" stroke="#059669" stroke-width="2" stroke-linecap="round"/>
    <circle cx="42" cy="41" r="6" fill="#fef3c7" stroke="#d97706" stroke-width="1.8"/>
  </svg>`,

  pos_cart: `<svg viewBox="0 0 64 64" width="52" height="52" fill="none" aria-hidden="true">
    <circle cx="32" cy="32" r="28" fill="#fff7ed" stroke="#fed7aa" stroke-width="1.5"/>
    <rect x="16" y="24" width="32" height="22" rx="4" fill="#ffffff" stroke="#ea580c" stroke-width="2"/>
    <path d="M22 24v-5a4 4 0 0 1 4-4h12a4 4 0 0 1 4 4v5" stroke="#0f172a" stroke-width="2"/>
    <rect x="23" y="30" width="18" height="6" rx="1.5" fill="#ffedd5" stroke="#fb923c" stroke-width="1.5"/>
    <circle cx="26" cy="41" r="1.8" fill="#ea580c"/>
    <circle cx="32" cy="41" r="1.8" fill="#ea580c"/>
    <circle cx="38" cy="41" r="1.8" fill="#059669"/>
  </svg>`,

  tables_qr: `<svg viewBox="0 0 64 64" width="52" height="52" fill="none" aria-hidden="true">
    <circle cx="32" cy="32" r="28" fill="#eff6ff" stroke="#bfdbfe" stroke-width="1.5"/>
    <rect x="15" y="34" width="34" height="5" rx="2" fill="#0284c7"/>
    <path d="M22 39v10M42 39v10M18 49h28" stroke="#0f172a" stroke-width="2" stroke-linecap="round"/>
    <rect x="25" y="15" width="14" height="14" rx="2.5" fill="#ffffff" stroke="#ea580c" stroke-width="2"/>
    <rect x="28" y="18" width="3" height="3" fill="#0f172a"/>
    <rect x="33" y="18" width="3" height="3" fill="#0f172a"/>
    <rect x="28" y="23" width="3" height="3" fill="#0f172a"/>
    <rect x="33" y="23" width="3" height="3" fill="#ea580c"/>
  </svg>`,

  inventory: `<svg viewBox="0 0 64 64" width="50" height="50" fill="none" aria-hidden="true">
    <circle cx="32" cy="32" r="28" fill="#f0f9ff" stroke="#bae6fd" stroke-width="1.5"/>
    <path d="M32 15l16 8v18l-16 8-16-8V23l16-8z" fill="#ffffff" stroke="#0284c7" stroke-width="2" stroke-linejoin="round"/>
    <path d="M16 23l16 8 16-8M32 31v18" stroke="#0284c7" stroke-width="1.8"/>
    <circle cx="45" cy="20" r="6" fill="#ecfdf5" stroke="#059669" stroke-width="1.8"/>
    <path d="M42.5 20l1.8 1.8 3.4-3.4" stroke="#059669" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`,

  purchases: `<svg viewBox="0 0 64 64" width="50" height="50" fill="none" aria-hidden="true">
    <circle cx="32" cy="32" r="28" fill="#fefce8" stroke="#fde68a" stroke-width="1.5"/>
    <rect x="14" y="23" width="23" height="18" rx="2.5" fill="#ffffff" stroke="#d97706" stroke-width="2"/>
    <path d="M37 28h8l5 6v7h-13V28z" fill="#fef3c7" stroke="#d97706" stroke-width="2" stroke-linejoin="round"/>
    <circle cx="22" cy="43" r="4" fill="#0f172a"/>
    <circle cx="43" cy="43" r="4" fill="#0f172a"/>
  </svg>`,

  orders_kds: `<svg viewBox="0 0 64 64" width="50" height="50" fill="none" aria-hidden="true">
    <circle cx="32" cy="32" r="28" fill="#fff7ed" stroke="#fed7aa" stroke-width="1.5"/>
    <path d="M22 28a6 6 0 0 1 3-11.2A7 7 0 0 1 39 16.8 6 6 0 0 1 42 28v8H22v-8z" fill="#ffffff" stroke="#ea580c" stroke-width="2" stroke-linejoin="round"/>
    <path d="M22 36h20v6a2 2 0 0 1-2 2H24a2 2 0 0 1-2-2v-6z" fill="#ffedd5" stroke="#0f172a" stroke-width="1.8"/>
  </svg>`,

  team: `<svg viewBox="0 0 64 64" width="50" height="50" fill="none" aria-hidden="true">
    <circle cx="32" cy="32" r="28" fill="#f5f3ff" stroke="#ddd6fe" stroke-width="1.5"/>
    <circle cx="26" cy="25" r="6" fill="#ffffff" stroke="#7c3aed" stroke-width="2"/>
    <path d="M16 44c0-5.5 4.5-10 10-10s10 4.5 10 10" stroke="#7c3aed" stroke-width="2" stroke-linecap="round"/>
    <circle cx="40" cy="27" r="4.5" fill="#ede9fe" stroke="#ea580c" stroke-width="1.8"/>
    <path d="M37 44c.7-4 3.8-7 7.8-7 2.2 0 4.2.9 5.6 2.4" stroke="#ea580c" stroke-width="1.8" stroke-linecap="round"/>
  </svg>`,

  cash: `<svg viewBox="0 0 64 64" width="50" height="50" fill="none" aria-hidden="true">
    <circle cx="32" cy="32" r="28" fill="#ecfdf5" stroke="#a7f3d0" stroke-width="1.5"/>
    <rect x="15" y="21" width="34" height="22" rx="4" fill="#ffffff" stroke="#059669" stroke-width="2"/>
    <circle cx="32" cy="32" r="5" fill="#d1fae5" stroke="#059669" stroke-width="2"/>
    <path d="M20 26h3M41 38h3" stroke="#059669" stroke-width="2" stroke-linecap="round"/>
  </svg>`,

  customers: `<svg viewBox="0 0 64 64" width="50" height="50" fill="none" aria-hidden="true">
    <circle cx="32" cy="32" r="28" fill="#eff6ff" stroke="#bfdbfe" stroke-width="1.5"/>
    <rect x="16" y="19" width="32" height="26" rx="4" fill="#ffffff" stroke="#0284c7" stroke-width="2"/>
    <circle cx="26" cy="30" r="4" fill="#e0f2fe" stroke="#0284c7" stroke-width="1.8"/>
    <path d="M20 39c0-3 2.7-5.5 6-5.5s6 2.5 6 5.5" stroke="#0284c7" stroke-width="1.8" stroke-linecap="round"/>
    <path d="M36 28h7M36 34h5" stroke="#ea580c" stroke-width="2" stroke-linecap="round"/>
  </svg>`,
};

export function getIllustrationSvg(kind) {
  return ILLUSTRATIONS[kind] || ILLUSTRATIONS.catalog;
}

/**
 * Génère un bloc d'état vide compact, lisible et accueillant avec illustration SVG légère
 * et bouton d'action optionnel (sans occuper d'espace excessif).
 */
export function renderIllustratedEmptyState({
  kind = 'catalog',
  title,
  subtitle = '',
  ctaId = '',
  ctaJump = '',
  ctaLabel = '',
  compact = false,
}) {
  const pad = compact ? '14px 12px' : '20px 16px';
  const btnHtml = ctaLabel
    ? ctaJump
      ? `<button type="button" class="btn btn-primary btn-sm" data-jump="${esc(ctaJump)}" style="margin-top:8px;">${esc(ctaLabel)}</button>`
      : `<button type="button" id="${esc(ctaId)}" class="btn btn-primary btn-sm" style="margin-top:8px;">${esc(ctaLabel)}</button>`
    : '';

  return `<div class="rg-empty-state ${compact ? 'is-compact' : ''}" style="padding:${pad};">
    <div class="rg-empty-illo">${getIllustrationSvg(kind)}</div>
    <div class="rg-empty-copy">
      <strong class="rg-empty-title">${esc(title)}</strong>
      ${subtitle ? `<p class="rg-empty-sub">${esc(subtitle)}</p>` : ''}
      ${btnHtml}
    </div>
  </div>`;
}

/**
 * Bandeau visuel discret illustrant en un coup d'œil le parcours d'une commande QR -> Salle -> Cuisine.
 */
export function renderKdsWorkflowStripHtml({ receivedCount = 0, preparingCount = 0, readyCount = 0 }) {
  return `<div class="rg-flow-strip" aria-label="Parcours des commandes en direct">
    <div class="rg-flow-step ${receivedCount > 0 ? 'is-active-red' : ''}">
      <span class="rg-flow-dot" style="background:#ef4444;"></span>
      <span><strong>1. Client / QR</strong> (${receivedCount} nouvelle${receivedCount > 1 ? 's' : ''})</span>
    </div>
    <span class="rg-flow-arrow">→</span>
    <div class="rg-flow-step ${preparingCount > 0 ? 'is-active-amber' : ''}">
      <span class="rg-flow-dot" style="background:#f97316;"></span>
      <span><strong>2. Cuisine KDS</strong> (${preparingCount} en prép.)</span>
    </div>
    <span class="rg-flow-arrow">→</span>
    <div class="rg-flow-step ${readyCount > 0 ? 'is-active-green' : ''}">
      <span class="rg-flow-dot" style="background:#10b981;"></span>
      <span><strong>3. Service Salle</strong> (${readyCount} prête${readyCount > 1 ? 's' : ''})</span>
    </div>
  </div>`;
}

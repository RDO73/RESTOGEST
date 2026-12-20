// Lot B : règles d'affichage du catalogue (types, unités, recettes). Aucune écriture, aucun calcul
// de vente, de caisse ou de stock : tout ce qui est calculé ici sert seulement à l'affichage.

export const PRODUCT_TYPE_LABELS = {
  finished_good: 'Produit à vendre',
  raw_material: 'Matière première',
  semi_finished: 'Préparation intermédiaire',
  service: 'Service',
};

export function productTypeLabel(type) {
  return PRODUCT_TYPE_LABELS[type] || 'Produit';
}

/** Produit proposé à la vente (caisse, menu QR) : produit fini ou service, jamais une matière première ni une préparation. */
export function isSellableProduct(p) {
  return !!p && (p.product_type === 'finished_good' || p.product_type === 'service');
}

/** Onglet « Matières premières » du catalogue : matières premières et préparations intermédiaires. */
export function isStockItem(p) {
  return !!p && (p.product_type === 'raw_material' || p.product_type === 'semi_finished');
}

/** Plat ou préparation fabriqué par recette (proposé comme « Produit fini » d'une fiche recette). */
export function isRecipeDish(p) {
  if (!p || p.is_active === false) return false;
  if (p.product_type === 'raw_material' || p.product_type === 'service') return false;
  if (p.product_type === 'semi_finished') return true;
  return p.inventory_tracking === 'recipe_on_sale';
}

/** Unités proposées, en français (valeur enregistrée = libellé). */
export const UNIT_OPTIONS = ['pièce', 'portion', 'plat', 'kg', 'g', 'sac', 'L', 'cl', 'ml', 'bouteille', 'canette', 'sachet', 'boîte', 'tasse', 'verre', 'bol'];
export const DEFAULT_UNIT = 'pièce';

/** Ancienne unité par défaut « unit » (et variantes anglaises) affichée en français. */
export function unitLabel(unit) {
  const u = String(unit || '').trim();
  const key = u.toLowerCase();
  if (!u || key === 'unit' || key === 'units' || key === 'unité' || key === 'u') return 'pièce';
  if (key === 'piece' || key === 'pcs' || key === 'pc') return 'pièce';
  if (key === 'bottle') return 'bouteille';
  if (key === 'can') return 'canette';
  if (key === 'cup') return 'tasse';
  return u;
}

/**
 * Lot D (D3) : unité accordée à la quantité, comme l'écrit un restaurateur (« 24 bouteilles », « 1 bouteille »,
 * « 1,5 bouteille »). Les unités courtes (kg, g, L, cl, ml) ne changent jamais.
 */
const UNIT_PLURALS = {
  pièce: 'pièces', portion: 'portions', plat: 'plats', sac: 'sacs', bouteille: 'bouteilles', canette: 'canettes',
  sachet: 'sachets', boîte: 'boîtes', tasse: 'tasses', verre: 'verres', bol: 'bols',
};
const SHORT_UNITS = new Set(['kg', 'g', 'mg', 'l', 'dl', 'cl', 'ml']);
export function unitFor(qty, unit) {
  const u = unitLabel(unit);
  const n = Math.abs(Number(qty));
  if (!Number.isFinite(n) || n < 2) return u;
  const key = u.toLowerCase();
  if (SHORT_UNITS.has(key)) return u;
  if (UNIT_PLURALS[key]) return UNIT_PLURALS[key];
  // Unité libre écrite en toutes lettres (« carton », « pot ») : on ajoute un « s » ; abréviations inchangées.
  if (/^[a-zàâäéèêëîïôöùûüç]{3,}$/i.test(u) && /[aeiouyàâäéèêëîïôöùûü]/i.test(u) && !/[sxz]$/i.test(u)) return `${u}s`;
  return u;
}

/** Options HTML de la liste des unités ; une unité déjà enregistrée hors liste est conservée. */
export function unitOptionsHtml(selected, esc = (s) => String(s)) {
  const current = unitLabel(selected || DEFAULT_UNIT);
  const list = UNIT_OPTIONS.includes(current) ? UNIT_OPTIONS : [current, ...UNIT_OPTIONS];
  return list.map((u) => `<option value="${esc(u)}" ${u === current ? 'selected' : ''}>${esc(u)}</option>`).join('');
}

/** Type d'une catégorie, déduit de ses produits actifs (aucune donnée enregistrée). */
export function categoryKind(categoryId, products) {
  const list = (products || []).filter((p) => p.category_id === categoryId && p.is_active !== false);
  if (!list.length) return 'empty';
  const stock = list.filter(isStockItem).length;
  if (stock === list.length) return 'stock';
  if (stock === 0) return 'sale';
  return 'mixed';
}

export const CATEGORY_KIND_LABELS = {
  sale: 'À vendre',
  stock: 'Matières premières',
  mixed: 'Mixte',
  empty: 'Vide',
};

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// FCFA (XOF) et GNF n'ont pas de centimes : même règle d'arrondi que l'affichage (fmtMoney).
const WHOLE_UNIT_CURRENCIES = new Set(['XOF', 'GNF']);

function roundForCurrency(n, currency) {
  if (!WHOLE_UNIT_CURRENCIES.has(String(currency || 'XOF').trim().toUpperCase())) return n;
  return Math.sign(n) * Math.round(Math.abs(n)) || 0;
}

/**
 * Coût d'une portion à partir du PMP des ingrédients (affichage seulement).
 * Un ingrédient sans prix d'achat (PMP nul ou masqué) rend le coût « incomplet » : ni coût ni marge affichés.
 * Lot C : le coût par portion est arrondi comme il s'affiche, et la marge est calculée sur ce coût arrondi
 * (prix − coût affiché), pour que « coût + marge = prix » se vérifie à l'écran (800 − 213 = 587 FCFA).
 */
export function recipeCost(recipe, productsById, currency = 'XOF') {
  const output = num(recipe?.output_quantity) > 0 ? num(recipe.output_quantity) : 1;
  const missing = [];
  let hidden = false;
  let total = 0;
  for (const ing of recipe?.ingredients || []) {
    const prod = productsById.get(ing.ingredientId);
    const name = prod?.name || ing.ingredientName || 'Ingrédient';
    if (!prod || prod.cost_price === null || prod.cost_price === undefined) {
      if (prod && (prod.cost_price === null || prod.cost_price === undefined)) hidden = true;
      else missing.push(name);
      continue;
    }
    const unitCost = num(prod.cost_price);
    if (!(unitCost > 0)) {
      missing.push(name);
      continue;
    }
    total += unitCost * num(ing.quantityRequired);
  }
  if (hidden) return { status: 'hidden' };
  if (missing.length) return { status: 'incomplete', missing };
  const perPortion = roundForCurrency(total / output, currency);
  const dish = productsById.get(recipe?.finished_product_id);
  const price = num(dish?.selling_price);
  const sold = dish && dish.product_type !== 'semi_finished' && price > 0;
  return {
    status: 'ok',
    total,
    perPortion,
    price: sold ? price : null,
    margin: sold ? roundForCurrency(price - perPortion, currency) : null,
    marginRate: sold ? roundForCurrency(price - perPortion, currency) / price : null,
  };
}

/**
 * Nombre de portions faisables avec le stock actuel des ingrédients suivis en direct (affichage seulement).
 * null si un ingrédient n'a pas de stock propre (préparation par recette, sans suivi).
 */
export function feasiblePortions(recipe, productsById) {
  const output = num(recipe?.output_quantity) > 0 ? num(recipe.output_quantity) : 1;
  const ings = recipe?.ingredients || [];
  if (!ings.length) return null;
  let best = Infinity;
  for (const ing of ings) {
    const prod = productsById.get(ing.ingredientId);
    const need = num(ing.quantityRequired);
    if (!prod || prod.inventory_tracking !== 'direct' || !(need > 0)) return null;
    best = Math.min(best, (Math.max(0, num(prod.current_stock)) * output) / need);
  }
  return Number.isFinite(best) ? Math.floor(best + 1e-9) : null;
}

/** Recherche sans accents ni majuscules. */
export function normalizeSearch(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}

// ---------------------------------------------------------------------------------------------
// Lot D (D4) : ingrédients des fiches recettes écrits en texte. Même règle que le serveur
// (src/modules/catalog/recipe-ingredients.ts) : nom connu = sans majuscules ni espaces en trop ;
// nom proche (faute de frappe, accent, pluriel) = « Vouliez-vous dire … ? ».
// ---------------------------------------------------------------------------------------------
export function cleanIngredientName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim();
}
export function ingredientExactKey(name) {
  return cleanIngredientName(name).toLocaleLowerCase('fr');
}
export function ingredientLooseKey(name) {
  return ingredientExactKey(name)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function editDistance(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n) return m;
  if (!m) return n;
  const d = Array.from({ length: n + 1 }, (_, i) => Array.from({ length: m + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[n][m];
}
function singularKey(loose) {
  return loose
    .split(' ')
    .map((w) => (w.length > 3 && /[sx]$/.test(w) ? w.slice(0, -1) : w))
    .join(' ');
}
export function isSimilarIngredientName(typed, existing) {
  const a = ingredientLooseKey(typed);
  const b = ingredientLooseKey(existing);
  if (!a || !b) return false;
  if (a === b) return true;
  const sa = singularKey(a);
  const sb = singularKey(b);
  if (sa === sb) return true;
  const len = Math.min(sa.length, sb.length);
  if (len < 3) return false;
  const max = len <= 4 ? 1 : 2;
  return editDistance(sa, sb) <= max;
}
/** Article le plus proche d'un nom écrit (le moins de différences), ou null. */
export function findSimilarIngredient(typed, candidates) {
  const a = singularKey(ingredientLooseKey(typed));
  let best = null;
  let bestScore = Infinity;
  for (const c of candidates || []) {
    if (!isSimilarIngredientName(typed, c.name)) continue;
    const score = editDistance(a, singularKey(ingredientLooseKey(c.name)));
    if (score < bestScore) {
      best = c;
      bestScore = score;
    }
  }
  return best;
}
/** Suggestions pendant la frappe : noms qui commencent par le texte, puis qui le contiennent (sans accents). */
export function ingredientSuggestions(typed, candidates, limit = 6) {
  const q = ingredientLooseKey(typed);
  if (!q) return [];
  const starts = [];
  const contains = [];
  for (const c of candidates || []) {
    const k = ingredientLooseKey(c.name);
    if (k.startsWith(q) || k.split(' ').some((w) => w.startsWith(q))) starts.push(c);
    else if (k.includes(q)) contains.push(c);
  }
  const byName = (x, y) => String(x.name).localeCompare(String(y.name), 'fr');
  return [...starts.sort(byName), ...contains.sort(byName)].slice(0, limit);
}

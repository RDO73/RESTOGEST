import { createHttpError } from '../sales/payment-calc.js';

/**
 * Lot D (D4) : ingrédients des fiches recettes saisis en texte.
 *
 * Un ingrédient n'est JAMAIS du texte libre : chaque ligne est rattachée à un vrai article du stock
 * (le même pour les ventes, les achats et l'inventaire), sinon le stock, le coût par portion et la
 * marge seraient faux.
 *  - nom connu (sans tenir compte des majuscules ni des espaces en trop) : l'article existant est repris ;
 *  - nom proche d'un article existant (« Ognon » / « Oignon ») : on demande d'abord « Vouliez-vous dire
 *    Oignon ? » ; rien n'est créé tant que la personne n'a pas répondu ;
 *  - nom inconnu : création d'une matière première suivie en stock, à 0, avec une unité obligatoire et
 *    un prix d'achat facultatif (sans prix : « Coût incomplet », jamais une fausse marge).
 * Le même calcul existe côté écran (catalog-helpers.js) pour les suggestions pendant la frappe.
 */

/** Nom affiché : espaces au début et à la fin retirés, espaces multiples réduits à un seul. */
export function cleanIngredientName(name: string): string {
  return String(name || '').replace(/\s+/g, ' ').trim();
}

/** Clé de reconnaissance exacte : sans majuscules ni espaces en trop (les accents comptent). */
export function ingredientExactKey(name: string): string {
  return cleanIngredientName(name).toLocaleLowerCase('fr');
}

/** Clé de ressemblance : en plus, sans accents ni ponctuation. */
export function ingredientLooseKey(name: string): string {
  return ingredientExactKey(name)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Distance d'édition avec inversion de deux lettres voisines (« Oigonn » → 1 pour « Oignon »). */
export function editDistance(a: string, b: string): number {
  const n = a.length;
  const m = b.length;
  if (!n) return m;
  if (!m) return n;
  const d: number[][] = Array.from({ length: n + 1 }, (_, i) => Array.from({ length: m + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[n][m];
}

/** Sans « s » ou « x » final à chaque mot (« Oignons » = « Oignon », « Choux » = « Chou »). */
function singularKey(loose: string): string {
  return loose
    .split(' ')
    .map((w) => (w.length > 3 && /[sx]$/.test(w) ? w.slice(0, -1) : w))
    .join(' ');
}

/** Deux noms différents qui désignent probablement le même produit (faute de frappe, accent, pluriel). */
export function isSimilarIngredientName(typed: string, existing: string): boolean {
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

export interface IngredientCandidate {
  id: string;
  name: string;
  unit: string | null;
  product_type: string;
  is_active: boolean;
}

/** L'article le plus proche (le moins de différences), ou null. */
export function findSimilarIngredient(typed: string, candidates: IngredientCandidate[]): IngredientCandidate | null {
  const a = singularKey(ingredientLooseKey(typed));
  let best: IngredientCandidate | null = null;
  let bestScore = Infinity;
  for (const c of candidates) {
    if (!isSimilarIngredientName(typed, c.name)) continue;
    const score = editDistance(a, singularKey(ingredientLooseKey(c.name)));
    if (score < bestScore) {
      best = c;
      bestScore = score;
    }
  }
  return best;
}

export type RecipeIngredientInput =
  | { ingredientId: string; quantityRequired: number; newIngredient?: undefined }
  | {
      ingredientId?: undefined;
      quantityRequired: number;
      newIngredient: { name: string; unit?: string | null; costPrice?: number | null; confirmedNew?: boolean };
    };

export interface IngredientPlan {
  /** Lignes prêtes : chaque ligne a un article (existant, ou à créer à l'index donné de toCreate). */
  lines: Array<{ ingredientId?: string; createIndex?: number; quantityRequired: number }>;
  toCreate: Array<{ name: string; unit: string; costPrice: number }>;
}

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

const INGREDIENT_TYPES = ['raw_material', 'semi_finished'];

/**
 * Prépare les lignes d'une fiche : reprend les articles existants, refuse ce qui serait faux, et liste
 * les nouveaux ingrédients à créer (dédoublonnés). Ne crée rien : la création se fait ensuite, dans la
 * même transaction que la fiche, pour que tout soit enregistré ou rien.
 */
export async function planRecipeIngredients(
  client: Queryable,
  items: RecipeIngredientInput[],
  opts: { canCreate: boolean; canSetCost: boolean; dishId?: string | null }
): Promise<IngredientPlan> {
  const all = (await client.query(
    `SELECT id, name, unit, product_type, is_active FROM public.products`
  )).rows as IngredientCandidate[];
  const plan: IngredientPlan = { lines: [], toCreate: [] };
  const createdByKey = new Map<string, number>();

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.ingredientId) {
      plan.lines.push({ ingredientId: item.ingredientId, quantityRequired: item.quantityRequired });
      continue;
    }
    const ni = item.newIngredient!;
    const name = cleanIngredientName(ni.name);
    const field = `ingredients.${index}.name`;
    if (!name) throw createHttpError(400, 'Écrivez le nom de l’ingrédient (ex : Tomate).', 'INGREDIENT_NAME_REQUIRED', field);
    if (name.length > 120) throw createHttpError(400, 'Nom d’ingrédient trop long (120 caractères au plus).', 'INGREDIENT_NAME_TOO_LONG', field);
    const key = ingredientExactKey(name);

    // 1. Nom connu : on reprend l'article existant.
    const same = all.filter((p) => ingredientExactKey(p.name) === key);
    const activeIngredient = same.find((p) => p.is_active && INGREDIENT_TYPES.includes(p.product_type));
    if (activeIngredient) {
      if (opts.dishId && activeIngredient.id === opts.dishId) {
        throw createHttpError(400, 'Un plat ne peut pas être son propre ingrédient.', 'RECIPE_SELF_INGREDIENT', field);
      }
      plan.lines.push({ ingredientId: activeIngredient.id, quantityRequired: item.quantityRequired });
      continue;
    }
    const activeOther = same.find((p) => p.is_active);
    if (activeOther) {
      throw createHttpError(
        409,
        `« ${activeOther.name} » est un produit à vendre, pas un ingrédient. Donnez un autre nom à l’ingrédient (ex : « ${activeOther.name} (achat) »).`,
        'INGREDIENT_IS_SOLD_PRODUCT',
        field
      );
    }
    const archived = same.find((p) => !p.is_active);
    if (archived) {
      throw createHttpError(
        409,
        `« ${archived.name} » existe déjà dans les produits archivés. Restaurez-le depuis le catalogue (« Produits archivés »), puis choisissez-le ici.`,
        'ARCHIVED_PRODUCT_EXISTS',
        field
      );
    }

    // Même nouveau nom deux fois dans la fiche : un seul article.
    const already = createdByKey.get(key);
    if (already !== undefined) {
      plan.lines.push({ createIndex: already, quantityRequired: item.quantityRequired });
      continue;
    }

    // 2. Nom proche d'un ingrédient existant : on demande avant de créer quoi que ce soit.
    if (!ni.confirmedNew) {
      const similar = findSimilarIngredient(
        name,
        all.filter((p) => p.is_active && INGREDIENT_TYPES.includes(p.product_type) && p.id !== opts.dishId)
      );
      if (similar) {
        const err = createHttpError(409, `Vouliez-vous dire « ${similar.name} » ?`, 'INGREDIENT_SIMILAR', field) as any;
        err.details = { index, typed: name, suggestion: { id: similar.id, name: similar.name, unit: similar.unit } };
        throw err;
      }
    }

    // 3. Nom inconnu : nouvel ingrédient (matière première suivie en stock).
    if (!opts.canCreate) {
      throw createHttpError(
        403,
        `« ${name} » n’existe pas encore dans le stock, et vous ne pouvez pas créer de produit. Choisissez un ingrédient existant ou demandez au propriétaire.`,
        'INGREDIENT_CREATE_NOT_ALLOWED',
        field
      );
    }
    const unit = cleanIngredientName(ni.unit || '');
    if (!unit) {
      throw createHttpError(400, `Choisissez l’unité de « ${name} » (kg, g, L, pièce…).`, 'INGREDIENT_UNIT_REQUIRED', `ingredients.${index}.unit`);
    }
    if (unit.length > 20) throw createHttpError(400, 'Unité trop longue (20 caractères au plus).', 'INGREDIENT_UNIT_TOO_LONG', `ingredients.${index}.unit`);
    const costPrice = ni.costPrice === null || ni.costPrice === undefined ? 0 : Number(ni.costPrice);
    if (!Number.isFinite(costPrice) || costPrice < 0) {
      throw createHttpError(400, 'Prix d’achat invalide : mettez un nombre, ou laissez vide.', 'INGREDIENT_COST_INVALID', `ingredients.${index}.costPrice`);
    }
    if (costPrice > 0 && !opts.canSetCost) {
      throw createHttpError(
        403,
        'Vous ne pouvez pas fixer le prix d’achat : laissez-le vide, il viendra de la première réception d’achat.',
        'COST_NOT_ALLOWED',
        `ingredients.${index}.costPrice`
      );
    }
    createdByKey.set(key, plan.toCreate.length);
    plan.lines.push({ createIndex: plan.toCreate.length, quantityRequired: item.quantityRequired });
    plan.toCreate.push({ name, unit, costPrice });
  }
  // Un même article une seule fois par fiche (règle existante) : message clair sur la ligne en double.
  const seen = new Set<string>();
  for (let index = 0; index < plan.lines.length; index += 1) {
    const l = plan.lines[index];
    const k = l.ingredientId ? `id:${l.ingredientId}` : `new:${l.createIndex}`;
    if (seen.has(k)) {
      const label = l.ingredientId
        ? all.find((p) => p.id === l.ingredientId)?.name || 'Cet ingrédient'
        : plan.toCreate[l.createIndex!].name;
      throw createHttpError(
        409,
        `« ${label} » est déjà dans la recette : mettez toute la quantité sur une seule ligne.`,
        'RECIPE_INGREDIENT_DUPLICATE',
        `ingredients.${index}.name`
      );
    }
    seen.add(k);
  }
  return plan;
}

/** Crée les nouveaux ingrédients du plan (stock à 0) et renvoie les lignes de la fiche avec leurs articles. */
export async function createPlannedIngredients(
  client: Queryable,
  companyId: string,
  plan: IngredientPlan
): Promise<{ lines: Array<{ ingredientId: string; quantityRequired: number }>; created: any[] }> {
  const created: any[] = [];
  for (const c of plan.toCreate) {
    const r = await client.query(
      `INSERT INTO public.products (
         company_id, category_id, name, sku, product_type, unit,
         selling_price, cost_price, inventory_tracking, min_stock_alert, description, image_url
       ) VALUES ($1, NULL, $2, NULL, 'raw_material', $3, 0, $4, 'direct', 0, NULL, NULL)
       RETURNING *`,
      [companyId, c.name, c.unit, c.costPrice]
    );
    created.push(r.rows[0]);
  }
  return {
    lines: plan.lines.map((l) => ({
      ingredientId: l.ingredientId ?? String(created[l.createIndex!].id),
      quantityRequired: l.quantityRequired,
    })),
    created,
  };
}

import { unitFor } from '../shared/units.js';
import { guard } from '../../auth/guard.js';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middlewares/auth-middleware.js';
import { withTenantContext } from '../../db/tenant-context.js';
import { adminPool } from '../../db/pool.js';
import { writeCatalogAudit, changedFields, productSnapshot } from './catalog-audit.js';
import {
  enforceSubscriptionQuota,
  resolveCompanySubscriptionState,
  withCompanyQuotaLock,
} from '../subscriptions/subscription-guard.service.js';
import { validateProductImageUrl } from '../auth/pin-and-phone.js';
import {
  buildCatalogTemplateCsv,
  buildCatalogTemplateXlsx,
  parseCatalogSpreadsheet,
} from './spreadsheet-import.js';
import { canSeeCostData, hasPermission, maskCostFields } from '../../auth/permissions.js';
import { createPlannedIngredients, planRecipeIngredients, type RecipeIngredientInput } from './recipe-ingredients.js';
import { availabilityColumnsSql, availabilityFields, formatQuantityFr } from '../shared/availability.js';

const PRODUCT_COST_FIELDS = ['cost_price'];
const COST_NOT_ALLOWED_MESSAGE =
  'Vous ne pouvez pas fixer le coût d’achat : il est défini par le propriétaire ou par les réceptions d’achats. Laissez le coût vide.';
const COST_COLUMN_IGNORED_WARNING =
  'Colonne coût ignorée : le coût d’achat est défini par le propriétaire ou par les réceptions d’achats.';

export const catalogRouter = Router();

catalogRouter.use(requireAuth);
// Étape 3 (D1) : chaque route déclare sa règle avec guard() (permissions et lecture seule).

// -------------------------------------------------------------
// CATÉGORIES
// -------------------------------------------------------------
catalogRouter.get('/categories', guard.perm(['catalog:read', 'recipes:read']), async (req, res, next) => {
  try {
    const categories = await withTenantContext(req.auth!, async (client) => {
      const result = await client.query(
        `SELECT c.id, c.name, c.description, c.color, c.sort_order, c.created_at,
                COUNT(p.id)::INT AS products_count
         FROM public.categories c
         LEFT JOIN public.products p ON p.category_id = c.id AND p.is_active = TRUE
         GROUP BY c.id
         ORDER BY c.sort_order ASC, c.name ASC`
      );
      return result.rows;
    });
    res.json({ success: true, data: categories });
  } catch (error) {
    next(error);
  }
});

// Nom de catégorie comparé sans tenir compte des majuscules, des accents ni des espaces au début et à la fin
// (« plats » = « Plats » = « Plâts  »). Contrôle dans le code : aucune contrainte en base.
function categoryKey(name: string): string {
  return name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
}
async function findCategoryNamed(client: { query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> }, name: string, exceptId: string | null) {
  const res = await client.query(`SELECT id, name FROM public.categories WHERE ($1::uuid IS NULL OR id <> $1::uuid)`, [exceptId]);
  const key = categoryKey(name);
  return res.rows.find((row) => categoryKey(String(row.name)) === key) || null;
}
function categoryExistsBody(existingName: string) {
  const message = `La catégorie ${existingName.trim()} existe déjà.`;
  return { success: false, error: { code: 'CATEGORY_NAME_TAKEN', message }, fields: [{ field: 'name', message }] };
}

catalogRouter.post('/categories', guard.perm('catalog:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      name: z.string().trim().min(1).max(100),
      description: z.string().max(400).optional().nullable(),
      // Lot D (D4) : couleur choisie dans la palette (#RRGGBB) ; vide = couleur automatique
      color: z.string().trim().regex(/^(#[0-9a-fA-F]{6})?$/, 'Couleur invalide.').optional().nullable(),
    });
    const data = schema.parse(req.body);

    const category = await withTenantContext(req.auth!, async (client) => {
      const twin = await findCategoryNamed(client, data.name, null);
      if (twin) return { twin };
      const result = await client.query(
        // Lot D (D4) : tant que le restaurant n'a pas rangé ses catégories, ordre alphabétique (0) ;
        // ensuite, une nouvelle catégorie se place à la fin.
        `INSERT INTO public.categories (company_id, name, description, color, sort_order)
         VALUES ($1, $2, $3, $4,
                 (SELECT CASE WHEN COALESCE(MAX(sort_order), 0) > 0 THEN MAX(sort_order) + 1 ELSE 0 END
                  FROM public.categories WHERE company_id = $1))
         RETURNING id, name, description, color, sort_order, created_at`,
        [req.auth!.companyId, data.name, data.description || null, data.color || null]
      );
      return result.rows[0];
    });

    if ('twin' in category && category.twin) {
      res.status(409).json(categoryExistsBody(String(category.twin.name)));
      return;
    }
    await writeCatalogAudit(req, 'catalog.category_created', 'categories', String((category as any).id), null, { name: (category as any).name });
    res.status(201).json({ success: true, data: category });
  } catch (error) {
    next(error);
  }
});

// Lot D (D4) : ordre d'affichage des catégories (caisse, menu QR, catalogue). La liste reçue doit
// contenir exactement les catégories du restaurant ; l'ordre est enregistré 1, 2, 3…
catalogRouter.put('/categories/order', guard.perm('catalog:write'), async (req, res, next) => {
  try {
    const { ids } = z.object({ ids: z.array(z.string().uuid()).min(1).max(500) }).parse(req.body);
    const result = await withTenantContext(req.auth!, async (client) => {
      const cur = await client.query(`SELECT id, name, sort_order FROM public.categories ORDER BY sort_order ASC, name ASC`);
      const known = new Set(cur.rows.map((r: any) => String(r.id)));
      const sent = new Set(ids);
      if (sent.size !== ids.length || sent.size !== known.size || ids.some((id) => !known.has(id))) return { mismatch: true };
      const nameOf = new Map(cur.rows.map((r: any) => [String(r.id), String(r.name)]));
      for (let i = 0; i < ids.length; i += 1) {
        await client.query(`UPDATE public.categories SET sort_order = $2 WHERE id = $1`, [ids[i], i + 1]);
      }
      return {
        before: cur.rows.map((r: any) => String(r.name)).join(', '),
        after: ids.map((id) => nameOf.get(id)).join(', '),
      };
    });
    if ((result as any).mismatch) {
      res.status(409).json({
        success: false,
        error: { code: 'CATEGORY_LIST_CHANGED', message: 'La liste des catégories a changé entre-temps. Rechargez la page puis recommencez.' },
      });
      return;
    }
    const { before, after } = result as { before: string; after: string };
    if (before !== after) await writeCatalogAudit(req, 'catalog.categories_reordered', 'categories', null, { order: before }, { order: after });
    res.json({ success: true, message: 'Ordre des catégories enregistré' });
  } catch (error) {
    next(error);
  }
});

catalogRouter.put('/categories/:id', guard.perm('catalog:write'), async (req, res, next) => {
  try {
    const categoryId = z.string().uuid().parse(req.params.id);
    const schema = z.object({
      name: z.string().trim().min(1).max(100).optional(),
      description: z.string().max(400).optional().nullable(),
      // Lot D (D4) : couleur choisie dans la palette (#RRGGBB) ; vide = couleur automatique
      color: z.string().trim().regex(/^(#[0-9a-fA-F]{6})?$/, 'Couleur invalide.').optional().nullable(),
    });
    const data = schema.parse(req.body);

    const updated = await withTenantContext(req.auth!, async (client) => {
      const curRes = await client.query(
        `SELECT * FROM public.categories WHERE id = $1`,
        [categoryId]
      );
      if (curRes.rows.length === 0) return null;
      const cur = curRes.rows[0];
      if (data.name !== undefined) {
        const twin = await findCategoryNamed(client, data.name, categoryId);
        if (twin) return { twin };
      }
      const result = await client.query(
        `UPDATE public.categories
         SET name = $2, description = $3, color = $4
         WHERE id = $1
         RETURNING id, name, description, color, sort_order, created_at`,
        [
          categoryId,
          data.name !== undefined ? data.name : cur.name,
          data.description !== undefined ? data.description : cur.description,
          data.color !== undefined ? data.color : cur.color,
        ]
      );
      return { ...result.rows[0], __prev: { name: cur.name, description: cur.description, color: cur.color } };
    });

    if (!updated) {
      res.status(404).json({ success: false, error: 'Catégorie introuvable' });
      return;
    }
    if ('twin' in updated && updated.twin) {
      res.status(409).json(categoryExistsBody(String(updated.twin.name)));
      return;
    }
    const { __prev: prevCat, ...categoryRow } = updated as any;
    const catDiff = changedFields(prevCat || {}, categoryRow, ['name', 'description', 'color']);
    if (catDiff) await writeCatalogAudit(req, 'catalog.category_updated', 'categories', categoryId, catDiff.before, catDiff.after);

    res.json({ success: true, message: 'Catégorie mise à jour', data: categoryRow });
  } catch (error) {
    next(error);
  }
});

catalogRouter.delete('/categories/:id', guard.perm('catalog:delete'), async (req, res, next) => {
  try {
    const categoryId = z.string().uuid().parse(req.params.id);

    const outcome = await withTenantContext(req.auth!, async (client) => {
      const existing = await client.query(
        `SELECT id, name FROM public.categories WHERE id = $1`,
        [categoryId]
      );
      if (existing.rows.length === 0) {
        return { found: false as const };
      }
      const linked = await client.query(
        `SELECT COUNT(*)::INT AS cnt FROM public.products WHERE category_id = $1`,
        [categoryId]
      );
      const count = Number(linked.rows[0]?.cnt || 0);
      if (count > 0) {
        return { found: true as const, blockedCount: count };
      }
      await client.query(`DELETE FROM public.categories WHERE id = $1`, [categoryId]);
      return { found: true as const, blockedCount: 0, name: String(existing.rows[0].name) };
    });

    if (!outcome.found) {
      res.status(404).json({ success: false, error: 'Catégorie introuvable' });
      return;
    }
    if (outcome.blockedCount > 0) {
      res.status(409).json({
        success: false,
        error: {
          code: 'CATEGORY_IN_USE',
          message:
            outcome.blockedCount === 1
              ? 'Déplacez ou supprimez d’abord le produit de cette catégorie.'
              : `Déplacez ou supprimez d’abord les ${outcome.blockedCount} produits de cette catégorie.`,
        },
      });
      return;
    }

    await writeCatalogAudit(req, 'catalog.category_deleted', 'categories', categoryId, { name: (outcome as any).name }, null);
    res.json({ success: true, message: 'Catégorie supprimée avec succès.' });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// PRODUITS
// -------------------------------------------------------------
catalogRouter.get('/products', guard.perm(['catalog:read', 'recipes:read']), async (req, res, next) => {
  try {
    const includeInactive = req.query.includeInactive === 'true';
    const sellableOnly = req.query.sellableOnly === 'true';
    const products = await withTenantContext(req.auth!, async (client) => {
      const clauses: string[] = [];
      if (!includeInactive || sellableOnly) {
        clauses.push('p.is_active = TRUE');
      }
      if (sellableOnly) {
        clauses.push(`p.product_type IN ('finished_good', 'service')`);
        clauses.push('p.selling_price > 0');
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const result = await client.query(
        `SELECT p.id, p.category_id, c.name as category_name, c.color as category_color,
                p.name, p.sku, p.product_type, p.unit, p.selling_price, p.cost_price,
                p.inventory_tracking, p.min_stock_alert, p.is_active,
                p.image_url, p.description,
                COALESCE(sl.current_quantity, 0) as current_stock,
                c.sort_order AS category_sort_order,
                -- Lot D (D4) : « Indisponible » et quantité disponible (reste calculé d'après les ventes).
                ${availabilityColumnsSql('p')},
                -- Lot D (D4) : portions faisables d'un plat « par recette », d'après le stock des ingrédients
                -- de sa fiche active (même calcul que le catalogue) ; NULL si un ingrédient n'a pas de stock suivi.
                CASE WHEN p.inventory_tracking = 'recipe_on_sale' THEN (
                  SELECT CASE
                           WHEN COUNT(ri.id) = 0 THEN NULL
                           WHEN BOOL_OR(ing.inventory_tracking <> 'direct' OR ri.quantity_required <= 0) THEN NULL
                           ELSE LEAST(FLOOR(MIN(
                                  GREATEST(COALESCE(isl.current_quantity, 0), 0)
                                  * (CASE WHEN r.output_quantity > 0 THEN r.output_quantity ELSE 1 END)
                                  / NULLIF(ri.quantity_required, 0)) + 0.000000001), 1000000000)::INT
                         END
                  FROM public.recipes r
                  JOIN public.recipe_ingredients ri ON ri.recipe_id = r.id
                  JOIN public.products ing ON ing.id = ri.ingredient_id
                  LEFT JOIN public.stock_levels isl ON isl.product_id = ing.id
                  WHERE r.finished_product_id = p.id AND r.is_active = TRUE
                  GROUP BY r.id
                  LIMIT 1
                ) END AS feasible_portions
         FROM public.products p
         LEFT JOIN public.categories c ON c.id = p.category_id
         LEFT JOIN public.stock_levels sl ON sl.product_id = p.id
         ${whereSql}
         ORDER BY p.name ASC`
      );
      return result.rows.map((row: any) => ({ ...row, ...availabilityFields(row) }));
    });
    const showCost = canSeeCostData(req.auth);
    res.json({ success: true, data: showCost ? products : products.map((p: any) => maskCostFields(p, PRODUCT_COST_FIELDS)) });
  } catch (error) {
    next(error);
  }
});

catalogRouter.post('/products', guard.perm('catalog:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      categoryId: z.string().uuid().optional().nullable(),
      name: z.string().min(1).max(255),
      sku: z.string().max(100).optional().nullable(),
      productType: z.enum(['raw_material', 'semi_finished', 'finished_good', 'service']).default('finished_good'),
      unit: z.string().max(20).default('pièce'),
      sellingPrice: z.number().min(0).default(0),
      costPrice: z.number().min(0).default(0),
      inventoryTracking: z.enum(['direct', 'recipe_on_sale', 'none']).default('direct'),
      minStockAlert: z.number().min(0).default(0),
      description: z.string().max(600).optional().nullable(),
      imageUrl: z.string().optional().nullable(),
      // Lot C : la personne a vu le produit archivé du même nom et choisit d'en créer un nouveau.
      ignoreArchived: z.boolean().optional(),
    });
    const data = schema.parse(req.body);
    // Lot C : un produit archivé porte déjà ce nom → proposer de le restaurer plutôt qu'un doublon.
    if (!data.ignoreArchived) {
      const twin = await withTenantContext(req.auth!, (client) =>
        client.query(
          `SELECT id, name FROM public.products
           WHERE is_active = FALSE AND lower(btrim(name)) = lower(btrim($1))
           ORDER BY updated_at DESC NULLS LAST LIMIT 1`,
          [data.name]
        )
      );
      if (twin.rows.length > 0) {
        const message = `« ${twin.rows[0].name} » existe déjà dans les produits archivés. Vous pouvez le restaurer.`;
        res.status(409).json({
          success: false,
          error: { code: 'ARCHIVED_PRODUCT_EXISTS', message, details: { id: twin.rows[0].id, name: twin.rows[0].name } },
        });
        return;
      }
    }
    // Étape 3 (décision du 14/12/2026) : sans catalog:cost (gérant…), aucun coût ne peut être fixé ;
    // il vient du propriétaire ou des réceptions d'achats.
    if (!canSeeCostData(req.auth) && data.costPrice !== 0) {
      res.status(403).json({
        success: false,
        error: { code: 'COST_NOT_ALLOWED', message: COST_NOT_ALLOWED_MESSAGE },
        fields: [{ field: 'costPrice', message: COST_NOT_ALLOWED_MESSAGE }],
      });
      return;
    }
    const imgCheck = validateProductImageUrl(data.imageUrl);
    if (!imgCheck.valid) {
      res.status(400).json({
        success: false,
        error: { code: 'INVALID_PRODUCT_IMAGE', message: imgCheck.errorMessage }, fields: [{ field: 'imageUrl', message: imgCheck.errorMessage }],
      });
      return;
    }

    const product = await withCompanyQuotaLock(`products:${req.auth!.companyId}`, async () => {
      await enforceSubscriptionQuota(adminPool, req.auth!.companyId, 'products');
      return withTenantContext(req.auth!, async (client) => {
        const result = await client.query(
          `INSERT INTO public.products (
            company_id, category_id, name, sku, product_type, unit,
            selling_price, cost_price, inventory_tracking, min_stock_alert,
            description, image_url
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          RETURNING *`,
          [
            req.auth!.companyId,
            data.categoryId || null,
            data.name.trim(),
            data.sku || null,
            data.productType,
            data.unit,
            data.sellingPrice,
            data.costPrice,
            data.inventoryTracking,
            data.minStockAlert,
            data.description?.trim() || null,
            imgCheck.value,
          ]
        );
        return result.rows[0];
      });
    });

    await writeCatalogAudit(req, 'catalog.product_created', 'products', String(product.id), null, {
      ...productSnapshot(product),
      // Matière première / préparation : jamais vendue, pas de prix dans l'historique.
      ...(['raw_material', 'semi_finished'].includes(product.product_type) ? {} : { selling_price: Number(product.selling_price) }),
    });
    res.status(201).json({
      success: true,
      data: canSeeCostData(req.auth) ? product : maskCostFields(product, PRODUCT_COST_FIELDS),
    });
  } catch (error) {
    next(error);
  }
});

catalogRouter.put('/products/:id', guard.perm('catalog:write'), async (req, res, next) => {
  try {
    const productId = z.string().uuid().parse(req.params.id);
    const schema = z.object({
      categoryId: z.string().uuid().nullable().optional(),
      name: z.string().min(1).max(255).optional(),
      sku: z.string().max(100).nullable().optional(),
      productType: z.enum(['raw_material', 'semi_finished', 'finished_good', 'service']).optional(),
      unit: z.string().max(20).optional(),
      sellingPrice: z.number().min(0).optional(),
      costPrice: z.number().min(0).optional(),
      inventoryTracking: z.enum(['direct', 'recipe_on_sale', 'none']).optional(),
      minStockAlert: z.number().min(0).optional(),
      isActive: z.boolean().optional(),
      description: z.string().max(600).nullable().optional(),
      imageUrl: z.string().nullable().optional(),
    });
    const data = schema.parse(req.body);
    let nextImageUrl: string | null | undefined = undefined;
    if (data.imageUrl !== undefined) {
      const imgCheck = validateProductImageUrl(data.imageUrl);
      if (!imgCheck.valid) {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_PRODUCT_IMAGE', message: imgCheck.errorMessage }, fields: [{ field: 'imageUrl', message: imgCheck.errorMessage }],
        });
        return;
      }
      nextImageUrl = imgCheck.value;
    }

    const updated = await withCompanyQuotaLock(`products:${req.auth!.companyId}`, async () => {
      if (data.isActive === true) {
        const curCheck = await adminPool.query(
          `SELECT is_active FROM public.products WHERE id = $1 AND company_id = $2`,
          [productId, req.auth!.companyId]
        );
        if (curCheck.rows.length > 0 && curCheck.rows[0].is_active === false) {
          await enforceSubscriptionQuota(adminPool, req.auth!.companyId, 'products');
        }
      }
      return withTenantContext(req.auth!, async (client) => {
        const existing = await client.query(`SELECT * FROM public.products WHERE id = $1`, [productId]);
        if (existing.rows.length === 0) return null;
        const cur = existing.rows[0];
        // Archiver (isActive: false) un ingrédient de recette active : même refus que la suppression.
        if (data.isActive === false && cur.is_active !== false) {
          const usedIn = await activeRecipesUsing(client, productId);
          if (usedIn.length > 0) return { usedIn };
        }
        const result = await client.query(
          `UPDATE public.products
           SET category_id = $2,
               name = $3,
               sku = $4,
               product_type = $5,
               unit = $6,
               selling_price = $7,
               cost_price = $8,
               inventory_tracking = $9,
               min_stock_alert = $10,
               is_active = $11,
               description = $12,
               image_url = $13,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            productId,
            data.categoryId !== undefined ? data.categoryId : cur.category_id,
            data.name !== undefined ? data.name.trim() : cur.name,
            data.sku !== undefined ? data.sku : cur.sku,
            data.productType ?? cur.product_type,
            data.unit ?? cur.unit,
            data.sellingPrice !== undefined ? data.sellingPrice : cur.selling_price,
            // Lot C : le PMP n'est plus modifiable depuis la fiche produit (valeur conservée, pour tous) :
            // il suit les réceptions d'achats ; correction manuelle par le propriétaire seul, avec motif
            // (POST /products/:id/cost-correction).
            cur.cost_price,
            data.inventoryTracking ?? cur.inventory_tracking,
            data.minStockAlert !== undefined ? data.minStockAlert : cur.min_stock_alert,
            data.isActive !== undefined ? data.isActive : cur.is_active,
            data.description !== undefined ? (data.description?.trim() || null) : cur.description,
            nextImageUrl !== undefined ? nextImageUrl : cur.image_url,
          ]
        );
        return { ...result.rows[0], __prev: cur };
      });
    });

    if (!updated) {
      res.status(404).json({ success: false, error: 'Produit introuvable' });
      return;
    }
    if (Array.isArray((updated as any).usedIn)) {
      res.status(409).json(usedInRecipeBody((updated as any).usedIn));
      return;
    }
    const { __prev: prevProduct, ...productRow } = updated as any;
    // Le prix de vente a déjà sa ligne « Prix modifié » (déclencheur existant) ; le coût n'est jamais tracé ici.
    const prodDiff = changedFields(productSnapshot(prevProduct || {}), productSnapshot(productRow), [
      'name', 'product_type', 'inventory_tracking', 'unit', 'min_stock_alert', 'is_active',
    ]);
    if (prodDiff) {
      const archived = prodDiff.after.is_active === false;
      const restored = prodDiff.before.is_active === false && prodDiff.after.is_active === true;
      await writeCatalogAudit(req, archived ? 'catalog.product_archived' : restored ? 'catalog.product_restored' : 'catalog.product_updated', 'products', productId,
        { name: prevProduct?.name, ...prodDiff.before }, { name: productRow.name, ...prodDiff.after });
    }

    res.json({
      success: true,
      message: 'Produit mis à jour avec succès',
      data: canSeeCostData(req.auth) ? productRow : maskCostFields(productRow, PRODUCT_COST_FIELDS),
    });
  } catch (error) {
    next(error);
  }
});

// Lot D (D4) : « Indisponible » et « Quantité disponible ». Propriétaire ou gérant (droit catalogue).
//  - unavailable: true  → « Indisponible » jusqu'à « Remettre en vente » (jamais de retour automatique) ;
//  - unavailable: false → « Remettre en vente » ; si la quantité disponible était épuisée, elle est effacée
//    (le produit se vend normalement) ;
//  - availableQuantity: nombre → le reste repart de ce nombre (ventes comptées à partir de maintenant) ;
//    null → nombre effacé, vente normale.
// Ne touche ni au stock, ni aux prix, ni aux ventes déjà faites. Chaque changement va dans l'historique.
catalogRouter.put('/products/:id/availability', guard.perm('catalog:write'), async (req, res, next) => {
  try {
    const productId = z.string().uuid().parse(req.params.id);
    const body = z
      .object({
        unavailable: z.boolean().optional(),
        availableQuantity: z
          .number({ invalid_type_error: 'Écrivez un nombre, par exemple 15.' })
          .min(0, { message: 'La quantité disponible ne peut pas être négative.' })
          .max(1_000_000, { message: 'Quantité disponible trop grande.' })
          .nullable()
          .optional(),
      })
      .refine((b) => b.unavailable !== undefined || b.availableQuantity !== undefined, {
        message: 'Rien à changer.',
      })
      .parse(req.body);
    const describe = (r: any) => {
      const f = availabilityFields(r);
      const availability = f.is_unavailable_manual
        ? 'Indisponible'
        : f.is_unavailable
          ? 'Indisponible (quantité disponible épuisée)'
          : 'En vente';
      return { availability, available_quantity: f.available_remaining };
    };
    const result = await withTenantContext(req.auth!, async (client) => {
      const read = async () =>
        (await client.query(
          `SELECT p.id, p.name, p.product_type, ${availabilityColumnsSql('p')}
           FROM public.products p WHERE p.id = $1`,
          [productId]
        )).rows[0];
      const cur = await read();
      if (!cur) return null;
      if (!['finished_good', 'service'].includes(cur.product_type)) return { notSellable: true, name: cur.name };
      const before = describe(cur);
      const curFields = availabilityFields(cur);
      const sets: string[] = [];
      const values: any[] = [productId];
      if (body.unavailable !== undefined) {
        values.push(body.unavailable);
        sets.push(`is_unavailable = $${values.length}`);
      }
      if (body.availableQuantity !== undefined) {
        if (body.availableQuantity === null) {
          sets.push('available_quantity = NULL', 'available_quantity_set_at = NULL');
        } else {
          values.push(Math.round(body.availableQuantity * 1000) / 1000);
          sets.push(`available_quantity = $${values.length}`, 'available_quantity_set_at = NOW()');
        }
      } else if (body.unavailable === false && curFields.available_remaining !== null && curFields.available_remaining <= 0) {
        // « Remettre en vente » alors que la quantité disponible est épuisée : le nombre est effacé,
        // le produit se vend normalement.
        sets.push('available_quantity = NULL', 'available_quantity_set_at = NULL');
      }
      await client.query(`UPDATE public.products SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1`, values);
      const after = await read();
      return { name: cur.name, before, after: describe(after), fields: availabilityFields(after) };
    });
    if (!result) {
      res.status(404).json({ success: false, error: 'Produit introuvable' });
      return;
    }
    if ((result as any).notSellable) {
      res.status(400).json({
        success: false,
        error: { code: 'NOT_SELLABLE', message: `« ${(result as any).name} » n’est pas un produit vendu : il ne peut pas être mis « Indisponible ».` },
      });
      return;
    }
    const { name, before, after, fields } = result as any;
    if (before.availability !== after.availability || before.available_quantity !== after.available_quantity) {
      await writeCatalogAudit(req, 'catalog.product_availability', 'products', productId,
        { name, ...before }, { name, ...after });
    }
    let message: string;
    if (fields.is_unavailable) {
      message = fields.is_unavailable_manual
        ? `« ${name} » est indisponible. Il revient en vente quand vous cliquez sur « Remettre en vente ».`
        : `« ${name} » est indisponible : la quantité disponible est à 0.`;
    } else if (fields.available_remaining !== null) {
      message = `« ${name} » est en vente : ${formatQuantityFr(fields.available_remaining)} disponibles.`;
    } else {
      message = `« ${name} » est en vente.`;
    }
    res.json({ success: true, message, data: { id: productId, name, ...fields } });
  } catch (error) {
    next(error);
  }
});

// Lot C : correction manuelle du PMP, propriétaire seul, motif obligatoire ; ancienne et nouvelle
// valeur dans l'historique (masquées au gérant, qui ne voit pas les coûts).
catalogRouter.post('/products/:id/cost-correction', guard.owner(), async (req, res, next) => {
  try {
    const productId = z.string().uuid().parse(req.params.id);
    const data = z
      .object({
        costPrice: z.number({ invalid_type_error: 'Indiquez le nouveau PMP.' }).min(0, 'Le PMP ne peut pas être négatif.'),
        reason: z.string().trim().min(4, 'Indiquez le motif de la correction (4 caractères au moins).').max(300),
      })
      .strict()
      .parse(req.body);
    const out = await withTenantContext(req.auth!, async (client) => {
      const cur = await client.query(`SELECT id, name, cost_price FROM public.products WHERE id = $1`, [productId]);
      if (cur.rows.length === 0) return null;
      const upd = await client.query(
        `UPDATE public.products SET cost_price = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [productId, data.costPrice]
      );
      return { before: cur.rows[0], after: upd.rows[0] };
    });
    if (!out) {
      res.status(404).json({ success: false, error: { code: 'PRODUCT_NOT_FOUND', message: 'Produit introuvable.' } });
      return;
    }
    await writeCatalogAudit(req, 'catalog.cost_corrected', 'products', productId,
      { name: out.before.name, cost_price: Number(out.before.cost_price) },
      { name: out.after.name, cost_price: Number(out.after.cost_price), reason: data.reason });
    res.json({ success: true, data: out.after });
  } catch (error) {
    next(error);
  }
});

// Plats (recettes actives) dont ce produit est un ingrédient : lecture seule.
async function activeRecipesUsing(client: { query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> }, productId: string): Promise<string[]> {
  const res = await client.query(
    `SELECT DISTINCT COALESCE(fp.name, r.name) AS dish
     FROM public.recipe_ingredients ri
     JOIN public.recipes r ON r.id = ri.recipe_id AND r.is_active = TRUE
     LEFT JOIN public.products fp ON fp.id = r.finished_product_id
     WHERE ri.ingredient_id = $1 AND r.finished_product_id <> $1
     ORDER BY 1`,
    [productId]
  );
  return res.rows.map((row) => String(row.dish));
}

function usedInRecipeBody(dishes: string[]) {
  return {
    success: false,
    error: {
      code: 'PRODUCT_USED_IN_RECIPE',
      message: `Cet ingrédient est utilisé dans : ${dishes.join(', ')}. Remplacez-le dans la recette avant de le supprimer.`,
    },
  };
}

catalogRouter.delete('/products/:id', guard.perm('catalog:delete'), async (req, res, next) => {
  try {
    const productId = z.string().uuid().parse(req.params.id);

    const outcome = await withTenantContext(req.auth!, async (client) => {
      const existing = await client.query(
        `SELECT id, name, is_active FROM public.products WHERE id = $1`,
        [productId]
      );
      if (existing.rows.length === 0) {
        return { found: false };
      }

      // Ingrédient d'une recette active : refus (lecture seule), sinon la recette pointerait vers un produit
      // archivé et la vente du plat pourrait être bloquée. L'écran fait le même contrôle avant d'appeler.
      const usedIn = await activeRecipesUsing(client, productId);
      if (usedIn.length > 0) return { found: true, usedIn };

      const usageRes = await client.query(
        `SELECT
           (SELECT COUNT(*)::INT FROM public.sale_items WHERE product_id = $1) AS sale_items_cnt,
           (SELECT COUNT(*)::INT FROM public.purchase_items WHERE product_id = $1) AS purchase_items_cnt,
           (SELECT COUNT(*)::INT FROM public.qr_order_items WHERE product_id = $1) AS qr_items_cnt,
           (SELECT COUNT(*)::INT FROM public.stock_movements WHERE product_id = $1) AS stock_mov_cnt,
           (SELECT COUNT(*)::INT FROM public.stock_levels WHERE product_id = $1) AS stock_lvl_cnt,
           (SELECT COUNT(*)::INT FROM public.recipes WHERE finished_product_id = $1) AS recipes_cnt,
           (SELECT COUNT(*)::INT FROM public.recipe_ingredients WHERE ingredient_id = $1) AS recipe_ing_cnt`,
        [productId]
      );
      const u = usageRes.rows[0] || {};
      const dependencies = {
        saleItems: Number(u.sale_items_cnt || 0),
        purchaseItems: Number(u.purchase_items_cnt || 0),
        qrOrderItems: Number(u.qr_items_cnt || 0),
        stockMovements: Number(u.stock_mov_cnt || 0),
        stockLevels: Number(u.stock_lvl_cnt || 0),
        recipes: Number(u.recipes_cnt || 0),
        recipeIngredients: Number(u.recipe_ing_cnt || 0),
      };
      const hasHistory =
        dependencies.saleItems > 0 ||
        dependencies.purchaseItems > 0 ||
        dependencies.qrOrderItems > 0 ||
        dependencies.stockMovements > 0 ||
        dependencies.stockLevels > 0 ||
        dependencies.recipes > 0 ||
        dependencies.recipeIngredients > 0;

      if (hasHistory) {
        await client.query(
          `UPDATE public.products SET is_active = FALSE, updated_at = NOW() WHERE id = $1`,
          [productId]
        );
        return { found: true, mode: 'deactivated' as const, dependencies, name: String(existing.rows[0].name) };
      }

      await client.query(`DELETE FROM public.products WHERE id = $1`, [productId]);
      return { found: true, mode: 'deleted' as const, dependencies, name: String(existing.rows[0].name) };
    });

    if (!outcome.found) {
      res.status(404).json({ success: false, error: 'Produit introuvable' });
      return;
    }
    if ('usedIn' in outcome && outcome.usedIn) {
      res.status(409).json(usedInRecipeBody(outcome.usedIn));
      return;
    }

    await writeCatalogAudit(req, outcome.mode === 'deleted' ? 'catalog.product_deleted' : 'catalog.product_archived', 'products', productId,
      { name: (outcome as any).name }, null);
    res.json({
      success: true,
      message:
        outcome.mode === 'deleted'
          ? 'Produit supprimé et place libérée dans votre quota.'
          : 'Produit archivé (historique conservé) et place libérée dans votre quota.',
      data: { id: productId, mode: outcome.mode, dependencies: outcome.dependencies },
    });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// FICHES TECHNIQUES (RECETTES)
// -------------------------------------------------------------
catalogRouter.get('/recipes', guard.perm(['recipes:read', 'catalog:read']), async (req, res, next) => {
  try {
    const recipes = await withTenantContext(req.auth!, async (client) => {
      const result = await client.query(
        `SELECT r.id, r.finished_product_id, p.name as product_name, r.name as recipe_name,
                r.output_quantity, r.instructions, r.is_active, r.created_at,
                json_agg(json_build_object(
                  'id', ri.id,
                  'ingredientId', ri.ingredient_id,
                  'ingredientName', ing.name,
                  'ingredientActive', ing.is_active,
                  'unit', ing.unit,
                  'costPrice', ing.cost_price,
                  'quantityRequired', ri.quantity_required
                )) FILTER (WHERE ri.id IS NOT NULL) as ingredients
         FROM public.recipes r
         JOIN public.products p ON p.id = r.finished_product_id
         LEFT JOIN public.recipe_ingredients ri ON ri.recipe_id = r.id
         LEFT JOIN public.products ing ON ing.id = ri.ingredient_id
         GROUP BY r.id, p.name
         ORDER BY p.name ASC`
      );
      return result.rows;
    });
    const showRecipeCost = canSeeCostData(req.auth);
    res.json({
      success: true,
      data: showRecipeCost
        ? recipes
        : recipes.map((r: any) => ({
          ...r,
          ingredients: Array.isArray(r.ingredients)
            ? r.ingredients.map((ing: any) => maskCostFields(ing, ['costPrice']))
            : r.ingredients,
        })),
    });
  } catch (error) {
    next(error);
  }
});

/** Vue lisible d'une recette pour l'historique : plat, portions, ingrédients avec quantités, nombre d'étapes. */
async function recipeAuditView(client: { query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> }, recipeId: string): Promise<Record<string, unknown> | null> {
  const r = await client.query(
    `SELECT r.name, r.output_quantity, r.instructions, r.is_active, fp.name AS dish
     FROM public.recipes r
     LEFT JOIN public.products fp ON fp.id = r.finished_product_id
     WHERE r.id = $1`,
    [recipeId]
  );
  const row = r.rows[0];
  if (!row) return null;
  const ings = await client.query(
    `SELECT ing.name, ing.unit, ri.quantity_required
     FROM public.recipe_ingredients ri
     JOIN public.products ing ON ing.id = ri.ingredient_id
     WHERE ri.recipe_id = $1
     ORDER BY ing.name`,
    [recipeId]
  );
  const qty = (v: unknown) => String(Number(v)).replace('.', ',');
  const steps = String(row.instructions || '').split(/\r?\n/).filter((l: string) => l.trim()).length;
  return {
    dish: row.dish,
    name: row.name,
    output_quantity: Number(row.output_quantity),
    ingredients: ings.rows.map((i: any) => `${i.name} ${qty(i.quantity_required)} ${i.unit ? unitFor(i.quantity_required, i.unit) : ''}`.trim()).join(', '),
    steps,
    is_active: row.is_active !== false,
  };
}

// Lot D (D4) : une ligne d'ingrédient est soit un article existant (ingredientId), soit un nom écrit
// (newIngredient) : reconnu, proposé (« Vouliez-vous dire… ? ») ou créé en matière première.
const recipeIngredientItemSchema = z
  .object({
    ingredientId: z.string().uuid().optional(),
    newIngredient: z
      .object({
        name: z.string().max(200),
        unit: z.string().max(40).nullable().optional(),
        costPrice: z.number().min(0).nullable().optional(),
        confirmedNew: z.boolean().optional(),
      })
      .optional(),
    quantityRequired: z.number().positive(),
  })
  .refine((i) => Boolean(i.ingredientId) !== Boolean(i.newIngredient), { message: 'Choisissez ou écrivez un ingrédient.' });

/**
 * Fiche qui peut créer des ingrédients : dans le verrou du quota produits, on vérifie d'abord les noms
 * (lecture seule, refus « Vouliez-vous dire… ? » avant toute écriture), puis le quota pour le nombre
 * d'articles à créer, et seulement ensuite fn() enregistre tout dans une seule transaction.
 * Le quota est lu hors de la transaction (comme pour « Nouveau produit ») : jamais deux connexions
 * imbriquées.
 */
function withIngredientQuota<T>(
  req: any,
  items: Array<{ newIngredient?: unknown }>,
  dishIdOf: (client: any) => Promise<string | null>,
  fn: () => Promise<T>
): Promise<T> {
  if (!items.some((i) => i.newIngredient)) return fn();
  return withCompanyQuotaLock(`products:${req.auth!.companyId}`, async () => {
    const plan = await withTenantContext(req.auth!, async (client) =>
      planRecipeIngredients(client, items as RecipeIngredientInput[], {
        canCreate: hasPermission(req.auth!.permissions as any, 'catalog:write', req.auth!.role),
        canSetCost: canSeeCostData(req.auth),
        dishId: await dishIdOf(client),
      })
    );
    if (plan.toCreate.length > 0) {
      await enforceSubscriptionQuota(adminPool, req.auth!.companyId, 'products', { incrementBy: plan.toCreate.length });
    }
    return fn();
  });
}

/** Journal des ingrédients créés depuis une fiche recette (même ligne que « Produit créé »). */
async function auditCreatedIngredients(req: any, created: any[]): Promise<void> {
  for (const p of created) {
    await writeCatalogAudit(req, 'catalog.product_created', 'products', String(p.id), null, productSnapshot(p));
  }
}

catalogRouter.post('/recipes', guard.perm('recipes:write'), async (req, res, next) => {
  try {
    const schema = z.object({
      finishedProductId: z.string().uuid(),
      name: z.string().min(1).max(255),
      outputQuantity: z.number().positive().default(1),
      instructions: z.string().optional(),
      ingredients: z.array(recipeIngredientItemSchema).min(1),
    });
    const data = schema.parse(req.body);
    const ingredientOpts = {
      canCreate: hasPermission(req.auth!.permissions as any, 'catalog:write', req.auth!.role),
      canSetCost: canSeeCostData(req.auth),
      dishId: data.finishedProductId,
    };

    const recipe = await withIngredientQuota(req, data.ingredients, async () => data.finishedProductId, () => withTenantContext(req.auth!, async (client) => {
      // 0. Lot D (D4) : ingrédients écrits → articles existants ou nouveaux (stock à 0), tout ou rien.
      const plan = await planRecipeIngredients(client, data.ingredients as RecipeIngredientInput[], ingredientOpts);
      const { lines, created } = await createPlannedIngredients(client, req.auth!.companyId, plan);

      // 1. Création de la recette
      const recRes = await client.query(
        `INSERT INTO public.recipes (company_id, finished_product_id, name, output_quantity, instructions)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [req.auth!.companyId, data.finishedProductId, data.name, data.outputQuantity, data.instructions || null]
      );
      const createdRecipe = recRes.rows[0];

      // 2. Insertion des ingrédients (sécurisé par le trigger anti-cycle trg_recipe_ingredients_cycle)
      for (const ing of lines) {
        await client.query(
          `INSERT INTO public.recipe_ingredients (company_id, recipe_id, ingredient_id, quantity_required)
           VALUES ($1, $2, $3, $4)`,
          [req.auth!.companyId, createdRecipe.id, ing.ingredientId, ing.quantityRequired]
        );
      }

      return { ...createdRecipe, __view: await recipeAuditView(client, createdRecipe.id), __created: created, __lines: lines };
    }));

    const { __view: createdView, __created: createdIngredients, __lines: savedLines, ...createdRow } = recipe as any;
    await auditCreatedIngredients(req, createdIngredients);
    await writeCatalogAudit(req, 'catalog.recipe_created', 'recipes', String(createdRow.id), null, createdView);
    res.status(201).json({
      success: true,
      data: { ...createdRow, ingredients: savedLines },
      createdIngredients: createdIngredients.map((p: any) => ({ id: p.id, name: p.name, unit: p.unit })),
    });
  } catch (error) {
    next(error);
  }
});

catalogRouter.put('/recipes/:id', guard.perm('recipes:write'), async (req, res, next) => {
  try {
    const recipeId = z.string().uuid().parse(req.params.id);
    const schema = z.object({
      finishedProductId: z.string().uuid().optional(),
      name: z.string().trim().min(1).max(255).optional(),
      outputQuantity: z.number().positive().optional(),
      instructions: z.string().max(1000).nullable().optional(),
      isActive: z.boolean().optional(),
      ingredients: z.array(recipeIngredientItemSchema).min(1).optional(),
    });
    const data = schema.parse(req.body);

    const updated = await withIngredientQuota(req, data.ingredients || [], async (client: any) => {
      if (data.finishedProductId) return data.finishedProductId;
      const r = await client.query(`SELECT finished_product_id FROM public.recipes WHERE id = $1`, [recipeId]);
      return r.rows[0]?.finished_product_id ?? null;
    }, () => withTenantContext(req.auth!, async (client) => {
      const curRes = await client.query(`SELECT * FROM public.recipes WHERE id = $1`, [recipeId]);
      if (curRes.rows.length === 0) return null;
      const cur = curRes.rows[0];
      const viewBefore = await recipeAuditView(client, recipeId);
      // Lot D (D4) : ingrédients écrits → articles existants ou nouveaux (stock à 0), tout ou rien.
      let lines: Array<{ ingredientId: string; quantityRequired: number }> | null = null;
      let created: any[] = [];
      if (data.ingredients) {
        const plan = await planRecipeIngredients(client, data.ingredients as RecipeIngredientInput[], {
          canCreate: hasPermission(req.auth!.permissions as any, 'catalog:write', req.auth!.role),
          canSetCost: canSeeCostData(req.auth),
          dishId: data.finishedProductId ?? cur.finished_product_id,
        });
        ({ lines, created } = await createPlannedIngredients(client, req.auth!.companyId, plan));
      }

      const recRes = await client.query(
        `UPDATE public.recipes
         SET finished_product_id = $2,
             name = $3,
             output_quantity = $4,
             instructions = $5,
             is_active = $6
         WHERE id = $1
         RETURNING *`,
        [
          recipeId,
          data.finishedProductId ?? cur.finished_product_id,
          data.name ?? cur.name,
          data.outputQuantity ?? cur.output_quantity,
          data.instructions !== undefined ? data.instructions : cur.instructions,
          data.isActive !== undefined ? data.isActive : cur.is_active,
        ]
      );

      if (lines) {
        await client.query(`DELETE FROM public.recipe_ingredients WHERE recipe_id = $1`, [recipeId]);
        for (const ing of lines) {
          await client.query(
            `INSERT INTO public.recipe_ingredients (company_id, recipe_id, ingredient_id, quantity_required)
             VALUES ($1, $2, $3, $4)`,
            [req.auth!.companyId, recipeId, ing.ingredientId, ing.quantityRequired]
          );
        }
      }

      return { ...recRes.rows[0], __before: viewBefore, __after: await recipeAuditView(client, recipeId), __created: created, __lines: lines };
    }));

    if (!updated) {
      res.status(404).json({ success: false, error: 'Fiche recette introuvable' });
      return;
    }
    const { __before: recBefore, __after: recAfter, __created: createdIngredients, __lines: savedLines, ...recipeRow } = updated as any;
    await auditCreatedIngredients(req, createdIngredients || []);
    const recDiff = changedFields(recBefore || {}, recAfter || {}, ['dish', 'name', 'output_quantity', 'ingredients', 'steps', 'is_active']);
    if (recDiff) {
      await writeCatalogAudit(req, 'catalog.recipe_updated', 'recipes', recipeId,
        { dish: recBefore?.dish, ...recDiff.before }, { dish: recAfter?.dish, ...recDiff.after });
    }

    res.json({
      success: true,
      message: 'Fiche recette mise à jour',
      data: savedLines ? { ...recipeRow, ingredients: savedLines } : recipeRow,
      createdIngredients: (createdIngredients || []).map((p: any) => ({ id: p.id, name: p.name, unit: p.unit })),
    });
  } catch (error) {
    next(error);
  }
});

catalogRouter.delete('/recipes/:id', guard.perm('recipes:write'), async (req, res, next) => {
  try {
    const recipeId = z.string().uuid().parse(req.params.id);

    const outcome = await withTenantContext(req.auth!, async (client) => {
      const curRes = await client.query(
        `SELECT id, finished_product_id, name, is_active FROM public.recipes WHERE id = $1`,
        [recipeId]
      );
      if (curRes.rows.length === 0) {
        return { found: false as const };
      }
      const rec = curRes.rows[0];
      const view = await recipeAuditView(client, recipeId);
      const salesRef = await client.query(
        `SELECT
           (SELECT COUNT(*)::INT FROM public.sale_items WHERE product_id = $1) AS sale_cnt,
           (SELECT COUNT(*)::INT FROM public.qr_order_items WHERE product_id = $1) AS qr_cnt`,
        [rec.finished_product_id]
      );
      const linkedCount = Number(salesRef.rows[0]?.sale_cnt || 0) + Number(salesRef.rows[0]?.qr_cnt || 0);

      if (linkedCount > 0) {
        await client.query(`UPDATE public.recipes SET is_active = FALSE WHERE id = $1`, [recipeId]);
        return { found: true as const, mode: 'deactivated' as const, view };
      }

      await client.query(`DELETE FROM public.recipe_ingredients WHERE recipe_id = $1`, [recipeId]);
      await client.query(`DELETE FROM public.recipes WHERE id = $1`, [recipeId]);
      return { found: true as const, mode: 'deleted' as const, view };
    });

    if (!outcome.found) {
      res.status(404).json({ success: false, error: 'Fiche recette introuvable' });
      return;
    }

    await writeCatalogAudit(req, outcome.mode === 'deleted' ? 'catalog.recipe_deleted' : 'catalog.recipe_archived', 'recipes', recipeId,
      outcome.view ? { dish: outcome.view.dish, name: outcome.view.name } : null, null);
    res.json({
      success: true,
      message:
        outcome.mode === 'deactivated'
          ? 'Fiche recette désactivée (produit déjà lié à des ventes historiques conservées).'
          : 'Fiche recette supprimée avec succès.',
      data: { id: recipeId, mode: outcome.mode },
    });
  } catch (error) {
    next(error);
  }
});

// -------------------------------------------------------------
// IMPORT CATALOGUE CSV & EXCEL (.XLSX) : MODÈLES, APERÇU & IMPORT ATOMIQUE
// -------------------------------------------------------------
catalogRouter.get('/import-template.xlsx', guard.perm(['catalog:read', 'recipes:read']), async (req, res, next) => {
  try {
    const cur = await withTenantContext(req.auth!, async (client) => {
      const r = await client.query(`SELECT currency FROM public.companies WHERE id = $1`, [req.auth!.companyId]);
      return r.rows[0]?.currency || 'XOF';
    });
    const buf = buildCatalogTemplateXlsx(cur);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="modele-catalogue-myrestogest.xlsx"');
    res.send(buf);
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/import-template.csv', guard.perm(['catalog:read', 'recipes:read']), async (req, res, next) => {
  try {
    const cur = await withTenantContext(req.auth!, async (client) => {
      const r = await client.query(`SELECT currency FROM public.companies WHERE id = $1`, [req.auth!.companyId]);
      return r.rows[0]?.currency || 'XOF';
    });
    const csv = buildCatalogTemplateCsv(cur);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="modele-catalogue-myrestogest.csv"');
    res.send(csv);
  } catch (error) {
    next(error);
  }
});

const spreadsheetUploadSchema = z.object({
  fileName: z.string().min(1, 'Nom de fichier requis').max(220),
  // 4 Mio en base64 = 5 592 408 caractères (+ marge pour un éventuel préfixe data:)
  contentBase64: z.string().max(5_600_000, 'Fichier trop volumineux (max 4 Mo)'),
});

function decodeBase64FilePayload(rawBase64: string): Buffer {
  const cleaned = rawBase64.includes(',') ? rawBase64.slice(rawBase64.indexOf(',') + 1) : rawBase64;
  return Buffer.from(cleaned.trim(), 'base64');
}

catalogRouter.post('/import/preview', guard.perm('catalog:write'), async (req, res, next) => {
  try {
    const { fileName, contentBase64 } = spreadsheetUploadSchema.parse(req.body);
    const fileBuf = decodeBase64FilePayload(contentBase64);

    const { existingNames, activeCount } = await withTenantContext(req.auth!, async (client) => {
      const prodRes = await client.query(
        `SELECT name FROM public.products WHERE company_id = $1 AND is_active = TRUE`,
        [req.auth!.companyId]
      );
      return {
        existingNames: prodRes.rows.map((r: any) => String(r.name || '')),
        activeCount: prodRes.rows.length,
      };
    });
    // Lu hors de la transaction locataire : sous PGlite (connexion unique) un appel à adminPool
    // pendant withTenantContext provoquait un interblocage, et sous PostgreSQL il mobilisait une
    // seconde connexion inutilement.
    const subState = await resolveCompanySubscriptionState(adminPool, req.auth!.companyId);

    let parsed;
    try {
      parsed = parseCatalogSpreadsheet({
        fileName,
        buffer: fileBuf,
        existingProductNames: existingNames,
        ignoreCost: !canSeeCostData(req.auth),
      });
    } catch (parseErr: any) {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_IMPORT_FILE',
          message: parseErr?.message || 'Fichier d’import invalide.',
        },
        fields: [{ field: 'file', message: parseErr?.message || 'Fichier d’import invalide.' }],
      });
      return;
    }

    const newRows = parsed.rows.filter((r) => !r.isDuplicate);
    const duplicateRows = parsed.rows.filter((r) => r.isDuplicate);
    const remainingQuota = Math.max(0, subState.quotas.maxProducts - activeCount);
    const exceedsQuota = newRows.length > remainingQuota;

    res.json({
      success: true,
      data: {
        format: parsed.format,
        totalRows: parsed.rows.length,
        validNewCount: newRows.length,
        duplicateCount: duplicateRows.length,
        errorCount: parsed.errors.length,
        hasBlockingErrors: parsed.errors.length > 0 || exceedsQuota,
        quota: {
          planCode: subState.planCode,
          planName: subState.planName,
          currentProducts: activeCount,
          maxProducts: subState.quotas.maxProducts,
          remainingProducts: remainingQuota,
          exceedsQuota,
        },
        errors: parsed.errors,
        rows: parsed.rows,
        costColumnIgnored: parsed.costColumnIgnored === true,
        warnings: parsed.costColumnIgnored ? [COST_COLUMN_IGNORED_WARNING] : [],
      },
    });
  } catch (error) {
    next(error);
  }
});

catalogRouter.post('/import/commit', guard.perm('catalog:write'), async (req, res, next) => {
  try {
    const schema = spreadsheetUploadSchema.extend({
      allowSkipInvalidLines: z.boolean().optional(),
    });
    const { fileName, contentBase64, allowSkipInvalidLines } = schema.parse(req.body);
    const fileBuf = decodeBase64FilePayload(contentBase64);

    const outcome = await withCompanyQuotaLock(`products:${req.auth!.companyId}`, async () => {
      return withTenantContext(req.auth!, async (client) => {
        const prodRes = await client.query(
          `SELECT name FROM public.products WHERE company_id = $1 AND is_active = TRUE`,
          [req.auth!.companyId]
        );
        let parsed;
        try {
          parsed = parseCatalogSpreadsheet({
            fileName,
            buffer: fileBuf,
            existingProductNames: prodRes.rows.map((r: any) => String(r.name || '')),
            ignoreCost: !canSeeCostData(req.auth),
          });
        } catch (parseErr: any) {
          const err: any = new Error(parseErr?.message || 'Fichier d’import invalide.');
          err.statusCode = 400;
          err.code = 'INVALID_IMPORT_FILE';
          throw err;
        }

        if (parsed.errors.length > 0 && !allowSkipInvalidLines) {
          const err: any = new Error(
            `Rien n’a été importé : ${parsed.errors.length > 1 ? `${parsed.errors.length} lignes sont à corriger` : '1 ligne est à corriger'} (ex. ${parsed.errors[0].message})`
          );
          err.statusCode = 400;
          err.code = 'IMPORT_HAS_LINE_ERRORS';
          throw err;
        }

        const toCreate = parsed.rows.filter((r) => !r.isDuplicate);
        if (toCreate.length === 0) {
          return {
            createdCount: 0,
            skippedDuplicates: parsed.rows.filter((r) => r.isDuplicate).length,
            skippedErrors: parsed.errors.length,
            createdCategories: 0,
          };
        }

        // Vérification atomique du quota global avant toute insertion
        await enforceSubscriptionQuota(client, req.auth!.companyId, 'products', {
          ownerUserId: req.auth!.userId,
          incrementBy: toCreate.length,
        });

        const catRes = await client.query(
          `SELECT id, name FROM public.categories WHERE company_id = $1`,
          [req.auth!.companyId]
        );
        const catMap = new Map<string, string>();
        for (const c of catRes.rows) {
          catMap.set(categoryKey(String(c.name || '')), c.id);
        }

        let createdCategories = 0;
        for (const item of toCreate) {
          let categoryId: string | null = null;
          if (item.category) {
            const key = categoryKey(item.category);
            if (catMap.has(key)) {
              categoryId = catMap.get(key)!;
            } else {
              const insCat = await client.query(
                `INSERT INTO public.categories (company_id, name)
                 VALUES ($1, $2)
                 RETURNING id`,
                [req.auth!.companyId, item.category.trim()]
              );
              categoryId = insCat.rows[0].id;
              catMap.set(key, categoryId!);
              createdCategories++;
            }
          }

          await client.query(
            `INSERT INTO public.products (
               company_id, category_id, name, product_type, inventory_tracking,
               unit, selling_price, cost_price, min_stock_alert, description, is_active
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE)`,
            [
              req.auth!.companyId,
              categoryId,
              item.name,
              item.productType,
              item.inventoryTracking,
              item.unit,
              item.sellingPrice,
              item.costPrice,
              item.minStockAlert,
              item.description,
            ]
          );
        }

        return {
          createdCount: toCreate.length,
          skippedDuplicates: parsed.rows.filter((r) => r.isDuplicate).length,
          skippedErrors: parsed.errors.length,
          createdCategories,
          costColumnIgnored: parsed.costColumnIgnored === true,
        };
      });
    });

    if (outcome.createdCount > 0) {
      await writeCatalogAudit(req, 'catalog.products_imported', 'products', null, null, { count: outcome.createdCount });
    }
    res.status(201).json({
      success: true,
      message: `${outcome.createdCount > 1 ? `${outcome.createdCount} produits importés` : `${outcome.createdCount} produit importé`}${outcome.skippedDuplicates > 0 ? ` (${outcome.skippedDuplicates > 1 ? `${outcome.skippedDuplicates} déjà présents, ignorés` : '1 déjà présent, ignoré'})` : ''}.${outcome.costColumnIgnored ? ' Colonne coût ignorée.' : ''}`,
      data: outcome,
    });
  } catch (error) {
    next(error);
  }
});

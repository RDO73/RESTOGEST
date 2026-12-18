import { describe, expect, it } from 'vitest';
// @ts-expect-error module JavaScript du navigateur, sans types
import * as h from '../src/public/js/catalog-helpers.js';

const prod = (o: any) => ({ is_active: true, inventory_tracking: 'direct', ...o });
const poulet = prod({ id: 'p', name: 'Poulet', product_type: 'raw_material', cost_price: '40000', current_stock: '5' });
const oignon = prod({ id: 'o', name: 'Oignon', product_type: 'raw_material', cost_price: '0', current_stock: '3' });
const riz = prod({ id: 'r', name: 'Riz', product_type: 'raw_material', cost_price: '9000', current_stock: '10' });
const yassa = prod({ id: 'y', name: 'Poulet Yassa', product_type: 'finished_good', inventory_tracking: 'recipe_on_sale', selling_price: '60000' });
const recipe = {
  finished_product_id: 'y',
  output_quantity: '4',
  ingredients: [
    { ingredientId: 'p', quantityRequired: '1' },
    { ingredientId: 'o', quantityRequired: '0.5' },
    { ingredientId: 'r', quantityRequired: '1' },
  ],
};

describe('lot B : règles d’affichage du catalogue', () => {
  it('« Produit fini » : plats par recette et préparations, jamais un produit vendu en direct ni une matière première', () => {
    expect(h.isRecipeDish(yassa)).toBe(true);
    expect(h.isRecipeDish(prod({ product_type: 'semi_finished' }))).toBe(true);
    expect(h.isRecipeDish(prod({ product_type: 'finished_good', inventory_tracking: 'direct' }))).toBe(false);
    expect(h.isRecipeDish(poulet)).toBe(false);
    expect(h.isRecipeDish({ ...yassa, is_active: false })).toBe(false);
  });

  it('coût incomplet si un ingrédient n’a aucun prix d’achat : ni coût ni marge', () => {
    const c = h.recipeCost(recipe, new Map([poulet, oignon, riz, yassa].map((x) => [x.id, x])));
    expect(c).toEqual({ status: 'incomplete', missing: ['Oignon'] });
  });

  it('coût par portion et marge (affichage)', () => {
    const map = new Map([poulet, { ...oignon, cost_price: '8000' }, riz, yassa].map((x) => [x.id, x]));
    const c = h.recipeCost(recipe, map);
    expect(c.status).toBe('ok');
    expect(c.perPortion).toBe(13250); // (40 000 + 4 000 + 9 000) / 4
    expect(c.margin).toBe(46750);
    expect(Math.round(c.marginRate * 100)).toBe(78);
  });

  it('lot C : marge calculée sur le coût arrondi affiché (FCFA et GNF)', () => {
    // Café Touba Épicé : coût 212,5 → « 213 FCFA », prix 800 → marge 587 (et non 588).
    const cafe = prod({ id: 'cafe', name: 'Café Touba', product_type: 'finished_good', selling_price: '800' });
    const grain = prod({ id: 'g', name: 'Café', cost_price: '425' });
    const rec = { finished_product_id: 'cafe', output_quantity: '2', ingredients: [{ ingredientId: 'g', quantityRequired: '1' }] };
    for (const cur of ['XOF', 'GNF']) {
      const c = h.recipeCost(rec, new Map([cafe, grain].map((x) => [x.id, x])), cur);
      expect(c.perPortion).toBe(213);
      expect(c.margin).toBe(587);
      expect(c.perPortion + c.margin).toBe(800);
      expect(Math.round(c.marginRate * 100)).toBe(73); // 587 / 800
    }
  });

  it('coûts masqués (droit « prix de revient » absent) : rien n’est calculé', () => {
    const map = new Map([{ ...poulet, cost_price: null }, oignon, riz, yassa].map((x) => [x.id, x]));
    expect(h.recipeCost(recipe, map).status).toBe('hidden');
  });

  it('portions faisables selon le stock des ingrédients', () => {
    const map = new Map([poulet, oignon, riz, yassa].map((x) => [x.id, x]));
    expect(h.feasiblePortions(recipe, map)).toBe(20); // poulet 5 × 4
    const sauce = prod({ id: 's', product_type: 'semi_finished', inventory_tracking: 'recipe_on_sale' });
    map.set('s', sauce);
    expect(h.feasiblePortions({ ...recipe, ingredients: [...recipe.ingredients, { ingredientId: 's', quantityRequired: '1' }] }, map)).toBeNull();
  });

  it('unités en français et type de catégorie déduit des produits', () => {
    expect(h.unitLabel('unit')).toBe('pièce');
    expect(h.unitLabel('kg')).toBe('kg');
    expect(h.UNIT_OPTIONS).toContain('sac'); // riz, oignon, farine… très utilisé en Guinée et au Sénégal
    const list = [poulet, oignon, { ...yassa, category_id: 'plats' }].map((x, i) => (i < 2 ? { ...x, category_id: 'ing' } : x));
    expect(h.categoryKind('ing', list)).toBe('stock');
    expect(h.categoryKind('plats', list)).toBe('sale');
    expect(h.categoryKind('vide', list)).toBe('empty');
  });
});

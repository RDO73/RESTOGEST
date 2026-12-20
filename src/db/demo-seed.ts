import { describeErrorForLog } from './pg-resilience.js';
import crypto from 'node:crypto';
import { adminPool } from './pool.js';
import { setAuditActor } from './audit-context.js';
import { config } from '../config/env.js';
import { isTokenRevoked } from '../auth/jwt.js';

export const DEMO_TENANT_ID = '00000000-0000-4000-8000-000000000001';
export const DEMO_USER_ID = '00000000-0000-4000-8000-000000000002';
export const DEMO_ROLE_ID = '00000000-0000-4000-8000-000000000003';
export const DEMO_EMAIL = 'demo@restogest.sn';
export const DEMO_FULL_NAME = 'Chef Amadou';
export const DEMO_COMPANY_NAME = 'Le Palais Gourmand (Démo)';

export const DEMO_CAT_BOISSONS = '00000000-0000-4000-8000-000000000011';
export const DEMO_CAT_PATISSERIE = '00000000-0000-4000-8000-000000000012';
export const DEMO_CAT_ING = '00000000-0000-4000-8000-000000000013';
export const DEMO_CAT_PLATS = '00000000-0000-4000-8000-000000000014';
export const DEMO_CAT_DESSERTS = '00000000-0000-4000-8000-000000000015';

export const DEMO_PROD_GRAIN = '00000000-0000-4000-8000-000000000021';
export const DEMO_PROD_FARINE = '00000000-0000-4000-8000-000000000022';
export const DEMO_PROD_SUCRE = '00000000-0000-4000-8000-000000000023';
export const DEMO_PROD_ESPRESSO = '00000000-0000-4000-8000-000000000024';
export const DEMO_PROD_CROISSANT = '00000000-0000-4000-8000-000000000025';
export const DEMO_PROD_BEURRE = '00000000-0000-4000-8000-000000000026';
export const DEMO_PROD_RIZ = '00000000-0000-4000-8000-000000000027';
export const DEMO_PROD_BISSAP_SEC = '00000000-0000-4000-8000-000000000028';
export const DEMO_PROD_THIEB = '00000000-0000-4000-8000-000000000029';
export const DEMO_PROD_YASSA = '00000000-0000-4000-8000-00000000002a';
export const DEMO_PROD_MAFE = '00000000-0000-4000-8000-00000000002b';
export const DEMO_PROD_CAPITAINE = '00000000-0000-4000-8000-00000000002c';
export const DEMO_PROD_PAIN_CHOC = '00000000-0000-4000-8000-00000000002d';
export const DEMO_PROD_BRIOCHE = '00000000-0000-4000-8000-00000000002e';
export const DEMO_PROD_TARTE_MANGUE = '00000000-0000-4000-8000-00000000002f';
export const DEMO_PROD_ECLAIR = '00000000-0000-4000-8000-000000000061';
export const DEMO_PROD_CAFE_TOUBA = '00000000-0000-4000-8000-000000000062';
export const DEMO_PROD_BISSAP = '00000000-0000-4000-8000-000000000063';
export const DEMO_PROD_GINGEMBRE = '00000000-0000-4000-8000-000000000064';

export const DEMO_RECIPE_ESPRESSO = '00000000-0000-4000-8000-000000000031';
export const DEMO_RECIPE_TOUBA = '00000000-0000-4000-8000-000000000032';
export const DEMO_RECIPE_BISSAP = '00000000-0000-4000-8000-000000000033';
export const DEMO_SUPPLIER_ID = '00000000-0000-4000-8000-000000000041';
export const DEMO_PURCHASE_ID = '00000000-0000-4000-8000-000000000042';
export const DEMO_CASH_SESSION_ID = '00000000-0000-4000-8000-000000000051';

/** Catégories officielles de la démo (5). */
export const DEMO_CATEGORIES: ReadonlyArray<{ id: string; name: string; description: string }> = [
  { id: DEMO_CAT_BOISSONS, name: 'Boissons & Jus', description: 'Cafés, infusions et jus naturels sénégalais' },
  { id: DEMO_CAT_PATISSERIE, name: 'Pâtisseries & Viennoiseries', description: 'Viennoiseries pur beurre et fournées du matin' },
  { id: DEMO_CAT_ING, name: 'Matières Premières', description: 'Ingrédients de torréfaction, laboratoire et cuisine' },
  { id: DEMO_CAT_PLATS, name: 'Plats Traditionnels', description: 'Spécialités chaudes du Sénégal et de la Guinée' },
  { id: DEMO_CAT_DESSERTS, name: 'Desserts Maison', description: 'Tartelettes, éclairs et douceurs sucrées' },
];

export interface DemoCatalogProduct {
  id: string;
  category_id: string;
  name: string;
  product_type: 'raw_material' | 'finished_good';
  unit: string;
  selling_price: number;
  cost_price: number;
  inventory_tracking: 'direct' | 'recipe_on_sale' | 'none';
  min_stock_alert: number;
  description: string;
}

/**
 * Catalogue officiel de la démo : 19 produits = 6 matières premières (non vendables, prix 0)
 * + 13 produits finis vendables. Source unique pour l'amorçage ET la réinitialisation.
 */
export const DEMO_CATALOG: ReadonlyArray<DemoCatalogProduct> = [
  { id: DEMO_PROD_GRAIN, category_id: DEMO_CAT_ING, name: 'Grains Café Arabica', product_type: 'raw_material', unit: 'kg', selling_price: 0, cost_price: 8000, inventory_tracking: 'direct', min_stock_alert: 2, description: 'Café torréfié en grains pour espresso et café touba' },
  { id: DEMO_PROD_FARINE, category_id: DEMO_CAT_ING, name: 'Farine Pâtissière T55', product_type: 'raw_material', unit: 'kg', selling_price: 0, cost_price: 600, inventory_tracking: 'direct', min_stock_alert: 5, description: 'Farine boulangère et pâtissière' },
  { id: DEMO_PROD_SUCRE, category_id: DEMO_CAT_ING, name: 'Sucre Fin', product_type: 'raw_material', unit: 'kg', selling_price: 0, cost_price: 750, inventory_tracking: 'direct', min_stock_alert: 5, description: 'Sucre cristallisé fin pour laboratoire' },
  { id: DEMO_PROD_ESPRESSO, category_id: DEMO_CAT_BOISSONS, name: 'Café Espresso', product_type: 'finished_good', unit: 'tasse', selling_price: 1500, cost_price: 170, inventory_tracking: 'recipe_on_sale', min_stock_alert: 0, description: 'Espresso serré extrait à 9 bars' },
  { id: DEMO_PROD_CROISSANT, category_id: DEMO_CAT_PATISSERIE, name: 'Croissant Pur Beurre', product_type: 'finished_good', unit: 'pièce', selling_price: 900, cost_price: 350, inventory_tracking: 'direct', min_stock_alert: 10, description: 'Feuilletage croustillant au beurre gastronomique' },
  { id: DEMO_PROD_BEURRE, category_id: DEMO_CAT_ING, name: 'Beurre Gastronomique 82%', product_type: 'raw_material', unit: 'kg', selling_price: 0, cost_price: 4500, inventory_tracking: 'direct', min_stock_alert: 4, description: 'Beurre de tourage et pâtisserie' },
  { id: DEMO_PROD_RIZ, category_id: DEMO_CAT_ING, name: 'Riz Parfumé Brisé', product_type: 'raw_material', unit: 'kg', selling_price: 0, cost_price: 550, inventory_tracking: 'direct', min_stock_alert: 10, description: 'Riz brisé deux fois pour thiéboudienne' },
  { id: DEMO_PROD_BISSAP_SEC, category_id: DEMO_CAT_ING, name: 'Fleurs de Bissap Séchées', product_type: 'raw_material', unit: 'kg', selling_price: 0, cost_price: 2200, inventory_tracking: 'direct', min_stock_alert: 2, description: 'Calices d’hibiscus sélectionnés du Sénégal' },
  { id: DEMO_PROD_THIEB, category_id: DEMO_CAT_PLATS, name: 'Thiéboudienne Royal', product_type: 'finished_good', unit: 'plat', selling_price: 3500, cost_price: 1450, inventory_tracking: 'none', min_stock_alert: 0, description: 'Riz au poisson thiof frais, légumes du marché et tamarin' },
  { id: DEMO_PROD_YASSA, category_id: DEMO_CAT_PLATS, name: 'Yassa Poulet Braisé', product_type: 'finished_good', unit: 'plat', selling_price: 3000, cost_price: 1200, inventory_tracking: 'none', min_stock_alert: 0, description: 'Poulet mariné au citron vert, oignons confits et riz parfumé' },
  { id: DEMO_PROD_MAFE, category_id: DEMO_CAT_PLATS, name: 'Mafé Bœuf Maison', product_type: 'finished_good', unit: 'plat', selling_price: 3200, cost_price: 1300, inventory_tracking: 'none', min_stock_alert: 0, description: 'Mijoté de bœuf tendre à la pâte d’arachide grillée' },
  { id: DEMO_PROD_CAPITAINE, category_id: DEMO_CAT_PLATS, name: 'Brochettes de Capitaine', product_type: 'finished_good', unit: 'plat', selling_price: 4000, cost_price: 1700, inventory_tracking: 'none', min_stock_alert: 0, description: 'Brochettes grillées sauce verte citronnée & alloco' },
  { id: DEMO_PROD_PAIN_CHOC, category_id: DEMO_CAT_PATISSERIE, name: 'Pain au Chocolat', product_type: 'finished_good', unit: 'pièce', selling_price: 1000, cost_price: 390, inventory_tracking: 'none', min_stock_alert: 0, description: 'Double barre de chocolat noir 70 %' },
  { id: DEMO_PROD_BRIOCHE, category_id: DEMO_CAT_PATISSERIE, name: 'Brioche Dorée Maison', product_type: 'finished_good', unit: 'pièce', selling_price: 1200, cost_price: 420, inventory_tracking: 'none', min_stock_alert: 0, description: 'Brioche moelleuse à la fleur d’oranger' },
  { id: DEMO_PROD_TARTE_MANGUE, category_id: DEMO_CAT_DESSERTS, name: 'Tartelette Mangue Passion', product_type: 'finished_good', unit: 'pièce', selling_price: 1800, cost_price: 620, inventory_tracking: 'none', min_stock_alert: 0, description: 'Pâte sucrée amande, crémeux passion et mangue fraîche' },
  { id: DEMO_PROD_ECLAIR, category_id: DEMO_CAT_DESSERTS, name: 'Éclair au Chocolat', product_type: 'finished_good', unit: 'pièce', selling_price: 1500, cost_price: 520, inventory_tracking: 'none', min_stock_alert: 0, description: 'Pâte à choux garnie crème pâtissière cacao' },
  { id: DEMO_PROD_CAFE_TOUBA, category_id: DEMO_CAT_BOISSONS, name: 'Café Touba Épicé', product_type: 'finished_good', unit: 'tasse', selling_price: 800, cost_price: 180, inventory_tracking: 'recipe_on_sale', min_stock_alert: 0, description: 'Infusion traditionnelle au poivre de Selim (djar)' },
  { id: DEMO_PROD_BISSAP, category_id: DEMO_CAT_BOISSONS, name: 'Jus de Bissap Frais', product_type: 'finished_good', unit: 'bouteille', selling_price: 1000, cost_price: 260, inventory_tracking: 'recipe_on_sale', min_stock_alert: 0, description: 'Boisson fraîche hibiscus infusée à la menthe' },
  { id: DEMO_PROD_GINGEMBRE, category_id: DEMO_CAT_BOISSONS, name: 'Jus de Gingembre Citron', product_type: 'finished_good', unit: 'bouteille', selling_price: 1000, cost_price: 290, inventory_tracking: 'none', min_stock_alert: 0, description: 'Gingembre pressé tonifiant avec touche de citron' },
];

export const DEMO_SEED_PRODUCT_IDS: string[] = DEMO_CATALOG.map((p) => p.id);
/** Nombre de produits vendables attendus au POS et au menu QR (produits finis à prix > 0). */
export const DEMO_SELLABLE_PRODUCT_COUNT = DEMO_CATALOG.filter(
  (p) => p.product_type === 'finished_good' && p.selling_price > 0
).length;

const DEMO_RECIPES: ReadonlyArray<{ id: string; product_id: string; name: string; instructions: string }> = [
  { id: DEMO_RECIPE_ESPRESSO, product_id: DEMO_PROD_ESPRESSO, name: 'Extraction Espresso 20g', instructions: '1 tasse espresso standard (20g de café moulu)' },
  { id: DEMO_RECIPE_TOUBA, product_id: DEMO_PROD_CAFE_TOUBA, name: 'Infusion Café Touba (25g)', instructions: '25g de café épicé par tasse' },
  { id: DEMO_RECIPE_BISSAP, product_id: DEMO_PROD_BISSAP, name: 'Bouteille Bissap 33cl', instructions: '50g fleurs de bissap + 40g sucre fin par bouteille' },
];

const DEMO_RECIPE_INGREDIENTS: ReadonlyArray<{ recipe_id: string; ingredient_id: string; qty: number }> = [
  { recipe_id: DEMO_RECIPE_ESPRESSO, ingredient_id: DEMO_PROD_GRAIN, qty: 0.02 },
  { recipe_id: DEMO_RECIPE_TOUBA, ingredient_id: DEMO_PROD_GRAIN, qty: 0.025 },
  { recipe_id: DEMO_RECIPE_BISSAP, ingredient_id: DEMO_PROD_BISSAP_SEC, qty: 0.05 },
  { recipe_id: DEMO_RECIPE_BISSAP, ingredient_id: DEMO_PROD_SUCRE, qty: 0.04 },
];

const DEMO_PASSWORD_HASH_PLACEHOLDER =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$abcdefghijklmnopqrstuvwxyz1234567890';

export interface StatelessHydrationContext {
  tokenHash: string;
  companyId: string;
  tenantId?: string;
  userId?: string;
  role?: string;
  email?: string;
  fullName?: string;
  companyName?: string;
  businessType?: 'restaurant' | 'pastry_shop' | 'both';
  currency?: string;
  isDemo?: boolean;
}

function createSessionAuthError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'P0001';
  return err;
}

let demoSeedMutex: Promise<void> = Promise.resolve();
let standardHydrateMutex: Promise<void> = Promise.resolve();

// Cache mémoire court des sessions déjà présentes en base (évite la sérialisation sur adminPool lors de requêtes parallèles)
const hydratedSessions = new Map<string, number>();
const HYDRATION_CACHE_TTL_MS = 60_000;
let demoEnvironmentSeeded = false;

export function clearHydrationCaches(): void {
  hydratedSessions.clear();
  demoEnvironmentSeeded = false;
}

export function evictHydratedSession(tokenHash: string): void {
  hydratedSessions.delete(tokenHash);
}

function isSessionCachedAsHydrated(tokenHash?: string): boolean {
  if (!tokenHash) return false;
  const ts = hydratedSessions.get(tokenHash);
  if (!ts) return false;
  if (Date.now() - ts > HYDRATION_CACHE_TTL_MS) {
    hydratedSessions.delete(tokenHash);
    return false;
  }
  return true;
}

function markSessionHydrated(tokenHash?: string): void {
  if (!tokenHash) return;
  hydratedSessions.set(tokenHash, Date.now());
  if (hydratedSessions.size > 500) {
    const oldest = hydratedSessions.keys().next().value;
    if (oldest) hydratedSessions.delete(oldest);
  }
}

function runSerialized(mutex: 'demo' | 'standard', task: () => Promise<void>): Promise<void> {
  const prev = mutex === 'demo' ? demoSeedMutex : standardHydrateMutex;
  const next = prev.then(task, task);
  if (mutex === 'demo') {
    demoSeedMutex = next.catch(() => {});
  } else {
    standardHydrateMutex = next.catch(() => {});
  }
  return next;
}

/**
 * Initialise de façon déterministe et idempotente l'établissement démo,
 * ses produits, sa recette Espresso, son achat reçu PMP, sa caisse ouverte et sa session.
 */
export async function ensureDemoEnvironment(tokenHash?: string): Promise<void> {
  if (tokenHash && isTokenRevoked(tokenHash)) {
    throw createSessionAuthError('Authentification refusée : session invalide, expirée ou révoquée');
  }
  if (demoEnvironmentSeeded && isSessionCachedAsHydrated(tokenHash)) {
    return;
  }

  return runSerialized('demo', async () => {
    if (tokenHash && isTokenRevoked(tokenHash)) {
      throw createSessionAuthError('Authentification refusée : session invalide, expirée ou révoquée');
    }

    if (demoEnvironmentSeeded && isSessionCachedAsHydrated(tokenHash)) {
      return;
    }

    if (tokenHash) {
      const tokRes = await adminPool.query(
        'SELECT revoked_at FROM public.user_sessions WHERE token_hash = $1',
        [tokenHash]
      );
      if (tokRes.rows[0]?.revoked_at) {
        evictHydratedSession(tokenHash);
        throw createSessionAuthError('Authentification refusée : session invalide, expirée ou révoquée');
      }
      if (demoEnvironmentSeeded && tokRes.rows.length > 0) {
        markSessionHydrated(tokenHash);
        return;
      }
    }

    // Le catalogue est complet seulement si TOUS les produits officiels existent : une démo créée par une
    // version antérieure (ex. Espresso + Croissant seuls) est complétée par l'amorçage idempotent ci-dessous.
    const probe = await adminPool.query(
      `SELECT
         EXISTS (SELECT 1 FROM public.companies WHERE id = $1) AS has_company,
         EXISTS (SELECT 1 FROM public.products WHERE id = $3 AND company_id = $1) AS has_espresso,
         (SELECT COUNT(*)::INT FROM public.products WHERE company_id = $1 AND id = ANY($2::UUID[])) AS seed_products`,
      [DEMO_TENANT_ID, DEMO_SEED_PRODUCT_IDS, DEMO_PROD_ESPRESSO]
    );

    const hasCompany = Boolean(probe.rows[0]?.has_company);
    const hasEspresso = Boolean(probe.rows[0]?.has_espresso);
    let degradedExistingDemo = false;
    const hasFullCatalog = Number(probe.rows[0]?.seed_products || 0) >= DEMO_SEED_PRODUCT_IDS.length;

    if (hasCompany && hasFullCatalog) {
      demoEnvironmentSeeded = true;
      if (tokenHash) {
        await adminPool.query(
          `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at)
           VALUES ($1, $2, $3, NOW() + INTERVAL '24 hours')
           ON CONFLICT DO NOTHING`,
          [DEMO_USER_ID, DEMO_TENANT_ID, tokenHash]
        );
        markSessionHydrated(tokenHash);
      }
      return;
    }

    const effectiveTokenHash =
      tokenHash || `demo_bootstrap_${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 64);

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO public.companies (id, name, business_type, currency, default_tax_rate, allow_negative_stock, is_active)
         VALUES ($1, $2, 'both', 'XOF', 0, FALSE, TRUE)
         ON CONFLICT DO NOTHING`,
        [DEMO_TENANT_ID, DEMO_COMPANY_NAME]
      );

      await client.query(
        `INSERT INTO public.users (id, email, full_name, is_active)
         VALUES ($1, $2, $3, TRUE)
         ON CONFLICT DO NOTHING`,
        [DEMO_USER_ID, DEMO_EMAIL, DEMO_FULL_NAME]
      );

      await client.query(
        `INSERT INTO public.user_credentials (user_id, password_hash, algo)
         VALUES ($1, $2, 'argon2id')
         ON CONFLICT DO NOTHING`,
        [DEMO_USER_ID, DEMO_PASSWORD_HASH_PLACEHOLDER]
      );

      await client.query(
        `INSERT INTO public.roles (id, company_id, name, permissions)
         VALUES ($1, $2, 'Propriétaire', '{"all": true}'::jsonb)
         ON CONFLICT DO NOTHING`,
        [DEMO_ROLE_ID, DEMO_TENANT_ID]
      );

      await client.query(
        `INSERT INTO public.company_users (company_id, user_id, role_id, is_active)
         VALUES ($1, $2, $3, TRUE)
         ON CONFLICT DO NOTHING`,
        [DEMO_TENANT_ID, DEMO_USER_ID, DEMO_ROLE_ID]
      );

      await client.query(
        `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at)
         VALUES ($1, $2, $3, NOW() + INTERVAL '24 hours')
         ON CONFLICT DO NOTHING`,
        [DEMO_USER_ID, DEMO_TENANT_ID, effectiveTokenHash]
      );

      await client.query(
        'SELECT public.set_session_context($1::VARCHAR, $2::UUID)',
        [effectiveTokenHash, DEMO_TENANT_ID]
      );

      // 1. Catégories démo réalistes (aucune catégorie vide exposée au POS/QR)
      await client.query(
        `INSERT INTO public.categories (id, company_id, name, description)
         SELECT c.id, $1::UUID, c.name, c.description
         FROM jsonb_to_recordset($2::jsonb) AS c(id UUID, name TEXT, description TEXT)
         ON CONFLICT DO NOTHING`,
        [DEMO_TENANT_ID, JSON.stringify(DEMO_CATEGORIES)]
      );

      // Nettoyer d'éventuels anciens résidus de test uniquement sur le compte démo.
      // Ce nettoyage est accessoire : il s'exécute aussi sur une démo existante (complément de catalogue)
      // et ne doit JAMAIS faire échouer l'amorçage (résidu encore référencé par une clé étrangère, etc.).
      const bestEffortCleanup = async (sql: string) => {
        await client.query('SAVEPOINT demo_cleanup');
        try {
          await client.query(sql, [DEMO_TENANT_ID]);
          await client.query('RELEASE SAVEPOINT demo_cleanup');
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT demo_cleanup');
        }
      };
      await bestEffortCleanup(
        `DELETE FROM public.categories c
         WHERE c.company_id = $1
           AND UPPER(BTRIM(c.name)) = 'MANGUE'
           AND NOT EXISTS (SELECT 1 FROM public.products p WHERE p.category_id = c.id)`
      );
      await bestEffortCleanup(
        `DELETE FROM public.dining_tables
         WHERE company_id = $1 AND code = 'T17' AND is_active = FALSE`
      );
      await bestEffortCleanup(
        `DELETE FROM public.sales s
         WHERE s.company_id = $1
           AND s.status = 'pending'
           AND s.total_amount = 0
           AND NOT EXISTS (SELECT 1 FROM public.sale_items si WHERE si.sale_id = s.id)
           AND NOT EXISTS (SELECT 1 FROM public.payments p WHERE p.sale_id = s.id)`
      );

      // 2. Produits riches et réalistes Sénégal / Guinée & Pâtisserie (ingrédients + plats + desserts + boissons)
      await client.query(
        `INSERT INTO public.products (id, company_id, category_id, name, product_type, unit, selling_price, cost_price, inventory_tracking, min_stock_alert, description)
         SELECT p.id, $1::UUID, p.category_id, p.name, p.product_type, p.unit, p.selling_price, p.cost_price,
                p.inventory_tracking, p.min_stock_alert, p.description
         FROM jsonb_to_recordset($2::jsonb) AS p(
           id UUID, category_id UUID, name TEXT, product_type TEXT, unit TEXT, selling_price NUMERIC,
           cost_price NUMERIC, inventory_tracking TEXT, min_stock_alert NUMERIC, description TEXT)
         ON CONFLICT DO NOTHING`,
        [DEMO_TENANT_ID, JSON.stringify(DEMO_CATALOG)]
      );

      // 3. Fiches recettes démo (Espresso, Café Touba, Jus de Bissap)
      await client.query(
        `INSERT INTO public.recipes (id, company_id, finished_product_id, name, output_quantity, instructions, is_active)
         SELECT r.id, $1::UUID, r.product_id, r.name, 1, r.instructions, TRUE
         FROM jsonb_to_recordset($2::jsonb) AS r(id UUID, product_id UUID, name TEXT, instructions TEXT)
         ON CONFLICT DO NOTHING`,
        [DEMO_TENANT_ID, JSON.stringify(DEMO_RECIPES)]
      );

      await client.query(
        `INSERT INTO public.recipe_ingredients (company_id, recipe_id, ingredient_id, quantity_required)
         SELECT $1::UUID, i.recipe_id, i.ingredient_id, i.qty
         FROM jsonb_to_recordset($2::jsonb) AS i(recipe_id UUID, ingredient_id UUID, qty NUMERIC)
         JOIN public.recipes r ON r.id = i.recipe_id AND r.company_id = $1::UUID
         JOIN public.products p ON p.id = i.ingredient_id AND p.company_id = $1::UUID
         ON CONFLICT DO NOTHING`,
        [DEMO_TENANT_ID, JSON.stringify(DEMO_RECIPE_INGREDIENTS)]
      );

      // 4. Fournisseur & Achat initial avec réception PMP
      await client.query(
        `INSERT INTO public.suppliers (id, company_id, name, phone)
         VALUES ($1, $2, 'Grands Moulins & Torréfaction', '+221 77 000 00 00')
         ON CONFLICT DO NOTHING`,
        [DEMO_SUPPLIER_ID, DEMO_TENANT_ID]
      );

      await client.query(
        `INSERT INTO public.purchases (id, company_id, supplier_id, user_id, reference, notes, total_amount, status)
         VALUES ($1, $2, $3, $4, 'ACH-DEMO-INIT-001', 'Dotation initiale démo', 118000, 'ordered')
         ON CONFLICT DO NOTHING`,
        [DEMO_PURCHASE_ID, DEMO_TENANT_ID, DEMO_SUPPLIER_ID, DEMO_USER_ID]
      );

      const purchaseStatusRes = await client.query(
        'SELECT status FROM public.purchases WHERE id = $1 AND company_id = $2',
        [DEMO_PURCHASE_ID, DEMO_TENANT_ID]
      );

      if (purchaseStatusRes.rows[0]?.status === 'ordered') {
        await client.query(
          `INSERT INTO public.purchase_items (company_id, purchase_id, product_id, quantity, unit_cost, subtotal)
           SELECT $1::UUID, $2::UUID, v.product_id, v.qty, v.cost, v.sub
           FROM (
             VALUES
               ($3::UUID, 10::NUMERIC(14,3), 8500::NUMERIC(14,4), 85000::NUMERIC(14,2)),
               ($4::UUID, 50::NUMERIC(14,3), 600::NUMERIC(14,4), 30000::NUMERIC(14,2)),
               ($5::UUID, 4::NUMERIC(14,3), 750::NUMERIC(14,4), 3000::NUMERIC(14,2))
           ) AS v(product_id, qty, cost, sub)
           WHERE NOT EXISTS (
             SELECT 1 FROM public.purchase_items pi WHERE pi.purchase_id = $2::UUID
           )`,
          [DEMO_TENANT_ID, DEMO_PURCHASE_ID, DEMO_PROD_GRAIN, DEMO_PROD_FARINE, DEMO_PROD_SUCRE]
        );

        await client.query('SELECT public.receive_purchase($1::UUID)', [DEMO_PURCHASE_ID]);
      }

      // 5. Fournée initiale de Croissants si aucun mouvement encore enregistré
      const croissantMovRes = await client.query(
        'SELECT 1 FROM public.stock_movements WHERE company_id = $1::UUID AND product_id = $2::UUID LIMIT 1',
        [DEMO_TENANT_ID, DEMO_PROD_CROISSANT]
      );
      if (croissantMovRes.rows.length === 0) {
        await client.query(
          `SELECT public.record_stock_adjustment($1::UUID, 'production_in', 30, 'Fournée démo du matin')`,
          [DEMO_PROD_CROISSANT]
        );
      }

      // 6. Caisse ouverte (50 000 XOF)
      await client.query(
        `INSERT INTO public.cash_sessions (id, company_id, opened_by, opening_amount, status)
         SELECT $1::UUID, $2::UUID, $3::UUID, 50000, 'open'
         WHERE NOT EXISTS (
           SELECT 1 FROM public.cash_sessions WHERE company_id = $2::UUID AND status = 'open'
         )
         ON CONFLICT DO NOTHING`,
        [DEMO_CASH_SESSION_ID, DEMO_TENANT_ID, DEMO_USER_ID]
      );

      // 7. Abonnement d'essai 14 jours pour l'environnement de démo
      await client.query(
        `INSERT INTO public.company_subscriptions (
           company_id, plan_code, status, billing_period,
           starts_at, ends_at, trial_ends_at, current_period_start, current_period_end, updated_at
         )
         VALUES (
           $1, 'PRO', 'trial', 'monthly',
           NOW(), NOW() + INTERVAL '14 days', NOW() + INTERVAL '14 days', NOW(), NOW() + INTERVAL '14 days', NOW()
         )
         ON CONFLICT (company_id) DO NOTHING`,
        [DEMO_TENANT_ID]
      );

      await client.query('COMMIT');
      demoEnvironmentSeeded = true;
      if (tokenHash) {
        markSessionHydrated(tokenHash);
      }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (!hasCompany || !hasEspresso) {
        throw error;
      }
      // Démo existante : le complément de catalogue a échoué. On journalise et on ouvre la démo
      // telle qu'elle est (comportement antérieur), plutôt que de bloquer l'accès des prospects.
      console.error('[DEMO] Complément du catalogue démo impossible :', describeErrorForLog(error));
      degradedExistingDemo = true;
    } finally {
      client.release();
    }
    if (degradedExistingDemo) {
      demoEnvironmentSeeded = true;
      if (tokenHash) {
        await adminPool.query(
          `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at)
           VALUES ($1, $2, $3, NOW() + INTERVAL '24 hours')
           ON CONFLICT DO NOTHING`,
          [DEMO_USER_ID, DEMO_TENANT_ID, tokenHash]
        );
        markSessionHydrated(tokenHash);
      }
    }
  });
}

/**
 * Réinitialise exclusivement les données métier de l'établissement de démonstration
 * (DEMO_TENANT_ID) sans jamais affecter les vrais comptes clients.
 */
/** Ce que la réinitialisation a réellement fait, pour un message honnête à l'écran. */
export interface DemoResetSummary {
  pendingSales: number;
  openPurchases: number;
  qrOrders: number;
  serviceRequests: number;
  /** Caisse de démo clôturée automatiquement (null si aucune n'était ouverte ou sans session). */
  cashClosed: { expected: number; counted: number; difference: number; note: string } | null;
  newCashOpening: number | null;
}

/** Mentions portées sur le rapport Z d'une caisse clôturée par la réinitialisation de la démo. */
export const DEMO_AUTO_CLOSE_NOTE = 'Clôture automatique de la démo';
export const DEMO_AUTO_CLOSE_NOTE_NEGATIVE = 'Clôture automatique de la démo — caisse négative remise à zéro';

/** Montant de la caisse neuve ouverte par la réinitialisation. */
export const DEMO_CASH_OPENING = 50000;

export async function resetDemoEnvironment(tokenHash?: string): Promise<DemoResetSummary> {
  const summary: DemoResetSummary = {
    pendingSales: 0, openPurchases: 0, qrOrders: 0, serviceRequests: 0, cashClosed: null, newCashOpening: null,
  };
  await runSerialized('demo', async () => {
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      // 1. Supprimer les éléments non immuables créés pendant la démo (strictement DEMO_TENANT_ID)
      await client.query(`DELETE FROM public.qr_order_items WHERE company_id = $1`, [DEMO_TENANT_ID]);
      summary.qrOrders = (await client.query(`DELETE FROM public.qr_orders WHERE company_id = $1 RETURNING id`, [DEMO_TENANT_ID])).rows.length;
      summary.serviceRequests = (await client.query(`DELETE FROM public.table_service_requests WHERE company_id = $1 RETURNING id`, [DEMO_TENANT_ID])).rows.length;
      await client.query(
        `DELETE FROM public.payments p
         USING public.sales s
         WHERE p.sale_id = s.id AND p.company_id = $1 AND s.status = 'pending'`,
        [DEMO_TENANT_ID]
      );
      await client.query(
        `DELETE FROM public.sale_items si
         USING public.sales s
         WHERE si.sale_id = s.id AND si.company_id = $1 AND s.status = 'pending'`,
        [DEMO_TENANT_ID]
      );
      summary.pendingSales = (await client.query(
        `DELETE FROM public.sales WHERE company_id = $1 AND status = 'pending' RETURNING id`,
        [DEMO_TENANT_ID]
      )).rows.length;
      await client.query(
        `DELETE FROM public.purchase_items pi
         USING public.purchases p
         WHERE pi.purchase_id = p.id AND pi.company_id = $1 AND p.status IN ('draft', 'ordered')`,
        [DEMO_TENANT_ID]
      );
      summary.openPurchases = (await client.query(
        `DELETE FROM public.purchases WHERE company_id = $1 AND status IN ('draft', 'ordered') RETURNING id`,
        [DEMO_TENANT_ID]
      )).rows.length;

      // 2. Restaurer le catalogue officiel COMPLET (source unique DEMO_CATALOG) : catégories, puis les
      //    19 produits (nom, catégorie, type, unité, prix de vente, suivi de stock, seuil, description,
      //    actif), puis archiver tout produit ajouté par un visiteur. Le coût n'est pas réécrit : il est
      //    tenu par le PMP des réceptions d'achat et des ajustements de stock.
      await client.query(
        `INSERT INTO public.categories (id, company_id, name, description)
         SELECT c.id, $1::UUID, c.name, c.description
         FROM jsonb_to_recordset($2::jsonb) AS c(id UUID, name TEXT, description TEXT)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description
         WHERE public.categories.company_id = $1::UUID`,
        [DEMO_TENANT_ID, JSON.stringify(DEMO_CATEGORIES)]
      );
      await client.query(
        `UPDATE public.products AS pr
         SET category_id = p.category_id, name = p.name, product_type = p.product_type, unit = p.unit,
             selling_price = p.selling_price, inventory_tracking = p.inventory_tracking,
             min_stock_alert = p.min_stock_alert, description = p.description,
             sku = NULL, image_url = NULL, tax_rate = NULL, is_active = TRUE, updated_at = NOW()
         FROM jsonb_to_recordset($2::jsonb) AS p(
           id UUID, category_id UUID, name TEXT, product_type TEXT, unit TEXT, selling_price NUMERIC,
           inventory_tracking TEXT, min_stock_alert NUMERIC, description TEXT)
         WHERE pr.company_id = $1::UUID AND pr.id = p.id`,
        [DEMO_TENANT_ID, JSON.stringify(DEMO_CATALOG)]
      );
      await client.query(
        `UPDATE public.products
         SET is_active = FALSE, updated_at = NOW()
         WHERE company_id = $1 AND NOT (id = ANY($2::UUID[])) AND is_active = TRUE`,
        [DEMO_TENANT_ID, DEMO_SEED_PRODUCT_IDS]
      );
      // Recettes : une seule recette active par produit (index unique) → désactiver d'abord les recettes
      // ajoutées par un visiteur sur les produits officiels, puis réactiver et restaurer les 3 officielles.
      const officialRecipeIds = DEMO_RECIPES.map((r) => r.id);
      await client.query(
        `UPDATE public.recipes SET is_active = FALSE
         WHERE company_id = $1 AND is_active = TRUE AND NOT (id = ANY($2::UUID[]))
           AND finished_product_id = ANY($3::UUID[])`,
        [DEMO_TENANT_ID, officialRecipeIds, DEMO_RECIPES.map((r) => r.product_id)]
      );
      await client.query(
        `UPDATE public.recipes AS rc
         SET finished_product_id = r.product_id, name = r.name, instructions = r.instructions,
             output_quantity = 1, is_active = TRUE
         FROM jsonb_to_recordset($2::jsonb) AS r(id UUID, product_id UUID, name TEXT, instructions TEXT)
         WHERE rc.company_id = $1::UUID AND rc.id = r.id`,
        [DEMO_TENANT_ID, JSON.stringify(DEMO_RECIPES)]
      );
      await client.query(
        `DELETE FROM public.recipe_ingredients WHERE company_id = $1 AND recipe_id = ANY($2::UUID[])`,
        [DEMO_TENANT_ID, officialRecipeIds]
      );
      await client.query(
        `INSERT INTO public.recipe_ingredients (company_id, recipe_id, ingredient_id, quantity_required)
         SELECT $1::UUID, i.recipe_id, i.ingredient_id, i.qty
         FROM jsonb_to_recordset($2::jsonb) AS i(recipe_id UUID, ingredient_id UUID, qty NUMERIC)
         JOIN public.recipes r ON r.id = i.recipe_id AND r.company_id = $1::UUID
         JOIN public.products p ON p.id = i.ingredient_id AND p.company_id = $1::UUID
         ON CONFLICT DO NOTHING`,
        [DEMO_TENANT_ID, JSON.stringify(DEMO_RECIPE_INGREDIENTS)]
      );
      await client.query(
        `DELETE FROM public.categories c
         WHERE c.company_id = $1
           AND NOT (c.id = ANY($2::UUID[]))
           AND NOT EXISTS (SELECT 1 FROM public.products p WHERE p.category_id = c.id)`,
        [DEMO_TENANT_ID, DEMO_CATEGORIES.map((c) => c.id)]
      );
      await client.query(
        `UPDATE public.dining_tables
         SET current_status = 'free', updated_at = NOW()
         WHERE company_id = $1 AND is_active = TRUE`,
        [DEMO_TENANT_ID]
      );

      // 4. Correction A : la caisse de démo en cours est clôturée par la procédure habituelle
      //    close_cash_session (aucun nouveau calcul : elle calcule elle-même l'attendu et l'écart),
      //    avec un montant compté égal à l'attendu. La procédure refuse un montant compté négatif :
      //    si les dépenses dépassent les encaissements (attendu < 0), le montant compté est 0.
      //    Les tickets en attente ont été supprimés plus haut, donc aucun paiement ne bloque la clôture.
      if (tokenHash) {
        await client.query('SELECT public.set_session_context($1::VARCHAR, $2::UUID)', [tokenHash, DEMO_TENANT_ID]);
        const openSessions = await client.query(
          `SELECT id FROM public.cash_sessions WHERE company_id = $1 AND status = 'open' ORDER BY opened_at`,
          [DEMO_TENANT_ID]
        );
        for (const row of openSessions.rows) {
          const exp = await client.query(
            `SELECT cs.opening_amount
                    + COALESCE((SELECT SUM(amount) FROM public.payments
                                WHERE company_id = cs.company_id AND cash_session_id = cs.id AND payment_method = 'cash'), 0)
                    - COALESCE((SELECT SUM(amount) FROM public.refunds
                                WHERE company_id = cs.company_id AND cash_session_id = cs.id AND refund_method = 'cash' AND status = 'completed'), 0)
                    - COALESCE((SELECT SUM(amount) FROM public.expenses
                                WHERE company_id = cs.company_id AND cash_session_id = cs.id), 0) AS expected
             FROM public.cash_sessions cs WHERE cs.id = $1`,
            [row.id]
          );
          const expected = Number(exp.rows[0]?.expected || 0);
          const counted = Math.max(expected, 0);
          await client.query('SELECT public.close_cash_session($1::UUID, $2::NUMERIC)', [row.id, counted]);
          const closed = await client.query(
            `SELECT expected_closing_amount, actual_closing_amount, difference_amount FROM public.cash_sessions WHERE id = $1`,
            [row.id]
          );
          summary.cashClosed = {
            expected: Number(closed.rows[0]?.expected_closing_amount || 0),
            counted: Number(closed.rows[0]?.actual_closing_amount || 0),
            difference: Number(closed.rows[0]?.difference_amount || 0),
            note: expected < 0 ? DEMO_AUTO_CLOSE_NOTE_NEGATIVE : DEMO_AUTO_CLOSE_NOTE,
          };
          // Mention lisible dans l'historique des Z : ligne AJOUTÉE au journal (fonction habituelle
          // app_audit_write), rattachée à la caisse clôturée. Aucune ligne existante n'est modifiée.
          await setAuditActor(client, { userId: DEMO_USER_ID });
          await client.query(
            `SELECT public.app_audit_write($1::UUID, 'demo.cash_auto_closed', 'cash_sessions', $2::UUID, NULL, $3::jsonb)`,
            [DEMO_TENANT_ID, row.id, JSON.stringify({ note: summary.cashClosed.note, expected_amount: summary.cashClosed.expected, actual_amount: summary.cashClosed.counted, difference_amount: summary.cashClosed.difference })]
          );
        }
      }

      // Garantir qu'une session de caisse est ouverte (caisse neuve après la clôture ci-dessus,
      // ou si un autre visiteur simultané l'a clôturée)
      const openCashCheck = await client.query(
        `SELECT id FROM public.cash_sessions WHERE company_id = $1 AND status = 'open' LIMIT 1`,
        [DEMO_TENANT_ID]
      );
      if (openCashCheck.rows.length === 0) {
        await client.query(
          `INSERT INTO public.cash_sessions (id, company_id, opened_by, opening_amount, status)
           VALUES ($1, $2, $3, $4, 'open')`,
          [crypto.randomUUID(), DEMO_TENANT_ID, DEMO_USER_ID, DEMO_CASH_OPENING]
        );
        summary.newCashOpening = DEMO_CASH_OPENING;
      }

      // 5. Réapprovisionner le stock démo de Croissants (cible 30) si des ventes de démonstration l'ont entamé
      const crStockRes = await client.query(
        `SELECT COALESCE(current_quantity, 0) AS qty FROM public.stock_levels WHERE company_id = $1 AND product_id = $2`,
        [DEMO_TENANT_ID, DEMO_PROD_CROISSANT]
      );
      const currentCrQty = Number(crStockRes.rows[0]?.qty || 0);
      if (currentCrQty < 30 && tokenHash) {
        const delta = Math.round((30 - currentCrQty) * 1000) / 1000;
        // Contexte de session déjà posé à l'étape 4 (set_session_context(token_hash VARCHAR, company_id UUID)).
        await client.query(
          `SELECT public.record_stock_adjustment($1::UUID, 'production_in', $2::NUMERIC, 'Réassort automatique démo')`,
          [DEMO_PROD_CROISSANT, delta]
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    demoEnvironmentSeeded = false;
  });
  await ensureDemoEnvironment(tokenHash);
  return summary;
}

/**
 * Réhydrate de façon stateless une session signée HMAC-SHA256 lorsque la base
 * en mémoire (pglite-ephemeral) a redémarré sur cold start Serverless.
 */
export async function ensureSessionHydrated(context: StatelessHydrationContext): Promise<void> {
  if (isTokenRevoked(context.tokenHash)) {
    throw createSessionAuthError('Authentification refusée : session invalide, expirée ou révoquée');
  }

  const targetCompanyId = context.companyId || context.tenantId;
  if (
    context.isDemo ||
    targetCompanyId === DEMO_TENANT_ID ||
    context.tenantId === DEMO_TENANT_ID
  ) {
    await ensureDemoEnvironment(context.tokenHash);
    return;
  }

  if (isSessionCachedAsHydrated(context.tokenHash)) {
    return;
  }

  return runSerialized('standard', async () => {
    if (isSessionCachedAsHydrated(context.tokenHash)) {
      return;
    }

    const existingRes = await adminPool.query(
      'SELECT revoked_at, expires_at FROM public.user_sessions WHERE token_hash = $1',
      [context.tokenHash]
    );

    if (existingRes.rows.length > 0) {
      const row = existingRes.rows[0];
      if (row.revoked_at) {
        evictHydratedSession(context.tokenHash);
        throw createSessionAuthError('Authentification refusée : session invalide, expirée ou révoquée');
      }
      markSessionHydrated(context.tokenHash);
      return;
    }

    // En mode PostgreSQL persistant (Neon), ne jamais recréer une session absente
    if (config.databaseType === 'postgres') {
      return;
    }

    if (!context.userId || !targetCompanyId) {
      return;
    }

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO public.companies (id, name, business_type, currency, is_active)
         VALUES ($1, $2, $3, $4, TRUE)
         ON CONFLICT DO NOTHING`,
        [
          targetCompanyId,
          context.companyName || 'Mon Établissement',
          context.businessType || 'both',
          context.currency || 'XOF',
        ]
      );

      const fallbackEmail = (context.email || `user_${context.userId.slice(0, 8)}@restogest.sn`).toLowerCase();
      await client.query(
        `INSERT INTO public.users (id, email, full_name, is_active)
         VALUES ($1, $2, $3, TRUE)
         ON CONFLICT DO NOTHING`,
        [context.userId, fallbackEmail, context.fullName || 'Responsable']
      );

      await client.query(
        `INSERT INTO public.user_credentials (user_id, password_hash, algo)
         VALUES ($1, $2, 'argon2id')
         ON CONFLICT DO NOTHING`,
        [context.userId, DEMO_PASSWORD_HASH_PLACEHOLDER]
      );

      const roleRes = await client.query(
        `SELECT id FROM public.roles WHERE company_id = $1 AND name = 'Propriétaire' LIMIT 1`,
        [targetCompanyId]
      );
      let roleId: string;
      if (roleRes.rows.length > 0) {
        roleId = roleRes.rows[0].id;
      } else {
        roleId = crypto.randomUUID();
        await client.query(
          `INSERT INTO public.roles (id, company_id, name, permissions)
           VALUES ($1, $2, 'Propriétaire', '{"all": true}'::jsonb)
           ON CONFLICT DO NOTHING`,
          [roleId, targetCompanyId]
        );
      }

      await client.query(
        `INSERT INTO public.company_users (company_id, user_id, role_id, is_active)
         VALUES ($1, $2, $3, TRUE)
         ON CONFLICT DO NOTHING`,
        [targetCompanyId, context.userId, roleId]
      );

      await client.query(
        `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at)
         VALUES ($1, $2, $3, NOW() + INTERVAL '24 hours')
         ON CONFLICT DO NOTHING`,
        [context.userId, targetCompanyId, context.tokenHash]
      );

      await client.query(
        `INSERT INTO public.company_subscriptions (
           company_id, plan_code, status, billing_period,
           starts_at, ends_at, trial_ends_at, current_period_start, current_period_end, updated_at
         )
         VALUES (
           $1, 'PRO', 'trial', 'monthly',
           NOW(), NOW() + INTERVAL '14 days', NOW() + INTERVAL '14 days', NOW(), NOW() + INTERVAL '14 days', NOW()
         )
         ON CONFLICT (company_id) DO NOTHING`,
        [targetCompanyId]
      );

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  });
}

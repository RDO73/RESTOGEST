import crypto from 'node:crypto';
import { adminPool } from './pool.js';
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

/** Catalogue officiel de la démo (19 produits, dont 14 vendables). */
export const DEMO_SEED_PRODUCT_IDS: string[] = [
  DEMO_PROD_GRAIN,
  DEMO_PROD_FARINE,
  DEMO_PROD_SUCRE,
  DEMO_PROD_ESPRESSO,
  DEMO_PROD_CROISSANT,
  DEMO_PROD_BEURRE,
  DEMO_PROD_RIZ,
  DEMO_PROD_BISSAP_SEC,
  DEMO_PROD_THIEB,
  DEMO_PROD_YASSA,
  DEMO_PROD_MAFE,
  DEMO_PROD_CAPITAINE,
  DEMO_PROD_PAIN_CHOC,
  DEMO_PROD_BRIOCHE,
  DEMO_PROD_TARTE_MANGUE,
  DEMO_PROD_ECLAIR,
  DEMO_PROD_CAFE_TOUBA,
  DEMO_PROD_BISSAP,
  DEMO_PROD_GINGEMBRE,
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
           VALUES ($1, $2, $3, NOW() + INTERVAL '7 days')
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
         VALUES ($1, $2, $3, NOW() + INTERVAL '7 days')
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
         VALUES
           ($1, $6, 'Boissons & Jus', 'Cafés, infusions et jus naturels sénégalais'),
           ($2, $6, 'Pâtisseries & Viennoiseries', 'Viennoiseries pur beurre et fournées du matin'),
           ($3, $6, 'Matières Premières', 'Ingrédients de torréfaction, laboratoire et cuisine'),
           ($4, $6, 'Plats Traditionnels', 'Spécialités chaudes du Sénégal et de la Guinée'),
           ($5, $6, 'Desserts Maison', 'Tartelettes, éclairs et douceurs sucrées')
         ON CONFLICT DO NOTHING`,
        [DEMO_CAT_BOISSONS, DEMO_CAT_PATISSERIE, DEMO_CAT_ING, DEMO_CAT_PLATS, DEMO_CAT_DESSERTS, DEMO_TENANT_ID]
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
         VALUES
           ($1, $6, $7, 'Grains Café Arabica', 'raw_material', 'kg', 0, 8000, 'direct', 2, 'Café torréfié en grains pour espresso et café touba'),
           ($2, $6, $7, 'Farine Pâtissière T55', 'raw_material', 'kg', 0, 600, 'direct', 5, 'Farine boulangère et pâtissière'),
           ($3, $6, $7, 'Sucre Fin', 'raw_material', 'kg', 0, 750, 'direct', 5, 'Sucre cristallisé fin pour laboratoire'),
           ($4, $6, $8, 'Café Espresso', 'finished_good', 'tasse', 1500, 170, 'recipe_on_sale', 0, 'Espresso serré extrait à 9 bars'),
           ($5, $6, $9, 'Croissant Pur Beurre', 'finished_good', 'pièce', 900, 350, 'direct', 10, 'Feuilletage croustillant au beurre gastronomique'),
           ($12, $6, $7, 'Beurre Gastronomique 82%', 'raw_material', 'kg', 0, 4500, 'direct', 4, 'Beurre de tourage et pâtisserie'),
           ($13, $6, $7, 'Riz Parfumé Brisé', 'raw_material', 'kg', 0, 550, 'direct', 10, 'Riz brisé deux fois pour thiéboudienne'),
           ($14, $6, $7, 'Fleurs de Bissap Séchées', 'raw_material', 'kg', 0, 2200, 'direct', 2, 'Calices d’hibiscus sélectionnés du Sénégal'),
           ($15, $6, $10, 'Thiéboudienne Royal', 'finished_good', 'plat', 3500, 1450, 'none', 0, 'Riz au poisson thiof frais, légumes du marché et tamarin'),
           ($16, $6, $10, 'Yassa Poulet Braisé', 'finished_good', 'plat', 3000, 1200, 'none', 0, 'Poulet mariné au citron vert, oignons confits et riz parfumé'),
           ($17, $6, $10, 'Mafé Bœuf Maison', 'finished_good', 'plat', 3200, 1300, 'none', 0, 'Mijoté de bœuf tendre à la pâte d’arachide grillée'),
           ($18, $6, $10, 'Brochettes de Capitaine', 'finished_good', 'plat', 4000, 1700, 'none', 0, 'Brochettes grillées sauce verte citronnée & alloco'),
           ($19, $6, $9, 'Pain au Chocolat', 'finished_good', 'pièce', 1000, 390, 'none', 0, 'Double barre de chocolat noir 70 %'),
           ($20, $6, $9, 'Brioche Dorée Maison', 'finished_good', 'pièce', 1200, 420, 'none', 0, 'Brioche moelleuse à la fleur d’oranger'),
           ($21, $6, $11, 'Tartelette Mangue Passion', 'finished_good', 'pièce', 1800, 620, 'none', 0, 'Pâte sucrée amande, crémeux passion et mangue fraîche'),
           ($22, $6, $11, 'Éclair au Chocolat', 'finished_good', 'pièce', 1500, 520, 'none', 0, 'Pâte à choux garnie crème pâtissière cacao'),
           ($23, $6, $8, 'Café Touba Épicé', 'finished_good', 'tasse', 800, 180, 'recipe_on_sale', 0, 'Infusion traditionnelle au poivre de Selim (djar)'),
           ($24, $6, $8, 'Jus de Bissap Frais', 'finished_good', 'bouteille', 1000, 260, 'recipe_on_sale', 0, 'Boisson fraîche hibiscus infusée à la menthe'),
           ($25, $6, $8, 'Jus de Gingembre Citron', 'finished_good', 'bouteille', 1000, 290, 'none', 0, 'Gingembre pressé tonifiant avec touche de citron')
         ON CONFLICT DO NOTHING`,
        [
          DEMO_PROD_GRAIN,
          DEMO_PROD_FARINE,
          DEMO_PROD_SUCRE,
          DEMO_PROD_ESPRESSO,
          DEMO_PROD_CROISSANT,
          DEMO_TENANT_ID,
          DEMO_CAT_ING,
          DEMO_CAT_BOISSONS,
          DEMO_CAT_PATISSERIE,
          DEMO_CAT_PLATS,
          DEMO_CAT_DESSERTS,
          DEMO_PROD_BEURRE,
          DEMO_PROD_RIZ,
          DEMO_PROD_BISSAP_SEC,
          DEMO_PROD_THIEB,
          DEMO_PROD_YASSA,
          DEMO_PROD_MAFE,
          DEMO_PROD_CAPITAINE,
          DEMO_PROD_PAIN_CHOC,
          DEMO_PROD_BRIOCHE,
          DEMO_PROD_TARTE_MANGUE,
          DEMO_PROD_ECLAIR,
          DEMO_PROD_CAFE_TOUBA,
          DEMO_PROD_BISSAP,
          DEMO_PROD_GINGEMBRE,
        ]
      );

      // 3. Fiches recettes démo (Espresso, Café Touba, Jus de Bissap)
      await client.query(
        `INSERT INTO public.recipes (id, company_id, finished_product_id, name, output_quantity, instructions, is_active)
         VALUES
           ($1, $2, $3, 'Extraction Espresso 20g', 1, '1 tasse espresso standard (20g de café moulu)', TRUE),
           ($4, $2, $5, 'Infusion Café Touba (25g)', 1, '25g de café épicé par tasse', TRUE),
           ($6, $2, $7, 'Bouteille Bissap 33cl', 1, '50g fleurs de bissap + 40g sucre fin par bouteille', TRUE)
         ON CONFLICT DO NOTHING`,
        [
          DEMO_RECIPE_ESPRESSO,
          DEMO_TENANT_ID,
          DEMO_PROD_ESPRESSO,
          DEMO_RECIPE_TOUBA,
          DEMO_PROD_CAFE_TOUBA,
          DEMO_RECIPE_BISSAP,
          DEMO_PROD_BISSAP,
        ]
      );

      await client.query(
        `INSERT INTO public.recipe_ingredients (company_id, recipe_id, ingredient_id, quantity_required)
         SELECT $1::UUID, v.recipe_id, v.ingredient_id, v.qty
         FROM (
           VALUES
             ($2::UUID, $3::UUID, 0.020::NUMERIC),
             ($4::UUID, $3::UUID, 0.025::NUMERIC),
             ($5::UUID, $6::UUID, 0.050::NUMERIC),
             ($5::UUID, $7::UUID, 0.040::NUMERIC)
         ) AS v(recipe_id, ingredient_id, qty)
         JOIN public.recipes r ON r.id = v.recipe_id AND r.company_id = $1::UUID
         JOIN public.products p ON p.id = v.ingredient_id AND p.company_id = $1::UUID
         ON CONFLICT DO NOTHING`,
        [
          DEMO_TENANT_ID,
          DEMO_RECIPE_ESPRESSO,
          DEMO_PROD_GRAIN,
          DEMO_RECIPE_TOUBA,
          DEMO_RECIPE_BISSAP,
          DEMO_PROD_BISSAP_SEC,
          DEMO_PROD_SUCRE,
        ]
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
      console.error('[DEMO] Complément du catalogue démo impossible :', (error as Error)?.message || error);
      degradedExistingDemo = true;
    } finally {
      client.release();
    }
    if (degradedExistingDemo) {
      demoEnvironmentSeeded = true;
      if (tokenHash) {
        await adminPool.query(
          `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at)
           VALUES ($1, $2, $3, NOW() + INTERVAL '7 days')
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
export async function resetDemoEnvironment(tokenHash?: string): Promise<void> {
  await runSerialized('demo', async () => {
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      // 1. Supprimer les éléments non immuables créés pendant la démo (strictement DEMO_TENANT_ID)
      await client.query(`DELETE FROM public.qr_order_items WHERE company_id = $1`, [DEMO_TENANT_ID]);
      await client.query(`DELETE FROM public.qr_orders WHERE company_id = $1`, [DEMO_TENANT_ID]);
      await client.query(`DELETE FROM public.table_service_requests WHERE company_id = $1`, [DEMO_TENANT_ID]);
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
      await client.query(
        `DELETE FROM public.sales WHERE company_id = $1 AND status = 'pending'`,
        [DEMO_TENANT_ID]
      );
      await client.query(
        `DELETE FROM public.purchase_items pi
         USING public.purchases p
         WHERE pi.purchase_id = p.id AND pi.company_id = $1 AND p.status IN ('draft', 'ordered')`,
        [DEMO_TENANT_ID]
      );
      await client.query(
        `DELETE FROM public.purchases WHERE company_id = $1 AND status IN ('draft', 'ordered')`,
        [DEMO_TENANT_ID]
      );

      // 2. Archiver les éventuels produits de test ajoutés hors catalogue démo officiel et réactiver les produits démo
      const seedProductIds = DEMO_SEED_PRODUCT_IDS;
      await client.query(
        `UPDATE public.products
         SET is_active = FALSE, updated_at = NOW()
         WHERE company_id = $1 AND NOT (id = ANY($2::UUID[]))`,
        [DEMO_TENANT_ID, seedProductIds]
      );
      await client.query(
        `UPDATE public.products
         SET is_active = TRUE, updated_at = NOW()
         WHERE company_id = $1 AND id = ANY($2::UUID[])`,
        [DEMO_TENANT_ID, seedProductIds]
      );
      await client.query(
        `DELETE FROM public.categories c
         WHERE c.company_id = $1
           AND NOT EXISTS (SELECT 1 FROM public.products p WHERE p.category_id = c.id)`,
        [DEMO_TENANT_ID]
      );
      await client.query(
        `UPDATE public.dining_tables
         SET current_status = 'free', updated_at = NOW()
         WHERE company_id = $1 AND is_active = TRUE`,
        [DEMO_TENANT_ID]
      );

      // 3. Restaurer les noms et tarifs officiels des produits phares démo en cas d'édition par un visiteur
      await client.query(
        `UPDATE public.products
         SET name = 'Croissant Pur Beurre', selling_price = 900, cost_price = 320, is_active = TRUE
         WHERE id = $1 AND company_id = $2`,
        [DEMO_PROD_CROISSANT, DEMO_TENANT_ID]
      );
      await client.query(
        `UPDATE public.products
         SET name = 'Café Espresso', selling_price = 1500, is_active = TRUE
         WHERE id = $1 AND company_id = $2`,
        [DEMO_PROD_ESPRESSO, DEMO_TENANT_ID]
      );
      await client.query(
        `UPDATE public.products
         SET name = 'Thiéboudienne Royal', selling_price = 3500, is_active = TRUE
         WHERE id = $1 AND company_id = $2`,
        [DEMO_PROD_THIEB, DEMO_TENANT_ID]
      );

      // 4. Garantir qu'une session de caisse est ouverte si un autre visiteur simultané l'a clôturée
      const openCashCheck = await client.query(
        `SELECT id FROM public.cash_sessions WHERE company_id = $1 AND status = 'open' LIMIT 1`,
        [DEMO_TENANT_ID]
      );
      if (openCashCheck.rows.length === 0) {
        await client.query(
          `INSERT INTO public.cash_sessions (id, company_id, opened_by, opening_amount, status)
           VALUES ($1, $2, $3, 50000, 'open')`,
          [crypto.randomUUID(), DEMO_TENANT_ID, DEMO_USER_ID]
        );
      }

      // 5. Réapprovisionner le stock démo de Croissants (cible 30) si des ventes de démonstration l'ont entamé
      const crStockRes = await client.query(
        `SELECT COALESCE(current_quantity, 0) AS qty FROM public.stock_levels WHERE company_id = $1 AND product_id = $2`,
        [DEMO_TENANT_ID, DEMO_PROD_CROISSANT]
      );
      const currentCrQty = Number(crStockRes.rows[0]?.qty || 0);
      if (currentCrQty < 30 && tokenHash) {
        const delta = Math.round((30 - currentCrQty) * 1000) / 1000;
        // Signature réelle de la fonction (migrations 001 / 008) : (token_hash VARCHAR, company_id UUID).
        // L'ancien appel (UUID, UUID, TEXT) n'existait pas et faisait échouer la réinitialisation (500).
        await client.query('SELECT public.set_session_context($1::VARCHAR, $2::UUID)', [tokenHash, DEMO_TENANT_ID]);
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

import crypto from 'node:crypto';
import type { IDbClient } from '../../db/pool.js';
import { generateMenuToken } from './menu-link.js';

type Queryable = Pick<IDbClient, 'query'>;

/**
 * Lot D (D3) : réglages du menu QR d'un NOUVEAU restaurant (inscription ou site supplémentaire).
 * Le nom et le téléphone du client sont demandés d'office. Les restaurants existants gardent leur
 * réglage (désactivé par défaut) tant que le propriétaire ne l'active pas.
 * Migration 022 : le lien du menu (fixe, indépendant des tables) est créé en même temps.
 */
export async function createNewCompanyQrSettings(
  db: Queryable,
  companyId: string,
  displayName: string
): Promise<void> {
  await db.query(
    `INSERT INTO public.qr_menu_settings (company_id, display_name, require_customer_name, require_customer_phone, menu_token, menu_token_changed_at)
     VALUES ($1, $2, TRUE, TRUE, $3, NOW())
     ON CONFLICT (company_id) DO NOTHING`,
    [companyId, displayName, generateMenuToken()]
  );
}

/** Nombre de tables proposé au plus à l'inscription (on peut en ajouter ensuite, selon la formule). */
export const MAX_TABLES_AT_SIGNUP = 40;

function randomToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

/**
 * Lot D (D3) : à l'inscription, le propriétaire dit combien de tables il a. On crée « Table 1 » à « Table N »
 * (salle, 4 places, modifiables ensuite) et un QR « À emporter » pour le comptoir. Plus de 16 tables d'office.
 */
export async function createNewCompanyTables(db: Queryable, companyId: string, tableCount: number): Promise<number> {
  const count = Math.max(0, Math.min(MAX_TABLES_AT_SIGNUP, Math.floor(Number(tableCount) || 0)));
  for (let i = 1; i <= count; i += 1) {
    await db.query(
      `INSERT INTO public.dining_tables (company_id, code, name, zone, seats, table_type, qr_token, is_active, current_status)
       VALUES ($1, $2, $3, 'Salle', 4, 'table', $4, TRUE, 'free')
       ON CONFLICT (company_id, code) DO NOTHING`,
      [companyId, `T${String(i).padStart(2, '0')}`, `Table ${i}`, randomToken()]
    );
  }
  await db.query(
    `INSERT INTO public.dining_tables (company_id, code, name, zone, seats, table_type, qr_token, is_active, current_status)
     VALUES ($1, 'EMPORTER', 'À emporter', 'Comptoir', 1, 'takeaway_qr', $2, TRUE, 'free')
     ON CONFLICT (company_id, code) DO NOTHING`,
    [companyId, randomToken()]
  );
  return count;
}

/** Tables par défaut d’un établissement jamais configuré (démo, anciens comptes). */
const DEFAULT_TABLES_SEED = [
  ...Array.from({ length: 12 }, (_, idx) => ({
    code: `T${String(idx + 1).padStart(2, '0')}`,
    name: `Table ${String(idx + 1).padStart(2, '0')}`,
    zone: 'Salle intérieure',
    seats: idx < 4 ? 2 : idx < 10 ? 4 : 6,
    tableType: 'table' as const,
  })),
  { code: 'TER1', name: 'Terrasse 1', zone: 'Terrasse', seats: 4, tableType: 'table' as const },
  { code: 'TER2', name: 'Terrasse 2', zone: 'Terrasse', seats: 6, tableType: 'table' as const },
  { code: 'VIP1', name: 'Salon VIP 1', zone: 'Espace VIP', seats: 6, tableType: 'table' as const },
  {
    code: 'EMPORTER',
    name: 'Comptoir & À Emporter',
    zone: 'Comptoir',
    seats: 1,
    tableType: 'takeaway_qr' as const,
  },
];

/** Crée les tables par défaut (dans la limite de la formule si elle est connue). */
export async function createDefaultCompanyTables(db: Queryable, companyId: string, maxTables: number | null): Promise<void> {
  const limit = maxTables === null ? DEFAULT_TABLES_SEED.length : Math.min(DEFAULT_TABLES_SEED.length, maxTables);
  for (const t of DEFAULT_TABLES_SEED.slice(0, limit)) {
    await db.query(
      `INSERT INTO public.dining_tables (company_id, code, name, zone, seats, table_type, qr_token, is_active, current_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, 'free')
       ON CONFLICT (company_id, code) DO NOTHING`,
      [companyId, t.code, t.name, t.zone, t.seats, t.tableType, randomToken()]
    );
  }
}

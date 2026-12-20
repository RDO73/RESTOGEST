import type { IDbClient } from '../../db/pool.js';

type Queryable = Pick<IDbClient, 'query'>;

/**
 * Lot D (D3) : réglages du menu QR d'un NOUVEAU restaurant (inscription ou site supplémentaire).
 * Le nom et le téléphone du client sont demandés d'office. Les restaurants existants gardent leur
 * réglage (désactivé par défaut) tant que le propriétaire ne l'active pas.
 */
export async function createNewCompanyQrSettings(
  db: Queryable,
  companyId: string,
  displayName: string
): Promise<void> {
  await db.query(
    `INSERT INTO public.qr_menu_settings (company_id, display_name, require_customer_name, require_customer_phone)
     VALUES ($1, $2, TRUE, TRUE)
     ON CONFLICT (company_id) DO NOTHING`,
    [companyId, displayName]
  );
}

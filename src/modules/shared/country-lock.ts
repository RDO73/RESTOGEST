import type { IDbClient } from '../../db/pool.js';

/**
 * Lot C : le pays et la devise d'un établissement sont bloqués dès sa première vente encaissée
 * (comptes existants compris). Le Super-Admin peut autoriser UN changement : il ajoute une ligne
 * « SUPER_ADMIN_COUNTRY_UNLOCKED » au journal ; le changement suivant ajoute « company.country_changed »,
 * ce qui referme l'autorisation. Aucune colonne ni migration : l'état se lit dans le journal (ajout seul).
 */
export const COUNTRY_UNLOCK_ACTION = 'SUPER_ADMIN_COUNTRY_UNLOCKED';
export const COUNTRY_CHANGED_ACTION = 'company.country_changed';
export const COUNTRY_LOCKED_MESSAGE =
  'Le pays et la devise ne peuvent plus être changés après la première vente. Contactez le support MyRestoGest.';

export interface CountryLockState {
  hasSales: boolean;
  unlocked: boolean;
  locked: boolean;
}

export async function readCountryLock(db: IDbClient, companyId: string): Promise<CountryLockState> {
  const r = await db.query(
    `SELECT
       EXISTS (
         SELECT 1 FROM public.sales
         WHERE company_id = $1 AND (status = 'completed' OR completed_at IS NOT NULL)
       ) AS has_sales,
       (SELECT action FROM public.audit_logs
        WHERE company_id = $1 AND action IN ($2, $3)
        ORDER BY created_at DESC, id DESC
        LIMIT 1) AS last_action`,
    [companyId, COUNTRY_UNLOCK_ACTION, COUNTRY_CHANGED_ACTION]
  );
  const hasSales = r.rows[0]?.has_sales === true;
  const unlocked = r.rows[0]?.last_action === COUNTRY_UNLOCK_ACTION;
  return { hasSales, unlocked, locked: hasSales && !unlocked };
}

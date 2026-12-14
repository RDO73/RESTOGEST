import { adminPool } from '../db/pool.js';

/**
 * Étape 3 (E3, E7) : établissements de l'organisation de l'établissement courant où la personne est
 * propriétaire ACTIVE (membre « owner » de l'organisation et affectation active, non suspendue, dans un
 * établissement actif). Sert de portée aux vues consolidées, à l'historique et aux affectations.
 */
export async function ownerCompaniesInCurrentOrg(
  actorUserId: string,
  currentCompanyId: string
): Promise<Array<{ id: string; name: string }>> {
  const res = await adminPool.query(
    `SELECT c.id, c.name
     FROM public.companies cur
     JOIN public.companies c ON c.organization_id = cur.organization_id
     JOIN public.organization_members om
       ON om.organization_id = c.organization_id AND om.user_id = $1 AND om.org_role = 'owner' AND om.is_active = TRUE
     JOIN public.company_users cu
       ON cu.company_id = c.id AND cu.user_id = $1 AND cu.is_active = TRUE AND cu.suspended_at IS NULL
     WHERE cur.id = $2 AND c.is_active = TRUE
     ORDER BY c.name`,
    [actorUserId, currentCompanyId]
  );
  return res.rows;
}

/** Le demandeur est-il propriétaire (accès complet) de l'établissement courant ? */
export function isActorOwner(req: any): boolean {
  if (String(req.auth?.role || '').toUpperCase() === 'SUPER_ADMIN') return true;
  return req.auth?.permissions?.all === true;
}

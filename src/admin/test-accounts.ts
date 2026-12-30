import type { IDbClient } from '../db/pool.js';
import { DEMO_TENANT_ID } from '../db/demo-seed.js';
import { isReservedAddress } from './payment-request-mail.js';

/**
 * Super-Admin lot 2 (suite), livraison 3 : les comptes de test ne faussent plus les chiffres.
 *
 * Décision du propriétaire : la marque « compte de test » est notée dans le journal administrateur
 * (admin_audit_log, immuable), SANS migration. L'état d'un restaurant est donné par sa DERNIÈRE ligne réussie
 * « client.test_marked » ou « client.test_unmarked » : marquer puis retirer la marque laisse les deux lignes.
 *
 * RÈGLE : c'est l'administrateur qui marque, jamais le logiciel. Aucune marque n'est déduite du nom
 * (« Le Test », « Démo Grill » sont de vrais restaurants possibles), ni de l'adresse, ni d'autre chose.
 * La liste des comptes « qui ressemblent à des tests » n'est qu'une PROPOSITION, chaque compte se marque à la main.
 *
 * La marque ne change que l'administration (Accueil, revenus, nombre de clients, bandeau et e-mail des
 * paiements en retard, e-mail de refus). Le restaurant lui-même ne voit aucune différence : ce module n'est
 * jamais lu par les écrans ni par l'API des restaurants.
 */
export const TEST_MARKED_ACTION = 'client.test_marked';
export const TEST_UNMARKED_ACTION = 'client.test_unmarked';

/** Sous-requête : identifiants des établissements dont la dernière ligne de marque est « marqué ». */
export const MARKED_TEST_IDS_SQL = `(SELECT m.company_id FROM (
      SELECT DISTINCT ON (l.company_id) l.company_id, l.action
      FROM public.admin_audit_log l
      WHERE l.action IN ('${TEST_MARKED_ACTION}', '${TEST_UNMARKED_ACTION}')
        AND l.success = TRUE AND l.company_id IS NOT NULL
      ORDER BY l.company_id, l.created_at DESC, l.id DESC
    ) m WHERE m.action = '${TEST_MARKED_ACTION}')`;

type Db = Pick<IDbClient, 'query'>;

export interface TestMark {
  marked: boolean;
  /** Dernière ligne de marque (posée ou retirée) : quand et par qui. */
  changedAt: string | null;
  changedBy: string | null;
}

export async function readTestMark(db: Db, companyId: string): Promise<TestMark> {
  const res = await db.query(
    `SELECT l.action, l.created_at, a.full_name
     FROM public.admin_audit_log l
     LEFT JOIN public.admin_users a ON a.id = l.admin_user_id
     WHERE l.company_id = $1 AND l.success = TRUE AND l.action IN ($2, $3)
     ORDER BY l.created_at DESC, l.id DESC
     LIMIT 1`,
    [companyId, TEST_MARKED_ACTION, TEST_UNMARKED_ACTION]
  );
  const r = res.rows[0];
  return {
    marked: r?.action === TEST_MARKED_ACTION,
    changedAt: r?.created_at ? new Date(r.created_at).toISOString() : null,
    changedBy: r?.full_name || null,
  };
}

export async function isMarkedTestAccount(db: Db, companyId: string): Promise<boolean> {
  return (await readTestMark(db, companyId)).marked;
}

/**
 * Pas d'e-mail de refus : établissement de démonstration ou de la plateforme, compte marqué « test » par
 * l'administrateur, ou adresse réservée qui ne peut rien recevoir (.invalid, .example, .test, .localhost).
 * Le NOM n'entre plus en compte : un vrai restaurant reçoit toujours son e-mail.
 */
export function skipsRejectionMail(company: { id: string; marked: boolean }, ownerEmail?: string | null): boolean {
  if (company.id === DEMO_TENANT_ID || company.id === '00000000-0000-0000-0000-000000000000') return true;
  if (company.marked) return true;
  return Boolean(ownerEmail && isReservedAddress(ownerEmail));
}

// ---------------------------------------------------------------------------------------------
// Proposition seulement : comptes qui RESSEMBLENT à des tests (rien n'est marqué ici)
// ---------------------------------------------------------------------------------------------
const LOOKALIKE_RULES: Array<{ re: RegExp; why: string }> = [
  { re: /ne pas facturer/i, why: 'le nom contient « ne pas facturer »' },
  { re: /(^|[^\p{L}])qa([^\p{L}]|$)/iu, why: 'le nom contient « QA »' },
  { re: /(^|[^\p{L}])tests?([^\p{L}]|$)/iu, why: 'le nom contient « test »' },
  { re: /(^|[^\p{L}])d[ée]mo([^\p{L}]|$)/iu, why: 'le nom contient « démo »' },
  { re: /(^|[^\p{L}])audit([^\p{L}]|$)/iu, why: 'le nom contient « audit »' },
];

export function lookalikeReason(name: string, ownerEmail: string | null): string | null {
  for (const r of LOOKALIKE_RULES) if (r.re.test(name || '')) return r.why;
  if (ownerEmail && isReservedAddress(ownerEmail)) return 'adresse e-mail réservée aux essais';
  return null;
}

/** Clients principaux non marqués qui ressemblent à des tests, pour que l'administrateur décide un par un. */
export async function loadTestLookalikes(db: Db, principalWhere: string, ownerLateral: string) {
  const res = await db.query(
    `SELECT c.id, c.name, COALESCE(c.country_code, 'SN') AS country_code, c.created_at, o.owner_email
     FROM public.companies c
     LEFT JOIN public.company_subscriptions cs ON cs.company_id = c.id
     ${ownerLateral}
     WHERE ${principalWhere}
       AND c.id NOT IN ${MARKED_TEST_IDS_SQL}
     ORDER BY c.created_at DESC
     LIMIT 2000`
  );
  const out: Array<{ companyId: string; name: string; countryCode: string; createdAt: string; why: string }> = [];
  for (const r of res.rows as any[]) {
    const why = lookalikeReason(String(r.name || ''), r.owner_email || null);
    if (why) out.push({ companyId: r.id, name: r.name, countryCode: r.country_code, createdAt: r.created_at, why });
  }
  return out;
}

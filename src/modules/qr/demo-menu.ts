import type { Request, Response } from 'express';
import { adminPool } from '../../db/pool.js';
import { DEMO_TENANT_ID } from '../../db/demo-seed.js';
import { describeErrorForLog } from '../../db/pg-resilience.js';

/**
 * Adresse stable du menu QR de démonstration (/menu-demo), imprimée dans la vitrine de la page d'accueil.
 *
 * Les jetons de table de la démo peuvent changer (un visiteur peut régénérer un QR ou désactiver une table) :
 * cette adresse retrouve à chaque visite une table active du SEUL compte démo et redirige vers son menu public.
 * Lecture seule (une requête SELECT), aucune donnée exposée hormis le jeton déjà public de la table.
 * Si la démo est absente ou la base indisponible : redirection vers la page d'accueil, jamais d'erreur.
 */
export async function findDemoMenuToken(): Promise<string | null> {
  const result = await adminPool.query(
    `SELECT dt.qr_token
     FROM public.dining_tables dt
     WHERE dt.company_id = $1
       AND dt.is_active = TRUE
       AND dt.qr_token IS NOT NULL
       AND LENGTH(dt.qr_token) >= 12
     ORDER BY (CASE WHEN dt.code = 'T04' THEN 0 WHEN dt.table_type = 'table' THEN 1 ELSE 2 END),
              dt.created_at ASC,
              dt.code ASC
     LIMIT 1`,
    [DEMO_TENANT_ID]
  );
  const token = result.rows[0]?.qr_token;
  return typeof token === 'string' && /^[A-Za-z0-9_-]{12,200}$/.test(token) ? token : null;
}

export async function demoMenuRedirect(_req: Request, res: Response): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  try {
    const token = await findDemoMenuToken();
    if (token) {
      res.redirect(302, `/menu/${encodeURIComponent(token)}`);
      return;
    }
  } catch (err) {
    console.warn(`[MENU DÉMO] table de démonstration introuvable : ${describeErrorForLog(err)}`);
  }
  res.redirect(302, '/');
}

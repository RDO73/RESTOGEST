import crypto from 'node:crypto';
import type { IDbClient } from '../../db/pool.js';

type Queryable = Pick<IDbClient, 'query'>;

/**
 * Lien du menu fixe (migration 022) : le « QR du menu » des affiches, flyers, WhatsApp et Facebook
 * ne dépend d'aucune table. Il ne change que si le propriétaire le demande lui-même
 * (« Changer le lien du menu », avec son mot de passe).
 */

/** Code et nom enregistrés sur une commande passée avec le lien du menu (aucune table). */
export const MENU_ORDER_CODE = 'MENU';
export const MENU_ORDER_NAME = 'QR du menu';
/** Type de « point » renvoyé au menu public pour le lien du menu (pas une valeur de dining_tables). */
export const MENU_ENTRY_TYPE = 'menu';
/** Longueur maximale de « Où êtes-vous assis ? » (enregistré dans le nom de la commande, 120 caractères). */
export const SEAT_LOCATION_MAX = 60;

export function generateMenuToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

/** Nom enregistré sur une commande du lien du menu : « QR du menu », ou « Sur place : <place> ». */
export function menuOrderName(orderType: string, seatLocation?: string | null): string {
  if (orderType !== 'dine_in') return MENU_ORDER_NAME;
  const seat = String(seatLocation || '').replace(/\s+/g, ' ').trim().slice(0, SEAT_LOCATION_MAX);
  return seat ? `Sur place : ${seat}` : 'Sur place (place non précisée)';
}

/**
 * Textes du menu ouvert par le lien du menu (affiche, flyer, WhatsApp, Facebook) : le client n'est pas
 * à une table. Les textes par défaut parlent de « votre table » ; avec le lien du menu, on dit
 * « votre téléphone ». Un texte écrit par le restaurant lui-même n'est jamais changé.
 */
export const MENU_LINK_TAGLINE = 'Commandez directement depuis votre téléphone';
export const MENU_LINK_WELCOME = 'Bienvenue ! Choisissez vos plats et commandez directement depuis votre téléphone.';
const DEFAULT_TABLE_TAGLINES = new Set(['Commandez directement depuis votre table', 'Commandez depuis votre table']);
const DEFAULT_TABLE_WELCOMES = new Set([
  'Bienvenue ! Scannez, personnalisez et commandez directement depuis votre table.',
  'Bienvenue ! Sélectionnez vos plats, boissons ou pâtisseries et envoyez votre commande en un clic.',
]);
const isDefaultText = (value: string | null | undefined, defaults: Set<string>) => {
  const v = String(value ?? '').replace(/\s+/g, ' ').trim();
  return v === '' || defaults.has(v);
};
export function menuLinkTagline(tagline: string | null | undefined): string {
  return isDefaultText(tagline, DEFAULT_TABLE_TAGLINES) ? MENU_LINK_TAGLINE : String(tagline);
}
export function menuLinkWelcome(welcome: string | null | undefined): string {
  return isDefaultText(welcome, DEFAULT_TABLE_WELCOMES) ? MENU_LINK_WELCOME : String(welcome);
}

/** Place du client pour la caisse : « Sur place : terrasse » → « terrasse » ; sinon chaîne vide. */
export function menuSeatOf(orderName: string | null | undefined): string {
  const m = /^Sur place : (.+)$/.exec(String(orderName || ''));
  return m ? m[1].trim() : '';
}

/**
 * Donne un lien du menu au restaurant s'il n'en a pas encore (réglages créés avant la migration
 * sans passer par elle, ou cas imprévu). Ne fait rien s'il en a déjà un. Renvoie le lien.
 */
export async function ensureMenuToken(db: Queryable, companyId: string): Promise<string | null> {
  const cur = await db.query(`SELECT menu_token FROM public.qr_menu_settings WHERE company_id = $1`, [companyId]);
  if (cur.rows.length === 0) return null;
  if (cur.rows[0].menu_token) return String(cur.rows[0].menu_token);
  const upd = await db.query(
    `UPDATE public.qr_menu_settings
        SET menu_token = $2, menu_token_changed_at = NOW(), updated_at = NOW()
      WHERE company_id = $1 AND menu_token IS NULL
      RETURNING menu_token`,
    [companyId, generateMenuToken()]
  );
  if (upd.rows[0]?.menu_token) return String(upd.rows[0].menu_token);
  const again = await db.query(`SELECT menu_token FROM public.qr_menu_settings WHERE company_id = $1`, [companyId]);
  return again.rows[0]?.menu_token ? String(again.rows[0].menu_token) : null;
}

export type PublicEntry =
  | { kind: 'menu'; table: Record<string, any> }
  | { kind: 'table'; table: Record<string, any> };

/**
 * Menu public : le lien du menu est cherché EN PREMIER, puis les liens de table.
 * Pour le lien du menu, renvoie un « point » sans table (id null, type « menu »), toujours actif :
 * aucune action sur les tables ne peut le casser.
 * `companyColumns` : colonnes de companies à joindre (alias c), comme les requêtes existantes.
 */
export async function resolvePublicEntry(
  db: Queryable,
  token: string,
  companyColumns: string,
  opts: { lockTable?: boolean } = {}
): Promise<PublicEntry | null> {
  const menuRes = await db.query(
    `SELECT qms.company_id, ${companyColumns}
       FROM public.qr_menu_settings qms
       JOIN public.companies c ON c.id = qms.company_id
      WHERE qms.menu_token = $1`,
    [token]
  );
  if (menuRes.rows.length > 0) {
    const row = menuRes.rows[0];
    return {
      kind: 'menu',
      table: {
        ...row,
        id: null,
        company_id: row.company_id,
        code: MENU_ORDER_CODE,
        name: MENU_ORDER_NAME,
        zone: '',
        seats: 1,
        table_type: MENU_ENTRY_TYPE,
        current_status: 'free',
        is_active: true,
      },
    };
  }
  const tableRes = await db.query(
    `SELECT dt.*, ${companyColumns}
       FROM public.dining_tables dt
       JOIN public.companies c ON c.id = dt.company_id
      WHERE dt.qr_token = $1${opts.lockTable ? '\n      FOR UPDATE OF dt' : ''}`,
    [token]
  );
  if (tableRes.rows.length === 0) return null;
  return { kind: 'table', table: tableRes.rows[0] };
}

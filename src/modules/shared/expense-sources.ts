import type { IDbClient } from '../../db/pool.js';
import { hasPermission } from '../../auth/permissions.js';

/**
 * Lot C, étape 2 : d'où sort l'argent d'une dépense ou d'un paiement d'achat, selon le pays
 * (décision du propriétaire du 19/12/2026).
 *  - Sénégal : Caisse, Wave, Orange Money, Free Money, Banque, Poche du gérant, Autre.
 *  - Guinée  : Caisse, Orange Money, MTN MoMo, Banque, Poche du gérant, Autre.
 * Seule « Caisse » touche le tiroir (et donc le Z).
 */
export const EXPENSE_SOURCES_BY_COUNTRY: Record<'SN' | 'GN', readonly string[]> = {
  SN: ['cash', 'wave', 'orange_money', 'free_money', 'bank', 'manager_pocket', 'other'],
  GN: ['cash', 'orange_money', 'mtn_momo', 'bank', 'manager_pocket', 'other'],
};

export const ALL_EXPENSE_SOURCES = ['cash', 'wave', 'orange_money', 'free_money', 'mtn_momo', 'bank', 'manager_pocket', 'other'] as const;
export type ExpenseSource = (typeof ALL_EXPENSE_SOURCES)[number];

export const EXPENSE_SOURCE_LABELS: Record<string, string> = {
  cash: 'Caisse',
  wave: 'Wave',
  orange_money: 'Orange Money',
  free_money: 'Free Money',
  mtn_momo: 'MTN MoMo',
  bank: 'Banque',
  manager_pocket: 'Poche du gérant',
  other: 'Autre',
  unknown: 'Source non renseignée',
};

export function expenseSourcesFor(country: string | null | undefined): readonly string[] {
  return String(country || '').toUpperCase() === 'GN' ? EXPENSE_SOURCES_BY_COUNTRY.GN : EXPENSE_SOURCES_BY_COUNTRY.SN;
}

/** Pays du restaurant actif (Sénégal par défaut, comme partout ailleurs). */
export async function readCompanyCountry(client: IDbClient, companyId: string): Promise<'SN' | 'GN'> {
  const r = await client.query(`SELECT COALESCE(country_code, 'SN') AS country_code FROM public.companies WHERE id = $1`, [companyId]);
  return String(r.rows[0]?.country_code || 'SN').toUpperCase() === 'GN' ? 'GN' : 'SN';
}

/** Photo du reçu : visible par le propriétaire et le gérant seulement. */
export function canSeeReceipts(auth: { permissions?: any; role?: string } | undefined): boolean {
  if (!auth) return false;
  if (String(auth.role || '').toUpperCase() === 'SUPER_ADMIN') return false;
  return hasPermission(auth.permissions, 'staff:manage', auth.role);
}

/** Photo du reçu : 500 Ko au plus côté serveur (le téléphone la réduit à ~300 Ko avant l'envoi). */
export const RECEIPT_MAX_BYTES = 512000;
export const RECEIPT_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

export function decodeReceipt(input: { mimeType: string; data: string } | null | undefined):
  | { ok: true; mimeType: string; bytes: Buffer }
  | { ok: false; message: string }
  | null {
  if (!input) return null;
  const mimeType = String(input.mimeType || '').toLowerCase();
  if (!(RECEIPT_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return { ok: false, message: 'La photo du reçu doit être une image (JPEG, PNG ou WebP).' };
  }
  const raw = String(input.data || '').replace(/^data:[^,]*,/, '');
  if (!/^[A-Za-z0-9+/=\s]+$/.test(raw)) return { ok: false, message: 'La photo du reçu est illisible.' };
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.length === 0) return { ok: false, message: 'La photo du reçu est vide.' };
  if (bytes.length > RECEIPT_MAX_BYTES) {
    return { ok: false, message: 'La photo du reçu est trop lourde (500 Ko au plus). Reprenez-la ou choisissez une image plus petite.' };
  }
  return { ok: true, mimeType, bytes };
}

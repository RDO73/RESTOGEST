/**
 * Moyens de paiement par pays (décision du 20/12/2026) — même règle partout (POS, Z à l'écran, WhatsApp,
 * e-mail et .TXT, tableau de bord, ticket, encaissement QR) :
 *   Sénégal : Espèces, Wave, Orange Money, Free Money, Carte bancaire, Virement / Chèque.
 *   Guinée  : Espèces, Orange Money, MTN MoMo, Carte bancaire, Virement / Chèque.
 *
 * Un paiement mobile est enregistré « mobile_money » avec le nom du moyen dans la référence. Les anciennes
 * ventes gardent le moyen avec lequel elles ont été payées : on ne modifie aucune donnée, on les classe.
 */
export type MobileMoneyChannel = 'wave' | 'orangeMoney' | 'freeMoney' | 'mtnMomo' | 'otherMobileMoney';

export function classifyMobileMoney(reference: string | null | undefined): MobileMoneyChannel {
  const r = String(reference || '').toLowerCase();
  // MTN MoMo d'abord : « momo » contient « om », qui désignait Orange Money dans les anciennes références.
  if (r.includes('mtn') || r.includes('momo')) return 'mtnMomo';
  if (r.includes('free')) return 'freeMoney';
  if (r.includes('wave')) return 'wave';
  if (r.includes('orange') || r.includes('om')) return 'orangeMoney';
  return 'otherMobileMoney';
}

/** Libellé enregistré dans la référence pour les moyens mobiles nommés. */
export const MOBILE_MONEY_REFERENCE: Record<string, string> = {
  wave: 'Wave',
  orange_money: 'Orange Money',
  free_money: 'Free Money',
  mtn_momo: 'MTN MoMo',
};

/**
 * Référence enregistrée : le nom du moyen (Wave, MTN MoMo…) est gardé même quand une référence de
 * transaction est saisie (« Wave · 12345 »), pour que le paiement soit rangé sur la bonne ligne du Z.
 */
export function paymentReference(inferred: string | null, typed: string | null | undefined): string | null {
  const t = String(typed || '').trim();
  if (!inferred) return t || null;
  if (!t) return inferred;
  if (t.toLowerCase().includes(inferred.toLowerCase())) return t;
  return `${inferred} · ${t}`.slice(0, 255);
}

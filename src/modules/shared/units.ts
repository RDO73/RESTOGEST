/**
 * Lot D (D3) : unité accordée à la quantité (« 24 bouteilles », « 1 bouteille », « 1,5 bouteille »),
 * même règle que l'écran (src/public/js/catalog-helpers.js, unitFor). Unités courtes (kg, g, L, cl, ml) inchangées.
 */
const UNIT_ALIASES: Record<string, string> = {
  unit: 'pièce', units: 'pièce', unité: 'pièce', u: 'pièce', piece: 'pièce', pcs: 'pièce', pc: 'pièce',
  bottle: 'bouteille', can: 'canette', cup: 'tasse',
};
const UNIT_PLURALS: Record<string, string> = {
  pièce: 'pièces', portion: 'portions', plat: 'plats', sac: 'sacs', bouteille: 'bouteilles', canette: 'canettes',
  sachet: 'sachets', boîte: 'boîtes', tasse: 'tasses', verre: 'verres', bol: 'bols',
};
const SHORT_UNITS = new Set(['kg', 'g', 'mg', 'l', 'dl', 'cl', 'ml']);

export function unitFor(qty: unknown, unit: unknown): string {
  const raw = String(unit ?? '').trim();
  const u = !raw ? 'pièce' : UNIT_ALIASES[raw.toLowerCase()] || raw;
  const n = Math.abs(Number(qty));
  if (!Number.isFinite(n) || n < 2) return u;
  const key = u.toLowerCase();
  if (SHORT_UNITS.has(key)) return u;
  if (UNIT_PLURALS[key]) return UNIT_PLURALS[key];
  if (/^[a-zàâäéèêëîïôöùûüç]{3,}$/i.test(u) && /[aeiouyàâäéèêëîïôöùûü]/i.test(u) && !/[sxz]$/i.test(u)) return `${u}s`;
  return u;
}

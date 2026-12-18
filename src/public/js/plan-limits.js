// Limites d'une formule d'abonnement dépassées par l'utilisation actuelle (écran Abonnement).
// Module pur (sans DOM) : testé par tests/readonly-and-limits-ui.test.ts.

const LIMITS = [
  { usageKey: 'activeUsers', planKey: 'max_users', fallback: 10, one: 'utilisateur actif', many: 'utilisateurs actifs', unlimitedFrom: 999 },
  { usageKey: 'activeTables', planKey: 'max_tables', fallback: 50, one: 'table active', many: 'tables actives', unlimitedFrom: 999 },
  { usageKey: 'activeProducts', planKey: 'max_products', fallback: 500, one: 'produit actif', many: 'produits actifs', unlimitedFrom: 9999 },
  { usageKey: 'activeLocations', planKey: 'max_locations', fallback: 1, one: 'site', many: 'sites', unlimitedFrom: Infinity },
];

const fmtInt = (n) => Number(n).toLocaleString('fr-FR').replace(/[\u202F\u2009]/g, '\u00A0');

/**
 * Retourne la liste des limites dépassées, ex. ["16 tables actives pour 15 autorisées"].
 * Liste vide si aucune limite n'est dépassée ou si l'utilisation est inconnue.
 */
export function describePlanOverages(usage, plan) {
  if (!usage || !plan) return [];
  const out = [];
  for (const l of LIMITS) {
    const used = Number(usage[l.usageKey] || 0);
    const max = Number(plan[l.planKey] || l.fallback);
    if (!Number.isFinite(used) || !Number.isFinite(max) || max >= l.unlimitedFrom || used <= max) continue;
    const allowedWord = l.planKey === 'max_users' || l.planKey === 'max_products' || l.planKey === 'max_locations'
      ? (max > 1 ? 'autorisés' : 'autorisé')
      : (max > 1 ? 'autorisées' : 'autorisée');
    out.push(`${fmtInt(used)} ${used > 1 ? l.many : l.one} pour ${fmtInt(max)} ${allowedWord}`);
  }
  return out;
}

/**
 * Montant affiché dans un texte envoyé par le serveur : même règle que l'application
 * (« 15 000 FCFA » au Sénégal, « 225 000 GNF » en Guinée). Le code ISO en base ne change pas.
 */
const CURRENCY_LABELS: Record<string, string> = { XOF: 'FCFA', GNF: 'GNF' };
const WHOLE_UNIT_CURRENCIES = new Set(['XOF', 'GNF']);

export function currencyLabel(code: string | null | undefined): string {
  const c = String(code || 'XOF').trim().toUpperCase();
  return CURRENCY_LABELS[c] || c;
}

export function formatMoneyText(amount: number | string | null | undefined, currency: string | null | undefined): string {
  const n = Number(amount ?? 0);
  const safe = Number.isFinite(n) ? n : 0;
  // FCFA et GNF n'ont pas de centimes : affichage arrondi au franc près (jamais « -0 »)
  const whole = WHOLE_UNIT_CURRENCIES.has(String(currency || 'XOF').trim().toUpperCase());
  const value = whole ? Math.sign(safe) * Math.round(Math.abs(safe)) || 0 : safe;
  const digits = value
    .toLocaleString('fr-FR', { minimumFractionDigits: 0, maximumFractionDigits: whole ? 0 : 2 })
    .replace(/[  ]/g, ' ');
  return `${digits} ${currencyLabel(currency)}`;
}

/**
 * Montant affiché dans un texte envoyé par le serveur : même règle que l'application
 * (« 15 000 FCFA » au Sénégal, « 225 000 GNF » en Guinée). Le code ISO en base ne change pas.
 */
const CURRENCY_LABELS: Record<string, string> = { XOF: 'FCFA', GNF: 'GNF' };

export function currencyLabel(code: string | null | undefined): string {
  const c = String(code || 'XOF').trim().toUpperCase();
  return CURRENCY_LABELS[c] || c;
}

export function formatMoneyText(amount: number | string | null | undefined, currency: string | null | undefined): string {
  const n = Number(amount ?? 0);
  const digits = (Number.isFinite(n) ? n : 0)
    .toLocaleString('fr-FR', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
    .replace(/[  ]/g, ' ');
  return `${digits} ${currencyLabel(currency)}`;
}

// Confirmation d'un fond de caisse inhabituellement élevé (simple fenêtre, jamais de blocage).
// Seuils ≈ 1 500 € dans la devise de l'établissement, arrondis à un montant rond (décision du 14/12/2026).
// Module pur (sans DOM) : testé par tests/readonly-and-limits-ui.test.ts.

export const CASH_OPENING_CONFIRM_THRESHOLDS = Object.freeze({
  XOF: 1_000_000, // franc CFA BCEAO (≈ 1 525 €)
  XAF: 1_000_000, // franc CFA BEAC (≈ 1 525 €)
  GNF: 15_000_000, // franc guinéen
  NGN: 2_500_000, // naira
  GHS: 25_000, // cedi
  KES: 200_000, // shilling kényan
  RWF: 2_000_000, // franc rwandais
  SLE: 35_000, // leone
  LRD: 300_000, // dollar libérien
  MAD: 15_000, // dirham
  TND: 5_000, // dinar tunisien
  EUR: 1_500,
  USD: 1_500,
});

/** Seuil de confirmation pour une devise (devise inconnue : celui du franc CFA). */
export function cashOpeningConfirmThreshold(currency) {
  const code = String(currency || '').trim().toUpperCase();
  return CASH_OPENING_CONFIRM_THRESHOLDS[code] ?? CASH_OPENING_CONFIRM_THRESHOLDS.XOF;
}

/** Vrai si le montant saisi dépasse le seuil de la devise et doit être confirmé. */
export function needsCashOpeningConfirmation(amount, currency) {
  const n = Number(amount);
  return Number.isFinite(n) && n > cashOpeningConfirmThreshold(currency);
}

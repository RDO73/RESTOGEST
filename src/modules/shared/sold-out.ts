/**
 * Lot D (D4) : « Épuisé aujourd'hui ». Le produit redevient disponible tout seul au prochain 5 h du matin
 * à Dakar et à Conakry (UTC+0, sans heure d'été) : pas à minuit, car le service continue souvent après minuit.
 */
export const SOLD_OUT_RESET_HOUR_UTC = 5;

export function nextSoldOutReset(now: Date = new Date()): Date {
  const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), SOLD_OUT_RESET_HOUR_UTC, 0, 0, 0));
  if (now.getTime() >= reset.getTime()) reset.setUTCDate(reset.getUTCDate() + 1);
  return reset;
}

export function soldOutMessage(name: string): string {
  return `« ${name} » est épuisé aujourd’hui. Il revient tout seul à 5 h du matin, ou dès qu’on le remet en vente.`;
}

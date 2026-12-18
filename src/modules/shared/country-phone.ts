/**
 * Règles de numéro de téléphone par pays (Guinée, Sénégal) : +indicatif suivi de 9 chiffres,
 * espaces acceptés. Utilisées pour les clients et pour le WhatsApp de l'inscription.
 */
export type PhoneRule = { dial: string; group: number[]; example: string; country: string };

export const PHONE_RULES: Record<string, PhoneRule> = {
  GN: { dial: '224', group: [3, 2, 2, 2], example: '+224 622 12 34 56', country: 'la Guinée' },
  SN: { dial: '221', group: [2, 3, 2, 2], example: '+221 77 123 45 67', country: 'le Sénégal' },
};

/** Numéro national à 9 chiffres (sans indicatif) si le format est valide pour ce pays, sinon null. */
export function nationalDigits(raw: string, rule: { dial: string }): string | null {
  let compact = raw.replace(/[\s\-().]/g, '');
  if (compact.startsWith('00')) compact = `+${compact.slice(2)}`;
  if (compact.startsWith('+')) {
    if (!compact.startsWith(`+${rule.dial}`)) return null;
    compact = compact.slice(rule.dial.length + 1);
  }
  return /^\d{9}$/.test(compact) ? compact : null;
}

export function formatPhone(national: string, rule: { dial: string; group: number[] }): string {
  const parts: string[] = [];
  let i = 0;
  for (const g of rule.group) {
    parts.push(national.slice(i, i + g));
    i += g;
  }
  return `+${rule.dial} ${parts.join(' ')}`;
}

export function invalidPhoneMessage(rule: PhoneRule, label = 'Numéro'): string {
  return `${label} invalide : pour ${rule.country}, saisissez +${rule.dial} suivi de 9 chiffres (ex. ${rule.example}).`;
}

/**
 * Contrôle d'un numéro pour un pays donné. Pays sans règle connue : null (le contrôle général s'applique).
 */
export function checkCountryPhone(raw: string, countryCode: string, label = 'Numéro'): { value: string } | { error: string } | null {
  const rule = PHONE_RULES[String(countryCode || '').toUpperCase()];
  if (!rule) return null;
  const national = nationalDigits(String(raw || '').trim(), rule);
  if (!national) return { error: invalidPhoneMessage(rule, label) };
  return { value: formatPhone(national, rule) };
}

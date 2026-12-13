import { z, ZodIssueCode, type ZodErrorMap } from 'zod';

/**
 * Messages de validation en français clair, pour TOUS les schémas Zod du serveur.
 * Ils s'affichent sous le champ concerné : ils ne répètent donc pas le nom du champ.
 * Un message explicite fourni par un schéma (ex. `.min(8, '…')`) reste prioritaire.
 */
const plural = (n: number | bigint, singular: string, pluralWord: string) => `${n} ${Number(n) > 1 ? pluralWord : singular}`;

export const frenchErrorMap: ZodErrorMap = (issue, ctx) => {
  switch (issue.code) {
    case ZodIssueCode.invalid_type:
      if (issue.received === 'undefined' || issue.received === 'null') return { message: 'Ce champ est obligatoire.' };
      if (issue.expected === 'number' || issue.expected === 'integer') return { message: 'Saisissez un nombre valide.' };
      if (issue.expected === 'boolean') return { message: 'Valeur oui / non attendue.' };
      if (issue.expected === 'date') return { message: 'Saisissez une date valide.' };
      return { message: 'Valeur invalide.' };
    case ZodIssueCode.invalid_string:
      if (issue.validation === 'email') return { message: 'Adresse e-mail invalide (ex. nom@domaine.com).' };
      if (issue.validation === 'uuid' || issue.validation === 'cuid') return { message: 'Identifiant invalide.' };
      if (issue.validation === 'url') return { message: 'Adresse web invalide (ex. https://…).' };
      if (issue.validation === 'datetime' || issue.validation === 'date') return { message: 'Saisissez une date valide.' };
      return { message: 'Format invalide.' };
    case ZodIssueCode.too_small:
      if (issue.type === 'string') {
        if (Number(issue.minimum) <= 1) return { message: 'Ce champ est obligatoire.' };
        return { message: `Au moins ${plural(issue.minimum, 'caractère', 'caractères')}.` };
      }
      if (issue.type === 'number' || issue.type === 'bigint') {
        if (Number(issue.minimum) === 0) {
          return { message: issue.inclusive ? 'Saisissez un nombre positif ou nul.' : 'Saisissez un nombre strictement positif.' };
        }
        return { message: issue.inclusive ? `La valeur doit être au moins ${issue.minimum}.` : `La valeur doit être supérieure à ${issue.minimum}.` };
      }
      if (issue.type === 'array' || issue.type === 'set') return { message: `Ajoutez au moins ${plural(issue.minimum, 'élément', 'éléments')}.` };
      return { message: 'Valeur trop petite.' };
    case ZodIssueCode.too_big:
      if (issue.type === 'string') return { message: `${plural(issue.maximum, 'caractère', 'caractères')} au maximum.` };
      if (issue.type === 'number' || issue.type === 'bigint') {
        return { message: issue.inclusive ? `La valeur ne doit pas dépasser ${issue.maximum}.` : `La valeur doit être inférieure à ${issue.maximum}.` };
      }
      if (issue.type === 'array' || issue.type === 'set') return { message: `${plural(issue.maximum, 'élément', 'éléments')} au maximum.` };
      return { message: 'Valeur trop grande.' };
    case ZodIssueCode.invalid_enum_value:
    case ZodIssueCode.invalid_literal:
    case ZodIssueCode.invalid_union:
    case ZodIssueCode.invalid_union_discriminator:
      return { message: 'Choisissez une valeur proposée.' };
    case ZodIssueCode.not_multiple_of:
      return { message: `La valeur doit être un multiple de ${issue.multipleOf}.` };
    case ZodIssueCode.not_finite:
      return { message: 'Saisissez un nombre valide.' };
    case ZodIssueCode.invalid_date:
      return { message: 'Saisissez une date valide.' };
    case ZodIssueCode.unrecognized_keys:
      return { message: 'Données inattendues dans le formulaire.' };
    default:
      return { message: ctx.defaultError };
  }
};

z.setErrorMap(frenchErrorMap);

import crypto from 'node:crypto';

const IMAGE_DATA_URL_REGEX = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i;
const MAX_IMAGE_DATA_URL_CHARS = 700_000; // ~500 Ko après compression client

/**
 * Valide une photo produit (URL HTTPS sûre ou image base64 JPEG/PNG/WebP bornée).
 * Rejette explicitement SVG/scripts et formats non supportés.
 */
export function validateProductImageUrl(raw: unknown): {
  valid: boolean;
  value: string | null;
  errorMessage?: string;
} {
  if (raw === undefined || raw === null) {
    return { valid: true, value: null };
  }
  const str = String(raw).trim();
  if (!str) {
    return { valid: true, value: null };
  }

  if (/^https?:\/\//i.test(str)) {
    if (str.length > 1024) {
      return {
        valid: false,
        value: null,
        errorMessage: "L'URL de la photo ne doit pas dépasser 1024 caractères.",
      };
    }
    return { valid: true, value: str };
  }

  if (/^data:image\/svg/i.test(str)) {
    return {
      valid: false,
      value: null,
      errorMessage: 'Le format SVG est refusé pour des raisons de sécurité. Utilisez JPEG, PNG ou WebP.',
    };
  }

  const m = IMAGE_DATA_URL_REGEX.exec(str);
  if (!m) {
    return {
      valid: false,
      value: null,
      errorMessage: 'Format photo non pris en charge. Utilisez un fichier JPEG, PNG ou WebP.',
    };
  }

  if (str.length > MAX_IMAGE_DATA_URL_CHARS) {
    return {
      valid: false,
      value: null,
      errorMessage: 'La photo compressée dépasse la limite maximale (500 Ko). Choisissez une image plus légère.',
    };
  }

  return { valid: true, value: str };
}

/**
 * Normalise un numéro WhatsApp international (E.164 souple : +221..., +224..., +33...).
 */
export function normalizeWhatsappPhone(raw: unknown): {
  valid: boolean;
  value: string | null;
  errorMessage?: string;
} {
  if (raw === undefined || raw === null) {
    return { valid: true, value: null };
  }
  const trimmed = String(raw).trim();
  if (!trimmed) {
    return { valid: true, value: null };
  }

  let compact = trimmed.replace(/[\s\-().]/g, '');
  if (compact.startsWith('00')) {
    compact = `+${compact.slice(2)}`;
  }

  const digits = compact.replace(/[^\d]/g, '');
  if (!/^\+?\d{7,15}$/.test(compact) || digits.length < 7 || digits.length > 15) {
    return {
      valid: false,
      value: null,
      errorMessage:
        'Numéro WhatsApp invalide : saisissez un format international valide (ex: +221 77 123 45 67 ou +224 620 00 00 00).',
    };
  }

  return {
    valid: true,
    value: compact.startsWith('+') ? compact : `+${digits}`,
  };
}

/**
 * Valide un code PIN employé strict à 4 chiffres numériques.
 */
export function normalizeStaffPin(rawPin: unknown): string | null {
  const s = String(rawPin ?? '').trim();
  return /^\d{4}$/.test(s) ? s : null;
}

/**
 * Hache un PIN employé à 4 chiffres avec crypto.scryptSync + sel unique par employé.
 */
export function hashStaffPin(pin: string): string {
  const normalized = normalizeStaffPin(pin);
  if (!normalized) {
    throw new Error('Le code PIN doit contenir exactement 4 chiffres.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(normalized, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

/**
 * Vérification temps constant du PIN employé.
 */
export function verifyStaffPin(pin: string, storedHash: string | null | undefined): boolean {
  const normalized = normalizeStaffPin(pin);
  if (!normalized || !storedHash || !storedHash.startsWith('scrypt$')) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, hexDigest] = parts;
  if (!salt || !hexDigest) return false;
  try {
    const candidate = crypto.scryptSync(normalized, salt, 32);
    const expected = Buffer.from(hexDigest, 'hex');
    if (candidate.length !== expected.length) return false;
    return crypto.timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}

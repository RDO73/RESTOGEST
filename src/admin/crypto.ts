import crypto from 'node:crypto';

/**
 * Super-Admin lot 1 — chiffrement des secrets TOTP et empreintes.
 *
 * Clé maîtresse : ADMIN_TOTP_ENCRYPTION_KEY (32 octets en base64), lue dans l'environnement et jamais
 * journalisée. Deux sous-clés en sont dérivées (HKDF-SHA-256) : chiffrement des secrets TOTP
 * (AES-256-GCM) et empreinte des codes de secours (HMAC-SHA-256).
 * Sans clé valide, toute opération lève AdminCryptoUnavailableError : la connexion administrateur est
 * refusée (on ne tombe jamais en mode sans double authentification).
 */
export class AdminCryptoUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = 'ADMIN_MFA_UNAVAILABLE';
  constructor() {
    super('Double authentification indisponible : configuration du serveur incomplète.');
  }
}

export const CURRENT_KEY_VERSION = 1;

interface Keys {
  enc: Buffer;
  recovery: Buffer;
}
let cached: { raw: string; keys: Keys } | null = null;

function loadKeys(): Keys {
  const raw = String(process.env.ADMIN_TOTP_ENCRYPTION_KEY || '').trim();
  if (cached && cached.raw === raw) return cached.keys;
  if (!raw) throw new AdminCryptoUnavailableError();
  let master: Buffer;
  try {
    master = Buffer.from(raw, 'base64');
  } catch {
    throw new AdminCryptoUnavailableError();
  }
  if (master.length !== 32) throw new AdminCryptoUnavailableError();
  const derive = (info: string) => Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), info, 32));
  const keys = { enc: derive('restogest-admin-totp-v1'), recovery: derive('restogest-admin-recovery-v1') };
  cached = { raw, keys };
  return keys;
}

/** Vrai si la clé est présente et valide (sans jamais la révéler). */
export function adminCryptoReady(): boolean {
  try {
    loadKeys();
    return true;
  } catch {
    return false;
  }
}

/** Chiffre un secret TOTP, lié à l'administrateur (données associées) : format v1:iv:tag:chiffré. */
export function encryptTotpSecret(secret: Buffer, adminUserId: string): string {
  const { enc } = loadKeys();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', enc, iv);
  cipher.setAAD(Buffer.from(`admin:${adminUserId}`, 'utf8'));
  const ct = Buffer.concat([cipher.update(secret), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

export function decryptTotpSecret(payload: string, adminUserId: string): Buffer {
  const { enc } = loadKeys();
  const parts = String(payload || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Secret TOTP illisible');
  const decipher = crypto.createDecipheriv('aes-256-gcm', enc, Buffer.from(parts[1], 'base64'));
  decipher.setAAD(Buffer.from(`admin:${adminUserId}`, 'utf8'));
  decipher.setAuthTag(Buffer.from(parts[2], 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()]);
}

// Codes de secours : XXXX-XXXX-XX, alphabet sans caractères ambigus (30 symboles, ~49 bits).
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function generateRecoveryCode(): string {
  let s = '';
  while (s.length < 10) {
    const b = crypto.randomBytes(1)[0];
    if (b < 240) s += RECOVERY_ALPHABET[b % 30];
  }
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 10)}`;
}

export function normalizeRecoveryCode(input: string): string | null {
  const s = String(input || '').toUpperCase().replace(/[\s-]/g, '');
  if (s.length !== 10) return null;
  for (const ch of s) if (!RECOVERY_ALPHABET.includes(ch)) return null;
  return s;
}

export function hashRecoveryCode(normalized: string): string {
  const { recovery } = loadKeys();
  return crypto.createHmac('sha256', recovery).update(normalized).digest('hex');
}

/** Jeton de session opaque (32 octets) ; seule son empreinte SHA-256 est stockée. */
export function generateSessionSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSessionSecret(token: string): string {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function randomCsrfToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function timingSafeEqualText(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

import crypto from 'node:crypto';
import QRCode from 'qrcode';

/**
 * TOTP (RFC 6238) avec node:crypto : HMAC-SHA-1, 6 chiffres, pas de 30 s, marge de ±1 pas.
 * L'anti-rejeu est assuré par l'appelant : un pas accepté doit être strictement supérieur au dernier
 * pas utilisé sur cet appareil (admin_mfa_factors.last_used_step).
 */
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW = 1;

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = String(text || '').toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('Base32 invalide');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): Buffer {
  return crypto.randomBytes(20);
}

export function currentStep(nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS, algorithm: 'sha1' | 'sha256' | 'sha512' = 'sha1'): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm, secret).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin =
    ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export function totpAt(secret: Buffer, step: number): string {
  return hotp(secret, step);
}

export function normalizeTotpCode(input: string): string | null {
  const s = String(input || '').replace(/\s/g, '');
  return /^\d{6}$/.test(s) ? s : null;
}

/**
 * Vérifie un code à ±1 pas. Renvoie le pas accepté, ou null.
 * Un pas inférieur ou égal à lastUsedStep est refusé (anti-rejeu).
 */
export function verifyTotp(secret: Buffer, code: string, lastUsedStep: number, nowMs = Date.now()): number | null {
  const normalized = normalizeTotpCode(code);
  if (!normalized) return null;
  const now = currentStep(nowMs);
  let matched: number | null = null;
  for (let delta = -TOTP_WINDOW; delta <= TOTP_WINDOW; delta += 1) {
    const step = now + delta;
    const expected = totpAt(secret, step);
    // comparaison à temps constant ; on parcourt toute la fenêtre
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(normalized)) && step > lastUsedStep) {
      matched = matched === null ? step : Math.max(matched, step);
    }
  }
  return matched;
}

export function otpauthUri(secret: Buffer, accountEmail: string, issuer = 'MyRestoGest Admin'): string {
  const label = encodeURIComponent(`${issuer}:${accountEmail}`);
  const params = new URLSearchParams({
    secret: base32Encode(secret),
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

export async function otpauthQrDataUrl(uri: string): Promise<string> {
  return QRCode.toDataURL(uri, { errorCorrectionLevel: 'M', margin: 2, width: 240 });
}

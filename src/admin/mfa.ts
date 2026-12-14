import crypto from 'node:crypto';
import { adminPool, type IDbClient } from '../db/pool.js';
import { ADMIN_LIMITS } from './config.js';
import {
  CURRENT_KEY_VERSION,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCode,
  hashRecoveryCode,
  normalizeRecoveryCode,
} from './crypto.js';
import { base32Encode, generateTotpSecret, otpauthQrDataUrl, otpauthUri, verifyTotp } from './totp.js';

type Db = Pick<IDbClient, 'query'>;

export interface FactorMatch {
  factorId: string;
  label: string;
  step: number;
}

/**
 * Vérifie un code TOTP sur les appareils confirmés du compte. L'anti-rejeu est garanti en base :
 * le pas n'est accepté que si la mise à jour conditionnelle (last_used_step < pas) réussit.
 */
export async function verifyAdminTotp(adminUserId: string, code: string, db: Db = adminPool): Promise<FactorMatch | null> {
  const r = await db.query(
    `SELECT id, label, secret_ciphertext, last_used_step FROM public.admin_mfa_factors
      WHERE admin_user_id = $1 AND type = 'totp' AND confirmed_at IS NOT NULL AND revoked_at IS NULL
      ORDER BY created_at ASC`,
    [adminUserId]
  );
  for (const f of r.rows) {
    const secret = decryptTotpSecret(f.secret_ciphertext, adminUserId);
    const step = verifyTotp(secret, code, Number(f.last_used_step || 0));
    if (step === null) continue;
    const upd = await db.query(
      `UPDATE public.admin_mfa_factors SET last_used_step = $2, last_used_at = NOW()
        WHERE id = $1 AND last_used_step < $2 RETURNING id`,
      [f.id, step]
    );
    if (upd.rows.length > 0) return { factorId: f.id, label: f.label, step };
  }
  return null;
}

export async function remainingRecoveryCodes(adminUserId: string, db: Db = adminPool): Promise<number> {
  const r = await db.query(
    `SELECT COUNT(*)::INT AS n FROM public.admin_recovery_codes
      WHERE admin_user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
    [adminUserId]
  );
  return Number(r.rows[0]?.n || 0);
}

/** Consomme un code de secours (usage unique). Renvoie le nombre de codes restants, ou null. */
export async function consumeRecoveryCode(adminUserId: string, input: string, db: Db = adminPool): Promise<number | null> {
  const normalized = normalizeRecoveryCode(input);
  if (!normalized) return null;
  const upd = await db.query(
    `UPDATE public.admin_recovery_codes SET used_at = NOW()
      WHERE admin_user_id = $1 AND code_hash = $2 AND used_at IS NULL AND revoked_at IS NULL
      RETURNING id`,
    [adminUserId, hashRecoveryCode(normalized)]
  );
  if (upd.rows.length === 0) return null;
  return remainingRecoveryCodes(adminUserId, db);
}

/** Annule les codes encore valables et en crée 10 nouveaux, renvoyés UNE seule fois (jamais stockés en clair). */
export async function regenerateRecoveryCodes(adminUserId: string, db: Db = adminPool): Promise<string[]> {
  await db.query(
    `UPDATE public.admin_recovery_codes SET revoked_at = NOW()
      WHERE admin_user_id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING id`,
    [adminUserId]
  );
  const batchId = crypto.randomUUID();
  const codes: string[] = [];
  while (codes.length < ADMIN_LIMITS.recoveryCodesCount) {
    const code = generateRecoveryCode();
    if (codes.includes(code)) continue;
    codes.push(code);
  }
  for (const code of codes) {
    await db.query(
      `INSERT INTO public.admin_recovery_codes (admin_user_id, batch_id, code_hash) VALUES ($1, $2, $3)`,
      [adminUserId, batchId, hashRecoveryCode(normalizeRecoveryCode(code)!)]
    );
  }
  return codes;
}

export class FactorLimitError extends Error {
  readonly statusCode = 409;
  readonly code = 'ADMIN_FACTOR_LIMIT';
  constructor() {
    super(`${ADMIN_LIMITS.maxFactors} appareils au plus : retirez-en un avant d'en ajouter un autre.`);
  }
}

export interface PendingFactor {
  factorId: string;
  label: string;
  secretText: string;
  otpauthUri: string;
  qrDataUrl: string;
}

/**
 * Prépare un nouvel appareil (non confirmé). Le secret n'est montré qu'à cette étape ; un
 * enrôlement précédent non confirmé est annulé.
 */
export async function startFactor(adminUserId: string, email: string, label: string, db: Db = adminPool): Promise<PendingFactor> {
  const count = await db.query(
    `SELECT COUNT(*)::INT AS n FROM public.admin_mfa_factors
      WHERE admin_user_id = $1 AND confirmed_at IS NOT NULL AND revoked_at IS NULL`,
    [adminUserId]
  );
  if (Number(count.rows[0]?.n || 0) >= ADMIN_LIMITS.maxFactors) throw new FactorLimitError();
  await db.query(
    `UPDATE public.admin_mfa_factors SET revoked_at = NOW()
      WHERE admin_user_id = $1 AND confirmed_at IS NULL AND revoked_at IS NULL RETURNING id`,
    [adminUserId]
  );
  const secret = generateTotpSecret();
  const cleanLabel = (label || 'Téléphone').trim().slice(0, 60) || 'Téléphone';
  const ins = await db.query(
    `INSERT INTO public.admin_mfa_factors (admin_user_id, type, label, secret_ciphertext, key_version)
     VALUES ($1, 'totp', $2, $3, $4) RETURNING id`,
    [adminUserId, cleanLabel, encryptTotpSecret(secret, adminUserId), CURRENT_KEY_VERSION]
  );
  const uri = otpauthUri(secret, email);
  return {
    factorId: ins.rows[0].id,
    label: cleanLabel,
    secretText: base32Encode(secret).replace(/(.{4})/g, '$1 ').trim(),
    otpauthUri: uri,
    qrDataUrl: await otpauthQrDataUrl(uri),
  };
}

/** Confirme l'appareil en cours d'enrôlement avec un premier code. */
export async function confirmFactor(adminUserId: string, factorId: string, code: string, db: Db = adminPool): Promise<{ label: string } | null> {
  const r = await db.query(
    `SELECT id, label, secret_ciphertext FROM public.admin_mfa_factors
      WHERE id = $1 AND admin_user_id = $2 AND confirmed_at IS NULL AND revoked_at IS NULL
        AND created_at > NOW() - INTERVAL '30 minutes'
      LIMIT 1`,
    [factorId, adminUserId]
  );
  const f = r.rows[0];
  if (!f) return null;
  const step = verifyTotp(decryptTotpSecret(f.secret_ciphertext, adminUserId), code, 0);
  if (step === null) return null;
  const count = await db.query(
    `SELECT COUNT(*)::INT AS n FROM public.admin_mfa_factors
      WHERE admin_user_id = $1 AND confirmed_at IS NOT NULL AND revoked_at IS NULL`,
    [adminUserId]
  );
  if (Number(count.rows[0]?.n || 0) >= ADMIN_LIMITS.maxFactors) throw new FactorLimitError();
  const upd = await db.query(
    `UPDATE public.admin_mfa_factors SET confirmed_at = NOW(), last_used_step = $2, last_used_at = NOW()
      WHERE id = $1 AND confirmed_at IS NULL AND revoked_at IS NULL RETURNING id`,
    [factorId, step]
  );
  return upd.rows.length > 0 ? { label: f.label } : null;
}

export async function listFactors(adminUserId: string, db: Db = adminPool) {
  const r = await db.query(
    `SELECT id, label, type, created_at, confirmed_at, last_used_at FROM public.admin_mfa_factors
      WHERE admin_user_id = $1 AND confirmed_at IS NOT NULL AND revoked_at IS NULL
      ORDER BY created_at ASC`,
    [adminUserId]
  );
  return r.rows.map((f) => ({
    id: f.id,
    label: f.label,
    type: f.type,
    createdAt: f.created_at,
    confirmedAt: f.confirmed_at,
    lastUsedAt: f.last_used_at,
  }));
}

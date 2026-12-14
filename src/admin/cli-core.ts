import os from 'node:os';
import { adminPasswordProblem, hashAdminPassword } from './passwords.js';

/**
 * Super-Admin lot 1 — opérations des scripts en ligne de commande (scripts/admin-creer.mts,
 * scripts/admin-urgence-mfa.mts). Ce module ne charge NI le fichier .env NI la connexion du serveur :
 * le script fournit explicitement sa connexion (db). Il n'existe aucune route HTTP équivalente.
 */
export interface CliDb {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export function cliOperator(): Record<string, string> {
  let user = 'inconnu';
  try {
    user = os.userInfo().username;
  } catch {
    // ignoré
  }
  return { machine: os.hostname().slice(0, 80), utilisateur_systeme: user.slice(0, 80) };
}

async function audit(db: CliDb, adminUserId: string | null, action: string, details: Record<string, unknown>, targetId?: string | null) {
  await db.query(
    `INSERT INTO public.admin_audit_log (admin_user_id, action, target_type, target_id, success, details, user_agent_short)
     VALUES ($1, $2, 'admin_user', $3, TRUE, $4::jsonb, 'ligne de commande')`,
    [adminUserId, action, targetId || adminUserId, JSON.stringify(details)]
  );
}

export interface CreateAdminInput {
  email: string;
  fullName: string;
  role?: 'owner' | 'support' | 'accounting' | 'read_only';
  password: string;
  /** Ajout explicite et confirmé alors qu'un compte existe déjà. */
  allowAddition?: boolean;
}

export class CliRefusal extends Error {}

/** Crée un compte administrateur (double authentification à enrôler à la première connexion). */
export async function createAdminAccount(db: CliDb, input: CreateAdminInput): Promise<{ id: string; email: string }> {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CliRefusal('Adresse e-mail invalide.');
  const fullName = input.fullName.trim();
  if (fullName.length < 2) throw new CliRefusal('Nom trop court.');
  const problem = adminPasswordProblem(input.password, email);
  if (problem) throw new CliRefusal(`Mot de passe refusé : ${problem}`);
  const existing = await db.query(`SELECT COUNT(*)::INT AS n FROM public.admin_users`);
  const count = Number(existing.rows[0]?.n || 0);
  if (count > 0 && !input.allowAddition) {
    throw new CliRefusal(`${count} compte(s) administrateur existe(nt) déjà : ajout refusé sans l'option --ajout confirmée.`);
  }
  const dup = await db.query(`SELECT 1 FROM public.admin_users WHERE email = $1`, [email]);
  if (dup.rows.length > 0) throw new CliRefusal('Un compte administrateur existe déjà avec cette adresse.');
  const hash = await hashAdminPassword(input.password);
  const ins = await db.query(
    `INSERT INTO public.admin_users (email, full_name, password_hash, role, created_via)
     VALUES ($1, $2, $3, $4, 'cli') RETURNING id`,
    [email, fullName, hash, input.role || 'owner']
  );
  const id = ins.rows[0].id as string;
  await audit(db, id, 'admin.account.created_cli', { ...cliOperator(), role: input.role || 'owner', ajout: count > 0 }, id);
  return { id, email };
}

export interface EmergencyResult {
  adminUserId: string;
  email: string;
  fullName: string;
  revokedFactors: number;
  revokedRecoveryCodes: number;
  revokedSessions: number;
}

/**
 * Procédure d'urgence (plan § 5), dans UNE transaction : révoque appareils, codes de secours et
 * sessions, impose un nouvel enrôlement, journalise. Ne change pas le mot de passe, ne crée aucun accès.
 */
export async function emergencyResetMfa(db: CliDb, emailInput: string): Promise<EmergencyResult> {
  const email = emailInput.trim().toLowerCase();
  await db.query('BEGIN');
  try {
    const u = await db.query(`SELECT id, email, full_name FROM public.admin_users WHERE email = $1 FOR UPDATE`, [email]);
    if (u.rows.length === 0) throw new CliRefusal('Aucun compte administrateur avec cette adresse.');
    const admin = u.rows[0];
    const f = await db.query(
      `UPDATE public.admin_mfa_factors SET revoked_at = NOW() WHERE admin_user_id = $1 AND revoked_at IS NULL RETURNING id`,
      [admin.id]
    );
    const c = await db.query(
      `UPDATE public.admin_recovery_codes SET revoked_at = NOW()
        WHERE admin_user_id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING id`,
      [admin.id]
    );
    const s = await db.query(
      `UPDATE public.admin_sessions SET revoked_at = NOW(), revoked_reason = 'emergency_reset'
        WHERE admin_user_id = $1 AND revoked_at IS NULL RETURNING id`,
      [admin.id]
    );
    await db.query(`UPDATE public.admin_users SET mfa_reset_required = TRUE WHERE id = $1 RETURNING id`, [admin.id]);
    const result: EmergencyResult = {
      adminUserId: admin.id,
      email: admin.email,
      fullName: admin.full_name,
      revokedFactors: f.rows.length,
      revokedRecoveryCodes: c.rows.length,
      revokedSessions: s.rows.length,
    };
    await audit(db, admin.id, 'admin.mfa.emergency_reset', {
      ...cliOperator(),
      appareils_revoques: result.revokedFactors,
      codes_revoques: result.revokedRecoveryCodes,
      sessions_fermees: result.revokedSessions,
    });
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/** Hôte de la base, sans identifiants, pour l'afficher avant confirmation. */
export function describeDatabaseUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname}`;
  } catch {
    return 'adresse illisible';
  }
}

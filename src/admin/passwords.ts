import { ADMIN_LIMITS } from './config.js';

/** Sans dépendance à la base : utilisé par le serveur et par les scripts en ligne de commande. */
// ---------------------------------------------------------------------------------------------
// Mots de passe : Argon2id uniquement (aucun repli scrypt pour les administrateurs).
// ---------------------------------------------------------------------------------------------
const ARGON_OPTIONS = { memoryCost: 65536, timeCost: 3, parallelism: 4 } as const;

async function argon2Module() {
  try {
    return await import('argon2');
  } catch {
    const err = new Error('Argon2 indisponible : connexion administrateur refusée.') as Error & { statusCode: number; code: string };
    err.statusCode = 503;
    err.code = 'ADMIN_ARGON2_UNAVAILABLE';
    throw err;
  }
}

export async function hashAdminPassword(password: string): Promise<string> {
  const argon2 = await argon2Module();
  return argon2.hash(password, { type: argon2.argon2id, ...ARGON_OPTIONS });
}

let dummyHash: Promise<string> | null = null;

/** Vérifie un mot de passe ; sans compte, vérifie un hachage factice pour un temps de réponse égal. */
export async function verifyAdminPassword(hash: string | null, password: string): Promise<boolean> {
  const argon2 = await argon2Module();
  if (!hash || !hash.startsWith('$argon2id$')) {
    if (!dummyHash) dummyHash = argon2.hash('mot-de-passe-factice-administration', { type: argon2.argon2id, ...ARGON_OPTIONS });
    await argon2.verify(await dummyHash, password).catch(() => false);
    return false;
  }
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

const FORBIDDEN_PASSWORDS = new Set([
  'motdepasse123', 'motdepasse1234', 'password1234', 'password12345', 'azertyuiop12', 'azertyuiop123',
  'qwertyuiop12', '123456789012', '1234567890ab', 'myrestogest123', 'myrestogest2026', 'restogest2026',
  'administrateur', 'administrator', 'superadmin123', 'admin1234567', 'senegal2026!', 'dakar2026dakar',
]);

/** 12 caractères au moins, pas dans la liste interdite, pas l'adresse e-mail. Renvoie le message d'erreur ou null. */
export function adminPasswordProblem(password: string, email?: string | null): string | null {
  const p = String(password || '');
  if (p.length < ADMIN_LIMITS.minPasswordLength) return `Au moins ${ADMIN_LIMITS.minPasswordLength} caractères.`;
  if (p.length > 200) return 'Mot de passe trop long (200 caractères au plus).';
  const lower = p.toLowerCase();
  if (FORBIDDEN_PASSWORDS.has(lower)) return 'Ce mot de passe est trop courant : choisissez-en un autre.';
  if (/^(.)\1+$/.test(p)) return 'Ce mot de passe est trop simple : choisissez-en un autre.';
  if (email && lower.includes(email.toLowerCase().split('@')[0]) && email.split('@')[0].length >= 4) {
    return 'Le mot de passe ne doit pas contenir votre adresse e-mail.';
  }
  return null;
}

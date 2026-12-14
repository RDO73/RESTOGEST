import dotenv from 'dotenv';
dotenv.config();
dotenv.config({ path: '.env.local', override: true });

const defaultPgliteDir = process.env.VERCEL ? '/tmp/restogest-pglite' : './data/pglite';

const explicitDbType = process.env.DATABASE_TYPE?.trim().toLowerCase();
const cloudPostgresUrl =
  process.env.POSTGRES_URL ||
  process.env.DATABASE_URL_UNPOOLED ||
  process.env.POSTGRES_URL_NON_POOLING ||
  process.env.DATABASE_URL;

const hasPostgresUrl =
  typeof cloudPostgresUrl === 'string' &&
  /^postgres(ql)?:\/\//i.test(cloudPostgresUrl);

const databaseType: 'embedded' | 'postgres' =
  explicitDbType === 'embedded'
    ? 'embedded'
    : explicitDbType === 'postgres' || hasPostgresUrl
      ? 'postgres'
      : 'embedded';

const resolvedAppUrl =
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL ||
  'postgresql://restogest_app:app_secure_password@localhost:5432/restogest';

const resolvedAdminUrl =
  process.env.DATABASE_ADMIN_URL ||
  process.env.DATABASE_URL_UNPOOLED ||
  process.env.POSTGRES_URL_NON_POOLING ||
  resolvedAppUrl;

/**
 * Super-Admin lot 1 : aucun secret par défaut dans le code. Sans JWT_SECRET, le serveur refuse de démarrer
 * (dans tous les environnements ; les tests fixent leur propre valeur dans vitest.config.ts).
 */
function requireSecret(name: string, minLength: number): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Configuration incomplète : la variable ${name} est obligatoire (aucune valeur par défaut). Démarrage refusé.`);
  }
  if (value.length < minLength) {
    throw new Error(`Configuration invalide : ${name} doit contenir au moins ${minLength} caractères. Démarrage refusé.`);
  }
  return value;
}

export const config = {
  port: parseInt(process.env.PORT || '4000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseType,
  pgliteDir: process.env.PGLITE_DATA_DIR || defaultPgliteDir,
  databaseUrl: resolvedAppUrl,
  databaseAdminUrl: resolvedAdminUrl,
  jwt: {
    // Présence exigée partout (aucune valeur par défaut). La longueur n'est pas imposée ici pour ne pas
    // bloquer un secret de production existant dont la longueur n'est pas vérifiable sans le lire.
    secret: requireSecret('JWT_SECRET', 1),
    expiresIn: process.env.JWT_EXPIRES_IN || '24h',
  },
  /**
   * Ancien identifiant Super-Admin (variables d'environnement), sans valeur par défaut.
   * Livraison A : il ne sert qu'UNE fois, à créer le premier compte administrateur nominatif
   * (src/admin/auth.router.ts, POST /api/admin/auth/login) ; dès qu'un compte existe, il ne permet plus aucune connexion.
   * Livraison B : supprimé du code.
   */
  legacySuperAdmin: {
    email: process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase() || null,
    password: process.env.SUPER_ADMIN_PASSWORD || null,
    fullName: process.env.SUPER_ADMIN_NAME?.trim() || 'Propriétaire MyRestoGest',
  },
};

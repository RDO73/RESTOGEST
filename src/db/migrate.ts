import { describeErrorForLog } from './pg-resilience.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminPool, type IDbPool } from './pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveMigrationsDir(customDir?: string): string {
  if (customDir) {
    return path.resolve(customDir);
  }
  const candidates = [
    path.resolve(__dirname, '../schema/migrations'),
    path.resolve(__dirname, '../../src/schema/migrations'),
    path.resolve(process.cwd(), 'dist/schema/migrations'),
    path.resolve(process.cwd(), 'src/schema/migrations'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      return dir;
    }
  }
  throw new Error(`Répertoire des migrations introuvable : ${candidates.join(' | ')}`);
}

async function execSql(pool: IDbPool, sql: string): Promise<void> {
  if ('exec' in pool && typeof (pool as any).exec === 'function') {
    await (pool as any).exec(sql);
    return;
  }
  const client = await pool.connect();
  try {
    await client.query(sql);
  } finally {
    client.release();
  }
}

export const MIGRATION_FILE_PATTERN = /^\d+_.*\.sql$/i;

export function computeMigrationChecksum(sql: string): string {
  return crypto.createHash('sha256').update(sql).digest('hex');
}

/** Liste triée des fichiers de migration numérotés. */
export function listMigrationFiles(migrationsDir?: string): string[] {
  const dir = resolveMigrationsDir(migrationsDir);
  const files = fs
    .readdirSync(dir)
    .filter((f) => MIGRATION_FILE_PATTERN.test(f))
    .sort((a, b) => a.localeCompare(b, 'en'));
  if (files.length === 0) {
    throw new Error(`Aucun fichier de migration trouvé dans : ${dir}`);
  }
  return files;
}

export function getLatestMigrationFilename(migrationsDir?: string): string {
  const files = listMigrationFiles(migrationsDir);
  return files[files.length - 1];
}

export interface MigrationState {
  /** Fichiers présents dans le code (attendus en base). */
  expected: string[];
  /** Migrations enregistrées dans public.schema_migrations. */
  recorded: string[];
  /** Fichiers du code absents de la base. */
  pending: string[];
  /** Migrations enregistrées dont le fichier a été modifié depuis (empreinte différente). */
  checksumMismatches: string[];
  /** Migrations enregistrées en base mais absentes du code (déploiement plus ancien que la base). */
  unknownRecorded: string[];
  /** Dernière migration enregistrée (ordre des fichiers), ou null. */
  schemaVersion: string | null;
}

/**
 * Lot 1 / étape 1 : compare l'ENSEMBLE des migrations du code avec l'ensemble enregistré en base
 * (et pas seulement la dernière), empreintes comprises.
 */
export async function inspectMigrationState(
  pool: Pick<IDbPool, 'query'>,
  options: { verifyChecksums?: boolean; migrationsDir?: string } = {}
): Promise<MigrationState> {
  const dir = resolveMigrationsDir(options.migrationsDir);
  const expected = listMigrationFiles(dir);
  const regRes = await pool.query("SELECT to_regclass('public.schema_migrations') AS reg");
  const recordedMap = new Map<string, string>();
  if (regRes.rows[0]?.reg) {
    const rows = await pool.query('SELECT filename, checksum_sha256 FROM public.schema_migrations');
    for (const r of rows.rows) recordedMap.set(String(r.filename), String(r.checksum_sha256 || '').trim());
  }
  const recorded = [...recordedMap.keys()].sort((a, b) => a.localeCompare(b, 'en'));
  const expectedSet = new Set(expected);
  const pending = expected.filter((f) => !recordedMap.has(f));
  const unknownRecorded = recorded.filter((f) => !expectedSet.has(f));
  const checksumMismatches: string[] = [];
  if (options.verifyChecksums) {
    for (const file of expected) {
      const rec = recordedMap.get(file);
      if (!rec) continue;
      const sql = fs.readFileSync(path.join(dir, file), 'utf-8');
      if (computeMigrationChecksum(sql) !== rec) checksumMismatches.push(file);
    }
  }
  const appliedKnown = expected.filter((f) => recordedMap.has(f));
  return {
    expected,
    recorded,
    pending,
    checksumMismatches,
    unknownRecorded,
    schemaVersion: appliedKnown.length > 0 ? appliedKnown[appliedKnown.length - 1] : null,
  };
}

export async function applyMigrations(
  pool: IDbPool = adminPool,
  migrationsDir?: string
): Promise<{ applied: string[]; skipped: string[] }> {
  // Les tests appliquent le schéma à chaque fichier : pas de journal verbeux sous Vitest.
  const quiet = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
  const dir = resolveMigrationsDir(migrationsDir);
  const files = listMigrationFiles(dir);

  const regRes = await pool.query("SELECT to_regclass('public.schema_migrations') AS reg");
  if (!regRes.rows[0]?.reg) {
    await execSql(
      pool,
      `CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename VARCHAR(255) PRIMARY KEY,
        checksum_sha256 CHAR(64) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );`
    );
  }

  const existingRes = await pool.query(
    'SELECT filename, checksum_sha256 FROM public.schema_migrations'
  );
  const existing = new Map<string, string>(
    existingRes.rows.map((r: any) => [String(r.filename), String(r.checksum_sha256)])
  );

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    const fullPath = path.join(dir, file);
    const sql = fs.readFileSync(fullPath, 'utf-8');
    const checksum = computeMigrationChecksum(sql);

    if (existing.has(file)) {
      const recordedChecksum = existing.get(file);
      if (recordedChecksum !== checksum) {
        throw new Error(
          `Somme de contrôle modifiée pour la migration déjà appliquée "${file}" (attendu ${recordedChecksum}, trouvé ${checksum}).`
        );
      }
      skipped.push(file);
      continue;
    }

    const startedAt = Date.now();
    if (!quiet) console.log(`[MIGRATION] Application de ${file}…`);
    if ('exec' in pool && typeof (pool as any).exec === 'function') {
      await (pool as any).exec('BEGIN;');
      try {
        await (pool as any).exec(sql);
        await pool.query(
          'INSERT INTO public.schema_migrations (filename, checksum_sha256) VALUES ($1, $2)',
          [file, checksum]
        );
        await (pool as any).exec('COMMIT;');
      } catch (err) {
        await (pool as any).exec('ROLLBACK;').catch(() => {});
        throw new Error(`Échec de la migration "${file}": ${(err as Error).message}`);
      }
    } else {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(
          'INSERT INTO public.schema_migrations (filename, checksum_sha256) VALUES ($1, $2)',
          [file, checksum]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw new Error(`Échec de la migration "${file}": ${(err as Error).message}`);
      } finally {
        client.release();
      }
    }

    applied.push(file);
    if (!quiet) console.log(`[MIGRATION] Appliquée ${file} en ${Date.now() - startedAt} ms`);
  }

  return { applied, skipped };
}

async function runMigration() {
  console.log('[MIGRATION] Application des migrations ordonnées V1...');
  const { applied, skipped } = await applyMigrations(adminPool);
  console.log(
    `[MIGRATION] Terminé : ${applied.length} appliquée(s) [${applied.join(', ') || 'aucune'}], ${skipped.length} déjà à jour.`
  );
}

const isMain =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  runMigration()
    .catch((error) => {
      console.error('[MIGRATION ERROR]', describeErrorForLog(error));
      process.exitCode = 1;
    })
    .finally(async () => {
      await adminPool.end();
    });
}

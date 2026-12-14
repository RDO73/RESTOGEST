import { describeErrorForLog, hardenPgPool } from './pg-resilience.js';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { config } from '../config/env.js';
import { guardSequentialQueries, isSequentialGuardEnabled } from './sequential-guard.js';

const { Pool } = pg;

export interface IDbClient {
  query: (text: string, params?: any[]) => Promise<{ rows: any[]; rowCount?: number }>;
  release: () => void;
}

export interface IDbPool {
  query: (text: string, params?: any[]) => Promise<{ rows: any[]; rowCount?: number }>;
  connect: () => Promise<IDbClient>;
  end: () => Promise<void>;
  on?: (event: any, handler: any) => any;
}

// Classe adaptatrice pour PGlite respectant l'interface Pool de pg
class PGlitePoolAdapter implements IDbPool {
  private pgliteInstance: PGlite | null = null;
  private initPromise: Promise<PGlite> | null = null;
  private mutexChain: Promise<void> = Promise.resolve();
  private readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
  }

  private acquireMutex(): Promise<() => void> {
    let releaseNext!: () => void;
    const nextPromise = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    const prev = this.mutexChain;
    this.mutexChain = prev.then(() => nextPromise);
    return prev.then(() => {
      let released = false;
      return () => {
        if (!released) {
          released = true;
          releaseNext();
        }
      };
    });
  }

  private async getInstance(): Promise<PGlite> {
    if (this.pgliteInstance) {
      return this.pgliteInstance;
    }
    if (!this.initPromise) {
      this.initPromise = (async () => {
        if (!fs.existsSync(this.dataDir)) {
          fs.mkdirSync(this.dataDir, { recursive: true });
        }
        const db = new PGlite(this.dataDir);
        await db.waitReady;

        const reg = await db.query<{ mig: string | null; comp: string | null; dt: string | null; sc: string | null; uta: string | null }>(
          "SELECT to_regclass('public.schema_migrations') AS mig, to_regclass('public.companies') AS comp, to_regclass('public.dining_tables') AS dt, to_regclass('public.saas_countries') AS sc, to_regclass('public.user_terms_acceptances') AS uta"
        );
        const { applyMigrations, inspectMigrationState } = await import('./migrate.js');
        // Lot 1 / étape 1 : on compare l'ensemble des migrations (et non la seule dernière).
        let hasAllMigrations = false;
        if (reg.rows[0]?.mig) {
          const state = await inspectMigrationState({
            query: async (text: string, params?: any[]) => {
              const res = await db.query(text, params);
              return { rows: res.rows as any[], rowCount: res.rows.length };
            },
          });
          hasAllMigrations = state.pending.length === 0;
        }
        if (!reg.rows[0]?.mig || !reg.rows[0]?.comp || !reg.rows[0]?.dt || !reg.rows[0]?.sc || !reg.rows[0]?.uta || !hasAllMigrations) {
          const bootstrapPool: IDbPool & { exec: (sql: string) => Promise<void> } = {
            query: async (text: string, params?: any[]) => {
              const res = await db.query(text, params);
              return { rows: res.rows, rowCount: res.rows.length };
            },
            exec: async (sql: string) => {
              await db.exec(sql);
            },
            connect: async () => ({
              query: async (text: string, params?: any[]) => {
                const res = await db.query(text, params);
                return { rows: res.rows, rowCount: res.rows.length };
              },
              release: () => {},
            }),
            end: async () => {},
          };
          await applyMigrations(bootstrapPool);
        }

        this.pgliteInstance = db;
        return db;
      })();
    }
    return this.initPromise;
  }

  async query(text: string, params?: any[]): Promise<{ rows: any[]; rowCount?: number }> {
    const db = await this.getInstance();
    const release = await this.acquireMutex();
    try {
      const res = await db.query(text, params);
      return {
        rows: res.rows,
        rowCount: res.rows.length,
      };
    } finally {
      release();
    }
  }

  async exec(sql: string): Promise<void> {
    const db = await this.getInstance();
    const release = await this.acquireMutex();
    try {
      await db.exec(sql);
    } finally {
      release();
    }
  }

  async connect(): Promise<IDbClient> {
    const db = await this.getInstance();
    const release = await this.acquireMutex();
    const client: IDbClient = {
      query: async (text: string, params?: any[]) => {
        const res = await db.query(text, params);
        return {
          rows: res.rows,
          rowCount: res.rows.length,
        };
      },
      release,
    };
    // Étape 2 : en test, une requête lancée pendant une autre sur la même connexion fait échouer le test.
    return isSequentialGuardEnabled() ? guardSequentialQueries(client) : client;
  }

  async end(): Promise<void> {
    this.initPromise = null;
    if (this.pgliteInstance) {
      await this.pgliteInstance.close();
      this.pgliteInstance = null;
    }
  }

  async resetColdStart(): Promise<void> {
    await this.end();
    if (fs.existsSync(this.dataDir)) {
      fs.rmSync(this.dataDir, { recursive: true, force: true });
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
  }

  on(_event: string, _handler: (err: any) => void): void {
    // Événements d'erreur de pool simulés
  }
}

/**
 * Lot 1 / étape 1 : classe l'hôte d'une chaîne de connexion sans jamais l'afficher
 * (ni l'URL, ni l'utilisateur, ni le mot de passe, ni le nom d'hôte).
 */
export function classifyConnectionHost(connectionString: string | undefined | null): 'pooler' | 'direct' | 'local' | 'invalid' {
  if (!connectionString) return 'invalid';
  try {
    const host = new URL(connectionString).hostname.toLowerCase();
    if (!host) return 'invalid';
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return 'local';
    return /-pooler(\.|$)/.test(host) ? 'pooler' : 'direct';
  } catch {
    return 'invalid';
  }
}

function resolveAdminUrlSource(): string {
  if (process.env.DATABASE_ADMIN_URL) return 'DATABASE_ADMIN_URL';
  if (process.env.DATABASE_URL_UNPOOLED) return 'DATABASE_URL_UNPOOLED';
  if (process.env.POSTGRES_URL_NON_POOLING) return 'POSTGRES_URL_NON_POOLING';
  return "repli sur l'URL applicative";
}

function logAdminConnectionKind(): void {
  const kind = classifyConnectionHost(config.databaseAdminUrl);
  const source = resolveAdminUrlSource();
  const label = kind === 'pooler' ? '-pooler (PgBouncer)' : kind === 'direct' ? 'hôte direct' : kind === 'local' ? 'hôte local' : 'URL illisible';
  console.log(`[DATABASE] Connexion d'administration (migrations) : ${label} — source : ${source}`);
  if (kind === 'pooler') {
    console.warn(
      "[DATABASE WARNING] La connexion d'administration passe par un pooler : les migrations et le verrou consultatif exigent un hôte direct. Renseignez DATABASE_ADMIN_URL avec l'URL non poolée."
    );
  } else if (kind === 'invalid') {
    console.warn("[DATABASE WARNING] La connexion d'administration n'a pas pu être analysée.");
  }
}

/**
 * Connexion chiffrée ET certificat vérifié (nom d'hôte + autorité de certification), explicitement.
 *
 * pg 8 traite aujourd'hui `sslmode=require` / `prefer` / `verify-ca` comme `verify-full` et l'annonce
 * par un avertissement : en pg 9 ces modes prendront le sens libpq (chiffrement SANS vérification du
 * certificat pour `require`). On fixe donc `sslmode=verify-full` dans le code, sans toucher aux variables
 * d'environnement : comportement identique à celui d'aujourd'hui, avertissement supprimé, et aucune
 * dégradation silencieuse lors d'une future montée de version.
 * Hôte local (localhost / 127.0.0.1) et `sslmode=disable` / `no-verify` explicites : inchangés.
 * Sans `sslmode` dans l'URL, on ajoute `verify-full` (auparavant : certificat NON vérifié).
 */
export function normalizePgSslMode(connectionString: string): string {
  if (!connectionString) return connectionString;
  if (/@(localhost|127\.0\.0\.1|\[::1\])(:|\/|\?|$)/i.test(connectionString)) return connectionString;
  const sslmode = /[?&]sslmode=([^&#]*)/i.exec(connectionString);
  if (!sslmode) {
    return connectionString + (connectionString.includes('?') ? '&' : '?') + 'sslmode=verify-full';
  }
  const mode = decodeURIComponent(sslmode[1]).toLowerCase();
  if (mode === 'require' || mode === 'prefer' || mode === 'verify-ca' || mode === 'allow') {
    return connectionString.replace(/([?&])sslmode=[^&#]*/i, '$1sslmode=verify-full');
  }
  return connectionString;
}

let appPoolInstance: IDbPool;
let adminPoolInstance: IDbPool;

if (config.databaseType === 'embedded') {
  console.log(`[DATABASE] Mode base de données locale intégrée (PGlite) actif sur : ${config.pgliteDir}`);
  const embeddedPool = new PGlitePoolAdapter(config.pgliteDir);
  appPoolInstance = embeddedPool;
  adminPoolInstance = embeddedPool;
} else {
  console.log(`[DATABASE] Mode PostgreSQL externe actif`);
  logAdminConnectionKind();
  const buildPgConfig = (connectionString: string, max: number) => ({
    connectionString: normalizePgSslMode(connectionString),
    max,
    idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 12000,
  });

  appPoolInstance = new Pool(buildPgConfig(config.databaseUrl, 15));
  adminPoolInstance = new Pool(buildPgConfig(config.databaseAdminUrl, 10));

  // Coupure réseau (Neon, ECONNRESET…) : jamais d'arrêt du processus, connexion abîmée détruite
  hardenPgPool(appPoolInstance, 'APP');
  hardenPgPool(adminPoolInstance, 'ADMIN');
}

let pgReadyPromise: Promise<void> | null = null;

/**
 * Vérifie et applique automatiquement les 8 migrations SQL sur une base PostgreSQL
 * distante vierge (ex: Neon / Supabase via Vercel Marketplace), avec verrou consultatif.
 */
export async function ensureDatabaseReady(): Promise<void> {
  if (config.databaseType !== 'postgres') {
    await appPoolInstance.query('SELECT 1');
    return;
  }
  if (!pgReadyPromise) {
    pgReadyPromise = (async () => {
      try {
        const { applyMigrations, inspectMigrationState } = await import('./migrate.js');
        const probe = await adminPoolInstance.query(
          "SELECT to_regclass('public.schema_migrations') AS mig, to_regclass('public.companies') AS comp, to_regclass('public.dining_tables') AS dt, to_regclass('public.saas_countries') AS sc, to_regclass('public.user_terms_acceptances') AS uta"
        );
        const coreTablesPresent = Boolean(
          probe.rows[0]?.mig && probe.rows[0]?.comp && probe.rows[0]?.dt && probe.rows[0]?.sc && probe.rows[0]?.uta
        );
        if (coreTablesPresent) {
          // Lot 1 / étape 1 : comparaison de l'ENSEMBLE des migrations, empreintes comprises.
          const state = await inspectMigrationState(adminPoolInstance, { verifyChecksums: true });
          if (state.unknownRecorded.length > 0) {
            console.warn(
              `[MIGRATION WARNING] ${state.unknownRecorded.length} migration(s) enregistrée(s) en base mais absente(s) de ce déploiement : ${state.unknownRecorded.join(', ')}`
            );
          }
          if (state.pending.length === 0) {
            if (state.checksumMismatches.length > 0) {
              console.error(
                `[MIGRATION ERROR] Empreinte modifiée pour des migrations déjà appliquées : ${state.checksumMismatches.join(', ')}. Une migration publiée ne doit jamais être modifiée : créez une nouvelle migration.`
              );
            }
            console.log(
              `[MIGRATION] Schéma à jour : ${state.expected.length}/${state.expected.length} (dernière : ${state.schemaVersion})`
            );
            return;
          }
          console.log(
            `[MIGRATION] ${state.pending.length} migration(s) en attente : ${state.pending.join(', ')}`
          );
        } else {
          console.log('[MIGRATION] Base vierge ou incomplète : application du schéma complet.');
        }

        const lockClient = await adminPoolInstance.connect();
        try {
          await lockClient.query('SELECT pg_advisory_lock(73910421)');
          try {
            const { applied, skipped } = await applyMigrations(adminPoolInstance);
            console.log(
              `[MIGRATION] Terminé : ${applied.length} appliquée(s) [${applied.join(', ') || 'aucune'}], ${skipped.length} déjà à jour.`
            );
          } finally {
            await lockClient.query('SELECT pg_advisory_unlock(73910421)').catch(() => {});
          }
        } finally {
          lockClient.release();
        }
      } catch (err) {
        console.error('[MIGRATION ERROR]', describeErrorForLog(err));
        pgReadyPromise = null;
        throw err;
      }
    })();
  }
  return pgReadyPromise;
}

/**
 * Lot 1 / étape 1 : état du schéma exposé par /health (noms de fichiers uniquement,
 * aucune donnée sensible). Mis en cache 30 s pour ne pas solliciter la base à chaque sonde.
 */
export interface SchemaHealth {
  schemaVersion: string | null;
  migrationsApplied: number;
  migrationsExpected: number;
  pendingMigrations: string[];
}
let schemaHealthCache: { at: number; value: SchemaHealth } | null = null;

export async function getSchemaHealth(): Promise<SchemaHealth> {
  if (schemaHealthCache && Date.now() - schemaHealthCache.at < 30_000) return schemaHealthCache.value;
  const { inspectMigrationState } = await import('./migrate.js');
  const state = await inspectMigrationState(adminPoolInstance);
  const value: SchemaHealth = {
    schemaVersion: state.schemaVersion,
    migrationsApplied: state.expected.length - state.pending.length,
    migrationsExpected: state.expected.length,
    pendingMigrations: state.pending,
  };
  schemaHealthCache = { at: Date.now(), value };
  return value;
}

export async function resetEmbeddedDatabaseForColdStartSimulation(): Promise<void> {
  schemaHealthCache = null;
  pgReadyPromise = null;
  try {
    const { clearHydrationCaches } = await import('./demo-seed.js');
    clearHydrationCaches();
  } catch {
    // ignore
  }
  if (appPoolInstance instanceof PGlitePoolAdapter) {
    await appPoolInstance.resetColdStart();
  }
}

export const appPool = appPoolInstance;
export const adminPool = adminPoolInstance;

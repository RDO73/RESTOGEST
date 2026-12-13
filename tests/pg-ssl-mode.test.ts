import { describe, expect, it } from 'vitest';

/**
 * Connexion PostgreSQL distante : toujours chiffrée ET certificat vérifié (verify-full),
 * sans l'avertissement de dépréciation de pg 8 (modes require / prefer / verify-ca).
 */
describe('normalizePgSslMode', async () => {
  process.env.DATABASE_TYPE = 'embedded';
  const { normalizePgSslMode } = await import('../src/db/pool.js');
  const parse = (await import('pg-connection-string')).parse;

  const neon = 'postgresql://u:p@ep-x-pooler.c-2.eu-central-1.aws.neon.tech/neondb';

  it('remplace require / prefer / verify-ca par verify-full, sans toucher aux autres paramètres', () => {
    expect(normalizePgSslMode(`${neon}?sslmode=require&channel_binding=require`)).toBe(
      `${neon}?sslmode=verify-full&channel_binding=require`
    );
    expect(normalizePgSslMode(`${neon}?channel_binding=require&sslmode=prefer`)).toBe(
      `${neon}?channel_binding=require&sslmode=verify-full`
    );
    expect(normalizePgSslMode(`${neon}?sslmode=verify-ca`)).toBe(`${neon}?sslmode=verify-full`);
  });

  it('ajoute verify-full quand l’URL ne précise rien (auparavant : certificat non vérifié)', () => {
    expect(normalizePgSslMode(neon)).toBe(`${neon}?sslmode=verify-full`);
  });

  it('respecte un choix explicite (verify-full, disable, no-verify) et les bases locales', () => {
    expect(normalizePgSslMode(`${neon}?sslmode=verify-full`)).toBe(`${neon}?sslmode=verify-full`);
    expect(normalizePgSslMode(`${neon}?sslmode=disable`)).toBe(`${neon}?sslmode=disable`);
    expect(normalizePgSslMode(`${neon}?sslmode=no-verify`)).toBe(`${neon}?sslmode=no-verify`);
    expect(normalizePgSslMode('postgresql://u:p@localhost:5432/db')).toBe('postgresql://u:p@localhost:5432/db');
  });

  it('le résultat est analysé par pg en TLS vérifié, sans avertissement de sécurité', () => {
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.message);
    process.on('warning', onWarning);
    const cfg: any = parse(normalizePgSslMode(`${neon}?sslmode=require`));
    process.off('warning', onWarning);
    expect(cfg.ssl).toBeTruthy();
    expect(cfg.ssl.rejectUnauthorized).not.toBe(false);
    expect(warnings.filter((m) => m.includes('SECURITY WARNING'))).toEqual([]);
  });
});

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Lot 1 / étape 1 — garde-fou des migrations publiées.
 * Une migration déjà publiée (inscrite au manifeste) ne doit JAMAIS changer d'un octet :
 * sa somme de contrôle est enregistrée en production dans public.schema_migrations.
 */
const root = path.resolve(__dirname, '..');
const migrationsDir = path.join(root, 'src', 'schema', 'migrations');
const manifestPath = path.join(root, 'src', 'schema', 'migrations-manifest.json');

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(migrationsDir, file), 'utf-8')).digest('hex');
}

const files = fs
  .readdirSync(migrationsDir)
  .filter((f) => /^\d+_.*\.sql$/i.test(f))
  .sort((a, b) => a.localeCompare(b, 'en'));
const manifest: Record<string, string> = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')).migrations;

describe('Manifeste des migrations publiées', () => {
  it('aucune migration publiée n’a été modifiée ni supprimée', () => {
    const problems: string[] = [];
    for (const [file, expected] of Object.entries(manifest)) {
      if (!files.includes(file)) problems.push(`supprimée : ${file}`);
      else if (sha256(file) !== expected) problems.push(`modifiée : ${file}`);
    }
    expect(problems, 'Une migration publiée ne se modifie jamais : créez une nouvelle migration.').toEqual([]);
  });

  it('toute migration numérotée est inscrite au manifeste (node scripts/update-migrations-manifest.mjs)', () => {
    const missing = files.filter((f) => !(f in manifest));
    expect(missing).toEqual([]);
  });

  it('les numéros de migration sont uniques et croissants', () => {
    const numbers = files.map((f) => Number.parseInt(f.split('_')[0], 10));
    expect(new Set(numbers).size).toBe(numbers.length);
    expect([...numbers].sort((a, b) => a - b)).toEqual(numbers);
  });

  it('les fichiers SQL sont conservés à l’octet près par git (.gitattributes -text)', () => {
    const attrs = fs.readFileSync(path.join(root, '.gitattributes'), 'utf-8');
    expect(attrs).toMatch(/src\/schema\/migrations\/\*\.sql\s+-text/);
  });
});

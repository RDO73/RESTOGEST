#!/usr/bin/env node
/**
 * Manifeste des migrations publiées (lot 1 / étape 1).
 *
 * Usage : node scripts/update-migrations-manifest.mjs
 *
 * - AJOUTE au manifeste les nouvelles migrations numérotées (NNN_nom.sql).
 * - REFUSE (code de sortie 1) si une migration déjà inscrite a changé ou a disparu :
 *   une migration publiée ne se modifie jamais, on en crée une nouvelle.
 *
 * L'empreinte est calculée exactement comme dans src/db/migrate.ts
 * (SHA-256 du fichier lu en UTF-8), donc identique à public.schema_migrations.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDir = path.join(root, 'src', 'schema', 'migrations');
const manifestPath = path.join(root, 'src', 'schema', 'migrations-manifest.json');

const files = fs
  .readdirSync(migrationsDir)
  .filter((f) => /^\d+_.*\.sql$/i.test(f))
  .sort((a, b) => a.localeCompare(b, 'en'));

const current = Object.fromEntries(
  files.map((f) => [
    f,
    crypto.createHash('sha256').update(fs.readFileSync(path.join(migrationsDir, f), 'utf-8')).digest('hex'),
  ])
);

const manifest = fs.existsSync(manifestPath)
  ? JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))
  : { description: '', migrations: {} };

const problems = [];
for (const [file, sum] of Object.entries(manifest.migrations || {})) {
  if (!(file in current)) problems.push(`supprimée : ${file}`);
  else if (current[file] !== sum) problems.push(`modifiée : ${file}`);
}
if (problems.length > 0) {
  console.error('[MANIFESTE] Refus : des migrations publiées ont changé.');
  for (const p of problems) console.error(`  - ${p}`);
  console.error('Restaurez le fichier d’origine et créez une nouvelle migration numérotée.');
  process.exit(1);
}

const added = files.filter((f) => !(f in (manifest.migrations || {})));
const next = {
  description:
    'Empreintes SHA-256 des migrations publiées. Ne jamais modifier une entrée : ajouter une nouvelle migration puis lancer node scripts/update-migrations-manifest.mjs.',
  migrations: { ...(manifest.migrations || {}) },
};
for (const f of added) next.migrations[f] = current[f];

fs.writeFileSync(manifestPath, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
console.log(
  added.length > 0
    ? `[MANIFESTE] ${added.length} migration(s) ajoutée(s) : ${added.join(', ')}`
    : '[MANIFESTE] Aucune nouvelle migration : manifeste inchangé.'
);

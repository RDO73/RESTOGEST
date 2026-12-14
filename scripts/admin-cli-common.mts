import readline from 'node:readline/promises';
import fs from 'node:fs';
import pg from 'pg';
import { describeDatabaseUrl, type CliDb } from '../src/admin/cli-core.ts';

/**
 * Connexion des scripts d'administration. Volontairement SANS le fichier .env : l'adresse de la base
 * est donnée explicitement, par la variable ADMIN_CLI_DATABASE_URL ou par --url-fichier <chemin>
 * (fichier contenant l'adresse, à supprimer ensuite). L'adresse n'est jamais affichée en entier.
 */
export function argValue(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

export function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

export function databaseUrl(): string {
  const file = argValue('--url-fichier');
  const url = file ? fs.readFileSync(file, 'utf8').trim() : String(process.env.ADMIN_CLI_DATABASE_URL || '').trim();
  if (!/^postgres(ql)?:\/\//i.test(url)) {
    throw new Error('Adresse de la base manquante : ADMIN_CLI_DATABASE_URL ou --url-fichier <chemin> (le fichier .env n’est jamais lu).');
  }
  return url;
}

export async function connect(url: string): Promise<{ db: CliDb; close: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? undefined : { rejectUnauthorized: true } });
  await client.connect();
  return { db: client as unknown as CliDb, close: () => client.end() };
}

/** Demande une phrase de confirmation tapée à la main (ou fournie sur l'entrée standard). */
export async function confirmPhrase(expected: string, url: string): Promise<void> {
  console.log(`Base ciblée : ${describeDatabaseUrl(url)}`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`Pour confirmer, tapez exactement : ${expected}\n> `)).trim();
  rl.close();
  if (answer !== expected) throw new Error('Confirmation incorrecte : rien n’a été modifié.');
}

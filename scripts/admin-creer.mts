/**
 * Super-Admin lot 1 — création d'un compte administrateur en ligne de commande.
 *
 *   ADMIN_CLI_DATABASE_URL=… npx tsx scripts/admin-creer.mts --email qa.admin@exemple.invalid --nom "QA Admin" [--role owner] [--ajout]
 *
 * - Refuse si un compte existe déjà, sauf --ajout ET phrase de confirmation.
 * - Mot de passe : variable ADMIN_CLI_PASSWORD, sinon un mot de passe aléatoire est généré et affiché
 *   UNE fois (compte de test). La double authentification est enrôlée à la première connexion.
 * - Journalisé dans admin_audit_log (machine, utilisateur système). Aucun accès créé hors de la base.
 */
import crypto from 'node:crypto';
import { CliRefusal, createAdminAccount } from '../src/admin/cli-core.ts';
import { argValue, confirmPhrase, connect, databaseUrl, hasFlag } from './admin-cli-common.mts';

async function main() {
  const email = (argValue('--email') || '').trim().toLowerCase();
  const fullName = argValue('--nom') || '';
  const role = (argValue('--role') || 'owner') as 'owner' | 'support' | 'accounting' | 'read_only';
  if (!email || !fullName) throw new Error('Usage : --email <adresse> --nom "<nom>" [--role owner] [--ajout]');
  const url = databaseUrl();
  const allowAddition = hasFlag('--ajout');
  await confirmPhrase(allowAddition ? `AJOUTER ${email}` : `CREER ${email}`, url);
  const generated = !process.env.ADMIN_CLI_PASSWORD;
  const password = process.env.ADMIN_CLI_PASSWORD || `${crypto.randomBytes(12).toString('base64url')}-Rg7`;
  const { db, close } = await connect(url);
  try {
    const created = await createAdminAccount(db, { email, fullName, role, password, allowAddition });
    console.log(`Compte administrateur créé : ${created.email} (${created.id}). Double authentification à enrôler à la première connexion.`);
    if (generated) console.log(`Mot de passe généré (affiché une seule fois) : ${password}`);
  } finally {
    await close();
  }
}

main().catch((err) => {
  console.error(err instanceof CliRefusal ? `Refusé : ${err.message}` : `Erreur : ${err?.message || err}`);
  process.exit(1);
});

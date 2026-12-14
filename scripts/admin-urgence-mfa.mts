/**
 * Super-Admin lot 1 — PROCÉDURE D'URGENCE (téléphone ET codes de secours perdus).
 * Mode d'emploi : docs/chantier-espaces/ADMIN-URGENCE.md
 *
 *   ADMIN_CLI_DATABASE_URL=… npx tsx scripts/admin-urgence-mfa.mts --email <adresse du compte>
 *
 * Dans une seule transaction : révoque appareils TOTP, codes de secours et sessions du compte, impose
 * un nouvel enrôlement, écrit admin.mfa.emergency_reset dans admin_audit_log. Ne change PAS le mot de
 * passe et ne crée aucun accès. Alerte par e-mail si RESEND_API_KEY est présente dans le terminal
 * (le fichier .env n'est jamais lu) ; sinon l'e-mail est rendu dans un fichier.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CliRefusal, emergencyResetMfa } from '../src/admin/cli-core.ts';
import { renderAdminAlert } from '../src/admin/mail-render.ts';
import { argValue, confirmPhrase, connect, databaseUrl } from './admin-cli-common.mts';

async function main() {
  const email = (argValue('--email') || '').trim().toLowerCase();
  if (!email) throw new Error('Usage : --email <adresse du compte administrateur>');
  const url = databaseUrl();
  await confirmPhrase(`REINITIALISER ${email}`, url);
  const { db, close } = await connect(url);
  let result;
  try {
    result = await emergencyResetMfa(db, email);
  } finally {
    await close();
  }
  console.log(
    `Fait : ${result.revokedFactors} appareil(s), ${result.revokedRecoveryCodes} code(s) de secours révoqués, ${result.revokedSessions} session(s) fermée(s).`
  );
  console.log('À la prochaine connexion : mot de passe, puis nouvel enrôlement obligatoire.');

  const mail = renderAdminAlert('emergency_reset', result.email, { fullName: result.fullName, device: `ligne de commande (${os.hostname()})` });
  const key = process.env.RESEND_API_KEY?.trim();
  if (key) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.MAIL_FROM?.trim() || 'MyRestoGest <no-reply@myrestogest.com>', to: [result.email], subject: mail.subject, text: mail.text, html: mail.html }),
    });
    console.log(res.ok ? 'Alerte envoyée par e-mail.' : `Alerte non envoyée (HTTP ${res.status}).`);
  } else {
    const file = path.join(os.tmpdir(), `alerte-urgence-${Date.now()}.html`);
    fs.writeFileSync(file, mail.html, 'utf8');
    console.log(`RESEND_API_KEY absente du terminal : alerte rendue dans ${file}`);
  }
}

main().catch((err) => {
  console.error(err instanceof CliRefusal ? `Refusé : ${err.message}` : `Erreur : ${err?.message || err}`);
  process.exit(1);
});

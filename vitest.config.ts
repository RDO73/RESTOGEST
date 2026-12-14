import { defineConfig } from 'vitest/config';

// Les suites d'intégration démarrent une base PGlite (migrations 001→017) et hachent des
// mots de passe argon2 : les délais par défaut (5 s / 10 s) sont trop courts lorsque les
// fichiers tournent en parallèle sur un poste de développement.
//
// Super-Admin lot 1 : le serveur exige JWT_SECRET (aucune valeur par défaut dans le code) et la
// double authentification administrateur exige ADMIN_TOTP_ENCRYPTION_KEY. Les tests fixent ici des
// valeurs PROPRES AUX TESTS (aucun lien avec la production), avant le chargement de .env.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: {
      JWT_SECRET: 'cle-de-test-uniquement-vitest-restogest-0123456789abcdef',
      ADMIN_TOTP_ENCRYPTION_KEY: 'dGVzdC1rZXktb25seS1mb3Itdml0ZXN0LTMyYnl0ZXM=',
      SUPER_ADMIN_EMAIL: 'proprietaire.test@myrestogest.invalid',
      SUPER_ADMIN_PASSWORD: 'AncienMotDePasseTest!2026',
      RESEND_API_KEY: '',
    },
  },
});

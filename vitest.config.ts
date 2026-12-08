import { defineConfig } from 'vitest/config';

// Les suites d'intégration démarrent une base PGlite (migrations 001→014) et hachent des
// mots de passe argon2 : les délais par défaut (5 s / 10 s) sont trop courts lorsque les
// 13 fichiers tournent en parallèle sur un poste de développement.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});

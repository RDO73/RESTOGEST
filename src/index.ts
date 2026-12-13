import { app } from './app.js';
import { config } from './config/env.js';
import { installProcessGuards } from './db/pg-resilience.js';

// Une promesse ou exception non gérée est journalisée (sans secret) au lieu d'arrêter le serveur
installProcessGuards();

if (!process.env.VERCEL) {
  app.listen(config.port, () => {
    console.log(`[RESTOGEST V1 SERVER] En écoute sur le port ${config.port} (env: ${config.nodeEnv})`);
  });
}

export default app;

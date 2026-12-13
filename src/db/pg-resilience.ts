/**
 * Résistance aux coupures de connexion PostgreSQL (Neon ferme une connexion, ECONNRESET, etc.).
 *
 * Sans gestionnaire, l'événement 'error' d'un client pg emprunté au pool fait tomber tout le
 * processus Node. Ici :
 * - le pool ET chaque connexion empruntée ont un gestionnaire 'error' (journalisé sans secret) ;
 * - une connexion abîmée est détruite à sa libération au lieu de retourner dans le pool ;
 * - l'erreur de la requête concernée est reconnue (isConnectionLossError) pour répondre 503.
 */

/** Messages journalisés sans adresse de base ni secret. */
export function sanitizeForLog(value: unknown): string {
  const text = typeof value === 'string' ? value : String((value as any)?.message ?? value ?? '');
  return text
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '<adresse-base>')
    .replace(/\b[\w-]+(?:\.[\w-]+)*\.neon\.tech\b/gi, '<hôte-base>')
    .replace(/\bep-[a-z]+-[a-z]+-[a-z0-9]+\b/gi, '<point-de-terminaison>')
    .replace(/(password|passwd|pwd|secret|token)\s*[=:]\s*\S+/gi, '$1=<masqué>')
    .slice(0, 500);
}

/** Description courte d'une erreur pour les journaux : code + message nettoyé (jamais l'objet brut). */
export function describeErrorForLog(err: unknown): string {
  const e = err as any;
  const code = e?.code ? `[${String(e.code)}] ` : '';
  return `${code}${sanitizeForLog(e?.message ?? e)}`;
}

const CONNECTION_LOSS_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  '57P01', // admin_shutdown (connexion fermée par le serveur, ex. Neon)
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08000', // connection_exception
  '08001',
  '08003', // connection_does_not_exist
  '08004',
  '08006', // connection_failure
  '08007',
]);

const CONNECTION_LOSS_MESSAGES =
  /Connection terminated|connection error|Client was closed|Client has encountered a connection error|timeout exceeded when trying to connect|terminating connection|server closed the connection|Connection ended unexpectedly|read ECONNRESET|socket hang up/i;

/** Vrai si l'erreur traduit une connexion à la base perdue (et non une erreur SQL ou métier). */
export function isConnectionLossError(err: unknown): boolean {
  const e = err as any;
  if (!e) return false;
  if (e.code && CONNECTION_LOSS_CODES.has(String(e.code))) return true;
  return typeof e.message === 'string' && CONNECTION_LOSS_MESSAGES.test(e.message);
}

const BROKEN = Symbol.for('restogest.pg.broken');

/**
 * Pose les gestionnaires d'erreur sur un pool pg et sur chaque connexion qu'il fournit,
 * et détruit à la libération toute connexion signalée abîmée.
 */
export function hardenPgPool(pool: any, label: string): void {
  if (!pool || pool.__restogestHardened) return;
  pool.__restogestHardened = true;

  // Connexion au repos dans le pool
  pool.on('error', (err: unknown) => {
    console.error(`[BASE ${label}] connexion au repos fermée :`, describeErrorForLog(err));
  });

  // Chaque nouvelle connexion physique : gestionnaire permanent (empruntée ou non)
  pool.on('connect', (client: any) => {
    client.on('error', (err: unknown) => {
      client[BROKEN] = true;
      console.error(`[BASE ${label}] connexion perdue :`, describeErrorForLog(err));
    });
  });

  // À chaque emprunt : la libération détruit la connexion si elle est abîmée
  const originalConnect = pool.connect.bind(pool);
  pool.connect = (...args: any[]) => {
    if (typeof args[0] === 'function') return originalConnect(...args); // forme callback : inchangée
    return originalConnect().then((client: any) => {
      const release = client.release;
      client.release = (err?: unknown) => {
        const destroy = Boolean(err) || client[BROKEN] === true;
        return release.call(client, destroy ? (err || new Error('Connexion PostgreSQL abîmée')) : undefined);
      };
      return client;
    });
  };
}

/** Signale une connexion comme abîmée (à détruire à sa libération) après une erreur de connexion. */
export function markClientBrokenIfConnectionLost(client: any, err: unknown): void {
  if (client && isConnectionLossError(err)) client[BROKEN] = true;
}

let processGuardsInstalled = false;

/**
 * Filet de sécurité du processus : une promesse rejetée sans gestionnaire ou une exception non
 * rattrapée est journalisée (sans secret) au lieu d'arrêter le serveur.
 */
export function installProcessGuards(): void {
  if (processGuardsInstalled) return;
  processGuardsInstalled = true;
  process.on('unhandledRejection', (reason) => {
    console.error('[PROCESSUS] promesse rejetée non gérée :', describeErrorForLog(reason));
  });
  process.on('uncaughtException', (err, origin) => {
    console.error(`[PROCESSUS] exception non gérée (${origin}) :`, describeErrorForLog(err));
  });
}

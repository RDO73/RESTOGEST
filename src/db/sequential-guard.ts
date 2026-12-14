import type { IDbClient } from './pool.js';

/**
 * Étape 2 — avertissement pg « client.query() while a query is already being executed ».
 * Une connexion PostgreSQL exécute ses requêtes l'une après l'autre : lancer plusieurs
 * client.query() en parallèle sur le MÊME client (Promise.all) est déprécié par pg et sera une
 * erreur en pg 9. En mode test, chaque connexion est enveloppée par ce garde : une requête lancée
 * alors qu'une autre est encore en cours sur la même connexion échoue immédiatement, ce qui fait
 * échouer le test concerné. Le garde n'est jamais actif en production.
 */
export class ParallelQueryOnSameClientError extends Error {
  constructor() {
    super('Requêtes parallèles sur une même connexion (client.query pendant une autre requête en cours)');
    this.name = 'ParallelQueryOnSameClientError';
  }
}

export function guardSequentialQueries<T extends Pick<IDbClient, 'query'>>(client: T): T {
  let inFlight = 0;
  const original = client.query.bind(client);
  const guarded = Object.create(client) as T;
  (guarded as any).query = async (text: string, params?: any[]) => {
    if (inFlight > 0) throw new ParallelQueryOnSameClientError();
    inFlight += 1;
    try {
      return await original(text, params);
    } finally {
      inFlight -= 1;
    }
  };
  return guarded;
}

/** Exécute des requêtes l'une après l'autre sur une même connexion et renvoie leurs résultats dans l'ordre. */
export async function runSequentially<T>(steps: Array<() => Promise<T>>): Promise<T[]> {
  const results: T[] = [];
  for (const step of steps) results.push(await step());
  return results;
}

export function isSequentialGuardEnabled(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.RESTOGEST_SEQUENTIAL_QUERY_GUARD === '1';
}

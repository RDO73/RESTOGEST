import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Response } from 'express';

/**
 * Cache navigateur des fichiers de l'interface.
 *
 * Par défaut, Express calcule l'ETag avec la TAILLE et la DATE du fichier. Sur Vercel, la date de
 * tous les fichiers déployés est la même d'une version à l'autre : une nouvelle version de même
 * taille (ex. index.html où seul « ?v=20261232 » devient « ?v=20261233 ») gardait le même ETag, et
 * le navigateur recevait « 304 — rien n'a changé » en gardant l'ancienne page.
 *
 * Ici : ETag = empreinte du CONTENU, pas de Last-Modified (date figée), et « Cache-Control: no-cache »
 * (le navigateur redemande toujours au serveur avant d'utiliser sa copie ; 304 seulement si le contenu
 * est vraiment identique). Les images de la vitrine et les polices, dont le nom contient déjà
 * l'empreinte, gardent leur cache long et immuable (déclarés à part).
 */
const etagCache = new Map<string, string>();

export function contentEtag(filePath: string): string | null {
  const known = etagCache.get(filePath);
  if (known) return known;
  try {
    const hash = crypto.createHash('sha1').update(fs.readFileSync(filePath)).digest('base64url');
    const etag = `"${hash}"`;
    etagCache.set(filePath, etag);
    return etag;
  } catch {
    return null;
  }
}

export const NO_CACHE = 'no-cache';

function applyFreshHeaders(res: Response, filePath: string): void {
  res.setHeader('Cache-Control', NO_CACHE);
  const etag = contentEtag(filePath);
  if (etag) res.setHeader('ETag', etag);
}

/** Options pour express.static : ETag de contenu, jamais de date figée, toujours revalidé. */
export const freshStaticOptions = {
  etag: false,
  lastModified: false,
  cacheControl: false,
  setHeaders: (res: Response, filePath: string) => applyFreshHeaders(res, filePath),
};

/** res.sendFile avec la même règle (pages servies par une route : /, pages légales, 404…). */
export function sendFresh(res: Response, filePath: string, status?: number): void {
  if (status) res.status(status);
  const etag = contentEtag(filePath);
  res.sendFile(filePath, {
    etag: false,
    lastModified: false,
    cacheControl: false,
    headers: { 'Cache-Control': NO_CACHE, ...(etag ? { ETag: etag } : {}) },
  });
}

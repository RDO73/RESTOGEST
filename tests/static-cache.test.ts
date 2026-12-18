import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app.js';

/**
 * Cache navigateur de l'interface : la page principale et les scripts ne doivent jamais rester
 * périmés après une mise en ligne. Sur Vercel la date des fichiers est figée : l'ETag par défaut
 * (taille + date) ne changeait pas quand un fichier gardait la même taille.
 */
let base = '';
let close: () => void = () => {};
beforeAll(async () => {
  await new Promise<void>((resolve) => {
    const server = app.listen(0, () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      close = () => server.close();
      resolve();
    });
  });
});
afterAll(() => close());

/** Requête brute : fetch() ajoute « Cache-Control: no-cache » dès qu'un en-tête conditionnel est présent. */
function rawStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    http.get(base + url, { headers }, (res) => {
      res.resume();
      resolve(res.statusCode || 0);
    }).on('error', reject);
  });
}

describe('Cache de l’interface : toujours revalidé, ETag calculé sur le contenu', () => {
  for (const url of ['/', '/index.html', '/js/app.js', '/js/api.js', '/sw.js', '/menu.html', '/cgu']) {
    it(`${url} : « no-cache », ETag de contenu, aucune date figée`, async () => {
      const res = await fetch(base + url);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-cache');
      const etag = res.headers.get('etag') || '';
      expect(etag).toMatch(/^"[A-Za-z0-9_-]{27}"$/); // empreinte SHA-1, pas « W/"taille-date" »
      expect(res.headers.get('last-modified')).toBeNull();
    });
  }

  it('304 seulement si le contenu est identique ; une autre empreinte renvoie la nouvelle page', async () => {
    const first = await fetch(`${base}/index.html`);
    const etag = first.headers.get('etag')!;
    expect(await rawStatus('/index.html', { 'If-None-Match': etag })).toBe(304);
    expect(await rawStatus('/index.html', { 'If-None-Match': '"ancienne-version-meme-taille"' })).toBe(200);
    // Une ancienne date ne suffit plus à obtenir un 304
    expect(await rawStatus('/index.html', { 'If-Modified-Since': new Date().toUTCString() })).toBe(200);
  });

  it('images de la vitrine et polices (noms à empreinte) : cache long conservé', async () => {
    const html = await (await fetch(`${base}/`)).text();
    const font = html.match(/\/fonts\/[^"')\s]+\.woff2/)?.[0];
    if (font) expect((await fetch(base + font)).headers.get('cache-control')).toMatch(/immutable/);
  });

  it('/app-version.json = « ?v= » de index.html, de menu.html et ASSET_VERSION du service worker', async () => {
    const res = await fetch(`${base}/app-version.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    const { version } = await res.json();
    expect(version).toMatch(/^\d{8}$/);
    for (const page of ['/', '/menu.html']) {
      const html = await (await fetch(base + page)).text();
      const versions = new Set([...html.matchAll(/\?v=(\d+)/g)].map((m) => m[1]));
      expect([...versions], page).toEqual([version]);
    }
    const sw = await (await fetch(`${base}/sw.js`)).text();
    expect(sw).toContain(`const ASSET_VERSION = '${version}';`);
  });
});

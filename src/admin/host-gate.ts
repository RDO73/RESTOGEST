import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextFunction, Request, Response } from 'express';
import { isAdminHost } from './config.js';
import { sendFresh } from '../http/static-cache.js';

/**
 * Super-Admin lot 1 — aiguillage par nom de domaine (plan § 2.3), placé avant tout le reste.
 *
 * Domaine d'administration (admin.myrestogest.com, ADMIN_HOSTNAMES) : seuls sont servis l'interface
 * d'administration, ses fichiers, quelques fichiers communs nommés, /api/admin/*, /health et un
 * robots.txt qui interdit tout. Tout le reste répond 404. En-têtes : noindex, no-referrer, CSP stricte.
 *
 * Domaine principal : toute adresse d'administration répond 404 (et non 403 : rien n'est révélé).
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const adminUiCandidates = [
  path.resolve(__dirname, '../admin-ui'),
  path.resolve(process.cwd(), 'dist/admin-ui'),
  path.resolve(process.cwd(), 'src/admin-ui'),
];
export const adminUiDir = adminUiCandidates.find((dir) => fs.existsSync(path.join(dir, 'index.html'))) || null;

/** Fichiers de l'interface d'administration (dossier src/admin-ui, absent du dossier public). */
const ADMIN_UI_FILES: Record<string, string> = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/admin.js': 'admin.js',
  '/admin-core.js': 'admin-core.js',
};

/** Fichiers communs du site principal autorisés sur le domaine d'administration (liste fermée). */
const SHARED_PUBLIC_FILES = new Set(['/styles.css', '/favicon.svg', '/js/api.js', '/js/form-errors.js', '/js/password-toggle.js']);

/**
 * Polices utilisées par styles.css sur la page d'administration : Inter, Plus Jakarta Sans et JetBrains Mono,
 * fichier par fichier (nom exact, avec son empreinte). Le reste du dossier /fonts reste introuvable.
 */
const ADMIN_FONT_FILE = /^\/fonts\/(inter|plus-jakarta-sans|jetbrains-mono)-latin\.[0-9a-f]{8}\.woff2$/;

const MAIN_HOST_ADMIN_PATHS = [
  /^\/admin(\/|\.html$|$)/i,
  /^\/js\/admin\.js$/i,
  /^\/admin\.js$/i,
  /^\/api\/admin(\/|$)/i,
  /^\/api\/subscriptions\/admin(\/|$)/i,
];

const ADMIN_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

function notFoundHtml(res: Response): void {
  res.status(404).type('text/plain').send('Page introuvable (404).');
}

export function createHostGate(publicDir: string | undefined) {
  return function hostGate(req: Request, res: Response, next: NextFunction): void {
    const p = req.path;
    if (!isAdminHost(req)) {
      if (MAIN_HOST_ADMIN_PATHS.some((re) => re.test(p))) {
        if (p.startsWith('/api/')) {
          res.status(404).json({ success: false, error: 'Ressource API introuvable' });
          return;
        }
        if (publicDir && fs.existsSync(path.join(publicDir, '404.html'))) {
          sendFresh(res, path.join(publicDir, '404.html'), 404);
          return;
        }
        notFoundHtml(res);
        return;
      }
      next();
      return;
    }

    // Domaine d'administration
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', ADMIN_CSP);
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');

    if (p === '/health' || p === '/api/admin' || p.startsWith('/api/admin/')) {
      if (p.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
      next();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(404).json({ success: false, error: 'Ressource introuvable' });
      return;
    }
    if (p === '/robots.txt') {
      res.type('text/plain').send('User-agent: *\nDisallow: /\n');
      return;
    }
    const uiFile = ADMIN_UI_FILES[p];
    if (uiFile && adminUiDir) {
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(path.join(adminUiDir, uiFile));
      return;
    }
    if (SHARED_PUBLIC_FILES.has(p) && publicDir && fs.existsSync(path.join(publicDir, p))) {
      sendFresh(res, path.join(publicDir, p));
      return;
    }
    if (ADMIN_FONT_FILE.test(p) && publicDir && fs.existsSync(path.join(publicDir, p))) {
      // Nom avec empreinte : même mise en cache longue que sur le domaine principal.
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.type('font/woff2');
      res.sendFile(path.join(publicDir, p));
      return;
    }
    notFoundHtml(res);
  };
}

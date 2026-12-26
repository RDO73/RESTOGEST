import { overviewRouter } from './modules/overview/overview.router.js';
import { auditRouter } from './modules/audit/audit.router.js';
import { guard } from './auth/guard.js';
import './config/zod-fr.js'; // messages de validation en français (avant tout schéma)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { config } from './config/env.js';
import { adminPool, ensureDatabaseReady, getSchemaHealth } from './db/pool.js';
import { describeErrorForLog } from './db/pg-resilience.js';
import { authRouter } from './modules/auth/auth.router.js';
import { catalogRouter } from './modules/catalog/catalog.router.js';
import { salesRouter } from './modules/sales/sales.router.js';
import { purchasesRouter } from './modules/purchases/purchases.router.js';
import { inventoryRouter } from './modules/inventory/inventory.router.js';
import { cashRouter } from './modules/cash/cash.router.js';
import { subscriptionsRouter } from './modules/subscriptions/subscriptions.router.js';
import { qrPublicRouter } from './modules/qr/qr-public.router.js';
import { qrAdminRouter } from './modules/qr/qr-admin.router.js';
import { superAdminRouter } from './modules/admin/super-admin.router.js';
import { pilotageRouter } from './modules/admin/pilotage.router.js';
import { adminAuthRouter } from './admin/auth.router.js';
import { createHostGate } from './admin/host-gate.js';
import { pendingPaymentsCronHandler } from './admin/pending-payments-reminder.js';
import { subscriptionsAdminRouter } from './modules/subscriptions/subscriptions.router.js';
import { staffRouter } from './modules/staff/staff.router.js';
import { customersRouter } from './modules/customers/customers.router.js';
import { errorHandler } from './middlewares/error-handler.js';
import { demoMenuRedirect } from './modules/qr/demo-menu.js';
import { freshStaticOptions, sendFresh } from './http/static-cache.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);

// En-têtes de sécurité HTTP (CSP, HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self' data:",
      "img-src 'self' data: https:",
      "connect-src 'self' https://app.paydunya.com https://api-checkout.cinetpay.com",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; ')
  );
  if (
    process.env.NODE_ENV === 'production' ||
    Boolean(process.env.VERCEL) ||
    req.headers['x-forwarded-proto'] === 'https'
  ) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

const publicCandidates = [
  path.resolve(__dirname, './public'),
  path.resolve(__dirname, '../src/public'),
  path.resolve(process.cwd(), 'dist/public'),
  path.resolve(process.cwd(), 'src/public'),
];
const publicDir = publicCandidates.find((dir) => fs.existsSync(path.join(dir, 'index.html')));

// Super-Admin lot 1 : aiguillage par nom de domaine AVANT tout le reste (administration servie
// uniquement sur son domaine ; ses adresses répondent 404 sur le domaine principal).
app.use(createHostGate(publicDir));

// Import catalogue CSV/XLSX : fichier de 4 Mo max encodé en base64 (~5,4 Mo de JSON).
// Ce parseur dédié est déclaré avant le parseur global (1 Mo) qui ignore alors le corps déjà lu.
app.use('/api/catalog/import', express.json({ limit: '6mb' }));
app.use(express.json({ limit: '1mb' }));

if (publicDir) {
  // Images de la vitrine : chaque nom contient l'empreinte du fichier (ex. 01-restaurant-ensemble-1600.3f4b60bf.webp),
  // une image modifiée change donc d'adresse : cache long et immuable sans risque d'image périmée.
  app.use(
    '/img/vitrine',
    express.static(path.join(publicDir, 'img', 'vitrine'), { maxAge: '365d', immutable: true, index: false })
  );
  // Polices hébergées (étape 3B) : nom versionné par empreinte, même cache long et immuable
  app.use('/fonts', express.static(path.join(publicDir, 'fonts'), { maxAge: '365d', immutable: true, index: false }));
  // Reste de l'interface : ETag de contenu et « no-cache » (voir http/static-cache.ts)
  app.use(express.static(publicDir, freshStaticOptions));
}

const databaseMode =
  config.databaseType === 'postgres'
    ? 'postgres'
    : process.env.VERCEL
      ? 'pglite-ephemeral'
      : 'pglite-local';

const apiInfoPayload = () => ({
  service: 'RESTOGEST API V1',
  status: 'ok',
  database: databaseMode,
  health: '/health',
  endpoints: [
    '/api/auth',
    '/api/staff',
    '/api/customers',
    '/api/catalog',
    '/api/sales',
    '/api/purchases',
    '/api/inventory',
    '/api/cash',
    '/api/subscriptions',
    '/api/public/qr',
    '/api/qr',
  ],
});

app.get('/robots.txt', guard.public('robots.txt'), (_req, res) => {
  res.type('text/plain').send(
    'User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /menu/\n\nSitemap: https://myrestogest.com/sitemap.xml\n'
  );
});

app.get('/sitemap.xml', guard.public('plan du site'), (_req, res) => {
  res.type('application/xml').send(
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      '  <url>\n' +
      '    <loc>https://myrestogest.com/</loc>\n' +
      '    <lastmod>2026-11-20</lastmod>\n' +
      '    <changefreq>weekly</changefreq>\n' +
      '    <priority>1.0</priority>\n' +
      '  </url>\n' +
      '  <url>\n' +
      '    <loc>https://myrestogest.com/mentions-legales</loc>\n' +
      '    <lastmod>2026-11-21</lastmod>\n' +
      '    <changefreq>monthly</changefreq>\n' +
      '    <priority>0.3</priority>\n' +
      '  </url>\n' +
      '  <url>\n' +
      '    <loc>https://myrestogest.com/cgu</loc>\n' +
      '    <lastmod>2026-11-21</lastmod>\n' +
      '    <changefreq>monthly</changefreq>\n' +
      '    <priority>0.3</priority>\n' +
      '  </url>\n' +
      '  <url>\n' +
      '    <loc>https://myrestogest.com/cgv</loc>\n' +
      '    <lastmod>2026-11-21</lastmod>\n' +
      '    <changefreq>monthly</changefreq>\n' +
      '    <priority>0.3</priority>\n' +
      '  </url>\n' +
      '  <url>\n' +
      '    <loc>https://myrestogest.com/politique-confidentialite</loc>\n' +
      '    <lastmod>2026-11-21</lastmod>\n' +
      '    <changefreq>monthly</changefreq>\n' +
      '    <priority>0.3</priority>\n' +
      '  </url>\n' +
      '</urlset>\n'
  );
});

// Interface Web principale sur /
app.get('/', guard.public('page d’accueil publique'), (_req, res) => {
  if (publicDir) {
    sendFresh(res, path.join(publicDir, 'index.html'));
    return;
  }
  res.json(apiInfoPayload());
});

// Pages légales publiques (/mentions-legales, /cgu, /cgv & /politique-confidentialite)
app.get('/mentions-legales', guard.public('mentions légales'), (_req, res) => {
  if (publicDir && fs.existsSync(path.join(publicDir, 'mentions-legales.html'))) {
    sendFresh(res, path.join(publicDir, 'mentions-legales.html'));
    return;
  }
  res.status(404).send('Page introuvable.');
});

app.get('/cgu', guard.public('CGU'), (_req, res) => {
  if (publicDir && fs.existsSync(path.join(publicDir, 'cgu.html'))) {
    sendFresh(res, path.join(publicDir, 'cgu.html'));
    return;
  }
  res.status(404).send('Page introuvable.');
});

app.get('/cgv', guard.public('CGV'), (_req, res) => {
  if (publicDir && fs.existsSync(path.join(publicDir, 'cgv.html'))) {
    sendFresh(res, path.join(publicDir, 'cgv.html'));
    return;
  }
  res.status(404).send('Page introuvable.');
});

app.get('/politique-confidentialite', guard.public('politique de confidentialité'), (_req, res) => {
  if (publicDir && fs.existsSync(path.join(publicDir, 'politique-confidentialite.html'))) {
    sendFresh(res, path.join(publicDir, 'politique-confidentialite.html'));
    return;
  }
  res.status(404).send('Page introuvable.');
});

// Menu QR de démonstration : adresse stable imprimée dans la vitrine, redirige vers une table active du compte démo
app.get('/menu-demo', guard.public('redirection vers le menu QR de démonstration'), demoMenuRedirect);

// Interface Menu Digital Client sur /menu/:qrToken
app.get('/menu/:qrToken', guard.public('menu QR public'), (_req, res) => {
  if (publicDir && fs.existsSync(path.join(publicDir, 'menu.html'))) {
    sendFresh(res, path.join(publicDir, 'menu.html'));
    return;
  }
  res.status(404).json({ error: { code: 'MENU_UI_NOT_FOUND', message: 'Interface menu introuvable' } });
});

app.get('/api', guard.public('description de l’API'), (_req, res) => {
  res.json(apiInfoPayload());
});

app.get('/health', guard.public('état du service (sans secret)'), async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    await ensureDatabaseReady();
    await adminPool.query('SELECT 1');
    let schema: Record<string, unknown> = { schemaStatus: 'unknown' };
    try {
      const s = await getSchemaHealth();
      schema = {
        schemaStatus: s.pendingMigrations.length === 0 ? 'ok' : 'pending',
        schemaVersion: s.schemaVersion,
        migrationsApplied: s.migrationsApplied,
        migrationsExpected: s.migrationsExpected,
        pendingMigrations: s.pendingMigrations,
      };
    } catch {
      // l'état du schéma est informatif : il ne dégrade pas la sonde
    }
    res.json({
      status: 'ok',
      server: 'ok',
      database: databaseMode,
      databaseStatus: 'ok',
      ...schema,
      service: 'RESTOGEST API V1',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[HEALTH CHECK DEGRADED]', describeErrorForLog(error));
    res.status(503).json({
      status: 'degraded',
      server: 'ok',
      database: databaseMode,
      databaseStatus: 'unavailable',
      service: 'RESTOGEST API V1',
      message: 'Le serveur répond, mais la base de données rencontre une indisponibilité temporaire.',
      timestamp: new Date().toISOString(),
    });
  }
});

// Lot 2 (suite), livraison 1 : rappel du matin des paiements en attente depuis plus de 24 heures, lancé
// par la tâche quotidienne Vercel (vercel.json). Publique au sens de la garde des restaurants (aucune session),
// mais le gestionnaire exige la clé CRON_SECRET : sans elle, 401 et rien n'est envoyé.
app.get('/api/cron/rappel-paiements', guard.public('tâche quotidienne Vercel, clé CRON_SECRET exigée par le gestionnaire'), pendingPaymentsCronHandler);

// Enregistrement des modules API
// Administration (domaine d'administration seulement ; garde unique adminGuard sur chaque route)
app.use('/api/admin', adminAuthRouter);
app.use('/api/admin', superAdminRouter);
app.use('/api/admin', pilotageRouter); // Super-Admin lot 2 : tableau de bord, recherche, fiche client, actions rapides
app.use('/api/admin/finance', subscriptionsAdminRouter);
app.use('/api/public/qr', qrPublicRouter);
app.use('/api/qr', qrAdminRouter);
app.use('/api/auth', authRouter);
app.use('/api/staff', staffRouter);
app.use('/api/audit', auditRouter);
app.use('/api/overview', overviewRouter);
app.use('/api/customers', customersRouter);
app.use('/api/catalog', catalogRouter);
app.use('/api/sales', salesRouter);
app.use('/api/purchases', purchasesRouter);
app.use('/api/inventory', inventoryRouter);
app.use('/api/cash', cashRouter);
app.use('/api/subscriptions', subscriptionsRouter);

// Route 404 dédiée (JSON pour /api/*, page HTML 404.html pour les autres routes)
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    res.status(404).json({
      success: false,
      error: 'Ressource API introuvable',
    });
    return;
  }
  if (publicDir && fs.existsSync(path.join(publicDir, '404.html'))) {
    sendFresh(res, path.join(publicDir, '404.html'), 404);
    return;
  }
  res.status(404).send('Page introuvable (404).');
});

// Gestionnaire global d'erreurs
app.use(errorHandler);

export default app;

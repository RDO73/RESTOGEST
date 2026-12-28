import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import QRCode from 'qrcode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';

/**
 * Scènes animées de la page d'accueil (une par section) :
 *  - /menu-demo : adresse stable du QR imprimé dans la vitrine, qui retrouve côté serveur une table
 *    active de l'espace démo et redirige vers son menu public (même après réinitialisation de la démo
 *    ou régénération du jeton par un visiteur). Jamais d'autre entreprise, jamais de plantage :
 *    sans table démo active → accueil.
 *  - /img/vitrine : cache long immuable, donc noms de fichiers versionnés par empreinte du contenu.
 */

const publicDir = path.join(__dirname, '..', 'src', 'public');
const vitrineDir = path.join(publicDir, 'img', 'vitrine');
const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const landingCss = fs.readFileSync(path.join(publicDir, 'landing.css'), 'utf8');

/** HTML d'une scène (<figure id=... class="vt">…</figure>). */
function figureHtml(id: string): string {
  const start = indexHtml.indexOf('<figure id="' + id + '"');
  if (start < 0) throw new Error('scène absente : ' + id);
  return indexHtml.slice(start, indexHtml.indexOf('</figure>', start));
}

/** Bloc fonctionnalité (<article>) qui contient la scène. */
function sectionOf(id: string): string {
  const at = indexHtml.indexOf('<figure id="' + id + '"');
  const start = indexHtml.lastIndexOf('<article', at);
  return indexHtml.slice(start, indexHtml.indexOf('</article>', at));
}

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
let demo: typeof import('../src/db/demo-seed.js');

async function api(urlPath: string, opts: { method?: string; token?: string; body?: any } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-vitrine-'));
    process.env.PGLITE_DATA_DIR = tempDataDir;
  }
  const [{ app }, { adminPool, appPool }, { applyMigrations }, demoSeed] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
    import('../src/db/demo-seed.js'),
  ]);
  adminPoolRef = adminPool;
  appPoolRef = appPool;
  demo = demoSeed;
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${(server.address() as any).port}`;
      resolve();
    });
  });
}, 90_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('/menu-demo — QR de la vitrine vers le vrai menu de la démo', () => {
  it('sans espace démo : redirige vers l’accueil, sans cache ni indexation', async () => {
    const r = await api('/menu-demo');
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('/');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('x-robots-tag')).toBe('noindex');
  });

  it('avec la démo : redirige vers le menu public de la table T04 de la démo, et seulement de la démo', async () => {
    const login = await api('/api/auth/demo', { method: 'POST' });
    expect(login.status).toBe(200);

    // La démo seule ne crée pas ses tables : tant que personne n'a ouvert l'écran Tables, repli vers l'accueil
    // (la redirection ne fait aucune écriture).
    const before = await api('/menu-demo');
    expect(before.headers.get('location')).toBe('/');
    const tables = await api('/api/qr/tables', { token: login.body.data.token });
    expect(tables.status).toBe(200);

    const t04 = await adminPoolRef!.query(
      `SELECT qr_token FROM public.dining_tables WHERE company_id = $1 AND code = 'T04'`,
      [demo.DEMO_TENANT_ID]
    );
    const token = t04.rows[0].qr_token as string;

    const r = await api('/menu-demo');
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe(`/menu/${token}`);
    expect(r.headers.get('cache-control')).toBe('no-store');

    // Le menu public correspondant est bien celui de la démo.
    const menu = await api(`/api/public/qr/menu/${token}`);
    expect(menu.status).toBe(200);
    expect(JSON.stringify(menu.body)).toContain('Démo');
  });

  it('suit le jeton régénéré, et se replie sur une autre table démo active si T04 est désactivée', async () => {
    await adminPoolRef!.query(
      `UPDATE public.dining_tables SET qr_token = $2 WHERE company_id = $1 AND code = 'T04'`,
      [demo.DEMO_TENANT_ID, 'nouveaujetonvitrine0123456789abcdef']
    );
    let r = await api('/menu-demo');
    expect(r.headers.get('location')).toBe('/menu/nouveaujetonvitrine0123456789abcdef');

    await adminPoolRef!.query(
      `UPDATE public.dining_tables SET is_active = FALSE WHERE company_id = $1 AND code = 'T04'`,
      [demo.DEMO_TENANT_ID]
    );
    r = await api('/menu-demo');
    expect(r.status).toBe(302);
    const location = r.headers.get('location')!;
    expect(location).toMatch(/^\/menu\/[A-Za-z0-9_-]{12,}$/);
    const chosen = await adminPoolRef!.query(
      `SELECT company_id, is_active, code FROM public.dining_tables WHERE qr_token = $1`,
      [decodeURIComponent(location.slice('/menu/'.length))]
    );
    expect(chosen.rows[0].company_id).toBe(demo.DEMO_TENANT_ID);
    expect(chosen.rows[0].is_active).toBe(true);
    expect(chosen.rows[0].code).not.toBe('T04');

    await adminPoolRef!.query(
      `UPDATE public.dining_tables SET is_active = TRUE WHERE company_id = $1 AND code = 'T04'`,
      [demo.DEMO_TENANT_ID]
    );
  });

  it('une commande passée depuis ce menu reste dans l’espace démo', async () => {
    const r = await api('/menu-demo');
    const token = decodeURIComponent(r.headers.get('location')!.slice('/menu/'.length));
    const order = await api(`/api/public/qr/menu/${token}/orders`, {
      method: 'POST',
      body: {
        orderType: 'dine_in',
        customerName: 'Visiteur vitrine',
        customerPhone: '+221770000000',
        idempotencyKey: `vitrine_${Date.now()}`,
        items: [{ productId: demo.DEMO_PROD_CROISSANT, quantity: 1 }],
      },
    });
    expect(order.status).toBe(201);
    const saved = await adminPoolRef!.query(`SELECT company_id FROM public.qr_orders WHERE id = $1`, [
      order.body.data.id,
    ]);
    expect(saved.rows[0].company_id).toBe(demo.DEMO_TENANT_ID);
  });
});

describe('Images de la vitrine', () => {
  const files = fs.readdirSync(vitrineDir);

  it('chaque image a un nom versionné par empreinte, est référencée par la page et reste légère', () => {
    // 6 photos × 3 tailles + 4 calques « main » (scènes 1, 3, 4, 5) posés au-dessus des cartes
    expect(files.length).toBe(22);
    expect(files.filter((f) => /-main\./.test(f)).map((f) => f.slice(0, 2)).sort()).toEqual(['01', '03', '04', '05']);
    for (const file of files) {
      expect(file).toMatch(/^0[1-6]-[a-z-]+-(800|1200|1600|main)\.[0-9a-f]{8}\.webp$/);
      expect(indexHtml).toContain(`/img/vitrine/${file}`);
      expect(fs.statSync(path.join(vitrineDir, file)).size).toBeLessThan(160 * 1024);
    }
    const referenced = [...indexHtml.matchAll(/\/img\/vitrine\/([^\s"',]+)/g)].map((m) => m[1]);
    for (const ref of referenced) expect(files).toContain(ref);
  });

  it('les calques « main » sont au-dessus des cartes, dans le même cadre animé que les cartes', () => {
    for (const id of ['vt-salle', 'vt-cuisine', 'vt-caisse', 'vt-stocks']) {
      const fig = figureHtml(id);
      const ov = fig.slice(fig.indexOf('<div class="vt-overlay">'));
      const lastScreen = ov.lastIndexOf('<div class="vt-screen');
      const fg = ov.indexOf('<img class="vt-fg"');
      expect(fg).toBeGreaterThan(lastScreen);
      expect(ov.slice(fg)).toMatch(/aria-hidden="true"/);
    }
    expect(figureHtml('vt-menu-qr')).not.toContain('vt-fg');
    expect(figureHtml('vt-bilan')).not.toContain('vt-fg');
  });

  it('sont servies avec un cache long immuable', async () => {
    const r = await fetch(`${baseUrl}/img/vitrine/${files[0]}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('image/webp');
    expect(r.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    // Le reste du site garde son cache court.
    const css = await fetch(`${baseUrl}/landing.css`);
    expect(css.headers.get('cache-control')).not.toContain('immutable');
  });
});

describe('Page d’accueil — premier écran et QR', () => {
  it('le QR de la vitrine encode exactement https://myrestogest.com/menu-demo', async () => {
    const svg = await QRCode.toString('https://myrestogest.com/menu-demo', {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
    });
    const modules = (s: string) => s.match(/<path[^>]*stroke="[^"]*"[^>]*d="([^"]+)"/)?.[1];
    const expected = modules(svg);
    expect(expected).toBeTruthy();
    const inPage = indexHtml.match(/<svg class="vt-qr-svg"[\s\S]*?<\/svg>/)?.[0] || '';
    expect(modules(inPage)).toBe(expected);
  });

  it('les trois boutons du premier écran sont présents, l’ancienne maquette a disparu', () => {
    expect(indexHtml).toMatch(/data-open-auth="register">Commencer l’essai</);
    expect(indexHtml).toMatch(/data-open-auth="login">Se connecter</);
    expect(indexHtml).toMatch(/id="btn-demo-quickstart" type="button" class="lp-btn lp-btn-secondary-hero lp-btn-lg"/);
    expect(indexHtml).not.toMatch(/lp-mockup|lp-pos-|lp-phone-/);
  });

  it('section « Menu QR » : QR scannable et bouton « Ouvrir le menu de démo » vers /menu-demo (pour les téléphones)', () => {
    const qrSection = sectionOf('vt-menu-qr');
    expect(qrSection).toContain('id="menu-qr"');
    expect(qrSection).toMatch(/<svg class="vt-qr-svg"/);
    expect(qrSection).toMatch(/<a class="lp-btn lp-btn-primary vt-demo-link" href="\/menu-demo">Ouvrir le menu de démo<\/a>/);
    // Caché seulement sur grand écran (on scanne alors avec son téléphone)
    expect(landingCss).toMatch(/@media \(min-width: 900px\) \{[^}]*\.vt-demo-link \{ display: none; \}/);
  });
});

describe('Page d’accueil — une scène par section (plus de carrousel)', () => {
  it('chaque scène est dans la section qui explique la même fonction', () => {
    const hero = indexHtml.slice(indexHtml.indexOf('<section id="top"'), indexHtml.indexOf('</section>', indexHtml.indexOf('<section id="top"')));
    expect(hero).toContain('<figure id="vt-salle"');
    const expected: Array<[string, string]> = [
      ['vt-caisse', 'Encaissez vite et fermez la journée en un clic.'],
      ['vt-menu-qr', 'Vos clients commandent à table, la cuisine reçoit tout de suite.'],
      ['vt-cuisine', 'La cuisine suit chaque commande QR jusqu’au service.'],
      ['vt-stocks', 'Chaque plat vendu met votre stock à jour.'],
      ['vt-bilan', 'Vos chiffres du jour, sans attendre la fin du mois.'],
    ];
    for (const [id, title] of expected) expect(sectionOf(id)).toContain(`<h3>${title}</h3>`);
    expect((indexHtml.match(/<figure id="vt-[a-z-]+" class="vt" data-vt/g) || []).length).toBe(6);
    // Maquettes remplacées par les scènes ; Rapport de clôture (à côté de la caisse) et WhatsApp gardés
    expect(indexHtml).not.toContain('Écran Cuisine (KDS) · Commandes QR');
    expect(indexHtml).not.toContain('Stocks &amp; Recettes Anti-Coulage');
    expect(sectionOf('vt-caisse')).toContain('Rapport de clôture du soir');
    expect(indexHtml).toContain('Livraison WhatsApp · #LIV-108');
  });

  it('le carrousel et sa barre de navigation ont disparu', () => {
    for (const gone of ['vt-stage', 'vt-nav', 'vt-step', 'data-live', 'aria-roledescription="carrousel"', 'vt-caption', 'data-toggle']) {
      expect(indexHtml).not.toContain(gone);
    }
    const js = fs.readFileSync(path.join(publicDir, 'js', 'vitrine.js'), 'utf8');
    expect(js).not.toMatch(/autoplay|setPlaying|is-paused|ArrowRight/);
    expect(landingCss).not.toMatch(/\.vt-(nav|step|ctrl|stage|scene)\b/);
  });

  it('images légères : seule la scène du premier écran est chargée tout de suite, les autres en différé', () => {
    const imgs = [...indexHtml.matchAll(/<img class="vt-img"[^>]*>/g)].map((m) => m[0]);
    expect(imgs.length).toBe(6);
    expect(imgs[0]).toMatch(/fetchpriority="high"/);
    expect(imgs[0]).not.toMatch(/loading="lazy"/);
    for (const img of imgs.slice(1)) {
      expect(img).toMatch(/ src="\/img\/vitrine\//); // visible même sans JavaScript
      expect(img).toMatch(/loading="lazy"/);
      expect(img).not.toMatch(/fetchpriority/);
    }
  });

  it('contenu visible sans survol : aucune règle de pause, de survol ou de focus ne fige les cartes', () => {
    // Le défaut corrigé : « animation-play-state: paused » au survol figeait les cartes sur leur première image (vide).
    const vtCss = landingCss.slice(landingCss.indexOf('.lp-hero-scene {')).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(vtCss).not.toMatch(/animation-play-state/);
    expect(vtCss).not.toMatch(/\.vt[^{]*:(hover|focus|focus-visible|focus-within)/);
    expect(vtCss).not.toMatch(/:has\(/);
    // État par défaut = état final : rien n'est caché tant que le script n'a pas armé la scène (.vt-ready)
    const hidingRules = [...vtCss.matchAll(/([^{}]+)\{[^}]*(?:opacity:\s*0[;\s]|translateY\(104%\))[^}]*\}/g)].map((m) => m[1].trim());
    const allowedWithoutJs = /^(\.vt-swap-a,\s*\.vt-seq > \*|\.vt\.is-overlay \.vt-screen|@keyframes|from|0%|to|100%)/;
    for (const sel of hidingRules) {
      if (/@keyframes|^(from|to|\d+%)/.test(sel)) continue;
      const ok = sel.split(',').every((part) => /\.vt-ready:not\(\.is-on\)/.test(part)) || allowedWithoutJs.test(sel);
      expect(ok, `règle qui cache du contenu sans armement : ${sel}`).toBe(true);
    }
    // Animations lancées par l'apparition (.is-on), jamais rejouées, remplies jusqu'à l'état final
    expect(vtCss).toMatch(/\.vt\.is-on \.vt-a1[\s\S]*?animation: vtRise [^;]*both;/);
    expect(vtCss).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.vt \*,\s*\.vt \*::after \{\s*animation: none !important;/);
  });

  it('le script arme les scènes seulement s’il peut les animer, et les lance une seule fois à l’écran', () => {
    const js = fs.readFileSync(path.join(publicDir, 'js', 'vitrine.js'), 'utf8');
    // Réglage système OU option « Réduire les animations » de Mon compte (enregistrée sur l'appareil)
    expect(js).toMatch(/const canAnimate = 'IntersectionObserver' in window && !reducedMotion\.matches && !reducedByUser;/);
    expect(js).toMatch(/localStorage\.getItem\('rg-reduce-motion'\) === '1'/);
    expect(js).toMatch(/if \(!canAnimate\) return;/);
    expect(js).toMatch(/io\.unobserve\(entry\.target\)/);
    expect(js).not.toMatch(/mouseenter|mouseover|pointerenter|:hover/);
  });
});

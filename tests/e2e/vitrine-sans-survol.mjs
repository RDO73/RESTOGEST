/**
 * Test de bout en bout de la vitrine (page d'accueil) SANS SURVOL : npm run test:vitrine
 *
 * La souris n'est jamais déplacée (aucun survol ni clic), sauf dans le mode « souris posée sur la scène »,
 * qui vérifie qu'une souris immobile au-dessus d'une scène ne fige rien (défaut corrigé en décembre 2026).
 * Pour chaque scène : défilement programmé jusqu'à elle, attente de la fin de l'apparition, puis contrôle que
 * chaque texte des cartes est visible (opacité effective 1, affiché, hauteur lisible) et à son état final.
 * Modes : ordinateur 1366 px, mobile 360 px, sans JavaScript, souris posée, mouvement réduit.
 *
 * Variables (toutes facultatives) :
 *   VITRINE_URL       adresse du site (défaut http://localhost:4000, serveur lancé par npm run dev)
 *   VITRINE_MODES     modes à lancer, séparés par des virgules (ex. ordinateur,mobile)
 *   VITRINE_CAPTURES  1 = captures de chaque section + zoom sur les chevalets dans test-results/vitrine
 *   PW_CHANNEL        navigateur installé à utiliser (défaut chrome ; ex. msedge). Aucun navigateur n'est téléchargé.
 *   VERCEL_AUTOMATION_BYPASS_SECRET  pour une prévisualisation Vercel protégée (jamais affiché)
 * Code de sortie 1 si un contrôle échoue.
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = (process.env.VITRINE_URL || 'http://localhost:4000').replace(/\/$/, '');
const OUT = path.resolve('test-results/vitrine');
const SHOTS = process.env.VITRINE_CAPTURES === '1';
const BYPASS = process.env.VERCEL_AUTOMATION_BYPASS_SECRET || '';
if (SHOTS) fs.mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, details = '') => { results.push({ name, ok: !!ok, details }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${details ? ' — ' + details : ''}`); };
const IDS = ['vt-salle', 'vt-caisse', 'vt-menu-qr', 'vt-cuisine', 'vt-stocks', 'vt-bilan'];

const ALL_MODES = [
  { name: 'ordinateur', ctx: { viewport: { width: 1366, height: 768 } }, js: true },
  { name: 'mobile', ctx: { viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, js: true },
  { name: 'sans-js-ordinateur', ctx: { viewport: { width: 1366, height: 768 }, javaScriptEnabled: false }, js: false },
  { name: 'sans-js-mobile', ctx: { viewport: { width: 360, height: 780 }, isMobile: true, javaScriptEnabled: false }, js: false },
  { name: 'souris-posee-sur-la-scene', ctx: { viewport: { width: 1366, height: 768 } }, js: true, mouseOver: true },
  { name: 'mouvement-reduit', ctx: { viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' }, js: true, reduced: true },
];
const wanted = (process.env.VITRINE_MODES || '').split(',').map((m) => m.trim()).filter(Boolean);
const MODES = wanted.length ? ALL_MODES.filter((m) => wanted.includes(m.name)) : ALL_MODES;
if (!MODES.length) throw new Error('VITRINE_MODES : aucun mode connu parmi ' + ALL_MODES.map((m) => m.name).join(', '));

// Contrôle exécuté dans la page : tous les textes des cartes de la scène sont visibles et lisibles
function inspect(id) {
  const fig = document.getElementById(id);
  const overlay = fig.classList.contains('is-overlay');
  const effOpacity = (el) => { let o = 1; for (let n = el; n && n !== fig.parentElement; n = n.parentElement) o *= Number(getComputedStyle(n).opacity); return o; };
  const intentionallyHidden = (el) => el.closest('.vt-swap-a') || (el.closest('.vt-seq > *') && !el.closest('.vt-s4')) || (overlay && el.closest('.vt-tk-more'));
  const texts = [];
  fig.querySelectorAll('.vt-screen *').forEach((el) => {
    const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3 && n.textContent.trim()).map((n) => n.textContent.trim()).join(' ');
    if (!own || intentionallyHidden(el)) return;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    texts.push({ text: own.slice(0, 30), opacity: +effOpacity(el).toFixed(3), visible: cs.visibility === 'visible' && cs.display !== 'none', h: +r.height.toFixed(1), inView: r.bottom > 0 && r.top < innerHeight });
  });
  const screens = fig.querySelectorAll('.vt-screen');
  const finals = Array.from(fig.querySelectorAll('.vt-swap-b, .vt-seq > .vt-s4')).map((el) => +effOpacity(el).toFixed(3));
  const paper = fig.querySelector('.vt-ticket-paper');
  const hovered = Array.from(document.querySelectorAll(':hover')).filter((el) => el.closest('[data-vt]')).length;
  return {
    overlay, armed: fig.classList.contains('vt-ready'), on: fig.classList.contains('is-on'),
    placed: fig.querySelectorAll('.vt-screen.is-placed').length, screens: screens.length,
    texts, finals, paper: paper ? getComputedStyle(paper).transform : null, hovered,
    imgLoaded: (() => { const i = fig.querySelector('.vt-img'); return i.complete && i.naturalWidth > 0; })(),
  };
}

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome', headless: true });
try {
  for (const mode of MODES) {
    const ctx = await browser.newContext({ ...mode.ctx, locale: 'fr-FR' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    if (BYPASS) await page.goto(BASE + '/favicon.svg?x-vercel-protection-bypass=' + encodeURIComponent(BYPASS) + '&x-vercel-set-bypass-cookie=samesitenone');
    await page.goto(BASE + '/', { waitUntil: 'load' });
    await page.waitForTimeout(300);

    // Avant tout défilement : les scènes plus bas sont armées mais pas lancées (JS animé seulement)
    if (mode.js && !mode.reduced) {
      const st = await page.evaluate((ids) => ids.map((id) => { const f = document.getElementById(id); return { id, ready: f.classList.contains('vt-ready'), on: f.classList.contains('is-on') }; }), IDS);
      check(`${mode.name} : scènes armées au chargement`, st.every((s) => s.ready), JSON.stringify(st.filter((s) => !s.ready)));
      check(`${mode.name} : scènes hors écran pas encore lancées`, st.slice(1).every((s) => !s.on), st.filter((s) => s.on).map((s) => s.id).join(','));
    }
    if (!mode.js || mode.reduced) {
      const st = await page.evaluate((ids) => ids.map((id) => document.getElementById(id).classList.contains('vt-ready')), IDS);
      check(`${mode.name} : aucune scène armée (état final direct)`, st.every((r) => !r));
    }

    for (const id of IDS) {
      // Défilement programmé (pas de souris) : d'abord le haut de la section (le texte apparaît), puis la scène
      if (SHOTS) { await page.evaluate((id) => document.getElementById(id).closest('article, section').scrollIntoView({ block: 'start', behavior: 'instant' }), id); await page.waitForTimeout(900); }
      await page.evaluate((id) => document.getElementById(id).scrollIntoView({ block: 'center', behavior: 'instant' }), id);
      if (mode.mouseOver) { const b = await page.locator('#' + id + ' .vt-frame').boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); }
      await page.waitForTimeout(mode.js && !mode.reduced ? 6500 : 400);
      // Images en chargement différé : attendre qu'elles soient là pour la capture
      await page.waitForFunction((id) => { const i = document.querySelector(`#${id} .vt-img`); return i.complete && i.naturalWidth > 0; }, id, { timeout: 15000 }).catch(() => {});
      const r = await page.evaluate(inspect, id);
      const bad = r.texts.filter((t) => t.opacity < 0.99 || !t.visible);
      const minH = mode.name.includes('mobile') ? 10 : 7;
      const small = r.texts.filter((t) => t.h < minH);
      check(`${mode.name} ${id} : ${r.texts.length} textes visibles sans survol`, r.texts.length >= 3 && bad.length === 0, JSON.stringify(bad.slice(0, 4)));
      check(`${mode.name} ${id} : textes lisibles (hauteur ≥ ${minH} px)`, small.length === 0, JSON.stringify(small.slice(0, 4)));
      check(`${mode.name} ${id} : état final (boutons « Envoyée / Payé », statut « Prête à servir »)`, r.finals.every((o) => o > 0.99), JSON.stringify(r.finals));
      if (r.paper) check(`${mode.name} ${id} : ticket imprimé en place`, r.paper === 'none' || /matrix\(1, 0, 0, 1, 0, 0\)/.test(r.paper), r.paper);
      if (!mode.mouseOver) check(`${mode.name} ${id} : aucun élément survolé`, r.hovered === 0, String(r.hovered));
      else check(`${mode.name} ${id} : souris bien posée sur la scène`, r.hovered > 0, String(r.hovered));
      if (mode.js) {
        const wantOverlay = mode.ctx.viewport.width >= 900;
        check(`${mode.name} ${id} : cartes ${wantOverlay ? 'posées sur l’écran' : 'sous l’image'}`, r.overlay === wantOverlay && (!wantOverlay || r.placed === r.screens), `overlay=${r.overlay} placées=${r.placed}/${r.screens}`);
        if (!mode.reduced) check(`${mode.name} ${id} : lancée une fois à l’écran`, r.on);
      }
      check(`${mode.name} ${id} : photo chargée`, r.imgLoaded);

      if (SHOTS && (mode.name === 'ordinateur' || mode.name === 'mobile')) {
        // Capture de la section entière : fenêtre agrandie à sa hauteur, barre de navigation fixe masquée
        const vp = page.viewportSize();
        const h = await page.evaluate((id) => {
          document.documentElement.classList.add('pw-shot');
          if (!document.getElementById('pw-shot-style')) { const st = document.createElement('style'); st.id = 'pw-shot-style'; st.textContent = '.pw-shot .lp-nav-wrap{visibility:hidden!important}'; document.head.appendChild(st); }
          return Math.ceil(document.getElementById(id).closest('article, section').getBoundingClientRect().height + 32);
        }, id);
        await page.setViewportSize({ width: vp.width, height: Math.max(vp.height, h) });
        await page.evaluate((id) => { const el = document.getElementById(id).closest('article, section'); window.scrollTo({ top: el.getBoundingClientRect().top + scrollY - 16, behavior: 'instant' }); }, id);
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(OUT, `${mode.name}-${id}.png`), clip: { x: 0, y: 0, width: vp.width, height: h } });
        await page.setViewportSize(vp);
        await page.evaluate(() => document.documentElement.classList.remove('pw-shot'));
      }
    }
    check(`${mode.name} : aucune erreur JavaScript`, errors.length === 0, errors.join(' | '));
    await ctx.close();
  }

  // Zoom sur un chevalet : le vrai QR, net, posé en perspective (scène « Menu QR », capture ×3)
  if (SHOTS) {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, deviceScaleFactor: 3, locale: 'fr-FR' });
    const page = await ctx.newPage();
    if (BYPASS) await page.goto(BASE + '/favicon.svg?x-vercel-protection-bypass=' + encodeURIComponent(BYPASS) + '&x-vercel-set-bypass-cookie=samesitenone');
    await page.goto(BASE + '/', { waitUntil: 'load' });
    for (const [id, x0, y0, x1, y1] of [['vt-menu-qr', 0.5, 0.56, 0.66, 0.84], ['vt-salle', 0.25, 0.54, 0.35, 0.7], ['vt-caisse', 0.8, 0.77, 0.87, 0.89]]) {
      await page.evaluate((id) => document.getElementById(id).scrollIntoView({ block: 'center', behavior: 'instant' }), id);
      await page.waitForTimeout(6500);
      const box = await page.locator(`#${id} .vt-frame`).boundingBox();
      await page.screenshot({ path: path.join(OUT, `zoom-chevalet-${id}.png`), clip: { x: box.x + box.width * x0, y: box.y + box.height * y0, width: box.width * (x1 - x0), height: box.height * (y1 - y0) } });
    }
    await ctx.close();
  }
} finally {
  await browser.close();
}
const fails = results.filter((r) => !r.ok);
console.log(`\n${results.length - fails.length}/${results.length} contrôles OK`);
if (SHOTS) fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 1));
process.exit(fails.length ? 1 : 0);

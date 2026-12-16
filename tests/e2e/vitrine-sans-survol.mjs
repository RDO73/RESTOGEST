/**
 * Test de bout en bout de la vitrine (page d'accueil) SANS SURVOL : npm run test:vitrine
 *
 * La souris n'est jamais déplacée (aucun survol ni clic), sauf dans le mode « souris posée sur la scène »,
 * qui vérifie qu'une souris immobile au-dessus d'une scène ne fige rien (défaut corrigé en décembre 2026).
 * Pour chaque scène : défilement programmé jusqu'à elle, attente de la fin de l'apparition, puis contrôle que
 * chaque texte des cartes est visible (opacité effective 1, affiché, hauteur lisible) et à son état final.
 * Modes : ordinateur 1366 px, mobile 360 px, mobile 390 px, tablette 768 px, sans JavaScript, souris posée,
 * mouvement réduit (ordinateur et mobile).
 *
 * Sous 900 px (étape 3B), en plus, pour chaque scène : la photo est recadrée (4:3 ou carré, jamais 16:9 sur
 * téléphone) ; chaque écran de la photo porte une carte simplifiée visible qui le couvre (≥ 90 %) : aucun écran
 * flou sans contenu ; chaque texte de ces cartes mesure au moins 11 px, reste dans le cadre et ne passe JAMAIS
 * sous une main (masque réel de l’image de la main, pixel par pixel) ; le visage du personnage principal
 * (data-face) reste entièrement dans le cadre.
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
  { name: 'mobile-390', ctx: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 }, js: true },
  { name: 'tablette-768', ctx: { viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, js: true },
  { name: 'sans-js-ordinateur', ctx: { viewport: { width: 1366, height: 768 }, javaScriptEnabled: false }, js: false },
  { name: 'sans-js-mobile', ctx: { viewport: { width: 360, height: 780 }, isMobile: true, javaScriptEnabled: false }, js: false },
  { name: 'souris-posee-sur-la-scene', ctx: { viewport: { width: 1366, height: 768 } }, js: true, mouseOver: true },
  { name: 'mouvement-reduit', ctx: { viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' }, js: true, reduced: true },
  { name: 'mobile-mouvement-reduit', ctx: { viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' }, js: true, reduced: true },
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

// Sous 900 px : écrans de la photo couverts par une carte simplifiée, textes hors des mains, visage dans le cadre
async function inspectMobile(id) {
  const fig = document.getElementById(id);
  const frame = fig.querySelector('.vt-frame').getBoundingClientRect();
  const cam = fig.querySelector('.vt-camera').getBoundingClientRect();
  const toView = (u, v) => [cam.left + u * cam.width, cam.top + v * cam.height];
  const effOpacity = (el) => { let o = 1; for (let n = el; n && n !== fig.parentElement; n = n.parentElement) o *= Number(getComputedStyle(n).opacity); return o; };
  const minis = Array.from(fig.querySelectorAll('.vt-mini'));
  const screens = Array.from(fig.querySelectorAll('.vt-screen')).map((s) => s.dataset.quad.split(' ').map((p) => p.split(',').map((n) => Number(n) / 100)));
  const area = (r) => Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top);
  const cover = screens.map((q, i) => {
    const pts = q.map(([u, v]) => toView(u, v));
    const qb = { left: Math.min(...pts.map((p) => p[0])), right: Math.max(...pts.map((p) => p[0])), top: Math.min(...pts.map((p) => p[1])), bottom: Math.max(...pts.map((p) => p[1])) };
    const el = minis[i];
    if (!el) return { i, ratio: 0, opacity: 0, fits: false };
    const r = el.getBoundingClientRect();
    const inter = { left: Math.max(r.left, qb.left), right: Math.min(r.right, qb.right), top: Math.max(r.top, qb.top), bottom: Math.min(r.bottom, qb.bottom) };
    // Contenu entièrement dans la carte (aucun texte coupé) : chaque bloc dans la boîte de la carte
    const fits = Array.from(el.children).filter((k) => k instanceof HTMLElement).every((k) => k.offsetLeft >= 0 && k.offsetTop >= 0 && k.offsetLeft + Math.max(k.offsetWidth, k.scrollWidth) <= el.offsetWidth + 1.5 && k.offsetTop + Math.max(k.offsetHeight, k.scrollHeight) <= el.offsetHeight + 1.5);
    return { i, ratio: +(area(inter) / area(qb)).toFixed(3), opacity: +effOpacity(el).toFixed(3), fits };
  });
  // Masques des mains (images de même origine : lecture de la transparence)
  const hands = [];
  for (const img of fig.querySelectorAll('.vt-fg-m')) {
    if (!img.complete || !img.naturalWidth) { try { await img.decode(); } catch { /* signalé plus bas */ } }
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    hands.push({ rect: img.getBoundingClientRect(), data: g.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height, ok: c.width > 0 });
  }
  const underHand = (x, y) => hands.some((hd) => {
    const r = hd.rect; if (x < r.left || x > r.right || y < r.top || y > r.bottom) return false;
    const px = Math.min(hd.w - 1, Math.floor(((x - r.left) / r.width) * hd.w)), py = Math.min(hd.h - 1, Math.floor(((y - r.top) / r.height) * hd.h));
    return hd.data[(py * hd.w + px) * 4 + 3] > 24;
  });
  // Échelle de chaque carte à l’écran (perspective comprise) : racine du rapport des aires écran / carte
  const polyArea = (pts) => Math.abs(pts.reduce((s, p, k) => { const q = pts[(k + 1) % pts.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;
  const scales = screens.map((q, i) => (minis[i] ? Math.sqrt(polyArea(q.map(([u, v]) => toView(u, v))) / (minis[i].offsetWidth * minis[i].offsetHeight)) : 0));
  const texts = [];
  for (const el of fig.querySelectorAll('.vt-mini *')) {
    for (const node of el.childNodes) {
      if (node.nodeType !== 3 || !node.textContent.trim()) continue;
      const range = document.createRange(); range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      let hidden = 0, total = 0;
      for (let a = 0; a <= 6; a++) for (let b = 0; b <= 3; b++) { total++; if (underHand(r.left + (r.width * a) / 6, r.top + (r.height * b) / 3)) hidden++; }
      const inFrame = r.left >= frame.left - 0.5 && r.right <= frame.right + 0.5 && r.top >= frame.top - 0.5 && r.bottom <= frame.bottom + 0.5;
      const px = parseFloat(getComputedStyle(el).fontSize) * scales[minis.indexOf(el.closest('.vt-mini'))];
      texts.push({ text: node.textContent.trim(), h: +px.toFixed(1), hidden, total, inFrame });
    }
  }
  const face = fig.dataset.face ? fig.dataset.face.split(',').map((n) => Number(n) / 100) : null;
  let faceIn = null;
  if (face) { const [x0, y0] = toView(face[0], face[1]); const [x1, y1] = toView(face[2], face[3]); faceIn = x0 >= frame.left - 0.5 && y0 >= frame.top - 0.5 && x1 <= frame.right + 0.5 && y1 <= frame.bottom + 0.5; }
  return { hasMinis: fig.classList.contains('has-minis'), screens: screens.length, minis: minis.length, cover, texts, hands: hands.map((hd) => hd.ok), face: !!face, faceIn, ratio: +(frame.width / frame.height).toFixed(3) };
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

      if (mode.js && mode.ctx.viewport.width < 900) {
        // Fin de l’animation (zoom compris) puis contrôles de la carte simplifiée sur l’écran de la photo
        await page.evaluate((id) => document.getElementById(id).getAnimations({ subtree: true }).forEach((a) => { try { a.finish(); } catch { /* animation déjà terminée */ } }), id);
        await page.waitForFunction((id) => Array.from(document.querySelectorAll(`#${id} .vt-fg-m`)).every((i) => i.complete), id, { timeout: 15000 }).catch(() => {});
        const m = await page.evaluate(inspectMobile, id);
        const phone = mode.ctx.viewport.width < 600;
        const okRatio = Math.abs(m.ratio - 4 / 3) < 0.03 || (phone && Math.abs(m.ratio - 1) < 0.03);
        check(`${mode.name} ${id} : cadre ${phone ? '4:3 ou carré' : '4:3'} (jamais 16:9)`, okRatio, String(m.ratio));
        check(`${mode.name} ${id} : chaque écran de la photo porte une carte (${m.minis}/${m.screens})`, m.hasMinis && m.minis >= m.screens);
        const badCover = m.cover.filter((c) => c.ratio < 0.9 || c.opacity < 0.99 || !c.fits);
        check(`${mode.name} ${id} : aucun écran flou sans contenu (couverture ≥ 90 %, opacité 1, texte contenu)`, badCover.length === 0, JSON.stringify(m.cover));
        const smallTxt = m.texts.filter((x) => x.h < 11);
        check(`${mode.name} ${id} : textes de la carte lisibles (≥ 11 px)`, m.texts.length >= 2 && smallTxt.length === 0, JSON.stringify(smallTxt.length ? smallTxt : m.texts.map((x) => x.text + ':' + x.h)));
        const outTxt = m.texts.filter((x) => !x.inFrame);
        check(`${mode.name} ${id} : textes entièrement dans le cadre`, outTxt.length === 0, JSON.stringify(outTxt));
        const handTxt = m.texts.filter((x) => x.hidden > 0);
        check(`${mode.name} ${id} : aucun texte sous une main (${m.hands.length} calque(s))`, m.hands.every(Boolean) && handTxt.length === 0, JSON.stringify(handTxt));
        check(`${mode.name} ${id} : visage du personnage principal dans le cadre`, m.face && m.faceIn === true);
      }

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

    // Réseau lent (comme Lighthouse mobile) : la photo est déjà bien cadrée avant le script, aucun décalage de mise en page
    if (mode.js && mode.ctx.viewport.width < 900) {
      const slow = await ctx.newPage();
      const cdp = await ctx.newCDPSession(slow);
      await cdp.send('Network.enable');
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8 });
      // Polices retardées : elles arrivent forcément après le premier affichage (cas le plus défavorable, déterministe)
      await slow.route('**/fonts/*.woff2', async (route) => { await new Promise((r) => setTimeout(r, 2000)); await route.continue(); });
      await slow.addInitScript(() => {
        window.__cls = 0; window.__shifts = [];
        new PerformanceObserver((l) => { for (const e of l.getEntries()) { if (e.hadRecentInput) continue; window.__cls += e.value; window.__shifts.push(e.sources.map((s) => s.node && (s.node.id || s.node.className)).join(',')); } }).observe({ type: 'layout-shift', buffered: true });
      });
      await slow.goto(BASE + '/', { waitUntil: 'load', timeout: 60000 });
      await slow.evaluate(() => document.fonts.ready);
      await slow.waitForTimeout(800);
      const cls = await slow.evaluate(() => ({ cls: window.__cls, src: window.__shifts }));
      check(`${mode.name} : aucun décalage de mise en page sur réseau lent (polices et script en retard) (CLS ${cls.cls.toFixed(3)})`, cls.cls < 0.01, JSON.stringify(cls.src));
      await slow.close();
    }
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

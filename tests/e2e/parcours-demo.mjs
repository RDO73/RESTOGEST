/**
 * Parcours démo complet, ordinateur ET téléphone 360 px : npm run test:parcours
 *
 * Connexion à la démo, une vente encaissée, reçu affiché, retour au tableau de bord, clic sur chaque raccourci
 * du tableau de bord (Plan de salle, Ouvrir Caisse POS, Catalogue, Achats, Rapport Z / Caisse) : chacun doit
 * ouvrir le bon écran. Puis « Réduire les animations » (Mon compte) : les animations sont bien coupées.
 * Aucune erreur JavaScript ; les erreurs de console sont relevées.
 *
 * Utilise uniquement l'application comme un visiteur (mode démo), aucune requête directe sur une base.
 *
 * Variables :
 *   PARCOURS_URL                      adresse du site (défaut http://localhost:4100)
 *   VERCEL_AUTOMATION_BYPASS_SECRET   aperçu Vercel protégé (facultatif, jamais affiché)
 *   PARCOURS_CAPTURES                 dossier où enregistrer des captures (facultatif)
 *   PARCOURS_ESPACES                  1 = contrôle aussi l'en-tête des espaces propriétaire / gérant / employé d'un
 *                                     établissement de test créé pour l'occasion (par défaut : seulement sur un serveur
 *                                     local ; refusé sur myrestogest.com, où seule la démo est utilisée)
 *
 * En-tête (toutes largeurs 320, 360, 390, 412, 768 et tous les écrans du menu, y compris « Plus ») : nom de l'écran
 * visible, aucun texte coupé, sorti de l'écran ou recouvert, boutons d'au moins 40 px (voir entete-controle.mjs).
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { auditHeader, visibleRoutes, openRoute } from './entete-controle.mjs';

const BASE = (process.env.PARCOURS_URL || 'http://localhost:4100').replace(/\/$/, '');
const BYPASS = process.env.VERCEL_AUTOMATION_BYPASS_SECRET || '';
const SHOTS = process.env.PARCOURS_CAPTURES || '';
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let failures = 0;
let total = 0;
function check(label, ok, detail = '') {
  total += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
}

const SHORTCUTS = [
  { route: 'tables', label: 'Plan de salle', title: 'Tables & QR Codes' },
  { route: 'pos', label: 'Ouvrir Caisse POS', title: 'Caisse & POS' },
  { route: 'catalog', label: 'Catalogue', title: 'Catalogue & Recettes' },
  { route: 'purchases', label: 'Achats', title: 'Achats & Fournisseurs' },
  { route: 'cash', label: 'Rapport Z / Caisse', title: 'Trésorerie & Caisse' },
];

const MODES = [
  { name: 'ordinateur', ctx: { viewport: { width: 1366, height: 900 } }, mobile: false },
  { name: 'telephone-360', ctx: { viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, mobile: true },
];

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome', headless: true });
try {
  for (const mode of MODES) {
    const ctx = await browser.newContext({ ...mode.ctx, locale: 'fr-FR' });
    const page = await ctx.newPage();
    const jsErrors = [];
    const consoleErrors = [];
    const serverErrors = [];
    page.on('pageerror', (e) => jsErrors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('response', (r) => { if (r.status() >= 500) serverErrors.push(`${r.status()} ${r.url().replace(BASE, '')}`); });
    const shot = async (n) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${mode.name}-${n}.png`) }); };
    const title = () => page.locator('#page-title').innerText();

    // Navigation par le menu, comme une personne (sur téléphone : ouvrir le menu d'abord)
    const nav = async (route) => {
      if (mode.mobile) {
        await page.locator('#btn-mobile-menu').click();
        await page.waitForTimeout(350);
      }
      await page.locator(`#app-sidebar [data-route="${route}"]`).first().click();
      await page.waitForTimeout(900);
    };

    if (BYPASS) await page.goto(`${BASE}/favicon.svg?x-vercel-protection-bypass=${encodeURIComponent(BYPASS)}&x-vercel-set-bypass-cookie=samesitenone`);
    await page.goto(`${BASE}/`, { waitUntil: 'load' });

    // 1. Connexion à la démo
    await page.locator('#btn-demo-quickstart').click();
    await page.waitForSelector('#app-view:not(.hidden) #main-content', { timeout: 90000 });
    await page.waitForTimeout(1500);
    check(`${mode.name} : connexion à la démo`, await page.locator('#app-view').isVisible(), await title());

    // 2. Retirer un produit depuis sa carte : ajouter 2 fois, retirer 1, retirer 1 → panier vide
    await nav('pos');
    check(`${mode.name} : écran Caisse ouvert`, (await title()) === 'Caisse & POS', await title());
    const cartLines = () => page.locator('.ticket-item').count();
    check(`${mode.name} : panier vide au départ`, (await cartLines()) === 0, `${await cartLines()} ligne(s)`);
    const tileWrap = page.locator('.product-tile-wrap').nth(2);
    const tileAdd = tileWrap.locator('[data-pos-add]');
    const prodId = await tileAdd.getAttribute('data-pos-add');
    const wrapOf = () => page.locator(`.product-tile-wrap:has([data-pos-add="${prodId}"])`);
    const minusOf = () => wrapOf().locator('[data-cart-minus]');
    const badgeOf = async () => ((await wrapOf().locator('.product-tile-badge').count()) ? (await wrapOf().locator('.product-tile-badge').innerText()).trim() : '');
    check(`${mode.name} : pas de bouton « − » sur une carte absente du panier`, (await minusOf().count()) === 0);
    await tileAdd.click();
    await page.waitForTimeout(250);
    await wrapOf().locator('[data-pos-add]').click();
    await page.waitForTimeout(250);
    const box = await minusOf().boundingBox();
    check(`${mode.name} : 2 ajouts → quantité 2 sur la carte, bouton « − » affiché`, (await badgeOf()) === '2' && (await minusOf().count()) === 1, `badge « ${await badgeOf()} »`);
    check(`${mode.name} : bouton « − » assez grand pour un doigt (≥ 40 px)`, !!box && box.width >= 40 && box.height >= 40, box ? `${Math.round(box.width)} × ${Math.round(box.height)} px` : 'absent');
    const overlap = await wrapOf().evaluate((w) => {
      const b = w.querySelector('[data-cart-minus]').getBoundingClientRect();
      return [...w.querySelectorAll('.product-tile-name, .product-tile-price, .product-tile-meta > span')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.right > b.left + 1 && r.left < b.right - 1 && r.bottom > b.top + 1 && r.top < b.bottom - 1;
      }).map((el) => el.textContent.trim());
    });
    check(`${mode.name} : aucun texte de la carte sous le bouton « − »`, overlap.length === 0, overlap.join(', '));
    await wrapOf().scrollIntoViewIfNeeded();
    if (SHOTS) await wrapOf().screenshot({ path: path.join(SHOTS, `${mode.name}-0-carte-bouton-moins.png`) });
    await minusOf().click();
    await page.waitForTimeout(250);
    const runningAfterMinus = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.target?.closest?.('.product-tile-wrap, .ticket-item')).length);
    check(`${mode.name} : retirer 1 → quantité 1 sur la carte`, (await badgeOf()) === '1' && (await minusOf().count()) === 1, `badge « ${await badgeOf()} »`);
    check(`${mode.name} : retrait sans animation`, runningAfterMinus === 0, `${runningAfterMinus} animation(s)`);
    await minusOf().click();
    await page.waitForTimeout(250);
    check(`${mode.name} : retirer 1 → produit sorti, bouton « − » disparu`, (await badgeOf()) === '' && (await minusOf().count()) === 0);
    check(`${mode.name} : panier vide après 2 ajouts et 2 retraits`, (await cartLines()) === 0, `${await cartLines()} ligne(s)`);
    // La carte ajoute toujours 1 après un retrait
    await wrapOf().locator('[data-pos-add]').click();
    await page.waitForTimeout(250);
    check(`${mode.name} : toucher la carte ajoute toujours 1`, (await badgeOf()) === '1' && (await cartLines()) === 1, `badge « ${await badgeOf()} »`);
    await minusOf().click();
    await page.waitForTimeout(250);

    // Même chose sur une vente EN ATTENTE enregistrée côté serveur (chemin des vrais établissements : retraits par l'API)
    const waitBadge = async (expected) => {
      try {
        await page.waitForFunction(({ id, exp }) => {
          const w = [...document.querySelectorAll('.product-tile-wrap')].find((x) => x.querySelector(`[data-pos-add="${id}"]`));
          const b = w?.querySelector('.product-tile-badge');
          return (b ? b.textContent.trim() : '') === exp;
        }, { id: prodId, exp: expected }, { timeout: 15000 });
        return true;
      } catch { return false; }
    };
    await wrapOf().locator('[data-pos-add]').click();
    await page.waitForTimeout(250);
    await wrapOf().locator('[data-pos-add]').click();
    await waitBadge('2');
    await page.locator('#btn-save-pending-sale').scrollIntoViewIfNeeded();
    await page.locator('#btn-save-pending-sale').click();
    const saved = await page.waitForFunction(() => /enregistré en attente/i.test(document.body.innerText), null, { timeout: 20000 }).then(() => true, () => false);
    await page.waitForTimeout(800);
    check(`${mode.name} : vente en attente enregistrée (2 unités)`, saved && (await badgeOf()) === '2' && (await minusOf().count()) === 1, `badge « ${await badgeOf()} »`);
    await minusOf().click();
    check(`${mode.name} : vente en attente, retirer 1 → quantité 1`, await waitBadge('1'));
    await minusOf().click();
    const gone = await waitBadge('');
    await page.waitForTimeout(400);
    check(`${mode.name} : vente en attente, retirer 1 → produit sorti, ticket vide`, gone && (await minusOf().count()) === 0 && (await cartLines()) === 0, `${await cartLines()} ligne(s)`);

    // 3. Une vente encaissée, reçu affiché (sur la vente en attente : ajouts par l'API)
    const adds = page.locator('[data-pos-add]');
    const waitLines = (n) => page.waitForFunction((k) => document.querySelectorAll('.ticket-item').length >= k, n, { timeout: 15000 }).catch(() => {});
    await adds.nth(0).click();
    await waitLines(1);
    await adds.nth(1).click();
    await waitLines(2);
    await page.waitForTimeout(400);
    const lines = await page.locator('.ticket-item').count();
    check(`${mode.name} : 2 produits au ticket`, lines >= 2, `${lines} ligne(s)`);
    // Les ajouts passent par le serveur : le ticket est redessiné à chaque réponse. On attend le calme du réseau,
    // puis le clic retrouve le bouton lui-même (pas de défilement préalable sur un élément qui peut être remplacé).
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.locator('#btn-express-checkout').click();
    const banner = page.locator('.pos-express-receipt-banner');
    await banner.waitFor({ state: 'visible', timeout: 30000 });
    await page.waitForTimeout(900);
    const bannerText = (await banner.innerText()).replace(/\s+/g, ' ');
    check(`${mode.name} : vente encaissée, reçu affiché`, /Encaissement validé/.test(bannerText), bannerText.slice(0, 80));
    check(`${mode.name} : reçu avec ✓ et ticket`, (await page.locator('.pos-receipt-check').count()) > 0 && (await page.locator('.pos-receipt-paper, .pos-receipt-slot').count()) > 0);
    await banner.scrollIntoViewIfNeeded();
    await shot('1-recu');

    // 3. Retour au tableau de bord, puis chaque raccourci
    for (const sc of SHORTCUTS) {
      await nav('dashboard');
      if ((await title()) !== 'Tableau de bord') { check(`${mode.name} : retour au tableau de bord`, false, await title()); continue; }
      const btn = page.locator(`#main-content button[data-jump="${sc.route}"]:not(.btn-sm)`).first();
      const present = (await btn.count()) > 0;
      if (!present) { check(`${mode.name} : raccourci « ${sc.label} » présent`, false); continue; }
      const text = (await btn.innerText()).trim();
      await btn.scrollIntoViewIfNeeded();
      await btn.click();
      await page.waitForTimeout(900);
      const t = await title();
      const filled = (await page.locator('#main-content').innerText()).trim().length > 40;
      check(`${mode.name} : raccourci « ${text} » ouvre ${sc.title}`, t === sc.title && filled, t);
      if (sc.route === 'pos') await shot('2-raccourci-caisse');
    }
    await nav('dashboard');
    await shot('3-tableau-de-bord');

    // 4. « Réduire les animations » dans Mon compte
    const runningIn = () => page.evaluate(() => document.getAnimations()
      .filter((a) => a.playState === 'running' && a.effect?.target && document.getElementById('main-content')?.contains(a.effect.target)
        && Number(a.effect.getComputedTiming().duration) > 0).length);
    // Avant : l'arrivée sur le tableau de bord anime (preuve que l'option change quelque chose)
    await nav('catalog');
    await nav('dashboard');
    await page.waitForTimeout(0);
    const before = await page.evaluate(() => ({
      reduced: document.documentElement.classList.contains('rg-reduce-motion'),
      base: getComputedStyle(document.documentElement).getPropertyValue('--m-base').trim(),
    }));
    check(`${mode.name} : animations actives par défaut`, !before.reduced && before.base !== '0ms' && before.base !== '0s', JSON.stringify(before));

    await nav('account');
    const toggle = page.locator('.motion-toggle input[type="checkbox"]');
    await toggle.scrollIntoViewIfNeeded();
    if (!(await toggle.isChecked())) await toggle.check();
    await page.waitForTimeout(400);
    const after = await page.evaluate(() => ({
      reduced: document.documentElement.classList.contains('rg-reduce-motion'),
      base: getComputedStyle(document.documentElement).getPropertyValue('--m-base').trim(),
      saved: localStorage.getItem('rg-reduce-motion'),
    }));
    check(`${mode.name} : option « Réduire les animations » activée et enregistrée`, after.reduced && after.saved === '1', JSON.stringify(after));
    await shot('4-mon-compte-option');

    await nav('dashboard');
    const runningDash = await runningIn();
    const counts = await page.evaluate(() => [...document.querySelectorAll('#main-content [data-count]')].map((e) => e.textContent.trim()).slice(0, 4));
    check(`${mode.name} : tableau de bord sans animation (option active)`, runningDash === 0, `${runningDash} animation(s) en cours ; valeurs ${JSON.stringify(counts)}`);
    await nav('pos');
    await page.locator('[data-pos-add]').nth(0).click();
    await page.waitForTimeout(30);
    const runningPos = await runningIn();
    check(`${mode.name} : ajout au ticket sans animation (option active)`, runningPos === 0, `${runningPos} animation(s) en cours`);
    // Remise en état : option désactivée
    await nav('account');
    await page.locator('.motion-toggle input[type="checkbox"]').uncheck();
    await page.waitForTimeout(300);
    check(`${mode.name} : option désactivable`, await page.evaluate(() => !document.documentElement.classList.contains('rg-reduce-motion') && localStorage.getItem('rg-reduce-motion') !== '1'));

    // 5. Erreurs
    check(`${mode.name} : aucune erreur JavaScript`, jsErrors.length === 0, jsErrors.join(' | '));
    // Seules erreurs de console admises : ressource refusée 401 (session non ouverte sur l'accueil, attendu)
    const unexpected = consoleErrors.filter((m) => !/Failed to load resource: the server responded with a status of 401/.test(m));
    check(`${mode.name} : aucune erreur dans la console`, unexpected.length === 0, `${unexpected.join(' | ')}${consoleErrors.length - unexpected.length ? ` (401 attendus : ${consoleErrors.length - unexpected.length})` : ''}`);
    check(`${mode.name} : aucune réponse 5xx`, serverErrors.length === 0, serverErrors.join(' | '));
    await ctx.close();
  }

  // 7. Actualisation dans la démo : pas de vitrine affichée, même session, même écran, mêmes données
  for (const vp of [{ name: 'ordinateur', ctx: { viewport: { width: 1366, height: 900 } } }, { name: 'telephone-360', ctx: { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } }]) {
    const ctx = await browser.newContext({ ...vp.ctx, locale: 'fr-FR' });
    // Sonde posée avant tout script de la page : la vitrine a-t-elle été visible, ne serait-ce qu'une image ?
    await ctx.addInitScript(() => {
      window.__vitrineVue = false;
      const tick = () => {
        const v = document.getElementById('auth-view');
        if (v && !v.classList.contains('hidden') && getComputedStyle(v).display !== 'none' && v.getBoundingClientRect().height > 0) window.__vitrineVue = true;
        const app = document.getElementById('app-view');
        if (!(app && !app.classList.contains('hidden'))) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      document.addEventListener('DOMContentLoaded', tick);
    });
    const page = await ctx.newPage();
    const jsErrors = [];
    page.on('pageerror', (e) => jsErrors.push(e.message));
    if (BYPASS) await page.goto(`${BASE}/favicon.svg?x-vercel-protection-bypass=${encodeURIComponent(BYPASS)}&x-vercel-set-bypass-cookie=samesitenone`);
    await page.goto(`${BASE}/`, { waitUntil: 'load' });
    await page.locator('#btn-demo-quickstart').click();
    await page.waitForSelector('#app-view:not(.hidden) #main-content', { timeout: 90000 });
    await page.waitForTimeout(1200);
    await page.evaluate(() => document.querySelector('#app-sidebar [data-route="catalog"]')?.click());
    await page.waitForTimeout(1500);
    const snap = () => page.evaluate(async () => {
      const me = await fetch('/api/auth/me', { credentials: 'include' }).then((r) => r.json()).catch(() => null);
      return {
        title: document.getElementById('page-title')?.textContent.trim(),
        user: me?.data?.user?.id || null,
        company: me?.data?.company?.id || null,
        produits: [...document.querySelectorAll('#main-content tbody tr, #main-content .product-card')].length,
        texte: (document.getElementById('main-content')?.innerText || '').replace(/\s+/g, ' ').slice(0, 400),
      };
    });
    const sessionCookie = async () => (await ctx.cookies()).find((c) => c.name === 'restogest_session')?.value || '';
    const before = await snap();
    const cookieBefore = await sessionCookie();
    const demoCalls = [];
    page.on('request', (r) => { if (/\/api\/auth\/demo(\b|\/|$)/.test(new URL(r.url()).pathname)) demoCalls.push(r.url()); });
    await page.reload({ waitUntil: 'commit' });
    if (SHOTS) {
      await page.waitForTimeout(120);
      await page.screenshot({ path: path.join(SHOTS, `${vp.name}-actualisation-pendant.png`) }).catch(() => {});
    }
    await page.waitForSelector('#app-view:not(.hidden) #main-content', { timeout: 90000 });
    await page.waitForTimeout(1500);
    const after = await snap();
    const vitrineVue = await page.evaluate(() => window.__vitrineVue);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${vp.name}-actualisation-apres.png`) });
    check(`${vp.name} : actualisation dans la démo, vitrine jamais affichée`, vitrineVue === false);
    check(`${vp.name} : actualisation, aucune nouvelle démo créée`, demoCalls.length === 0, `${demoCalls.length} appel(s) /api/auth/demo`);
    check(`${vp.name} : actualisation, même session`, !!cookieBefore && cookieBefore === (await sessionCookie()) && before.user && before.user === after.user && before.company === after.company);
    check(`${vp.name} : actualisation, même écran`, before.title === 'Catalogue & Recettes' && after.title === before.title, `${before.title} → ${after.title}`);
    check(`${vp.name} : actualisation, mêmes données`, after.produits === before.produits && after.texte === before.texte, `${before.produits} → ${after.produits} lignes`);
    check(`${vp.name} : actualisation, aucune erreur JavaScript`, jsErrors.length === 0, jsErrors.join(' | '));
    await ctx.close();
  }
  // Visiteur non connecté : la vitrine s'affiche normalement (aucun écran de chargement)
  {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true, locale: 'fr-FR' });
    const page = await ctx.newPage();
    if (BYPASS) await page.goto(`${BASE}/favicon.svg?x-vercel-protection-bypass=${encodeURIComponent(BYPASS)}&x-vercel-set-bypass-cookie=samesitenone`);
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    const st = await page.evaluate(() => ({ vitrine: getComputedStyle(document.getElementById('auth-view')).display !== 'none', loader: getComputedStyle(document.getElementById('boot-loader') || document.body).display === 'flex' }));
    check('visiteur non connecté : vitrine affichée tout de suite, sans écran de chargement', st.vitrine && !st.loader, JSON.stringify(st));
    await ctx.close();
  }

  // 8. Menu (≡ et « Plus ») : « Déconnexion » toujours visible et cliquable, quelle que soit la hauteur de l'écran,
  //    y compris quand la barre d'adresse apparaît ou disparaît (hauteur visible qui change, menu ouvert)
  {
    const SIZES = [[320, 480], [320, 568], [360, 640], [360, 740], [390, 664], [390, 844], [412, 600], [412, 915], [768, 600], [768, 1024]];
    const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale: 'fr-FR' });
    const page = await ctx.newPage();
    if (BYPASS) await page.goto(`${BASE}/favicon.svg?x-vercel-protection-bypass=${encodeURIComponent(BYPASS)}&x-vercel-set-bypass-cookie=samesitenone`);
    await page.goto(`${BASE}/`, { waitUntil: 'load' });
    await page.locator('#btn-demo-quickstart').click();
    await page.waitForSelector('#app-view:not(.hidden) #main-content', { timeout: 90000 });
    await page.waitForTimeout(1200);
    const logoutState = () => page.evaluate(() => {
      const b = document.getElementById('btn-logout');
      const r = b.getBoundingClientRect();
      const vh = window.visualViewport ? window.visualViewport.height : innerHeight;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      // Garde contre la cause : la hauteur du menu ne doit jamais venir de « vh » (hauteur sans barre d'adresse)
      const side = document.getElementById('app-sidebar');
      let lastHeight = '';
      const walk = (rules) => {
        for (const rule of rules) {
          if (rule.cssRules && rule.media) { if (matchMedia(rule.media.mediaText).matches) walk(rule.cssRules); continue; }
          if (rule.selectorText && rule.style?.height) {
            try { if (side.matches(rule.selectorText)) lastHeight = rule.style.height; } catch { /* sélecteur non pris en charge */ }
          }
        }
      };
      for (const sh of document.styleSheets) { try { walk(sh.cssRules); } catch { /* feuille externe */ } }
      return {
        visible: r.top >= -0.5 && r.bottom <= vh + 0.5 && r.left >= -0.5 && r.right <= innerWidth + 0.5 && r.height >= 40,
        cliquable: !!hit && (hit === b || b.contains(hit)),
        hauteurVh: /(^|[^ds])vh/.test(lastHeight),
        detail: `bouton ${Math.round(r.top)}–${Math.round(r.bottom)} / écran ${Math.round(vh)} ; hauteur CSS du menu « ${lastHeight} »`,
      };
    });
    for (const [w, h] of SIZES) {
      for (const opener of ['menu', 'plus']) {
        await page.setViewportSize({ width: w, height: h });
        await page.waitForTimeout(250);
        await page.evaluate(() => { document.getElementById('app-sidebar')?.classList.remove('open'); document.getElementById('sidebar-backdrop')?.classList.add('hidden'); });
        if (opener === 'menu') await page.locator('#btn-mobile-menu').click();
        else {
          const more = page.locator('.mobile-bottom-nav [data-mobile-more]');
          if (!(await more.count())) continue;
          await more.click();
        }
        await page.waitForTimeout(400);
        const a = await logoutState();
        // Barre d'adresse qui apparaît (zone visible plus basse de 56 px) puis disparaît, menu ouvert
        await page.setViewportSize({ width: w, height: h - 56 });
        await page.waitForTimeout(250);
        const b = await logoutState();
        await page.setViewportSize({ width: w, height: h });
        await page.waitForTimeout(250);
        const c = await logoutState();
        const ok = [a, b, c].every((x) => x.visible && x.cliquable && !x.hauteurVh);
        if (SHOTS && opener === 'menu' && ((w === 360 && h === 640) || (w === 320 && h === 480))) {
          await page.setViewportSize({ width: w, height: h - 56 });
          await page.waitForTimeout(250);
          await page.screenshot({ path: path.join(SHOTS, `menu-deconnexion-${w}x${h - 56}.png`) });
          await page.setViewportSize({ width: w, height: h });
        }
        check(`menu ${opener === 'menu' ? '≡' : '« Plus »'} ${w} × ${h} px : « Déconnexion » visible et cliquable (aussi avec la barre d'adresse)`, ok, ok ? a.detail : [a, b, c].map((x) => x.detail).join(' | '));
      }
    }
    // Clic réel : déconnexion, puis la vitrine revient (et reste après une actualisation)
    await page.setViewportSize({ width: 360, height: 640 });
    await page.evaluate(() => { document.getElementById('app-sidebar')?.classList.remove('open'); document.getElementById('sidebar-backdrop')?.classList.add('hidden'); });
    await page.locator('#btn-mobile-menu').click();
    await page.waitForTimeout(400);
    await page.locator('#btn-logout').click();
    await page.waitForSelector('#auth-view:not(.hidden)', { timeout: 30000 }).catch(() => {});
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1500);
    const out = await page.evaluate(() => ({ vitrine: !document.getElementById('auth-view').classList.contains('hidden') && getComputedStyle(document.getElementById('auth-view')).display !== 'none', app: !document.getElementById('app-view').classList.contains('hidden') }));
    check('« Déconnexion » cliqué : retour à la vitrine, qui reste affichée après actualisation', out.vitrine && !out.app, JSON.stringify(out));
    await ctx.close();
  }

  // 6. En-tête : toutes les largeurs de téléphone / tablette, chaque écran du menu (y compris « Plus »)
  const WIDTHS = [320, 360, 390, 412, 768];
  const headerPass = async (space, open) => {
    for (const w of WIDTHS) {
      const ctx = await browser.newContext({ viewport: { width: w, height: 800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale: 'fr-FR' });
      const page = await ctx.newPage();
      const jsErrors = [];
      page.on('pageerror', (e) => jsErrors.push(e.message));
      if (BYPASS) await page.goto(`${BASE}/favicon.svg?x-vercel-protection-bypass=${encodeURIComponent(BYPASS)}&x-vercel-set-bypass-cookie=samesitenone`);
      await open(page);
      const routes = await visibleRoutes(page);
      const bad = [];
      const titles = [];
      for (const r of routes) {
        await openRoute(page, r);
        const a = await auditHeader(page);
        titles.push(a.title);
        if (a.issues.length) bad.push(`${r} : ${a.issues.join(' ; ')}`);
        if (SHOTS && (r === 'dashboard' || r === 'inventory' || r === 'pos')) {
          // Capture sans le message passager éventuel (« Espace démo initialisé… ») posé un instant sur l'en-tête
          await page.evaluate(() => { window.scrollTo(0, 0); document.getElementById('toast-container')?.style.setProperty('visibility', 'hidden'); });
          await page.locator('.topbar').screenshot({ path: path.join(SHOTS, `entete-${space}-${w}-${r}.png`) });
          await page.evaluate(() => document.getElementById('toast-container')?.style.removeProperty('visibility'));
        }
      }
      check(`en-tête ${space} ${w} px : ${routes.length} écrans, nom visible, aucun texte coupé ni recouvert, boutons ≥ 40 px`, routes.length > 3 && bad.length === 0, bad.length ? bad.slice(0, 4).join(' | ') : titles.join(', '));
      check(`en-tête ${space} ${w} px : aucune erreur JavaScript`, jsErrors.length === 0, jsErrors.join(' | '));
      await ctx.close();
    }
  };
  await headerPass('demo', async (page) => {
    await page.goto(`${BASE}/`, { waitUntil: 'load' });
    await page.locator('#btn-demo-quickstart').click();
    await page.waitForSelector('#app-view:not(.hidden) #main-content', { timeout: 90000 });
    await page.waitForTimeout(1200);
  });

  // Espaces propriétaire / gérant / employé d'un établissement de test (local ou préprod uniquement)
  const isProd = /(^|\.)myrestogest\.com$/i.test(new URL(BASE).hostname);
  const wantSpaces = process.env.PARCOURS_ESPACES ? process.env.PARCOURS_ESPACES === '1' : /^(localhost|127\.0\.0\.1)$/.test(new URL(BASE).hostname);
  if (wantSpaces && !isProd) {
    const PASSWORD = 'ParcoursTest!2026-motdepasse';
    const api = (page, url, body, method = 'POST') => page.evaluate(async ([u, b, m]) => {
      const { getCsrfToken } = await import('/js/api.js');
      const csrf = getCsrfToken();
      const r = await fetch(u, { method: m, credentials: 'include', headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) }, body: b ? JSON.stringify(b) : undefined });
      let json = null;
      try { json = await r.json(); } catch { /* corps vide */ }
      return { status: r.status, body: json };
    }, [url, body, method]);
    const stamp = Date.now();
    const accounts = { proprietaire: `parcours.proprio.${stamp}@exemple.invalid` };
    {
      const ctx = await browser.newContext({ locale: 'fr-FR' });
      const page = await ctx.newPage();
      if (BYPASS) await page.goto(`${BASE}/favicon.svg?x-vercel-protection-bypass=${encodeURIComponent(BYPASS)}&x-vercel-set-bypass-cookie=samesitenone`);
      await page.goto(`${BASE}/`, { waitUntil: 'load' });
      const reg = await api(page, '/api/auth/register', {
        companyName: 'Restaurant Parcours En-tête', businessType: 'restaurant', currency: 'XOF', countryCode: 'SN',
        email: accounts.proprietaire, password: PASSWORD, fullName: 'Propriétaire Parcours', acceptTerms: true,
      });
      check('établissement de test créé', reg.status === 201, String(reg.status));
      const open = await api(page, '/api/cash/sessions/open', { openingAmount: 125000 });
      check('caisse ouverte (montant affiché au propriétaire, jamais à l’employé)', open.status === 201, String(open.status));
      for (const [space, preset] of [['gerant', 'manager'], ['employe', 'cashier']]) {
        const email = `parcours.${preset}.${stamp}@exemple.invalid`;
        const r = await api(page, '/api/staff', { fullName: `Compte ${space}`, email, password: PASSWORD, rolePreset: preset });
        check(`compte ${space} créé`, r.status === 201, String(r.status));
        accounts[space] = email;
      }
      await ctx.close();
    }
    for (const [space, email] of Object.entries(accounts)) {
      let pwd = PASSWORD;
      await headerPass(space, async (page) => {
        await page.goto(`${BASE}/`, { waitUntil: 'load' });
        const r = await api(page, '/api/auth/login', { email, password: pwd });
        if (r.status !== 200) throw new Error(`connexion ${space} : ${r.status}`);
        await page.goto(`${BASE}/`, { waitUntil: 'load' });
        await page.waitForSelector('#app-view:not(.hidden) #main-content', { timeout: 60000 });
        if (await page.evaluate(() => document.body.classList.contains('must-change-password'))) {
          await page.fill('#cp-current', pwd);
          await page.fill('#cp-new', `${PASSWORD}x`);
          await page.fill('#cp-confirm', `${PASSWORD}x`);
          await page.evaluate(() => document.querySelector('#change-password-form button[type="submit"]').click());
          await page.waitForFunction(() => !document.body.classList.contains('must-change-password'), null, { timeout: 30000 });
          pwd = `${PASSWORD}x`;
        }
        await page.waitForTimeout(1200);
        if (space === 'employe') {
          const pill = await page.evaluate(() => { const p = document.getElementById('cash-status-pill'); return p && !p.classList.contains('hidden') ? p.textContent.trim() : '(masquée)'; });
          check(`en-tête employé : pastille « Caisse » sans montant`, !/\d/.test(pill), pill);
        }
      });
    }
  } else {
    console.log(`(en-tête gérant / employé non contrôlé ici : ${isProd ? 'production, démo uniquement' : 'PARCOURS_ESPACES=1 pour l’activer'})`);
  }
} finally {
  await browser.close();
}

console.log(`\n${total - failures}/${total} contrôles OK`);
process.exit(failures ? 1 : 0);

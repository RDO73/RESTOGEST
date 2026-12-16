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
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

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
    await page.locator('#btn-express-checkout').scrollIntoViewIfNeeded();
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
} finally {
  await browser.close();
}

console.log(`\n${total - failures}/${total} contrôles OK`);
process.exit(failures ? 1 : 0);

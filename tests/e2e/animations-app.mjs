/**
 * Étape 3B : animations de l'application, de bout en bout (npm run test:animations).
 *
 * Vérifie, dans un vrai navigateur, les règles validées :
 *  - caisse : la ligne ajoutée glisse UNE fois, la vente part sans attente (requête envoyée dans la même tâche
 *    que le clic), ✓ + ticket imprimé seulement pour la vente qui vient d'être encaissée ;
 *  - tableau de bord : les chiffres montent puis retrouvent EXACTEMENT le texte affiché, la courbe se dessine ;
 *  - option « Réduire les animations » (Mon compte, sur l'appareil) et réglage système : aucune classe d'animation ;
 *  - lecture seule (abonnement échu simulé côté navigateur) : après toutes les animations, les commandes
 *    verrouillées le restent et un clic n'ajoute rien ;
 *  - montants masqués : caissier en comptage à l'aveugle et gérant sans coûts, aucun montant révélé après animation.
 *
 * À lancer UNIQUEMENT sur un serveur local (PGlite) ou la préprod : crée un espace démo et un établissement de test.
 * Variables : ANIM_URL (défaut http://localhost:4100), PW_CHANNEL (défaut chrome).
 */
import { chromium } from 'playwright-core';

const BASE = (process.env.ANIM_URL || 'http://localhost:4100').replace(/\/$/, '');
if (/myrestogest\.com/.test(BASE)) throw new Error('Test interdit sur la production.');
const PASSWORD = 'AnimTest!2026-motdepasse';
const results = [];
const check = (name, ok, details = '') => { results.push({ name, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${details ? ' — ' + details : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openDemo(ctx) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE + '/', { waitUntil: 'load' });
  await page.evaluate(() => document.getElementById('btn-demo-quickstart').click());
  await page.waitForSelector('#app-view:not(.hidden) #main-content', { timeout: 90000 });
  await sleep(800);
  return { page, errors };
}
const go = (page, route) => page.evaluate((r) => document.querySelector(`[data-route="${r}"]`)?.click(), route);

async function api(page, url, body, method = 'POST') {
  return page.evaluate(async ([u, b, m]) => {
    // Même en-tête anti-CSRF que l’application (jeton lu dans le cookie non HttpOnly prévu pour cela)
    const { getCsrfToken } = await import('/js/api.js');
    const csrf = getCsrfToken();
    const headers = { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) };
    const r = await fetch(u, { method: m, credentials: 'include', headers, body: b ? JSON.stringify(b) : undefined });
    let json = null;
    try { json = await r.json(); } catch { /* corps vide */ }
    return { status: r.status, body: json };
  }, [url, body, method]);
}

async function loginAs(ctx, email) {
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'load' });
  const r = await api(page, '/api/auth/login', { email, password: PASSWORD });
  if (r.status !== 200) throw new Error('connexion ' + email + ' : ' + r.status);
  await page.goto(BASE + '/', { waitUntil: 'load' });
  await page.waitForSelector('#app-view:not(.hidden) #main-content', { timeout: 60000 });
  // Premier accès d'un employé : changement de mot de passe éventuel
  if (await page.evaluate(() => document.body.classList.contains('must-change-password'))) {
    await page.fill('#cp-current', PASSWORD);
    await page.fill('#cp-new', PASSWORD + 'x');
    await page.fill('#cp-confirm', PASSWORD + 'x');
    await page.evaluate(() => document.querySelector('#change-password-form button[type="submit"]').click());
    await page.waitForFunction(() => !document.body.classList.contains('must-change-password'), null, { timeout: 30000 });
  }
  await sleep(600);
  return page;
}

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome', headless: true });
try {
  // ---------------- 1. Caisse, tableau de bord, option « Réduire les animations » ----------------
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: 'fr-FR' });
    const { page, errors } = await openDemo(ctx);
    await go(page, 'pos');
    await page.waitForSelector('[data-pos-add]');
    await page.evaluate(() => document.getElementById('btn-pos-clear-receipt')?.click());

    const first = await page.evaluate(() => {
      document.querySelectorAll('[data-pos-add]')[0].click();
      const items = document.querySelectorAll('.ticket-item');
      return { n: items.length, slide: items[items.length - 1]?.classList.contains('m-slide-in') };
    });
    check('caisse : la ligne ajoutée glisse dans le ticket (même tâche que le clic)', first.n >= 1 && first.slide, JSON.stringify(first));
    const again = await page.evaluate(() => {
      document.querySelectorAll('[data-pos-add]')[0].click();
      const items = Array.from(document.querySelectorAll('.ticket-item'));
      return { slides: items.filter((i) => i.classList.contains('m-slide-in')).length, pops: document.querySelectorAll('.qty-val.m-pop').length };
    });
    check('caisse : même produit = la quantité « saute », aucune ligne ne rejoue', again.slides === 0 && again.pops === 1, JSON.stringify(again));

    // La vente part immédiatement : temps entre le clic et l'envoi de la requête
    await page.evaluate(() => document.querySelectorAll('[data-pos-add]')[1].click());
    const sent = await page.evaluate(() => {
      const orig = window.fetch;
      window.__sentAt = null;
      window.fetch = function (u, o) { if (String(u).includes('/api/sales/express') && window.__sentAt === null) window.__sentAt = performance.now(); return orig.apply(this, arguments); };
      const t0 = performance.now();
      document.getElementById('btn-express-checkout').click();
      return { t0 };
    });
    await page.waitForSelector('.pos-express-receipt-banner', { timeout: 20000 });
    const sentAt = await page.evaluate(() => window.__sentAt);
    const delay = sentAt - sent.t0;
    check('caisse : « Encaisser » envoie la vente sans attendre une animation (< 50 ms)', sentAt !== null && delay < 50, `${delay?.toFixed?.(1)} ms`);
    const banner = await page.evaluate(() => { const b = document.querySelector('.pos-express-receipt-banner'); return { isNew: b.classList.contains('is-new'), paper: !!b.querySelector('.pos-receipt-paper') }; });
    check('caisse : ✓ puis ticket « imprimé » pour la vente encaissée', banner.isNew && banner.paper, JSON.stringify(banner));
    await page.evaluate(() => document.querySelectorAll('[data-pos-add]')[2].click());
    const replay = await page.evaluate(() => document.querySelector('.pos-express-receipt-banner')?.classList.contains('is-new') ?? false);
    check('caisse : le reçu ne rejoue pas au rendu suivant', replay === false);

    // Tableau de bord : texte final identique après la montée des chiffres
    const before = await page.evaluate(() => {
      document.querySelector('[data-route="dashboard"]').click();
      return { texts: Array.from(document.querySelectorAll('#main-content .kpi-value')).map((e) => e.textContent), draw: document.querySelectorAll('#main-content path.m-draw').length };
    });
    await sleep(700);
    const after = await page.evaluate(() => Array.from(document.querySelectorAll('#main-content .kpi-value')).map((e) => e.textContent));
    check('tableau de bord : chiffres montés puis texte final identique', before.texts.length > 0 && JSON.stringify(before.texts) === JSON.stringify(after), `${before.texts.length} valeurs`);
    check('tableau de bord : la courbe se dessine à l’arrivée', before.draw >= 1, String(before.draw));

    // Option « Réduire les animations » (Mon compte)
    await go(page, 'account');
    await page.waitForSelector('#pref-reduce-motion');
    const opt = await page.evaluate(() => { const c = document.getElementById('pref-reduce-motion'); return { checked: c.checked, disabled: c.disabled }; });
    check('Mon compte : option « Réduire les animations » présente et active', !opt.checked && !opt.disabled, JSON.stringify(opt));
    await page.click('#pref-reduce-motion');
    const reduced = await page.evaluate(() => ({ cls: document.documentElement.classList.contains('rg-reduce-motion'), stored: localStorage.getItem('rg-reduce-motion') }));
    check('option cochée : html.rg-reduce-motion + enregistrée sur l’appareil', reduced.cls && reduced.stored === '1', JSON.stringify(reduced));
    await go(page, 'pos');
    await page.waitForSelector('[data-pos-add]');
    const noAnim = await page.evaluate(() => { document.querySelectorAll('[data-pos-add]')[3].click(); return document.querySelectorAll('.m-slide-in, .m-pop, .is-new').length; });
    check('option cochée : aucune classe d’animation posée', noAnim === 0, String(noAnim));
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('#app-view:not(.hidden)', { timeout: 60000 });
    check('option conservée après rechargement', await page.evaluate(() => document.documentElement.classList.contains('rg-reduce-motion')));
    await page.evaluate(() => localStorage.removeItem('rg-reduce-motion'));
    check('caisse/tableau/option : aucune erreur JavaScript', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }

  // ---------------- 2. Réglage système « réduire les animations » ----------------
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce', locale: 'fr-FR' });
    const { page } = await openDemo(ctx);
    await go(page, 'account');
    await page.waitForSelector('#pref-reduce-motion');
    const opt = await page.evaluate(() => { const c = document.getElementById('pref-reduce-motion'); return { checked: c.checked, disabled: c.disabled }; });
    check('réglage système : option cochée et grisée (« réglé par votre appareil »)', opt.checked && opt.disabled, JSON.stringify(opt));
    await go(page, 'pos');
    await page.waitForSelector('[data-pos-add]');
    const n = await page.evaluate(() => { document.querySelectorAll('[data-pos-add]')[0].click(); return document.querySelectorAll('.m-slide-in, .m-pop').length; });
    check('réglage système : aucune classe d’animation', n === 0, String(n));
    await ctx.close();
  }

  // ---------------- 3. Lecture seule + montants masqués (établissement de test) ----------------
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: 'fr-FR' });
    const page = await ctx.newPage();
    await page.goto(BASE + '/', { waitUntil: 'load' });
    const stamp = Date.now();
    const ownerEmail = `anim.proprio.${stamp}@exemple.invalid`;
    const reg = await api(page, '/api/auth/register', {
      companyName: 'Restaurant Animations', businessType: 'restaurant', currency: 'XOF', countryCode: 'SN',
      email: ownerEmail, password: PASSWORD, fullName: 'Propriétaire Animations', acceptTerms: true,
    });
    if (reg.status !== 201) throw new Error('inscription : ' + reg.status + ' ' + JSON.stringify(reg.body));
    const prod = await api(page, '/api/catalog/products', { name: 'Yassa poulet', productType: 'finished_good', unit: 'portion', sellingPrice: 1500, costPrice: 700, inventoryTracking: 'none' });
    check('préparation : produit créé', prod.status === 201, String(prod.status));
    const open = await api(page, '/api/cash/sessions/open', { openingAmount: 5000 });
    check('préparation : caisse ouverte', open.status === 201, String(open.status));
    const sale = await api(page, '/api/sales/express', { items: [{ productId: prod.body?.data?.id, quantity: 2 }], paymentMethod: 'cash', amount: 3000, tenderedAmount: 3000 });
    check('préparation : vente en espèces', sale.status === 201, String(sale.status));
    const staff = {};
    for (const preset of ['cashier', 'manager']) {
      const email = `anim.${preset}.${stamp}@exemple.invalid`;
      const r = await api(page, '/api/staff', { fullName: `Employé ${preset}`, email, password: PASSWORD, rolePreset: preset });
      check(`préparation : compte ${preset} créé`, r.status === 201, String(r.status));
      staff[preset] = email;
    }

    // 3a. Lecture seule simulée côté navigateur (le serveur reste l'autorité) : abonnement échu
    await page.route('**/api/subscriptions/current', async (route) => {
      const res = await route.fetch();
      const json = await res.json();
      if (json?.data?.subscription) json.data.subscription.isReadOnly = true;
      await route.fulfill({ response: res, json });
    });
    await page.route('**/api/auth/me', async (route) => {
      const res = await route.fetch();
      const json = await res.json();
      if (json?.data) json.data.subscriptionStatus = { ...(json.data.subscriptionStatus || {}), isReadOnly: true, status: 'expired' };
      await route.fulfill({ response: res, json });
    });
    await page.goto(BASE + '/', { waitUntil: 'load' });
    await page.waitForSelector('#app-view:not(.hidden) #main-content', { timeout: 60000 });
    await go(page, 'pos');
    await page.waitForSelector('[data-pos-add]');
    await sleep(1200); // toutes les animations terminées
    const locked = await page.evaluate(() => {
      const tiles = Array.from(document.querySelectorAll('[data-pos-add]'));
      return { tiles: tiles.length, locked: tiles.filter((t) => t.classList.contains('ro-locked') && t.getAttribute('aria-disabled') === 'true').length };
    });
    check('lecture seule : après les animations, les produits de la caisse restent verrouillés', locked.tiles > 0 && locked.locked === locked.tiles, JSON.stringify(locked));
    await page.evaluate(() => document.querySelector('[data-pos-add]').click()); // clic réel du document (capté par le verrou)
    await sleep(300);
    const afterClick = await page.evaluate(() => ({ lines: document.querySelectorAll('.ticket-item').length, modal: !document.getElementById('modal-backdrop').classList.contains('hidden') }));
    check('lecture seule : un clic n’ajoute rien et explique quoi faire', afterClick.lines === 0 && afterClick.modal, JSON.stringify(afterClick));
    await page.evaluate(() => document.getElementById('btn-readonly-modal-close')?.click());
    await go(page, 'catalog');
    await sleep(1200);
    const cat = await page.evaluate(() => {
      const w = Array.from(document.querySelectorAll('#main-content [data-edit-product], #main-content [data-delete-product], #btn-catalog-starter-packs, #btn-catalog-csv-import'));
      return { n: w.length, locked: w.filter((b) => b.classList.contains('ro-locked')).length };
    });
    check('lecture seule : boutons d’écriture du catalogue toujours verrouillés après le fondu d’écran', cat.n === cat.locked, JSON.stringify(cat));
    await ctx.close();

    // 3b. Caissier : comptage à l'aveugle, aucun montant de caisse révélé après animation
    const cctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'fr-FR' });
    const cpage = await loginAs(cctx, staff.cashier);
    await go(cpage, 'cash');
    await sleep(1200);
    const blind = await cpage.evaluate(() => {
      const kpis = Array.from(document.querySelectorAll('#main-content .kpi-card')).map((k) => ({ label: k.querySelector('.kpi-label')?.textContent?.trim(), value: k.querySelector('.kpi-value')?.textContent?.trim() }));
      return { kpis, counting: document.querySelectorAll('#main-content [data-count]').length, z: document.getElementById('main-content').innerText.includes('3 000') };
    });
    const masked = blind.kpis.filter((k) => /Encaiss|Ventes|Chiffre/i.test(k.label || ''));
    check('caissier : montants de caisse masqués après animation (aucun « 3 000 » affiché)', masked.length > 0 && masked.every((k) => !/\d/.test(k.value || '')) && !blind.z, JSON.stringify(masked));
    await cctx.close();

    // 3c. Gérant : aucun coût ni PMP après animation
    const mctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: 'fr-FR' });
    const mpage = await loginAs(mctx, staff.manager);
    await go(mpage, 'inventory');
    await sleep(1200);
    const costs = await mpage.evaluate(() => ({ pmp: /PMP|Valorisation/.test(document.querySelector('#main-content thead')?.textContent || ''), cost700: document.getElementById('main-content').innerText.includes('700') }));
    check('gérant : aucun PMP / coût affiché après animation', !costs.pmp && !costs.cost700, JSON.stringify(costs));
    await mctx.close();
  }
} finally {
  await browser.close();
}
const fails = results.filter((r) => !r.ok);
console.log(`\n${results.length - fails.length}/${results.length} contrôles OK`);
process.exit(fails.length ? 1 : 0);

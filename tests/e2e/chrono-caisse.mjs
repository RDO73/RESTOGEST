/**
 * Chronométrage de la caisse (POS) : même vente répétée, avant/après un changement d'interface.
 *   node tests/e2e/chrono-caisse.mjs [étiquette]
 *
 * Démo locale (bouton « Tester la démo gratuite »), puis N ventes identiques : 3 produits ajoutés au ticket,
 * « Encaisser » (paiement express), attente de la bannière « Encaissement validé ».
 * Mesures par vente : délai clic → ligne visible dans le ticket (médiane des 3 ajouts) et délai total
 * du premier clic à la bannière. Deux profils : ordinateur, et téléphone 360 px avec processeur ralenti ×4
 * (approximation d'un Android d'entrée de gamme).
 *
 * Variables : CHRONO_URL (défaut http://localhost:4100), CHRONO_RUNS (défaut 10), CHRONO_OUT (fichier JSON).
 * À lancer UNIQUEMENT sur un serveur local (PGlite) ou la préprod : il crée un espace démo et des ventes.
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const BASE = (process.env.CHRONO_URL || 'http://localhost:4100').replace(/\/$/, '');
if (/myrestogest\.com/.test(BASE)) throw new Error('Chronométrage interdit sur la production.');
const RUNS = Number(process.env.CHRONO_RUNS || 10);
const label = process.argv[2] || 'mesure';
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const PROFILES = [
  { name: 'ordinateur', ctx: { viewport: { width: 1366, height: 900 } }, cpu: 1 },
  { name: 'telephone-360-cpu-x4', ctx: { viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, cpu: 4 },
];

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome', headless: true });
const out = { label, base: BASE, runs: RUNS, date: new Date().toISOString(), profiles: {} };
try {
  for (const prof of PROFILES) {
    const ctx = await browser.newContext({ ...prof.ctx, locale: 'fr-FR' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(BASE + '/', { waitUntil: 'load' });
    await page.evaluate(() => document.getElementById('btn-demo-quickstart').click());
    await page.waitForSelector('#main-content', { state: 'visible', timeout: 90000 });
    await page.waitForTimeout(1500);
    await page.evaluate(() => document.querySelector('[data-route="pos"]')?.click());
    await page.waitForSelector('[data-pos-add]', { timeout: 30000 });
    if (prof.cpu > 1) {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: prof.cpu });
    }
    const totals = [];
    const adds = [];
    for (let run = 0; run <= RUNS; run++) { // le passage 0 sert d'échauffement (non compté)
      await page.evaluate(() => document.getElementById('btn-pos-clear-receipt')?.click());
      await page.waitForTimeout(300);
      const r = await page.evaluate(async () => {
        const wait = (pred, max = 20000) => new Promise((resolve, reject) => {
          const t0 = performance.now();
          const tick = () => { if (pred()) return resolve(performance.now()); if (performance.now() - t0 > max) return reject(new Error('délai dépassé')); requestAnimationFrame(tick); };
          tick();
        });
        const lines = () => document.querySelectorAll('.ticket-item').length;
        const start = performance.now();
        const addTimes = [];
        for (let i = 0; i < 3; i++) {
          const before = lines();
          const t = performance.now();
          document.querySelectorAll('[data-pos-add]')[i].click();
          const seen = await wait(() => lines() > before);
          addTimes.push(seen - t);
        }
        document.getElementById('btn-express-checkout').click();
        const end = await wait(() => { const b = document.querySelector('.pos-express-receipt-banner'); return b && b.offsetParent !== null; });
        return { total: end - start, adds: addTimes };
      });
      if (run > 0) { totals.push(r.total); adds.push(...r.adds); }
    }
    out.profiles[prof.name] = {
      venteTotaleMedianeMs: Math.round(median(totals)),
      venteTotaleMinMs: Math.round(Math.min(...totals)),
      venteTotaleMaxMs: Math.round(Math.max(...totals)),
      ajoutTicketMedianMs: Math.round(median(adds)),
      erreursJs: errors,
    };
    console.log(prof.name, JSON.stringify(out.profiles[prof.name]));
    await ctx.close();
  }
} finally {
  await browser.close();
}
if (process.env.CHRONO_OUT) fs.writeFileSync(process.env.CHRONO_OUT, JSON.stringify(out, null, 1));

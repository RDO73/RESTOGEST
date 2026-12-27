/**
 * Super-Admin lot 2 — parcours du poste de pilotage dans un vrai navigateur (ordinateur et téléphone 360 px).
 *
 * Mode local (par défaut) : démarre l'application compilée (dist/) EN PROCESSUS sur une base PGlite jetable,
 * crée des clients et des paiements fictifs ainsi qu'un administrateur de test, puis pilote Chrome.
 *   npm run build && npm run test:admin
 * Le script se place dans un dossier temporaire avant de charger l'application : le fichier .env du dépôt
 * n'est jamais lu (aucune base réelle n'est touchée).
 *
 * Mode distant (préprod uniquement) : ADMIN_E2E_URL=https://… ADMIN_E2E_EMAIL=… ADMIN_E2E_PASSWORD_FILE=…
 * ADMIN_E2E_TOTP_FILE=… [VERCEL_AUTOMATION_BYPASS_SECRET=…]. Les données doivent exister (créées par l'application).
 *
 * Captures : test-results/admin-pilotage/<mode>/ (ADMIN_E2E_CAPTURES pour un autre dossier).
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const remoteUrl = process.env.ADMIN_E2E_URL || '';
const mode = remoteUrl ? 'distant' : 'local';
const outDir = path.resolve(repo, process.env.ADMIN_E2E_CAPTURES || `test-results/admin-pilotage/${mode}`);
fs.mkdirSync(outDir, { recursive: true });

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Serveur local (PGlite jetable) et données fictives
// ---------------------------------------------------------------------------------------------
let server = null;
let adminPool = null;
let adminUrl = remoteUrl;
let admin = null;
let totp = null;
const DAY = 86_400_000;
const QA_MARK = process.env.ADMIN_E2E_QA_MARK || 'QA lot 2';
const seeded = {};

async function startLocal() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-admin-e2e-'));
  process.chdir(tmp); // aucun .env ici : dotenv ne charge rien
  Object.assign(process.env, {
    DATABASE_TYPE: 'embedded',
    DATABASE_URL: '',
    DATABASE_URL_UNPOOLED: '',
    DATABASE_ADMIN_URL: '',
    POSTGRES_URL: '',
    POSTGRES_URL_NON_POOLING: '',
    PGLITE_DATA_DIR: path.join(tmp, 'pglite'),
    NODE_ENV: 'test',
    JWT_SECRET: 'cle-de-test-uniquement-e2e-admin-0123456789abcdef',
    ADMIN_TOTP_ENCRYPTION_KEY: 'dGVzdC1rZXktb25seS1mb3Itdml0ZXN0LTMyYnl0ZXM=',
    RESEND_API_KEY: '',
  });
  const dist = (p) => pathToFileURL(path.join(repo, 'dist', p)).href;
  const [{ app }, pool, { applyMigrations }, passwords, crypto, totpMod] = await Promise.all([
    import(dist('app.js')),
    import(dist('db/pool.js')),
    import(dist('db/migrate.js')),
    import(dist('admin/passwords.js')),
    import(dist('admin/crypto.js')),
    import(dist('admin/totp.js')),
  ]);
  adminPool = pool.adminPool;
  totp = totpMod;
  await applyMigrations(adminPool);
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  const port = server.address().port;
  adminUrl = `http://admin.localhost:${port}`;
  const mainUrl = `http://127.0.0.1:${port}`;

  // Administrateur de test (propriétaire), double authentification déjà enrôlée
  const password = 'Mot-de-passe-Admin-E2E-2026!';
  const ins = await adminPool.query(
    `INSERT INTO public.admin_users (email, full_name, password_hash, role, created_via) VALUES ($1, 'Admin E2E', $2, 'owner', 'cli') RETURNING id`,
    ['admin.e2e@exemple.invalid', await passwords.hashAdminPassword(password)]
  );
  const secret = totp.generateTotpSecret();
  await adminPool.query(
    `INSERT INTO public.admin_mfa_factors (admin_user_id, type, label, secret_ciphertext, confirmed_at) VALUES ($1, 'totp', 'Téléphone de test', $2, NOW())`,
    [ins.rows[0].id, crypto.encryptTotpSecret(secret, ins.rows[0].id)]
  );
  admin = { id: ins.rows[0].id, email: 'admin.e2e@exemple.invalid', password, secret };

  // Clients fictifs (inscription réelle par l'application), puis états d'abonnement
  let n = 0;
  async function client(name, { country = 'SN', phone = null, status = 'trial', endDays = 10, plan = null } = {}) {
    n += 1;
    const res = await fetch(`${mainUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: name,
        businessType: 'restaurant',
        email: `client${n}.${Date.now()}@exemple.invalid`,
        password: 'MotDePasse!2026',
        fullName: `Propriétaire ${name.split(' ')[0]} ${['Diop', 'Camara', 'Ndiaye', 'Bah', 'Fall', 'Sow', 'Diallo'][n % 7]}`,
        currency: country === 'GN' ? 'GNF' : 'XOF',
        countryCode: country,
        acceptTerms: true,
      }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(`inscription ${name} : ${res.status} ${JSON.stringify(body)}`);
    const id = body.data.companyId || body.data.user?.companyId;
    if (phone) await adminPool.query(`UPDATE public.companies SET whatsapp_phone = $2 WHERE id = $1`, [id, phone]);
    const end = new Date(Date.now() + endDays * DAY).toISOString();
    await adminPool.query(
      `UPDATE public.company_subscriptions SET status = $2, trial_ends_at = $3, current_period_end = $3, ends_at = $3, plan_code = COALESCE($4, plan_code) WHERE company_id = $1`,
      [id, status, end, plan]
    );
    return id;
  }
  seeded.awa = await client('Chez Awa', { phone: '+221 77 123 45 12', status: 'trial', endDays: 2.5 });
  seeded.teranga = await client('Café Térànga', { phone: '+221 77 640 00 40', status: 'trial', endDays: 1.2 });
  seeded.baobab = await client('Le Baobab de Kaloum', { country: 'GN', phone: '+224 621 00 00 18', status: 'active', endDays: 24, plan: 'ESSENTIEL' });
  seeded.ndar = await client('Pâtisserie Ndar', { phone: '+221 76 300 00 03', status: 'trial', endDays: 6.2 });
  seeded.dibi = await client('Dibiterie du Plateau', { phone: '+221 78 555 10 10', status: 'active', endDays: 40 });
  seeded.thiof = await client('Restaurant Le Thiof Grillé et Fruits de Mer de la Corniche Ouest', { phone: '+221 70 111 22 33', status: 'active', endDays: -3 });
  seeded.suspendu = await client('Maquis Suspendu', { status: 'active', endDays: 12 });
  await adminPool.query(`UPDATE public.companies SET is_active = FALSE WHERE id = $1`, [seeded.suspendu]);

  let t = 0;
  async function tx(companyId, { status, amount, currency = 'XOF', method = 'wave', ref, hoursAgo = 1, payer = null, payerPhone = null, plan = 'PRO', confirmed = false }) {
    t += 1;
    const created = new Date(Date.now() - hoursAgo * 3600_000).toISOString();
    await adminPool.query(
      `INSERT INTO public.saas_subscription_transactions
        (transaction_ref, company_id, plan_code, billing_period, currency, subscription_price_snapshot, gross_amount, payment_method,
         manual_reference, payer_name, payer_phone, status, created_at, confirmed_at)
       VALUES ($1, $2, $3, 'monthly', $4, $5, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [`RG-TX-${String(8100 + t)}`, companyId, plan, currency, amount, method, ref, payer, payerPhone, status, created, confirmed ? created : null]
    );
  }
  await tx(seeded.awa, { status: 'pending', amount: 15000, ref: '7HG2K9', hoursAgo: 2, payer: 'A. Diop', payerPhone: '+221 77 123 45 12' });
  await tx(seeded.baobab, { status: 'pending', amount: 250000, currency: 'GNF', method: 'orange_money', ref: 'OM-55120', hoursAgo: 5, payer: 'M. Camara', plan: 'ESSENTIEL' });
  await tx(seeded.ndar, { status: 'pending', amount: 15000, ref: 'WV-90311', hoursAgo: 26, payer: 'F. Ndiaye' });
  await tx(seeded.dibi, { status: 'confirmed', amount: 15000, ref: 'WV-11', hoursAgo: 30, confirmed: true });
  await tx(seeded.baobab, { status: 'confirmed', amount: 250000, currency: 'GNF', method: 'orange_money', ref: 'OM-1', hoursAgo: 50, confirmed: true, plan: 'ESSENTIEL' });
  console.log(`Serveur local : ${adminUrl} (base PGlite jetable)`);
}

function remoteAdmin() {
  const read = (v) => (process.env[v] ? fs.readFileSync(process.env[v], 'utf8').trim() : '');
  // Le fichier du secret peut ne pas exister encore : le compte de test est alors enrôlé à la première connexion
  // et le secret y est écrit (jamais affiché).
  const totpFile = process.env.ADMIN_E2E_TOTP_FILE;
  admin = { email: process.env.ADMIN_E2E_EMAIL, password: read('ADMIN_E2E_PASSWORD_FILE'), secretFile: totpFile, secret: null };
  if (!admin.email || !admin.password || !totpFile) throw new Error('ADMIN_E2E_EMAIL, ADMIN_E2E_PASSWORD_FILE et ADMIN_E2E_TOTP_FILE sont requis en mode distant.');
  if (fs.existsSync(totpFile)) admin.secretText = fs.readFileSync(totpFile, 'utf8').trim();
}

// Codes : un code ne sert qu'une fois par pas de 30 s (anti-rejeu). En local on remet l'anti-rejeu à zéro ;
// à distance on attend le pas suivant.
let lastStep = 0;
async function code() {
  if (!totp) totp = await import(pathToFileURL(path.join(repo, 'dist/admin/totp.js')).href);
  if (adminPool) {
    await adminPool.query(`UPDATE public.admin_mfa_factors SET last_used_step = 0 WHERE admin_user_id = $1`, [admin.id]);
    return totp.totpAt(admin.secret, totp.currentStep());
  }
  if (!admin.secret && admin.secretText) admin.secret = totp.base32Decode(admin.secretText.replace(/\s+/g, ''));
  while (totp.currentStep() <= lastStep) await new Promise((r) => setTimeout(r, 1000));
  lastStep = totp.currentStep();
  return totp.totpAt(admin.secret, lastStep);
}

// ---------------------------------------------------------------------------------------------
// Contrôles visuels
// ---------------------------------------------------------------------------------------------
async function layoutAudit(page, label, { mobile }) {
  // Attendre la fin des animations d'ouverture (une fenêtre qui grandit fausserait les mesures)
  await page.evaluate(() => Promise.race([Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))), new Promise((r) => setTimeout(r, 1500))]));
  const r = await page.evaluate((isMobile) => {
    const vw = window.innerWidth;
    const overflowX = document.documentElement.scrollWidth > vw + 1;
    const cut = [];
    const small = [];
    const offscreen = [];
    for (const el of document.querySelectorAll('#admin-app-view *, #sa-modal-backdrop *, #sa-confirm-backdrop *, #pa-more-backdrop *')) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (el.closest('.sr-only')) continue; // libellé réservé aux lecteurs d'écran, masqué exprès
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const text = (el.textContent || '').trim();
      const hasOwnText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim());
      if (hasOwnText && (cs.textOverflow === 'ellipsis' || cs.overflowX === 'hidden' || cs.overflow === 'hidden') && el.scrollWidth > el.clientWidth + 1) {
        cut.push(text.slice(0, 40));
      }
      if (hasOwnText && rect.right > vw + 1) offscreen.push(text.slice(0, 40));
      if (isMobile && (el.tagName === 'BUTTON' || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && el.type !== 'hidden')) && !el.classList.contains('pa-link')) {
        if (rect.height < 43.5 && !el.closest('.pa-kpi-line')) small.push(`${el.tagName} « ${text.slice(0, 24) || el.id || el.className} » ${Math.round(rect.height)} px`);
      }
    }
    return { overflowX, cut, small, offscreen };
  }, mobile);
  check(`${label} : aucun défilement horizontal`, !r.overflowX);
  check(`${label} : aucun texte coupé`, r.cut.length === 0, r.cut.join(' | '));
  check(`${label} : aucun texte hors de l’écran`, r.offscreen.length === 0, r.offscreen.join(' | '));
  if (mobile) check(`${label} : boutons et champs d’au moins 44 px`, r.small.length === 0, r.small.slice(0, 6).join(' | '));
}

async function shot(page, name) {
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(outDir, `${name}.png`), fullPage: true });
}

async function login(page) {
  await page.goto(`${adminUrl}/`, { waitUntil: 'networkidle' });
  await page.fill('#sa-email', admin.email);
  await page.fill('#sa-password', admin.password);
  await page.click('#admin-login-form button[type="submit"]');
  await page.waitForSelector('#admin-mfa-view:not(.hidden), #admin-enroll-view:not(.hidden)');
  if (await page.locator('#admin-enroll-view:not(.hidden)').count()) {
    // Premier enrôlement du compte de test : le secret est lu sur la page et rangé dans le fichier prévu
    await page.click('#sa-enroll-label-form button[type="submit"]');
    await page.waitForSelector('#sa-secret-text');
    admin.secretText = (await page.textContent('#sa-secret-text')).trim();
    fs.writeFileSync(admin.secretFile, admin.secretText, { mode: 0o600 });
    await page.fill('#sa-factor-code', await code());
    await page.click('#sa-factor-confirm-form button[type="submit"]');
    await page.waitForSelector('#sa-recovery-ack');
    await page.check('#sa-recovery-ack');
    await page.click('#sa-recovery-continue');
    await page.waitForSelector('#admin-app-view:not(.hidden)');
    await pageLoaded(page);
    return;
  }
  await page.fill('#sa-mfa-code', await code());
  await page.click('#admin-mfa-form button[type="submit"]');
  await page.waitForSelector('#admin-app-view:not(.hidden)');
  await pageLoaded(page);
}

/** La page est chargée quand l'indicateur « Chargement… » a disparu (la préprod répond plus lentement). */
async function pageLoaded(page) {
  await page.waitForFunction(() => {
    const root = document.getElementById('admin-main-content');
    return root && root.children.length > 0 && !root.querySelector('[role="status"]');
  }, null, { timeout: 60000 });
  await page.waitForLoadState('networkidle');
}

async function answerCode(page) {
  await page.waitForSelector('#sa-confirm-backdrop:not(.hidden)');
  await page.fill('#sa-confirm-code', await code());
  await page.click('#sa-confirm-form button[type="submit"]');
}

// ---------------------------------------------------------------------------------------------
// Parcours
// ---------------------------------------------------------------------------------------------
async function desktopRun(browser) {
  console.log('\nOrdinateur (1366 × 900)');
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: 'fr-FR', extraHTTPHeaders: bypassHeaders() });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));

  await login(page);
  check('premier écran : le tableau de bord', (await page.textContent('#pa-page-title')) === 'Accueil');
  const pendingCards = await page.locator('#admin-main-content [data-pa-tx]').count();
  check('file « Paiements à valider » en haut de l’accueil', pendingCards >= 1, `${pendingCards} carte(s)`);
  check('compteur « À valider » dans l’en-tête', /\d/.test(await page.textContent('.pa-tabs [data-pa-pending-count]')));
  if (mode === 'local') {
    check('compteur « Clients en attente de paiement » (distinct de la file des paiements)', (await page.locator('[data-pa-filter="pending_payment"]').textContent()).includes('Clients en attente de paiement') && !(await page.textContent('#admin-main-content')).includes('Paiement en attente'));
    check('revenus séparés FCFA et GNF, jamais additionnés', (await page.locator('text=🇸🇳 Sénégal · FCFA').count()) === 1 && (await page.locator('text=Sénégal · XOF').count()) === 0 && (await page.locator('text=🇬🇳 Guinée · GNF').count()) === 1);
    const firstTrial = (await page.locator('[data-pa-open-client]').filter({ hasText: 'J-' }).first().textContent()) || '';
    check('essais qui expirent : le plus proche en premier', /J-2 · Café Térànga/.test(firstTrial), firstTrial.trim());
  }
  await layoutAudit(page, 'accueil (ordinateur)', { mobile: false });
  await shot(page, 'ordinateur-1-tableau-de-bord');

  // Paiements à valider : refus (motif obligatoire, choix rapide) puis validation, chacun avec code
  await page.click('.pa-tabs [data-pa-nav="pending"]');
  await page.waitForSelector('#admin-main-content [data-pa-tx], #admin-main-content .pa-empty');
  await layoutAudit(page, 'paiements à valider (ordinateur)', { mobile: false });
  await shot(page, 'ordinateur-2-paiements-a-valider');
  // À distance, on n'agit que sur les paiements de QA (jamais sur une autre donnée de la préprod)
  const mine = () => (mode === 'local' ? page.locator('[data-pa-tx]') : page.locator('[data-pa-tx]').filter({ hasText: QA_MARK }));
  const before = await page.locator('[data-pa-tx]').count();
  if ((await mine().count()) >= 2) {
    await mine().last().locator('[data-pa-reject]').click();
    await page.waitForSelector('#sa-modal-backdrop:not(.hidden) [data-pa-review="reject"]');
    check('refus : fenêtre de comparaison « Déclaré par le client » / « Ce que vous attendez »', (await page.locator('.pa-rv-col').count()) === 2 && /Déclaré par le client/.test(await page.textContent('#sa-modal-body')) && /Ce que vous attendez/.test(await page.textContent('#sa-modal-body')));
    check('refus : liste fermée de 5 motifs', (await page.locator('input[name="pa-reject-code"]').count()) === 5);
    await page.click('#pa-reject-go');
    check('refus sans motif : bloqué avant le code', await page.locator('#sa-confirm-backdrop.hidden').count() === 1);
    await page.check('input[name="pa-reject-code"][value="reference_not_found"]');
    await shot(page, 'ordinateur-3-refus-motif');
    await page.click('#pa-reject-go');
    await page.waitForSelector('#sa-confirm-backdrop:not(.hidden)');
    check('fenêtre de code : résumé du refus', /Référence introuvable/.test(await page.textContent('#sa-confirm-summary')));
    await answerCode(page);
    await page.waitForFunction((n) => document.querySelectorAll('[data-pa-tx]').length === n - 1, before);
    check('refus : la carte disparaît', true);

    await mine().first().locator('[data-pa-confirm]').click();
    await page.waitForSelector('#sa-modal-backdrop:not(.hidden) [data-pa-review="validate"]');
    check('validation : « Valider » bloqué tant que la réception n’est pas cochée', await page.locator('#pa-validate-go').isDisabled());
    await page.check('#pa-rv-checked');
    await page.click('#pa-validate-go');
    await page.waitForSelector('#sa-confirm-backdrop:not(.hidden)');
    const summary = await page.textContent('#sa-confirm-summary');
    check('validation : résumé (client, montant, référence) avant le code', /FCFA|GNF/.test(summary) && (await page.textContent('#sa-confirm-title')) === 'Valider ce paiement ?', summary.trim());
    check('champ du code : clavier numérique', (await page.getAttribute('#sa-confirm-code', 'inputmode')) === 'numeric');
    await shot(page, 'ordinateur-4-validation-code');
    await page.fill('#sa-confirm-code', '000000');
    await page.click('#sa-confirm-form button[type="submit"]');
    await page.waitForFunction(() => (document.getElementById('sa-confirm-error')?.textContent || '').length > 0);
    check('mauvais code : la fenêtre reste ouverte avec un message', await page.locator('#sa-confirm-backdrop:not(.hidden)').count() === 1);
    await answerCode(page);
    await page.waitForFunction((n) => document.querySelectorAll('[data-pa-tx]').length === n - 2, before);
    check('validation : la carte disparaît', true);
  }

  // Recherche
  await page.click('.pa-tabs [data-pa-nav="clients"]');
  await page.waitForSelector('#pa-results .pa-section-title');
  await layoutAudit(page, 'clients (ordinateur)', { mobile: false });
  await shot(page, 'ordinateur-5-clients');
  if (mode === 'local') {
    for (const [q, expected] of [['teranga', 'Café Térànga'], ['77 640 00 40', 'Café Térànga'], ['+224621000018', 'Le Baobab de Kaloum'], ['Guinée', 'Le Baobab de Kaloum']]) {
      await page.fill('#pa-q', q);
      await page.waitForFunction((exp) => {
        const items = document.querySelectorAll('#pa-results [data-pa-open-client]');
        return items.length === 1 && items[0].textContent.includes(exp);
      }, expected, { timeout: 5000 }).then(() => check(`recherche « ${q} » → ${expected}`, true), () => check(`recherche « ${q} » → ${expected}`, false));
    }
    await page.fill('#pa-q', '');
    check('filtre « Clients en attente de paiement »', (await page.locator('#pa-status option[value="pending_payment"]').textContent()) === 'Clients en attente de paiement');
    await page.selectOption('#pa-status', 'suspended');
    await page.waitForFunction(() => {
      const items = document.querySelectorAll('#pa-results [data-pa-open-client]');
      return items.length === 1 && items[0].textContent.includes('Maquis Suspendu');
    }, null, { timeout: 5000 }).then(() => check('filtre « Suspendu »', true), () => check('filtre « Suspendu »', false));
    await page.selectOption('#pa-status', '');
    await page.fill('#pa-q', 'awa');
    await page.waitForFunction(() => {
      const items = document.querySelectorAll('#pa-results [data-pa-open-client]');
      return items.length === 1 && items[0].textContent.includes('Chez Awa');
    });
    await shot(page, 'ordinateur-6-recherche');
  } else {
    await page.fill('#pa-q', QA_MARK);
    await page.waitForFunction((m) => {
      const items = document.querySelectorAll('#pa-results [data-pa-open-client]');
      return items.length > 0 && Array.from(items).every((i) => i.textContent.includes(m));
    }, QA_MARK, { timeout: 15000 }).then(() => check(`recherche « ${QA_MARK} » : seulement les clients de QA`, true), () => check(`recherche « ${QA_MARK} »`, false));
    await shot(page, 'ordinateur-6-recherche');
  }

  // Fiche client
  await page.locator('#pa-results [data-pa-open-client]').first().click();
  await page.waitForSelector('[data-pa-back]');
  await page.waitForLoadState('networkidle');
  const sheetText = await page.textContent('#admin-main-content');
  check('fiche : quotas, équipe, paiements, notes, actions de l’administration', ['Quotas utilisés', 'Équipe', 'Paiements', 'Notes internes', 'Actions de l’administration'].every((t) => sheetText.includes(t)));
  check('fiche : aucune donnée interne du restaurant', !/vente|caisse|stock|ticket/i.test(sheetText));
  await layoutAudit(page, 'fiche client (ordinateur)', { mobile: false });
  await shot(page, 'ordinateur-7-fiche-client');

  if (mode === 'local') {
    // Prolonger l'essai : jours + motif, puis code ; journal visible dans la fiche
    await page.click('[data-pa-act="extend-trial"]');
    await page.waitForSelector('#sa-modal-backdrop:not(.hidden)');
    check('« Offrir des jours » absent pour un essai (deux boutons distincts)', (await page.locator('[data-pa-act="offer-days"]').count()) === 0);
    await page.click('[data-pa-days="14"]');
    await page.fill('#pa-act-reason', 'Relance commerciale après appel');
    await page.click('#pa-act-go');
    await answerCode(page);
    await page.waitForFunction(() => document.querySelector('#admin-main-content')?.textContent.includes('Essai prolongé'));
    check('prolonger l’essai : action inscrite dans la fiche avec son motif', (await page.textContent('#admin-main-content')).includes('Relance commerciale après appel'));

    // Note : ajout sans code, puis masquage
    await page.fill('#pa-note-body', 'Relancée par WhatsApp, rappelle lundi.');
    await page.click('#pa-note-form button[type="submit"]');
    await page.waitForFunction(() => document.querySelector('#admin-main-content')?.textContent.includes('rappelle lundi'));
    check('note ajoutée sans code', await page.locator('#sa-confirm-backdrop:not(.hidden)').count() === 0);
    await shot(page, 'ordinateur-8-fiche-apres-actions');
    page.once('dialog', (d) => d.accept());
    await page.click('[data-pa-hide-note]');
    await page.waitForFunction(() => document.querySelector('#admin-main-content')?.textContent.includes('1 masquée'));
    check('note masquée (compteur « 1 masquée »)', true);

    // Client actif : « Offrir des jours », pas « Prolonger l'essai »
    await page.goto(`${adminUrl}/#client=${seeded.dibi}`, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-pa-back]');
    check('client actif : « Offrir des jours » et pas « Prolonger l’essai »', (await page.locator('[data-pa-act="offer-days"]').count()) === 1 && (await page.locator('[data-pa-act="extend-trial"]').count()) === 0);
    check('adresse #client=… ouverte directement après actualisation', (await page.textContent('#pa-page-title')) === 'Dibiterie du Plateau');

    // Réponse lente d'une page quittée : elle ne doit jamais écraser la page ouverte ensuite
    await page.route('**/api/admin/clients/*', async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
    await page.goto(`${adminUrl}/#client=${seeded.awa}`);
    await page.waitForSelector('#admin-app-view:not(.hidden)');
    await page.click('.pa-tabs [data-pa-nav="journal"]');
    await page.waitForSelector('#sa-journal-filter');
    await page.waitForTimeout(2500);
    check('réponse tardive de la fiche : le journal reste affiché', (await page.locator('#sa-journal-filter').count()) === 1 && (await page.locator('[data-pa-back]').count()) === 0);
    await page.unroute('**/api/admin/clients/*');
  }

  // Tarifs et paiements, journal
  await page.click('.pa-tabs [data-pa-nav="tarifs"]');
  await page.waitForSelector('#admin-main-content .pa-section-title');
  await layoutAudit(page, 'tarifs et paiements (ordinateur)', { mobile: false });
  await page.click('.pa-tabs [data-pa-nav="journal"]');
  await page.waitForSelector('#sa-journal-filter');
  if (mode === 'local') check('journal : actions du lot 2 inscrites', /client\.trial_extended/.test(await page.textContent('#admin-main-content')));
  check('aucune erreur JavaScript (ordinateur)', errors.length === 0, errors.join(' | '));
  await ctx.close();
}

async function phoneRun(browser) {
  console.log('\nTéléphone (360 × 740)');
  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'fr-FR', extraHTTPHeaders: bypassHeaders() });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await login(page);

  check('barre du bas visible (Accueil, À valider, Clients, Plus)', await page.locator('.pa-bottomnav').isVisible() && (await page.locator('.pa-bottomnav button:visible').count()) === 4);
  check('onglets du haut masqués', !(await page.locator('.pa-tabs').isVisible()));
  await layoutAudit(page, 'accueil (360)', { mobile: true });
  await shot(page, 'telephone-360-1-tableau-de-bord');

  await page.click('.pa-bottomnav [data-pa-nav="pending"]');
  await page.waitForSelector('#admin-main-content [data-pa-tx], #admin-main-content .pa-empty');
  await layoutAudit(page, 'paiements à valider (360)', { mobile: true });
  await shot(page, 'telephone-360-2-paiements-a-valider');
  const phoneCards = mode === 'local' ? page.locator('[data-pa-tx]') : page.locator('[data-pa-tx]').filter({ hasText: QA_MARK });
  if (await phoneCards.count()) {
    await phoneCards.first().locator('[data-pa-confirm]').click();
    await page.waitForSelector('#sa-modal-backdrop:not(.hidden) [data-pa-review="validate"]');
    await layoutAudit(page, 'fenêtre de comparaison (360)', { mobile: true });
    await page.screenshot({ path: path.join(outDir, 'telephone-360-3-fenetre-de-comparaison.png') });
    await page.check('#pa-rv-checked');
    await page.click('#pa-validate-go');
    await page.waitForSelector('#sa-confirm-backdrop:not(.hidden)');
    await layoutAudit(page, 'fenêtre de code (360)', { mobile: true });
    await page.screenshot({ path: path.join(outDir, 'telephone-360-3-fenetre-de-code.png') });
    await page.click('#sa-confirm-cancel');
    await page.waitForSelector('#sa-confirm-backdrop.hidden', { state: 'attached' });
    check('annuler le code : la carte reste en place', (await page.locator('[data-pa-tx]').count()) >= 1);
  }

  await page.click('.pa-bottomnav [data-pa-nav="clients"]');
  await page.waitForSelector('#pa-results .pa-section-title');
  if (mode !== 'local') {
    await page.fill('#pa-q', QA_MARK);
    await page.waitForFunction((m) => {
      const items = document.querySelectorAll('#pa-results [data-pa-open-client]');
      return items.length > 0 && Array.from(items).every((i) => i.textContent.includes(m));
    }, QA_MARK, { timeout: 15000 });
  } else {
    await page.fill('#pa-q', 'thiof');
    await page.waitForFunction(() => {
      const items = document.querySelectorAll('#pa-results [data-pa-open-client]');
      return items.length === 1 && items[0].textContent.includes('Thiof');
    });
  }
  await layoutAudit(page, 'recherche (360)', { mobile: true });
  await shot(page, 'telephone-360-4-recherche');
  await page.locator('#pa-results [data-pa-open-client]').first().click();
  await page.waitForSelector('[data-pa-back]');
  await page.waitForLoadState('networkidle');
  await layoutAudit(page, 'fiche client (360)', { mobile: true });
  await shot(page, 'telephone-360-5-fiche-client');
  if (await page.locator('[data-pa-act]').count()) {
    await page.locator('[data-pa-act]').first().click();
    await page.waitForSelector('#sa-modal-backdrop:not(.hidden)');
    await layoutAudit(page, 'fenêtre d’action (360)', { mobile: true });
    await page.screenshot({ path: path.join(outDir, 'telephone-360-6-fenetre-action.png') });
    await page.click('#sa-modal-backdrop [data-pa-close]');
  }

  await page.click('#pa-more-btn');
  await page.waitForSelector('#pa-more-backdrop:not(.hidden)');
  const moreText = await page.textContent('#pa-more-backdrop');
  check('menu « Plus » : Journal, Tarifs, Sécurité, Déconnexion', ['Journal', 'Tarifs et paiements', 'Sécurité', 'Déconnexion'].every((t) => moreText.includes(t)));
  await layoutAudit(page, 'menu Plus (360)', { mobile: true });
  await page.screenshot({ path: path.join(outDir, 'telephone-360-7-menu-plus.png') });
  await page.click('#pa-more-backdrop [data-pa-nav="journal"]');
  await page.waitForSelector('#sa-journal-filter');
  check('aucune erreur JavaScript (360)', errors.length === 0, errors.join(' | '));
  await ctx.close();
}

function bypassHeaders() {
  const s = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  return s ? { 'x-vercel-protection-bypass': s, 'x-vercel-set-bypass-cookie': 'true' } : {};
}

// ---------------------------------------------------------------------------------------------
let browser;
try {
  if (mode === 'local') await startLocal();
  else remoteAdmin();
  browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome', headless: true });
  await desktopRun(browser);
  await phoneRun(browser);
} catch (err) {
  failures.push(`arrêt : ${err?.stack || err}`);
  console.error(err);
} finally {
  await browser?.close();
  if (server) await new Promise((r) => server.close(r));
}
console.log(`\n${passed} contrôle(s) réussi(s), ${failures.length} échec(s). Captures : ${outDir}`);
if (failures.length) {
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
process.exit(0);

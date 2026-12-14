import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

// Étape 3 (E2) : première connexion d'un compte au mot de passe provisoire (voir le module).
const api = withFirstLogin(apiRaw);

let server: Server;
let baseUrl: string;
let ownerToken: string;
let ownerEmail: string;
const OWNER_PASSWORD = 'StrongPassword2026!';
let companyId: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-p1-'));
    process.env.PGLITE_DATA_DIR = tempDataDir;
  }

  const [{ app }, { adminPool, appPool }, { applyMigrations }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
  ]);

  adminPoolRef = adminPool;
  appPoolRef = appPool;
  await applyMigrations(adminPool);

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address() as any;
      baseUrl = `http://localhost:${addr.port}`;
      resolve();
    });
  });

  // P1.11 : Inscription avec numéro WhatsApp international
  const badWa = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: 'Test Bad WA',
      businessType: 'restaurant',
      countryCode: 'SN',
      whatsappPhone: 'abc-invalid',
      email: `bad_wa_${Date.now()}@resto.sn`,
      password: 'StrongPassword2026!',
      fullName: 'Bad Wa',
      acceptTerms: true,
    },
  });
  expect(badWa.status).toBe(400);
  expect(badWa.body.error.code).toBe('INVALID_WHATSAPP_PHONE');

  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: 'Boulangerie & Grillades Dakar',
      businessType: 'both',
      countryCode: 'SN',
      whatsappPhone: '+221 77 444 55 66',
      email: (ownerEmail = `p1_owner_${Date.now()}@dakar.sn`),
      password: OWNER_PASSWORD,
      fullName: 'Fatou Ndiaye',
      acceptTerms: true,
    },
  });
  expect(reg.status).toBe(201);
  ownerToken = reg.body.data.token;
  companyId = reg.body.data.companyId;
}, 120_000); // base PGlite + 17 migrations : lent quand toute la suite tourne en parallèle

afterAll(async () => {
  await new Promise<void>((resolve) => {
    if (server) server.close(() => resolve());
    else resolve();
  });
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('Suite P1 — Démo enrichie, Photos produits, CRUD Catégories/Recettes/Fournisseurs, Stock, PIN 4 chiffres & WhatsApp', () => {
  it('P1.11 : Le numéro WhatsApp international est normalisé et retourné sur /api/auth/me', async () => {
    const me = await api('/api/auth/me', { token: ownerToken });
    expect(me.status).toBe(200);
    expect(me.body.data.company.whatsapp_phone).toBe('+221774445566');
  });

  it('P1.1 : Démo enrichie (12+ produits vendables, 0 catégorie vide) et réinitialisation strictement isolée', async () => {
    // Un vrai compte ne peut pas appeler /api/auth/demo/reset
    const forbidden = await api('/api/auth/demo/reset', { method: 'POST', token: ownerToken });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('DEMO_ONLY_OPERATION');

    const demo = await api('/api/auth/demo', { method: 'POST' });
    expect(demo.status).toBe(200);
    const demoToken = demo.body.data.token;

    const demoSellable = await api('/api/catalog/products?sellableOnly=true', { token: demoToken });
    expect(demoSellable.status).toBe(200);
    expect(demoSellable.body.data.length).toBeGreaterThanOrEqual(12);
    expect(demoSellable.body.data.some((p: any) => p.name === 'Thiéboudienne Royal')).toBe(true);
    expect(demoSellable.body.data.some((p: any) => p.name === 'Tartelette Mangue Passion')).toBe(true);

    // Reset démo autorisé pour la session démo et n'affecte pas le vrai compte
    const resetRes = await api('/api/auth/demo/reset', { method: 'POST', token: demoToken });
    expect(resetRes.status).toBe(200);

    const meStillOk = await api('/api/auth/me', { token: ownerToken });
    expect(meStillOk.status).toBe(200);
    expect(meStillOk.body.data.company.id).toBe(companyId);
  });

  it('P1.2 : Upload photo produit JPEG base64 valide, blocage SVG XSS, et exposition sur le Menu QR', async () => {
    const svgAttempt = await api('/api/catalog/products', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Produit SVG Interdit',
        productType: 'finished_good',
        unit: 'plat',
        sellingPrice: 2000,
        imageUrl: 'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+',
      },
    });
    expect(svgAttempt.status).toBe(400);
    expect(svgAttempt.body.error.code).toBe('INVALID_PRODUCT_IMAGE');

    const tinyJpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
    const created = await api('/api/catalog/products', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Yassa Poulet Photo',
        productType: 'finished_good',
        unit: 'plat',
        sellingPrice: 3200,
        inventoryTracking: 'none',
        description: 'Poulet braisé au citron vert',
        imageUrl: tinyJpeg,
      },
    });
    expect(created.status).toBe(201);
    expect(created.body.data.image_url).toBe(tinyJpeg);
    expect(created.body.data.description).toBe('Poulet braisé au citron vert');

    const tablesRes = await api('/api/qr/tables', { token: ownerToken });
    const qrToken = tablesRes.body.data[0].qr_token;
    const menu = await api(`/api/public/qr/menu/${qrToken}`);
    expect(menu.status).toBe(200);
    const yassa = menu.body.data.products.find((p: any) => p.name === 'Yassa Poulet Photo');
    expect(yassa).toBeDefined();
    expect(yassa.imageUrl).toBe(tinyJpeg);
    expect(yassa.description).toBe('Poulet braisé au citron vert');
  });

  it('P1.7 + P1.9 : CRUD complet Catégories, Recettes, Fournisseurs (archivage si lié) & Traçabilité mouvements stock', async () => {
    // 1. Catégorie : créer, modifier, bloquer suppression si liée, supprimer si vide
    const cat = await api('/api/catalog/categories', {
      method: 'POST',
      token: ownerToken,
      body: { name: 'Entrées', description: 'Salades & nems' },
    });
    expect(cat.status).toBe(201);
    const catId = cat.body.data.id;

    const catUpd = await api(`/api/catalog/categories/${catId}`, {
      method: 'PUT',
      token: ownerToken,
      body: { name: 'Entrées Fraîches', description: 'Salades du jour' },
    });
    expect(catUpd.status).toBe(200);
    expect(catUpd.body.data.name).toBe('Entrées Fraîches');

    const ing = await api('/api/catalog/products', {
      method: 'POST',
      token: ownerToken,
      body: {
        categoryId: catId,
        name: 'Laitue Fraîche',
        productType: 'raw_material',
        unit: 'kg',
        sellingPrice: 0,
        costPrice: 1200,
        inventoryTracking: 'direct',
      },
    });
    expect(ing.status).toBe(201);

    // Suppression catégorie bloquée car liée à Laitue Fraîche
    const catBlocked = await api(`/api/catalog/categories/${catId}`, { method: 'DELETE', token: ownerToken });
    expect(catBlocked.status).toBe(409);
    expect(catBlocked.body.error.code).toBe('CATEGORY_IN_USE');

    // Catégorie vide supprimée proprement
    const emptyCat = await api('/api/catalog/categories', {
      method: 'POST',
      token: ownerToken,
      body: { name: 'Catégorie Vide Test' },
    });
    const delEmpty = await api(`/api/catalog/categories/${emptyCat.body.data.id}`, {
      method: 'DELETE',
      token: ownerToken,
    });
    expect(delEmpty.status).toBe(200);

    // 2. Recette : créer, modifier ingrédients, supprimer
    const dish = await api('/api/catalog/products', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Salade César Dakar',
        productType: 'finished_good',
        unit: 'plat',
        sellingPrice: 2800,
        inventoryTracking: 'recipe_on_sale',
      },
    });
    const rec = await api('/api/catalog/recipes', {
      method: 'POST',
      token: ownerToken,
      body: {
        finishedProductId: dish.body.data.id,
        name: 'Fiche Salade V1',
        outputQuantity: 1,
        ingredients: [{ ingredientId: ing.body.data.id, quantityRequired: 0.15 }],
      },
    });
    expect(rec.status).toBe(201);
    const recId = rec.body.data.id;

    const recUpd = await api(`/api/catalog/recipes/${recId}`, {
      method: 'PUT',
      token: ownerToken,
      body: {
        name: 'Fiche Salade V2',
        outputQuantity: 2,
        ingredients: [{ ingredientId: ing.body.data.id, quantityRequired: 0.3 }],
      },
    });
    expect(recUpd.status).toBe(200);
    expect(recUpd.body.data.name).toBe('Fiche Salade V2');

    const recDel = await api(`/api/catalog/recipes/${recId}`, { method: 'DELETE', token: ownerToken });
    expect(recDel.status).toBe(200);
    expect(recDel.body.data.mode).toBe('deleted');

    // 3. Fournisseur : créer, modifier, lier à un achat, archiver sans perte d'historique + mouvement stock tracé
    const sup = await api('/api/purchases/suppliers', {
      method: 'POST',
      token: ownerToken,
      body: { name: 'Marché Kermel Grossiste', phone: '+221770001122' },
    });
    expect(sup.status).toBe(201);
    const supId = sup.body.data.id;

    const supUpd = await api(`/api/purchases/suppliers/${supId}`, {
      method: 'PUT',
      token: ownerToken,
      body: { name: 'Marché Kermel Pro' },
    });
    expect(supUpd.status).toBe(200);
    expect(supUpd.body.data.name).toBe('Marché Kermel Pro');

    const purch = await api('/api/purchases', {
      method: 'POST',
      token: ownerToken,
      body: { supplierId: supId, reference: 'ACH-KERMEL-01' },
    });
    await api(`/api/purchases/${purch.body.data.id}/items`, {
      method: 'POST',
      token: ownerToken,
      body: { productId: ing.body.data.id, quantity: 10, unitCost: 1100 },
    });
    const recPurch = await api(`/api/purchases/${purch.body.data.id}/receive`, {
      method: 'POST',
      token: ownerToken,
    });
    expect(recPurch.status).toBe(200);

    // Vérifier mouvement stock avec author_name + source_reference = ACH-KERMEL-01
    const movs = await api('/api/inventory/movements', { token: ownerToken });
    expect(movs.status).toBe(200);
    const m = movs.body.data.find((x: any) => x.source_reference === 'ACH-KERMEL-01');
    expect(m).toBeDefined();
    expect(m.author_name).toBe('Fatou Ndiaye');

    // Suppression du fournisseur lié -> archivé (deactivated) et masqué de la liste active par défaut
    const supArch = await api(`/api/purchases/suppliers/${supId}`, { method: 'DELETE', token: ownerToken });
    expect(supArch.status).toBe(200);
    expect(supArch.body.data.mode).toBe('deactivated');

    const activeSups = await api('/api/purchases/suppliers', { token: ownerToken });
    expect(activeSups.body.data.some((s: any) => s.id === supId)).toBe(false);
  });

  it('P1.10 : Code PIN 4 chiffres employé (configuration, basculement rapide avec droits stricts et blocage après 5 erreurs)', async () => {
    const waiterRes = await api('/api/staff', {
      method: 'POST',
      token: ownerToken,
      body: {
        fullName: 'Ibrahima Serveur',
        email: `waiter_pin_${Date.now()}@dakar.sn`,
        password: 'WaiterPassword2026!',
        rolePreset: 'waiter',
      },
    });
    expect(waiterRes.status).toBe(201);
    const waiterId = waiterRes.body.data.id;

    // Format invalide refusé
    const badPin = await api(`/api/staff/${waiterId}/pin`, {
      method: 'POST',
      token: ownerToken,
      body: { pin: '12ab' },
    });
    expect(badPin.status).toBe(400);
    expect(badPin.body.error.code).toBe('INVALID_PIN_FORMAT');

    // Définir PIN valide
    const setPin = await api(`/api/staff/${waiterId}/pin`, {
      method: 'POST',
      token: ownerToken,
      body: { pin: '4829' },
    });
    expect(setPin.status).toBe(200);
    expect(setPin.body.data.hasPin).toBe(true);

    // Liste terminal-staff retourne le serveur avec PIN actif
    const termStaff = await api('/api/auth/terminal-staff', { token: ownerToken });
    expect(termStaff.status).toBe(200);
    expect(termStaff.body.data.some((m: any) => m.id === waiterId)).toBe(true);

    // Basculement rapide avec bon PIN -> obtient la session du serveur (sans accès staff:manage)
    const okSwitch = await api('/api/auth/pin-switch', {
      method: 'POST',
      token: ownerToken,
      body: { targetUserId: waiterId, pin: '4829' },
    });
    expect(okSwitch.status).toBe(200);
    expect(okSwitch.body.data.user.id).toBe(waiterId);
    expect(okSwitch.body.data.role.isOwner).toBe(false);

    const waiterToken = okSwitch.body.data.token;
    const forbiddenStaff = await api('/api/staff', { token: waiterToken });
    expect(forbiddenStaff.status).toBe(403);

    // Lot 1 / étape 1 (L2) : la session d'origine est révoquée après une bascule réussie.
    const oldSession = await api('/api/staff', { token: ownerToken });
    expect(oldSession.status).toBe(401);
    const relog = await api('/api/auth/login', {
      method: 'POST',
      body: { email: ownerEmail, password: OWNER_PASSWORD },
    });
    expect(relog.status).toBe(200);
    ownerToken = relog.body.data.token;

    // 5 mauvais PIN consécutifs -> blocage temporaire 429 PIN_LOCKED
    for (let i = 1; i <= 4; i++) {
      const fail = await api('/api/auth/pin-switch', {
        method: 'POST',
        token: ownerToken,
        body: { targetUserId: waiterId, pin: '0000' },
      });
      expect(fail.status).toBe(401);
    }
    const locked = await api('/api/auth/pin-switch', {
      method: 'POST',
      token: ownerToken,
      body: { targetUserId: waiterId, pin: '0000' },
    });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('PIN_LOCKED');

    // Même le bon PIN est bloqué tant que le verrou est actif
    const blockedGood = await api('/api/auth/pin-switch', {
      method: 'POST',
      token: ownerToken,
      body: { targetUserId: waiterId, pin: '4829' },
    });
    expect(blockedGood.status).toBe(429);
    expect(blockedGood.body.error.code).toBe('PIN_LOCKED');

    // Le propriétaire peut réinitialiser le PIN, ce qui lève le verrou immédiatement
    const resetPin = await api(`/api/staff/${waiterId}/pin`, {
      method: 'POST',
      token: ownerToken,
      body: { pin: '9150' },
    });
    expect(resetPin.status).toBe(200);
    const afterReset = await api('/api/auth/pin-switch', {
      method: 'POST',
      token: ownerToken,
      body: { targetUserId: waiterId, pin: '9150' },
    });
    expect(afterReset.status).toBe(200);
  });

  it('P2.1 — forgot-password stocke un token hashé et reset-password met à jour le mot de passe, révoque la session et bloque la réutilisation', async () => {
    const email = `reset.p2.${Date.now()}@myrestogest.test`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: {
        companyName: 'Test Reset P2',
        businessType: 'restaurant',
        countryCode: 'SN',
        fullName: 'Gérant Reset',
        email,
        password: 'OldPassword2026!',
        whatsappPhone: '+221771112233',
        acceptTerms: true,
      },
    });
    expect(reg.status).toBe(201);
    const oldToken = reg.body.data.token;
    const userId = reg.body.data.userId || reg.body.data.user?.id;

    // 1. Demande forgot-password : réponse neutre + création d'un token hashé en base
    const forgot = await api('/api/auth/forgot-password', {
      method: 'POST',
      body: { email },
    });
    expect(forgot.status).toBe(200);

    const stored = await adminPoolRef!.query(
      `SELECT id, token_hash, used_at FROM public.password_reset_tokens WHERE user_id = $1`,
      [userId]
    );
    expect(stored.rows.length).toBeGreaterThanOrEqual(1);
    expect(stored.rows[0].token_hash).toHaveLength(64);
    expect(stored.rows[0].used_at).toBeNull();

    // 2. Token invalide rejeté (400)
    const badReset = await api('/api/auth/reset-password', {
      method: 'POST',
      body: { token: 'token-invalide-0000000000000000', newPassword: 'NewPassword2026!' },
    });
    expect(badReset.status).toBe(400);

    // 3. Insérer un token connu hashé (simule le lien reçu par email) et tester la réinitialisation réelle
    const knownPlainToken = crypto.randomBytes(24).toString('hex');
    const knownHash = crypto.createHash('sha256').update(knownPlainToken).digest('hex');
    await adminPoolRef!.query(
      `INSERT INTO public.password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, now() + interval '30 minutes')`,
      [userId, knownHash]
    );

    const okReset = await api('/api/auth/reset-password', {
      method: 'POST',
      body: { token: knownPlainToken, newPassword: 'NewPassword2026!' },
    });
    expect(okReset.status).toBe(200);

    // 4. L'ancienne session est révoquée
    const meOld = await api('/api/auth/me', { token: oldToken });
    expect(meOld.status).toBe(401);

    // 5. Réutilisation du même token impossible
    const reuse = await api('/api/auth/reset-password', {
      method: 'POST',
      body: { token: knownPlainToken, newPassword: 'AnotherPassword2026!' },
    });
    expect(reuse.status).toBe(400);

    // 6. Connexion avec le nouveau mot de passe réussit
    const loginNew = await api('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'NewPassword2026!' },
    });
    expect(loginNew.status).toBe(200);
  });
});

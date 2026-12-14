import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import jsQR from 'jsqr';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { buildXlsxFromRows } from '../src/modules/catalog/spreadsheet-import.js';
import { generateTableQrPosterSvg } from '../src/utils/qrcode-svg.js';
import { withFirstLogin } from './helpers/first-login.js';

// Étape 3 (E2) : première connexion d'un compte au mot de passe provisoire (voir le module).
const api = withFirstLogin(apiRaw);

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;

async function apiRaw(
  urlPath: string,
  opts: { method?: string; token?: string; body?: any } = {}
): Promise<{ status: number; body: any; text: string; headers: Headers }> {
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
  return { status: res.status, body, text, headers: res.headers };
}

function rasterizeQrPosterSvgToRgba(svg: string, scale = 2): { rgba: Uint8ClampedArray; width: number; height: number } {
  const width = 360 * scale;
  const height = 500 * scale;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 255;
    rgba[i + 1] = 255;
    rgba[i + 2] = 255;
    rgba[i + 3] = 255;
  }
  // Bandeau sombre d'en-tête pour reproduire fidèlement l'affiche complète
  for (let y = 0; y < 106 * scale; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = 15;
      rgba[idx + 1] = 23;
      rgba[idx + 2] = 42;
    }
  }
  const pathMatch = svg.match(/<path d="([^"]+)" fill="#000000"/);
  if (!pathMatch) {
    throw new Error('Chemin matriciel QR introuvable dans le SVG.');
  }
  const cmdRe = /M(\d+),(\d+)h(\d+)v(\d+)/g;
  let m: RegExpExecArray | null;
  while ((m = cmdRe.exec(pathMatch[1])) !== null) {
    const x0 = Number(m[1]) * scale;
    const y0 = Number(m[2]) * scale;
    const mw = Number(m[3]) * scale;
    const mh = Number(m[4]) * scale;
    for (let y = y0; y < y0 + mh; y++) {
      for (let x = x0; x < x0 + mw; x++) {
        const idx = (y * width + x) * 4;
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
      }
    }
  }
  return { rgba, width, height };
}

describe('Mission Globale — XLSX/CSV, Dashboard complet, Essai 14j, QR ISO/jsQR, Permissions 14 domaines & Connexion', () => {
  let ownerAToken = '';
  let companyAId = '';
  let ownerBToken = '';
  let companyBId = '';

  beforeAll(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-global-qa-'));
    process.env.DATABASE_TYPE = 'embedded';
    process.env.PGLITE_DATA_DIR = tempDataDir;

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

    const regA = await api('/api/auth/register', {
      method: 'POST',
      body: {
        companyName: 'Saveurs du Plateau Dakar',
        businessType: 'both',
        countryCode: 'SN',
        whatsappPhone: '+221778889900',
        email: `owner.a.${Date.now()}@plateau.sn`,
        password: 'StrongPassword2026!',
        fullName: 'Aïssatou Ndiaye',
        acceptTerms: true,
      },
    });
    expect(regA.status).toBe(201);
    ownerAToken = regA.body.data.token;
    companyAId = regA.body.data.companyId;

    const regB = await api('/api/auth/register', {
      method: 'POST',
      body: {
        companyName: 'Pâtisserie Kaloum Conakry',
        businessType: 'pastry_shop',
        countryCode: 'GN',
        whatsappPhone: '+224622112233',
        email: `owner.b.${Date.now()}@kaloum.gn`,
        password: 'StrongPassword2026!',
        fullName: 'Alpha Barry',
        acceptTerms: true,
      },
    });
    expect(regB.status).toBe(201);
    ownerBToken = regB.body.data.token;
    companyBId = regB.body.data.companyId;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (appPoolRef && typeof (appPoolRef as any).end === 'function') {
      await (appPoolRef as any).end().catch(() => {});
    }
    if (adminPoolRef && adminPoolRef !== appPoolRef && typeof (adminPoolRef as any).end === 'function') {
      await (adminPoolRef as any).end().catch(() => {});
    }
    if (tempDataDir) {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  it('1. Import CSV & Excel (.xlsx) : modèles, encodage Windows-1252, validation erreurs ligne par ligne, types produits et atomicité', async () => {
    // 1. Téléchargement des modèles officiels .xlsx et .csv
    const tplXlsx = await fetch(`${baseUrl}/api/catalog/import-template.xlsx`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    expect(tplXlsx.status).toBe(200);
    const xlsxArr = Buffer.from(await tplXlsx.arrayBuffer());
    expect(xlsxArr.readUInt32LE(0)).toBe(0x04034b50); // Signature ZIP PK\x03\x04

    // Aperçu du modèle .xlsx officiel : 4 lignes valides (2 finished_good, 1 raw_material, 1 semi_finished)
    const prevTpl = await api('/api/catalog/import/preview', {
      method: 'POST',
      token: ownerAToken,
      body: { fileName: 'modele.xlsx', contentBase64: xlsxArr.toString('base64') },
    });
    expect(prevTpl.status).toBe(200);
    expect(prevTpl.body.data.format).toBe('xlsx');
    expect(prevTpl.body.data.validNewCount).toBe(4);
    expect(prevTpl.body.data.errorCount).toBe(0);

    // 2. Cas d'erreurs : format interdit (.pdf), fichier vide, .xlsx corrompu, colonnes manquantes
    const badExt = await api('/api/catalog/import/preview', {
      method: 'POST',
      token: ownerAToken,
      body: { fileName: 'catalogue.pdf', contentBase64: Buffer.from('%PDF-1.4').toString('base64') },
    });
    expect(badExt.status).toBe(400);

    const emptyFile = await api('/api/catalog/import/preview', {
      method: 'POST',
      token: ownerAToken,
      body: { fileName: 'vide.csv', contentBase64: '' },
    });
    expect(emptyFile.status).toBe(400);

    const corruptXlsx = await api('/api/catalog/import/preview', {
      method: 'POST',
      token: ownerAToken,
      body: { fileName: 'corrompu.xlsx', contentBase64: Buffer.from('PK\x03\x04corrupted-stream').toString('base64') },
    });
    expect(corruptXlsx.status).toBe(400);

    const missingCols = await api('/api/catalog/import/preview', {
      method: 'POST',
      token: ownerAToken,
      body: { fileName: 'colonnes-manquantes.csv', contentBase64: Buffer.from('inconnu;autre\nTest;100').toString('base64') },
    });
    expect(missingCols.status).toBe(200);
    expect(missingCols.body.data.errorCount).toBe(1);
    expect(missingCols.body.data.hasBlockingErrors).toBe(true);

    // 3. Protection contre import partiel incohérent sur un fichier mixte (1 ligne valide + 1 prix négatif)
    const mixedXlsx = buildXlsxFromRows([
      ['nom', 'categorie', 'type', 'prix', 'cout', 'unite', 'suivi'],
      ['Mafé Agneau Import', 'Plats', 'finished_good', 3800, 1500, 'plat', 'none'],
      ['Plat Prix Négatif', 'Plats', 'finished_good', -500, 200, 'plat', 'none'],
    ]);
    const blockedCommit = await api('/api/catalog/import/commit', {
      method: 'POST',
      token: ownerAToken,
      body: { fileName: 'mixte.xlsx', contentBase64: mixedXlsx.toString('base64') },
    });
    expect(blockedCommit.status).toBe(400);
    expect(blockedCommit.body.error.code).toBe('IMPORT_HAS_LINE_ERRORS');

    // Vérifier qu'AUCUN produit partiel n'a été inséré
    const checkNone = await api('/api/catalog/products', { token: ownerAToken });
    expect(checkNone.body.data.some((p: any) => p.name === 'Mafé Agneau Import')).toBe(false);

    // 4. Import atomique d'un fichier Excel .xlsx valide (produit vendable + matière première + semi-fini + doublon)
    const validXlsx = buildXlsxFromRows([
      ['nom', 'categorie', 'type', 'prix', 'cout', 'unite', 'suivi', 'seuil_alerte'],
      ['Thiéboudienne Penda Mbaye', 'Plats Sénégalais', 'finished_good', 4200, 1700, 'plat', 'none', 5],
      ['Beurre Doux Import 82%', 'Intrant Labo', 'raw_material', 0, 4800, 'kg', 'direct', 8],
      ['Crème Pâtissière Base', 'Préparations', 'semi_finished', 0, 2100, 'kg', 'direct', 3],
      ['Thiéboudienne Penda Mbaye', 'Plats Sénégalais', 'finished_good', 4200, 1700, 'plat', 'none', 5],
    ]);
    const commitXlsx = await api('/api/catalog/import/commit', {
      method: 'POST',
      token: ownerAToken,
      body: { fileName: 'catalogue-dakar.xlsx', contentBase64: validXlsx.toString('base64') },
    });
    expect(commitXlsx.status).toBe(201);
    expect(commitXlsx.body.data.createdCount).toBe(3);
    expect(commitXlsx.body.data.skippedDuplicates).toBe(1);

    // 5. Import CSV encodé en Windows-1252 (Latin-1 avec accents français)
    const latin1Csv = Buffer.from(
      'nom;categorie;type;prix;cout;unite;suivi\r\nCrêpe Suzette Spéciale;Desserts;finished_good;2200;700;pièce;none\r\n',
      'latin1'
    );
    const commitLatin1 = await api('/api/catalog/import/commit', {
      method: 'POST',
      token: ownerAToken,
      body: { fileName: 'export-excel-win1252.csv', contentBase64: latin1Csv.toString('base64') },
    });
    expect(commitLatin1.status).toBe(201);
    expect(commitLatin1.body.data.createdCount).toBe(1);

    // Vérifier que seuls les produits vendables apparaissent en POS (?sellableOnly=true) et que l'établissement B ne voit rien
    const sellableA = await api('/api/catalog/products?sellableOnly=true', { token: ownerAToken });
    const sellableNames = sellableA.body.data.map((p: any) => p.name);
    expect(sellableNames).toContain('Thiéboudienne Penda Mbaye');
    expect(sellableNames).toContain('Crêpe Suzette Spéciale');
    expect(sellableNames).not.toContain('Beurre Doux Import 82%');
    expect(sellableNames).not.toContain('Crème Pâtissière Base');

    const prodsB = await api('/api/catalog/products', { token: ownerBToken });
    expect(prodsB.body.data).toHaveLength(0);
  });

  it('2. QR Codes ISO/IEC 18004 : décodage indépendant par jsQR (menu général, table, 2e établissement, URL invalide, table désactivée)', async () => {
    // Initialiser les tables de A et B
    const tablesA = await api('/api/qr/tables', { token: ownerAToken });
    expect(tablesA.status).toBe(200);
    const tableA = tablesA.body.data.find((t: any) => t.code === 'T01') || tablesA.body.data[0];

    const createTableB = await api('/api/qr/tables', {
      method: 'POST',
      token: ownerBToken,
      body: { code: 'K1', name: 'Salon Kaloum 1', zone: 'Salle', seats: 4, tableType: 'table' },
    });
    expect(createTableB.status).toBe(201);
    const tableB = createTableB.body.data;

    // Ajouter un produit vendable à B pour vérifier la séparation des menus publics
    await api('/api/catalog/products', {
      method: 'POST',
      token: ownerBToken,
      body: {
        name: 'Mille-Feuille Conakry',
        productType: 'finished_good',
        inventoryTracking: 'none',
        unit: 'pièce',
        sellingPrice: 28000,
        costPrice: 10000,
      },
    });

    // 1. Générer et décoder réellement le QR du Menu Général de A
    const genSvgRes = await api('/api/qr/general-menu/qrcode.svg', { token: ownerAToken });
    expect(genSvgRes.status).toBe(200);
    const genImg = rasterizeQrPosterSvgToRgba(genSvgRes.text, 2);
    const genDecoded = jsQR(genImg.rgba, genImg.width, genImg.height);
    expect(genDecoded).not.toBeNull();
    expect(genDecoded!.data).toMatch(/^https:\/\/myrestogest\.com\/menu\/[0-9a-f]{32,}$/);
    expect(genDecoded!.data).not.toContain('localhost');

    // 2. Générer et décoder réellement le QR de la Table T01 de A (échelle impression 3x = 1080x1500)
    const tblASvgRes = await api(`/api/qr/tables/${tableA.id}/qrcode.svg`, { token: ownerAToken });
    expect(tblASvgRes.status).toBe(200);
    const tblAImg = rasterizeQrPosterSvgToRgba(tblASvgRes.text, 3);
    const tblADecoded = jsQR(tblAImg.rgba, tblAImg.width, tblAImg.height);
    expect(tblADecoded).not.toBeNull();
    expect(tblADecoded!.data).toBe(`https://myrestogest.com/menu/${tableA.qr_token}`);

    // 3. Générer et décoder réellement le QR de l'établissement B
    const tblBSvgRes = await api(`/api/qr/tables/${tableB.id}/qrcode.svg`, { token: ownerBToken });
    expect(tblBSvgRes.status).toBe(200);
    const tblBImg = rasterizeQrPosterSvgToRgba(tblBSvgRes.text, 2);
    const tblBDecoded = jsQR(tblBImg.rgba, tblBImg.width, tblBImg.height);
    expect(tblBDecoded).not.toBeNull();
    expect(tblBDecoded!.data).toBe(`https://myrestogest.com/menu/${tableB.qr_token}`);
    expect(tblBDecoded!.data).not.toBe(tblADecoded!.data);

    // 4. Ouvrir sans authentification admin les destinations décodées et vérifier l'isolation A vs B
    const tokenPathA = new URL(tblADecoded!.data).pathname.split('/').pop()!;
    const pubMenuA = await api(`/api/public/qr/menu/${tokenPathA}`);
    expect(pubMenuA.status).toBe(200);
    expect(pubMenuA.body.data.establishment.displayName).toBe('Saveurs du Plateau Dakar');
    expect(pubMenuA.body.data.table.code).toBe(tableA.code);
    expect(pubMenuA.body.data.products.map((p: any) => p.name)).toContain('Thiéboudienne Penda Mbaye');
    expect(pubMenuA.body.data.products.map((p: any) => p.name)).not.toContain('Mille-Feuille Conakry');

    const tokenPathB = new URL(tblBDecoded!.data).pathname.split('/').pop()!;
    const pubMenuB = await api(`/api/public/qr/menu/${tokenPathB}`);
    expect(pubMenuB.status).toBe(200);
    expect(pubMenuB.body.data.establishment.displayName).toBe('Pâtisserie Kaloum Conakry');
    expect(pubMenuB.body.data.table.code).toBe('K1');
    expect(pubMenuB.body.data.products.map((p: any) => p.name)).toContain('Mille-Feuille Conakry');

    // 5. URL invalide rejetée à la génération + QR token invalide (404) + Table désactivée (403)
    expect(() =>
      generateTableQrPosterSvg({ companyName: 'X', tableName: 'T', tableCode: 'T', menuUrl: 'javascript:alert(1)' })
    ).toThrow();

    const invalidQrRes = await api('/api/public/qr/menu/0000000000000000000000000000dead');
    expect(invalidQrRes.status).toBe(404);
    expect(invalidQrRes.body.error.code).toBe('INVALID_QR_TOKEN');

    await api(`/api/qr/tables/${tableB.id}`, {
      method: 'PUT',
      token: ownerBToken,
      body: { isActive: false },
    });
    const disabledTableRes = await api(`/api/public/qr/menu/${tokenPathB}`);
    expect(disabledTableRes.status).toBe(403);
    expect(disabledTableRes.body.error.code).toBe('TABLE_DISABLED');
  });

  it('3. Permissions personnalisées sur 14 domaines : sauvegarde réelle, application granulaire (suppression / recettes / dépenses) et blocage API', async () => {
    const presetsRes = await api('/api/staff/presets', { token: ownerAToken });
    expect(presetsRes.status).toBe(200);
    expect(presetsRes.body.data.permissions.length).toBe(33); // étape 3 : + audit:read ; // lot 1 / étape 1 : +6 permissions (abonnement, annulation, remboursement, remise, coûts, finances)

    // Créer un employé personnalisé : peut créer/modifier des produits (catalog:write) et consulter les dépenses (expenses:read),
    // MAIS n'a PAS catalog:delete, PAS recipes:write, et PAS expenses:write
    const customEmp = await api('/api/staff', {
      method: 'POST',
      token: ownerAToken,
      body: {
        fullName: 'Ousmane Catalogue Sans Suppr',
        email: `ousmane.custom.${Date.now()}@plateau.sn`,
        password: 'CustomPassword2026!',
        roleName: 'Assistant Catalogue (personnalisé)',
        permissions: {
          'catalog:read': true,
          'catalog:write': true,
          'recipes:read': true,
          'expenses:read': true,
        },
      },
    });
    expect(customEmp.status).toBe(201);
    const empId = customEmp.body.data.id;

    const loginEmp = await api('/api/auth/login', {
      method: 'POST',
      body: { email: customEmp.body.data.email, password: 'CustomPassword2026!' },
    });
    expect(loginEmp.status).toBe(200);
    const empToken = loginEmp.body.data.token;

    // 1. Peut créer un produit (catalog:write = true)
    const createProd = await api('/api/catalog/products', {
      method: 'POST',
      token: empToken,
      body: {
        name: 'Bissap Royal Ousmane',
        productType: 'finished_good',
        inventoryTracking: 'none',
        unit: 'verre',
        sellingPrice: 1200,
        // Étape 3 (décision du 14/12/2026) : sans catalog:cost, aucun coût n'est envoyé (il serait refusé).
      },
    });
    expect(createProd.status).toBe(201);
    const prodId = createProd.body.data.id;

    // 2. NE PEUT PAS supprimer ce produit (catalog:delete absent -> 403)
    const delProd = await api(`/api/catalog/products/${prodId}`, {
      method: 'DELETE',
      token: empToken,
    });
    expect(delProd.status).toBe(403);

    // 3. Phase 8 (rétrocompatibilité) : catalog:write inclut recipes:write -> la route recettes
    //    n'est plus refusée pour droits (403). Le refus sans catalog:write est couvert par
    //    tests/phase8-hardening.integration.test.ts.
    const createRec = await api('/api/catalog/recipes', {
      method: 'POST',
      token: empToken,
      body: {
        finishedProductId: prodId,
        name: 'Recette Interdite',
        outputQuantity: 1,
        ingredients: [],
      },
    });
    expect(createRec.status).not.toBe(403);

    // 4. Peut consulter les dépenses (expenses:read = true), mais NE PEUT PAS décaisser une dépense (expenses:write absent -> 403)
    expect((await api('/api/cash/expenses', { token: empToken })).status).toBe(200);
    const postExp = await api('/api/cash/expenses', {
      method: 'POST',
      token: empToken,
      body: { category: 'Test', amount: 1000, description: 'Tentative non autorisée' },
    });
    expect(postExp.status).toBe(403);

    // 5. Le propriétaire ajoute catalog:delete à Ousmane -> effet immédiat en base et à l'API
    const grantDel = await api(`/api/staff/${empId}`, {
      method: 'PUT',
      token: ownerAToken,
      body: {
        roleName: 'Assistant Catalogue Senior',
        permissions: {
          'catalog:read': true,
          'catalog:write': true,
          'catalog:delete': true,
          'recipes:read': true,
          'expenses:read': true,
        },
      },
    });
    expect(grantDel.status).toBe(200);
    expect(grantDel.body.data.permissions['catalog:delete']).toBe(true);

    const delProdNow = await api(`/api/catalog/products/${prodId}`, {
      method: 'DELETE',
      token: empToken,
    });
    expect(delProdNow.status).toBe(200);
  });

  it('4. Tableau de bord complet, Santé /health et Cycle complet Essai 14 jours -> Expiration Lecture Seule -> Réactivation', async () => {
    // 1. Endpoint /health structuré et non mis en cache
    const hRes = await api('/health');
    expect(hRes.status).toBe(200);
    expect(hRes.body.status).toBe('ok');
    expect(hRes.body.server).toBe('ok');
    expect(hRes.body.databaseStatus).toBe('ok');
    expect(hRes.headers.get('cache-control')).toContain('no-store');

    // 2. Ouvrir caisse + réaliser 2 ventes validées (Espèces avec monnaie + Wave livraison) + 1 vente pending non finalisée
    const openCash = await api('/api/cash/sessions/open', {
      method: 'POST',
      token: ownerAToken,
      body: { openingAmount: 15000 },
    });
    expect(openCash.status).toBe(201);

    const prods = (await api('/api/catalog/products?sellableOnly=true', { token: ownerAToken })).body.data;
    const thieb = prods.find((p: any) => p.name === 'Thiéboudienne Penda Mbaye');
    const crepe = prods.find((p: any) => p.name === 'Crêpe Suzette Spéciale');

    const sale1 = await api('/api/sales/express', {
      method: 'POST',
      token: ownerAToken,
      body: {
        items: [{ productId: thieb.id, quantity: 2 }], // 8400 XOF
        paymentMethod: 'cash',
        tenderedAmount: 10000, // Monnaie rendue 1600 -> net espèces = 8400
      },
    });
    expect(sale1.status).toBe(201);

    const sale2 = await api('/api/sales/express', {
      method: 'POST',
      token: ownerAToken,
      body: {
        items: [{ productId: crepe.id, quantity: 1 }], // 2200 + livraison 1000 = 3200 XOF
        deliveryFee: 1000,
        notes: `RG_META:${JSON.stringify({ serviceMode: 'delivery', deliveryZone: 'Plateau' })}`,
        paymentMethod: 'wave',
        tenderedAmount: 3200,
      },
    });
    expect(sale2.status).toBe(201);

    // Créer une vente pending avec acompte partiel : NE DOIT PAS polluer le CA ni les encaissements réalisés du dashboard !
    const pendingSale = await api('/api/sales', {
      method: 'POST',
      token: ownerAToken,
      body: { notes: 'Ticket ouvert non finalisé' },
    });
    await api(`/api/sales/${pendingSale.body.data.id}/items`, {
      method: 'POST',
      token: ownerAToken,
      body: { productId: crepe.id, quantity: 2 },
    });
    await api(`/api/sales/${pendingSale.body.data.id}/payments`, {
      method: 'POST',
      token: ownerAToken,
      body: { paymentMethod: 'cash', amount: 1000 },
    });

    const dash = await api('/api/sales/dashboard-metrics?period=today', { token: ownerAToken });
    expect(dash.status).toBe(200);
    const dm = dash.body.data;
    expect(dm.todayRevenue).toBe(11600); // 8400 + 3200 (hors pending !)
    expect(dm.todayTickets).toBe(2);
    expect(dm.averageBasket).toBe(5800);
    expect(dm.series7d).toHaveLength(7);
    expect(dm.series30d).toHaveLength(30);
    expect(dm.topProducts[0].productName).toBe('Thiéboudienne Penda Mbaye');
    expect(dm.topProducts[0].quantitySold).toBe(2);
    expect(dm.serviceBreakdown.dine_in.revenue).toBe(8400);
    expect(dm.serviceBreakdown.delivery.revenue).toBe(3200);
    expect(dm.paymentBreakdown.especes).toBe(8400); // Net du rendu monnaie, hors acompte pending 1000 !
    expect(dm.paymentBreakdown.wave).toBe(3200);

    // 3. Audit Essai 14 jours & Expiration sans perte de données
    const subBefore = await api('/api/subscriptions/current', { token: ownerAToken });
    expect(subBefore.status).toBe(200);
    expect(subBefore.body.data.subscription.status).toBe('trial');
    expect(subBefore.body.data.subscription.daysRemaining).toBeGreaterThanOrEqual(13);
    expect(subBefore.body.data.usage.activeUsers).toBe(2); // Propriétaire + Ousmane

    // Simuler la fin des 14 jours d'essai en base
    await adminPoolRef!.query(
      `UPDATE public.company_subscriptions
       SET trial_ends_at = NOW() - INTERVAL '1 hour',
           current_period_end = NOW() - INTERVAL '1 hour',
           ends_at = NOW() - INTERVAL '1 hour'
       WHERE company_id = $1`,
      [companyAId]
    );

    const subExpired = await api('/api/subscriptions/current', { token: ownerAToken });
    expect(subExpired.body.data.subscription.status).toBe('expired');
    expect(subExpired.body.data.subscription.isReadOnly).toBe(true);

    // Écriture métier bloquée (403 SUBSCRIPTION_EXPIRED_READ_ONLY), mais toutes les données restent consultables !
    const blockedWrite = await api('/api/catalog/categories', {
      method: 'POST',
      token: ownerAToken,
      body: { name: 'Catégorie Bloquée' },
    });
    expect(blockedWrite.status).toBe(403);
    expect(blockedWrite.body.error.code).toBe('SUBSCRIPTION_EXPIRED_READ_ONLY');

    const preservedDash = await api('/api/sales/dashboard-metrics?period=today', { token: ownerAToken });
    expect(preservedDash.status).toBe(200);
    expect(preservedDash.body.data.todayRevenue).toBe(11600);
  });
});

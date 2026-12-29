import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

/**
 * Migration 022 : lien du menu fixe, indépendant des tables. Sénégal (FCFA) et Guinée (GNF).
 *
 * Les restaurants sont créés, puis la base est remise dans l'état d'AVANT la migration (retour arrière 022)
 * avec les situations réelles : table « À emporter » active, désactivée, supprimée, réglages jamais créés.
 * Les liens « imprimés » sont relevés avec l'ancienne règle (version 20261250), puis la 022 est appliquée.
 *
 *  MIG-022-REPRISE      reprise des données : lien de la table « À emporter », cas « Table 01 », nouveau lien
 *  MIG-022-UNE-FOIS     réappliquer la migration ne change rien
 *  AFFICHES             les anciennes affiches marchent encore après CHAQUE action sur « À emporter »,
 *                       et chaque commande arrive sans table, jamais sur Table 1
 *  SUR-PLACE            « Sur place » avec le QR du menu : prénom obligatoire, « Où êtes-vous assis ? »,
 *                       visibles dans Commandes QR & Cuisine et en caisse
 *  LIEN-CHANGE          « Changer le lien du menu » : propriétaire seul, mot de passe, anciens liens refusés
 *  TABLE-01             cas « Table 01 » : l'ancien QR reste Table 1, message, « J'ai remplacé mes affiches »
 *  LIMITES              le lien du menu n'est pas une table ; appel serveur refusé ; lecture seule
 *  MIG-022-RETOUR       retour arrière exact (tables, commandes, ventes intactes) puis réapplication
 */
let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let pool: IDbPool;
let applyMigrationsRef: (p: IDbPool) => Promise<unknown>;
const PASSWORD = 'MotDePasseQrFixe!2026';
const DIR = path.resolve(__dirname, '../src/schema/migrations');
const SQL = fs.readFileSync(path.join(DIR, '022_menu_link.sql'), 'utf8');
const ROLLBACK = fs.readFileSync(path.join(DIR, 'rollback_022_menu_link.sql'), 'utf8');

async function apiRaw(urlPath: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'User-Agent': 'QrMenuFixe-Test/1.0' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body, text };
}
const api = withFirstLogin(apiRaw);
const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows as any[];
const exec = async (sql: string) => {
  if (typeof (pool as any).exec === 'function') await (pool as any).exec(sql);
  else await pool.query(sql);
};
const tokenOfUrl = (url: string) => url.split('/menu/')[1];

type Key = 'A' | 'B' | 'C' | 'D' | 'F';
interface Resto { key: Key; country: 'SN' | 'GN'; name: string; token: string; companyId: string; productId: string; phone: string; printed: string[] }
const R: Record<Key, Resto> = {} as any;
let seq = 0;

async function register(key: Key, country: 'SN' | 'GN', name: string, tableCount: number): Promise<Resto> {
  seq += 1;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: name, businessType: 'restaurant', currency: country === 'GN' ? 'GNF' : 'XOF', countryCode: country,
      email: `qrfixe.${key.toLowerCase()}.${Date.now()}.${seq}@teranga.sn`, password: PASSWORD, fullName: `Propriétaire ${name}`,
      acceptTerms: true, tableCount,
    },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.data.token as string;
  const companyId = (await q(`SELECT id FROM public.companies WHERE name = $1`, [name]))[0].id;
  const prod = await api('/api/catalog/products', {
    method: 'POST',
    token,
    body: { name: `Thiéboudienne ${key}`, productType: 'finished_good', unit: 'plat', sellingPrice: country === 'SN' ? 2500 : 35000, costPrice: 0, inventoryTracking: 'none' },
  });
  expect(prod.status, JSON.stringify(prod.body)).toBe(201);
  return { key, country, name, token, companyId, productId: prod.body.data.id, phone: country === 'SN' ? '+221 77 000 11 22' : '+224 620 00 11 22', printed: [] };
}

/** Ancienne règle (version 20261250) : QR du menu = table « À emporter » active, sinon première table active. */
async function oldGeneralToken(companyId: string): Promise<string | null> {
  const r = await q(
    `SELECT qr_token FROM public.dining_tables WHERE company_id = $1 AND is_active = TRUE
     ORDER BY (CASE WHEN table_type = 'takeaway_qr' OR code = 'EMPORTER' THEN 0 ELSE 1 END), created_at ASC LIMIT 1`,
    [companyId]
  );
  return r[0]?.qr_token || null;
}
const tableByCode = async (companyId: string, code: string) =>
  (await q(`SELECT * FROM public.dining_tables WHERE company_id = $1 AND code = $2`, [companyId, code]))[0];
const menuRow = async (companyId: string) =>
  (await q(`SELECT menu_token, menu_token_changed_at, legacy_menu_table_id FROM public.qr_menu_settings WHERE company_id = $1`, [companyId]))[0];
const linkOf = async (r: Resto) => (await api('/api/qr/general-menu/link', { token: r.token })).body.data;

async function orderWith(r: Resto, token: string, extra: Record<string, unknown> = {}) {
  return api(`/api/public/qr/menu/${token}/orders`, {
    method: 'POST',
    body: { items: [{ productId: r.productId, quantity: 1 }], customerName: 'Fatou', customerPhone: r.phone, ...extra },
  });
}

/** Une commande passée avec le lien du menu n'arrive jamais sur une table, et Table 1 ne bouge pas. */
async function expectMenuOrderWithoutTable(r: Resto, orderId: string, orderType = 'takeaway') {
  const row = (await q(`SELECT table_id, table_code_snapshot, table_name_snapshot, order_type FROM public.qr_orders WHERE id = $1`, [orderId]))[0];
  expect(row.table_id).toBeNull();
  expect(row.table_code_snapshot).toBe('MENU');
  expect(row.order_type).toBe(orderType);
  const t1 = await tableByCode(r.companyId, 'T01');
  if (t1) {
    expect(t1.current_status).toBe('free');
    expect((await q(`SELECT COUNT(*)::INT AS n FROM public.qr_orders WHERE table_id = $1`, [t1.id]))[0].n).toBe(0);
  }
  return row;
}

async function createEmployee(owner: Resto, rolePreset: string) {
  seq += 1;
  await q(`UPDATE public.company_subscriptions SET custom_max_users = 500 WHERE company_id = $1`, [owner.companyId]);
  const email = `qrfixe.${rolePreset}.${Date.now()}.${seq}@teranga.sn`;
  const created = await api('/api/staff', { method: 'POST', token: owner.token, body: { fullName: `Employé ${rolePreset}`, email, password: PASSWORD, rolePreset } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const login = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return login.body.data.token as string;
}

beforeAll(async () => {
  process.env.DATABASE_TYPE = 'embedded';
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-qrfixe-'));
  process.env.PGLITE_DATA_DIR = tempDataDir;
  const [{ app }, { adminPool }, { applyMigrations }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
  ]);
  pool = adminPool;
  applyMigrationsRef = applyMigrations;
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
      resolve();
    });
  });
  R.A = await register('A', 'SN', 'Chez Awa', 4);
  R.B = await register('B', 'GN', 'Le Baobab de Kaloum', 4);
  R.C = await register('C', 'SN', 'Dibiterie Ndiaye', 3);
  R.D = await register('D', 'GN', 'Café Conakry', 2);
  R.F = await register('F', 'SN', 'Pâtisserie Médina', 2);

  // ---- Retour à l'état d'AVANT la migration 022, avec les situations réelles ----
  await exec(ROLLBACK);
  expect((await q(`SELECT 1 FROM information_schema.columns WHERE table_name = 'qr_menu_settings' AND column_name = 'menu_token'`))).toHaveLength(0);
  // B (Guinée) : affiches imprimées avec « À emporter », puis table désactivée (le QR du menu est passé sur Table 1)
  R.B.printed.push((await oldGeneralToken(R.B.companyId))!);
  await q(`UPDATE public.dining_tables SET is_active = FALSE WHERE company_id = $1 AND code = 'EMPORTER'`, [R.B.companyId]);
  R.B.printed.push((await oldGeneralToken(R.B.companyId))!);
  // C (Sénégal) : « À emporter » supprimée → le QR du menu est celui de Table 1
  await q(`DELETE FROM public.dining_tables WHERE company_id = $1 AND code = 'EMPORTER'`, [R.C.companyId]);
  R.C.printed.push((await oldGeneralToken(R.C.companyId))!);
  // D (Guinée) : réglages du menu jamais créés (établissement jamais ouvert)
  await q(`DELETE FROM public.qr_menu_settings WHERE company_id = $1`, [R.D.companyId]);
  // A et F (Sénégal) : « À emporter » active
  R.A.printed.push((await oldGeneralToken(R.A.companyId))!);
  R.F.printed.push((await oldGeneralToken(R.F.companyId))!);

  // ---- La migration 022 est appliquée comme à la mise en ligne ----
  await applyMigrations(adminPool);
}, 300_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('MIG-022-REPRISE — reprise des données', () => {
  it('« À emporter » active (A, F) : le lien du menu reprend exactement son lien ; pas de cas « Table 01 »', async () => {
    for (const r of [R.A, R.F]) {
      const emporter = await tableByCode(r.companyId, 'EMPORTER');
      expect(r.printed[0]).toBe(emporter.qr_token);
      const m = await menuRow(r.companyId);
      expect(m.menu_token).toBe(emporter.qr_token);
      expect(m.menu_token_changed_at).toBeTruthy();
      expect(m.legacy_menu_table_id).toBeNull();
      expect(tokenOfUrl((await linkOf(r)).url)).toBe(emporter.qr_token);
      expect((await linkOf(r)).legacyTable).toBeNull();
    }
  });

  it('« À emporter » désactivée (B, Guinée) : son lien redevient le lien du menu ; Table 1 notée (cas « Table 01 »)', async () => {
    const emporter = await tableByCode(R.B.companyId, 'EMPORTER');
    const t1 = await tableByCode(R.B.companyId, 'T01');
    expect(R.B.printed).toEqual([emporter.qr_token, t1.qr_token]);
    const m = await menuRow(R.B.companyId);
    expect(m.menu_token).toBe(emporter.qr_token);
    expect(m.legacy_menu_table_id).toBe(t1.id);
    const link = await linkOf(R.B);
    expect(tokenOfUrl(link.url)).toBe(emporter.qr_token);
    expect(link.legacyTable).toMatchObject({ id: t1.id, name: 'Table 1', code: 'T01' });
  });

  it('« À emporter » supprimée (C) : nouveau lien (64 caractères), différent de tout lien de table ; Table 1 notée', async () => {
    const t1 = await tableByCode(R.C.companyId, 'T01');
    expect(R.C.printed[0]).toBe(t1.qr_token);
    const m = await menuRow(R.C.companyId);
    expect(m.menu_token).toMatch(/^[0-9a-f]{64}$/);
    expect((await q(`SELECT 1 FROM public.dining_tables WHERE qr_token = $1`, [m.menu_token]))).toHaveLength(0);
    expect(m.legacy_menu_table_id).toBe(t1.id);
  });

  it('réglages jamais créés (D) : la migration ne touche rien ; le lien est créé à la première ouverture', async () => {
    expect(await menuRow(R.D.companyId)).toBeUndefined();
    const link = await linkOf(R.D);
    expect(tokenOfUrl(link.url)).toMatch(/^[0-9a-f]{48}$/);
    expect(link.legacyTable).toBeNull();
    expect((await linkOf(R.D)).url).toBe(link.url);
  });

  it('compte rendu de la migration (journal du serveur) : nombres par cas', async () => {
    const { menuLinkMigrationReport } = await import('../src/db/migrate.js');
    const report = await menuLinkMigrationReport(pool);
    expect(report).toMatch(/cas « Table 01 » \(QR du menu = QR d'une table normale\) : \d+\./);
    const legacy = Number(/: (\d+)\.$/.exec(report)![1]);
    expect(legacy).toBeGreaterThanOrEqual(2); // B et C au moins
  });
});

describe('MIG-022-UNE-FOIS — réappliquer la migration ne change rien', () => {
  it('liens, dates et tables notées identiques après une deuxième exécution', async () => {
    const before = await q(`SELECT company_id, menu_token, menu_token_changed_at::TEXT AS d, legacy_menu_table_id FROM public.qr_menu_settings ORDER BY company_id`);
    await exec(SQL);
    const after = await q(`SELECT company_id, menu_token, menu_token_changed_at::TEXT AS d, legacy_menu_table_id FROM public.qr_menu_settings ORDER BY company_id`);
    expect(after).toEqual(before);
  });
});

describe.each([['A', 'SN'], ['B', 'GN']] as const)('AFFICHES — les anciennes affiches marchent encore (%s, %s)', (key) => {
  it('après chaque action sur « À emporter » : le menu s’ouvre et la commande arrive sans table, jamais sur Table 1', async () => {
    const r = R[key];
    const printed = r.printed[0]; // affiche imprimée avec le lien de « À emporter »
    const emporter = await tableByCode(r.companyId, 'EMPORTER');
    const steps: Array<[string, () => Promise<void>]> = [
      ['après la migration', async () => {}],
      ['« À emporter » désactivée', async () => {
        expect((await api(`/api/qr/tables/${emporter.id}`, { method: 'PUT', token: r.token, body: { isActive: false } })).status).toBe(200);
      }],
      ['« Nouveau QR code » sur « À emporter »', async () => {
        expect((await api(`/api/qr/tables/${emporter.id}/regenerate-qr`, { method: 'POST', token: r.token })).status).toBe(200);
        expect((await tableByCode(r.companyId, 'EMPORTER')).qr_token).not.toBe(printed);
      }],
      ['type et code de « À emporter » changés', async () => {
        expect((await api(`/api/qr/tables/${emporter.id}`, { method: 'PUT', token: r.token, body: { tableType: 'table', code: 'CPT9' } })).status).toBe(200);
      }],
      ['« À emporter » réactivée', async () => {
        expect((await api(`/api/qr/tables/${emporter.id}`, { method: 'PUT', token: r.token, body: { isActive: true } })).status).toBe(200);
      }],
      [key === 'A' ? '« À emporter » supprimée' : '« À emporter » supprimée avec d’autres (suppression groupée)', async () => {
        if (key === 'A') {
          expect((await api(`/api/qr/tables/${emporter.id}`, { method: 'DELETE', token: r.token })).status).toBe(200);
        } else {
          const t4 = await tableByCode(r.companyId, 'T04');
          const del = await api('/api/qr/tables/delete-many', { method: 'POST', token: r.token, body: { ids: [emporter.id, t4.id] } });
          expect(del.status).toBe(200);
          expect(del.body.data.deleted).toBe(2);
        }
        expect((await q(`SELECT 1 FROM public.dining_tables WHERE id = $1`, [emporter.id]))).toHaveLength(0);
      }],
      ['toutes les tables désactivées', async () => {
        await q(`UPDATE public.dining_tables SET is_active = FALSE WHERE company_id = $1`, [r.companyId]);
      }],
    ];
    for (const [label, action] of steps) {
      await action();
      const menu = await api(`/api/public/qr/menu/${printed}`);
      expect(menu.status, `${label} : ${menu.text}`).toBe(200);
      expect(menu.body.data.table).toMatchObject({ tableType: 'menu', id: null });
      expect(menu.body.data.establishment.currency).toBe(r.country === 'GN' ? 'GNF' : 'XOF');
      expect(menu.body.data.establishment.allowCallWaiter).toBe(false);
      expect(menu.body.data.establishment.allowRequestBill).toBe(false);
      const order = await orderWith(r, printed);
      expect(order.status, `${label} : ${order.text}`).toBe(201);
      const row = await expectMenuOrderWithoutTable(r, order.body.data.id);
      expect(row.table_name_snapshot).toBe('QR du menu');
      // le lien du menu n'a jamais changé
      expect(tokenOfUrl((await linkOf(r)).url)).toBe(printed);
    }
    await q(`UPDATE public.dining_tables SET is_active = TRUE WHERE company_id = $1`, [r.companyId]);
  });
});

describe.each([['A', 'SN'], ['B', 'GN']] as const)('SUR-PLACE — commande « Sur place » avec le QR du menu (%s, %s)', (key) => {
  it('prénom obligatoire ; « Où êtes-vous assis ? » facultatif ; visibles en cuisine et en caisse', async () => {
    const r = R[key];
    const link = tokenOfUrl((await linkOf(r)).url);
    // sans prénom : refusé, l'erreur est rattachée au champ du nom
    const noName = await orderWith(r, link, { orderType: 'dine_in', customerName: '' });
    expect(noName.status).toBe(400);
    expect(noName.body.error.code).toBe('CUSTOMER_FIRST_NAME_REQUIRED');
    expect(noName.body.fields?.[0]?.field).toBe('customerName');
    expect(noName.body.error.message).toContain('prénom');
    // avec prénom et place
    const ok = await orderWith(r, link, { orderType: 'dine_in', customerName: 'Awa', seatLocation: 'Terrasse, près de l’entrée' });
    expect(ok.status, ok.text).toBe(201);
    const row = await expectMenuOrderWithoutTable(r, ok.body.data.id, 'dine_in');
    expect(row.table_name_snapshot).toBe('Sur place : Terrasse, près de l’entrée');
    // avec prénom, sans place
    const noSeat = await orderWith(r, link, { orderType: 'dine_in', customerName: 'Moussa' });
    expect(noSeat.status).toBe(201);
    expect((await expectMenuOrderWithoutTable(r, noSeat.body.data.id, 'dine_in')).table_name_snapshot).toBe('Sur place (place non précisée)');
    // Commandes QR & Cuisine : la commande porte la place et le prénom
    const list = (await api('/api/qr/orders', { token: r.token })).body.data.orders as any[];
    const got = list.find((o) => o.id === ok.body.data.id);
    expect(got).toMatchObject({ order_type: 'dine_in', table_code_snapshot: 'MENU', table_name_snapshot: 'Sur place : Terrasse, près de l’entrée', customer_name: 'Awa', table_id: null });
    // Caisse : en acceptant, la vente en attente ne prend aucune table et dit où est le client et son prénom
    const acc = await api(`/api/qr/orders/${ok.body.data.id}/status`, { method: 'POST', token: r.token, body: { status: 'accepted' } });
    expect(acc.status, acc.text).toBe(200);
    const saleId = (await q(`SELECT linked_sale_id FROM public.qr_orders WHERE id = $1`, [ok.body.data.id]))[0].linked_sale_id;
    expect(saleId).toBeTruthy();
    const notes = (await q(`SELECT notes FROM public.sales WHERE id = $1`, [saleId]))[0].notes as string;
    const meta = JSON.parse(notes.replace(/^RG_META:/, ''));
    expect(meta).toMatchObject({ serviceMode: 'dine_in', tableCode: '', tableName: 'Terrasse, près de l’entrée', customerName: 'Awa' });
    // « À emporter » : rien ne change, on suit les réglages du restaurant (nom et téléphone demandés)
    const take = await api(`/api/public/qr/menu/${link}/orders`, { method: 'POST', body: { items: [{ productId: r.productId, quantity: 1 }] } });
    expect(take.status).toBe(400);
    expect(['CUSTOMER_NAME_REQUIRED', 'CUSTOMER_PHONE_REQUIRED']).toContain(take.body.error.code);
  });
});

describe('LIEN-CHANGE — « Changer le lien du menu »', () => {
  it('refusé au gérant et au serveur ; refusé sans mot de passe ou avec un mauvais mot de passe ; le lien ne bouge pas', async () => {
    const r = R.F;
    const before = (await linkOf(r)).url;
    const manager = await createEmployee(r, 'manager');
    const waiter = await createEmployee(r, 'waiter');
    expect((await api('/api/qr/general-menu/change-link', { method: 'POST', token: manager, body: { password: PASSWORD } })).status).toBe(403);
    expect((await api('/api/qr/general-menu/change-link', { method: 'POST', token: waiter, body: { password: PASSWORD } })).status).toBe(403);
    const empty = await api('/api/qr/general-menu/change-link', { method: 'POST', token: r.token, body: {} });
    expect(empty.status).toBe(400);
    expect(empty.body.fields?.[0]?.field).toBe('password');
    const wrong = await api('/api/qr/general-menu/change-link', { method: 'POST', token: r.token, body: { password: 'pas-le-bon' } });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('PASSWORD_INVALID');
    expect(wrong.body.fields?.[0]?.field).toBe('password');
    expect((await linkOf(r)).url).toBe(before);
    // la table « À emporter » partage encore ce lien (ancienne table « À emporter »)
    const tables = (await api('/api/qr/tables', { token: r.token })).body.data as any[];
    expect(tables.find((t) => t.code === 'EMPORTER').shares_menu_link).toBe(true);
  });

  it('avec le bon mot de passe : nouveau lien ; anciennes affiches et ancien QR « À emporter » refusés ; noté au journal', async () => {
    const r = R.F;
    const oldToken = tokenOfUrl((await linkOf(r)).url);
    const res = await api('/api/qr/general-menu/change-link', { method: 'POST', token: r.token, body: { password: PASSWORD } });
    expect(res.status, res.text).toBe(200);
    const newToken = tokenOfUrl(res.body.data.url);
    expect(newToken).not.toBe(oldToken);
    expect(res.body.data.tablesChanged.map((t: any) => t.name)).toEqual(['À emporter']);
    expect(tokenOfUrl((await linkOf(r)).url)).toBe(newToken);
    const old = await api(`/api/public/qr/menu/${oldToken}`);
    expect(old.status).toBe(404);
    expect(old.body.error.message).toBe("Ce QR code n'est plus valable : il a été remplacé. Demandez le nouveau QR au restaurant.");
    expect((await orderWith(r, oldToken)).status).toBe(404);
    const fresh = await api(`/api/public/qr/menu/${newToken}`);
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.table.tableType).toBe('menu');
    expect((await tableByCode(r.companyId, 'EMPORTER')).qr_token).not.toBe(oldToken);
    const audit = await q(`SELECT action, user_id, new_values FROM public.audit_logs WHERE company_id = $1 AND action = 'QR_MENU_LINK_CHANGED'`, [r.companyId]);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0].new_values)).not.toContain(oldToken);
    expect(JSON.stringify(audit[0].new_values)).not.toContain(newToken);
  });

  it('5 mauvais mots de passe : même le bon est refusé pendant 15 minutes (Guinée)', async () => {
    const r = R.D;
    const before = (await linkOf(r)).url;
    for (let i = 0; i < 5; i += 1) {
      expect((await api('/api/qr/general-menu/change-link', { method: 'POST', token: r.token, body: { password: `faux-${i}` } })).status).toBe(400);
    }
    expect((await api('/api/qr/general-menu/change-link', { method: 'POST', token: r.token, body: { password: PASSWORD } })).status).toBe(429);
    expect((await linkOf(r)).url).toBe(before);
  });
});

describe('TABLE-01 — cas « Table 01 »', () => {
  it('l’ancienne affiche de B (QR de Table 1) arrive sur Table 1 comme avant ; Table 1 signalée ; message retiré par le propriétaire seul', async () => {
    const r = R.B;
    const t1 = await tableByCode(r.companyId, 'T01');
    const legacyFlyer = r.printed[1];
    expect(legacyFlyer).toBe(t1.qr_token);
    const menu = await api(`/api/public/qr/menu/${legacyFlyer}`);
    expect(menu.status).toBe(200);
    expect(menu.body.data.table).toMatchObject({ code: 'T01', tableType: 'table' });
    const tables = (await api('/api/qr/tables', { token: r.token })).body.data as any[];
    expect(tables.find((t) => t.id === t1.id).legacy_menu_qr).toBe(true);
    expect(tables.filter((t) => t.legacy_menu_qr)).toHaveLength(1);
    const manager = await createEmployee(r, 'manager');
    expect((await api('/api/qr/general-menu/legacy/dismiss', { method: 'POST', token: manager })).status).toBe(403);
    expect((await linkOf(r)).legacyTable).not.toBeNull();
    expect((await api('/api/qr/general-menu/legacy/dismiss', { method: 'POST', token: r.token })).status).toBe(200);
    expect((await linkOf(r)).legacyTable).toBeNull();
    // l'ancienne affiche marche toujours (comme Table 1) : rien d'automatique n'a changé
    expect((await api(`/api/public/qr/menu/${legacyFlyer}`)).status).toBe(200);
  });
});

describe('LIMITES — le lien du menu n’est pas une table', () => {
  it('aucune table « MENU » dans la liste ; appel serveur refusé avec un message clair', async () => {
    const r = R.C;
    const tables = (await api('/api/qr/tables', { token: r.token })).body.data as any[];
    expect(tables.find((t) => t.code === 'MENU')).toBeUndefined();
    expect(tables.every((t) => !t.shares_menu_link)).toBe(true);
    const link = tokenOfUrl((await linkOf(r)).url);
    const sr = await api(`/api/public/qr/menu/${link}/service-request`, { method: 'POST', body: { requestType: 'call_waiter' } });
    expect(sr.status).toBe(403);
    expect(sr.body.error.code).toBe('SERVICE_REQUEST_NOT_ON_MENU_LINK');
  });

  it('textes du menu : « depuis votre téléphone » avec le lien du menu, « depuis votre table » avec une table ; message du restaurant jamais changé', async () => {
    for (const r of [R.A, R.B]) {
      const link = tokenOfUrl((await linkOf(r)).url);
      const viaLink = (await api(`/api/public/qr/menu/${link}`)).body.data.establishment;
      expect(viaLink.tagline).toBe('Commandez directement depuis votre téléphone');
      expect(viaLink.welcomeMessage).toBe('Bienvenue ! Choisissez vos plats et commandez directement depuis votre téléphone.');
      const t2 = await tableByCode(r.companyId, 'T02');
      const viaTable = (await api(`/api/public/qr/menu/${t2.qr_token}`)).body.data.establishment;
      expect(viaTable.tagline).toBe('Commandez directement depuis votre table');
      expect(viaTable.welcomeMessage).toContain('depuis votre table');
    }
    // Le restaurant écrit ses propres textes : ils restent tels quels, avec le lien du menu comme avec une table.
    const r = R.A;
    const own = { tagline: 'Le meilleur yassa de Dakar', welcomeMessage: 'Bienvenue chez Awa ! Le thiéb est prêt dès midi.' };
    const put = await api('/api/qr/settings', { method: 'PUT', token: r.token, body: own });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const link = tokenOfUrl((await linkOf(r)).url);
    const t2 = await tableByCode(r.companyId, 'T02');
    for (const tok of [link, t2.qr_token]) {
      const est = (await api(`/api/public/qr/menu/${tok}`)).body.data.establishment;
      expect(est.tagline).toBe(own.tagline);
      expect(est.welcomeMessage).toBe(own.welcomeMessage);
    }
  });

  it('abonnement en lecture seule : le menu reste visible, la commande est refusée comme pour une table', async () => {
    const r = R.C;
    const link = tokenOfUrl((await linkOf(r)).url);
    await q(
      `UPDATE public.company_subscriptions SET trial_ends_at = NOW() - INTERVAL '1 day', current_period_end = NOW() - INTERVAL '1 day' WHERE company_id = $1`,
      [r.companyId]
    );
    expect((await api(`/api/public/qr/menu/${link}`)).status).toBe(200);
    const order = await orderWith(r, link);
    expect(order.status).toBe(403);
    expect(order.body.error.code).toBe('SUBSCRIPTION_EXPIRED_READ_ONLY');
    expect((await api('/api/qr/general-menu/link', { token: r.token })).body.data.url).toContain(link);
  });
});

describe('MIG-022-RETOUR — retour arrière exact puis réapplication', () => {
  it('retire les 3 colonnes sans toucher aux tables, commandes ni ventes ; la réapplication redonne un lien à chacun', async () => {
    const counts = async () => (await q(`SELECT (SELECT COUNT(*) FROM public.dining_tables)::INT AS t, (SELECT COUNT(*) FROM public.qr_orders)::INT AS o, (SELECT COUNT(*) FROM public.sales)::INT AS s, (SELECT COUNT(*) FROM public.qr_menu_settings)::INT AS m`))[0];
    const before = await counts();
    const tokensBefore = await q(`SELECT id, qr_token FROM public.dining_tables ORDER BY id`);
    await exec(ROLLBACK);
    const cols = await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'qr_menu_settings' AND column_name IN ('menu_token','menu_token_changed_at','legacy_menu_table_id')`);
    expect(cols).toHaveLength(0);
    expect((await q(`SELECT 1 FROM public.schema_migrations WHERE filename = '022_menu_link.sql'`))).toHaveLength(0);
    expect(await counts()).toEqual(before);
    expect(await q(`SELECT id, qr_token FROM public.dining_tables ORDER BY id`)).toEqual(tokensBefore);
    await applyMigrationsRef(pool);
    expect((await q(`SELECT 1 FROM public.schema_migrations WHERE filename = '022_menu_link.sql'`))).toHaveLength(1);
    expect(await counts()).toEqual(before);
    expect((await q(`SELECT COUNT(*)::INT AS n FROM public.qr_menu_settings WHERE menu_token IS NULL`))[0].n).toBe(0);
  });
});

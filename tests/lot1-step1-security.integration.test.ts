import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminTestSession, adminTestSession } from './helpers/admin-session.js';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

// Étape 3 (E2) : première connexion d'un compte au mot de passe provisoire (voir le module).
const api = withFirstLogin(apiRaw);

/**
 * Chantier « espaces & rôles » — lot 1 / étape 1 : preuves de fermeture des failles.
 * Chaque test appelle l'API directement (sans interface), modifie les identifiants
 * ou utilise un rôle non autorisé, comme le ferait un attaquant.
 *
 *  H1  facture d'abonnement d'une autre entreprise (IDOR)
 *  H2  bascule PIN : interdite vers propriétaire / gérant, limitée par terminal
 *  L2  bascule PIN : la session d'origine est révoquée
 *  M1  gestionnaire délégué : ni attribution ni modification de droits
 *  M2  serveur : ventes d'autrui, tableau de bord, prix de revient
 *  M3  employé : historique de paiement, factures, coordonnées, codes promo
 *  M4  remboursement d'une vente encaissée et plafond de remise à 10 %
 *  L1  aucune autorisation sur la seule foi du jeton quand la session n'existe pas en base
 *  MIG comparaison de l'ensemble des migrations, empreintes, /health, hôte d'administration
 */

let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;

let ownerA = '';
let ownerAEmail = '';
let companyA = '';
let ownerB = '';
let productId = '';
const PASSWORD = 'MotDePasseLot1!2026';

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

let seq = 0;
async function createEmployee(
  ownerToken: string,
  spec: { permissions?: Record<string, boolean>; rolePreset?: string },
  label: string
) {
  seq += 1;
  // Base de test jetable : on lève le quota d'utilisateurs de la formule (sans rapport avec les failles testées).
  await adminPoolRef!.query(`UPDATE public.company_subscriptions SET custom_max_users = 500`);
  const email = `lot1.${label}.${Date.now()}.${seq}@teranga.sn`;
  const created = await api('/api/staff', {
    method: 'POST',
    token: ownerToken,
    body: {
      fullName: `Employé ${label}`,
      email,
      password: PASSWORD,
      ...(spec.rolePreset ? { rolePreset: spec.rolePreset } : {}),
      ...(spec.permissions ? { roleName: `Rôle ${label} (personnalisé)`, permissions: spec.permissions } : {}),
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const login = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  expect(login.status).toBe(200);
  return { id: created.body.data.id as string, token: login.body.data.token as string, email };
}

async function register(label: string) {
  const email = `lot1_${label}_${Date.now()}@teranga.sn`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: `Restaurant Lot1 ${label}`,
      businessType: 'restaurant',
      currency: 'XOF',
      countryCode: 'SN',
      email,
      password: PASSWORD,
      fullName: `Propriétaire ${label}`,
      acceptTerms: true,
    },
  });
  expect(reg.status).toBe(201);
  return { token: reg.body.data.token as string, companyId: reg.body.data.companyId as string, email };
}

// Super-Admin lot 1 : session d'administration nominative (mot de passe + code), domaine d'administration.
async function superAdminToken(): Promise<AdminTestSession> {
  return adminTestSession(baseUrl, adminPoolRef!);
}

async function saleIdByInvoice(invoiceNumber: string): Promise<string> {
  const r = await adminPoolRef!.query(`SELECT id FROM public.sales WHERE company_id = $1 AND invoice_number = $2`, [
    companyA,
    invoiceNumber,
  ]);
  return r.rows[0].id;
}

async function expressSale(token: string, discountAmount = 0) {
  return api('/api/sales/express', {
    method: 'POST',
    token,
    body: {
      items: [{ productId, quantity: 2 }], // 2 × 1500 = 3000
      discountAmount,
      paymentMethod: 'cash',
      amount: 5000,
      tenderedAmount: 5000,
    },
  });
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-lot1-'));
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
      baseUrl = `http://localhost:${(server.address() as any).port}`;
      resolve();
    });
  });

  const a = await register('A');
  ownerA = a.token;
  ownerAEmail = a.email;
  companyA = a.companyId;
  ownerB = (await register('B')).token;

  const open = await api('/api/cash/sessions/open', { method: 'POST', token: ownerA, body: { openingAmount: 5000 } });
  expect(open.status).toBe(201);
  const prod = await api('/api/catalog/products', {
    method: 'POST',
    token: ownerA,
    body: {
      name: 'Yassa Poulet Lot1',
      productType: 'finished_good',
      unit: 'portion',
      sellingPrice: 1500,
      costPrice: 700,
      inventoryTracking: 'none',
    },
  });
  expect(prod.status).toBe(201);
  productId = prod.body.data.id;
}, 90_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('Lot 1 / étape 1 — failles fermées', () => {
  it('H1 : une facture d’abonnement n’est lisible que par sa propre entreprise (et le Super-Admin)', async () => {
    const tx = await api('/api/subscriptions/transactions', {
      method: 'POST',
      token: ownerA,
      body: {
        countryCode: 'SN',
        planCode: 'PRO',
        billingPeriod: 'monthly',
        paymentMethod: 'wave',
        providerCode: 'manual_wave_sn',
        payerPhone: '+221771234567',
        manualReference: `WAVE-LOT1-${Date.now()}`,
      },
    });
    expect(tx.status).toBe(201);
    const admin = await superAdminToken();
    const confirm = await admin.api(`/api/subscriptions/admin/transactions/${tx.body.data.transaction.id}/confirm`, {
      method: 'POST',
      body: { note: 'Lot 1 — preuve H1' },
    });
    expect(confirm.status).toBe(200);
    const invoiceId = confirm.body.data.invoice.id;
    expect(invoiceId).toBeTruthy();

    // Propriétaire de l'entreprise : accès normal
    expect((await api(`/api/subscriptions/invoices/${invoiceId}`, { token: ownerA })).status).toBe(200);

    // Propriétaire d'une AUTRE entreprise qui change l'identifiant dans l'URL : 404 (aucune fuite)
    const foreign = await api(`/api/subscriptions/invoices/${invoiceId}`, { token: ownerB });
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(foreign.body)).not.toContain(confirm.body.data.invoice.invoice_number);

    // Employé sans gestion de l'abonnement, même entreprise : 403
    const cashier = await createEmployee(ownerA, { rolePreset: 'cashier' }, 'h1-caissier');
    expect((await api(`/api/subscriptions/invoices/${invoiceId}`, { token: cashier.token })).status).toBe(403);

    // Identifiant malformé : 404 sans erreur serveur
    expect((await api('/api/subscriptions/invoices/pas-un-uuid', { token: ownerA })).status).toBe(404);

    // Super-Admin lot 1 (S3) : une session d'administration n'ouvre aucune route des restaurants,
    // pas même la lecture d'une facture (l'administration n'existe que sous /api/admin).
    expect((await admin.api(`/api/subscriptions/invoices/${invoiceId}`, {})).status).toBe(404);
  });

  it('M3 : un employé ne voit ni paiements, ni factures, ni coordonnées, et ne peut ni payer ni tester un code promo', async () => {
    const cashier = await createEmployee(ownerA, { rolePreset: 'cashier' }, 'm3-caissier');
    const cur = await api('/api/subscriptions/current', { token: cashier.token });
    expect(cur.status).toBe(200);
    expect(cur.body.data.subscription).toBeTruthy(); // bandeaux d'état toujours alimentés
    expect(cur.body.data.transactions).toEqual([]);
    expect(cur.body.data.invoices).toEqual([]);
    expect(cur.body.data.merchantPaymentInfo).toBeNull();

    const ownerCur = await api('/api/subscriptions/current', { token: ownerA });
    expect(ownerCur.body.data.invoices.length).toBeGreaterThan(0);

    const promo = await api('/api/subscriptions/validate-promo', {
      method: 'POST',
      token: cashier.token,
      body: { planCode: 'PRO', billingPeriod: 'monthly', countryCode: 'SN', promoCode: 'TESTCODE' },
    });
    expect(promo.status).toBe(403);
    const pay = await api('/api/subscriptions/transactions', {
      method: 'POST',
      token: cashier.token,
      body: { countryCode: 'SN', planCode: 'PRO', billingPeriod: 'monthly', paymentMethod: 'wave' },
    });
    expect(pay.status).toBe(403);
  });

  it('M1 : un gestionnaire délégué n’attribue ni ne modifie aucun droit et ne touche pas aux comptes de niveau gérant', async () => {
    const delegate = await createEmployee(
      ownerA,
      { permissions: { 'staff:manage': true, 'pos:read': true, 'pos:write': true, 'catalog:read': true } },
      'm1-delegue'
    );
    const otherManager = await createEmployee(ownerA, { permissions: { 'staff:manage': true } }, 'm1-gerant2');

    // Création avec des droits sur mesure : refusée
    const custom = await api('/api/staff', {
      method: 'POST',
      token: delegate.token,
      body: {
        fullName: 'Complice',
        email: `lot1.complice.${Date.now()}@teranga.sn`,
        password: PASSWORD,
        roleName: 'Super caissier (personnalisé)',
        permissions: { 'pos:pay': true, 'cash:write': true },
      },
    });
    expect(custom.status).toBe(403);
    expect(custom.body.error.code).toBe('STAFF_RIGHTS_OWNER_ONLY');

    // Poste prédéfini qui dépasse ses propres droits (caissier : encaissement, caisse) : refusé
    const cashierPreset = await api('/api/staff', {
      method: 'POST',
      token: delegate.token,
      body: { fullName: 'Caissier', email: `lot1.caisse.${Date.now()}@teranga.sn`, password: PASSWORD, rolePreset: 'cashier' },
    });
    expect(cashierPreset.status).toBe(403);
    expect(cashierPreset.body.error.code).toBe('STAFF_RIGHTS_OWNER_ONLY');

    // Poste « propriétaire » : refusé
    const ownerPreset = await api('/api/staff', {
      method: 'POST',
      token: delegate.token,
      body: { fullName: 'Faux patron', email: `lot1.patron.${Date.now()}@teranga.sn`, password: PASSWORD, rolePreset: 'owner' },
    });
    expect(ownerPreset.status).toBe(403);

    // Poste inclus dans ses droits (cuisine ⊄ délégué → refus ; on vérifie un poste réellement inclus)
    const waiterDelegate = await createEmployee(
      ownerA,
      {
        permissions: {
          'staff:manage': true,
          'tables:read': true,
          'qr_orders:read': true,
          'qr_orders:write': true,
          'pos:read': true,
          'pos:write': true,
          'catalog:read': true,
          'customers:read': true,
        },
      },
      'm1-delegue-salle'
    );
    const waiterCreated = await api('/api/staff', {
      method: 'POST',
      token: waiterDelegate.token,
      body: { fullName: 'Serveur créé', email: `lot1.serveur.${Date.now()}@teranga.sn`, password: PASSWORD, rolePreset: 'waiter' },
    });
    expect(waiterCreated.status, JSON.stringify(waiterCreated.body)).toBe(201);
    const waiterId = waiterCreated.body.data.id;

    // Modifier le poste ou les droits d'un employé : refusé ; le nom reste modifiable
    const promote = await api(`/api/staff/${waiterId}`, {
      method: 'PUT',
      token: waiterDelegate.token,
      body: { rolePreset: 'floor_manager' },
    });
    expect(promote.status).toBe(403);
    expect(promote.body.error.code).toBe('STAFF_RIGHTS_OWNER_ONLY');
    const rename = await api(`/api/staff/${waiterId}`, {
      method: 'PUT',
      token: waiterDelegate.token,
      body: { fullName: 'Serveur renommé' },
    });
    expect(rename.status).toBe(200);

    // S'octroyer soi-même tous les droits : refusé
    const selfEscalate = await api(`/api/staff/${delegate.id}`, {
      method: 'PUT',
      token: delegate.token,
      body: { permissions: { all: true } },
    });
    expect(selfEscalate.status).toBe(403);
    expect(selfEscalate.body.error.code).toBe('STAFF_RIGHTS_OWNER_ONLY');

    // Suspendre un autre compte de niveau gérant : refusé
    const suspend = await api(`/api/staff/${otherManager.id}/status`, {
      method: 'POST',
      token: delegate.token,
      body: { isActive: false },
    });
    expect(suspend.status).toBe(403);
    expect(suspend.body.error.code).toBe('OWNER_PROTECTED');

    // Le propriétaire, lui, garde la main sur les droits
    const ownerPromote = await api(`/api/staff/${waiterId}`, {
      method: 'PUT',
      token: ownerA,
      body: { rolePreset: 'cashier' },
    });
    expect(ownerPromote.status).toBe(200);
  });

  it('H2 + L2 : PIN interdit vers un compte gérant, session d’origine révoquée, limitation par terminal', async () => {
    const manager = await createEmployee(ownerA, { permissions: { 'staff:manage': true, 'pos:read': true } }, 'h2-gerant');
    expect((await api(`/api/staff/${manager.id}/pin`, { method: 'POST', token: ownerA, body: { pin: '2580' } })).status).toBe(200);

    const waiters: string[] = [];
    for (let i = 0; i < 3; i++) {
      const w = await createEmployee(ownerA, { rolePreset: 'waiter' }, `h2-serveur${i}`);
      expect((await api(`/api/staff/${w.id}/pin`, { method: 'POST', token: ownerA, body: { pin: `135${i}` } })).status).toBe(200);
      waiters.push(w.id);
    }

    // Terminal tenu par un caissier
    let terminal = (await createEmployee(ownerA, { rolePreset: 'cashier' }, 'h2-terminal')).token;

    // Le compte gérant n'est pas proposé sur le terminal, et la bascule vers lui est refusée même avec le bon PIN
    const staffList = await api('/api/auth/terminal-staff', { token: terminal });
    expect(staffList.status).toBe(200);
    expect(staffList.body.data.some((m: any) => m.id === manager.id)).toBe(false);
    const toManager = await api('/api/auth/pin-switch', {
      method: 'POST',
      token: terminal,
      body: { targetUserId: manager.id, pin: '2580' },
    });
    expect(toManager.status).toBe(403);
    expect(toManager.body.error.code).toBe('PIN_SWITCH_PRIVILEGED_FORBIDDEN');
    const refusedAudit = await adminPoolRef!.query(
      `SELECT COUNT(*)::INT AS n FROM public.audit_logs WHERE company_id = $1 AND action = 'AUTH_PIN_SWITCH_REFUSED' AND record_id = $2`,
      [companyA, manager.id]
    );
    expect(refusedAudit.rows[0].n).toBe(1);

    // Vers le propriétaire : refusé aussi
    const ownerId = (await api('/api/auth/me', { token: ownerA })).body.data;
    const ownerUserId = ownerId?.user?.id || ownerId?.userId || ownerId?.id;
    const toOwner = await api('/api/auth/pin-switch', {
      method: 'POST',
      token: terminal,
      body: { targetUserId: ownerUserId, pin: '0000' },
    });
    expect(toOwner.status).toBe(403);

    // L2 : une bascule réussie révoque la session du terminal précédent
    const ok = await api('/api/auth/pin-switch', {
      method: 'POST',
      token: terminal,
      body: { targetUserId: waiters[0], pin: '1350' },
    });
    expect(ok.status).toBe(200);
    expect((await api('/api/catalog/products', { token: terminal })).status).toBe(401);
    terminal = ok.body.data.token;
    expect((await api('/api/catalog/products', { token: terminal })).status).toBe(200);

    // Limitation par terminal : 10 échecs répartis sur plusieurs comptes (sans déclencher le verrou par compte)
    const attempts: Array<[string, number]> = [
      [waiters[1], 4],
      [waiters[2], 4],
      [waiters[0], 2],
    ];
    for (const [target, n] of attempts) {
      for (let i = 0; i < n; i++) {
        const fail = await api('/api/auth/pin-switch', {
          method: 'POST',
          token: terminal,
          body: { targetUserId: target, pin: '9999' },
        });
        expect(fail.status).toBe(401);
      }
    }
    const lockedTerminal = await api('/api/auth/pin-switch', {
      method: 'POST',
      token: terminal,
      body: { targetUserId: waiters[0], pin: '1350' }, // même le bon PIN
    });
    expect(lockedTerminal.status).toBe(429);
    expect(lockedTerminal.body.error.code).toBe('PIN_TERMINAL_LOCKED');

    // Un autre terminal (autre session) n'est pas bloqué par ce compteur
    const otherTerminal = (await createEmployee(ownerA, { rolePreset: 'cashier' }, 'h2-terminal2')).token;
    const fromOther = await api('/api/auth/pin-switch', {
      method: 'POST',
      token: otherTerminal,
      body: { targetUserId: waiters[1], pin: '1351' },
    });
    expect(fromOther.status).toBe(200);
    // Étape 3 : chaque employé passe par la première connexion (4 opérations argon2 de plus) :
    // ce test crée 5 comptes, d'où un délai plus large quand toute la suite tourne en parallèle.
  }, 90_000);

  it('M2 : un serveur ne lit ni les ventes encaissées des autres, ni le tableau de bord', async () => {
    const ownerSale = await expressSale(ownerA);
    expect(ownerSale.status).toBe(201);
    const ownerSaleId = await saleIdByInvoice(ownerSale.body.data.receiptHeader.invoiceNumber);

    const waiter = await createEmployee(ownerA, { rolePreset: 'waiter' }, 'm2-serveur');
    const pending = await api('/api/sales', { method: 'POST', token: waiter.token, body: {} });
    expect(pending.status).toBe(201);
    const pendingId = pending.body.data.id;

    // Tableau de bord (chiffre d'affaires) : refusé
    expect((await api('/api/sales/dashboard-metrics', { token: waiter.token })).status).toBe(403);

    // Liste : ses tickets en cours, pas la vente encaissée du propriétaire
    const list = await api('/api/sales?limit=200', { token: waiter.token });
    expect(list.status).toBe(200);
    const ids = list.body.data.map((s: any) => s.id);
    expect(ids).toContain(pendingId);
    expect(ids).not.toContain(ownerSaleId);
    expect(list.body.data.every((s: any) => s.status === 'pending')).toBe(true);

    // Accès direct par identifiant (détail, ticket) : 404
    expect((await api(`/api/sales/${ownerSaleId}`, { token: waiter.token })).status).toBe(404);
    expect((await api(`/api/sales/${ownerSaleId}/receipt`, { token: waiter.token })).status).toBe(404);
    expect((await api(`/api/sales/${pendingId}`, { token: waiter.token })).status).toBe(200);

    // Un caissier (encaissement) garde la vue complète
    const cashier = await createEmployee(ownerA, { rolePreset: 'cashier' }, 'm2-caissier');
    expect((await api(`/api/sales/${ownerSaleId}`, { token: cashier.token })).status).toBe(200);
    expect((await api(`/api/sales/${ownerSaleId}/receipt`, { token: cashier.token })).status).toBe(200);
    // … mais pas le tableau de bord
    expect((await api('/api/sales/dashboard-metrics', { token: cashier.token })).status).toBe(403);
    expect((await api('/api/sales/dashboard-metrics', { token: ownerA })).status).toBe(200);
  });

  it('M2 : prix de revient, PMP et valorisation masqués sans le droit dédié ; jamais écrasés à l’aveugle', async () => {
    const waiter = await createEmployee(ownerA, { rolePreset: 'waiter' }, 'm2-cout-serveur');
    const products = await api('/api/catalog/products', { token: waiter.token });
    const p = products.body.data.find((x: any) => x.id === productId);
    expect(p.cost_price).toBeNull();
    expect(Number(p.selling_price)).toBe(1500);

    const ownerView = (await api('/api/catalog/products', { token: ownerA })).body.data.find((x: any) => x.id === productId);
    expect(Number(ownerView.cost_price)).toBe(700);

    // Un éditeur du catalogue sans droit « coûts » ne peut pas modifier le coût (il est conservé)
    const editor = await createEmployee(ownerA, { permissions: { 'catalog:read': true, 'catalog:write': true } }, 'm2-editeur');
    const put = await api(`/api/catalog/products/${productId}`, {
      method: 'PUT',
      token: editor.token,
      body: { sellingPrice: 1500, costPrice: 1 },
    });
    expect(put.status).toBe(200);
    expect(put.body.data.cost_price).toBeNull();
    const after = (await api('/api/catalog/products', { token: ownerA })).body.data.find((x: any) => x.id === productId);
    expect(Number(after.cost_price)).toBe(700);

    // Stocks : PMP et valorisation masqués pour la cuisine, visibles pour le gestionnaire de stock
    const kitchen = await createEmployee(ownerA, { rolePreset: 'kitchen' }, 'm2-cuisine');
    const summary = await api('/api/inventory/summary', { token: kitchen.token });
    expect(summary.status).toBe(200);
    expect(summary.body.data.total_inventory_valuation).toBeNull();
    const levels = await api('/api/inventory/levels', { token: kitchen.token });
    expect(levels.status).toBe(200);
    for (const lv of levels.body.data) {
      expect(lv.pmp).toBeNull();
      expect(lv.stock_valuation).toBeNull();
    }
    const stockManager = await createEmployee(ownerA, { rolePreset: 'stock_manager' }, 'm2-stock');
    const smSummary = await api('/api/inventory/summary', { token: stockManager.token });
    expect(smSummary.body.data.total_inventory_valuation).not.toBeNull();
    const smProducts = (await api('/api/catalog/products', { token: stockManager.token })).body.data;
    expect(Number(smProducts.find((x: any) => x.id === productId).cost_price)).toBe(700);
  });

  it('M4 : remise plafonnée à 10 % pour le caissier ; au-delà, validation d’un gérant', async () => {
    const cashier = await createEmployee(ownerA, { rolePreset: 'cashier' }, 'm4-remise');

    // 20 % : refusé, et aucune vente n'est enregistrée
    const before = await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.sales WHERE company_id = $1`, [companyA]);
    const tooMuch = await expressSale(cashier.token, 600);
    expect(tooMuch.status).toBe(403);
    expect(tooMuch.body.error.code).toBe('DISCOUNT_APPROVAL_REQUIRED');
    const afterRefused = await adminPoolRef!.query(`SELECT COUNT(*)::INT AS n FROM public.sales WHERE company_id = $1`, [companyA]);
    expect(afterRefused.rows[0].n).toBe(before.rows[0].n);

    // 10 % : autorisé
    expect((await expressSale(cashier.token, 300)).status).toBe(201);

    // Contournement par le parcours en plusieurs étapes (création, remise, paiement) : refusé aussi
    const draft = await api('/api/sales', { method: 'POST', token: cashier.token, body: {} });
    const draftId = draft.body.data.id;
    expect((await api(`/api/sales/${draftId}/items`, { method: 'POST', token: cashier.token, body: { productId, quantity: 2 } })).status).toBe(201);
    // Ticket ouvert : le caissier ne peut pas enregistrer la remise au-delà de son plafond…
    const putStep = await api(`/api/sales/${draftId}`, { method: 'PUT', token: cashier.token, body: { discountAmount: 1500 } });
    expect(putStep.status).toBe(403);
    expect(putStep.body.error.code).toBe('DISCOUNT_APPROVAL_REQUIRED');
    // …et si un compte autorisé l'a posée, le caissier ne peut pas pour autant l'encaisser
    expect((await api(`/api/sales/${draftId}`, { method: 'PUT', token: ownerA, body: { discountAmount: 1500 } })).status).toBe(200);
    const payStep = await api(`/api/sales/${draftId}/payments`, {
      method: 'POST',
      token: cashier.token,
      body: { amount: 1500, paymentMethod: 'cash' },
    });
    expect(payStep.status).toBe(403);
    expect(payStep.body.error.code).toBe('DISCOUNT_APPROVAL_REQUIRED');
    const completeStep = await api(`/api/sales/${draftId}/complete`, { method: 'POST', token: cashier.token, body: {} });
    expect(completeStep.status).toBe(403);
    const checkoutStep = await api(`/api/sales/${draftId}/checkout-express`, {
      method: 'POST',
      token: cashier.token,
      body: { paymentMethod: 'cash', amount: 1500, tenderedAmount: 1500 },
    });
    expect(checkoutStep.status).toBe(403);

    // Le propriétaire (ou un compte doté du droit de dépassement) finalise la remise
    const ownerCheckout = await api(`/api/sales/${draftId}/checkout-express`, {
      method: 'POST',
      token: ownerA,
      body: { paymentMethod: 'cash', amount: 1500, tenderedAmount: 1500 },
    });
    expect(ownerCheckout.status).toBe(200);
    const override = await createEmployee(
      ownerA,
      { permissions: { 'pos:read': true, 'pos:write': true, 'pos:pay': true, 'sales:discount_override': true } },
      'm4-depassement'
    );
    expect((await expressSale(override.token, 900)).status).toBe(201);
  });

  it('M4 : annuler une vente encaissée (remboursement) est réservé au propriétaire / gérant, avec motif tracé', async () => {
    const cashier = await createEmployee(ownerA, { rolePreset: 'cashier' }, 'm4-annul');

    // Vente non encaissée : le caissier peut l'annuler (avec motif)
    const draft = await api('/api/sales', { method: 'POST', token: cashier.token, body: {} });
    expect((await api(`/api/sales/${draft.body.data.id}/cancel`, { method: 'POST', token: cashier.token, body: { reason: 'Client parti' } })).status).toBe(200);

    // Vente encaissée : refus pour le caissier
    const sale = await expressSale(cashier.token);
    expect(sale.status).toBe(201);
    const saleId = await saleIdByInvoice(sale.body.data.receiptHeader.invoiceNumber);
    const refused = await api(`/api/sales/${saleId}/cancel`, { method: 'POST', token: cashier.token, body: { reason: 'Je rembourse' } });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('SALE_REFUND_FORBIDDEN');
    const still = await adminPoolRef!.query(`SELECT status FROM public.sales WHERE id = $1`, [saleId]);
    expect(still.rows[0].status).toBe('completed');

    // Motif obligatoire, même pour le propriétaire
    expect((await api(`/api/sales/${saleId}/cancel`, { method: 'POST', token: ownerA, body: { reason: '' } })).status).toBe(400);

    // Propriétaire : remboursement accepté et tracé
    const ok = await api(`/api/sales/${saleId}/cancel`, { method: 'POST', token: ownerA, body: { reason: 'Plat renvoyé en cuisine' } });
    expect(ok.status).toBe(200);
    expect(ok.body.data.status).toBe('cancelled');

    // Compte auquel le propriétaire a attribué le droit de remboursement : accepté
    const refunder = await createEmployee(
      ownerA,
      { permissions: { 'pos:read': true, 'pos:write': true, 'pos:pay': true, 'sales:refund': true } },
      'm4-rembourseur'
    );
    const sale2 = await expressSale(cashier.token);
    const sale2Id = await saleIdByInvoice(sale2.body.data.receiptHeader.invoiceNumber);
    expect((await api(`/api/sales/${sale2Id}/cancel`, { method: 'POST', token: refunder.token, body: { reason: 'Erreur de caisse' } })).status).toBe(200);
  });

  it('L1 : un jeton valide dont la session n’existe plus en base n’ouvre aucun accès', async () => {
    // Les routes métier passent par le contexte de session signé en base (déjà bloquant) ; le repli
    // sur les droits du jeton concernait les routes servies par la connexion d'administration
    // (équipe, abonnement, terminal) : ce sont elles qu'on vérifie ici.
    const emp = await createEmployee(ownerA, { permissions: { 'staff:manage': true, 'pos:read': true } }, 'l1');
    expect((await api('/api/staff', { token: emp.token })).status).toBe(200);
    expect((await api('/api/subscriptions/current', { token: emp.token })).status).toBe(200);
    await adminPoolRef!.query(`DELETE FROM public.user_sessions WHERE user_id = $1`, [emp.id]);
    expect((await api('/api/staff', { token: emp.token })).status).toBe(401);
    expect((await api('/api/subscriptions/current', { token: emp.token })).status).toBe(401);
    expect((await api('/api/auth/terminal-staff', { token: emp.token })).status).toBe(401);
    expect((await api('/api/catalog/products', { token: emp.token })).status).toBe(401);
  });

  it('L6 : un échec de connexion est journalisé sur une entreprise déterministe (jamais « la première venue »)', async () => {
    const c = await register('L6');
    const userRes = await adminPoolRef!.query(`SELECT id FROM public.users WHERE LOWER(email) = LOWER($1)`, [c.email]);
    const userId = userRes.rows[0].id;
    // Le même compte est aussi rattaché (plus tard) à l'entreprise A.
    const roleA = await adminPoolRef!.query(`SELECT id FROM public.roles WHERE company_id = $1 ORDER BY created_at LIMIT 1`, [companyA]);
    await adminPoolRef!.query(
      `INSERT INTO public.company_users (company_id, user_id, role_id, is_active, joined_at)
       VALUES ($1, $2, $3, TRUE, NOW() + INTERVAL '1 hour')`,
      [companyA, userId, roleA.rows[0].id]
    );
    const failedIn = async () => {
      const r = await adminPoolRef!.query(
        `SELECT company_id FROM public.audit_logs WHERE user_id = $1 AND action = 'AUTH_LOGIN_FAILED' ORDER BY created_at DESC, id DESC LIMIT 1`,
        [userId]
      );
      return r.rows[0]?.company_id;
    };
    // Sans entreprise demandée : entreprise d'origine (rattachement le plus ancien).
    expect((await api('/api/auth/login', { method: 'POST', body: { email: c.email, password: 'MauvaisMotDePasse!1' } })).status).toBe(401);
    expect(await failedIn()).toBe(c.companyId);
    // Avec une entreprise demandée à laquelle le compte est rattaché : celle-ci.
    expect(
      (await api('/api/auth/login', { method: 'POST', body: { email: c.email, password: 'MauvaisMotDePasse!2', companyId: companyA } })).status
    ).toBe(401);
    expect(await failedIn()).toBe(companyA);
  });
});

describe('Lot 1 / étape 1 — fiabilisation des migrations', () => {
  it('/health expose la version du schéma et le nombre de migrations', async () => {
    const { listMigrationFiles } = await import('../src/db/migrate.js');
    const files = listMigrationFiles();
    const h = await api('/health');
    expect(h.status).toBe(200);
    expect(h.body.schemaStatus).toBe('ok');
    expect(h.body.schemaVersion).toBe(files[files.length - 1]);
    expect(h.body.migrationsApplied).toBe(files.length);
    expect(h.body.migrationsExpected).toBe(files.length);
    expect(h.body.pendingMigrations).toEqual([]);
  });

  it('une migration intermédiaire manquante est détectée (et pas seulement la dernière)', async () => {
    const { inspectMigrationState, listMigrationFiles } = await import('../src/db/migrate.js');
    const files = listMigrationFiles();
    const middle = files[Math.floor(files.length / 2)];
    const saved = await adminPoolRef!.query(`SELECT filename, checksum_sha256, applied_at FROM public.schema_migrations WHERE filename = $1`, [middle]);
    await adminPoolRef!.query(`DELETE FROM public.schema_migrations WHERE filename = $1`, [middle]);
    try {
      const state = await inspectMigrationState(adminPoolRef!);
      expect(state.pending).toEqual([middle]);
      // L'ancienne vérification (dernière migration seulement) l'aurait jugée à jour :
      expect(state.recorded).toContain(files[files.length - 1]);
    } finally {
      const r = saved.rows[0];
      await adminPoolRef!.query(
        `INSERT INTO public.schema_migrations (filename, checksum_sha256, applied_at) VALUES ($1, $2, $3)`,
        [r.filename, r.checksum_sha256, r.applied_at]
      );
    }
    expect((await inspectMigrationState(adminPoolRef!)).pending).toEqual([]);
  });

  it('une migration déjà appliquée puis modifiée est détectée et bloque l’application', async () => {
    const { applyMigrations, inspectMigrationState, listMigrationFiles } = await import('../src/db/migrate.js');
    const target = listMigrationFiles()[0];
    const saved = await adminPoolRef!.query(`SELECT checksum_sha256 FROM public.schema_migrations WHERE filename = $1`, [target]);
    await adminPoolRef!.query(`UPDATE public.schema_migrations SET checksum_sha256 = $2 WHERE filename = $1`, [target, '0'.repeat(64)]);
    try {
      const state = await inspectMigrationState(adminPoolRef!, { verifyChecksums: true });
      expect(state.checksumMismatches).toEqual([target]);
      await expect(applyMigrations(adminPoolRef!)).rejects.toThrow(/Somme de contrôle modifiée/);
    } finally {
      await adminPoolRef!.query(`UPDATE public.schema_migrations SET checksum_sha256 = $2 WHERE filename = $1`, [
        target,
        saved.rows[0].checksum_sha256,
      ]);
    }
    expect((await inspectMigrationState(adminPoolRef!, { verifyChecksums: true })).checksumMismatches).toEqual([]);
  });

  it('le contrôle de l’hôte d’administration distingue hôte direct et pooler sans exposer l’URL', async () => {
    const { classifyConnectionHost } = await import('../src/db/pool.js');
    expect(classifyConnectionHost('postgresql://u:secret@ep-exemple-123456-pooler.eu-central-1.aws.neon.tech/db?sslmode=require')).toBe('pooler');
    expect(classifyConnectionHost('postgresql://u:secret@ep-exemple-123456.eu-central-1.aws.neon.tech/db?sslmode=require')).toBe('direct');
    expect(classifyConnectionHost('postgresql://u:secret@localhost:5432/db')).toBe('local');
    expect(classifyConnectionHost('pas une url')).toBe('invalid');
    expect(classifyConnectionHost(undefined)).toBe('invalid');
  });
});

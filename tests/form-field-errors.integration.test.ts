import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';
import { hostRequest } from './helpers/admin-session.js';

// Étape 3 (E2) : première connexion d'un compte au mot de passe provisoire (voir le module).
const api = withFirstLogin(apiRaw);

/**
 * Erreurs rattachées aux champs de formulaire.
 *
 * - 401 : un refus d'identifiants (INVALID_CREDENTIALS) se distingue d'une session perdue
 *   (SESSION_EXPIRED / AUTH_REQUIRED), pour n'afficher « session expirée » qu'à bon escient ;
 * - connexion et mot de passe oublié : réponses neutres (aucune énumération des comptes) ;
 * - `fields: [{ field, message }]` ajouté aux réponses d'erreur, en français, sans changer `error`.
 */

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
let owner = { token: '', email: '', companyId: '' };
const PASSWORD = 'MotDePasseChamps!2026';

async function apiRaw(urlPath: string, opts: { method?: string; token?: string; body?: any } = {}) {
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

const fieldOf = (body: any, name: string) => (body?.fields || []).find((f: any) => f.field === name)?.message;

let seq = 0;
async function register(label: string, overrides: Record<string, unknown> = {}) {
  seq += 1;
  const email = `champs.${label}.${Date.now()}.${seq}@teranga.sn`;
  return {
    email,
    res: await api('/api/auth/register', {
      method: 'POST',
      body: {
        companyName: `Restaurant Champs ${label}`,
        businessType: 'restaurant',
        currency: 'XOF',
        countryCode: 'SN',
        email,
        password: PASSWORD,
        fullName: `Propriétaire ${label}`,
        acceptTerms: true,
        ...overrides,
      },
    }),
  };
}

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-champs-'));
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
  const r = await register('proprio');
  expect(r.res.status).toBe(201);
  owner = { token: r.res.body.data.token, email: r.email, companyId: r.res.body.data.companyId };
}, 90_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('401 : refus d’identifiants ≠ session expirée', () => {
  it('mauvais mot de passe et compte inconnu : réponse identique, neutre, rattachée au champ mot de passe', async () => {
    const wrong = await api('/api/auth/login', { method: 'POST', body: { email: owner.email, password: 'PasLeBon!2026' } });
    const unknown = await api('/api/auth/login', { method: 'POST', body: { email: 'personne.inconnue@teranga.sn', password: 'PasLeBon!2026' } });
    for (const r of [wrong, unknown]) {
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('INVALID_CREDENTIALS');
      expect(r.body.error).toBe('Identifiants invalides'); // forme historique conservée
      expect(r.body.fields).toEqual([{ field: 'password', message: 'E-mail ou mot de passe incorrect.' }]);
    }
    expect(unknown.body).toEqual(wrong.body); // aucune différence qui révélerait l'existence du compte
  });

  it('route protégée sans session : AUTH_REQUIRED ; session révoquée : SESSION_EXPIRED', async () => {
    const anon = await api('/api/catalog/products');
    expect(anon.status).toBe(401);
    expect(anon.body.code).toBe('AUTH_REQUIRED');

    const login = await api('/api/auth/login', { method: 'POST', body: { email: owner.email, password: PASSWORD } });
    expect(login.status).toBe(200);
    const token = login.body.data.token;
    expect((await api('/api/catalog/products', { token })).status).toBe(200);
    expect((await api('/api/auth/logout', { method: 'POST', token })).status).toBe(200);
    const revoked = await api('/api/catalog/products', { token });
    expect(revoked.status).toBe(401);
    expect(revoked.body.code).toBe('SESSION_EXPIRED');
  });

  it('Super-Admin : mauvais identifiants rattachés au mot de passe, message neutre', async () => {
    // Super-Admin lot 1 : la connexion d'administration n'existe que sur son domaine.
    const r = await hostRequest(baseUrl, '/api/admin/auth/login', { method: 'POST', body: { email: 'personne@teranga.sn', password: 'PasLeBon!2026' } });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('INVALID_ADMIN_CREDENTIALS');
    expect(fieldOf(r.body, 'password')).toBe('E-mail ou mot de passe incorrect.');
  });
});

describe('Erreurs rattachées aux champs, en français', () => {
  it('inscription : e-mail invalide et mot de passe trop court → un message par champ', async () => {
    const r = await register('invalide', { email: 'pas-un-email', password: 'court', fullName: 'X' });
    expect(r.res.status).toBe(400);
    expect(r.res.body.code).toBe('VALIDATION_ERROR');
    expect(fieldOf(r.res.body, 'email')).toBe('Adresse e-mail invalide (ex. nom@domaine.com).');
    expect(fieldOf(r.res.body, 'password')).toBe('Au moins 8 caractères.');
    expect(fieldOf(r.res.body, 'fullName')).toBe('Au moins 2 caractères.');
    expect(Array.isArray(r.res.body.issues)).toBe(true); // forme historique conservée
  });

  it('inscription : e-mail déjà utilisé → rattaché au champ e-mail (statut 422 historique conservé)', async () => {
    const r = await register('doublon', { email: owner.email });
    expect(r.res.status).toBe(422);
    expect(fieldOf(r.res.body, 'email')).toBe('Un compte existe déjà avec cette adresse e-mail.');
  });

  it('inscription : conditions non acceptées → champ acceptTerms', async () => {
    const r = await register('cgu', { acceptTerms: false });
    expect(r.res.status).toBe(400);
    expect(fieldOf(r.res.body, 'acceptTerms')).toMatch(/Conditions Générales/);
  });

  it('mot de passe oublié : même réponse neutre pour un compte existant ou non', async () => {
    const known = await api('/api/auth/forgot-password', { method: 'POST', body: { email: owner.email } });
    const unknown = await api('/api/auth/forgot-password', { method: 'POST', body: { email: 'inconnu.total@teranga.sn' } });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(unknown.body.message).toBe(known.body.message);
    const bad = await api('/api/auth/forgot-password', { method: 'POST', body: { email: 'pas-un-email' } });
    expect(bad.status).toBe(400);
    expect(fieldOf(bad.body, 'email')).toBe('Adresse e-mail invalide (ex. nom@domaine.com).');
  });

  it('catégorie : nom en double → champ name ; produit : prix négatif → champ sellingPrice', async () => {
    const first = await api('/api/catalog/categories', { method: 'POST', token: owner.token, body: { name: 'Boissons Champs' } });
    expect(first.status).toBe(201);
    const dup = await api('/api/catalog/categories', { method: 'POST', token: owner.token, body: { name: 'Boissons Champs' } });
    expect(dup.status).toBe(409);
    // Lot A (point 8) : message nommant la catégorie existante.
    expect(fieldOf(dup.body, 'name')).toBe('La catégorie Boissons Champs existe déjà.');

    const neg = await api('/api/catalog/products', {
      method: 'POST',
      token: owner.token,
      body: { name: 'Jus test', productType: 'finished_good', unit: 'verre', sellingPrice: -5, costPrice: 0, inventoryTracking: 'none' },
    });
    expect(neg.status).toBe(400);
    expect(fieldOf(neg.body, 'sellingPrice')).toBe('Saisissez un nombre positif ou nul.');
  });

  it('employé : e-mail déjà utilisé → champ email ; PIN mal formé → champ pin', async () => {
    await adminPoolRef!.query(`UPDATE public.company_subscriptions SET custom_max_users = 500`);
    const dup = await api('/api/staff', {
      method: 'POST',
      token: owner.token,
      body: { fullName: 'Fatou Sarr', email: owner.email, password: PASSWORD, rolePreset: 'cashier' },
    });
    expect([400, 409]).toContain(dup.status);
    expect(fieldOf(dup.body, 'email')).toBeTruthy();

    const email = `champs.caissier.${Date.now()}@teranga.sn`;
    const created = await api('/api/staff', {
      method: 'POST',
      token: owner.token,
      body: { fullName: 'Awa Ndiaye', email, password: PASSWORD, rolePreset: 'cashier' },
    });
    expect(created.status).toBe(201);
    const pin = await api(`/api/staff/${created.body.data.id}/pin`, { method: 'POST', token: owner.token, body: { pin: '12a' } });
    expect(pin.status).toBe(400);
    expect(fieldOf(pin.body, 'pin')).toBeTruthy();
  });

  it('remise au-delà du plafond (caissier) → champ discountAmount', async () => {
    const prod = await api('/api/catalog/products', {
      method: 'POST',
      token: owner.token,
      body: { name: 'Yassa Champs', productType: 'finished_good', unit: 'portion', sellingPrice: 1500, costPrice: 700, inventoryTracking: 'none' },
    });
    expect(prod.status).toBe(201);
    const email = `champs.remise.${Date.now()}@teranga.sn`;
    expect(
      (await api('/api/staff', { method: 'POST', token: owner.token, body: { fullName: 'Caissier Remise', email, password: PASSWORD, rolePreset: 'cashier' } })).status
    ).toBe(201);
    const login = await api('/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
    const cashier = login.body.data.token;
    await api('/api/cash/sessions/open', { method: 'POST', token: owner.token, body: { openingAmount: 5000 } });
    const r = await api('/api/sales/express', {
      method: 'POST',
      token: cashier,
      body: { items: [{ productId: prod.body.data.id, quantity: 2 }], discountAmount: 900, paymentMethod: 'cash', amount: 5000, tenderedAmount: 5000 },
    });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('DISCOUNT_APPROVAL_REQUIRED'); // forme historique conservée
    expect(fieldOf(r.body, 'discountAmount')).toMatch(/validation d'un gérant/);
  });

  it('commande par QR Code : nom ou téléphone exigés par l’établissement → champ customerName / customerPhone', async () => {
    const prod = await api('/api/catalog/products', {
      method: 'POST',
      token: owner.token,
      body: { name: 'Bissap QR', productType: 'finished_good', inventoryTracking: 'none', sellingPrice: 500, costPrice: 100, unit: 'verre' },
    });
    expect(prod.status).toBe(201);
    expect((await api('/api/qr/settings', { token: owner.token })).status).toBe(200);
    const tables = await api('/api/qr/tables', { token: owner.token });
    const qrToken = String(tables.body.data.find((t: any) => t.public_menu_path)?.public_menu_path || '').split('/').pop();
    expect(qrToken).toBeTruthy();
    // Réglage non exposé dans l'interface : positionné directement dans la base de test (PGlite)
    await adminPoolRef!.query(
      `UPDATE public.qr_menu_settings SET require_customer_name = true, require_customer_phone = true WHERE company_id = $1`,
      [owner.companyId]
    );
    const order = (extra: Record<string, unknown>) =>
      api(`/api/public/qr/menu/${qrToken}/orders`, {
        method: 'POST',
        body: { orderType: 'dine_in', items: [{ productId: prod.body.data.id, quantity: 1 }], ...extra },
      });
    const noName = await order({ customerName: '  ', customerPhone: '+221770000000' });
    expect(noName.status).toBe(400);
    expect(noName.body.error.code).toBe('CUSTOMER_NAME_REQUIRED'); // forme historique conservée
    expect(noName.body.fields).toEqual([{ field: 'customerName', message: expect.stringMatching(/votre nom/) }]);
    const noPhone = await order({ customerName: 'Awa' });
    expect(noPhone.body.error.code).toBe('CUSTOMER_PHONE_REQUIRED');
    expect(fieldOf(noPhone.body, 'customerPhone')).toMatch(/téléphone/);
    const ok = await order({ customerName: 'Awa', customerPhone: '+221770000000' });
    expect(ok.status).toBe(201);
    expect(ok.body.fields).toBeUndefined();
  });
});

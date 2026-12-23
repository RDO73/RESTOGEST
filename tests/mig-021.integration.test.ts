import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { withFirstLogin } from './helpers/first-login.js';

/**
 * Migration 021 (textes de l'abonnement en mots simples), Sénégal (FCFA) et Guinée (GNF).
 *
 *  MIG-021-PAY   noms des moyens proposés aujourd'hui renommés ; aucun moyen ajouté, retiré, activé ou désactivé
 *  MIG-021-ACC   consigne Wave en mots simples avec le numéro enregistré inchangé ; compte Orange Money Guinée
 *  MIG-021-PLAN  avantages (« highlights ») réécrits ; prix GNF, réglages, noms des formules inchangés
 *  MIG-021-RB    retour arrière exact, puis réapplication
 */
let server: Server;
let baseUrl: string;
let tempDataDir: string | null = null;
let adminPoolRef: IDbPool | null = null;
let appPoolRef: IDbPool | null = null;
let applyMigrationsRef: ((pool: IDbPool) => Promise<unknown>) | null = null;
const PASSWORD = 'MotDePasseMig021!2026';
const DIR = path.resolve(__dirname, '../src/schema/migrations');
const SQL = fs.readFileSync(path.join(DIR, '021_plain_texts_subscription.sql'), 'utf8');
const ROLLBACK = fs.readFileSync(path.join(DIR, 'rollback_021_plain_texts_subscription.sql'), 'utf8');

async function apiRaw(urlPath: string, opts: { method?: string; token?: string; body?: any } = {}) {
  const headers: Record<string, string> = { 'User-Agent': 'Mig021-Test/1.0' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body, text };
}
const api = withFirstLogin(apiRaw);
const owners: Record<'SN' | 'GN', string> = {} as any;
const q = async (sql: string, p: unknown[] = []) => (await adminPoolRef!.query(sql, p)).rows as any[];

// Avantages tels qu'enregistrés dans la vraie base (lus le 23/12/2026 par la grille publique)
const PROD_FEATURES: Record<string, any> = {
  ESSENTIEL: { whatsapp: true, floor_plan: false, gnf_yearly: 2250000, highlights: ['Caisse POS tactile illimitée', 'Gestion des stocks & alertes ruptures', 'Rapport Z de caisse exportable', 'Support standard WhatsApp'], gnf_monthly: 225000, max_registers: 1 },
  PRO: { whatsapp: true, floor_plan: true, gnf_yearly: 4350000, highlights: ['Plan de salle visuel (Tables, Terrasse, Comptoir)', 'Livraison & Récap automatique WhatsApp', 'Fiches recettes anti-coulage & coût PMP', 'Paiements Wave, Orange Money & Carte'], gnf_monthly: 435000, recommended: true, max_registers: 5 },
  ENTREPRISE: { whatsapp: true, floor_plan: true, gnf_yearly: 8850000, highlights: ['Postes et serveurs illimités', "Journal d'audit bancaire & contrôle coûts", 'Onboarding équipe sur site / visio', 'Assistance prioritaire 7j/7 Dakar & Conakry'], gnf_monthly: 885000, vip_support: true, max_registers: 99 },
};

const methods = () => q(`SELECT country_code, method_code, method_label, is_active FROM public.saas_country_payment_methods WHERE country_code IN ('SN','GN') ORDER BY 1, 2, 3`);
const accounts = () => q(`SELECT country_code, provider_code, method_code, account_label, merchant_number_or_iban, currency_code, instructions, is_active FROM public.saas_reception_accounts WHERE country_code IN ('SN','GN') ORDER BY 1, 2, 3`);
const plans = () => q(`SELECT code, name, monthly_price::TEXT, quarterly_price::TEXT, semiannual_price::TEXT, yearly_price::TEXT, setup_fee::TEXT, max_users, max_tables, max_products, max_locations, features FROM public.subscription_plans WHERE code IN ('ESSENTIEL','PRO','ENTREPRISE') ORDER BY code`);

beforeAll(async () => {
  if (process.env.RUN_INTEGRATION_ON_POSTGRES !== 'true') {
    process.env.DATABASE_TYPE = 'embedded';
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-mig021-'));
    process.env.PGLITE_DATA_DIR = tempDataDir;
  }
  const [{ app }, { adminPool, appPool }, { applyMigrations }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
  ]);
  adminPoolRef = adminPool;
  appPoolRef = appPool;
  applyMigrationsRef = applyMigrations as any;
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${(server.address() as any).port}`;
      resolve();
    });
  });
  for (const c of ['SN', 'GN'] as const) {
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: { companyName: `Mig 021 ${c}`, businessType: 'restaurant', currency: c === 'SN' ? 'XOF' : 'GNF', countryCode: c, email: `mig021_${c}_${Date.now()}@teranga.sn`, password: PASSWORD, fullName: `Propriétaire ${c}`, acceptTerms: true, tableCount: 2 },
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    owners[c] = reg.body.data.token;
  }
  // Crée les formules comme au premier affichage de la grille
  expect((await api('/api/subscriptions/plans/public')).status).toBe(200);
}, 180_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await appPoolRef?.end().catch(() => {});
  await adminPoolRef?.end().catch(() => {});
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('MIG-021-PAY', () => {
  it('Sénégal : Wave, Orange Money, Carte bancaire ; Guinée : Orange Money, Carte bancaire, Virement / Chèque ; rien d’autre ne bouge', async () => {
    const m = await methods();
    const active = (c: string) => m.filter((x) => x.country_code === c && x.is_active).map((x) => x.method_label).sort();
    expect(active('SN')).toEqual(['Carte bancaire', 'Orange Money', 'Wave']);
    expect(active('GN')).toEqual(['Carte bancaire', 'Orange Money', 'Virement / Chèque']);
    // Les moyens non proposés aujourd'hui restent non proposés, avec leur ancien nom
    const inactive = m.filter((x) => !x.is_active).map((x) => `${x.country_code}:${x.method_code}:${x.method_label}`);
    expect(inactive).toEqual(expect.arrayContaining(['SN:free_money:Free Money Sénégal', 'GN:mtn_momo:MTN MoMo Guinée']));
    expect(inactive.some((x) => x.includes('cash'))).toBe(false);
    for (const c of ['SN', 'GN'] as const) {
      const r = await api('/api/subscriptions/current', { token: owners[c] });
      expect(r.status).toBe(200);
      const labels = (r.body.data.countryPaymentMethods || []).map((x: any) => x.method_label).sort();
      expect(labels).toEqual(c === 'SN' ? ['Carte bancaire', 'Orange Money', 'Wave'] : ['Carte bancaire', 'Orange Money', 'Virement / Chèque']);
    }
  });
});

describe('MIG-021-ACC', () => {
  it('Wave : numéro enregistré inchangé et repris dans la consigne ; Guinée : compte Orange Money avec sa consigne', async () => {
    const a = await accounts();
    const wave = a.find((x) => x.country_code === 'SN' && x.method_code === 'wave');
    expect(wave.merchant_number_or_iban).toBe('+221788979342');
    expect(wave.account_label).toBe('Compte Wave MyRestoGest');
    expect(wave.instructions).toBe('Envoyez le montant exact en FCFA au +221 78 897 93 42 avec Wave, puis recopiez le numéro de la transaction reçu par SMS. MyRestoGest vérifie votre paiement, puis active votre abonnement.');
    const om = a.filter((x) => x.country_code === 'GN');
    expect(om).toHaveLength(1);
    expect(om[0]).toMatchObject({ method_code: 'orange_money', merchant_number_or_iban: '+224621054498', currency_code: 'GNF', account_label: 'Compte Orange Money MyRestoGest', is_active: true });
    expect(om[0].instructions).toBe('Envoyez le montant exact en GNF au +224 621 05 44 98 avec Orange Money, puis recopiez le numéro de la transaction reçu par SMS. MyRestoGest vérifie votre paiement, puis active votre abonnement.');
    const gn = await api('/api/subscriptions/current', { token: owners.GN });
    expect((gn.body.data.countryReceptionAccounts || []).map((x: any) => x.merchant_number_or_iban)).toEqual(['+224621054498']);
    const sn = await api('/api/subscriptions/current', { token: owners.SN });
    expect((sn.body.data.countryReceptionAccounts || []).map((x: any) => x.merchant_number_or_iban)).toEqual(['+221788979342']);
  });
});

describe('MIG-021-PLAN et MIG-021-RB', () => {
  it('avantages réécrits sur la forme de la vraie base, prix et réglages gardés ; retour arrière exact puis réapplication', async () => {
    // Formules dans l'état de la vraie base (avantages dans « highlights »)
    for (const [code, f] of Object.entries(PROD_FEATURES)) {
      await q(`UPDATE public.subscription_plans SET features = $1::jsonb WHERE code = $2`, [JSON.stringify(f), code]);
    }
    const plansBefore = await plans();
    const methodsBefore = await methods();
    const counts = async () => (await q(`SELECT (SELECT COUNT(*) FROM public.company_subscriptions)::INT s, (SELECT COUNT(*) FROM public.saas_subscription_transactions)::INT t, (SELECT COUNT(*) FROM public.audit_logs)::INT a`))[0];
    const countsBefore = await counts();

    // Retour arrière : anciens textes partout, compte Orange Money retiré, ligne de migration retirée
    await (adminPoolRef as any).exec(ROLLBACK);
    const m0 = await methods();
    expect(m0.filter((x) => x.is_active && x.country_code === 'SN').map((x) => x.method_label).sort()).toEqual(['Carte Bancaire UBA / Visa', 'Orange Money Sénégal', 'Wave Sénégal (Compte +221 78 897 93 42)']);
    expect(m0.filter((x) => x.is_active && x.country_code === 'GN').map((x) => x.method_label).sort()).toEqual(['Carte Bancaire UBA / Visa', 'Orange Money Guinée', 'Virement / Solution Mobile Locale Guinée']);
    const a0 = await accounts();
    expect(a0.filter((x) => x.country_code === 'GN')).toHaveLength(0);
    expect(a0.find((x) => x.country_code === 'SN').instructions).toMatch(/^Envoyez le montant exact en XOF .*Super-Administrateur\.$/);
    expect((await q(`SELECT 1 FROM public.schema_migrations WHERE filename = '021_plain_texts_subscription.sql'`))).toHaveLength(0);
    expect((await plans()).map((p) => p.features)).toEqual(plansBefore.map((p) => p.features));

    // Réapplication par le migrateur, puis une seconde fois à la main : aucun effet de plus
    await applyMigrationsRef!(adminPoolRef!);
    await (adminPoolRef as any).exec(SQL);
    expect((await q(`SELECT 1 FROM public.schema_migrations WHERE filename = '021_plain_texts_subscription.sql'`))).toHaveLength(1);
    expect(await methods()).toEqual(methodsBefore);
    expect((await accounts()).filter((x) => x.country_code === 'GN')).toHaveLength(1);

    const after = await plans();
    expect(after.find((p) => p.code === 'ENTREPRISE').features.highlights).toEqual(['Caisses et serveurs sans limite', 'Qui a fait quoi, et contrôle des coûts', 'Formation de votre équipe sur place ou par vidéo', 'Aide en priorité, 7 jours sur 7, à Dakar et Conakry']);
    for (const p of after) {
      const before = plansBefore.find((x) => x.code === p.code);
      const { highlights: h1, ...restAfter } = p.features;
      const { highlights: h0, ...restBefore } = before.features;
      expect(restAfter).toEqual(restBefore); // gnf_monthly, gnf_yearly, réglages : identiques
      expect(h1).not.toEqual(h0);
      expect(JSON.stringify(h1)).not.toMatch(/anti-coulage|PMP|Onboarding|audit|POS/i);
      const { features: f1, ...colsAfter } = p;
      const { features: f0, ...colsBefore } = before;
      expect(colsAfter).toEqual(colsBefore); // nom, prix, limites : identiques
    }
    expect(await counts()).toEqual(countsBefore);
  });

  it('un texte déjà changé depuis l’administration n’est pas écrasé', async () => {
    await q(`UPDATE public.saas_country_payment_methods SET method_label = 'Wave (texte du support)' WHERE country_code = 'SN' AND method_code = 'wave' AND is_active`);
    await (adminPoolRef as any).exec(ROLLBACK);
    await (adminPoolRef as any).exec(SQL);
    expect((await q(`SELECT method_label FROM public.saas_country_payment_methods WHERE country_code = 'SN' AND method_code = 'wave' AND is_active`))[0].method_label).toBe('Wave (texte du support)');
    await q(`UPDATE public.saas_country_payment_methods SET method_label = 'Wave' WHERE country_code = 'SN' AND method_code = 'wave' AND is_active`);
    await applyMigrationsRef!(adminPoolRef!);
  });
});

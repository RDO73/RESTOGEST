import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { AdminTestSession, adminTestSession, freshCode, seedAdmin } from './helpers/admin-session.js';

/**
 * Lot 2 du Super-Admin (suite), livraison 2 : valider ou refuser un paiement sans erreur.
 * Séries : REV-COMPARAISON (déclaré / attendu), REV-MOTIF (refus sans motif bloqué), REV-PROPRIETAIRE (e-mail au
 * bon propriétaire), REV-TEST (comptes de test sans e-mail), REV-RESTAURANT (motif visible sur l'écran
 * Abonnement), REV-VALIDATION (validation inchangée). Aucun e-mail réel : NODE_ENV=test, boîte d'envoi en mémoire.
 */

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let pool: IDbPool;
let owner: AdminTestSession;
let outbox: Array<{ to: string; subject: string; text: string; html: string }>;
const PASSWORD = 'MotDePasse!2026';

async function api(urlPath: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'User-Agent': 'Livraison2-Test/1.0' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body, text };
}

interface Resto { companyId: string; token: string; email: string }
let seq = 0;
async function register(name: string, country: 'SN' | 'GN', domain: string): Promise<Resto> {
  seq += 1;
  const email = `proprietaire.${seq}.${Date.now()}@${domain}`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: { companyName: name, businessType: 'restaurant', currency: country === 'GN' ? 'GNF' : 'XOF', countryCode: country, email, password: PASSWORD, fullName: `Propriétaire ${name}`, acceptTerms: true },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { companyId: reg.body.data.companyId, token: reg.body.data.token, email };
}

async function requestPayment(r: Resto, country: 'SN' | 'GN', ref: string) {
  const res = await api('/api/subscriptions/transactions', {
    method: 'POST',
    token: r.token,
    body: country === 'SN'
      ? { countryCode: 'SN', planCode: 'PRO', billingPeriod: 'monthly', paymentMethod: 'wave', providerCode: 'manual_wave_sn', payerPhone: '+221771234567', manualReference: ref }
      : { countryCode: 'GN', planCode: 'PRO', billingPeriod: 'monthly', paymentMethod: 'orange_money', payerPhone: '+224620112233', manualReference: ref },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.transaction.id as string;
}

async function withCode(url: string, body: unknown) {
  return owner.raw(url, { method: 'POST', body, confirm: await freshCode(pool, owner.admin) });
}
const rejectUrl = (id: string) => `/api/admin/finance/transactions/${id}/reject`;
const statusOf = async (id: string) => (await pool.query(`SELECT status FROM public.saas_subscription_transactions WHERE id = $1`, [id])).rows[0].status;

const R: Record<string, Resto> = {};
const T: Record<string, string> = {};
let staffToken = '';

beforeAll(async () => {
  process.env.DATABASE_TYPE = 'embedded';
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-livraison2-'));
  process.env.PGLITE_DATA_DIR = tempDataDir;
  const [{ app }, { adminPool }, { applyMigrations }, review] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
    import('../src/admin/payment-review.js'),
  ]);
  pool = adminPool;
  outbox = review.rejectionOutbox;
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
      resolve();
    });
  });
  // Établissements « réels » (adresse non réservée : l'e-mail est préparé ; NODE_ENV=test : rien ne part)
  R.sn = await register('Chez Awa', 'SN', 'teranga.sn');
  R.gn = await register('Le Baobab de Kaloum', 'GN', 'kaloum.gn');
  // Livraison 3 : « QA Conakry » n'est un compte de test que MARQUÉ par l'administrateur (plus d'après le nom) ;
  // l'adresse réservée (.invalid) ne peut rien recevoir.
  R.qa = await register('QA Conakry (ne pas facturer)', 'GN', 'teranga.sn');
  R.reserved = await register('Resto Plaine', 'SN', 'exemple.invalid');
  // Un employé de Chez Awa (ni propriétaire, ni droit sur l'abonnement)
  const staffEmail = `serveur.${Date.now()}@teranga.sn`;
  const created = await api('/api/staff', { method: 'POST', token: R.sn.token, body: { fullName: 'Serveur Awa', email: staffEmail, password: PASSWORD, rolePreset: 'waiter' } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  staffToken = (await api('/api/auth/login', { method: 'POST', body: { email: staffEmail, password: PASSWORD } })).body.data.token;

  T.sn = await requestPayment(R.sn, 'SN', 'WAVE-AWA-7HG2K9');
  T.gn = await requestPayment(R.gn, 'GN', 'OM-KALOUM-55821');
  T.qa = await requestPayment(R.qa, 'GN', 'OM-QA-00001');
  T.reserved = await requestPayment(R.reserved, 'SN', 'WAVE-PLAINE-1');
  owner = await adminTestSession(baseUrl, pool, { autoConfirm: false });
}, 240_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
describe('REV-COMPARAISON — fenêtre de comparaison avant de valider ou de refuser', () => {
  it('Sénégal : déclaré par le client face au prix de la formule et au numéro de réception', async () => {
    const r = await owner.api(`/api/admin/payments/${T.sn}/review`);
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d).toMatchObject({ companyName: 'Chez Awa', countryCode: 'SN', currency: 'XOF', status: 'pending' });
    expect(d.declared).toMatchObject({ paymentMethod: 'wave', methodName: 'Wave', reference: 'WAVE-AWA-7HG2K9', payerPhone: '+221 77 123 45 67' });
    expect(d.expected).toMatchObject({ planCode: 'PRO', planName: 'Pro', billingPeriod: 'monthly' });
    expect(d.expected.total).toBeGreaterThan(0);
    expect(d.declared.amount).toBe(d.expected.total);
    expect(d.amountsMatch).toBe(true);
    expect(d.rejectReasons.map((x: any) => x.label)).toEqual(['Paiement non reçu', 'Montant incorrect', 'Référence introuvable', 'Mauvais numéro de réception', 'Autre']);
  });

  it('Guinée : montant en GNF, jamais mélangé au FCFA', async () => {
    const d = (await owner.api(`/api/admin/payments/${T.gn}/review`)).body.data;
    expect(d).toMatchObject({ countryCode: 'GN', currency: 'GNF' });
    expect(d.declared).toMatchObject({ paymentMethod: 'orange_money', methodName: 'Orange Money', reference: 'OM-KALOUM-55821' });
    expect(d.amountsMatch).toBe(true);
  });

  it('un écart de montant est signalé, avec sa valeur', async () => {
    const extra = await requestPayment(R.reserved, 'SN', 'WAVE-ECART-1');
    await pool.query(`UPDATE public.saas_subscription_transactions SET gross_amount = gross_amount + 1000 WHERE id = $1`, [extra]);
    const d = (await owner.api(`/api/admin/payments/${extra}/review`)).body.data;
    expect(d.amountsMatch).toBe(false);
    expect(d.difference).toBe(1000);
    // on le retire de la file (compte de test : aucun e-mail)
    const res = await withCode(rejectUrl(extra), { reasonCode: 'wrong_amount' });
    expect(res.status).toBe(200);
    expect(res.body.data.restaurantNotice).toBe('test_account');
  });

  it('paiement inconnu ou adresse mal formée : introuvable ; sans session : refusé', async () => {
    expect((await owner.api('/api/admin/payments/00000000-0000-4000-8000-00000000abcd/review')).status).toBe(404);
    expect((await owner.api('/api/admin/payments/pas-un-identifiant/review')).status).toBe(404);
    const support = await adminTestSession(baseUrl, pool, { role: 'support' });
    expect((await support.api(`/api/admin/payments/${T.sn}/review`)).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------------------------
describe('REV-MOTIF — refus sans motif bloqué', () => {
  it('sans motif, texte libre seul, motif inconnu, « Autre » sans phrase ou champ en trop : refusé, rien ne change', async () => {
    const before = outbox.length;
    for (const body of [
      {},
      { reason: 'Paiement non reçu' },
      { reasonCode: 'doublon' },
      { reasonCode: 'other' },
      { reasonCode: 'other', details: 'Court' },
      { reasonCode: 'not_received', status: 'confirmed' },
    ]) {
      const res = await withCode(rejectUrl(T.gn), body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await statusOf(T.gn)).toBe('pending');
    expect(outbox.length).toBe(before);
  });

  it('sans le code de l’application : le refus demande le code (428)', async () => {
    expect((await owner.raw(rejectUrl(T.gn), { method: 'POST', body: { reasonCode: 'not_received' } })).status).toBe(428);
    expect(await statusOf(T.gn)).toBe('pending');
  });
});

// ---------------------------------------------------------------------------------------------
describe('REV-PROPRIETAIRE — e-mail au bon propriétaire', () => {
  it('Sénégal : un seul e-mail, au propriétaire (pas à l’employé ni à l’administration), poli, sans code ni secret', async () => {
    outbox.length = 0;
    const res = await withCode(rejectUrl(T.sn), { reasonCode: 'not_received' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('failed');
    expect(res.body.data.failure_reason).toBe('Paiement non reçu');
    expect(res.body.data.restaurantNotice).toBe('skipped'); // NODE_ENV=test : préparé mais jamais envoyé
    expect(outbox).toHaveLength(1);
    const mail = outbox[0];
    expect(mail.to).toBe(R.sn.email);
    expect(mail.subject).toBe('Votre paiement MyRestoGest n’a pas pu être validé');
    expect(mail.text).toContain('Bonjour Propriétaire Chez Awa,');
    expect(mail.text).toContain('Nous n’avons pas pu valider le paiement de l’abonnement de Chez Awa.');
    expect(mail.text).toContain('Motif : Paiement non reçu');
    expect(mail.text).toContain('Ce que vous pouvez faire :');
    expect(mail.text).toContain('Référence donnée : WAVE-AWA-7HG2K9');
    expect(mail.text).toMatch(/Montant : [\d\s]+FCFA/);
    expect(mail.text).toContain('rubrique « Abonnement »');
    // Aucun code à 6 chiffres (le numéro de transaction, propre au paiement, est retiré avant la recherche)
    const ref = String(res.body.data.transaction_ref);
    for (const forbidden of [/\b\d{6}\b/, /code\s*:/i, /Bearer/i, /secret/i, /mot de passe :/i, /token/i, /77 123 45 67/]) {
      expect(mail.text.split(ref).join(''), String(forbidden)).not.toMatch(forbidden);
      expect(mail.html.split(encodeURIComponent(ref)).join('').split(ref).join(''), String(forbidden)).not.toMatch(forbidden);
    }
    const j = await pool.query(`SELECT details FROM public.admin_audit_log WHERE action = 'finance.transaction.rejected' AND target_id = $1 AND success`, [T.sn]);
    expect(j.rows[0].details).toMatchObject({ reason: 'Paiement non reçu', reasonCode: 'not_received' });
  });

  it('Guinée, motif « Autre » : la phrase écrite est le motif envoyé, montant en GNF', async () => {
    outbox.length = 0;
    const sentence = 'Le reçu envoyé correspond à un autre restaurant.';
    const res = await withCode(rejectUrl(T.gn), { reasonCode: 'other', details: sentence });
    expect(res.status).toBe(200);
    expect(res.body.data.failure_reason).toBe(sentence);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].to).toBe(R.gn.email);
    expect(outbox[0].text).toContain(`Motif : ${sentence}`);
    expect(outbox[0].text).toMatch(/Montant : [\d\s]+GNF/);
  });
});

// ---------------------------------------------------------------------------------------------
describe('REV-TEST — les comptes de test ne reçoivent jamais d’e-mail', () => {
  it('compte MARQUÉ « test » par l’administrateur et compte à adresse réservée : refus enregistré, aucun e-mail', async () => {
    const mark = await owner.api(`/api/admin/clients/${R.qa.companyId}/test-mark`, { method: 'POST', body: { marked: true } });
    expect(mark.status, JSON.stringify(mark.body)).toBe(200);
    outbox.length = 0;
    for (const id of [T.qa, T.reserved]) {
      const res = await withCode(rejectUrl(id), { reasonCode: 'reference_not_found' });
      expect(res.status).toBe(200);
      expect(res.body.data.restaurantNotice).toBe('test_account');
      expect(await statusOf(id)).toBe('failed');
    }
    expect(outbox).toHaveLength(0);
  });

  it('règle (livraison 3) : démonstration, marque de l’administrateur, adresse réservée ; JAMAIS le nom', async () => {
    const { isTestAccount } = await import('../src/admin/payment-review.js');
    const { DEMO_TENANT_ID } = await import('../src/db/demo-seed.js');
    expect(isTestAccount({ id: DEMO_TENANT_ID }, 'demo@myrestogest.com')).toBe(true);
    expect(isTestAccount({ id: 'x', marked: true }, 'a@b.sn')).toBe(true);
    expect(isTestAccount({ id: 'x', marked: false }, 'awa@exemple.invalid')).toBe(true);
    // Le nom n'entre plus en compte : « TEST AUDIT », « QA… », « Le Test », « Démo Grill » non marqués reçoivent l'e-mail
    expect(isTestAccount({ id: 'x', marked: false }, 'a@b.sn')).toBe(false);
    expect(isTestAccount({ id: 'x' }, 'awa@teranga.sn')).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('REV-RESTAURANT — le motif est visible sur l’écran Abonnement', () => {
  it('Sénégal : motif, conseil et formule du paiement refusé ; l’employé sans droit ne voit rien', async () => {
    const cur = await api('/api/subscriptions/current', { token: R.sn.token });
    expect(cur.status).toBe(200);
    const rej = cur.body.data.lastRejection;
    expect(rej).toMatchObject({ reasonCode: 'not_received', reason: 'Paiement non reçu', reference: 'WAVE-AWA-7HG2K9', currency: 'XOF', planCode: 'PRO', billingPeriod: 'monthly' });
    expect(rej.advice).toMatch(/payer à nouveau/);
    // L'employé n'a pas l'écran Abonnement (403), ou alors sans le refus
    const staff = await api('/api/subscriptions/current', { token: staffToken });
    expect([200, 403]).toContain(staff.status);
    if (staff.status === 200) expect(staff.body.data.lastRejection).toBeNull();
    expect(staff.text).not.toContain('Paiement non reçu');
  });

  it('Guinée : la phrase « Autre » est montrée telle quelle', async () => {
    const rej = (await api('/api/subscriptions/current', { token: R.gn.token })).body.data.lastRejection;
    expect(rej).toMatchObject({ reasonCode: 'other', reason: 'Le reçu envoyé correspond à un autre restaurant.', currency: 'GNF' });
  });

  it('un nouveau paiement fait disparaître le bandeau ; un paiement remplacé (sans refus de MyRestoGest) n’en affiche pas', async () => {
    const again = await requestPayment(R.sn, 'SN', 'WAVE-NOUV-2026');
    expect((await api('/api/subscriptions/current', { token: R.sn.token })).body.data.lastRejection).toBeNull();
    await pool.query(`UPDATE public.saas_subscription_transactions SET status = 'failed', failure_reason = 'Remplacée par la transaction X' WHERE id = $1`, [again]);
    expect((await api('/api/subscriptions/current', { token: R.sn.token })).body.data.lastRejection).toBeNull();
  });

  it('un autre restaurant ne voit jamais le refus de Chez Awa', async () => {
    const other = await register('Dibiterie Ndiaye', 'SN', 'teranga.sn');
    expect((await api('/api/subscriptions/current', { token: other.token })).body.data.lastRejection).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
describe('REV-VALIDATION — la validation ne change pas', () => {
  it('même activation de l’abonnement, même facture, aucun e-mail de refus', async () => {
    outbox.length = 0;
    const id = await requestPayment(R.gn, 'GN', 'OM-VALIDE-2026');
    expect((await owner.raw(`/api/admin/finance/transactions/${id}/confirm`, { method: 'POST', body: {} })).status).toBe(428);
    const ok = await withCode(`/api/admin/finance/transactions/${id}/confirm`, {});
    expect(ok.status).toBe(200);
    expect(Object.keys(ok.body.data).sort()).toEqual(expect.arrayContaining(['invoice', 'subscription', 'transaction']));
    expect(ok.body.data.transaction.status).toBe('confirmed');
    expect(ok.body.data.subscription.status).toBe('active');
    expect(ok.body.data.invoice.invoice_number).toMatch(/^FA-RG-/);
    expect(outbox).toHaveLength(0);
    const cur = (await api('/api/subscriptions/current', { token: R.gn.token })).body.data;
    expect(cur.subscription.status).toBe('active');
    expect(cur.lastRejection).toBeNull();
    // un paiement validé ne peut plus être refusé
    expect((await withCode(rejectUrl(id), { reasonCode: 'not_received' })).status).toBe(409);
  });
});

void seedAdmin;

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IDbPool } from '../src/db/pool.js';
import { AdminTestSession, adminTestSession, hostRequest, seedAdmin } from './helpers/admin-session.js';

/**
 * Lot 2 du Super-Admin (suite), livraison 1 : un paiement oublié saute aux yeux.
 * Séries : RAP-SEUIL (24 heures), RAP-CLE (CRON_SECRET exigée), RAP-AUCUN (rien en attente),
 * RAP-UNE-FOIS (un seul e-mail par jour), RAP-DESTINATAIRES, RAP-CONTENU, RAP-ANCIENNES (routes retirées),
 * RAP-VERCEL (tâche quotidienne déclarée).
 */

let server: Server;
let baseUrl = '';
let tempDataDir: string | null = null;
let pool: IDbPool;
let owner: AdminTestSession;
let outbox: Array<{ to: string; subject: string; text: string; html: string }>;
let REMINDER_ACTION = '';

const HOUR = 3_600_000;
const MINUTE = 60_000;
const GOOD_KEY = crypto.randomBytes(32).toString('hex');

async function mainRequest(endpoint: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return hostRequest(baseUrl, endpoint, { ...opts, host: '127.0.0.1' });
}
const cron = (headers: Record<string, string> = {}) => mainRequest('/api/cron/rappel-paiements', { headers });
const withKey = (key = GOOD_KEY) => cron({ Authorization: `Bearer ${key}` });

let seq = 0;
async function createClient(label: string, country: 'SN' | 'GN') {
  seq += 1;
  const slug = label.normalize('NFD').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  const res = await mainRequest('/api/auth/register', {
    method: 'POST',
    body: {
      companyName: label,
      businessType: 'restaurant',
      email: `rappel.${slug}.${Date.now()}.${seq}@exemple.invalid`,
      password: 'MotDePasse!2026',
      fullName: `Propriétaire ${label}`,
      currency: country === 'GN' ? 'GNF' : 'XOF',
      countryCode: country,
      acceptTerms: true,
    },
  });
  if (res.status >= 300) throw new Error(`inscription : ${res.status} ${res.text}`);
  return (res.body.data.companyId || res.body.data.user?.companyId) as string;
}

let txSeq = 0;
async function insertPending(companyId: string, ageMs: number, opts: { amount: number; currency: string; method?: string; ref: string }) {
  txSeq += 1;
  const r = await pool.query(
    `INSERT INTO public.saas_subscription_transactions
       (transaction_ref, company_id, plan_code, billing_period, currency, subscription_price_snapshot, gross_amount,
        payment_method, manual_reference, payer_name, payer_phone, status, created_at)
     VALUES ($1, $2, 'PRO', 'monthly', $3, $4, $4, $5, $6, 'Payeur Rappel', '+221 76 555 44 33', 'pending', $7)
     RETURNING id`,
    [`RG-RAP-${Date.now()}-${txSeq}`, companyId, opts.currency, opts.amount, opts.method || 'wave', opts.ref, new Date(Date.now() - ageMs).toISOString()]
  );
  return r.rows[0].id as string;
}

async function journalCount(): Promise<number> {
  const r = await pool.query(`SELECT COUNT(*)::INT AS n FROM public.admin_audit_log WHERE action = $1`, [REMINDER_ACTION]);
  return r.rows[0].n;
}

const ids: Record<string, string> = {};
const tx: Record<string, string> = {};
const admins: Record<string, string> = {};

beforeAll(async () => {
  process.env.DATABASE_TYPE = 'embedded';
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-rappel-'));
  process.env.PGLITE_DATA_DIR = tempDataDir;
  delete process.env.CRON_SECRET;
  const [{ app }, { adminPool }, { applyMigrations }, reminder] = await Promise.all([
    import('../src/app.js'),
    import('../src/db/pool.js'),
    import('../src/db/migrate.js'),
    import('../src/admin/pending-payments-reminder.js'),
  ]);
  pool = adminPool;
  outbox = reminder.pendingReminderOutbox;
  REMINDER_ACTION = reminder.REMINDER_ACTION;
  await applyMigrations(adminPool);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
      resolve();
    });
  });
  ids.sn = await createClient('Chez Awa Rappel', 'SN');
  ids.gn = await createClient('Le Baobab Kaloum', 'GN');
  owner = await adminTestSession(baseUrl, pool, { autoConfirm: false });
  admins.owner = owner.admin.email;
  admins.accounting = (await seedAdmin(pool, { role: 'accounting', fullName: 'Comptable Test' })).email;
  admins.support = (await seedAdmin(pool, { role: 'support' })).email;
  admins.readOnly = (await seedAdmin(pool, { role: 'read_only' })).email;
  const inactive = await seedAdmin(pool, { role: 'owner' });
  await pool.query(`UPDATE public.admin_users SET is_active = FALSE WHERE id = $1`, [inactive.id]);
  admins.inactive = inactive.email;
}, 240_000);

afterAll(async () => {
  delete process.env.CRON_SECRET;
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (tempDataDir) fs.rmSync(tempDataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
describe('RAP-CLE — la tâche quotidienne exige la clé CRON_SECRET', () => {
  it('sans clé configurée dans Vercel : refus (401) même avec un en-tête, rien n’est envoyé ni écrit', async () => {
    await insertPending(ids.sn, 9 * 24 * HOUR, { amount: 15000, currency: 'XOF', ref: 'MANGE9J' }); // un vrai retard existe
    delete process.env.CRON_SECRET;
    for (const r of [await cron(), await withKey(), await cron({ Authorization: 'Bearer ' })]) {
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe('CRON_UNAUTHORIZED');
      expect(r.text).not.toContain(GOOD_KEY);
    }
    expect(outbox).toHaveLength(0);
    expect(await journalCount()).toBe(0);
  });

  it('clé trop courte (moins de 32 caractères) : refusée, la tâche reste inactive', async () => {
    process.env.CRON_SECRET = 'courte-123';
    expect((await withKey('courte-123')).status).toBe(401);
    expect(outbox).toHaveLength(0);
  });

  it('clé configurée : refus sans en-tête, avec une mauvaise clé, une clé presque juste ou un autre schéma', async () => {
    process.env.CRON_SECRET = GOOD_KEY;
    const almost = GOOD_KEY.slice(0, -1) + (GOOD_KEY.endsWith('0') ? '1' : '0');
    for (const r of [
      await cron(),
      await withKey('mauvaise-cle-mauvaise-cle-mauvaise-cle'),
      await withKey(almost),
      await withKey(`${GOOD_KEY}x`),
      await cron({ Authorization: `Basic ${GOOD_KEY}` }),
      await cron({ Authorization: GOOD_KEY }),
      await mainRequest(`/api/cron/rappel-paiements?key=${GOOD_KEY}`),
    ]) {
      expect(r.status).toBe(401);
      expect(r.text).not.toContain(GOOD_KEY);
    }
    expect(outbox).toHaveLength(0);
    expect(await journalCount()).toBe(0);
  });

  it('la tâche n’existe pas sur le domaine d’administration (404)', async () => {
    const r = await hostRequest(baseUrl, '/api/cron/rappel-paiements', { headers: { Authorization: `Bearer ${GOOD_KEY}` } });
    expect(r.status).toBe(404);
    expect(outbox).toHaveLength(0);
  });
});

describe('RAP-SEUIL — 24 heures', () => {
  it('23 h 59 : pas en retard ; 24 h 01 : en retard (file, Accueil et compteur)', async () => {
    // On repart d'une file maîtrisée : le paiement de 9 jours reste, on ajoute les deux bornes
    tx.justUnder = await insertPending(ids.gn, 23 * HOUR + 59 * MINUTE, { amount: 250000, currency: 'GNF', method: 'orange_money', ref: 'OM2359' });
    tx.justOver = await insertPending(ids.gn, 24 * HOUR + 1 * MINUTE, { amount: 500000, currency: 'GNF', method: 'orange_money', ref: 'OM2401' });
    const list = (await owner.api('/api/admin/payments/pending')).body.data;
    const under = list.find((p: any) => p.id === tx.justUnder);
    const over = list.find((p: any) => p.id === tx.justOver);
    expect(under).toMatchObject({ overdue: false, waitingHours: 23, waitingDays: 0 });
    expect(over).toMatchObject({ overdue: true, waitingHours: 24, waitingDays: 1 });
    const nine = list.find((p: any) => p.clientReference === 'MANGE9J');
    expect(nine).toMatchObject({ overdue: true, waitingDays: 9 });
    // L'Accueil reçoit les mêmes informations (bandeau, carte rouge, compteur)
    const dash = (await owner.api('/api/admin/dashboard')).body.data.pendingPayments;
    expect(dash.filter((p: any) => p.overdue).map((p: any) => p.clientReference)).toEqual(['MANGE9J', 'OM2401']);
  });

  it('la règle est la même dans le code de l’écran et du rappel (strictement plus de 24 heures)', async () => {
    const { waitingInfo, PAYMENT_OVERDUE_HOURS } = await import('../src/modules/admin/pilotage.service.js');
    expect(PAYMENT_OVERDUE_HOURS).toBe(24);
    expect(waitingInfo(24 * 3600 - 1).overdue).toBe(false);
    expect(waitingInfo(24 * 3600).overdue).toBe(false);
    expect(waitingInfo(24 * 3600 + 1).overdue).toBe(true);
    expect(waitingInfo(9 * 86_400 + 5).waitingDays).toBe(9);
  });
});

describe('RAP-UNE-FOIS, RAP-DESTINATAIRES, RAP-CONTENU — un seul e-mail par jour', () => {
  it('deux lancements en même temps : un seul envoi ; un troisième lancement : rien', async () => {
    process.env.CRON_SECRET = GOOD_KEY;
    const [a, b] = await Promise.all([withKey(), withKey()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const statuses = [a.body.data.status, b.body.data.status].sort();
    expect(statuses).toEqual(['already_sent_today', 'sent']);
    const sent = [a, b].find((r) => r.body.data.status === 'sent')!;
    expect(sent.body.data.payments).toBe(2); // 9 jours et 24 h 01 ; pas 23 h 59
    expect(sent.body.data.recipients).toBe(2);
    expect(outbox).toHaveLength(2);
    expect(await journalCount()).toBe(1);

    const third = await withKey();
    expect(third.status).toBe(200);
    expect(third.body.data.status).toBe('already_sent_today');
    expect(outbox).toHaveLength(2);
    expect(await journalCount()).toBe(1);
    // La réponse ne contient que des nombres et le jour
    expect(Object.keys(sent.body.data).sort()).toEqual(['day', 'payments', 'recipients', 'status']);
  });

  it('envoyé seulement aux administrateurs actifs qui valident les paiements (propriétaire et comptable)', () => {
    expect(outbox.map((m) => m.to).sort()).toEqual([admins.owner, admins.accounting].sort());
    for (const other of [admins.support, admins.readOnly, admins.inactive]) expect(outbox.map((m) => m.to)).not.toContain(other);
  });

  it('contenu : paiements en retard seulement, sans secret, code ni numéro du payeur', () => {
    const m = outbox.find((x) => x.to === admins.accounting)!;
    expect(m.subject).toBe('Rappel : 2 paiements attendent votre validation (le plus ancien depuis 9 jours)');
    for (const body of [m.text, m.html]) {
      expect(body).toContain('Chez Awa Rappel (Sénégal)');
      expect(body).toContain('Le Baobab Kaloum (Guinée)');
      expect(body).toContain('MANGE9J');
      expect(body).toContain('OM2401');
      expect(body).not.toContain('OM2359'); // 23 h 59 : pas encore en retard
      expect(body).toContain('9 jours');
      expect(body).toContain('#a-valider');
      expect(body).not.toContain('555 44 33');
      expect(body).not.toContain(GOOD_KEY);
      expect(body).not.toMatch(/mot de passe\s*:|secret|totp|code\s*:/i);
    }
    expect(m.text).toMatch(/15\s000\sFCFA/);
    expect(m.text).toMatch(/500\s000\sGNF/);
    expect(m.text).toContain('Bonjour Comptable Test,');
  });
});

describe('RAP-AUCUN — rien en attente depuis plus de 24 heures', () => {
  it('aucun e-mail et aucune ligne au journal quand seuls des paiements récents attendent', async () => {
    // Les paiements en retard sont réglés (validé, refusé) : il ne reste que celui de 23 h 59
    await pool.query(`UPDATE public.saas_subscription_transactions SET status = 'failed' WHERE status = 'pending' AND id <> $1`, [tx.justUnder]);
    const before = outbox.length;
    const journalBefore = await journalCount();
    const { runPendingPaymentsReminder } = await import('../src/admin/pending-payments-reminder.js');
    expect(await runPendingPaymentsReminder()).toEqual({ status: 'nothing_pending', payments: 0, recipients: 0 });
    const r = await withKey();
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('nothing_pending');
    expect(outbox.length).toBe(before);
    expect(await journalCount()).toBe(journalBefore);
    // Et l'Accueil n'a plus rien en retard
    const dash = (await owner.api('/api/admin/dashboard')).body.data.pendingPayments;
    expect(dash.filter((p: any) => p.overdue)).toHaveLength(0);
    expect(dash).toHaveLength(1);
  });
});

describe('RAP-ANCIENNES — les deux anciennes routes sont retirées, le reste ne change pas', () => {
  it('/api/admin/alerts et la liste /api/admin/establishments répondent « introuvable » (404)', async () => {
    for (const url of ['/api/admin/alerts', '/api/admin/establishments', '/api/admin/establishments?countryCode=SN']) {
      const r = await owner.raw(url);
      expect(r.status, url).toBe(404);
    }
  });

  it('les routes qui restent répondent toujours (création de démo, statut d’un établissement, Accueil, clients)', async () => {
    expect((await owner.api('/api/admin/dashboard')).status).toBe(200);
    expect((await owner.api('/api/admin/clients')).status).toBe(200);
    expect((await owner.api(`/api/admin/clients/${ids.sn}`)).status).toBe(200);
    expect((await owner.api('/api/admin/payments/pending')).status).toBe(200);
    // Corps vide : refusé par la validation (400), donc la route existe toujours
    expect((await owner.raw('/api/admin/establishments/demo', { method: 'POST', body: {} })).status).toBe(400);
    // Sans code : refusé par la garde (pas 404)
    expect((await owner.raw(`/api/admin/establishments/${ids.sn}/status`, { method: 'POST', body: { isActive: true } })).status).not.toBe(404);
  });
});

describe('RAP-VERCEL — la tâche quotidienne est déclarée', () => {
  it('vercel.json lance /api/cron/rappel-paiements chaque jour à 8 h UTC (heure de Dakar et de Conakry)', () => {
    const v = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'vercel.json'), 'utf-8'));
    expect(v.outputDirectory).toBe('dist');
    expect(v.crons).toEqual([{ path: '/api/cron/rappel-paiements', schedule: '0 8 * * *' }]);
  });
});

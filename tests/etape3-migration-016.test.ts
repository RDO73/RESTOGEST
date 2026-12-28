import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/db/migrate.js';

/**
 * Étape 3, partie A — migration 016 (docs/chantier-espaces/ETAPE-3A-PLAN.md § 6.2, § 6.3 et § 10).
 *
 * Base PGlite brute : 001 → 015, jeu de données, puis 016.
 *  - D4 : organisation obligatoire, l'ancien code (insertion sans organisation) reste valide ;
 *  - E2 : marqueur de mot de passe provisoire, comptes existants non marqués ;
 *  - auteur du journal générique : serveur (app.actor_user_id), inscription (marque signée) ;
 *    usurpation impossible depuis restogest_app ; marque forgée ou d'une autre transaction refusée ;
 *  - E1 : aucune donnée sensible recopiée (PIN, jetons, réponse brute de prestataire) ;
 *  - journal toujours immuable ; rollback_016 : schéma identique à la 015, puis 016 réappliquée.
 */

const migrationsDir = path.resolve(__dirname, '..', 'src', 'schema', 'migrations');
const MIGRATION_016 = '016_org_required_and_audit_author.sql';
const ROLLBACK_016 = 'rollback_016_org_required_and_audit_author.sql';

let db: PGlite;
let dataDir: string;
let dir015: string;

const q = async (text: string, params?: any[]) => (await db.query<any>(text, params)).rows;

function bootstrapPool() {
  return {
    query: async (text: string, params?: any[]) => {
      const res = await db.query<any>(text, params);
      return { rows: res.rows, rowCount: res.rows.length };
    },
    exec: async (sql: string) => {
      await db.exec(sql);
    },
    connect: async () => ({
      query: async (text: string, params?: any[]) => {
        const res = await db.query<any>(text, params);
        return { rows: res.rows, rowCount: res.rows.length };
      },
      release: () => {},
    }),
    end: async () => {},
  };
}

const FINGERPRINT_SQL = `
  SELECT 'col:' || table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || COALESCE(column_default, '') AS k
    FROM information_schema.columns WHERE table_schema = 'public'
  UNION ALL
  SELECT 'tab:' || c.relname || ':' || c.relrowsecurity || ':' || c.relforcerowsecurity || ':' || pg_get_userbyid(c.relowner) || ':' || COALESCE(c.relacl::TEXT, '')
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v')
  UNION ALL
  SELECT 'idx:' || indexname || ':' || indexdef FROM pg_indexes WHERE schemaname = 'public'
  UNION ALL
  SELECT 'con:' || conrelid::regclass::TEXT || ':' || conname || ':' || pg_get_constraintdef(oid)
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace
  UNION ALL
  SELECT 'pol:' || tablename || ':' || policyname || ':' || cmd || ':' || COALESCE(qual, '') || ':' || COALESCE(with_check, '')
    FROM pg_policies WHERE schemaname = 'public'
  UNION ALL
  SELECT 'trg:' || tgrelid::regclass::TEXT || ':' || tgname || ':' || tgenabled::TEXT FROM pg_trigger WHERE NOT tgisinternal
  UNION ALL
  SELECT 'fn:' || p.oid::regprocedure::TEXT || ':' || md5(pg_get_functiondef(p.oid)) || ':' || pg_get_userbyid(p.proowner) || ':' || COALESCE(p.proacl::TEXT, '')
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
  ORDER BY 1`;

async function fingerprint(): Promise<string[]> {
  return (await q(FINGERPRINT_SQL)).map((r) => r.k);
}

const COUNTS_SQL = `
  SELECT (SELECT COUNT(*) FROM public.companies)::INT AS companies,
         (SELECT COUNT(*) FROM public.organizations)::INT AS organizations,
         (SELECT COUNT(*) FROM public.users)::INT AS users,
         (SELECT COUNT(*) FROM public.user_credentials)::INT AS credentials,
         (SELECT COUNT(*) FROM public.company_users)::INT AS company_users,
         (SELECT COUNT(*) FROM public.company_user_roles)::INT AS company_user_roles,
         (SELECT COUNT(*) FROM public.roles)::INT AS roles,
         (SELECT COUNT(*) FROM public.user_sessions WHERE revoked_at IS NULL AND expires_at > NOW())::INT AS valid_sessions,
         (SELECT COUNT(*) FROM public.company_users WHERE pin_hash IS NOT NULL)::INT AS pins,
         (SELECT COUNT(*) FROM public.audit_logs)::INT AS audit_logs`;

const ids = {
  companyA: crypto.randomUUID(),
  ownerA: crypto.randomUUID(),
  cashierA: crypto.randomUUID(),
};

async function seed015(): Promise<void> {
  await q(`INSERT INTO public.companies (id, name, business_type) VALUES ($1, 'Restaurant Étape3 A', 'restaurant')`, [ids.companyA]);
  for (const [id, label] of [[ids.ownerA, 'Proprio A'], [ids.cashierA, 'Caissier A']] as Array<[string, string]>) {
    await q(`INSERT INTO public.users (id, email, full_name) VALUES ($1, $2, $3)`, [id, `${label.replace(' ', '.')}.${id.slice(0, 8)}@teranga.sn`, label]);
    await q(`INSERT INTO public.user_credentials (user_id, password_hash) VALUES ($1, 'argon2id$test')`, [id]);
  }
  const ownerRole = (await q(`INSERT INTO public.roles (company_id, name, permissions) VALUES ($1, 'Propriétaire', '{"all":true}') RETURNING id`, [ids.companyA]))[0].id;
  const cashierRole = (await q(
    `INSERT INTO public.roles (company_id, name, permissions) VALUES ($1, 'Caissier', '{"pos:read":true,"pos:pay":true}') RETURNING id`,
    [ids.companyA]
  ))[0].id;
  await q(`INSERT INTO public.company_users (company_id, user_id, role_id) VALUES ($1, $2, $3)`, [ids.companyA, ids.ownerA, ownerRole]);
  await q(`INSERT INTO public.company_users (company_id, user_id, role_id, pin_hash) VALUES ($1, $2, $3, 'scrypt$sel$empreinte-avant-016')`, [
    ids.companyA,
    ids.cashierA,
    cashierRole,
  ]);
  await q(
    `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '24 hours')`,
    [ids.cashierA, ids.companyA, crypto.createHash('sha256').update('session-cashier-015').digest('hex')]
  );
}

let countsBefore: Record<string, number>;
let fingerprint015: string[];
let auditBefore: any[];

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-mig016-'));
  dir015 = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-mig015-files3-'));
  for (const f of fs.readdirSync(migrationsDir)) {
    if (/^\d+_.*\.sql$/i.test(f) && Number.parseInt(f, 10) <= 15) {
      fs.copyFileSync(path.join(migrationsDir, f), path.join(dir015, f));
    }
  }
  db = new PGlite(dataDir);
  await db.waitReady;
  await applyMigrations(bootstrapPool() as any, dir015);
  await seed015();
  fingerprint015 = await fingerprint();
  countsBefore = (await q(COUNTS_SQL))[0];
  auditBefore = await q(`SELECT id, user_id, action, old_values, new_values FROM public.audit_logs ORDER BY id`);
  await applyMigrations(bootstrapPool() as any, migrationsDir);
}, 120_000);

afterAll(async () => {
  await db?.close();
  for (const d of [dataDir, dir015]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

async function inTx<T>(fn: () => Promise<T>, commit = true): Promise<T> {
  await db.exec('BEGIN');
  try {
    const out = await fn();
    await db.exec(commit ? 'COMMIT' : 'ROLLBACK');
    return out;
  } catch (e) {
    await db.exec('ROLLBACK');
    throw e;
  }
}

describe('Migration 016 — application', () => {
  it('est enregistrée ; aucune donnée existante modifiée, aucun journal écrit pendant la migration', async () => {
    expect(await q(`SELECT filename FROM public.schema_migrations WHERE filename = $1`, [MIGRATION_016])).toHaveLength(1);
    const after = (await q(COUNTS_SQL))[0];
    expect(after).toEqual(countsBefore);
    const auditAfter = await q(`SELECT id, user_id, action, old_values, new_values FROM public.audit_logs ORDER BY id`);
    expect(auditAfter).toEqual(auditBefore);
  });

  it('D4 : organisation obligatoire ; une insertion « à l’ancienne » reçoit toujours son organisation', async () => {
    const col = (await q(
      `SELECT is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'organization_id'`
    ))[0];
    expect(col.is_nullable).toBe('NO');
    const legacy = crypto.randomUUID();
    await q(`INSERT INTO public.companies (id, name, business_type) VALUES ($1, 'Ancien code', 'restaurant')`, [legacy]);
    expect((await q(`SELECT organization_id FROM public.companies WHERE id = $1`, [legacy]))[0].organization_id).toBeTruthy();
    await expect(q(`UPDATE public.companies SET organization_id = NULL WHERE id = $1`, [legacy])).rejects.toThrow();
  });

  it('E2 : marqueur de mot de passe provisoire, comptes existants non marqués', async () => {
    const rows = await q(`SELECT must_change_password, password_changed_at FROM public.user_credentials`);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r).toEqual({ must_change_password: false, password_changed_at: null });
  });
});

describe('Migration 016 — journal générique', () => {
  it('auteur posé par le serveur (source admin), empreinte du PIN jamais recopiée, IP hachée', async () => {
    await inTx(async () => {
      await q(
        `SELECT set_config('app.actor_user_id', $1, true), set_config('app.audit_ip', '203.0.113.9', true),
                set_config('app.audit_ua', 'Navigateur test', true)`,
        [ids.ownerA]
      );
      await q(`UPDATE public.company_users SET pin_hash = 'scrypt$sel$nouvelle-empreinte', pin_updated_at = NOW() WHERE company_id = $1 AND user_id = $2`, [
        ids.companyA,
        ids.cashierA,
      ]);
    });
    const row = (await q(
      `SELECT user_id, source, ip_hash, user_agent_short, organization_id, old_values, new_values
         FROM public.audit_logs WHERE company_id = $1 AND table_name = 'company_users' AND action = 'UPDATE'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [ids.companyA]
    ))[0];
    expect(row.user_id).toBe(ids.ownerA);
    expect(row.source).toBe('admin');
    expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain('203.0.113.9');
    expect(row.user_agent_short).toBe('Navigateur test');
    expect(row.organization_id).toBeTruthy();
    expect(row.new_values).not.toHaveProperty('pin_hash');
    expect(row.old_values).not.toHaveProperty('pin_hash');
    expect(row.new_values).toHaveProperty('pin_updated_at');
    expect(JSON.stringify(row)).not.toContain('empreinte');
  });

  it('sans auteur posé : « system », comme avant', async () => {
    await q(`UPDATE public.company_users SET pin_failed_attempts = 1 WHERE company_id = $1 AND user_id = $2`, [ids.companyA, ids.cashierA]);
    const row = (await q(
      `SELECT user_id, source FROM public.audit_logs WHERE company_id = $1 AND table_name = 'company_users' AND action = 'UPDATE'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [ids.companyA]
    ))[0];
    expect(row).toEqual({ user_id: null, source: 'system' });
  });

  it('actions nommées : valeurs expurgées (PIN, jetons, secrets, réponse brute du prestataire)', async () => {
    await inTx(async () => {
      await q(`SELECT public.app_audit_write($1::UUID, 'test.redaction', 'tests', NULL, $2::jsonb, $3::jsonb)`, [
        ids.companyA,
        JSON.stringify({ pin_hash: 'a', gateway_response: { token: 'b' }, montant: 10 }),
        JSON.stringify({ nested: { reset_token: 'c', api_key: 'd', proofHash: 'e', ok: true }, list: [{ password: 'f', n: 1 }] }),
      ]);
    });
    const row = (await q(`SELECT old_values, new_values FROM public.audit_logs WHERE action = 'test.redaction'`))[0];
    expect(row.old_values).toEqual({ montant: 10 });
    expect(row.new_values).toEqual({ nested: { ok: true }, list: [{ n: 1 }] });
  });

  it('remboursement : gateway_response et gateway_transaction_id exclus du journal générique', async () => {
    const red = (await q(
      `SELECT public.app_audit_redact('{"id":"x","amount":5,"gateway_response":{"t":"y"},"gateway_transaction_id":"tx-1","reason":"ok"}'::jsonb) AS r`
    ))[0].r;
    expect(red).toEqual({ id: 'x', amount: 5, reason: 'ok' });
  });

  it('usurpation impossible : sous restogest_app, app.actor_user_id est ignoré', async () => {
    await inTx(async () => {
      await q(`GRANT EXECUTE ON FUNCTION public.app_audit_context(UUID) TO restogest_app`);
      await q(`SET LOCAL ROLE restogest_app`);
      await q(`SELECT set_config('app.actor_user_id', $1, true)`, [ids.ownerA]);
      const ctx = (await q(`SELECT actor_user_id, source FROM public.app_audit_context($1::UUID)`, [ids.companyA]))[0];
      expect(ctx).toEqual({ actor_user_id: null, source: 'app' });
    }, false);
  });

  it('inscription : toutes ses lignes sont attribuées au nouveau propriétaire, même appelée par restogest_app', async () => {
    const email = `inscription.${crypto.randomUUID().slice(0, 8)}@teranga.sn`;
    const created = await inTx(async () => {
      await q(`SET LOCAL ROLE restogest_app`);
      const r = (await q(
        `SELECT company_id, user_id FROM public.register_company_and_owner('Nouvelle Table', 'restaurant', 'XOF', $1, 'argon2id$x', 'Nouvelle Patronne')`,
        [email]
      ))[0];
      await q(`RESET ROLE`);
      return r;
    });
    const rows = await q(`SELECT table_name, action, user_id, source FROM public.audit_logs WHERE company_id = $1 ORDER BY id`, [created.company_id]);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const keys = rows.map((r: any) => `${r.table_name}:${r.action}`);
    expect(keys).toEqual(expect.arrayContaining(['roles:INSERT', 'company_users:INSERT', 'company_users:account.created']));
    for (const r of rows) {
      expect(r.user_id, `${r.table_name}:${r.action}`).toBe(created.user_id);
      expect(r.source).toBe('app');
    }
    // La marque ne survit pas à l'inscription : une écriture suivante de la même transaction n'est pas attribuée.
  });

  it('marque d’inscription forgée ou rejouée dans une autre transaction : ignorée', async () => {
    // Forgée
    await inTx(async () => {
      await q(`GRANT EXECUTE ON FUNCTION public.app_audit_registration_actor() TO restogest_app`);
      await q(`SET LOCAL ROLE restogest_app`);
      await q(`SELECT set_config('app.register_actor', $1, true), set_config('app.register_sig', $2, true)`, [ids.ownerA, 'f'.repeat(64)]);
      expect((await q(`SELECT public.app_audit_registration_actor() AS a`))[0].a).toBeNull();
    }, false);
    // Valide pour une transaction, rejouée dans une autre
    const secret = (await q(`SELECT hmac_secret FROM public.app_security_config WHERE id = 1`))[0].hmac_secret;
    const sigOf = (xid: string) =>
      crypto.createHash('sha256').update(`${secret}|register|${ids.ownerA}|${xid}|${secret}`, 'utf8').digest('hex');
    let sigTx1 = '';
    await inTx(async () => {
      const xid = (await q(`SELECT pg_current_xact_id()::TEXT AS x`))[0].x;
      sigTx1 = sigOf(xid);
      await q(`SELECT set_config('app.register_actor', $1, true), set_config('app.register_sig', $2, true)`, [ids.ownerA, sigTx1]);
      expect((await q(`SELECT public.app_audit_registration_actor() AS a`))[0].a).toBe(ids.ownerA);
    }, false);
    await inTx(async () => {
      await q(`SELECT pg_current_xact_id()`);
      await q(`SELECT set_config('app.register_actor', $1, true), set_config('app.register_sig', $2, true)`, [ids.ownerA, sigTx1]);
      expect((await q(`SELECT public.app_audit_registration_actor() AS a`))[0].a).toBeNull();
    }, false);
  });

  it('le journal reste immuable', async () => {
    await expect(q(`UPDATE public.audit_logs SET action = 'falsifie' WHERE id = (SELECT MIN(id) FROM public.audit_logs)`)).rejects.toThrow();
    await expect(q(`DELETE FROM public.audit_logs WHERE id = (SELECT MIN(id) FROM public.audit_logs)`)).rejects.toThrow();
  });
});

describe('rollback_016 puis réapplication', () => {
  it('le schéma revient exactement à celui de la 015, sans perte de données, puis la 016 se réapplique', async () => {
    const before = (await q(COUNTS_SQL))[0];
    // Retour arrière dans l'ordre inverse : la 022 (lien du menu), la 021 (textes), la 020 (lot D), la 019 (lot C), la 018 (Super-Admin lot 2), la 017 (lot 1), puis la 016.
    await db.exec(fs.readFileSync(path.join(migrationsDir, 'rollback_022_menu_link.sql'), 'utf-8'));
    await db.exec(fs.readFileSync(path.join(migrationsDir, 'rollback_021_plain_texts_subscription.sql'), 'utf-8'));
    await db.exec(fs.readFileSync(path.join(migrationsDir, 'rollback_020_catalog_order_and_availability.sql'), 'utf-8'));
    await db.exec(fs.readFileSync(path.join(migrationsDir, 'rollback_019_expense_sources_purchase_payments.sql'), 'utf-8'));
    await db.exec(fs.readFileSync(path.join(migrationsDir, 'rollback_018_admin_client_notes.sql'), 'utf-8'));
    await db.exec(fs.readFileSync(path.join(migrationsDir, 'rollback_017_admin_security.sql'), 'utf-8'));
    await db.exec(fs.readFileSync(path.join(migrationsDir, ROLLBACK_016), 'utf-8'));
    const after = await fingerprint();
    const missing = fingerprint015.filter((k) => !after.includes(k));
    // admin_security_events et admin_revoked_tokens existaient avant la 017 en production (créées par le code) :
    // le retour arrière de la 017 les conserve volontairement.
    const extra = after.filter((k) => !fingerprint015.includes(k) && !/admin_security_events|admin_revoked_tokens/.test(k));
    expect({ missing, extra }).toEqual({ missing: [], extra: [] });
    const countsAfter = (await q(COUNTS_SQL))[0];
    expect(countsAfter).toEqual(before);
    expect(await q(`SELECT filename FROM public.schema_migrations WHERE filename = $1`, [MIGRATION_016])).toHaveLength(0);

    await applyMigrations(bootstrapPool() as any, migrationsDir);
    expect(await q(`SELECT filename FROM public.schema_migrations WHERE filename = $1`, [MIGRATION_016])).toHaveLength(1);
    expect(await q(`SELECT id FROM public.companies WHERE organization_id IS NULL`)).toHaveLength(0);
  });
});

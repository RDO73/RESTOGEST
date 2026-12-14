import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/db/migrate.js';
import { computeEffectivePermissions } from '../src/auth/access.js';
import { inferRoleCode, inferRoleSpace, sanitizePermissions } from '../src/auth/permissions.js';

/**
 * Chantier « espaces & rôles », étape 2 — migration 015 (docs/chantier-espaces/ETAPE-2-PLAN.md § 3, § 4, § 8.1).
 *
 * Base PGlite brute (sans l'application) : 001→014, jeu de données représentatif, puis 015.
 *  - reprise : une organisation par établissement (sites MULTI-SITE rattachés à leur racine),
 *    propriétaires d'organisation, un poste principal par affectation, code et espace de chaque rôle ;
 *  - équivalence : droits effectifs identiques pour CHAQUE affectation ; aucun journal parasite ;
 *  - sessions : une session ouverte en 014 reste valide après la 015 ;
 *  - compatibilité : écritures « à l'ancienne » complétées par les triggers ;
 *  - journal : auteur, source, empreinte d'IP, impossibilité d'usurper l'auteur depuis restogest_app ;
 *  - rollback_015 : schéma identique à la 014 (empreinte pg_catalog), données conservées, puis 015 réappliquée.
 */

const migrationsDir = path.resolve(__dirname, '..', 'src', 'schema', 'migrations');
const MIGRATION_015 = '015_organizations_assignments_audit.sql';
const ROLLBACK_015 = 'rollback_015_organizations_assignments_audit.sql';

let db: PGlite;
let dataDir: string;
let dir014: string;
// Étape 3 : la suite de la 015 reste bornée aux migrations 001 → 015 (la 016 a son propre test).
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
  SELECT 'fn:' || p.oid::regprocedure::TEXT || ':' || md5(pg_get_functiondef(p.oid)) || ':' || COALESCE(p.proacl::TEXT, '')
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
  ORDER BY 1`;

async function fingerprint(): Promise<string[]> {
  return (await q(FINGERPRINT_SQL)).map((r) => r.k);
}

const COUNTS_SQL = `
  SELECT (SELECT COUNT(*) FROM public.companies)::INT AS companies,
         (SELECT COUNT(*) FROM public.users)::INT AS users,
         (SELECT COUNT(*) FROM public.company_users)::INT AS company_users,
         (SELECT COUNT(*) FROM public.roles)::INT AS roles,
         (SELECT COUNT(*) FROM public.user_sessions WHERE revoked_at IS NULL AND expires_at > NOW())::INT AS valid_sessions,
         (SELECT COUNT(*) FROM public.company_users WHERE pin_hash IS NOT NULL)::INT AS pins,
         (SELECT COUNT(*) FROM public.audit_logs)::INT AS audit_logs,
         (SELECT COUNT(*) FROM public.company_subscriptions)::INT AS subscriptions`;

/** Empreinte des droits : sha256 des permissions normalisées (TS) par (établissement, compte), via le poste actuel. */
async function rightsFingerprintFromRoleId(): Promise<Record<string, string>> {
  const rows = await q(
    `SELECT cu.company_id, cu.user_id, r.permissions
       FROM public.company_users cu JOIN public.roles r ON r.company_id = cu.company_id AND r.id = cu.role_id`
  );
  const out: Record<string, string> = {};
  for (const r of rows) out[`${r.company_id}|${r.user_id}`] = JSON.stringify(sortKeys(sanitizePermissions(r.permissions)));
  return out;
}

/** Même empreinte, calculée par le NOUVEAU chemin : union des postes + droits individuels (requireAuth). */
async function rightsFingerprintEffective(): Promise<Record<string, string>> {
  const rows = await q(
    `SELECT cu.company_id, cu.user_id, cu.permission_overrides,
            public.app_union_role_permissions(cu.company_id, cu.user_id) AS union_permissions
       FROM public.company_users cu`
  );
  const out: Record<string, string> = {};
  for (const r of rows) {
    out[`${r.company_id}|${r.user_id}`] = JSON.stringify(
      sortKeys(computeEffectivePermissions(r.union_permissions, r.permission_overrides))
    );
  }
  return out;
}

function sortKeys(obj: Record<string, any>): Record<string, any> {
  return Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
}

async function ensurePlan(): Promise<{ id: string }> {
  const existing = (await q(`SELECT id FROM public.subscription_plans ORDER BY name LIMIT 1`))[0];
  if (existing) return existing;
  return (await q(`INSERT INTO public.subscription_plans (name) VALUES ('Formule test étape 2') RETURNING id`))[0];
}

const ids = {
  companyA: crypto.randomUUID(),
  companyB: crypto.randomUUID(),
  companyB2: crypto.randomUUID(),
  companyInactive: crypto.randomUUID(),
  demo: '00000000-0000-4000-8000-000000000001',
  ownerA: crypto.randomUUID(),
  cashierA: crypto.randomUUID(),
  editorA: crypto.randomUUID(),
  managerA: crypto.randomUUID(),
  formerA: crypto.randomUUID(),
  ownerB: crypto.randomUUID(),
  ownerInactive: crypto.randomUUID(),
  demoOwner: crypto.randomUUID(),
};
const tokenHashCashier = crypto.createHash('sha256').update('session-cashier-014').digest('hex');
const tokenHashOwnerB = crypto.createHash('sha256').update('session-ownerB-014').digest('hex');

async function seed014(): Promise<void> {
  const plan = await ensurePlan();
  const role = async (company: string, name: string, permissions: Record<string, any>) =>
    (
      await q(`INSERT INTO public.roles (company_id, name, permissions) VALUES ($1, $2, $3::jsonb) RETURNING id`, [
        company,
        name,
        JSON.stringify(permissions),
      ])
    )[0].id as string;
  const user = async (id: string, label: string) =>
    q(`INSERT INTO public.users (id, email, full_name) VALUES ($1, $2, $3)`, [id, `${label}.${id.slice(0, 8)}@teranga.sn`, label]);
  const member = async (company: string, userId: string, roleId: string, active = true, pin = false) =>
    q(
      `INSERT INTO public.company_users (company_id, user_id, role_id, is_active, pin_hash) VALUES ($1, $2, $3, $4, $5)`,
      [company, userId, roleId, active, pin ? 'scrypt$test$hash' : null]
    );

  for (const [id, name, active] of [
    [ids.companyA, 'Restaurant Étape2 A', true],
    [ids.companyB, 'Restaurant Étape2 B (racine)', true],
    [ids.companyB2, 'Restaurant Étape2 B2 (site)', true],
    [ids.companyInactive, 'Restaurant Étape2 inactif', false],
    [ids.demo, 'Le Palais Gourmand (Démo)', true],
  ] as Array<[string, string, boolean]>) {
    await q(
      `INSERT INTO public.companies (id, name, business_type, is_active) VALUES ($1, $2, 'restaurant', $3)
       ON CONFLICT (id) DO NOTHING`,
      [id, name, active]
    );
  }
  for (const [id, label] of [
    [ids.ownerA, 'Proprio A'], [ids.cashierA, 'Caissier A'], [ids.editorA, 'Éditeur A'], [ids.managerA, 'Responsable A'],
    [ids.formerA, 'Ancien A'], [ids.ownerB, 'Proprio B'], [ids.ownerInactive, 'Proprio inactif'], [ids.demoOwner, 'Démo'],
  ] as Array<[string, string]>) {
    await user(id, label);
  }

  const ownerRoleA = await role(ids.companyA, 'Propriétaire', { all: true });
  const cashierRoleA = await role(ids.companyA, 'Caissier', {
    'pos:read': true, 'pos:write': true, 'pos:pay': true, 'cash:read': true, 'cash:write': true, 'catalog:read': true,
  });
  const editorRoleA = await role(ids.companyA, 'Éditeur catalogue (personnalisé) (342b60)', {
    'catalog:read': true, 'catalog:write': true, 'pos:write': false, 'cle:inconnue': true,
  });
  const managerRoleA = await role(ids.companyA, 'Responsable de salle', {
    'dashboard:read': true, 'reports:read': true, 'staff:manage': true, 'tables:read': true,
  });
  await member(ids.companyA, ids.ownerA, ownerRoleA);
  await member(ids.companyA, ids.cashierA, cashierRoleA, true, true);
  await member(ids.companyA, ids.editorA, editorRoleA);
  await member(ids.companyA, ids.managerA, managerRoleA);
  await member(ids.companyA, ids.formerA, cashierRoleA, false);

  const ownerRoleB = await role(ids.companyB, 'Propriétaire', { all: true });
  const ownerRoleB2 = await role(ids.companyB2, 'Propriétaire', { all: true });
  await member(ids.companyB, ids.ownerB, ownerRoleB);
  await member(ids.companyB2, ids.ownerB, ownerRoleB2);
  {
    await q(
      `INSERT INTO public.company_subscriptions (company_id, plan_id, billing_period, status, last_payment_ref)
       VALUES ($1, $2, 'monthly', 'active', NULL), ($3, $2, 'monthly', 'active', $4)
       ON CONFLICT (company_id) DO UPDATE SET last_payment_ref = EXCLUDED.last_payment_ref`,
      [ids.companyB, plan.id, ids.companyB2, `MULTI-SITE:${ids.companyB}`]
    );
  }

  const ownerRoleInactive = await role(ids.companyInactive, 'Propriétaire', { all: true });
  await member(ids.companyInactive, ids.ownerInactive, ownerRoleInactive);

  const demoRole = (await q(`SELECT id FROM public.roles WHERE company_id = $1 LIMIT 1`, [ids.demo]))[0]?.id
    || (await role(ids.demo, 'Propriétaire', { all: true }));
  await member(ids.demo, ids.demoOwner, demoRole);

  await q(
    `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at)
     VALUES ($1, $2, $3, NOW() + INTERVAL '24 hours'), ($4, $5, $6, NOW() + INTERVAL '24 hours')`,
    [ids.cashierA, ids.companyA, tokenHashCashier, ids.ownerB, ids.companyB, tokenHashOwnerB]
  );
}

let countsBefore: Record<string, number>;
let rightsBefore: Record<string, string>;
let fingerprint014: string[];

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-mig015-'));
  dir014 = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-mig014-files-'));
  dir015 = fs.mkdtempSync(path.join(os.tmpdir(), 'restogest-mig015-files-'));
  for (const f of fs.readdirSync(migrationsDir)) {
    if (/^\d+_.*\.sql$/i.test(f) && Number.parseInt(f, 10) <= 14) {
      fs.copyFileSync(path.join(migrationsDir, f), path.join(dir014, f));
    }
    if (/^\d+_.*\.sql$/i.test(f) && Number.parseInt(f, 10) <= 15) {
      fs.copyFileSync(path.join(migrationsDir, f), path.join(dir015, f));
    }
  }
  db = new PGlite(dataDir);
  await db.waitReady;
  await applyMigrations(bootstrapPool() as any, dir014);
  await seed014();
  fingerprint014 = await fingerprint();
  countsBefore = (await q(COUNTS_SQL))[0];
  rightsBefore = await rightsFingerprintFromRoleId();
  await applyMigrations(bootstrapPool() as any, dir015);
}, 120_000);

afterAll(async () => {
  await db?.close();
  for (const d of [dataDir, dir014, dir015]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('Migration 015 — reprise des données', () => {
  it('est enregistrée et ne crée aucune ligne de journal pendant la reprise', async () => {
    const applied = await q(`SELECT filename FROM public.schema_migrations WHERE filename = $1`, [MIGRATION_015]);
    expect(applied).toHaveLength(1);
    const after = (await q(COUNTS_SQL))[0];
    expect(after).toEqual(countsBefore);
  });

  it('chaque établissement a une organisation ; le site MULTI-SITE rejoint sa racine', async () => {
    expect(await q(`SELECT id FROM public.companies WHERE organization_id IS NULL`)).toHaveLength(0);
    const org = async (id: string) => (await q(`SELECT organization_id FROM public.companies WHERE id = $1`, [id]))[0].organization_id;
    expect(await org(ids.companyB2)).toBe(await org(ids.companyB));
    expect(await org(ids.companyA)).not.toBe(await org(ids.companyB));
    expect(await org(ids.demo)).not.toBe(await org(ids.companyA));
    const orgCount = (await q(`SELECT COUNT(*)::INT AS n FROM public.organizations`))[0].n;
    const companyCount = (await q(`SELECT COUNT(*)::INT AS n FROM public.companies`))[0].n;
    expect(orgCount).toBe(companyCount - 1); // B et B2 partagent la même organisation
    const name = (await q(`SELECT o.name FROM public.organizations o JOIN public.companies c ON c.organization_id = o.id WHERE c.id = $1`, [ids.companyA]))[0].name;
    expect(name).toBe('Restaurant Étape2 A');
  });

  it('propriétaires d’organisation : affectations actives « all » ; propriétaire principal renseigné', async () => {
    const members = await q(
      `SELECT om.user_id, om.org_role, om.is_active FROM public.organization_members om
         JOIN public.companies c ON c.organization_id = om.organization_id WHERE c.id = $1`,
      [ids.companyA]
    );
    expect(members).toEqual([{ user_id: ids.ownerA, org_role: 'owner', is_active: true }]);
    const orgB = await q(
      `SELECT DISTINCT om.user_id FROM public.organization_members om
         JOIN public.companies c ON c.organization_id = om.organization_id WHERE c.id IN ($1, $2)`,
      [ids.companyB, ids.companyB2]
    );
    expect(orgB).toEqual([{ user_id: ids.ownerB }]);
    const primary = (await q(
      `SELECT o.primary_owner_user_id FROM public.organizations o JOIN public.companies c ON c.organization_id = o.id WHERE c.id = $1`,
      [ids.companyA]
    ))[0].primary_owner_user_id;
    expect(primary).toBe(ids.ownerA);
  });

  it('un poste principal par affectation, égal au poste actuel', async () => {
    const rows = await q(
      `SELECT cu.company_id, cu.user_id, cu.role_id, cur.role_id AS cur_role, cur.is_primary
         FROM public.company_users cu
         LEFT JOIN public.company_user_roles cur ON cur.company_id = cu.company_id AND cur.user_id = cu.user_id`
    );
    expect(rows.length).toBe(countsBefore.company_users);
    for (const r of rows) {
      expect(r.cur_role).toBe(r.role_id);
      expect(r.is_primary).toBe(true);
    }
  });

  it('les droits effectifs de CHAQUE affectation sont identiques à ceux d’avant (aucun accès perdu ni gagné)', async () => {
    const after = await rightsFingerprintEffective();
    expect(Object.keys(after).sort()).toEqual(Object.keys(rightsBefore).sort());
    expect(after).toEqual(rightsBefore);
  });

  it('code de poste et espace : SQL identique à inferRoleCode / inferRoleSpace, gérant si permission privilégiée', async () => {
    const rows = await q(`SELECT name, permissions, role_code, space FROM public.roles`);
    for (const r of rows) {
      const perms = sanitizePermissions(r.permissions);
      const space = inferRoleSpace(perms);
      const base = inferRoleCode(r.name, perms);
      expect(r.space, r.name).toBe(space);
      expect(r.role_code, r.name).toBe(space === 'manager' && base !== 'owner' ? 'manager' : base);
    }
    const cases: Array<[string, Record<string, any>]> = [
      ['Caissier', {}], ['Serveur', {}], ['Chef de cuisine', {}], ['Magasinier', {}], ['Comptable', {}],
      ['Responsable de salle', {}], ['Directeur', {}], ['PDG', {}], ['owner', {}], ['Éditeur (personnalisé)', {}],
      ['Barman', {}], ['  CAISSIÈRE  ', {}], ['Propriétaire', { all: true }], ['Waiter', {}], ['Kitchen', {}],
    ];
    for (const [name, perms] of cases) {
      const sql = (await q(`SELECT public.app_infer_role_code($1, $2::jsonb) AS c`, [name, JSON.stringify(perms)]))[0].c;
      expect(sql, name).toBe(inferRoleCode(name, perms));
    }
  });
});

describe('Migration 015 — sessions, compatibilité, journal', () => {
  it('une session ouverte en 014 reste valide après la 015 (set_session_context et lecture de requireAuth)', async () => {
    await db.exec('BEGIN');
    try {
      await q(`SELECT public.set_session_context($1::VARCHAR, $2::UUID)`, [tokenHashCashier, ids.companyA]);
      expect((await q(`SELECT public.app_current_user_id() AS u`))[0].u).toBe(ids.cashierA);
    } finally {
      await db.exec('ROLLBACK');
    }
    const row = (await q(
      `SELECT s.revoked_at, cu.is_active, cu.suspended_at,
              public.app_union_role_permissions(cu.company_id, cu.user_id) AS union_permissions, cu.permission_overrides
         FROM public.user_sessions s
         JOIN public.company_users cu ON cu.company_id = s.company_id AND cu.user_id = s.user_id
        WHERE s.token_hash = $1`,
      [tokenHashCashier]
    ))[0];
    expect(row.revoked_at).toBeNull();
    expect(row.suspended_at).toBeNull();
    expect(computeEffectivePermissions(row.union_permissions, row.permission_overrides)).toEqual(
      JSON.parse(rightsBefore[`${ids.companyA}|${ids.cashierA}`])
    );
  });

  it('écritures « à l’ancienne » complétées : organisation, poste principal, code de poste, propriétaire', async () => {
    const companyId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await q(`INSERT INTO public.companies (id, name, business_type) VALUES ($1, 'Ancien code', 'restaurant')`, [companyId]);
    await q(`INSERT INTO public.users (id, email, full_name) VALUES ($1, $2, 'Ancien proprio')`, [userId, `old.${userId.slice(0, 8)}@teranga.sn`]);
    const roleId = (await q(`INSERT INTO public.roles (company_id, name, permissions) VALUES ($1, 'Propriétaire', '{"all":true}') RETURNING id, role_code, space`, [companyId]))[0];
    expect(roleId.role_code).toBe('owner');
    expect(roleId.space).toBe('owner');
    await q(`INSERT INTO public.company_users (company_id, user_id, role_id) VALUES ($1, $2, $3)`, [companyId, userId, roleId.id]);
    const org = (await q(`SELECT organization_id FROM public.companies WHERE id = $1`, [companyId]))[0].organization_id;
    expect(org).toBeTruthy();
    expect(await q(`SELECT role_id, is_primary FROM public.company_user_roles WHERE company_id = $1 AND user_id = $2`, [companyId, userId]))
      .toEqual([{ role_id: roleId.id, is_primary: true }]);
    expect(await q(`SELECT org_role FROM public.organization_members WHERE organization_id = $1 AND user_id = $2`, [org, userId]))
      .toEqual([{ org_role: 'owner' }]);

    // Changement de poste par l'ancien code (role_id) : le poste principal suit, l'ancien est retiré.
    const otherRole = (await q(`INSERT INTO public.roles (company_id, name, permissions) VALUES ($1, 'Caissier', '{"pos:read":true}') RETURNING id, role_code, space`, [companyId]))[0];
    expect(otherRole.role_code).toBe('cashier');
    expect(otherRole.space).toBe('staff');
    await q(`UPDATE public.company_users SET role_id = $3 WHERE company_id = $1 AND user_id = $2`, [companyId, userId, otherRole.id]);
    expect(await q(`SELECT role_id, is_primary FROM public.company_user_roles WHERE company_id = $1 AND user_id = $2`, [companyId, userId]))
      .toEqual([{ role_id: otherRole.id, is_primary: true }]);
    expect((await q(`SELECT is_active FROM public.organization_members WHERE organization_id = $1 AND user_id = $2`, [org, userId]))[0].is_active).toBe(false);
  });

  it('site créé par l’ancien /establishments : rattaché à l’organisation de sa racine via MULTI-SITE', async () => {
    const plan = await ensurePlan();
    const site = crypto.randomUUID();
    await q(`INSERT INTO public.companies (id, name, business_type) VALUES ($1, 'Site ancien code', 'restaurant')`, [site]);
    const ownSiteOrg = (await q(`SELECT organization_id FROM public.companies WHERE id = $1`, [site]))[0].organization_id;
    const role = (await q(`INSERT INTO public.roles (company_id, name, permissions) VALUES ($1, 'Propriétaire', '{"all":true}') RETURNING id`, [site]))[0].id;
    await q(`INSERT INTO public.company_users (company_id, user_id, role_id) VALUES ($1, $2, $3)`, [site, ids.ownerB, role]);
    await q(
      `INSERT INTO public.company_subscriptions (company_id, plan_id, billing_period, status, last_payment_ref)
       VALUES ($1, $2, 'monthly', 'active', $3)`,
      [site, plan.id, `MULTI-SITE:${ids.companyB}`]
    );
    const orgB = (await q(`SELECT organization_id FROM public.companies WHERE id = $1`, [ids.companyB]))[0].organization_id;
    expect((await q(`SELECT organization_id FROM public.companies WHERE id = $1`, [site]))[0].organization_id).toBe(orgB);
    expect(await q(`SELECT id FROM public.organizations WHERE id = $1`, [ownSiteOrg])).toHaveLength(0);
  });

  it('suspension : sessions de l’établissement révoquées par trigger ; réactivation par l’ancien code lève la suspension', async () => {
    const tokenHash = crypto.createHash('sha256').update(`susp-${Date.now()}`).digest('hex');
    await q(
      `INSERT INTO public.user_sessions (user_id, company_id, token_hash, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '1 hour')`,
      [ids.editorA, ids.companyA, tokenHash]
    );
    await q(`UPDATE public.company_users SET suspended_at = NOW(), suspension_reason = 'test' WHERE company_id = $1 AND user_id = $2`, [ids.companyA, ids.editorA]);
    expect((await q(`SELECT revoked_at FROM public.user_sessions WHERE token_hash = $1`, [tokenHash]))[0].revoked_at).not.toBeNull();
    const actions = await q(
      `SELECT action FROM public.audit_logs WHERE company_id = $1 AND record_id = $2 AND action LIKE 'account.%' ORDER BY created_at`,
      [ids.companyA, ids.editorA]
    );
    expect(actions.map((a) => a.action)).toContain('account.suspended');
    // Ancien code : suspend par is_active = false puis réactive par is_active = true
    await q(`UPDATE public.company_users SET is_active = FALSE WHERE company_id = $1 AND user_id = $2`, [ids.companyA, ids.editorA]);
    await q(`UPDATE public.company_users SET is_active = TRUE WHERE company_id = $1 AND user_id = $2`, [ids.companyA, ids.editorA]);
    const cu = (await q(`SELECT suspended_at, suspension_reason FROM public.company_users WHERE company_id = $1 AND user_id = $2`, [ids.companyA, ids.editorA]))[0];
    expect(cu).toEqual({ suspended_at: null, suspension_reason: null });
  });

  it('journal : auteur posé par le serveur (source admin), IP jamais en clair ; usurpation impossible depuis restogest_app', async () => {
    await db.exec('BEGIN');
    try {
      await q(
        `SELECT set_config('app.actor_user_id', $1, true), set_config('app.audit_ip', '203.0.113.7', true),
                set_config('app.audit_ua', 'Mozilla/5.0 Test', true)`,
        [ids.ownerA]
      );
      await q(`UPDATE public.roles SET permissions = '{"pos:read":true,"pos:write":true}'::jsonb WHERE company_id = $1 AND name = 'Caissier'`, [ids.companyA]);
      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK');
      throw e;
    }
    const row = (await q(
      `SELECT user_id, source, ip_hash, user_agent_short, organization_id, new_values
         FROM public.audit_logs WHERE company_id = $1 AND action = 'role.permissions_changed' ORDER BY created_at DESC LIMIT 1`,
      [ids.companyA]
    ))[0];
    expect(row.user_id).toBe(ids.ownerA);
    expect(row.source).toBe('admin');
    expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain('203.0.113.7');
    expect(row.user_agent_short).toBe('Mozilla/5.0 Test');
    expect(row.organization_id).toBeTruthy();

    // Depuis restogest_app (sans contexte signé), app.actor_user_id est ignoré.
    await db.exec('BEGIN');
    try {
      await q(`GRANT EXECUTE ON FUNCTION public.app_audit_write(UUID, TEXT, TEXT, UUID, JSONB, JSONB) TO restogest_app`);
      await q(`SET LOCAL ROLE restogest_app`);
      await q(`SELECT set_config('app.actor_user_id', $1, true)`, [ids.ownerA]);
      await q(`SELECT public.app_audit_write($1::UUID, 'test.usurpation', 'tests', NULL, NULL, NULL)`, [ids.companyA]);
      await q(`RESET ROLE`);
      const spoof = (await q(`SELECT user_id, source FROM public.audit_logs WHERE action = 'test.usurpation'`))[0];
      expect(spoof).toEqual({ user_id: null, source: 'app' });
    } finally {
      await db.exec('ROLLBACK');
    }
  });

  it('FORCE RLS sur les 13 tables et les 3 nouvelles ; restogest_app sans accès aux tables d’authentification', async () => {
    const tables = [
      'company_settings', 'dining_tables', 'product_option_groups', 'product_option_values', 'qr_menu_settings',
      'qr_order_item_options', 'qr_order_items', 'qr_order_status_history', 'qr_orders', 'saas_invoices',
      'saas_subscription_transactions', 'table_service_requests', 'user_terms_acceptances',
      'organizations', 'organization_members', 'company_user_roles',
    ];
    const rows = await q(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::TEXT[])`,
      [tables]
    );
    expect(rows).toHaveLength(tables.length);
    for (const r of rows) {
      expect(r.relrowsecurity, r.relname).toBe(true);
      expect(r.relforcerowsecurity, r.relname).toBe(true);
    }
    for (const t of ['user_credentials', 'user_sessions', 'password_reset_tokens', 'app_security_config', 'migration_015_forced_rls']) {
      const priv = (await q(
        `SELECT has_table_privilege('restogest_app', $1, 'SELECT') AS s, has_table_privilege('restogest_app', $1, 'INSERT') AS i,
                has_table_privilege('restogest_app', $1, 'UPDATE') AS u, has_table_privilege('restogest_app', $1, 'DELETE') AS d`,
        [`public.${t}`]
      ))[0];
      expect(priv, t).toEqual({ s: false, i: false, u: false, d: false });
    }
    for (const t of ['organizations', 'organization_members', 'company_user_roles']) {
      const priv = (await q(
        `SELECT has_table_privilege('restogest_app', $1, 'SELECT') AS s, has_table_privilege('restogest_app', $1, 'INSERT') AS i,
                has_table_privilege('restogest_app', $1, 'UPDATE') AS u, has_table_privilege('restogest_app', $1, 'DELETE') AS d`,
        [`public.${t}`]
      ))[0];
      expect(priv, t).toEqual({ s: true, i: false, u: false, d: false });
    }
  });

  it('contraintes : « all » refusé dans les droits individuels, plafond de remise borné', async () => {
    await expect(
      q(`UPDATE public.company_users SET permission_overrides = '{"grant":["all"]}' WHERE company_id = $1 AND user_id = $2`, [ids.companyA, ids.cashierA])
    ).rejects.toThrow();
    await expect(
      q(`UPDATE public.company_users SET limits = '{"max_discount_pct":150}' WHERE company_id = $1 AND user_id = $2`, [ids.companyA, ids.cashierA])
    ).rejects.toThrow();
    await expect(
      q(`UPDATE public.company_users SET limits = '{"autre":1}' WHERE company_id = $1 AND user_id = $2`, [ids.companyA, ids.cashierA])
    ).rejects.toThrow();
  });
});

describe('rollback_015 puis réapplication', () => {
  it('le schéma revient exactement à celui de la 014, sans perte de données, puis la 015 se réapplique', async () => {
    const before = (await q(COUNTS_SQL))[0];
    await db.exec(fs.readFileSync(path.join(migrationsDir, ROLLBACK_015), 'utf-8'));
    const after = await fingerprint();
    const missing = fingerprint014.filter((k) => !after.includes(k));
    const extra = after.filter((k) => !fingerprint014.includes(k));
    expect({ missing, extra }).toEqual({ missing: [], extra: [] });

    const countsAfterRollback = (await q(COUNTS_SQL))[0];
    for (const key of ['companies', 'users', 'company_users', 'roles', 'pins', 'audit_logs', 'subscriptions']) {
      expect(countsAfterRollback[key], key).toBe(before[key]);
    }
    expect(await q(`SELECT filename FROM public.schema_migrations WHERE filename = $1`, [MIGRATION_015])).toHaveLength(0);

    await applyMigrations(bootstrapPool() as any, dir015);
    expect(await q(`SELECT filename FROM public.schema_migrations WHERE filename = $1`, [MIGRATION_015])).toHaveLength(1);
    expect(await q(`SELECT id FROM public.companies WHERE organization_id IS NULL`)).toHaveLength(0);
    const effective = await rightsFingerprintEffective();
    const fromRole = await rightsFingerprintFromRoleId();
    expect(effective).toEqual(fromRole);
  });
});

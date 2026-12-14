import http from 'node:http';
import type { IDbPool } from '../../src/db/pool.js';
import { hashAdminPassword } from '../../src/admin/passwords.js';
import { encryptTotpSecret } from '../../src/admin/crypto.js';
import { currentStep, generateTotpSecret, totpAt } from '../../src/admin/totp.js';
import { adminCookieNames } from '../../src/admin/config.js';

/**
 * Super-Admin lot 1 — outil de test de l'administration.
 *
 * - Les requêtes partent avec l'en-tête Host « admin.localhost » (node:http : fetch ignore Host).
 * - seedAdmin crée un compte avec un appareil TOTP déjà confirmé (secret de TEST, chiffré comme en vrai).
 * - AdminTestSession fait la connexion en 2 étapes, garde les cookies, envoie le jeton CSRF, et,
 *   si autoConfirm est actif, répond à une demande de code (428) avec un code frais puis rejoue.
 * - Les anciennes adresses /api/subscriptions/admin/* sont traduites en /api/admin/finance/*.
 */
export const ADMIN_TEST_HOST = 'admin.localhost';

export interface RawResponse {
  status: number;
  body: any;
  text: string;
  headers: http.IncomingHttpHeaders;
  setCookies: string[];
}

export function hostRequest(
  baseUrl: string,
  endpoint: string,
  opts: { method?: string; host?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<RawResponse> {
  const url = new URL(endpoint, baseUrl);
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  headers.Host = `${opts.host || ADMIN_TEST_HOST}:${url.port}`;
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(Buffer.byteLength(payload));
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method: opts.method || 'GET', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: any = null;
          try {
            body = JSON.parse(text);
          } catch {
            // réponse non JSON
          }
          const sc = res.headers['set-cookie'];
          resolve({ status: res.statusCode || 0, body, text, headers: res.headers, setCookies: Array.isArray(sc) ? sc : sc ? [sc] : [] });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export interface SeededAdmin {
  id: string;
  email: string;
  password: string;
  secret: Buffer;
  factorId: string;
}

let seq = 0;

export async function seedAdmin(
  pool: IDbPool,
  opts: { email?: string; password?: string; role?: string; enrolled?: boolean; fullName?: string } = {}
): Promise<SeededAdmin> {
  seq += 1;
  const email = (opts.email || `admin.test.${Date.now()}.${seq}@exemple.invalid`).toLowerCase();
  const password = opts.password || 'Mot-de-passe-Admin-Test-2026!';
  const ins = await pool.query(
    `INSERT INTO public.admin_users (email, full_name, password_hash, role, created_via)
     VALUES ($1, $2, $3, $4, 'cli') RETURNING id`,
    [email, opts.fullName || 'Admin Test', await hashAdminPassword(password), opts.role || 'owner']
  );
  const id = ins.rows[0].id as string;
  const secret = generateTotpSecret();
  let factorId = '';
  if (opts.enrolled !== false) {
    const f = await pool.query(
      `INSERT INTO public.admin_mfa_factors (admin_user_id, type, label, secret_ciphertext, confirmed_at)
       VALUES ($1, 'totp', 'Téléphone de test', $2, NOW()) RETURNING id`,
      [id, encryptTotpSecret(secret, id)]
    );
    factorId = f.rows[0].id;
  }
  return { id, email, password, secret, factorId };
}

/** Code valable au pas courant (+ décalage), après remise à zéro de l'anti-rejeu si demandé. */
export async function freshCode(pool: IDbPool, admin: SeededAdmin, opts: { resetReplay?: boolean; offset?: number } = {}): Promise<string> {
  if (opts.resetReplay !== false) {
    await pool.query(`UPDATE public.admin_mfa_factors SET last_used_step = 0 WHERE admin_user_id = $1 RETURNING id`, [admin.id]);
  }
  return totpAt(admin.secret, currentStep() + (opts.offset || 0));
}

function mapLegacyPath(p: string): string {
  return p.replace(/^\/api\/subscriptions\/admin\//, '/api/admin/finance/');
}

export class AdminTestSession {
  cookies = new Map<string, string>();
  constructor(
    public baseUrl: string,
    public pool: IDbPool,
    public admin: SeededAdmin,
    public autoConfirm = true
  ) {}

  cookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  absorb(setCookies: string[]): void {
    for (const c of setCookies) {
      const [pair, ...attrs] = c.split(';');
      const idx = pair.indexOf('=');
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      const expired = attrs.some((a) => /expires=Thu, 01 Jan 1970/i.test(a)) || value === '';
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  csrf(): string {
    return this.cookies.get(adminCookieNames().csrf) || '';
  }

  async raw(endpoint: string, opts: { method?: string; body?: unknown; headers?: Record<string, string>; confirm?: string | null } = {}): Promise<RawResponse> {
    const method = (opts.method || 'GET').toUpperCase();
    const headers: Record<string, string> = { ...(opts.headers || {}) };
    if (this.cookies.size > 0) headers.Cookie = this.cookieHeader();
    if (method !== 'GET' && method !== 'HEAD' && this.csrf() && headers['X-CSRF-Token'] === undefined) headers['X-CSRF-Token'] = this.csrf();
    if (opts.confirm) headers['X-Admin-Confirm'] = opts.confirm;
    const res = await hostRequest(this.baseUrl, mapLegacyPath(endpoint), { method, headers, body: opts.body });
    this.absorb(res.setCookies);
    return res;
  }

  /** Requête ; avec autoConfirm, une demande de code (428) reçoit un code frais puis est rejouée. */
  async api(endpoint: string, opts: { method?: string; body?: unknown; headers?: Record<string, string>; token?: string } = {}): Promise<RawResponse> {
    const res = await this.raw(endpoint, opts);
    if (this.autoConfirm && res.status === 428 && res.body?.code === 'ADMIN_CONFIRM_REQUIRED') {
      return this.raw(endpoint, { ...opts, confirm: await freshCode(this.pool, this.admin) });
    }
    return res;
  }

  async login(): Promise<void> {
    const step1 = await this.raw('/api/admin/auth/login', { method: 'POST', body: { email: this.admin.email, password: this.admin.password } });
    if (step1.status !== 200 || step1.body?.data?.state !== 'pending_mfa') {
      throw new Error(`connexion admin étape 1 : ${step1.status} ${step1.text}`);
    }
    const step2 = await this.raw('/api/admin/auth/mfa', { method: 'POST', body: { code: await freshCode(this.pool, this.admin) } });
    if (step2.status !== 200) throw new Error(`connexion admin étape 2 : ${step2.status} ${step2.text}`);
  }
}

/** Compte de test + session complète (mot de passe + code), prête à l'emploi. */
export async function adminTestSession(baseUrl: string, pool: IDbPool, opts: { role?: string; autoConfirm?: boolean } = {}): Promise<AdminTestSession> {
  const admin = await seedAdmin(pool, { role: opts.role });
  const s = new AdminTestSession(baseUrl, pool, admin, opts.autoConfirm !== false);
  await s.login();
  return s;
}

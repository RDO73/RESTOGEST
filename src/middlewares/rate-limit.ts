import type { Request, Response, NextFunction } from 'express';

const WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_FAILURES = 5;

interface AttemptBucket {
  failures: number;
  firstFailureAt: number;
}

const failureStore = new Map<string, AttemptBucket>();

export type RateLimitScope = 'client_login' | 'admin_login' | 'change_password' | 'menu_link';

function extractClientKey(req: Request, scope: string): string {
  const forwarded = req.headers['x-forwarded-for'];
  const ip =
    (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : null) ||
    req.socket?.remoteAddress ||
    'unknown';
  // Changement de mot de passe : compteur propre au compte connecté (jamais à l'e-mail saisi).
  // Lien du menu : même principe, le mot de passe demandé est celui du compte connecté.
  if (scope === 'change_password' || scope === 'menu_link') return `${scope}|${String((req as any).auth?.userId || 'anonyme')}`;
  const email =
    typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 120) : '';
  return `${scope}|${ip}|${email}`;
}

function getActiveBucket(key: string): AttemptBucket | null {
  const bucket = failureStore.get(key);
  if (!bucket) return null;
  if (Date.now() - bucket.firstFailureAt > WINDOW_MS) {
    failureStore.delete(key);
    return null;
  }
  return bucket;
}

export function checkLoginRateLimit(scope: RateLimitScope) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = extractClientKey(req, scope);
    const bucket = getActiveBucket(key);
    if (bucket && bucket.failures >= MAX_FAILURES) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((WINDOW_MS - (Date.now() - bucket.firstFailureAt)) / 1000)
      );
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        success: false,
        error:
          scope === 'change_password'
            ? 'Trop de tentatives avec un mot de passe actuel incorrect. Veuillez réessayer dans 15 minutes.'
            : scope === 'menu_link'
            ? 'Trop de tentatives avec un mot de passe incorrect. Réessayez dans 15 minutes.'
            : 'Trop de tentatives de connexion échouées. Veuillez réessayer dans 15 minutes.',
      });
      return;
    }
    next();
  };
}

export function recordLoginFailure(req: Request, scope: RateLimitScope): number {
  const key = extractClientKey(req, scope);
  const existing = getActiveBucket(key);
  if (!existing) {
    failureStore.set(key, { failures: 1, firstFailureAt: Date.now() });
    return 1;
  }
  existing.failures += 1;
  return existing.failures;
}

export function resetLoginFailures(req: Request, scope: RateLimitScope): void {
  const key = extractClientKey(req, scope);
  failureStore.delete(key);
}

export function clearRateLimitStoreForTests(): void {
  failureStore.clear();
}

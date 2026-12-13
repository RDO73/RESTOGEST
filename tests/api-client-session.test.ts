import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Client navigateur (src/public/js/api.js) : « Votre session a expiré » ne doit apparaître que si une
 * session réellement ouverte a expiré — jamais après un mauvais mot de passe à la connexion.
 * Le vrai module est exécuté, avec un navigateur minimal simulé (document, localStorage, fetch).
 */

type ApiModule = typeof import('../src/public/js/api.js');
let api: ApiModule;
const toasts: Array<{ message: string; type: string }> = [];

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const INVALID_CREDENTIALS = {
  success: false,
  error: 'Identifiants invalides',
  code: 'INVALID_CREDENTIALS',
  message: 'E-mail ou mot de passe incorrect.',
  fields: [{ field: 'password', message: 'E-mail ou mot de passe incorrect.' }],
};

beforeAll(async () => {
  const toastContainer = {
    appendChild: (el: any) => toasts.push({ message: el.textContent, type: String(el.className).replace('toast toast-', '') }),
  };
  (globalThis as any).localStorage = { removeItem: () => {}, getItem: () => null, setItem: () => {} };
  (globalThis as any).document = {
    cookie: '',
    getElementById: (id: string) => (id === 'toast-container' ? toastContainer : null),
    createElement: () => ({ className: '', textContent: '', remove: () => {} }),
  };
  // navigator existe déjà dans Node (onLine non défini → considéré en ligne).
  api = await import('../src/public/js/api.js');
});

beforeEach(() => {
  toasts.length = 0;
  api.setToken(null);
  api.setFieldErrorReporter(null as any);
});

describe('Message « session expirée »', () => {
  it('mauvais mot de passe à la connexion (aucune session ouverte) : jamais « session expirée »', async () => {
    const onUnauthorized = vi.fn();
    api.setOnUnauthorized(onUnauthorized);
    globalThis.fetch = vi.fn(async () => jsonResponse(401, INVALID_CREDENTIALS)) as any;
    const err: any = await api
      .apiFetch('/api/auth/login', { method: 'POST', skipAuth: true, body: { email: 'a@b.sn', password: 'x' } })
      .catch((e) => e);
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(err.status).toBe(401);
    expect(err.message).toBe('E-mail ou mot de passe incorrect.');
    expect(err.code).toBe('INVALID_CREDENTIALS');
  });

  it('même avec une session ouverte, un refus d’identifiants ne déclenche pas « session expirée »', async () => {
    const onUnauthorized = vi.fn();
    api.setOnUnauthorized(onUnauthorized);
    api.setToken('cookie-session');
    globalThis.fetch = vi.fn(async () => jsonResponse(401, INVALID_CREDENTIALS)) as any;
    await api.apiFetch('/api/auth/login', { method: 'POST', body: {} }).catch(() => {});
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('session ouverte qui a réellement expiré (SESSION_EXPIRED ou AUTH_REQUIRED) : « session expirée » affiché', async () => {
    for (const code of ['SESSION_EXPIRED', 'AUTH_REQUIRED']) {
      const onUnauthorized = vi.fn();
      api.setOnUnauthorized(onUnauthorized);
      api.setToken('cookie-session');
      globalThis.fetch = vi.fn(async () => jsonResponse(401, { success: false, code, error: 'Session invalide ou expirée' })) as any;
      await api.apiFetch('/api/catalog/products').catch(() => {});
      expect(onUnauthorized).toHaveBeenCalledWith('Votre session a expiré. Veuillez vous reconnecter.');
    }
  });

  it('aucune session ouverte (visiteur) : un 401 de session n’affiche pas « session expirée »', async () => {
    const onUnauthorized = vi.fn();
    api.setOnUnauthorized(onUnauthorized);
    globalThis.fetch = vi.fn(async () => jsonResponse(401, { success: false, code: 'AUTH_REQUIRED', error: 'Authentification requise' })) as any;
    await api.apiFetch('/api/catalog/products').catch(() => {});
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});

describe('Erreurs de champ et notification en haut de l’écran', () => {
  it('erreur affichée sous le champ : la notification identique n’est pas répétée en haut', async () => {
    api.setFieldErrorReporter(() => true); // le formulaire a affiché l'erreur sous le champ
    globalThis.fetch = vi.fn(async () => jsonResponse(401, INVALID_CREDENTIALS)) as any;
    const err: any = await api.apiFetch('/api/auth/login', { method: 'POST', skipAuth: true, body: {} }).catch((e) => e);
    expect(err.shownInline).toBe(true);
    expect(err.fields).toEqual(INVALID_CREDENTIALS.fields);
    api.showToast(err.message, 'error');
    expect(toasts).toEqual([]);
    api.showToast('Produit enregistré', 'success'); // les confirmations restent en haut
    expect(toasts).toEqual([{ message: 'Produit enregistré', type: 'success' }]);
  });

  it('écran redessiné juste après (force) : la notification est affichée malgré l’erreur sous le champ', async () => {
    api.setFieldErrorReporter(() => true);
    globalThis.fetch = vi.fn(async () => jsonResponse(403, { success: false, error: { code: 'DISCOUNT_APPROVAL_REQUIRED', message: 'Remise refusée.' }, fields: [{ field: 'discountAmount', message: 'Remise refusée.' }] })) as any;
    const err: any = await api.apiFetch('/api/sales/x', { method: 'PUT', body: { discountAmount: 900 } }).catch((e) => e);
    expect(err.shownInline).toBe(true);
    api.showToast(`Ticket enregistré sans la remise : ${err.message}`, 'warning', { force: true });
    expect(toasts.length).toBe(1);
    expect(toasts[0].message).toMatch(/Remise refusée/);
  });

  it('erreur sans champ (serveur indisponible) : notification en haut conservée', async () => {
    api.setFieldErrorReporter(() => true);
    globalThis.fetch = vi.fn(async () => jsonResponse(503, { success: false, error: 'Service indisponible' })) as any;
    const err: any = await api.apiFetch('/api/catalog/products').catch((e) => e);
    expect(err.shownInline).toBeUndefined();
    api.showToast(err.message, 'error');
    expect(toasts.length).toBe(1);
  });

  it('anciennes réponses Zod (issues) converties en erreurs de champ', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse(400, { success: false, error: 'Au moins 8 caractères.', issues: [{ path: 'password', message: 'Au moins 8 caractères.' }] })
    ) as any;
    const err: any = await api.apiFetch('/api/auth/register', { method: 'POST', body: {} }).catch((e) => e);
    expect(err.fields).toEqual([{ field: 'password', message: 'Au moins 8 caractères.' }]);
  });
});

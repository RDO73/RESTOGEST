import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Coupure de la connexion côté écran (src/public/js/api.js et connection-watch.js), avec un navigateur
 * minimal simulé : une réponse « base perdue » (503 DB_CONNECTION_LOST), une passerelle muette (502/504) ou
 * une absence de réponse signalent « connexion perdue » avec un seul message clair ; une réponse réussie
 * signale le retour. Le panier de la caisse (avec sa clé anti-doublon) est gardé sur l'appareil.
 */

type ApiModule = typeof import('../src/public/js/api.js');
type WatchModule = typeof import('../src/public/js/connection-watch.js');
let api: ApiModule;
let watch: WatchModule;
const events: string[] = [];
const store = new Map<string, string>();

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeAll(async () => {
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => store.set(k, String(v)),
    removeItem: (k: string) => store.delete(k),
  };
  (globalThis as any).document = {
    cookie: '',
    getElementById: () => null,
    createElement: () => ({ className: '', textContent: '', remove: () => {} }),
  };
  const target = new EventTarget();
  (globalThis as any).window = target;
  for (const name of ['restogest:connection-lost', 'restogest:connection-ok']) target.addEventListener(name, () => events.push(name));
  api = await import('../src/public/js/api.js');
  watch = await import('../src/public/js/connection-watch.js');
});

beforeEach(() => {
  events.length = 0;
  store.clear();
});

describe('Connexion perdue : un seul message, signalé à l’application', () => {
  it('503 DB_CONNECTION_LOST : « Connexion perdue, nouvel essai en cours… », erreur marquée connexion perdue', async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse(503, { success: false, code: 'DB_CONNECTION_LOST', error: 'x' })) as any;
    const err: any = await api.apiFetch('/api/sales/express', { method: 'POST', body: {} }).catch((e) => e);
    expect(err.message).toBe('Connexion perdue, nouvel essai en cours…');
    expect(err.connectionLost).toBe(true);
    expect(api.isConnectionLossError(err)).toBe(true);
    expect(events).toEqual(['restogest:connection-lost']);
  });

  it('passerelle sans réponse (502, 504) et serveur muet : même message', async () => {
    for (const status of [502, 504]) {
      globalThis.fetch = vi.fn(async () => new Response('Bad gateway', { status })) as any;
      const err: any = await api.apiFetch('/api/sales').catch((e) => e);
      expect(err.connectionLost).toBe(true);
    }
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as any;
    const net: any = await api.apiFetch('/api/sales').catch((e) => e);
    expect(api.isConnectionLossError(net)).toBe(true);
    expect(events.filter((e) => e === 'restogest:connection-lost')).toHaveLength(3);
  });

  it('une erreur de saisie (400) ou un 503 « administration indisponible » n’est pas une coupure', async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse(400, { success: false, error: 'Quantité invalide' })) as any;
    const bad: any = await api.apiFetch('/api/sales', { method: 'POST', body: {} }).catch((e) => e);
    expect(api.isConnectionLossError(bad)).toBe(false);
    globalThis.fetch = vi.fn(async () => jsonResponse(503, { success: false, code: 'ADMIN_CRYPTO_UNAVAILABLE', error: { message: 'x' } })) as any;
    const adm: any = await api.apiFetch('/api/x').catch((e) => e);
    expect(api.isConnectionLossError(adm)).toBe(false);
    expect(events).toEqual([]);
  });

  it('réponse réussie : retour de la connexion signalé', async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse(200, { success: true, data: [] })) as any;
    await api.apiFetch('/api/sales');
    expect(events).toEqual(['restogest:connection-ok']);
  });
});

describe('Panier de la caisse gardé sur l’appareil', () => {
  const cart = { serviceMode: 'dine_in', items: [{ product_id: 'p1', quantity: 2, unit_price: 1500 }], expressIdempotencyKey: 'cle-anti-doublon-1234' };

  it('gardé avec sa clé anti-doublon, retrouvé pour le même restaurant et le même compte seulement', () => {
    watch.savePosCart('resto-1', 'user-1', cart);
    expect(watch.loadPosCart('resto-1', 'user-1')).toEqual(cart);
    expect(watch.loadPosCart('resto-1', 'user-2')).toBeNull();
    expect(watch.loadPosCart('resto-2', 'user-1')).toBeNull();
  });

  it('panier vide ou vente encaissée : la copie est effacée ; copie de plus de 24 h ignorée', () => {
    watch.savePosCart('resto-1', 'user-1', cart);
    watch.savePosCart('resto-1', 'user-1', { items: [] });
    expect(watch.loadPosCart('resto-1', 'user-1')).toBeNull();
    store.set('rg_pos_cart_resto-1_user-1', JSON.stringify({ at: Date.now() - 25 * 3600 * 1000, cart }));
    expect(watch.loadPosCart('resto-1', 'user-1')).toBeNull();
    expect(store.has('rg_pos_cart_resto-1_user-1')).toBe(false);
  });

  it('déconnexion : la copie est effacée', () => {
    watch.savePosCart('resto-1', 'user-1', cart);
    watch.clearPosCart('resto-1', 'user-1');
    expect(watch.loadPosCart('resto-1', 'user-1')).toBeNull();
  });
});

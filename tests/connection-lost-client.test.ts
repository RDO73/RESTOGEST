import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

/* ---------- Bandeau : un seul message, à une place qui ne cache rien ---------- */

class FakeEl {
  id = '';
  className = '';
  innerHTML = '';
  textContent = '';
  dataset: Record<string, string> = {};
  children: FakeEl[] = [];
  parentElement: FakeEl | null = null;
  classList = {
    toggle: (c: string, on?: boolean) => {
      const has = this.className.split(/\s+/).includes(c);
      const want = on === undefined ? !has : on;
      if (want && !has) this.className = `${this.className} ${c}`.trim();
      if (!want && has) this.className = this.className.split(/\s+/).filter((x) => x !== c).join(' ');
    },
    add: (c: string) => this.classList.toggle(c, true),
    remove: (c: string) => this.classList.toggle(c, false),
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  };
  constructor(id = '', className = '') {
    this.id = id;
    this.className = className;
  }
  setAttribute() {}
  addEventListener() {}
  appendChild(c: FakeEl) {
    c.remove();
    this.children.push(c);
    c.parentElement = this;
    return c;
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
    this.parentElement = null;
  }
}

describe('Bandeau « Connexion perdue » : seul message, sans rien cacher', () => {
  const POS_LINE =
    'La vente n’est pas encore confirmée. Le panier est gardé. Quand la connexion revient, appuyez de nouveau sur « Encaisser et finaliser » : aucun doublon ne sera créé.';
  let body: FakeEl;
  let footer: FakeEl;
  let toasts: FakeEl;
  let desktop = true;
  const previousDocument = (globalThis as any).document;

  const find = (root: FakeEl, id: string): FakeEl | null => {
    if (root.id === id) return root;
    for (const c of root.children) {
      const hit = find(c, id);
      if (hit) return hit;
    }
    return null;
  };
  const banner = () => find(body, 'connection-lost-banner');

  beforeAll(() => {
    (globalThis as any).window.matchMedia = () => ({ matches: desktop, addEventListener: () => {} });
    watch.installConnectionWatch({ isActive: () => true, onLost: () => {}, onRestored: () => {} });
  });

  beforeEach(() => {
    vi.useFakeTimers();
    body = new FakeEl('body');
    const sidebar = body.appendChild(new FakeEl('app-sidebar', 'sidebar'));
    footer = sidebar.appendChild(new FakeEl('', 'sidebar-footer'));
    toasts = body.appendChild(new FakeEl('toast-container', 'toast-container'));
    (globalThis as any).document = {
      cookie: '',
      body,
      getElementById: (id: string) => find(body, id),
      querySelector: (sel: string) => (sel === '#app-sidebar .sidebar-footer' ? footer : null),
      createElement: () => new FakeEl(),
    };
    desktop = true;
  });

  // Retour à l'état « connecté » entre deux essais, et à la page minimale des autres tests.
  afterEach(() => {
    watch.markConnectionRestored();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    (globalThis as any).document = previousDocument;
  });

  it('ordinateur : le bandeau est dans la barre latérale, au-dessus du voyant (rien par-dessus le panier ni le titre)', () => {
    watch.markConnectionLost('database');
    const el = banner()!;
    expect(el).not.toBeNull();
    expect(el.parentElement).toBe(footer);
    expect(el.classList.contains('connection-lost-banner--sidebar')).toBe(true);
    expect(el.innerHTML).toContain('Connexion perdue, nouvel essai en cours…');
    expect(el.innerHTML).toContain('MyRestoGest se reconnecte tout seul.');
  });

  it('téléphone : le bandeau reste en bas de l’écran (hors de la barre latérale)', () => {
    desktop = false;
    watch.markConnectionLost('database');
    const el = banner()!;
    expect(el.parentElement).toBe(body);
    expect(el.classList.contains('connection-lost-banner--sidebar')).toBe(false);
  });

  it('caisse : la deuxième ligne dit que la vente n’est pas confirmée et qu’il n’y aura aucun doublon', () => {
    watch.markConnectionLost('database');
    watch.setConnectionLostDetail(POS_LINE);
    const html = banner()!.innerHTML;
    expect(html).toContain('Connexion perdue, nouvel essai en cours…');
    expect(html).toContain('La vente n’est pas encore confirmée.');
    expect(html).toContain('aucun doublon ne sera créé');
    expect(html).not.toContain('MyRestoGest se reconnecte tout seul.');
  });

  it('pendant la coupure, aucun message noir de connexion en double ; les vraies erreurs restent affichées', async () => {
    watch.markConnectionLost('database');
    api.showToast('Connexion perdue, nouvel essai en cours…', 'error');
    api.showToast('Connexion perdue, nouvel essai en cours…', 'warning');
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as any;
    const net: any = await api.apiFetch('/api/sales').catch((e) => e);
    api.showToast(net.message, 'error');
    globalThis.fetch = vi.fn(async () => jsonResponse(503, { success: false, code: 'DB_CONNECTION_LOST', error: 'x' })) as any;
    const db: any = await api.apiFetch('/api/sales').catch((e) => e);
    api.showToast(db.message, 'error');
    expect(toasts.children).toHaveLength(0);
    api.showToast('Stock insuffisant pour Coca-Cola.', 'error');
    expect(toasts.children).toHaveLength(1);
  });

  it('hors coupure, les messages de connexion s’affichent normalement (aucun bandeau)', () => {
    api.showToast('Connexion perdue, nouvel essai en cours…', 'warning');
    expect(toasts.children).toHaveLength(1);
  });

  it('retour : le même cadre passe au vert « Connexion rétablie. », puis disparaît ; la ligne de la caisse est effacée', () => {
    watch.markConnectionLost('database');
    watch.setConnectionLostDetail(POS_LINE);
    watch.markConnectionRestored();
    const el = banner()!;
    expect(el.parentElement).toBe(footer);
    expect(el.classList.contains('is-restored')).toBe(true);
    expect(el.innerHTML).toContain('Connexion rétablie.');
    expect(toasts.children).toHaveLength(0);
    vi.advanceTimersByTime(3100);
    expect(banner()).toBeNull();
    watch.markConnectionLost('database');
    expect(banner()!.innerHTML).toContain('MyRestoGest se reconnecte tout seul.');
  });
});

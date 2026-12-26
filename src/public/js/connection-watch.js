/**
 * Connexion perdue (Internet, serveur ou base de données) : un seul message clair, des essais automatiques,
 * puis le retour à la normale sans intervention.
 *
 * - api.js signale « restogest:connection-lost » (réponse 502/503/504 ou aucune réponse) et
 *   « restogest:connection-ok » (réponse réussie).
 * - Pendant la coupure : bandeau « Connexion perdue, nouvel essai en cours… » (seul message à l'écran),
 *   dans la barre latérale sur ordinateur et tablette, en bas sur téléphone ; vérification toutes les
 *   3 secondes, rien n'est effacé ni déplacé à l'écran. Deuxième ligne propre à la caisse si une vente
 *   n'a pas pu être confirmée (setConnectionLostDetail).
 * - Au retour : le bandeau passe au vert « Connexion rétablie. » puis disparaît ; données rechargées.
 *
 * Le panier de la caisse est aussi gardé sur l'appareil (avec sa clé anti-doublon) : un rechargement de
 * la page pendant la coupure ne fait perdre aucune vente en cours, et le nouvel envoi ne crée jamais
 * une seconde vente (le serveur reconnaît la clé).
 */
import { CONNECTION_LOST_MESSAGE, esc, probeServerConnection } from './api.js';

const RETRY_EVERY_MS = 3000;
const BANNER_ID = 'connection-lost-banner';
const BOOT_SCREEN_ID = 'connection-boot-screen';

const RESTORED_SHOWN_MS = 3000;
const DEFAULT_DETAIL = 'MyRestoGest se reconnecte tout seul. Inutile de recharger la page.';
/** Ordinateur et tablette : la barre latérale est affichée (même seuil que styles.css). */
const SIDEBAR_QUERY = '(min-width: 769px)';

const watch = {
  lost: false,
  kind: 'database',
  detail: null,
  timer: null,
  restoredTimer: null,
  checking: false,
  hooks: null,
};

function bannerText(kind) {
  return kind === 'internet_offline'
    ? 'Internet coupé sur cet appareil, nouvel essai en cours…'
    : CONNECTION_LOST_MESSAGE;
}

function sidebarShown() {
  try {
    return Boolean(window.matchMedia?.(SIDEBAR_QUERY).matches);
  } catch {
    return false;
  }
}

/**
 * Place du bandeau. Ordinateur et tablette : dans la barre latérale, juste au-dessus du voyant de connexion,
 * posé par-dessus la fin du menu : il ne cache ni le titre, ni les produits, ni le panier, ni « Encaisser »,
 * et rien ne bouge à l'écran. Téléphone : en bas de l'écran, au-dessus de la barre de navigation (styles.css).
 */
function placeBanner(el) {
  const footer = sidebarShown() ? document.querySelector('#app-sidebar .sidebar-footer') : null;
  const parent = footer || document.body;
  el.classList.toggle('connection-lost-banner--sidebar', Boolean(footer));
  if (el.parentElement !== parent) parent.appendChild(el);
  if (el.innerHTML) reserveRoom(el);
}

function bannerElement() {
  let el = document.getElementById(BANNER_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = BANNER_ID;
    el.className = 'connection-lost-banner';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
  }
  placeBanner(el);
  return el;
}

function showBanner() {
  if (watch.restoredTimer) {
    clearTimeout(watch.restoredTimer);
    watch.restoredTimer = null;
  }
  const el = bannerElement();
  el.classList.remove('is-restored');
  el.innerHTML = `
    <span class="connection-lost-spinner rg-spin" aria-hidden="true"></span>
    <span class="connection-lost-text">
      <strong>${esc(bannerText(watch.kind))}</strong>
      <span class="connection-lost-detail">${esc(watch.detail || DEFAULT_DETAIL)}</span>
    </span>`;
  reserveRoom(el);
}

/** Retour de la connexion : même cadre, au même endroit, en vert, puis il disparaît (aucun message par-dessus l'écran). */
function showRestoredBanner() {
  const el = document.getElementById(BANNER_ID);
  if (!el) return;
  el.classList.add('is-restored');
  el.innerHTML = `
    <span class="connection-restored-mark" aria-hidden="true">✓</span>
    <span class="connection-lost-text"><strong>Connexion rétablie.</strong></span>`;
  reserveRoom(el);
  watch.restoredTimer = setTimeout(() => {
    watch.restoredTimer = null;
    hideBanner();
  }, RESTORED_SHOWN_MS);
}

/**
 * Téléphone : le bandeau reste en bas de l'écran. Pour qu'il ne garde jamais sous lui le bas de la page
 * (« Encaisser et finaliser »), la page reçoit en bas une place de la hauteur du bandeau : il suffit de faire
 * défiler pour tout voir. Rien ne bouge tout seul (la place est ajoutée à la fin de la page).
 */
function reserveRoom(el) {
  const body = document.body;
  if (!body?.classList) return;
  const onPhone = !el.classList.contains('connection-lost-banner--sidebar');
  body.classList.toggle('connection-banner-open', onPhone);
  if (onPhone && body.style?.setProperty) body.style.setProperty('--connection-banner-room', `${Math.ceil(el.offsetHeight || 0) + 12}px`);
}

function hideBanner() {
  document.getElementById(BANNER_ID)?.remove();
  document.body?.classList?.remove('connection-banner-open');
}

/**
 * Deuxième ligne du bandeau pendant la coupure (ex. caisse : « La vente n'est pas encore confirmée… »).
 * null remet la phrase habituelle. Effacée au retour de la connexion.
 */
export function setConnectionLostDetail(text) {
  watch.detail = text ? String(text) : null;
  if (watch.lost && document.getElementById(BANNER_ID)) showBanner();
}

async function checkConnectionBack() {
  if (watch.checking || !watch.lost) return;
  watch.checking = true;
  try {
    const diag = await probeServerConnection({ timeoutMs: 5000 });
    if (diag.ok) markConnectionRestored();
  } finally {
    watch.checking = false;
  }
}

/** Entrée en coupure : bandeau et essais automatiques (sans effet hors de l'application connectée). */
export function markConnectionLost(kind = 'database') {
  if (!watch.hooks?.isActive?.()) return;
  if (!watch.lost) {
    watch.lost = true;
    watch.kind = kind;
    showBanner();
    watch.hooks.onLost?.(kind);
  }
  if (!watch.timer) watch.timer = setInterval(checkConnectionBack, RETRY_EVERY_MS);
}

/** Retour de la connexion : bandeau retiré, message de retour, rechargement des données. */
export function markConnectionRestored() {
  if (watch.timer) {
    clearInterval(watch.timer);
    watch.timer = null;
  }
  if (!watch.lost) return;
  watch.lost = false;
  watch.detail = null;
  showRestoredBanner();
  watch.hooks?.onRestored?.();
}

export function isConnectionLost() {
  return watch.lost;
}

/**
 * Branche la surveillance. hooks : isActive() (application ouverte avec une session), onLost(kind),
 * onRestored().
 */
export function installConnectionWatch(hooks) {
  watch.hooks = hooks;
  window.addEventListener('restogest:connection-lost', (e) => markConnectionLost(e?.detail?.kind || 'database'));
  window.addEventListener('restogest:connection-ok', () => {
    if (watch.lost) markConnectionRestored();
  });
  // Fenêtre agrandie ou réduite pendant la coupure : le bandeau suit (barre latérale ou bas de l'écran).
  try {
    window.matchMedia?.(SIDEBAR_QUERY).addEventListener?.('change', () => {
      const el = document.getElementById(BANNER_ID);
      if (el) placeBanner(el);
    });
  } catch {
    // navigateur ancien : le bandeau reste où il est
  }
}

/**
 * Démarrage de l'application pendant une coupure : écran d'attente au lieu de la page d'accueil du site,
 * nouvel essai toutes les 3 secondes. `attempt` renvoie la réponse, ou lève une erreur de connexion
 * (isConnectionLoss(err) vrai) pour réessayer. « Voir la page d'accueil » arrête l'attente.
 */
export async function retryUntilConnected(attempt, isConnectionLoss) {
  let stopped = false;
  for (;;) {
    try {
      const result = await attempt();
      document.getElementById(BOOT_SCREEN_ID)?.remove();
      return result;
    } catch (err) {
      if (!isConnectionLoss(err) || stopped) {
        document.getElementById(BOOT_SCREEN_ID)?.remove();
        throw err;
      }
      if (!document.getElementById(BOOT_SCREEN_ID)) {
        const screen = document.createElement('div');
        screen.id = BOOT_SCREEN_ID;
        screen.className = 'connection-boot-screen';
        screen.setAttribute('role', 'status');
        screen.setAttribute('aria-live', 'polite');
        screen.innerHTML = `
          <div class="connection-boot-card">
            <span class="connection-lost-spinner rg-spin" aria-hidden="true"></span>
            <h2>${esc(CONNECTION_LOST_MESSAGE)}</h2>
            <p>Votre compte reste ouvert. MyRestoGest s’ouvrira tout seul dès que la connexion reviendra.</p>
            <button type="button" class="btn btn-outline btn-sm" id="connection-boot-site">Voir la page d’accueil</button>
          </div>`;
        document.body.appendChild(screen);
        screen.querySelector('#connection-boot-site')?.addEventListener('click', () => {
          stopped = true;
          screen.remove();
        });
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_EVERY_MS));
      if (stopped) throw err;
    }
  }
}

/* ---------- Panier de la caisse gardé sur l'appareil ---------- */

const CART_KEY_PREFIX = 'rg_pos_cart_';
const CART_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function cartKey(companyId, userId) {
  return companyId && userId ? `${CART_KEY_PREFIX}${companyId}_${userId}` : null;
}

/** Garde le panier en cours (articles + clé anti-doublon) ; un panier vide efface la copie. */
export function savePosCart(companyId, userId, cart) {
  const key = cartKey(companyId, userId);
  if (!key) return;
  try {
    if (cart && Array.isArray(cart.items) && cart.items.length > 0) {
      localStorage.setItem(key, JSON.stringify({ at: Date.now(), cart }));
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // stockage plein ou interdit : le panier reste au moins en mémoire
  }
}

/** Panier gardé de moins de 24 heures pour ce restaurant et ce compte, sinon null. */
export function loadPosCart(companyId, userId) {
  const key = cartKey(companyId, userId);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (!saved?.cart || !Array.isArray(saved.cart.items) || saved.cart.items.length === 0 || Date.now() - Number(saved.at || 0) > CART_MAX_AGE_MS) {
      localStorage.removeItem(key);
      return null;
    }
    return saved.cart;
  } catch {
    return null;
  }
}

export function clearPosCart(companyId, userId) {
  const key = cartKey(companyId, userId);
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

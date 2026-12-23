/**
 * Connexion perdue (Internet, serveur ou base de données) : un seul message clair, des essais automatiques,
 * puis le retour à la normale sans intervention.
 *
 * - api.js signale « restogest:connection-lost » (réponse 502/503/504 ou aucune réponse) et
 *   « restogest:connection-ok » (réponse réussie).
 * - Pendant la coupure : bandeau « Connexion perdue, nouvel essai en cours… » en haut de l'écran,
 *   vérification toutes les 3 secondes, rien n'est effacé à l'écran.
 * - Au retour : bandeau retiré, « Connexion rétablie », données rechargées par l'application.
 *
 * Le panier de la caisse est aussi gardé sur l'appareil (avec sa clé anti-doublon) : un rechargement de
 * la page pendant la coupure ne fait perdre aucune vente en cours, et le nouvel envoi ne crée jamais
 * une seconde vente (le serveur reconnaît la clé).
 */
import { CONNECTION_LOST_MESSAGE, esc, probeServerConnection } from './api.js';

const RETRY_EVERY_MS = 3000;
const BANNER_ID = 'connection-lost-banner';
const BOOT_SCREEN_ID = 'connection-boot-screen';

const watch = {
  lost: false,
  timer: null,
  checking: false,
  hooks: null,
};

function bannerText(kind) {
  return kind === 'internet_offline'
    ? 'Internet coupé sur cet appareil, nouvel essai en cours…'
    : CONNECTION_LOST_MESSAGE;
}

function showBanner(kind) {
  let el = document.getElementById(BANNER_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = BANNER_ID;
    el.className = 'connection-lost-banner';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  el.innerHTML = `
    <span class="connection-lost-spinner rg-spin" aria-hidden="true"></span>
    <span class="connection-lost-text">
      <strong>${esc(bannerText(kind))}</strong>
      <span>MyRestoGest se reconnecte tout seul. Inutile de recharger la page.</span>
    </span>`;
}

function hideBanner() {
  document.getElementById(BANNER_ID)?.remove();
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
    showBanner(kind);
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
  hideBanner();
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

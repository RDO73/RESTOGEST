const LEGACY_TOKEN_KEY = 'restogest_jwt_token';
const CSRF_COOKIE_NAME = 'restogest_csrf';

// Nettoyage de l'ancien stockage localStorage (migration vers cookie HttpOnly)
try {
  localStorage.removeItem(LEGACY_TOKEN_KEY);
} catch {
  // ignore
}

let sessionAuthenticated = false;
let onUnauthorizedHandler = null;
let fieldErrorReporter = null;
const inlineErrorMessages = new Map(); // message → expiration (ms) : notification déjà affichée sous un champ

/** Codes serveur signifiant qu'une session ouverte n'est plus valide (et non un simple refus d'identifiants). */
const SESSION_LOSS_CODES = new Set(['SESSION_EXPIRED', 'AUTH_REQUIRED']);

export function setOnUnauthorized(handler) {
  onUnauthorizedHandler = handler;
}

/** Branché par form-errors.js : affiche les erreurs de champ sous le formulaire envoyé (true si affichées). */
export function setFieldErrorReporter(fn) {
  fieldErrorReporter = fn;
}

/**
 * « Session expirée » uniquement si l'interface avait une session ouverte ET que le serveur dit qu'elle
 * n'est plus valide. Un mauvais mot de passe (401 INVALID_CREDENTIALS) ne déclenche jamais ce message.
 */
export function isSessionLoss(status, code, wasAuthenticated = sessionAuthenticated) {
  return status === 401 && wasAuthenticated && SESSION_LOSS_CODES.has(code);
}

/**
 * Complète une erreur avec le code et les champs renvoyés par le serveur, puis tente de les afficher
 * sous les champs du formulaire envoyé. Utilisé par apiFetch et par le client Super-Admin.
 */
export function attachServerFieldErrors(err, payload) {
  const code = payload?.code || (typeof payload?.error === 'object' ? payload?.error?.code : undefined);
  if (code) err.code = code;
  let fields = Array.isArray(payload?.fields) ? payload.fields : null;
  if (!fields && Array.isArray(payload?.issues)) {
    fields = payload.issues.filter((i) => i && i.path).map((i) => ({ field: i.path, message: i.message }));
  }
  if (fields && fields.length) {
    err.fields = fields;
    if (fieldErrorReporter && fieldErrorReporter(err)) {
      err.shownInline = true;
      inlineErrorMessages.set(err.message, Date.now() + 3000);
    }
  }
  return err;
}

/** Textes des erreurs de connexion (Internet, serveur, base) : déjà dits par le bandeau « Connexion perdue ». */
const CONNECTION_LOSS_TEXTS = new Set([
  'Connexion perdue, nouvel essai en cours…',
  'Connexion Internet indisponible : vérifiez votre réseau Wi-Fi ou mobile.',
  'Délai d’attente dépassé : le serveur MyRestoGest met trop de temps à répondre.',
  'Internet actif, mais le serveur MyRestoGest ne répond pas actuellement. Veuillez réessayer.',
]);

function isConnectionLossText(message) {
  return CONNECTION_LOSS_TEXTS.has(String(message ?? ''));
}

function isConnectionBannerShown() {
  return typeof document !== 'undefined' && Boolean(document.getElementById?.('connection-lost-banner'));
}

function isAlreadyShownInline(message) {
  const now = Date.now();
  for (const [msg, exp] of inlineErrorMessages) {
    if (exp < now) {
      inlineErrorMessages.delete(msg);
      continue;
    }
    if (msg && String(message).includes(msg)) {
      inlineErrorMessages.delete(msg);
      return true;
    }
  }
  return false;
}

export function getToken() {
  return sessionAuthenticated ? 'cookie-session' : null;
}

export function setToken(token) {
  sessionAuthenticated = Boolean(token);
  try {
    localStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    // ignore
  }
}

export function getCsrfToken() {
  const cookies = document.cookie ? document.cookie.split(';') : [];
  for (const part of cookies) {
    const [rawName, ...rest] = part.trim().split('=');
    if (rawName === CSRF_COOKIE_NAME && rest.length > 0) {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return rest.join('=');
      }
    }
  }
  return null;
}

export function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function showToast(message, type = 'info', { force = false, duration = 4500 } = {}) {
  // Erreur déjà affichée sous le champ concerné : pas de notification en double en haut de l'écran.
  // force : l'écran va être redessiné, le message sous le champ disparaîtrait avec lui.
  if (!force && (type === 'error' || type === 'warning') && isAlreadyShownInline(message)) return;
  // Connexion perdue : le bandeau jaune est le seul message ; pas de message noir en double par-dessus l'écran.
  if ((type === 'error' || type === 'warning') && isConnectionLossText(message) && isConnectionBannerShown()) return;
  const container = document.getElementById('toast-container');
  if (!container) return;
  // Un même message déjà à l'écran (double appel, double écouteur) n'est jamais affiché une seconde fois.
  const text = String(message ?? '');
  const twin = Array.from(container.children || []).find((t) => !t.classList?.contains('is-leaving') && t.textContent === text && t.dataset?.type === type);
  if (twin) return;
  const el = document.createElement('div');
  if (el.dataset) el.dataset.type = type;
  el.className = `toast toast-${type}`;
  el.textContent = message;
  container.appendChild(el);
  // Étape 3B : sortie en fondu (durée --m-fast, nulle en mouvement réduit), puis retrait
  setTimeout(() => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 180);
  }, duration);
}

// Nom de poste affiché sans le code technique ajouté en base pour garder des noms uniques
// (« Caissier (0e0ea7) », « Caissier #0e0ea7-123 » → « Caissier »).
export function roleLabel(name) {
  return String(name ?? '')
    .replace(/\s*#[0-9a-f]{6}-\d{3}$/i, '')
    .replace(/\s*\([0-9a-f]{6}\)$/i, '')
    .trim();
}
/** Le nom en base portait-il un code (poste aux autorisations personnalisées) ? */
export function roleIsPersonalized(name) {
  return roleLabel(name) !== String(name ?? '').trim();
}

// Indicatif et exemple de numéro selon le pays du restaurant (Guinée +224, Sénégal +221).
const PHONE_FORMATS = {
  GN: { dial: '+224', example: '+224 622 12 34 56' },
  SN: { dial: '+221', example: '+221 77 123 45 67' },
};
/** Pays du restaurant : code pays s'il est connu, sinon déduit de la devise (GNF → Guinée), Sénégal par défaut. */
export function countryOf(company) {
  const code = String(company?.country_code || company?.countryCode || '').toUpperCase();
  if (PHONE_FORMATS[code]) return code;
  return String(company?.currency || '').toUpperCase() === 'GNF' ? 'GN' : 'SN';
}
export function phoneExample(company) {
  return PHONE_FORMATS[countryOf(company)].example;
}
export function phoneDial(company) {
  return PHONE_FORMATS[countryOf(company)].dial;
}

/**
 * Monnaie affichée : « FCFA » pour le Sénégal (code XOF), « GNF » pour la Guinée. Le code ISO reste
 * celui de la base ; seul l'affichage change. Même règle partout (application, tickets, WhatsApp, menu QR).
 */
const CURRENCY_LABELS = { XOF: 'FCFA', GNF: 'GNF' };
export function currencyLabel(code) {
  const c = String(code || 'XOF').trim().toUpperCase();
  return CURRENCY_LABELS[c] || c;
}

/**
 * Séparateur des milliers : espace insécable ordinaire (U+00A0). Le format français du navigateur
 * utilise une espace fine (U+202F) que certaines polices n'affichent pas (« 1500 », « -441700 »).
 */
export function groupDigits(text) {
  return String(text).replace(/[\u202F\u2009]/g, '\u00A0');
}

export function fmtNumber(num, { min = 0, max = 2 } = {}) {
  return groupDigits(Number(num).toLocaleString('fr-FR', { minimumFractionDigits: min, maximumFractionDigits: max }));
}

/** Monnaies sans centimes : l'affichage est arrondi au franc près (le calcul en base ne change pas). */
const WHOLE_UNIT_CURRENCIES = new Set(['XOF', 'GNF']);

export function fmtMoney(val, currency = 'XOF') {
  const num = Number(val || 0);
  const label = currencyLabel(currency);
  if (Number.isNaN(num)) return `0\u00A0${label}`;
  const code = String(currency || 'XOF').trim().toUpperCase();
  if (WHOLE_UNIT_CURRENCIES.has(code)) {
    // 212,5 → 213 ; -587,5 → -588 (arrondi symétrique) ; -0,4 → 0 (jamais « -0 »)
    const rounded = Math.sign(num) * Math.round(Math.abs(num)) || 0;
    return `${fmtNumber(rounded, { max: 0 })}\u00A0${label}`;
  }
  return `${fmtNumber(num)}\u00A0${label}`;
}

export function fmtQty(val) {
  const num = Number(val || 0);
  if (Number.isNaN(num)) return '0';
  return fmtNumber(num, { max: 3 });
}

export function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function isBrowserOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/**
 * Vérifie activement l'état réel de la connexion et distingue les 4 états :
 * 1. internet_offline    : Navigateur hors connexion réseau
 * 2. server_unreachable  : Internet actif, mais l'API MyRestoGest ne répond pas
 * 3. server_ok           : Serveur et base de données opérationnels
 * 4. service_degraded    : Le serveur répond, mais une dépendance (ex. base de données) est en erreur
 */
export async function probeServerConnection(opts = {}) {
  const timeoutMs = Number(opts.timeoutMs || 6500);
  if (isBrowserOffline()) {
    return {
      state: 'internet_offline',
      ok: false,
      label: 'Internet indisponible',
      message: 'Connexion Internet indisponible : votre appareil est hors ligne. Vérifiez votre Wi-Fi ou vos données mobiles.',
      health: null,
    };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`/health?_t=${Date.now()}`, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    });
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }

    if (res.ok && payload?.status === 'ok') {
      return {
        state: 'server_ok',
        ok: true,
        label: 'Serveur accessible',
        message: 'Connexion au serveur MyRestoGest établie et opérationnelle.',
        health: payload,
      };
    }

    return {
      state: 'service_degraded',
      ok: false,
      label: 'Service dégradé',
      message:
        payload?.message ||
        'Le serveur MyRestoGest répond, mais une dépendance interne (base de données) est temporairement indisponible.',
      health: payload,
    };
  } catch {
    if (isBrowserOffline()) {
      return {
        state: 'internet_offline',
        ok: false,
        label: 'Internet indisponible',
        message: 'Connexion Internet indisponible : votre appareil est hors ligne.',
        health: null,
      };
    }
    return {
      state: 'server_unreachable',
      ok: false,
      label: 'Serveur inaccessible',
      message: 'Internet est disponible, mais le serveur MyRestoGest ne répond pas actuellement. Réessayez dans quelques secondes.',
      health: null,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Message unique montré au restaurateur quand la connexion (Internet, serveur ou base) est perdue. */
export const CONNECTION_LOST_MESSAGE = 'Connexion perdue, nouvel essai en cours…';

/** Codes HTTP qui signifient « connexion perdue » et non une erreur de saisie : le même envoi pourra être refait. */
const CONNECTION_LOSS_STATUSES = new Set([502, 503, 504]);

/** Vrai si l'erreur vient d'une connexion perdue (Internet, serveur ou base) : rien n'a été refusé, il faut réessayer. */
export function isConnectionLossError(err) {
  return Boolean(err && (err.isNetworkError || err.connectionLost));
}

function emitConnectionEvent(name, detail) {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  } catch {
    // navigateur sans CustomEvent : l'appelant affiche quand même son message
  }
}

export async function apiFetch(url, options = {}) {
  const {
    skipAuth = false,
    ignoreUnauthorized = false,
    timeoutMs = 15000,
    ...fetchInit
  } = options;

  const method = (fetchInit.method || 'GET').toUpperCase();
  const headers = {
    ...(fetchInit.body ? { 'Content-Type': 'application/json' } : {}),
    ...(fetchInit.headers || {}),
  };
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !skipAuth) {
    const csrf = getCsrfToken();
    if (csrf) headers['X-CSRF-Token'] = csrf;
  }

  const controller = !fetchInit.signal && typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;

  let res;
  try {
    res = await fetch(url, {
      ...fetchInit,
      cache: method === 'GET' ? (fetchInit.cache || 'no-store') : fetchInit.cache,
      credentials: 'same-origin',
      headers,
      signal: fetchInit.signal || (controller ? controller.signal : undefined),
      body: fetchInit.body && typeof fetchInit.body !== 'string' ? JSON.stringify(fetchInit.body) : fetchInit.body,
    });
  } catch (rawErr) {
    if (timer) clearTimeout(timer);
    emitConnectionEvent('restogest:connection-lost', { kind: isBrowserOffline() ? 'internet_offline' : 'server_unreachable' });
    if (isBrowserOffline()) {
      const offlineErr = new Error('Connexion Internet indisponible : vérifiez votre réseau Wi-Fi ou mobile.');
      offlineErr.isNetworkError = true;
      offlineErr.connectionState = 'internet_offline';
      throw offlineErr;
    }
    if (rawErr && rawErr.name === 'AbortError') {
      const timeoutErr = new Error('Délai d’attente dépassé : le serveur MyRestoGest met trop de temps à répondre.');
      timeoutErr.isNetworkError = true;
      timeoutErr.connectionState = 'server_unreachable';
      throw timeoutErr;
    }
    const netErr = new Error('Internet actif, mais le serveur MyRestoGest ne répond pas actuellement. Veuillez réessayer.');
    netErr.isNetworkError = true;
    netErr.connectionState = 'server_unreachable';
    throw netErr;
  } finally {
    if (timer) clearTimeout(timer);
  }

  let payload = null;
  const text = await res.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text };
    }
  }

  if (!res.ok) {
    const errCode = payload?.code || (typeof payload?.error === 'object' ? payload?.error?.code : undefined);
    // Base injoignable (503 DB_CONNECTION_LOST) ou passerelle sans réponse (502, 504) : connexion perdue.
    const connectionLost = CONNECTION_LOSS_STATUSES.has(res.status) && (res.status !== 503 || errCode === 'DB_CONNECTION_LOST' || !errCode);
    if (connectionLost) emitConnectionEvent('restogest:connection-lost', { kind: 'database', status: res.status });
    if (!ignoreUnauthorized && onUnauthorizedHandler && isSessionLoss(res.status, errCode)) {
      onUnauthorizedHandler('Votre session a expiré. Veuillez vous reconnecter.');
    }
    const issueMsg = payload?.issues?.[0]?.message || null;
    const rawMsg =
      (Array.isArray(payload?.fields) && payload.fields[0]?.message) ||
      issueMsg ||
      (typeof payload?.error === 'object' ? payload?.error?.message : null) ||
      payload?.message ||
      (typeof payload?.error === 'string' ? payload.error : null);
    let friendly = rawMsg || 'Une erreur est survenue. Veuillez réessayer.';
    if (res.status === 429 && !rawMsg) {
      friendly = 'Trop de tentatives rapprochées. Veuillez patienter quelques instants.';
    } else if (res.status >= 500) {
      friendly = rawMsg && res.status === 503
        ? rawMsg
        : 'Le serveur MyRestoGest répond, mais le service rencontre une perturbation temporaire.';
    }
    const err = new Error(friendly);
    err.status = res.status;
    if (errCode) err.code = errCode;
    // Lot C : précisions jointes à certaines erreurs (ex. produit archivé du même nom à restaurer).
    if (payload && typeof payload.error === 'object' && payload.error?.details) err.details = payload.error.details;
    // Lecture seule : l'application affiche la fenêtre « Régulariser mon abonnement » (app.js).
    if (res.status === 403 && errCode === 'SUBSCRIPTION_EXPIRED_READ_ONLY' && typeof window !== 'undefined') {
      try {
        window.dispatchEvent(new CustomEvent('restogest:subscription-read-only', { detail: { message: friendly } }));
      } catch {
        // navigateur sans CustomEvent : le message d'erreur reste affiché par l'appelant
      }
    }
    if (connectionLost) {
      err.connectionLost = true;
      err.message = CONNECTION_LOST_MESSAGE;
    }
    if (res.status >= 500) {
      err.connectionState = 'service_degraded';
    } else {
      attachServerFieldErrors(err, payload);
    }
    throw err;
  }

  emitConnectionEvent('restogest:connection-ok');

  // Écriture acceptée : l'application libère le formulaire qui vient d'être enregistré (rafraîchissement repris).
  if (method !== 'GET' && typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent('restogest:write-ok'));
    } catch {
      // sans effet
    }
  }
  return payload;
}

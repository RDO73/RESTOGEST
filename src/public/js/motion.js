// Étape 3B : système d'animations commun à toute l'application (styles : section « SYSTÈME D'ANIMATIONS » de styles.css).
//
// Règles tenues ici (et vérifiées par tests/motion.test.ts) :
// - « tire et oublie » : aucune fonction ne renvoie de promesse qu'une action attendrait ; une action (encaisser,
//   valider, envoyer en cuisine) part immédiatement, l'animation suit sur l'écran déjà rendu ;
// - ce module n'ajoute ou ne retire QUE des classes « m-* » : il ne touche jamais disabled, aria-disabled ni les
//   gestionnaires d'événements (le verrouillage « lecture seule » reste intact) ;
// - countUp() ne lit que le texte déjà affiché : une valeur masquée (« ••• », « Masqué ») n'est jamais animée et
//   aucune donnée cachée n'est lue ;
// - mouvement réduit : préférence de l'appareil (prefers-reduced-motion) OU option « Réduire les animations »
//   (Mon compte), enregistrée sur l'appareil (localStorage) : aucune animation, état final immédiat.

export const REDUCE_MOTION_KEY = 'rg-reduce-motion';
const REDUCED_CLASS = 'rg-reduce-motion';

function mediaReduced() {
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** Préférence de l'appareil (réglage du système). */
export function reducedByDevice() {
  return mediaReduced();
}

/** Option « Réduire les animations » choisie dans Mon compte (sur cet appareil). */
export function reducedByUser() {
  try {
    return localStorage.getItem(REDUCE_MOTION_KEY) === '1';
  } catch {
    return false;
  }
}

export function isReduced() {
  return reducedByDevice() || reducedByUser();
}

/** Pose html.rg-reduce-motion : toutes les durées --m-* passent à 0 (état final direct). */
export function applyMotionPreference(root = typeof document !== 'undefined' ? document.documentElement : null) {
  if (root) root.classList.toggle(REDUCED_CLASS, isReduced());
}

export function setReduceMotion(on) {
  try {
    if (on) localStorage.setItem(REDUCE_MOTION_KEY, '1');
    else localStorage.removeItem(REDUCE_MOTION_KEY);
  } catch {
    // stockage indisponible (navigation privée stricte) : la préférence vaut pour la page en cours
  }
  applyMotionPreference();
}

// ---------- Marques à usage unique ----------
// Une action pose une marque (ex. « produit ajouté ») ; le prochain rendu la consomme pour animer CE seul élément.
// Un rendu suivant (rafraîchissement, autre clic) ne rejoue donc rien.
const marks = new Set();

export function mark(key) {
  if (key) marks.add(String(key));
}

/** Renvoie la classe si la marque existe (et la consomme), sinon une chaîne vide. */
export function take(key, cls) {
  const k = String(key);
  if (!marks.has(k)) return '';
  marks.delete(k);
  return isReduced() ? '' : cls;
}

/** Vide les marques non consommées (changement d'écran). */
export function clearMarks() {
  marks.clear();
}

// ---------- Entrée dans un écran ----------
// renderRoute() signale l'arrivée sur un nouvel écran : les effets « d'entrée » (chiffres qui montent, courbe qui se
// dessine, alerte qui pulse) ne jouent qu'à ce rendu-là, jamais aux rafraîchissements suivants.
let entering = false;

export function setEntering(value) {
  entering = !!value;
}

/** Classe à poser seulement pendant le rendu d'entrée dans l'écran. */
export function onEnter(cls) {
  return entering && !isReduced() ? cls : '';
}

// ---------- Chiffres qui montent ----------
const NUMBER_RE = /-?\d+(?:[\s\u00a0\u202f]\d{3})*(?:[.,]\d+)?/;

/** Analyse un texte affiché : { prefix, value, decimals, suffix } ou null (pas un nombre, valeur masquée). */
export function parseDisplayedNumber(text) {
  const t = String(text ?? '');
  if (!t.trim() || /[•*]|masqu/i.test(t)) return null;
  const m = t.match(NUMBER_RE);
  if (!m) return null;
  const raw = m[0];
  const normalized = raw.replace(/[\s  ]/g, '').replace(',', '.');
  const value = Number(normalized);
  if (!Number.isFinite(value)) return null;
  const dec = normalized.includes('.') ? normalized.split('.')[1].length : 0;
  return { prefix: t.slice(0, m.index), value, decimals: dec, suffix: t.slice(m.index + raw.length) };
}

function formatLike(n, decimals) {
  return n.toLocaleString('fr-FR', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).replace(/[\u202F\u2009]/g, '\u00A0');
}

/**
 * Fait monter les nombres des éléments [data-count] de root, de 0 à la valeur DÉJÀ affichée (300 ms).
 * Le texte final est remis exactement à l'identique à la fin. Sans effet en mouvement réduit.
 */
export function countUpAll(root, { duration = 300 } = {}) {
  if (!root || isReduced() || typeof requestAnimationFrame !== 'function') return;
  root.querySelectorAll('[data-count]').forEach((el) => {
    el.removeAttribute('data-count');
    if (el.children.length) return; // uniquement un texte simple (jamais de balises internes à reconstruire)
    const finalText = el.textContent;
    const parsed = parseDisplayedNumber(finalText);
    if (!parsed || parsed.value === 0) return;
    const t0 = performance.now();
    const step = (now) => {
      if (!el.isConnected) return;
      const p = Math.min(1, (now - t0) / duration);
      if (p >= 1) {
        el.textContent = finalText;
        return;
      }
      const eased = 1 - (1 - p) ** 3;
      el.textContent = `${parsed.prefix}${formatLike(parsed.value * eased, parsed.decimals)}${parsed.suffix}`;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

/** Durée (ms) d'une variable --m-* telle que la page l'applique (0 en mouvement réduit). */
export function motionMs(name = '--m-base', fallback = 220) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const n = parseFloat(v);
    if (!Number.isFinite(n)) return fallback;
    return v.endsWith('ms') ? n : n * 1000;
  } catch {
    return fallback;
  }
}

/** Fondu d'apparition sans recalcul de mise en page (Web Animations, opacité seule). */
export function fadeIn(el) {
  if (!el || isReduced() || typeof el.animate !== 'function') return;
  const duration = motionMs('--m-base', 220);
  if (duration > 0) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration, easing: 'ease' });
}

/**
 * Commandes QR : marque les commandes arrivées et les changements de statut entre deux lectures
 * (rien au tout premier chargement : seules les vraies nouveautés sont animées).
 */
export function noteOrderChanges(prevOrders, nextOrders) {
  if (!Array.isArray(prevOrders) || !Array.isArray(nextOrders)) return;
  const prev = new Map(prevOrders.map((o) => [o.id, o.status]));
  nextOrders.forEach((o) => {
    if (!prev.has(o.id)) mark(`qr-new:${o.id}`);
    else if (prev.get(o.id) !== o.status) mark(`qr-status:${o.id}`);
  });
}

/** Squelette de chargement (forme de l'écran) avec texte accessible. */
export function skeletonHtml(label = 'Chargement…', { kpis = 4, lines = 4 } = {}) {
  const k = Array.from({ length: kpis }, () => '<span class="m-skel m-skel--kpi"></span>').join('');
  const l = Array.from({ length: lines }, () => '<span class="m-skel m-skel--line"></span>').join('');
  const safe = String(label).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<div class="m-skeleton" role="status" aria-busy="true"><span class="sr-only">${safe}</span>`
    + `<span class="m-skel m-skel--title"></span><div class="m-skel-row">${k}</div>${l}</div>`;
}

/** Classes d'animation des commandes pour CE rendu (marques consommées une fois : arrivée, puis changement de statut). */
export function orderAnimations(orders) {
  const out = {};
  (orders || []).forEach((o) => {
    const cls = take(`qr-new:${o.id}`, 'm-slide-in m-halo') || take(`qr-status:${o.id}`, 'm-enter');
    if (cls) out[o.id] = cls;
  });
  return out;
}

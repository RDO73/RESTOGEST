// =====================================================================
// MyRestoGest — bouton « Retour » du téléphone et du navigateur
// ---------------------------------------------------------------------
// Chaque écran de l'application ajoute une entrée à l'historique de l'onglet ; chaque menu ou fenêtre ouvert
// aussi, pour que « Retour » le FERME d'abord sans changer d'écran. Une fenêtre fermée par son bouton
// consomme son entrée (retour silencieux), pour qu'aucun appui sur « Retour » ne reste sans effet.
//
// Entrées : { rg: 'site' | 'app' | 'menu', route?, n } pour les écrans, { rg: 'overlay', stack, under, n } pour
// les fenêtres. « n » est la position dans l'historique : il donne le sens du déplacement (retour ou avance).
// Ce module ne connaît ni la session ni les données : la page décide de l'écran à afficher (onScreen).
// =====================================================================
(function () {
  'use strict';

  const overlays = []; // { id, el, isOpen, close, known }
  let openStack = []; // identifiants des fenêtres ouvertes ayant une entrée d'historique, dans l'ordre
  let cur = history.state && typeof history.state === 'object' ? history.state : null;
  let pendingSilent = 0; // retours lancés par ce module, dont l'événement popstate ne doit rien déclencher
  let queue = []; // opérations reportées jusqu'à la fin de ces retours
  let deadTop = false; // l'entrée du dessus est celle d'une fenêtre fermée par son bouton
  let deadTimer = null;
  let closingByPop = false;
  let screenHandler = null;
  let observer = null;
  // Page d'un seul écran (menu QR) : une fenêtre fermée par son bouton laisse une entrée « menu » (au plus une),
  // pour que le « Retour » suivant reste sur la page au lieu de sortir du site.
  let keepEntryOnButtonClose = false;

  try { history.scrollRestoration = 'manual'; } catch (e) { /* sans effet */ }

  function curN() {
    return cur && typeof cur.n === 'number' ? cur.n : 0;
  }
  function screenOf(s) {
    if (!s || typeof s !== 'object') return null;
    return s.rg === 'overlay' ? s.under || null : s;
  }

  function cancelDead() {
    deadTop = false;
    if (deadTimer) clearTimeout(deadTimer);
    deadTimer = null;
  }

  function silentBack() {
    pendingSilent += 1;
    history.back();
  }

  function flush() {
    const q = queue;
    queue = [];
    q.forEach((fn) => fn());
  }

  // Ajoute (ou, si l'entrée du dessus est celle d'une fenêtre fermée, remplace) une entrée.
  function commit(state, mode) {
    if (pendingSilent > 0) {
      queue.push(() => commit(state, mode));
      return;
    }
    const overKept = state.rg === 'overlay' && cur && cur.kept === true;
    if (mode === 'replace' || deadTop || overKept) {
      cancelDead();
      cur = Object.assign({}, state, { n: curN() });
      history.replaceState(cur, '');
    } else {
      cur = Object.assign({}, state, { n: curN() + 1 });
      history.pushState(cur, '');
    }
  }

  // Compare l'état visible des fenêtres à l'état connu et met l'historique en accord.
  function check() {
    if (observer) observer.takeRecords();
    overlays.forEach((ov) => {
      const open = Boolean(ov.isOpen());
      if (open === ov.known) return;
      ov.known = open;
      if (closingByPop) return;
      if (open) {
        if (openStack.includes(ov.id)) return;
        openStack.push(ov.id);
        const under = screenOf(cur) || { rg: 'site' };
        commit({ rg: 'overlay', stack: openStack.slice(), under }, 'push');
      } else {
        const idx = openStack.indexOf(ov.id);
        if (idx === -1) return;
        const wasTop = idx === openStack.length - 1;
        openStack.splice(idx, 1);
        if (!wasTop) return; // fenêtre fermée sous une autre : son entrée sera sautée par « Retour »
        // Fermée par son bouton : l'entrée de la fenêtre est consommée, sauf si un nouvel écran ou une
        // nouvelle fenêtre la remplace aussitôt (commit voit deadTop).
        if (pendingSilent > 0) {
          queue.push(() => silentBack());
          return;
        }
        if (keepEntryOnButtonClose && cur && cur.rg === 'overlay') {
          cur = Object.assign({}, screenOf(cur) || { rg: 'site' }, { kept: true, n: cur.n });
          history.replaceState(cur, '');
          return;
        }
        if (cur && cur.rg === 'overlay') {
          cancelDead();
          deadTop = true;
          deadTimer = setTimeout(() => {
            deadTimer = null;
            if (!deadTop) return;
            deadTop = false;
            silentBack();
          }, 0);
        }
      }
    });
  }

  function closeAllExcept(keep) {
    const toClose = openStack.filter((id) => !keep.includes(id));
    if (!toClose.length) return;
    closingByPop = true;
    try {
      toClose
        .slice()
        .reverse()
        .forEach((id) => {
          const ov = overlays.find((o) => o.id === id);
          if (ov && ov.isOpen()) ov.close();
        });
      check();
    } finally {
      closingByPop = false;
    }
    openStack = openStack.filter((id) => keep.includes(id));
  }

  function onPop(e) {
    const prevN = curN();
    const t = e.state && typeof e.state === 'object' ? e.state : null;
    cur = t;
    if (pendingSilent > 0) {
      pendingSilent -= 1;
      if (pendingSilent === 0) flush();
      return;
    }
    cancelDead();
    check();
    const dir = t && typeof t.n === 'number' && t.n > prevN ? 1 : -1;
    if (t && t.rg === 'overlay') {
      const keep = Array.isArray(t.stack) ? t.stack : [];
      closeAllExcept(keep);
      const alive = keep.every((id) => {
        const ov = overlays.find((o) => o.id === id);
        return ov && ov.isOpen();
      });
      if (!alive) {
        // Entrée d'une fenêtre déjà fermée : on poursuit dans le même sens, sans arrêt inutile.
        if (dir < 0) history.back();
        else {
          cur = Object.assign({}, screenOf(t) || { rg: 'site' }, { n: t.n });
          history.replaceState(cur, '');
          if (screenHandler) screenHandler(screenOf(cur), dir);
        }
        return;
      }
      return;
    }
    closeAllExcept([]);
    if (!screenHandler) return;
    const verdict = screenHandler(t || { rg: 'site' }, dir);
    if (verdict === 'skip') {
      // Écran qui ne doit plus s'afficher (ex. application après déconnexion) : on le saute.
      if (dir < 0) history.back();
      else {
        cur = { rg: 'site', n: t && typeof t.n === 'number' ? t.n : prevN };
        history.replaceState(cur, '');
      }
    }
  }

  const api = {
    // La page indique comment afficher un écran retrouvé dans l'historique ; retourner 'skip' le saute.
    onScreen(fn) {
      screenHandler = fn;
    },
    // Options de la page : { keepEntryOnButtonClose } (voir plus haut).
    configure(opts) {
      keepEntryOnButtonClose = Boolean(opts && opts.keepEntryOnButtonClose);
    },
    // Fenêtre ou menu : « Retour » le ferme d'abord.
    overlay(id, opts) {
      const el = typeof opts.el === 'string' ? document.getElementById(opts.el) : opts.el;
      if (!el) return;
      const ov = {
        id,
        el,
        isOpen: opts.isOpen || (() => !el.classList.contains('hidden')),
        close: opts.close,
        known: false,
      };
      ov.known = Boolean(ov.isOpen());
      overlays.push(ov);
      if (!observer) observer = new MutationObserver(() => check());
      observer.observe(el, { attributes: true, attributeFilter: ['class'] });
    },
    current() {
      return screenOf(cur);
    },
    pushScreen(state) {
      check();
      const s = screenOf(cur);
      if (s && s.rg === state.rg && s.route === state.route && (!cur || cur.rg !== 'overlay') && !cur.kept) return;
      commit(state, 'push');
    },
    replaceScreen(state) {
      check();
      commit(state, 'replace');
    },
  };

  // Touche Échap (ordinateur) : ferme la fenêtre ou le menu ouvert du dessus, comme sa croix. Toutes les fenêtres
  // déclarées ici en profitent (application, site, menu QR), sans gestionnaire propre à chaque fenêtre.
  function topOpenOverlay() {
    for (let i = openStack.length - 1; i >= 0; i -= 1) {
      const ov = overlays.find((o) => o.id === openStack[i]);
      if (ov && ov.isOpen()) return ov;
    }
    for (let i = overlays.length - 1; i >= 0; i -= 1) {
      if (overlays[i].isOpen()) return overlays[i];
    }
    return null;
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
    check();
    const ov = topOpenOverlay();
    if (!ov) return;
    e.preventDefault();
    ov.close();
  });

  window.addEventListener('popstate', onPop);
  window.RgBackNav = api;
})();

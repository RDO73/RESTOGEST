/**
 * Scènes animées de la page d'accueil (une par section : Salle, Caisse, Menu QR, Cuisine, Stocks, Pilotage).
 * - Sans ce script, ou avec le mouvement réduit, tout le contenu des cartes est affiché directement (état final en CSS).
 * - Avec ce script : chaque scène est « armée » (.vt-ready), puis lancée UNE fois (.is-on) quand elle entre à l'écran :
 *   l'écran de la photo s'allume et son contenu apparaît. Aucun survol, focus ou pause n'intervient.
 * - Dès 900 px, les cartes sont posées en perspective sur les écrans dessinés et les mains / têtes repassent devant.
 * - Sous 900 px : la photo est recadrée (4:3, ou carré sur téléphone si data-square) et zoomée sur l’écran dessiné,
 *   sans jamais sortir du cadre le visage du personnage principal (data-face) ; une carte SIMPLIFIÉE (.vt-mini)
 *   est posée en perspective sur chaque écran, mains devant. La carte détaillée reste sous l’image.
 * - Images : la première scène est chargée tout de suite, les autres en différé par le navigateur (loading="lazy").
 */
(() => {
  const figures = Array.from(document.querySelectorAll('[data-vt]'));
  if (!figures.length) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const overlayQuery = window.matchMedia('(min-width: 900px)');
  const phoneQuery = window.matchMedia('(max-width: 599.98px)');
  const CAM_END_SCALE = 1.05; // échelle finale de l’animation vtCam (landing.css)
  const SAFE = 4; // marge (px) entre le visage / l’écran et le bord du cadre
  // Option « Réduire les animations » de Mon compte (enregistrée sur cet appareil) : même effet que le réglage système
  const reducedByUser = (() => { try { return localStorage.getItem('rg-reduce-motion') === '1'; } catch { return false; } })();
  const canAnimate = 'IntersectionObserver' in window && !reducedMotion.matches && !reducedByUser;

  // ---------- Calques « main » (au-dessus des cartes) : seulement quand les cartes sont posées sur l'image ----------
  function loadFg(fig) {
    if (!overlayQuery.matches) return Promise.resolve();
    return Promise.all(Array.from(fig.querySelectorAll('.vt-fg')).map((fg) => {
      if (fg.dataset.src) {
        fg.src = fg.dataset.src;
        delete fg.dataset.src;
      }
      return fg.complete ? undefined : fg.decode ? fg.decode().catch(() => undefined) : undefined;
    }));
  }

  // Photo + calques prêts (sans jamais attendre plus de 1,2 s sur un réseau lent)
  function whenReady(fig) {
    const img = fig.querySelector('.vt-img');
    const imgReady = !img || (img.complete && img.naturalWidth > 0)
      ? undefined
      : new Promise((resolve) => {
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
      });
    const ready = Promise.all([imgReady, loadFg(fig)]);
    return Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 1200))]);
  }

  // ---------- Cartes posées sur les écrans dessinés (homographie carré → quadrilatère) ----------
  function quadToMatrix3d(w, h, p) {
    const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = p;
    const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
    const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
    let a, b, c, d, e, f, g, k;
    if (Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) {
      a = x1 - x0; b = x3 - x0; c = x0; d = y1 - y0; e = y3 - y0; f = y0; g = 0; k = 0;
    } else {
      const det = dx1 * dy2 - dx2 * dy1;
      g = (dx3 * dy2 - dx2 * dy3) / det;
      k = (dx1 * dy3 - dx3 * dy1) / det;
      a = x1 - x0 + g * x1; b = x3 - x0 + k * x3; c = x0;
      d = y1 - y0 + g * y1; e = y3 - y0 + k * y3; f = y0;
    }
    const m = [a / w, d / w, 0, g / w, b / h, e / h, 0, k / h, 0, 0, 1, 0, c, f, 0, 1];
    return `matrix3d(${m.map((v) => Number(v.toFixed(8))).join(',')})`;
  }

  const pct = (s) => s.split(',').map((v) => Number(v) / 100);
  const quadsOf = (fig) => Array.from(fig.querySelectorAll('.vt-screen')).map((el) => el.dataset.quad.split(' ').map(pct));

  // Mains au premier plan, copiées dans la caméra (mêmes coordonnées en % de la photo)
  function addMobileHands(fig, layer) {
    if (layer.querySelector('.vt-fg-m')) return;
    fig.querySelectorAll('.vt-overlay .vt-fg').forEach((fg) => {
      const img = document.createElement('img');
      img.className = 'vt-fg-m';
      img.alt = '';
      img.decoding = 'async';
      img.loading = 'lazy';
      img.setAttribute('style', fg.getAttribute('style') || '');
      img.src = fg.dataset.src || fg.currentSrc || fg.src;
      layer.appendChild(img);
    });
  }

  /**
   * Cadrage téléphone / tablette : zoom demandé (data-zoom, data-zoom-tab) réduit si nécessaire pour que
   * l’écran dessiné ET le visage (data-face) restent entiers dans le cadre, y compris en fin de zoom (×1,05).
   * Retourne la taille de la caméra, ou null hors mobile.
   */
  const MIN_TEXT_PX = 6;
  const REF_TEXT_PX = 10;
  // Boîte de mesure invisible, directement dans la page (hors sections), où l’on essaie les tailles de texte
  let measureEl = null;
  function measureBox() {
    if (!measureEl || !measureEl.isConnected) {
      measureEl = document.createElement('div');
      measureEl.setAttribute('aria-hidden', 'true');
      measureEl.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;contain:strict';
      document.body.appendChild(measureEl);
    }
    return measureEl;
  }

  // Encombrement du contenu de chaque carte à 10 px (largeur, hauteur) : fourni par la page (data-cs, mesuré avec les
  // polices du site ; les polices de secours ont les mêmes mesures), donc AUCUNE mesure au chargement ni au défilement
  // (une mesure forcée coûte cher sur un téléphone d'entrée de gamme). Une carte sans data-cs est mesurée sur une copie,
  // hors des sections de la page, toutes en une fois. Si le texte d'une carte change : mettre à jour data-cs
  // (npm run test:vitrine vérifie que chaque texte tient dans sa zone).
  const contentSize = new WeakMap();
  function measureContent(minis) {
    Array.from(minis).forEach((el) => {
      if (contentSize.has(el) || !el.dataset.cs) return;
      const [cw, ch] = el.dataset.cs.split(',').map(Number);
      if (cw > 0 && ch > 0) contentSize.set(el, [cw, ch]);
    });
    const todo = Array.from(minis).filter((el) => !contentSize.has(el));
    if (!todo.length) return;
    const box = measureBox();
    const probes = todo.map((el) => {
      const probe = el.cloneNode(true);
      probe.removeAttribute('style');
      probe.style.cssText = `width:max-content;height:max-content;padding:0;font-size:${REF_TEXT_PX}px;contain:none;transform:none;opacity:1;animation:none`;
      box.appendChild(probe);
      return probe;
    });
    todo.forEach((el, i) => contentSize.set(el, [probes[i].offsetWidth, probes[i].offsetHeight]));
    box.replaceChildren();
  }

  function frameMobile(fig) {
    const cam = fig.querySelector('.vt-camera');
    const layer = fig.querySelector('.vt-minis');
    if (overlayQuery.matches || !layer) {
      fig.classList.remove('has-minis');
      for (const k of ['width', 'height', 'left', 'top']) cam.style.removeProperty(k);
      return null;
    }
    const frame = fig.querySelector('.vt-frame');
    const W = frame.clientWidth, H = frame.clientHeight;
    if (!W || !H) return null;
    const cs = getComputedStyle(fig);
    const ox = parseFloat(cs.getPropertyValue('--ox')) / 100 || 0.5;
    const oy = parseFloat(cs.getPropertyValue('--oy')) / 100 || 0.5;
    const quads = quadsOf(fig);
    const xs = quads[0].map((p) => p[0]), ys = quads[0].map((p) => p[1]);
    const boxes = quads.map((q) => [Math.min(...q.map((p) => p[0])), Math.min(...q.map((p) => p[1])), Math.max(...q.map((p) => p[0])), Math.max(...q.map((p) => p[1]))]);
    if (fig.dataset.face) boxes.push(pct(fig.dataset.face));
    const cx = xs.reduce((s, v) => s + v, 0) / 4, cy = ys.reduce((s, v) => s + v, 0) / 4;
    const wanted = Number((phoneQuery.matches ? fig.dataset.zoom : fig.dataset.zoomTab) || 1);
    const minCamW = Math.max(W, (H * 16) / 9);
    // Position finale (après le zoom de l’animation) d’une fraction u de la photo, sans le décalage
    const end = (u, o) => o + (u - o) * CAM_END_SCALE;
    let pick = null;
    for (let z = wanted; !pick; z -= 0.05) {
      const camW = Math.max(minCamW, W * z), camH = (camW * 9) / 16;
      let loX = W - camW, hiX = 0, loY = H - camH, hiY = 0;
      boxes.forEach(([x0, y0, x1, y1]) => {
        loX = Math.max(loX, SAFE - end(x0, ox) * camW); hiX = Math.min(hiX, W - SAFE - end(x1, ox) * camW);
        loY = Math.max(loY, SAFE - end(y0, oy) * camH); hiY = Math.min(hiY, H - SAFE - end(y1, oy) * camH);
      });
      const fits = loX <= hiX && loY <= hiY;
      if (fits || camW <= minCamW + 0.5) {
        const clamp = (v, lo, hi) => (lo > hi ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, v)));
        const left = clamp(W / 2 - end(cx, ox) * camW, Math.max(loX, W - camW), Math.min(hiX, 0));
        const top = clamp(H / 2 - end(cy, oy) * camH, Math.max(loY, H - camH), Math.min(hiY, 0));
        pick = { camW, camH, left, top };
      }
    }
    cam.style.width = `${pick.camW}px`;
    cam.style.height = `${pick.camH}px`;
    cam.style.left = `${pick.left}px`;
    cam.style.top = `${pick.top}px`;
    fig.classList.add('has-minis');

    // Cartes simplifiées dessinées à leur taille réelle à l’écran (texte net, sans agrandissement par la perspective)
    const minis = layer.querySelectorAll('.vt-mini');
    // Taille du texte : la plus grande qui tient dans la zone de texte (mesure avant perspective, sans effet du zoom).
    // Le texte ne passe pas à la ligne et toutes les tailles sont en em : l'encombrement est proportionnel à la taille de
    // police. À partir de l'encombrement mesuré à 10 px (contentSize, mesuré d'avance), la bonne taille se calcule
    // directement, sans aucune mesure pendant le défilement.
    measureContent(minis);
    quads.forEach((q, i) => {
      const el = minis[i];
      if (!el) return;
      const d = (a, b) => Math.hypot((b[0] - a[0]) * pick.camW, (b[1] - a[1]) * pick.camH);
      const w = (d(q[0], q[1]) + d(q[3], q[2])) / 2, h = (d(q[0], q[3]) + d(q[1], q[2])) / 2;
      el.style.width = `${w.toFixed(1)}px`;
      el.style.height = `${h.toFixed(1)}px`;
      // Zone de texte (data-zone, % de l’écran) : là où aucune main ne passe
      const [zx0, zy0, zx1, zy1] = (el.dataset.zone || '5,5,95,95').split(',').map((n) => Number(n) / 100);
      const pad = [zy0 * h, (1 - zx1) * w, (1 - zy1) * h, zx0 * w];
      el.style.padding = pad.map((v) => `${v.toFixed(1)}px`).join(' ');
      el.style.transform = quadToMatrix3d(w, h, q.map(([x, y]) => [x * pick.camW, y * pick.camH]));
      const [cw, ch] = contentSize.get(el) || [0, 0];
      const max = Math.min(h / 5, 18);
      const fit = cw && ch ? REF_TEXT_PX * Math.min((w - pad[1] - pad[3]) / cw, (h - pad[0] - pad[2]) / ch) * 0.97 : max;
      el.style.fontSize = `${Math.max(MIN_TEXT_PX, Math.min(max, fit)).toFixed(1)}px`;
    });
    addMobileHands(fig, layer);
    return pick;
  }

  // Dernier cadrage calculé par scène : on ne recalcule que si la taille du cadre, le mode ou l’état des polices a changé
  const placedKey = new WeakMap();
  // Scènes proches de l’écran (moins d’un écran de distance) : seules celles-ci sont cadrées. Une mesure dans une section
  // hors écran (content-visibility: auto) force tout son calcul de mise en page : au chargement, seule la première scène l’est.
  const near = new WeakSet();
  function placeScreens(fig) {
    if (!near.has(fig)) return;
    const frame0 = fig.querySelector('.vt-frame');
    const key = `${frame0.clientWidth}x${frame0.clientHeight}|${overlayQuery.matches}|${document.fonts ? document.fonts.status : ''}`;
    if (placedKey.get(fig) === key) return;
    placedKey.set(fig, key);
    frameMobile(fig);
    const overlay = overlayQuery.matches;
    const was = fig.classList.contains('is-overlay');
    fig.classList.toggle('is-overlay', overlay);
    // Changement de mode après l'animation : cadrage final figé, sans rejouer le zoom sur une seule couche
    if (was !== overlay && fig.classList.contains('is-on')) fig.classList.add('is-settled');
    if (overlay) loadFg(fig);
    fig.querySelectorAll('.vt-screen').forEach((el) => {
      if (!overlay) {
        el.style.width = el.style.height = el.style.transform = '';
        el.classList.remove('is-placed');
        return;
      }
      const frame = fig.querySelector('.vt-frame'); // même taille que .vt-overlay (hors zoom)
      const W = frame.offsetWidth, H = frame.offsetHeight;
      if (!W || !H) return;
      const w = Number(el.dataset.w), h = Number(el.dataset.h);
      const pts = el.dataset.quad.split(' ').map((pair) => {
        const [px, py] = pair.split(',').map(Number);
        return [(px / 100) * W, (py / 100) * H];
      });
      el.style.width = `${w}px`;
      el.style.height = `${h}px`;
      el.style.transform = quadToMatrix3d(w, h, pts);
      el.classList.add('is-placed');
    });
  }

  const ro = 'ResizeObserver' in window ? new ResizeObserver((entries) => {
    entries.forEach((entry) => placeScreens(entry.target.closest('[data-vt]')));
  }) : null;

  const approach = (fig) => {
    if (near.has(fig)) return;
    near.add(fig);
    placeScreens(fig);
  };
  const nearIo = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      nearIo.unobserve(entry.target);
      approach(entry.target);
    });
  }, { rootMargin: '100% 0px 100% 0px' }) : null;

  figures.forEach((fig) => {
    if (nearIo) nearIo.observe(fig); else approach(fig);
    if (ro) ro.observe(fig.querySelector('.vt-frame'));
  });
  if (!ro) window.addEventListener('resize', () => figures.forEach(placeScreens));
  // Polices chargées après coup : on recalcule le cadrage des scènes déjà placées (sans nouvelle mesure des cartes)
  document.fonts?.ready?.then(() => figures.forEach(placeScreens));
  overlayQuery.addEventListener?.('change', () => figures.forEach(placeScreens));

  // ---------- Apparition : une fois, quand la scène entre à l'écran ----------
  if (!canAnimate) return; // état final affiché d'emblée

  const start = (fig) => {
    if (fig.classList.contains('is-on')) return;
    whenReady(fig).then(() => {
      approach(fig);
      placeScreens(fig);
      fig.classList.add('is-on');
    });
  };

  const io = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      io.unobserve(entry.target);
      start(entry.target);
    });
  }, { rootMargin: '0px 0px -35% 0px', threshold: 0 }); // le haut de la scène a dépassé 65 % de la hauteur de l'écran

  figures.forEach((fig) => {
    fig.classList.add('vt-ready');
    io.observe(fig);
  });

  // Mouvement réduit activé en cours de route : tout afficher tout de suite
  reducedMotion.addEventListener?.('change', () => {
    if (!reducedMotion.matches) return;
    io.disconnect();
    figures.forEach((fig) => fig.classList.remove('vt-ready'));
  });
})();

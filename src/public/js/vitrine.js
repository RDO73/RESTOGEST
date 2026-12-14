/**
 * Scènes animées de la page d'accueil (une par section : Salle, Caisse, Menu QR, Cuisine, Stocks, Pilotage).
 * - Sans ce script, ou avec le mouvement réduit, tout le contenu des cartes est affiché directement (état final en CSS).
 * - Avec ce script : chaque scène est « armée » (.vt-ready), puis lancée UNE fois (.is-on) quand elle entre à l'écran :
 *   l'écran de la photo s'allume et son contenu apparaît. Aucun survol, focus ou pause n'intervient.
 * - Dès 900 px, les cartes sont posées en perspective sur les écrans dessinés et les mains / têtes repassent devant.
 * - Images : la première scène est chargée tout de suite, les autres en différé par le navigateur (loading="lazy").
 */
(() => {
  const figures = Array.from(document.querySelectorAll('[data-vt]'));
  if (!figures.length) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const overlayQuery = window.matchMedia('(min-width: 900px)');
  const canAnimate = 'IntersectionObserver' in window && !reducedMotion.matches;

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

  function placeScreens(fig) {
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

  figures.forEach((fig) => {
    placeScreens(fig);
    if (ro) ro.observe(fig.querySelector('.vt-frame'));
  });
  if (!ro) window.addEventListener('resize', () => figures.forEach(placeScreens));
  overlayQuery.addEventListener?.('change', () => figures.forEach(placeScreens));

  // ---------- Apparition : une fois, quand la scène entre à l'écran ----------
  if (!canAnimate) return; // état final affiché d'emblée

  const start = (fig) => {
    if (fig.classList.contains('is-on')) return;
    whenReady(fig).then(() => {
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

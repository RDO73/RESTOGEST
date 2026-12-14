/**
 * Vitrine « Une journée de service avec MyRestoGest » (page d'accueil publique).
 * - 6 scènes, scène 1 affichée tout de suite, images 2 à 6 chargées après la page ;
 * - cartes HTML posées en perspective sur les écrans dessinés dès 900 px ;
 * - lecture automatique (barre de progression CSS), pause au survol, au clavier, onglet caché ou hors écran ;
 * - clavier (flèches), annonce aux lecteurs d'écran, mouvement réduit respecté.
 */
(() => {
  const root = document.getElementById('vitrine');
  if (!root) return;

  const scenes = Array.from(root.querySelectorAll('.vt-scene'));
  const steps = Array.from(root.querySelectorAll('.vt-step'));
  const live = root.querySelector('[data-live]');
  const toggleBtn = root.querySelector('[data-toggle]');
  const toggleLabel = root.querySelector('.vt-play-l');
  const stage = root.querySelector('.vt-stage');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const overlayQuery = window.matchMedia('(min-width: 900px)');
  const SCENE_MS = 8000;

  let current = 0;
  let playing = !reducedMotion.matches;
  let reducedTimer = null;

  // ---------- Images : scène 1 tout de suite, les autres après le chargement de la page ----------
  // Calques « main » (au-dessus des cartes) : seulement quand les cartes sont posées sur l'image (dès 900 px)
  function loadFg(scene) {
    if (!overlayQuery.matches) return [];
    return Array.from(scene.querySelectorAll('.vt-fg')).map((fg) => {
      if (fg.dataset.src) {
        fg.src = fg.dataset.src;
        delete fg.dataset.src;
      }
      return fg.complete ? Promise.resolve() : (fg.decode ? fg.decode().catch(() => undefined) : Promise.resolve());
    });
  }

  function loadImage(scene) {
    const img = scene.querySelector('.vt-img');
    if (!img) return Promise.resolve();
    const fgs = loadFg(scene);
    if (img.dataset.srcset) {
      img.srcset = img.dataset.srcset;
      img.src = img.dataset.src;
      delete img.dataset.srcset;
      delete img.dataset.src;
    }
    const decoded = Promise.all([
      img.complete && img.naturalWidth > 0 ? undefined : typeof img.decode === 'function' ? img.decode().catch(() => undefined) : undefined,
      ...fgs,
    ]);
    // Ne jamais bloquer la navigation plus de 1,2 s sur un réseau lent
    return Promise.race([decoded, new Promise((resolve) => setTimeout(resolve, 1200))]);
  }

  function loadRest() {
    scenes.slice(1).forEach((scene) => loadImage(scene));
  }

  if (document.readyState === 'complete') scheduleRest();
  else window.addEventListener('load', scheduleRest, { once: true });

  function scheduleRest() {
    if ('requestIdleCallback' in window) window.requestIdleCallback(loadRest, { timeout: 2500 });
    else setTimeout(loadRest, 800);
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

  function placeScreens() {
    const overlay = overlayQuery.matches;
    root.classList.toggle('is-overlay', overlay);
    // Scènes dont la photo est déjà chargée : leurs calques « main » aussi
    if (overlay) scenes.forEach((scene) => { if (!scene.querySelector('.vt-img[data-src]')) loadFg(scene); });
    root.querySelectorAll('.vt-screen').forEach((el) => {
      if (!overlay) {
        el.style.width = el.style.height = el.style.transform = '';
        el.classList.remove('is-placed');
        return;
      }
      const box = el.parentElement; // .vt-overlay, même taille que l'image (hors zoom)
      const W = box.offsetWidth, H = box.offsetHeight;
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

  placeScreens();
  if ('ResizeObserver' in window) new ResizeObserver(() => placeScreens()).observe(stage);
  else window.addEventListener('resize', placeScreens);
  overlayQuery.addEventListener?.('change', placeScreens);

  // ---------- Navigation ----------
  function restart(el, cls) {
    el.classList.remove(cls);
    void el.offsetWidth; // relance les animations CSS de la scène
    el.classList.add(cls);
  }

  async function go(index, { announce = false } = {}) {
    const next = (index + scenes.length) % scenes.length;
    if (next !== current) await loadImage(scenes[next]);
    scenes.forEach((scene, i) => {
      const active = i === next;
      if (active) {
        scene.removeAttribute('aria-hidden');
        scene.inert = false;
      } else {
        scene.setAttribute('aria-hidden', 'true');
        scene.inert = true;
        scene.classList.remove('is-active');
      }
    });
    restart(scenes[next], 'is-active');
    steps.forEach((step, i) => {
      step.classList.toggle('is-done', i < next);
      if (i === next) {
        step.setAttribute('aria-current', 'step');
        restart(step, 'is-active');
      } else {
        step.removeAttribute('aria-current');
        step.classList.remove('is-active');
      }
    });
    current = next;
    if (announce && live) {
      const s = scenes[next];
      live.textContent = `Scène ${next + 1} sur ${scenes.length} : ${s.querySelector('.vt-title')?.textContent || ''}. ${s.querySelector('.vt-text')?.textContent || ''}`;
    }
    scheduleReducedTimer();
  }

  // Lecture automatique : la fin de la barre de progression CSS fait passer à la scène suivante
  steps.forEach((step) => {
    step.querySelector('.vt-step-bar i')?.addEventListener('animationend', () => {
      if (playing && step.classList.contains('is-active')) go(current + 1);
    });
  });

  // Mouvement réduit : aucune lecture automatique sauf demande explicite, sans animation (minuterie simple)
  function scheduleReducedTimer() {
    clearTimeout(reducedTimer);
    if (reducedMotion.matches && playing) reducedTimer = setTimeout(() => go(current + 1), SCENE_MS);
  }

  function setPlaying(value) {
    playing = value;
    root.classList.toggle('is-paused', !playing);
    if (toggleLabel) toggleLabel.textContent = playing ? 'Pause' : 'Lecture';
    toggleBtn?.setAttribute('aria-label', playing ? 'Mettre la vitrine en pause' : 'Lancer la lecture de la vitrine');
    toggleBtn?.setAttribute('aria-pressed', playing ? 'false' : 'true');
    // Pendant la lecture automatique, pas d'annonce à chaque scène (seulement sur action de l'utilisateur)
    live?.setAttribute('aria-live', playing ? 'off' : 'polite');
    scheduleReducedTimer();
  }

  steps.forEach((step) => step.addEventListener('click', () => go(Number(step.dataset.go), { announce: true })));
  root.querySelector('[data-prev]')?.addEventListener('click', () => go(current - 1, { announce: true }));
  root.querySelector('[data-next]')?.addEventListener('click', () => go(current + 1, { announce: true }));
  toggleBtn?.addEventListener('click', () => {
    setPlaying(!playing);
    if (playing) go(current); // relance la barre de la scène courante
  });

  root.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select')) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); go(current + 1, { announce: true }); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); go(current - 1, { announce: true }); }
  });

  // Pause quand l'onglet est caché ou la vitrine hors de l'écran
  document.addEventListener('visibilitychange', () => root.classList.toggle('is-hidden', document.hidden));
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      entries.forEach((entry) => root.classList.toggle('is-hidden', !entry.isIntersecting || document.hidden));
    }, { threshold: 0.15 }).observe(stage);
  }

  reducedMotion.addEventListener?.('change', () => setPlaying(!reducedMotion.matches && playing));
  setPlaying(playing);
})();

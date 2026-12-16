/**
 * Contrôle de l'en-tête de l'application (barre du haut), utilisé par test:parcours.
 *
 * Pour l'écran affiché : le nom de l'écran est visible ; aucun texte de l'en-tête n'est coupé (points de suspension,
 * débordement), ne sort de l'écran ni n'est recouvert ; aucun élément de l'en-tête n'en chevauche un autre ;
 * chaque bouton de l'en-tête mesure au moins 40 × 40 px.
 * Renvoie { title, issues[] } : issues vide = en-tête propre.
 */
export function auditHeader(page) {
  return page.evaluate(() => {
    const vis = (el) => {
      if (!el) return false;
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0 && r.width > 0 && r.height > 0;
    };
    const vw = document.documentElement.clientWidth;
    const issues = [];
    const label = (el) => (el.id ? `#${el.id}` : `.${String(el.className).split(' ')[0]}`);
    const title = document.getElementById('page-title');
    if (!vis(title) || !title.textContent.trim()) issues.push('nom de l’écran masqué');

    const items = [document.getElementById('btn-mobile-menu'), title, ...document.querySelectorAll('.topbar-actions > *')].filter(vis);
    // Éléments porteurs de texte (nœud texte direct non vide)
    const texts = [];
    for (const el of items) {
      for (const t of [el, ...el.querySelectorAll('*')]) {
        if (!vis(t)) continue;
        if ([...t.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) texts.push({ t, owner: el });
      }
    }

    for (const el of items) {
      const r = el.getBoundingClientRect();
      if (r.left < -0.5 || r.right > vw + 0.5) issues.push(`${label(el)} hors de l’écran`);
      if (el.matches('button') && (r.width < 39.5 || r.height < 39.5)) issues.push(`${label(el)} trop petit (${Math.round(r.width)} × ${Math.round(r.height)} px)`);
    }

    for (const { t, owner } of texts) {
      const txt = t.textContent.trim();
      const s = getComputedStyle(t);
      if (s.display !== 'inline' && (t.scrollWidth > t.clientWidth + 1 || t.scrollHeight > t.clientHeight + 1)) {
        issues.push(`texte coupé : « ${txt} »`);
      }
      if (s.textOverflow === 'ellipsis' && t.scrollWidth > t.clientWidth) issues.push(`texte raccourci (…) : « ${txt} »`);
      const range = document.createRange();
      range.selectNodeContents(t);
      for (const rr of range.getClientRects()) {
        if (rr.width < 1) continue;
        if (rr.left < -0.5 || rr.right > vw + 0.5) { issues.push(`texte hors de l’écran : « ${txt} »`); break; }
        // Recouvert : le point au centre de chaque ligne de texte doit appartenir à l'élément de l'en-tête
        const hit = document.elementFromPoint(rr.left + rr.width / 2, rr.top + rr.height / 2);
        // Les messages passagers (toasts) se superposent un instant puis disparaissent : ils ne comptent pas.
        if (hit && hit.closest('#toast-container')) continue;
        if (!hit || !(owner === hit || owner.contains(hit))) { issues.push(`texte recouvert : « ${txt} » (par ${hit ? label(hit) : 'rien'})`); break; }
        // Débordement caché par un parent (overflow) : la ligne doit rester dans la boîte de l'élément
        const or = owner.getBoundingClientRect();
        if (rr.right > or.right + 1 || rr.left < or.left - 1 || rr.bottom > or.bottom + 1 || rr.top < or.top - 1) { issues.push(`texte qui dépasse : « ${txt} »`); break; }
      }
    }

    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i].getBoundingClientRect();
        const b = items[j].getBoundingClientRect();
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > 1 && h > 1) issues.push(`${label(items[i])} chevauche ${label(items[j])}`);
      }
    }
    return { title: title?.textContent.trim() || '', issues: [...new Set(issues)] };
  });
}

/** Écrans du menu accessibles à l'espace connecté (barre latérale = menu complet, y compris « Plus »). */
export function visibleRoutes(page) {
  return page.evaluate(() => [...new Set([...document.querySelectorAll('#app-sidebar .nav-item[data-route]:not(.hidden)')].map((n) => n.dataset.route))]);
}

/** Ouvre un écran comme le menu (sans passer par l'ouverture du menu, pour aller vite). */
export async function openRoute(page, route) {
  await page.evaluate((r) => document.querySelector(`#app-sidebar [data-route="${r}"]`)?.click(), route);
  await page.waitForTimeout(650);
  await page.evaluate(() => document.getElementById('app-sidebar')?.classList.remove('open'));
}

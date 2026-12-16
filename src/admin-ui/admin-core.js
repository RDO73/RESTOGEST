/**
 * Administration MyRestoGest — client commun (Super-Admin lot 1).
 * - requêtes vers /api/admin avec le jeton CSRF propre à l'administration ;
 * - fenêtre « Confirmez avec votre code » quand le serveur l'exige (428), puis la requête est rejouée ;
 * - connexion en 2 étapes, premier enrôlement, page Sécurité, journal administrateur.
 * Aucun code, secret ou code de secours n'est conservé par la page (ni stockage local, ni cookie).
 */
import { attachServerFieldErrors, esc, fmtDate, showToast } from '/js/api.js';

const CSRF_COOKIES = ['__Host-rg_admin_csrf', 'rg_admin_csrf'];

export function getAdminCsrf() {
  const parts = document.cookie ? document.cookie.split(';') : [];
  for (const name of CSRF_COOKIES) {
    for (const part of parts) {
      const idx = part.indexOf('=');
      if (idx > 0 && part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return '';
}

const hooks = { onAuthLost: () => {} };
export function setAuthLostHandler(fn) {
  hooks.onAuthLost = fn;
}

// ------------------------------------------------------------------------------------------
// Fenêtre de code de confirmation
// ------------------------------------------------------------------------------------------
function askConfirmCode(kind, errorMessage, allowRecovery, summary) {
  return new Promise((resolve) => {
    const backdrop = document.getElementById('sa-confirm-backdrop');
    const form = document.getElementById('sa-confirm-form');
    const input = document.getElementById('sa-confirm-code');
    const text = document.getElementById('sa-confirm-text');
    const err = document.getElementById('sa-confirm-error');
    const cancel = document.getElementById('sa-confirm-cancel');
    if (!backdrop || !form || !input) {
      resolve(null);
      return;
    }
    // Le message d'erreur n'a PAS la classe field-error : form-errors.js retire ces éléments à chaque envoi.
    if (text) text.textContent =
      kind === 'settings'
        ? 'Modification d’un réglage : saisissez un code de votre application. Il reste valable 5 minutes pour les autres réglages.'
        : `Action sensible : saisissez un nouveau code de votre application${allowRecovery ? ' (ou un code de secours)' : ''}.`;
    if (err) err.textContent = errorMessage || '';
    // Lot 2 : résumé de l'action (« Valider ce paiement ? Chez Awa · 15 000 XOF… ») au-dessus du code
    const title = document.getElementById('sa-confirm-title');
    const box = document.getElementById('sa-confirm-summary');
    if (title) title.textContent = summary?.title || 'Confirmez avec votre code';
    if (box) {
      box.innerHTML = summary?.lines?.length ? summary.lines.map((l, i) => (i === 0 ? `<strong>${esc(l)}</strong>` : `<div>${esc(l)}</div>`)).join('') : '';
      box.classList.toggle('hidden', !summary?.lines?.length);
    }
    // Clavier numérique pour le code à 6 chiffres ; texte si un code de secours est accepté
    input.setAttribute('inputmode', allowRecovery ? 'text' : 'numeric');
    input.value = '';
    backdrop.classList.remove('hidden');
    setTimeout(() => input.focus(), 30);
    const done = (value) => {
      backdrop.classList.add('hidden');
      form.removeEventListener('submit', onSubmit);
      cancel?.removeEventListener('click', onCancel);
      resolve(value);
    };
    const onSubmit = (e) => {
      e.preventDefault();
      const v = input.value.trim();
      if (v) done(v);
    };
    const onCancel = () => done(null);
    form.addEventListener('submit', onSubmit);
    cancel?.addEventListener('click', onCancel);
  });
}

async function rawFetch(url, opts, confirmCode) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    const csrf = getAdminCsrf();
    if (csrf) headers['X-CSRF-Token'] = csrf;
  }
  if (confirmCode) headers['X-Admin-Confirm'] = confirmCode;
  let res;
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new Error('Impossible de joindre le serveur. Vérifiez votre connexion internet.');
  }
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

const AUTH_LOST_CODES = new Set(['ADMIN_AUTH_REQUIRED', 'ADMIN_MFA_REQUIRED', 'ADMIN_ENROLL_REQUIRED', 'ADMIN_ACCOUNT_LOCKED', 'ADMIN_ACCOUNT_DISABLED']);

function cancelled(message) {
  const e = new Error(message);
  e.code = 'ADMIN_ACTION_CANCELLED';
  return e;
}

export async function saFetch(url, opts = {}) {
  let confirmCode = null;
  let confirmError = '';
  for (let round = 0; round < 6; round += 1) {
    const { res, data } = await rawFetch(url, opts, confirmCode);
    const code = data?.code || data?.error?.code;
    if (res.status === 428 && code === 'ADMIN_CONFIRM_REQUIRED') {
      confirmCode = await askConfirmCode(data.confirm, confirmError, data.allowRecoveryCode, opts.confirmSummary);
      if (!confirmCode) throw cancelled('Action annulée : aucun code saisi.');
      continue;
    }
    if (res.status === 403 && code === 'ADMIN_CONFIRM_INVALID') {
      confirmError = data?.error?.message || 'Code incorrect.';
      confirmCode = await askConfirmCode(data.confirm, confirmError, data.allowRecoveryCode, opts.confirmSummary);
      if (!confirmCode) throw cancelled('Action annulée.');
      continue;
    }
    if (!res.ok) {
      if (!opts.skipAuthReset && (res.status === 401 || AUTH_LOST_CODES.has(code))) hooks.onAuthLost(code);
      const err = new Error((Array.isArray(data?.fields) && data.fields[0]?.message) || data?.error?.message || data?.error || 'Erreur serveur');
      err.status = res.status;
      err.code = code;
      err.data = data;
      if (res.status < 500) attachServerFieldErrors(err, data);
      throw err;
    }
    return data;
  }
  throw new Error('Trop de tentatives de code : action abandonnée.');
}

// ------------------------------------------------------------------------------------------
// Vues de connexion (étape 1, étape 2, enrôlement)
// ------------------------------------------------------------------------------------------
const VIEWS = ['admin-login-view', 'admin-mfa-view', 'admin-enroll-view', 'admin-forgot-view', 'admin-reset-view', 'admin-app-view'];
export function showView(id) {
  for (const v of VIEWS) document.getElementById(v)?.classList.toggle('hidden', v !== id);
}

function downloadText(filename, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 100);
}

/** Affiche les 10 codes UNE fois ; « Continuer » n'est possible qu'après la case « je les ai rangés ». */
export function renderRecoveryCodes(container, codes, onDone) {
  container.innerHTML = `
    <h2 style="margin:0 0 6px;">Vos 10 codes de secours</h2>
    <p class="muted-text" style="font-size:13px;margin:0;">Chaque code ne sert qu’une fois, si vous n’avez plus votre téléphone.
      <strong>Ils ne seront plus jamais affichés.</strong> Rangez-les hors de ce poste (gestionnaire de mots de passe, papier sous clé).</p>
    <div class="admin-recovery-list" id="sa-recovery-list">${codes.map((c) => `<span>${esc(c)}</span>`).join('')}</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button type="button" id="sa-recovery-download" class="btn btn-outline btn-sm">Télécharger (.txt)</button>
      <button type="button" id="sa-recovery-copy" class="btn btn-outline btn-sm">Copier</button>
    </div>
    <label style="display:flex;gap:8px;align-items:flex-start;margin:16px 0;font-size:13px;">
      <input type="checkbox" id="sa-recovery-ack" /> J’ai rangé ces codes en lieu sûr.
    </label>
    <button type="button" id="sa-recovery-continue" class="btn btn-primary btn-full" disabled>Continuer</button>`;
  const text = `MyRestoGest — codes de secours administrateur\nGénérés le ${new Date().toLocaleString('fr-FR')}\nChaque code ne sert qu'une fois.\n\n${codes.join('\n')}\n`;
  container.querySelector('#sa-recovery-download').addEventListener('click', () => downloadText('myrestogest-codes-de-secours.txt', text));
  container.querySelector('#sa-recovery-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      showToast('Codes copiés.', 'success');
    } catch {
      showToast('Copie impossible : utilisez le téléchargement.', 'error');
    }
  });
  const ack = container.querySelector('#sa-recovery-ack');
  const cont = container.querySelector('#sa-recovery-continue');
  ack.addEventListener('change', () => {
    cont.disabled = !ack.checked;
  });
  cont.addEventListener('click', () => {
    container.innerHTML = '';
    onDone();
  });
}

function renderFactorSetup(container, pending, onConfirm) {
  container.innerHTML = `
    <p class="muted-text" style="font-size:13px;margin:0 0 6px;">1. Scannez ce QR code avec votre application d’authentification (Google Authenticator, Microsoft Authenticator, 1Password…).</p>
    <img class="admin-qr" src="${esc(pending.qrDataUrl)}" width="220" height="220" alt="QR code d’enrôlement" />
    <p class="muted-text" style="font-size:12px;margin:0 0 4px;">Ou saisissez cette clé à la main :</p>
    <div class="admin-secret-text" id="sa-secret-text">${esc(pending.secretText)}</div>
    <form id="sa-factor-confirm-form" class="form-stack" style="margin-top:14px;">
      <div class="field">
        <label for="sa-factor-code">2. Code affiché par l’application</label>
        <input id="sa-factor-code" data-field="code" class="admin-code-input" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required placeholder="123456" />
      </div>
      <button type="submit" class="btn btn-primary btn-full">Confirmer l’appareil</button>
    </form>`;
  container.querySelector('#sa-factor-confirm-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await onConfirm(container.querySelector('#sa-factor-code').value.trim());
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

export function startEnrollment(onComplete) {
  const box = document.getElementById('admin-enroll-view');
  showView('admin-enroll-view');
  box.innerHTML = `
    <h2 style="margin:0 0 6px;">Activez la double authentification</h2>
    <p class="muted-text" style="font-size:13px;margin:0 0 14px;">Obligatoire pour accéder à l’administration. Le QR code n’est affiché qu’une fois.</p>
    <form id="sa-enroll-label-form" class="form-stack">
      <div class="field">
        <label for="sa-enroll-label">Nom de l’appareil</label>
        <input id="sa-enroll-label" data-field="label" type="text" maxlength="60" value="Téléphone" required />
      </div>
      <button type="submit" class="btn btn-primary btn-full">Afficher le QR code</button>
    </form>
    <div id="sa-enroll-step"></div>`;
  box.querySelector('#sa-enroll-label-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await saFetch('/api/admin/auth/enroll/start', { method: 'POST', body: { label: box.querySelector('#sa-enroll-label').value.trim() } });
      const pending = res.data;
      box.querySelector('#sa-enroll-label-form').remove();
      renderFactorSetup(box.querySelector('#sa-enroll-step'), pending, async (code) => {
        const done = await saFetch('/api/admin/auth/enroll/confirm', { method: 'POST', body: { factorId: pending.factorId, code } });
        renderRecoveryCodes(box, done.data.recoveryCodes, onComplete);
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// ------------------------------------------------------------------------------------------
// Page Sécurité : appareils, codes de secours, sessions, mot de passe
// ------------------------------------------------------------------------------------------
function placeOf(s) {
  return [s.city, s.country].filter(Boolean).join(', ') || 'lieu inconnu';
}

export async function renderSecurityPage(root) {
  root.innerHTML = '<div class="card"><p class="muted-text">Chargement de la sécurité du compte…</p></div>';
  let ov;
  let sessions;
  try {
    [ov, sessions] = await Promise.all([saFetch('/api/admin/security/overview'), saFetch('/api/admin/security/sessions')]);
  } catch (err) {
    root.innerHTML = `<div class="card"><p>${esc(err.message)}</p></div>`;
    return;
  }
  const o = ov.data;
  const list = sessions.data || [];
  root.innerHTML = `
    <div class="card" style="margin-bottom:16px;">
      <h3 style="margin-top:0;">Compte</h3>
      <p style="margin:0;">${esc(o.user.fullName)} — ${esc(o.user.email)} <span class="status-pill status-open">${esc(o.user.role === 'owner' ? 'Propriétaire' : o.user.role)}</span></p>
      <p class="muted-text" style="font-size:12px;margin:6px 0 0;">Mot de passe changé le ${esc(fmtDate(o.passwordChangedAt))}${o.lastLoginAt ? ` · dernière connexion le ${esc(fmtDate(o.lastLoginAt))}` : ''}</p>
    </div>

    <div class="card" style="margin-bottom:16px;">
      <div class="section-head"><h3 style="margin:0;">Appareils de double authentification (${o.factors.length}/${o.maxFactors})</h3></div>
      <ul class="cc-list">${o.factors
        .map(
          (f) => `<li style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
            <span><strong>${esc(f.label)}</strong><br><span class="muted-text" style="font-size:12px;">Ajouté le ${esc(fmtDate(f.confirmedAt))}${f.lastUsedAt ? ` · utilisé le ${esc(fmtDate(f.lastUsedAt))}` : ''}</span></span>
            <button type="button" class="btn btn-outline btn-sm" data-sa-factor-remove="${esc(f.id)}" ${o.factors.length <= 1 ? 'disabled title="Impossible de retirer le dernier appareil"' : ''}>Retirer</button>
          </li>`
        )
        .join('')}</ul>
      <button type="button" id="sa-factor-add" class="btn btn-outline btn-sm" ${o.factors.length >= o.maxFactors ? 'disabled' : ''}>Ajouter un appareil</button>
      <div id="sa-factor-add-zone" style="margin-top:12px;"></div>
    </div>

    <div class="card" style="margin-bottom:16px;">
      <h3 style="margin-top:0;">Codes de secours</h3>
      <p style="margin:0 0 10px;">${o.remainingRecoveryCodes} code(s) encore valable(s) sur 10.</p>
      <button type="button" id="sa-recovery-regen" class="btn btn-outline btn-sm">Régénérer les codes</button>
      <div id="sa-recovery-zone" style="margin-top:12px;"></div>
    </div>

    <div class="card" style="margin-bottom:16px;">
      <div class="section-head" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <h3 style="margin:0;">Sessions ouvertes (${list.length})</h3>
        <button type="button" id="sa-revoke-all" class="btn btn-danger btn-sm" ${list.filter((s) => !s.current).length === 0 ? 'disabled' : ''}>Déconnecter partout</button>
      </div>
      <p class="muted-text" style="font-size:12px;">Une session se ferme après 30 minutes d’inactivité et au plus tard 8 heures après son ouverture. « Déconnecter partout » garde cette session-ci.</p>
      <ul class="cc-list">${list
        .map(
          (s) => `<li style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
            <span><strong>${esc(s.device || 'Appareil inconnu')}</strong>${s.current ? ' <span class="status-pill status-open">cette session</span>' : ''}${s.state !== 'active' ? ' <span class="status-pill status-pending">connexion en cours</span>' : ''}<br>
              <span class="muted-text" style="font-size:12px;">${esc(s.ipPrefix || 'IP inconnue')} — ${esc(placeOf(s))} · ouverte le ${esc(fmtDate(s.createdAt))} · dernière activité ${esc(fmtDate(s.lastSeenAt))}</span></span>
            <button type="button" class="btn btn-outline btn-sm" data-sa-session-revoke="${esc(s.id)}">Déconnecter</button>
          </li>`
        )
        .join('')}</ul>
    </div>

    <div class="card">
      <h3 style="margin-top:0;">Changer le mot de passe</h3>
      <form id="sa-password-form" class="form-stack" style="max-width:420px;">
        <div class="field"><label for="sa-pwd-current">Mot de passe actuel</label><input id="sa-pwd-current" data-field="currentPassword" type="password" autocomplete="current-password" required /></div>
        <div class="field"><label for="sa-pwd-new">Nouveau mot de passe (12 caractères au moins)</label><input id="sa-pwd-new" data-field="newPassword" type="password" autocomplete="new-password" minlength="12" required /></div>
        <button type="submit" class="btn btn-primary">Changer le mot de passe</button>
      </form>
      <p class="muted-text" style="font-size:12px;">Un code de votre application est demandé ; vos autres sessions sont fermées.</p>
    </div>`;

  const rerender = () => renderSecurityPage(root);

  root.querySelector('#sa-factor-add')?.addEventListener('click', async () => {
    const zone = root.querySelector('#sa-factor-add-zone');
    const label = window.prompt('Nom du nouvel appareil (ex. « Tablette ») :', 'Deuxième téléphone');
    if (!label) return;
    try {
      const res = await saFetch('/api/admin/security/factors', { method: 'POST', body: { label } });
      renderFactorSetup(zone, res.data, async (code) => {
        await saFetch(`/api/admin/security/factors/${encodeURIComponent(res.data.factorId)}/confirm`, { method: 'POST', body: { code } });
        showToast('Appareil ajouté.', 'success');
        rerender();
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  root.querySelectorAll('[data-sa-factor-remove]').forEach((b) =>
    b.addEventListener('click', async () => {
      if (!window.confirm('Retirer cet appareil ? Il ne pourra plus générer de codes valables.')) return;
      try {
        await saFetch(`/api/admin/security/factors/${encodeURIComponent(b.dataset.saFactorRemove)}`, { method: 'DELETE' });
        showToast('Appareil retiré.', 'success');
        rerender();
      } catch (err) {
        showToast(err.message, 'error');
      }
    })
  );
  root.querySelector('#sa-recovery-regen')?.addEventListener('click', async () => {
    if (!window.confirm('Régénérer les codes de secours ? Les anciens ne fonctionneront plus.')) return;
    try {
      const res = await saFetch('/api/admin/security/recovery-codes', { method: 'POST', body: {} });
      renderRecoveryCodes(root.querySelector('#sa-recovery-zone'), res.data.recoveryCodes, rerender);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  root.querySelector('#sa-revoke-all')?.addEventListener('click', async () => {
    if (!window.confirm('Fermer toutes vos autres sessions ?')) return;
    try {
      const res = await saFetch('/api/admin/security/sessions/revoke-all', { method: 'POST', body: {} });
      showToast(`${res.data.revoked} session(s) fermée(s).`, 'success');
      rerender();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  root.querySelectorAll('[data-sa-session-revoke]').forEach((b) =>
    b.addEventListener('click', async () => {
      try {
        const res = await saFetch(`/api/admin/security/sessions/${encodeURIComponent(b.dataset.saSessionRevoke)}/revoke`, { method: 'POST', body: {} });
        if (res.data.current) {
          hooks.onAuthLost('ADMIN_AUTH_REQUIRED');
          return;
        }
        showToast('Session fermée.', 'success');
        rerender();
      } catch (err) {
        showToast(err.message, 'error');
      }
    })
  );
  root.querySelector('#sa-password-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await saFetch('/api/admin/security/password', {
        method: 'POST',
        body: { currentPassword: root.querySelector('#sa-pwd-current').value, newPassword: root.querySelector('#sa-pwd-new').value },
      });
      showToast(`Mot de passe changé. ${res.data.otherSessionsRevoked} autre(s) session(s) fermée(s).`, 'success');
      rerender();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// ------------------------------------------------------------------------------------------
// Journal administrateur
// ------------------------------------------------------------------------------------------
export async function renderJournalPage(root, filter = '') {
  root.innerHTML = '<div class="card"><p class="muted-text">Chargement du journal…</p></div>';
  let rows;
  try {
    rows = (await saFetch(`/api/admin/journal?limit=200${filter ? `&action=${encodeURIComponent(filter)}` : ''}`)).data || [];
  } catch (err) {
    root.innerHTML = `<div class="card"><p>${esc(err.message)}</p></div>`;
    return;
  }
  root.innerHTML = `
    <div class="card">
      <div class="section-head" style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:center;">
        <h3 style="margin:0;">Journal administrateur (immuable)</h3>
        <input id="sa-journal-filter" type="search" placeholder="Filtrer par action (ex. finance, login)" value="${esc(filter)}" style="max-width:280px;" />
      </div>
      <div class="table-wrap"><table class="data-table">
        <thead><tr><th>Date</th><th>Administrateur</th><th>Action</th><th>Cible</th><th>Résultat</th><th>Code</th></tr></thead>
        <tbody>${rows
          .map(
            (r) => `<tr>
              <td data-label="Date">${esc(fmtDate(r.created_at))}</td>
              <td data-label="Administrateur">${esc(r.admin_email || '—')}</td>
              <td data-label="Action">${esc(r.action)}</td>
              <td data-label="Cible">${esc([r.target_type, r.company_name || r.target_id].filter(Boolean).join(' · ') || '—')}</td>
              <td data-label="Résultat">${r.success ? '<span class="status-pill status-open">OK</span>' : '<span class="status-pill status-closed">Refus</span>'}</td>
              <td data-label="Code">${r.step_up === 'code' ? 'reconfirmé' : r.step_up === 'window' ? 'réglages (5 min)' : '—'}</td>
            </tr>`
          )
          .join('')}</tbody>
      </table></div>
    </div>`;
  const input = root.querySelector('#sa-journal-filter');
  input?.addEventListener('change', () => renderJournalPage(root, input.value.trim()));
}

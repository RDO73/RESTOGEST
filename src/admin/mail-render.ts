import { adminSessionsUrl } from './config.js';

/**
 * Rendu des alertes de sécurité administrateur (texte et HTML), sans dépendance à la base :
 * utilisé par le serveur (mailer.ts) et par les scripts en ligne de commande.
 * Aucun code, secret ni mot de passe n'apparaît jamais dans un e-mail.
 */
export type AdminAlertKind =
  | 'login_success'
  | 'login_failures'
  | 'account_locked'
  | 'recovery_code_used'
  | 'recovery_codes_regenerated'
  | 'factor_added'
  | 'factor_removed'
  | 'password_changed'
  | 'sessions_revoked_all'
  | 'emergency_reset'
  | 'account_created'
  | 'legacy_login_refused'
  | 'password_reset_link'
  | 'password_reset_done';

export interface AdminAlertContext {
  adminUserId?: string | null;
  fullName?: string | null;
  when?: Date;
  device?: string | null;
  ipPrefix?: string | null;
  country?: string | null;
  city?: string | null;
  failures?: number;
  remainingCodes?: number;
  factorLabel?: string | null;
  lockedMinutes?: number;
  note?: string | null;
  /** Lien d'action (uniquement pour password_reset_link). */
  actionUrl?: string | null;
  validMinutes?: number;
}

export interface RenderedAdminMail {
  to: string;
  kind: AdminAlertKind;
  subject: string;
  text: string;
  html: string;
}

const SUBJECTS: Record<AdminAlertKind, string> = {
  login_success: 'Connexion à l’administration MyRestoGest',
  login_failures: 'Échecs de connexion répétés sur votre compte administrateur',
  account_locked: 'Compte administrateur verrouillé pour 15 minutes',
  recovery_code_used: 'Un code de secours a été utilisé',
  recovery_codes_regenerated: 'Vos codes de secours ont été régénérés',
  factor_added: 'Nouvel appareil de double authentification',
  factor_removed: 'Appareil de double authentification retiré',
  password_changed: 'Mot de passe administrateur modifié',
  sessions_revoked_all: 'Toutes vos autres sessions ont été fermées',
  emergency_reset: 'Procédure d’urgence : double authentification réinitialisée',
  account_created: 'Compte administrateur créé',
  legacy_login_refused: 'Tentative de connexion avec l’ancien identifiant administrateur',
  password_reset_link: 'Réinitialisation du mot de passe administrateur',
  password_reset_done: 'Mot de passe administrateur réinitialisé',
};

function leadFor(kind: AdminAlertKind, c: AdminAlertContext): string {
  switch (kind) {
    case 'login_success':
      return 'Une connexion à l’administration MyRestoGest vient d’aboutir sur votre compte.';
    case 'login_failures':
      return `${c.failures ?? 3} échecs de connexion (mot de passe ou code) en moins de 15 minutes sur votre compte.`;
    case 'account_locked':
      return `Trop d’échecs de connexion : votre compte est verrouillé pendant ${c.lockedMinutes ?? 15} minutes.`;
    case 'recovery_code_used':
      return `Un code de secours vient d’être utilisé. Il vous en reste ${c.remainingCodes ?? 0}.`;
    case 'recovery_codes_regenerated':
      return 'Vos codes de secours ont été régénérés : les anciens ne fonctionnent plus.';
    case 'factor_added':
      return `Un appareil de double authentification a été ajouté : « ${c.factorLabel || 'Téléphone'} ».`;
    case 'factor_removed':
      return `Un appareil de double authentification a été retiré : « ${c.factorLabel || 'Téléphone'} ».`;
    case 'password_changed':
      return 'Le mot de passe de votre compte administrateur a été modifié. Vos autres sessions ont été fermées.';
    case 'sessions_revoked_all':
      return 'Toutes vos autres sessions d’administration ont été fermées (« Déconnecter partout »).';
    case 'emergency_reset':
      return 'La procédure d’urgence a été exécutée : appareils et codes de secours révoqués, sessions fermées. Un nouvel enrôlement sera demandé à la prochaine connexion.';
    case 'account_created':
      return 'Votre compte administrateur nominatif vient d’être créé. La double authentification doit être enrôlée maintenant.';
    case 'legacy_login_refused':
      return 'Quelqu’un a tenté de se connecter avec l’ancien identifiant administrateur. Cet accès est fermé : la tentative a été refusée.';
    case 'password_reset_link':
      return `Une réinitialisation du mot de passe de votre compte administrateur a été demandée. Le lien ci-dessous est valable ${c.validMinutes ?? 30} minutes et ne sert qu’une fois. Pour choisir le nouveau mot de passe, un code de votre application d’authentification (ou un code de secours) vous sera AUSSI demandé : ce lien seul ne suffit pas.`;
    case 'password_reset_done':
      return 'Le mot de passe de votre compte administrateur a été réinitialisé avec « Mot de passe oublié » (lien reçu par e-mail + code de double authentification). Toutes vos sessions d’administration ont été fermées. Votre double authentification n’a pas changé.';
  }
}

function formatDakar(d: Date): string {
  try {
    return new Intl.DateTimeFormat('fr-FR', {
      timeZone: 'Africa/Dakar',
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(d) + ' (heure de Dakar)';
  } catch {
    return d.toISOString();
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

export function renderAdminAlert(kind: AdminAlertKind, to: string, c: AdminAlertContext = {}): RenderedAdminMail {
  const when = c.when || new Date();
  const place = [c.city, c.country].filter(Boolean).join(', ');
  const rows: Array<[string, string]> = [
    ['Date', formatDakar(when)],
    ['Appareil', c.device || 'inconnu'],
    ['Adresse IP (approximative)', c.ipPrefix || 'inconnue'],
    ['Lieu (approximatif)', place || 'inconnu'],
  ];
  if (c.note) rows.push(['Précision', c.note]);
  const isResetLink = kind === 'password_reset_link' && Boolean(c.actionUrl);
  const link = isResetLink ? String(c.actionUrl) : adminSessionsUrl();
  const hello = `Bonjour${c.fullName ? ` ${c.fullName}` : ''},`;
  const lead = leadFor(kind, c);
  const notMe = isResetLink
    ? 'Pour choisir un nouveau mot de passe, ouvrez ce lien (valable une seule fois) :'
    : 'Ce n’était pas vous ? Ouvrez la page Sécurité de l’administration, fermez les sessions inconnues et changez votre mot de passe :';
  const buttonLabel = isResetLink ? 'Choisir un nouveau mot de passe' : 'Ce n’était pas moi';
  const buttonColor = isResetLink ? '#1d4ed8' : '#b91c1c';
  const footer = isResetLink
    ? 'Vous n’avez rien demandé ? Ignorez ce message : sans votre code de double authentification, personne ne peut changer votre mot de passe. Ce message ne contient aucun code ni mot de passe.'
    : 'Ce message est envoyé automatiquement par MyRestoGest. Il ne contient aucun code ni mot de passe.';
  const text = [
    hello,
    '',
    lead,
    '',
    ...rows.map(([k, v]) => `${k} : ${v}`),
    '',
    notMe,
    link,
    '',
    footer,
  ].join('\n');
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>${escapeHtml(SUBJECTS[kind])}</title></head>
<body style="font-family:Arial,Helvetica,sans-serif;color:#1f2937;background:#f8fafc;padding:24px;">
<div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;">
<p style="font-size:13px;color:#6b7280;margin:0 0 8px;">MyRestoGest — administration</p>
<h1 style="font-size:20px;margin:0 0 16px;">${escapeHtml(SUBJECTS[kind])}</h1>
<p>${escapeHtml(hello)}</p>
<p>${escapeHtml(lead)}</p>
<table style="border-collapse:collapse;width:100%;margin:16px 0;font-size:14px;">
${rows.map(([k, v]) => `<tr><td style="padding:6px 8px;color:#6b7280;border-bottom:1px solid #f1f5f9;">${escapeHtml(k)}</td><td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;">${escapeHtml(v)}</td></tr>`).join('\n')}
</table>
<p>${escapeHtml(notMe)}</p>
<p><a href="${escapeHtml(link)}" style="display:inline-block;background:${buttonColor};color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;">${escapeHtml(buttonLabel)}</a></p>
<p style="font-size:12px;color:#6b7280;margin-top:24px;">${escapeHtml(footer)}</p>
</div></body></html>`;
  return { to, kind, subject: SUBJECTS[kind], text, html };
}

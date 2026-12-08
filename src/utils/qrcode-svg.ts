import QRCode from 'qrcode';
import type { Request } from 'express';

const DEFAULT_PUBLIC_ORIGIN = 'https://myrestogest.com';

function isLocalhostHost(host: string): boolean {
  const cleanHost = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '');
  return (
    !cleanHost ||
    cleanHost === 'localhost' ||
    cleanHost === '127.0.0.1' ||
    cleanHost === '0.0.0.0' ||
    cleanHost === '[::1]' ||
    cleanHost === '::1' ||
    cleanHost.endsWith('.local')
  );
}

/**
 * Résout l'URL publique officielle encodée dans les QR Codes destinés aux clients.
 * Ne génère jamais d'URL localhost/127.0.0.1 dans les supports clients : bascule sur
 * APP_PUBLIC_URL / PUBLIC_BASE_URL ou https://myrestogest.com lorsque le serveur tourne en local.
 */
export function resolveCustomerQrPublicBaseUrl(req?: Pick<Request, 'protocol' | 'get' | 'headers'>): string {
  const configured = (process.env.QR_PUBLIC_BASE_URL || process.env.APP_PUBLIC_URL || process.env.PUBLIC_BASE_URL || '').trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !isLocalhostHost(parsed.hostname)) {
        return parsed.origin;
      }
    } catch {
      // ignore malformed env var and fall through
    }
  }

  if (req) {
    const rawHost = String(req.headers?.['x-forwarded-host'] || req.get?.('host') || '')
      .split(',')[0]
      .trim();
    if (rawHost && !isLocalhostHost(rawHost)) {
      const rawProto = String(req.headers?.['x-forwarded-proto'] || req.protocol || 'https')
        .split(',')[0]
        .trim()
        .toLowerCase();
      const proto = rawProto === 'http' ? 'http' : 'https';
      return `${proto}://${rawHost}`;
    }
  }

  return DEFAULT_PUBLIC_ORIGIN;
}

export function validateQrDestinationUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('URL de destination QR vide.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`URL de destination QR invalide : "${trimmed}".`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Protocole URL QR non autorisé (${parsed.protocol}) : seuls HTTP et HTTPS sont permis.`);
  }
  return parsed.toString();
}

/**
 * Génère la matrice booléenne réelle ISO/IEC 18004 (Reed-Solomon niveau M, motifs d'alignement,
 * informations de format BCH 15 bits et masque optimal) via la bibliothèque standard `qrcode`.
 */
export function buildIsoQrMatrix(url: string, errorCorrectionLevel: 'L' | 'M' | 'Q' | 'H' = 'M'): boolean[][] {
  const validUrl = validateQrDestinationUrl(url);
  const qr = QRCode.create(validUrl, { errorCorrectionLevel });
  const size = qr.modules.size;
  const data = qr.modules.data;
  const matrix: boolean[][] = Array.from({ length: size }, (_, r) =>
    Array.from({ length: size }, (_, c) => Boolean(data[r * size + c]))
  );
  return matrix;
}

function escXml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface QrPosterOptions {
  companyName: string;
  tableName: string;
  tableCode: string;
  zone?: string;
  menuUrl: string;
  primaryColor?: string;
  footerText?: string;
  badgeText?: string;
}

/**
 * Génère une affiche SVG haute définition (360×500) contenant un véritable QR Code ISO/IEC 18004 :
 * - Contraste maximal noir pur (#000000) sur fond blanc pur (#ffffff)
 * - Modules carrés nets sans arrondi (aucune distorsion optique)
 * - Zone de silence (quiet zone) garantie >= 5 modules tout autour de la matrice
 * - Correction d'erreur Reed-Solomon niveau M (15 % de tolérance aux salissures / reflets de table)
 */
export function generateTableQrPosterSvg(opts: QrPosterOptions): string {
  const validMenuUrl = validateQrDestinationUrl(opts.menuUrl);
  const color = opts.primaryColor && /^#[0-9a-fA-F]{3,8}$/.test(opts.primaryColor.trim()) ? opts.primaryColor.trim() : '#ea580c';
  const footer = opts.footerText || 'Scannez pour consulter notre menu et commander';
  const badge = opts.badgeText || 'Menu Digital Sans Contact';

  // Niveau M : équilibre optimal entre densité de modules (URL ~80 car. -> Version 4 ou 5, 33-37 modules) et robustesse caméra
  const matrix = buildIsoQrMatrix(validMenuUrl, 'M');
  const matrixCount = matrix.length;
  const quietModules = 5;
  const totalModules = matrixCount + quietModules * 2;

  // Taille entière exacte en pixels pour éviter tout flou de sous-pixel à l'affichage ou à l'impression
  const targetBoxPx = 248;
  const moduleSize = Math.max(4, Math.floor(targetBoxPx / totalModules));
  const qrDrawSize = matrixCount * moduleSize;
  const quietPx = quietModules * moduleSize;
  const whiteFrameSize = qrDrawSize + quietPx * 2;

  const posterW = 360;
  const posterH = 500;
  const frameX = Math.floor((posterW - whiteFrameSize) / 2);
  const frameY = 128;
  const qrX = frameX + quietPx;
  const qrY = frameY + quietPx;

  let pathData = '';
  for (let r = 0; r < matrixCount; r++) {
    const y = qrY + r * moduleSize;
    for (let c = 0; c < matrixCount; c++) {
      if (matrix[r][c]) {
        const x = qrX + c * moduleSize;
        pathData += `M${x},${y}h${moduleSize}v${moduleSize}h-${moduleSize}z`;
      }
    }
  }

  const subtitle = opts.tableCode
    ? `${opts.tableName} (${opts.tableCode})${opts.zone ? ' • ' + opts.zone : ''}`
    : `${opts.tableName}${opts.zone ? ' • ' + opts.zone : ''}`;

  const footerY = frameY + whiteFrameSize + 30;
  const urlDisplay = validMenuUrl.length > 54 ? `${validMenuUrl.slice(0, 51)}...` : validMenuUrl;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${posterW} ${posterH}" width="${posterW}" height="${posterH}" shape-rendering="crispEdges">
  <defs>
    <linearGradient id="rgHeader" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="100%" stop-color="#1e293b"/>
    </linearGradient>
  </defs>
  <rect width="${posterW}" height="${posterH}" rx="22" fill="#ffffff" stroke="#cbd5e1" stroke-width="2" shape-rendering="geometricPrecision"/>
  <rect x="0" y="0" width="${posterW}" height="106" rx="22" fill="url(#rgHeader)" shape-rendering="geometricPrecision"/>
  <rect x="0" y="84" width="${posterW}" height="22" fill="url(#rgHeader)"/>
  <circle cx="42" cy="53" r="21" fill="${escXml(color)}" shape-rendering="geometricPrecision"/>
  <text x="42" y="59" text-anchor="middle" fill="#ffffff" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="800" shape-rendering="geometricPrecision">RG</text>
  <text x="74" y="46" fill="#ffffff" font-family="Inter, Arial, sans-serif" font-size="16" font-weight="800" shape-rendering="geometricPrecision">${escXml(opts.companyName.slice(0, 28))}</text>
  <text x="74" y="69" fill="#fdba74" font-family="Inter, Arial, sans-serif" font-size="12.5" font-weight="700" shape-rendering="geometricPrecision">${escXml(subtitle.slice(0, 38))}</text>

  <rect x="${frameX - 3}" y="${frameY - 3}" width="${whiteFrameSize + 6}" height="${whiteFrameSize + 6}" rx="12" fill="#ffffff" stroke="${escXml(color)}" stroke-width="3" shape-rendering="geometricPrecision"/>
  <rect x="${frameX}" y="${frameY}" width="${whiteFrameSize}" height="${whiteFrameSize}" fill="#ffffff"/>
  <path d="${pathData}" fill="#000000" shape-rendering="crispEdges"/>

  <text x="180" y="${footerY}" text-anchor="middle" fill="#0f172a" font-family="Inter, Arial, sans-serif" font-size="13.5" font-weight="700" shape-rendering="geometricPrecision">${escXml(footer)}</text>
  <text x="180" y="${footerY + 21}" text-anchor="middle" fill="#475569" font-family="monospace" font-size="9.5" shape-rendering="geometricPrecision">${escXml(urlDisplay)}</text>
  <rect x="102" y="${footerY + 33}" width="156" height="24" rx="12" fill="#fff7ed" stroke="#fed7aa" shape-rendering="geometricPrecision"/>
  <text x="180" y="${footerY + 49}" text-anchor="middle" fill="${escXml(color)}" font-family="Inter, Arial, sans-serif" font-size="11" font-weight="700" shape-rendering="geometricPrecision">${escXml(badge)}</text>
</svg>`;
}

import type { Request } from 'express';

/**
 * Description d'appareil et d'origine SANS adresse IP complète (Q6) : les deux premiers octets,
 * le pays et la ville fournis par Vercel. L'IP complète n'est transmise qu'à la base, qui n'en garde
 * qu'une empreinte (public.app_ip_hash).
 */
export interface RequestOrigin {
  ip: string | null;
  ipPrefix: string | null;
  country: string | null;
  city: string | null;
  userAgentShort: string | null;
  deviceLabel: string;
}

export function clientIp(req: Request): string | null {
  const ip = typeof req.ip === 'string' && req.ip ? req.ip : req.socket?.remoteAddress || null;
  if (!ip) return null;
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

export function ipPrefix(ip: string | null): string | null {
  if (!ip) return null;
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (v4) return `${v4[1]}.${v4[2]}.x.x`;
  if (ip.includes(':')) {
    const groups = ip.split(':').filter((g) => g.length > 0);
    return groups.length >= 2 ? `${groups[0]}:${groups[1]}:…` : 'IPv6';
  }
  return null;
}

export function summarizeUserAgent(ua: string | undefined | null): string {
  const s = String(ua || '');
  if (!s) return 'Appareil inconnu';
  const browser = /Edg\//.test(s)
    ? 'Edge'
    : /OPR\/|Opera/.test(s)
      ? 'Opera'
      : /Firefox\//.test(s)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(s)
          ? 'Chrome'
          : /Safari\//.test(s)
            ? 'Safari'
            : /curl|node|undici|axios|python/i.test(s)
              ? 'Client automatique'
              : 'Navigateur';
  const os = /iPhone|iPad|iPod/.test(s)
    ? 'iOS'
    : /Android/.test(s)
      ? 'Android'
      : /Windows/.test(s)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(s)
          ? 'macOS'
          : /Linux/.test(s)
            ? 'Linux'
            : '';
  return os ? `${browser} sur ${os}` : browser;
}

function header(req: Request, name: string): string | null {
  const v = req.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && s.trim() ? s.trim() : null;
}

export function requestOrigin(req: Request): RequestOrigin {
  const ip = clientIp(req);
  const countryRaw = header(req, 'x-vercel-ip-country');
  const cityRaw = header(req, 'x-vercel-ip-city');
  let city: string | null = null;
  if (cityRaw) {
    try {
      city = decodeURIComponent(cityRaw).slice(0, 80);
    } catch {
      city = cityRaw.slice(0, 80);
    }
  }
  const ua = header(req, 'user-agent');
  return {
    ip,
    ipPrefix: ipPrefix(ip),
    country: countryRaw && /^[A-Za-z]{2}$/.test(countryRaw) ? countryRaw.toUpperCase() : null,
    city,
    userAgentShort: ua ? ua.slice(0, 120) : null,
    deviceLabel: summarizeUserAgent(ua),
  };
}

export function describeOrigin(o: Pick<RequestOrigin, 'ipPrefix' | 'country' | 'city'>): string {
  const place = [o.city, o.country].filter(Boolean).join(', ');
  return [o.ipPrefix || 'IP inconnue', place || 'lieu inconnu'].join(' — ');
}

/**
 * Sessions des restaurants (migration 017, § 2.6) : appareil résumé, User-Agent tronqué et IP
 * transmise à la base, qui n'en garde que l'empreinte (public.app_ip_hash). Ordre : $ua, $ip, $label.
 */
export function restaurantSessionDevice(req: Request): [string | null, string | null, string] {
  const o = requestOrigin(req);
  return [o.userAgentShort, o.ip, o.deviceLabel];
}

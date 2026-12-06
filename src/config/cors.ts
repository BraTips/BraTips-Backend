import { env } from './env';

/** Both the bare and www. form of an address, so either way people reach the site works. */
export function originVariants(url?: string) {
  if (!url) return [];
  try {
    const u = new URL(url); const base = `${u.protocol}//${u.host}`;
    const alt = u.host.startsWith('www.') ? `${u.protocol}//${u.host.slice(4)}` : `${u.protocol}//www.${u.host}`;
    return [base, alt];
  } catch { return []; }
}

export function allowedOrigins() {
  const extra = (env.CORS_ORIGINS || '').split(',').map((x) => x.trim().replace(/\/$/, '')).filter(Boolean);
  return new Set([...originVariants(env.WEB_URL), ...originVariants(env.ADMIN_URL), ...extra]);
}

const warned = new Set<string>();
/** Allows the public site, the admin, extra CORS_ORIGINS and localhost. Refusals log once per origin. */
export function corsAllowed(origin?: string) {
  if (!origin) return true; // server-to-server calls, curl, Paystack/Telegram webhooks
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  if (allowedOrigins().has(origin.replace(/\/$/, ''))) return true;
  if (!warned.has(origin) && warned.size < 200) { warned.add(origin); console.warn(`CORS: refused ${origin}. Add it to CORS_ORIGINS on Render if it is your site.`); }
  return false;
}

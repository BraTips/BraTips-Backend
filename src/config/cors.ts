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

function configuredOrigins() {
  return (env.CORS_ORIGINS || '').split(',').map((x) => x.trim().replace(/\/$/, '')).filter(Boolean);
}

export function allowedOrigins() {
  const extra = configuredOrigins().filter((x) => !x.includes('*'));
  return new Set([...originVariants(env.WEB_URL), ...originVariants(env.ADMIN_URL), ...extra]);
}

/**
 * CORS_ORIGINS entries may contain `*`, which matches one hostname label (letters, digits, hyphens), e.g.
 *   https://bra-tips-public-*-rex-8e81b5ed.vercel.app   (every Vercel preview of your project)
 * Keep your unique Vercel team/account part in the pattern; never allow a bare *.vercel.app.
 */
export function originPatterns(): RegExp[] {
  return configuredOrigins().filter((x) => x.includes('*')).map((x) => {
    const body = x.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[a-z0-9-]+');
    return new RegExp(`^${body}$`, 'i');
  });
}

const warned = new Set<string>();
/** Allows the public site, the admin, extra CORS_ORIGINS and localhost. Refusals log once per origin. */
export function corsAllowed(origin?: string) {
  if (!origin) return true; // server-to-server calls, curl, Paystack/Telegram webhooks
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  if (allowedOrigins().has(origin.replace(/\/$/, ''))) return true;
  if (originPatterns().some((re) => re.test(origin.replace(/\/$/, '')))) return true;
  if (!warned.has(origin) && warned.size < 200) { warned.add(origin); console.warn(`CORS: refused ${origin}. Add it to CORS_ORIGINS on Render if it is your site.`); }
  return false;
}

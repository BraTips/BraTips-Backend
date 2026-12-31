import { env } from '../config/env';

/**
 * Minimal client for the official Pinnacle API (github.com/pinnacleapi/pinnacleapi-documentation).
 * The login is read only from the server environment. It is never stored in the database, logged or returned by a route.
 */
const BASE = 'https://api.pinnacle.com';
export const SOCCER = 29;

export const pinnacleConfigured = () => Boolean(env.PINNACLE_USERNAME && env.PINNACLE_PASSWORD);

export class PinnacleError extends Error {
  /** definite: Pinnacle clearly refused. Anything else (timeout, 5xx, bad body) may still have been processed. */
  constructor(message: string, readonly code: string, readonly status: number, readonly definite: boolean) { super(message); }
}

async function call(path: string, body?: unknown): Promise<any> {
  if (!pinnacleConfigured()) throw new PinnacleError('Pinnacle login is not set on the server.', 'NOT_CONFIGURED', 0, true);
  let res: Response, text: string;
  try {
    res = await fetch(`${BASE}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Basic ${Buffer.from(`${env.PINNACLE_USERNAME}:${env.PINNACLE_PASSWORD}`, 'utf8').toString('base64')}`, Accept: 'application/json', 'User-Agent': 'BraTipsters/1.0', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(20000)
    });
    text = await res.text();
  } catch (e: any) { throw new PinnacleError(`No reply from Pinnacle (${e?.name || 'network error'}).`, 'NO_REPLY', 0, false); }
  let json: any;
  try { json = text ? JSON.parse(text) : {}; } catch { json = null; }
  if (!res.ok) {
    if (res.status === 451) throw new PinnacleError('Pinnacle does not allow connections from the country this server is in.', 'LOCATION_BLOCKED', 451, true);
    const code = String(json?.code || `HTTP_${res.status}`);
    throw new PinnacleError(String(json?.message || `Pinnacle replied ${res.status}.`), code, res.status, [400, 401, 403, 429].includes(res.status));
  }
  if (json === null) throw new PinnacleError('Pinnacle sent an unreadable reply.', 'BAD_REPLY', res.status, false);
  return json;
}

export const getBalance = (): Promise<{ availableBalance: number; outstandingTransactions: number; currency: string }> => call('/v1/client/balance');
export const getBettingStatus = (): Promise<{ status: string }> => call('/v4/bets/betting-status');
export const getFixtures = () => call(`/v1/fixtures?sportId=${SOCCER}`);
export const getLeagues = () => call(`/v2/leagues?sportId=${SOCCER}`);
/** Limited by Pinnacle to one request per 2 minutes per sport, so every event goes into one call. */
export const getOdds = (eventIds: number[], currency: string) => {
  const q = new URLSearchParams({ sportId: String(SOCCER), oddsFormat: 'Decimal', toCurrencyCode: currency });
  for (const id of eventIds) q.append('eventIds', String(id));
  return call(`/v2/odds?${q}`);
};
export const placeStraightBet = (request: Record<string, unknown>) => call('/v4/bets/straight', request);
export const getBetsByRequestId = (id: string) => call(`/v4/bets?uniqueRequestIds=${encodeURIComponent(id)}`);
export const getBetsById = (ids: number[]) => call(`/v4/bets?betids=${ids.join(',')}`);
export const getBetsBetween = (from: Date, to: Date) => call(`/v4/bets?betlist=ALL&fromDate=${encodeURIComponent(from.toISOString())}&toDate=${encodeURIComponent(to.toISOString())}`);

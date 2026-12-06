import { env } from './env';
import { leagueSlugs } from '../services/espnFootball';

export type ProviderStatus = { configured: boolean; provider: string; baseUrl: string; leagues?: string[] };

/** All football data (fixtures, scores, odds, lineups, standings) comes from ESPN's free public feed: no API key. */
export function providerStatuses() {
  const espn: ProviderStatus = { configured: true, provider: 'espn (free)', baseUrl: 'https://site.api.espn.com' };
  return { football: { ...espn, leagues: leagueSlugs() }, odds: espn, xgoals: { ...espn, provider: 'espn (match stats)' }, sportsEngine: { configured: Boolean(env.SPORTS_ENGINE_URL), provider: 'bratips sports engine', baseUrl: env.SPORTS_ENGINE_URL } };
}

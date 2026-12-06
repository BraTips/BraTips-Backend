/**
 * Free football data provider (no API key) built on ESPN's public site API.
 *
 * Every function returns data in the shape the database sync, prediction engine and research pages expect.
 *
 * External ids are self-describing so a fixture can be fetched again without a lookup table:
 *   fixture  espn:{leagueSlug}:{eventId}      team  espn:{teamId}
 *   league   espn:{leagueSlug}                season espn:{leagueSlug}:{year}
 */
import { env } from '../config/env';

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/soccer';
const STANDINGS = 'https://site.api.espn.com/apis/v2/sports/soccer';

export const DEFAULT_LEAGUES = [
  'gha.1', 'eng.1', 'eng.2', 'esp.1', 'ita.1', 'ger.1', 'fra.1', 'ned.1', 'por.1', 'sco.1', 'bel.1', 'tur.1',
  'uefa.champions', 'uefa.europa', 'uefa.europa.conf', 'usa.1', 'mex.1', 'bra.1', 'arg.1', 'ksa.1',
  'caf.champions', 'fifa.world', 'uefa.euro', 'caf.nations', 'conmebol.libertadores'
];

const COUNTRY_BY_PREFIX: Record<string, string> = {
  eng: 'England', esp: 'Spain', ita: 'Italy', ger: 'Germany', fra: 'France', ned: 'Netherlands', por: 'Portugal', sco: 'Scotland',
  bel: 'Belgium', tur: 'Turkey', usa: 'USA', mex: 'Mexico', bra: 'Brazil', arg: 'Argentina', ksa: 'Saudi Arabia', gha: 'Ghana',
  nga: 'Nigeria', rsa: 'South Africa', egy: 'Egypt', uefa: 'Europe', caf: 'Africa', fifa: 'World', conmebol: 'South America', concacaf: 'North America'
};

export function leagueSlugs(): string[] {
  const raw = env.FOOTBALL_LEAGUES;
  const list = raw ? raw.split(',').map((x) => x.trim()).filter(Boolean) : DEFAULT_LEAGUES;
  return [...new Set(list)];
}

const cache = new Map<string, { at: number; data: any }>();
async function getJson(url: string, ttlMs = 30000) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'BraTips/1.0' }, signal: AbortSignal.timeout(20000) });
  if (r.status === 404 || r.status === 400) { cache.set(url, { at: Date.now(), data: null }); return null; }
  if (!r.ok) throw new Error(`ESPN request failed with HTTP ${r.status}`);
  const data = await r.json();
  cache.set(url, { at: Date.now(), data });
  if (cache.size > 2000) { const first = cache.keys().next().value; if (first) cache.delete(first); }
  return data;
}

const ymd = (date: string) => date.replace(/-/g, '');

/** American moneyline (or already-decimal) to decimal odds. */
export function toDecimal(value: any): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const s = String(value).trim();
  if (/^EVEN$/i.test(s)) return 2;
  const n = Number(s);
  if (!Number.isFinite(n) || n === 0) return undefined;
  if (s.startsWith('+') || n >= 100) return Number((1 + n / 100).toFixed(3));
  if (n <= -100) return Number((1 + 100 / Math.abs(n)).toFixed(3));
  if (n > 1 && n < 50) return n; // already decimal
  return undefined;
}

function stateFor(status: any) {
  const type = status?.type || {};
  const name = String(type.name || '');
  if (/POSTPONED/.test(name)) return { id: 10, developer_name: 'POSTPONED', short_name: 'PST' };
  if (/CANCELED|CANCELLED|ABANDONED/.test(name)) return { id: 9, developer_name: 'CANCELLED', short_name: 'CANC' };
  if (type.state === 'post' || type.completed) return { id: 5, developer_name: 'FT', short_name: 'FT' };
  if (type.state === 'in') return { id: 2, developer_name: /HALFTIME/.test(name) ? 'HALFTIME' : 'INPLAY_1ST_HALF', short_name: 'LIVE' };
  return { id: 1, developer_name: 'NS', short_name: 'NS' };
}

/** Converts one ESPN scoreboard/summary event into the internal fixture shape. */
export function toFixture(event: any, slug: string, leagueInfo?: any) {
  const comp = event?.competitions?.[0] || {};
  const competitors: any[] = Array.isArray(comp.competitors) ? comp.competitors : [];
  const state = stateFor(comp.status || event.status);
  const year = event?.season?.year || leagueInfo?.season?.year || new Date(event?.date || Date.now()).getUTCFullYear();
  const participants = competitors.map((c) => ({
    id: `espn:${c.team?.id ?? c.id}`, name: c.team?.displayName || c.team?.name || 'Unknown', short_code: c.team?.abbreviation || '',
    image_path: c.team?.logo || c.team?.logos?.[0]?.href || '', meta: { location: c.homeAway === 'away' ? 'away' : 'home' }
  }));
  const scores = state.short_name === 'NS' ? [] : competitors.map((c) => ({ participant_id: `espn:${c.team?.id ?? c.id}`, description: 'CURRENT', score: { goals: Number(c.score?.value ?? c.score ?? 0) } }));
  const prefix = slug.split('.')[0];
  return {
    id: `espn:${slug}:${event.id}`,
    name: event.name || participants.map((p) => p.name).join(' vs '),
    starting_at: event.date,
    league_id: `espn:${slug}`,
    league: { id: `espn:${slug}`, name: leagueInfo?.name || event?.league?.name || slug, image_path: leagueInfo?.logos?.[0]?.href || '', country: { name: COUNTRY_BY_PREFIX[prefix] || 'International' } },
    season_id: `espn:${slug}:${year}`,
    season: { id: `espn:${slug}:${year}`, name: String(year) },
    participants, scores, state,
    result_info: state.short_name === 'FT' ? (comp.status?.type?.detail || 'FT') : null,
    venue: { name: comp.venue?.fullName, city: comp.venue?.address?.city },
    lineups: [], predictions: [], statistics: [], events: [], xgfixture: [],
    _espnOdds: comp.odds || []
  };
}

function parseFixtureId(id: string) {
  const m = String(id).match(/^espn:([^:]+):(\d+)$/);
  if (!m) throw new Error(`Not an ESPN fixture id: ${id}`);
  return { slug: m[1], eventId: m[2] };
}

/** ESPN no longer accepts date ranges ("YYYYMMDD-YYYYMMDD"); expand a range into single days. */
export function expandDates(dates: string, maxDays = 62): string[] {
  const m = dates.match(/^(\d{8})-(\d{8})$/);
  if (!m) return [dates];
  const toDate = (v: string) => new Date(Date.UTC(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8)));
  const out: string[] = [];
  for (let d = toDate(m[1]), end = toDate(m[2]); d <= end && out.length < maxDays; d = new Date(d.getTime() + 86400000)) out.push(d.toISOString().slice(0, 10).replace(/-/g, ''));
  return out;
}

async function scoreboardDay(slug: string, day: string, ttlMs: number) {
  const data = await getJson(`${SITE}/${slug}/scoreboard?dates=${day}&limit=200`, ttlMs).catch((e) => { console.warn(`ESPN ${slug} ${day} scoreboard failed: ${e?.message || e}`); return null; });
  const league = data?.leagues?.[0];
  return (data?.events || []).map((ev: any) => toFixture(ev, slug, league));
}

async function scoreboard(slug: string, dates: string, ttlMs = 30000) {
  const days = expandDates(dates);
  if (days.length === 1) return scoreboardDay(slug, days[0], ttlMs);
  const seen = new Set<string>(), out: any[] = [];
  for (const day of days) {
    for (const f of await scoreboardDay(slug, day, ttlMs)) { if (!seen.has(f.id)) { seen.add(f.id); out.push(f); } }
    if (days.length > 7) await new Promise((r) => setTimeout(r, 120)); // be gentle on long backfills
  }
  return out;
}

async function allLeagues(dates: string, ttlMs = 30000) {
  const out: any[] = [];
  const slugs = leagueSlugs();
  for (let i = 0; i < slugs.length; i += 6) {
    const chunk = await Promise.all(slugs.slice(i, i + 6).map((s) => scoreboard(s, dates, ttlMs)));
    chunk.forEach((rows) => out.push(...rows));
  }
  return out;
}

export async function fetchFixtures(date: string) { return { data: await allLeagues(ymd(date), 5 * 60000) }; }
export async function fetchFixturesBetween(startDate: string, endDate: string) { return { data: await allLeagues(`${ymd(startDate)}-${ymd(endDate)}`, 10 * 60000) }; }
export async function fetchLiveFootball() {
  const today = new Date().toISOString().slice(0, 10);
  const rows = await allLeagues(ymd(today), 20000);
  return { data: rows.filter((f) => f.state.short_name === 'LIVE') };
}

/** Full fixture with confirmed lineups, stats, key events and head-to-head from the match summary. */
export async function fetchFixture(fixtureId: string) {
  const { slug, eventId } = parseFixtureId(fixtureId);
  const summary = await getJson(`${SITE}/${slug}/summary?event=${eventId}`, 60000);
  if (!summary) return { data: null };
  const comp = summary?.header?.competitions?.[0];
  const event = { id: eventId, date: comp?.date, name: summary?.header?.name, season: summary?.header?.season, competitions: [comp] };
  const fixture: any = toFixture(event, slug, summary?.header?.league);
  const lineups: any[] = [];
  for (const roster of summary?.rosters || []) {
    for (const p of roster?.roster || []) lineups.push({ team_id: `espn:${roster?.team?.id}`, type_id: p.starter ? 11 : 12, player_name: p.athlete?.displayName || '', jersey_number: p.jersey, position: p.position?.abbreviation });
  }
  fixture.lineups = lineups;
  // One row per team statistic, tagged home/away (the shape the match research pages read).
  const locationOf = (teamId: any) => fixture.participants.find((p: any) => p.id === `espn:${teamId}`)?.meta?.location;
  fixture.statistics = (summary?.boxscore?.teams || []).flatMap((t: any) => (t.statistics || []).map((s: any) => ({
    participant_id: `espn:${t.team?.id}`, location: locationOf(t.team?.id) || t.homeAway, type: { name: s.label || s.name }, data: { value: s.displayValue }
  })));
  fixture.events = (summary?.keyEvents || []).map((e: any) => ({
    minute: String(e.clock?.displayValue || '').replace(/'$/, ''), type: { name: e.type?.text }, text: e.text,
    player_name: (e.participants || []).map((p: any) => p.athlete?.displayName).filter(Boolean).join(', ') || undefined,
    participant_id: e.team?.id ? `espn:${e.team.id}` : undefined
  }));
  fixture._espnOdds = summary?.odds || summary?.pickcenter || fixture._espnOdds;
  fixture._headToHead = summary?.headToHeadGames || [];
  return { data: fixture };
}

/** Converts ESPN odds blocks to internal odd rows (1X2 + goals over/under). */
export function oddsRows(fixtureId: string, oddsBlocks: any[]) {
  const rows: any[] = [];
  for (const o of oddsBlocks || []) {
    const bookmakerName = o?.provider?.name || 'ESPN Bet';
    const bookmakerId = Number(o?.provider?.id) || 1;
    const push = (marketId: number, marketName: string, label: string, raw: any) => {
      const value = toDecimal(raw); if (value && value > 1) rows.push({ fixture_id: fixtureId, bookmaker_id: bookmakerId, bookmaker: { name: bookmakerName }, market_id: marketId, market: { name: marketName }, label, value });
    };
    push(1, 'Fulltime Result', '1', o?.homeTeamOdds?.moneyLine ?? o?.moneyline?.home?.close?.odds);
    push(1, 'Fulltime Result', 'X', o?.drawOdds?.moneyLine ?? o?.moneyline?.draw?.close?.odds);
    push(1, 'Fulltime Result', '2', o?.awayTeamOdds?.moneyLine ?? o?.moneyline?.away?.close?.odds);
    const line = Number(o?.overUnder ?? o?.total?.over?.close?.line?.replace?.(/[ou]/i, ''));
    if (Number.isFinite(line) && line > 0) {
      push(80, 'Goals Over/Under', `Over ${line}`, o?.overOdds ?? o?.total?.over?.close?.odds ?? -110);
      push(80, 'Goals Over/Under', `Under ${line}`, o?.underOdds ?? o?.total?.under?.close?.odds ?? -110);
    }
  }
  return rows;
}

export async function fetchFixtureOdds(fixtureId: string, mode: 'pre-match' | 'inplay' = 'pre-match') {
  if (mode === 'inplay') return { data: [] };
  const { data } = await fetchFixture(fixtureId);
  return { data: oddsRows(fixtureId, data?._espnOdds || []) };
}

export async function fetchOdds(mode: 'pre-match' | 'inplay' = 'pre-match') {
  if (mode === 'inplay') return { data: [] };
  const { data } = await fetchFixtures(new Date().toISOString().slice(0, 10));
  return { data: data.flatMap((f: any) => oddsRows(f.id, f._espnOdds)) };
}

export async function fetchXGoals(fixtureId: string) { return fetchFixture(fixtureId); }

export async function fetchStandingsBySeason(seasonExternalId: string) {
  const m = String(seasonExternalId).match(/^espn:([^:]+):(\d{4})$/);
  if (!m) return { data: [] };
  const data = await getJson(`${STANDINGS}/${m[1]}/standings?season=${m[2]}`, 30 * 60000);
  const entries: any[] = (data?.children || [data]).flatMap((c: any) => c?.standings?.entries || []);
  return { data: entries.map((e: any, i: number) => {
    const stat = (n: string) => e.stats?.find((s: any) => s.name === n || s.type === n)?.value;
    return { participant_id: `espn:${e.team?.id}`, position: Number(stat('rank') ?? i + 1), points: Number(stat('points') ?? 0), participant: { name: e.team?.displayName },
      details: (e.stats || []).map((s: any) => ({ type: { name: s.displayName || s.name }, value: { value: s.value } })) };
  }) };
}

/** Head-to-head and recent fixtures come from our own database, which ESPN history fills. */
async function dbFixtures(filter: any, limit: number) {
  const { Match } = await import('../models/Match');
  const rows: any[] = await Match.find({ status: 'finished', ...filter }).sort({ kickoff: -1 }).limit(limit)
    .populate('homeTeamId', 'name externalId logo').populate('awayTeamId', 'name externalId logo').populate('leagueId', 'name').lean();
  return rows.map((m: any) => ({
    id: m.externalId || String(m._id), name: `${m.homeTeamId?.name} vs ${m.awayTeamId?.name}`, starting_at: m.kickoff, result_info: `${m.homeScore}-${m.awayScore}`,
    league: { name: m.leagueId?.name }, state: { short_name: 'FT' },
    participants: [{ id: m.homeTeamId?.externalId, name: m.homeTeamId?.name, meta: { location: 'home' } }, { id: m.awayTeamId?.externalId, name: m.awayTeamId?.name, meta: { location: 'away' } }],
    scores: [{ participant_id: m.homeTeamId?.externalId, description: 'CURRENT', score: { goals: m.homeScore } }, { participant_id: m.awayTeamId?.externalId, description: 'CURRENT', score: { goals: m.awayScore } }]
  }));
}
async function teamIds(...externalIds: string[]) {
  const { Team } = await import('../models/Team');
  const teams = await Team.find({ externalId: { $in: externalIds } }).select('_id externalId').lean();
  return externalIds.map((x) => teams.find((t: any) => t.externalId === x)?._id);
}
export async function fetchHeadToHead(team1: string, team2: string) {
  const [a, b] = await teamIds(team1, team2); if (!a || !b) return { data: [] };
  return { data: await dbFixtures({ $or: [{ homeTeamId: a, awayTeamId: b }, { homeTeamId: b, awayTeamId: a }] }, 10) };
}
export async function fetchTeamRecentFixtures(team: string, days = 90) {
  const [id] = await teamIds(team); if (!id) return { data: [] };
  return { data: await dbFixtures({ kickoff: { $gte: new Date(Date.now() - days * 86400000) }, $or: [{ homeTeamId: id }, { awayTeamId: id }] }, 20) };
}

/** Backfills finished results month by month so the statistical models have history to learn from. */
export async function backfillHistory(days: number, onBatch: (fixtures: any[]) => Promise<number>) {
  let saved = 0;
  const end = new Date(); end.setUTCDate(end.getUTCDate() - 1);
  for (let cursor = new Date(end.getTime() - days * 86400000); cursor < end;) {
    const to = new Date(Math.min(end.getTime(), cursor.getTime() + 27 * 86400000));
    const range = `${cursor.toISOString().slice(0, 10).replace(/-/g, '')}-${to.toISOString().slice(0, 10).replace(/-/g, '')}`;
    const fixtures = await allLeagues(range, 24 * 3600000);
    saved += await onBatch(fixtures.filter((f) => f.state.short_name === 'FT'));
    cursor = new Date(to.getTime() + 86400000);
  }
  return saved;
}

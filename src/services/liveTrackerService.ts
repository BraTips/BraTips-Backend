/**
 * Live match tracker data for every sport.
 *
 * Reads ESPN's free public match summary and normalises football, NBA, NFL and MLB into ONE payload so the
 * website can draw a single tracker. Nothing here invents data: if ESPN does not provide a field, it is left
 * out (empty arrays / null) and the page simply hides that block.
 */

export type TrackerKind = 'football' | 'basketball' | 'nfl' | 'mlb' | 'nhl' | 'duel';

const PATHS: Record<TrackerKind, (slug?: string) => string> = {
  football: (slug) => `soccer/${slug}`,
  basketball: () => 'basketball/nba',
  nfl: () => 'football/nfl',
  mlb: () => 'baseball/mlb',
  nhl: () => 'hockey/nhl',
  duel: () => ''
};

export const kindForSport = (sport: string): TrackerKind | null =>
  sport === 'nba' ? 'basketball' : sport === 'nfl' ? 'nfl' : sport === 'mlb' ? 'mlb' : sport === 'nhl' ? 'nhl' : null;

export type TrackerEventType = 'goal' | 'own-goal' | 'penalty' | 'missed-penalty' | 'yellow' | 'red' | 'sub' | 'var' | 'period' | 'score' | 'play';
export interface TrackerEvent {
  id: string; clock: string; period: number | null; type: TrackerEventType; team: 'home' | 'away' | null;
  text: string; player?: string; scoring: boolean; score?: { home: number; away: number };
}
export interface TrackerSide { name: string; abbr: string; logo: string; color: string | null; score: number; winner?: boolean }
export interface TrackerStat { label: string; home: string; away: string; homeValue: number | null; awayValue: number | null; bar: boolean }
export type FeedKind = 'goal' | 'shot' | 'corner' | 'freekick' | 'foul' | 'offside' | 'card' | 'sub' | 'kickoff' | 'halftime' | 'fulltime' | 'other';
/** One commentary line from the live feed. `outcome` is set for shots (saved / missed / blocked / post). */
export interface FeedItem { id: string; clock: string; minute: number | null; kind: FeedKind; team: 'home' | 'away' | null; text: string; outcome?: 'saved' | 'missed' | 'blocked' | 'post' | 'goal' }
export interface LineupPlayer { name: string; jersey: string; pos: string; place: number }
export interface Lineup { formation: string; players: LineupPlayer[] }
/** NBA shot with real court coordinates (x 0-50 across, y 0-94 along the court, in feet). */
export interface Shot { id: string; x: number; y: number; made: boolean; team: 'home' | 'away' | null; points: number; text: string; clock: string; period: number | null }
export interface Tracker {
  kind: TrackerKind;
  status: { state: 'pre' | 'in' | 'post'; detail: string; short: string; period: number; clock: string; minute: number | null; halftime: boolean };
  progress: number;
  home: TrackerSide; away: TrackerSide;
  periods: { label: string; home: string; away: string }[];
  events: TrackerEvent[];
  stats: TrackerStat[];
  situation: Record<string, unknown> | null;
  feed: FeedItem[];
  lineups: { home: Lineup | null; away: Lineup | null };
  shots: Shot[];
  venue?: string;
  source: 'espn' | 'database';
  updatedAt: string;
}

const num = (v: any, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const str = (v: any) => (v === null || v === undefined ? '' : String(v));

/** "45'+2'" -> 47, "67'" -> 67, "HT" -> null. */
export function parseMinute(clock: string): number | null {
  const m = String(clock || '').match(/^(\d+)'?(?:\s*\+\s*(\d+)'?)?/);
  if (!m) return null;
  return Number(m[1]) + (m[2] ? Number(m[2]) : 0);
}

function clockSeconds(display: string): number {
  const m = String(display || '').match(/^(\d+):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

function classifyFootball(e: any): TrackerEventType {
  const t = `${e?.type?.text || ''} ${e?.type?.type || ''}`.toLowerCase();
  if (/own goal/.test(t)) return 'own-goal';
  if (/penalty/.test(t) && /(miss|saved|post|wide)/.test(t)) return 'missed-penalty';
  if (/penalty/.test(t) && /(scored|goal)/.test(t)) return 'penalty';
  if (/goal/.test(t) || e?.scoringPlay) return 'goal';
  if (/red card|second yellow/.test(t)) return 'red';
  if (/yellow/.test(t)) return 'yellow';
  if (/substitution/.test(t)) return 'sub';
  if (/\bvar\b/.test(t)) return 'var';
  if (/(kickoff|kick-off|halftime|half time|end of|start of|full time|extra time)/.test(t)) return 'period';
  return 'play';
}

function sideOf(teamId: any, ids: { home: string; away: string }): 'home' | 'away' | null {
  const id = str(teamId);
  if (!id) return null;
  return id === ids.home ? 'home' : id === ids.away ? 'away' : null;
}

function buildStats(summary: any, ids: { home: string; away: string }, kind: TrackerKind): TrackerStat[] {
  const teams: any[] = summary?.boxscore?.teams || [];
  const by = (side: 'home' | 'away') => teams.find((t) => str(t?.team?.id) === ids[side]) || teams.find((t) => t?.homeAway === side);
  const h = by('home'), a = by('away');
  if (!h || !a) return [];
  const wanted: Record<TrackerKind, RegExp> = {
    football: /possession|shots|on target|corner|foul|offside|save|pass|tackle|card/i,
    basketball: /field goal|three|free throw|rebound|assist|turnover|steal|block|points in paint|fast break/i,
    nfl: /first down|total yards|passing|rushing|turnover|penalt|possession|third down|sacks/i,
    mlb: /hits|errors|runs|home runs|strikeouts|walks|left on base/i,
    nhl: /shots|hits|blocked|takeaway|giveaway|faceoff|power play|penalty|save/i,
    duel: /^$/
  };
  const out: TrackerStat[] = [];
  for (const s of h.statistics || []) {
    const label = str(s.label || s.displayName || s.name);
    if (!label || !wanted[kind].test(label)) continue;
    const other = (a.statistics || []).find((x: any) => str(x.name) === str(s.name) || str(x.label) === str(s.label));
    if (!other) continue;
    const hv = str(s.displayValue), av = str(other.displayValue);
    const splitLike = /[-/]/.test(hv) || /[-/]/.test(av);
    const hn = parseFloat(hv), an = parseFloat(av);
    out.push({ label, home: hv, away: av, homeValue: Number.isFinite(hn) ? hn : null, awayValue: Number.isFinite(an) ? an : null, bar: !splitLike && Number.isFinite(hn) && Number.isFinite(an) });
    if (out.length >= 12) break;
  }
  return out;
}

function playToEvent(p: any, ids: { home: string; away: string }, kind: TrackerKind): TrackerEvent {
  const scoring = Boolean(p?.scoringPlay);
  const hasScore = p?.homeScore !== undefined && p?.awayScore !== undefined;
  let clock = str(p?.clock?.displayValue || p?.time?.displayValue);
  if (kind === 'mlb') clock = str(p?.period?.displayValue || p?.clock?.displayValue || '');
  return {
    id: str(p?.id || p?.sequenceNumber || `${clock}-${str(p?.text).slice(0, 24)}`),
    clock, period: p?.period?.number != null ? num(p.period.number) : null,
    type: kind === 'football' ? classifyFootball(p) : scoring ? 'score' : 'play',
    team: sideOf(p?.team?.id, ids), text: str(p?.text || p?.shortText || p?.type?.text),
    player: (p?.participants || []).map((x: any) => x?.athlete?.displayName).filter(Boolean).join(', ') || undefined,
    scoring, score: scoring && hasScore ? { home: num(p.homeScore), away: num(p.awayScore) } : undefined
  };
}

function collectEvents(summary: any, ids: { home: string; away: string }, kind: TrackerKind): TrackerEvent[] {
  let plays: any[] = [];
  if (kind === 'football') plays = summary?.keyEvents || [];
  else if (kind === 'nfl') {
    const drives = [...(summary?.drives?.previous || []), ...(summary?.drives?.current ? [summary.drives.current] : [])];
    const all = drives.flatMap((d: any) => d?.plays || []);
    const scoring = summary?.scoringPlays || all.filter((p: any) => p?.scoringPlay);
    const recent = all.slice(-30);
    const seen = new Set<string>(); plays = [];
    for (const p of [...scoring, ...recent]) { const k = str(p?.id); if (k && seen.has(k)) continue; if (k) seen.add(k); plays.push(p); }
    plays.sort((x, y) => num(x?.sequenceNumber, 0) - num(y?.sequenceNumber, 0) || num(x?.period?.number) - num(y?.period?.number));
  } else {
    const all: any[] = summary?.plays || [];
    const scoring = all.filter((p) => p?.scoringPlay);
    plays = kind === 'basketball' ? [...scoring, ...all.slice(-12)] : [...scoring, ...all.slice(-8)];
    const seen = new Set<string>(); plays = plays.filter((p) => { const k = str(p?.id); if (!k) return true; if (seen.has(k)) return false; seen.add(k); return true; });
    plays.sort((x, y) => all.indexOf(x) - all.indexOf(y));
  }
  return plays.filter((p) => p?.text || p?.type?.text).map((p) => playToEvent(p, ids, kind));
}

function buildSituation(summary: any, comp: any, kind: TrackerKind, ids: { home: string; away: string }) {
  const s = summary?.situation || comp?.situation || null;
  if (!s || kind === 'basketball' || kind === 'football' || kind === 'nhl') return null;
  if (kind === 'nfl') {
    return {
      down: s.down ?? null, distance: s.distance ?? null, yardLine: s.yardLine ?? null,
      text: s.downDistanceText || s.shortDownDistanceText || null, possessionText: s.possessionText || null,
      possession: sideOf(s.possession || s.possessionTeam?.id, ids), redZone: Boolean(s.isRedZone),
      lastPlay: s.lastPlay?.text || null
    };
  }
  return {
    balls: num(s.balls), strikes: num(s.strikes), outs: num(s.outs),
    bases: [Boolean(s.onFirst), Boolean(s.onSecond), Boolean(s.onThird)],
    batter: s.batter?.athlete?.displayName || s.batter?.displayName || null,
    pitcher: s.pitcher?.athlete?.displayName || s.pitcher?.displayName || null
  };
}


function sideByName(text: string, home: string, away: string): 'home' | 'away' | null {
  const t = text.toLowerCase(); const h = t.indexOf(home.toLowerCase()), a = t.indexOf(away.toLowerCase());
  if (h < 0 && a < 0) return null;
  if (h >= 0 && (a < 0 || h < a)) return 'home';
  return 'away';
}

export function classifyFeed(typeText: string, text: string): { kind: FeedKind; outcome?: FeedItem['outcome'] } {
  const t = `${typeText} ${text}`.toLowerCase();
  if (/^goal[!\s,-]|\bgoal!/.test(text.toLowerCase()) || /^goal\b/.test(typeText.toLowerCase())) return { kind: 'goal', outcome: 'goal' };
  if (/(first|second) half begins|kick ?off|match starts/.test(t)) return { kind: 'kickoff' };
  if (/half ends|first half ends|half time|halftime/.test(t)) return { kind: 'halftime' };
  if (/match ends|full time|full-time/.test(t)) return { kind: 'fulltime' };
  if (/^corner|\bcorner,/.test(t) || /corner kick/.test(t)) return { kind: 'corner' };
  if (/offside/.test(t)) return { kind: 'offside' };
  if (/yellow card|red card|is shown the|booked/.test(t)) return { kind: 'card' };
  if (/substitution/.test(t)) return { kind: 'sub' };
  if (/^foul|\bfoul by\b|\bfouled\b/.test(t)) return { kind: 'foul' };
  if (/free kick/.test(t)) return { kind: 'freekick' };
  if (/attempt|shot|header|effort|volley/.test(t) && /(saved|miss|wide|over the bar|high|blocked|post|bar|close)/.test(t)) {
    const outcome = /blocked/.test(t) ? 'blocked' : /saved|save\b/.test(t) ? 'saved' : /post|bar\b|woodwork/.test(t) && !/over the bar/.test(t) ? 'post' : 'missed';
    return { kind: 'shot', outcome };
  }
  return { kind: 'other' };
}

function buildFeed(summary: any, ids: { home: string; away: string }, names: { home: string; away: string }): FeedItem[] {
  const rows: any[] = summary?.commentary || [];
  const items = rows.map((c, i) => {
    const text = str(c?.text || c?.play?.text || c?.play?.shortText);
    const { kind, outcome } = classifyFeed(str(c?.play?.type?.text), text);
    const clock = str(c?.time?.displayValue || c?.play?.clock?.displayValue);
    const team = sideOf(c?.play?.team?.id, ids) || sideByName(text, names.home, names.away);
    return { seq: num(c?.sequence, i), item: { id: str(c?.sequence ?? c?.play?.id ?? i), clock, minute: parseMinute(clock), kind, team, text, outcome } as FeedItem };
  }).filter((x) => x.item.text);
  items.sort((a, b) => a.seq - b.seq);
  return items.map((x) => x.item).slice(-80);
}

function buildLineups(summary: any, ids: { home: string; away: string }): { home: Lineup | null; away: Lineup | null } {
  const out: { home: Lineup | null; away: Lineup | null } = { home: null, away: null };
  for (const r of summary?.rosters || []) {
    const side = sideOf(r?.team?.id, ids) || (r?.homeAway === 'home' ? 'home' : r?.homeAway === 'away' ? 'away' : null);
    if (!side) continue;
    const players: LineupPlayer[] = (r?.roster || []).filter((p: any) => p?.starter && p?.formationPlace)
      .map((p: any) => ({ name: str(p?.athlete?.displayName || p?.athlete?.shortName), jersey: str(p?.jersey), pos: str(p?.position?.abbreviation), place: num(p?.formationPlace) }))
      .sort((a: LineupPlayer, b: LineupPlayer) => a.place - b.place);
    if (players.length >= 9) out[side] = { formation: str(r?.formation), players: players.slice(0, 11) };
  }
  return out;
}

function buildShots(summary: any, ids: { home: string; away: string }): Shot[] {
  const out: Shot[] = [];
  for (const p of summary?.plays || []) {
    const c = p?.coordinate;
    if (!c || !Number.isFinite(Number(c.x)) || !Number.isFinite(Number(c.y)) || !p?.shootingPlay) continue;
    const x = Number(c.x), y = Number(c.y);
    if (x < 0 || x > 50 || y < 0 || y > 94) continue; // ESPN uses huge sentinel values for non-located plays
    out.push({ id: str(p.id), x, y, made: Boolean(p.scoringPlay), team: sideOf(p?.team?.id, ids), points: p.scoringPlay ? num(p.scoreValue, 2) : 0, text: str(p.text), clock: str(p?.clock?.displayValue), period: p?.period?.number != null ? num(p.period.number) : null });
  }
  return out;
}

/** Pure: ESPN summary JSON -> tracker payload. Exported for tests. */
export function normalizeSummary(summary: any, kind: TrackerKind): Tracker | null {
  const comp = summary?.header?.competitions?.[0];
  const competitors: any[] = comp?.competitors || [];
  const hc = competitors.find((c) => c.homeAway === 'home'), ac = competitors.find((c) => c.homeAway === 'away');
  if (!comp || !hc || !ac) return null;
  const ids = { home: str(hc.team?.id ?? hc.id), away: str(ac.team?.id ?? ac.id) };
  const side = (c: any): TrackerSide => ({
    name: str(c.team?.displayName || c.team?.name), abbr: str(c.team?.abbreviation), logo: str(c.team?.logos?.[0]?.href || c.team?.logo),
    color: c.team?.color ? `#${String(c.team.color).replace('#', '')}` : null, score: num(c.score?.value ?? c.score), winner: c.winner
  });
  const type = comp.status?.type || {};
  const state: 'pre' | 'in' | 'post' = type.completed || type.state === 'post' ? 'post' : type.state === 'in' ? 'in' : 'pre';
  const clock = str(comp.status?.displayClock);
  const period = num(comp.status?.period);
  const halftime = /half ?time|^ht$/i.test(`${type.name} ${type.shortDetail}`);

  const hl: any[] = hc.linescores || [], al: any[] = ac.linescores || [];
  const n = Math.max(hl.length, al.length);
  const periodLabel = (i: number) => kind === 'football' ? (i === 0 ? '1st half' : i === 1 ? '2nd half' : `ET${i - 1}`)
    : kind === 'mlb' ? String(i + 1) : kind === 'nhl' ? (i < 3 ? `P${i + 1}` : i === 3 ? 'OT' : 'SO') : i < 4 ? `Q${i + 1}` : `OT${i - 3}`;
  const periods = Array.from({ length: n }, (_, i) => ({ label: periodLabel(i), home: str(hl[i]?.displayValue ?? hl[i]?.value ?? ''), away: str(al[i]?.displayValue ?? al[i]?.value ?? '') }));

  let progress = 0; const minute = kind === 'football' ? parseMinute(clock) : null;
  if (state === 'post') progress = 1;
  else if (state === 'in') {
    if (kind === 'football') progress = Math.min(1, (minute ?? (period >= 2 ? 46 : 1)) / 90);
    else if (kind === 'basketball') progress = Math.min(1, ((period - 1) * 720 + (720 - clockSeconds(clock))) / 2880);
    else if (kind === 'nfl') progress = Math.min(1, ((period - 1) * 900 + (900 - clockSeconds(clock))) / 3600);
    else if (kind === 'nhl') progress = Math.min(1, period >= 4 ? 1 : ((period - 1) * 1200 + (1200 - clockSeconds(clock))) / 3600);
    else progress = Math.min(1, Math.max(period - 1, 0) / 9);
  }

  return {
    kind,
    status: { state, detail: str(type.detail || type.description), short: str(type.shortDetail || type.detail), period, clock, minute, halftime },
    progress,
    home: side(hc), away: side(ac), periods,
    events: collectEvents(summary, ids, kind),
    stats: buildStats(summary, ids, kind),
    situation: buildSituation(summary, comp, kind, ids),
    feed: kind === 'football' ? buildFeed(summary, ids, { home: side(hc).name, away: side(ac).name }) : [],
    lineups: kind === 'football' ? buildLineups(summary, ids) : { home: null, away: null },
    shots: kind === 'basketball' ? buildShots(summary, ids) : [],
    venue: str(summary?.gameInfo?.venue?.fullName || comp?.venue?.fullName) || undefined,
    source: 'espn', updatedAt: new Date().toISOString()
  };
}

const cache = new Map<string, { at: number; data: Tracker | null }>();
const inflight = new Map<string, Promise<Tracker | null>>();

/** Fetches and normalises one event. Cached 10s while live, 2 min otherwise; concurrent requests share one fetch. */
export async function fetchTracker(kind: TrackerKind, eventId: string, slug?: string, fetchImpl: typeof fetch = fetch): Promise<Tracker | null> {
  if (!/^\d+$/.test(eventId)) return null;
  const key = `${kind}:${slug || ''}:${eventId}`;
  const hit = cache.get(key);
  const ttl = hit?.data?.status.state === 'in' ? 10_000 : 120_000;
  if (hit && Date.now() - hit.at < ttl) return hit.data;
  const running = inflight.get(key); if (running) return running;
  const p = (async () => {
    try {
      const url = `https://site.api.espn.com/apis/site/v2/sports/${PATHS[kind](slug)}/summary?event=${eventId}`;
      const r = await fetchImpl(url, { headers: { Accept: 'application/json', 'User-Agent': 'BraTips/1.0' }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error(`ESPN HTTP ${r.status}`);
      const data = normalizeSummary(await r.json(), kind);
      cache.set(key, { at: Date.now(), data });
      if (cache.size > 500) { const first = cache.keys().next().value; if (first) cache.delete(first); }
      return data;
    } finally { inflight.delete(key); }
  })();
  inflight.set(key, p);
  return p;
}

/** Splits "espn:eng.1:123456" (football) or "espn:nba:401..." (US sports) into its parts. */
export function parseExternal(externalId: string): { slug: string; eventId: string } | null {
  const m = String(externalId || '').match(/^espn:([^:]+):(\d+)$/);
  return m ? { slug: m[1], eventId: m[2] } : null;
}

/** Minimal tracker built from the database row when ESPN has nothing, so the page never breaks. */
export function fallbackTracker(kind: TrackerKind, row: { status: string; home: { name: string; abbr?: string; logo?: string; score: number }; away: { name: string; abbr?: string; logo?: string; score: number } }): Tracker {
  const state = row.status === 'live' ? 'in' : row.status === 'finished' ? 'post' : 'pre';
  const side = (s: any): TrackerSide => ({ name: s.name || '', abbr: s.abbr || '', logo: s.logo || '', color: null, score: num(s.score) });
  return {
    kind, status: { state, detail: state === 'in' ? 'Live' : state === 'post' ? 'Final' : 'Scheduled', short: state === 'in' ? 'LIVE' : state === 'post' ? 'FT' : '', period: 0, clock: '', minute: null, halftime: false },
    progress: state === 'post' ? 1 : 0, home: side(row.home), away: side(row.away), periods: [], events: [], stats: [], situation: null, feed: [], lineups: { home: null, away: null }, shots: [], source: 'database', updatedAt: new Date().toISOString()
  };
}

import { Match } from '../models/Match';
import { User } from '../models/User';
import { claimAlert } from '../models/AlertLog';
import { dispatch } from './notificationService';
import { fetchTracker, parseExternal } from './liveTrackerService';

/**
 * Kick-off, goal and full-time alerts for members who follow either team. Runs after each live sync.
 * Every alert is claimed by a unique key first, so a goal is announced once however many times we poll.
 */
export type LiveEvent =
  | { type: 'kickoff' } | { type: 'goal'; side: 'home' | 'away' } | { type: 'fulltime' };
interface Snap { homeScore: number; awayScore: number; status: string }

/** Pure: what changed between the last snapshot we alerted on and the current match row. */
export function diffMatch(prev: Snap | undefined, cur: Snap & { kickoff: Date }, now = new Date()): LiveEvent[] {
  const out: LiveEvent[] = [];
  const sinceKickoff = now.getTime() - new Date(cur.kickoff).getTime();
  if (cur.status === 'live' && prev?.status !== 'live' && sinceKickoff < 25 * 60000) out.push({ type: 'kickoff' });
  // Goals only count when we already have a baseline, so the first sight of a live game never fires a burst.
  if (prev && cur.status !== 'scheduled') {
    if (cur.homeScore > prev.homeScore) out.push({ type: 'goal', side: 'home' });
    if (cur.awayScore > prev.awayScore) out.push({ type: 'goal', side: 'away' });
  }
  if (cur.status === 'finished' && prev && prev.status !== 'finished' && sinceKickoff < 5 * 3600000) out.push({ type: 'fulltime' });
  return out;
}

export interface MatchContext { id: string; home: string; away: string; league?: string; homeScore: number; awayScore: number; homeId: any; awayId: any; externalId?: string }
export type EventListener = (event: LiveEvent, m: MatchContext, extra: { scorer?: string }) => Promise<void>;
const listeners: EventListener[] = [];
/** Other channels (e.g. the public Telegram channel) hook in here to announce the same events. */
export function onLiveEvent(fn: EventListener) { listeners.push(fn); }

export function alertText(e: LiveEvent, m: MatchContext, scorer?: string) {
  const score = `${m.home} ${m.homeScore}-${m.awayScore} ${m.away}`;
  if (e.type === 'kickoff') return { title: `Kick-off: ${m.home} vs ${m.away}`, message: `${m.league ? m.league + ' · ' : ''}The match you follow has started.` };
  if (e.type === 'goal') return { title: `⚽ GOAL! ${score}`, message: scorer ? `${scorer} scores for ${e.side === 'home' ? m.home : m.away}.` : `${e.side === 'home' ? m.home : m.away} scored.` };
  return { title: `Full time: ${score}`, message: m.homeScore === m.awayScore ? 'The match ended in a draw.' : `${m.homeScore > m.awayScore ? m.home : m.away} won.` };
}

async function lastScorer(externalId?: string): Promise<string | undefined> {
  const ext = parseExternal(String(externalId || '')); if (!ext) return;
  try {
    const t = await Promise.race([fetchTracker('football', ext.eventId, ext.slug), new Promise<null>((r) => setTimeout(() => r(null), 3500))]);
    const goals = (t?.events || []).filter((x) => ['goal', 'penalty', 'own-goal'].includes(x.type));
    const g = goals[goals.length - 1]; return g?.player ? `${g.player}${g.clock ? ` (${g.clock.replace(/'?$/, "'")})` : ''}` : undefined;
  } catch { return undefined; }
}

export async function runLiveAlerts() {
  const now = new Date();
  const rows: any[] = await Match.find({ status: { $in: ['live', 'finished'] }, kickoff: { $gte: new Date(now.getTime() - 5 * 3600000) } })
    .populate('homeTeamId', 'name').populate('awayTeamId', 'name').populate('leagueId', 'name').limit(300).lean();
  let events = 0, alerts = 0;
  for (const m of rows) {
    const cur = { homeScore: m.homeScore ?? 0, awayScore: m.awayScore ?? 0, status: m.status as string, kickoff: m.kickoff };
    const evs = diffMatch(m.alerted, cur, now);
    const changed = !m.alerted || m.alerted.homeScore !== cur.homeScore || m.alerted.awayScore !== cur.awayScore || m.alerted.status !== cur.status;
    if (changed) await Match.updateOne({ _id: m._id }, { $set: { alerted: { homeScore: cur.homeScore, awayScore: cur.awayScore, status: cur.status } } });
    if (!evs.length) continue;
    const ctx: MatchContext = { id: String(m._id), home: m.homeTeamId?.name || 'Home', away: m.awayTeamId?.name || 'Away', league: m.leagueId?.name, homeScore: cur.homeScore, awayScore: cur.awayScore, homeId: m.homeTeamId?._id, awayId: m.awayTeamId?._id, externalId: m.externalId };
    for (const e of evs) {
      const key = e.type === 'goal' ? `goal:${ctx.id}:${cur.homeScore}-${cur.awayScore}` : `${e.type}:${ctx.id}`;
      if (!(await claimAlert(key))) continue;
      events++;
      const scorer = e.type === 'goal' ? await lastScorer(m.externalId) : undefined;
      const users = await User.find({ status: 'active', breakUntil: { $not: { $gt: now } }, favoriteTeams: { $in: [ctx.homeId, ctx.awayId].filter(Boolean) } }).select('_id').limit(5000).lean();
      if (users.length) { const t = alertText(e, ctx, scorer); await dispatch(users.map((u) => u._id), { type: 'result', ...t, link: `/matches/${ctx.id}` }, 'goals'); alerts += users.length; }
      for (const l of listeners) await l(e, ctx, { scorer }).catch((err) => console.warn('live event listener failed', err?.message || err));
    }
  }
  return { checked: rows.length, events, alerts };
}

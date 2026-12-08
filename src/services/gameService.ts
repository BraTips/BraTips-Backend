import { GamePrediction, type GameOutcome } from '../models/GamePrediction';
import { Match } from '../models/Match';
import { dispatch } from './notificationService';

/**
 * Free score-prediction game. No money involved: members guess the final score before kick-off and earn points.
 *   exact score 5, right result with the same goal difference 3, right result only 2, otherwise 0.
 */
export const POINTS = { exact: 5, diff: 3, result: 2, miss: 0 } as const;

export function scoreGuess(g: { home: number; away: number }, a: { home: number; away: number }): { points: number; outcome: GameOutcome } {
  if (g.home === a.home && g.away === a.away) return { points: POINTS.exact, outcome: 'exact' };
  const sign = (h: number, aw: number) => Math.sign(h - aw);
  if (sign(g.home, g.away) !== sign(a.home, a.away)) return { points: POINTS.miss, outcome: 'miss' };
  if (g.home - g.away === a.home - a.away) return { points: POINTS.diff, outcome: 'diff' };
  return { points: POINTS.result, outcome: 'result' };
}

/** "Kofi Mensah" -> "Kofi M.", so the public board never shows full names. */
export function displayName(name: string) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Player';
  return parts.length === 1 ? parts[0].slice(0, 14) : `${parts[0].slice(0, 14)} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

export type Period = 'week' | 'month' | 'all';
export function periodStart(period: Period, now = new Date()): Date | null {
  if (period === 'all') return null;
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (period === 'month') return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - day); return d;
}

/** One guess per member per match, editable until kick-off. */
export async function submitGuess(userId: string, matchId: string, home: number, away: number) {
  const m: any = await Match.findById(matchId).select('status kickoff').lean();
  if (!m) throw Object.assign(new Error('Match not found.'), { statusCode: 404 });
  if (m.status !== 'scheduled' || new Date(m.kickoff).getTime() <= Date.now()) throw Object.assign(new Error('Predictions for this match are closed.'), { statusCode: 400 });
  return GamePrediction.findOneAndUpdate({ userId, matchId }, { $set: { home, away }, $setOnInsert: { userId, matchId } }, { upsert: true, new: true });
}

export async function leaderboard(period: Period, limit = 50) {
  const start = periodStart(period);
  const rows = await GamePrediction.aggregate([
    { $match: { scoredAt: { $exists: true, ...(start ? { $gte: start } : {}) } } },
    { $group: { _id: '$userId', points: { $sum: '$points' }, played: { $sum: 1 }, exact: { $sum: { $cond: [{ $eq: ['$outcome', 'exact'] }, 1, 0] } }, right: { $sum: { $cond: [{ $ne: ['$outcome', 'miss'] }, 1, 0] } } } },
    { $sort: { points: -1, exact: -1, played: 1 } }, { $limit: limit },
    { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'u' } },
    { $project: { points: 1, played: 1, exact: 1, right: 1, name: { $arrayElemAt: ['$u.name', 0] } } }
  ]);
  return rows.map((r: any, i: number) => ({ rank: i + 1, userId: String(r._id), name: displayName(r.name), points: r.points, played: r.played, exact: r.exact, accuracy: r.played ? Math.round((r.right / r.played) * 100) : 0 }));
}

export async function myStats(userId: string) {
  const out: any = {};
  for (const period of ['week', 'month', 'all'] as Period[]) {
    const start = periodStart(period);
    const [s] = await GamePrediction.aggregate([
      { $match: { userId: new (await import('mongoose')).Types.ObjectId(userId), scoredAt: { $exists: true, ...(start ? { $gte: start } : {}) } } },
      { $group: { _id: null, points: { $sum: '$points' }, played: { $sum: 1 }, exact: { $sum: { $cond: [{ $eq: ['$outcome', 'exact'] }, 1, 0] } } } }
    ]);
    out[period] = { points: s?.points || 0, played: s?.played || 0, exact: s?.exact || 0 };
  }
  const board = await leaderboard('week', 1000);
  out.weekRank = board.find((r) => r.userId === userId)?.rank || null;
  return out;
}

export async function crowd(matchId: string) {
  const rows = await GamePrediction.aggregate([
    { $match: { matchId: new (await import('mongoose')).Types.ObjectId(matchId) } },
    { $group: { _id: { $cond: [{ $gt: ['$home', '$away'] }, 'home', { $cond: [{ $lt: ['$home', '$away'] }, 'away', 'draw'] }] }, n: { $sum: 1 } } }
  ]);
  const c = { home: 0, draw: 0, away: 0 } as Record<string, number>; for (const r of rows) c[r._id] = r.n;
  const total = c.home + c.draw + c.away; const pct = (n: number) => (total ? Math.round((n / total) * 100) : 0);
  return { total, home: pct(c.home), draw: pct(c.draw), away: pct(c.away) };
}

/** Scores every open guess whose match has finished, once. */
export async function settleGame() {
  const open = await GamePrediction.distinct('matchId', { scoredAt: { $exists: false } });
  if (!open.length) return { scored: 0 };
  const matches: any[] = await Match.find({ _id: { $in: open }, status: 'finished' }).populate('homeTeamId', 'name').populate('awayTeamId', 'name').lean();
  let scored = 0;
  for (const m of matches) {
    const guesses = await GamePrediction.find({ matchId: m._id, scoredAt: { $exists: false } });
    const actual = { home: m.homeScore ?? 0, away: m.awayScore ?? 0 };
    for (const g of guesses) {
      const r = scoreGuess(g, actual);
      const res = await GamePrediction.updateOne({ _id: g._id, scoredAt: { $exists: false } }, { $set: { points: r.points, outcome: r.outcome, scoredAt: new Date() } });
      if (!res.modifiedCount) continue;
      scored++;
      const label = `${m.homeTeamId?.name} ${actual.home}-${actual.away} ${m.awayTeamId?.name}`;
      await dispatch([g.userId], { type: 'result', title: r.points ? `Game: +${r.points} points` : 'Game: no points this time', message: `${label}. You predicted ${g.home}-${g.away}.`, link: '/game' }, 'results').catch(() => {});
    }
  }
  return { scored };
}

import { Router } from 'express';
import { Match } from '../models/Match';
import { League } from '../models/League';
import { Team } from '../models/Team';
import { Prediction } from '../models/Prediction';
import { OddsSnapshot } from '../models/OddsSnapshot';
import { optionalAuth, type AuthRequest } from '../middleware/auth';
import { hasPremium } from '../services/entitlementService';

/**
 * One call for the Matches page: a day's fixtures with 1X2 odds and the best published pick for each,
 * status counts, competitions with counts, and pagination. Reads only the database (the scheduler keeps
 * it synced), so it is fast and safe to poll.
 */
export const matchesBoardRouter = Router();

const STATUS = ['all', 'live', 'scheduled', 'finished'] as const;
type Status = typeof STATUS[number];

export function dayRange(date?: string) {
  const base = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00.000Z`) : new Date();
  const start = new Date(base); start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start); end.setUTCDate(end.getUTCDate() + 1);
  return { start, end };
}

/** Picks home/draw/away prices from stored odds rows (latest per label, Fulltime Result market). */
export function oneXTwo(rows: any[]) {
  const pick = (labels: string[]) => rows.find((o) => labels.includes(String(o.label).toLowerCase()) && (!o.marketName || /full ?time result|match winner|1x2|result/i.test(o.marketName)));
  const h = pick(['1', 'home']), d = pick(['x', 'draw']), a = pick(['2', 'away']);
  return h || d || a ? { home: h ? Number(h.value) : null, draw: d ? Number(d.value) : null, away: a ? Number(a.value) : null, prev: { home: h?.previousValue ?? null, draw: d?.previousValue ?? null, away: a?.previousValue ?? null } } : null;
}

/** Best pick per match: free before premium, then highest model score. */
export function bestPick(preds: any[]) {
  return [...preds].sort((x, y) => Number(Boolean(x.isPremium)) - Number(Boolean(y.isPremium)) || Number(y.modelScore || 0) - Number(x.modelScore || 0))[0] || null;
}

matchesBoardRouter.get('/matches/board', optionalAuth, async (req: AuthRequest, res, next) => {
  try {
    const { start, end } = dayRange(typeof req.query.date === 'string' ? req.query.date : undefined);
    const status: Status = STATUS.includes(req.query.status as Status) ? (req.query.status as Status) : 'all';
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 40, 1), 100);
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 60) : '';

    const dayFilter: any = { kickoff: { $gte: start, $lt: end }, status: { $ne: 'cancelled' } };
    if (q) {
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const [teamIds, leagueIds] = await Promise.all([Team.find({ name: re }).distinct('_id'), League.find({ name: re }).distinct('_id')]);
      dayFilter.$or = [{ homeTeamId: { $in: teamIds } }, { awayTeamId: { $in: teamIds } }, { leagueId: { $in: leagueIds } }];
    }
    const filter: any = { ...dayFilter };
    if (status !== 'all') filter.status = status;
    if (typeof req.query.league === 'string' && /^[a-f\d]{24}$/i.test(req.query.league)) filter.leagueId = req.query.league;

    const [counts, leagueFacets, total, rows] = await Promise.all([
      Match.aggregate([{ $match: dayFilter }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
      Match.aggregate([{ $match: { ...dayFilter, ...(status !== 'all' ? { status } : {}) } }, { $group: { _id: '$leagueId', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 60 },
        { $lookup: { from: 'leagues', localField: '_id', foreignField: '_id', as: 'l' } }, { $project: { n: 1, name: { $arrayElemAt: ['$l.name', 0] }, country: { $arrayElemAt: ['$l.country', 0] }, logo: { $arrayElemAt: ['$l.logo', 0] } } }]),
      Match.countDocuments(filter),
      // Live first, then by kickoff; group-by-league happens in the browser on the current page.
      Match.find(filter).sort({ leagueId: 1, kickoff: 1 }).skip((page - 1) * limit).limit(limit)
        .populate('leagueId', 'name country logo').populate('homeTeamId', 'name shortName logo').populate('awayTeamId', 'name shortName logo').lean()
    ]);

    const ids = rows.map((m: any) => m._id);
    const [preds, odds, premium] = await Promise.all([
      Prediction.find({ matchId: { $in: ids }, systemGenerated: true, horizon: 'daily', status: { $in: ['published', 'won', 'lost', 'void'] } })
        .select('matchId prediction odds isPremium confidence status modelScore aiControlled').lean(),
      OddsSnapshot.find({ matchId: { $in: ids }, mode: 'pre-match' }).sort({ recordedAt: -1 }).limit(ids.length * 20 + 50).select('matchId marketName label value previousValue').lean(),
      hasPremium(req.user?.id)
    ]);
    const predsBy = new Map<string, any[]>(), oddsBy = new Map<string, any[]>(), seenOdd = new Set<string>();
    for (const p of preds) (predsBy.get(String(p.matchId)) || predsBy.set(String(p.matchId), []).get(String(p.matchId))!).push(p);
    for (const o of odds) { const k = `${o.matchId}|${o.marketName}|${o.label}`; if (seenOdd.has(k)) continue; seenOdd.add(k); (oddsBy.get(String(o.matchId)) || oddsBy.set(String(o.matchId), []).get(String(o.matchId))!).push(o); }

    const data = rows.map((m: any) => {
      const list = predsBy.get(String(m._id)) || [];
      const top = bestPick(list);
      const pickOut = top ? (top.isPremium && !premium
        ? { _id: top._id, isPremium: true, locked: true, status: top.status, aiControlled: top.aiControlled }
        : { _id: top._id, prediction: top.prediction, odds: top.odds, confidence: top.confidence, isPremium: Boolean(top.isPremium), locked: false, status: top.status, aiControlled: top.aiControlled }) : null;
      return { ...m, odds: oneXTwo(oddsBy.get(String(m._id)) || []), pick: pickOut, pickCount: new Set(list.map((p) => p.prediction)).size };
    });
    // Within the page, live games float to the top of each competition.
    const rank: Record<string, number> = { live: 0, scheduled: 1, postponed: 2, finished: 3 };
    data.sort((a: any, b: any) => String(a.leagueId?.name).localeCompare(String(b.leagueId?.name)) || (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || new Date(a.kickoff).getTime() - new Date(b.kickoff).getTime());

    const c = Object.fromEntries(counts.map((x: any) => [x._id, x.n]));
    res.json({
      data, premium,
      date: start.toISOString().slice(0, 10),
      counts: { all: counts.reduce((n: number, x: any) => n + x.n, 0), live: c.live || 0, scheduled: c.scheduled || 0, finished: c.finished || 0 },
      leagues: leagueFacets.filter((l: any) => l.name),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) }
    });
  } catch (e) { next(e); }
});

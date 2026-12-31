import { Router } from 'express';
import { Prediction } from '../models/Prediction';
import { marketCategory } from '../utils/markets';

/**
 * Public track record of the BraTipsters model: every settled system pick, grouped by month, market,
 * competition and sport. Profit is in units (1 unit staked per pick). Picks lock at kick-off, so this
 * record cannot be edited after results are known.
 */
export const resultsRouter = Router();

export { marketCategory };

export const unitProfit = (p: any) => (Number.isFinite(Number(p.profit)) ? Number(p.profit) : p.status === 'won' ? Number(p.odds || 0) - 1 : p.status === 'lost' ? -1 : 0);

export function summarise(rows: any[]) {
  const won = rows.filter((p) => p.status === 'won').length, lost = rows.filter((p) => p.status === 'lost').length, voids = rows.filter((p) => p.status === 'void').length;
  const profit = rows.reduce((s, p) => s + unitProfit(p), 0);
  // Return and average odds only make sense for picks that had a real bookmaker price.
  const priced = rows.filter((p) => !p.unpriced), odds = priced.filter((p) => p.odds > 1);
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return { picks: rows.length, priced: priced.length, won, lost, void: voids, winRate: won + lost ? r2((won / (won + lost)) * 100) : null, profit: r2(profit), roi: priced.length ? r2((profit / priced.length) * 100) : null, avgOdds: odds.length ? r2(odds.reduce((s, p) => s + Number(p.odds), 0) / odds.length) : null };
}

function groupBy(rows: any[], key: (p: any) => string) {
  const map = new Map<string, any[]>();
  for (const p of rows) { const k = key(p); if (!map.has(k)) map.set(k, []); map.get(k)!.push(p); }
  return [...map.entries()].map(([name, list]) => ({ name, ...summarise(list) }));
}

resultsRouter.get('/results/summary', async (req, res, next) => {
  try {
    const months = Math.min(Math.max(Number(req.query.months) || 6, 1), 24);
    const since = new Date(); since.setUTCMonth(since.getUTCMonth() - months); since.setUTCDate(1); since.setUTCHours(0, 0, 0, 0);
    const filter: any = { systemGenerated: true, status: { $in: ['won', 'lost', 'void'] }, $or: [{ resultAt: { $gte: since } }, { resultAt: { $exists: false }, updatedAt: { $gte: since } }] };
    if (typeof req.query.sport === 'string' && ['football', 'nba', 'nfl', 'mlb', 'nhl', 'tennis', 'mma'].includes(req.query.sport)) {
      filter.$and = [req.query.sport === 'football' ? { $or: [{ sport: 'football' }, { sport: { $exists: false } }] } : { sport: req.query.sport }];
    }
    const rows = await Prediction.find(filter).select('prediction odds status profit unpriced league sport resultAt updatedAt publishedAt createdAt fixture isPremium matchId')
      .populate('matchId', 'kickoff homeScore awayScore').sort({ resultAt: -1 }).limit(20000).lean();
    const month = (p: any) => new Date(p.resultAt || p.updatedAt).toISOString().slice(0, 7);
    res.json({
      data: {
        since: since.toISOString(), months,
        overall: summarise(rows),
        byMonth: groupBy(rows, month).sort((a, b) => b.name.localeCompare(a.name)),
        byMarket: groupBy(rows, (p) => marketCategory(p.prediction)).sort((a, b) => b.picks - a.picks),
        byLeague: groupBy(rows, (p) => p.league || 'Other').filter((l) => l.picks >= 5).sort((a, b) => b.picks - a.picks).slice(0, 15),
        bySport: groupBy(rows, (p) => p.sport || 'football').sort((a, b) => b.picks - a.picks),
        // Proof of timing for the most recent settled picks: published before kick-off, then locked.
        latest: rows.slice(0, 12).map((p: any) => ({ _id: p._id, fixture: p.fixture, league: p.league, prediction: p.prediction, odds: p.odds, status: p.status, publishedAt: p.publishedAt || p.createdAt, kickoff: p.matchId?.kickoff, score: p.matchId ? `${p.matchId.homeScore ?? '-'}-${p.matchId.awayScore ?? '-'}` : undefined }))
      }
    });
  } catch (e) { next(e); }
});

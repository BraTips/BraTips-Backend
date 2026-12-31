import { Match } from '../models/Match';
import { SportGame } from '../models/SportGame';
import { Prediction } from '../models/Prediction';
import { LearnedModel, LearningTrial } from '../models/Learning';
import { env } from '../config/env';
import { correct } from './pastResultsAudit';
import { applyWeights, backtest, judge, train, type Row, type Scored } from './learningMath';

const DAY = 86400000;
export const LEARNING_SPORTS = ['football', 'nba', 'nfl', 'mlb', 'nhl', 'tennis', 'mma'];
/** Before the odds fix (plus 3 days for saved prices) a missing price was stored as 1.91, so that value is not evidence of a real price. */
const ODDS_FIXED = Date.parse('2027-01-04T00:00:00Z');

const sportFilter = (sport: string) => (sport === 'football' ? { $or: [{ sport: 'football' }, { sport: { $exists: false } }] } : { sport });
const published = (p: any) => new Date(p.publishedAt || p.createdAt).getTime();
const eventOf = (p: any) => String(p.gameId || p.matchId || '');

export function marketProbability(p: any): number | undefined {
  const odds = Number(p.odds);
  if ((p.oddsSource && p.oddsSource !== 'bookmaker') || !(odds > 1)) return undefined;
  if (published(p) < ODDS_FIXED && Math.abs(odds - 1.91) < 0.0015) return undefined;
  return 1 / odds;
}

/** Settled picks fit to learn from: results corrected, voids and doubtful results dropped, daily and weekly copies counted once. */
export function trainingRows(preds: any[], matches: Map<string, any>): Row[] {
  const rows = new Map<string, Row>();
  for (const p of [...preds].sort((a, b) => published(a) - published(b))) {
    const probability = Number(p.modelScore) / 100, eventId = eventOf(p), key = `${eventId}|${p.prediction}`;
    if (!eventId || rows.has(key) || !(probability > 0 && probability < 1) || !p.resultAt) continue;
    const c = correct(p, p.matchId ? matches.get(String(p.matchId)) : undefined);
    if (c.differs || c.after.status === 'void') continue;
    rows.set(key, { p: probability, market: marketProbability(p), won: c.after.status === 'won', eventId, publishedAt: published(p), resultAt: new Date(p.resultAt).getTime() });
  }
  return [...rows.values()];
}

async function matchMap(ids: any[]) {
  const unique = [...new Set(ids.filter(Boolean).map(String))], out = new Map<string, any>();
  for (let i = 0; i < unique.length; i += 2000) for (const m of await Match.find({ _id: { $in: unique.slice(i, i + 2000) } }).select('status homeScore awayScore kickoff').lean()) out.set(String(m._id), m);
  return out;
}

export async function trainSport(sport: string, now = new Date()) {
  const preds: any[] = await Prediction.find({ systemGenerated: true, seeded: { $ne: true }, status: { $in: ['won', 'lost'] }, resultAt: { $gte: new Date(now.getTime() - 730 * DAY) }, ...sportFilter(sport) })
    .select('prediction odds oddsSource status profit modelScore matchId gameId publishedAt createdAt resultAt').sort({ resultAt: -1 }).limit(30000).lean();
  const rows = trainingRows(preds, await matchMap(preds.map((p) => p.matchId))), weights = train(rows);
  if (!weights) return { sport, picks: rows.length, trained: false };
  const version = `${sport}-${now.toISOString().slice(0, 10)}`;
  await LearnedModel.updateOne({ version }, { $setOnInsert: { sport, version, weights, trainedOn: rows.length, trainedAt: now, backtest: backtest(rows) } }, { upsert: true });
  return { sport, picks: rows.length, trained: true, version };
}

const latestModel = (sport: string): Promise<any> => LearnedModel.findOne({ sport }).sort({ trainedAt: -1 }).lean() as any;

/** Saves the learned probability next to each new pick, only while the match has not started. */
export async function recordTrials(now = new Date()) {
  let recorded = 0;
  for (const sport of LEARNING_SPORTS) {
    const m = await latestModel(sport);
    if (!m) continue;
    const preds: any[] = await Prediction.find({ systemGenerated: true, seeded: { $ne: true }, status: 'published', publishedAt: { $gte: new Date(now.getTime() - 8 * DAY) }, ...sportFilter(sport) })
      .select('prediction odds oddsSource modelScore matchId gameId publishedAt createdAt').lean();
    if (!preds.length) continue;
    const seen = new Set((await LearningTrial.find({ predictionId: { $in: preds.map((p) => p._id) } }).select('predictionId').lean()).map((t: any) => String(t.predictionId)));
    const fresh = preds.filter((p) => !seen.has(String(p._id)));
    const matches = await matchMap(fresh.map((p) => p.matchId)), games = new Map<string, any>();
    for (const g of await SportGame.find({ _id: { $in: fresh.map((p) => p.gameId).filter(Boolean) } }).select('kickoff').lean()) games.set(String(g._id), g);
    for (const p of fresh) {
      const kickoff = (p.gameId ? games.get(String(p.gameId)) : matches.get(String(p.matchId)))?.kickoff, current = Number(p.modelScore) / 100;
      if (!kickoff || new Date(kickoff) <= now || !(current > 0 && current < 1)) continue;
      const market = marketProbability(p);
      const r = await LearningTrial.updateOne({ predictionId: p._id }, { $setOnInsert: { predictionId: p._id, eventId: eventOf(p), sport, version: m.version, kickoff, current, learned: applyWeights(m.weights, current, market), market } }, { upsert: true });
      recorded += r.upsertedCount || 0;
    }
  }
  return recorded;
}

let running = false;
/** Sports with too few results are tried again once a day, not on every tick. */
const lastTry = new Map<string, number>();
export async function runLearningTick(now = new Date(), force = false) {
  if (env.LEARNING_TRIAL === 'off' || running) return { trained: [] as any[], recorded: 0 };
  running = true;
  try {
    const trained: any[] = [];
    for (const sport of LEARNING_SPORTS) {
      const m = await latestModel(sport);
      if (!force && m && now.getTime() - new Date(m.trainedAt).getTime() < 7 * DAY) continue;
      if (!force && now.getTime() - (lastTry.get(sport) || 0) < DAY) continue;
      lastTry.set(sport, now.getTime());
      trained.push(await trainSport(sport, now));
    }
    return { trained, recorded: await recordTrials(now) };
  } finally { running = false; }
}

/** Everything the admin page shows. The trial is scored only on matches that finished after the prediction was saved. */
export async function learningReport() {
  const sports = [];
  for (const sport of LEARNING_SPORTS) {
    const [m, trials] = await Promise.all([latestModel(sport), LearningTrial.find({ sport }).sort({ kickoff: -1 }).limit(20000).lean() as Promise<any[]>]);
    const results = new Map<string, any>();
    for (let i = 0; i < trials.length; i += 2000) for (const p of await Prediction.find({ _id: { $in: trials.slice(i, i + 2000).map((t) => t.predictionId) }, status: { $in: ['won', 'lost'] } }).select('status prediction').lean()) results.set(String(p._id), p);
    const rows = new Map<string, Scored>();
    for (const t of trials) {
      const p = results.get(String(t.predictionId)); if (!p) continue;
      rows.set(`${t.eventId}|${p.prediction}`, { current: t.current, learned: t.learned, market: t.market, won: p.status === 'won', eventId: t.eventId });
    }
    sports.push({ sport, model: m ? { version: m.version, trainedOn: m.trainedOn, trainedAt: m.trainedAt, backtest: m.backtest } : null, waiting: trials.length - results.size, trial: judge([...rows.values()]) });
  }
  return { enabled: env.LEARNING_TRIAL !== 'off', sports };
}

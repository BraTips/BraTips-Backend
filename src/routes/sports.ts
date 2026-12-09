import { Router } from 'express';
import { z } from 'zod';
import { optionalAuth, requireAuth, requireRole, type AuthRequest } from '../middleware/auth';
import { SportGame } from '../models/SportGame';
import { Prediction } from '../models/Prediction';
import { hasPremium } from '../services/entitlementService';
import { TipsterProfile } from '../models/TipsterProfile';
import { AiDecision } from '../models/AiDecision';
import { enabledSports, engineHealth, generateSportPredictions, settleSport, SPORTS } from '../services/multiSportService';
import { PERSONAS, runAiTipsters, ensureAiTipsters } from '../services/aiTipsterService';
import { fetchTracker, fallbackTracker, kindForSport, parseExternal } from '../services/liveTrackerService';

const sportParam = z.enum(['nba', 'nfl', 'mlb', 'nhl', 'tennis', 'mma']);
const LOCKED = { prediction: null, odds: null, confidence: null, analysis: null, modelScore: null, expectedValue: null, aiProbability: null, keyFactors: null, selectionMeta: null, locked: true, lockReason: 'Premium subscription required' };

export const sportsPublicRouter = Router();

sportsPublicRouter.get('/sports', (_req, res) => res.json({ data: enabledSports().map((s) => ({ key: s, label: s.toUpperCase() })) }));

/** Honest track record per sport: wins, losses and whether higher model confidence really wins more often. */
sportsPublicRouter.get('/sports/record', async (_req, res, next) => {
  try {
    const rows: any[] = await Prediction.find({ sport: { $in: SPORTS }, systemGenerated: true, status: { $in: ['won', 'lost'] } }).select('sport status modelScore resultAt publishedAt').lean();
    const cutoff = Date.now() - 30 * 86400000;
    const out = SPORTS.map((sport) => {
      const r = rows.filter((x) => x.sport === sport);
      const tally = (list: any[]) => { const won = list.filter((x) => x.status === 'won').length; return { picks: list.length, won, lost: list.length - won, winRate: list.length ? Math.round((won / list.length) * 1000) / 10 : null }; };
      const recent = r.filter((x) => new Date(x.resultAt || x.publishedAt).getTime() >= cutoff);
      const buckets = [[0, 55], [55, 60], [60, 65], [65, 101]].map(([lo, hi]) => ({ range: hi > 100 ? `${lo}%+` : `${lo || 50}-${hi}%`, ...tally(r.filter((x) => x.modelScore >= lo && x.modelScore < hi)) })).filter((b) => b.picks > 0);
      return { sport, all: tally(r), last30: tally(recent), byConfidence: buckets };
    });
    res.json({ data: out, note: 'System-generated picks only. Small samples swing a lot; read win rates alongside the pick count.' });
  } catch (e) { next(e); }
});

/** Games for a sport with their published system picks (Premium picks locked for non-subscribers). */
sportsPublicRouter.get('/sports/:sport/games', optionalAuth, async (req: AuthRequest, res, next) => {
  try {
    const sport = sportParam.parse(req.params.sport);
    const horizon = req.query.horizon === 'weekly' ? 'weekly' : 'daily';
    const from = new Date(); from.setUTCHours(0, 0, 0, 0); from.setUTCDate(from.getUTCDate() - 1);
    const to = new Date(from); to.setUTCDate(to.getUTCDate() + (horizon === 'weekly' ? 8 : 2));
    const games: any[] = await SportGame.find({ sport, kickoff: { $gte: from, $lt: to } }).sort({ kickoff: 1 }).limit(300).select('-odds').lean();
    const preds: any[] = await Prediction.find({ gameId: { $in: games.map((g) => g._id) }, systemGenerated: true, horizon, status: { $in: ['published', 'won', 'lost', 'void'] } }).sort({ isPremium: 1, modelScore: -1 }).lean();
    const premium = await hasPremium(req.user?.id);
    const byGame = new Map<string, any[]>();
    for (const p of preds) { const row = p.isPremium && !premium ? { ...p, ...LOCKED } : { ...p, locked: false }; (byGame.get(String(p.gameId)) || byGame.set(String(p.gameId), []).get(String(p.gameId))!).push(row); }
    res.json({ data: games.map((g) => ({ ...g, predictions: byGame.get(String(g._id)) || [] })), premium, sport, horizon });
  } catch (e) { next(e); }
});

/** Live and just-finished games across NBA / NFL / MLB / NHL for the "live now" strip on the Matches page. */
sportsPublicRouter.get('/sports/live/now', async (_req, res, next) => {
  try {
    const since = new Date(Date.now() - 3 * 3600_000), until = new Date(Date.now() + 1 * 3600_000);
    const games = await SportGame.find({ $or: [{ status: 'live' }, { status: 'finished', kickoff: { $gte: since, $lt: until } }] })
      .sort({ kickoff: -1 }).limit(60).select('-odds -projection').lean();
    res.json({ data: games });
  } catch (e) { next(e); }
});

/** One game with its published picks (Premium picks locked for non-subscribers). */
sportsPublicRouter.get('/sports/:sport/games/:id', optionalAuth, async (req: AuthRequest, res, next) => {
  try {
    const sport = sportParam.parse(req.params.sport); const id = String(req.params.id);
    if (!/^[a-f\d]{24}$/i.test(id)) return res.status(404).json({ message: 'Game not found' });
    const game: any = await SportGame.findOne({ _id: id, sport }).select('-odds').lean();
    if (!game) return res.status(404).json({ message: 'Game not found' });
    const preds: any[] = await Prediction.find({ gameId: game._id, systemGenerated: true, status: { $in: ['published', 'won', 'lost', 'void'] } }).sort({ isPremium: 1, modelScore: -1 }).lean();
    const premium = await hasPremium(req.user?.id);
    res.json({ data: { ...game, predictions: preds.map((p) => (p.isPremium && !premium ? { ...p, ...LOCKED } : { ...p, locked: false })) }, premium });
  } catch (e) { next(e); }
});

/** Live tracker payload (score by period, play-by-play, team stats, sport situation). Falls back to the stored score. */
sportsPublicRouter.get('/sports/:sport/games/:id/tracker', async (req, res, next) => {
  try {
    const sport = sportParam.parse(req.params.sport);
    const kind = kindForSport(sport) || 'duel'; const id = String(req.params.id);
    if (!/^[a-f\d]{24}$/i.test(id)) return res.status(404).json({ message: 'Game not found' });
    const game: any = await SportGame.findOne({ _id: id, sport }).select('externalId status home away homeScore awayScore').lean();
    if (!game) return res.status(404).json({ message: 'Game not found' });
    const ext = parseExternal(game.externalId);
    let data = null;
    if (ext && kind !== 'duel') { try { data = await fetchTracker(kind, ext.eventId); } catch (e: any) { console.warn(`tracker ${sport} ${ext.eventId}: ${e?.message || e}`); } }
    res.set('Cache-Control', 'public, max-age=5');
    res.json({ data: data || fallbackTracker(kind, { status: game.status, home: { ...game.home, score: game.homeScore ?? 0 }, away: { ...game.away, score: game.awayScore ?? 0 } }) });
  } catch (e) { next(e); }
});

export const sportsAdminRouter = Router();
sportsAdminRouter.use(requireAuth, requireRole('admin'));

sportsAdminRouter.get('/status', async (_req, res, next) => {
  try {
    const since = new Date(Date.now() - 7 * 86400000);
    const [health, counts, settled] = await Promise.all([
      engineHealth(),
      Prediction.aggregate([{ $match: { source: 'sports-engine', createdAt: { $gte: since } } }, { $group: { _id: '$sport', picks: { $sum: 1 }, ai: { $sum: { $cond: ['$aiControlled', 1, 0] } } } }]),
      Prediction.aggregate([{ $match: { source: 'sports-engine', status: { $in: ['won', 'lost'] } } }, { $group: { _id: '$sport', total: { $sum: 1 }, won: { $sum: { $cond: [{ $eq: ['$status', 'won'] }, 1, 0] } }, profit: { $sum: { $ifNull: ['$profit', 0] } } } }])
    ]);
    res.json({ data: { engine: health, enabled: enabledSports(), last7d: counts, performance: settled.map((x: any) => ({ sport: x._id, total: x.total, won: x.won, winRate: x.total ? Math.round(x.won / x.total * 1000) / 10 : 0, profit: Math.round(x.profit * 100) / 100 })) } });
  } catch (e) { next(e); }
});

sportsAdminRouter.post('/:sport/run', async (req, res, next) => {
  try {
    const sport = sportParam.parse(req.params.sport);
    const horizon = req.body?.horizon === 'weekly' ? 'weekly' : 'daily';
    res.json({ data: await generateSportPredictions(sport, horizon) });
  } catch (e: any) { if (/engine/i.test(String(e?.message))) return res.status(502).json({ message: e.message }); next(e); }
});

sportsAdminRouter.post('/:sport/settle', async (req, res, next) => {
  try { res.json({ data: await settleSport(sportParam.parse(req.params.sport)) }); }
  catch (e: any) { if (/engine/i.test(String(e?.message))) return res.status(502).json({ message: e.message }); next(e); }
});

sportsAdminRouter.get('/ai-tipsters', async (_req, res, next) => {
  try {
    await ensureAiTipsters();
    const profiles: any[] = await TipsterProfile.find({ isAi: true }).select('userId username aiPersona totalTips wins losses profit roi currentStreak longestStreak active').lean();
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const today = await Prediction.aggregate([{ $match: { tipsterId: { $in: profiles.map((p) => p.userId) }, createdAt: { $gte: dayStart } } }, { $group: { _id: '$tipsterId', n: { $sum: 1 } } }]);
    const last = await AiDecision.find({ kind: 'tipster' }).sort({ createdAt: -1 }).limit(20).lean();
    res.json({ data: { tipsters: profiles.map((p) => ({ ...p, persona: PERSONAS.find((x) => x.key === p.aiPersona)?.name, sports: PERSONAS.find((x) => x.key === p.aiPersona)?.sports, postedToday: today.find((t: any) => String(t._id) === String(p.userId))?.n || 0 })), log: last } });
  } catch (e) { next(e); }
});

sportsAdminRouter.post('/ai-tipsters/run', async (_req, res, next) => { try { res.json({ data: await runAiTipsters() }); } catch (e) { next(e); } });

sportsAdminRouter.patch('/ai-tipsters/:persona', async (req, res, next) => {
  try {
    const active = z.object({ active: z.boolean() }).parse(req.body).active;
    const p = await TipsterProfile.findOneAndUpdate({ isAi: true, aiPersona: req.params.persona }, { $set: { active } }, { new: true });
    if (!p) return res.status(404).json({ message: 'AI tipster not found' });
    res.json({ data: p });
  } catch (e) { next(e); }
});

export { SPORTS };

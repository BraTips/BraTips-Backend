import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, type AuthRequest } from '../middleware/auth';
import { User } from '../models/User';
import { PushSubscription } from '../models/PushSubscription';
import { GamePrediction } from '../models/GamePrediction';
import { Match } from '../models/Match';
import { myStats, submitGuess } from '../services/gameService';
import { checkIn, getStreak } from '../services/streakService';
import { personalHome } from '../services/homeService';
import { postChat, react, reportMessage, toggleLike } from '../services/chatService';
import { pushEnabled, removeSubscription, saveSubscription, sendPush, validSubscription } from '../services/pushService';

/** Signed-in member features: alerts and push (this file also hosts the game, streak, home and chat routes below). */
export const meRouter = Router();
meRouter.use(requireAuth);

const prefs = z.object({ goals: z.boolean(), results: z.boolean(), picks: z.boolean(), tipsters: z.boolean() }).partial();

meRouter.get('/alerts', async (req: AuthRequest, res, next) => {
  try {
    const u: any = await User.findById(req.user!.id).select('alertPrefs favoriteTeams').lean();
    const devices = await PushSubscription.countDocuments({ userId: req.user!.id });
    const p = u?.alertPrefs || {};
    res.json({ data: { pushAvailable: pushEnabled(), devices, followedTeams: (u?.favoriteTeams || []).length, prefs: { goals: p.goals !== false, results: p.results !== false, picks: p.picks !== false, tipsters: p.tipsters !== false } } });
  } catch (e) { next(e); }
});
meRouter.put('/alerts', async (req: AuthRequest, res, next) => {
  try {
    const b = prefs.parse(req.body); const set: any = {};
    for (const [k, v] of Object.entries(b)) set[`alertPrefs.${k}`] = v;
    await User.updateOne({ _id: req.user!.id }, { $set: set });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
meRouter.post('/push/subscribe', async (req: AuthRequest, res, next) => {
  try {
    if (!pushEnabled()) return res.status(503).json({ message: 'Push alerts are not switched on yet.' });
    if (!validSubscription(req.body)) return res.status(400).json({ message: 'That browser subscription is not valid.' });
    const count = await PushSubscription.countDocuments({ userId: req.user!.id });
    if (count >= 10) await PushSubscription.findOneAndDelete({ userId: req.user!.id }, { sort: { createdAt: 1 } });
    await saveSubscription(req.user!.id, req.body, String(req.headers['user-agent'] || ''));
    res.status(201).json({ ok: true });
  } catch (e) { next(e); }
});
meRouter.post('/push/unsubscribe', async (req: AuthRequest, res, next) => {
  try { const endpoint = z.object({ endpoint: z.string().url() }).parse(req.body).endpoint; await removeSubscription(req.user!.id, endpoint); res.json({ ok: true }); } catch (e) { next(e); }
});
meRouter.post('/push/test', async (req: AuthRequest, res, next) => {
  try {
    const r = await sendPush([req.user!.id], { title: 'BraTipsters alerts are on', body: 'You will get goals and results for the teams you follow.', url: '/dashboard' }, 'system');
    res.json({ data: r });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------- free prediction game
meRouter.get('/game', async (req: AuthRequest, res, next) => {
  try {
    const now = new Date(), end = new Date(now.getTime() + 3 * 86400000);
    const matches: any[] = await Match.find({ status: 'scheduled', kickoff: { $gt: now, $lt: end } }).sort({ kickoff: 1 }).limit(60)
      .populate('homeTeamId', 'name shortName logo').populate('awayTeamId', 'name shortName logo').populate('leagueId', 'name logo').lean();
    const mine = await GamePrediction.find({ userId: req.user!.id, matchId: { $in: matches.map((m) => m._id) } }).lean();
    const by = new Map(mine.map((g) => [String(g.matchId), g]));
    const recent: any[] = await GamePrediction.find({ userId: req.user!.id, scoredAt: { $exists: true } }).sort({ scoredAt: -1 }).limit(10)
      .populate({ path: 'matchId', select: 'homeScore awayScore homeTeamId awayTeamId', populate: [{ path: 'homeTeamId', select: 'name' }, { path: 'awayTeamId', select: 'name' }] }).lean();
    res.json({ data: {
      matches: matches.map((m) => ({ ...m, guess: by.get(String(m._id)) ? { home: by.get(String(m._id))!.home, away: by.get(String(m._id))!.away } : null })),
      recent: recent.map((g: any) => ({ _id: g._id, points: g.points, outcome: g.outcome, home: g.home, away: g.away, homeName: g.matchId?.homeTeamId?.name, awayName: g.matchId?.awayTeamId?.name, homeScore: g.matchId?.homeScore, awayScore: g.matchId?.awayScore })),
      stats: await myStats(req.user!.id)
    } });
  } catch (e) { next(e); }
});
meRouter.put('/game/:matchId', async (req: AuthRequest, res, next) => {
  try {
    const matchId = String(req.params.matchId); if (!/^[a-f\d]{24}$/i.test(matchId)) return res.status(404).json({ message: 'Match not found.' });
    const b = z.object({ home: z.coerce.number().int().min(0).max(20), away: z.coerce.number().int().min(0).max(20) }).parse(req.body);
    const g = await submitGuess(req.user!.id, matchId, b.home, b.away);
    res.json({ data: { home: g.home, away: g.away } });
  } catch (e) { next(e); }
});
meRouter.get('/game/match/:matchId', async (req: AuthRequest, res, next) => {
  try { const id = String(req.params.matchId); if (!/^[a-f\d]{24}$/i.test(id)) return res.json({ data: null }); const g: any = await GamePrediction.findOne({ userId: req.user!.id, matchId: id }).lean(); res.json({ data: g ? { home: g.home, away: g.away, points: g.points ?? null, outcome: g.outcome ?? null } : null }); } catch (e) { next(e); }
});

// ---------------------------------------------------------------- streak, personalised home, match chat
meRouter.get('/streak', async (req: AuthRequest, res, next) => { try { res.json({ data: await getStreak(req.user!.id) }); } catch (e) { next(e); } });
meRouter.post('/streak/check-in', async (req: AuthRequest, res, next) => { try { res.json({ data: await checkIn(req.user!.id) }); } catch (e) { next(e); } });
meRouter.get('/home', async (req: AuthRequest, res, next) => { try { res.json({ data: await personalHome(req.user!.id) }); } catch (e) { next(e); } });

const oid = (v: unknown) => /^[a-f\d]{24}$/i.test(String(v));
meRouter.post('/chat/:matchId', async (req: AuthRequest, res, next) => {
  try { if (!oid(req.params.matchId)) return res.status(404).json({ message: 'Match not found.' }); res.status(201).json({ data: await postChat(req.user!.id, String(req.params.matchId), req.body?.text) }); } catch (e) { next(e); }
});
meRouter.post('/chat/:matchId/:msgId/like', async (req: AuthRequest, res, next) => { try { if (!oid(req.params.msgId)) return res.status(404).json({ message: 'Message not found.' }); res.json({ data: await toggleLike(req.user!.id, String(req.params.msgId)) }); } catch (e) { next(e); } });
meRouter.post('/chat/:matchId/:msgId/report', async (req: AuthRequest, res, next) => { try { if (!oid(req.params.msgId)) return res.status(404).json({ message: 'Message not found.' }); res.json({ data: await reportMessage(req.user!.id, String(req.params.msgId)) }); } catch (e) { next(e); } });
meRouter.post('/reactions/:matchId', async (req: AuthRequest, res, next) => { try { if (!oid(req.params.matchId)) return res.status(404).json({ message: 'Match not found.' }); res.json({ data: await react(req.user!.id, String(req.params.matchId), String(req.body?.emoji || '')) }); } catch (e) { next(e); } });

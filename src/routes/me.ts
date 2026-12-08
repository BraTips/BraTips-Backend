import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, type AuthRequest } from '../middleware/auth';
import { User } from '../models/User';
import { PushSubscription } from '../models/PushSubscription';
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

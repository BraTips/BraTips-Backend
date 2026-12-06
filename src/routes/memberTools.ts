import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, type AuthRequest } from '../middleware/auth';
import { User } from '../models/User';
import { Team } from '../models/Team';
import { League } from '../models/League';
import { UserSlip } from '../models/UserSlip';
import { createSlip, effectiveLimit, listSlips, staked } from '../services/betsService';

/** Member tools: My bets (singles and accumulators), safer-betting limits, and favourite teams and competitions. */
export const memberToolsRouter = Router();
memberToolsRouter.use(requireAuth);
const oid = z.string().regex(/^[a-f\d]{24}$/i);

memberToolsRouter.get('/bets', async (req: AuthRequest, res, next) => { try { res.json({ data: await listSlips(req.user!.id, Math.min(Number(req.query.limit) || 50, 200)) }); } catch (e) { next(e); } });
memberToolsRouter.post('/bets', async (req: AuthRequest, res, next) => {
  try {
    const b = z.object({ predictionIds: z.array(oid).min(1).max(20), stake: z.coerce.number().positive().max(100000) }).parse(req.body);
    res.status(201).json({ data: await createSlip(req.user!.id, b.predictionIds, b.stake) });
  } catch (e) { next(e); }
});
memberToolsRouter.delete('/bets/:id', async (req: AuthRequest, res, next) => {
  try { const r = await UserSlip.deleteOne({ _id: req.params.id, userId: req.user!.id, status: 'open' }); if (!r.deletedCount) return res.status(404).json({ message: 'Open bet not found' }); res.json({ ok: true }); } catch (e) { next(e); }
});

async function safety(userId: string) {
  const u: any = await User.findById(userId).select('monthlyStakeLimit pendingStakeLimit pendingLimitAt breakUntil').lean();
  const limit = effectiveLimit(u), used = await staked(userId);
  const pending = u?.pendingLimitAt && new Date(u.pendingLimitAt) > new Date() ? { limit: u.pendingStakeLimit || null, from: u.pendingLimitAt } : null;
  return { monthlyLimit: limit, usedThisMonth: used, remaining: limit ? Math.max(0, Math.round((limit - used) * 100) / 100) : null, pending, breakUntil: u?.breakUntil && new Date(u.breakUntil) > new Date() ? u.breakUntil : null };
}
memberToolsRouter.get('/safety', async (req: AuthRequest, res, next) => { try { res.json({ data: await safety(req.user!.id) }); } catch (e) { next(e); } });
/**
 * Lowering or setting a limit applies now; raising or removing one applies after 24 hours, so a limit
 * can't be lifted in the heat of the moment. A break can be started or extended but not shortened.
 */
memberToolsRouter.put('/safety', async (req: AuthRequest, res, next) => {
  try {
    const b = z.object({ monthlyLimit: z.coerce.number().min(0).max(1000000).nullable().optional(), breakDays: z.coerce.number().int().refine((d) => [1, 7, 30, 90].includes(d)).optional() }).parse(req.body);
    const u: any = await User.findById(req.user!.id).select('monthlyStakeLimit pendingStakeLimit pendingLimitAt breakUntil');
    if (b.monthlyLimit !== undefined) {
      const next = b.monthlyLimit || 0, current = effectiveLimit(u) || 0;
      if (current && (!next || next > current)) { u.pendingStakeLimit = next; u.pendingLimitAt = new Date(Date.now() + 86400000); }
      else { u.monthlyStakeLimit = next || undefined; u.pendingStakeLimit = undefined; u.pendingLimitAt = undefined; }
      if (u.pendingLimitAt && u.pendingLimitAt <= new Date()) { u.monthlyStakeLimit = u.pendingStakeLimit || undefined; }
    }
    if (b.breakDays) {
      const until = new Date(Date.now() + b.breakDays * 86400000);
      if (!u.breakUntil || u.breakUntil < until) u.breakUntil = until;
    }
    await u.save();
    res.json({ data: await safety(req.user!.id) });
  } catch (e) { next(e); }
});

memberToolsRouter.get('/favorites', async (req: AuthRequest, res, next) => {
  try {
    const u: any = await User.findById(req.user!.id).select('favoriteTeams favoriteLeagues').populate('favoriteTeams', 'name logo').populate('favoriteLeagues', 'name logo country').lean();
    res.json({ data: { teams: u?.favoriteTeams || [], leagues: u?.favoriteLeagues || [] } });
  } catch (e) { next(e); }
});
memberToolsRouter.post('/favorites', async (req: AuthRequest, res, next) => {
  try {
    const b = z.object({ type: z.enum(['team', 'league']), id: oid, on: z.boolean() }).parse(req.body);
    const exists = b.type === 'team' ? await Team.exists({ _id: b.id }) : await League.exists({ _id: b.id });
    if (!exists) return res.status(404).json({ message: 'Not found' });
    const field = b.type === 'team' ? 'favoriteTeams' : 'favoriteLeagues';
    const count = ((await User.findById(req.user!.id).select(field).lean()) as any)?.[field]?.length || 0;
    if (b.on && count >= 30) return res.status(400).json({ message: 'You can follow up to 30.' });
    await User.updateOne({ _id: req.user!.id }, b.on ? { $addToSet: { [field]: b.id } } : { $pull: { [field]: b.id } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

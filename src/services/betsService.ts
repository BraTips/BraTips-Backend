import { Types } from 'mongoose';
import { User } from '../models/User';
import { UserSlip } from '../models/UserSlip';
import { UserPick } from '../models/UserPick';
import { Prediction } from '../models/Prediction';
import { hasPremium } from './entitlementService';

const r2 = (n: number) => Math.round(n * 100) / 100;
const err = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const monthStart = () => { const d = new Date(); d.setUTCDate(1); d.setUTCHours(0, 0, 0, 0); return d; };

/** Settles a slip from its picks: any lost leg loses; void legs count at odds 1; all decided legs won → won. */
export function settleSlip(legs: { odds: number; status?: string }[], stake: number) {
  if (legs.some((l) => l.status === 'lost')) return { status: 'lost' as const, returned: 0, odds: r2(legs.reduce((m, l) => m * l.odds, 1)) };
  if (legs.some((l) => !['won', 'void'].includes(String(l.status)))) return { status: 'open' as const, returned: 0, odds: r2(legs.reduce((m, l) => m * l.odds, 1)) };
  if (legs.every((l) => l.status === 'void')) return { status: 'void' as const, returned: r2(stake), odds: 1 };
  const odds = legs.reduce((m, l) => m * (l.status === 'void' ? 1 : l.odds), 1);
  return { status: 'won' as const, returned: r2(stake * odds), odds: r2(odds) };
}

export async function staked(userId: string, since = monthStart()) {
  const [a, b] = await Promise.all([
    UserSlip.aggregate([{ $match: { userId: new Types.ObjectId(userId), createdAt: { $gte: since } } }, { $group: { _id: null, s: { $sum: '$stake' } } }]),
    UserPick.aggregate([{ $match: { userId: new Types.ObjectId(userId), createdAt: { $gte: since } } }, { $group: { _id: null, s: { $sum: '$stake' } } }])
  ]);
  return r2((a[0]?.s || 0) + (b[0]?.s || 0));
}

/** Effective limit: a raised limit only applies 24 hours after it was set. */
export function effectiveLimit(u: any) {
  if (u?.pendingStakeLimit != null && u?.pendingLimitAt && new Date(u.pendingLimitAt) <= new Date()) return u.pendingStakeLimit || null;
  return u?.monthlyStakeLimit || null;
}

export async function assertCanStake(userId: string, stake: number) {
  const u: any = await User.findById(userId).select('monthlyStakeLimit pendingStakeLimit pendingLimitAt breakUntil').lean();
  if (u?.breakUntil && new Date(u.breakUntil) > new Date()) throw err(`You're on a break until ${new Date(u.breakUntil).toUTCString().slice(0, 16)}.`, 403);
  const limit = effectiveLimit(u);
  if (limit) {
    const used = await staked(userId);
    if (used + stake > limit) throw err(`This would take you past your monthly limit of ${limit}. You have ${r2(Math.max(0, limit - used))} left this month.`);
  }
}

export async function createSlip(userId: string, predictionIds: string[], stake: number) {
  const ids = [...new Set(predictionIds)];
  if (!ids.length || ids.length > 20) throw err('Add between 1 and 20 picks.');
  await assertCanStake(userId, stake);
  const preds = await Prediction.find({ _id: { $in: ids }, status: 'published' }).select('prediction odds fixture isPremium matchId').lean();
  if (preds.length !== ids.length) throw err('Some picks are no longer open. Remove them and try again.');
  if (new Set(preds.map((p: any) => String(p.matchId))).size !== preds.length) throw err('An accumulator can only have one pick per match.');
  if (preds.some((p: any) => p.isPremium) && !(await hasPremium(userId))) throw err('Premium picks need a Premium plan.', 403);
  const legs = preds.map((p: any) => ({ predictionId: p._id, odds: Number(p.odds), prediction: p.prediction, fixture: p.fixture }));
  return UserSlip.create({ userId, legs, stake: r2(stake), combinedOdds: r2(legs.reduce((m, l) => m * l.odds, 1)) });
}

/** Lists slips, settling any whose picks have results since the last look. */
export async function listSlips(userId: string, limit = 50) {
  const slips = await UserSlip.find({ userId }).sort({ createdAt: -1 }).limit(limit);
  const open = slips.filter((s: any) => s.status === 'open');
  if (open.length) {
    const ids = open.flatMap((s: any) => s.legs.map((l: any) => l.predictionId));
    const status = new Map((await Prediction.find({ _id: { $in: ids } }).select('status').lean()).map((p: any) => [String(p._id), p.status]));
    for (const s of open as any[]) {
      const r = settleSlip(s.legs.map((l: any) => ({ odds: l.odds, status: status.get(String(l.predictionId)) })), s.stake);
      if (r.status !== 'open') { s.status = r.status; s.returned = r.returned; s.settledAt = new Date(); await s.save(); }
    }
  }
  const all = await UserSlip.find({ userId }).select('stake returned status').lean();
  const settled = all.filter((s: any) => s.status !== 'open');
  const totalStaked = settled.reduce((t: number, s: any) => t + s.stake, 0), totalReturned = settled.reduce((t: number, s: any) => t + (s.returned || 0), 0);
  return {
    slips,
    summary: { slips: all.length, open: all.length - settled.length, won: settled.filter((s: any) => s.status === 'won').length, lost: settled.filter((s: any) => s.status === 'lost').length, staked: r2(totalStaked), returned: r2(totalReturned), profit: r2(totalReturned - totalStaked), roi: totalStaked ? r2(((totalReturned - totalStaked) / totalStaked) * 100) : null }
  };
}

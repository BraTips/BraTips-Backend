import { User } from '../models/User';
import { grantPremiumDays } from './entitlementService';
import { notify } from './notificationService';

/**
 * Daily check-in streak: opening the Bet of the Day page counts as that day's check-in (UTC dates).
 * Every 7th day in a row earns 1 free Premium day, at most once per 6 days, and only for accounts older than a day.
 */
export const REWARD_EVERY = 7, REWARD_DAYS = 1, REWARD_COOLDOWN_DAYS = 6;
export const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
export function previousDay(day: string) { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); }

export function nextStreak(prev: { count?: number; best?: number; lastDay?: string } | undefined, today: string) {
  const p = { count: prev?.count || 0, best: prev?.best || 0, lastDay: prev?.lastDay };
  if (p.lastDay === today) return { count: p.count, best: p.best, lastDay: today, changed: false };
  const count = p.lastDay === previousDay(today) ? p.count + 1 : 1;
  return { count, best: Math.max(p.best, count), lastDay: today, changed: true };
}

export function rewardDue(count: number, lastRewardAt: Date | undefined, accountCreatedAt: Date | undefined, now = new Date()) {
  if (count <= 0 || count % REWARD_EVERY !== 0) return false;
  if (accountCreatedAt && now.getTime() - new Date(accountCreatedAt).getTime() < 86400000) return false;
  return !lastRewardAt || now.getTime() - new Date(lastRewardAt).getTime() >= REWARD_COOLDOWN_DAYS * 86400000;
}

export async function getStreak(userId: string) {
  const u: any = await User.findById(userId).select('streak').lean();
  const s = u?.streak || {}; const today = utcDay();
  const alive = s.lastDay === today || s.lastDay === previousDay(today);
  return { count: alive ? s.count || 0 : 0, best: s.best || 0, checkedInToday: s.lastDay === today, nextRewardIn: alive ? REWARD_EVERY - ((s.count || 0) % REWARD_EVERY) : REWARD_EVERY, rewardDays: REWARD_DAYS };
}

export async function checkIn(userId: string, now = new Date()) {
  const u: any = await User.findById(userId).select('streak createdAt').lean();
  if (!u) throw Object.assign(new Error('User not found'), { statusCode: 404 });
  const today = utcDay(now), n = nextStreak(u.streak, today);
  let reward = 0;
  if (n.changed) {
    // The lastDay guard makes a second tab or a retry a no-op.
    const res = await User.updateOne({ _id: userId, 'streak.lastDay': { $ne: today } }, { $set: { 'streak.count': n.count, 'streak.best': n.best, 'streak.lastDay': today } });
    if (!res.modifiedCount) return { ...(await getStreak(userId)), reward: 0 };
    if (rewardDue(n.count, u.streak?.lastRewardAt, u.createdAt, now)) {
      await grantPremiumDays(userId, REWARD_DAYS);
      await User.updateOne({ _id: userId }, { $set: { 'streak.lastRewardAt': now }, $inc: { 'streak.rewards': 1 } });
      reward = REWARD_DAYS;
      await notify(userId, { type: 'reward', title: `${n.count}-day streak! Free Premium day`, message: `You checked the Bet of the Day ${n.count} days in a row. We added ${REWARD_DAYS} Premium day to your account.`, link: '/bet-of-the-day' }).catch(() => {});
    }
  }
  return { ...(await getStreak(userId)), reward };
}

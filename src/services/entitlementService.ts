import { Subscription } from '../models/Subscription';
import { User } from '../models/User';

/** Premium access: an active/trialing Premium subscription, or granted days (referral rewards) not yet expired. */
export async function hasPremium(userId?: string | null) {
  if (!userId) return false;
  const [sub, user] = await Promise.all([
    Subscription.exists({ userId, plan: 'premium', status: { $in: ['active', 'trialing'] } }),
    User.findById(userId).select('premiumUntil').lean()
  ]);
  return Boolean(sub) || Boolean(user?.premiumUntil && new Date(user.premiumUntil) > new Date());
}

/** Adds days of Premium on top of any time already granted. */
export async function grantPremiumDays(userId: string, days: number) {
  const user = await User.findById(userId).select('premiumUntil');
  if (!user) return null;
  const base = user.premiumUntil && user.premiumUntil > new Date() ? user.premiumUntil : new Date();
  user.premiumUntil = new Date(base.getTime() + days * 86400000);
  await user.save();
  return user.premiumUntil;
}

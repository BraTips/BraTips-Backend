import crypto from 'node:crypto';
import { User } from '../models/User';
import { Referral } from '../models/Referral';
import { grantPremiumDays } from './entitlementService';
import { notify } from './notificationService';

export const REFERRAL_REWARD_DAYS = 7;
/** Limits how many rewards one referrer can earn in 30 days, to blunt abuse. */
export const REFERRAL_MONTHLY_CAP = 20;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function newCode(length = 7) {
  const bytes = crypto.randomBytes(length);
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}

export async function ensureReferralCode(userId: string) {
  const user = await User.findById(userId).select('referralCode');
  if (!user) throw new Error('User not found');
  if (user.referralCode) return user.referralCode;
  for (let i = 0; i < 5; i++) {
    try { user.referralCode = newCode(); await user.save(); return user.referralCode; }
    catch (e: any) { if (e?.code !== 11000) throw e; }
  }
  throw new Error('Could not create a referral code');
}

/** Links a new account to the person who invited it. Self-referrals and unknown codes are ignored. */
export async function attachReferral(newUserId: string, rawCode?: string) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{5,12}$/.test(code)) return null;
  const referrer = await User.findOne({ referralCode: code }).select('_id');
  if (!referrer || String(referrer._id) === String(newUserId)) return null;
  await User.updateOne({ _id: newUserId, referredBy: { $exists: false } }, { $set: { referredBy: referrer._id } });
  try { return await Referral.create({ referrerId: referrer._id, referredId: newUserId, code }); }
  catch (e: any) { if (e?.code === 11000) return null; throw e; }
}

/**
 * Called whenever a subscription payment is recorded. The first real payment by an invited user
 * rewards both people with Premium days. Idempotent: only pending referrals are rewarded.
 */
export async function rewardReferralOnPayment(payingUserId: string) {
  const ref = await Referral.findOneAndUpdate({ referredId: payingUserId, status: 'pending' }, { $set: { status: 'rewarded', rewardedAt: new Date() } }, { new: true });
  if (!ref) return null;
  const since = new Date(Date.now() - 30 * 86400000);
  const recent = await Referral.countDocuments({ referrerId: ref.referrerId, status: 'rewarded', rewardedAt: { $gte: since }, _id: { $ne: ref._id } });
  await grantPremiumDays(String(ref.referredId), ref.rewardDays);
  await notify(ref.referredId, { type: 'system', title: `${ref.rewardDays} days of Premium added`, message: 'Thanks for joining through a friend\'s invite. Your bonus Premium days are active.', link: '/subscription' }).catch(() => {});
  if (recent >= REFERRAL_MONTHLY_CAP) {
    ref.status = 'capped'; await ref.save();
    return { referred: true, referrer: false };
  }
  await grantPremiumDays(String(ref.referrerId), ref.rewardDays);
  await notify(ref.referrerId, { type: 'system', title: `A friend subscribed: ${ref.rewardDays} days of Premium for you`, message: 'Your invite paid off. Bonus Premium days have been added to your account.', link: '/subscription' }).catch(() => {});
  return { referred: true, referrer: true };
}

export async function referralSummary(userId: string, webUrl: string) {
  const code = await ensureReferralCode(userId);
  const [invited, rewarded, user] = await Promise.all([
    Referral.countDocuments({ referrerId: userId }),
    Referral.countDocuments({ referrerId: userId, status: 'rewarded' }),
    User.findById(userId).select('premiumUntil').lean()
  ]);
  return { code, link: `${webUrl.replace(/\/$/, '')}/signup?ref=${code}`, invited, rewarded, rewardDays: REFERRAL_REWARD_DAYS, premiumUntil: user?.premiumUntil || null };
}

import crypto from 'node:crypto';
import { env } from '../config/env';
import { User } from '../models/User';
import { PassPurchase } from '../models/PassPurchase';
import { getBillingSettings } from '../models/BillingSettings';
import { grantPremiumDays } from './entitlementService';
import { recordSubscriptionRevenue } from './rewardService';

/**
 * Premium passes: one-off Paystack payments (mobile money or card) that add days of Premium.
 * They suit MoMo users, whose payments Paystack cannot renew automatically.
 */

export async function listPasses() {
  const s = await getBillingSettings();
  return { enabled: Boolean(s.passesEnabled && env.PAYSTACK_SECRET_KEY), currency: env.PAYSTACK_CURRENCY.toUpperCase(), passes: (s.passes || []).filter((p: any) => p.enabled).map((p: any) => ({ days: p.days, price: p.price, label: p.label })) };
}

async function paystack(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown) {
  if (!env.PAYSTACK_SECRET_KEY) throw new Error('Paystack is not configured. Set PAYSTACK_SECRET_KEY.');
  const r = await fetch(`https://api.paystack.co${path}`, { method, headers: { Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
  const d: any = await r.json().catch(() => ({}));
  if (!r.ok || d?.status === false) throw new Error(d?.message || `Paystack request failed (${r.status})`);
  return d.data;
}

export async function createPassCheckout(userId: string, days: number, callbackUrl: string) {
  const { enabled, passes, currency } = await listPasses();
  if (!enabled) throw new Error('Premium passes are not available right now.');
  const pass = passes.find((p) => p.days === days);
  if (!pass) throw new Error('That pass is not available.');
  const user = await User.findById(userId).select('email'); if (!user) throw new Error('User not found');
  const reference = `pass_${days}d_${crypto.randomBytes(9).toString('hex')}`;
  const data = await paystack('/transaction/initialize', 'POST', {
    email: user.email, amount: String(Math.round(pass.price * 100)), currency, reference, callback_url: callbackUrl,
    channels: ['mobile_money', 'card'],
    metadata: { userId: String(user._id), kind: 'pass', days, expectedAmount: Math.round(pass.price * 100), cancel_action: callbackUrl }
  });
  return { url: data.authorization_url as string, reference };
}

export const isPassCharge = (data: any) => data?.metadata?.kind === 'pass';

/** Grants the pass once per reference. Checks the amount paid matches the price set at checkout. */
export async function applyPassCharge(data: any) {
  if (data?.status && data.status !== 'success') return null;
  const userId = String(data?.metadata?.userId || ''), days = Number(data?.metadata?.days), reference = String(data?.reference || '');
  if (!userId || !reference || !(days > 0)) return null;
  const expected = Number(data?.metadata?.expectedAmount || 0);
  if (expected && Number(data.amount) < expected) throw new Error('Pass payment amount is lower than the pass price.');
  const amount = Number(data.amount || 0) / 100, currency = String(data.currency || env.PAYSTACK_CURRENCY).toUpperCase();
  try {
    await PassPurchase.create({ userId, reference, days, amount, currency, channel: data.channel });
  } catch (e: any) {
    if (e?.code === 11000) return PassPurchase.findOne({ reference }).lean(); // already granted
    throw e;
  }
  const premiumUntil = await grantPremiumDays(userId, days);
  await PassPurchase.updateOne({ reference }, { $set: { premiumUntil } });
  await recordSubscriptionRevenue({ invoiceId: `paystack:${reference}`, userId, amount, currency, paidAt: data?.paid_at ? new Date(data.paid_at) : new Date() });
  return { userId, days, premiumUntil };
}

export async function verifyPass(reference: string, userId: string) {
  const data = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`);
  if (data?.status !== 'success') return { active: false, status: data?.status };
  if (String(data?.metadata?.userId || '') !== String(userId)) throw new Error('This payment does not belong to your account.');
  const r: any = await applyPassCharge(data);
  return { active: true, pass: true, days: Number(data.metadata.days), premiumUntil: r?.premiumUntil };
}

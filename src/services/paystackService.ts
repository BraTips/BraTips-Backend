import crypto from 'node:crypto';
import { env } from '../config/env';
import { Subscription, type SubscriptionPlan } from '../models/Subscription';
import { StripeEvent } from '../models/StripeEvent';
import { User } from '../models/User';
import { SubscriptionRevenue } from '../models/SubscriptionRevenue';
import { recordSubscriptionRevenue } from './rewardService';
import { applyPassCharge, isPassCharge } from './passService';

/**
 * Paystack subscriptions.
 *
 * Create one Paystack Plan per tier and interval in the Paystack dashboard and put the plan codes
 * (PLN_...) in the backend environment. Checkout initialises a transaction against the plan; Paystack
 * then creates the subscription and renews it automatically. The webhook is the source of truth.
 */

const API = 'https://api.paystack.co';

export function paystackEnabled() {
  return Boolean(env.PAYSTACK_SECRET_KEY) && env.BILLING_PROVIDER !== 'stripe';
}

export const paystackPlans = [
  { id: 'lite' as const, monthly: env.PAYSTACK_PLAN_LITE_MONTHLY, yearly: env.PAYSTACK_PLAN_LITE_YEARLY },
  { id: 'premium' as const, monthly: env.PAYSTACK_PLAN_PREMIUM_MONTHLY, yearly: env.PAYSTACK_PLAN_PREMIUM_YEARLY }
];

export function planForCode(code?: string): { plan: SubscriptionPlan; interval: 'month' | 'year' } | undefined {
  if (!code) return undefined;
  for (const p of paystackPlans) {
    if (p.monthly && p.monthly === code) return { plan: p.id, interval: 'month' };
    if (p.yearly && p.yearly === code) return { plan: p.id, interval: 'year' };
  }
  return undefined;
}

async function paystack(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown) {
  if (!env.PAYSTACK_SECRET_KEY) throw new Error('Paystack is not configured. Set PAYSTACK_SECRET_KEY.');
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000)
  });
  const d: any = await r.json().catch(() => ({}));
  if (!r.ok || d?.status === false) throw new Error(d?.message || `Paystack request failed (${r.status})`);
  return d.data;
}

/** Verifies the x-paystack-signature header (HMAC SHA512 of the raw body with the secret key). */
export function verifyPaystackSignature(rawBody: Buffer, signature: string, secret = env.PAYSTACK_SECRET_KEY) {
  if (!Buffer.isBuffer(rawBody)) throw new Error('Paystack webhook body must be the raw request body.');
  if (!secret) throw new Error('Paystack secret key is not configured.');
  const expected = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
  const valid = typeof signature === 'string' && signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  if (!valid) throw new Error('Invalid Paystack signature.');
  return JSON.parse(rawBody.toString('utf8'));
}

const addInterval = (from: Date, interval: 'month' | 'year') => { const d = new Date(from); if (interval === 'year') d.setUTCFullYear(d.getUTCFullYear() + 1); else d.setUTCMonth(d.getUTCMonth() + 1); return d; };

export async function createPaystackCheckout(userId: string, plan: SubscriptionPlan, interval: 'month' | 'year', callbackUrl: string) {
  const user = await User.findById(userId); if (!user) throw new Error('User not found');
  const config = paystackPlans.find((p) => p.id === plan);
  const planCode = interval === 'year' ? config?.yearly : config?.monthly;
  if (!planCode) throw new Error(`Paystack plan is not configured for ${plan} ${interval}.`);
  const existing = await Subscription.findOne({ userId, status: { $in: ['active', 'trialing'] } });
  if (existing) throw new Error('You already have an active BraTipsters subscription. Use Manage subscription to change or cancel it.');
  // Amount is required by the API but Paystack charges the plan's own amount when a plan is supplied.
  const data = await paystack('/transaction/initialize', 'POST', {
    email: user.email, amount: '100', plan: planCode, currency: env.PAYSTACK_CURRENCY.toUpperCase(), callback_url: callbackUrl,
    metadata: { userId: String(user._id), plan, interval, cancel_action: callbackUrl }
  });
  return { url: data.authorization_url as string, id: data.reference as string };
}

async function upsertFromCharge(data: any) {
  const metaUserId = data?.metadata?.userId ? String(data.metadata.userId) : undefined;
  const customerCode = data?.customer?.customer_code ? String(data.customer.customer_code) : undefined;
  const planCode = data?.plan?.plan_code || (typeof data?.plan === 'string' ? data.plan : undefined);
  const mapped = planForCode(planCode);
  const plan = (data?.metadata?.plan as SubscriptionPlan) || mapped?.plan;
  const interval = (data?.metadata?.interval as 'month' | 'year') || mapped?.interval || 'month';
  let userId = metaUserId;
  if (!userId && customerCode) userId = (await Subscription.findOne({ paystackCustomerCode: customerCode }).sort({ createdAt: -1 }))?.userId?.toString();
  if (!userId && data?.customer?.email) userId = (await User.findOne({ email: String(data.customer.email).toLowerCase() }).select('_id'))?._id?.toString();
  if (!userId || !plan) return null;
  const paidAt = data?.paid_at ? new Date(data.paid_at) : new Date();
  return Subscription.findOneAndUpdate(
    { userId },
    { $set: { userId, plan, provider: 'paystack', status: 'active', interval, paystackCustomerCode: customerCode, paystackPlanCode: planCode, currentPeriodStart: paidAt, currentPeriodEnd: addInterval(paidAt, interval), cancelAtPeriodEnd: false } },
    { upsert: true, new: true, setDefaultsOnInsert: true, sort: { createdAt: -1 } }
  );
}

/** Called from the callback page so access is granted immediately, without waiting for the webhook. */
export async function verifyPaystackTransaction(reference: string, userId: string) {
  const data = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`);
  if (data?.status !== 'success') return { active: false, status: data?.status };
  if (String(data?.metadata?.userId || '') !== String(userId)) throw new Error('This payment does not belong to your account.');
  if (isPassCharge(data)) { const r: any = await applyPassCharge(data); return { active: true, pass: true, days: Number(data.metadata.days), premiumUntil: r?.premiumUntil }; }
  const sub = await upsertFromCharge(data);
  if (sub) await recordRevenue(data, sub);
  return { active: Boolean(sub), subscription: sub };
}

async function recordRevenue(data: any, sub: any) {
  return recordSubscriptionRevenue({
    invoiceId: `paystack:${data.reference}`, customerId: data?.customer?.customer_code, subscriptionDocId: String(sub._id),
    amount: Number(data.amount || 0) / 100, currency: String(data.currency || env.PAYSTACK_CURRENCY).toUpperCase(),
    paidAt: data?.paid_at ? new Date(data.paid_at) : new Date(), periodStart: sub.currentPeriodStart, periodEnd: sub.currentPeriodEnd
  });
}

export async function createPaystackManageLink(userId: string) {
  const sub = await Subscription.findOne({ userId, provider: 'paystack' }).sort({ createdAt: -1 });
  if (!sub?.paystackSubscriptionCode) throw new Error('No Paystack subscription is linked to this account yet. If you just paid, try again in a minute.');
  const data = await paystack(`/subscription/${encodeURIComponent(sub.paystackSubscriptionCode)}/manage/link`);
  return { url: data.link as string };
}

async function claim(eventId: string, type: string) {
  const token = crypto.randomUUID(); const now = new Date(); const stale = new Date(Date.now() - 10 * 60 * 1000);
  const current = await StripeEvent.findOne({ eventId });
  if (current?.processedAt) return null;
  if (current?.processingAt && current.processingAt > stale) return 'BUSY';
  if (!current) {
    try { await StripeEvent.create({ eventId, type, receivedAt: now, processingAt: now, processingToken: token }); return token; }
    catch (e: any) { if (e?.code !== 11000) throw e; return claim(eventId, type); }
  }
  const claimed = await StripeEvent.findOneAndUpdate({ eventId, processedAt: { $exists: false }, $or: [{ processingAt: { $lt: stale } }, { processingAt: { $exists: false } }] }, { $set: { processingAt: now, processingToken: token } }, { new: true });
  return claimed?.processingToken === token ? token : null;
}

export async function handlePaystackEvent(event: any, rawBody: Buffer) {
  if (!event?.event) throw new Error('Invalid Paystack event.');
  // Paystack events carry no id; the body hash makes retries of the same delivery idempotent.
  const eventId = `paystack:${crypto.createHash('sha256').update(rawBody).digest('hex')}`;
  const token = await claim(eventId, event.event);
  if (!token) return { duplicate: true };
  if (token === 'BUSY') return { duplicate: true, busy: true };
  const data = event.data || {};
  try {
    if (event.event === 'charge.success' && isPassCharge(data)) {
      await applyPassCharge(data);
    } else if (event.event === 'charge.success') {
      const sub = await upsertFromCharge(data);
      if (sub) await recordRevenue(data, sub);
    }
    if (event.event === 'subscription.create' || event.event === 'subscription.enable') {
      const customerCode = data?.customer?.customer_code;
      const mapped = planForCode(data?.plan?.plan_code);
      let sub = customerCode ? await Subscription.findOne({ paystackCustomerCode: customerCode }).sort({ createdAt: -1 }) : null;
      if (!sub && data?.customer?.email) {
        const user = await User.findOne({ email: String(data.customer.email).toLowerCase() }).select('_id');
        if (user && mapped) sub = await Subscription.findOneAndUpdate({ userId: user._id }, { $set: { userId: user._id, plan: mapped.plan, interval: mapped.interval, provider: 'paystack', status: 'active', paystackCustomerCode: customerCode } }, { upsert: true, new: true, setDefaultsOnInsert: true });
      }
      if (sub) {
        sub.provider = 'paystack'; sub.status = 'active'; sub.paystackSubscriptionCode = data.subscription_code; sub.paystackEmailToken = data.email_token;
        sub.paystackPlanCode = data?.plan?.plan_code || sub.paystackPlanCode; if (mapped) { sub.plan = mapped.plan; sub.interval = mapped.interval; }
        if (data.next_payment_date) sub.currentPeriodEnd = new Date(data.next_payment_date);
        sub.cancelAtPeriodEnd = false; await sub.save();
      }
    }
    if (event.event === 'subscription.not_renew') {
      await Subscription.updateOne({ paystackSubscriptionCode: data.subscription_code }, { $set: { cancelAtPeriodEnd: true } });
    }
    if (event.event === 'subscription.disable') {
      await Subscription.updateOne({ paystackSubscriptionCode: data.subscription_code }, { $set: { status: 'canceled', canceledAt: new Date(), cancelAtPeriodEnd: false } });
    }
    if (event.event === 'invoice.payment_failed') {
      const code = data?.subscription?.subscription_code;
      if (code) await Subscription.updateOne({ paystackSubscriptionCode: code, status: { $in: ['active', 'trialing'] } }, { $set: { status: 'past_due' } });
    }
    if (event.event === 'invoice.update' && data?.paid && data?.subscription?.subscription_code && data?.subscription?.next_payment_date) {
      await Subscription.updateOne({ paystackSubscriptionCode: data.subscription.subscription_code }, { $set: { status: 'active', currentPeriodEnd: new Date(data.subscription.next_payment_date) } });
    }
    if (event.event === 'refund.processed') {
      const ref = data?.transaction_reference || data?.transaction?.reference;
      const revenue = ref ? await SubscriptionRevenue.findOne({ invoiceId: `paystack:${ref}` }) : null;
      if (revenue) {
        const original = Number(revenue.amount || 0) + Number(revenue.refundedAmount || 0);
        const refunded = Math.min(original, Number(revenue.refundedAmount || 0) + Number(data.amount || 0) / 100);
        revenue.refundedAmount = refunded; revenue.amount = Math.max(0, Math.round((original - refunded) * 100) / 100); revenue.status = revenue.amount <= 0 ? 'refunded' : 'paid'; await revenue.save();
      }
    }
    await StripeEvent.updateOne({ eventId, processingToken: token }, { $set: { processedAt: new Date() }, $unset: { processingAt: 1, processingToken: 1 } });
    return { duplicate: false };
  } catch (error) {
    await StripeEvent.updateOne({ eventId, processingToken: token }, { $unset: { processingAt: 1, processingToken: 1 } }).catch(() => {});
    throw error;
  }
}

/** Safety net: if a renewal never arrives, stop Premium access 3 days after the paid period ends. */
export async function expireLapsedPaystackSubscriptions() {
  const cutoff = new Date(Date.now() - 3 * 24 * 3600000);
  const r = await Subscription.updateMany({ provider: 'paystack', status: 'active', currentPeriodEnd: { $lt: cutoff } }, { $set: { status: 'past_due' } });
  return { expired: r.modifiedCount };
}

let priceCache: { at: number; prices: Record<string, number> } | null = null;
/** Plan amounts (major units) keyed by plan code, cached for 10 minutes. */
export async function paystackPlanPrices() {
  if (priceCache && Date.now() - priceCache.at < 10 * 60000) return priceCache.prices;
  const prices: Record<string, number> = {};
  const codes = paystackPlans.flatMap((p) => [p.monthly, p.yearly]).filter(Boolean) as string[];
  await Promise.all(codes.map(async (code) => { try { const d = await paystack(`/plan/${encodeURIComponent(code)}`); prices[code] = Number(d.amount || 0) / 100; } catch {} }));
  priceCache = { at: Date.now(), prices };
  return prices;
}

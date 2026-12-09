import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/auth';
import { getMarketingSettings, MarketingPost, MarketingSettings } from '../models/Marketing';
import { Referral } from '../models/Referral';
import { User } from '../models/User';
import { connectWebhook, removeLapsedMembers, webhookInfo } from '../services/telegramPremium';
import { postToTelegram, previewPost, sendDigests, sendExpiryReminders, sendTelegram, telegramConfigured, verifyUnsubscribe, postStreaks } from '../services/marketingService';

export const marketingAdminRouter = Router();
marketingAdminRouter.use(requireAuth, requireRole('admin'));

const settingsBody = z.object({
  telegramEnabled: z.boolean().optional(), telegramChannel: z.string().trim().max(120).optional().or(z.literal('')),
  morningHourUtc: z.coerce.number().int().min(0).max(23).optional(), resultsHourUtc: z.coerce.number().int().min(0).max(23).optional(),
  morningPickCount: z.coerce.number().int().min(1).max(10).optional(), streakThreshold: z.coerce.number().int().min(3).max(20).optional(),
  digestEnabled: z.boolean().optional(), digestHourUtc: z.coerce.number().int().min(0).max(23).optional(), remindersEnabled: z.boolean().optional(),
  premiumChannelEnabled: z.boolean().optional(), premiumChatId: z.string().trim().max(60).optional().or(z.literal('')), premiumChannelName: z.string().trim().max(60).optional(),
  telegramLiveEnabled: z.boolean().optional(), liveLeagues: z.string().trim().max(300).optional().or(z.literal('')),
  telegramPublicUrl: z.string().trim().url().max(200).optional().or(z.literal('')), whatsappChannelUrl: z.string().trim().url().max(200).optional().or(z.literal('')),
  weeklyRecapEnabled: z.boolean().optional()
});

marketingAdminRouter.get('/settings', async (_req, res, next) => { try { res.json({ data: await getMarketingSettings() }); } catch (e) { next(e); } });
marketingAdminRouter.put('/settings', async (req, res, next) => {
  try {
    const body = settingsBody.parse(req.body); await getMarketingSettings();
    // Only touch fields that were sent; an empty string clears a text field.
    const $set: Record<string, unknown> = {}, $unset: Record<string, 1> = {};
    for (const [k, v] of Object.entries(body)) { if (v === undefined) continue; if (v === '') $unset[k] = 1; else $set[k] = v; }
    res.json({ data: await MarketingSettings.findOneAndUpdate({ key: 'global' }, { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) }, { new: true }) });
  } catch (e) { next(e); }
});

marketingAdminRouter.get('/status', async (_req, res, next) => {
  try {
    const since = new Date(Date.now() - 30 * 86400000);
    const [settings, posts, optedIn, users, refTotals, topReferrers] = await Promise.all([
      getMarketingSettings(),
      MarketingPost.find().sort({ createdAt: -1 }).limit(30).lean(),
      User.countDocuments({ marketingOptIn: true, status: 'active' }),
      User.countDocuments(),
      Referral.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
      Referral.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: '$referrerId', invited: { $sum: 1 }, rewarded: { $sum: { $cond: [{ $eq: ['$status', 'rewarded'] }, 1, 0] } } } }, { $sort: { rewarded: -1, invited: -1 } }, { $limit: 10 }, { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'u' } }, { $project: { invited: 1, rewarded: 1, name: { $arrayElemAt: ['$u.name', 0] }, email: { $arrayElemAt: ['$u.email', 0] } } }])
    ]);
    const ref = Object.fromEntries(refTotals.map((x: any) => [x._id, x.n]));
    res.json({ data: { telegramConfigured: telegramConfigured(), settings, posts, digest: { optedIn, users }, referrals: { pending: ref.pending || 0, rewarded: ref.rewarded || 0, capped: ref.capped || 0, top: topReferrers } } });
  } catch (e) { next(e); }
});

marketingAdminRouter.get('/preview/:kind', async (req, res, next) => {
  try { const kind = z.enum(['morning', 'results', 'bet']).parse(req.params.kind); res.json({ data: await previewPost(kind) }); } catch (e) { next(e); }
});

marketingAdminRouter.post('/send/:kind', async (req, res, next) => {
  try {
    const kind = z.enum(['morning', 'results', 'bet', 'streaks', 'digest', 'reminders']).parse(req.params.kind);
    if (kind === 'morning' || kind === 'results' || kind === 'bet') return res.json({ data: await postToTelegram(kind, true) });
    if (kind === 'streaks') return res.json({ data: { sent: await postStreaks() } });
    if (kind === 'digest') return res.json({ data: await sendDigests() });
    return res.json({ data: await sendExpiryReminders() });
  } catch (e) { next(e); }
});

marketingAdminRouter.post('/test-telegram', async (_req, res) => {
  try {
    const s = await getMarketingSettings();
    if (!s.telegramChannel) return res.status(400).json({ message: 'Set the Telegram channel first.' });
    await sendTelegram(s.telegramChannel, '<b>BraTipsters bot connected</b>\nDaily picks and results will be posted here.');
    await MarketingPost.create({ key: `test:${Date.now()}`, kind: 'test', channel: 'telegram', status: 'sent', recipients: 1 });
    res.json({ data: { ok: true } });
  } catch (e: any) { res.status(400).json({ message: e?.message || 'Telegram test failed' }); }
});

/** Public: confirms an unsubscribe link from a digest email. */
export const unsubscribeRouter = Router();
unsubscribeRouter.post('/unsubscribe', async (req, res, next) => {
  try {
    const b = z.object({ u: z.string().regex(/^[a-f\d]{24}$/i), t: z.string().min(10).max(64) }).parse(req.body);
    if (!verifyUnsubscribe(b.u, b.t)) return res.status(400).json({ message: 'This unsubscribe link is not valid.' });
    await User.updateOne({ _id: b.u }, { $set: { marketingOptIn: false } });
    res.json({ data: { unsubscribed: true } });
  } catch (e) { next(e); }
});

// Premium Telegram channel: connect the bot's webhook, check it, and remove lapsed members on demand.
marketingAdminRouter.post('/premium-channel/connect', async (req, res, next) => {
  try {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol).split(',')[0];
    res.json({ data: await connectWebhook(`${proto}://${req.get('host')}`) });
  } catch (e) { next(e); }
});
marketingAdminRouter.get('/premium-channel/status', async (_req, res, next) => {
  try {
    const members = await User.countDocuments({ telegramUserId: { $exists: true, $ne: null } });
    let webhook: any = null; try { webhook = await webhookInfo(); } catch (e) { webhook = { error: (e as Error).message }; }
    res.json({ data: { members, webhook: webhook && { url: webhook.url, pending: webhook.pending_update_count, lastError: webhook.last_error_message, error: webhook.error } } });
  } catch (e) { next(e); }
});
marketingAdminRouter.post('/premium-channel/sweep', async (_req, res, next) => { try { res.json({ data: await removeLapsedMembers() }); } catch (e) { next(e); } });

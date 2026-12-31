import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole, type AuthRequest } from '../middleware/auth';
import { AutoBet, AutoBetSettings, getAutoBetSettings } from '../models/AutoBet';
import { runAutoBet, summarise } from '../services/autoBetService';
import { checkLiveAccount } from '../services/liveBetService';
import { pinnacleConfigured } from '../services/pinnacleClient';
import { telegramConfigured } from '../services/marketingService';

export const autoBetAdminRouter = Router();
autoBetAdminRouter.use(requireAuth, requireRole('admin'));

export const autoBetSettingsBody = z.object({
  // 'live' is not accepted here: real money needs the separate confirmation below.
  mode: z.enum(['off', 'practice', 'alert']), currency: z.string().trim().min(3).max(5), startBankroll: z.number().min(1).max(1e7),
  stakePct: z.number().min(0.1).max(5), maxStake: z.number().min(0.01), maxRiskPct: z.number().min(0.1).max(25), maxBetsPerDay: z.number().int().min(1).max(100),
  minEdge: z.number().min(0).max(1), maxEdge: z.number().min(0).max(5), minOdds: z.number().min(1.01), maxOdds: z.number().min(1.01), maxOddsDropPct: z.number().min(0).max(50),
  // Positive id = a private chat. Channels and groups are negative or @names, and are refused so stakes are never posted publicly.
  alertChatId: z.string().regex(/^\d{5,15}$/, 'Use your private numeric Telegram chat id')
}).partial().strict();

autoBetAdminRouter.get('/status', async (_req, res, next) => {
  try {
    const settings: any = await getAutoBetSettings();
    const bets: any[] = await AutoBet.find({ status: { $nin: ['rejected', 'placing'] } }).lean();
    res.json({ settings, liveConfigured: pinnacleConfigured(), summary: summarise(bets.filter((b) => !b.real), settings.startBankroll), liveSummary: summarise(bets.filter((b) => b.real), 0),
      unconfirmed: await AutoBet.countDocuments({ real: true, status: 'placing' }) });
  } catch (e) { next(e); }
});

autoBetAdminRouter.put('/settings', async (req, res, next) => {
  try {
    const settings: any = await getAutoBetSettings();
    settings.set(autoBetSettingsBody.parse(req.body));
    if (settings.minEdge >= settings.maxEdge || settings.minOdds >= settings.maxOdds) return res.status(400).json({ message: 'Minimum must be below maximum.' });
    if (settings.mode === 'alert' && (!settings.alertChatId || !telegramConfigured())) return res.status(400).json({ message: 'Alert mode needs alertChatId and TELEGRAM_BOT_TOKEN.' });
    await settings.save();
    res.json({ settings });
  } catch (e) { next(e); }
});

/** Reads the Pinnacle balance and betting status. Places nothing. */
autoBetAdminRouter.get('/live-check', async (_req, res, next) => { try { res.json(await checkLiveAccount()); } catch (e) { next(e); } });

export const goLiveBody = z.object({ confirm: z.literal('LIVE'), currency: z.string().trim().min(3).max(5), maxStake: z.number().min(0.01).max(1e6), maxDailyRisk: z.number().min(0.01).max(1e7) }).strict()
  .refine((b) => b.maxStake <= b.maxDailyRisk, { message: 'The largest stake must not be above the daily limit.' });

/** The only way to turn on real-money betting. */
autoBetAdminRouter.post('/live', async (req: AuthRequest, res, next) => {
  try {
    const body = goLiveBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ message: 'Type LIVE and set both limits. The largest stake must not be above the daily limit.' });
    const account: any = await checkLiveAccount();
    if (!account.ok) return res.status(400).json({ message: account.error });
    if (account.currency !== body.data.currency) return res.status(400).json({ message: `Your Pinnacle account uses ${account.currency}. Check the limits again.` });
    const settings: any = await getAutoBetSettings();
    settings.set({ mode: 'live', liveMaxStake: body.data.maxStake, liveMaxDailyRisk: body.data.maxDailyRisk, liveCurrency: account.currency, stoppedReason: undefined, stoppedAt: undefined });
    await settings.save();
    console.warn(`[live-bet] switched ON by admin ${req.user?.id}: max stake ${body.data.maxStake}, daily limit ${body.data.maxDailyRisk} ${account.currency}`);
    res.json({ settings });
  } catch (e) { next(e); }
});

autoBetAdminRouter.post('/stop', async (req: AuthRequest, res, next) => {
  try {
    await AutoBetSettings.updateOne({ key: 'global' }, { $set: { mode: 'off' } });
    console.warn(`[live-bet] switched off by admin ${req.user?.id}`);
    res.json({ settings: await getAutoBetSettings() });
  } catch (e) { next(e); }
});

autoBetAdminRouter.get('/bets', async (req, res, next) => {
  try { res.json({ data: await AutoBet.find({}).sort({ createdAt: -1 }).limit(Math.min(500, Math.max(1, Number(req.query.limit) || 100))).lean() }); }
  catch (e) { next(e); }
});

autoBetAdminRouter.post('/run', async (_req, res, next) => { try { res.json(await runAutoBet()); } catch (e) { next(e); } });

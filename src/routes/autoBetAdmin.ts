import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/auth';
import { AutoBet, getAutoBetSettings } from '../models/AutoBet';
import { runAutoBet, summarise } from '../services/autoBetService';
import { telegramConfigured } from '../services/marketingService';

export const autoBetAdminRouter = Router();
autoBetAdminRouter.use(requireAuth, requireRole('admin'));

export const autoBetSettingsBody = z.object({
  mode: z.enum(['off', 'practice', 'alert']), currency: z.string().trim().min(3).max(5), startBankroll: z.number().min(1).max(1e7),
  stakePct: z.number().min(0.1).max(5), maxStake: z.number().min(0.01), maxRiskPct: z.number().min(0.1).max(25), maxBetsPerDay: z.number().int().min(1).max(100),
  minEdge: z.number().min(0).max(1), maxEdge: z.number().min(0).max(5), minOdds: z.number().min(1.01), maxOdds: z.number().min(1.01), maxOddsDropPct: z.number().min(0).max(50),
  // Positive id = a private chat. Channels and groups are negative or @names, and are refused so stakes are never posted publicly.
  alertChatId: z.string().regex(/^\d{5,15}$/, 'Use your private numeric Telegram chat id')
}).partial().strict();

autoBetAdminRouter.get('/status', async (_req, res, next) => {
  try {
    const settings: any = await getAutoBetSettings();
    res.json({ settings, summary: summarise(await AutoBet.find({}).lean(), settings.startBankroll) });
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

autoBetAdminRouter.get('/bets', async (req, res, next) => {
  try { res.json({ data: await AutoBet.find({}).sort({ createdAt: -1 }).limit(Math.min(500, Math.max(1, Number(req.query.limit) || 100))).lean() }); }
  catch (e) { next(e); }
});

autoBetAdminRouter.post('/run', async (_req, res, next) => { try { res.json(await runAutoBet()); } catch (e) { next(e); } });

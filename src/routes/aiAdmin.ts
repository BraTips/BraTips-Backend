import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole, type AuthRequest } from '../middleware/auth';
import { AiSettings, getAiSettings } from '../models/AiSettings';
import { AiDecision } from '../models/AiDecision';
import { Prediction } from '../models/Prediction';
import { env } from '../config/env';
import { callJsonSchema, lastOpenAIError, openAIConfigured } from '../services/openaiClient';
import { redecideMatch } from '../services/predictionEngine';
import { runLineupChecks } from '../services/aiPredictionService';
import { aiPerformance, runAutoPause } from '../services/aiPerformanceService';
import { MARKET_CATEGORIES } from '../utils/markets';

export const aiAdminRouter = Router();
aiAdminRouter.use(requireAuth, requireRole('admin'));

const settingsBody = z.object({
  enabled: z.boolean().optional(),
  aiModel: z.string().trim().max(100).optional().or(z.literal('')),
  concurrency: z.coerce.number().int().min(1).max(16).optional(),
  maxMatchesPerRun: z.coerce.number().int().min(1).max(2000).optional(),
  respectSkips: z.boolean().optional(),
  maxPicksPerMatch: z.coerce.number().int().min(1).max(3).optional(),
  maxProbabilityShift: z.coerce.number().min(0).max(0.3).optional(),
  cacheHours: z.coerce.number().min(0).max(72).optional(),
  lineupCheckEnabled: z.boolean().optional()
});

aiAdminRouter.get('/settings', async (_req, res, next) => { try { res.json({ data: await getAiSettings() }); } catch (e) { next(e); } });

aiAdminRouter.put('/settings', async (req: AuthRequest, res, next) => {
  try {
    const body = settingsBody.parse(req.body);
    await getAiSettings();
    const data = await AiSettings.findOneAndUpdate({ key: 'global' }, { $set: { ...body, aiModel: body.aiModel || undefined, updatedBy: req.user!.id } }, { new: true });
    res.json({ data });
  } catch (e) { next(e); }
});

aiAdminRouter.get('/status', async (_req, res, next) => {
  try {
    const since = new Date(Date.now() - 24 * 3600000);
    const [settings, byStatus, tokens, aiPreds, fallbackPreds, settled] = await Promise.all([
      getAiSettings(),
      AiDecision.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: { kind: '$kind', status: '$status' }, count: { $sum: 1 } } }]),
      AiDecision.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: null, input: { $sum: { $ifNull: ['$usage.input_tokens', 0] } }, output: { $sum: { $ifNull: ['$usage.output_tokens', 0] } } } }]),
      Prediction.countDocuments({ systemGenerated: true, aiControlled: true, createdAt: { $gte: since } }),
      Prediction.countDocuments({ systemGenerated: true, aiControlled: { $ne: true }, createdAt: { $gte: since } }),
      Prediction.aggregate([
        { $match: { systemGenerated: true, status: { $in: ['won', 'lost'] } } },
        { $group: { _id: { $cond: [{ $eq: ['$aiControlled', true] }, 'ai', 'ensemble'] }, total: { $sum: 1 }, won: { $sum: { $cond: [{ $eq: ['$status', 'won'] }, 1, 0] } }, profit: { $sum: { $ifNull: ['$profit', 0] } } } }
      ])
    ]);
    res.json({ data: {
      configured: openAIConfigured(), keyLast4: env.OPENAI_API_KEY ? `••••${env.OPENAI_API_KEY.slice(-4)}` : undefined,
      model: settings.aiModel || env.OPENAI_MODEL, enabled: settings.enabled, lastError: lastOpenAIError(),
      last24h: { decisions: byStatus.map((x: any) => ({ kind: x._id.kind, status: x._id.status, count: x.count })), tokens: tokens[0] || { input: 0, output: 0 }, aiPredictions: aiPreds, fallbackPredictions: fallbackPreds },
      performance: settled.map((x: any) => ({ engine: x._id, total: x.total, won: x.won, winRate: x.total ? Math.round(x.won / x.total * 1000) / 10 : 0, profit: Math.round(x.profit * 100) / 100 }))
    } });
  } catch (e) { next(e); }
});

aiAdminRouter.get('/decisions', async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const filter: any = {};
    if (typeof req.query.status === 'string' && req.query.status) filter.status = req.query.status;
    if (typeof req.query.kind === 'string' && req.query.kind) filter.kind = req.query.kind;
    const data = await AiDecision.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ data });
  } catch (e) { next(e); }
});

aiAdminRouter.post('/test', async (_req, res, next) => {
  try {
    const settings = await getAiSettings();
    const started = Date.now();
    const result = await callJsonSchema<{ ok: boolean; message: string }>({
      model: settings.aiModel || undefined,
      system: 'Reply with ok=true and a short message confirming you are ready to analyse football fixtures.',
      user: 'ping', schemaName: 'ping',
      schema: { type: 'object', additionalProperties: false, required: ['ok', 'message'], properties: { ok: { type: 'boolean' }, message: { type: 'string' } } },
      timeoutMs: 30000
    });
    res.json({ data: { ...result.data, model: result.model, latencyMs: Date.now() - started } });
  } catch (e: any) { res.status(502).json({ message: e?.message || 'AI test failed' }); }
});

aiAdminRouter.post('/redecide/:matchId', async (req, res, next) => {
  try {
    const matchId = z.string().regex(/^[a-f\d]{24}$/i).parse(req.params.matchId);
    const horizon = req.body?.horizon === 'weekly' ? 'weekly' : 'daily';
    res.json({ data: await redecideMatch(matchId, horizon) });
  } catch (e: any) { if (/Only matches|not found/.test(String(e?.message))) return res.status(400).json({ message: e.message }); next(e); }
});

aiAdminRouter.post('/lineup-checks/run', async (_req, res, next) => { try { res.json({ data: await runLineupChecks() }); } catch (e) { next(e); } });

// Performance and market pauses.
aiAdminRouter.get('/performance', async (req, res, next) => {
  try { res.json({ data: await aiPerformance(Math.min(Math.max(Number(req.query.days) || 60, 7), 365)) }); } catch (e) { next(e); }
});
const pauseBody = z.object({ category: z.enum(MARKET_CATEGORIES as [string, ...string[]]), league: z.string().trim().max(120).optional().or(z.literal('')) });
aiAdminRouter.post('/pauses', async (req, res, next) => {
  try {
    const b = pauseBody.parse(req.body); const s = await getAiSettings();
    if (!s.pausedMarkets.some((p) => p.category === b.category && (p.league || '') === (b.league || ''))) {
      s.pausedMarkets.push({ category: b.category, league: b.league || undefined, auto: false, pausedAt: new Date(), reason: 'Paused by an admin' } as any); await s.save();
    }
    res.json({ data: s.pausedMarkets });
  } catch (e) { next(e); }
});
aiAdminRouter.post('/pauses/resume', async (req, res, next) => {
  try {
    const b = pauseBody.parse(req.body); const s = await getAiSettings();
    s.pausedMarkets = s.pausedMarkets.filter((p) => !(p.category === b.category && (p.league || '') === (b.league || ''))) as any; await s.save();
    res.json({ data: s.pausedMarkets });
  } catch (e) { next(e); }
});
aiAdminRouter.put('/auto-pause', async (req, res, next) => {
  try {
    const b = z.object({ autoPauseEnabled: z.boolean().optional(), autoPauseMinPicks: z.coerce.number().int().min(10).max(1000).optional(), autoPauseRoi: z.coerce.number().min(-100).max(0).optional(), autoPauseDays: z.coerce.number().int().min(14).max(365).optional() }).parse(req.body);
    res.json({ data: await AiSettings.findOneAndUpdate({ key: 'global' }, { $set: b }, { new: true, upsert: true }) });
  } catch (e) { next(e); }
});
aiAdminRouter.post('/auto-pause/run', async (_req, res, next) => { try { res.json({ data: await runAutoPause() }); } catch (e) { next(e); } });

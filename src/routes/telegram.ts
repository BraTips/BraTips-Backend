import { Router } from 'express';
import crypto from 'node:crypto';
import { requireAuth, type AuthRequest } from '../middleware/auth';
import { User } from '../models/User';
import { createPremiumInvite, handleTelegramUpdate, premiumChannelStatus, webhookSecret } from '../services/telegramPremium';

export const telegramRouter = Router();

/** Telegram calls this with join requests. The secret header proves the call came from Telegram for our bot. */
telegramRouter.post('/telegram/webhook', async (req, res) => {
  const expected = webhookSecret(), got = String(req.headers['x-telegram-bot-api-secret-token'] || '');
  if (!expected || got.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected))) return res.status(401).json({ message: 'Unauthorized' });
  try { res.json({ ok: true, ...(await handleTelegramUpdate(req.body)) }); }
  // Always 200 for handled-but-failed updates so Telegram does not retry them forever.
  catch (e) { console.error('Telegram webhook failed', (e as Error).message); res.json({ ok: false }); }
});

telegramRouter.get('/me/telegram', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const [status, user] = await Promise.all([premiumChannelStatus(), User.findById(req.user!.id).select('telegramUserId telegramUsername telegramJoinedAt').lean()]);
    res.json({ data: { ...status, joined: Boolean(user?.telegramUserId), username: user?.telegramUsername, joinedAt: user?.telegramJoinedAt } });
  } catch (e) { next(e); }
});
telegramRouter.post('/me/telegram/invite', requireAuth, async (req: AuthRequest, res, next) => { try { res.json({ data: await createPremiumInvite(req.user!.id) }); } catch (e) { next(e); } });

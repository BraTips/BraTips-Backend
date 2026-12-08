import { Router } from 'express';
import { env } from '../config/env';
import { crowd, leaderboard } from '../services/gameService';
import { listChat } from '../services/chatService';
import { channelLinks } from '../services/liveChannel';
import { pushEnabled } from '../services/pushService';

/** Public (signed-out) endpoints for the engagement features. */
export const engagementRouter = Router();
engagementRouter.get('/push/key', (_req, res) => res.json({ data: { enabled: pushEnabled(), publicKey: pushEnabled() ? env.VAPID_PUBLIC_KEY : null } }));

engagementRouter.get('/game/leaderboard', async (req, res, next) => {
  try { const p = ['week', 'month', 'all'].includes(String(req.query.period)) ? (String(req.query.period) as 'week' | 'month' | 'all') : 'week'; res.json({ data: await leaderboard(p, 50), period: p }); } catch (e) { next(e); }
});
engagementRouter.get('/game/crowd/:matchId', async (req, res, next) => {
  try { const id = String(req.params.matchId); if (!/^[a-f\d]{24}$/i.test(id)) return res.status(404).json({ message: 'Match not found.' }); res.json({ data: await crowd(id) }); } catch (e) { next(e); }
});

/** Match chat is readable by everyone; posting needs an account (see /me/chat). */
engagementRouter.get('/matches/:id/chat', async (req, res, next) => {
  try { const id = String(req.params.id); if (!/^[a-f\d]{24}$/i.test(id)) return res.status(404).json({ message: 'Match not found.' }); res.set('Cache-Control', 'public, max-age=3'); res.json({ data: await listChat(id, typeof req.query.since === 'string' ? req.query.since : undefined) }); } catch (e) { next(e); }
});
engagementRouter.get('/channels', async (_req, res, next) => { try { res.set('Cache-Control', 'public, max-age=300'); res.json({ data: await channelLinks() }); } catch (e) { next(e); } });

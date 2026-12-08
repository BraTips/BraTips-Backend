import { Router } from 'express';
import { env } from '../config/env';
import { pushEnabled } from '../services/pushService';

/** Public (signed-out) endpoints for the engagement features. */
export const engagementRouter = Router();
engagementRouter.get('/push/key', (_req, res) => res.json({ data: { enabled: pushEnabled(), publicKey: pushEnabled() ? env.VAPID_PUBLIC_KEY : null } }));

import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth';
import { learningReport, runLearningTick } from '../services/learningService';

export const learningAdminRouter = Router();
learningAdminRouter.use(requireAuth, requireRole('admin'));
learningAdminRouter.get('/report', async (_req, res, next) => { try { res.json(await learningReport()); } catch (e) { next(e); } });
/** Trains now instead of waiting for the weekly run. Published picks are never touched. */
learningAdminRouter.post('/run', async (_req, res, next) => { try { res.json(await runLearningTick(new Date(), true)); } catch (e) { next(e); } });

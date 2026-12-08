import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/auth';
import { Match } from '../models/Match';
import { SimShadow } from '../models/SimShadow';
import { env } from '../config/env';
import { engineBaseUrl } from '../services/multiSportService';
import { scoreForecast, simulateRaw, teamStrengths } from '../services/footballSimService';

export const footballSimAdminRouter = Router();
footballSimAdminRouter.use(requireAuth, requireRole('admin'));

const headers = () => ({ Accept: 'application/json', 'Content-Type': 'application/json', ...(env.SPORTS_ENGINE_TOKEN ? { 'x-engine-token': env.SPORTS_ENGINE_TOKEN } : {}) });
async function engineGet(path: string, timeoutMs = 20000) {
  const r = await fetch(`${engineBaseUrl()}${path}`, { headers: headers(), signal: AbortSignal.timeout(timeoutMs) });
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.detail || `engine ${r.status}`);
  return body;
}
async function enginePost(path: string, payload: unknown, timeoutMs = 60000) {
  const r = await fetch(`${engineBaseUrl()}${path}`, { method: 'POST', headers: headers(), body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.detail || `engine ${r.status}`);
  return body;
}

footballSimAdminRouter.get('/status', async (_req, res) => {
  const config = { mode: env.FOOTBALL_SIM_MODE, weight: env.FOOTBALL_SIM_WEIGHT, runs: env.FOOTBALL_SIM_RUNS };
  try { res.json({ ok: true, config, engine: await engineGet('/v1/football/status'), calibration: await engineGet('/v1/football/calibration', 60000) }); }
  catch (e: any) { res.json({ ok: false, config, error: String(e?.message || e) }); }
});

const team = z.object({
  name: z.string().trim().min(1).max(80), formation: z.string().max(12).optional(),
  attack: z.coerce.number().min(0.2).max(3).default(1), defence: z.coerce.number().min(0.2).max(3).default(1),
  style: z.record(z.string(), z.number()).optional(),
  players: z.array(z.object({ name: z.string().max(80).optional(), role: z.string().max(3).optional(), side: z.enum(['L', 'R']).optional(), attrs: z.record(z.string(), z.number()).optional() })).max(14).optional(),
});
const previewBody = z.object({ home: team, away: team, n: z.coerce.number().int().min(200).max(20000).default(3000), seed: z.coerce.number().int().min(1).optional(), homeShare: z.coerce.number().min(0.4).max(0.7).optional(), leagueGoals: z.coerce.number().min(0.6).max(2.6).optional() });

/** Run any fixture by hand, including named players, e.g. to see how one player changes the probabilities. */
footballSimAdminRouter.post('/preview', async (req, res, next) => {
  try {
    const b = previewBody.parse(req.body);
    res.json(await simulateRaw(b.home as any, b.away as any, { seed: b.seed ?? Math.floor(Math.random() * 2e9) + 1, homeShare: b.homeShare, leagueGoals: b.leagueGoals, sims: b.n }));
  } catch (e) { next(e); }
});

footballSimAdminRouter.post('/replay', async (req, res, next) => {
  try {
    const b = z.object({ home: team, away: team, seed: z.coerce.number().int().default(1), frames: z.boolean().default(true) }).parse(req.body);
    res.json(await enginePost('/v1/football/replay', b));
  } catch (e) { next(e); }
});

footballSimAdminRouter.get('/players', async (req, res, next) => {
  try { res.json(await engineGet(`/v1/football/players?q=${encodeURIComponent(String(req.query.q || ''))}&limit=${Math.min(100, Number(req.query.limit) || 20)}`)); }
  catch (e) { next(e); }
});

/** Simulate a stored fixture from the goal records in your own database (same inputs the Poisson model sees). */
footballSimAdminRouter.post('/preview-match/:matchId', async (req, res, next) => {
  try {
    const m: any = await Match.findById(req.params.matchId).populate('homeTeamId awayTeamId leagueId').lean();
    if (!m) return res.status(404).json({ message: 'Match not found' });
    const since = new Date(Date.now() - 540 * 86400000);
    const rows: any[] = await Match.find({ status: 'finished', kickoff: { $gte: since, $lt: m.kickoff }, leagueId: m.leagueId?._id || m.leagueId }).select('homeTeamId awayTeamId homeScore awayScore kickoff').lean();
    const acc = new Map<string, { games: number; scored: number; conceded: number }>();
    let hg = 0, ag = 0;
    const touch = (id: string) => { if (!acc.has(id)) acc.set(id, { games: 0, scored: 0, conceded: 0 }); return acc.get(id)!; };
    for (const r of rows) {
      const w = Math.pow(0.5, Math.max(0, (m.kickoff.getTime() - new Date(r.kickoff).getTime()) / 86400000) / 240);
      const h = touch(String(r.homeTeamId)), a = touch(String(r.awayTeamId));
      h.games += w; a.games += w; h.scored += r.homeScore * w; h.conceded += r.awayScore * w; a.scored += r.awayScore * w; a.conceded += r.homeScore * w;
      hg += r.homeScore; ag += r.awayScore;
    }
    const league = { home: rows.length ? hg / rows.length : 1.45, away: rows.length ? ag / rows.length : 1.15 };
    const hs = teamStrengths(acc.get(String(m.homeTeamId._id)), league), as = teamStrengths(acc.get(String(m.awayTeamId._id)), league);
    const out = await simulateRaw({ name: m.homeTeamId.name, ...hs }, { name: m.awayTeamId.name, ...as }, { seed: Math.floor(Math.random() * 2e9) + 1, homeShare: league.home / (league.home + league.away), leagueGoals: (league.home + league.away) / 2, sims: Number(req.body?.n) || env.FOOTBALL_SIM_RUNS });
    res.json({ fixture: `${m.homeTeamId.name} vs ${m.awayTeamId.name}`, inputs: { home: hs, away: as, league, historyMatches: rows.length }, simulation: out });
  } catch (e) { next(e); }
});

/** Forward test: for finished matches, how well did the simulator and the Poisson model predict the real result? */
footballSimAdminRouter.get('/shadow-report', async (_req, res, next) => {
  try {
    const shadows: any[] = await SimShadow.find({}).sort({ createdAt: -1 }).limit(5000).lean();
    const matches: any[] = await Match.find({ _id: { $in: shadows.map(s => s.matchId) }, status: 'finished' }).select('homeScore awayScore').lean();
    const byId = new Map(matches.map(m => [String(m._id), m]));
    const agg: Record<string, { ll: number; rps: number; n: number }> = { poisson: { ll: 0, rps: 0, n: 0 }, footsim: { ll: 0, rps: 0, n: 0 }, blend50: { ll: 0, rps: 0, n: 0 } };
    let over = { poisson: 0, footsim: 0 };
    for (const s of shadows) {
      const m = byId.get(String(s.matchId)); if (!m) continue;
      const outcome = m.homeScore > m.awayScore ? 'home' : m.homeScore === m.awayScore ? 'draw' : 'away';
      const bl = { home: (s.poisson.home + s.sim.home) / 2, draw: (s.poisson.draw + s.sim.draw) / 2, away: (s.poisson.away + s.sim.away) / 2 };
      for (const [k, p] of [['poisson', s.poisson], ['footsim', s.sim], ['blend50', bl]] as const) {
        const sc = scoreForecast(p, outcome as any); agg[k].ll += sc.logLoss; agg[k].rps += sc.rps; agg[k].n++;
      }
      const o = m.homeScore + m.awayScore > 2 ? 1 : 0;
      over.poisson += (s.poisson.over25 - o) ** 2; over.footsim += (s.sim.over25 - o) ** 2;
    }
    const n = agg.poisson.n || 1;
    res.json({
      stored: shadows.length, settled: agg.poisson.n,
      note: agg.poisson.n < 150 ? 'Fewer than ~150 settled matches: differences below about 0.01 log loss are noise.' : undefined,
      models: Object.fromEntries(Object.entries(agg).map(([k, v]) => [k, { logLoss: v.n ? v.ll / v.n : null, rps: v.n ? v.rps / v.n : null }])),
      brierOver25: { poisson: over.poisson / n, footsim: over.footsim / n },
    });
  } catch (e) { next(e); }
});

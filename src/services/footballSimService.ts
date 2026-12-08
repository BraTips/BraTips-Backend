import { createHash } from 'node:crypto';
import { env } from '../config/env';
import { engineBaseUrl } from './multiSportService';

/**
 * Client for the footsim match simulator (sports-engine/app/footsim). The engine plays the fixture thousands of
 * times (22 players, ball movement, take-ons, shots, set pieces) and returns the distribution of scorelines.
 * This module turns team goal records into engine inputs and blends the simulated score grid into the ensemble.
 */
export type SimScore = { home: number; away: number; probability: number };
export type TeamStatsLite = { games: number; scored: number; conceded: number };
export type SimSummary = {
  engine: string; sims: number; scores: SimScore[];
  home: number; draw: number; away: number; over25: number; btts: number;
  xgHome: number; xgAway: number; goalsHome: number; goalsAway: number; mcStdErr: number;
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const SHRINK = 6; // pseudo-matches of league-average form added to every team record

/** Attack / defence multipliers vs the league average (1 = average; defence below 1 = concedes less). */
export function teamStrengths(stats: TeamStatsLite | undefined, league: { home: number; away: number }) {
  const avg = (league.home + league.away) / 2 || 1.3;
  const g = stats?.games || 0;
  return {
    attack: clamp(((stats?.scored || 0) + SHRINK * avg) / (g + SHRINK) / avg, 0.35, 2.6),
    defence: clamp(((stats?.conceded || 0) + SHRINK * avg) / (g + SHRINK) / avg, 0.35, 2.6),
  };
}

export function seedFor(matchId: string, day: string) {
  return createHash('sha256').update(`${matchId}:${day}`).digest().readUInt32BE(0) % 2147483000 + 1;
}

/** Engine grid (81 values, row-major [home][away], index 8 = "8+") -> score cells the ensemble understands. */
export function gridToScores(grid: number[]): SimScore[] {
  if (!Array.isArray(grid) || grid.length !== 81) throw new Error('footsim returned an invalid score grid');
  const total = grid.reduce((a, b) => a + b, 0) || 1;
  const out: SimScore[] = [];
  for (let h = 0; h < 9; h++) for (let a = 0; a < 9; a++) out.push({ home: h, away: a, probability: grid[h * 9 + a] / total });
  return out;
}

export function sumScores(scores: SimScore[], pred: (s: SimScore) => boolean) {
  return scores.reduce((n, s) => n + (pred(s) ? s.probability : 0), 0);
}

/** Convex blend of two score grids (same 9x9 support). weight = share given to `b`. */
export function blendScores(a: SimScore[], b: SimScore[], weight: number): SimScore[] {
  const w = clamp(weight, 0, 1);
  const key = (s: SimScore) => `${s.home}-${s.away}`;
  const bm = new Map(b.map(s => [key(s), s.probability]));
  const out = a.map(s => ({ home: s.home, away: s.away, probability: (1 - w) * s.probability + w * (bm.get(key(s)) ?? 0) }));
  const t = out.reduce((n, s) => n + s.probability, 0) || 1;
  for (const s of out) s.probability /= t;
  return out;
}

// The engine is CPU-bound and small hosts have under one core, so run one request at a time;
// timeouts only start once a request actually reaches the engine (waiting in the queue does not count).
let tail: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn, fn);
  tail = run.catch(() => undefined);
  return run;
}

async function post(path: string, body: unknown, timeoutMs: number) {
  return serial(() => postNow(path, body, timeoutMs));
}

async function postNow(path: string, body: unknown, timeoutMs: number) {
  const r = await fetch(`${engineBaseUrl()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(env.SPORTS_ENGINE_TOKEN ? { 'x-engine-token': env.SPORTS_ENGINE_TOKEN } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const data: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.detail || `footsim request failed (${r.status})`);
  return data;
}

export type SimTeamInput = { name: string; attack: number; defence: number; formation?: string };
const cache = new Map<string, { at: number; value: SimSummary }>();
const CACHE_MS = 6 * 3600 * 1000;

export function summarize(raw: any): SimSummary {
  return {
    engine: raw.engine, sims: raw.sims, scores: gridToScores(raw.scoreGrid),
    home: raw.result.homeWin, draw: raw.result.draw, away: raw.result.awayWin, over25: raw.totals['2.5'].over, btts: raw.btts,
    xgHome: raw.xG.home, xgAway: raw.xG.away, goalsHome: raw.expectedGoals.home, goalsAway: raw.expectedGoals.away,
    mcStdErr: Math.max(raw.result.mcStdErr.homeWin, raw.result.mcStdErr.draw, raw.result.mcStdErr.awayWin),
  };
}

/** Full engine response for one fixture (used by the admin preview). */
export async function simulateRaw(home: SimTeamInput, away: SimTeamInput, opts: { seed: number; homeShare?: number; leagueGoals?: number; sims?: number }) {
  return post('/v1/football/simulate', { home, away, n: opts.sims ?? env.FOOTBALL_SIM_RUNS, seed: opts.seed, homeShare: opts.homeShare, leagueGoals: opts.leagueGoals }, 120000);
}

/** Cached simulation summary for a match; returns null (never throws) when the engine is unavailable. */
export async function simulateMatch(matchId: string, home: SimTeamInput, away: SimTeamInput, homeShare: number, leagueGoals: number, day = new Date().toISOString().slice(0, 10)): Promise<SimSummary | null> {
  const key = `${matchId}:${day}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  try {
    const raw = await simulateRaw(home, away, { seed: seedFor(matchId, day), homeShare, leagueGoals });
    const value = summarize(raw);
    cache.set(key, { at: Date.now(), value });
    if (cache.size > 2000) cache.delete(cache.keys().next().value as string);
    return value;
  } catch (e: any) {
    console.warn(`[footsim] ${matchId} skipped: ${String(e?.message || e)}`);
    return null;
  }
}

/** Ranked probability score and log loss for one 1X2 forecast (used by the shadow report). */
export function scoreForecast(p: { home: number; draw: number; away: number }, outcome: 'home' | 'draw' | 'away') {
  const probs = [p.home, p.draw, p.away];
  const idx = outcome === 'home' ? 0 : outcome === 'draw' ? 1 : 2;
  const obs = [0, 0, 0]; obs[idx] = 1;
  const cp1 = probs[0], cp2 = probs[0] + probs[1], co1 = obs[0], co2 = obs[0] + obs[1];
  return { logLoss: -Math.log(Math.max(probs[idx], 1e-6)), rps: ((cp1 - co1) ** 2 + (cp2 - co2) ** 2) / 2 };
}

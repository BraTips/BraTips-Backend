import { env } from '../config/env';
import { SportGame, type SportKey } from '../models/SportGame';
import { Prediction } from '../models/Prediction';
import { AiDecision } from '../models/AiDecision';
import { isPaused } from '../utils/markets';
import { getAiSettings } from '../models/AiSettings';
import { callJsonSchema, mapPool, openAIConfigured } from './openaiClient';
import { applyAiSelection, SELECTION_SCHEMA, type AiSelectionOutput } from './aiPredictionService';
import { settlePrediction } from './resultService';
import type { Candidate } from './predictionEngine';
import { capPicks, passesPolicy, shrinkCandidate, type Pending } from './pickPolicy';

/**
 * NBA / NFL / MLB / NHL predictions.
 * The Python sports engine (sports-engine/) builds ratings from nba_api, nflverse (nfl_data_py) and
 * MLB StatsAPI/pybaseball (NHL uses ESPN history), reads the ESPN schedule and odds, and returns priced candidates.
 * The AI then makes the final decision, exactly like football.
 */

export const SPORTS: SportKey[] = ['nba', 'nfl', 'mlb', 'nhl', 'tennis', 'mma'];
export function enabledSports(): SportKey[] {
  return env.SPORTS_ENABLED.split(',').map((s) => s.trim().toLowerCase()).filter((s): s is SportKey => (SPORTS as string[]).includes(s));
}

const round = (v: number, d = 2) => Number(v.toFixed(d));
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Accepts a full URL or a bare host:port (Render private network gives the latter). */
export function engineBaseUrl(raw = env.SPORTS_ENGINE_URL) {
  const u = raw.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(u) ? u : `http://${u}`;
}

async function engine(path: string, timeoutMs = 120000) {
  const r = await fetch(`${engineBaseUrl()}${path}`, {
    headers: { Accept: 'application/json', ...(env.SPORTS_ENGINE_TOKEN ? { 'x-engine-token': env.SPORTS_ENGINE_TOKEN } : {}) },
    signal: AbortSignal.timeout(timeoutMs)
  });
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.detail || `Sports engine request failed (${r.status})`);
  return body;
}

export async function engineHealth() {
  try { return { ok: true, url: engineBaseUrl(), ...(await engine('/health', 10000)) }; }
  catch (e: any) { return { ok: false, url: engineBaseUrl(), error: String(e?.message || e) }; }
}

async function upsertGame(g: any) {
  return SportGame.findOneAndUpdate({ externalId: g.id }, { $set: {
    sport: g.sport, externalId: g.id, league: g.league, kickoff: new Date(g.kickoff), status: g.status, venue: g.venue,
    home: { externalId: g.home.id, name: g.home.name, abbr: g.home.abbr, logo: g.home.logo },
    away: { externalId: g.away.id, name: g.away.name, abbr: g.away.abbr, logo: g.away.logo },
    homeScore: g.home.score ?? undefined, awayScore: g.away.score ?? undefined, odds: g.odds, ...(g.model ? { projection: g.model } : {})
  } }, { upsert: true, new: true, setDefaultsOnInsert: true });
}

type EngineCandidate = { key: string; market: string; meta: any; odds: number; oddsSource: 'bookmaker' | 'model-fair'; probability: number; modelProbability: number; implied: number; value: number; modelAgreement: number };

export function toCandidate(game: any, c: EngineCandidate): Candidate & { meta: any } {
  const confidence = clamp(50 + c.probability * 35 + c.modelAgreement * 10 + (c.value > 0.08 ? 5 : 0), 40, 95);
  return {
    match: game, market: c.market, marketType: c.key, odds: c.odds, oddsSource: c.oddsSource, probability: c.probability, implied: c.implied, value: c.value,
    confidence, premium: c.oddsSource === 'bookmaker' && c.odds >= 1.75 && c.value >= 0.04, modelAgreement: c.modelAgreement,
    analysis: `Model: Elo + scoring projection ${round(c.modelProbability * 100, 1)}%${c.oddsSource === 'bookmaker' ? `, market ${round(c.implied * 100, 1)}%` : ''}. Estimated value ${round(c.value * 100, 1)}%.`,
    modelScores: { poisson: c.modelProbability, elo: c.modelProbability, market: c.implied }, meta: c.meta
  };
}

/** Ensemble-only selection, used when the AI is off or fails: one free pick and one value pick. */
export function fallbackSelection(cands: Candidate[]): Candidate[] {
  const free = [...cands].filter((c) => c.odds >= 1.3).sort((a, b) => b.probability - a.probability)[0];
  const value = [...cands].filter((c) => c !== free && c.oddsSource === 'bookmaker' && c.odds >= 1.7 && c.value > 0.03).sort((a, b) => b.value - a.value)[0];
  return [free && { ...free, premium: false }, value && { ...value, premium: true }].filter(Boolean) as Candidate[];
}

const SPORT_SYSTEM = (label: string, max: number) => `You are the head ${label} analyst for BraTipsters. You make the final decision on which predictions are published for one game.
You receive "candidates" (priced selections from a statistical model: Elo with margin-of-victory, a scoring projection, and a logistic calibration, with market odds where available) and "context" (Elo ratings, projected score, recent form, rating data volume, current odds).
Rules:
1. Only choose candidateIds from the list. Never invent a market, line or price.
2. Choose up to ${max} picks on different markets: normally one "free" pick (the most reliable read) and up to two "premium" picks (real value at better odds).
3. "probability" is your calibrated win probability (0-1). Start from the candidate probability and adjust only for evidence in the context.
4. Say "skip" with no picks when the data is too thin (e.g. very few games for either team early in a season) or contradictory.
5. "analysis": 2-4 plain sentences citing the evidence. Never say guaranteed, sure, safe, lock or fixed. No emojis.
6. "keyFactors": 2-5 short evidence bullets. "summary": one sentence for the admin audit log.`;

async function aiSelectForGame(game: any, raw: any, cands: Candidate[], horizon: 'daily' | 'weekly') {
  const cfg = await getAiSettings();
  if (!cfg.enabled || !openAIConfigured() || !cands.length) return null;
  const since = new Date(Date.now() - cfg.cacheHours * 3600000);
  const cached: any = cfg.cacheHours > 0 ? await AiDecision.findOne({ gameId: game._id, kind: 'selection', status: { $in: ['decided', 'skipped'] }, createdAt: { $gte: since } }).sort({ createdAt: -1 }).lean() : null;
  if (cached) {
    if (cached.status === 'skipped') return { selections: [] as Candidate[], model: cached.aiModel, skipped: true };
    const byMarket = new Map(cands.map((c) => [c.market, c]));
    const selections = (cached.picks || []).map((p: any) => { const b = byMarket.get(p.market); return b ? { ...b, probability: p.probability, confidence: p.confidence, premium: p.tier === 'premium', analysis: p.analysis, keyFactors: p.keyFactors, aiProbability: p.probability } : null; }).filter(Boolean) as Candidate[];
    if (selections.length) return { selections, model: cached.aiModel, skipped: false };
  }
  const idMap = new Map<string, Candidate>(); cands.forEach((c, i) => idMap.set(`c${i + 1}`, c));
  const fixture = `${game.away.name} @ ${game.home.name}`;
  try {
    const result = await callJsonSchema<AiSelectionOutput>({
      model: cfg.aiModel || undefined, system: SPORT_SYSTEM(game.league, cfg.maxPicksPerMatch), schemaName: 'sport_prediction_decision', schema: SELECTION_SCHEMA as any,
      user: { horizon, context: { fixture, league: game.league, kickoff: game.kickoff, venue: game.venue, model: raw.model, odds: raw.odds },
        candidates: [...idMap.entries()].map(([id, c]) => ({ id, market: c.market, odds: c.odds, oddsSource: c.oddsSource, probability: round(c.probability, 3), modelProbability: round(c.modelScores.poisson, 3), marketImplied: c.oddsSource === 'bookmaker' ? round(c.implied, 3) : null, expectedValue: round(c.value, 3), modelAgreement: c.modelAgreement })) }
    });
    const applied = applyAiSelection(cands, idMap, result.data, { maxPicks: cfg.maxPicksPerMatch, maxShift: cfg.maxProbabilityShift });
    const status = applied.skipped || !applied.selections.length ? 'skipped' : 'decided';
    const idByMarket = new Map([...idMap.entries()].map(([id, c]) => [c.market, id]));
    await AiDecision.create({ gameId: game._id, sport: game.sport, fixture, horizon, kind: 'selection', status, aiModel: result.model, summary: result.data.summary,
      picks: applied.selections.map((s) => ({ candidateId: idByMarket.get(s.market) || '', market: s.market, tier: s.premium ? 'premium' : 'free', confidence: round(s.confidence, 1), probability: round(s.probability, 4), analysis: s.analysis, keyFactors: s.keyFactors || [] })),
      rejected: applied.rejected, candidateCount: cands.length, usage: result.usage });
    return { selections: applied.selections, model: result.model, skipped: status === 'skipped' };
  } catch (e: any) {
    await AiDecision.create({ gameId: game._id, sport: game.sport, fixture, horizon, kind: 'selection', status: 'failed', candidateCount: cands.length, error: String(e?.message || e).slice(0, 500) }).catch(() => {});
    return null;
  }
}

function horizonRange(horizon: 'daily' | 'weekly', date = new Date()) {
  const start = new Date(`${iso(date)}T00:00:00.000Z`);
  if (horizon === 'weekly') { const day = start.getUTCDay(); start.setUTCDate(start.getUTCDate() - (day === 0 ? 6 : day - 1)); return { start, days: 7 }; }
  return { start, days: 1 };
}

export async function generateSportPredictions(sport: SportKey, horizon: 'daily' | 'weekly' = 'daily', date = new Date()) {
  const { start, days } = horizonRange(horizon, date);
  const slate = await engine(`/v1/${sport}/slate?start=${iso(start)}&days=${days}`, 300000);
  const settings = await getAiSettings();
  let created = 0, aiGames = 0, skipped = 0, fallback = 0;
  let aiBudget = settings.maxMatchesPerRun;
  const pending: Array<Pending & { pick: () => Promise<unknown> }> = [];
  await mapPool(slate.games || [], settings.enabled ? settings.concurrency : 1, async (raw: any) => {
    const game: any = await upsertGame(raw);
    if (raw.status !== 'scheduled' || !raw.candidates?.length || new Date(raw.kickoff) <= new Date()) return;
    if (await Prediction.exists({ gameId: game._id, systemGenerated: true, horizon })) return;
    const cands = (raw.candidates as EngineCandidate[]).map((c) => shrinkCandidate(sport, toCandidate(game, c))).filter((c) => passesPolicy(sport, c)).filter((c) => !isPaused(settings.pausedMarkets, c.market, game.league));
    if (!cands.length) { skipped++; return; }
    const metaByMarket = new Map(cands.map((c) => [c.market, c.meta]));
    const useAi = aiBudget > 0; if (useAi) aiBudget--;
    const ai = useAi ? await aiSelectForGame(game, raw, cands, horizon) : null;
    if (ai?.skipped && settings.respectSkips) { skipped++; return; }
    const aiControlled = Boolean(ai?.selections.length);
    const picks = (aiControlled ? ai!.selections : fallbackSelection(cands)).map((c) => shrinkCandidate(sport, c)).filter((c) => passesPolicy(sport, c));
    if (!picks.length) { skipped++; return; }
    if (aiControlled) aiGames++; else fallback++;
    for (const c of picks) {
      pending.push({ gameId: String(game._id), day: iso(new Date(raw.kickoff)), score: c.probability * 100 + c.confidence / 10, pick: () => Prediction.create({ sport, gameId: game._id, fixture: `${game.away.name} @ ${game.home.name}`, league: game.league, prediction: c.market, odds: c.odds, oddsSource: c.oddsSource,
        isPremium: c.premium, confidence: round(c.confidence, 1), analysis: c.analysis, status: 'published', publishedAt: new Date(), systemGenerated: true, source: 'sports-engine',
        modelVersion: aiControlled ? `ai-${sport}-elo-v1` : `${sport}-elo-v1`, modelScore: round(c.probability * 100, 2), expectedValue: round(c.value, 4), modelAgreement: round(c.modelAgreement, 4), horizon,
        selectionMeta: metaByMarket.get(c.market), aiControlled, aiModel: aiControlled ? ai!.model : undefined, aiProbability: c.aiProbability, keyFactors: c.keyFactors?.length ? c.keyFactors : undefined }) });
    }
  });
  // Only the strongest reads per day are published (see pickPolicy.ts).
  for (const p of capPicks(sport, pending)) { await (p.pick as () => Promise<unknown>)(); created++; }
  return { sport, horizon, games: (slate.games || []).length, created, aiGames, skipped, fallback, ratingsSource: slate.ratingsSource, historyGames: slate.historyGames };
}

export function evaluateSportSelection(meta: any, home: number, away: number): 'won' | 'lost' | 'void' | null {
  if (!meta?.type || !Number.isFinite(home) || !Number.isFinite(away)) return null;
  if (meta.type === 'ml') { if (home === away) return 'void'; return (meta.side === 'home') === (home > away) ? 'won' : 'lost'; }
  if (meta.type === 'spread') { const m = (meta.side === 'home' ? home - away : away - home) + Number(meta.line); return m > 0 ? 'won' : m < 0 ? 'lost' : 'void'; }
  if (meta.type === 'total') { const t = home + away, line = Number(meta.line); if (t === line) return 'void'; return (meta.side === 'over') === (t > line) ? 'won' : 'lost'; }
  return null;
}

/** Refresh the last few days of results and settle every published pick on those games (system and tipster). */
export async function settleSport(sport: SportKey) {
  const start = new Date(); start.setUTCDate(start.getUTCDate() - 3);
  const slate = await engine(`/v1/${sport}/slate?start=${iso(start)}&days=4`, 300000);
  let settled = 0;
  for (const raw of slate.games || []) {
    const game: any = await upsertGame(raw);
    if (game.status === 'cancelled' || game.status === 'postponed') {
      const open = await Prediction.find({ gameId: game._id, status: 'published' });
      if (game.status === 'cancelled' || new Date(game.kickoff).getTime() < Date.now() - 48 * 3600000) for (const p of open) { await settlePrediction(p, 'void'); settled++; }
      continue;
    }
    if (game.status !== 'finished') continue;
    const open = await Prediction.find({ gameId: game._id, status: 'published' });
    for (const p of open) {
      const result = evaluateSportSelection(p.selectionMeta, Number(game.homeScore), Number(game.awayScore));
      if (result) { await settlePrediction(p, result); settled++; }
    }
  }
  return { sport, settled };
}

export async function runAllSports(horizons: Array<'daily' | 'weekly'> = ['weekly', 'daily']) {
  const results: any[] = [];
  for (const sport of enabledSports()) {
    for (const h of horizons) {
      try { results.push(await generateSportPredictions(sport, h)); }
      catch (e: any) { results.push({ sport, horizon: h, error: String(e?.message || e) }); }
    }
  }
  return results;
}

import { Match } from '../models/Match';
import { OddsSnapshot } from '../models/OddsSnapshot';
import { Prediction } from '../models/Prediction';
import { AiDecision } from '../models/AiDecision';
import { getAiSettings, type IAiSettings } from '../models/AiSettings';
import { callJsonSchema, openAIConfigured, mapPool } from './openaiClient';
import { fetchFixture } from './providerService';
import type { Candidate } from './predictionEngine';

/**
 * AI decision layer.
 *
 * The statistical ensemble (Dixon-Coles Poisson, Elo, Sportmonks, bookmaker odds) produces a list of
 * priced candidate selections for each match. The AI then reviews those candidates together with
 * realtime context (recent form, head-to-head, odds movement, confirmed lineups, Sportmonks predictions)
 * and decides which selections are published, which are Premium, the final probability (within a
 * guardrail around the ensemble) and the written analysis users see.
 *
 * The AI can only choose from the candidates it is given, so it can never invent a market or a price.
 */

const round = (v: number, d = 2) => Number(v.toFixed(d));
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

export type AiPickOutput = { candidateId: string; tier: 'free' | 'premium'; probability: number; analysis: string; keyFactors: string[] };
export type AiSelectionOutput = { decision: 'publish' | 'skip'; summary: string; picks: AiPickOutput[] };

export const SELECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['decision', 'summary', 'picks'],
  properties: {
    decision: { type: 'string', enum: ['publish', 'skip'] },
    summary: { type: 'string' },
    picks: {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['candidateId', 'tier', 'probability', 'analysis', 'keyFactors'],
        properties: {
          candidateId: { type: 'string' },
          tier: { type: 'string', enum: ['free', 'premium'] },
          probability: { type: 'number' },
          analysis: { type: 'string' },
          keyFactors: { type: 'array', maxItems: 5, items: { type: 'string' } }
        }
      }
    }
  }
} as const;

const SELECTION_SYSTEM = `You are the head football analyst for BraTipsters. You make the final decision on which predictions are published for one match.

You receive:
- "candidates": every priced selection the statistical ensemble produced. Each has an id, market, odds, oddsSource ("bookmaker" or "model-fair"), and model probabilities (ensemble, poisson, elo, sportmonks, market-implied), expected value and model agreement.
- "context": realtime data — recent form for both teams, head-to-head, odds movement, confirmed lineups when available, and league position data when available.

Rules:
1. Only choose candidateIds from the list. Never invent a market or odds.
2. Choose up to {MAX} picks, each on a different market. Normally one "free" pick (the most reliable read of the match) and up to two "premium" picks (stronger value: better odds with a real edge, supported by the context).
3. "probability" is your calibrated probability (0-1) that the selection wins. Start from the ensemble probability and adjust only for evidence in the context (form, injuries/lineups, odds drift, head-to-head). Be honest: most football outcomes are uncertain.
4. Prefer selections where models agree and the context supports them. Avoid correct-score picks unless the evidence is unusually strong. Avoid picks whose odds are below 1.20.
5. Say "skip" (with no picks) when the data is too thin or contradictory to publish anything responsibly — for example no form data for either team and no bookmaker odds.
6. "analysis": 2-4 plain sentences for users explaining why, citing the specific evidence. Never say guaranteed, sure, safe, lock or fixed. No emojis.
7. "keyFactors": 2-5 short evidence bullets (e.g. "Home side unbeaten in 6", "Away price drifted 1.90 → 2.15").
8. "summary": one sentence for the admin audit log describing your overall read of the match.`;

/** Applies the AI output to the ensemble candidates with guardrails. Pure function, easy to test. */
export function applyAiSelection(
  candidates: Candidate[],
  idMap: Map<string, Candidate>,
  output: AiSelectionOutput,
  opts: { maxPicks: number; maxShift: number }
): { selections: Candidate[]; rejected: Array<{ candidateId: string; reason: string }>; skipped: boolean } {
  const rejected: Array<{ candidateId: string; reason: string }> = [];
  if (output.decision === 'skip') return { selections: [], rejected, skipped: true };
  const seen = new Set<string>();
  const selections: Candidate[] = [];
  for (const pick of output.picks || []) {
    if (selections.length >= opts.maxPicks) { rejected.push({ candidateId: pick.candidateId, reason: 'over pick limit' }); continue; }
    const base = idMap.get(pick.candidateId);
    if (!base) { rejected.push({ candidateId: pick.candidateId, reason: 'unknown candidate' }); continue; }
    if (seen.has(base.market)) { rejected.push({ candidateId: pick.candidateId, reason: 'duplicate market' }); continue; }
    if (base.odds < 1.2) { rejected.push({ candidateId: pick.candidateId, reason: 'odds below 1.20' }); continue; }
    seen.add(base.market);
    const aiP = Number.isFinite(Number(pick.probability)) ? Number(pick.probability) : base.probability;
    // Guardrail: the AI may move the ensemble probability by at most maxShift.
    const probability = clamp(clamp(aiP, base.probability - opts.maxShift, base.probability + opts.maxShift), 0.02, 0.97);
    const value = base.oddsSource === 'bookmaker' ? probability * base.odds - 1 : 0;
    const confidence = clamp(50 + probability * 35 + base.modelAgreement * 10 + (value > 0.08 ? 5 : 0), 40, 95);
    let premium = pick.tier === 'premium';
    // Premium must carry real odds; very short prices are always free.
    if (premium && base.odds < 1.45) premium = false;
    selections.push({
      ...base,
      probability,
      value,
      confidence,
      premium,
      analysis: String(pick.analysis || '').trim() || base.analysis,
      keyFactors: (pick.keyFactors || []).map((x) => String(x).trim()).filter(Boolean).slice(0, 5),
      aiProbability: aiP
    });
  }
  // Keep one public pick per match so free users always see a read of the game.
  if (selections.length && selections.every((s) => s.premium)) {
    const lowest = [...selections].sort((a, b) => a.odds - b.odds)[0];
    lowest.premium = false;
  }
  return { selections, rejected, skipped: false };
}

function teamId(t: any) { return String(t?._id || t); }

async function recentForm(team: any, before: Date, limit = 6) {
  const id = teamId(team);
  const rows: any[] = await Match.find({ status: 'finished', kickoff: { $lt: before }, $or: [{ homeTeamId: id }, { awayTeamId: id }] })
    .sort({ kickoff: -1 }).limit(limit)
    .populate('homeTeamId', 'name').populate('awayTeamId', 'name').select('homeTeamId awayTeamId homeScore awayScore kickoff').lean();
  return rows.map((m: any) => {
    const home = teamId(m.homeTeamId) === id;
    const gf = home ? m.homeScore : m.awayScore, ga = home ? m.awayScore : m.homeScore;
    return { date: new Date(m.kickoff).toISOString().slice(0, 10), venue: home ? 'H' : 'A', opponent: (home ? m.awayTeamId?.name : m.homeTeamId?.name) || '?', score: `${gf}-${ga}`, result: gf > ga ? 'W' : gf < ga ? 'L' : 'D' };
  });
}

async function headToHead(match: any, limit = 5) {
  const h = teamId(match.homeTeamId), a = teamId(match.awayTeamId);
  const rows: any[] = await Match.find({ status: 'finished', kickoff: { $lt: new Date(match.kickoff) }, $or: [{ homeTeamId: h, awayTeamId: a }, { homeTeamId: a, awayTeamId: h }] })
    .sort({ kickoff: -1 }).limit(limit).populate('homeTeamId', 'name').populate('awayTeamId', 'name').lean();
  return rows.map((m: any) => ({ date: new Date(m.kickoff).toISOString().slice(0, 10), fixture: `${m.homeTeamId?.name} ${m.homeScore}-${m.awayScore} ${m.awayTeamId?.name}` }));
}

async function oddsMovement(matchId: any) {
  const rows: any[] = await OddsSnapshot.find({ matchId, mode: 'pre-match', movementPct: { $ne: null } })
    .sort({ recordedAt: -1 }).limit(200).select('marketName label value previousValue movementPct bookmakerName recordedAt').lean();
  const seen = new Set<string>();
  return rows
    .filter((o) => { const k = `${o.marketName}:${o.label}`; if (seen.has(k) || !Number.isFinite(Number(o.movementPct))) return false; seen.add(k); return Math.abs(Number(o.movementPct)) >= 3; })
    .sort((x, y) => Math.abs(Number(y.movementPct)) - Math.abs(Number(x.movementPct)))
    .slice(0, 8)
    .map((o) => ({ market: o.marketName, label: o.label, from: o.previousValue, to: o.value, movementPct: round(Number(o.movementPct), 1) }));
}

/** Extracts confirmed starting XIs from a Sportmonks fixture payload (type_id 11 = starting lineup). */
export function lineupsFromRaw(raw: any) {
  const lineups: any[] = Array.isArray(raw?.lineups) ? raw.lineups : [];
  if (!lineups.length) return null;
  const parts: any[] = Array.isArray(raw?.participants) ? raw.participants : [];
  const side = (teamIdValue: any) => parts.find((p) => String(p.id) === String(teamIdValue))?.meta?.location || 'unknown';
  const out: Record<string, string[]> = {};
  for (const l of lineups) {
    if (Number(l.type_id) !== 11) continue;
    const key = side(l.team_id);
    (out[key] ||= []).push(String(l.player_name || l.player?.display_name || l.player?.name || '').trim());
  }
  return Object.keys(out).length ? out : null;
}

function sportmonksPredictionsSummary(raw: any) {
  const rows: any[] = Array.isArray(raw?.predictions) ? raw.predictions : [];
  return rows.slice(0, 8).map((r) => ({ type: r?.type?.name || r?.type?.developer_name, values: r?.predictions })).filter((x) => x.type);
}

export async function buildMatchContext(match: any, raw: any) {
  const kickoff = new Date(match.kickoff);
  const [homeForm, awayForm, h2h, movement] = await Promise.all([
    recentForm(match.homeTeamId, kickoff), recentForm(match.awayTeamId, kickoff), headToHead(match), oddsMovement(match._id)
  ]);
  return {
    fixture: `${match.homeTeamId?.name || 'Home'} vs ${match.awayTeamId?.name || 'Away'}`,
    league: match.leagueId?.name || '',
    kickoff: kickoff.toISOString(),
    homeForm, awayForm, headToHead: h2h, oddsMovement: movement,
    lineups: lineupsFromRaw(raw),
    sportmonksPredictions: sportmonksPredictionsSummary(raw),
    dataQuality: { homeGames: homeForm.length, awayGames: awayForm.length, h2hGames: h2h.length }
  };
}

function candidatePayload(candidates: Candidate[]) {
  const idMap = new Map<string, Candidate>();
  const list = candidates.slice(0, 14).map((c, i) => {
    const id = `c${i + 1}`;
    idMap.set(id, c);
    return {
      id, market: c.market, odds: c.odds, oddsSource: c.oddsSource,
      ensembleProbability: round(c.probability, 3),
      poisson: round(c.modelScores.poisson, 3), elo: round(c.modelScores.elo, 3),
      sportmonks: c.modelScores.sportmonks ? round(c.modelScores.sportmonks, 3) : null,
      marketImplied: c.oddsSource === 'bookmaker' ? round(c.implied, 3) : null,
      expectedValue: round(c.value, 3), modelAgreement: round(c.modelAgreement, 2), ensembleSuggestsPremium: c.premium
    };
  });
  return { list, idMap };
}

export type AiSelectResult = { selections: Candidate[]; model: string; skipped: boolean } | null;

/**
 * Asks the AI to choose the published selections for one match. Returns null when the AI is disabled,
 * not configured, or failed — callers then fall back to the ensemble selection.
 */
const inFlight = new Map<string, Promise<AiSelectResult>>();

/** De-duplicates concurrent AI calls for the same match (e.g. many users opening one match page). */
export function aiSelectForMatch(match: any, candidates: Candidate[], raw: any, horizon: 'daily' | 'weekly', settings?: IAiSettings): Promise<AiSelectResult> {
  const key = String(match._id);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const run = aiSelectForMatchUncached(match, candidates, raw, horizon, settings).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function aiSelectForMatchUncached(match: any, candidates: Candidate[], raw: any, horizon: 'daily' | 'weekly', settings?: IAiSettings): Promise<AiSelectResult> {
  const cfg = settings || await getAiSettings();
  if (!cfg.enabled || !openAIConfigured() || !candidates.length) return null;
  const fixture = `${match.homeTeamId?.name || 'Home'} vs ${match.awayTeamId?.name || 'Away'}`;
  const { list, idMap } = candidatePayload(candidates);

  // Re-use a recent decision for this match (daily and weekly runs share one AI call).
  if (cfg.cacheHours > 0) {
    const since = new Date(Date.now() - cfg.cacheHours * 3600000);
    const cached: any = await AiDecision.findOne({ matchId: match._id, kind: 'selection', status: { $in: ['decided', 'skipped'] }, createdAt: { $gte: since } }).sort({ createdAt: -1 }).lean();
    if (cached) {
      if (cached.status === 'skipped') return { selections: [], model: cached.aiModel, skipped: true };
      const byMarket = new Map(candidates.map((c) => [c.market, c]));
      const selections = (cached.picks || []).map((p: any) => {
        const base = byMarket.get(p.market); if (!base) return null;
        return { ...base, probability: p.probability, confidence: p.confidence, premium: p.tier === 'premium', analysis: p.analysis, keyFactors: p.keyFactors, aiProbability: p.probability, value: base.oddsSource === 'bookmaker' ? p.probability * base.odds - 1 : 0 } as Candidate;
      }).filter(Boolean) as Candidate[];
      if (selections.length) return { selections, model: cached.aiModel, skipped: false };
    }
  }

  try {
    const context = await buildMatchContext(match, raw);
    const result = await callJsonSchema<AiSelectionOutput>({
      model: cfg.aiModel || undefined,
      system: SELECTION_SYSTEM.replace('{MAX}', String(cfg.maxPicksPerMatch)),
      user: { horizon, context, candidates: list },
      schemaName: 'match_prediction_decision',
      schema: SELECTION_SCHEMA as any
    });
    const applied = applyAiSelection(candidates, idMap, result.data, { maxPicks: cfg.maxPicksPerMatch, maxShift: cfg.maxProbabilityShift });
    const status = applied.skipped || !applied.selections.length ? 'skipped' : 'decided';
    const idByMarket = new Map([...idMap.entries()].map(([id, c]) => [c.market, id]));
    await AiDecision.create({
      matchId: match._id, fixture, horizon, kind: 'selection', status, aiModel: result.model, summary: result.data.summary,
      picks: applied.selections.map((s) => ({ candidateId: idByMarket.get(s.market) || '', market: s.market, tier: s.premium ? 'premium' : 'free', confidence: round(s.confidence, 1), probability: round(s.probability, 4), analysis: s.analysis, keyFactors: s.keyFactors || [] })),
      rejected: applied.rejected, candidateCount: list.length, usage: result.usage
    });
    return { selections: applied.selections, model: result.model, skipped: status === 'skipped' };
  } catch (error: any) {
    await AiDecision.create({ matchId: match._id, fixture, horizon, kind: 'selection', status: 'failed', candidateCount: list.length, error: String(error?.message || error).slice(0, 500) }).catch(() => {});
    console.error(`AI selection failed for ${fixture}:`, error?.message || error);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Pre-kickoff lineup check: once lineups are confirmed, the AI reviews each published AI pick.
// It never changes the selection (users may already have acted on it); it can confirm it, or flag
// caution and lower the displayed confidence.
// ---------------------------------------------------------------------------

const LINEUP_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['reviews'],
  properties: {
    reviews: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['predictionId', 'verdict', 'note', 'probability'],
        properties: { predictionId: { type: 'string' }, verdict: { type: 'string', enum: ['confirmed', 'caution'] }, note: { type: 'string' }, probability: { type: 'number' } }
      }
    }
  }
} as const;

const LINEUP_SYSTEM = `You review published football predictions shortly before kickoff, now that starting lineups are confirmed.
For each prediction, compare the confirmed lineups and latest odds movement against the original reasoning.
- "confirmed" when nothing material changed.
- "caution" when key players are missing, the lineup is heavily rotated, or the market has moved strongly against the selection.
"probability" is your updated probability (0-1) that the selection wins. "note" is one short sentence for users citing the specific change (or "Lineups confirmed; no material change."). Never use the words guaranteed, sure, safe or lock.`;

export async function runLineupChecks() {
  const cfg = await getAiSettings();
  if (!cfg.enabled || !cfg.lineupCheckEnabled || !openAIConfigured()) return { checked: 0 };
  const now = Date.now();
  const matches: any[] = await Match.find({ status: 'scheduled', kickoff: { $gte: new Date(now + 10 * 60000), $lte: new Date(now + 75 * 60000) }, externalId: { $exists: true } })
    .populate('homeTeamId', 'name').populate('awayTeamId', 'name').populate('leagueId', 'name').limit(60).lean();
  let checked = 0;
  await mapPool(matches, Math.min(cfg.concurrency, 4), async (match) => {
    const preds: any[] = await Prediction.find({ matchId: match._id, aiControlled: true, status: 'published', 'aiReview.checkedAt': { $exists: false } }).lean();
    if (!preds.length) return;
    let raw: any = null;
    try { raw = (await fetchFixture(String(match.externalId)))?.data || null; } catch { return; }
    const lineups = lineupsFromRaw(raw);
    if (!lineups) return; // Not announced yet; try again on the next run.
    try {
      const movement = await oddsMovement(match._id);
      const result = await callJsonSchema<{ reviews: Array<{ predictionId: string; verdict: 'confirmed' | 'caution'; note: string; probability: number }> }>({
        model: cfg.aiModel || undefined, system: LINEUP_SYSTEM, schemaName: 'lineup_review', schema: LINEUP_SCHEMA as any,
        user: {
          fixture: `${match.homeTeamId?.name} vs ${match.awayTeamId?.name}`, league: match.leagueId?.name, lineups, oddsMovement: movement,
          predictions: preds.map((p) => ({ predictionId: String(p._id), selection: p.prediction, odds: p.odds, probability: p.aiProbability ?? (p.modelScore ?? 50) / 100, analysis: p.analysis, keyFactors: p.keyFactors || [] }))
        }
      });
      for (const review of result.data.reviews || []) {
        const p = preds.find((x) => String(x._id) === review.predictionId); if (!p) continue;
        const update: any = { aiReview: { verdict: review.verdict, note: String(review.note || '').slice(0, 300), checkedAt: new Date(), previousConfidence: p.confidence } };
        if (review.verdict === 'caution' && Number.isFinite(review.probability)) {
          const newConfidence = clamp(50 + clamp(review.probability, 0.02, 0.97) * 35 + Number(p.modelAgreement || 0) * 10, 40, 95);
          if (newConfidence < Number(p.confidence || 100)) update.confidence = round(newConfidence, 1); // Only ever lower confidence.
        }
        await Prediction.updateOne({ _id: p._id }, { $set: update });
        checked++;
      }
      await AiDecision.create({ matchId: match._id, fixture: `${match.homeTeamId?.name} vs ${match.awayTeamId?.name}`, kind: 'lineup-check', status: 'decided', aiModel: result.model, summary: (result.data.reviews || []).map((r) => `${r.verdict}: ${r.note}`).join(' | ').slice(0, 1000), candidateCount: preds.length, usage: result.usage });
    } catch (error: any) {
      await AiDecision.create({ matchId: match._id, fixture: `${match.homeTeamId?.name} vs ${match.awayTeamId?.name}`, kind: 'lineup-check', status: 'failed', candidateCount: preds.length, error: String(error?.message || error).slice(0, 500) }).catch(() => {});
    }
  });
  return { checked };
}

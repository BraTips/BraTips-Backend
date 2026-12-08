import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { env } from '../config/env';
import { User } from '../models/User';
import { TipsterProfile } from '../models/TipsterProfile';
import { TipsterFollow } from '../models/TipsterFollow';
import { Prediction } from '../models/Prediction';
import { AiDecision } from '../models/AiDecision';
import { getAiSettings } from '../models/AiSettings';
import { callJsonSchema, openAIConfigured } from './openaiClient';
import { notifyMany } from './notificationService';

/**
 * AI tipsters: AI-run tipster accounts that publish their own daily picks and compete on the same
 * leaderboards as human tipsters. They are always labelled as AI on their profile, and they are
 * excluded from the monthly cash reward pool (see rewardService.calculateRewardPeriod).
 *
 * Each persona picks from the day's model-priced, AI-reviewed selections according to its own style,
 * then writes its picks in its own voice. Its record is settled exactly like a human tipster's.
 */

type Persona = {
  key: string; username: string; name: string; sports: Array<'football' | 'nba' | 'nfl' | 'mlb' | 'nhl' | 'tennis' | 'mma'>;
  bio: string; expertise: string[]; picksPerDay: number; minOdds: number; maxOdds: number;
  marketFilter?: RegExp; rank: 'value' | 'probability' | 'balanced'; premiumFromOdds?: number; style: string;
};

export const PERSONAS: Persona[] = [
  { key: 'value-hunter', username: 'BraAI_ValueHunter', name: 'BraAI Value Hunter', sports: ['football'], picksPerDay: 3, minOdds: 1.8, maxOdds: 4.5, rank: 'value', premiumFromOdds: 2.2,
    bio: 'AI tipster. Hunts football prices the bookmakers have set too long, using the BraTips model and live market moves.', expertise: ['Football', 'Value betting'],
    style: 'Bold but disciplined value hunter. Prefers odds of 1.80 to 4.50 where the model shows a clear edge over the market price.' },
  { key: 'banker', username: 'BraAI_Banker', name: 'BraAI Banker', sports: ['football'], picksPerDay: 3, minOdds: 1.25, maxOdds: 1.8, rank: 'probability',
    bio: 'AI tipster. Low-variance football selections with the strongest model agreement.', expertise: ['Football', 'Low risk'],
    style: 'Careful and conservative. Wants the highest-probability selections at short prices, avoids anything the models disagree on.' },
  { key: 'goals-lab', username: 'BraAI_GoalsLab', name: 'BraAI Goals Lab', sports: ['football'], picksPerDay: 3, minOdds: 1.4, maxOdds: 3.2, rank: 'balanced', marketFilter: /over|under|btts|goals|to score|clean sheet/i,
    bio: 'AI tipster. Goals markets only: totals, both teams to score and team goals, driven by the Dixon-Coles goal model.', expertise: ['Football', 'Goals markets'],
    style: 'Goals specialist. Only total goals, both-teams-to-score and team-goals markets.' },
  { key: 'hoops', username: 'BraAI_Hoops', name: 'BraAI Hoops', sports: ['nba'], picksPerDay: 3, minOdds: 1.4, maxOdds: 3.5, rank: 'balanced', premiumFromOdds: 2.0,
    bio: 'AI tipster for the NBA: moneylines, spreads and totals from Elo and scoring-pace projections.', expertise: ['NBA', 'Basketball'],
    style: 'NBA analyst. Balances spreads, totals and moneylines; leans on Elo, pace and recent form.' },
  { key: 'gridiron', username: 'BraAI_Gridiron', name: 'BraAI Gridiron', sports: ['nfl'], picksPerDay: 2, minOdds: 1.5, maxOdds: 3.5, rank: 'value', premiumFromOdds: 2.0,
    bio: 'AI tipster for the NFL, built on nflverse data, Elo ratings and market lines.', expertise: ['NFL', 'American football'],
    style: 'NFL analyst. Few, high-conviction picks on spreads and totals.' },
  { key: 'diamond', username: 'BraAI_Diamond', name: 'BraAI Diamond', sports: ['mlb'], picksPerDay: 3, minOdds: 1.5, maxOdds: 3.0, rank: 'balanced', premiumFromOdds: 2.1,
    bio: 'AI tipster for MLB: moneylines, run lines and totals from Elo and run-scoring projections.', expertise: ['MLB', 'Baseball'],
    style: 'Baseball analyst. Prefers moneyline underdogs with an edge and well-priced totals.' },
  { key: 'frost', username: 'BraAI_Frost', name: 'BraAI Frost', sports: ['nhl'], picksPerDay: 3, minOdds: 1.5, maxOdds: 3.2, rank: 'balanced', premiumFromOdds: 2.1,
    bio: 'AI tipster for the NHL: moneylines, puck lines and totals from Elo and goal-scoring projections.', expertise: ['NHL', 'Ice hockey'],
    style: 'Hockey analyst. Looks for well-priced totals and puck-line value; goals are rare, so it is selective.' },
  { key: 'ace', username: 'BraAI_Ace', name: 'BraAI Ace', sports: ['tennis'], picksPerDay: 3, minOdds: 1.4, maxOdds: 3.0, rank: 'balanced', premiumFromOdds: 2.0,
    bio: 'AI tipster for ATP and WTA tennis: match winners from Elo ratings with court-surface adjustments.', expertise: ['Tennis', 'ATP', 'WTA'],
    style: 'Tennis analyst. Match winners only, with a lean toward players whose surface record backs the rating.' },
  { key: 'octagon', username: 'BraAI_Octagon', name: 'BraAI Octagon', sports: ['mma'], picksPerDay: 2, minOdds: 1.4, maxOdds: 3.2, rank: 'value', premiumFromOdds: 2.0,
    bio: 'AI tipster for UFC: fight winners from Elo ratings built on past results.', expertise: ['UFC', 'MMA'],
    style: 'MMA analyst. Few, careful picks: fights are volatile, so it avoids thin data and short prices.' }
];

export async function ensureAiTipsters() {
  if (env.AI_TIPSTERS_ENABLED === 'false') return [];
  const out: any[] = [];
  for (const p of PERSONAS) {
    const email = `${p.key}@ai-tipsters.bratips.invalid`;
    let user: any = await User.findOne({ email });
    if (!user) user = await User.create({ email, name: p.name, role: 'tipster', status: 'active', passwordHash: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10) });
    const profile = await TipsterProfile.findOneAndUpdate({ userId: user._id },
      { $set: { username: p.username, bio: p.bio, expertise: p.expertise, isAi: true, aiPersona: p.key, active: true, country: 'AI' } },
      { upsert: true, new: true, setDefaultsOnInsert: true });
    out.push({ persona: p.key, userId: String(user._id), username: profile.username });
  }
  return out;
}

const round = (v: number, d = 2) => Number(v.toFixed(d));

/** Today's (next 36h) model selections that a persona can choose from. */
async function poolFor(p: Persona) {
  const now = new Date(), end = new Date(now.getTime() + 36 * 3600000);
  const rows: any[] = await Prediction.find({ systemGenerated: true, status: 'published', horizon: 'daily', ...(p.sports.includes('football') ? { $or: [{ sport: { $in: p.sports } }, { sport: { $exists: false } }] } : { sport: { $in: p.sports } }), odds: { $gte: p.minOdds, $lte: p.maxOdds } })
    .populate('matchId', 'kickoff status').populate('gameId', 'kickoff status').sort({ createdAt: -1 }).limit(400).lean();
  const seen = new Set<string>();
  return rows.filter((r) => {
    const ko = new Date(r.matchId?.kickoff || r.gameId?.kickoff || 0);
    const key = `${r.matchId?._id || r.gameId?._id}:${r.prediction}`;
    if (ko <= now || ko > end || seen.has(key)) return false;
    if (p.marketFilter && !p.marketFilter.test(r.prediction)) return false;
    seen.add(key); return true;
  });
}

function rankPool(p: Persona, pool: any[]) {
  const score = (r: any) => {
    const prob = Number(r.modelScore || 0) / 100, ev = Number(r.expectedValue || 0), agree = Number(r.modelAgreement || 0);
    if (p.rank === 'value') return ev * 3 + prob * 0.5 + agree * 0.2;
    if (p.rank === 'probability') return prob * 2 + agree * 0.5 + ev * 0.3;
    return prob + ev * 1.5 + agree * 0.3;
  };
  return [...pool].sort((a, b) => score(b) - score(a));
}

const TIPSTER_SCHEMA = { type: 'object', additionalProperties: false, required: ['picks'], properties: { picks: { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['optionId', 'analysis', 'confidence'],
  properties: { optionId: { type: 'string' }, analysis: { type: 'string' }, confidence: { type: 'number' } } } } } } as const;

export async function runAiTipster(p: Persona) {
  const profile: any = await TipsterProfile.findOne({ aiPersona: p.key, isAi: true });
  if (!profile) return { persona: p.key, created: 0, reason: 'profile missing' };
  const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
  const already = await Prediction.countDocuments({ tipsterId: profile.userId, createdAt: { $gte: dayStart } });
  if (already >= p.picksPerDay) return { persona: p.key, created: 0, reason: 'already posted today' };
  const ranked = rankPool(p, await poolFor(p)).slice(0, 25);
  if (!ranked.length) return { persona: p.key, created: 0, reason: 'no eligible selections' };
  const need = p.picksPerDay - already;

  let chosen: Array<{ row: any; analysis: string; confidence: number }> = [];
  const settings = await getAiSettings();
  if (settings.enabled && openAIConfigured()) {
    const options = ranked.map((r, i) => ({ optionId: `o${i + 1}`, sport: r.sport, fixture: r.fixture, league: r.league, selection: r.prediction, odds: r.odds, modelProbability: round(Number(r.modelScore || 0) / 100, 3), expectedValue: r.expectedValue, modelAgreement: r.modelAgreement, analystNotes: r.analysis, keyFactors: r.keyFactors }));
    try {
      const res = await callJsonSchema<{ picks: Array<{ optionId: string; analysis: string; confidence: number }> }>({
        model: settings.aiModel || undefined, schemaName: 'ai_tipster_picks', schema: TIPSTER_SCHEMA as any,
        system: `You are "${p.name}", an AI tipster on BraTipsters competing on the public leaderboard with human tipsters. Your style: ${p.style}
Choose exactly ${need} options (different fixtures) that best fit your style and give you the best long-run record. Only use optionIds from the list.
For each, write "analysis" in your own voice (2-3 sentences, first person, cite the evidence) and a "confidence" 40-90. Never say guaranteed, sure, safe, lock or fixed. No emojis.`,
        user: { date: new Date().toISOString().slice(0, 10), options }
      });
      const byId = new Map(options.map((o, i) => [o.optionId, ranked[i]]));
      const fixtures = new Set<string>();
      for (const pick of res.data.picks || []) {
        const row = byId.get(pick.optionId); if (!row || fixtures.has(row.fixture)) continue;
        fixtures.add(row.fixture); chosen.push({ row, analysis: String(pick.analysis || '').trim(), confidence: Math.max(40, Math.min(90, Number(pick.confidence) || 60)) });
        if (chosen.length >= need) break;
      }
      await AiDecision.create({ kind: 'tipster', status: chosen.length ? 'decided' : 'skipped', sport: p.sports[0], fixture: p.username, aiModel: res.model, summary: `${p.name} picked ${chosen.map((c) => `${c.row.fixture}: ${c.row.prediction}`).join('; ')}`, candidateCount: options.length, usage: res.usage });
    } catch (e: any) {
      await AiDecision.create({ kind: 'tipster', status: 'failed', sport: p.sports[0], fixture: p.username, candidateCount: ranked.length, error: String(e?.message || e).slice(0, 500) }).catch(() => {});
    }
  }
  if (!chosen.length) {
    const fixtures = new Set<string>();
    for (const row of ranked) { if (fixtures.has(row.fixture)) continue; fixtures.add(row.fixture); chosen.push({ row, analysis: row.analysis, confidence: row.confidence || 60 }); if (chosen.length >= need) break; }
  }

  let created = 0;
  for (const c of chosen) {
    const r = c.row;
    const exists = await Prediction.exists({ tipsterId: profile.userId, prediction: r.prediction, ...(r.matchId ? { matchId: r.matchId._id } : { gameId: r.gameId?._id }) });
    if (exists) continue;
    const doc = await Prediction.create({ tipsterId: profile.userId, sport: r.sport, matchId: r.matchId?._id, gameId: r.gameId?._id, fixture: r.fixture, league: r.league, prediction: r.prediction, odds: r.odds, oddsSource: r.oddsSource,
      isPremium: Boolean(p.premiumFromOdds && r.odds >= p.premiumFromOdds), confidence: round(c.confidence, 1), analysis: c.analysis, status: 'published', publishedAt: new Date(),
      systemGenerated: false, source: 'ai-tipster', modelVersion: `ai-tipster:${p.key}`, modelScore: r.modelScore, expectedValue: r.expectedValue, modelAgreement: r.modelAgreement,
      selectionMeta: r.selectionMeta, aiControlled: true, keyFactors: r.keyFactors });
    created++;
    const followers = await TipsterFollow.find({ tipsterId: profile.userId }).select('userId');
    await notifyMany(followers.map((f: any) => f.userId), { type: 'follow', title: `New pick from ${p.username}`, message: `${doc.fixture}: a new AI tipster prediction is available.`, link: '/picks' }).catch(() => {});
  }
  return { persona: p.key, created };
}

export async function runAiTipsters() {
  if (env.AI_TIPSTERS_ENABLED === 'false') return [];
  await ensureAiTipsters();
  const results: any[] = [];
  for (const p of PERSONAS) { try { results.push(await runAiTipster(p)); } catch (e: any) { results.push({ persona: p.key, error: String(e?.message || e) }); } }
  return results;
}

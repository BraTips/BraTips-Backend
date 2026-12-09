import type { Candidate } from './predictionEngine';

/**
 * Publishing rules per sport. Hockey, tennis and UFC are close to coin flips, so the model's probability is shrunk
 * toward 50% before anything is published and only the strongest moneyline reads go out, a few per day.
 * Rules are plain data so they are easy to tune after the per-sport record shows how each sport really performs.
 */
export interface SportPolicy {
  markets: Array<'ml' | 'spread' | 'total'>;   // allowed selection types
  minProbability: number;                       // after shrinking
  minAgreement: number;                         // Elo and scoring models must roughly agree
  shrink: number;                               // 1 = trust the model, 0.7 = pull 30% of the way to 50%
  maxPerDay: number;                            // published picks per kickoff day
  onePerGame: boolean;
}

export const POLICIES: Record<string, SportPolicy> = {
  nba: { markets: ['ml', 'spread', 'total'], minProbability: 0.55, minAgreement: 0.4, shrink: 1, maxPerDay: 10, onePerGame: false },
  nfl: { markets: ['ml', 'spread', 'total'], minProbability: 0.55, minAgreement: 0.4, shrink: 1, maxPerDay: 10, onePerGame: false },
  mlb: { markets: ['ml', 'total'], minProbability: 0.57, minAgreement: 0.5, shrink: 0.85, maxPerDay: 6, onePerGame: true },
  nhl: { markets: ['ml'], minProbability: 0.57, minAgreement: 0.6, shrink: 0.75, maxPerDay: 3, onePerGame: true },
  tennis: { markets: ['ml'], minProbability: 0.62, minAgreement: 0.6, shrink: 0.85, maxPerDay: 3, onePerGame: true },
  mma: { markets: ['ml'], minProbability: 0.64, minAgreement: 0.5, shrink: 0.7, maxPerDay: 2, onePerGame: true },
};

export const policyFor = (sport: string): SportPolicy | undefined => POLICIES[sport];

/** Pulls a probability toward 50% and, for bookmaker prices, recomputes the value from the shrunken number. */
export function shrinkCandidate<T extends { probability: number; odds: number; oddsSource: string; value: number; confidence: number }>(sport: string, c: T): T {
  const pol = policyFor(sport);
  if (!pol || pol.shrink >= 1) return c;
  const probability = 0.5 + (c.probability - 0.5) * pol.shrink;
  const value = c.oddsSource === 'bookmaker' ? probability * c.odds - 1 : 0;
  const confidence = Math.min(c.confidence, Math.max(40, 50 + probability * 35 + (value > 0.08 ? 5 : 0)));
  return { ...c, probability, value, confidence };
}

/** True when a (shrunken) candidate may be published at all. */
export function passesPolicy(sport: string, c: Pick<Candidate, 'probability' | 'modelAgreement'> & { meta?: any }): boolean {
  const pol = policyFor(sport);
  if (!pol) return true;
  const type = c.meta?.type as 'ml' | 'spread' | 'total' | undefined;
  if (type && !pol.markets.includes(type)) return false;
  return c.probability >= pol.minProbability && c.modelAgreement >= pol.minAgreement;
}

export interface Pending { gameId: string; day: string; score: number; pick: any }

/** Keeps the best picks per kickoff day, and one per game where the policy says so. */
export function capPicks(sport: string, pending: Pending[]): Pending[] {
  const pol = policyFor(sport);
  if (!pol) return pending;
  const sorted = [...pending].sort((a, b) => b.score - a.score);
  const perDay = new Map<string, number>(), seenGame = new Set<string>(), out: Pending[] = [];
  for (const p of sorted) {
    if (pol.onePerGame && seenGame.has(p.gameId)) continue;
    if ((perDay.get(p.day) || 0) >= pol.maxPerDay) continue;
    perDay.set(p.day, (perDay.get(p.day) || 0) + 1); seenGame.add(p.gameId); out.push(p);
  }
  return out;
}

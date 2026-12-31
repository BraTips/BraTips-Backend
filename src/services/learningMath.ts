/**
 * Learns how to correct the engine's probabilities from settled picks. Pure functions, no database.
 *
 * learned = sigmoid( L + w0 + w1*L + w2*(M - L) )   L = logit(engine probability), M = logit(1 / bookmaker odds), 0 when there was no real price
 *   w0: picks win more or less often than claimed   w1: too bold or too timid   w2: how far to lean toward the bookmaker
 * All weights at 0 is the engine unchanged, and the penalty pulls toward 0, so a little data can only make a small correction.
 */
export type Row = { p: number; market?: number; won: boolean; eventId: string; publishedAt: number; resultAt: number };
export const IDENTITY = [0, 0, 0];
const PENALTY = 8, MIN_TRAIN = 150;

const clip = (p: number) => Math.min(0.99, Math.max(0.01, p));
const logit = (p: number) => Math.log(clip(p) / (1 - clip(p)));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const features = (p: number, market?: number) => { const l = logit(p); return [1, l, market ? logit(market) - l : 0]; };

export function applyWeights(w: number[], p: number, market?: number) {
  const x = features(p, market);
  return clip(sigmoid(x[1] + w[0] * x[0] + w[1] * x[1] + w[2] * x[2]));
}
export const logLoss = (p: number, won: boolean) => -Math.log(won ? clip(p) : 1 - clip(p));
export const mean = (xs: number[]) => (xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : NaN);

/** Solves the 3x3 system A x = b (A is positive definite because of the penalty). */
function solve(A: number[][], b: number[]) {
  const m = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < 3; i++) {
    let k = i; for (let r = i + 1; r < 3; r++) if (Math.abs(m[r][i]) > Math.abs(m[k][i])) k = r;
    [m[i], m[k]] = [m[k], m[i]];
    for (let r = 0; r < 3; r++) if (r !== i) { const f = m[r][i] / m[i][i]; for (let c = i; c < 4; c++) m[r][c] -= f * m[i][c]; }
  }
  return m.map((r, i) => r[3] / r[i]);
}

export function train(rows: Row[]): number[] | null {
  if (rows.length < MIN_TRAIN) return null;
  const X = rows.map((r) => features(r.p, r.market));
  let w = [...IDENTITY];
  for (let step = 0; step < 50; step++) {
    const g = w.map((v) => -PENALTY * v), H = [0, 1, 2].map((i) => [0, 1, 2].map((j) => (i === j ? PENALTY : 0)));
    for (let n = 0; n < rows.length; n++) {
      const x = X[n], q = sigmoid(x[1] + w[0] * x[0] + w[1] * x[1] + w[2] * x[2]), e = (rows[n].won ? 1 : 0) - q, v = q * (1 - q);
      for (let i = 0; i < 3; i++) { g[i] += e * x[i]; for (let j = 0; j < 3; j++) H[i][j] += v * x[i] * x[j]; }
    }
    const d = solve(H, g).map((v) => Math.max(-1, Math.min(1, v)));
    w = w.map((v, i) => v + d[i]);
    if (d.every((v) => Math.abs(v) < 1e-8)) break;
  }
  return w.every(Number.isFinite) ? w : null;
}

/** Forward in time only: each block is predicted from picks whose result was already known when the block was published. */
export function backtest(rows: Row[], blocks = 5) {
  const sorted = [...rows].sort((a, b) => a.publishedAt - b.publishedAt), start = Math.floor(sorted.length / 2), size = Math.ceil((sorted.length - start) / blocks);
  const current: number[] = [], learned: number[] = [];
  for (let i = start; i < sorted.length; i += size) {
    const block = sorted.slice(i, i + size), w = train(sorted.filter((r) => r.resultAt < block[0].publishedAt));
    if (!w) continue;
    for (const r of block) { current.push(logLoss(r.p, r.won)); learned.push(logLoss(applyWeights(w, r.p, r.market), r.won)); }
  }
  return current.length ? { picks: current.length, current: mean(current), learned: mean(learned) } : undefined;
}

export type Scored = { current: number; learned: number; market?: number; won: boolean; eventId: string };
export const MIN_TRIAL_EVENTS = 200;
export type Verdict = 'collecting' | 'not-better' | 'ready';

/** Fixed-seed generator so the same data always gives the same verdict. */
function random(seed: number) { return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/**
 * Judges the hidden trial. "ready" needs 200 matches and an improvement that holds in 99% of resamples.
 * Whole matches are resampled because several picks on one match win and lose together.
 */
export function judge(rows: Scored[]) {
  const events = new Map<string, { gain: number; n: number }>();
  for (const r of rows) { const e = events.get(r.eventId) || { gain: 0, n: 0 }; e.gain += logLoss(r.current, r.won) - logLoss(r.learned, r.won); e.n++; events.set(r.eventId, e); }
  const list = [...events.values()], priced = rows.filter((r) => r.market);
  let worstCase: number | null = null;
  if (list.length >= MIN_TRIAL_EVENTS) {
    const rnd = random(42), gains: number[] = [];
    for (let b = 0; b < 1000; b++) { let g = 0, n = 0; for (let i = 0; i < list.length; i++) { const e = list[Math.floor(rnd() * list.length)]; g += e.gain; n += e.n; } gains.push(g / n); }
    worstCase = gains.sort((a, b) => a - b)[10];
  }
  const verdict: Verdict = worstCase === null ? 'collecting' : worstCase > 0 ? 'ready' : 'not-better';
  const avg = (xs: number[]) => (xs.length ? Number(mean(xs).toFixed(4)) : null);
  return {
    verdict, picks: rows.length, matches: list.length, needed: MIN_TRIAL_EVENTS, worstCaseGain: worstCase === null ? null : Number(worstCase.toFixed(4)),
    won: rows.length ? Number((mean(rows.map((r) => (r.won ? 100 : 0)))).toFixed(1)) : null,
    currentSaid: rows.length ? Number((mean(rows.map((r) => r.current)) * 100).toFixed(1)) : null, learnedSaid: rows.length ? Number((mean(rows.map((r) => r.learned)) * 100).toFixed(1)) : null,
    currentError: avg(rows.map((r) => logLoss(r.current, r.won))), learnedError: avg(rows.map((r) => logLoss(r.learned, r.won))),
    // Same picks for both numbers. The bookmaker's margin is taken off roughly (5%), so treat this as a guide.
    versusMarket: priced.length ? { picks: priced.length, learned: avg(priced.map((r) => logLoss(r.learned, r.won))), market: avg(priced.map((r) => logLoss(r.market! * 0.95, r.won))) } : null
  };
}

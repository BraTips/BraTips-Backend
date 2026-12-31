import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { applyWeights, backtest, judge, train, type Row } from '../src/services/learningMath';
import { marketProbability, recordTrials, trainingRows } from '../src/services/learningService';
import { LearnedModel, LearningTrial } from '../src/models/Learning';
import { Match } from '../src/models/Match';
import { Prediction } from '../src/models/Prediction';
import { SportGame } from '../src/models/SportGame';

function rng(seed: number) { return () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }; }
const lo = (p: number) => Math.log(p / (1 - p)), si = (x: number) => 1 / (1 + Math.exp(-x));
/** boldness 1 = the engine is honest; 2 = it exaggerates how sure it is. */
function world(n: number, boldness: number, seed = 7): Row[] {
  const r = rng(seed);
  return Array.from({ length: n }, (_, i) => { const truth = 0.3 + 0.45 * r(); return { p: si(lo(truth) * boldness), market: r() < 0.5 ? si(lo(truth) + (r() - 0.5) * 0.2) : undefined, won: r() < truth, eventId: `m${i}`, publishedAt: i * 1000, resultAt: i * 1000 + 500 }; });
}
const asTrial = (w: number[], rows: Row[]) => rows.map((r) => ({ current: r.p, learned: applyWeights(w, r.p, r.market), market: r.market, won: r.won, eventId: r.eventId }));

test('identity weights leave the engine unchanged; too little data gives no model', () => {
  for (const p of [0.2, 0.5, 0.83]) assert.ok(Math.abs(applyWeights([0, 0, 0], p, 0.4) - p) < 1e-9);
  assert.equal(train(world(149, 2)), null);
});

test('fixes an engine that exaggerates, on later matches it never saw', () => {
  const rows = world(4000, 2), w = train(rows.slice(0, 2000))!;
  const b = backtest(rows)!; assert.ok(b.learned < b.current - 0.005, JSON.stringify(b));
  const v = judge(asTrial(w, rows.slice(2000))); assert.equal(v.verdict, 'ready', JSON.stringify(v));
});

test('an honest engine is rarely called worse', () => {
  let ready = 0;
  for (let s = 1; s <= 40; s++) { const rows = world(1200, 1, s * 101).map((r) => ({ ...r, market: undefined })); if (judge(asTrial(train(rows.slice(0, 800))!, rows.slice(800))).verdict === 'ready') ready++; }
  assert.ok(ready <= 2, `${ready} of 40`);
});

test('verdict waits for 200 matches, and counts matches, not picks', () => {
  const row = { current: 0.4, learned: 0.6, won: true };
  assert.equal(judge(Array.from({ length: 199 }, (_, i) => ({ ...row, eventId: `${i}` }))).verdict, 'collecting');
  assert.equal(judge(Array.from({ length: 900 }, (_, i) => ({ ...row, eventId: `${i % 100}` }))).verdict, 'collecting');
  assert.equal(judge([]).verdict, 'collecting');
});

test('backtest never trains on results from the future', () => {
  const rows = world(1000, 2).map((r) => ({ ...r, resultAt: 1e12 }));
  assert.equal(backtest(rows), undefined);
});

test('training data: corrected results, no duplicates, no invented prices', () => {
  const base = { prediction: 'Home Win', status: 'won', odds: 2, oddsSource: 'bookmaker', modelScore: 55, matchId: 'm', publishedAt: '2026-12-01', resultAt: '2026-12-02' };
  const m = new Map([['m', { status: 'finished', homeScore: 2, awayScore: 1 }]]);
  assert.equal(trainingRows([base, { ...base }], m).length, 1, 'daily and weekly copy');
  assert.equal(trainingRows([{ ...base, prediction: 'Corners Under 8.5' }, { ...base, prediction: 'Over 3.0 Goals', status: 'lost' }, { ...base, prediction: 'Away Win' }, { ...base, modelScore: undefined }], m).length, 0);
  assert.equal(marketProbability(base), 0.5); assert.equal(marketProbability({ ...base, oddsSource: 'model-fair' }), undefined);
  assert.equal(marketProbability({ ...base, odds: 1.909 }), undefined); assert.ok(marketProbability({ ...base, odds: 1.909, publishedAt: '2027-02-01' }));
});

test('trials are saved only before kickoff and never write to predictions', async (t) => {
  t.after(() => mock.restoreAll());
  const now = new Date('2027-01-10T12:00:00Z'), saved: any[] = [];
  const lean = (v: any): any => { const q: any = { lean: async () => v, select: () => q, sort: () => q, limit: () => q }; return q; };
  mock.method(LearnedModel, 'findOne', (f: any) => lean(f.sport === 'football' ? { version: 'football-x', weights: [0, -0.5, 0] } : null));
  mock.method(Prediction, 'find', () => lean(['m1', 'm2'].map((id) => ({ _id: `p-${id}`, matchId: id, prediction: 'Home Win', odds: 2, oddsSource: 'bookmaker', modelScore: 70, publishedAt: now }))));
  mock.method(LearningTrial, 'find', () => lean([])); mock.method(SportGame, 'find', () => lean([]));
  mock.method(Match, 'find', () => lean([{ _id: 'm1', kickoff: new Date('2027-01-10T15:00:00Z') }, { _id: 'm2', kickoff: new Date('2027-01-10T11:00:00Z') }]));
  mock.method(LearningTrial, 'updateOne', async (_f: any, u: any) => { saved.push(u.$setOnInsert); return { upsertedCount: 1 }; });
  for (const k of ['updateOne', 'updateMany', 'create', 'findOneAndUpdate']) mock.method(Prediction as any, k, () => { throw new Error('must not write'); });
  assert.equal(await recordTrials(now), 1);
  assert.equal(saved[0].eventId, 'm1'); assert.equal(saved[0].current, 0.7); assert.ok(saved[0].learned < 0.7 && saved[0].learned > 0.5);
});

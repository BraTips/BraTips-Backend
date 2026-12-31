import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { audit, correct, formatReport, groupOf } from '../src/services/pastResultsAudit';

const m = (homeScore: number, awayScore: number) => ({ status: 'finished', homeScore, awayScore });
const p = (o: any) => ({ systemGenerated: true, odds: 2, oddsSource: 'bookmaker', matchId: 'm', status: 'won', profit: 1, prediction: 'Home Win', ...o });

test('corrects only the known faults', () => {
  const r = (o: any, match: any = m(2, 1)) => { const c = correct(p(o), match); return [c.after.status, c.after.profit, c.reasons.join(), c.differs]; };
  assert.deepEqual(r({}), ['won', 1, '', false]);
  assert.deepEqual(r({ prediction: 'Corners Under 8.5', oddsSource: 'model-fair', odds: 1.8, profit: 0.8 }), ['void', 0, 'stats', false]);
  assert.deepEqual(r({ prediction: 'Over 3.0 Goals', status: 'lost', profit: -1 }), ['void', 0, 'push', false]);
  assert.deepEqual(r({ prediction: 'Draw No Bet - Home', status: 'void', profit: -1 }, m(1, 1)), ['void', 0, 'voidCharged', false]);
  assert.deepEqual(r({ prediction: 'BTTS - Yes', oddsSource: 'model-fair', odds: 1.7, profit: 0.7 }), ['won', 0, 'inventedOdds', false]);
  assert.deepEqual(r({ status: 'lost', profit: -1 }), ['lost', -1, '', true], 'other differences are only reported');
  assert.deepEqual(r({ gameId: 'g', matchId: undefined, prediction: 'Over 210 Points' }, undefined), ['won', 1, '', false]);
  assert.deepEqual([groupOf({ systemGenerated: true }), groupOf({ seeded: true }), groupOf({ source: 'ai-tipster' }), groupOf({ source: 'tipster' })], ['public', 'seededTipsters', 'aiTipsters', 'humanTipsters']);
});

test('reasons add up to the total change and the report reads clearly', () => {
  const rows = [p({}), p({ status: 'lost', profit: -1, matchId: 'n' }), p({ prediction: 'Corners Under 8.5', odds: 1.8, profit: 0.8 }), p({ prediction: 'BTTS - Yes', oddsSource: 'model-fair', odds: 1.7, profit: 0.7 }), p({ status: 'void', profit: -1 }), { ...p({}), systemGenerated: false, seeded: true }];
  const result = audit(rows, new Map([['m', m(2, 1)], ['n', m(0, 1)]]));
  const g = result.find((x) => x.group === 'public')!;
  assert.equal(g.changed, 3);
  assert.ok(Math.abs(Object.values(g.reasons).reduce((n, r) => n + r.units, 0) - (g.after.profit - g.before.profit)) < 1e-9);
  assert.deepEqual([g.before.won, g.after.won, g.after.void, g.after.profit], [3, 2, 2, 0]);
  const text = formatReport(result, { betsOfDay: 1, accumulatorLegs: 2, seededProfiles: 3 });
  assert.match(text, /Nothing was changed/); assert.match(text, /SEEDED TIPSTERS/); assert.match(text, /3 picks would change/);
  console.log(text);
});

test('the report script never writes', () => {
  const src = readFileSync('src/scripts/reportPastResults.ts', 'utf8');
  assert.doesNotMatch(src, /\.(save|create|insert\w*|update\w*|delete\w*|replace\w*|bulkWrite|findOneAnd\w*|findByIdAnd\w*|aggregate|drop\w*|syncIndexes)\(/);
  assert.match(src, /autoIndex: false, autoCreate: false/);
});

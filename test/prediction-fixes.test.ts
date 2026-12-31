import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMarket, settledUnits } from '../src/services/resultService';
import { oddsRows } from '../src/services/espnFootball';
import { labelType, catalogTypes, probabilityFor, scoreGrid } from '../src/services/predictionEngine';
import { summarise } from '../src/routes/results';

const ft = (homeScore: number, awayScore: number) => ({ status: 'finished', homeScore, awayScore });

test('stats markets are refunded, never settled from goals', () => {
  for (const p of ['Corners Under 8.5', 'Corners Over 8.5', 'Home Corners', 'Over 3.5 Cards']) assert.equal(evaluateMarket(p, ft(2, 1)), 'void', p);
  assert.equal(evaluateMarket('Cardiff Home Win', ft(2, 1)), 'won');
  assert.equal(evaluateMarket('Corners Under 8.5', { status: 'live', homeScore: 0, awayScore: 0 }), null);
});

test('whole lines push; half lines do not', () => {
  assert.equal(evaluateMarket('Over 3 Goals', ft(2, 1)), 'void'); assert.equal(evaluateMarket('Under 3.0 Goals', ft(2, 1)), 'void');
  assert.equal(evaluateMarket('Over 3 Goals', ft(3, 1)), 'won'); assert.equal(evaluateMarket('Under 3 Goals', ft(3, 1)), 'lost');
  assert.equal(evaluateMarket('Over 2.5 Goals', ft(2, 1)), 'won'); assert.equal(evaluateMarket('Under 2.5 Goals', ft(1, 1)), 'won');
  assert.equal(evaluateMarket('Home Over 1 Goals', ft(1, 0)), 'void'); assert.equal(evaluateMarket('Away Under 1.5 Goals', ft(1, 2)), 'lost');
});

test('units: voids are refunded and invented odds earn nothing', () => {
  const real = { odds: 2.1, oddsSource: 'bookmaker' }, made = { odds: 3, oddsSource: 'model-fair' };
  assert.deepEqual(['won', 'lost', 'void'].map((s: any) => settledUnits(real, s).profit), [1.1, -1, 0]);
  assert.deepEqual(['won', 'lost', 'void'].map((s: any) => settledUnits(made, s).profit), [0, 0, 0]);
  assert.equal(settledUnits({ odds: 1.8 }, 'won').profit, 0.8, 'tipster picks without a source keep their odds');
  const s = summarise([{ status: 'won', odds: 2, profit: 1 }, { status: 'lost', odds: 2, profit: -1 }, { status: 'won', odds: 2, profit: 1 }, { status: 'won', odds: 9, profit: 0, unpriced: true }]);
  assert.deepEqual([s.picks, s.priced, s.winRate, s.profit, s.roi, s.avgOdds], [4, 3, 75, 1, 33.33, 2]);
  assert.equal(summarise([{ status: 'won', odds: 9, profit: 0, unpriced: true }]).roi, null);
});

test('missing total prices are left out; real ones, including -110, stay', () => {
  assert.equal(oddsRows('x', [{ overUnder: 2.5 }]).length, 0);
  assert.deepEqual(oddsRows('x', [{ overUnder: 2.5, overOdds: -110 }]).map((r: any) => [r.label, r.value]), [['Over 2.5', 1.909]]);
});

test('engine: no corners, no quarter lines, whole lines leave out the push', () => {
  const total = (label: string) => labelType({ marketName: 'Goals Over/Under', label });
  assert.deepEqual(['Over 2.5', 'Under 3', 'Over 2.25', 'Under 2.75'].map(total), ['over:2.5', 'under:3.0', null, null]);
  assert.equal(labelType({ marketName: 'Corners', label: 'Over 9.5' }), null);
  const mg = { home: 0.45, draw: 0.27, away: 0.28, btts: 0.5, noBtts: 0.5, scores: scoreGrid(1.5, 1.2) };
  assert.ok(!catalogTypes(mg).some((t) => /corner/i.test(t)));
  for (const line of ['3.0', '2.5']) assert.ok(Math.abs(probabilityFor(`over:${line}`, mg) + probabilityFor(`under:${line}`, mg) - 1) < 1e-9, line);
});

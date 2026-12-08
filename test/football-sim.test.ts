import { test } from 'node:test';
import assert from 'node:assert/strict';
import { teamStrengths, gridToScores, blendScores, sumScores, seedFor, scoreForecast } from '../src/services/footballSimService';

const league = { home: 1.5, away: 1.2 };

test('team strengths shrink to average with no history and move with form', () => {
  const none = teamStrengths(undefined, league);
  assert.ok(Math.abs(none.attack - 1) < 1e-9 && Math.abs(none.defence - 1) < 1e-9);
  const hot = teamStrengths({ games: 30, scored: 30 * 2.2, conceded: 30 * 0.8 }, league);
  assert.ok(hot.attack > 1.4 && hot.defence < 0.75);
  const thin = teamStrengths({ games: 2, scored: 6, conceded: 0 }, league);
  assert.ok(thin.attack < hot.attack, 'two games must not look like a full season');
});

test('score grid conversion normalises and validates', () => {
  const grid = Array.from({ length: 81 }, (_, i) => (i === 10 ? 2 : 1));
  const scores = gridToScores(grid);
  assert.equal(scores.length, 81);
  assert.ok(Math.abs(scores.reduce((n, s) => n + s.probability, 0) - 1) < 1e-9);
  assert.throws(() => gridToScores([1, 2, 3]));
});

test('blending score grids keeps a valid distribution and respects the weight', () => {
  const a = gridToScores(Array.from({ length: 81 }, (_, i) => (i === 0 ? 81 : 0)));   // all mass on 0-0
  const b = gridToScores(Array.from({ length: 81 }, (_, i) => (i === 10 ? 81 : 0)));  // all mass on 1-1
  const half = blendScores(a, b, 0.5);
  assert.ok(Math.abs(half.reduce((n, s) => n + s.probability, 0) - 1) < 1e-9);
  assert.ok(Math.abs(sumScores(half, s => s.home === 0 && s.away === 0) - 0.5) < 1e-9);
  assert.deepEqual(blendScores(a, b, 0).map(s => s.probability), a.map(s => s.probability));
  assert.ok(Math.abs(sumScores(blendScores(a, b, 1), s => s.home === 1 && s.away === 1) - 1) < 1e-9);
});

test('seed is deterministic per match and day', () => {
  assert.equal(seedFor('abc', '2026-12-08'), seedFor('abc', '2026-12-08'));
  assert.notEqual(seedFor('abc', '2026-12-08'), seedFor('abc', '2026-12-09'));
});

test('forecast scoring: perfect forecast is zero, wrong confident forecast is worse than a hedge', () => {
  const perfect = scoreForecast({ home: 1, draw: 0, away: 0 }, 'home');
  assert.ok(perfect.rps < 1e-9 && perfect.logLoss < 1e-5);
  const hedge = scoreForecast({ home: 0.4, draw: 0.3, away: 0.3 }, 'away');
  const confidentWrong = scoreForecast({ home: 0.9, draw: 0.05, away: 0.05 }, 'away');
  assert.ok(confidentWrong.logLoss > hedge.logLoss && confidentWrong.rps > hedge.rps);
});

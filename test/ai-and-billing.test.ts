import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { applyAiSelection, lineupsFromRaw } from '../src/services/aiPredictionService';
import { scoreGrid, dixonColesTau } from '../src/services/predictionEngine';
import { verifyPaystackSignature, planForCode } from '../src/services/paystackService';

const cand = (market: string, odds: number, probability: number, extra: any = {}) => ({
  match: {}, market, marketType: market, odds, oddsSource: 'bookmaker' as const, probability, implied: 1 / odds, value: probability * odds - 1,
  confidence: 70, premium: false, modelAgreement: 0.8, analysis: 'ensemble', modelScores: { poisson: probability, elo: probability, sportmonks: 0, market: 1 / odds }, ...extra
});

test('AI picks are limited to known candidates, de-duplicated and guard-railed', () => {
  const c = [cand('Home Win', 1.9, 0.55), cand('Over 2.5 Goals', 2.1, 0.5), cand('BTTS - Yes', 1.15, 0.8)];
  const idMap = new Map(c.map((x, i) => [`c${i + 1}`, x]));
  const out = applyAiSelection(c, idMap, {
    decision: 'publish', summary: 's',
    picks: [
      { candidateId: 'c1', tier: 'free', probability: 0.95, analysis: 'Strong home form', keyFactors: ['W5'] },
      { candidateId: 'c9', tier: 'premium', probability: 0.6, analysis: 'invented', keyFactors: [] },
      { candidateId: 'c1', tier: 'premium', probability: 0.6, analysis: 'dupe', keyFactors: [] },
      { candidateId: 'c3', tier: 'free', probability: 0.8, analysis: 'too short', keyFactors: [] },
      { candidateId: 'c2', tier: 'premium', probability: 0.3, analysis: 'value', keyFactors: ['drift'] }
    ]
  }, { maxPicks: 3, maxShift: 0.12 });
  assert.equal(out.selections.length, 2);
  assert.equal(out.selections[0].market, 'Home Win');
  assert.ok(Math.abs(out.selections[0].probability - 0.67) < 1e-9, 'probability capped at ensemble + 0.12');
  assert.ok(Math.abs(out.selections[1].probability - 0.38) < 1e-9, 'probability floored at ensemble - 0.12');
  assert.equal(out.selections[0].analysis, 'Strong home form');
  assert.deepEqual(out.rejected.map((r) => r.reason), ['unknown candidate', 'duplicate market', 'odds below 1.20']);
  assert.equal(out.selections[1].premium, true);
});

test('AI skip publishes nothing; all-premium output keeps one free pick', () => {
  const c = [cand('Home Win', 1.9, 0.55), cand('Over 2.5 Goals', 2.1, 0.5)];
  const idMap = new Map(c.map((x, i) => [`c${i + 1}`, x]));
  assert.equal(applyAiSelection(c, idMap, { decision: 'skip', summary: '', picks: [] }, { maxPicks: 3, maxShift: 0.1 }).skipped, true);
  const out = applyAiSelection(c, idMap, { decision: 'publish', summary: '', picks: [
    { candidateId: 'c1', tier: 'premium', probability: 0.55, analysis: 'a', keyFactors: [] },
    { candidateId: 'c2', tier: 'premium', probability: 0.5, analysis: 'b', keyFactors: [] }
  ] }, { maxPicks: 3, maxShift: 0.1 });
  assert.equal(out.selections.filter((s) => !s.premium).length, 1);
  assert.equal(out.selections.find((s) => !s.premium)!.market, 'Home Win');
});

test('Premium is refused for very short prices', () => {
  const c = [cand('Double Chance 1X', 1.3, 0.78)];
  const out = applyAiSelection(c, new Map([['c1', c[0]]]), { decision: 'publish', summary: '', picks: [{ candidateId: 'c1', tier: 'premium', probability: 0.78, analysis: 'x', keyFactors: [] }] }, { maxPicks: 3, maxShift: 0.1 });
  assert.equal(out.selections[0].premium, false);
});

test('Dixon-Coles grid is a probability distribution and boosts draws', () => {
  const grid = scoreGrid(1.4, 1.1);
  const total = grid.reduce((n, s) => n + s.probability, 0);
  assert.ok(Math.abs(total - 1) < 1e-9);
  assert.ok(dixonColesTau(0, 0, 1.4, 1.1) > 1 && dixonColesTau(1, 1, 1.4, 1.1) > 1 && dixonColesTau(1, 0, 1.4, 1.1) < 1);
});

test('lineups are parsed per side from Sportmonks payload', () => {
  const raw = { participants: [{ id: 1, meta: { location: 'home' } }, { id: 2, meta: { location: 'away' } }], lineups: [
    { team_id: 1, type_id: 11, player_name: 'A' }, { team_id: 1, type_id: 12, player_name: 'Bench' }, { team_id: 2, type_id: 11, player_name: 'B' }
  ] };
  assert.deepEqual(lineupsFromRaw(raw), { home: ['A'], away: ['B'] });
  assert.equal(lineupsFromRaw({}), null);
});

test('Paystack signature: valid accepted, tampered rejected', () => {
  const secret = 'sk_test_abc';
  const body = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'r1' } }));
  const sig = crypto.createHmac('sha512', secret).update(body).digest('hex');
  assert.equal(verifyPaystackSignature(body, sig, secret).event, 'charge.success');
  assert.throws(() => verifyPaystackSignature(Buffer.from(body.toString().replace('r1', 'r2')), sig, secret), /Invalid Paystack signature/);
  assert.throws(() => verifyPaystackSignature(body, 'short', secret), /Invalid Paystack signature/);
  assert.equal(planForCode(undefined), undefined);
});

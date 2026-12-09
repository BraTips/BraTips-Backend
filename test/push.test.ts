import './setup-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('vapidSubject repairs values web-push would reject', async () => {
  const { vapidSubject } = await import('../src/services/pushService');
  assert.equal(vapidSubject('bratipster'), 'mailto:support@bratipsters.com');
  assert.equal(vapidSubject('me@bratipsters.com'), 'mailto:me@bratipsters.com');
  assert.equal(vapidSubject('bratipsters.com'), 'https://bratipsters.com');
  assert.equal(vapidSubject('mailto:a@b.com'), 'mailto:a@b.com');
});

test('notification audience: public site hides admin housekeeping, Admin app shows it', async () => {
  const { audienceQuery } = await import('../src/models/Notification');
  assert.deepEqual(Object.keys(audienceQuery(undefined, 'admin')), ['$nor']);
  assert.deepEqual(Object.keys(audienceQuery('admin', 'admin')), ['$or']);
  assert.deepEqual(Object.keys(audienceQuery('admin', 'user')), ['$nor']); // scope=admin is ignored for non-admins
});

test('pick policy: hockey publishes few, strong moneyline picks only', async () => {
  const { shrinkCandidate, passesPolicy, capPicks } = await import('../src/services/pickPolicy');
  const base = { probability: 0.7, odds: 1.5, oddsSource: 'model-fair', value: 0, confidence: 85 };
  const s = shrinkCandidate('nhl', base);
  assert.ok(Math.abs(s.probability - 0.65) < 1e-9);
  assert.equal(passesPolicy('nhl', { probability: 0.6, modelAgreement: 0.8, meta: { type: 'total' } }), false);
  assert.equal(passesPolicy('nhl', { probability: 0.55, modelAgreement: 0.8, meta: { type: 'ml' } }), false);
  assert.equal(passesPolicy('nhl', { probability: 0.6, modelAgreement: 0.8, meta: { type: 'ml' } }), true);
  assert.equal(shrinkCandidate('nba', base).probability, 0.7);
  const pend = Array.from({ length: 6 }, (_, i) => ({ gameId: `g${i}`, day: '2026-12-09', score: 60 + i, pick: i }));
  const kept = capPicks('nhl', pend);
  assert.equal(kept.length, 3);
  assert.deepEqual(kept.map((k) => k.pick), [5, 4, 3]);
  assert.equal(capPicks('nhl', [{ gameId: 'a', day: 'd', score: 1, pick: 1 }, { gameId: 'a', day: 'd', score: 2, pick: 2 }]).length, 1);
});

test('tipster sport picks settle through the same selection logic as system picks', async () => {
  const { evaluateSportSelection } = await import('../src/services/multiSportService');
  assert.equal(evaluateSportSelection({ type: 'spread', side: 'home', line: -4.5 }, 110, 104), 'won');
  assert.equal(evaluateSportSelection({ type: 'total', side: 'under', line: 5.5 }, 3, 2), 'won');
  assert.equal(evaluateSportSelection({ type: 'ml', side: 'away' }, 3, 2), 'lost');
});

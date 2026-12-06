import test from 'node:test';
import assert from 'node:assert/strict';

test('slip settlement: lost leg loses, void legs count at 1, open stays open', async () => {
  const { settleSlip } = await import('../src/services/betsService');
  assert.equal(settleSlip([{ odds: 1.5, status: 'won' }, { odds: 2, status: 'lost' }], 10).status, 'lost');
  assert.equal(settleSlip([{ odds: 1.5, status: 'won' }, { odds: 2, status: 'published' }], 10).status, 'open');
  const w = settleSlip([{ odds: 1.5, status: 'won' }, { odds: 2, status: 'void' }, { odds: 2, status: 'won' }], 10);
  assert.deepEqual([w.status, w.returned, w.odds], ['won', 30, 3]);
  assert.deepEqual(settleSlip([{ odds: 1.8, status: 'void' }], 5), { status: 'void', returned: 5, odds: 1 });
});

test('stake limit: raised limit applies only after the delay', async () => {
  const { effectiveLimit } = await import('../src/services/betsService');
  assert.equal(effectiveLimit({ monthlyStakeLimit: 100, pendingStakeLimit: 500, pendingLimitAt: new Date(Date.now() + 3600000) }), 100);
  assert.equal(effectiveLimit({ monthlyStakeLimit: 100, pendingStakeLimit: 500, pendingLimitAt: new Date(Date.now() - 1000) }), 500);
  assert.equal(effectiveLimit({ monthlyStakeLimit: 100, pendingStakeLimit: 0, pendingLimitAt: new Date(Date.now() - 1000) }), null);
});

test('markets: categories and pauses', async () => {
  const { marketCategory, isPaused } = await import('../src/utils/markets');
  assert.equal(marketCategory('Home Win'), 'Match result');
  assert.equal(marketCategory('Draw No Bet Home'), 'Draw no bet');
  assert.equal(marketCategory('Double Chance 1X'), 'Double chance');
  assert.equal(marketCategory('Over 2.5 Goals'), 'Goals and totals');
  assert.equal(marketCategory('Both Teams To Score: Yes'), 'Both teams to score');
  assert.equal(marketCategory('Lakers -4.5'), 'Handicap and spread');
  const pauses = [{ category: 'Both teams to score', league: 'Premier League' }, { category: 'Draw no bet' }];
  assert.equal(isPaused(pauses, 'BTTS Yes', 'Premier League'), true);
  assert.equal(isPaused(pauses, 'BTTS Yes', 'LaLiga'), false);
  assert.equal(isPaused(pauses, 'Draw No Bet Away', 'LaLiga'), true);
  assert.equal(isPaused(pauses, 'Home Win', 'LaLiga'), false);
});

test('results summary maths', async () => {
  const { summarise } = await import('../src/routes/results');
  const s = summarise([{ status: 'won', odds: 2 }, { status: 'lost', odds: 1.8 }, { status: 'void', odds: 1.5 }, { status: 'won', odds: 1.5, profit: 0.5 }]);
  assert.deepEqual([s.picks, s.won, s.lost, s.void, s.winRate, s.profit, s.roi], [4, 2, 1, 1, 66.67, 0.5, 12.5]);
});

test('telegram: invite names map back to users and secrets are stable', async () => {
  const t = await import('../src/services/telegramPremium');
  const id = '64b7f0c2a1b2c3d4e5f60718';
  assert.equal(t.userIdFromInvite(t.inviteName(id)), id);
  assert.equal(t.userIdFromInvite('someone else'), null);
  assert.equal(t.webhookSecret('abc'), t.webhookSecret('abc'));
  assert.notEqual(t.webhookSecret('abc'), t.webhookSecret('abd'));
  assert.equal(t.webhookSecret(''), '');
});

test('pass charges are recognised and need a user, reference and days', async () => {
  const { isPassCharge, applyPassCharge } = await import('../src/services/passService');
  assert.equal(isPassCharge({ metadata: { kind: 'pass' } }), true);
  assert.equal(isPassCharge({ metadata: { plan: 'premium' } }), false);
  assert.equal(await applyPassCharge({ status: 'success', metadata: { kind: 'pass' } }), null);
  await assert.rejects(applyPassCharge({ status: 'success', reference: 'pass_7d_x', amount: 1000, metadata: { kind: 'pass', userId: '64b7f0c2a1b2c3d4e5f60718', days: 7, expectedAmount: 3500 } }), /lower than the pass price/);
});

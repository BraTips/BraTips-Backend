import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { parseSelection, findPrice, stakeFor, checkPick, settleSelection, profitFor, moneyFrom, summarise, buildAlert, runAutoBet } from '../src/services/autoBetService';
import { autoBetSettingsBody } from '../src/routes/autoBetAdmin';
import { AutoBet, AutoBetSettings } from '../src/models/AutoBet';
import { Match } from '../src/models/Match';
import { Prediction } from '../src/models/Prediction';
import { oddsRows } from '../src/services/espnFootball';
import { flattenOdds } from '../src/services/providerService';

const rules = { stakePct: 1, maxStake: 50, maxRiskPct: 5, maxBetsPerDay: 10, minEdge: 0.03, maxEdge: 0.2, minOdds: 1.4, maxOdds: 4, maxOddsDropPct: 3 };
const pick = { oddsSource: 'bookmaker', odds: 2, modelScore: 54 };
const money = { balance: 1000, openStakes: 0, lostToday: 0, betsToday: 0 };

test('only markets with real prices are supported', () => {
  assert.deepEqual(parseSelection('Home Win'), { market: '1x2', side: 'home' });
  assert.deepEqual(parseSelection('Over 2.5 Goals'), { market: 'total', side: 'over', line: 2.5 });
  for (const x of ['Corners Over 8.5', 'BTTS - Yes', 'BTTS + Home Win', 'Home Over 1.5 Goals', 'Correct Score 1-0', 'Double Chance 1X', 'Draw No Bet - Home', 'Over 2.25 Goals']) assert.equal(parseSelection(x), null, x);
});

test('prices match market, side and line; placeholder totals are ignored', () => {
  const rows = flattenOdds({ data: oddsRows('e', [{ provider: { id: 1, name: 'A' }, homeTeamOdds: { moneyLine: '+110' }, awayTeamOdds: { moneyLine: '+200' }, overUnder: 2.5, overOdds: 120 }]) });
  assert.equal(findPrice(parseSelection('Home Win')!, rows)?.odds, 2.1);
  assert.equal(findPrice(parseSelection('Over 2.5 Goals')!, rows)?.odds, 2.2);
  assert.equal(findPrice(parseSelection('Under 2.5 Goals')!, rows), null, 'missing price became -110');
  assert.equal(findPrice(parseSelection('Over 3.5 Goals')!, rows), null);
});

test('pick checks', () => {
  assert.ok('edge' in checkPick(pick, { odds: 2 }, rules));
  assert.deepEqual(checkPick({ ...pick, oddsSource: 'model-fair' }, { odds: 2 }, rules), { skip: 'pick has no real bookmaker price' });
  assert.deepEqual(checkPick(pick, { odds: 1.9 }, rules), { skip: 'odds dropped too far' });
  assert.deepEqual(checkPick({ ...pick, modelScore: 50 }, { odds: 2 }, rules), { skip: 'edge too small' });
  assert.deepEqual(checkPick({ ...pick, modelScore: 80 }, { odds: 2 }, rules), { skip: 'edge suspiciously large' });
  assert.deepEqual(checkPick({ ...pick, aiReview: { verdict: 'caution' } }, { odds: 2 }, rules), { skip: 'lineup check says caution' });
});

test('stakes are flat, capped and inside the worst-case risk limit', () => {
  assert.deepEqual(stakeFor(rules, money), { stake: 10 });
  assert.deepEqual(stakeFor(rules, { ...money, balance: 900 }), { stake: 9 }, 'shrinks after losses');
  assert.deepEqual(stakeFor(rules, { ...money, balance: 1e5 }), { stake: 50 });
  assert.deepEqual(stakeFor(rules, { ...money, openStakes: 40 }), { stake: 10 });
  assert.deepEqual(stakeFor(rules, { ...money, openStakes: 30, lostToday: 11 }), { skip: 'risk limit reached' });
  assert.deepEqual(stakeFor(rules, { ...money, betsToday: 10 }), { skip: 'daily bet count reached' });
});

test('settlement pushes whole lines and refunds void bets', () => {
  assert.equal(settleSelection(parseSelection('Over 3 Goals')!, 2, 1), 'void');
  assert.equal(settleSelection(parseSelection('Under 2.5 Goals')!, 1, 1), 'won');
  assert.equal(settleSelection(parseSelection('Draw')!, 1, 1), 'won');
  assert.equal(settleSelection(parseSelection('Away Win')!, 1, 1), 'lost');
  assert.deepEqual([profitFor('won', 10, 2.1), profitFor('lost', 10, 2.1), profitFor('void', 10, 2.1)], [11, -10, 0]);
});

test('balance, summary and alert text', () => {
  const now = new Date('2026-12-31T18:00:00Z'), old = new Date('2026-12-30T12:00:00Z');
  const bets = [
    { status: 'won', stake: 10, profit: 11, odds: 2.1, closingOdds: 2, settledAt: now, createdAt: now }, { status: 'lost', stake: 10, profit: -10, odds: 2, settledAt: now, createdAt: now },
    { status: 'lost', stake: 10, profit: -10, odds: 2, settledAt: old, createdAt: old }, { status: 'open', stake: 9, profit: 0, odds: 2, createdAt: now }];
  assert.deepEqual(moneyFrom(bets, 1000, now), { balance: 991, openStakes: 9, lostToday: 10, betsToday: 3 });
  const s = summarise(bets, 1000, now);
  assert.equal(s.roiPct, -30); assert.equal(s.avgClosingLineValuePct, 5);
  const text = buildAlert({ fixture: 'A & B vs <C>', kickoff: now, prediction: 'Home Win', odds: 2, pickOdds: 2, stake: 10, currency: 'GHS' }, 3);
  assert.match(text, /A &amp; B vs &lt;C&gt;/); assert.match(text, /below: 1\.94/); assert.match(text, /No real bet was placed/);
});

test('settings refuse public chats, unknown fields and a live mode', () => {
  assert.ok(autoBetSettingsBody.safeParse({ mode: 'practice', alertChatId: '123456789' }).success);
  for (const bad of [{ alertChatId: '-1001234567' }, { alertChatId: '@bratips' }, { mode: 'live' }, { stakePct: 50 }, { password: 'x' }]) assert.equal(autoBetSettingsBody.safeParse(bad).success, false);
});

test('full run: bets once per match, then settles', async (t) => {
  const now = new Date('2026-12-31T15:00:00Z');
  const store: any[] = [], cfg: any = { ...rules, mode: 'practice', startBankroll: 1000, currency: 'GHS' };
  const match: any = { _id: 'm1', externalId: 'espn:eng.1:1', status: 'scheduled', kickoff: new Date('2026-12-31T15:30:00Z'), homeScore: 0, awayScore: 0 };
  const lean = (v: any): any => { const q: any = { lean: async () => v, select: () => q, sort: () => q }; return q; };
  t.after(() => mock.restoreAll());
  mock.method(AutoBetSettings, 'findOneAndUpdate', async () => new AutoBetSettings(cfg)); mock.method(AutoBetSettings, 'updateOne', async () => ({}));
  mock.method(Match, 'find', () => lean(match.status === 'scheduled' ? [match] : [])); mock.method(Match, 'findById', () => lean(match));
  // A daily and a weekly pick on the same match.
  mock.method(Prediction, 'find', () => lean([1, 2].map((i) => ({ _id: `p${i}`, fixture: 'A vs B', prediction: 'Home Win', odds: 2.1, oddsSource: 'bookmaker', modelScore: 52 }))));
  mock.method(AutoBet, 'find', (f: any) => lean(store.filter((b) => (!f.status || b.status === f.status) && (!f.kickoff?.$lte || b.kickoff <= f.kickoff.$lte) && (!f.kickoff?.$gt || b.kickoff > f.kickoff.$gt))));
  mock.method(AutoBet, 'exists', async (f: any) => store.some((b) => b.matchId === f.matchId));
  mock.method(AutoBet, 'create', async (d: any) => { const b = { _id: 'b1', status: 'open', profit: 0, createdAt: now, ...d }; store.push(b); return b; });
  mock.method(AutoBet, 'updateOne', async (f: any, u: any) => { Object.assign(store.find((b) => b._id === f._id), u.$set); return { modifiedCount: 1 }; });
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ header: { id: '1', competitions: [{ competitors: [] }] }, pickcenter: [{ provider: { id: 1, name: 'Book' }, homeTeamOdds: { moneyLine: 110 } }] })));

  cfg.mode = 'off';
  assert.equal((await runAutoBet(now)).placed, 0);
  cfg.mode = 'practice';
  const first = await runAutoBet(now);
  assert.equal(first.placed, 1, JSON.stringify(first));
  assert.equal((await runAutoBet(now)).placed, 0);
  assert.equal(store.length, 1); assert.equal(store[0].stake, 10); assert.equal(store[0].odds, 2.1);
  Object.assign(match, { status: 'finished', homeScore: 2, awayScore: 1 }); cfg.mode = 'off';
  await runAutoBet(new Date('2026-12-31T17:30:00Z'));
  assert.equal(store[0].status, 'won'); assert.equal(store[0].profit, 11);
});

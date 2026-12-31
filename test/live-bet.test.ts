import { test, mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { env } from '../src/config/env';
import { compareTeams, findEvent, livePrice, realResult, resetLiveCaches, checkLiveAccount } from '../src/services/liveBetService';
import { parseSelection, runAutoBet } from '../src/services/autoBetService';
import { goLiveBody } from '../src/routes/autoBetAdmin';
import { AutoBet, AutoBetSettings } from '../src/models/AutoBet';
import { Match } from '../src/models/Match';
import { Prediction } from '../src/models/Prediction';

const now = new Date('2026-12-31T15:00:00Z'), kickoff = new Date('2026-12-31T15:30:00Z');
const later = (min: number) => new Date(now.getTime() + min * 60000);

test('team names: strict matching', () => {
  assert.equal(compareTeams('Manchester United', 'Man Utd'), 'same');
  assert.equal(compareTeams('Atlético Madrid', 'Atletico Madrid'), 'same');
  assert.equal(compareTeams('Brighton & Hove Albion', 'Brighton'), 'close');
  for (const [a, b] of [['Manchester United', 'Manchester City'], ['Arsenal', 'Arsenal Women'], ['Chelsea', 'Chelsea U21'], ['Real Madrid', 'Real Madrid B'], ['Real Madrid', 'Real Sociedad']]) assert.equal(compareTeams(a, b), 'different', `${a} / ${b}`);
});

const ev = (o: any = {}) => ({ id: 1, starts: kickoff.toISOString(), home: 'Arsenal', away: 'Chelsea', liveStatus: 2, ...o });
const fx = (...events: any[]) => ({ league: [{ id: 9, events }] });
test('event matching ignores live, corners, swapped and ambiguous events', () => {
  assert.equal(findEvent(fx(ev()), 'Arsenal', 'Chelsea', kickoff)?.id, 1);
  for (const bad of [ev({ liveStatus: 1 }), ev({ parentId: 5 }), ev({ resultingUnit: 'Corners' }), ev({ home: 'Arsenal (Corners)' }), ev({ home: 'Chelsea', away: 'Arsenal' }), ev({ starts: later(120).toISOString() })]) assert.equal(findEvent(fx(bad), 'Arsenal', 'Chelsea', kickoff), null);
  assert.equal(findEvent(fx(ev(), ev({ id: 2 })), 'Arsenal', 'Chelsea', kickoff), null);
});

const oddsFor = (o: any = {}) => ({ leagues: [{ id: 9, events: [{ id: 1, periods: [{ number: 0, status: 1, lineId: 77, cutoff: kickoff.toISOString(), maxMoneyline: 500, maxTotal: 400, moneyline: { home: 2.1, draw: 3.4, away: 3.6 }, totals: [{ points: 2.5, over: 1.9, under: 2.0 }, { altLineId: 88, points: 3, over: 2.3, under: 1.6, max: 100 }], ...o }] }] }] });
const event = { id: 1, leagueId: 9, home: 'Arsenal', away: 'Chelsea' };
test('price maps to the exact Pinnacle line', () => {
  const p = (label: string, type = 'Team1', o = {}) => livePrice(oddsFor(o), event, parseSelection(label)!, type, now);
  assert.equal(p('Home Win')!.request.team, 'TEAM1'); assert.equal(p('Home Win', 'Team2')!.request.team, 'TEAM2');
  assert.equal(p('Away Win', 'Team2')!.request.team, 'TEAM1'); assert.equal(p('Draw')!.request.team, 'DRAW');
  assert.equal(p('Home Win', ''), null);
  const alt = p('Under 3 Goals')!; assert.equal(alt.request.altLineId, 88); assert.equal(alt.request.side, 'UNDER'); assert.ok(Math.abs(alt.maxRisk - 100 / 0.6) < 0.01);
  assert.equal(p('Over 3.5 Goals'), null); assert.equal(p('Home Win', 'Team1', { status: 2 }), null); assert.equal(p('Home Win', 'Team1', { cutoff: now.toISOString() }), null);
});

test('results use Pinnacle figures; going live needs typed confirmation and sane limits', () => {
  assert.deepEqual(realResult({ betStatus: 'WON', winLoss: 11, win: 11 }), { status: 'won', profit: 11 });
  assert.deepEqual(realResult({ betStatus: 'LOST', winLoss: null, risk: 10 }), { status: 'lost', profit: -10 });
  assert.deepEqual(realResult({ betStatus: 'REFUNDED' }), { status: 'void', profit: 0 });
  assert.equal(realResult({ betStatus: 'ACCEPTED' }), null);
  const ok = { confirm: 'LIVE', currency: 'USD', maxStake: 5, maxDailyRisk: 20 };
  assert.ok(goLiveBody.safeParse(ok).success);
  for (const bad of [{ ...ok, confirm: 'live' }, { ...ok, maxStake: 30 }, { ...ok, maxDailyRisk: undefined }]) assert.equal(goLiveBody.safeParse(bad).success, false);
});

/** In-memory database and a fake Pinnacle. `place` decides how a bet request is answered. */
function world(t: TestContext, place: (body: any) => any, opts: any = {}) {
  resetLiveCaches(); (env as any).PINNACLE_USERNAME = 'user'; (env as any).PINNACLE_PASSWORD = 'secret-pw';
  const w: any = { bets: [] as any[], posts: [] as any[], calls: [] as string[], known: [] as any[], logs: '',
    cfg: { mode: 'live', startBankroll: 1000, liveMaxStake: 5, liveMaxDailyRisk: 20, liveCurrency: 'USD', ...opts.cfg } };
  const hit = (b: any, f: any) => Object.entries(f).every(([k, v]: any) => { const x = b[k]; if (v && typeof v === 'object' && !(v instanceof Date)) return (!('$ne' in v) || x !== v.$ne) && (!v.$lte || x <= v.$lte) && (!v.$gt || x > v.$gt); return x === v; });
  const lean = (v: any): any => { const q: any = { lean: async () => v, select: () => q, sort: () => q, limit: () => q, populate: () => q }; return q; };
  mock.method(AutoBetSettings, 'findOneAndUpdate', async () => new AutoBetSettings(w.cfg));
  mock.method(AutoBetSettings, 'updateOne', async (f: any, u: any) => { if (!f.mode || f.mode === w.cfg.mode) Object.assign(w.cfg, u.$set); return {}; });
  mock.method(AutoBetSettings, 'exists', async () => { opts.beforeSpend?.(w); return w.cfg.mode === 'live' ? {} : null; });
  const matches = (opts.matches || ['m1']).map((id: string, i: number) => ({ _id: id, kickoff, homeTeamId: { name: ['Arsenal', 'Lyon'][i] }, awayTeamId: { name: ['Chelsea', 'Lille'][i] } }));
  mock.method(Match, 'find', () => lean(matches)); mock.method(Match, 'findById', (id: string) => lean(matches.find((m: any) => m._id === id)));
  mock.method(Prediction, 'find', (f: any) => lean([{ _id: `p-${f.matchId}`, prediction: 'Home Win', odds: 2.1, oddsSource: 'bookmaker', modelScore: 52 }]));
  mock.method(AutoBet, 'init', async () => AutoBet);
  mock.method(AutoBet, 'find', (f: any) => lean(w.bets.filter((b: any) => hit(b, f)).map((b: any) => ({ ...b }))));
  mock.method(AutoBet, 'exists', async (f: any) => (w.bets.some((b: any) => hit(b, f)) ? {} : null));
  mock.method(AutoBet, 'create', async (d: any) => { const b = { profit: 0, createdAt: w.now, _id: `b${w.bets.length}`, ...d }; w.bets.push(b); return b; });
  mock.method(AutoBet, 'updateOne', async (f: any, u: any) => { const b = w.bets.find((x: any) => hit(x, f)); if (b) Object.assign(b, u.$set); return { modifiedCount: b ? 1 : 0 }; });
  for (const m of ['error', 'warn', 'log'] as const) mock.method(console, m, (...a: any[]) => { w.logs += a.join(' '); });
  mock.method(globalThis, 'fetch', async (url: any, init: any) => {
    const u = String(url); w.calls.push(u); assert.ok(u.startsWith('https://api.pinnacle.com/'), u);
    const j = (b: any, status = 200) => new Response(JSON.stringify(b), { status });
    if (opts.fail) return j(opts.fail.body, opts.fail.status);
    if (u.includes('/client/balance')) return j({ availableBalance: 200, outstandingTransactions: 0, givenCredit: 0, currency: opts.currency || 'USD' });
    if (u.includes('betting-status')) return j({ status: 'ALL_BETTING_ENABLED' });
    if (u.includes('/fixtures')) return j(fx(ev(), ev({ id: 2, home: 'Lyon', away: 'Lille' })));
    if (u.includes('/leagues')) return j({ leagues: [{ id: 9, homeTeamType: 'Team1' }] });
    if (u.includes('/odds')) { const o: any = oddsFor(); o.leagues[0].events.push({ ...o.leagues[0].events[0], id: 2 }); return j(o); }
    if (u.includes('/bets/straight')) { const b = JSON.parse(init.body); w.posts.push(b); assert.ok(w.bets.some((x: any) => x.uniqueRequestId === b.uniqueRequestId && x.status === 'placing'), 'must be saved before sending'); const r = place(b); if (r instanceof Error) throw r; return j(r.body ?? r, r.status2 || 200); }
    if (u.includes('/v4/bets?')) return j({ straightBets: w.known });
    throw new Error(`unexpected ${u}`);
  });
  w.run = (at: Date) => { w.now = at; return runAutoBet(at); };
  t.after(() => { mock.restoreAll(); delete (env as any).PINNACLE_USERNAME; delete (env as any).PINNACLE_PASSWORD; });
  return w;
}
const accept = (b: any) => ({ status: 'ACCEPTED', betId: 555, uniqueRequestId: b.uniqueRequestId, price: 2.12, risk: b.stake, win: 2.24 });

test('accepted bet: right size, one attempt, settled from Pinnacle after live is off', async (t) => {
  const w = world(t, accept);
  assert.equal((await w.run(now)).placed, 1);
  assert.equal(w.posts.length, 1);
  const p = w.posts[0]; assert.equal(p.stake, 2, '1% of 200'); assert.equal(p.team, 'TEAM1'); assert.equal(p.lineId, 77); assert.equal(p.winRiskStake, 'RISK'); assert.equal(p.fillType, 'NORMAL'); assert.equal(p.oddsFormat, 'DECIMAL');
  assert.deepEqual([w.bets[0].status, w.bets[0].betId, w.bets[0].odds, w.bets[0].real], ['open', 555, 2.12, true]);
  await w.run(later(5)); assert.equal(w.posts.length, 1);
  w.cfg.mode = 'off'; w.known = [{ betId: 555, betStatus: 'WON', winLoss: 2.24 }];
  await w.run(later(150));
  assert.deepEqual([w.bets[0].status, w.bets[0].profit], ['won', 2.24]);
  assert.ok(!w.logs.includes('secret-pw'));
});

test('no reply: blocks new bets, never resends, then finds the bet', async (t) => {
  const w = world(t, () => new Error('socket hang up'), { matches: ['m1', 'm2'] });
  assert.equal((await w.run(now)).placed, 0);
  assert.equal(w.posts.length, 1); assert.equal(w.bets[0].status, 'placing'); assert.equal(w.cfg.mode, 'live');
  await w.run(later(1)); assert.equal(w.posts.length, 1, 'still unconfirmed');
  w.known = [{ betId: 9, betStatus: 'ACCEPTED', price: 2.1, risk: 2 }];
  w.cfg.mode = 'off'; await w.run(later(4));
  assert.deepEqual([w.bets[0].status, w.bets[0].betId, w.posts.length], ['open', 9, 1]);
});

test('no reply and not found: marked as not placed', async (t) => {
  const w = world(t, () => ({ body: { ref: 'x' }, status2: 500 }));
  await w.run(now); assert.equal(w.bets[0].status, 'placing');
  await w.run(later(5)); assert.equal(w.bets[0].status, 'rejected'); assert.equal(w.posts.length, 1);
  assert.ok(w.calls.some((u: string) => u.includes(`uniqueRequestIds=${w.posts[0].uniqueRequestId}`)));
});

test('late check uses the account bet list', async (t) => {
  const w = world(t, () => new Error('timeout'));
  await w.run(now); w.cfg.mode = 'off'; w.known = [{ betId: 1, eventId: 99, risk: 2, betStatus: 'ACCEPTED' }, { betId: 10, eventId: 1, risk: 2, price: 2.1, betStatus: 'ACCEPTED' }];
  await w.run(later(40)); assert.equal(w.bets[0].betId, 10);
  assert.ok(w.calls.some((u: string) => u.includes('betlist=ALL')));
});

test('odds moved: nothing bet, live stays on. Blocked account: live turns off', async (t) => {
  const w = world(t, () => ({ status: 'PROCESSED_WITH_ERROR', errorCode: 'LINE_CHANGED' }));
  await w.run(now); assert.equal(w.bets[0].status, 'rejected'); assert.equal(w.cfg.mode, 'live');
  mock.restoreAll();
  const v = world(t, () => ({ status: 'PROCESSED_WITH_ERROR', errorCode: 'INSUFFICIENT_FUNDS' }), { matches: ['m1', 'm2'] });
  await v.run(now); assert.equal(v.posts.length, 1); assert.equal(v.cfg.mode, 'off'); assert.match(v.cfg.stoppedReason, /INSUFFICIENT_FUNDS/);
});

test('daily limit, Stop during a run, currency change, no API access, missing limits', async (t) => {
  const check = async (opts: any, posts: number, mode: string) => { mock.restoreAll(); const w = world(t, accept, opts); await w.run(now); assert.equal(w.posts.length, posts, JSON.stringify(opts)); assert.equal(w.cfg.mode, mode); return w; };
  await check({ matches: ['m1', 'm2'], cfg: { liveMaxDailyRisk: 3 } }, 1, 'live');
  await check({ matches: ['m1', 'm2'] }, 2, 'live');
  await check({ cfg: { liveMaxStake: 1.5 } }, 1, 'live').then((w) => assert.equal(w.posts[0].stake, 1.5));
  await check({ matches: ['m1', 'm2'], beforeSpend: (w: any) => { if (w.posts.length === 1) w.cfg.mode = 'off'; } }, 1, 'off');
  await check({ currency: 'EUR' }, 0, 'off');
  await check({ fail: { status: 403, body: { code: 'NO_API_ACCESS', message: 'no' } } }, 0, 'off');
  await check({ fail: { status: 451, body: { message: 'URL unavailable for legal reasons.' } } }, 0, 'off').then((w) => assert.match(w.cfg.stoppedReason, /country this server is in/));
  await check({ cfg: { liveMaxStake: undefined } }, 0, 'off');
  for (const mode of ['off', 'practice', 'alert']) { mock.restoreAll(); const w = world(t, accept, { cfg: { mode } }); mock.method(Match, 'find', () => ({ sort: () => ({ lean: async () => [] }) })); await w.run(now); assert.equal(w.posts.length, 0); }
});

test('odds requests stay under one per 2 minutes', async (t) => {
  const w = world(t, () => ({ status: 'PROCESSED_WITH_ERROR', errorCode: 'LINE_CHANGED' }));
  await w.run(now); w.bets.length = 0; await w.run(later(1));
  assert.equal(w.calls.filter((u: string) => u.includes('/odds')).length, 1);
});

test('account check without a login makes no request', async () => {
  assert.deepEqual((await checkLiveAccount()).configured, false);
});

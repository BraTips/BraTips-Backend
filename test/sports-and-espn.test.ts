import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toFixture, oddsRows, toDecimal } from '../src/services/espnFootball';
import { flattenOdds } from '../src/services/providerService';
import { evaluateSportSelection, toCandidate, fallbackSelection, engineBaseUrl } from '../src/services/multiSportService';
import { lineupsFromRaw } from '../src/services/aiPredictionService';

const event = (state: string, completed = false, name = 'STATUS_SCHEDULED') => ({
  id: '701', date: '2026-12-06T15:00Z', name: 'Arsenal at Chelsea', season: { year: 2026 },
  competitions: [{ venue: { fullName: 'Stamford Bridge', address: { city: 'London' } }, status: { type: { state, completed, name } },
    competitors: [
      { homeAway: 'home', score: '2', team: { id: '363', displayName: 'Chelsea', abbreviation: 'CHE', logo: 'c.png' } },
      { homeAway: 'away', score: '1', team: { id: '359', displayName: 'Arsenal', abbreviation: 'ARS', logo: 'a.png' } }],
    odds: [{ provider: { name: 'ESPN BET', id: '58' }, overUnder: 2.5, overOdds: -120, underOdds: 100, homeTeamOdds: { moneyLine: 150 }, awayTeamOdds: { moneyLine: 170 }, drawOdds: { moneyLine: 230 } }] }]
});

test('ESPN events become fixtures the existing sync understands', () => {
  const f: any = toFixture(event('pre'), 'eng.1', { name: 'English Premier League' });
  assert.equal(f.id, 'espn:eng.1:701');
  assert.equal(f.league.country.name, 'England');
  assert.equal(f.season_id, 'espn:eng.1:2026');
  assert.deepEqual(f.participants.map((p: any) => [p.id, p.meta.location]), [['espn:363', 'home'], ['espn:359', 'away']]);
  assert.equal(f.scores.length, 0, 'no score before kickoff');
  assert.equal(f.state.developer_name, 'NS');
  const done: any = toFixture(event('post', true, 'STATUS_FULL_TIME'), 'eng.1');
  assert.equal(done.state.developer_name, 'FT');
  assert.equal(done.scores.find((s: any) => s.participant_id === 'espn:363').score.goals, 2);
  assert.equal(toFixture(event('in', false, 'STATUS_HALFTIME'), 'eng.1').state.developer_name, 'HALFTIME');
  assert.equal(toFixture(event('pre', false, 'STATUS_POSTPONED'), 'eng.1').state.developer_name, 'POSTPONED');
});

test('ESPN odds convert to decimal 1X2 and goals lines in the internal odds format', () => {
  assert.equal(toDecimal('+150'), 2.5); assert.equal(toDecimal(-200), 1.5); assert.equal(toDecimal('EVEN'), 2); assert.equal(toDecimal(''), undefined);
  const rows = flattenOdds({ data: oddsRows('espn:eng.1:701', event('pre').competitions[0].odds) });
  const by = Object.fromEntries(rows.map((r: any) => [r.label, r.value]));
  assert.deepEqual(Object.keys(by).sort(), ['1', '2', 'Over 2.5', 'Under 2.5', 'X']);
  assert.equal(by['1'], 2.5); assert.equal(by['Under 2.5'], 2);
  assert.equal(rows[0].marketName, 'Fulltime Result');
});

test('lineups from ESPN summaries feed the AI lineup check', () => {
  const raw = { participants: [{ id: 'espn:1', meta: { location: 'home' } }, { id: 'espn:2', meta: { location: 'away' } }],
    lineups: [{ team_id: 'espn:1', type_id: 11, player_name: 'A' }, { team_id: 'espn:2', type_id: 11, player_name: 'B' }, { team_id: 'espn:2', type_id: 12, player_name: 'Sub' }] };
  assert.deepEqual(lineupsFromRaw(raw), { home: ['A'], away: ['B'] });
});

test('NBA/NFL/MLB settlement for moneyline, spread and total, including pushes', () => {
  assert.equal(evaluateSportSelection({ type: 'ml', side: 'home' }, 110, 100), 'won');
  assert.equal(evaluateSportSelection({ type: 'ml', side: 'away' }, 110, 100), 'lost');
  assert.equal(evaluateSportSelection({ type: 'ml', side: 'home' }, 20, 20), 'void');
  assert.equal(evaluateSportSelection({ type: 'spread', side: 'home', line: -5.5 }, 110, 104), 'won');
  assert.equal(evaluateSportSelection({ type: 'spread', side: 'home', line: -5.5 }, 110, 105), 'lost');
  assert.equal(evaluateSportSelection({ type: 'spread', side: 'away', line: 3 }, 24, 21), 'void');
  assert.equal(evaluateSportSelection({ type: 'total', side: 'over', line: 8.5 }, 5, 4), 'won');
  assert.equal(evaluateSportSelection({ type: 'total', side: 'under', line: 8.5 }, 5, 4), 'lost');
  assert.equal(evaluateSportSelection({ type: 'total', side: 'under', line: 9 }, 5, 4), 'void');
  assert.equal(evaluateSportSelection(undefined, 1, 0), null);
});

test('engine candidates map to AI candidates and the fallback keeps one free and one value pick', () => {
  const game = { _id: 'g', league: 'NBA' };
  const c = [
    { key: 'ml_home', market: 'Celtics Moneyline', meta: { type: 'ml', side: 'home' }, odds: 1.45, oddsSource: 'bookmaker', probability: 0.72, modelProbability: 0.74, implied: 0.69, value: 0.044, modelAgreement: 0.9 },
    { key: 'over', market: 'Over 224.5 Points', meta: { type: 'total', side: 'over', line: 224.5 }, odds: 1.91, oddsSource: 'bookmaker', probability: 0.58, modelProbability: 0.6, implied: 0.5, value: 0.108, modelAgreement: 0.7 },
    { key: 'ml_away', market: 'Pistons Moneyline', meta: { type: 'ml', side: 'away' }, odds: 2.9, oddsSource: 'bookmaker', probability: 0.28, modelProbability: 0.26, implied: 0.31, value: -0.19, modelAgreement: 0.9 }
  ].map((x: any) => toCandidate(game, x));
  assert.equal(c[0].meta.type, 'ml');
  const picks = fallbackSelection(c);
  assert.deepEqual(picks.map((p) => [p.market, p.premium]), [['Celtics Moneyline', false], ['Over 224.5 Points', true]]);
});

test('engine URL accepts Render private host:port or a full URL', () => {
  assert.equal(engineBaseUrl('bratips-sports-engine:10000'), 'http://bratips-sports-engine:10000');
  assert.equal(engineBaseUrl('https://bratips-sports-engine.onrender.com/'), 'https://bratips-sports-engine.onrender.com');
});

test('ESPN match summary becomes stats, lineups, events and odds (network mocked)', async () => {
  const { fetchFixture, fetchFixtureOdds } = await import('../src/services/espnFootball');
  const summary = {
    header: { name: 'Arsenal at Chelsea', season: { year: 2026 }, league: { name: 'Premier League' }, competitions: [{ date: '2026-12-06T15:00Z', status: { type: { state: 'post', completed: true, name: 'STATUS_FULL_TIME' } },
      competitors: [{ homeAway: 'home', score: '2', team: { id: '363', displayName: 'Chelsea' } }, { homeAway: 'away', score: '1', team: { id: '359', displayName: 'Arsenal' } }] }] },
    boxscore: { teams: [{ team: { id: '363' }, statistics: [{ label: 'Possession', displayValue: '55' }] }, { team: { id: '359' }, statistics: [{ label: 'Possession', displayValue: '45' }] }] },
    rosters: [{ team: { id: '363' }, roster: [{ starter: true, athlete: { displayName: 'Cole Palmer' }, jersey: '10' }, { starter: false, athlete: { displayName: 'Sub' } }] }],
    keyEvents: [{ clock: { displayValue: "34'" }, type: { text: 'Goal' }, text: 'Goal!', team: { id: '363' }, participants: [{ athlete: { displayName: 'Cole Palmer' } }] }],
    odds: [{ provider: { name: 'ESPN BET' }, overUnder: 2.5, homeTeamOdds: { moneyLine: -110 }, awayTeamOdds: { moneyLine: 250 }, drawOdds: { moneyLine: 260 } }]
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(summary), { status: 200 })) as any;
  try {
    const f: any = (await fetchFixture('espn:eng.1:999')).data;
    assert.deepEqual(f.statistics.map((s: any) => [s.location, s.type.name, s.data.value]), [['home', 'Possession', '55'], ['away', 'Possession', '45']]);
    assert.deepEqual(f.lineups.filter((l: any) => l.type_id === 11).map((l: any) => l.player_name), ['Cole Palmer']);
    assert.equal(f.events[0].minute, '34'); assert.equal(f.events[0].player_name, 'Cole Palmer');
    assert.equal(f.state.developer_name, 'FT');
    const odds = (await fetchFixtureOdds('espn:eng.1:999')).data.map((o: any) => [o.label, o.value]);
    assert.deepEqual(odds.slice(0, 3), [['1', 1.909], ['X', 3.6], ['2', 3.5]]);
  } finally { globalThis.fetch = original; }
});

test('matches board: 1X2 extraction, best pick and day range', async () => {
  const { oneXTwo, bestPick, dayRange } = await import('../src/routes/matchesBoard');
  const o = oneXTwo([{ label: '1', value: 2.1, marketName: 'Fulltime Result', previousValue: 2.3 }, { label: 'X', value: 3.3, marketName: 'Fulltime Result' }, { label: '2', value: 3.6, marketName: 'Fulltime Result' }, { label: 'Over 2.5', value: 1.9, marketName: 'Goals Over/Under' }]);
  assert.deepEqual([o!.home, o!.draw, o!.away, o!.prev.home], [2.1, 3.3, 3.6, 2.3]);
  assert.equal(oneXTwo([{ label: 'Over 2.5', value: 1.9, marketName: 'Goals Over/Under' }]), null);
  const best = bestPick([{ prediction: 'A', isPremium: true, modelScore: 90 }, { prediction: 'B', isPremium: false, modelScore: 60 }, { prediction: 'C', isPremium: false, modelScore: 70 }]);
  assert.equal(best.prediction, 'C');
  const r = dayRange('2026-12-06');
  assert.equal(r.start.toISOString(), '2026-12-06T00:00:00.000Z'); assert.equal(r.end.toISOString(), '2026-12-07T00:00:00.000Z');
});

test('ESPN date ranges are expanded into single days', async () => {
  const { expandDates } = await import('../src/services/espnFootball');
  assert.deepEqual(expandDates('20261230-20270102'), ['20261230', '20261231', '20270101', '20270102']);
  assert.deepEqual(expandDates('20261206'), ['20261206']);
  assert.equal(expandDates('20260101-20261231').length, 62);
});

test('CORS accepts both www and bare forms of the site', async () => {
  const { originVariants } = await import('../src/config/cors');
  assert.deepEqual(originVariants('https://bratipsters.com/'), ['https://bratipsters.com', 'https://www.bratipsters.com']);
  assert.deepEqual(originVariants('https://www.bratipsters.com'), ['https://www.bratipsters.com', 'https://bratipsters.com']);
});

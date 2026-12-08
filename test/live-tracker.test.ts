import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSummary, parseMinute, parseExternal, fallbackTracker, fetchTracker } from '../src/services/liveTrackerService';

const team = (id: string, name: string, abbr: string) => ({ id, displayName: name, abbreviation: abbr, logos: [{ href: `https://x/${abbr}.png` }], color: '112233' });
const header = (state: string, detail: string, clock: string, period: number, h: any, a: any, extra: any = {}) => ({
  competitions: [{ status: { displayClock: clock, period, type: { state, completed: state === 'post', detail, shortDetail: detail, name: extra.name || '' } },
    competitors: [{ homeAway: 'home', score: h.score, team: team('1', 'Home FC', 'HOM'), linescores: h.ls || [] }, { homeAway: 'away', score: a.score, team: team('2', 'Away FC', 'AWY'), linescores: a.ls || [] }] }]
});

test('parseMinute handles stoppage time and non-minutes', () => {
  assert.equal(parseMinute("67'"), 67);
  assert.equal(parseMinute("45'+2'"), 47);
  assert.equal(parseMinute('HT'), null);
  assert.equal(parseMinute(''), null);
});

test('parseExternal splits ESPN ids', () => {
  assert.deepEqual(parseExternal('espn:eng.1:123'), { slug: 'eng.1', eventId: '123' });
  assert.equal(parseExternal('abc'), null);
});

test('football: events are classified, sided and stats paired', () => {
  const t = normalizeSummary({
    header: header('in', "67'", "67'", 2, { score: '2', ls: [{ displayValue: '1' }, { displayValue: '1' }] }, { score: '1', ls: [{ displayValue: '0' }, { displayValue: '1' }] }),
    keyEvents: [
      { id: 'a', type: { text: 'Goal' }, scoringPlay: true, clock: { displayValue: "12'" }, team: { id: '1' }, text: 'Goal!', participants: [{ athlete: { displayName: 'Smith' } }] },
      { id: 'b', type: { text: 'Yellow Card' }, clock: { displayValue: "30'" }, team: { id: '2' }, text: 'Booked' },
      { id: 'c', type: { text: 'Penalty - Scored' }, scoringPlay: true, clock: { displayValue: "55'" }, team: { id: '2' }, text: 'Pen' },
      { id: 'd', type: { text: 'Own Goal' }, scoringPlay: true, clock: { displayValue: "60'" }, team: { id: '1' }, text: 'og' },
      { id: 'e', type: { text: 'Substitution' }, clock: { displayValue: "61'" }, team: { id: '1' }, text: 'sub' }
    ],
    boxscore: { teams: [
      { team: { id: '1' }, statistics: [{ name: 'possessionPct', label: 'Possession', displayValue: '58' }, { name: 'totalShots', label: 'Shots', displayValue: '12' }, { name: 'x', label: 'Random', displayValue: '1' }] },
      { team: { id: '2' }, statistics: [{ name: 'possessionPct', label: 'Possession', displayValue: '42' }, { name: 'totalShots', label: 'Shots', displayValue: '5' }] }
    ] }
  }, 'football')!;
  assert.equal(t.status.state, 'in');
  assert.equal(t.status.minute, 67);
  assert.ok(Math.abs(t.progress - 67 / 90) < 1e-9);
  assert.equal(t.home.score, 2); assert.equal(t.away.score, 1);
  assert.deepEqual(t.periods.map((p) => [p.label, p.home, p.away]), [['1st half', '1', '0'], ['2nd half', '1', '1']]);
  assert.deepEqual(t.events.map((e) => [e.type, e.team]), [['goal', 'home'], ['yellow', 'away'], ['penalty', 'away'], ['own-goal', 'home'], ['sub', 'home']]);
  assert.equal(t.events[0].player, 'Smith');
  assert.deepEqual(t.stats.map((s) => s.label), ['Possession', 'Shots']);
  assert.equal(t.stats[0].bar, true);
});

test('football: halftime and finished states', () => {
  const ht = normalizeSummary({ header: header('in', 'Halftime', '45\'', 1, { score: 0 }, { score: 0 }, { name: 'STATUS_HALFTIME' }) }, 'football')!;
  assert.equal(ht.status.halftime, true);
  const ft = normalizeSummary({ header: header('post', 'FT', "90'+4'", 2, { score: 1 }, { score: 0 }) }, 'football')!;
  assert.equal(ft.status.state, 'post'); assert.equal(ft.progress, 1);
});

test('basketball: quarter scores, plays with running score, progress', () => {
  const t = normalizeSummary({
    header: header('in', 'Q3 5:00', '5:00', 3, { score: '70', ls: [{ displayValue: '25' }, { displayValue: '22' }, { displayValue: '23' }] }, { score: '66', ls: [{ displayValue: '20' }, { displayValue: '24' }, { displayValue: '22' }] }),
    plays: [
      { id: '1', text: 'Jump ball', period: { number: 1 }, clock: { displayValue: '12:00' }, team: { id: '1' } },
      { id: '2', text: 'Smith makes 3-pt shot', scoringPlay: true, homeScore: 3, awayScore: 0, period: { number: 1 }, clock: { displayValue: '11:40' }, team: { id: '1' } }
    ],
    boxscore: { teams: [{ team: { id: '1' }, statistics: [{ name: 'fieldGoalPct', label: 'FG%', displayValue: '48.1' }, { name: 'rebounds', label: 'Rebounds', displayValue: '30' }, { name: 'fg', label: 'Field Goals', displayValue: '30-60' }] }, { team: { id: '2' }, statistics: [{ name: 'fieldGoalPct', label: 'FG%', displayValue: '44.0' }, { name: 'rebounds', label: 'Rebounds', displayValue: '28' }, { name: 'fg', label: 'Field Goals', displayValue: '26-58' }] }] }
  }, 'basketball')!;
  assert.deepEqual(t.periods.map((p) => p.label), ['Q1', 'Q2', 'Q3']);
  assert.equal(t.events.length, 2);
  assert.deepEqual(t.events[1].score, { home: 3, away: 0 });
  assert.equal(t.events[1].type, 'score');
  assert.ok(Math.abs(t.progress - (2 * 720 + 420) / 2880) < 1e-9);
  assert.equal(t.stats.find((s) => s.label === 'Field Goals')!.bar, false);
});

test('nfl: situation, scoring plays plus recent plays de-duplicated', () => {
  const t = normalizeSummary({
    header: { competitions: [{ ...header('in', 'Q2 3:10', '3:10', 2, { score: 10 }, { score: 7 }).competitions[0], situation: { down: 3, distance: 6, yardLine: 42, downDistanceText: '3rd & 6 at AWY 42', possession: '1', isRedZone: false } }] },
    scoringPlays: [{ id: 'sp1', text: 'TD pass', scoringPlay: true, homeScore: 7, awayScore: 0, period: { number: 1 }, clock: { displayValue: '8:00' }, team: { id: '1' } }],
    drives: { previous: [{ plays: [{ id: 'sp1', text: 'TD pass', scoringPlay: true, sequenceNumber: '5', period: { number: 1 } }, { id: 'p2', text: 'Rush for 4', sequenceNumber: '6', period: { number: 1 } }] }], current: { plays: [{ id: 'p3', text: 'Pass incomplete', sequenceNumber: '7', period: { number: 2 } }] } }
  }, 'nfl')!;
  assert.equal(t.events.filter((e) => e.id === 'sp1').length, 1);
  assert.equal(t.events.length, 3);
  assert.deepEqual((t.situation as any).possession, 'home');
  assert.equal((t.situation as any).text, '3rd & 6 at AWY 42');
});

test('mlb: count, outs, bases and innings', () => {
  const t = normalizeSummary({
    header: { competitions: [{ ...header('in', 'Top 3rd', '', 3, { score: 2, ls: [{ displayValue: '1' }, { displayValue: '1' }, { displayValue: '0' }] }, { score: 1, ls: [{ displayValue: '0' }, { displayValue: '1' }] }).competitions[0] }] },
    situation: { balls: 2, strikes: 1, outs: 1, onFirst: true, onSecond: false, onThird: true, batter: { athlete: { displayName: 'B. Bat' } }, pitcher: { athlete: { displayName: 'P. Pitch' } } },
    plays: [{ id: 'm1', text: 'Homer', scoringPlay: true, homeScore: 1, awayScore: 0, period: { number: 1, displayValue: 'Bottom 1st' }, team: { id: '1' } }]
  }, 'mlb')!;
  assert.deepEqual(t.periods.map((p) => p.label), ['1', '2', '3']);
  assert.deepEqual((t.situation as any).bases, [true, false, true]);
  assert.equal((t.situation as any).outs, 1);
  assert.equal(t.events[0].clock, 'Bottom 1st');
});

test('returns null for unusable payloads', () => {
  assert.equal(normalizeSummary({}, 'football'), null);
  assert.equal(normalizeSummary({ header: { competitions: [{ competitors: [] }] } }, 'nfl'), null);
});

test('fallbackTracker keeps the page alive without ESPN', () => {
  const t = fallbackTracker('basketball', { status: 'live', home: { name: 'A', score: 10 }, away: { name: 'B', score: 9 } });
  assert.equal(t.source, 'database'); assert.equal(t.status.state, 'in'); assert.equal(t.home.score, 10);
});

test('fetchTracker rejects non-numeric ids, caches and shares a fetch', async () => {
  assert.equal(await fetchTracker('nfl', '../etc'), null);
  let calls = 0;
  const fake = (async () => { calls++; return { ok: true, json: async () => ({ header: header('post', 'Final', '', 4, { score: 1 }, { score: 0 }) }) }; }) as any;
  const [a, b] = await Promise.all([fetchTracker('nfl', '9991', undefined, fake), fetchTracker('nfl', '9991', undefined, fake)]);
  assert.ok(a && b); assert.equal(calls, 1);
  await fetchTracker('nfl', '9991', undefined, fake); assert.equal(calls, 1);
});

test('classifyFeed recognises football commentary', async () => {
  const { classifyFeed } = await import('../src/services/liveTrackerService');
  assert.equal(classifyFeed('', 'Goal! Arsenal 1, Chelsea 0. Saka scores.').kind, 'goal');
  assert.equal(classifyFeed('', 'Corner, Chelsea. Conceded by Rice.').kind, 'corner');
  assert.deepEqual(classifyFeed('', 'Attempt saved. Saka (Arsenal) right footed shot is saved.'), { kind: 'shot', outcome: 'saved' });
  assert.equal(classifyFeed('', 'Attempt missed. Palmer shot is high and wide to the left.').outcome, 'missed');
  assert.equal(classifyFeed('', 'Foul by Rice (Arsenal).').kind, 'foul');
  assert.equal(classifyFeed('', 'Rice (Arsenal) is shown the yellow card for a bad foul.').kind, 'card');
  assert.equal(classifyFeed('', 'Second Half begins Arsenal 1, Chelsea 0.').kind, 'kickoff');
  assert.equal(classifyFeed('', 'The ball is in midfield.').kind, 'other');
});

test('football feed, lineups and NBA shot coordinates are extracted', () => {
  const f = normalizeSummary({
    header: header('in', "67'", "67'", 2, { score: 1 }, { score: 0 }),
    commentary: [
      { sequence: 2, time: { displayValue: "12'" }, text: 'Corner, Chelsea. Conceded by Rice.', play: { team: { id: '2' } } },
      { sequence: 1, time: { displayValue: "10'" }, text: 'Attempt saved. Saka (Home FC) shot is saved.' }
    ],
    rosters: [{ team: { id: '1' }, formation: '4-3-3', roster: Array.from({ length: 11 }, (_, i) => ({ starter: true, formationPlace: i + 1, jersey: String(i + 1), athlete: { displayName: `P${i + 1}` }, position: { abbreviation: i ? 'M' : 'G' } })).concat([{ starter: false, formationPlace: 0, jersey: '99', athlete: { displayName: 'Sub' }, position: { abbreviation: 'F' } } as any]) }]
  }, 'football')!;
  assert.deepEqual(f.feed.map((x) => x.id), ['1', '2']);
  assert.equal(f.feed[0].team, 'home'); assert.equal(f.feed[1].team, 'away'); assert.equal(f.feed[1].kind, 'corner');
  assert.equal(f.lineups.home!.players.length, 11); assert.equal(f.lineups.home!.formation, '4-3-3'); assert.equal(f.lineups.away, null);
  const b = normalizeSummary({
    header: header('in', 'Q1', '5:00', 1, { score: 2 }, { score: 0 }),
    plays: [
      { id: 'a', shootingPlay: true, scoringPlay: true, scoreValue: 2, coordinate: { x: 25, y: 6 }, team: { id: '1' }, text: 'layup', clock: { displayValue: '9:00' }, period: { number: 1 } },
      { id: 'b', shootingPlay: true, coordinate: { x: -214748340, y: -214748365 }, team: { id: '2' }, text: 'bad coords' },
      { id: 'c', shootingPlay: false, coordinate: { x: 10, y: 10 }, team: { id: '2' }, text: 'turnover' }
    ]
  }, 'basketball')!;
  assert.equal(b.shots.length, 1); assert.equal(b.shots[0].made, true); assert.equal(b.shots[0].team, 'home');
});

test('live alerts: kickoff, goals with baseline, full time, no burst on first sight', async () => {
  const { diffMatch, alertText } = await import('../src/services/liveAlerts');
  const now = new Date('2026-12-08T15:10:00Z'), ko = new Date('2026-12-08T15:00:00Z');
  assert.deepEqual(diffMatch({ homeScore: 0, awayScore: 0, status: 'scheduled' }, { homeScore: 0, awayScore: 0, status: 'live', kickoff: ko }, now), [{ type: 'kickoff' }]);
  assert.deepEqual(diffMatch(undefined, { homeScore: 2, awayScore: 1, status: 'live', kickoff: new Date('2026-12-08T13:30:00Z') }, now), []);
  assert.deepEqual(diffMatch({ homeScore: 1, awayScore: 1, status: 'live' }, { homeScore: 2, awayScore: 1, status: 'live', kickoff: ko }, now), [{ type: 'goal', side: 'home' }]);
  assert.deepEqual(diffMatch({ homeScore: 2, awayScore: 1, status: 'live' }, { homeScore: 2, awayScore: 1, status: 'live', kickoff: ko }, now), []);
  assert.deepEqual(diffMatch({ homeScore: 2, awayScore: 1, status: 'live' }, { homeScore: 2, awayScore: 1, status: 'finished', kickoff: new Date('2026-12-08T13:00:00Z') }, now), [{ type: 'fulltime' }]);
  assert.deepEqual(diffMatch({ homeScore: 2, awayScore: 1, status: 'live' }, { homeScore: 1, awayScore: 1, status: 'live', kickoff: ko }, now), []); // VAR: score went down
  const m = { id: 'x', home: 'Arsenal', away: 'Chelsea', homeScore: 2, awayScore: 1, homeId: 1, awayId: 2 };
  assert.match(alertText({ type: 'goal', side: 'home' }, m, 'Saka (12\')').title, /GOAL! Arsenal 2-1 Chelsea/);
  assert.match(alertText({ type: 'fulltime' }, m).message, /Arsenal won/);
});

test('push subscriptions are validated', async () => {
  const { validSubscription } = await import('../src/services/pushService');
  assert.equal(validSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'a', auth: 'b' } }), true);
  assert.equal(validSubscription({ endpoint: 'http://evil', keys: { p256dh: 'a', auth: 'b' } }), false);
  assert.equal(validSubscription({ endpoint: 'https://x', keys: {} }), false);
  assert.equal(validSubscription(null), false);
});

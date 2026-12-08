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

test('game scoring, names and weekly window', async () => {
  const { scoreGuess, displayName, periodStart } = await import('../src/services/gameService');
  assert.deepEqual(scoreGuess({ home: 2, away: 1 }, { home: 2, away: 1 }), { points: 5, outcome: 'exact' });
  assert.deepEqual(scoreGuess({ home: 3, away: 2 }, { home: 2, away: 1 }), { points: 3, outcome: 'diff' });
  assert.deepEqual(scoreGuess({ home: 1, away: 1 }, { home: 0, away: 0 }), { points: 3, outcome: 'diff' });
  assert.deepEqual(scoreGuess({ home: 2, away: 0 }, { home: 3, away: 1 }), { points: 3, outcome: 'diff' });
  assert.deepEqual(scoreGuess({ home: 3, away: 0 }, { home: 1, away: 0 }), { points: 2, outcome: 'result' });
  assert.deepEqual(scoreGuess({ home: 1, away: 0 }, { home: 0, away: 1 }), { points: 0, outcome: 'miss' });
  assert.deepEqual(scoreGuess({ home: 0, away: 0 }, { home: 1, away: 0 }), { points: 0, outcome: 'miss' });
  assert.equal(displayName('Kofi Mensah Boateng'), 'Kofi B.'); assert.equal(displayName('Ama'), 'Ama'); assert.equal(displayName(''), 'Player');
  assert.equal(periodStart('week', new Date('2026-12-10T12:00:00Z'))!.toISOString(), '2026-12-07T00:00:00.000Z'); // Thursday -> Monday
  assert.equal(periodStart('week', new Date('2026-12-06T23:59:00Z'))!.toISOString(), '2026-11-30T00:00:00.000Z'); // Sunday -> previous Monday
  assert.equal(periodStart('month', new Date('2026-12-10T12:00:00Z'))!.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(periodStart('all'), null);
});

test('streak: consecutive days, resets, one check-in per day, reward rules', async () => {
  const { nextStreak, rewardDue, previousDay, utcDay } = await import('../src/services/streakService');
  assert.deepEqual(nextStreak(undefined, '2026-12-08'), { count: 1, best: 1, lastDay: '2026-12-08', changed: true });
  assert.deepEqual(nextStreak({ count: 3, best: 5, lastDay: '2026-12-07' }, '2026-12-08'), { count: 4, best: 5, lastDay: '2026-12-08', changed: true });
  assert.equal(nextStreak({ count: 3, best: 5, lastDay: '2026-12-08' }, '2026-12-08').changed, false);
  assert.equal(nextStreak({ count: 9, best: 9, lastDay: '2026-12-05' }, '2026-12-08').count, 1);
  assert.equal(nextStreak({ count: 6, best: 6, lastDay: '2026-11-30' }, '2026-12-01').count, 7);
  assert.equal(previousDay('2026-03-01'), '2026-02-28'); assert.equal(utcDay(new Date('2026-12-08T23:59:59Z')), '2026-12-08');
  const now = new Date('2026-12-08T10:00:00Z'), old = new Date('2026-01-01');
  assert.equal(rewardDue(7, undefined, old, now), true); assert.equal(rewardDue(6, undefined, old, now), false);
  assert.equal(rewardDue(14, new Date('2026-12-04T10:00:00Z'), old, now), false); assert.equal(rewardDue(14, new Date('2026-11-30T10:00:00Z'), old, now), true);
  assert.equal(rewardDue(7, undefined, new Date('2026-12-08T02:00:00Z'), now), false); // brand-new account
});

test('chat validation blocks spam and enforces limits', async () => {
  const { validateChat, allow, chatOpen } = await import('../src/services/chatService');
  assert.deepEqual(validateChat('  What a   goal!  '), { ok: true, text: 'What a goal!' });
  for (const bad of ['', 'check bit.ly/x www.tips.com', 'join t.me/fixedtips', 'dm me for sure odds', 'call 0244123456', 'ask @tipsking now', 'aaaaaaaaaaaa', 'x'.repeat(281), 'visit mytips.com']) assert.equal(validateChat(bad).ok, false, bad);
  assert.equal(allow('k1', 2, 1000, 0), true); assert.equal(allow('k1', 2, 1000, 10), true); assert.equal(allow('k1', 2, 1000, 20), false); assert.equal(allow('k1', 2, 1000, 1500), true);
  const now = new Date('2026-12-08T12:00:00Z');
  assert.equal(chatOpen({ status: 'live', kickoff: new Date('2026-12-08T11:00:00Z') }, now), true);
  assert.equal(chatOpen({ status: 'scheduled', kickoff: new Date('2026-12-10T11:00:00Z') }, now), false);
  assert.equal(chatOpen({ status: 'scheduled', kickoff: new Date('2026-12-09T08:00:00Z') }, now), true);
  assert.equal(chatOpen({ status: 'finished', kickoff: new Date('2026-12-07T10:00:00Z') }, now), false);
});

test('highlights: only matching official videos are accepted', async () => {
  const { pickBest, youtubeId, manualClip, normalise } = await import('../src/services/highlightService');
  const ko = new Date('2026-12-08T15:00:00Z');
  const items = [
    { title: 'ARSENAL REACT to Chelsea win | Reaction', channelId: 'UCok', publishedAt: '2026-12-08T18:00:00Z' },
    { title: 'Arsenal 2-1 Chelsea | Premier League Highlights', channelId: 'UCfan', publishedAt: '2026-12-08T18:30:00Z' },
    { title: 'Arsenal 2-1 Chelsea | Extended Highlights', channelId: 'UCok', publishedAt: '2026-12-08T19:00:00Z' },
    { title: 'Arsenal v Chelsea | Highlights', channelId: 'UCok', publishedAt: '2026-12-01T19:00:00Z' }
  ];
  assert.equal(pickBest(items, 'Arsenal', 'Chelsea', ko, ['UCok'])!.title, 'Arsenal 2-1 Chelsea | Extended Highlights');
  assert.equal(pickBest(items, 'Arsenal', 'Chelsea', ko, ['UCnone']), null);
  assert.equal(pickBest(items, 'Arsenal', 'Liverpool', ko, ['UCok']), null);
  assert.equal(pickBest([{ title: 'Manchester United vs Man City Highlights', publishedAt: '2026-12-08T18:00:00Z' }], 'Manchester United', 'Manchester City', ko)?.title !== undefined, true);
  assert.equal(normalise('Atlético Madrid FC'), 'atletico madrid');
  assert.equal(youtubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5'), 'dQw4w9WgXcQ'); assert.equal(youtubeId('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(youtubeId('https://evil.com/watch?v=dQw4w9WgXcQ'), null); assert.equal(youtubeId('javascript:alert(1)'), null);
  assert.match(manualClip('https://youtu.be/dQw4w9WgXcQ').embedUrl, /^https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ/);
  assert.throws(() => manualClip('https://vimeo.com/1'));
});

test('weekly recap email and live channel post text', async () => {
  const { buildRecapEmail } = await import('../src/services/recapService');
  const html = buildRecapEmail({ name: 'Kofi <b>', picks: { won: 3, lost: 1, profit: 4.5 }, game: { points: 12, rank: 4, played: 5 }, fixtures: [{ label: 'Arsenal vs Chelsea', when: 'Sat, 12 Dec 15:00' }], topTipster: { name: 'AI Alpha', wins: 7, losses: 2 }, streak: 3, unsubscribe: 'https://x/u' });
  assert.match(html, /Kofi &lt;b&gt;/); assert.match(html, /3 won, 1 lost/); assert.match(html, /rank #4/); assert.match(html, /Arsenal vs Chelsea/); assert.match(html, /AI Alpha/); assert.match(html, /Unsubscribe/);
  const { buildLivePost, liveLeagueMatch } = await import('../src/services/liveChannel');
  const m = { id: 'abc', home: 'Arsenal', away: 'Chelsea & Co', homeScore: 2, awayScore: 1, homeId: 1, awayId: 2 };
  const t = buildLivePost({ type: 'goal', side: 'home' }, m, { scorer: 'Saka' });
  assert.match(t, /GOAL!/); assert.match(t, /Chelsea &amp; Co/); assert.match(t, /\/matches\/abc/); assert.match(t, /Saka scores for Arsenal/);
  assert.equal(buildLivePost({ type: 'kickoff' }, m, {}), '');
  assert.equal(liveLeagueMatch('English Premier League', 'premier, la liga'), true); assert.equal(liveLeagueMatch('Ghana Premier League', ''), false);
});

test('nhl: periods, OT label, progress and shot stats', () => {
  const ls = (...v: string[]) => v.map((x) => ({ displayValue: x }));
  const t = normalizeSummary({
    header: header('in', '2nd Period', '10:00', 2, { score: 2, ls: ls('1', '1') }, { score: 1, ls: ls('0', '1') }),
    boxscore: { teams: [{ homeAway: 'home', team: { id: '1' }, statistics: [{ name: 'shots', label: 'Shots', displayValue: '21' }, { name: 'hits', label: 'Hits', displayValue: '14' }] },
      { homeAway: 'away', team: { id: '2' }, statistics: [{ name: 'shots', label: 'Shots', displayValue: '17' }, { name: 'hits', label: 'Hits', displayValue: '9' }] }] },
    plays: [{ id: 'g1', text: 'Goal scored', scoringPlay: true, homeScore: 1, awayScore: 0, period: { number: 1 }, clock: { displayValue: '12:30' }, team: { id: '1' } }]
  }, 'nhl')!;
  assert.deepEqual(t.periods.map((p) => p.label), ['P1', 'P2']);
  assert.ok(Math.abs(t.progress - 0.5) < 0.01, `progress ${t.progress}`);
  assert.equal(t.stats.find((s) => s.label === 'Shots')?.home, '21');
  assert.equal(t.situation, null);
  assert.equal(t.events[0].scoring, true);
  const ot = normalizeSummary({ header: header('post', 'Final/OT', '0:00', 4, { score: 3, ls: ls('1', '1', '1', '0') }, { score: 3, ls: ls('1', '1', '1', '0') }) }, 'nhl')!;
  assert.deepEqual(ot.periods.map((p) => p.label), ['P1', 'P2', 'P3', 'OT']);
  assert.equal(ot.progress, 1);
});

test('kindForSport maps nhl', async () => {
  const { kindForSport } = await import('../src/services/liveTrackerService');
  assert.equal(kindForSport('nhl'), 'nhl');
});

test('bet of the day post: code is tap-to-copy, html is escaped, no code section when none', async () => {
  const { buildBetPost, validCode } = await import('../src/services/marketingService');
  const base = { date: new Date('2026-12-08T08:00:00Z'), record: { wins: 12, losses: 8 }, url: 'https://x.test/bet-of-the-day',
    bets: [{ kickoff: new Date('2026-12-08T19:00:00Z'), home: 'Arsenal', away: 'Chelsea <b>', league: 'Premier League', prediction: 'Over 2.5 Goals', odds: 1.85, confidence: 71, risk: 'medium' }] };
  const withCode = buildBetPost({ ...base, codes: [{ bookmaker: 'SportyBet', code: 'AB12CD', label: 'Safe' }] });
  assert.match(withCode, /<code>AB12CD<\/code>/);
  assert.match(withCode, /Chelsea &lt;b&gt;/);
  assert.match(withCode, /@ <b>1\.85<\/b>/);
  assert.match(withCode, /60% win rate/);
  assert.match(withCode, /18\+/);
  const none = buildBetPost({ ...base, codes: [] });
  assert.ok(!/Booking code/.test(none));
  assert.equal(validCode('AB12CD'), true);
  assert.equal(validCode('ab'), false);
  assert.equal(validCode('AB 12'), false);
  assert.equal(validCode('<script>'), false);
});

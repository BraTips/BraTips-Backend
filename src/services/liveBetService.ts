import { randomUUID } from 'node:crypto';
import { Match } from '../models/Match';
import { Prediction } from '../models/Prediction';
import { AutoBet, AutoBetSettings } from '../models/AutoBet';
import { checkPick, moneyFrom, parseSelection, selectionKey, stakeFor, type Selection } from './autoBetService';
import { sendTelegram } from './marketingService';
import * as pinnacle from './pinnacleClient';
import { PinnacleError } from './pinnacleClient';

const MINUTE = 60000;
const round = (v: number) => Number(v.toFixed(2));

// ---------------------------------------------------------------------------
// Matching our fixture to a Pinnacle event. Strict on purpose: no match means no bet.
// ---------------------------------------------------------------------------
const NOISE = new Set(['fc', 'cf', 'afc', 'sc', 'ac', 'fk', 'sk', 'cd', 'ud', 'club', 'de', 'the']);
const ALIAS: Record<string, string> = { utd: 'united', man: 'manchester', st: 'saint', munchen: 'munich', wolves: 'wolverhampton', spurs: 'tottenham' };
const VARIANT = /^(women|woman|w|ladies|youth|reserves?|ii|iii|b|u\d{2})$/;

export function teamTokens(name: string) {
  return name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').map((t) => ALIAS[t] || t).filter((t) => t && !NOISE.has(t));
}
export function compareTeams(a: string, b: string): 'same' | 'close' | 'different' {
  const x = new Set(teamTokens(a)), y = new Set(teamTokens(b));
  const variants = (s: Set<string>) => [...s].filter((t) => VARIANT.test(t)).sort().join();
  if (!x.size || !y.size || variants(x) !== variants(y)) return 'different';
  const [small, big] = x.size <= y.size ? [x, y] : [y, x];
  if (![...small].every((t) => big.has(t))) return 'different';
  return small.size === big.size ? 'same' : [...small].some((t) => t.length >= 4) ? 'close' : 'different';
}
export type PinnacleEvent = { id: number; leagueId: number; home: string; away: string };
export function findEvent(fixtures: any, home: string, away: string, kickoff: Date): PinnacleEvent | null {
  const found: PinnacleEvent[] = [];
  for (const league of fixtures?.league || []) for (const e of league.events || []) {
    // Live, corners and bookings markets are separate events with a parent or another result unit.
    if (e.parentId || e.liveStatus === 1 || (e.resultingUnit && !/^regular$/i.test(e.resultingUnit)) || /\(/.test(`${e.home}${e.away}`)) continue;
    if (Math.abs(new Date(e.starts).getTime() - kickoff.getTime()) > 10 * MINUTE) continue;
    const h = compareTeams(home, e.home), a = compareTeams(away, e.away);
    if (h === 'different' || a === 'different' || (h !== 'same' && a !== 'same')) continue;
    found.push({ id: e.id, leagueId: league.id, home: e.home, away: e.away });
  }
  return found.length === 1 ? found[0] : null;
}

export type LivePrice = { odds: number; bookmaker: string; maxRisk: number; request: Record<string, unknown> };
/** Full-match (90 minutes) price for a selection, with the fields needed to bet exactly that line. */
export function livePrice(odds: any, event: PinnacleEvent, s: Selection, homeTeamType: string | undefined, now: Date): LivePrice | null {
  const period = (odds?.leagues || []).flatMap((l: any) => l.events || []).find((e: any) => e.id === event.id)?.periods?.find((p: any) => p.number === 0);
  if (!period || period.status !== 1 || !(new Date(period.cutoff) > now) || !period.lineId) return null;
  const base = { oddsFormat: 'DECIMAL', winRiskStake: 'RISK', fillType: 'NORMAL', sportId: pinnacle.SOCCER, eventId: event.id, periodNumber: 0, lineId: period.lineId };
  const build = (price: number, volume: number, extra: Record<string, unknown>): LivePrice | null =>
    price > 1 && volume > 0 ? { odds: price, bookmaker: 'Pinnacle', maxRisk: price > 2 ? volume : volume / (price - 1), request: { ...base, ...extra } } : null;
  if (s.market === '1x2') {
    const homeTeam = String(homeTeamType || '').toUpperCase();
    if (homeTeam !== 'TEAM1' && homeTeam !== 'TEAM2') return null;
    const team = s.side === 'draw' ? 'DRAW' : (s.side === 'home') === (homeTeam === 'TEAM1') ? 'TEAM1' : 'TEAM2';
    return build(Number(period.moneyline?.[s.side]), Number(period.maxMoneyline), { betType: 'MONEYLINE', team });
  }
  const t = (period.totals || []).find((x: any) => x.points === s.line);
  if (!t) return null;
  return build(Number(t[s.side]), Number(t.max ?? period.maxTotal), { betType: 'TOTAL_POINTS', side: s.side.toUpperCase(), ...(t.altLineId ? { altLineId: t.altLineId } : {}) });
}

// ---------------------------------------------------------------------------
// Safety
// ---------------------------------------------------------------------------
/** Account-level problems: more attempts cannot help, so live betting switches itself off. */
const STOP_CODES = /^(NOT_CONFIGURED|LOCATION_BLOCKED|HTTP_401|HTTP_403|INVALID_CREDENTIALS|INVALID_AUTHORIZATION_HEADER|ACCOUNT_INACTIVE|NO_API_ACCESS|BLOCKED_BETTING|BLOCKED_CLIENT|INSUFFICIENT_FUNDS|INVALID_COUNTRY|INCOMPLETE_CUSTOMER_BETTING_PROFILE|INVALID_CUSTOMER_PROFILE|INVALID_ODDS_FORMAT|RESPONSIBLE_BETTING_.*)$/;

async function notify(cfg: any, text: string) {
  if (!cfg?.alertChatId) return;
  try { await sendTelegram(cfg.alertChatId, text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')); }
  catch (e: any) { console.warn('[live-bet] Telegram message failed:', String(e?.message || e)); }
}
async function stopLive(cfg: any, reason: string) {
  await AutoBetSettings.updateOne({ key: 'global', mode: 'live' }, { $set: { mode: 'off', stoppedReason: reason, stoppedAt: new Date() } });
  console.error('[live-bet] switched off:', reason);
  await notify(cfg, `Live betting switched itself OFF.\n${reason}`);
}

export async function checkLiveAccount() {
  if (!pinnacle.pinnacleConfigured()) return { configured: false, ok: false, error: 'Add PINNACLE_USERNAME and PINNACLE_PASSWORD to the server first.' };
  try {
    const [balance, status] = await Promise.all([pinnacle.getBalance(), pinnacle.getBettingStatus()]);
    const open = status.status !== 'ALL_BETTING_CLOSED';
    return { configured: true, ok: open && balance.availableBalance > 0, available: balance.availableBalance, currency: balance.currency,
      error: !open ? 'Pinnacle betting is closed right now.' : balance.availableBalance > 0 ? undefined : 'The Pinnacle account has no available balance.' };
  } catch (e: any) { return { configured: true, ok: false, error: `${e.message} (${e.code || 'error'})` }; }
}

// ---------------------------------------------------------------------------
// Real bets: confirm and settle from Pinnacle's own records
// ---------------------------------------------------------------------------
function accepted(b: any) {
  return { status: 'open', betId: b.betId, odds: Number(b.price), stake: Number(b.risk) };
}

/** Works out what happened to bets whose reply never arrived. */
async function confirmUncertain(now: Date) {
  // Wait 2 minutes so a request still in progress (20s timeout) is never judged early.
  const rows: any[] = await AutoBet.find({ real: true, status: 'placing', createdAt: { $lte: new Date(now.getTime() - 2 * MINUTE) } }).lean();
  for (const row of rows) {
    const created = new Date(row.createdAt), young = now.getTime() - created.getTime() < 25 * MINUTE;
    // Pinnacle remembers request ids for 30 minutes. After that, look the bet up in the account's bet list.
    const list: any[] = young ? (await pinnacle.getBetsByRequestId(row.uniqueRequestId)).straightBets || []
      : ((await pinnacle.getBetsBetween(new Date(created.getTime() - 5 * MINUTE), new Date(now.getTime() + MINUTE))).straightBets || []).filter((b: any) => b.eventId === row.eventId && Math.abs(Number(b.risk) - row.stake) < 0.02);
    const b = list[0];
    if (b?.betStatus === 'PENDING_ACCEPTANCE') continue;
    const placed = b?.betId && b.betStatus !== 'NOT_ACCEPTED';
    await AutoBet.updateOne({ _id: row._id, status: 'placing' }, { $set: placed ? accepted(b) : { status: 'rejected', errorCode: 'NOT_PLACED' } });
  }
}

export function realResult(b: any): { status: 'won' | 'lost' | 'void'; profit: number } | null {
  const s = b.betStatus, wl = b.winLoss === null || b.winLoss === undefined ? NaN : Number(b.winLoss);
  if (s === 'WON') return { status: 'won', profit: round(Number.isFinite(wl) ? wl : Number(b.win)) };
  if (s === 'LOST' || s === 'LOSE') return { status: 'lost', profit: round(Number.isFinite(wl) ? wl : -Number(b.risk)) };
  if (['PUSHED', 'REFUNDED', 'CANCELLED'].includes(s)) return { status: 'void', profit: round(Number.isFinite(wl) ? wl : 0) };
  return null;
}

/** Runs in every mode, so real bets are still confirmed and settled after live betting is switched off. */
export async function syncRealBets(now = new Date()) {
  if (!pinnacle.pinnacleConfigured()) return;
  await confirmUncertain(now);
  const open: any[] = await AutoBet.find({ real: true, status: 'open', kickoff: { $lte: new Date(now.getTime() - 100 * MINUTE) } }).sort({ kickoff: 1 }).limit(100).lean();
  if (!open.length) return;
  const bets: any[] = (await pinnacle.getBetsById(open.map((b) => b.betId))).straightBets || [];
  for (const row of open) {
    const b = bets.find((x) => x.betId === row.betId), r = b && realResult(b);
    if (r) await AutoBet.updateOne({ _id: row._id, status: 'open' }, { $set: { ...r, settledAt: now } });
  }
}

// ---------------------------------------------------------------------------
// Placing real bets
// ---------------------------------------------------------------------------
let fixtureCache: { at: number; data: any } | null = null, leagueCache: { at: number; data: any } | null = null, lastOddsCall = 0;
export function resetLiveCaches() { fixtureCache = null; leagueCache = null; lastOddsCall = 0; }

export async function runLive(now: Date, cfg: any, matches: any[]) {
  const skipped: Record<string, number> = {}, skip = (r: string) => { skipped[r] = (skipped[r] || 0) + 1; };
  let placed = 0;
  const done = () => ({ placed, skipped });
  try {
    if (!(cfg.liveMaxStake > 0) || !(cfg.liveMaxDailyRisk > 0)) { await stopLive(cfg, 'Live limits are missing.'); return done(); }
    // One bet per match depends on this unique index, so make sure it exists before spending money.
    await AutoBet.init();
    if (await AutoBet.exists({ real: true, status: 'placing' })) { skip('waiting to confirm an earlier real bet'); return done(); }

    const wanted: any[] = [];
    for (const match of matches) {
      if (await AutoBet.exists({ matchId: match._id })) continue;
      const picks: any[] = await Prediction.find({ matchId: match._id, status: 'published', systemGenerated: true, source: 'ensemble' }).lean();
      const usable = picks.map((p) => ({ p, s: parseSelection(p.prediction) })).filter((x) => { if (!x.s) skip('market not supported'); return x.s; });
      if (usable.length) wanted.push({ match, usable });
    }
    if (!wanted.length) return done();
    if (now.getTime() - lastOddsCall < 125000) { skip('waiting for the Pinnacle request limit'); return done(); }

    if (!fixtureCache || now.getTime() - fixtureCache.at > 30 * MINUTE) fixtureCache = { at: now.getTime(), data: await pinnacle.getFixtures() };
    if (!leagueCache || now.getTime() - leagueCache.at > 24 * 60 * MINUTE) leagueCache = { at: now.getTime(), data: await pinnacle.getLeagues() };
    const matched: any[] = [];
    for (const w of wanted) {
      const m: any = await Match.findById(w.match._id).populate('homeTeamId', 'name').populate('awayTeamId', 'name').lean();
      const event = m && findEvent(fixtureCache.data, m.homeTeamId?.name || '', m.awayTeamId?.name || '', new Date(m.kickoff));
      if (event) matched.push({ ...w, event }); else skip('match not found on Pinnacle');
    }
    if (!matched.length) return done();
    const account = await pinnacle.getBalance();
    if (account.currency !== cfg.liveCurrency) { await stopLive(cfg, `The account currency changed from ${cfg.liveCurrency} to ${account.currency}. Set your limits again.`); return done(); }
    lastOddsCall = now.getTime();
    const odds = await pinnacle.getOdds(matched.map((m) => m.event.id), account.currency);
    let available = Number(account.availableBalance);

    for (const { match, usable, event } of matched) {
      const homeTeamType = (leagueCache.data.leagues || []).find((l: any) => l.id === event.leagueId)?.homeTeamType;
      let best: any = null;
      for (const { p, s } of usable) {
        const price = livePrice(odds, event, s, homeTeamType, now), r = checkPick(p, price, cfg);
        if ('skip' in r) skip(r.skip); else if (!best || r.edge > best.edge) best = { p, s, price, ...r };
      }
      if (!best) continue;

      const history: any[] = await AutoBet.find({ real: true, status: { $ne: 'rejected' } }).lean();
      const money = { ...moneyFrom(history, 0, now), balance: available + Number(account.outstandingTransactions) };
      const size = stakeFor({ ...cfg, maxStake: Math.min(cfg.liveMaxStake, best.price.maxRisk) }, money);
      if ('skip' in size) { skip(size.skip); continue; }
      if (size.stake > available) { skip('balance too low'); continue; }
      if (money.lostToday + money.openStakes + size.stake > cfg.liveMaxDailyRisk + 1e-9) { skip('live daily limit reached'); continue; }
      // Read the switch again right before spending, so Stop works in the middle of a run.
      if (!(await AutoBetSettings.exists({ key: 'global', mode: 'live' }))) return done();

      const uniqueRequestId = randomUUID();
      let row: any;
      // Saved before the request goes out: a crash or timeout can never lose track of a real bet.
      try {
        row = await AutoBet.create({ real: true, status: 'placing', uniqueRequestId, eventId: event.id, matchId: match._id, predictionId: best.p._id, fixture: `${event.home} vs ${event.away}`, league: best.p.league, kickoff: match.kickoff,
          prediction: best.p.prediction, selection: selectionKey(best.s), pickOdds: best.p.odds, odds: best.price.odds, bookmaker: 'Pinnacle', probability: Number(best.probability.toFixed(4)), edge: Number(best.edge.toFixed(4)), stake: size.stake, currency: account.currency });
      } catch (e: any) { if (e?.code === 11000) continue; throw e; }

      let reply: any;
      // acceptBetterLine takes improvements only. A worse price comes back as LINE_CHANGED and nothing is bet.
      try { reply = await pinnacle.placeStraightBet({ ...best.price.request, uniqueRequestId, stake: size.stake, acceptBetterLine: true }); }
      catch (e: any) {
        if (!(e instanceof PinnacleError) || !e.definite) { skip('waiting to confirm an earlier real bet'); return done(); }
        await AutoBet.updateOne({ _id: row._id }, { $set: { status: 'rejected', errorCode: e.code } });
        throw e;
      }
      if (reply.status === 'ACCEPTED' && reply.betId) {
        await AutoBet.updateOne({ _id: row._id }, { $set: accepted(reply) });
        placed++; available -= Number(reply.risk);
        await notify(cfg, `REAL BET PLACED on Pinnacle\n${row.fixture}\n${row.prediction} at ${Number(reply.price).toFixed(2)}\nStake: ${Number(reply.risk).toFixed(2)} ${account.currency}\nBet ID: ${reply.betId}`);
      } else if (reply.status === 'PROCESSED_WITH_ERROR' && reply.errorCode && reply.errorCode !== 'DUPLICATED_REQUEST') {
        await AutoBet.updateOne({ _id: row._id }, { $set: { status: 'rejected', errorCode: reply.errorCode } });
        skip(`Pinnacle refused: ${reply.errorCode}`);
        if (STOP_CODES.test(reply.errorCode)) { await stopLive(cfg, `Pinnacle refused a bet: ${reply.errorCode}`); return done(); }
      } else { skip('waiting to confirm an earlier real bet'); return done(); }
    }
  } catch (e: any) {
    if (!(e instanceof PinnacleError)) throw e;
    skip(`Pinnacle error: ${e.code}`);
    if (STOP_CODES.test(e.code)) await stopLive(cfg, `${e.message} (${e.code})`);
  }
  return done();
}

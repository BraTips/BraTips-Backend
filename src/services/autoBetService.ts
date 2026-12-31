import { Match } from '../models/Match';
import { Prediction } from '../models/Prediction';
import { AutoBet, AutoBetSettings, getAutoBetSettings, type IAutoBetSettings } from '../models/AutoBet';
import { fetchFixtureOdds, flattenOdds } from './providerService';
import { sendTelegram } from './marketingService';
import { runLive, syncRealBets } from './liveBetService';

const round = (v: number, d = 2) => Number(v.toFixed(d));
const MINUTE = 60000;
/** After the lineup check (10-75 min before kickoff) has had a chance to run. */
const OPEN_FROM = 60 * MINUTE, OPEN_UNTIL = 10 * MINUTE;
/** espnFootball.oddsRows fills in -110 (1.909) when the total has no price, so that value cannot be trusted. */
const PLACEHOLDER_TOTAL_ODDS = 1.909;

export type Selection = { market: '1x2'; side: 'home' | 'draw' | 'away' } | { market: 'total'; side: 'over' | 'under'; line: number };
export type Price = { odds: number; bookmaker?: string };

/** Only markets the odds feed really prices. Anything else returns null and is never bet. */
export function parseSelection(label: string): Selection | null {
  const s = label.trim().toLowerCase();
  if (s === 'home win') return { market: '1x2', side: 'home' };
  if (s === 'away win') return { market: '1x2', side: 'away' };
  if (s === 'draw') return { market: '1x2', side: 'draw' };
  const t = s.match(/^(over|under) (\d+(?:\.\d+)?) goals$/);
  if (!t) return null;
  const line = Number(t[2]);
  // Quarter lines (2.25, 2.75) split the stake; not supported.
  return Number.isInteger(line * 2) ? { market: 'total', side: t[1] as 'over' | 'under', line } : null;
}

export const selectionKey = (s: Selection) => (s.market === '1x2' ? s.side : `${s.side}:${s.line}`);

/** Current price for a selection. With several bookmakers the lowest is used, so practice results aren't flattered. */
export function findPrice(s: Selection, rows: any[]): Price | null {
  const label = s.market === '1x2' ? { home: '1', draw: 'X', away: '2' }[s.side] : null;
  const prices = rows.filter((r) => {
    if (!(Number(r.value) > 1)) return false;
    if (s.market === '1x2') return r.marketId === 1 && r.label === label;
    const m = String(r.label).toLowerCase().match(/^(over|under) (\d+(?:\.\d+)?)$/);
    return r.marketId === 80 && m?.[1] === s.side && Number(m[2]) === s.line && Number(r.value) !== PLACEHOLDER_TOTAL_ODDS;
  }).sort((a, b) => a.value - b.value);
  return prices.length ? { odds: Number(prices[0].value), bookmaker: prices[0].bookmakerName || undefined } : null;
}

export type Money = { balance: number; openStakes: number; lostToday: number; betsToday: number };
type Rules = Pick<IAutoBetSettings, 'stakePct' | 'maxStake' | 'maxRiskPct' | 'maxBetsPerDay' | 'minEdge' | 'maxEdge' | 'minOdds' | 'maxOdds' | 'maxOddsDropPct'>;

/** Flat percentage of balance. Never grows after a loss. */
export function stakeFor(rules: Rules, m: Money): { stake: number } | { skip: string } {
  if (m.betsToday >= rules.maxBetsPerDay) return { skip: 'daily bet count reached' };
  const stake = Math.floor(Math.min(m.balance * rules.stakePct / 100, rules.maxStake) * 100) / 100;
  if (!(stake >= 0.01) || stake > m.balance - m.openStakes) return { skip: 'balance too low' };
  // Worst case: every open bet loses. That must still be inside the daily risk limit.
  if (m.lostToday + m.openStakes + stake > m.balance * rules.maxRiskPct / 100 + 1e-9) return { skip: 'risk limit reached' };
  return { stake };
}

export function checkPick(p: any, price: Price | null, rules: Rules): { edge: number; probability: number } | { skip: string } {
  if (p.oddsSource !== 'bookmaker') return { skip: 'pick has no real bookmaker price' };
  if (p.aiReview?.verdict === 'caution') return { skip: 'lineup check says caution' };
  if (!price) return { skip: 'no current price' };
  if (price.odds < rules.minOdds || price.odds > rules.maxOdds) return { skip: 'odds outside range' };
  if (price.odds < Number(p.odds) * (1 - rules.maxOddsDropPct / 100)) return { skip: 'odds dropped too far' };
  // modelScore is the final probability in %. `confidence` is a display score, and aiProbability is before the guardrail.
  const probability = Number(p.modelScore) / 100;
  if (!(probability > 0 && probability < 1)) return { skip: 'no probability' };
  const edge = probability * price.odds - 1;
  if (edge < rules.minEdge) return { skip: 'edge too small' };
  if (edge > rules.maxEdge) return { skip: 'edge suspiciously large' };
  return { edge, probability };
}

export function settleSelection(s: Selection, home: number, away: number): 'won' | 'lost' | 'void' {
  if (s.market === '1x2') return (s.side === 'home' ? home > away : s.side === 'away' ? away > home : home === away) ? 'won' : 'lost';
  const total = home + away;
  if (total === s.line) return 'void';
  return (s.side === 'over') === (total > s.line) ? 'won' : 'lost';
}

export const profitFor = (status: 'won' | 'lost' | 'void', stake: number, odds: number) =>
  status === 'won' ? round(stake * (odds - 1)) : status === 'lost' ? -stake : 0;

const dayStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

export function moneyFrom(bets: any[], startBankroll: number, now: Date): Money {
  const today = dayStart(now);
  const sum = (xs: any[], f: (b: any) => number) => xs.reduce((n, b) => n + f(b), 0);
  const settled = bets.filter((b) => b.status !== 'open');
  return {
    balance: round(startBankroll + sum(settled, (b) => b.profit)),
    openStakes: round(sum(bets.filter((b) => b.status === 'open'), (b) => b.stake)),
    // Losses only: a win earlier in the day does not buy extra risk.
    lostToday: round(sum(settled.filter((b) => b.status === 'lost' && new Date(b.settledAt) >= today), (b) => b.stake)),
    betsToday: bets.filter((b) => new Date(b.createdAt) >= today).length
  };
}

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function buildAlert(b: any, maxOddsDropPct: number) {
  return [`<b>${esc(b.fixture)}</b>`, esc(b.league), `Kickoff ${new Date(b.kickoff).toISOString().slice(11, 16)} GMT`, '',
    `Pick: <b>${esc(b.prediction)}</b>`, `Odds seen: ${b.odds.toFixed(2)}${b.bookmaker ? ` (${esc(b.bookmaker)})` : ''}`,
    `Skip it below: ${(Math.ceil(Math.max(b.pickOdds * (1 - maxOddsDropPct / 100), 1.01) * 100) / 100).toFixed(2)}`,
    `Practice stake: ${b.stake.toFixed(2)} ${esc(b.currency)}`, '', 'Recorded as a practice bet. No real bet was placed.'].filter((x, i) => i !== 1 || x).join('\n');
}

const priceRows = async (externalId?: string) => (externalId ? flattenOdds(await fetchFixtureOdds(String(externalId), 'pre-match')) : []);

export async function settleAutoBets(now = new Date()) {
  const open: any[] = await AutoBet.find({ real: { $ne: true }, status: 'open', kickoff: { $lte: now } }).lean();
  let settled = 0;
  for (const b of open) {
    const m: any = await Match.findById(b.matchId).select('status homeScore awayScore').lean();
    const s = parseSelection(b.prediction);
    const status = !m || !s || ['postponed', 'cancelled'].includes(m.status) ? 'void' : m.status === 'finished' ? settleSelection(s, m.homeScore, m.awayScore) : null;
    if (!status) continue;
    const r = await AutoBet.updateOne({ _id: b._id, status: 'open' }, { $set: { status, profit: profitFor(status, b.stake, b.odds), settledAt: now } });
    settled += r.modifiedCount;
  }
  return settled;
}

/** Keeps overwriting the price in the last 15 minutes; the final write is the closing price. */
async function recordClosingOdds(now: Date) {
  const soon: any[] = await AutoBet.find({ real: { $ne: true }, status: 'open', kickoff: { $gt: now, $lte: new Date(now.getTime() + 15 * MINUTE) } }).lean();
  for (const b of soon) {
    try {
      const m: any = await Match.findById(b.matchId).select('externalId').lean();
      const s = parseSelection(b.prediction);
      const price = s && findPrice(s, await priceRows(m?.externalId));
      if (price) await AutoBet.updateOne({ _id: b._id }, { $set: { closingOdds: price.odds } });
    } catch (e: any) { console.warn('[autobet] closing price failed:', String(e?.message || e)); }
  }
}

let running = false;
export async function runAutoBet(now = new Date()) {
  if (running) return { placed: 0, skipped: {} as Record<string, number>, busy: true };
  running = true;
  try {
    // Open bets are always settled, even after switching the mode off.
    await settleAutoBets(now);
    await syncRealBets(now).catch((e: any) => console.error('[live-bet] could not check real bets:', String(e?.message || e)));
    const doc: any = await getAutoBetSettings();
    const cfg: any = doc.toObject(); // plain values: a mongoose document cannot be spread
    if (cfg.mode === 'off') return { placed: 0, skipped: {} as Record<string, number> };
    await recordClosingOdds(now);

    const skipped: Record<string, number> = {};
    const skip = (reason: string) => { skipped[reason] = (skipped[reason] || 0) + 1; };
    let placed = 0;
    const matches: any[] = await Match.find({ status: 'scheduled', kickoff: { $gte: new Date(now.getTime() + OPEN_UNTIL), $lte: new Date(now.getTime() + OPEN_FROM) } }).sort({ kickoff: 1 }).lean();
    if (cfg.mode === 'live') {
      const r = await runLive(now, cfg, matches);
      await AutoBetSettings.updateOne({ key: 'global' }, { $set: { lastRun: { at: now, ...r } } });
      return r;
    }
    for (const match of matches) {
      if (await AutoBet.exists({ matchId: match._id })) continue;
      const picks: any[] = await Prediction.find({ matchId: match._id, status: 'published', systemGenerated: true, source: 'ensemble' }).lean();
      const usable = picks.map((p) => ({ p, s: parseSelection(p.prediction) })).filter((x) => { if (!x.s) skip('market not supported'); return x.s; });
      if (!usable.length) continue;
      let rows: any[];
      try { rows = await priceRows(match.externalId); } catch { skip('price feed failed'); continue; }

      let best: any = null;
      for (const { p, s } of usable) {
        const price = findPrice(s!, rows), r = checkPick(p, price, cfg);
        if ('skip' in r) skip(r.skip); else if (!best || r.edge > best.edge) best = { p, s, price, ...r };
      }
      if (!best) continue;
      const history: any[] = await AutoBet.find({ real: { $ne: true } }).select('status stake profit settledAt createdAt').lean();
      const size = stakeFor(cfg, moneyFrom(history, cfg.startBankroll, now));
      if ('skip' in size) { skip(size.skip); continue; }

      let bet: any;
      try {
        bet = await AutoBet.create({ matchId: match._id, predictionId: best.p._id, fixture: best.p.fixture, league: best.p.league, kickoff: match.kickoff, prediction: best.p.prediction,
          selection: selectionKey(best.s), pickOdds: best.p.odds, odds: best.price.odds, bookmaker: best.price.bookmaker, probability: round(best.probability, 4), edge: round(best.edge, 4), stake: size.stake, currency: cfg.currency });
      } catch (e: any) { if (e?.code === 11000) continue; throw e; }
      placed++;
      if (cfg.mode === 'alert' && cfg.alertChatId) {
        try { await sendTelegram(cfg.alertChatId, buildAlert(bet, cfg.maxOddsDropPct)); await AutoBet.updateOne({ _id: bet._id }, { $set: { alertedAt: new Date() } }); }
        catch (e: any) { await AutoBet.updateOne({ _id: bet._id }, { $set: { alertError: String(e?.message || e).slice(0, 300) } }); }
      }
    }
    await AutoBetSettings.updateOne({ key: 'global' }, { $set: { lastRun: { at: now, placed, skipped } } });
    return { placed, skipped };
  } finally { running = false; }
}

export function summarise(bets: any[], startBankroll: number, now = new Date()) {
  const settled = bets.filter((b) => b.status !== 'open'), decided = settled.filter((b) => b.status !== 'void');
  const count = (s: string) => settled.filter((b) => b.status === s).length;
  const staked = decided.reduce((n, b) => n + b.stake, 0), profit = settled.reduce((n, b) => n + b.profit, 0);
  const closed = bets.filter((b) => b.closingOdds > 1);
  return {
    ...moneyFrom(bets, startBankroll, now), settled: settled.length, won: count('won'), lost: count('lost'), void: count('void'),
    staked: round(staked), profit: round(profit), roiPct: staked ? round(profit / staked * 100) : null,
    // Positive = the odds taken beat the price just before kickoff. Tells you more than profit on a small sample.
    avgClosingLineValuePct: closed.length ? round(closed.reduce((n, b) => n + (b.odds / b.closingOdds - 1) * 100, 0) / closed.length) : null,
    note: decided.length < 300 ? `Only ${decided.length} settled bets. Too few to tell skill from luck.` : undefined
  };
}

import { evaluateMarket, settledUnits } from './resultService';
import { summarise } from '../routes/results';

/** Pure calculations for the past-results report. Nothing here touches the database. */
export type Reason = 'stats' | 'push' | 'voidCharged' | 'inventedOdds';
export const REASONS: Record<Reason, string> = {
  stats: 'Corners/cards/shots picks settled from goals (now refunded)',
  push: 'Landed exactly on the goal line (now refunded)',
  voidCharged: 'Void picks that were charged a stake (now 0)',
  inventedOdds: 'Odds our own model made up (now no profit or loss)'
};
export type Group = 'public' | 'aiTipsters' | 'humanTipsters' | 'seededTipsters';
export const GROUPS: Record<Group, string> = {
  public: 'PUBLIC RECORD (BraTipsters model, shown on the Results page)', aiTipsters: 'AI TIPSTERS', humanTipsters: 'HUMAN TIPSTERS', seededTipsters: 'SEEDED TIPSTERS (made-up people and records)'
};

export function groupOf(p: any): Group {
  if (p.systemGenerated) return 'public';
  if (p.seeded) return 'seededTipsters';
  return p.source === 'ai-tipster' ? 'aiTipsters' : 'humanTipsters';
}

const oldProfit = (p: any) => (Number.isFinite(p.profit) ? p.profit : p.status === 'won' ? Number(p.odds || 0) - 1 : p.status === 'lost' ? -1 : 0);

/** What a settled pick should have been. Only known faults are corrected; other differences are reported, not changed. */
export function correct(p: any, match?: any) {
  const reasons: Reason[] = [];
  let status = p.status, differs = false;
  if (match?.status === 'finished' && !p.gameId && p.status !== 'void') {
    const now = evaluateMarket(String(p.prediction || ''), match);
    if (now === 'void') {
      const line = String(p.prediction).toLowerCase().match(/(over|under)\s*\d+(\.\d+)?/);
      if (/\b(corners?|cards?|bookings?|shots?|offsides?|fouls?|throw[- ]?ins?)\b/i.test(p.prediction)) { status = 'void'; reasons.push('stats'); }
      else if (line) { status = 'void'; reasons.push('push'); }
      else differs = true;
    } else if (now && now !== p.status) differs = true;
  }
  const before = oldProfit(p), units = settledUnits(p, status);
  if (p.status === 'void' && before !== 0) reasons.push('voidCharged');
  if (units.unpriced && status !== 'void') reasons.push('inventedOdds');
  // Keep the stored profit when none of the faults apply.
  return { before: { ...p, profit: before }, after: { ...p, status, profit: reasons.length ? units.profit : before, unpriced: units.unpriced || undefined }, reasons, differs };
}

export function audit(rows: any[], matches: Map<string, any>) {
  const groups = new Map<Group, { before: any[]; after: any[]; reasons: Record<Reason, { picks: number; units: number }>; differs: number; noScore: number }>();
  for (const p of rows) {
    const key = groupOf(p);
    if (!groups.has(key)) groups.set(key, { before: [], after: [], differs: 0, noScore: 0, reasons: { stats: { picks: 0, units: 0 }, push: { picks: 0, units: 0 }, voidCharged: { picks: 0, units: 0 }, inventedOdds: { picks: 0, units: 0 } } });
    const g = groups.get(key)!, match = p.matchId ? matches.get(String(p.matchId)) : undefined;
    const c = correct(p, match);
    g.before.push(c.before); g.after.push(c.after);
    if (c.differs) g.differs++;
    if (!p.gameId && !match) g.noScore++;
    // Each pick is counted once, under its first reason, so the lines add up to the total change.
    if (c.reasons.length) { const r = g.reasons[c.reasons[0]]; r.picks++; r.units += c.after.profit - c.before.profit; }
  }
  return [...groups.entries()].map(([group, g]) => ({ group, before: summarise(g.before), after: summarise(g.after), reasons: g.reasons, changed: Object.values(g.reasons).reduce((n, r) => n + r.picks, 0), differs: g.differs, noScore: g.noScore }));
}

const signed = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(2)}`;
export function formatReport(result: ReturnType<typeof audit>, extra: { betsOfDay: number; accumulatorLegs: number; seededProfiles: number }) {
  const out: string[] = ['PAST RESULTS REPORT', 'Read-only. Nothing was changed.', ''];
  const line = (label: string, a: string | number, b: string | number) => out.push(`  ${label.padEnd(16)}${String(a).padStart(12)}${String(b).padStart(12)}`);
  const pct = (n: number | null) => (n === null ? '-' : `${n.toFixed(2)}%`);
  for (const key of Object.keys(GROUPS) as Group[]) {
    const g = result.find((r) => r.group === key);
    if (!g) continue;
    out.push(GROUPS[key]); line('', 'Now', 'Corrected');
    line('Settled picks', g.before.picks, g.after.picks); line('Won', g.before.won, g.after.won); line('Lost', g.before.lost, g.after.lost); line('Void', g.before.void, g.after.void);
    line('Win rate', pct(g.before.winRate), pct(g.after.winRate)); line('Profit (units)', signed(g.before.profit), signed(g.after.profit)); line('Return', pct(g.before.roi), pct(g.after.roi));
    line('Real-odds picks', '-', g.after.priced);
    out.push('', `  ${g.changed} picks would change:`);
    for (const r of Object.keys(REASONS) as Reason[]) if (g.reasons[r].picks) out.push(`    ${String(g.reasons[r].picks).padStart(6)}  ${REASONS[r]}: ${signed(g.reasons[r].units)} units`);
    if (g.differs) out.push(`  ${g.differs} other picks don't match the stored score. Check these by hand; they are not corrected here.`);
    if (g.noScore) out.push(`  ${g.noScore} picks have no stored match, so their result could not be checked.`);
    out.push('');
  }
  if (!result.length) out.push('No settled picks found.', '');
  out.push('ALSO AFFECTED', `  Bets of the Day settled on corners/cards/shots: ${extra.betsOfDay}`, `  Accumulator legs settled on corners/cards/shots: ${extra.accumulatorLegs}`, `  Active seeded (made-up) tipster profiles: ${extra.seededProfiles}`, '',
    'LIMIT', '  Picks saved with an invented 1.91 price look the same as real 1.91 prices, so they are not corrected.');
  return out.join('\n');
}

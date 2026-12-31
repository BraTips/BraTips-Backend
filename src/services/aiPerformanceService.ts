import { Prediction } from '../models/Prediction';
import { User } from '../models/User';
import { getAiSettings } from '../models/AiSettings';
import { marketCategory } from '../utils/markets';
import { summarise } from '../routes/results';
import { notifyMany } from './notificationService';

/** Settled system picks in the last `days`, grouped every way the admin needs to spot a weak market. */
export async function aiPerformance(days = 60) {
  const since = new Date(Date.now() - days * 86400000);
  const rows: any[] = await Prediction.find({ systemGenerated: true, status: { $in: ['won', 'lost', 'void'] }, $or: [{ resultAt: { $gte: since } }, { resultAt: { $exists: false }, updatedAt: { $gte: since } }] })
    .select('prediction odds status profit unpriced league sport aiControlled isPremium').limit(50000).lean();
  const group = (key: (p: any) => string) => {
    const m = new Map<string, any[]>(); for (const p of rows) { const k = key(p); if (!m.has(k)) m.set(k, []); m.get(k)!.push(p); }
    return [...m.entries()].map(([name, list]) => ({ name, ...summarise(list) }));
  };
  const combos = group((p) => `${marketCategory(p.prediction)}|${p.league || 'Other'}`).map((g) => { const [category, league] = g.name.split('|'); return { ...g, category, league }; });
  return {
    days, overall: summarise(rows),
    byMarket: group((p) => marketCategory(p.prediction)).sort((a, b) => b.picks - a.picks),
    byLeague: group((p) => p.league || 'Other').sort((a, b) => b.picks - a.picks).slice(0, 30),
    bySource: group((p) => (p.aiControlled ? 'AI decided' : 'Statistical fallback')),
    byTier: group((p) => (p.isPremium ? 'Premium' : 'Free')),
    weakest: combos.filter((c) => c.priced >= 15).sort((a, b) => (a.roi ?? 0) - (b.roi ?? 0)).slice(0, 12)
  };
}

/** Daily rule: pause any market family (everywhere, or in one competition) that keeps losing money. */
export async function runAutoPause() {
  const settings = await getAiSettings();
  if (!settings.autoPauseEnabled) return { paused: [] as string[] };
  const perf = await aiPerformance(settings.autoPauseDays);
  const min = settings.autoPauseMinPicks, limit = settings.autoPauseRoi;
  const paused: string[] = [];
  const has = (category: string, league?: string) => settings.pausedMarkets.some((p) => p.category === category && (p.league || '') === (league || ''));
  for (const m of perf.byMarket) {
    if (m.priced >= min && (m.roi ?? 0) <= limit && !has(m.name)) {
      settings.pausedMarkets.push({ category: m.name, auto: true, pausedAt: new Date(), reason: `${m.roi}% return over ${m.priced} picks in ${settings.autoPauseDays} days` } as any); paused.push(m.name);
    }
  }
  for (const c of perf.weakest) {
    if (c.priced >= min && (c.roi ?? 0) <= limit && c.league !== 'Other' && !has(c.category) && !has(c.category, c.league)) {
      settings.pausedMarkets.push({ category: c.category, league: c.league, auto: true, pausedAt: new Date(), reason: `${c.roi}% return over ${c.priced} picks in ${settings.autoPauseDays} days` } as any); paused.push(`${c.category} in ${c.league}`);
    }
  }
  if (paused.length) {
    await settings.save();
    const admins = await User.find({ role: 'admin', status: 'active' }).select('_id').lean();
    await notifyMany(admins.map((a) => a._id), { type: 'system', audience: 'admin', title: 'Markets paused automatically', message: `Losing markets paused: ${paused.join(', ')}. Review them in AI control.`, link: '/ai-performance' });
  }
  return { paused };
}

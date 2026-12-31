import mongoose from 'mongoose';
import { disconnectDatabase } from '../config/database';
import { env } from '../config/env';
import { BetOfDay } from '../models/BetOfDay';
import { DailyAccumulator } from '../models/DailyAccumulator';
import { Match } from '../models/Match';
import { Prediction } from '../models/Prediction';
import { TipsterProfile } from '../models/TipsterProfile';
import { audit, formatReport } from '../services/pastResultsAudit';

/**
 * Shows how past results would change under the corrected settlement rules. READ-ONLY:
 * it only runs find/count queries, and mongoose is told not to create indexes or collections.
 * Run: npm run report:past-results
 */
async function main() {
  mongoose.set('autoIndex', false); mongoose.set('autoCreate', false);
  await mongoose.connect(env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  const settled = { status: { $in: ['won', 'lost', 'void'] } };
  const rows: any[] = await Prediction.find(settled).select('prediction odds status profit oddsSource systemGenerated seeded source matchId gameId').lean();
  const ids = [...new Set(rows.filter((r) => r.matchId).map((r) => String(r.matchId)))];
  const matches = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 2000) for (const m of await Match.find({ _id: { $in: ids.slice(i, i + 2000) } }).select('status homeScore awayScore').lean()) matches.set(String(m._id), m);
  const stats = /\b(corners?|cards?|bookings?|shots?|offsides?|fouls?|throw[- ]?ins?)\b/i, decided = ['won', 'lost'];
  const [betsOfDay, accumulators, seededProfiles] = await Promise.all([
    BetOfDay.countDocuments({ status: { $in: decided }, prediction: stats } as any),
    DailyAccumulator.find({ 'legs.prediction': stats }).select('legs').lean(),
    TipsterProfile.countDocuments({ seeded: true, active: true })
  ]);
  const accumulatorLegs = (accumulators as any[]).flatMap((a) => a.legs).filter((l) => decided.includes(l.result) && stats.test(l.prediction)).length;
  console.log(`\n${formatReport(audit(rows, matches), { betsOfDay, accumulatorLegs, seededProfiles })}\n`);
}
main().then(() => disconnectDatabase()).then(() => process.exit(0)).catch(async (e) => { console.error('Report failed:', e?.message || e); await disconnectDatabase().catch(() => {}); process.exit(1); });

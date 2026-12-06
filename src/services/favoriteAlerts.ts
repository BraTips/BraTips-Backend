import { Prediction } from '../models/Prediction';
import { User } from '../models/User';
import { notifyMany } from './notificationService';

/**
 * In-app alert when a pick is published for a team or competition a member follows.
 * One alert per member per match per day, however many picks the match gets.
 */
export async function runFavoriteAlerts() {
  const since = new Date(Date.now() - 12 * 3600000), dayAgo = new Date(Date.now() - 86400000);
  const preds: any[] = await Prediction.find({ status: 'published', publishedAt: { $gte: since }, favNotifiedAt: { $exists: false }, matchId: { $exists: true } })
    .select('matchId').populate({ path: 'matchId', select: 'kickoff homeTeamId awayTeamId leagueId', populate: [{ path: 'homeTeamId', select: 'name' }, { path: 'awayTeamId', select: 'name' }, { path: 'leagueId', select: 'name' }] })
    .limit(500).lean();
  const byMatch = new Map<string, any>();
  for (const p of preds) if (p.matchId?._id) byMatch.set(String(p.matchId._id), p.matchId);
  let alerts = 0;
  for (const [matchId, m] of byMatch) {
    const ids = preds.filter((p) => String(p.matchId?._id) === matchId).map((p) => p._id);
    const already = await Prediction.exists({ matchId, favNotifiedAt: { $gte: dayAgo } });
    if (!already && new Date(m.kickoff) > new Date()) {
      const teamIds = [m.homeTeamId?._id, m.awayTeamId?._id].filter(Boolean);
      const users = await User.find({ status: 'active', breakUntil: { $not: { $gt: new Date() } }, $or: [{ favoriteTeams: { $in: teamIds } }, ...(m.leagueId?._id ? [{ favoriteLeagues: m.leagueId._id }] : [])] }).select('_id').lean();
      if (users.length) {
        await notifyMany(users.map((u) => u._id), { type: 'prediction', title: `Pick out: ${m.homeTeamId?.name} vs ${m.awayTeamId?.name}`, message: `We've published a pick for a ${m.leagueId?.name ? `${m.leagueId.name} ` : ''}match you follow.`, link: `/matches/${matchId}` });
        alerts += users.length;
      }
    }
    await Prediction.updateMany({ _id: { $in: ids } }, { $set: { favNotifiedAt: new Date() } });
  }
  return { matches: byMatch.size, alerts };
}

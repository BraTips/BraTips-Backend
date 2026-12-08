import { Match } from '../models/Match';
import { Notification } from '../models/Notification';
import { Prediction } from '../models/Prediction';
import { TipsterFollow } from '../models/TipsterFollow';
import { User } from '../models/User';
import { UserPick } from '../models/UserPick';
import { hasPremium } from './entitlementService';
import { myStats } from './gameService';
import { getStreak } from './streakService';

const TEAM = 'name shortName logo';
/** Everything the signed-in home page needs in one call. Also stamps "last seen" so next time only new results show. */
export async function personalHome(userId: string) {
  const now = new Date();
  const user: any = await User.findById(userId).select('favoriteTeams lastHomeSeenAt').lean();
  const since = user?.lastHomeSeenAt && now.getTime() - new Date(user.lastHomeSeenAt).getTime() < 14 * 86400000 ? new Date(user.lastHomeSeenAt) : new Date(now.getTime() - 3 * 86400000);
  const teamIds = user?.favoriteTeams || [];
  const follows = await TipsterFollow.find({ userId }).select('tipsterId').lean();
  const premium = await hasPremium(userId);

  const [teamMatches, openPicks, settled, tipsterPosts, unread, game, streak] = await Promise.all([
    teamIds.length ? Match.find({ $or: [{ homeTeamId: { $in: teamIds } }, { awayTeamId: { $in: teamIds } }], kickoff: { $gte: new Date(now.getTime() - 3 * 3600000), $lt: new Date(now.getTime() + 3 * 86400000) }, status: { $ne: 'cancelled' } })
      .sort({ kickoff: 1 }).limit(12).populate('homeTeamId', TEAM).populate('awayTeamId', TEAM).populate('leagueId', 'name').lean() : [],
    UserPick.find({ userId, status: 'open' }).sort({ createdAt: -1 }).limit(6).populate({ path: 'predictionId', select: 'fixture prediction odds matchId' }).lean(),
    UserPick.find({ userId, status: { $in: ['won', 'lost'] }, updatedAt: { $gte: since } }).sort({ updatedAt: -1 }).limit(6).populate({ path: 'predictionId', select: 'fixture prediction odds' }).lean(),
    follows.length ? Prediction.find({ tipsterId: { $in: follows.map((f) => f.tipsterId) }, status: 'published', publishedAt: { $gte: new Date(now.getTime() - 3 * 86400000) } }).sort({ publishedAt: -1 }).limit(6)
      .populate('tipsterId', 'name').lean() : [],
    Notification.countDocuments({ userId, read: false }),
    myStats(userId), getStreak(userId)
  ]);
  await User.updateOne({ _id: userId }, { $set: { lastHomeSeenAt: now } });
  return {
    teams: teamMatches, followedTeams: teamIds.length,
    openPicks: openPicks.map((p: any) => ({ _id: p._id, stake: p.stake, potentialReturn: p.potentialReturn, fixture: p.predictionId?.fixture, prediction: p.predictionId?.prediction, odds: p.predictionId?.odds, predictionId: p.predictionId?._id, matchId: p.predictionId?.matchId })),
    settled: settled.map((p: any) => ({ _id: p._id, status: p.status, stake: p.stake, profit: p.status === 'won' ? Number((p.potentialReturn - p.stake).toFixed(2)) : -p.stake, fixture: p.predictionId?.fixture, prediction: p.predictionId?.prediction })),
    tipsterPosts: tipsterPosts.map((p: any) => (p.isPremium && !premium ? { _id: p._id, fixture: p.fixture, tipster: p.tipsterId?.name, locked: true } : { _id: p._id, fixture: p.fixture, tipster: p.tipsterId?.name, prediction: p.prediction, odds: p.odds, locked: false })),
    unread, game: { week: game.week, weekRank: game.weekRank }, streak, since
  };
}

import { env } from '../config/env';
import { getMarketingSettings } from '../models/Marketing';
import { Match } from '../models/Match';
import { Prediction } from '../models/Prediction';
import { User } from '../models/User';
import { UserPick } from '../models/UserPick';
import { emailShell, escapeHtml, sendEmail } from './emailService';
import { myStats, periodStart } from './gameService';
import { unsubscribeUrl } from './marketingService';

const site = () => env.WEB_URL.replace(/\/$/, '');
export interface RecapInput {
  name: string; picks: { won: number; lost: number; profit: number }; game: { points: number; rank: number | null; played: number };
  fixtures: { label: string; when: string }[]; topTipster?: { name: string; wins: number; losses: number }; streak: number; unsubscribe: string;
}

/** Weekly recap email. Everything shown is the member's own record plus public facts; nothing is promised. */
export function buildRecapEmail(i: RecapInput) {
  const row = (a: string, b: string) => `<tr><td style="padding:9px 0;border-bottom:1px solid #eef1f5;font-size:14px;color:#59667d">${a}</td><td style="padding:9px 0;border-bottom:1px solid #eef1f5;font-size:14px;text-align:right"><strong>${b}</strong></td></tr>`;
  const settled = i.picks.won + i.picks.lost;
  const lines = [
    settled ? row('Your tracked picks', `${i.picks.won} won, ${i.picks.lost} lost`) + row('Profit / loss (your stakes)', `${i.picks.profit >= 0 ? '+' : ''}${i.picks.profit.toFixed(2)}`) : row('Your tracked picks', 'None settled this week'),
    i.game.played ? row('Prediction game', `${i.game.points} pts${i.game.rank ? `, rank #${i.game.rank}` : ''}`) : row('Prediction game', 'Play this week to join the board'),
    i.streak ? row('Bet of the Day streak', `${i.streak} day${i.streak === 1 ? '' : 's'}`) : ''
  ].join('');
  const fx = i.fixtures.length ? `<p style="font-size:15px;margin:18px 0 6px"><strong>Your teams this week</strong></p><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${i.fixtures.slice(0, 6).map((f) => row(escapeHtml(f.label), escapeHtml(f.when))).join('')}</table>` : '';
  const tt = i.topTipster ? `<p style="font-size:14px;line-height:22px;color:#47546a;margin:16px 0 0">Tipster of the week: <strong>${escapeHtml(i.topTipster.name)}</strong> (${i.topTipster.wins} won, ${i.topTipster.losses} lost).</p>` : '';
  return emailShell('Your week on BraTipsters', `<p style="font-size:15px;line-height:24px;margin:0 0 12px">Hi ${escapeHtml(i.name)}, here is your week.</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${lines}</table>${fx}${tt}<p style="margin:22px 0 0"><a href="${site()}/game" style="background:#e8245c;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:700;display:inline-block">Play this week's predictions</a></p><p style="font-size:12px;color:#8592a8;margin:22px 0 0">Past results do not guarantee future ones. 18+. <a href="${i.unsubscribe}" style="color:#8592a8">Unsubscribe</a></p>`);
}

async function topTipster(start: Date) {
  const rows = await Prediction.aggregate([
    { $match: { tipsterId: { $exists: true, $ne: null }, status: { $in: ['won', 'lost'] }, resultAt: { $gte: start } } },
    { $group: { _id: '$tipsterId', wins: { $sum: { $cond: [{ $eq: ['$status', 'won'] }, 1, 0] } }, losses: { $sum: { $cond: [{ $eq: ['$status', 'lost'] }, 1, 0] } } } },
    { $match: { $expr: { $gte: [{ $add: ['$wins', '$losses'] }, 5] } } }, { $sort: { wins: -1, losses: 1 } }, { $limit: 1 },
    { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'u' } }, { $project: { wins: 1, losses: 1, name: { $arrayElemAt: ['$u.name', 0] } } }
  ]);
  return rows[0] ? { name: String(rows[0].name || 'A tipster'), wins: rows[0].wins, losses: rows[0].losses } : undefined;
}

/** Sundays from 17:00 UTC, to members who opted in to emails, once per week each. */
export async function sendWeeklyRecaps(limit = 300, now = new Date()) {
  const s = await getMarketingSettings();
  if (!s.weeklyRecapEnabled) return { sent: 0 };
  if (now.getUTCDay() !== 0 || now.getUTCHours() < 17) return { sent: 0, reason: 'not due' };
  const weekStart = periodStart('week', now)!; const since = new Date(weekStart);
  const users: any[] = await User.find({ marketingOptIn: true, status: 'active', $or: [{ weeklyRecapAt: { $lt: weekStart } }, { weeklyRecapAt: { $exists: false } }] }).select('_id name email favoriteTeams streak').limit(limit).lean();
  if (!users.length) return { sent: 0 };
  const tt = await topTipster(since);
  const end = new Date(now.getTime() + 7 * 86400000); let sent = 0;
  for (const u of users) {
    const picks: any[] = await UserPick.find({ userId: u._id, status: { $in: ['won', 'lost'] }, updatedAt: { $gte: since } }).select('status stake potentialReturn').lean();
    const stats = await myStats(String(u._id));
    const fx: any[] = (u.favoriteTeams || []).length ? await Match.find({ status: 'scheduled', kickoff: { $gt: now, $lt: end }, $or: [{ homeTeamId: { $in: u.favoriteTeams } }, { awayTeamId: { $in: u.favoriteTeams } }] }).sort({ kickoff: 1 }).limit(6).populate('homeTeamId', 'name').populate('awayTeamId', 'name').lean() : [];
    const html = buildRecapEmail({
      name: String(u.name || 'there').split(' ')[0],
      picks: { won: picks.filter((p) => p.status === 'won').length, lost: picks.filter((p) => p.status === 'lost').length, profit: picks.reduce((a, p) => a + (p.status === 'won' ? p.potentialReturn - p.stake : -p.stake), 0) },
      game: { points: stats.week.points, rank: stats.weekRank, played: stats.week.played },
      fixtures: fx.map((m) => ({ label: `${m.homeTeamId?.name} vs ${m.awayTeamId?.name}`, when: new Date(m.kickoff).toUTCString().slice(0, 22) })),
      topTipster: tt, streak: u.streak?.lastDay ? u.streak.count || 0 : 0, unsubscribe: unsubscribeUrl(String(u._id))
    });
    if (await sendEmail(u.email, 'Your week on BraTipsters', html)) sent++;
    await User.updateOne({ _id: u._id }, { $set: { weeklyRecapAt: now } });
  }
  return { sent };
}

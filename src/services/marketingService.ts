import crypto from 'node:crypto';
import { env } from '../config/env';
import { Prediction } from '../models/Prediction';
import { Subscription } from '../models/Subscription';
import { TipsterProfile } from '../models/TipsterProfile';
import { User } from '../models/User';
import { getMarketingSettings, MarketingPost, type PostKind } from '../models/Marketing';
import { emailShell, escapeHtml, sendEmail } from './emailService';
import { notify } from './notificationService';
import { BetOfDay } from '../models/BetOfDay';
import { BookingCode } from '../models/BookingCode';

/**
 * Self-promotion: daily Telegram posts (picks in the morning, results at night, winning streaks),
 * a WhatsApp-ready copy of each post, an opt-in morning email digest, and expiry reminders.
 * Every send is logged in MarketingPost with a dedupe key so nothing is posted twice.
 */

export type PostPick = { kickoff: Date; home: string; away: string; league?: string; prediction: string; odds: number; sport?: string };
export type SettledPick = { home: string; away: string; prediction: string; odds: number; status: 'won' | 'lost' | 'void' };
export type Record = { wins: number; losses: number };

const h = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clock = (d: Date) => new Date(d).toISOString().slice(11, 16);
const winRate = (r: Record) => (r.wins + r.losses ? Math.round((r.wins / (r.wins + r.losses)) * 100) : 0);
const site = () => env.WEB_URL.replace(/\/$/, '');
const FOOTER = '18+ only. No pick is guaranteed. Bet responsibly.';

/** Telegram HTML for the morning post. */
export function buildMorningPost(input: { date: Date; picks: PostPick[]; premiumCount: number; record: Record; url: string }) {
  const day = input.date.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  const lines = [`<b>Today's board: ${h(day)}</b>`, ''];
  if (!input.picks.length) lines.push('No free picks published yet today. Check the site later.');
  for (const p of input.picks) lines.push(`${clock(p.kickoff)}  ${h(p.home)} v ${h(p.away)}${p.sport && p.sport !== 'football' ? ` (${h(p.sport.toUpperCase())})` : ''}\n➤ <b>${h(p.prediction)}</b> @ ${p.odds.toFixed(2)}`);
  if (input.premiumCount > 0) lines.push('', `🔒 ${input.premiumCount} more Premium pick${input.premiumCount === 1 ? '' : 's'} today, with full reasoning.`);
  if (input.record.wins + input.record.losses > 0) lines.push('', `Our record (last 30 days): ${input.record.wins} won, ${input.record.losses} lost, ${winRate(input.record)}% win rate. Every result is public.`);
  lines.push('', `All picks: ${input.url}`, '', `<i>${FOOTER}</i>`);
  return lines.join('\n');
}

export type BetPost = { kickoff: Date; home: string; away: string; league?: string; prediction: string; odds?: number; confidence?: number; risk?: string };
export type CodePost = { bookmaker: string; code: string; label?: string; url?: string; note?: string };
export const validCode = (c: string) => /^[A-Za-z0-9]{4,14}$/.test(c);

/** Telegram HTML for the Bet of the Day post. Codes are in <code> so one tap copies them. */
export function buildBetPost(input: { date: Date; bets: BetPost[]; codes: CodePost[]; record: Record; url: string }) {
  const day = input.date.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  const lines = [`🔥 <b>BET OF THE DAY</b> · ${h(day)}`, ''];
  for (const b of input.bets) {
    lines.push(`⚽ <b>${h(b.home)} v ${h(b.away)}</b>${b.league ? ` · ${h(b.league)}` : ''}`, `🕒 ${clock(b.kickoff)} UTC`,
      `➤ <b>${h(b.prediction)}</b>${b.odds ? ` @ <b>${Number(b.odds).toFixed(2)}</b>` : ''}`);
    const meta = [b.confidence ? `Confidence ${Math.round(b.confidence)}%` : '', b.risk ? `Risk: ${h(b.risk)}` : ''].filter(Boolean).join(' · ');
    if (meta) lines.push(meta);
    lines.push('');
  }
  if (input.codes.length) {
    lines.push('🎟 <b>Booking code</b> (tap to copy)');
    for (const c of input.codes) lines.push(`${h(c.bookmaker)}${c.label ? ` · ${h(c.label)}` : ''}: <code>${h(c.code)}</code>${c.url ? ` — <a href="${h(c.url)}">open</a>` : ''}${c.note ? `\n<i>${h(c.note)}</i>` : ''}`);
    lines.push('', `How to use: open the bookmaker app, go to the bet slip, choose "Booking code", paste it and load. Odds can differ slightly from ours.`, '');
  }
  if (input.record.wins + input.record.losses > 0) lines.push(`Record (30 days): ${input.record.wins} won, ${input.record.losses} lost, ${winRate(input.record)}% win rate. Every result is public.`, '');
  lines.push(`Full analysis: ${input.url}`, '', `<i>${FOOTER}</i>`);
  return lines.join('\n');
}

/** Telegram HTML for the evening results post. Losses are shown as plainly as wins. */
export function buildResultsPost(input: { date: Date; settled: SettledPick[]; url: string }) {
  const won = input.settled.filter((s) => s.status === 'won').length, lost = input.settled.filter((s) => s.status === 'lost').length;
  const profit = input.settled.reduce((n, s) => n + (s.status === 'won' ? s.odds - 1 : s.status === 'lost' ? -1 : 0), 0);
  const lines = [`<b>Today's results: ${won} won, ${lost} lost</b>`, ''];
  for (const s of input.settled) lines.push(`${s.status === 'won' ? '✅' : s.status === 'lost' ? '❌' : '➖'} ${h(s.home)} v ${h(s.away)}: ${h(s.prediction)} @ ${s.odds.toFixed(2)}`);
  if (input.settled.length) lines.push('', `Day profit: ${profit >= 0 ? '+' : ''}${profit.toFixed(2)} units (1 unit per pick).`);
  lines.push('', `Full history: ${input.url}`, '', `<i>${FOOTER}</i>`);
  return lines.join('\n');
}

export function buildStreakPost(input: { username: string; streak: number; isAi: boolean; url: string }) {
  return [`<b>🔥 ${h(input.username)} has won ${input.streak} in a row</b>`, '', `${input.isAi ? 'One of our AI tipsters' : 'One of our tipsters'} is on a run. See their picks and full record:`, input.url, '', `<i>Past results don't guarantee future ones. ${FOOTER}</i>`].join('\n');
}

/** Converts a Telegram HTML post to WhatsApp formatting (*bold*, _italic_). */
export function toWhatsApp(html: string) {
  return html.replace(/<b>(.*?)<\/b>/g, '*$1*').replace(/<i>(.*?)<\/i>/g, '_$1_').replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// ---------------------------------------------------------------- data
function sides(p: any) {
  if (p.gameId) return { home: p.gameId.home?.name, away: p.gameId.away?.name, kickoff: p.gameId.kickoff };
  return { home: p.matchId?.homeTeamId?.name || p.fixture?.split(' vs ')[0], away: p.matchId?.awayTeamId?.name || p.fixture?.split(' vs ')[1], kickoff: p.matchId?.kickoff };
}
const populate = (q: any) => q.populate({ path: 'matchId', select: 'kickoff status homeTeamId awayTeamId', populate: [{ path: 'homeTeamId', select: 'name' }, { path: 'awayTeamId', select: 'name' }] }).populate('gameId', 'kickoff status home away');

export async function todaysPicks(limit = 5) {
  const now = new Date(), end = new Date(now); end.setUTCHours(23, 59, 59, 999);
  const rows: any[] = await populate(Prediction.find({ systemGenerated: true, horizon: 'daily', status: 'published' }).sort({ modelScore: -1 }).limit(400)).lean();
  const upcoming = rows.map((p) => ({ p, s: sides(p) })).filter(({ s }) => s.kickoff && new Date(s.kickoff) > now && new Date(s.kickoff) <= end);
  const seen = new Set<string>();
  const free: PostPick[] = [];
  let premiumCount = 0;
  for (const { p, s } of upcoming) {
    if (p.isPremium) { premiumCount++; continue; }
    const key = `${s.home}|${s.away}`;
    if (seen.has(key) || free.length >= limit) continue;
    seen.add(key);
    free.push({ kickoff: new Date(s.kickoff), home: s.home, away: s.away, league: p.league, prediction: p.prediction, odds: Number(p.odds), sport: p.sport });
  }
  free.sort((a, b) => a.kickoff.getTime() - b.kickoff.getTime());
  return { picks: free, premiumCount };
}

export async function recentRecord(days = 30): Promise<Record> {
  const since = new Date(Date.now() - days * 86400000);
  const [wins, losses] = await Promise.all([
    Prediction.countDocuments({ systemGenerated: true, status: 'won', resultAt: { $gte: since } }),
    Prediction.countDocuments({ systemGenerated: true, status: 'lost', resultAt: { $gte: since } })
  ]);
  return { wins, losses };
}

export async function todaysSettled(): Promise<SettledPick[]> {
  const start = new Date(); start.setUTCHours(0, 0, 0, 0);
  const rows: any[] = await populate(Prediction.find({ systemGenerated: true, horizon: 'daily', status: { $in: ['won', 'lost', 'void'] }, resultAt: { $gte: start } }).sort({ resultAt: 1 }).limit(60)).lean();
  // Free picks are listed by name; Premium results are included too (they're settled, so nothing is given away).
  return rows.map((p) => { const s = sides(p); return { home: s.home, away: s.away, prediction: p.prediction, odds: Number(p.odds), status: p.status }; });
}

// ---------------------------------------------------------------- sending
export function telegramConfigured() { return Boolean(env.TELEGRAM_BOT_TOKEN); }

export async function sendTelegram(chatId: string, text: string) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is not set.');
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: false }),
    signal: AbortSignal.timeout(20000)
  });
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok || body?.ok === false) throw new Error(body?.description || `Telegram request failed (${r.status})`);
  return body.result;
}

/** Claims a dedupe key, sends, and records the outcome. Returns false when already sent. */
async function once(key: string, kind: PostKind, channel: 'telegram' | 'email' | 'in-app', fn: () => Promise<{ text?: string; recipients?: number }>, force = false) {
  if (!force && await MarketingPost.exists({ key, status: 'sent' })) return { sent: false, reason: 'already sent' };
  try {
    const out = await fn();
    await MarketingPost.findOneAndUpdate({ key }, { $set: { kind, channel, status: 'sent', text: out.text, recipients: out.recipients, error: undefined } }, { upsert: true });
    return { sent: true, ...out };
  } catch (e: any) {
    await MarketingPost.findOneAndUpdate({ key }, { $set: { kind, channel, status: 'failed', error: String(e?.message || e).slice(0, 500) } }, { upsert: true }).catch(() => {});
    return { sent: false, reason: String(e?.message || e) };
  }
}

export async function todaysBet() {
  const date = new Date().toISOString().slice(0, 10);
  const rows: any[] = await BetOfDay.find({ date, status: { $in: ['published', 'approved'] } }).sort({ createdAt: 1 }).limit(3)
    .populate({ path: 'matchId', populate: [{ path: 'homeTeamId', select: 'name' }, { path: 'awayTeamId', select: 'name' }, { path: 'leagueId', select: 'name' }] }).lean();
  const bets: BetPost[] = rows.filter((r) => r.matchId).map((r) => ({ kickoff: r.matchId.kickoff, home: r.matchId.homeTeamId?.name || 'Home', away: r.matchId.awayTeamId?.name || 'Away', league: r.matchId.leagueId?.name, prediction: r.prediction, odds: r.odds, confidence: r.confidence, risk: r.risk }));
  const codes: CodePost[] = (await BookingCode.find({ date, kind: 'bet-of-day' }).sort({ createdAt: 1 }).lean()).map((c: any) => ({ bookmaker: c.bookmaker, code: c.code, label: c.label, url: c.url, note: c.note }));
  return { bets, codes };
}

export async function previewPost(kind: 'morning' | 'results' | 'bet') {
  const settings = await getMarketingSettings();
  const text = kind === 'bet'
    ? buildBetPost({ date: new Date(), ...(await todaysBet()), record: await recentRecord(), url: `${site()}/bet-of-the-day` })
    : kind === 'morning'
    ? buildMorningPost({ date: new Date(), ...(await todaysPicks(settings.morningPickCount)), record: await recentRecord(), url: `${site()}/picks` })
    : buildResultsPost({ date: new Date(), settled: await todaysSettled(), url: `${site()}/history` });
  return { telegram: text, whatsapp: toWhatsApp(text) };
}

export async function postToTelegram(kind: 'morning' | 'results' | 'bet', force = false) {
  const settings = await getMarketingSettings();
  if (!settings.telegramChannel) return { sent: false, reason: 'No Telegram channel set' };
  const day = new Date().toISOString().slice(0, 10);
  return once(`${kind}:${day}${force ? `:manual:${Date.now()}` : ''}`, kind, 'telegram', async () => {
    const { telegram } = await previewPost(kind);
    if (kind === 'results' && /0 won, 0 lost/.test(telegram)) throw new Error('No settled picks today');
    if (kind === 'morning' && /No free picks published yet/.test(telegram)) throw new Error('No free picks published yet');
    if (kind === 'bet' && !(await todaysBet()).bets.length) throw new Error('No Bet of the Day published yet');
    await sendTelegram(settings.telegramChannel!, telegram);
    return { text: telegram, recipients: 1 };
  });
}

export async function postStreaks() {
  const settings = await getMarketingSettings();
  if (!settings.telegramEnabled || !settings.telegramChannel) return 0;
  const hot: any[] = await TipsterProfile.find({ active: true, currentStreak: { $gte: settings.streakThreshold } }).select('userId username currentStreak isAi').lean();
  let sent = 0;
  for (const t of hot) {
    // Announce at the threshold and every 5 wins after it.
    const milestone = t.currentStreak === settings.streakThreshold ? t.currentStreak : Math.floor(t.currentStreak / 5) * 5;
    if (milestone < settings.streakThreshold) continue;
    const r = await once(`streak:${t.userId}:${milestone}`, 'streak', 'telegram', async () => {
      const text = buildStreakPost({ username: t.username, streak: t.currentStreak, isAi: Boolean(t.isAi), url: `${site()}/tipsters/${encodeURIComponent(t.username)}` });
      await sendTelegram(settings.telegramChannel!, text);
      return { text, recipients: 1 };
    });
    if (r.sent) sent++;
  }
  return sent;
}

// ---------------------------------------------------------------- email digest + reminders
export function unsubscribeToken(userId: string) {
  return crypto.createHmac('sha256', env.JWT_ACCESS_SECRET).update(`unsub:${userId}`).digest('hex').slice(0, 32);
}
export function verifyUnsubscribe(userId: string, token: string) {
  const expected = unsubscribeToken(userId);
  return token.length === expected.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}
/** Links to the public site's unsubscribe page, which confirms with the API. */
export function unsubscribeUrl(userId: string) {
  return `${site()}/unsubscribe?u=${userId}&t=${unsubscribeToken(userId)}`;
}

export function buildDigestEmail(input: { name: string; picks: PostPick[]; premiumCount: number; record: Record; unsubscribe: string }) {
  const rows = input.picks.map((p) => `<tr><td style="padding:10px 0;border-bottom:1px solid #eef1f5;font-size:13px;color:#59667d;width:52px">${clock(p.kickoff)}</td><td style="padding:10px 0;border-bottom:1px solid #eef1f5;font-size:14px"><strong>${escapeHtml(p.home)} v ${escapeHtml(p.away)}</strong><br><span style="color:#b5123f">${escapeHtml(p.prediction)}</span></td><td style="padding:10px 0;border-bottom:1px solid #eef1f5;font-size:18px;font-weight:700;text-align:right">${p.odds.toFixed(2)}</td></tr>`).join('');
  const html = emailShell("Today's board", `<p style="font-size:15px;line-height:24px;margin:0 0 14px">Hi ${escapeHtml(input.name)}, here are today's free picks.</p>${rows ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>` : '<p>No free picks are published yet today.</p>'}${input.premiumCount ? `<p style="font-size:14px;color:#8a6510;margin:16px 0 0">🔒 ${input.premiumCount} Premium pick${input.premiumCount === 1 ? '' : 's'} today.</p>` : ''}${input.record.wins + input.record.losses ? `<p style="font-size:13px;color:#59667d;margin:14px 0 0">Last 30 days: ${input.record.wins} won, ${input.record.losses} lost (${winRate(input.record)}%).</p>` : ''}<p style="margin:22px 0 0"><a href="${site()}/picks" style="background:#e8245c;color:#fff;text-decoration:none;padding:12px 18px;border-radius:10px;font-weight:600;display:inline-block">See all of today's tips</a></p><p style="font-size:12px;color:#7f8ca3;margin:26px 0 0">${FOOTER} You get this email because you opted in. <a href="${input.unsubscribe}" style="color:#7f8ca3">Unsubscribe</a>.</p>`);
  return html;
}

export async function sendDigests(limit = 500) {
  const settings = await getMarketingSettings();
  if (!settings.digestEnabled) return { sent: 0 };
  const start = new Date(); start.setUTCHours(0, 0, 0, 0);
  const users: any[] = await User.find({ marketingOptIn: true, status: 'active', breakUntil: { $not: { $gt: new Date() } }, $or: [{ lastDigestAt: { $lt: start } }, { lastDigestAt: { $exists: false } }] }).select('_id name email').limit(limit).lean();
  if (!users.length) return { sent: 0 };
  const { picks, premiumCount } = await todaysPicks(5);
  if (!picks.length) return { sent: 0, reason: 'no picks yet' };
  const record = await recentRecord();
  let sent = 0;
  for (const u of users) {
    const html = buildDigestEmail({ name: u.name, picks, premiumCount, record, unsubscribe: unsubscribeUrl(String(u._id)) });
    if (await sendEmail(u.email, `Today's picks: ${picks.length} free tips`, html)) sent++;
    await User.updateOne({ _id: u._id }, { $set: { lastDigestAt: new Date() } });
  }
  await MarketingPost.create({ key: `digest:${start.toISOString().slice(0, 10)}:${Date.now()}`, kind: 'digest', channel: 'email', status: 'sent', recipients: sent }).catch(() => {});
  return { sent };
}

/**
 * Reminds people whose Premium won't renew by itself: mobile-money Paystack payers (no recurring
 * subscription code), subscriptions set to cancel, and referral bonus days. Once per period.
 */
export async function sendExpiryReminders() {
  const settings = await getMarketingSettings();
  if (!settings.remindersEnabled) return { sent: 0 };
  const now = new Date(), soon = new Date(now.getTime() + 3 * 86400000);
  const subs: any[] = await Subscription.find({ status: 'active', currentPeriodEnd: { $gt: now, $lte: soon }, $or: [{ provider: 'paystack', paystackSubscriptionCode: { $exists: false } }, { cancelAtPeriodEnd: true }] }).select('userId currentPeriodEnd plan').lean();
  const grants: any[] = await User.find({ premiumUntil: { $gt: now, $lte: soon } }).select('_id premiumUntil').lean();
  const targets = [...subs.map((s) => ({ userId: String(s.userId), end: new Date(s.currentPeriodEnd) })), ...grants.map((g) => ({ userId: String(g._id), end: new Date(g.premiumUntil) }))];
  let sent = 0;
  for (const t of targets) {
    if (t.end && await Subscription.exists({ userId: t.userId, status: 'active', currentPeriodEnd: { $gt: soon } })) continue;
    if (await User.exists({ _id: t.userId, breakUntil: { $gt: now } })) continue; // no renewal nudges during a self-set break
    const r = await once(`reminder:${t.userId}:${t.end.toISOString().slice(0, 10)}`, 'reminder', 'in-app', async () => {
      const days = Math.max(1, Math.ceil((t.end.getTime() - now.getTime()) / 86400000));
      await notify(t.userId, { type: 'system', title: `Premium ends in ${days} day${days === 1 ? '' : 's'}`, message: 'Renew to keep Premium picks and full AI reasoning. Mobile money payments don\'t renew automatically: a pass tops you up in one step.', link: '/subscription' });
      const user: any = await User.findById(t.userId).select('email name').lean();
      if (user?.email) await sendEmail(user.email, `Your BraTipsters Premium ends in ${days} day${days === 1 ? '' : 's'}`, emailShell('Premium is ending soon', `<p style="font-size:15px;line-height:24px">Hi ${escapeHtml(user.name || '')},</p><p style="font-size:15px;line-height:24px;color:#475467">Your Premium access ends on <strong>${t.end.toUTCString().slice(0, 16)}</strong>. Mobile money payments don't renew automatically, so renew before then to keep Premium picks.</p><p><a href="${site()}/subscription" style="background:#e8245c;color:#fff;text-decoration:none;padding:12px 18px;border-radius:10px;font-weight:600;display:inline-block">Renew Premium</a></p>`));
      return { recipients: 1 };
    });
    if (r.sent) sent++;
  }
  return { sent };
}

/** Runs every 10 minutes from the scheduler; each job decides for itself whether it's due. */
export async function runMarketingTick() {
  const settings = await getMarketingSettings();
  const hour = new Date().getUTCHours();
  const out: any = {};
  if (settings.telegramEnabled && settings.telegramChannel && telegramConfigured()) {
    if (hour >= settings.morningHourUtc) out.morning = await postToTelegram('morning');
    if (hour >= settings.morningHourUtc + 1) out.bet = await postToTelegram('bet');
    if (hour >= settings.resultsHourUtc) out.results = await postToTelegram('results');
    out.streaks = await postStreaks();
  }
  if (settings.digestEnabled && hour >= settings.digestHourUtc) out.digest = await sendDigests();
  if (settings.remindersEnabled && hour >= 9) out.reminders = await sendExpiryReminders();
  return out;
}

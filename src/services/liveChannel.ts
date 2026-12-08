import { env } from '../config/env';
import { getMarketingSettings } from '../models/Marketing';
import { Prediction } from '../models/Prediction';
import { onLiveEvent, type LiveEvent, type MatchContext } from './liveAlerts';
import { sendTelegram, telegramConfigured } from './marketingService';

/** Match-day posts for the public Telegram channel. Registered once at start-up; WhatsApp channels have no posting API, so the website links to them instead. */
const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const site = () => env.WEB_URL.replace(/\/$/, '');

export function liveLeagueMatch(league: string | undefined, list: string | undefined) {
  if (!league || !list) return false;
  const l = league.toLowerCase();
  return list.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean).some((x) => l.includes(x));
}

export function buildLivePost(e: LiveEvent, m: MatchContext, extra: { scorer?: string; pick?: string }) {
  const url = `${site()}/matches/${m.id}`;
  const score = `${esc(m.home)} <b>${m.homeScore}-${m.awayScore}</b> ${esc(m.away)}`;
  if (e.type === 'goal') return [`⚽ <b>GOAL!</b> ${score}`, extra.scorer ? esc(`${extra.scorer} scores for ${e.side === 'home' ? m.home : m.away}.`) : '', `Follow it live on the pitch tracker: ${url}`].filter(Boolean).join('\n');
  if (e.type === 'fulltime') return [`🏁 <b>Full time</b> ${score}`, extra.pick ? `Our pick: ${esc(extra.pick)}` : '', `Match page and highlights: ${url}`].filter(Boolean).join('\n');
  return '';
}

export function registerLiveChannel() {
  onLiveEvent(async (e, m, extra) => {
    if (e.type === 'kickoff' || !telegramConfigured()) return;
    const s = await getMarketingSettings();
    if (!s.telegramEnabled || !s.telegramLiveEnabled || !s.telegramChannel) return;
    const preds: any[] = await Prediction.find({ matchId: m.id, status: { $in: ['published', 'won', 'lost'] }, isPremium: { $ne: true } }).select('prediction').limit(1).lean();
    // Only games we cover (a free pick exists) or leagues the admin listed, so the channel is not flooded.
    if (!preds.length && !liveLeagueMatch(m.league, s.liveLeagues)) return;
    const text = buildLivePost(e, m, { scorer: extra.scorer, pick: preds[0]?.prediction });
    if (text) await sendTelegram(s.telegramChannel, text);
  });
}

export async function channelLinks() {
  const s = await getMarketingSettings();
  return { telegram: s.telegramPublicUrl || null, whatsapp: s.whatsappChannelUrl || null };
}

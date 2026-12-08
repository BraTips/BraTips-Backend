import { env } from '../config/env';
import { SportGame } from '../models/SportGame';
import { Match } from '../models/Match';
import { Prediction } from '../models/Prediction';

/**
 * After-match highlight clips.
 *  1. An admin can paste a clip link for any match (never overwritten).
 *  2. YouTube: one search per match, but only videos from the official channels listed in HIGHLIGHT_CHANNEL_IDS are accepted.
 *  3. Scorebat (optional, SCOREBAT_TOKEN): its licensed highlight feed. Check Scorebat's current terms before enabling.
 * Only embeddable players are stored, so the clip plays on our page and credit/views go to the publisher.
 */
export interface Clip { url: string; embedUrl: string; title?: string; source: 'youtube' | 'scorebat' | 'manual'; channel?: string }

export const normalise = (s: string) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9 ]/g, ' ')
  .replace(/\b(fc|cf|afc|sc|ac|club|de|the|real|united|city)\b/g, (m) => (m === 'real' || m === 'united' || m === 'city' ? m : ' ')).replace(/\s+/g, ' ').trim();

function teamInTitle(team: string, title: string) {
  const t = normalise(title), tokens = normalise(team).split(' ').filter((x) => x.length > 2);
  if (!tokens.length) return false;
  // Every long token must appear ("Man City" style short forms are handled by checking any token for single-word names).
  return tokens.length === 1 ? t.includes(tokens[0]) : tokens.filter((x) => t.includes(x)).length >= Math.max(1, tokens.length - 1);
}
const BAD = /\b(reaction|reacts|watchalong|watch along|live stream|livestream|efootball|fifa|fc ?2\d|pes|prediction|preview|press conference|interview|training|simulation|manager|extended mix)\b/i;

export function pickBest<T extends { title: string; channelId?: string; publishedAt?: string }>(items: T[], home: string, away: string, kickoff: Date, allowedChannels?: string[]): T | null {
  const ok = items.filter((i) => teamInTitle(home, i.title) && teamInTitle(away, i.title) && !BAD.test(i.title)
    && (!allowedChannels || allowedChannels.includes(String(i.channelId)))
    && (!i.publishedAt || new Date(i.publishedAt).getTime() > new Date(kickoff).getTime()));
  if (!ok.length) return null;
  // Prefer titles that say "highlights" and the earliest upload after the match.
  ok.sort((a, b) => Number(/highlight|extended|goals/i.test(b.title)) - Number(/highlight|extended|goals/i.test(a.title)) || new Date(a.publishedAt || 0).getTime() - new Date(b.publishedAt || 0).getTime());
  return ok[0];
}

export function youtubeId(url: string): string | null {
  const m = String(url || '').trim().match(/^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})(?:[?&#/].*)?$/);
  return m ? m[1] : null;
}
export const youtubeEmbed = (id: string) => `https://www.youtube-nocookie.com/embed/${id}?rel=0&modestbranding=1`;

export function manualClip(url: string): Clip {
  const id = youtubeId(url);
  if (!id) throw Object.assign(new Error('Paste a YouTube link (watch, youtu.be or embed).'), { statusCode: 400 });
  return { url: `https://www.youtube.com/watch?v=${id}`, embedUrl: youtubeEmbed(id), source: 'manual' };
}

const channels = () => (env.HIGHLIGHT_CHANNEL_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);

export async function searchYouTube(home: string, away: string, kickoff: Date, f: typeof fetch = fetch): Promise<Clip | null> {
  if (!env.YOUTUBE_API_KEY || !channels().length) return null;
  const qs = new URLSearchParams({ part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '10', order: 'date', q: `${home} ${away} highlights`, publishedAfter: new Date(kickoff).toISOString(), key: env.YOUTUBE_API_KEY });
  const r = await f(`https://www.googleapis.com/youtube/v3/search?${qs}`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`YouTube search failed (${r.status})`);
  const d: any = await r.json();
  const items: { id: string; title: string; channelId: string; channel: string; publishedAt: string }[] = (d.items || []).filter((x: any) => x?.id?.videoId).map((x: any) => ({ id: x.id.videoId as string, title: String(x.snippet?.title || ''), channelId: x.snippet?.channelId as string, channel: String(x.snippet?.channelTitle || ''), publishedAt: x.snippet?.publishedAt as string }));
  const best = pickBest(items, home, away, kickoff, channels());
  return best ? { url: `https://www.youtube.com/watch?v=${best.id}`, embedUrl: youtubeEmbed(best.id), title: best.title, source: 'youtube', channel: best.channel } : null;
}

/** Scorebat v3 feed. Unverified against the live API from here; it only ever accepts an iframe pointing at scorebat.com. */
export async function searchScorebat(home: string, away: string, kickoff: Date, f: typeof fetch = fetch): Promise<Clip | null> {
  if (!env.SCOREBAT_TOKEN) return null;
  const r = await f(`https://www.scorebat.com/video-api/v3/feed/?token=${encodeURIComponent(env.SCOREBAT_TOKEN)}`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`Scorebat feed failed (${r.status})`);
  const d: any = await r.json();
  const items: { title: string; publishedAt: string; url: string; embed: string }[] = (d.response || []).map((x: any) => ({ title: String(x.title || ''), publishedAt: x.date, url: String(x.matchviewUrl || x.url || ''), embed: String(x.embed || x.videos?.[0]?.embed || '') }));
  const best = pickBest(items, home, away, kickoff);
  const src = best?.embed.match(/src=['"](https:\/\/(?:www\.)?scorebat\.com\/[^'"]+)['"]/i)?.[1];
  return best && src ? { url: best.url || src, embedUrl: src, title: best.title, source: 'scorebat' } : null;
}

export async function findHighlight(home: string, away: string, kickoff: Date): Promise<Clip | null> {
  return (await searchYouTube(home, away, kickoff)) || (await searchScorebat(home, away, kickoff));
}

export async function setManualHighlight(matchId: string, url: string | null) {
  const isFootball = Boolean(await Match.exists({ _id: matchId }));
  const Model: any = isFootball ? Match : SportGame;
  if (!isFootball && !(await SportGame.exists({ _id: matchId }))) throw Object.assign(new Error('Match not found.'), { statusCode: 404 });
  if (!url) { await Model.updateOne({ _id: matchId }, { $unset: { highlight: 1 }, $set: { highlightTries: 0 } }); return null; }
  const c = manualClip(url);
  await Model.updateOne({ _id: matchId }, { $set: { highlight: { ...c, manual: true, fetchedAt: new Date() } } });
  return c;
}

/** Looks for clips for recently finished matches (games with a published pick first). A few per run keeps API use small. */
export async function runHighlightFinder(limit = 3) {
  if (!(env.YOUTUBE_API_KEY && channels().length) && !env.SCOREBAT_TOKEN) return { skipped: true, found: 0 };
  const now = Date.now();
  const rows: any[] = await Match.find({ status: 'finished', kickoff: { $gte: new Date(now - 3 * 86400000), $lte: new Date(now - 100 * 60000) }, highlight: { $exists: false }, highlightTries: { $lt: 8 }, $or: [{ highlightTriedAt: { $exists: false } }, { highlightTriedAt: { $lt: new Date(now - 25 * 60000) } }] })
    .sort({ kickoff: -1 }).limit(60).populate('homeTeamId', 'name').populate('awayTeamId', 'name').lean();
  if (!rows.length) return { found: 0, tried: 0 };
  const covered = new Set((await Prediction.distinct('matchId', { matchId: { $in: rows.map((r) => r._id) } })).map(String));
  rows.sort((a, b) => Number(covered.has(String(b._id))) - Number(covered.has(String(a._id))));
  let found = 0, tried = 0;
  for (const m of rows.slice(0, limit)) {
    tried++;
    try {
      const clip = await findHighlight(m.homeTeamId?.name || '', m.awayTeamId?.name || '', m.kickoff);
      await Match.updateOne({ _id: m._id, highlight: { $exists: false } }, { $inc: { highlightTries: 1 }, $set: { highlightTriedAt: new Date(), ...(clip ? { highlight: { ...clip, fetchedAt: new Date() } } : {}) } });
      if (clip) found++;
    } catch (e: any) { console.warn('highlight search failed', e?.message || e); await Match.updateOne({ _id: m._id }, { $set: { highlightTriedAt: new Date() } }); }
  }
  return { found, tried };
}

/** Same search for NHL / NBA / NFL / MLB games. The allowlisted channels decide what can be shown. */
export async function runSportHighlightFinder(limit = 3) {
  if (!(env.YOUTUBE_API_KEY && channels().length)) return { skipped: true, found: 0 };
  const now = Date.now();
  const rows: any[] = await SportGame.find({ status: 'finished', kickoff: { $gte: new Date(now - 3 * 86400000), $lte: new Date(now - 150 * 60000) }, highlight: { $exists: false }, highlightTries: { $lt: 6 }, $or: [{ highlightTriedAt: { $exists: false } }, { highlightTriedAt: { $lt: new Date(now - 45 * 60000) } }] })
    .sort({ kickoff: -1 }).limit(40).lean();
  let found = 0, tried = 0;
  for (const g of rows.slice(0, limit)) {
    tried++;
    try {
      const clip = await searchYouTube(g.home?.name || '', g.away?.name || '', g.kickoff);
      await SportGame.updateOne({ _id: g._id, highlight: { $exists: false } }, { $inc: { highlightTries: 1 }, $set: { highlightTriedAt: new Date(), ...(clip ? { highlight: { ...clip, fetchedAt: new Date() } } : {}) } });
      if (clip) found++;
    } catch (e: any) { console.warn('sport highlight search failed', e?.message || e); await SportGame.updateOne({ _id: g._id }, { $set: { highlightTriedAt: new Date() } }); }
  }
  return { found, tried };
}


import { ChatMessage, MatchReaction } from '../models/Chat';
import { Match } from '../models/Match';
import { User } from '../models/User';
import { displayName } from './gameService';

export const REACTIONS = ['⚽', '🔥', '😱', '👏', '😂', '😡'] as const;

/** Betting chats attract spam (touts, links, phone numbers), so those are refused outright. */
export function validateChat(raw: unknown): { ok: true; text: string } | { ok: false; reason: string } {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, reason: 'Write a message first.' };
  if (text.length > 280) return { ok: false, reason: 'Messages can be up to 280 characters.' };
  if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|me|co|ng|gh|info|xyz|link|bet)\b/i.test(text)) return { ok: false, reason: 'Links are not allowed in chat.' };
  if (/t\.me|wa\.me|whatsapp|telegram|dm me|inbox me|fixed match|sure ?odds?/i.test(text)) return { ok: false, reason: 'Promoting channels or "fixed" tips is not allowed.' };
  if (/@\w{3,}/.test(text)) return { ok: false, reason: 'Please do not tag or share handles.' };
  if (/(\+?\d[\s().-]?){8,}/.test(text)) return { ok: false, reason: 'Do not share phone numbers.' };
  if (/(.)\1{9,}/.test(text)) return { ok: false, reason: 'Please avoid repeated characters.' };
  return { ok: true, text };
}

const hits = new Map<string, number[]>();
/** Simple in-memory sliding window per key. */
export function allow(key: string, limit: number, windowMs: number, now = Date.now()) {
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= limit) { hits.set(key, arr); return false; }
  arr.push(now); hits.set(key, arr);
  if (hits.size > 20000) { const k = hits.keys().next().value; if (k) hits.delete(k); }
  return true;
}

/** Chat is open from 24h before kick-off until 6h after the game ends. */
export function chatOpen(m: { status: string; kickoff: Date }, now = new Date()) {
  const t = new Date(m.kickoff).getTime();
  if (m.status === 'live') return true;
  if (m.status === 'scheduled') return t - now.getTime() < 24 * 3600000;
  if (m.status === 'finished') return now.getTime() - t < 9 * 3600000;
  return false;
}

export async function listChat(matchId: string, since?: string) {
  const m: any = await Match.findById(matchId).select('status kickoff').lean();
  if (!m) throw Object.assign(new Error('Match not found.'), { statusCode: 404 });
  const q: any = { matchId, hidden: false };
  const sinceDate = since ? new Date(since) : null;
  if (sinceDate && !Number.isNaN(sinceDate.getTime())) q.createdAt = { $gt: sinceDate };
  const rows: any[] = await ChatMessage.find(q).sort({ createdAt: -1 }).limit(60).lean();
  const reactions = await MatchReaction.find({ matchId }).lean();
  return {
    open: chatOpen(m),
    messages: rows.reverse().map((r) => ({ _id: String(r._id), name: r.name, text: r.text, likes: (r.likes || []).length, likedBy: (r.likes || []).map(String), createdAt: r.createdAt })),
    reactions: Object.fromEntries(REACTIONS.map((e) => [e, reactions.find((x) => x.emoji === e)?.count || 0]))
  };
}

export async function postChat(userId: string, matchId: string, raw: unknown) {
  const v = validateChat(raw); if (!v.ok) throw Object.assign(new Error(v.reason), { statusCode: 400 });
  if (!allow(`chat:${userId}`, 1, 4000)) throw Object.assign(new Error('Slow down a little.'), { statusCode: 429 });
  if (!allow(`chat10:${userId}`, 20, 600000)) throw Object.assign(new Error('You are sending a lot of messages. Try again in a few minutes.'), { statusCode: 429 });
  const m: any = await Match.findById(matchId).select('status kickoff').lean();
  if (!m) throw Object.assign(new Error('Match not found.'), { statusCode: 404 });
  if (!chatOpen(m)) throw Object.assign(new Error('Chat for this match is closed.'), { statusCode: 403 });
  const u: any = await User.findById(userId).select('name').lean();
  const doc = await ChatMessage.create({ matchId, userId, name: displayName(u?.name || 'Fan'), text: v.text });
  return { _id: String(doc._id), name: doc.name, text: doc.text, likes: 0, likedBy: [], createdAt: doc.createdAt };
}

export async function toggleLike(userId: string, msgId: string) {
  const m: any = await ChatMessage.findOne({ _id: msgId, hidden: false }).select('likes').lean();
  if (!m) throw Object.assign(new Error('Message not found.'), { statusCode: 404 });
  const liked = (m.likes || []).some((x: any) => String(x) === userId);
  await ChatMessage.updateOne({ _id: msgId }, liked ? { $pull: { likes: userId } } : { $addToSet: { likes: userId } });
  return { liked: !liked, likes: (m.likes || []).length + (liked ? -1 : 1) };
}

/** Three different members reporting a message hides it until an admin looks. */
export async function reportMessage(userId: string, msgId: string) {
  const r = await ChatMessage.findOneAndUpdate({ _id: msgId }, { $addToSet: { reports: userId } }, { new: true }).select('reports').lean();
  if (r && (r.reports || []).length >= 3) await ChatMessage.updateOne({ _id: msgId }, { $set: { hidden: true } });
  return { ok: true };
}

export async function react(userId: string, matchId: string, emoji: string) {
  if (!(REACTIONS as readonly string[]).includes(emoji)) throw Object.assign(new Error('Unknown reaction.'), { statusCode: 400 });
  if (!allow(`rx:${userId}:${matchId}`, 1, 1000)) throw Object.assign(new Error('Slow down.'), { statusCode: 429 });
  if (!allow(`rx60:${userId}`, 40, 60000)) throw Object.assign(new Error('Too many reactions.'), { statusCode: 429 });
  const r = await MatchReaction.findOneAndUpdate({ matchId, emoji }, { $inc: { count: 1 }, $setOnInsert: { matchId, emoji } }, { upsert: true, new: true });
  return { emoji, count: r.count };
}
